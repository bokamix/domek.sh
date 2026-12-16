// Follows every message sent to a live session until the conversation shows it, and says so in the message log
// (message-log.js). "Typed into the terminal" is not "arrived": Claude Code keeps what is typed during a turn in its own
// queue, so a message not in the conversation yet is on its way – "failed" only once the session ended, slept or
// restarted without it, or it was never typed. Matching is by text (desktop/renderer/msg-out.js – the page uses the
// same functions for its bubbles). A terminal host owns one tracker; what a stopped process left is settled by the next one.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sessionMessages } from './chat.js';
import { isAssistantDir } from './assistant-env.js';
import { readRun } from '../core/store-runs.js';
import { runProcessAlive, validRunId } from '../core/store-io.js';
import { canon } from '../core/registry.js';
import { adapterOf, isAgentId } from '../agents/index.js';
import { beginMessage, noteMessage, readMessage, readMessages, publicMessage, removeMessage, wasRemoved, validMessageId, STATES } from './message-log.js';

const MSG_OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'desktop', 'renderer', 'msg-out.js');
let kit = null;
/** takeArrived / countText / isCommand of the page's msg-out.js (a classic script). */
export function msgOut() {
  if (!kit) {
    const ctx = {};
    ctx.globalThis = ctx;
    vm.runInNewContext(fs.readFileSync(MSG_OUT, 'utf8'), ctx);
    kit = ctx.zbMsgOut;
  }
  return kit;
}

const LIVE = new Set(); // the trackers of this process
const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
const shortName = (agent) => (isAgentId(agent) ? adapterOf(agent).short : 'the agent');

/** The entries of a conversation, or null when it cannot be read (then nothing is known – never "failed"). */
function entriesOf(r) {
  if (!r?.ok || !Array.isArray(r.entries) || r.source === 'text' || r.source === 'none') return null;
  // Claude Code writes its transcript with the first message: none yet = an empty conversation, not an unreadable one
  return r.found === false && r.source !== 'claude' ? null : r.entries;
}

export function createMessageTracker({ read = (info) => sessionMessages(info, 0), onChange = () => {}, everyMs = 2000, recheckMs = 1200 } = {}) {
  const token = randomBytes(6).toString('hex');
  LIVE.add(token);
  const ptys = new Map(); // terminal id -> { info, list, slow }
  const deciding = new Map(); // message id -> Promise (its session ended – the conversation is read once more)
  const finals = new Map(); // message id -> { state, reason } (the last ones, for the page's bubbles)
  let timer = null;

  function finish(m, state, reason = null) {
    finals.delete(m.id);
    finals.set(m.id, { state, reason });
    while (finals.size > 300) finals.delete(finals.keys().next().value);
    noteMessage(m.id, state, reason ? { reason } : {});
    if (state !== 'arrived') onChange();
  }
  /** Reads the conversation, then fn(entries | null) – at once for the agents read from a file. */
  function look(info, fn) {
    let r = null;
    try {
      r = read(info);
    } catch {}
    if (typeof r?.then === 'function') return r.then((x) => fn(entriesOf(x), true), () => fn(null, true));
    return fn(entriesOf(r), false);
  }
  function arrivedOf(list, entries) {
    if (!entries) return;
    for (const m of msgOut().takeArrived(list, entries)) finish(m, 'arrived');
  }

  function schedule() {
    if (timer) return;
    const open = [...ptys.values()].filter((t) => t.list.length);
    if (!open.length) return;
    const young = open.some((t) => t.list.some((m) => Date.now() - m.since < 120_000));
    const ms = (young ? everyMs : everyMs * 8) * (open.every((t) => t.slow) ? 2 : 1);
    timer = setTimeout(async () => {
      timer = null;
      for (const t of open) {
        if (!t.list.length) continue;
        try {
          await look(t.info, (entries) => {
            arrivedOf(t.list, entries);
            t.list = t.list.filter((m) => !finals.has(m.id));
          });
        } catch {}
      }
      schedule();
    }, ms);
    timer.unref?.();
  }

  /** The session has ended / slept without these: in the conversation after all → arrived, else failed. */
  function decide(list, info, reason) {
    const p = (async () => {
      for (const again of [true, false]) {
        const readable = await look(info, (entries) => {
          arrivedOf(list, entries);
          list = list.filter((m) => !finals.has(m.id));
          return !!entries;
        });
        if (!list.length) return;
        if (again) await new Promise((ok) => setTimeout(ok, recheckMs)); // its last lines may still be on their way to the disk
        else for (const m of list) finish(m, readable && m.sure ? 'failed' : 'unconfirmed', readable && m.sure ? reason : `${reason} – the conversation does not say`);
      }
    })().catch(() => {});
    for (const m of list) {
      deciding.set(m.id, p);
      p.finally(() => deciding.delete(m.id));
    }
  }

  /** The messages of a terminal that its process took with it. all: also those kept for the wake-up (a real end). */
  function lost(pty, reason, all) {
    const t = ptys.get(pty);
    if (!t) return;
    const gone = t.list.filter((m) => all || !m.queued);
    t.list = all ? [] : t.list.filter((m) => m.queued);
    if (all) ptys.delete(pty);
    for (const m of gone.filter((x) => x.queued)) finish(m, 'failed', reason);
    const typed = gone.filter((m) => !m.queued);
    if (typed.length) decide(typed, t.info, reason);
  }

  return {
    /** msg: { id, text, sent?, via }; meta: the terminal's (dir, runId, title, agent); info: what its conversation is read by. */
    begin(pty, msg, meta, info) {
      let t = ptys.get(pty);
      if (!t) ptys.set(pty, (t = { info, list: [], slow: false }));
      t.info = info;
      if (t.list.some((m) => m.id === msg.id)) return;
      finals.delete(msg.id);
      const m = { id: msg.id, text: msg.text, sent: msg.sent || null, had: 0, sure: false, queued: false, done: false, since: Date.now() };
      beginMessage({ id: msg.id, text: msg.text, sentText: msg.sent, at: msg.at, via: msg.via, kind: isAssistantDir(meta.dir) ? 'assistant' : 'session', dir: meta.dir, runId: meta.runId, sessionId: info.sessionId, agent: info.agent, title: meta.title, host: { pid: process.pid, at: startedAt, token } });
      if (msgOut().isCommand(m.text)) {
        m.command = true; // never shown as typed: followed no further than the terminal
        t.list.push(m);
        return;
      }
      look(info, (entries, late) => {
        t.slow = late;
        if (!entries) return;
        arrivedOf(t.list.filter((x) => x !== m), entries);
        m.had = msgOut().countText(entries, m);
        m.sure = !late || !m.done; // counted after Enter: it may be in the count already
        noteMessage(m.id, 'had', { n: m.had });
      });
      t.list.push(m);
      schedule();
    },
    /** one piece went out; kept: it waits for the session to wake up; last: the whole message did. */
    piece(pty, id, { kept = false, last = false } = {}) {
      const t = ptys.get(pty);
      const m = t?.list.find((x) => x.id === id);
      if (!m) return;
      if (kept) m.queued = true;
      if (!last) return;
      m.done = true;
      noteMessage(id, 'sent');
      if (m.command && !m.queued) {
        t.list = t.list.filter((x) => x !== m);
        finish(m, 'unconfirmed', 'a command – the conversation does not show it');
      }
    },
    /** it never went out (refused: a question is open, …) */
    refused(pty, id, reason) {
      const t = ptys.get(pty);
      const m = t?.list.find((x) => x.id === id);
      if (!m) return;
      t.list = t.list.filter((x) => x !== m);
      finish(m, 'failed', reason);
    },
    /** the session is awake, what was kept is typed now */
    flushed(pty) {
      const t = ptys.get(pty);
      if (!t) return;
      for (const m of t.list) m.queued = false;
      for (const m of t.list.filter((x) => x.command && x.done)) this.piece(pty, m.id, { last: true });
    },
    slept: (pty, info) => lost(pty, `the session went to sleep before ${shortName(info?.agent)} took it`, false),
    ended: (pty, info, why) => lost(pty, why || `the session ended before ${shortName(info?.agent)} took it`, true),
    has: (pty, id) => !!ptys.get(pty)?.list.some((m) => m.id === id),
    reasonOf: (id) => finals.get(id)?.reason || null,
    /** waits until a message left by an ended / restarted session has its verdict → its entry */
    async verdict(id) {
      await deciding.get(id);
      if (readMessage(id)?.state === 'pending') await settleOrphans({ only: [id], force: true });
      return readMessage(id);
    },
    /**
     * A message from the log goes out again (Inbox → Send again, the same id): → what to answer instead of typing it, or
     * { text, sent } – the message as it was. Only to its own conversation, never when it got there or is on its way.
     */
    async again(pty, id, meta) {
      if (this.has(pty, id)) return { answer: { ok: true, duplicate: true } };
      const e = await this.verdict(id);
      if (!e) return { answer: { ok: false, gone: true, error: 'this message was removed meanwhile' } };
      if (e.state === 'arrived' || this.has(pty, id)) return { answer: { ok: true, duplicate: true, done: e.state === 'arrived' } };
      if (e.state === 'pending') return { answer: { ok: false, error: 'this message is still on its way' } };
      if (e.state === 'unconfirmed' && e.sent) return { answer: { ok: true, duplicate: true } }; // typed already: never twice
      if (!e.dir || !e.runId || e.runId !== meta?.runId || canon(e.dir) !== canon(meta.dir)) return { answer: { ok: false, error: 'this is another conversation – open the one it belongs to' } };
      return { text: e.text, sent: e.sentText };
    },
    /** the page's bubbles of one terminal: { <id>: { state, reason } } for the ids it asks about (a verdict only) –
     *  "removed": dismissed, here or on another device */
    statesOf(list) {
      const out = {};
      for (const id of (Array.isArray(list) ? list : []).slice(0, 50)) {
        const m = wasRemoved(id) ? { state: 'removed' } : finals.get(id) || readMessage(id);
        if (m && m.state !== 'pending') out[id] = { state: m.state, reason: m.reason || null };
      }
      return out;
    },
    stop() {
      clearTimeout(timer);
      timer = true; // no poll any more
      LIVE.delete(token);
    },
  };
}

const ownerAlive = (h) => !!h && (h.pid === process.pid ? LIVE.has(h.token) : runProcessAlive(h.pid, h.at));
let orphansAt = 0;
/**
 * Messages still "on their way" whose process is gone (serve restarted, the app quit, a crash): the conversation says
 * whether they got there. Cheap when there is none; at most every 5 s unless forced.
 */
export async function settleOrphans({ only = null, force = false, read = (info) => sessionMessages(info, 0) } = {}) {
  if (!force && Date.now() - orphansAt < 5000) return;
  orphansAt = Date.now();
  const groups = new Map(); // one conversation → its messages, oldest first (the same text twice = two entries)
  for (const m of readMessages({ ids: only, states: ['pending'] }).reverse()) {
    if (ownerAlive(m.host)) continue;
    const k = `${m.dir}\n${m.runId || m.sessionId}`;
    groups.set(k, [...(groups.get(k) || []), m]);
  }
  for (const list of groups.values()) {
    const m0 = list[0];
    let run = null;
    try {
      run = m0.dir && validRunId(m0.runId) ? readRun(m0.dir, m0.runId) : null;
    } catch {}
    // its agent still runs without a host (detached) – it may read the message yet
    if (run?.status === 'running' && !run.asleep && run.pid && runProcessAlive(run.pid, run.startedAt)) continue;
    let entries = null;
    const sessionId = run?.sessionId || m0.sessionId;
    try {
      if (sessionId) entries = entriesOf(await read({ agent: run?.agent || m0.agent || 'claude', sessionId, sessionIds: run?.sessionIds || null, sessionSources: run?.sessionSources || null, cwd: run?.cwd || m0.dir }));
    } catch {}
    const items = list.map((m) => ({ id: m.id, text: m.text, sent: m.sentText, had: m.had }));
    const got = new Set(entries ? msgOut().takeArrived(items, entries).map((x) => x.id) : []);
    for (const m of list) {
      if (got.has(m.id)) noteMessage(m.id, 'arrived');
      else if (!m.sent || (entries && !msgOut().isCommand(m.text))) noteMessage(m.id, 'failed', { reason: `domek.sh restarted before ${shortName(m.agent)} took it` });
      else noteMessage(m.id, 'unconfirmed', { reason: 'domek.sh restarted – the conversation does not say whether it arrived' });
    }
  }
}

// ---------- the API (serve and the desktop app) ----------
/** The messages that did not get there, newest first (the Inbox, every poll) – those of a stopped process are settled meanwhile. */
export function undelivered() {
  settleOrphans().catch(() => {});
  return readMessages({ states: ['failed'] });
}
/** opts: { ids, states, dir, runId, since (ms), limit (default 200) } → { ok, messages (newest first), undelivered, removed? (of ids) } */
export async function messageLog(opts) {
  const o = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  await settleOrphans().catch(() => {});
  const states = Array.isArray(o.states) ? o.states.filter((s) => STATES.includes(s)) : null;
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(o.limit)) || 200));
  const text = (v) => (typeof v === 'string' && v ? v : null);
  const messages = readMessages({ ids: Array.isArray(o.ids) ? o.ids : null, states, dir: text(o.dir), runId: text(o.runId), since: Number(o.since) || 0, limit });
  const removed = Array.isArray(o.ids) ? { removed: o.ids.slice(0, 1000).filter(wasRemoved) } : {};
  return { ok: true, messages: messages.map(publicMessage), undelivered: readMessages({ states: ['failed'] }).length, ...removed };
}
export const messageLogRemove = (id) => (removeMessage(id, { byUser: true }) ? { ok: true } : { ok: false, error: 'no such message' });
/**
 * What a page could not send (no connection, …) – told once the connection is back; also messages it still keeps for a
 * conversation nobody opened again. known(dir): only conversations of a registered project / the Assistant.
 * items: [{ id, text, at, kind, via, dir, runId, agent, title, reason }] → { ok, states: { <id>: state } }
 */
export function messageReport(items, known = () => true) {
  const states = {};
  for (const it of (Array.isArray(items) ? items : []).slice(0, 50)) {
    if (!it || typeof it !== 'object' || !validMessageId(it.id) || typeof it.text !== 'string') continue;
    if (typeof it.dir !== 'string' || !known(it.dir)) {
      states[it.id] = 'unknown';
      continue;
    }
    if (wasRemoved(it.id)) {
      states[it.id] = 'removed'; // dismissed on another device – it does not come back
      continue;
    }
    const why = { reason: String(it.reason || 'no connection to the server').slice(0, 300), from: 'page' };
    const m = readMessage(it.id);
    if (!m) beginMessage({ ...it, agent: isAgentId(it.agent) ? it.agent : null }, [{ e: 'failed', ...why }]);
    else if (m.state === 'pending' && !m.sent) noteMessage(it.id, 'failed', why);
    states[it.id] = readMessage(it.id)?.state || 'failed';
  }
  return { ok: true, states };
}
