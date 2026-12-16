// The log of messages sent (or tried) to agents from the app: what was written, to which conversation, whether it
// arrived. ~/.domek/messages/<message id>.jsonl (0600, folder 0700), one file per message, only appended to – serve, the
// desktop app and the CLI write there at the same time without a lock, and removing a message really removes its text.
// Not under logs/: the text never goes into the diagnostic logs, their export or a bug report.
//
// Lines: { e: 'new', … } (one per attempt – a Retry has the same id) · 'had' (how often the text was in the conversation
// before) · 'sent' (all of it typed, or kept for the wake-up) · 'arrived' | 'failed' | 'unconfirmed'. foldMessage → one entry:
//   { id, at, updatedAt, state, reason, text, kind, via, dir, runId, sessionId, agent, title, attempts, sent }
//   state: pending (on its way) · arrived (the conversation shows it) · failed (it did not get there: reason) ·
//          unconfirmed (typed, but nothing can tell: a slash command, a conversation that cannot be read)
//   kind: session | chat | assistant; dir + runId open the conversation (runId: the history entry / the chat id)
//   files: names of attached files, only when there were some (the log has no files: sent again, they are attached again)
// A message the user removed leaves <message id>.gone – empty, only its id: other devices drop their "Not sent" bubble of
// it, and one that still has it does not report it again.
// A failing disk never stops a message: every write here returns false instead of throwing.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { homeDir, privateDir } from '../core/registry.js';
import { resolveHome } from '../core/migrate.js';
import { logWarn } from '../server/diag.js';

export const MAX_MESSAGES = 1000;
export const MAX_AGE_DAYS = 30;
export const MAX_TEXT = 100_000;
export const STATES = ['pending', 'arrived', 'failed', 'unconfirmed'];
const KINDS = ['session', 'chat', 'assistant'];
const ID_RE = /^m[0-9a-z]{8,60}$/;

export const validMessageId = (id) => typeof id === 'string' && ID_RE.test(id);
export const newMessageId = () => `m${Date.now().toString(36)}${randomBytes(8).toString('hex')}`;
/** The folder – no side effects (a read never creates it). */
export const messagesDir = () => path.join(resolveHome(), 'messages');
const fileOf = (id) => path.join(messagesDir(), `${id}.jsonl`);
const goneOf = (id) => path.join(messagesDir(), `${id}.gone`);

const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);

function failed(what, e) {
  logWarn('messages', `message log: ${what} failed (${e?.code || 'error'})`); // never the text
  return false;
}

/** Appends events. create: a new message (the file is made); else only to one that is still there – a removed one stays removed. */
function append(id, events, create) {
  if (!validMessageId(id)) return false;
  const data = events.map((e) => `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`).join('');
  let fd = null;
  try {
    if (create) {
      homeDir();
      privateDir(messagesDir());
    }
    fd = fs.openSync(fileOf(id), fs.constants.O_WRONLY | fs.constants.O_APPEND | (create ? fs.constants.O_CREAT : 0), 0o600);
    fs.writeSync(fd, data); // one write = one block of lines, also with another process appending
    return true;
  } catch (e) {
    return e?.code === 'ENOENT' && !create ? false : failed('a write', e);
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

/**
 * A message is about to be sent (or was tried). m: { id, text, sentText?, at?, kind, via, dir, runId, sessionId, agent,
 * title, files?, host? }; more: events that belong to it at once ([{ e: 'failed', reason }]).
 */
export function beginMessage(m, more = []) {
  const at = Date.parse(m?.at || '') || Number(m?.at) || Date.now();
  const ev = {
    e: 'new',
    id: m?.id,
    first: new Date(Math.min(at, Date.now())).toISOString(), // a phone's clock may be ahead
    text: String(m?.text ?? '').slice(0, MAX_TEXT),
    ...(typeof m?.sentText === 'string' && m.sentText !== m.text ? { sentText: m.sentText.slice(0, MAX_TEXT) } : {}),
    kind: KINDS.includes(m?.kind) ? m.kind : 'session',
    via: str(m?.via, 20),
    dir: str(m?.dir, 4096),
    runId: str(m?.runId, 200),
    sessionId: str(m?.sessionId, 200),
    agent: str(m?.agent, 40),
    title: str(m?.title, 200),
    ...(Array.isArray(m?.files) && m.files.length ? { files: m.files.slice(0, 50).map((f) => String(f).slice(0, 200)) } : {}),
    ...(m?.host ? { host: m.host } : {}),
  };
  const ok = append(ev.id, [ev, ...more], true);
  if (ok && wasRemoved(ev.id)) fs.rmSync(goneOf(ev.id), { force: true }); // sent again by the user
  pruneMessages();
  return ok;
}
export const noteMessage = (id, e, extra = {}) => append(id, [{ e, ...extra }], false);

/** The lines of one file → its entry, or null. An arrived message stays arrived whatever comes later. */
export function foldMessage(text) {
  let m = null;
  for (const line of String(text || '').split('\n')) {
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.e === 'new') {
      if (!m) m = { id: ev.id, at: ev.first || ev.at, attempts: 0, had: 0 };
      m.attempts++;
      if (m.state === 'arrived') continue;
      for (const k of ['text', 'kind', 'via', 'dir', 'runId', 'sessionId', 'agent', 'title']) if (ev[k] != null || m[k] === undefined) m[k] = ev[k] ?? null;
      if (Array.isArray(ev.files)) m.files = ev.files;
      Object.assign(m, { state: 'pending', reason: null, sent: false, updatedAt: ev.at, host: ev.host || null, sentText: ev.sentText ?? null });
      continue;
    }
    if (!m || m.state === 'arrived') continue;
    if (ev.e === 'had') m.had = Number(ev.n) || 0;
    else if (ev.e === 'sent') m.sent = true;
    else if (STATES.includes(ev.e)) {
      if (ev.from === 'page' && m.sent) continue; // the page heard no answer, the server knows it was typed
      m.state = ev.e;
      m.reason = ev.reason ? String(ev.reason) : null;
      if (ev.runId) m.runId = ev.runId;
    } else continue;
    m.updatedAt = ev.at;
  }
  return m && validMessageId(m.id) ? m : null;
}

const cache = new Map(); // id -> { key, m }
/** One entry with its internal fields (had, host, sentText), or null. */
export function readMessage(id) {
  if (!validMessageId(id)) return null;
  try {
    const st = fs.statSync(fileOf(id));
    const key = `${st.size}:${st.mtimeMs}`;
    const c = cache.get(id);
    if (c?.key === key) return c.m;
    const m = foldMessage(fs.readFileSync(fileOf(id), 'utf8'));
    cache.set(id, { key, m });
    return m;
  } catch {
    cache.delete(id);
    return null;
  }
}

function ids() {
  try {
    return fs.readdirSync(messagesDir()).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)).filter(validMessageId);
  } catch {
    return [];
  }
}

/** What leaves this module for a page / the CLI. */
export function publicMessage(m) {
  const { host: _h, had: _n, sentText: _s, ...rest } = m;
  return rest;
}

/** Entries, newest first. ids: only these; states: only in these; dir / runId: of one conversation; since: a time (ms). */
export function readMessages({ ids: only = null, states = null, dir = null, runId = null, since = 0, limit = 0 } = {}) {
  const want = Array.isArray(only) ? only.filter(validMessageId).slice(0, MAX_MESSAGES) : ids();
  const out = want
    .map(readMessage)
    .filter((m) => m && (!states || states.includes(m.state)) && (!dir || m.dir === dir) && (!runId || m.runId === runId) && (!since || Date.parse(m.at) >= since))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return limit > 0 ? out.slice(0, limit) : out;
}

/** The file goes, the text with it. byUser: Dismiss – its id stays known as removed. */
export function removeMessage(id, { byUser = false } = {}) {
  if (!validMessageId(id)) return false;
  cache.delete(id);
  try {
    fs.unlinkSync(fileOf(id));
  } catch {
    return false;
  }
  try {
    if (byUser) fs.writeFileSync(goneOf(id), '', { mode: 0o600 });
  } catch {}
  return true;
}
export const wasRemoved = (id) => validMessageId(id) && fs.existsSync(goneOf(id));

let prunedAt = 0;
/** Older than MAX_AGE_DAYS → gone; over MAX_MESSAGES the oldest go, those that arrived first. At most once a minute. */
export function pruneMessages({ now = Date.now(), maxAgeDays = MAX_AGE_DAYS, max = MAX_MESSAGES, force = false } = {}) {
  if (!force && now - prunedAt < 60_000) return 0;
  prunedAt = now;
  let gone = 0;
  const left = [];
  try {
    for (const f of fs.readdirSync(messagesDir())) {
      const p = path.join(messagesDir(), f);
      if (f.endsWith('.gone') && now - fs.statSync(p).mtimeMs > maxAgeDays * 86_400_000) fs.unlinkSync(p);
    }
  } catch {}
  for (const id of ids()) {
    try {
      const at = fs.statSync(fileOf(id)).mtimeMs;
      if (now - at > maxAgeDays * 86_400_000) gone += removeMessage(id) ? 1 : 0;
      else left.push({ id, at });
    } catch {}
  }
  if (left.length <= max) return gone;
  const order = left.map((x) => ({ ...x, arrived: readMessage(x.id)?.state === 'arrived' })).sort((a, b) => Number(b.arrived) - Number(a.arrived) || a.at - b.at);
  for (const x of order.slice(0, left.length - max)) gone += removeMessage(x.id) ? 1 : 0;
  return gone;
}

const MARK = { pending: '…', arrived: '✓', failed: '✗', unconfirmed: '?' };
const WORD = { pending: 'on its way', arrived: 'arrived', failed: 'not delivered', unconfirmed: 'not confirmed' };
/** One entry for `domek logs --messages`: the state, where it went, the text, how to open the conversation. */
export function formatMessage(m) {
  const where = [m.dir ? path.basename(m.dir) : null, m.title, m.agent].filter(Boolean).join(' · ');
  const oneLine = String(m.text || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  const head = `${MARK[m.state]} ${new Date(m.at).toLocaleString()}  ${WORD[m.state]}${m.reason ? ` – ${m.reason}` : ''}`;
  return [head, `    ${where || '(unknown conversation)'}${m.runId ? `  [${m.kind} ${m.runId}]` : ''}`, `    ${oneLine.length > 300 ? `${oneLine.slice(0, 299)}…` : oneLine}`].join('\n');
}
