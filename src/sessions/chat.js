// Chat sessions ("New session" → Chat in domek serve / the phone, and in the desktop app): a custom session (session.js,
// kind "session", trigger "custom") in which every user message is one `claude -p --output-format stream-json`
// process in the project folder (Hermes Agent: one `hermes chat --oneshot --format stream-json`, see HERMES_CHAT_MODES);
// the next message continues it with `--resume <session id>`. Nothing waits for
// input, so the page only shows the messages and folds the tool calls.
//
// One file is the source of truth: runs/<id>.jsonl. Before each turn the user's message is appended there as
// {type:"user", ccsPrompt:true, …} (claude -p does not echo the prompt), then claude's stdout is appended to the same
// file by the detached process itself – so a reload, a restarted server, the history transcript (transcript.js) and
// the summary (session.js startRecap) all read the same thing. Notes of our own ({type:"zenobot", subtype:"stopped" |
// "error"}) mark turns that ended without a result; readers that do not know them skip them.
//
// Entry states: status "running" only while a turn is in flight (run.turn = { pid, startedAt, errAt, stopping }),
// otherwise "success"; run.chat.open = true until "End session" (then the haiku summary, as in 011). Sending to an
// ended chat opens it again (the next End writes a new summary).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readJson, runFile, readStream, dataDir, validRunId, runProcessAlive, sameProcess } from '../core/store-io.js';
import { saveRun, readRun, deleteRun } from '../core/store-runs.js';
import { loadConfig } from '../core/config.js';
import {
  defaultHermesCommand,
  commandParts,
  SESSION_NAME,
  CHAT_PERMISSION_MODES,
  CHAT_DEFAULT_MODE,
  HERMES_CHAT_MODES,
  HERMES_DEFAULT_MODE,
  AGENT_TOOL,
  UUID_RE,
} from '../agents/meta.js';
import { hermesArgs } from './run-args.js';
import { defaultCommand, commandExists, approvedCommand, privateDir } from '../core/registry.js';
import { branchFields, startRecap } from './session.js';
import { claudeTranscriptPath, fromClaudeTranscript } from './transcript-utils.js';
import { chatEntries, turnInProgress } from './chat-entries.js';
import { claudeSessionMessages, branchSegment, claudeSessionSubagentThread } from '../agents/claude-live.js';
import { shellView, SHELL_REF_RE } from './shells.js';
import { claudeSessionBg } from '../bg/index.js';
import { cleanAgentEnv } from '../agents/agent-env.js';
import { setAutoName, claudeNameArgs, hermesRename } from '../core/names.js';
import { budgetHint } from '../agents/hermes-config.js';
import { APPROVE_TOOL, writeMcpConfig, pendingRequests, cancelPending, decide, approveTimeoutMs } from '../guards/approve.js';
import { checkAttachments, attachmentsText, outboxText, chatOutboxDir, turnFiles, dropEmptyOutbox, uploadsDir } from '../files/uploads.js';
import { dataInProject } from '../core/migrate.js';
import { liveTerminalFor, TERMINAL_BUSY } from './session-guard.js';
import { subagentThread } from '../agents/subagents.js';
import { missingAgentMessage, ensureAgentOnPath } from '../agents/agents.js';
import { envPair } from '../core/brand.js';
import { adapterOf, chatAgentIds, idList } from '../agents/index.js';
import { isAssistantDir, assistantMcpServers } from './assistant-env.js';
import { sumResultTokens } from '../core/usage.js';
import { contextOfStream, contextView } from '../core/context-window.js';
import { foldEvent, billingLabel } from '../core/billing.js';

export {
  CHAT_PERMISSION_MODES,
  CHAT_DEFAULT_MODE,
  HERMES_CHAT_MODES,
  HERMES_DEFAULT_MODE,
  AGENT_TOOL,
  chatEntries,
  turnInProgress,
  claudeSessionMessages,
  branchSegment,
  claudeSessionSubagentThread,
};

/** The agent of a chat entry (one with no chat part – never written by chatStart – reads as Claude's) and its chat part. */
const chatAgentOf = (run) => (adapterOf(run).chat ? adapterOf(run).id : 'claude');
const chatOf = (run) => adapterOf(chatAgentOf(run)).chat;

/** `claude --help` 2.1.332 lists "manual" (no "default"); the docs call it Manual mode. */
const ASK_BASE_MODE = 'manual';

/**
 * allowedTools / disallowedTools of a chat: "Read,Edit,Bash(git *)" or a list → normalized array, or { error }.
 * Commas inside (…) belong to the pattern. Each item: a tool name (letters, digits, _ . -; MCP: mcp__srv__tool)
 * with an optional (pattern) – no control characters, never starting with "-" (it would read as a flag).
 */
export const TOOL_ITEM_RE = /^[A-Za-z_][\w.-]{0,99}(\([^()]{0,300}\))?$/;
export function parseToolList(value, label = 'allowedTools') {
  if (value == null || value === '') return [];
  let items;
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') {
    items = [];
    let depth = 0;
    let cur = '';
    for (const ch of value) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if ((ch === ',' || ch === '\n') && depth === 0) {
        items.push(cur);
        cur = '';
      } else cur += ch;
    }
    items.push(cur);
  } else return { error: `${label}: expected a comma-separated list` };
  const out = [];
  for (const raw of items) {
    if (typeof raw !== 'string') return { error: `${label}: expected text` };
    const t = raw.trim();
    if (!t) continue;
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(t)) return { error: `${label}: control characters are not allowed` };
    if (t.startsWith('-')) return { error: `${label}: "${oneLine(t, 30)}" must not start with "-"` };
    if (!TOOL_ITEM_RE.test(t)) return { error: `${label}: "${oneLine(t, 40)}" is not a tool name or pattern (e.g. Read, Bash(git *), mcp__server__tool)` };
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > 50) return { error: `${label}: at most 50 items` };
  return out;
}
/*
 * Hermes Agent chat (checked against `hermes chat --help`, hermes_cli/stream_json.py, tools/approval.py): every
 * message is `hermes [--usage-file F] chat --query-file - --oneshot --format stream-json [-m M] [--resume ID]
 * [--yolo]` – the same one-shot path as a Hermes task (runner.js hermesArgs), the message on stdin (never in argv, so a
 * text starting with "-" is never a flag). Hermes names the session itself: the id comes from the stream (result,
 * init) and the next message adds `--resume <id>`. -m only on the first message (a resume keeps the route the session
 * was created with; Hermes refuses a different one). No interactive approvals in a one-shot run:
 *  - "rules" (default): Hermes' own approval rules – a command it flags as dangerous is decided by
 *    approvals.single_query_mode in ~/.hermes/config.yaml (default "deny": blocked at once, the agent is told);
 *  - "yolo": `--yolo`, every approval prompt bypassed.
 */
export const CHAT_MAX_TEXT = 100_000;
/** 146 e2: message ids a chat remembers (run.chat.mids) – a Retry of one of them is not sent again */
const CHAT_MIDS_MAX = 30;
const MODEL_RE = /^[A-Za-z0-9][\w.:/[\]-]{0,99}$/;

const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

function newChatId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-chat-${randomUUID().slice(0, 4)}`;
}

function claudeCommandOf(dir) {
  try {
    return approvedCommand(dir, loadConfig(dir).config); // the file's command only from an approved domek.json
  } catch {
    return defaultCommand();
  }
}

/** The chat entry, or an error object. */
function loadChat(dir, id) {
  if (!validRunId(id)) return { error: 'invalid chat id' };
  // mode, tools, model, command and folder come from the trusted copy in ~/.domek/runmeta, not from the file
  const run = readRun(dir, id);
  if (!run || run.kind !== 'session' || run.mode !== 'chat') return { error: 'no such chat' };
  return { run };
}

// processes started by this process: chat id → child (exit → settle at once, stop without a pid check)
const children = new Map();

/** Starts a chat (no process yet – the first message starts one). */
export function chatStart(dir, { agent = 'claude', permissionMode = null, model = null, allowedTools = null, disallowedTools = null } = {}) {
  agent = agent == null || agent === '' ? 'claude' : agent;
  const chatIds = chatAgentIds(); // the agents with a chat part (Antigravity has live sessions only)
  if (!chatIds.includes(agent)) return { ok: false, error: `unknown agent "${oneLine(agent, 20)}" (allowed: ${idList(chatIds)})` };
  const ac = adapterOf(agent).chat;
  const allowed = parseToolList(allowedTools, 'allowedTools');
  if (allowed.error) return { ok: false, error: allowed.error };
  const disallowed = parseToolList(disallowedTools, 'disallowedTools');
  if (disallowed.error) return { ok: false, error: disallowed.error };
  if (!ac.toolLists && (allowed.length || disallowed.length)) return { ok: false, error: 'allowed / disallowed tools are for Claude Code only' };
  const modes = ac.modes;
  const mode = permissionMode || ac.defaultMode;
  if (typeof mode !== 'string' || !modes.includes(mode)) return { ok: false, error: `unknown permission mode "${oneLine(mode, 30)}" (allowed: ${modes.join(', ')})` };
  const m = model == null || model === '' ? null : String(model).trim();
  if (m && !MODEL_RE.test(m)) return { ok: false, error: `invalid model name "${oneLine(m, 40)}"` };
  const claudeCommand = claudeCommandOf(dir);
  // the agent's command comes from the server only (config / DOMEK_HERMES_BIN), never from the page
  const command = agent === 'claude' ? claudeCommand : adapterOf(agent).defaultCommand();
  // a Claude chat checks its command per message (tests and wrappers start one without it); Hermes at once (051: how to install it)
  if (ac.checkCommandAtStart && !commandExists(command) && !ensureAgentOnPath(agent, command)) return { ok: false, error: missingAgentMessage(agent, commandParts(command)[0]), missing: agent };
  const run = {
    id: newChatId(),
    kind: 'session',
    mode: 'chat',
    trigger: 'custom',
    name: SESSION_NAME,
    prompt: '',
    cwd: dir,
    agent,
    command,
    claudeCommand,
    permissionMode: mode,
    model: m,
    ...(allowed.length ? { allowedTools: allowed } : {}),
    ...(disallowed.length ? { disallowedTools: disallowed } : {}),
    sessionId: null,
    chat: { open: true, resumable: false },
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'success',
    turn: null,
  };
  saveRun(dir, run, { launch: true }); // mode, tools, model, command, folder → ~/.domek/runmeta
  fs.writeFileSync(runFile(dir, run.id, 'jsonl'), '');
  return { ok: true, chatId: run.id, run };
}

/**
 * 185: Branch on a chat – a new chat with the parent's settings (agent, mode, model, tools, folder) whose first message
 * forks the parent's conversation (`--resume <parent> --fork-session --session-id <new>`), so it goes on by itself.
 * The parent's messages are copied into its stream (the view shows the history it starts from); their cost and
 * tokens are dropped from the copy (counted once – in the parent) and so are system events (model / billing).
 */
export function chatBranch(dir, parentId) {
  const { run: parent, error } = loadChat(dir, parentId);
  if (error) return { ok: false, error };
  const a = adapterOf(chatAgentOf(parent));
  if (!a.branch) return { ok: false, error: `${a.label} cannot branch a conversation – Branch is for Claude Code sessions` };
  if (!parent.sessionId || !parent.chat?.resumable) return { ok: false, error: 'nothing to branch yet – send a message first' };
  const r = chatStart(dir, { agent: chatAgentOf(parent), permissionMode: parent.permissionMode, model: parent.model, allowedTools: parent.allowedTools || null, disallowedTools: parent.disallowedTools || null });
  if (!r.ok) return r;
  const run = r.run;
  Object.assign(run, branchFields(parent));
  if (parent.cwd) run.cwd = parent.cwd;
  run.chat = { ...run.chat, forkFrom: parent.sessionId };
  try {
    const lines = [];
    for (const e of readStream(dir, parent.id).events) {
      if (!e || typeof e !== 'object' || e.type === 'system') continue;
      if (e.type === 'result') {
        const { total_cost_usd: _c, usage: _u, modelUsage: _m, ...rest } = e;
        lines.push(JSON.stringify({ ...rest, branchCopy: true }));
      } else lines.push(JSON.stringify(e));
    }
    if (lines.length) fs.writeFileSync(runFile(dir, run.id, 'jsonl'), lines.join('\n') + '\n');
  } catch {}
  saveRun(dir, run, { launch: true });
  return { ok: true, chatId: run.id, run };
}

/**
 * A message is in flight while the entry has a turn (cleared only by settleTurn). Not run.status alone: a domek from
 * before chat sessions (an old daemon / serve still running) reads a chat as a plain run and rewrites its status.
 */
const inFlight = (run) => !!(run && (run.turn || run.status === 'running'));
const turnAlive = (run, procAlive = runProcessAlive) => !!(run.turn?.pid && (children.has(run.id) || procAlive(run.turn.pid, run.turn.startedAt)));

function appendLine(dir, id, obj) {
  const file = runFile(dir, id, 'jsonl');
  let pre = '';
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      // a process killed mid-line leaves no newline – never glue our line to its half
      const fd = fs.openSync(file, 'r');
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, st.size - 1);
      fs.closeSync(fd);
      if (b[0] !== 0x0a) pre = '\n';
    }
  } catch {}
  fs.appendFileSync(file, pre + JSON.stringify(obj) + '\n');
}

/**
 * Hermes reports a turn's cost in its usage file (--usage-file, written per message just before its result
 * envelope – hermes_cli/gateway_chat_view.py): added to run.costUsd, then the file goes (never counted twice).
 */
function addHermesUsage(dir, id, run) {
  const usageFile = runFile(dir, id, 'usage');
  const usage = readJson(usageFile);
  if (usage && typeof usage.estimated_cost_usd === 'number') run.costUsd = Math.round(((run.costUsd || 0) + usage.estimated_cost_usd) * 1e6) / 1e6;
  try {
    fs.unlinkSync(usageFile);
  } catch {}
}

/** Events after the last user message (the current / last turn). */
function lastTurnEvents(events) {
  let i = events.length - 1;
  while (i >= 0 && !(events[i].type === 'user' && events[i].ccsPrompt)) i--;
  return events.slice(i + 1);
}

/**
 * Closes the turn in flight once its process is gone: adds a "stopped"/"error" note when it left no result, and
 * fills the entry (session id for the next --resume, cost, turns). Idempotent – a chat not "running" is left alone.
 */
export function settleTurn(dir, id, { code = null, signal = null } = {}) {
  const { run } = loadChat(dir, id);
  if (!run || !inFlight(run)) return run || null;
  children.delete(id);
  try {
    cancelPending(id); // a question of a turn that is over is never answered later
  } catch {}
  const turn = run.turn || {};
  let { events } = readStream(dir, id);
  const last = lastTurnEvents(events);
  const result = last.find((e) => e.type === 'result');
  // settled before (another process closed it, then an older domek put the turn back) – never a second note
  const noted = last.some((e) => e.type === 'zenobot' && (e.subtype === 'stopped' || e.subtype === 'error'));
  // (two chat back-ends: Claude Code's stream-json with --resume, Hermes' one-shot – their turns differ in more than flags)
  const hermes = run.agent === 'hermes';
  let errText = '';
  try {
    errText = fs.readFileSync(runFile(dir, id, 'err')).subarray(turn.errAt || 0).toString('utf8');
  } catch {}
  if (hermes && result && turn.stopping && !noted) {
    // a stopped Hermes may still write its result envelope – it was stopped all the same
    appendLine(dir, id, { type: 'zenobot', subtype: 'stopped', text: 'stopped' });
    events = readStream(dir, id).events;
  } else if (!result && !noted) {
    if (turn.stopping || signal === 'SIGTERM' || signal === 'SIGINT' || code === 143 || code === 130) {
      appendLine(dir, id, { type: 'zenobot', subtype: 'stopped', text: 'stopped' });
    } else {
      // Hermes prints its session id to stderr ("Session: …", "session_id: …") – not a reason
      const tail = oneLine(
        errText
          .split('\n')
          .filter((l) => l.trim() && !/^\s*(session|session_id)\s*:/i.test(l))
          .slice(-3)
          .join(' '),
        400,
      );
      const head = `${adapterOf(chatAgentOf(run)).short} stopped without an answer${code != null ? ` (code ${code})` : ''}`;
      appendLine(dir, id, { type: 'zenobot', subtype: 'error', text: tail ? `${head}: ${tail}` : head });
    }
    events = readStream(dir, id).events;
  }
  // Hermes' one-shot subagent budget ran out and it said so only on stderr – a hint in the chat (once per turn);
  // in a tool result or the result it is found by chatEntries itself
  if (hermes && !budgetHint(last) && !last.some((e) => e.type === 'zenobot' && e.subtype === 'hint')) {
    const hint = budgetHint([], errText);
    if (hint) {
      appendLine(dir, id, { type: 'zenobot', subtype: 'hint', text: hint });
      events = readStream(dir, id).events;
    }
  }
  // Hermes gives a new id on every --resume – always the latest one (its result; else what it printed to stderr)
  let sid = [...last].reverse().find((e) => (e.type === 'result' || (e.type === 'system' && e.subtype === 'init')) && e.session_id)?.session_id;
  if (!sid && hermes) sid = [...errText.matchAll(/^\s*session(?:_id)?\s*:\s*([\w.:]+(?:-[\w.:]+)*)\s*$/gim)].pop()?.[1];
  if (sid) {
    // Hermes: the new id of a session the user named gets that title too (best effort, 030)
    if (hermes && sid !== run.sessionId) hermesRename(run, sid);
    run.sessionId = sid;
    run.chat = { ...run.chat, resumable: true };
  }
  // files of the turn (022): its outbox + files written by Write/Edit/write_file/patch – one note under the answer
  {
    // the turn's outbox is <outbox>/<chat>/<n> (src/uploads.js chatOutboxDir) – a path the entry names elsewhere is ignored
    const base = path.dirname(chatOutboxDir(dir, id, 0));
    const outbox = typeof turn.outbox === 'string' && path.dirname(turn.outbox) === base && /^\d+$/.test(path.basename(turn.outbox)) ? turn.outbox : null;
    try {
      if (!last.some((e) => e.type === 'zenobot' && e.subtype === 'files')) {
        const files = turnFiles(dir, { events: last, outbox, cwd: run.cwd || dir });
        if (files.length) {
          appendLine(dir, id, { type: 'zenobot', subtype: 'files', files });
          events = readStream(dir, id).events;
        }
      }
      if (outbox) dropEmptyOutbox(outbox);
    } catch {}
  }
  const init = last.find((e) => e.type === 'system' && e.subtype === 'init');
  if (init?.model) run.lastModel = init.model;
  let cost = 0;
  let any = false;
  for (const e of events) {
    if (e.type === 'result' && typeof e.total_cost_usd === 'number') {
      cost += e.total_cost_usd;
      any = true;
    }
  }
  if (any) run.costUsd = Math.round(cost * 1e6) / 1e6;
  if (!hermes) {
    // 184: tokens and who pays, for the usage summary (src/usage.js) – summed over the turns / the newest init
    const tk = sumResultTokens(events);
    if (tk) run.tokens = tk;
    let b = null;
    for (const e of events) if (e.type === 'system' && e.subtype === 'init') b = foldEvent(b, e);
    if (b) run.billing = { ...b, label: billingLabel(b) };
  }
  if (hermes) addHermesUsage(dir, id, run);
  run.numTurns = events.filter((e) => e.type === 'user' && e.ccsPrompt).length;
  run.status = 'success';
  run.turn = null;
  if (run.chat?.open) {
    // an open chat has no end yet (an older domek that took it for a plain run may have written one)
    run.finishedAt = null;
    run.durationMs = null;
  }
  run.error = !result && !turn.stopping ? 'the last message ended without an answer' : null;  saveRun(dir, run);
  return run;
}

/** listRuns() hook: a turn whose process is gone (this server restarted, or nobody listened) is closed here. */
export function settleChat(dir, run, procAlive) {
  if (!inFlight(run)) return run;
  // the answer is complete once its result is in the file – a process that lingers after it must not block Send
  if (turnAlive(run, procAlive) && !lastTurnEvents(readStream(dir, run.id).events).some((e) => e.type === 'result')) return run;
  try {
    return settleTurn(dir, run.id) || run;
  } catch {
    return run;
  }
}

/**
 * Sends one message: starts `claude -p` (stdin = the message) appending to the chat file.
 * attachments (022): project-relative paths of files uploaded to this chat (src/uploads.js) – checked again here,
 * listed for the agent as "Attached files:", kept as metadata on the user's line. `text` may also be
 * { text, attachments } (so the existing chatSend IPC / API methods carry attachments without a new argument).
 * Every turn gets its own outbox .domek/outbox/<chat>/<turn>/ ($DOMEK_OUTBOX, and its path in the message: a
 * --append-system-prompt is recorded once per conversation by Claude Code (--system-prompt-snapshot, on by default),
 * so a per-turn path there would stay the first turn's; Hermes has no such flag).
 */
export function chatSend(dir, id, text, { onChange = null, attachments = null, mid = null, from = null } = {}) {
  const { run, error } = loadChat(dir, id);
  if (error) return { ok: false, error };
  if (text && typeof text === 'object' && !Array.isArray(text)) {
    attachments = attachments ?? text.attachments ?? null;
    mid = mid ?? text.mid ?? null;
    text = text.text ?? '';
  }
  // 146 e2: the message's id from the page – the same message again (Retry after a lost answer, a queue flushed
  // twice) is answered "ok" and not sent a second time; checked before "still working" (the first one may run now)
  mid = typeof mid === 'string' && /^[\w.:-]{1,100}$/.test(mid) ? mid : null;
  if (mid && Array.isArray(run.chat?.mids) && run.chat.mids.includes(mid)) return { ok: true, duplicate: true };
  const msg = typeof text === 'string' ? text.trim() : '';
  const att = checkAttachments(dir, id, attachments);
  if (!att.ok) return { ok: false, error: att.error };
  if (!msg && !att.files.length) return { ok: false, error: 'empty message' };
  if (msg.length > CHAT_MAX_TEXT) return { ok: false, error: `message too long (max ${CHAT_MAX_TEXT} characters)` };
  const hermes = run.agent === 'hermes'; // (the two chat back-ends – see settleTurn)
  // the same session live in a terminal – a --resume here would fork the conversation
  if (run.sessionId && liveTerminalFor(dir, run.sessionId)) return { ok: false, error: TERMINAL_BUSY, terminal: true };
  if (inFlight(run)) {
    if (turnAlive(run)) return { ok: false, busy: true, error: `${adapterOf(chatAgentOf(run)).short} is still working on the previous message – wait or stop it` };
    settleTurn(dir, id);
    return chatSend(dir, id, msg, { onChange, attachments, mid, from });
  }
  const resume = run.chat?.resumable && run.sessionId;
  let bin, pre, args, sessionId;
  if (hermes) {
    // Hermes' own command (never Claude's); it names the session itself – known after the first answer
    [bin, ...pre] = commandParts(run.command || defaultHermesCommand());
    args = [...pre, '--usage-file', runFile(dir, id, 'usage'), ...hermesArgs({ model: resume ? null : run.model, permissionMode: run.permissionMode === 'yolo' ? 'bypassPermissions' : null })];
    if (resume) args.push('--resume', run.sessionId);
  } else {
    [bin, ...pre] = commandParts(run.claudeCommand || run.command);
    sessionId = resume ? run.sessionId : randomUUID();
    const mode = run.permissionMode || CHAT_DEFAULT_MODE;
    args = [...pre, '-p', '--output-format', 'stream-json', '--verbose'];
    if (mode === 'ask') {
      // rewritten before every message: the node of this server, nothing the session could have changed
      args.push('--permission-mode', ASK_BASE_MODE, '--permission-prompt-tool', APPROVE_TOOL, '--mcp-config', writeMcpConfig(id, isAssistantDir(dir) ? { extra: assistantMcpServers() } : {})); // 168: the Assistant's domek-control
    } else args.push('--permission-mode', mode);
    // the chat's outbox and uploads when the data folder is outside the project (~/.domek/projects/)
    if (!dataInProject(dir)) {
      for (const d of [path.dirname(chatOutboxDir(dir, id, 0)), uploadsDir(dir, id)]) {
        try {
          args.push('--add-dir', privateDir(d));
        } catch {}
      }
    }
    // one value each, comma-joined (the CLI splits on commas/spaces outside parentheses), always followed by a flag
    if (run.allowedTools?.length) args.push('--allowedTools', run.allowedTools.join(','));
    if (run.disallowedTools?.length) args.push('--disallowedTools', run.disallowedTools.join(','));
    if (run.model) args.push('--model', run.model);
    // a name given by the user (030) is the session's display name in Claude Code too (/resume picker)
    args.push(...claudeNameArgs(run));
    if (resume) args.push('--resume', sessionId);
    // 185: the first message of a branch – a copy of the parent's conversation under this chat's own new id
    else if (UUID_RE.test(String(run.chat?.forkFrom || ''))) args.push(...adapterOf(chatAgentOf(run)).branch.args(run.chat.forkFrom), '--session-id', sessionId);
    else args.push('--session-id', sessionId);
  }

  dataDir(dir);
  if (hermes) addHermesUsage(dir, id, run); // a leftover of a turn closed before its usage report – counted, not lost
  const turnNo = readStream(dir, id).events.filter((e) => e.type === 'user' && e.ccsPrompt).length + 1;
  let outbox = null;
  try {
    outbox = privateDir(chatOutboxDir(dir, id, turnNo));
  } catch {}
  // what the agent reads: the user's text, the attachments, where to put files for the user (not shown in the chat)
  const input = [msg, attachmentsText(att.files, dir), outbox ? outboxText(outbox) : ''].filter(Boolean).join('\n\n');
  appendLine(dir, id, {
    type: 'user',
    ccsPrompt: true,
    at: new Date().toISOString(),
    turn: turnNo,
    ...(from === 'assistant' ? { from } : {}), // 168: written by the Assistant (an approved draft)
    ...(att.files.length ? { attachments: att.files } : {}),
    message: { content: [{ type: 'text', text: msg }] },
  });
  const errPath = runFile(dir, id, 'err');
  let errAt = 0;
  try {
    errAt = fs.statSync(errPath).size;
  } catch {}
  const out = fs.openSync(runFile(dir, id, 'jsonl'), 'a');
  const err = fs.openSync(errPath, 'a');
  const startedAt = new Date().toISOString();
  let child;
  try {
    const env = cleanAgentEnv(process.env, { CC_SCHEDULER_CHAT: id, ...(outbox ? envPair('OUTBOX', outbox) : {}) });
    // the approve tool may wait up to its own timeout – longer than a default MCP tool call timeout
    if (!hermes && (run.permissionMode || CHAT_DEFAULT_MODE) === 'ask' && !process.env.MCP_TOOL_TIMEOUT) env.MCP_TOOL_TIMEOUT = String(approveTimeoutMs() + 60_000);
    child = spawn(bin, args, { cwd: run.cwd || dir, stdio: ['pipe', out, err], detached: true, env });
  } catch (e) {
    fs.closeSync(out);
    fs.closeSync(err);
    dropEmptyOutbox(outbox);
    appendLine(dir, id, { type: 'zenobot', subtype: 'error', text: `failed to start "${bin}": ${e.message}` });
    return { ok: false, error: `failed to start "${bin}": ${e.message}` };
  }
  fs.closeSync(out);
  fs.closeSync(err);
  children.set(id, child);
  if (!run.prompt) {
    run.prompt = msg || att.files.map((f) => f.name).join(', ');
    setAutoName(run, `${SESSION_NAME}: ${oneLine(run.prompt, 60)}`); // never over a name given by the user
  }
  if (!run.chat?.open) {
    // continuing an ended chat from the history: open again, the next End writes a new summary
    delete run.recap;
    run.finishedAt = null;
    run.durationMs = null;
  }
  run.chat = { ...run.chat, open: true };
  if (mid) run.chat.mids = [...(Array.isArray(run.chat.mids) ? run.chat.mids : []), mid].slice(-CHAT_MIDS_MAX); // 146 e2
  if (!resume && !hermes) run.sessionId = sessionId;
  run.status = 'running';
  run.error = null;
  run.turn = { pid: child.pid, startedAt, errAt, stopping: false, ...(outbox ? { outbox } : {}) };
  saveRun(dir, run);
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  child.on('exit', (code, signal) => {
    if (children.get(id) !== child) return;
    try {
      settleTurn(dir, id, { code, signal });
    } catch {}
    onChange?.();
  });
  child.unref();
  return { ok: true };
}

/**
 * The user's answer to a question of mode "ask": decision 'allow' | 'deny' | 'always' (allow + remember for this chat:
 * Bash – that exact command, other tools – the tool). Only for a pending request of this chat while its turn runs.
 */
export function chatDecide(dir, id, requestId, decision) {
  const { run, error } = loadChat(dir, id);
  if (error) return { ok: false, error };
  if (!inFlight(run)) return { ok: false, error: 'nothing is waiting for an answer' };
  return decide(id, requestId, decision);
}

/** Stops the message in flight (SIGTERM to its process group). */
export function chatStop(dir, id) {
  const { run, error } = loadChat(dir, id);
  if (error) return { ok: false, error };
  if (!run.turn?.pid) return { ok: false, error: 'nothing is running' };
  const held = children.has(id);
  if (!held && !turnAlive(run)) {
    settleTurn(dir, id);
    return { ok: true };
  }
  if (!held && sameProcess(run.turn.pid, run.turn.startedAt) === false) return { ok: false, error: 'the process is gone' };
  run.turn = { ...run.turn, stopping: true };
  saveRun(dir, run);
  for (const target of [-run.turn.pid, run.turn.pid]) {
    try {
      process.kill(target, 'SIGTERM');
      return { ok: true };
    } catch {}
  }
  return { ok: false, error: 'could not stop the process' };
}

/**
 * When the chat was last active (ms): the newest of its start, the start of its last turn and the mtime of its
 * transcript (runs/<id>.jsonl – every user message, agent output and our own notes are appended there). Works for
 * chats written before this field existed too.
 */
export function chatLastActivity(dir, run) {
  let t = Date.parse(run?.startedAt) || 0;
  const turn = Date.parse(run?.turn?.startedAt);
  if (turn > t) t = turn;
  try {
    const m = fs.statSync(runFile(dir, run.id, 'jsonl')).mtimeMs;
    if (m > t) t = m;
  } catch {}
  return t;
}

/** A chat that is busy: a turn in flight (an approval / answer of mode ask is only asked during a turn). */
export const chatInFlight = (run) => inFlight(run);

/**
 * Auto-end (031): open chats of the project with no activity for limitMs are ended like "End session" (summary).
 * Never one with a turn in flight (it may wait for an approval). At most `max` per call – a first start after a long
 * break must not start a pile of summaries at once (the next tick takes the rest). Returns the ids it ended.
 */
export function autoEndIdleChats(dir, runs, { now = Date.now(), limitMs, max = 2, log = () => {} } = {}) {
  const ended = [];
  if (!(limitMs > 0)) return ended;
  for (const r of runs) {
    if (ended.length >= max) break;
    if (r.kind !== 'session' || r.mode !== 'chat' || !r.chat?.open || inFlight(r)) continue;
    const last = chatLastActivity(dir, r);
    if (now - last < limitMs) continue;
    ended.push(r.id);
    const hours = Math.round(((now - last) / 3_600_000) * 10) / 10;
    chatEnd(dir, r.id).then(
      (res) => log(res?.ok ? `[chat] ${r.id} ${res.deleted ? 'removed (no message)' : 'ended'} after ${hours} h without activity (chatAutoEndHours)` : `[chat] auto-end ${r.id} failed: ${res?.error}`),
      (e) => log(`[chat] auto-end ${r.id} failed: ${e?.message || e}`),
    );
  }
  return ended;
}

/**
 * Ends the chat: stops a message in flight, drops an empty chat (no message sent), otherwise closes the entry and
 * starts the summary (session.js, haiku). Resolves to { ok, deleted? }.
 */
export async function chatEnd(dir, id) {
  const { run: r0, error } = loadChat(dir, id);
  if (error) return { ok: false, error };
  if (inFlight(r0)) {
    chatStop(dir, id);
    for (let i = 0; i < 30 && turnAlive(loadChat(dir, id).run || {}); i++) await new Promise((ok) => setTimeout(ok, 100));
    settleTurn(dir, id, { signal: 'SIGTERM' });
  }
  const { run } = loadChat(dir, id);
  if (!run) return { ok: false, error: 'no such chat' };
  const { events } = readStream(dir, id);
  // 185: a branch nobody wrote in has only its parent's messages (copied) – nothing of its own to keep either
  if (!events.some((e) => e.type === 'user' && e.ccsPrompt) || (run.parentRunId && !run.prompt)) {
    deleteRun(dir, id);
    return { ok: true, deleted: true };
  }
  if (!run.chat?.open) return { ok: true }; // already ended
  run.chat = { ...run.chat, open: false };
  run.finishedAt = new Date().toISOString();
  run.durationMs = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  run.status = 'success';
  run.exitCode = null;
  startRecap(dir, run);
  return { ok: true };
}

/**
 * New entries for the chat view. The client keeps its entries before `since` and appends `entries`; next time it
 * asks from `next` – the start of the turn in flight (its tool results may still arrive), or the end when idle.
 * since = 0 → everything (after a reload).
 */
export function chatEvents(dir, id, since = 0) {
  let { run, error } = loadChat(dir, id);
  if (error) return { ok: false, error };
  run = settleChat(dir, run, runProcessAlive);
  const busy = inFlight(run);
  const events = readStream(dir, id).events;
  const all = chatEntries(events);
  // the page keeps what is before `next`: the last turn is sent again until it is closed (result / note) – its
  // answer may still grow, and a Hermes answer is replaced by its result text at the end
  let lastUser = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].role === 'user') {
      lastUser = i;
      break;
    }
  }
  const closed = lastUser < 0 || all.slice(lastUser).some((e) => e.type === 'result' || (e.type === 'note' && e.kind !== 'hint'));
  const next = busy || !closed ? Math.max(0, lastUser) : all.length;
  const from = Math.max(0, Math.min(Number(since) || 0, all.length));
  return {
    ok: true,
    from,
    entries: all.slice(from),
    next,
    total: all.length,
    busy,
    open: !!run.chat?.open,
    name: run.name,
    nameLocked: !!run.nameLocked,
    cwd: run.cwd,
    agent: chatAgentOf(run),
    permissionMode: run.permissionMode,
    allowedTools: run.allowedTools || [],
    disallowedTools: run.disallowedTools || [],
    // questions of mode "ask" waiting for the user (only while the turn runs)
    approvals: busy && chatOf(run).approvals ? pendingRequests(id) : [],
    model: run.model || null,
    sessionId: run.sessionId || null,
    costUsd: run.costUsd ?? null,
    // 211: how full the context is – the newest answer of its stream (Claude only; others: no number)
    context: chatAgentOf(run) === 'claude' ? contextView(contextOfStream(events), run.model || null) : null,
    error: run.error || null,
    recap: run.recap ? { ...run.recap } : null,
    // every background task of the chat (sub-agents 047, background commands 133) – also of turns before
    // `next`; the page joins them to their cards by tool_use id. subagents / shells: the same, for an older page.
    ...chatBg(run, all, busy, events),
  };
}
/** the chat's background tasks (src/bg) → { bg, subagents, shells } – empty for an agent without them in chat. */
function chatBg(run, entries, busy, events = []) {
  // (e3b: an Antigravity chat's tasks come from its conversation's signals – its stream may mark none of its calls)
  if (chatAgentOf(run) !== 'antigravity' && !entries.some((e) => e.agent || e.shell || e.cron)) return { bg: [], subagents: [], shells: [] };
  // another harness's adapter (Hermes: its state.db rows of the chat's session; D10 – never running for good)
  if (chatAgentOf(run) !== 'claude') {
    // every turn's session id (Hermes: a new one per --resume – its result says which), the current one last
    const ids = [...(events || []).filter((e) => e?.type === 'result' && typeof e.session_id === 'string' && e.session_id).map((e) => e.session_id), run.sessionId].filter(Boolean);
    const r = adapterOf(chatAgentOf(run)).bg?.session(entries, { sessionId: ids.length ? ids : null, live: busy, chat: true });
    return { bg: r?.bg || [], subagents: r?.subagents || [], shells: [] };
  }
  if (!chatOf(run).subagents) return { bg: [], subagents: [], shells: [] };
  const p = run.sessionId ? claudeTranscriptPath(run.sessionId) : null;
  const t = parsedTranscript(p);
  return claudeSessionBg(entries, { transcriptPath: p, sessionId: run.sessionId || null, signals: t?.signals || [], live: busy, shellEntries: entries.some((e) => e.shell) ? trustedShells(entries, t) : [] });
}
/**
 * 133 (075): a chat's stream may live in the project (.domek/runs) – it never supplies the output file. Task id and
 * output file come from Claude Code's own transcript (~/.claude), matched by tool_use id; without it: cards, no output.
 */
function trustedShells(entries, t) {
  const known = new Map((t?.entries || []).filter((e) => e.shell?.taskId).map((e) => [e.shell.id, e.shell]));
  return entries.map((e) => {
    if (!e.shell) return e;
    const k = known.get(e.shell.id);
    const { outputPath, ...rest } = e.shell;
    // a Monitor's limit comes from the transcript too (the chat's stream may lack its toolUseResult)
    const mon = k?.kind === 'monitor' ? { kind: 'monitor', timeoutMs: k.timeoutMs ?? null, persistent: !!k.persistent } : {};
    return { ...e, shell: { ...rest, ...(k ? { taskId: k.taskId, ...mon, ...(k.outputPath ? { outputPath: k.outputPath } : {}), ...(k.startedAt ? { startedAt: k.startedAt } : {}) } : {}) } };
  });
}

/** Claude Code's own transcript of a chat (its sub-agents' folder and notices) – cached by size and mtime. */
const transcriptCache = new Map(); // path → { key, notices, entries }
function parsedTranscript(p) {
  if (!p) return null;
  try {
    const st = fs.statSync(p);
    const key = `${st.size}:${st.mtimeMs}`;
    let c = transcriptCache.get(p);
    if (!c || c.key !== key) {
      const t = fromClaudeTranscript(fs.readFileSync(p, 'utf8'));
      c = { key, notices: t.notices, signals: t.bgSignals, entries: chatEntries(t.events) };
      if (transcriptCache.size > 20) transcriptCache.clear();
      transcriptCache.set(p, c);
    }
    return c;
  } catch {
    return null;
  }
}

/** one sub-agent of a chat (read-only) – the chat's session id finds the transcript; agentId is checked there. */
export function chatSubagent(dir, id, agentId) {
  const { run, error } = loadChat(dir, id);
  if (error) return { ok: false, error };
  // a Hermes chat's sub-agent – the read-only view of its session's sub-agent (state.db, checked there)
  const chatView = adapterOf(chatAgentOf(run)).bg?.chatView;
  if (chatAgentOf(run) !== 'claude' && chatView) return run.sessionId ? chatView(run.cwd || dir, run.sessionId, String(agentId ?? '')) : { ok: false, error: 'no sub-agents for this chat' };
  if (!chatOf(run).subagents) return { ok: false, error: 'no sub-agents for this chat' };
  // a background command's output – looked up among the chat's own entries (its stream)
  if (SHELL_REF_RE.test(String(agentId || ''))) {
    const t = parsedTranscript(run.sessionId ? claudeTranscriptPath(run.sessionId) : null);
    return shellView(trustedShells(chatEntries(readStream(dir, id).events), t), agentId, { signals: t?.signals || [], live: inFlight(run) });
  }
  if (!run.sessionId) return { ok: false, error: 'no sub-agents for this chat' };
  const p = claudeTranscriptPath(run.sessionId);
  const t = parsedTranscript(p);
  if (!t) return { ok: false, error: 'no transcript for this chat' };
  return subagentThread(p, agentId, { parentEntries: t.entries, signals: t.signals, live: inFlight(run) });
}

/**
 * "Messages" view of a session that lives in the built-in terminal (resume, With Claude, New session): the entries of
 * Claude Code's own transcript, in the shape of chatEntries. `info` comes from the terminal registry
 * (terminal.js info(id) – agent, sessionId), never from the page. The resolved path and the parsed entries are cached
 * on `info` (the transcript is re-read only when its size or mtime changes).
 * → { ok, source:'claude', found, from, entries, next, total } · { ok, source:'none', reason } without a session id.
 * Hermes (043): a Promise of its rows in ~/.hermes/state.db (src/hermes-live.js, source 'hermes') or { ok, source:'text' }
 * when they cannot be read (the page then shows the terminal's own text).
 */
export function sessionMessages(info, since = 0) {
  if (!info) return { ok: false, error: 'the terminal session has ended' };
  // the adapter's reader (Hermes: state.db; Antigravity: its transcript_full.jsonl / transcript.jsonl)
  return adapterOf(info).live.messages(info, since);
}

/** One sub-agent of a live terminal session (read-only); `info` from the terminal registry, never the page. */
export function sessionSubagent(info, agentId) {
  if (!info) return { ok: false, error: 'the terminal session has ended' };
  return adapterOf(info).live.subagentThread(info, agentId);
}

