// The messages sent to agents as the app shows them (the log itself: src/sessions/message-log.js): "Not delivered" of the
// Inbox and All messages. Adds what a row needs to lead back to its conversation – its name, and whether it is still there.
import fs from 'node:fs';
import path from 'node:path';
import { readRun, runFile } from '../core/store.js';
import * as registry from '../core/registry.js';
import { sessionTitleOf } from '../sessions/session.js';
import { messageLog, undelivered } from '../sessions/message-track.js';
import { publicMessage } from '../sessions/message-log.js';
import { HOME_LABEL, homeKey, isAssistantDir, validRunId } from './guards.js';

/** An Inbox item carries this much of the text; the rest: messageLog({ ids: [id] }). */
export const INBOX_TEXT = 4000;

/** dir as the hub spells it, or null – a project that is no longer in domek.sh. */
function dirsOf(hub) {
  const by = new Map(hub.dirs().map((d) => [registry.canon(d), d]));
  return (dir) => (!dir ? null : isAssistantDir(dir) ? homeKey() : by.get(registry.canon(dir)) || null);
}
/** Is its conversation still there? A chat started outside domek.sh has no entry here – its session id opens it. */
function isGone(m, dir) {
  if (!dir) return true;
  if (!m.runId) return !(m.kind === 'chat' && m.sessionId && m.agent);
  return !validRunId(m.runId) || !fs.existsSync(runFile(dir, m.runId, 'json'));
}

/**
 * The Inbox's items of the messages that did not arrive, newest first, and the ids of all of them (also those of a
 * removed project – these are only in All messages). liveTerms: a live session shows its name like in Active (titleOf).
 */
export function undeliveredItems(hub, liveTerms = [], titleOf = (t) => t.title) {
  const dirOf = dirsOf(hub);
  const all = undelivered();
  const items = [];
  for (const m of all) {
    const dir = dirOf(m.dir);
    if (!dir) continue;
    const home = isAssistantDir(dir);
    const gone = isGone(m, dir);
    const live = m.kind === 'session' && m.runId ? (Array.isArray(liveTerms) ? liveTerms : []).find((t) => t?.runId === m.runId && t.dir === dir) : null;
    const run = gone || home || !m.runId ? null : readRun(dir, m.runId);
    const title = home ? 'Assistant' : live ? titleOf(live) : run ? sessionTitleOf(run) : m.title || '';
    items.push({
      type: 'not_delivered',
      key: `message:${m.id}`,
      dir,
      project: home ? HOME_LABEL : path.basename(dir),
      ...(home ? { home: true } : {}),
      source: { kind: 'message', runId: m.runId || null, title, agent: run?.agent || m.agent || 'claude' },
      what: 'a message did not get there', // never its text: an item may end up in a notification
      since: m.at,
      message: { ...publicMessage(m), dir, title, gone, ...(m.text.length > INBOX_TEXT ? { text: m.text.slice(0, INBOX_TEXT), more: true } : {}) },
    });
  }
  return { items, ids: all.map((m) => m.id) };
}

/** messageLog for the app's pages: each message with its conversation's name of today and gone. */
export async function messageLogView(hub, opts) {
  const r = await messageLog(opts);
  const dirOf = dirsOf(hub);
  return {
    ...r,
    messages: r.messages.map((m) => {
      const dir = dirOf(m.dir);
      const gone = isGone(m, dir);
      const run = gone || !m.runId ? null : readRun(dir, m.runId);
      return { ...m, ...(dir ? { dir } : {}), title: m.kind === 'assistant' ? 'Assistant' : run ? sessionTitleOf(run) : m.title, agent: run?.agent || m.agent, gone };
    }),
  };
}
