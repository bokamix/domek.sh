// 246 e2: when an agent really worked in a session – counted afterwards from the times the agents already write into
// their own conversation files. Nothing is recorded for it and no model is called.
//
// A turn = from your message (or whatever started the agent: a finished background task, another agent's message) to the
// agent's answer. Not counted: the time between an answer and the next message, the time a question of the agent waits
// (AskUserQuestion, a plan to accept, Hermes' clarify), and any gap over MAX_GAP_MS between two lines of one turn
// (a sleeping computer, a permission nobody answered). A turn without an end counts to its last line.
// Limit: a permission question answered within MAX_GAP_MS looks like work – the files do not tell them apart.
//
// Sources, per session (its conversations: sessionId + sessionIds – the ones before a /clear):
//   Claude Code  <config>/projects/*/<id>.jsonl and <id>/subagents/agent-*.jsonl (background agents work on after the
//                main conversation answered; time at which several work at once counts once per session)
//   Hermes       state.db messages.timestamp (the session and its children)
//   Antigravity  the transcript's created_at (its sub-agents are conversations of their own – not counted)
//   Codex        the rollout's task_started … task_complete (compressed files older than 7 days are not read)
//
// The files only grow, so each keeps a parser state and only its new bytes are read; a file untouched since the window
// began is not opened. Reads are async in 1 MB pieces: a first look at hundreds of MB must not stop the server.
import fs from 'node:fs';
import path from 'node:path';
import { claudeProjectsRoot, hermesWorkRows } from './external-readers.js';
import { transcriptPathOf } from '../agents/antigravity-live.js';
import { findRollout } from '../agents/codex-live.js';
import { subagentsDir } from '../bg/claude.js';

export const MAX_GAP_MS = 10 * 60e3;
const CHUNK = 1024 * 1024;

// ---------- pure: lines → stretches of work ----------

/** The state of one conversation file: segs = [[from, to]…] in the order written. */
export const newTurns = () => ({ segs: [], open: false, worked: false, id: null });

/**
 * One line of a conversation, fed in order. e: { t, k, id? } – k:
 *   prompt  the user's message: a new turn, the time before it is never work
 *   soft    something that starts a turn when none runs, and is part of the running one otherwise
 *   work    the agent (its text, a tool call, a tool's result)
 *   end     the agent's last line of a turn, or a question to the user; more lines of the same message (id) still belong
 *   stop    the turn is over (no time of its own)
 */
export function feedTurn(s, e) {
  if (!e) return s;
  if (e.k === 'stop') {
    s.open = false;
    return s;
  }
  if (!Number.isFinite(e.t)) return s;
  const last = s.segs.at(-1);
  const sameMessage = !s.open && e.id && e.id === s.id;
  const goesOn = last && (s.open || sameMessage) && e.k !== 'prompt' && !(e.k === 'soft' && !s.worked) && e.t - last[1] <= MAX_GAP_MS;
  if (goesOn) last[1] = Math.max(last[1], e.t);
  else s.segs.push([e.t, e.t]);
  const agent = e.k === 'work' || e.k === 'end';
  s.worked = agent || (!!goesOn && s.worked);
  s.open = e.k !== 'end' && !(sameMessage && goesOn);
  if (agent) s.id = e.id || null;
  return s;
}

/** Stretches in any order, overlapping or not → sorted, merged, without empty ones. */
export function mergeSpans(spans) {
  const out = [];
  for (const [a, b] of [...(spans || [])].filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** spans without the parts inside cuts (both merged first). */
export function cutSpans(spans, cuts) {
  let out = mergeSpans(spans);
  for (const [c, d] of mergeSpans(cuts)) out = out.flatMap(([a, b]) => (d <= a || c >= b ? [[a, b]] : [[a, c], [d, b]].filter(([x, y]) => y > x)));
  return out;
}

const time = (v) => (typeof v === 'string' ? Date.parse(v) : NaN);
const INTERRUPTED = /^\s*\[(Request interrupted by user|Request cancelled by user|Interrupted by user)/i;
const ASKS = new Set(['AskUserQuestion', 'ExitPlanMode']);

/** One line of a Claude Code transcript (main or sub-agent) → an event | null. */
export function claudeEvent(ev) {
  if (!ev || typeof ev !== 'object' || ev.forkedFrom) return null; // forkedFrom: a line copied from another conversation
  const t = time(ev.timestamp);
  if (ev.type === 'system') return ev.subtype === 'turn_duration' ? { k: 'stop' } : null;
  if (ev.type === 'attachment') return ev.attachment?.type === 'queued_command' ? { t, k: 'soft' } : null;
  const c = ev.message?.content;
  if (ev.type === 'assistant') {
    const id = ev.message?.id || null;
    const stop = ev.message?.stop_reason;
    const asks = Array.isArray(c) && c.some((x) => x?.type === 'tool_use' && ASKS.has(x.name));
    return { t, id, k: asks || (stop && stop !== 'tool_use' && stop !== 'pause_turn') ? 'end' : 'work' };
  }
  if (ev.type !== 'user') return null;
  if (Array.isArray(c) && c.some((x) => x?.type === 'tool_result')) return { t, k: 'work' };
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.find((x) => x?.type === 'text')?.text : '';
  if (INTERRUPTED.test(text || '')) return { t, k: 'end' };
  return { t, k: ev.isMeta || ev.isCompactSummary || (ev.origin?.kind && ev.origin.kind !== 'human') ? 'soft' : 'prompt' };
}

/** One step of an Antigravity transcript → an event | null. */
export function agyEvent(s) {
  if (!s || typeof s !== 'object') return null;
  const t = time(s.created_at);
  if (s.type === 'USER_INPUT') return { t, k: 'prompt' };
  if (s.type === 'SYSTEM_MESSAGE') return { t, k: 'soft' };
  if (s.type === 'PLANNER_RESPONSE') return { t, k: Array.isArray(s.tool_calls) && s.tool_calls.length ? 'work' : 'end' };
  return { t, k: 'work' };
}

/** One line of a Codex rollout → an event | null. */
export function codexEvent(l) {
  const t = time(l?.timestamp);
  const p = l?.payload?.type;
  if (l?.type === 'event_msg') {
    if (p === 'task_started' || p === 'turn_started') return { t, k: 'prompt' };
    if (p === 'task_complete' || p === 'turn_complete' || p === 'turn_aborted') return { t, k: 'end' };
  }
  // the messages codex writes around a turn (its context, the user's text) are not work
  return l?.type === 'response_item' && !(p === 'message' && l.payload.role !== 'assistant') ? { t, k: 'work' } : null;
}

/** One row of Hermes' messages ({ role, timestamp (s), calls, asks }) → an event | null. */
export function hermesEvent(m) {
  const t = typeof m?.timestamp === 'number' ? m.timestamp * 1000 : NaN;
  if (m?.role === 'user') return { t, k: 'prompt' };
  if (m?.role === 'assistant') return { t, k: m.calls && !m.asks ? 'work' : 'end' };
  return m?.role === 'tool' ? { t, k: 'work' } : null;
}

// ---------- reading ----------

const files = new Map(); // path → { ino, size, mtimeMs, rest, turns }

/** The stretches of one JSONL file; [] when it was not touched since `since` or is not there. */
async function fileSpans(file, toEvent, since, seen) {
  let st;
  try {
    st = await fs.promises.stat(file);
  } catch {
    return [];
  }
  if (!st.isFile() || st.mtimeMs < since) return [];
  seen.add(file);
  let c = files.get(file);
  if (c && c.ino === st.ino && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.turns.segs;
  if (!c || c.ino !== st.ino || st.size <= c.size) c = { ino: st.ino, size: 0, rest: Buffer.alloc(0), turns: newTurns() }; // new, or written anew
  files.delete(file); // kept only when read to the end
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    while (c.size < st.size) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, st.size - c.size));
      const { bytesRead } = await fh.read(buf, 0, buf.length, c.size);
      if (!bytesRead) break;
      c.size += bytesRead;
      const got = buf.subarray(0, bytesRead);
      const nl = got.lastIndexOf(10);
      if (nl < 0) {
        c.rest = Buffer.concat([c.rest, got]);
        continue;
      }
      const text = Buffer.concat([c.rest, got.subarray(0, nl)]).toString('utf8');
      c.rest = Buffer.from(got.subarray(nl + 1));
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          feedTurn(c.turns, toEvent(JSON.parse(line)));
        } catch {}
      }
    }
    c.mtimeMs = st.mtimeMs;
    files.set(file, c);
  } catch {
  } finally {
    await fh?.close().catch(() => {});
  }
  return c.turns.segs;
}

/** Claude conversation id → its transcripts, from one listing of every project folder. null: no such folder. */
async function claudeIndex() {
  const root = claudeProjectsRoot();
  let dirs;
  try {
    dirs = await fs.promises.readdir(root);
  } catch {
    return null;
  }
  const out = new Map();
  for (const d of dirs) {
    const names = await fs.promises.readdir(path.join(root, d)).catch(() => []);
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const id = n.slice(0, -6);
      if (!out.has(id)) out.set(id, []);
      out.get(id).push(path.join(root, d, n));
    }
  }
  return out;
}

async function claudeFiles(index, id) {
  const out = [];
  for (const f of index.get(id) || []) {
    out.push(f);
    const dir = subagentsDir(f);
    for (const n of await fs.promises.readdir(dir).catch(() => [])) if (/^agent-.+\.jsonl$/.test(n)) out.push(path.join(dir, n));
  }
  return out;
}

/** The raw stretches of one conversation, or null when its times cannot be read. */
async function conversation(agent, id, ctx) {
  if (agent === 'claude') {
    ctx.claude ??= claudeIndex();
    const index = await ctx.claude;
    if (!index) return null;
    const out = [];
    for (const f of await claudeFiles(index, id)) out.push(...(await fileSpans(f, claudeEvent, ctx.since, ctx.seen)));
    return out; // no file: nothing was ever said there
  }
  if (agent === 'antigravity') {
    const f = transcriptPathOf(id);
    return f ? fileSpans(f, agyEvent, ctx.since, ctx.seen) : null;
  }
  if (agent === 'codex') {
    const f = findRollout(id);
    return f && f.endsWith('.jsonl') ? fileSpans(f, codexEvent, ctx.since, ctx.seen) : null;
  }
  if (agent === 'hermes') {
    const rows = hermesWorkRows(id, ctx.since / 1000);
    if (!rows) return null;
    const by = new Map();
    for (const m of rows) {
      if (!by.has(m.session_id)) by.set(m.session_id, newTurns());
      feedTurn(by.get(m.session_id), hermesEvent(m));
    }
    return [...by.values()].flatMap((s) => s.segs);
  }
  return null;
}

/**
 * Usage records (src/core/usage.js) → Map(record id → [[from, to]…] | null) for the sessions and chats open at some
 * point after `since`; null = this session's times cannot be read (never replaced by the time it was open).
 * The same work is counted once: a conversation held by two entries, the copied history of a branch (the same turn, to
 * the millisecond), and an automation run whose conversation was continued as a session (the run has its own hours).
 */
export async function workSpans(records, { since, now = Date.now() } = {}) {
  const out = new Map();
  const ctx = { since, seen: new Set(), claude: null };
  const runs = new Map(); // conversation → the automation runs in it
  for (const r of records || []) {
    if (r?.kind !== 'task' || r.start == null) continue;
    for (const id of r.sessions || []) runs.set(id, [...(runs.get(id) || []), [r.start, r.end ?? now]]);
  }
  const taken = new Set();
  const turns = new Set();
  // the oldest entry first, so a branch gives way to the conversation it was made from
  const list = (records || []).filter((r) => r && r.id && r.kind !== 'task' && (r.open || (r.end ?? r.at) >= since)).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const r of list) {
    if (!r.sessions?.length) {
      out.set(r.id, null);
      continue;
    }
    const spans = [];
    let unread = 0;
    for (const id of r.sessions) {
      const k = `${r.agent}\n${id}`;
      if (taken.has(k)) continue;
      taken.add(k);
      const raw = await conversation(r.agent, id, ctx);
      if (!raw) {
        unread++;
        continue;
      }
      const fresh = raw.filter(([a, b]) => b > a && !turns.has(`${a}-${b}`));
      for (const [a, b] of fresh) turns.add(`${a}-${b}`);
      spans.push(...cutSpans(fresh, runs.get(id) || []));
    }
    out.set(r.id, unread && !spans.length ? null : mergeSpans(spans));
  }
  for (const f of files.keys()) if (!ctx.seen.has(f)) files.delete(f);
  return out;
}

/** For tests: forget the files read. */
export function _resetWorkCache() {
  files.clear();
}
