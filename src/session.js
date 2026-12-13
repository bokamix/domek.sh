// Custom sessions (desktop app, "New session"): an interactive Claude Code or Hermes Agent session in the project
// folder, run in the built-in terminal. It is kept in the project history like a run (kind "session", trigger
// "custom", no scheduleId) and, after it ends, gets a short summary written in the background by Claude (haiku) –
// the same detached-process pattern as the verifier (verify.js), but a description of the session, not a verdict.
//
// Files next to the run (runs/<id>.*): .jsonl – the session transcript converted to the stream-json shape the
// transcript view reads; .recap / .recap.err – the summarizer's output (no ".json" suffix, so never listed as runs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { saveRun, readJson, readRun, runFile, deleteRun, readStream, dataDir, isAlive, sameProcess } from './store.js';
import { ownRun, validSessionId, NOT_OWN } from './runmeta.js';
import { loadConfig, AGENTS, sessionExpireDays } from './config.js';
import { ADAPTERS, ADAPTER_IDS, adapterOf, agentOf } from './agents/index.js';
import { agyLogFile } from './agents/antigravity.js';
import { commandParts } from './runner.js';
import { commandExists, defaultCommand, approvedCommand } from './registry.js';
import { gitFacts } from './verify.js';
import { transcriptLines, systemMark } from './transcript.js';
import { cleanAgentEnv } from './agent-env.js';
import { setAutoName, keepNameOf, claudeNameArgs } from './names.js';
import { missingAgentMessage, ensureAgentOnPath, AGENT_SETUP } from './agents.js';
import { isHermesNotice, backgroundCall } from './bg/hermes.js';
/** a missing agent → an Error with the install instructions and .missingAgent (the page offers Install…). */
const missingAgent = (agent, command) => Object.assign(new Error(missingAgentMessage(agent, commandParts(command)[0])), { missingAgent: agent });

export const SESSION_NAME = 'Custom session';

const cut = (s, n) => {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `… [truncated ${s.length - n} chars]` : s;
};
const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

export function newSessionId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-session-${randomUUID().slice(0, 4)}`;
}

/** The project's Claude Code command and default agent (works without a domek.json too). */
function projectDefaults(dir) {
  let config = null;
  try {
    config = loadConfig(dir).config;
  } catch {}
  const agent = config?.defaults?.agent;
  // the file's command only from an approved domek.json
  return { claudeCommand: approvedCommand(dir, config), agent: AGENTS.includes(agent) ? agent : 'claude' };
}

export const defaultSessionAgent = (dir) => projectDefaults(dir).agent;

/**
 * What to run for a new custom session: argv, cwd, and the history entry to save once the PTY has a pid.
 * Claude gets its session id up front (--session-id), so the entry points at its transcript and can be resumed.
 * Hermes picks its own id – found after the session ends (findHermesSession). Antigravity (052 e2) creates its
 * conversation with the first message and names it in its log – agy runs with `--log-file runs/<id>.agylog`, the
 * terminal reads the id from there (src/antigravity-live.js).
 */
export { agyLogFile };
/** an agent's own log next to the entry (runs/<id>.<ext>, adapter.logFile) – its folder made; null when it has none. */
function adapterLog(a, dir, runId) {
  if (!a.logFile) return null;
  const f = runFile(dir, runId, a.logFile);
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
  } catch {}
  return f;
}
export function sessionPlan(dir, agentIn, extraArgs = []) {
  if (agentIn === 'shell') return shellPlan(dir);
  const { claudeCommand, agent: def } = projectDefaults(dir);
  const agent = agentIn == null || agentIn === '' ? def : agentIn;
  if (!AGENTS.includes(agent) || !ADAPTERS[agent]) throw new Error(`unknown agent "${agentIn}"`);
  const a = ADAPTERS[agent];
  const command = a.newSessionCommand(claudeCommand);
  if (!commandExists(command) && !ensureAgentOnPath(agent, command)) throw missingAgent(agent, command);
  const id = newSessionId();
  const extra = (Array.isArray(extraArgs) ? extraArgs : []).map(String);
  // the adapter builds the argv (Claude: --session-id unless the user's own arguments pick the session)
  const logPath = adapterLog(a, dir, id);
  const { argv, sessionId } = a.startArgs({ parts: commandParts(command), extra, logPath });
  const run = {
    id,
    kind: 'session',
    trigger: 'custom',
    name: SESSION_NAME,
    prompt: '',
    cwd: dir,
    agent,
    command,
    claudeCommand,
    sessionId,
    ...(logPath ? { logPath } : {}),
    startedAt: null,
    finishedAt: null,
    status: 'running',
    pid: null,
    hostPid: process.pid,
  };
  return { agent, argv, cwd: dir, run, title: newSessionTitle(), ...(logPath ? { logPath } : {}) };
}

/** 185: the default name of a branch – "<the parent's title> · branch" (renamed like any session). */
export const branchName = (parent) => `${oneLine(sessionTitleOf(parent) || 'Session', 70)} · branch`;

/**
 * 185: the session a branch is made of – a history entry with a conversation of an agent that can fork one (Claude
 * Code: `--resume <id> --fork-session`). → { parent, adapter } or throws with a sentence for the user.
 */
export function branchParent(dir, runId) {
  const parent = readRun(dir, runId);
  if (!parent || parent.agent === 'shell') throw new Error('this session cannot be branched');
  const a = adapterOf(parent);
  if (!a.branch) throw new Error(`${a.label} cannot branch a conversation – Branch is for Claude Code sessions`);
  if (!validSessionId(parent.sessionId)) throw new Error('nothing to branch yet – send a message first');
  if (a.id === 'claude' && !claudeTranscriptPath(parent.sessionId)) throw new Error('nothing to branch yet – send a message first');
  return { parent, adapter: a };
}
/** the fields a branch keeps of its parent (the tree in the left column; the name for "from: …" once it is gone). */
export const branchFields = (parent) => ({ name: branchName(parent), nameLocked: true, parentRunId: parent.id, parentSessionId: parent.sessionId, parentName: oneLine(sessionTitleOf(parent), 80) });

/**
 * 185: "Branch" on a terminal session – a new live session in the parent's folder that starts with the parent's
 * conversation (a copy under a new id) and goes on by itself. The parent is not touched (it may be live).
 */
export function branchPlan(dir, runId) {
  const { parent, adapter } = branchParent(dir, runId);
  const p = sessionPlan(dir, adapter.id, adapter.branch.args(parent.sessionId));
  const cwd = parent.cwd && fs.existsSync(parent.cwd) ? parent.cwd : dir; // the agent finds the conversation by its folder
  Object.assign(p.run, branchFields(parent), { cwd });
  p.cwd = cwd;
  p.argv.push(...adapter.nameArgs(p.run));
  p.title = p.run.name;
  return p;
}

const hhmm = (at) => `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
/** "New session · 14:32" (035 e3): a live session before its first prompt (was "Custom session · Claude Code"). */
export const newSessionTitle = (at = new Date()) => `New session · ${hhmm(at)}`;
/**
 * What a session's history name shows (035 e3): the name without the "Custom session: " prefix of an automatic
 * name; '' for the bare default ("Custom session") and for a system note saved as a name before 035.
 */
export function sessionDisplayName(name) {
  const t = String(name ?? '').replace(/^Custom session(?::\s*|\s*$)/, '').trim();
  return t && !isSystemNote(t) ? t : '';
}
/**
 * The title of a session entry everywhere it is listed (035 e3): a name given by hand > its automatic name (the first
 * real prompt) > the first sentence of its summary > "Claude · 14:32" – never "Custom session" / "Untitled session".
 */
export function sessionTitleOf(r) {
  if (!r) return '';
  if (r.nameLocked && r.name) return String(r.name);
  const own = sessionDisplayName(r.name);
  if (own) return own;
  const prompt = typeof r.prompt === 'string' && !isSystemNote(r.prompt) ? oneLine(r.prompt, 60) : '';
  if (prompt) return prompt;
  const sum = String(r.recap?.state === 'done' ? r.recap.summary || '' : '').replace(/\s+/g, ' ').trim();
  if (sum) {
    const first = sum.split(/(?<=[.!?])\s/)[0];
    return first.length > 90 ? `${first.slice(0, 88)}…` : first;
  }
  const who = r.agent === 'shell' ? 'Shell' : r.mode === 'chat' && agentOf(r) === 'claude' ? 'Chat' : adapterOf(r).short;
  const at = new Date(r.startedAt || '');
  return Number.isFinite(at.getTime()) ? `${who} · ${hhmm(at)}` : who;
}

/**
 * Claude Code arguments that choose the session themselves: { id } (the id when it is given, else null), or null.
 * -r/--resume [id], -c/--continue, --session-id <id> (also --flag=value).
 */
export function claudeSessionArg(args) {
  const isId = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    const eq = a.indexOf('=');
    const k = eq > 0 && a.startsWith('--') ? a.slice(0, eq) : a;
    const inline = eq > 0 && a.startsWith('--') ? a.slice(eq + 1) : null;
    if (k === '-c' || k === '--continue') return { id: null };
    if (k === '-r' || k === '--resume' || k === '--session-id') {
      const v = inline ?? args[i + 1];
      return { id: isId(v) ? v : null };
    }
  }
  return null;
}

export const SHELL_NAME = 'Terminal session';
/** The user's login shell ($SHELL, else /bin/zsh) – run directly, not through `-c`. */
export function userShell() {
  const sh = process.env.SHELL;
  return sh && path.isAbsolute(sh) && fs.existsSync(sh) ? sh : '/bin/zsh';
}

/**
 * "Terminal · shell": a plain login shell in the project folder. Kept in the history (agent "shell") but never
 * summarized – the terminal's content is not sent to a model. Its output is saved when it ends (runs/<id>.term).
 */
/** "Shell · 14:32" (035 e2): several shells open at once read apart – in the history, the tabs and Active. */
export function shellName(at = new Date()) {
  return `Shell · ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}
/**
 * "Terminal · my-app · 14:32" (036 e2): the title of a Claude / Hermes session started by `domek claude` / `domek hermes`
 * in a terminal (meta via: cli) – which folder and when, instead of "Custom session · Claude Code". The terminal head
 * adds the agent after it. The history name stays "Custom session" (its summary renames it when it ends).
 */
export function cliSessionTitle(cwd, at = new Date()) {
  const folder = path.basename(String(cwd || '')) || String(cwd || '') || 'folder';
  return `Terminal · ${folder} · ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}
export function shellPlan(dir) {
  const file = userShell();
  const name = shellName();
  const run = {
    id: newSessionId(),
    kind: 'session',
    trigger: 'custom',
    name,
    prompt: '',
    cwd: dir,
    agent: 'shell',
    command: file,
    sessionId: null,
    startedAt: null,
    finishedAt: null,
    status: 'running',
    pid: null,
    hostPid: process.pid,
  };
  return { agent: 'shell', argv: [file, '-l'], exec: { file, args: ['-l'] }, cwd: dir, run, title: name };
}

/**
 * a live session learned its conversation id (Antigravity names it in its log after the first message) – the
 * running entry keeps it (one engine per session, the live title, Continue after a crash). → true when saved.
 */
export function noteSessionId(dir, runId, sessionId) {
  const run = readRun(dir, runId);
  if (!run || run.kind !== 'session' || run.status !== 'running' || !sessionId || run.sessionId === sessionId) return false;
  run.sessionId = sessionId;
  saveRun(dir, run);
  return true;
}

/**
 * 179: a live Claude terminal went on in another conversation (/clear, /resume): the entry points at the current one
 * (sleep / wake / Continue resume it) and keeps the chain (sessionIds, in order; sessionSources: id → how it began),
 * so the stored transcript, the history and search cover all of them. → true when the entry changed.
 */
export function noteSessionChain(dir, runId, ids, sources = null) {
  const run = readRun(dir, runId);
  const list = Array.isArray(ids) ? ids.filter((id) => /^[0-9a-f-]{36}$/i.test(String(id))) : [];
  if (!run || run.kind !== 'session' || run.status !== 'running' || !list.length) return false;
  const last = list[list.length - 1];
  const known = Array.isArray(run.sessionIds) ? run.sessionIds : run.sessionId ? [run.sessionId] : [];
  const chain = [...known.filter((id) => !list.includes(id)), ...list];
  const src = { ...(run.sessionSources || {}) };
  for (const id of chain) if (sources?.[id] && sources[id] !== 'startup') src[id] = sources[id];
  if (run.sessionId === last && chain.join(',') === known.join(',') && JSON.stringify(src) === JSON.stringify(run.sessionSources || {})) return false;
  run.sessionId = last;
  if (chain.length > 1) run.sessionIds = chain;
  if (Object.keys(src).length) run.sessionSources = src;
  saveRun(dir, run);
  return true;
}

/** Saves the "running" entry once the terminal process is up. */
export function startSession(dir, plan, pid) {
  const run = { ...plan.run, pid: pid ?? null, startedAt: new Date().toISOString() };
  saveRun(dir, run, { launch: true }); // the trusted copy of its launch fields (src/runmeta.js)
  return run;
}

const SHELL_RESTORED = (when) => `\r\n\x1b[2m──── restored output of the previous shell${when ? ` (ended ${when})` : ''} · a new shell starts below ────\x1b[0m\r\n\r\n`;

/**
 * "Continue" on a closed terminal session in the history: the same entry runs again – Claude / Hermes with
 * --resume <its session id> in the same folder (the Messages view shows the conversation so far), a shell as a new
 * login shell with the saved output of the last one above it (seed). No new history entry.
 */
export function continuePlan(dir, runId) {
  const run = readRun(dir, runId);
  if (!run || run.kind !== 'session' || run.mode === 'chat') throw new Error('this entry is not a terminal session');
  if (run.status === 'running') throw new Error('this session is still open');
  const cwd = run.cwd && fs.existsSync(run.cwd) ? run.cwd : dir;
  if (run.agent === 'shell') {
    const p = shellPlan(cwd);
    let saved = '';
    try {
      saved = fs.readFileSync(runFile(dir, run.id, 'term'), 'utf8');
    } catch {}
    const when = run.finishedAt ? new Date(run.finishedAt).toLocaleString() : '';
    return { ...p, run, seed: saved ? saved + SHELL_RESTORED(when) : '' };
  }
  const a = adapterOf(run);
  if (!run.sessionId) throw new Error(a.noSessionIdMessage);
  const command = a.sessionCommand(run, projectDefaults(dir).claudeCommand);
  if (!commandExists(command) && !ensureAgentOnPath(a.id, command)) throw missingAgent(a.id, command);
  // a name given by the user stays as it is (030) – also for Claude Code itself (--name, in its adapter)
  return { agent: a.id, argv: a.continueArgs({ parts: commandParts(command), run }), cwd, run, seed: '', title: run.nameLocked ? run.name : `${sessionTitleOf(run)} (continued)` };
}

/**
 * what wakes a sleeping session (its process was stopped after terminalIdleMinutes, the entry stays "running"
 * with run.asleep): the same agent in the same folder – Claude `--resume <id>` when its transcript exists (a session
 * nobody wrote in has none: `--session-id <id>` again), Hermes / Antigravity `--resume <id>` when the id is known
 * (else a fresh start – nothing was said yet), a shell = a new login shell. → { agent, argv, exec?, cwd }
 */
export function wakePlan(dir, runId) {
  const run = readRun(dir, runId);
  if (!run || run.kind !== 'session' || run.mode === 'chat') throw new Error('this entry is not a terminal session');
  const cwd = run.cwd && fs.existsSync(run.cwd) ? run.cwd : dir;
  if (run.agent === 'shell') {
    const file = userShell();
    return { agent: 'shell', argv: [file, '-l'], exec: { file, args: ['-l'] }, cwd };
  }
  const a = adapterOf(run);
  const command = a.sessionCommand(run, projectDefaults(dir).claudeCommand);
  if (!commandExists(command) && !ensureAgentOnPath(a.id, command)) throw missingAgent(a.id, command);
  const logPath = adapterLog(a, dir, run.id);
  const argv = a.wakeArgs({ parts: commandParts(command), run, logPath });
  return { agent: a.id, argv, cwd, ...(logPath ? { logPath } : {}) };
}

/**
 * the session went to sleep – the entry stays "running" (no summary), marked asleep: which terminal id it keeps,
 * since when, who hosts it now ({ pid, host }), its permission-hook key; the screen goes to runs/<id>.term (private).
 */
export function sleepSession(dir, runId, { pty, host = null, approvals = null, settings = null, output = null, title = null, via = null, sessionId = null, last = null } = {}) {
  const run = readRun(dir, runId);
  if (!run || run.kind !== 'session' || run.status !== 'running') return null;
  if (typeof output === 'string') {
    try {
      fs.writeFileSync(runFile(dir, runId, 'term'), output, { mode: 0o600 });
    } catch {}
  }
  if (sessionId && !run.sessionId) run.sessionId = sessionId;
  run.asleep = { pty, at: new Date().toISOString(), ...(Number(last) > 0 ? { lastAt: new Date(Number(last)).toISOString() } : {}), host, ...(approvals ? { approvals, settings } : {}), ...(title ? { title } : {}), ...(via ? { via } : {}) };
  delete run.pid;
  saveRun(dir, run);
  return run;
}

/** a sleeping session runs again in its terminal (new pid, this host) – the same entry, not a "Continue". */
export function wakeSession(dir, runId, pid) {
  const run = readRun(dir, runId);
  if (!run || run.kind !== 'session' || run.status !== 'running') return null;
  delete run.asleep;
  const now = new Date().toISOString();
  run.firstStartedAt ||= run.startedAt;
  Object.assign(run, { pid: pid ?? null, hostPid: process.pid, startedAt: now, wokeAt: now });
  saveRun(dir, run);
  return run;
}

/** a sleeping entry another host owns (a live { pid, host }) – a new host adopts only the others. */
export const sleepExpired = (run, now = Date.now()) => {
  const days = sessionExpireDays();
  const at = Date.parse(run?.asleep?.at || '');
  return days > 0 && Number.isFinite(at) && now - at > days * 86_400_000;
};

/** The entry of a continued session is "running" again (new pid / host, new start; the first start is kept). */
export function continueSession(dir, plan, pid) {
  const run = readRun(dir, plan.run.id) || plan.run;
  const now = new Date().toISOString();
  run.firstStartedAt ||= run.startedAt;
  run.resumes = (run.resumes || 0) + 1;
  for (const k of ['finishedAt', 'exitCode', 'error', 'recap', 'endedBy', 'durationMs']) delete run[k];
  Object.assign(run, { status: 'running', pid: pid ?? null, hostPid: process.pid, startedAt: now, resumedAt: now });
  saveRun(dir, run);
  return run;
}

// ---------- transcripts ----------

const NOISE = /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder)>/;
// Notes Claude Code writes as "user" lines that the user never typed (035): an interrupted / cancelled turn, the
// summary that continues a compacted conversation. They stay in the transcript, but never become a session's title.
const SYSTEM_NOTE = /^\s*(\[(Request interrupted by user|Request cancelled by user|Interrupted by user)[^\]]*\]|This session is being continued from a previous conversation\b|Caveat: The messages below were generated by the user while running local commands)/i;
/** True for a "user" line that is a system note, not a prompt (see SYSTEM_NOTE). */
export const isSystemNote = (text) => SYSTEM_NOTE.test(String(text ?? ''));
/** The first prompt the user really typed (a session's title) – system notes skipped; '' when there is none. */
export const titlePrompt = (prompts) => (Array.isArray(prompts) ? prompts.find((p) => p && !isSystemNote(p)) : null) || '';
const userText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
};

/** Claude Code keeps interactive sessions in <config dir>/projects/<encoded cwd>/<session id>.jsonl. */
export function claudeTranscriptPath(sessionId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return null;
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  let dirs = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const p = path.join(root, d, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// "<task-notification>…<task-id>T</task-id><tool-use-id>X</tool-use-id>…<status>completed</status>" – a background
// sub-agent (or a background command) stopped; Claude Code writes it as a queue-operation line and as a "user" line it
// never typed. 134: the <tool-use-id> is not always there – a sub-agent that first stopped while waiting on its own
// background work (109) gets its final "finished" notice with the <task-id> (= its agentId) only, and that one comes as
// queue-operation lines alone. So every notice is also kept by its task id, and a task id the transcript started (the
// async_launched result's agentId, a background command's backgroundTaskId) is bound back to its tool_use id here.
const NOTICE_BLOCK_RE = /<task-notification>[\s\S]*?(?:<\/task-notification>|$)/g;
const MONITOR_EVENT_RE = /<summary>\s*Monitor event\b/;
const MONITOR_EXPIRED_RE = /<event>\s*\[Monitor expired after\b/;
/** Statuses of a notice that are no end of a task in the older maps (notices / noticeInfo / taskNotices). */
const SIGN_ONLY = new Set(['event', 'expired']);
/** Every notice in a text (one line may carry several), in order. */
const noticesOf = (text) => {
  if (typeof text !== 'string' || !text.includes('<task-notification>')) return [];
  const out = [];
  for (const [b] of text.matchAll(NOTICE_BLOCK_RE)) {
    // 135 e3b (D8): a Monitor's event comes without <status> – "event" (a sign of life), its expiry "expired" (its end)
    const status = /<status>([a-z_]{1,40})<\/status>/.exec(b)?.[1] || (MONITOR_EXPIRED_RE.test(b) ? 'expired' : MONITOR_EVENT_RE.test(b) ? 'event' : null);
    if (!status) continue;
    const id = /<tool-use-id>([^<\s]{1,200})<\/tool-use-id>/.exec(b)?.[1] || null;
    // 135 D5: "2 background agents didn't finish before the previous session ended" – one block, several <task-id>
    const taskIds = [...new Set([...b.matchAll(/<task-id>([^<\s]{1,200})<\/task-id>/g)].map((m) => m[1]))].slice(0, 50);
    const taskId = taskIds[0] || null;
    if (id || taskId) out.push({ id, taskId, taskIds, status, block: b });
  }
  return out;
};
// "completed", but the sub-agent stopped with background work of its own still running – not its end
const INTERIM_NOTE_RE = /<note>[^<]*\bbackground work\b[^<]*<\/note>/i;
const INTERIM_SUMMARY_RE = /<summary>[^<]*\bwaiting on (?:its|their) own background work\b[^<]*<\/summary>/i;
/** Is one <task-notification> block an interim one (the agent waits on its own background work)? */
export const isInterimNotice = (block) => INTERIM_NOTE_RE.test(block) || INTERIM_SUMMARY_RE.test(block);
// 167: an interim notice whose <result> opens with "This agent's report was delivered to you as a message from "<id>"
// (its SubagentHandback call)" – the agent handed its report back and only its own background work (maybe hung) is
// left: for the user it is done. Anchored at the start of the first <result> (an agent's own text may quote the
// sentence); the result may be cut ("…"), so no closing tag is needed.
const FIRST_RESULT_RE = /<result>([\s\S]{0,400})/;
const DELIVERED_RE = /^\s*This agent['’]s report was delivered to you as a message from "[^"\n<]{1,200}" \(its SubagentHandback\b/i;
/** Has an interim notice's agent already delivered its report (SubagentHandback)? */
export const isDeliveredNotice = (block) => DELIVERED_RE.test(FIRST_RESULT_RE.exec(String(block || ''))?.[1] || '');
export { lastNotice } from './bg/claude.js';
// what a notice adds for a background command – when, its exit code, its output file
// ("Background command "X" failed with exit code 1" / "completed (exit code 0)"; a resumed session's "stopped" has no file)
function noticeInfoOf(n, at) {
  const b = n.block;
  const code = /exit code (-?\d{1,4})/i.exec(/<summary>([^<]*)<\/summary>/.exec(b)?.[1] || '')?.[1];
  const file = /<output-file>([^<\n]{1,600})<\/output-file>/.exec(b)?.[1];
  return {
    status: n.status,
    at: typeof at === 'string' ? at : null,
    ...(code != null ? { exitCode: Number(code) } : {}),
    ...(file ? { outputFile: file } : {}),
    ...(n.status === 'completed' && isInterimNotice(b) && !isDeliveredNotice(b) ? { interim: true } : {}),
  };
}
// a Bash call that went to the background (run_in_background, or Ctrl+B) answers at once with its task id and the
// file its output goes to – toolUseResult { backgroundTaskId, backgroundOutputPath }, the same in the result's text
// (anchored: a foreground command whose output only quotes the sentence is not one)
export const BG_TEXT_RE = /^\s*Command running in background with ID: ([A-Za-z0-9_-]{1,40})\.(?: Output is being written to: (\S{1,600}?)\.?(?:\s|$))?/;
function bgOf(ev, c) {
  const r = ev.toolUseResult;
  let taskId = r && typeof r === 'object' && typeof r.backgroundTaskId === 'string' ? r.backgroundTaskId : null;
  let out = taskId && typeof r.backgroundOutputPath === 'string' ? r.backgroundOutputPath : null;
  if (!taskId && r && typeof r === 'object') return null; // toolUseResult says it is not a background one
  if (!taskId || !out) {
    // 135 D7: Claude Code before backgroundOutputPath (2.1.33x) names the file only in the result's text
    const text = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x) => x?.text || '').join(' ') : '';
    const m = BG_TEXT_RE.exec(text);
    if (!m && !taskId) return null;
    if (m && (!taskId || m[1] === taskId)) {
      taskId = m[1];
      out = m[2] || null;
    }
  }
  return { taskId, ...(out ? { outputPath: out } : {}), ...(typeof ev.timestamp === 'string' ? { at: ev.timestamp } : {}) };
}
// 135 e3b (D8): a Monitor answers at once – toolUseResult { taskId, timeoutMs, persistent }, the same in its text
// ("Monitor started (task X, expires in 10m …" / a persistent one: no expiry)
export const MONITOR_TEXT_RE = /^\s*Monitor started \(task ([A-Za-z0-9_-]{1,40})(?:, expires in (\d{1,5})(ms|s|m|h)\b)?/;
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
export function monitorOf(r, text, at = null) {
  let taskId = null;
  let timeoutMs = null;
  let persistent = false;
  if (r && typeof r === 'object' && !Array.isArray(r) && typeof r.taskId === 'string' && ('timeoutMs' in r || 'persistent' in r)) {
    taskId = r.taskId;
    timeoutMs = Number.isFinite(r.timeoutMs) && r.timeoutMs > 0 ? r.timeoutMs : null;
    persistent = r.persistent === true;
  } else {
    const m = MONITOR_TEXT_RE.exec(String(text || ''));
    if (!m) return null;
    taskId = m[1];
    timeoutMs = m[2] ? Number(m[2]) * UNIT_MS[m[3]] : null;
    persistent = !m[2];
  }
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(taskId)) return null;
  return { taskId, timeoutMs: persistent ? null : timeoutMs, persistent, ...(typeof at === 'string' ? { at } : {}) };
}
// 135 e3b (D9): CronCreate answers with its job – toolUseResult { id, humanSchedule, recurring, durable, nextFireAt,
// maxAgeMs }, in its text "Scheduled recurring job 782e29f2 (Every 10 minutes). …"
export const CRON_TEXT_RE = /^\s*Scheduled (recurring|one-shot|one-time|once)?\s*(?:job|task) ([A-Za-z0-9_-]{1,40}) \(([^)\n]{1,120})\)/i;
export function cronOf(r, text, at = null) {
  let out = null;
  if (r && typeof r === 'object' && !Array.isArray(r) && typeof r.id === 'string' && ('humanSchedule' in r || 'nextFireAt' in r)) {
    out = { taskId: r.id, schedule: typeof r.humanSchedule === 'string' ? r.humanSchedule.slice(0, 120) : '', recurring: r.recurring !== false, durable: r.durable === true, ...(Number.isFinite(r.nextFireAt) ? { nextFireAt: new Date(r.nextFireAt).toISOString() } : {}), ...(Number.isFinite(r.maxAgeMs) && r.maxAgeMs > 0 ? { maxAgeMs: r.maxAgeMs } : {}) };
  } else {
    const m = CRON_TEXT_RE.exec(String(text || ''));
    if (!m) return null;
    out = { taskId: m[2], schedule: m[3], recurring: !m[1] || /recurring/i.test(m[1]), durable: !/session-only/i.test(String(text)) && /durable|written to disk/i.test(String(text)) };
  }
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(out.taskId)) return null;
  return { ...out, ...(typeof at === 'string' ? { at } : {}) };
}
const resultText = (c) => (typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x) => x?.text || '').join(' ') : '');

/**
 * Claude Code transcript JSONL → { events (stream-json shape), prompts, model, tokens, notices }.
 * notices (047): tool_use id → the last task-notification status (completed / failed / killed / stopped).
 * opts.sidechain: keep sidechain lines – a sub-agent's own transcript (<session>/subagents/agent-<id>.jsonl) has only those.
 */
export function fromClaudeTranscript(text, { sidechain = false } = {}) {
  const events = [];
  const prompts = [];
  const notices = {};
  const noticeInfo = {}; // tool_use id → { status, at, exitCode?, outputFile?, interim? } of its last notice
  const taskNotices = {}; // task id (a sub-agent's agentId, a command's task id) → the same, of its last notice
  const taskTool = new Map(); // task id → the tool_use id that started it
  const toolNames = new Map(); // tool_use id → Monitor / CronCreate (their answers are read by name)
  // a notice comes as a queue "enqueue", then once more as its delivery – a "user" line (the session was idle) or a
  // queue "remove" (it was mid-turn: an attachment we do not read). A delivery of a block still pending is that repeat –
  // it may come after a newer notice was enqueued, so it never counts again.
  const pending = new Map(); // block → enqueued, not yet delivered
  // every background-work signal in the transcript's order (src/bg/claude.js folds them into the cards' state):
  // { type:'notice', seq, at, id (its <tool-use-id>), tool (bound tool_use id), taskIds, status, interim?, exitCode?, outputFile? }
  // { type:'launch', seq, at, tool, taskId, kind:'subagent'|'shell', outputPath? } · { type:'resume', seq, at, tool, taskId }
  const bgSignals = [];
  let seq = 0;
  const record = (n, at, op = 'deliver') => {
    const single = n.taskIds.length <= 1; // a block of several tasks never binds them to one tool_use id
    if (n.id && n.taskId && single) taskTool.set(n.taskId, n.id);
    const id = n.id || (n.taskId && single && taskTool.get(n.taskId)) || null;
    // D5: each task of a block of several goes back to its own tool_use
    const tools = id ? [id] : n.id ? [] : n.taskIds.map((t) => taskTool.get(t)).filter(Boolean);
    const key = n.block.replace(/\s+/g, ' ');
    if (op === 'enqueue') pending.set(key, (pending.get(key) || 0) + 1);
    else if (pending.get(key) > 0) {
      pending.set(key, pending.get(key) - 1);
      return;
    }
    const info = noticeInfoOf(n, at);
    if (!SIGN_ONLY.has(n.status)) {
      for (const tool of tools) {
        notices[tool] = n.status;
        noticeInfo[tool] = info;
      }
      for (const t of n.taskIds) taskNotices[t] = info;
    }
    bgSignals.push({ type: 'notice', seq, at: info.at, id: n.id, tool: id, taskIds: n.taskIds, ...info });
  };
  let model = null;
  const tokens = { input: 0, output: 0, cacheRead: 0 };
  let lastPrompt = null;
  let systemNotes = 0; // compact summaries and interruption notes – not prompts
  for (const line of String(text || '').split('\n')) {
    seq++;
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.type === 'queue-operation') {
      for (const n of noticesOf(ev.content)) record(n, ev.timestamp, ev.operation === 'enqueue' ? 'enqueue' : 'deliver');
      continue;
    }
    // 135 e3b (D9): a session cron job fired – its prompt follows as a "user" line with isMeta (never a prompt bubble)
    if (ev?.type === 'system' && ev.subtype === 'scheduled_task_fire' && typeof ev.taskId === 'string' && (!ev.isSidechain || sidechain)) {
      bgSignals.push({ type: 'fire', seq, at: typeof ev.timestamp === 'string' ? ev.timestamp : null, taskId: ev.taskId.slice(0, 40) });
      continue;
    }
    if (!ev || (ev.type !== 'user' && ev.type !== 'assistant') || (ev.isSidechain && !sidechain) || !ev.message) continue;
    const content = ev.message.content;
    if (ev.type === 'user') {
      if (Array.isArray(content) && content.some((c) => c?.type === 'tool_result')) {
        // a background Agent call answers at once ("async_launched") – its card keeps working until a notice
        const bg = ev.toolUseResult?.status === 'async_launched';
        // its agentId is the <task-id> of its notices
        const agentId = bg && typeof ev.toolUseResult.agentId === 'string' && /^[0-9a-f]{6,40}$/i.test(ev.toolUseResult.agentId) ? ev.toolUseResult.agentId : null;
        // 135 D3: SendMessage to a stopped sub-agent resumes it – its next notices carry this call's tool_use id
        const r = ev.toolUseResult;
        const resumed = r && typeof r === 'object' && !Array.isArray(r) ? [r.resumedAgentId, r.revivedAgentId].find((x) => typeof x === 'string' && /^[0-9a-f]{6,40}$/i.test(x)) : null;
        const at = typeof ev.timestamp === 'string' ? ev.timestamp : null;
        // a background command – its task id, output file and start time ride on its tool_result
        const res = content.filter((c) => c?.type === 'tool_result').map((c) => {
          const tool = typeof c.tool_use_id === 'string' ? c.tool_use_id : null;
          // a Monitor's / CronCreate's answer (only of a call of that name)
          const name = tool ? toolNames.get(tool) : null;
          const mon = name === 'Monitor' && !c.is_error ? monitorOf(r, resultText(c), at) : null;
          const cron = name === 'CronCreate' && !c.is_error ? cronOf(r, resultText(c), at) : null;
          const sh = !bg && !mon && !cron && !c.is_error ? bgOf(ev, c) : null;
          if (tool && (agentId || sh?.taskId || mon)) taskTool.set(agentId || sh?.taskId || mon.taskId, tool);
          if (agentId) bgSignals.push({ type: 'launch', seq, at, tool, taskId: agentId, kind: 'subagent' });
          else if (sh?.taskId) bgSignals.push({ type: 'launch', seq, at, tool, taskId: sh.taskId, kind: 'shell', ...(sh.outputPath ? { outputPath: sh.outputPath } : {}) });
          else if (mon) bgSignals.push({ type: 'launch', seq, at, tool, taskId: mon.taskId, kind: 'monitor' });
          else if (cron) bgSignals.push({ type: 'launch', seq, at, tool, taskId: cron.taskId, kind: 'cron' });
          if (resumed && !c.is_error) bgSignals.push({ type: 'resume', seq, at, tool, taskId: resumed });
          if (mon) return { ...c, ccsMon: mon };
          if (cron) return { ...c, ccsCron: cron };
          // ccsBg false: toolUseResult says it is no background command – chatEntries must not guess from the text
          return bg ? { ...c, ccsAsync: true, ...(agentId ? { ccsAgentId: agentId } : {}) } : sh ? { ...c, ccsBg: sh } : ev.toolUseResult && typeof ev.toolUseResult === 'object' ? { ...c, ccsBg: false } : c;
        });
        events.push({ type: 'user', message: { content: res } });
        continue;
      }
      if (ev.isCompactSummary) {
        // before the notice / meta checks – a summary may quote a <task-notification>
        systemNotes++;
        lastPrompt = null;
        events.push({ type: 'zenobot', subtype: 'compact', text: userText(content).trim() });
        continue;
      }
      const ns = noticesOf(userText(content));
      if (ns.length || ev.origin?.kind === 'task-notification') {
        for (const n of ns) record(n, ev.timestamp);
        lastPrompt = null;
        continue; // never a prompt bubble – the sub-agent's card shows it
      }
      if (ev.isMeta) {
        // "[Image: source: <path>]" notes after a prompt with "[Image #N]" – which file each image came from
        const last = lastPrompt;
        const srcs = [...userText(content).matchAll(/\[Image: source: ([^\]\n]+)\]/g)].map((m) => m[1].trim());
        if (last && srcs.length) {
          last.images ||= [];
          for (const p of srcs) last.images.push({ n: last.imageIds[last.images.length] ?? last.images.length + 1, path: p });
        }
        continue;
      }
      const t = userText(content).trim();
      if (!t || NOISE.test(t)) {
        lastPrompt = null; // a note after it is not about the prompt before
        continue;
      }
      // the summary that continues a compacted conversation and "[Request interrupted by user]" are written as
      // "user" lines the user never typed – a separator / a small note in Messages, never a prompt (title, turns, journal)
      const mark = systemMark(t);
      if (mark) {
        systemNotes++;
        lastPrompt = null;
        events.push({ type: 'zenobot', subtype: mark, text: t });
        continue;
      }
      prompts.push(t);
      const ids = Array.isArray(ev.imagePasteIds) ? ev.imagePasteIds.map(Number) : [...t.matchAll(/\[Image #(\d+)\]/g)].map((m) => Number(m[1]));
      const pe = { type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: t }] } };
      Object.defineProperty(pe, 'imageIds', { value: ids, enumerable: false });
      lastPrompt = pe;
      events.push(pe);
    } else if (Array.isArray(content)) {
      const keep = content.filter((c) => c && (c.type === 'text' || c.type === 'tool_use'));
      for (const c of keep) if (c.type === 'tool_use' && typeof c.id === 'string' && (c.name === 'Monitor' || c.name === 'CronCreate')) toolNames.set(c.id, c.name);
      if (ev.message.model && ev.message.model !== '<synthetic>') model = ev.message.model;
      const u = ev.message.usage;
      if (u) {
        tokens.input += (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        tokens.output += u.output_tokens || 0;
        tokens.cacheRead += u.cache_read_input_tokens || 0; // 184: the cache hit rate in the usage sheet
      }
      if (keep.length) events.push({ type: 'assistant', message: { content: keep } });
    }
  }
  return { events, prompts, model, tokens: tokens.input || tokens.output ? tokens : null, notices, noticeInfo, taskNotices, bgSignals, systemNotes };
}

/** One Hermes session (a line of `hermes sessions export --format jsonl`) → same shape as fromClaudeTranscript. */
export function fromHermesSession(s) {
  const events = [];
  const prompts = [];
  const delegateIds = new Set();
  for (const m of Array.isArray(s?.messages) ? s.messages : []) {
    if (!m || typeof m !== 'object' || m.active === 0) continue;
    if (m.role === 'user') {
      const t = userText(m.content).trim();
      // 135 e4 (D11): Hermes's notice of a finished background process / delegation – a signal, not a prompt
      if (!t || isHermesNotice(t)) continue;
      prompts.push(t);
      events.push({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: t }] } });
    } else if (m.role === 'assistant') {
      const content = [];
      const t = userText(m.content).trim();
      if (t) content.push({ type: 'text', text: t });
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        let input = {};
        try {
          input = typeof tc?.function?.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc?.function?.arguments || {};
        } catch {
          input = { arguments: tc.function.arguments };
        }
        const name = tc?.function?.name || tc?.name || 'tool';
        // a delegate_task call keeps its id (its sub-agent cards are linked by it), so does a background
        // process (135 e4, its card); other calls pair by order
        const id = (name === 'delegate_task' || backgroundCall(name, input)) && (tc?.id || tc?.call_id) ? String(tc.id || tc.call_id) : null;
        if (id) delegateIds.add(id);
        content.push({ type: 'tool_use', name, input, ...(id ? { id } : {}) });
      }
      if (content.length) events.push({ type: 'assistant', message: { content } });
    } else if (m.role === 'tool') {
      const id = m.tool_call_id && delegateIds.has(String(m.tool_call_id)) ? String(m.tool_call_id) : null;
      events.push({ type: 'user', message: { content: [{ type: 'tool_result', content: userText(m.content) || String(m.content ?? ''), ...(id ? { tool_use_id: id } : {}) }] } });
    }
  }
  const cost = typeof s?.actual_cost_usd === 'number' ? s.actual_cost_usd : typeof s?.estimated_cost_usd === 'number' ? s.estimated_cost_usd : null;
  const tokens = s && (s.input_tokens != null || s.output_tokens != null) ? { input: s.input_tokens ?? 0, output: s.output_tokens ?? 0 } : null;
  return { events, prompts, model: s?.model || null, tokens, costUsd: cost, sessionId: s?.id || null };
}

/** Runs a CLI command and collects stdout (absolute paths directly, bare names through the user's login shell). */
async function capture(argv, cwd, timeoutMs = 30000) {
  const direct = argv[0].includes('/');
  // appdata.js is loaded lazily: it imports store.js, which imports this module
  const { file, args } = direct ? { file: argv[0], args: argv.slice(1) } : (await import('./appdata.js')).shellLaunch(argv);
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], env: cleanAgentEnv(process.env, { NO_COLOR: '1' }) });
    } catch {
      return resolve({ ok: false, out: '' });
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => (clearTimeout(timer), resolve({ ok: false, out })));
    child.on('close', (code) => (clearTimeout(timer), resolve({ ok: code === 0, out })));
  });
}

/**
 * Finds the Hermes session this entry ran (Hermes v0.23.5): `hermes sessions list --workspace <dir>` (newest
 * first; sessions without messages are hidden) gives the ids; each candidate is exported with
 * `hermes sessions export --session-id <id> --format jsonl <file>` and the first one that started after the entry
 * (5 s margin) wins. (`sessions export --after/--cwd` is not used: its filters only match sessions marked ended, and
 * a session closed with the terminal may not be.)
 * Result: { found, session } · { found:false, empty:true } only on positive evidence that nothing new was recorded
 * (no rows listed, or every listed session cleanly exported and older) · { found:false, reason } otherwise.
 */
export async function findHermesSession(run, tmpDir) {
  const base = commandParts(run.command);
  // a continued entry (hermes --resume <id>) already knows its session: export that one
  if (run.sessionId && run.resumes) {
    const out = path.join(tmpDir, `${run.id}.hermes-export`);
    const r = await capture([...base, 'sessions', 'export', '--session-id', run.sessionId, '--format', 'jsonl', out], run.cwd);
    let session = null;
    try {
      session = JSON.parse(fs.readFileSync(out, 'utf8').split('\n').find((l) => l.trim()));
    } catch {}
    try {
      fs.unlinkSync(out);
    } catch {}
    if (r.ok && session) return { found: true, session };
  }
  const list = await capture([...base, 'sessions', 'list', '--workspace', run.cwd, '--limit', '5'], run.cwd);
  if (!list.ok) return { found: false, reason: '`hermes sessions list` failed' };
  const lines = list.out.split('\n').map((l) => l.trim());
  const sep = lines.findIndex((l) => /^[─-]{10,}$/.test(l));
  const rows = (sep >= 0 ? lines.slice(sep + 1) : lines).filter((l) => l && !l.startsWith('…') && !/^Title\s/.test(l));
  if (sep >= 0 && !rows.length) return { found: false, empty: true };
  if (sep < 0 && /no sessions/i.test(list.out)) return { found: false, empty: true };
  const ids = [];
  for (const line of rows) {
    const last = line.split(/\s+/).pop();
    if (last && /^[\w-]{8,}$/.test(last) && /\d/.test(last)) ids.push(last);
  }
  if (!ids.length || ids.length < rows.length) return { found: false, reason: 'could not read the `hermes sessions list` output' };
  const since = Date.parse(run.startedAt) / 1000 - 5;
  let unsure = false;
  for (const id of ids) {
    const out = path.join(tmpDir, `${run.id}.hermes-export`);
    const r = await capture([...base, 'sessions', 'export', '--session-id', id, '--format', 'jsonl', out], run.cwd);
    let session = null;
    try {
      session = JSON.parse(fs.readFileSync(out, 'utf8').split('\n').find((l) => l.trim()));
    } catch {}
    try {
      fs.unlinkSync(out);
    } catch {}
    const started = typeof session?.started_at === 'number' ? session.started_at : NaN;
    if (!r.ok || !session || !Number.isFinite(started)) {
      unsure = true;
      continue;
    }
    if (started >= since) return { found: true, session };
  }
  return unsure ? { found: false, reason: '`hermes sessions export` failed' } : { found: false, empty: true };
}

// ---------- the end of a session ----------

const finishing = new Set(); // entries this process is closing right now

/**
 * Closes a session entry after its terminal ended: reads the transcript, drops an empty session (no user prompt),
 * otherwise fills the entry (first prompt, duration, exit code, tokens/cost when known), stores the transcript and
 * starts the summary. Idempotent – the entry is re-read, and an entry that is no longer "running" is left alone.
 * Resolves to the saved entry, or null when it was dropped / not found.
 */
export async function finishSession(dir, runId, { exitCode = null, signal = null, finishedAt = new Date().toISOString(), interrupted = false, idle = false, output = null } = {}) {
  if (finishing.has(runId)) return null;
  const file = runFile(dir, runId, 'json');
  const run = readRun(dir, runId);
  // a chat (chat.js) is not closed by a terminal – it ends with "End session"
  if (!run || run.kind !== 'session' || run.mode === 'chat' || run.status !== 'running') return run || null;
  if (run.agent === 'shell') return finishShell(dir, run, { exitCode, signal, finishedAt, interrupted, idle, output });
  // an entry this domek.sh did not create (a file put in the project) is closed, but nothing is run for it
  const own = ownRun(dir, runId);
  finishing.add(runId);
  try {
    let t = { events: [], prompts: [], model: null, tokens: null };
    let note = null;
    if (!own) {
      // no transcript is looked up or copied into the project (Claude / Hermes / Antigravity) for such an entry
      note = `no transcript – ${NOT_OWN}`;
    } else {
      // the agent's adapter reads its transcript (src/agents/<agent>.js readTranscript): { t } · { t: null, note }
      // (kept with the note) · { t: null } (nothing there: an empty new session is dropped below). Its own log
      // (runs/<id>.<ext>, never a path from the entry – 075) is removed by it.
      const r = await adapterOf(run).readTranscript({ dir, run, finishedAt });
      if (r.t) t = r.t;
      if (r.sessionId) run.sessionId = r.sessionId;
      if (r.costUsd != null) run.costUsd = r.costUsd;
      if (r.note) note = r.note;
      delete run.logPath;
      delete run.agyLog; // (its name before 108 e2)
    }
    // re-check: another process may have closed it meanwhile
    const now = readJson(file);
    if (!now || now.status !== 'running') return now || null;
    keepNameOf(run, now); // renamed while the transcript was read (030): the newer name is kept
    // an empty new session is dropped; a continued one never is (it had content before)
    if (!t.prompts.length && !t.systemNotes && !note && !run.resumes) {
      deleteRun(dir, runId);
      return null;
    }
    // a continued entry whose transcript could not be read this time keeps what it had (transcript, prompt, name)
    const keepOld = run.resumes && !t.events.length;
    if (!keepOld) {
      fs.writeFileSync(runFile(dir, runId, 'jsonl'), t.events.map((e) => JSON.stringify(e)).join('\n') + (t.events.length ? '\n' : ''));
      run.prompt = titlePrompt(t.prompts) || t.prompts[0] || '';
      const titled = titlePrompt(t.prompts);
      setAutoName(run, titled ? `${SESSION_NAME}: ${oneLine(titled, 60)}` : SESSION_NAME); // never over the user's name
      run.numTurns = t.prompts.length || null;
    }
    run.model = t.model || run.model || null;
    if (t.tokens) run.tokens = t.tokens;
    run.finishedAt = finishedAt;
    run.exitCode = exitCode;
    run.durationMs = Date.parse(finishedAt) - Date.parse(run.startedAt);
    if (idle) run.endedBy = 'idle';
    delete run.asleep;
    if (interrupted) {
      run.status = 'interrupted';
      run.error = 'the app was closed while the session was open';
    } else if (idle) run.status = 'success';
    else if (exitCode && !signal) {
      run.status = 'error';
      run.error = `${adapterOf(run).bin} exited with code ${exitCode}`;
    } else run.status = 'success';
    delete run.pid;
    if (note) {
      run.recap = { state: 'done', summary: note, steps: [], files: [], todo: [], checkedAt: new Date().toISOString() };
      saveRun(dir, run);
      return run;
    }
    return startRecap(dir, run);
  } finally {
    finishing.delete(runId);
  }
}

/** A shell session ends: its output is saved (runs/<id>.term, private, ≤ 200 KB); no transcript, no summary. */
function finishShell(dir, run, { exitCode, signal, finishedAt, interrupted, idle, output }) {
  if (typeof output === 'string' && output) {
    const max = 200 * 1024;
    const text = output.length > max ? output.slice(output.length - max) : output;
    try {
      fs.writeFileSync(runFile(dir, run.id, 'term'), text, { mode: 0o600 });
    } catch {}
  }
  run.finishedAt = finishedAt;
  run.exitCode = exitCode;
  run.durationMs = Date.parse(finishedAt) - Date.parse(run.startedAt);
  if (idle) run.endedBy = 'idle';
  delete run.asleep;
  if (interrupted) {
    run.status = 'interrupted';
    run.error = 'the app was closed while the shell was open';
  } else run.status = 'success'; // a shell's exit code is whatever its last command returned – not an error of the session
  run.recap = { state: 'done', summary: 'Shell session – not summarized (its content is never sent to a model).', steps: [], files: [], todo: [], skipped: true, checkedAt: new Date().toISOString() };
  delete run.pid;
  saveRun(dir, run);
  return Promise.resolve(run);
}

/**
 * listRuns() hook for a "running" session whose terminal is gone: the app that hosted it (hostPid) handles the end
 * itself; when that app is gone too (crash, quit), the entry is closed here (in the background).
 * Returns true when it started closing the entry.
 */
export function settleOrphanSession(dir, run, procAlive) {
  if (run.mode === 'chat' || run.status !== 'running') return false;
  markDetached(run, null);
  // asleep – no process on purpose; a host wakes it or adopts it after a restart. Asleep for sessionExpireDays
  // (also with no host left to adopt it): it ends for real, like an idle end (summary, Continue still works)
  if (run.asleep) {
    if (!sleepExpired(run)) {
      // its host is gone and nobody adopted it (a serve killed without putting its sessions to sleep again…)
      if (hostState(dir, run, run.asleep.host?.pid) === 'none') markDetached(run, 'asleep');
      return false;
    }
    finishSession(dir, run.id, { idle: true }).catch(() => {});
    return true;
  }
  const host = hostState(dir, run, run.hostPid);
  if (procAlive(run.pid, run.startedAt)) {
    // the agent runs, but nobody holds its terminal (the serve that hosted it was killed) – "detached":
    // marked only (never stopped automatically); Take over stops it and resumes the session in a new terminal
    if (host === 'none') markDetached(run, 'process');
    return false;
  }
  // this process hosts it (its PTY exit handler closes it), or the hosting app is still running
  if (host === 'hosted') return false;
  finishSession(dir, run.id, { interrupted: true }).catch(() => {});
  return true;
}

// ---------- 123: sessions nobody hosts any more ----------

/**
 * The PTY hosts of this process (src/terminal.js createTermHost; the desktop app for the serve it attaches to) say
 * whether they hold a running entry: fn(dir, run, hostPid) → true (its terminal is here) · false (that host is mine
 * and the entry has no terminal there) · undefined (not mine). → a function that unregisters it.
 */
const ptyHosts = new Set();
export function registerPtyHost(fn) {
  ptyHosts.add(fn);
  return () => ptyHosts.delete(fn);
}

/**
 * 'hosted' | 'none' for the host (pid) of a running terminal entry. A live process that no registered host speaks
 * for counts as hosting it (another app's PTY can't be looked into) – never "none" for a process that may hold it.
 */
export function hostState(dir, run, hostPid) {
  let mine = false;
  for (const f of ptyHosts) {
    let v;
    try {
      v = f(dir, run, hostPid);
    } catch {}
    if (v === true) return 'hosted';
    if (v === false) mine = true;
  }
  if (mine) return 'none';
  if (hostPid === process.pid) return 'hosted';
  return hostPid && isAlive(hostPid) ? 'hosted' : 'none';
}

/**
 * Take over: the plan of a detached entry – the same agent resumed in a new terminal (like waking it, 064: Claude
 * --resume <id>, Hermes / Antigravity --resume <id>), in the same entry. Throws for an entry that is not running.
 */
export function takeOverPlan(dir, runId) {
  const run = readRun(dir, runId);
  if (!run || run.kind !== 'session' || run.mode === 'chat') throw new Error('this entry is not a terminal session');
  if (run.status !== 'running') throw new Error('this session has ended – Continue it instead');
  const w = wakePlan(dir, runId);
  return { ...w, run, seed: '', title: sessionTitleOf(run) };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitGone(pid, ms) {
  for (let t = 0; t < ms; t += 100) {
    if (!isAlive(pid)) return true;
    await pause(100);
  }
  return !isAlive(pid);
}
function sendSig(pid, sig) {
  try {
    process.kill(-pid, sig); // a terminal's process leads its own group (its tools with it)
    return;
  } catch {}
  try {
    process.kill(pid, sig);
  } catch {}
}

/**
 * Take over: stops the agent process of a detached entry – only when it is provably that process (its pid started
 * when the entry says: sameProcess === true; an unknown identity is never signalled). SIGTERM, then SIGKILL.
 * → { ok: true } (stopped, or already gone) · { ok: false, error }
 */
export async function stopOrphan(run, { termMs = 3000, killMs = 2000 } = {}) {
  const pid = Number(run?.pid);
  if (!Number.isInteger(pid) || pid <= 1 || !isAlive(pid)) return { ok: true };
  if (sameProcess(pid, run.startedAt) !== true) return { ok: false, error: `process ${pid} cannot be confirmed as this session's agent – not stopping it` };
  sendSig(pid, 'SIGTERM');
  if (await waitGone(pid, termMs)) return { ok: true };
  if (sameProcess(pid, run.startedAt) === true) sendSig(pid, 'SIGKILL');
  return (await waitGone(pid, killMs)) ? { ok: true } : { ok: false, error: `process ${pid} did not stop` };
}

/** run.detached: 'process' (agent alive, no terminal) · 'asleep' (asleep, no host) – not saved, not copied. */
function markDetached(run, v) {
  if (!v) {
    if (run.detached) delete run.detached;
    return;
  }
  Object.defineProperty(run, 'detached', { value: v, enumerable: false, configurable: true, writable: true });
}

// ---------- summary (Claude haiku, detached) ----------

const RECAP_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    summary: { type: 'string' },
    steps: { type: 'array', items: { type: 'string' }, maxItems: 8 },
    files: { type: 'array', items: { type: 'string' }, maxItems: 15 },
    todo: { type: 'array', items: { type: 'string' }, maxItems: 5 },
  },
  required: ['summary', 'steps', 'files', 'todo'],
});

// the agents named from the registry (built when used – the registry imports this module back)
const recapSystem = () => `You summarize an interactive coding-agent session (${ADAPTER_IDS.map((id) => ADAPTERS[id].label).join(' or ')}) that a user ran by hand in a project folder.
Describe the session – do not grade it.
summary: 1–3 sentences: what the user wanted and what was done.
steps: 2–8 short items, in order, of what was actually done (from the transcript).
files: the files that were changed or created (paths, from the transcript and the GIT STATE section); empty if none.
todo: 0–5 concrete things left to do (open questions, failing tests, unfinished parts); empty if nothing is left.
Write in the language the user used in the session.`;

export function buildRecapInput(dir, run) {
  const { events } = readStream(dir, run.id);
  const lines = transcriptLines(events).map((t) => `${t.kind === 'prompt' ? 'USER:' : t.kind === 'tool' ? '→' : t.kind === 'error' ? '✖' : t.kind === 'text' ? 'AGENT:' : '  ←'} ${t.kind === 'text' || t.kind === 'prompt' ? cut(t.text, 1500) : t.text}`);
  const shown = lines.length > 150 ? ['…', ...lines.slice(-150)] : lines;
  return [
    `Working directory: ${run.cwd}`,
    `Agent: ${adapterOf(run).label} · started ${run.startedAt}, ended ${run.finishedAt}`,
    '',
    'TRANSCRIPT:',
    cut(shown.join('\n'), 60000) || '(empty)',
    '',
    'GIT STATE (collected after the session):',
    gitFacts(run.cwd, run.startedAt),
  ].join('\n');
}

/** Starts the summary in the background (result → <id>.recap, read by finalizeRecap from listRuns). */
export function startRecap(dir, run, { model = 'haiku' } = {}) {
  // only for entries this domek.sh created – the command and folder come from its copy in ~/.domek/runmeta
  if (!ownRun(dir, run.id)) {
    run.recap = { state: 'done', summary: `not summarized: ${NOT_OWN}.`, steps: [], files: [], todo: [], skipped: true, checkedAt: new Date().toISOString() };
    saveRun(dir, run);
    return run;
  }
  const command = run.claudeCommand || defaultCommand();
  if (!commandExists(command)) {
    run.recap = { state: 'done', summary: `no summary: Claude Code ("${commandParts(command)[0]}") was not found – summaries run on Claude Code.`, steps: [], files: [], todo: [], skipped: true, checkedAt: new Date().toISOString() };
    saveRun(dir, run);
    return run;
  }
  const out = fs.openSync(runFile(dir, run.id, 'recap'), 'w');
  const err = fs.openSync(runFile(dir, run.id, 'recap.err'), 'w');
  const [bin, ...pre] = commandParts(command);
  const args = [
    ...pre,
    '-p',
    '--output-format', 'json',
    '--no-session-persistence',
    '--safe-mode',
    '--strict-mcp-config',
    '--max-budget-usd', '0.10',
    '--model', model,
    '--system-prompt', recapSystem(),
    '--tools', '',
    '--json-schema', RECAP_SCHEMA,
  ];
  let child;
  try {
    child = spawn(bin, args, { cwd: run.cwd, stdio: ['pipe', out, err], detached: true, env: cleanAgentEnv(process.env, { CC_SCHEDULER_RECAP: run.id }) });
  } catch (e) {
    fs.closeSync(out);
    fs.closeSync(err);
    run.recap = { state: 'done', summary: `failed to start the summary: ${e.message}`, steps: [], files: [], todo: [], checkedAt: new Date().toISOString() };
    saveRun(dir, run);
    return run;
  }
  fs.closeSync(out);
  fs.closeSync(err);
  run.recap = { state: 'checking', pid: child.pid, model, startedAt: new Date().toISOString() };
  saveRun(dir, run);
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(buildRecapInput(dir, run));
  child.unref();
  return run;
}

/** Fills run.recap from <id>.recap once the summarizer is done. Returns true if run.recap changed. */
export function finalizeRecap(dir, run, procAlive) {
  let text = '';
  try {
    text = fs.readFileSync(runFile(dir, run.id, 'recap'), 'utf8').trim();
  } catch {}
  let res = null;
  try {
    res = text ? JSON.parse(text.split('\n').filter(Boolean).pop()) : null;
  } catch {}
  if (!res && procAlive(run.recap.pid, run.recap.startedAt)) return false;
  const base = { state: 'done', model: run.recap.model, checkedAt: new Date().toISOString(), costUsd: res?.total_cost_usd ?? null };
  const so = res?.structured_output;
  const strs = (a) => (Array.isArray(a) ? a.map(String).filter(Boolean) : []);
  if (so && typeof so.summary === 'string') {
    run.recap = { ...base, summary: so.summary, steps: strs(so.steps), files: strs(so.files), todo: strs(so.todo) };
  } else {
    let err = '';
    try {
      err = fs.readFileSync(runFile(dir, run.id, 'recap.err'), 'utf8').trim().split('\n').slice(-2).join(' ');
    } catch {}
    run.recap = { ...base, summary: `could not summarize: ${res?.subtype || res?.result || err || 'the summarizer exited without a result'}`.slice(0, 300), steps: [], files: [], todo: [], failed: true };
  }
  return true;
}
