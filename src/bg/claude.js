// the Claude Code adapter of the background-work module – sub-agents (047) and background commands (133).
// It turns what Claude Code writes into events of src/bg/core.js; the rules of 047 / 109 / 133 / 136 live here, once:
//   – a <task-notification> is bound by its <task-id> (agentId / backgroundTaskId) or else by its <tool-use-id>; the
//     later one wins (seq = line of the transcript); "completed" + "…waiting on its own background work" = waiting (109),
//     unless its <result> says the report was delivered (SubagentHandback) – then done (167); a waiting one quiet for
//     WAIT_STALE_LIVE_MS in a live session: unknown (167, as a quiet command of 133);
//   – a block naming several <task-id> (a restart: "2 background agents didn't finish…") ends every one of them (D5);
//   – SendMessage that resumes a sub-agent (toolUseResult.resumedAgentId) makes it work again until its next notice (D3);
//   – meta.finished / meta.stoppedByUser (subagents/agent-<id>.meta.json) end a task with no end yet; against an interim
//     notice only when written clearly after it and the sub-agent's file has not grown since (136);
//   – a foreground call ends with its tool_result; TaskStop / KillShell stops a command; neither overrides a notice;
//   – no end: running while the session lives or its file moves (core.settle).
// Where Claude Code keeps them: src/subagents.js and src/shells.js (headers). Signals: session.js fromClaudeTranscript
// (bgSignals). Only reading: paths come from the server's own transcript path and are checked here.

import fs from 'node:fs';
import path from 'node:path';
import { fold, settle } from './core.js';

export const AGENT_ID_RE = /^[0-9a-f]{6,40}$/i;
/** Without a notice and not finished: still running while its file moved within this time (a live parent: longer). */
export const STALE_MS = 10 * 60_000;
export const STALE_LIVE_MS = 30 * 60_000;
/**
 * A waiting sub-agent (109) in a live session: its file quiet this long → unknown (167; a later notice or move revives
 * it). Longer than STALE_LIVE_MS: while it waits on its own background work (tests, a recording) its file does not move.
 */
export const WAIT_STALE_LIVE_MS = 2 * 3600_000;
/** Without a notice and the session not live: a command still runs while its output file moved within this time. */
export const SHELL_STALE_MS = 10 * 60_000;
/** meta.finished counts against an interim notice only when the meta was written clearly after that notice… */
const META_AFTER_MS = 5000;
/** …and the sub-agent's file has not grown since (its last lines come right with the meta: a slack). */
const GROWN_AFTER_MS = 5000;
const NOTICE_STATE = { completed: 'done', failed: 'error', killed: 'stopped', stopped: 'stopped' };
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SESSION_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

/** the later of a card's two notices (by tool_use id, by task id); the task one when equal or of unknown time. */
export function lastNotice(byTool, byTask) {
  if (!byTool) return byTask || null;
  if (!byTask || byTask === byTool) return byTool;
  const a = Date.parse(byTool.at);
  const b = Date.parse(byTask.at);
  return Number.isFinite(a) && Number.isFinite(b) && a > b ? byTool : byTask;
}

// ---------- files of a session (read-only) ----------

/** <session>.jsonl → <session>/subagents */
export const subagentsDir = (transcriptPath) => (transcriptPath ? path.join(path.dirname(transcriptPath), path.basename(transcriptPath, '.jsonl'), 'subagents') : null);

const metaCache = new Map(); // meta file → { mtimeMs, meta }
/** toolUseId → { agentId, meta, mtimeMs } of a subagents folder. */
export function readMetas(dir) {
  const out = new Map();
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const m = /^agent-([0-9a-f]{6,40})\.meta\.json$/i.exec(n);
    if (!m) continue;
    const file = path.join(dir, n);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    let c = metaCache.get(file);
    if (!c || c.mtimeMs !== st.mtimeMs) {
      let meta = null;
      try {
        meta = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {}
      c = { mtimeMs: st.mtimeMs, meta: meta && typeof meta === 'object' ? meta : null };
      if (metaCache.size > 2000) metaCache.clear();
      metaCache.set(file, c);
    }
    if (c.meta && typeof c.meta.toolUseId === 'string') out.set(c.meta.toolUseId, { agentId: m[1], meta: c.meta, mtimeMs: c.mtimeMs });
  }
  return out;
}

const statCache = new Map(); // file → { size, mtimeMs, pos, rest, steps, startedAt, lastAt }
/** A sub-agent's file: steps and times, read incrementally (the files reach megabytes). */
export function agentFileStats(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  let c = statCache.get(file);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c;
  if (!c || st.size < c.pos) c = { size: 0, mtimeMs: 0, pos: 0, rest: Buffer.alloc(0), steps: 0, startedAt: null, lastAt: null };
  if (st.size > c.pos) {
    let buf;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        buf = Buffer.alloc(st.size - c.pos);
        fs.readSync(fd, buf, 0, buf.length, c.pos);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
    const all = c.rest.length ? Buffer.concat([c.rest, buf]) : buf;
    const end = all.lastIndexOf(10);
    c.rest = end < 0 ? all : all.subarray(end + 1);
    if (end >= 0) {
      for (const line of all.subarray(0, end).toString('utf8').split('\n')) {
        // only user / assistant lines matter – the rest (attachments, prompt snapshots) is never parsed
        if (!line.includes('"type":"assistant"') && !line.includes('"type":"user"')) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev?.type !== 'user' && ev?.type !== 'assistant') continue;
        if (typeof ev.timestamp === 'string') {
          c.startedAt ||= ev.timestamp;
          c.lastAt = ev.timestamp;
        }
        if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) c.steps += ev.message.content.filter((x) => x?.type === 'tool_use').length;
      }
    }
    c.pos = st.size;
  }
  c.size = st.size;
  c.mtimeMs = st.mtimeMs;
  if (statCache.size > 2000) statCache.clear();
  statCache.set(file, c);
  return c;
}

/** The output file a transcript names, when it has the shape Claude Code gives it – else null. */
export function outputFileOf(p, taskId) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0') || !TASK_ID_RE.test(String(taskId || ''))) return null;
  const n = path.normalize(p);
  if (n !== p) return null; // no "..", "//" or "./" – the plain path Claude Code writes
  if (path.basename(n) !== `${taskId}.output`) return null;
  const tasks = path.dirname(n);
  if (path.basename(tasks) !== 'tasks' || !SESSION_DIR_RE.test(path.basename(path.dirname(tasks)))) return null;
  return n;
}

/** lstat of a valid output file (a regular file only, no link on the way) or null. */
export function outStat(file) {
  if (!file) return null;
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && fs.realpathSync(file) === file ? st : null;
  } catch {
    return null;
  }
}

// ---------- signals → events ----------

/** the transcript's ordered signals (fromClaudeTranscript(…).bgSignals) – the only source (the older maps are gone). */
const signalsOf = (signals) => (Array.isArray(signals) ? signals : []);

/**
 * The events of `signals` for the tasks [{ key, alias, taskId }] → Map key → events (in order). A notice goes to every
 * task it names by <task-id>, else to the task of its tool_use id (also one of a resuming SendMessage). interim: an
 * interim notice means "waiting" (sub-agents, 109) – for a command it is a plain end, as before.
 */
function signalEvents(tasks, signals, { interim = true } = {}) {
  const byTask = new Map();
  const byAlias = new Map();
  for (const t of tasks) {
    if (t.taskId) byTask.set(t.taskId, t);
    byAlias.set(t.alias, t);
  }
  const out = new Map(tasks.map((t) => [t.key, []]));
  for (const s of signals) {
    if (s.type === 'resume') {
      const t = byTask.get(s.taskId);
      if (!t) continue;
      if (s.tool) byAlias.set(s.tool, t);
      out.get(t.key).push({ type: 'resume', taskId: t.key, alias: s.tool || undefined, seq: s.seq, at: s.at });
    } else if (s.type === 'fire') {
      // e3b (D9): a cron job fired
      const t = byTask.get(s.taskId);
      if (t) out.get(t.key).push({ type: 'fire', taskId: t.key, seq: s.seq, at: s.at });
    } else if (s.type === 'notice') {
      let targets = (s.taskIds || []).map((id) => byTask.get(id)).filter(Boolean);
      if (!targets.length) {
        const t = byAlias.get(s.tool) || byAlias.get(s.id);
        if (t) targets = [t];
      }
      for (const t of new Set(targets)) {
        // e3b (D8): a Monitor's event is a sign of life; its expiry (an event without <status>) its end
        const ev =
          s.status === 'event'
            ? { type: 'progress' }
            : s.status === 'expired'
              ? { type: 'end', status: 'done', expired: true }
              : interim && s.status === 'completed' && s.interim
                ? { type: 'waiting' }
                : { type: 'end', status: NOTICE_STATE[s.status] || 'done', ...(Number.isFinite(s.exitCode) ? { exitCode: s.exitCode } : {}) };
        out.get(t.key).push({ ...ev, taskId: t.key, seq: s.seq, at: s.at, ...(s.outputFile ? { outputFile: s.outputFile } : {}), by: 'notice' });
      }
    }
  }
  return out;
}

/** Signals of the parent session and of one sub-agent's own file in one list (the sub-agent's own win on a tie). */
export function mergeSignals(parent, own) {
  return [...(parent || []), ...(own || [])].map((s, i) => ({ ...s, seq: i + 1 }));
}

// ---------- sub-agents ----------

/**
 * Tasks of every sub-agent call among `entries` (chatEntries) – the model of src/bg/core.js plus the card's fields
 * (agentId, type, steps, waiting). Options as subagents.js subagentStates; signals: fromClaudeTranscript(…).bgSignals
 * of the file the calls are in (without them: the older maps).
 */
/** a task's key – harness, session and the task's own id ("claude:<session id>:<task id>"; no session: "claude:<task id>"). */
export const taskKey = (sessionId, id) => `claude:${sessionId ? `${sessionId}:` : ''}${id}`;
/** The session id of a transcript path (<session id>.jsonl) or null. */
export const sessionIdOf = (transcriptPath) => (transcriptPath ? path.basename(String(transcriptPath), '.jsonl') : null);

export function claudeSubagentTasks(entries, { transcriptPath = null, signals = null, live = false, now = Date.now(), sessionId = sessionIdOf(transcriptPath) } = {}) {
  const calls = (entries || []).filter((e) => e?.type === 'tool' && e.agent?.id);
  if (!calls.length) return [];
  const dir = subagentsDir(transcriptPath);
  const metas = dir ? readMetas(dir) : new Map();
  const tasks = calls.map((e, i) => {
    const a = e.agent;
    const m = metas.get(a.id);
    const agentId = m?.agentId || (dir && a.agentId && AGENT_ID_RE.test(a.agentId) ? a.agentId : null);
    return { key: `${i}:${a.id}`, alias: a.id, taskId: agentId, e, m, st: dir && agentId ? agentFileStats(path.join(dir, `agent-${agentId}.jsonl`)) : null };
  });
  const evs = signalEvents(tasks, signalsOf(signals));
  return tasks.map((t) => {
    const { e, m, st } = t;
    const a = e.agent;
    const background = !!a.background || m?.meta?.requestShape === 'background';
    const own = evs.get(t.key);
    const events = [{ type: 'start', taskId: t.key, kind: 'subagent', alias: a.id, seq: -3, background, description: a.description }];
    // a foreground call ends with its tool_result (a notice, if any, still wins)
    if (e.ok === false) events.push({ type: 'end', taskId: t.key, status: 'error', seq: -2, by: 'result' });
    else if (e.ok === true && !background) events.push({ type: 'end', taskId: t.key, status: 'done', seq: -2, by: 'result' });
    // the meta file: an end for a task without one – placed after the notices written clearly before it (136)
    const status = m?.meta?.finished ? 'done' : m?.meta?.stoppedByUser ? 'stopped' : null;
    const grown = st && m && st.mtimeMs > m.mtimeMs + GROWN_AFTER_MS;
    // stoppedByUser only for a task the notices say nothing about (as before 135)
    if (status && !(status === 'done' && grown && own.some((x) => x.type === 'waiting')) && !(status === 'stopped' && own.length)) {
      let seq = -1;
      for (const x of own) {
        const at = Date.parse(x.at);
        if (Number.isFinite(at) && m.mtimeMs > at + META_AFTER_MS) seq = Math.max(seq, x.seq + 0.5);
      }
      events.push({ type: 'end', taskId: t.key, status, seq, weak: true, by: 'meta' });
    }
    // 167: a waiting one whose file has not moved for WAIT_STALE_LIVE_MS in a live session – no news (unknown, no
    // spinner) instead of waiting for ever; a quiet running one stays "stopped" as before
    const folded = fold([...events, ...own], 'claude').get(t.key);
    const task = settle(folded, { live, now, movedAt: st ? st.mtimeMs : null, liveMs: STALE_LIVE_MS, waitLiveMs: WAIT_STALE_LIVE_MS, staleMs: STALE_MS, quietLive: folded?.state === 'waiting' ? 'unknown' : 'stopped' });
    return {
      ...task,
      key: taskKey(sessionId, t.taskId || a.id),
      taskId: t.taskId || a.id,
      agentId: t.taskId,
      parentKey: m?.meta?.parentAgentId && AGENT_ID_RE.test(String(m.meta.parentAgentId)) ? taskKey(sessionId, m.meta.parentAgentId) : null,
      type: m?.meta?.agentType ? String(m.meta.agentType).slice(0, 60) : a.type,
      description: m?.meta?.description ? String(m.meta.description).slice(0, 160) : a.description,
      background,
      startedAt: st?.startedAt || null,
      endedAt: task.state === 'running' || task.state === 'waiting' ? null : st?.lastAt || null,
      steps: st ? st.steps : null,
      preview: { type: t.taskId ? 'thread' : 'none' },
    };
  });
}

/** A sub-agent card in the shape the pages know (047): state running + waiting:true for a waiting one. */
export function subagentCard(t) {
  const waiting = t.state === 'waiting';
  return {
    id: t.anchor,
    agentId: t.agentId,
    type: t.type,
    description: t.description,
    state: waiting ? 'running' : t.state,
    ...(waiting ? { waiting: true } : {}),
    background: t.background,
    startedAt: t.startedAt,
    endedAt: t.endedAt,
    steps: t.steps,
  };
}

/** A sub-agent found only by its file (nested, its parent's call not at hand): its meta and its file's movement. */
export function looseSubagentCard(dir, agentId, meta, { live = false, now = Date.now() } = {}) {
  const s = agentFileStats(path.join(dir, `agent-${agentId}.jsonl`));
  const events = [{ type: 'start', taskId: agentId, kind: 'subagent', seq: 0 }];
  if (meta?.finished) events.push({ type: 'end', taskId: agentId, status: 'done', seq: 1, weak: true, by: 'meta' });
  const task = settle(fold(events, 'claude').get(agentId), { live, now, movedAt: s ? s.mtimeMs : null, liveMs: STALE_LIVE_MS, staleMs: STALE_MS, liveWithoutSign: false });
  return { agentId, type: String(meta?.agentType || 'agent').slice(0, 60), description: String(meta?.description || '').slice(0, 160), state: task.state, startedAt: s?.startedAt || null, endedAt: task.state === 'running' ? null : s?.lastAt || null, steps: s?.steps ?? null };
}

// ---------- background commands ----------

/** 135 D7: the tasks folders this transcript names (output files of notices and launches), by seq. */
function tasksDirs(signals) {
  const out = [];
  for (const s of Array.isArray(signals) ? signals : []) {
    const p = s.outputFile || s.outputPath;
    const id = s.taskId || s.taskIds?.[0];
    if (p && outputFileOf(p, path.basename(String(p), '.output')) && (!id || path.basename(p) === `${id}.output`)) out.push({ seq: s.seq, dir: path.dirname(p) });
  }
  return out;
}

/**
 * Tasks of every background command among `entries` (chatEntries) – core model plus the card's fields (command,
 * exitCode, outputFile). Options as shells.js shellStates.
 */
export function claudeShellTasks(entries, { signals = null, live = false, now = Date.now(), sessionId = null } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const calls = list.filter((e) => e?.type === 'tool' && e.shell?.id);
  if (!calls.length) return [];
  const stopped = new Set(list.filter((e) => e?.type === 'tool' && e.stopTask && e.ok === true).map((e) => e.stopTask));
  const tasks = calls.map((e, i) => ({ key: `${i}:${e.shell.id}`, alias: e.shell.id, taskId: e.shell.taskId || null, e }));
  const sigs = signalsOf(signals);
  const evs = signalEvents(tasks, sigs, { interim: false });
  let dirs = null;
  return tasks.map((t) => {
    const s = t.e.shell;
    // e3b (D8): a Monitor – a background task like a command (its output file, its notices), with a limit of its own
    const mon = s.kind === 'monitor';
    const launchAt = mon && s.taskId ? sigs.find((x) => x.type === 'launch' && x.taskId === s.taskId)?.at || null : null;
    const startAt = s.startedAt || launchAt || null;
    const events = [{ type: 'start', taskId: t.key, kind: mon ? 'monitor' : 'shell', alias: s.id, seq: -3, background: true, endless: mon && !!s.persistent, description: s.description || '', command: String(s.command || '').slice(0, 600), at: startAt }];
    if (s.taskId && stopped.has(s.taskId)) events.push({ type: 'end', taskId: t.key, status: 'stopped', seq: -2.2, by: 'agent' });
    if (t.e.ok === false) events.push({ type: 'end', taskId: t.key, status: 'error', seq: -2.1, by: 'result' });
    const folded = fold([...events, ...evs.get(t.key)], 'claude').get(t.key);
    let file = s.taskId ? outputFileOf(folded.outputFile || s.outputPath, s.taskId) : null;
    if (!file && s.taskId) {
      // 135 D7: an older session names no file – the same process writes every task's file to one tasks folder
      dirs ||= tasksDirs(sigs);
      const launch = sigs.find((x) => x.type === 'launch' && x.taskId === s.taskId);
      const near = [...dirs].sort((a, b) => Math.abs(a.seq - (launch?.seq ?? 0)) - Math.abs(b.seq - (launch?.seq ?? 0)));
      for (const d of near) {
        const f = outputFileOf(path.join(d.dir, `${s.taskId}.output`), s.taskId);
        if (f && outStat(f)) {
          file = f;
          break;
        }
      }
    }
    const st = outStat(file);
    // e3 D6: a live session no longer keeps a quiet command "running" for ever – 30 min without its output moving (or,
    // without a known output file, since its start) → unknown
    const started = Date.parse(startAt || '');
    const movedAt = st ? st.mtimeMs : live && Number.isFinite(started) ? started : null;
    // e3b (D8): a Monitor with a limit ends at start + timeoutMs even without a word (its expiry may write nothing);
    // until then (and a persistent one for good) it watches while the session lives – never "unknown" for its quiet
    const deadline = mon && !s.persistent && Number.isFinite(started) && Number.isFinite(s.timeoutMs) && s.timeoutMs > 0 ? started + s.timeoutMs : null;
    if (deadline != null && !folded.ended && now >= deadline) {
      folded.state = 'done';
      folded.ended = true;
      folded.endedAt = iso(deadline);
      folded.why = 'expired:deadline';
    }
    const task = settle(folded, { live, now, movedAt, liveMs: mon ? Infinity : STALE_LIVE_MS, staleMs: SHELL_STALE_MS, quietLive: 'unknown' });
    const running = task.state === 'running';
    return {
      ...task,
      key: taskKey(sessionId, s.taskId || s.id),
      taskId: s.taskId || null,
      outputFile: file,
      startedAt: startAt || (st ? iso(st.birthtimeMs) : null),
      endedAt: running ? null : task.endedAt || (st ? iso(st.mtimeMs) : null),
      ...(mon ? { expiresAt: deadline != null ? iso(deadline) : null, persistent: !!s.persistent } : {}),
      preview: { type: file ? 'output' : 'none' },
    };
  });
}

// ---------- e3b (D9): session cron jobs ----------

/**
 * Tasks of every CronCreate among `entries` (chatEntries, entry.cron) – kind cron, endless, state "scheduled" until
 * CronDelete (entry.stopTask = its id, answered), a one-shot job's fire, its maxAgeMs or – a session-only job – the
 * end of the session. Its fires (system lines scheduled_task_fire, signals type 'fire') are a count, never prompts.
 */
export function claudeCronTasks(entries, { signals = [], live = false, now = Date.now(), sessionId = null } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const calls = list.filter((e) => e?.type === 'tool' && e.cron?.id && e.cron.taskId);
  if (!calls.length) return [];
  const sigs = Array.isArray(signals) ? signals : [];
  const stopped = new Set(list.filter((e) => e?.type === 'tool' && e.stopTask && e.ok === true).map((e) => e.stopTask));
  const tasks = calls.map((e, i) => ({ key: `${i}:${e.cron.id}`, alias: e.cron.id, taskId: e.cron.taskId, e }));
  const evs = signalEvents(tasks, sigs.filter((x) => x.type === 'fire'), { interim: false });
  return tasks.map((t) => {
    const c = t.e.cron;
    const startAt = c.startedAt || sigs.find((x) => x.type === 'launch' && x.kind === 'cron' && x.taskId === c.taskId)?.at || null;
    const events = [{ type: 'start', taskId: t.key, kind: 'cron', alias: c.id, seq: -3, background: true, endless: true, scheduled: true, description: c.prompt || '', command: c.cron || '', at: startAt }];
    const task = fold([...events, ...evs.get(t.key)], 'claude').get(t.key);
    const started = Date.parse(startAt || '');
    const expires = Number.isFinite(started) && Number.isFinite(c.maxAgeMs) ? started + c.maxAgeMs : null;
    const end = (state, why, at = null) => Object.assign(task, { state, ended: true, endedAt: at, why });
    if (stopped.has(c.taskId)) end('stopped', 'stop:agent');
    else if (c.recurring === false && task.fires > 0) end('done', 'fired:once', task.lastFireAt);
    else if (expires != null && now >= expires) end('done', 'expired:maxAge', iso(expires));
    else if (!live && !c.durable) end('stopped', 'session-ended'); // session-only: it dies with Claude Code
    return {
      ...task,
      key: taskKey(sessionId, c.taskId),
      taskId: c.taskId,
      type: 'cron',
      schedule: c.schedule || c.cron || '',
      startedAt: startAt,
      endedAt: task.ended ? task.endedAt || task.lastFireAt || null : null,
      preview: { type: 'none' },
    };
  });
}

/** A background command card in the shape the pages know (133). */
export function shellCard(t) {
  return {
    id: t.anchor,
    agentId: `shell:${t.anchor}`,
    kind: 'shell',
    type: 'shell',
    taskId: t.taskId,
    description: t.description || '',
    command: t.command,
    state: t.state,
    exitCode: Number.isFinite(t.exitCode) ? t.exitCode : null,
    background: true,
    startedAt: t.startedAt,
    endedAt: t.endedAt,
  };
}
