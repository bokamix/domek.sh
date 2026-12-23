// the Messages view of a live Hermes Agent session (a PTY in `domek serve` / the app) – read from Hermes's own
// store, not from the terminal's text.
//
// Hermes (checked on v0.23.x) keeps every CLI session in $HERMES_HOME/state.db (SQLite, WAL): table `messages`
// (role user / assistant / tool, `content`, `tool_calls` JSON, `tool_call_id`, reasoning in its own columns). It writes
// rows while a turn runs: the user's message, each tool call *before* the tool runs and each result after it – so a
// pending `clarify` question is an assistant row whose call has no tool row yet. The final answer lands when the turn
// ends. Which session a PTY runs: Hermes writes a "terminal breadcrumb" $HERMES_HOME/terminal-sessions/tty-<tty>
// ({ session_id, cwd, ts }) whenever its session id is set (start, /new, compression) – the PTY's tty names it. Fallbacks:
// runtime/active_sessions.json (pid of the PTY's process), then the session id the entry was continued with.
// Nothing here writes to $HERMES_HOME. The database is read with the `sqlite3` command line tool (-readonly -json): Node 18
// and Electron have no SQLite module. No sqlite3, no breadcrumb → the caller falls back to the terminal's text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { chatEntries, turnInProgress } from '../sessions/chat-entries.js';
import { envVar } from '../core/brand.js';
import { hermesSessionBg } from '../bg/index.js';
import { isHermesNotice, liveProcesses } from '../bg/hermes.js';
import { subagentQueries, OPTIONAL_QUERIES, hermesSubagentStates, sessionRowQuery, rowsQuery } from './hermes-subagents.js';

export const hermesHome = () => process.env.HERMES_HOME || path.join(os.homedir(), '.hermes');
const sqliteBin = () => envVar('SQLITE3_BIN') || 'sqlite3';
const SID = /^[\w.:-]{4,200}$/;
const START_MARGIN_S = 3; // a breadcrumb / lease written up to this long before the PTY's start still counts

/** Hermes's terminal id for a tty path ("/dev/ttys036" → "tty-dev-ttys036"), as hermes_cli/terminal_breadcrumbs.py. */
export const breadcrumbName = (tty) => `tty-${String(tty).trim().replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120)}`;

const readJsonFile = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

/**
 * The Hermes session id a live PTY runs, or null. info: { tty, pid, startedAt (ms), sessionId (continued with) }.
 * Only a breadcrumb / lease written after the PTY started counts – tty names are reused and breadcrumbs live 30 days.
 */
export function liveHermesSession(info, home = hermesHome()) {
  const since = (Number(info?.startedAt) || 0) / 1000 - START_MARGIN_S;
  if (info?.tty) {
    const b = readJsonFile(path.join(home, 'terminal-sessions', breadcrumbName(info.tty)));
    const sid = String(b?.session_id || '');
    if (SID.test(sid) && typeof b.ts === 'number' && b.ts >= since) return { id: sid, via: 'breadcrumb' };
  }
  if (info?.pid) {
    const a = readJsonFile(path.join(home, 'runtime', 'active_sessions.json'));
    const hit = (Array.isArray(a?.entries) ? a.entries : []).find((e) => e && e.pid === info.pid && SID.test(String(e.session_id || '')) && (Number(e.process_start_time ?? e.started_at) || 0) >= since);
    if (hit) return { id: String(hit.session_id), via: 'lease' };
  }
  if (info?.sessionId && SID.test(String(info.sessionId))) return { id: String(info.sessionId), via: 'resume' };
  return null;
}

const statKey = (p) => {
  try {
    const s = fs.statSync(p);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return '-';
  }
};

/** The rows of one session (active ones, in order), or null when the database cannot be read. */
export function readHermesRows(home, sid) {
  if (!SID.test(sid)) return Promise.resolve(null);
  return hermesQuery(home, rowsQuery(sid));
}

/** One read-only query on $HERMES_HOME/state.db with the sqlite3 CLI → rows, or null (no database / sqlite3 / table). */
export function hermesQuery(home, q) {
  const db = path.join(home, 'state.db');
  if (!fs.existsSync(db)) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFile(sqliteBin(), ['-readonly', '-json', db, q], { timeout: 5000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, out) => {
        if (err) return resolve(null);
        const text = String(out || '').trim();
        if (!text) return resolve([]);
        try {
          const rows = JSON.parse(text);
          resolve(Array.isArray(rows) ? rows : null);
        } catch {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    }
  });
}

const parse = (s) => {
  if (s && typeof s === 'object') return s;
  try {
    return JSON.parse(String(s));
  } catch {
    return null;
  }
};

/** One clarify call's arguments → [{ question, choices: [..] | null, multi }] (also the older single-question shape). */
export function clarifyQuestions(args) {
  const a = parse(args) || {};
  const list = Array.isArray(a.questions) ? a.questions : a.question ? [a] : [];
  return list
    .filter((q) => q && typeof q === 'object' && String(q.question || '').trim())
    .map((q) => {
      // Hermes keeps at most MAX_CHOICES = 4 (tools/clarify_tool.py) – its panel numbers them 1–4, "Other" next
      const choices = Array.isArray(q.choices) ? q.choices.map((c) => String(c).trim()).filter(Boolean).slice(0, 4) : [];
      return { question: String(q.question).trim(), choices: choices.length ? choices : null, multi: !!q.multi_select && choices.length > 0 };
    });
}

/**
 * Rows of state.db → { entries (chatEntries shape), question }. Reasoning is never shown; a clarify call is a tool line
 * with its question; `question` = the clarify call still waiting for its answer ({ id, questions }) or null.
 * sinceSec: only a call written after this time (the PTY's start) is open – a session closed while Hermes asked
 * keeps that unanswered row, and its resumed terminal shows no such panel.
 */
export function hermesEntries(rows, sinceSec = 0) {
  const events = [];
  const open = new Map(); // clarify calls without a result yet: id -> { questions, at (ms) }
  let lastUser = -1;
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== 'object') continue;
    const content = typeof r.content === 'string' ? r.content : '';
    if (r.role === 'user') {
      const t = content.trim();
      // 135 e4 (D11): Hermes's own notice (a background process / delegation finished) – a signal of its card, not a
      // message of the user: no bubble, and it neither answers nor abandons a pending question
      if (!t || isHermesNotice(t)) continue;
      lastUser = events.length;
      open.clear(); // a new message answers (or abandons) any earlier question
      events.push({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: t }] } });
    } else if (r.role === 'assistant') {
      const c = [];
      if (content.trim()) c.push({ type: 'text', text: content.trim() });
      const calls = parse(r.tool_calls);
      for (const tc of Array.isArray(calls) ? calls : []) {
        const name = String(tc?.function?.name || tc?.name || 'tool');
        const id = String(tc?.id || tc?.call_id || '') || null;
        let input = parse(tc?.function?.arguments) || {};
        if (name === 'clarify') {
          const qs = clarifyQuestions(input);
          if (id && qs.length && !(Number(r.timestamp) < sinceSec)) open.set(id, { questions: qs, at: Math.round(Number(r.timestamp) * 1000) || null });
          input = { description: qs.map((q) => q.question).join(' · ') || 'question' };
        }
        c.push({ type: 'tool_use', id, name, input });
      }
      if (c.length) events.push({ type: 'assistant', message: { content: c } });
    } else if (r.role === 'tool') {
      const id = r.tool_call_id ? String(r.tool_call_id) : null;
      if (id) open.delete(id);
      const o = parse(content);
      const isError = !!o && typeof o === 'object' && (o.status === 'error' || (o.error != null && o.output == null && o.responses == null));
      events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, name: r.tool_name || undefined, content: content.slice(0, 300), is_error: isError }] } });
    }
  }
  const pend = [...open.entries()].at(-1);
  const question = pend && lastUser >= 0 ? { id: pend[0], questions: pend[1].questions, ...(pend[1].at ? { at: pend[1].at } : {}) } : null;
  // the open question is the card under the messages – not also a tool line above it
  const shown = !question ? events : events.map((ev) => (ev.type === 'assistant' ? { ...ev, message: { content: ev.message.content.filter((c) => c.type !== 'tool_use' || c.id !== question.id) } } : ev)).filter((ev) => ev.type !== 'assistant' || ev.message.content.length);
  return { entries: chatEntries(shown), question };
}

/**
 * The Messages answer for a live Hermes PTY (shape of chat.sessionMessages for Claude, source 'hermes'), or
 * { ok, source:'text', reason } when its conversation cannot be read (no sqlite3, no session found yet).
 * The parsed rows are cached on info.hermesCache (re-read when state.db / its WAL change or the session id does).
 */
export async function hermesSessionMessages(info, since = 0) {
  const home = hermesHome();
  const live = liveHermesSession(info, home);
  if (!live) return { ok: true, source: 'text', reason: 'no Hermes session found for this terminal yet' };
  const c = (info.hermesCache ||= { sid: null, key: '', entries: [], question: null, firstKey: null, rowsKey: '' });
  const key = `${live.id}|${statKey(path.join(home, 'state.db'))}|${statKey(path.join(home, 'state.db-wal'))}`;
  if (key !== c.key) {
    // concurrent callers (the Inbox poll, a second viewer) share one read of a key – two parallel reads opened
    // state.db at once, one of them could fail, and the last to finish stored its empty sub-agent rows under the key
    let job = loads.get(c);
    if (!job || job.key !== key) {
      job = { key, p: loadHermesCache(c, info, home, live.id, key) };
      loads.set(c, job);
      job.p.finally(() => loads.get(c) === job && loads.delete(c)).catch(() => {});
    }
    if (!(await job.p)) return { ok: true, source: 'text', reason: 'Hermes’s state.db could not be read (is sqlite3 installed?)' };
  }
  const all = c.entries;
  let next = all.length;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].role === 'user') {
      next = i;
      break;
    }
  }
  const from = Math.max(0, Math.min(Number(since) || 0, all.length));
  // "working" only once this session's rows moved while this terminal ran – a resumed session that ended mid-turn is not busy
  if (c.firstKey === null) c.firstKey = c.rowsKey;
  const moved = c.rowsKey !== c.firstKey;
  return { ok: true, source: 'hermes', found: true, sessionId: live.id, from, entries: all.slice(from), next, total: all.length, working: !!c.question || (moved && turnInProgress(all)), question: c.question, moved, ...hermesBg(c.entries, c.subData, live.id, true) };
}

/** In-flight cache reads per info.hermesCache (kept out of the cache object itself: info may be serialized). */
const loads = new WeakMap();

/** Reads the rows (and sub-agent rows) of one key into the cache c. → false when state.db could not be read. */
async function loadHermesCache(c, info, home, sid, key) {
  const rows = await readHermesRows(home, sid);
  if (!rows) return false;
  const h = hermesEntries(rows, (Number(info.startedAt) || 0) / 1000 - START_MARGIN_S);
  if (c.sid !== sid) c.firstKey = null; // another session (/new): "working" counts from now
  // its sub-agents (delegate_task) – re-read with the rows, stored together with the key (a concurrent call
  // never sees the new key with old sub-agent rows); states: on every call (staleness). A failed sub-agent read keeps
  // the key unset, so the next call reads again instead of caching "no sub-agents".
  const wantSub = h.entries.some((e) => e.agent?.hermes || e.shell); // also its background processes
  const subData = wantSub ? await hermesSubagentData(home, sid) : null;
  Object.assign(c, { sid, key: wantSub && !subData ? '' : key, entries: h.entries, question: h.question, rowsKey: `${rows.length}:${rows.at(-1)?.id ?? 0}`, subData });
  return true;
}

/** the rows subagentQueries asks for (the optional tables of a newer Hermes → [] when missing), or null. */
export async function hermesSubagentData(home, sid) {
  let qs;
  try {
    qs = subagentQueries(sid);
  } catch {
    return null;
  }
  // one after another: parallel read-only opens of a WAL database can fail while its -shm file is created
  const data = {};
  for (const [name, q] of Object.entries(qs)) {
    const rows = await hermesQuery(home, q);
    if (!rows && !OPTIONAL_QUERIES.has(name)) return null;
    data[name] = rows || [];
  }
  return data;
}

const MAX_DEPTH = 4; // nested sub-agents: how far up a sub-agent's parents are followed to reach the PTY's session
/**
 * the read-only view of one sub-agent of a live Hermes PTY (shape of subagents.js subagentThread): its prompt,
 * messages and tools, its own sub-agents' cards. agentId = the sub-agent's Hermes session id; it must descend from the
 * PTY's own session (checked in state.db), so the page cannot read any other session by id.
 */
export async function hermesSubagentThread(info, agentId) {
  const home = hermesHome();
  const live = liveHermesSession(info, home);
  if (!live) return { ok: false, error: 'no Hermes session found for this terminal yet' };
  if (!SID.test(String(agentId || '')) || agentId === live.id) return { ok: false, error: 'invalid sub-agent id' };
  // its parent chain up to the PTY's session
  let parent = null;
  let cur = agentId;
  for (let d = 0; d < MAX_DEPTH; d++) {
    const row = (await hermesQuery(home, sessionRowQuery(cur)))?.[0];
    if (!row || row.source !== 'subagent' || !SID.test(String(row.parent_session_id || ''))) break;
    if (d === 0) parent = String(row.parent_session_id);
    if (row.parent_session_id === live.id) {
      cur = null;
      break;
    }
    cur = String(row.parent_session_id);
  }
  if (cur !== null || !parent) return { ok: false, error: 'no such sub-agent in this session' };
  // its card: among its parent's delegate_task calls
  let parentEntries;
  if (parent === live.id && info.hermesCache?.sid === live.id) parentEntries = info.hermesCache.entries;
  else parentEntries = hermesEntries((await readHermesRows(home, parent)) || []).entries;
  const card = hermesSubagentStates(parentEntries, await hermesSubagentData(home, parent), { live: true }).find((s) => s.agentId === agentId);
  const rows = await readHermesRows(home, agentId);
  if (!rows) return { ok: false, error: 'Hermes’s state.db could not be read' };
  const entries = hermesEntries(rows).entries;
  const running = card ? card.state === 'running' : false;
  const subData = entries.some((e) => e.agent?.hermes || e.shell) ? await hermesSubagentData(home, agentId) : null;
  return {
    ok: true,
    agentId,
    id: card?.id || null,
    type: card?.type || 'task',
    description: card?.description || '',
    state: card?.state || 'stopped',
    background: !!card?.background,
    startedAt: card?.startedAt || null,
    endedAt: card?.endedAt || null,
    steps: card?.steps ?? null,
    entries,
    working: running,
    ...hermesBg(entries, subData, agentId, running),
  };
}
/** the session's background tasks (src/bg/hermes.js) → { bg, subagents (047 e2 cards, older pages) }. */
const hermesBg = (entries, data, sessionId, live) => hermesSessionBg(entries, { data, live, sessionId, alive: liveProcesses(hermesHome()) });
