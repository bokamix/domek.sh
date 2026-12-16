// 223: opening and using the Assistant's conversation as a live terminal session. host = the interface of
// src/sessions/assistant-term.js (a terminal host of this process, or the desktop app's over its own and serve's).
// The conversations of before (chats, `claude -p` per message) open and work as they did – src/appdata/assistant.js.
import { listRuns, readRun, readStream } from '../core/store.js';
import { runProcessAlive } from '../core/store-io.js';
import { chatEntries } from '../sessions/chat-entries.js';
import * as assistant from '../sessions/assistant.js';
import { assistantRaw, isAssistantDir } from '../sessions/assistant-env.js';
import { armDraftWatchers } from '../sessions/assistant-watch.js';
import { assistantTermAgent, canStart, rememberAgent, versionBlock, wantedAgent, NEW_TITLE } from '../sessions/assistant-term.js';
import { beforeBoundary, noteReset, resetDue } from '../sessions/assistant-reset.js';
import { termDecideFor } from './sessions.js';
import { validRunId } from './guards.js';

export { NEW_TITLE };

const opening = new Map(); // what is asked → its Promise: a double click, the panel and the Inbox at once = one conversation
let queue = Promise.resolve(); // one after another: the second sees the current conversation the first one made

/** assistantOpen with a terminal host. asChat: opens it the way of a chat (an old conversation). → a Promise. */
export function openLiveAssistant(hub, opts, host, asChat) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const key = JSON.stringify([o.preset ?? null, !!o.fresh, o.chatId ?? null, o.agent ?? null]);
  const first = opening.get(key);
  if (first) return first;
  const p = queue.then(() => openNow(hub, o, host, asChat)).catch((e) => ({ ok: false, error: e.message }));
  queue = p.then(() => {});
  opening.set(key, p);
  p.finally(() => opening.delete(key));
  return p;
}

async function openNow(hub, o, host, asChat) {
  if (o.preset != null && !assistant.isPreset(o.preset)) return { ok: false, error: 'unknown preset' };
  const done = (r) => {
    if (r.ok && r.created) hub.onChange?.();
    if (r.ok) armDraftWatchers(); // its drafts folder can be watched now
    return r;
  };
  if (o.preset || o.fresh) {
    const r = await startNew(host, { agent: o.agent ?? null, preset: o.preset || null });
    if (r.ok && o.agent != null) rememberAgent(r.agent); // picked by the user: the next conversations too
    return done(r);
  }
  const dir = assistantRaw();
  if (o.chatId != null) {
    if (!validRunId(o.chatId)) return { ok: false, error: 'invalid conversation id' };
    const run = readRun(dir, o.chatId);
    if (!assistant.isAssistantTerm(run)) return asChat();
    return done(await resume(host, { ...run, id: o.chatId }));
  }
  const id = assistant.currentAssistantChat();
  let run = id ? readRun(dir, id) : null;
  if (run) run = { ...run, id };
  // the daily / long-conversation reset (210) – an old chat becomes a live session then
  const due = resetDue(new Date(), assistant.isAssistantTerm(run) ? await liveState(host, id) : null);
  if (due.reason) {
    // the same agent goes on (unless it is gone meanwhile)
    const r = await startNew(host, { agent: canStart(run?.agent || 'claude') ? run?.agent || 'claude' : null });
    if (!r.ok) return r;
    noteReset(due, r.chatId);
    await endConversation(host, run);
    return done({ ...r, reset: due.reason, previousChatId: due.chatId });
  }
  if (run && !assistant.isAssistantTerm(run) && assistant.isAssistantOpen(run)) return asChat();
  // a live session whose app / server stopped under it goes on where it was; one the user closed does not (177)
  const cut = assistant.isAssistantTerm(run) && run.status === 'interrupted' && !beforeBoundary(id);
  const tries = assistant.isAssistantTerm(run) && (assistant.isAssistantOpen(run) || cut) ? [run] : [];
  for (const r of openOnes(dir)) if (r.id !== id) tries.push(r);
  for (const r of tries) {
    if (!assistant.isAssistantTerm(r)) {
      assistant.setCurrentAssistant(r);
      return asChat();
    }
    if (await heldElsewhere(host, r)) continue;
    const got = await resume(host, r);
    if (got.ok) return done(got);
  }
  return done(await startNew(host, {}));
}

/** The open conversations, newest first. */
function openOnes(dir) {
  let runs = [];
  try {
    runs = listRuns(dir).filter(assistant.isAssistantOpen);
  } catch {}
  return runs.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')) || String(b.id).localeCompare(String(a.id)));
}

const rowOf = async (host, id) => (id && host ? (await host.rows()).find((t) => t.dir === assistantRaw() && t.runId === id) || null : null);

/**
 * Its process runs in a terminal this host does not see (the desktop app's own, seen from serve): taking it over stops
 * that process, maybe in a turn – only for a conversation the user picked, never for one that opens by itself.
 */
const heldElsewhere = async (host, r) => r.status === 'running' && !r.asleep && !!r.pid && runProcessAlive(r.pid, r.startedAt) && !(await rowOf(host, r.id));

async function startNew(host, { agent = null, preset = null }) {
  await versionBlock(agent || wantedAgent()); // known before the choice: an old CLI is refused / passed over
  const a = assistantTermAgent(agent);
  const r = await host.start({ agent: a.agent, ...(preset ? { preset } : {}) });
  if (!r?.ok) return { ok: false, error: r?.error || 'could not start the Assistant', ...(r?.missing ? { missing: r.missing } : {}) };
  assistant.setCurrentAssistant({ id: r.runId, agent: a.agent });
  return { ok: true, dir: assistantRaw(), chatId: r.runId, pty: r.id, agent: a.agent, ...(a.note ? { note: a.note } : {}), created: true, ...(preset ? { sent: true } : {}) };
}

/** Its terminal – as it is, or started again in the same entry (asleep elsewhere, its host gone, ended). */
async function resume(host, run) {
  const row = await rowOf(host, run.id);
  let pty = row?.id || null;
  if (!pty) {
    const r = await host.resume(run.id, run.status === 'running');
    if (!r?.ok) return { ok: false, error: r?.error || 'could not open this conversation' };
    pty = r.id;
  }
  assistant.setCurrentAssistant(run);
  return { ok: true, dir: assistantRaw(), chatId: run.id, pty, agent: run.agent || 'claude' };
}

/** What the reset has to know of a live conversation: { users: messages of the user, busy } or null (no terminal here). */
async function liveState(host, id) {
  const row = await rowOf(host, id);
  if (!row) return null;
  const m = await host.messages(row.id, 0);
  if (!m?.ok) return null;
  return {
    users: (m.entries || []).filter((e) => e.role === 'user').length,
    busy: !!(row.busy || row.waking || row.question || m.working || m.question || m.trust || m.approvals?.length),
  };
}

async function endConversation(host, run) {
  if (!assistant.isAssistantTerm(run)) return (await import('../sessions/chat.js')).chatEnd(assistantRaw(), run.id).catch(() => {});
  const row = await rowOf(host, run.id);
  if (row) await host.end(row.id);
}

// ---------- the chat calls of the page on a live conversation (the Assistant's panel, an older page) ----------

/**
 * chatEvents / chatSend / chatStop / chatEnd / chatDecide of a conversation that is a terminal session – in the shape of
 * the chat's answers. null = not one (the caller goes on to the chat). Otherwise a Promise.
 */
export function assistantCall(hub, host, op, dir, id, ...args) {
  if (!isAssistantDir(dir) || !validRunId(id)) return null;
  const run = readRun(assistantRaw(), id);
  if (!assistant.isAssistantTerm(run)) return null;
  return callNow(hub, host, op, { ...run, id }, args).catch((e) => ({ ok: false, error: e.message }));
}

const ENDED = { ok: false, ended: true, error: 'this conversation has ended – open the Assistant again' };

async function callNow(hub, host, op, run, args) {
  const row = await rowOf(host, run.id);
  if (op === 'events') return row ? eventsOf(await host.messages(row.id, args[0]), run, row) : storedEvents(run, args[0]);
  if (!row) return ENDED;
  if (op === 'send') {
    const o = args[0] && typeof args[0] === 'object' ? args[0] : { text: args[0] };
    const r = await host.reply(row.id, String(o.text ?? ''), { mid: o.mid, via: o.via || 'assistant', ...(o.via === 'inbox' ? { again: true } : {}) });
    hub.onChange?.();
    return r;
  }
  if (op === 'stop') return (await host.key(row.id, '\x1b')) ? { ok: true } : ENDED;
  if (op === 'end') {
    await host.end(row.id);
    hub.onChange?.();
    return { ok: true };
  }
  if (op === 'decide') {
    const key = (await host.messages(row.id, 0))?.approvalKey;
    return key ? termDecideFor(hub, key, args[0], args[1]) : { ok: false, error: 'no such question – it was answered' };
  }
  return { ok: false, error: 'unknown request' };
}

function eventsOf(m, run, row) {
  if (!m?.ok) return m || ENDED;
  return { ...m, entries: m.entries || [], from: m.from || 0, next: m.next || 0, busy: !!(m.working || row.busy), open: true, live: true, agent: run.agent || 'claude', name: run.name, nameLocked: !!run.nameLocked, approvals: m.approvals || [], question: m.question || null, pty: row.id };
}
/** An ended (or not yet resumed) conversation: what the history kept of it. */
function storedEvents(run, since) {
  const all = chatEntries(readStream(assistantRaw(), run.id).events);
  const from = Math.max(0, Math.min(Number(since) || 0, all.length));
  return { ok: true, from, entries: all.slice(from), next: all.length, total: all.length, busy: false, open: false, ended: true, approvals: [], agent: run.agent || 'claude', name: run.name, nameLocked: !!run.nameLocked, context: null };
}

/**
 * The desktop app's host: a conversation lives in the \`domek serve\` that runs (shared with the phone) or in the app's own
 * terminals – like New session there. viewer: the page that asks ({ key, send }).
 */
export function hybridAssistantHost({ host, remote, viewer, reply }) {
  const own = host.assistant;
  const conv = async (op, id, since) => (await remote.call('pty:conv', [op, id, since ?? null])) || { ok: false, error: 'domek serve did not answer – try again' };
  async function open(kind, ref, here) {
    if (viewer && remote.available()) {
      const r = await remote.open(viewer.key, viewer.send, assistantRaw(), kind, ref, null);
      // unreachable, or a serve from before 223 that knows no such folder → the app's own terminal
      if (r.ok) remote.detach(viewer.key, r.id); // the page attaches when it shows it – the panel only reads
      if (r.ok || !(r.unreachable || r.error === 'unknown project')) return r;
    }
    return here();
  }
  const mine = (id) => host.terms.has(id);
  return {
    rows: async () => [...own.rows(), ...(await remote.list())],
    start: (ref) => open('assistant', ref, () => own.start(ref)),
    resume: (runId, running) => open(running ? 'takeover' : 'continue', runId, () => own.resume(runId, running)),
    messages: (id, since) => (mine(id) ? own.messages(id, since) : conv('messages', id, since)),
    reply,
    key: async (id, key) => (mine(id) ? own.key(id, key) : !!(await conv('stop', id))?.ok),
    end: (id) => (mine(id) ? own.end(id) : conv('end', id)),
  };
}
