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
import { saveRun, readJson, readRun, runFile, deleteRun, readStream, dataDir, validRunId, runProcessAlive, sameProcess } from './store.js';
import { loadConfig, defaultHermesCommand } from './config.js';
import { commandParts, hermesArgs } from './runner.js';
import { defaultCommand, commandExists, approvedCommand } from './registry.js';
import { SESSION_NAME, branchFields, startRecap, claudeTranscriptPath, fromClaudeTranscript, BG_TEXT_RE, monitorOf, cronOf } from './session.js';
import { shellView, SHELL_REF_RE } from './shells.js';
import { claudeSessionBg } from './bg/index.js';
import { toolArg, short, systemMark } from './transcript.js';
import { cleanAgentEnv } from './agent-env.js';
import { setAutoName, claudeNameArgs, hermesRename } from './names.js';
import { budgetHint, budgetHintFor } from './hermes-config.js';
import { APPROVE_TOOL, writeMcpConfig, pendingRequests, cancelPending, decide, approveTimeoutMs } from './approve.js';
import { checkAttachments, attachmentsText, outboxText, chatOutboxDir, turnFiles, dropEmptyOutbox, uploadsDir } from './uploads.js';
import { dataInProject } from './migrate.js';
import { privateDir } from './registry.js';
import { delegateAgent, DELEGATE_TOOL } from './hermes-subagents.js';
import { backgroundCall } from './bg/hermes.js';
import { liveTerminalFor, TERMINAL_BUSY } from './session-guard.js';
import { subagentThread } from './subagents.js';
import { syncLiveSession, conversationMark } from './live-session.js';
import { missingAgentMessage, ensureAgentOnPath } from './agents.js';
import { envPair } from './brand.js';
import { adapterOf, chatAgentIds, idList } from './agents/index.js';
import { isAssistantDir, assistantMcpServers } from './assistant-env.js';
import { sumResultTokens } from './usage.js';
import { foldEvent, billingLabel } from './billing.js';

/** The agent of a chat entry (one with no chat part – never written by chatStart – reads as Claude's) and its chat part. */
const chatAgentOf = (run) => (adapterOf(run).chat ? adapterOf(run).id : 'claude');
const chatOf = (run) => adapterOf(chatAgentOf(run)).chat;

/**
 * Permission modes offered for a chat (as listed by `claude --help`). "ask" (016, default): a call that needs a
 * permission is asked on the page – `--permission-mode manual --permission-prompt-tool mcp__domek__approve
 * --mcp-config <file>` (src/approve.js, src/approve-mcp.js; the user's own MCP servers still load, no
 * --strict-mcp-config). The other modes never ask.
 */
export const CHAT_PERMISSION_MODES = ['ask', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'bypassPermissions'];
export const CHAT_DEFAULT_MODE = 'ask';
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
export const HERMES_CHAT_MODES = ['rules', 'yolo'];
export const HERMES_DEFAULT_MODE = 'rules';
export const CHAT_MAX_TEXT = 100_000;
/** 146 e2: message ids a chat remembers (run.chat.mids) – a Retry of one of them is not sent again */
const CHAT_MIDS_MAX = 30;
const MODEL_RE = /^[A-Za-z0-9][\w.:/[\]-]{0,99}$/;

const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
/** Claude Code's sub-agent tool (047): its calls are cards in Messages, not tool lines. */
export const AGENT_TOOL = /^(Agent|Task)$/;
/** a background command's card – its description (else the command, shortened) and the command. */
const shellOf = (b) => ({ id: b.id, description: oneLine(b.description || b.command, 160), command: String(b.command).slice(0, 4000) });
/** "Command running in background with ID: X. Output is being written to: P" – a stream without toolUseResult. */
function bgFromText(content) {
  const m = BG_TEXT_RE.exec(String(content || ''));
  return m ? { taskId: m[1], ...(m[2] ? { outputPath: m[2] } : {}) } : null;
}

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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; // 185: a Claude session id (forkFrom)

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
 * The chat file → simple entries for the chat view (thinking dropped, tool calls paired with their results):
 * { role:'user'|'assistant', text } · { type:'tool', name, summary, ok (null = no result yet), error? } ·
 * { type:'result', ok, costUsd, durationMs, error? } · { type:'note', kind:'stopped'|'error'|'hint', text }
 * A turn where Hermes' subagent budget ran out gets one hint note (src/hermes-config.js).
 */
export function chatEntries(events) {
  const out = [];
  const tools = new Map();
  const pending = []; // calls without an id, waiting for their result
  let hinted = false; // one hint per turn
  let hbg = null;
  const hint = (text) => {
    const h = !hinted && budgetHintFor(text);
    if (h) {
      hinted = true;
      out.push({ type: 'note', kind: 'hint', text: h });
    }
  };
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.parent_tool_use_id) continue; // a sub-agent's own messages and tools – folded into its Task call
    if (ev.type === 'zenobot' && ev.subtype === 'hint') {
      if (!hinted) out.push({ type: 'note', kind: 'hint', text: String(ev.text || '') });
      hinted = true;
    } else if (ev.type === 'user' && ev.ccsPrompt && !ev.zenobotContinue && systemMark((ev.message?.content || []).find((c) => c?.type === 'text')?.text)) {
      // a stream stored before the fix has the compact summary / an interruption as a prompt
      const t = (ev.message?.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n').trim();
      out.push({ type: 'mark', kind: systemMark(t), text: t });
    } else if (ev.type === 'user' && ev.ccsPrompt) {
      hinted = false;
      const t = (ev.message?.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
      // attachments (022): metadata of the uploaded files – thumbnails come from GET /files/raw
      const att = Array.isArray(ev.attachments) ? ev.attachments.filter((f) => f && typeof f.path === 'string').map(({ name, path: p, size, kind }) => ({ name: String(name || ''), path: p, size: size ?? null, kind: kind || 'file' })) : [];
      // Claude Code's "[Image #N]" → the file it came from (session.js fromClaudeTranscript)
      const imgs = Array.isArray(ev.images) ? ev.images.filter((x) => x && typeof x.path === 'string').map(({ n, path: p }) => ({ n: Number(n), path: p })) : [];
      out.push({ role: 'user', text: t, ...(ev.from === 'assistant' ? { from: 'assistant' } : {}), ...(att.length ? { attachments: att } : {}), ...(imgs.length ? { images: imgs } : {}) });
    } else if (ev.type === 'zenobot' && ev.subtype === 'files' && Array.isArray(ev.files)) {
      // files of the turn (022): outbox + written / edited ones, shown as tiles under the answer
      const files = ev.files.filter((f) => f && typeof f.path === 'string').map(({ path: p, name, size, kind, source }) => ({ path: p, name: String(name || ''), size: size ?? null, kind: kind || 'file', source: source === 'outbox' ? 'outbox' : 'edited' }));
      // one per turn (two processes settling at once may both write one): the last one wins
      const prev = out.findLastIndex((x, i) => x.type === 'files' && !out.slice(i).some((y) => y.role === 'user'));
      if (prev >= 0) out.splice(prev, 1);
      if (files.length) out.push({ type: 'files', files });
    } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
      for (const c of ev.message.content) {
        if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) out.push({ role: 'assistant', text: c.text.trim() });
        else if (c?.type === 'tool_use' && c.name === 'SubagentHandback' && typeof c.input?.message === 'string' && c.input.message.trim()) {
          // a sub-agent's final report is the input of its hand-back call – shown as its last answer
          out.push({ role: 'assistant', text: c.input.message.trim() });
        } else if (c?.type === 'tool_use') {
          const e = { type: 'tool', name: String(c.name || 'tool'), summary: toolArg(c.input), ok: null };
          // a sub-agent call (Claude Code's Agent / Task) – a card in Messages; its state comes from src/subagents.js
          if (AGENT_TOOL.test(e.name) && c.id) e.agent = { id: String(c.id), type: oneLine(c.input?.subagent_type || 'general-purpose', 60), description: oneLine(c.input?.description || '', 160) };
          // Hermes delegate_task – a card per task of the batch; its state comes from src/hermes-subagents.js
          else if (e.name === DELEGATE_TOOL && c.id) e.agent = delegateAgent(c.id, c.input) || undefined;
          // 135 e4 (D12): Hermes's `terminal` with background=true (also inside a tool_call) – a card; its state comes
          // from src/bg/hermes.js (the proc_… id of its result, Hermes's notices)
          else if (c.id && (hbg = backgroundCall(e.name, c.input))) e.shell = { id: String(c.id), command: hbg.command, description: '', hermes: true };
          // Antigravity's invoke_subagent (marked by antigravity-live.js) – a card, it works in the background
          else if (c.ccsAgent && c.id) e.agent = { id: String(c.id), type: oneLine(c.ccsAgent.type || 'subagent', 60), description: oneLine(c.ccsAgent.description || '', 160), background: true };
          // a Bash call – a card once its result says it went to the background (src/shells.js); 135 e5: agy's run_command too
          else if ((e.name === 'Bash' || c.ccsShell === true) && c.id && typeof c.input?.command === 'string') {
            Object.defineProperty(e, 'bash', { value: { id: String(c.id), command: c.input.command, description: typeof c.input.description === 'string' ? c.input.description : '' }, enumerable: false, writable: true });
            if (c.input.run_in_background === true) e.shell = shellOf(e.bash);
          }
          // 135 e3b (D8): a Monitor – a card once its answer names its task (src/bg/claude.js, kind monitor)
          else if (e.name === 'Monitor' && c.id) {
            const cmd = typeof c.input?.command === 'string' ? c.input.command : '';
            Object.defineProperty(e, 'mon', { value: { id: String(c.id), command: cmd.slice(0, 4000), description: oneLine(c.input?.description || cmd, 160) }, enumerable: false, writable: true });
          }
          // 135 e3b (D9): a session cron job – a "scheduled" card once its answer names its id
          else if (e.name === 'CronCreate' && c.id) {
            Object.defineProperty(e, 'cronIn', { value: { id: String(c.id), prompt: oneLine(c.input?.prompt || '', 300), cron: oneLine(c.input?.cron || '', 60) }, enumerable: false, writable: true });
          }
          // TaskStop / KillShell of a background command – its card says "stopped"; 135 e3b: CronDelete of a cron job
          else if ((e.name === 'TaskStop' || e.name === 'KillShell' || e.name === 'CronDelete') && c.id) {
            const t = c.input?.task_id ?? c.input?.shell_id ?? (e.name === 'CronDelete' ? c.input?.id : undefined);
            if (typeof t === 'string' && t) e.stopTask = oneLine(t, 60);
          }
          if (c.id) tools.set(c.id, e);
          else pending.push(e);
          out.push(e);
        }
      }
    } else if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const c of ev.message.content) {
        if (c?.type !== 'tool_result') continue;
        let e = c.tool_use_id ? tools.get(c.tool_use_id) : null;
        if (!e && !c.tool_use_id) {
          // Hermes without tool_call_id: the latest unanswered call of that name (or the latest one at all)
          let i = pending.length - 1;
          while (i >= 0 && c.name && pending[i].name !== c.name) i--;
          if (i < 0) i = pending.length - 1;
          if (i >= 0) e = pending.splice(i, 1)[0];
        }
        const content = Array.isArray(c.content) ? c.content.map((x) => x?.text || '').join(' ') : c.content;
        if (e) {
          e.ok = !c.is_error;
          if (e.agent && c.ccsAsync) {
            e.agent.background = true;
            if (c.ccsAgentId) e.agent.agentId = c.ccsAgentId; // the <task-id> of its notices
          }
          if (e.agent?.hermes && /"mode"\s*:\s*"background"/.test(String(content || ''))) e.agent.background = true;
          // the background command's task id and output file (also a command sent there with Ctrl+B)
          if (e.bash && !c.is_error) {
            const bg = c.ccsBg === false ? null : c.ccsBg || bgFromText(content);
            if (bg?.taskId) e.shell = { ...(e.shell || shellOf(e.bash)), taskId: oneLine(bg.taskId, 40), ...(bg.outputPath ? { outputPath: String(bg.outputPath) } : {}), ...(bg.at ? { startedAt: bg.at } : {}) };
            else delete e.shell; // answered, but not as a background command (it ran in the foreground) – a tool line
          }
          if (e.mon && !c.is_error) {
            const m = c.ccsMon || monitorOf(null, content);
            if (m) e.shell = { ...e.mon, kind: 'monitor', taskId: oneLine(m.taskId, 40), timeoutMs: m.timeoutMs ?? null, persistent: !!m.persistent, ...(m.at ? { startedAt: m.at } : {}) };
          }
          if (e.cronIn && !c.is_error) {
            const j = c.ccsCron || cronOf(null, content);
            if (j) e.cron = { ...e.cronIn, taskId: oneLine(j.taskId, 40), schedule: oneLine(j.schedule || e.cronIn.cron, 120), recurring: j.recurring !== false, durable: !!j.durable, ...(j.maxAgeMs ? { maxAgeMs: j.maxAgeMs } : {}), ...(j.nextFireAt ? { nextFireAt: j.nextFireAt } : {}), ...(j.at ? { startedAt: j.at } : {}) };
          }
          if (e.shell && c.is_error) delete e.shell; // refused / failed to start – a normal tool line
          // a Hermes background call answered without "Background process started" (refused, blocked) – the same
          if (e.shell?.hermes && !/Background process started/i.test(String(content || ''))) delete e.shell;
          if (c.is_error) e.error = short(content || 'error', 200);
        }
        hint(content);
      }
    } else if (ev.type === 'result') {
      hint(ev.error || ev.result);
      const ok = !ev.is_error && ev.subtype === 'success';
      // Hermes: the reason is in "error" (its "result" text is empty on a failure)
      out.push({ type: 'result', ok, costUsd: ev.total_cost_usd ?? null, durationMs: ev.duration_ms ?? null, ...(ok ? {} : { error: short(ev.error || ev.result || ev.subtype || 'error', 300) }) });
    } else if (ev.type === 'zenobot' && (ev.subtype === 'compact' || ev.subtype === 'interrupted')) {
      // 077 (session.js fromClaudeTranscript): a separator "Conversation compacted" (its summary folded) / a small
      // "interrupted" note – a "mark", not a "note", so it never closes a turn (chatEvents / sessionMessages)
      out.push({ type: 'mark', kind: ev.subtype, text: String(ev.text || '') });
    } else if (ev.type === 'zenobot' && ev.subtype === 'session') {
      // 179: a terminal session went on in another conversation (/clear, /resume) – the stored history keeps both
      out.push(conversationMark(ev.source || null));
    } else if (ev.type === 'zenobot' && (ev.subtype === 'stopped' || ev.subtype === 'error')) {
      // a stopped Hermes writes a failed result first – "■ stopped" says it all
      if (ev.subtype === 'stopped' && out.at(-1)?.type === 'result' && !out.at(-1).ok) out.pop();
      out.push({ type: 'note', kind: ev.subtype, text: String(ev.text || ev.subtype) });
    }
  }
  return out;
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
  // the adapter's reader (Hermes: state.db; Antigravity 052 e2: its transcript_full.jsonl / transcript.jsonl under brain/<conversation>/)
  return adapterOf(info).live.messages(info, since);
}

/** Claude Code's part of sessionMessages (adapter src/agents/claude.js live.messages). */
export function claudeSessionMessages(info, since = 0) {
  syncLiveSession(info); // 179: /clear, /resume – the conversation its hooks say is current
  if (!info.sessionId) return { ok: true, source: 'none', reason: 'this session has no Claude session id' };
  const c = (info.msgCache ||= { path: null, key: '', entries: [], signals: [], firstKey: info.freshConversation ? '' : null });
  readSegment(info, info.sessionId, c);
  // the earlier conversations of this terminal (179) come first, each closed by a "New conversation" separator
  const prev = earlierSegments(info);
  // 185 e2: a branch – the parent's conversation up to the branch until (or before) the branch's own messages
  const br = branchSegment(info, info.sessionId, c);
  let all = br ? br.entries : c.path ? c.entries : [];
  if (prev.length) {
    const head = [];
    for (const p of prev) head.push(...p.entries, conversationMark(p.next));
    all = head.concat(all);
  }
  // the last turn may still change (tool results arrive later) – the page asks again from its first entry
  let next = all.length;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].role === 'user') {
      next = i;
      break;
    }
  }
  const from = Math.max(0, Math.min(Number(since) || 0, all.length));
  // "working" only once the transcript moved in this terminal – a resumed session that ended mid-turn is not busy
  if (c.firstKey === null) c.firstKey = c.path ? c.key : '';
  const moved = (c.path ? c.key : '') !== c.firstKey;
  // every sub-agent card's state – computed on each call (a sub-agent moves while the session's file does not)
  // one builder for the chat, this terminal and an external session – only `live` differs (D16)
  const cur = c.path ? c.entries : [];
  let bg = claudeSessionBg(cur, { transcriptPath: c.path, sessionId: info.sessionId, signals: c.signals, live: true });
  // the parent's part of a branch: its cards as its own transcript knew them (never "running" here)
  if (br && br.mode !== 'own' && br.head.path) {
    const o = claudeSessionBg(br.head.entries, { transcriptPath: br.head.path, sessionId: info.branch.parentSessionId, signals: br.head.signals, live: false });
    bg = { bg: [...o.bg, ...bg.bg], subagents: [...o.subagents, ...bg.subagents], shells: [...o.shells, ...bg.shells] };
  }
  // an earlier conversation's cards keep what its own transcript knew (never "running" on a guess)
  for (const p of prev) {
    const o = claudeSessionBg(p.entries, { transcriptPath: p.path, sessionId: p.id, signals: p.signals, live: false });
    bg = { bg: [...o.bg, ...bg.bg], subagents: [...o.subagents, ...bg.subagents], shells: [...o.shells, ...bg.shells] };
  }
  // conv: which conversations, in which order – when it changes, the page reads everything again (a /resume back to
  // an earlier one moves it to the end: what the page kept before `from` is no longer the same)
  // (a branch's mode is part of it: from the parent's part to its own full copy, the entries above change)
  const conv = (prev.length ? [...prev.map((p) => p.id), info.sessionId].join(',') : info.sessionId) + (br ? `:${br.mode}` : '');
  return { ok: true, source: 'claude', found: !!c.path || prev.length > 0 || !!br?.entries.length, from, entries: all.slice(from), next, total: all.length, working: moved && turnInProgress(cur), conv, ...bg };
}

/** One conversation's transcript into its cache { path, key, entries, signals } (re-read when size / mtime change). */
function readSegment(info, id, c) {
  if (!c.path || !fs.existsSync(c.path)) {
    const hint = info.transcriptHints?.[id];
    c.path = claudeTranscriptPath(id) || (hint && path.basename(hint) === `${id}.jsonl` && fs.existsSync(hint) ? hint : null);
  }
  if (!c.path) return c;
  try {
    const st = fs.statSync(c.path);
    const key = `${st.size}:${st.mtimeMs}`;
    if (key !== c.key) {
      const t = fromClaudeTranscript(fs.readFileSync(c.path, 'utf8'));
      c.entries = chatEntries(t.events);
      c.signals = t.bgSignals;
      c.key = key;
    }
  } catch {
    c.path = null;
  }
  return c;
}

/** The earlier conversations of a terminal (info.sessionIds before the current one) that have a transcript. */
function earlierSegments(info) {
  const ids = Array.isArray(info.sessionIds) ? info.sessionIds.filter((id) => id !== info.sessionId) : [];
  if (!ids.length) return [];
  const cache = (info.segCache ||= {});
  const order = [...ids, info.sessionId];
  const out = [];
  ids.forEach((id) => {
    const c = readSegment(info, id, (cache[id] ||= { path: null, key: '', entries: [], signals: [] }));
    const next = info.sessionSources?.[order[order.indexOf(id) + 1]] || null;
    // 185 e2: a branch left by /clear – its parent's part stays above it (also before it wrote anything)
    const br = branchSegment(info, id, c);
    if (br && br.mode !== 'own' && br.entries.length) out.push({ id, path: c.path || br.head.path, entries: br.entries, signals: c.path ? c.signals : br.head.signals, next });
    else if (c.path && c.entries.length) out.push({ id, path: c.path, entries: c.entries, signals: c.signals, next });
  });
  return out;
}

/**
 * 185 e2: a branch (`--resume <parent> --fork-session --session-id <new>`) – Claude Code writes the new transcript
 * only with the branch's first message. Until then Messages shows the parent's conversation up to the branch
 * (its lines with a timestamp ≤ info.branch.at; whatever the parent says later is not shown) and a separator.
 * Once the branch's own file is there: when it holds the copied history (a line with a parent's uuid or from before
 * the branch) it alone is shown, else the parent's part + the separator + the new file (spliced).
 * info.branch = { sessionId, parentSessionId, parentName, at } (terminal.js, from the history entry).
 * → { entries, mode: 'head' | 'own' | 'splice', head } for the branch's conversation, null for any other.
 */
const tsOf = (o) => (typeof o?.timestamp === 'string' ? Date.parse(o.timestamp) : NaN);
const jsonLines = (text) => {
  const out = [];
  for (const l of String(text).split('\n')) {
    if (!l.trim()) continue;
    try {
      out.push({ l, o: JSON.parse(l) });
    } catch {}
  }
  return out;
};
export function branchSegment(info, id, c) {
  const b = info?.branch;
  if (!b || id !== b.sessionId || !/^[0-9a-f-]{36}$/i.test(String(b.parentSessionId || ''))) return null;
  const at = Date.parse(b.at || '');
  const h = (info.branchCache ||= { path: null, key: '', entries: [], signals: [], uuids: new Set(), ownKey: '', copy: false });
  if (!h.path || !fs.existsSync(h.path)) h.path = claudeTranscriptPath(b.parentSessionId);
  if (h.path) {
    try {
      const st = fs.statSync(h.path);
      const key = `${st.size}:${st.mtimeMs}`;
      if (key !== h.key) {
        // a line without a timestamp (title, summary) stays; a dated one only from before the branch
        const kept = jsonLines(fs.readFileSync(h.path, 'utf8')).filter(({ o }) => !Number.isFinite(at) || !Number.isFinite(tsOf(o)) || tsOf(o) <= at);
        const t = fromClaudeTranscript(kept.map((x) => x.l).join('\n'));
        h.entries = chatEntries(t.events);
        h.signals = t.bgSignals;
        h.uuids = new Set(kept.map(({ o }) => o?.uuid).filter((u) => typeof u === 'string'));
        h.key = key;
        h.ownKey = ''; // the copy check again (the parent's uuids changed)
      }
    } catch {
      h.path = null;
    }
  }
  const name = String(b.parentName || '').trim() || 'the parent session';
  if (!c.path) return { entries: h.entries.length ? [...h.entries, branchMark(`Branched from ${name} – new messages go here`)] : [], mode: 'head', head: h };
  if (c.key !== h.ownKey) {
    // does the branch's own file carry the parent's history? (by its content, never by the Claude Code version)
    let copy = false;
    try {
      for (const { o } of jsonLines(fs.readFileSync(c.path, 'utf8'))) {
        if ((typeof o?.uuid === 'string' && h.uuids.has(o.uuid)) || (Number.isFinite(at) && tsOf(o) < at)) {
          copy = true;
          break;
        }
      }
    } catch {}
    h.copy = copy;
    h.ownKey = c.key;
  }
  if (h.copy || !h.entries.length) return { entries: c.entries, mode: 'own', head: h };
  return { entries: [...h.entries, branchMark(`Branched from ${name}`), ...c.entries], mode: 'splice', head: h };
}
const branchMark = (text) => ({ type: 'mark', kind: 'branch', text });

/** one sub-agent of a live terminal session (read-only); `info` from the terminal registry, never the page. */
export function sessionSubagent(info, agentId) {
  if (!info) return { ok: false, error: 'the terminal session has ended' };
  return adapterOf(info).live.subagentThread(info, agentId);
}

/** Claude Code's part of sessionSubagent (adapter src/agents/claude.js live.subagentThread). */
export function claudeSessionSubagentThread(info, agentId) {
  if (!info.sessionId) return { ok: false, error: 'no sub-agents for this session' };
  if (!info.msgCache?.path) sessionMessages(info, 0);
  const c = info.msgCache;
  const prev = earlierSegments(info);
  const one = (p, entries, signals, live) => (SHELL_REF_RE.test(String(agentId || '')) ? shellView(entries, agentId, { signals, live }) : subagentThread(p, agentId, { parentEntries: entries, signals, live })); // 133
  // 185 e2: a card of the parent's part of a branch – read from the parent's transcript
  const h = info.branch && info.branchCache?.path && info.branchCache.entries.length ? info.branchCache : null;
  if (!c?.path && !prev.length && !h) return { ok: false, error: 'no transcript for this session (yet)' };
  const r = c?.path ? one(c.path, c.entries, c.signals, true) : null;
  if (r?.ok) return r;
  const hr = h ? one(h.path, h.entries, h.signals, false) : null;
  if (hr?.ok) return hr;
  // 179: a card of an earlier conversation of this terminal (before /clear)
  for (const p of prev.reverse()) {
    const o = one(p.path, p.entries, p.signals, false);
    if (o?.ok) return o;
  }
  return r || hr || { ok: false, error: 'no transcript for this session (yet)' };
}

/**
 * A terminal session gives no "busy" signal: its turn is in progress while the last entry is the user's message or a
 * tool call (no answer text after it yet). The chat view uses run.status instead.
 */
export function turnInProgress(entries) {
  const last = entries[entries.length - 1];
  return !!last && (last.role === 'user' || last.type === 'tool');
}

