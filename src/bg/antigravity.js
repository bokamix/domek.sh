// the Google Antigravity (`agy`) adapter of the background-work module. Pure parsing of agy's step texts plus
// stat of its own files; the signals come from antigravity-live.js fromAntigravitySteps (bgSignals), which binds them to
// the tool calls of the conversation. What agy 1.5.24 writes (checked on real transcripts, structure only):
//   – a command that outlives WaitMsBeforeAsync: a GENERIC step with status RUNNING (never rewritten) – "Tool is running
//     as a background task with task id: <conv>/task-N" + "Task Description: …"; its log: brain/<conv>/.system_generated/
//     tasks/task-N.log;
//   – its end: a SYSTEM_MESSAGE step "[Message] timestamp=… sender=<conv>/task-N priority=… content=Task id "…" finished
//     with result: … Command exited with code N" or "… was canceled with result: …"; "Background command is still running
//     after 60s: …" from the same sender is only a sign of life;
//   – manage_task: "Task: <id>\nStatus: RUNNING" (status), "Task "<id>" cancelled." (kill), an ERROR "cannot kill task
//     "<id>": task is not running (status: DONE)";
//   – invoke_subagent: its result "Created the following subagent: { "conversationId": "<uuid>", … }"; the sub-agent's own
//     transcript is brain/<uuid>/…/transcript_full.jsonl (or transcript.jsonl); its report: SYSTEM_MESSAGE sender=<uuid>; manage_subagents list:
//     "You have N active subagent(s):\n[{ conversationId, state: running | idle, … }]";
//   – a restart of agy's server: SYSTEM_MESSAGE sender=system "[Notice] All your subagents and background tasks have been
//     stopped due to server restart." – a weak end (it never overrides an end that came before it).
// Not seen in any transcript (so not guessed here): the parent writing to a sub-agent again (send_message with a
// recipient) – a sub-agent that reported stays done.
// Paths only from ids (075): never from the "Task logs are available at" / logAbsoluteUri text.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envVar } from '../core/brand.js';
import { fold, settle } from './core.js';

/** agy's folder – the same as antigravity-live.js agyHome (not imported: that module imports the chat, which imports this). */
const defaultHome = () => envVar('AGY_HOME') || path.join(os.homedir(), '.gemini', 'antigravity-cli');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** "<conversation id>/task-<n>" – agy's id of a background task. */
export const AGY_TASK_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/task-(\d{1,9})$/i;
/** No end: running while the session lives and the task's file moved within this time (D6: quiet longer → unknown)… */
export const AGY_LIVE_MS = 30 * 60_000;
/** …or, the session not live, while its file moved within this time. */
export const AGY_STALE_MS = 10 * 60_000;

const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** A RUNNING step's text → { taskId, description } of the background task it started, or null. */
export function agyTaskStarted(content) {
  const s = headOf(content);
  const m = /^Tool is running as a background task with task id: (\S+)/.exec(s);
  if (!m || !AGY_TASK_RE.test(m[1])) return null;
  const d = /^Task Description: (.*)$/m.exec(s);
  return { taskId: m[1], description: d ? d[1].trim() : '' };
}

/**
 * A tool result's own text: without agy's "Created At: …" / "Completed At: …" lines in front. The signals below are
 * read only at its head – a file or a command output that merely quotes such a text is never taken for one.
 */
const headOf = (content) => String(content || '').replace(/^(?:(?:Created|Completed) At: [^\n]*\n)+/, '');

/** invoke_subagent's result → the new sub-agent's conversation id, or null. */
export function agySubagentCreated(content) {
  const s = headOf(content);
  if (!s.startsWith('Created the following subagent')) return null;
  const m = /"conversationId"\s*:\s*"([0-9a-f-]{36})"/i.exec(s);
  return m && UUID_RE.test(m[1]) ? m[1] : null;
}

/** A SYSTEM_MESSAGE step's text → [{ at, sender, text }] (one step may carry several "[Message]" blocks). */
export function agyMessages(content) {
  const s = String(content || '');
  const re = /\[Message\] timestamp=(\S+) sender=(\S+) priority=(\S+) content=/g;
  const heads = [...s.matchAll(re)];
  return heads.map((m, i) => {
    let text = s.slice(m.index + m[0].length, i + 1 < heads.length ? heads[i + 1].index : s.length);
    const close = text.lastIndexOf('</SYSTEM_MESSAGE>');
    if (close >= 0) text = text.slice(0, close);
    return { at: m[1], sender: m[2], text: text.trim() };
  });
}

/**
 * What one message says about a task: { kind: 'end', status, exitCode? } | { kind: 'progress' } | { kind: 'restart' }
 * | { kind: 'report' } (a sub-agent's message to its parent) | null (nothing known).
 */
export function agyMessageKind(sender, text) {
  const t = String(text || '');
  if (sender === 'system') return /stopped due to server restart/i.test(t) ? { kind: 'restart' } : null;
  if (AGY_TASK_RE.test(sender)) {
    if (/^Task id "[^"]*" finished with result/.test(t)) {
      // the code may follow a "truncated … preview" preamble: the first one anywhere in the text
      const c = /Command exited with code (-?\d{1,4})/.exec(t);
      const exitCode = c ? Number(c[1]) : null;
      return { kind: 'end', status: exitCode ? 'error' : 'done', ...(exitCode != null ? { exitCode } : {}) };
    }
    if (/^Task id "[^"]*" was cancel+ed/.test(t)) return { kind: 'end', status: 'stopped' };
    if (/^Background command is still running/.test(t)) return { kind: 'progress' };
    return null;
  }
  return UUID_RE.test(sender) ? { kind: 'report' } : null;
}

/** manage_task / manage_subagents results → signals without seq/at: [{ type, … }]. */
export function agyToolSignals(content) {
  const s = headOf(content);
  const out = [];
  const st = /^Task: (\S+)\s*\nStatus: ([A-Z_]+)/.exec(s);
  if (st && AGY_TASK_RE.test(st[1])) out.push({ type: 'status', taskId: st[1], status: st[2] });
  const killed = /^Task "([^"]+)" cancell?ed\.\s*$/.exec(s);
  if (killed && AGY_TASK_RE.test(killed[1])) out.push({ type: 'killed', taskId: killed[1] });
  const not = /^(?:Encountered error in step execution: )?cannot kill task "([^"]+)": task is not running \(status: ([A-Z_]+)\)/.exec(s);
  if (not && AGY_TASK_RE.test(not[1])) out.push({ type: 'status', taskId: not[1], status: not[2] });
  const list = /^You have \d+ active subagent\(s\):\s*(\[[\s\S]*\])/.exec(s);
  if (list) {
    let rows = [];
    try {
      rows = JSON.parse(list[1]);
    } catch {}
    for (const r of Array.isArray(rows) ? rows : []) if (r && UUID_RE.test(String(r.conversationId || '')) && typeof r.state === 'string') out.push({ type: 'subState', subId: r.conversationId, state: r.state });
  }
  return out;
}

/** agy's folder with its symlinks resolved (a file's realpath must match the path built from it – shells.js outStat). */
function realHome(home) {
  try {
    return fs.realpathSync(home);
  } catch {
    return home;
  }
}
/** The log of a task "<conv>/task-N" – only one of this session's own conversation (null for anything else). */
export function agyTaskLog(taskId, sessionId, home) {
  const m = AGY_TASK_RE.exec(String(taskId || ''));
  if (!m || !home || (sessionId && m[1].toLowerCase() !== String(sessionId).toLowerCase())) return null;
  return path.join(realHome(home), 'brain', m[1], '.system_generated', 'tasks', `task-${m[2]}.log`);
}
/**
 * The transcript file to read in a conversation's logs folder (195): transcript_full.jsonl when agy wrote one (the
 * steps whole), else transcript.jsonl (agy cuts long steps there: "\n<truncated N bytes>\n" in the middle). When
 * neither exists: the transcript.jsonl path.
 */
export const AGY_TRANSCRIPT_FULL = 'transcript_full.jsonl';
export const AGY_TRANSCRIPT_SHORT = 'transcript.jsonl';
export function agyPickTranscript(logsDir) {
  const full = path.join(logsDir, AGY_TRANSCRIPT_FULL);
  try {
    if (fs.statSync(full).isFile()) return full;
  } catch {}
  return path.join(logsDir, AGY_TRANSCRIPT_SHORT);
}
/** transcript_full.jsonl keeps tool-call args as plain JSON values; transcript.jsonl as JSON-encoded strings. */
export const agyNativeArgs = (file) => path.basename(String(file || '')) === AGY_TRANSCRIPT_FULL;
/** A sub-agent's transcript (its own conversation). */
export function agySubTranscript(subId, home) {
  return UUID_RE.test(String(subId || '')) && home ? agyPickTranscript(path.join(realHome(home), 'brain', subId, '.system_generated', 'logs')) : null;
}
const mtimeOf = (file) => {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() ? st.mtimeMs : null;
  } catch {
    return null;
  }
};

/**
 * The background tasks of one agy conversation from its signals (fromAntigravitySteps(…).bgSignals) → tasks of the
 * model (src/bg/core.js) plus: kind 'shell' (a task-N command) | 'subagent', agentId (a sub-agent's conversation),
 * logFile / transcript (server-side paths), type.
 * opts: { sessionId (the conversation the signals are of), live (its session lives), now, home (agy's folder) }
 */
export function agyTasks(signals, { sessionId = null, live = false, now = Date.now(), home = defaultHome() } = {}) {
  const sigs = Array.isArray(signals) ? signals : [];
  const starts = new Map();
  for (const s of sigs) {
    const id = s.type === 'task' ? s.taskId : s.type === 'subagent' ? s.subId : null;
    if (id && !starts.has(id)) starts.set(id, s);
  }
  if (!starts.size) return [];
  const events = [];
  for (const [id, s] of starts) {
    const shell = s.type === 'task';
    events.push({ type: 'start', taskId: id, kind: shell ? 'shell' : 'subagent', alias: s.tool || undefined, seq: s.seq, at: s.at || null, background: true, description: oneLine(s.description, 160), command: shell ? String(s.command || s.description || '').slice(0, 600) : '' });
  }
  for (const s of sigs) {
    const base = { seq: s.seq, at: s.at || null };
    if (s.type === 'msg') {
      const k = agyMessageKind(s.sender, s.text);
      if (!k) continue;
      if (k.kind === 'restart') {
        for (const [id, st] of starts) if (st.seq < s.seq) events.push({ type: 'end', taskId: id, status: 'stopped', weak: true, by: 'restart', ...base });
      } else if (starts.has(s.sender)) {
        if (k.kind === 'end') events.push({ type: 'end', taskId: s.sender, status: k.status, ...(Number.isFinite(k.exitCode) ? { exitCode: k.exitCode } : {}), by: 'harness', ...base });
        else if (k.kind === 'report') events.push({ type: 'end', taskId: s.sender, status: 'done', by: 'agent', ...base });
        else if (k.kind === 'progress') events.push({ type: 'progress', taskId: s.sender, ...base });
      }
    } else if (s.type === 'status' && starts.has(s.taskId)) {
      if (s.status === 'RUNNING') events.push({ type: 'progress', taskId: s.taskId, ...base });
      else if (s.status === 'DONE') events.push({ type: 'end', taskId: s.taskId, status: 'done', weak: true, by: 'status', ...base });
    } else if (s.type === 'killed' && starts.has(s.taskId)) {
      events.push({ type: 'end', taskId: s.taskId, status: 'stopped', weak: true, by: 'agent', ...base });
    } else if (s.type === 'subState' && starts.has(s.subId)) {
      if (s.state === 'running') events.push({ type: 'progress', taskId: s.subId, ...base });
      else if (s.state === 'idle') events.push({ type: 'end', taskId: s.subId, status: 'done', weak: true, by: 'status', ...base });
    }
  }
  const folded = fold(events, 'antigravity');
  const out = [];
  for (const [id, s] of starts) {
    const t = folded.get(id);
    if (!t) continue;
    const shell = s.type === 'task';
    const file = shell ? agyTaskLog(id, sessionId, home) : agySubTranscript(id, home);
    const moved = file ? mtimeOf(file) : null;
    const started = Date.parse(t.startedAt || '');
    // no end: its log / its own transcript moving is the sign of life; a live session without that file counts from its start
    const movedAt = moved ?? (live && Number.isFinite(started) ? started : null);
    const task = settle(t, { live, now, movedAt, liveMs: AGY_LIVE_MS, staleMs: AGY_STALE_MS, quietLive: 'unknown', liveWithoutSign: false });
    out.push({
      ...task,
      key: `antigravity:${sessionId ? `${sessionId}:` : ''}${id}`,
      harness: 'antigravity',
      type: shell ? 'shell' : oneLine(s.typeName || 'subagent', 60),
      description: shell ? task.description : oneLine(s.description || s.typeName || '', 160),
      agentId: shell ? null : id,
      logFile: shell ? file : null,
      transcript: shell ? null : file,
    });
  }
  return out;
}
