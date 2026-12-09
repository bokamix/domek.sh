// the Hermes Agent adapter of background work (src/bg) – what Hermes writes into $HERMES_HOME/state.db turned
// into events for the core (fold / settle), one model for every path: a live PTY (rows read with the sqlite3 CLI,
// src/hermes-live.js), an external session and a chat domek.sh started (node:sqlite, src/external.js).
//
// Two kinds of task (checked on Hermes v0.23.x, read-only):
//  - sub-agent (delegate_task, 047 e2 – linking moved here from src/hermes-subagents.js): one card per task of the call,
//    its sub-agent session found by resumable_subagents / the goal in its prompt / start order. Hermes's own per-task
//    status (the call's tool row, async_delegations, a resumable record, an "[ASYNC DELEGATION BATCH COMPLETE …]"
//    notice) is a strong end; what domek.sh infers (the sub-agent session closed, the call answered) is a weak one.
//  - process (`terminal` with background=true → { output: "Background process started", session_id: "proc_…" }):
//    process_manage poll / wait / log rows ("status": "running" | "exited" …) are progress or its end; with
//    notify_on_complete Hermes writes a user row "[IMPORTANT: Background process proc_… completed normally (exit code 0)."
//    (or "terminated by …", "exited"); without it there is no end at all – a quiet process is `unknown`, never
//    "running" for good (D12). ~/.hermes/processes.json (Hermes's checkpoint of live processes) says one still runs.
// Hermes's notices ("[IMPORTANT: …", "[ASYNC DELEGATION BATCH COMPLETE …", heartbeats) are user rows in state.db: they
// are signals here and never a user's bubble or prompt (D11 – isHermesNotice, used by hermes-live / session.js).
//
// Pure: SQL text, rows → events → tasks. The callers run the queries (a session id is checked before it goes in SQL).
import fs from 'node:fs';
import path from 'node:path';
import { fold, settle } from './core.js';

export const HERMES_SID = /^[\w.:-]{4,200}$/;
export const DELEGATE_TOOL = 'delegate_task';
/** Not closed and no status: still running while it moved within this time (a live parent: longer) – as 047 e2. */
export const STALE_MS = 10 * 60_000;
export const STALE_LIVE_MS = 30 * 60_000;

const parse = (s) => {
  if (s && typeof s === 'object') return s;
  try {
    return JSON.parse(String(s));
  } catch {
    return null;
  }
};
const iso = (sec) => (typeof sec === 'number' && sec > 0 ? new Date(sec * 1000).toISOString() : null);
const num = (v) => (v == null || v === '' ? null : Number(v));
const oneLine = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The goals of one delegate_task call's arguments (both shapes) – [] when there is none. */
export function delegateGoals(input) {
  const a = parse(input) || {};
  const list = Array.isArray(a.tasks) ? a.tasks.map((t) => (t && typeof t === 'object' ? t.goal : t)) : [a.goal];
  return list.filter((g) => typeof g === 'string' && g.trim()).map((g) => g.trim());
}

// ---------- notices (D11) ----------

/** Hermes's own notices to the agent (tui_gateway / process_registry_notifications.py; its timeline's _SYNTHETIC_PROMPT). */
export const NOTICE_RE = /^\s*(?:\[IMPORTANT: |\[ASYNC (?:DELEGATION )?(?:BATCH )?COMPLETE\b|\[Background process \S+ heartbeat #|A background fan-out of \d+ subagent\(s\) you dispatched earlier has finished\.|A background subagent you dispatched earlier has finished\.)/i;
/** A user row of Hermes that is its notice, not something the user wrote (never a bubble, a prompt or a title). */
export const isHermesNotice = (text) => NOTICE_RE.test(String(text ?? ''));

const PROC_END_RE = /\[IMPORTANT: Background process (proc_[\w-]+) (completed normally|terminated by [^\n(]*|exited|marked lost[^\n(]*) \(exit code (-?\d+|\?)/g;
const PROC_SIGN_RE = /\[(?:IMPORTANT: )?Background process (proc_[\w-]+) (?:matched watch pattern|heartbeat #)/g;
const BATCH_RE = /\[ASYNC (?:DELEGATION )?(?:BATCH )?COMPLETE\s*[—–-]+\s*(deleg_[\w-]+)\]/g;
const BATCH_TASK_RE = /TASK (\d+)\/(\d+):[^\n]*\(status=([\w-]+)/g;

/**
 * One notice row → { procs: events of processes, batches: [{ delegationId, statuses: Map task index → status }] }.
 * A watch match / heartbeat is a sign of life (progress); only a completion notice ends a process.
 */
export function noticeSignals(text, { seq = 0, at = null } = {}) {
  const t = String(text || '');
  const procs = [];
  for (const m of t.matchAll(PROC_END_RE)) {
    const how = m[2];
    const exitCode = /^-?\d+$/.test(m[3]) ? Number(m[3]) : null;
    const status = /^terminated|^marked lost/.test(how) ? 'stopped' : how === 'completed normally' || exitCode === 0 ? 'done' : 'error';
    procs.push({ type: 'end', taskId: m[1], status, exitCode, seq, at });
  }
  for (const m of t.matchAll(PROC_SIGN_RE)) procs.push({ type: 'progress', taskId: m[1], seq, at });
  const batches = [];
  for (const m of t.matchAll(BATCH_RE)) {
    // the unit's own block: from its header to the next header
    const rest = t.slice(m.index + m[0].length);
    const next = rest.search(BATCH_RE);
    const statuses = new Map();
    for (const x of (next >= 0 ? rest.slice(0, next) : rest).matchAll(BATCH_TASK_RE)) statuses.set(Number(x[1]) - 1, x[3]);
    batches.push({ delegationId: m[1], statuses, seq, at });
  }
  return { procs, batches };
}

// ---------- SQL (sid checked here) ----------

const lit = (sid) => {
  if (!HERMES_SID.test(String(sid || ''))) throw new Error('invalid Hermes session id');
  return `'${sid}'`;
};

/**
 * The queries of one session's background work: { children, calls, results, procs, bgCalls, notices } always,
 * { resumable, delegations } optional (tables of a newer Hermes).
 */
export function bgQueries(sid) {
  const s = lit(sid);
  return {
    children: `SELECT s.id, s.started_at, s.ended_at, s.end_reason, s.tool_call_count, s.last_activity_at, (SELECT max(m.timestamp) FROM messages m WHERE m.session_id = s.id) AS last_msg, (SELECT substr(m.content, -1500) FROM messages m WHERE m.session_id = s.id AND m.role = 'user' ORDER BY m.id LIMIT 1) AS prompt_tail FROM sessions s WHERE s.parent_session_id = ${s} AND COALESCE(s.source, 'subagent') = 'subagent' ORDER BY s.started_at, s.id;`,
    calls: `SELECT id, timestamp, tool_calls FROM messages WHERE session_id = ${s} AND role = 'assistant' AND tool_calls LIKE '%${DELEGATE_TOOL}%' AND (active IS NULL OR active = 1) ORDER BY id;`,
    results: `SELECT id, tool_call_id, substr(content, 1, 200000) AS content FROM messages WHERE session_id = ${s} AND role = 'tool' AND tool_name = '${DELEGATE_TOOL}' ORDER BY id;`,
    // processes: every tool row that names a proc_… id (start, poll / wait / log / kill – also inside a tool_call)
    procs: `SELECT id, timestamp, tool_call_id, json_extract(content, '$.session_id') AS proc, json_extract(content, '$.output') AS output, json_extract(content, '$.status') AS status, json_extract(content, '$.exit_code') AS exit_code, json_extract(content, '$.command') AS command FROM messages WHERE session_id = ${s} AND role = 'tool' AND content LIKE '%proc\\_%' ESCAPE '\\' AND json_valid(content) AND json_type(content) = 'object' AND (active IS NULL OR active = 1) ORDER BY id;`,
    bgCalls: `SELECT id, timestamp, tool_calls FROM messages WHERE session_id = ${s} AND role = 'assistant' AND tool_calls LIKE '%background%' AND (active IS NULL OR active = 1) ORDER BY id;`,
    notices: `SELECT id, timestamp, substr(content, 1, 60000) AS content FROM messages WHERE session_id = ${s} AND role = 'user' AND (content LIKE '%[IMPORTANT: %' OR content LIKE '%[ASYNC %' OR content LIKE '%[Background process %') ORDER BY id;`,
    resumable: `SELECT subagent_id, state, json_extract(record_json, '$.session_id') AS session_id, json_extract(record_json, '$.delegation_id') AS delegation_id, json_extract(record_json, '$.outcome') AS outcome FROM resumable_subagents WHERE json_extract(record_json, '$.session_id') IN (SELECT id FROM sessions WHERE parent_session_id = ${s});`,
    delegations: `SELECT d.delegation_id, d.state, (SELECT json_group_array(json_object('i', json_extract(r.value, '$.task_index'), 's', json_extract(r.value, '$.status'))) FROM json_each(CASE WHEN json_valid(d.result_json) THEN d.result_json ELSE '{}' END, '$.results') r) AS statuses FROM async_delegations d WHERE d.parent_session_id = ${s};`,
  };
}
export const OPTIONAL_BG_QUERIES = new Set(['resumable', 'delegations']);

// ---------- calls ----------

/** The calls of one assistant row's tool_calls, with a tool_call meta-call unwrapped: [{ id, name, args }]. */
export function callsOf(toolCalls) {
  const out = [];
  for (const tc of Array.isArray(parse(toolCalls)) ? parse(toolCalls) : []) {
    const name = String(tc?.function?.name || tc?.name || '');
    const id = String(tc?.id || tc?.call_id || '');
    const args = parse(tc?.function?.arguments ?? tc?.arguments) || {};
    if (name === 'tool_call' && Array.isArray(args.calls)) for (const c of args.calls) out.push({ id, name: String(c?.name || ''), args: parse(c?.arguments) || {}, wrapped: true });
    else out.push({ id, name, args });
  }
  return out;
}
/** A `terminal` call that starts a background process → { command, notify } (also inside a tool_call), else null. */
export function backgroundCall(name, input) {
  const a = parse(input) || {};
  if (name === 'tool_call' && Array.isArray(a.calls)) {
    for (const c of a.calls) {
      const b = backgroundCall(String(c?.name || ''), c?.arguments);
      if (b) return b;
    }
    return null;
  }
  if (name !== 'terminal' || (a.background !== true && a.background !== 'true')) return null;
  return { command: String(a.command || ''), notify: a.notify_on_complete === true || a.notify === true || Array.isArray(a.notify) || Array.isArray(a.watch_patterns) };
}

// ---------- processes ----------

/** Process events of one session's rows (bgQueries procs / bgCalls / notices). */
export function processEvents(data) {
  const calls = new Map(); // tool call id → { command, notify }
  for (const r of data?.bgCalls || []) for (const c of callsOf(r.tool_calls)) {
    const b = backgroundCall(c.name, c.args);
    if (b && c.id && !calls.has(c.id)) calls.set(c.id, b);
  }
  const events = [];
  for (const r of data?.procs || []) {
    const proc = String(r.proc || '');
    if (!/^proc_[\w-]+$/.test(proc)) continue;
    const at = iso(num(r.timestamp));
    const seq = Number(r.id) || 0;
    const alias = r.tool_call_id ? String(r.tool_call_id) : undefined;
    if (/^Background process started/i.test(String(r.output || ''))) {
      const c = alias ? calls.get(alias) : null;
      // no description of its own: the command is its title (the card shows it once)
      events.push({ type: 'start', taskId: proc, kind: 'process', alias, seq, at, command: c?.command || '', description: c?.command ? oneLine(c.command, 600) : '', background: true });
      continue;
    }
    const st = String(r.status || '').toLowerCase();
    const exitCode = r.exit_code == null || r.exit_code === '' ? null : Number(r.exit_code);
    if (st === 'running') events.push({ type: 'progress', taskId: proc, seq, at });
    else if (/^(exited|finished|completed|done)$/.test(st)) events.push({ type: 'end', taskId: proc, status: exitCode == null || exitCode === 0 ? 'done' : 'error', exitCode, seq, at });
    else if (/^(killed|terminated|stopped|cancell?ed|lost)$/.test(st)) events.push({ type: 'end', taskId: proc, status: 'stopped', exitCode, seq, at });
  }
  for (const r of data?.notices || []) events.push(...noticeSignals(r.content, { seq: Number(r.id) || 0, at: iso(num(r.timestamp)) }).procs);
  return events;
}

/** proc ids Hermes's checkpoint ($HERMES_HOME/processes.json) lists with a pid that is alive. */
export function liveProcesses(home) {
  const out = new Set();
  if (!home) return out;
  let list;
  try {
    list = JSON.parse(fs.readFileSync(path.join(home, 'processes.json'), 'utf8'));
  } catch {
    return out;
  }
  // a pid is alive (kill 0; another user's: EPERM counts) – the checkpoint is stale once its owner (the Hermes that
  // wrote it) is gone, and a pid may be reused: both the process and its owner must live
  const alive = (v) => {
    const pid = Number(v);
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e?.code === 'EPERM';
    }
  };
  for (const p of Array.isArray(list) ? list : []) {
    if (!p || !/^proc_[\w-]+$/.test(String(p.session_id || ''))) continue;
    if (alive(p.pid) && (p.owner_pid == null || alive(p.owner_pid))) out.add(String(p.session_id));
  }
  return out;
}

/** The process tasks of one session (the model). opts: { live, now, alive: Set of live proc ids } */
export function processTasks(data, { live = false, now = Date.now(), alive = new Set(), sessionId = null } = {}) {
  const out = [];
  for (const t of fold(processEvents(data), 'hermes').values()) {
    t.key = `hermes:${sessionId ? `${sessionId}:` : ''}${t.taskId}`;
    t.view = null; // no output file of Hermes's own to show (process_manage log lives in its memory)
    if (!t.ended && alive.has(t.taskId)) {
      t.state = 'running';
      t.why += ':processes.json';
    } else {
      // no end: running while the session lives and the process was heard of lately, else nobody knows – Hermes may
      // well have killed it with its session, or it still runs SILENTLY (no notify_on_complete): `unknown`, never stopped
      settle(t, { live, now, movedAt: Date.parse(t.lastSignalAt || '') || null, liveMs: STALE_LIVE_MS, staleMs: 0, liveWithoutSign: false, quietLive: 'unknown' });
      if (t.state === 'stopped' && !t.ended) t.state = 'unknown';
    }
    out.push(t);
  }
  return out;
}

// ---------- sub-agents (delegate_task, 047 e2) ----------

const RUNNING = new Set(['running', 'dispatched', 'pending', 'queued', 'started', 'in_progress']);
const STOPPED = new Set(['interrupted', 'cancelled', 'canceled', 'killed', 'stopped', 'aborted']);
const DONE = new Set(['completed', 'complete', 'success', 'succeeded', 'done', 'ok', 'max_iterations', 'truncated']);
/** Hermes's status of a task → the card's state (unknown → error, like a failure). */
export const statusState = (st) => {
  const v = String(st || '').toLowerCase();
  return RUNNING.has(v) ? 'running' : STOPPED.has(v) ? 'stopped' : DONE.has(v) ? 'done' : 'error';
};
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
/** The prompt of a sub-agent ends with its goal ("…TASK:\n<goal>") – the goal's start (or its end, when long) is in it. */
function goalIn(tail, goal) {
  const g = norm(goal);
  if (!g) return false;
  const key = g.length > 120 ? g.slice(-120) : g;
  return norm(tail).includes(key);
}

/** Statuses by task index out of a delegate_task tool row (also a truncated / spilled one: regex, never JSON). */
function resultInfo(content) {
  const t = String(content || '');
  const statuses = new Map();
  for (const m of t.matchAll(/"task_index"\s*:\s*(\d+)\s*,\s*"status"\s*:\s*"([\w-]+)"/g)) statuses.set(Number(m[1]), m[2]);
  return { delegationId: /"delegation_id"\s*:\s*"([\w.:-]+)"/.exec(t)?.[1] || null, background: /"mode"\s*:\s*"background"/.test(t), dispatched: /^\s*\{\s*"status"\s*:\s*"dispatched"/.test(t), statuses };
}

/** delegate_task calls of the rows linked to their sub-agent sessions → Map call id → { call, slots, res, deleg }. */
function linkDelegations(data) {
  const calls = [];
  for (const r of data.calls || []) {
    const list = parse(r.tool_calls);
    for (const tc of Array.isArray(list) ? list : []) {
      const name = String(tc?.function?.name || tc?.name || '');
      const id = String(tc?.id || tc?.call_id || '');
      if (name === DELEGATE_TOOL && id) calls.push({ id, row: Number(r.id) || 0, ts: Number(r.timestamp) || 0, goals: delegateGoals(tc?.function?.arguments ?? tc?.arguments) });
    }
  }
  const results = new Map((data.results || []).filter((r) => r?.tool_call_id).map((r) => [String(r.tool_call_id), { ...resultInfo(r.content), row: Number(r.id) || 0 }]));
  const delegations = new Map();
  for (const d of data.delegations || []) {
    const st = new Map();
    for (const x of parse(d.statuses) || []) if (x && x.i != null && x.s) st.set(Number(x.i), String(x.s));
    delegations.set(String(d.delegation_id), { state: String(d.state || ''), statuses: st });
  }
  // an "[ASYNC DELEGATION BATCH COMPLETE — deleg_…]" notice: the statuses of its unit (a call's units report separately)
  const batches = new Map();
  for (const r of data.notices || []) {
    for (const b of noticeSignals(r.content, { seq: Number(r.id) || 0 }).batches) {
      const m = batches.get(b.delegationId) || new Map();
      for (const [i, s] of b.statuses) m.set(i, { status: s, seq: b.seq });
      batches.set(b.delegationId, m);
    }
  }
  const resumable = new Map();
  for (const r of data.resumable || []) {
    const m = /^sa-(\d+)-/.exec(String(r.subagent_id || ''));
    if (r.session_id) resumable.set(String(r.session_id), { index: m ? Number(m[1]) : null, delegationId: r.delegation_id ? String(r.delegation_id) : null, outcome: r.outcome ? String(r.outcome) : null });
  }
  const children = (data.children || []).filter((c) => c && HERMES_SID.test(String(c.id || '')));
  const used = new Set();
  const linked = new Map();
  calls.forEach((call, k) => {
    const n = Math.max(1, call.goals.length);
    const slots = new Array(n).fill(null);
    const next = calls.slice(k + 1).find((c) => c.ts > call.ts)?.ts ?? Infinity;
    const take = (i, c) => {
      slots[i] = c;
      used.add(c.id);
    };
    const res = results.get(call.id);
    // 1. Hermes's own record: delegation id + task index
    const deleg = res?.delegationId;
    for (const c of children) {
      const r = resumable.get(String(c.id));
      if (used.has(c.id) || !r || r.index == null || r.index >= n || slots[r.index]) continue;
      const inWindow = c.started_at >= call.ts - 2 && c.started_at < next;
      if ((deleg && r.delegationId === deleg) || (!deleg && inWindow)) take(r.index, c);
    }
    // 2. started around this call: the goal at the end of its prompt, then (same count only) the start order
    const cand = children.filter((c) => !used.has(c.id) && Number(c.started_at) >= call.ts - 2 && Number(c.started_at) < next);
    for (const c of cand) {
      const i = slots.findIndex((s, j) => !s && goalIn(c.prompt_tail, call.goals[j]));
      if (i >= 0) take(i, c);
    }
    const rest = cand.filter((c) => !used.has(c.id));
    const empty = slots.map((s, i) => (s ? -1 : i)).filter((i) => i >= 0);
    if (rest.length && rest.length === empty.length) rest.forEach((c, j) => take(empty[j], c));
    linked.set(call.id, { call, slots, res, deleg: deleg ? delegations.get(deleg) : null, batch: deleg ? batches.get(deleg) : null });
  });
  return { linked, resumable };
}

/**
 * The sub-agent tasks (the model) of every delegate_task card among `entries` (chatEntries of a Hermes session:
 * delegate_task entries with e.agent.hermes). data: the rows of bgQueries (null → []). live: the parent session runs.
 * Each task also carries the 047 card fields (id, agentId, type, steps) – hermesSubagentStates maps them back.
 */
export function delegationTasks(entries, data, { live = false, now = Date.now(), sessionId = null } = {}) {
  const cards = (entries || []).filter((e) => e?.type === 'tool' && e.agent?.hermes && e.agent.id);
  if (!cards.length || !data) return [];
  const { linked, resumable } = linkDelegations(data);
  const out = [];
  for (const e of cards) {
    const tasks = e.agent.tasks?.length ? e.agent.tasks : [{ id: e.agent.id, type: e.agent.type, description: e.agent.description }];
    const l = linked.get(e.agent.id);
    tasks.forEach((t, i) => {
      const child = l?.slots[i] || null;
      const res = l?.res;
      const background = !!(e.agent.background || res?.background || res?.dispatched || l?.deleg);
      const rec = child ? resumable.get(String(child.id)) : null;
      const at0 = l ? l.call.row : 0;
      const ev = [{ type: 'start', taskId: t.id, kind: 'subagent', alias: t.id, seq: at0, at: iso(num(child?.started_at)), description: t.description, background }];
      // Hermes's own status of the task (strong): its call's result, the delegation's record, a batch notice, the
      // resumable record – in that order of trust (the first one known wins, as 047 e2)
      const batch = l?.batch?.get(i);
      const status = res?.statuses.get(i) || l?.deleg?.statuses.get(i) || batch?.status || (rec?.outcome && !RUNNING.has(rec.outcome.toLowerCase()) ? rec.outcome : null);
      const endSeq = res?.row || batch?.seq || at0 + 1;
      if (status && statusState(status) !== 'running') ev.push({ type: 'end', taskId: t.id, status: statusState(status), seq: endSeq });
      // what domek.sh infers (weak): the sub-agent's session closed; without a sub-agent: the call answered / failed
      if (child?.ended_at) {
        const why = String(child.end_reason || '');
        ev.push({ type: 'end', taskId: t.id, status: /error|fail/i.test(why) ? 'error' : /interrupt|cancel|kill|stop/i.test(why) ? 'stopped' : 'done', seq: endSeq + 1, weak: true });
      } else if (!child) {
        if (e.ok === false) ev.push({ type: 'end', taskId: t.id, status: 'error', seq: endSeq + 1, weak: true });
        else if (e.ok === true && !background) ev.push({ type: 'end', taskId: t.id, status: 'done', seq: endSeq + 1, weak: true });
        else if (l?.deleg && statusState(l.deleg.state) !== 'running') ev.push({ type: 'end', taskId: t.id, status: statusState(l.deleg.state), seq: endSeq + 1, weak: true });
      }
      const task = fold(ev, 'hermes').get(t.id);
      // no end: running while it moved lately (a live parent: longer), else unknown (a live parent) / stopped
      const last = child ? Math.max(num(child.last_msg) || 0, num(child.last_activity_at) || 0, num(child.started_at) || 0) : l ? l.call.ts : null;
      settle(task, { live, now, movedAt: last ? last * 1000 : null, liveMs: STALE_LIVE_MS, staleMs: child ? STALE_MS : 0, liveWithoutSign: false, quietLive: 'unknown' });
      Object.assign(task, {
        // Hermes's own id of the task is its sub-agent session (none linked: no id – the card's call id is the anchor)
        key: `hermes:${sessionId ? `${sessionId}:` : ''}${child ? String(child.id) : t.id}`,
        taskId: child ? String(child.id) : null,
        id: t.id,
        agentId: child ? String(child.id) : null,
        view: child ? String(child.id) : null,
        type: t.type,
        startedAt: iso(num(child?.started_at)),
        endedAt: task.state === 'running' ? null : iso(num(child?.ended_at)) || iso(num(child?.last_msg)),
        steps: child && child.tool_call_count != null ? Number(child.tool_call_count) : null,
      });
      out.push(task);
    });
  }
  return out;
}

/** A sub-agent task → the 047 e2 card (subagents of the older pages). */
export const delegationCard = (t) => ({ id: t.id, agentId: t.agentId, type: t.type, description: t.description, state: t.state, background: !!t.background, startedAt: t.startedAt, endedAt: t.endedAt, steps: t.steps });

/**
 * Every background task of one Hermes session (the model): sub-agents, then processes – only those with a card among
 * `entries` (a chat's own stream may hold fewer turns than the session's rows; like the sub-agents' cards).
 */
export function hermesTasks(entries, data, opts = {}) {
  const shells = new Set((entries || []).filter((e) => e?.type === 'tool' && e.shell?.id).map((e) => e.shell.id));
  return [...delegationTasks(entries, data, opts), ...(shells.size ? processTasks(data, opts).filter((t) => t.aliases.some((a) => shells.has(a))) : [])];
}
