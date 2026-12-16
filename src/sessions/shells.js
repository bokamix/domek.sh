// Background commands of a Claude Code session in Messages (133): the cards' state and the read-only output view.
//
// What Claude Code writes (checked on real transcripts, Claude Code 2.1.3xx):
//   tool_use Bash { command, description, run_in_background: true }
//   its tool_result at once: "Command running in background with ID: <taskId>. Output is being written to: <file>"
//     + toolUseResult { backgroundTaskId, backgroundOutputPath } (a command sent to the background with Ctrl+B: the same)
//     <file> = <tmp>/claude-<uid>/<encoded cwd>/<session id>/tasks/<taskId>.output
//   the end: a <task-notification> (tool-use-id, <status> completed / failed / killed / stopped, <summary> "… completed
//     (exit code 0)" / "… failed with exit code 1" / "… was stopped …"), as a queue-operation and a "user" line
//   TaskStop { task_id } / KillShell { shell_id } – stopped by the agent (a "killed" notice usually follows)
//   a session resumed after its process died gets "stopped" ("didn't finish before the previous session ended")
// Parsing: session.js (ccsBg on the tool_result, bgSignals), chat.js chatEntries (entry.shell, entry.stopTask).
// a Monitor is an entry.shell of kind 'monitor' (src/bg/claude.js: its limit, its events, its expiry) – the
// same view of its output.
//
// Only reading: the output file is the one the session's own transcript names, checked for its shape
// (…/<uuid>/tasks/<taskId>.output, a regular file, not a link), and only its last bytes are read.

import fs from 'node:fs';
import { claudeShellTasks, shellCard, outputFileOf, outStat, SHELL_STALE_MS } from '../bg/claude.js';

// the state of the cards comes from the background-work module (src/bg/claude.js); here only their shape and the
// output view.
export { outputFileOf, SHELL_STALE_MS };
/** The page's key of a background command in the sub-agent view: "shell:<tool_use id>". */
export const SHELL_REF_RE = /^shell:([A-Za-z0-9_-]{1,120})$/;
const TAIL_BYTES = 48 * 1024;
const TAIL_LINES = 200;
const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

/**
 * The state of every background command among `entries` (chatEntries):
 * [{ id (tool_use id), agentId ("shell:<id>" – the key of its view), kind:'shell', type:'shell', taskId, description,
 *    command, state: 'running'|'done'|'error'|'stopped', exitCode, startedAt, endedAt, background:true }]
 * signals: fromClaudeTranscript(…).bgSignals (none: no notices); live: the session runs now.
 */
export function shellStates(entries, opts = {}) {
  return claudeShellTasks(entries, opts).map(shellCard);
}

// ANSI escapes and carriage-return progress bars: the text a terminal would end up showing
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
export function cleanOutput(text) {
  return String(text || '')
    .replace(ANSI_RE, '')
    .split('\n')
    .map((l) => {
      const parts = l.replace(/\r+$/, '').split('\r');
      return parts[parts.length - 1];
    })
    .join('\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

/** The last lines of an output file → { text, size, truncated } or null (no file / unreadable). */
export function tailOutput(file, { bytes = TAIL_BYTES, lines = TAIL_LINES } = {}) {
  const st = outStat(file);
  if (!st) return null;
  const start = Math.max(0, st.size - bytes);
  let buf = Buffer.alloc(0);
  if (st.size > 0) {
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const f = fs.fstatSync(fd);
      if (!f.isFile()) return null;
      buf = Buffer.alloc(Math.min(bytes, f.size - start > 0 ? f.size - start : 0));
      const n = fs.readSync(fd, buf, 0, buf.length, start);
      buf = buf.subarray(0, n);
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  let text = buf.toString('utf8');
  let truncated = start > 0;
  if (truncated) text = text.slice(text.indexOf('\n') + 1); // a cut first line
  let all = cleanOutput(text).replace(/\n+$/, '').split('\n');
  if (all.length > lines) {
    all = all.slice(-lines);
    truncated = true;
  }
  return { text: all.join('\n'), size: st.size, truncated, modifiedAt: iso(st.mtimeMs) };
}

/**
 * The read-only view of one background command (shape of subagents.js subagentThread, kind 'shell'): its card's
 * state, the whole command and the last lines of its output. ref: "shell:<tool_use id>" from the page – looked up
 * among the session's own entries; the output file comes from its transcript, never from the page.
 */
export function shellView(entries, ref, opts = {}) {
  const m = SHELL_REF_RE.exec(String(ref || ''));
  if (!m) return { ok: false, error: 'invalid background command id' };
  const e = (Array.isArray(entries) ? entries : []).find((x) => x?.type === 'tool' && x.shell?.id === m[1]);
  if (!e) return { ok: false, error: 'no such background command in this session' };
  const task = claudeShellTasks([e, ...(entries || []).filter((x) => x?.stopTask)], opts)[0];
  const file = task.outputFile;
  const output = file ? tailOutput(file) : null;
  return {
    ok: true,
    ...shellCard(task),
    ...(task.kind === 'monitor' ? { kind: 'monitor', expiresAt: task.expiresAt || null, endless: !!task.persistent } : {}), // 135 e3b
    command: String(e.shell.command || ''),
    entries: [],
    working: task.state === 'running',
    output,
    outputNote: !e.shell.taskId
      ? 'Not started yet.'
      : !file
        ? 'Its output file is not known.'
        : !output
          ? 'Its output file is gone (Claude Code keeps it only for a while).'
          : !output.text
            ? 'No output yet – the command may write somewhere else (e.g. "> file.log").'
            : null,
  };
}
