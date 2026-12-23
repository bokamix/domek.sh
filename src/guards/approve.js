// Approvals for chat mode "ask": `claude -p … --permission-prompt-tool mcp__domek__approve` asks the stdio
// MCP server src/approve-mcp.js whenever a tool call needs a permission; the server writes a request here and waits
// for the decision the page (desktop / domek serve / the phone) writes through chatDecide.
//
// Contract (code.claude.com/docs/en/cli-reference, …/errors "Permission prompt tool returned an invalid result",
// …/agent-sdk/user-input): the tool answers with ONE text block whose text is JSON
//   {"behavior":"allow","updatedInput":{…}}  or  {"behavior":"deny","message":"…"}
// (updatedInput was required from v2.1.86 to v2.1.206 – we always echo the input we got). Its input is
// { tool_name, input, tool_use_id } (the fields of the SDK's permission request; read tolerantly, the raw arguments are
// kept in the request file).
//
// Files live in DOMEK_HOME (~/.domek/approvals/<chatId>/), NOT in the project's runs/: the gated Claude may edit
// files of the project, and must never write its own decision. Per chat:
//   req-<rid>.json   the request (outcome set once decided: allow | deny | always | auto | timeout | cancelled)
//   dec-<rid>.json   the decision of the page (created exclusively – the first one wins)
//   rules.json       "Always in this session": [{ tool, command? }] – Bash: the exact command, other tools: the tool
//   mcp.json         the --mcp-config file (rewritten before every message)
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { homeDir, privateDir } from '../core/registry.js';
import { envVar } from '../core/brand.js';

export const APPROVE_SERVER = 'domek';
export const APPROVE_TOOL = `mcp__${APPROVE_SERVER}__approve`;
export const REQ_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const DECISIONS = ['allow', 'deny', 'always'];
const CHAT_ID_RE = /^[\w-][\w.-]*$/;
export const APPROVE_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'approve-mcp.js');

/** Timeout of one request (default 10 min; DOMEK_APPROVE_TIMEOUT_MS for tests). */
export function approveTimeoutMs() {
  const n = Number(envVar('APPROVE_TIMEOUT_MS'));
  return Number.isFinite(n) && n > 0 ? n : 10 * 60 * 1000;
}

export function approvalDir(chatId, create = false) {
  if (typeof chatId !== 'string' || !CHAT_ID_RE.test(chatId)) throw new Error('invalid chat id');
  const d = path.join(homeDir(), 'approvals', chatId);
  return create ? privateDir(d) : d;
}

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null; // missing or half-written: "not yet"
  }
};
function writeAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const reqFile = (chatId, rid) => path.join(approvalDir(chatId), `req-${rid}.json`);
const decFile = (chatId, rid) => path.join(approvalDir(chatId), `dec-${rid}.json`);
const rulesFile = (chatId) => path.join(approvalDir(chatId), 'rules.json');

const oneLine = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** What the page shows: { title, detail (one line), extra (a few lines: a change, a file's start), file? }. */
export function describe(tool, input) {
  const i = input && typeof input === 'object' ? input : {};
  const name = String(tool || 'tool');
  if (/^bash$/i.test(name)) return { title: name, detail: clip(i.command ?? '', 2000), extra: '', note: i.description ? oneLine(i.description, 200) : '' };
  if (/^(edit|multiedit)$/i.test(name)) {
    const edits = Array.isArray(i.edits) ? i.edits : [{ old_string: i.old_string, new_string: i.new_string }];
    const lines = [];
    for (const e of edits.slice(0, 3)) {
      if (e?.old_string) lines.push(...String(e.old_string).split('\n').slice(0, 4).map((l) => `- ${clip(l, 160)}`));
      if (e?.new_string != null) lines.push(...String(e.new_string).split('\n').slice(0, 4).map((l) => `+ ${clip(l, 160)}`));
    }
    if (edits.length > 3) lines.push(`… ${edits.length - 3} more edits`);
    return { title: name, detail: clip(i.file_path ?? '', 500), extra: lines.slice(0, 16).join('\n'), file: true };
  }
  if (/^write$/i.test(name)) {
    const c = String(i.content ?? '');
    const n = c ? c.split('\n').length : 0;
    return { title: name, detail: clip(i.file_path ?? '', 500), extra: [`${n} line${n === 1 ? '' : 's'}`, ...c.split('\n').slice(0, 6).map((l) => `+ ${clip(l, 160)}`)].join('\n'), file: true };
  }
  const key = i.file_path ?? i.path ?? i.url ?? i.pattern ?? i.query ?? i.command ?? i.description;
  return { title: name, detail: key !== undefined ? clip(key, 500) : oneLine(JSON.stringify(i), 300), extra: '' };
}

/** "Always in this session": Bash → that exact command; any other tool → the tool. */
export function ruleFor(tool, input) {
  const name = String(tool || '');
  if (/^bash$/i.test(name) && typeof input?.command === 'string') return { tool: name, command: input.command };
  return { tool: name };
}
export function ruleMatches(rules, tool, input) {
  return (rules || []).some((r) => r && r.tool === tool && (r.command === undefined || (typeof input?.command === 'string' && input.command === r.command)));
}
/** A file tool aimed at domek.sh's own folder (where the decisions live) is always asked, whatever the rules say. */
export function touchesCcsHome(input) {
  const p = input?.file_path ?? input?.notebook_path ?? input?.path;
  if (typeof p !== 'string' || !p) return false;
  const home = path.resolve(homeDir());
  const abs = path.resolve(p.replace(/^~(?=$|\/)/, process.env.HOME || '~'));
  return abs === home || abs.startsWith(home + path.sep);
}
export function readRules(chatId) {
  const r = readJson(rulesFile(chatId));
  return Array.isArray(r) ? r : [];
}

/** A new pending request (written by the MCP server, or by the hook of a live terminal – extra: { hookPid }). */
export function createRequest(chatId, { tool, input, toolUseId = null, raw = null, extra = null }) {
  approvalDir(chatId, true);
  const req = { id: randomUUID(), chatId, tool: String(tool || 'tool'), input: input ?? {}, toolUseId, raw, ...(extra || {}), at: new Date().toISOString(), outcome: null };
  writeAtomic(reqFile(chatId, req.id), req);
  return req;
}
export function readRequest(chatId, rid) {
  if (!REQ_ID_RE.test(String(rid))) return null;
  return readJson(reqFile(chatId, rid));
}
/** Marks a request decided (outcome + message); idempotent. */
export function finishRequest(chatId, rid, outcome, message = null) {
  const req = readRequest(chatId, rid);
  if (!req || req.outcome) return req;
  req.outcome = outcome;
  req.decidedAt = new Date().toISOString();
  if (message) req.message = message;
  writeAtomic(reqFile(chatId, rid), req);
  return req;
}
export function readDecision(chatId, rid) {
  const d = readJson(decFile(chatId, rid));
  if (d && d.decision === 'answer') return d.answers && typeof d.answers === 'object' && !Array.isArray(d.answers) ? d : null; // 045 e2
  return d && DECISIONS.includes(d.decision) ? d : null;
}

function listRequests(chatId) {
  let names = [];
  try {
    names = fs.readdirSync(approvalDir(chatId));
  } catch {
    return [];
  }
  return names
    .filter((n) => /^req-.*\.json$/.test(n))
    .map((n) => readJson(path.join(approvalDir(chatId), n)))
    .filter((r) => r && REQ_ID_RE.test(r.id || ''))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/** Requests still waiting for the page (a request with a decision file is answered – the server just has not read it). */
export function pendingRequests(chatId) {
  return listRequests(chatId)
    // a terminal's hook that is gone (killed when the question was answered in the terminal, claude ended) asks nothing
    .filter((r) => !r.outcome && !readDecision(chatId, r.id) && (!r.hookPid || pidAlive(r.hookPid)))
    .map((r) => (r.kind === 'question' ? { id: r.id, tool: r.tool, at: r.at, kind: 'question', title: 'Question', questions: cardQuestions(r.input) || [] } : { id: r.id, tool: r.tool, at: r.at, ...describe(r.tool, r.input) }));
}

function writeDecision(chatId, rid, decision, extra = null) {
  try {
    fs.writeFileSync(decFile(chatId, rid), JSON.stringify({ decision, ...(extra || {}), at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    return false; // already decided – the first decision wins
  }
}

/**
 * The page's decision for a pending request of this chat. "always" also remembers the rule and answers the other
 * pending requests it matches. → { ok } | { ok:false, error }
 */
export function decide(chatId, rid, decision) {
  // the answers to a question of a live claude (AskUserQuestion) – { answers: [{ pick, picks, other, text }] }
  const answering = !!decision && typeof decision === 'object' && !Array.isArray(decision);
  if (!answering && !DECISIONS.includes(decision)) return { ok: false, error: 'invalid decision (allow, deny, always)' };
  if (typeof rid !== 'string' || !REQ_ID_RE.test(rid)) return { ok: false, error: 'invalid request id' };
  const req = readRequest(chatId, rid);
  if (!req || req.chatId !== chatId) return { ok: false, error: 'no such request' };
  if (req.outcome || readDecision(chatId, rid)) return { ok: false, error: 'this request was already answered' };
  if ((req.kind === 'question') !== answering) return { ok: false, error: answering ? 'this is a permission question – approve or deny it' : 'this is a question – pick an answer' };
  if (answering) {
    const answers = questionAnswers(req.input, decision.answers);
    if (!answers) return { ok: false, error: 'pick an answer for every question first' };
    if (!writeDecision(chatId, rid, 'answer', { answers })) return { ok: false, error: 'this request was already answered' };
    return { ok: true };
  }
  // a live terminal (t-…): claude itself keeps the "always" rule (sessionUpdates) – no rules.json, no auto-allow here
  if (TERM_KEY_RE.test(String(chatId))) {
    if (!writeDecision(chatId, rid, decision)) return { ok: false, error: 'this request was already answered' };
    return { ok: true };
  }
  if (decision === 'always') {
    const rule = ruleFor(req.tool, req.input);
    const rules = readRules(chatId);
    if (!ruleMatches(rules, req.tool, req.input)) writeAtomic(rulesFile(chatId), [...rules, rule]);
  }
  if (!writeDecision(chatId, rid, decision)) return { ok: false, error: 'this request was already answered' };
  if (decision === 'always') {
    const rules = readRules(chatId);
    for (const p of listRequests(chatId)) if (p.id !== rid && !p.outcome && ruleMatches(rules, p.tool, p.input) && !touchesCcsHome(p.input)) writeDecision(chatId, p.id, 'allow');
  }
  return { ok: true };
}

/** The turn is over (stopped, crashed): what still waits is cancelled, never answered later. */
export function cancelPending(chatId) {
  for (const r of listRequests(chatId)) if (!r.outcome) finishRequest(chatId, r.id, 'cancelled');
}

export function removeApprovals(chatId) {
  try {
    fs.rmSync(approvalDir(chatId), { recursive: true, force: true });
  } catch {}
}

/**
 * The --mcp-config file for one chat (rewritten before every message: the right node binary for this server – the
 * desktop app runs on Electron, hence ELECTRON_RUN_AS_NODE – and nothing the session could have changed).
 */
export function writeMcpConfig(chatId, { execPath = process.execPath, extra = null } = {}) {
  const file = path.join(approvalDir(chatId, true), 'mcp.json');
  const env = { ELECTRON_RUN_AS_NODE: '1', DOMEK_APPROVE_CHAT: chatId };
  // the MCP server must use the same per-user folder as this process (also when it is the default ~/.domek)
  env.DOMEK_HOME = envVar('HOME') || homeDir();
  if (envVar('APPROVE_TIMEOUT_MS')) env.DOMEK_APPROVE_TIMEOUT_MS = envVar('APPROVE_TIMEOUT_MS');
  // extra: more servers of this chat (168: domek-control of the Assistant) – never under the approve server's name
  const more = extra && typeof extra === 'object' ? Object.fromEntries(Object.entries(extra).filter(([k]) => k !== APPROVE_SERVER)) : {};
  writeAtomic(file, { mcpServers: { ...more, [APPROVE_SERVER]: { type: 'stdio', command: execPath, args: [APPROVE_SCRIPT, '--chat', chatId], env } } });
  return file;
}

/**
 * Asks the page and waits: a matching "always" rule answers at once; otherwise a request file, then the decision file
 * is polled until the timeout (→ deny). Resolves to the permission result for Claude Code.
 */
export async function askAndWait(chatId, { tool, input, toolUseId = null, raw = null }, { pollMs = 300, timeoutMs = approveTimeoutMs(), isClosed = () => false } = {}) {
  const got = input && typeof input === 'object' && !Array.isArray(input);
  // the input we got is echoed (required by v2.1.86–206); without one, updatedInput is left out – {} would blank it
  const allow = got ? { behavior: 'allow', updatedInput: input } : { behavior: 'allow' };
  input = got ? input : {};
  if (ruleMatches(readRules(chatId), tool, input) && !touchesCcsHome(input)) {
    const r = createRequest(chatId, { tool, input, toolUseId, raw });
    finishRequest(chatId, r.id, 'auto');
    return allow;
  }
  const req = createRequest(chatId, { tool, input, toolUseId, raw });
  const end = Date.now() + timeoutMs;
  for (;;) {
    const d = readDecision(chatId, req.id);
    if (d) {
      finishRequest(chatId, req.id, d.decision);
      if (d.decision === 'deny') return { behavior: 'deny', message: 'The user denied this action in domek.sh.' };
      return allow;
    }
    const cur = readRequest(chatId, req.id);
    if (cur?.outcome === 'cancelled' || isClosed()) {
      finishRequest(chatId, req.id, 'cancelled');
      return { behavior: 'deny', message: 'The request was cancelled.' };
    }
    if (Date.now() >= end) {
      const mins = Math.round(timeoutMs / 60000);
      const msg = `No answer in domek.sh within ${mins >= 1 ? `${mins} min` : `${Math.round(timeoutMs / 1000)} s`} – denied.`;
      finishRequest(chatId, req.id, 'timeout', msg);
      return { behavior: 'deny', message: msg };
    }
    await new Promise((ok) => setTimeout(ok, pollMs));
  }
}

// ---------- live terminals (039 e2): the permission questions of an interactive claude in a PTY ----------
//
// Mechanism (checked on Claude Code 2.1.336 – docs code.claude.com/docs/en/hooks "PermissionRequest", and its code):
// a PermissionRequest hook runs the moment claude is about to ask, IN PARALLEL with the question in the terminal;
// whichever answers first wins. Its stdin: { session_id, transcript_path, cwd, permission_mode, hook_event_name,
// tool_name, tool_input, permission_suggestions? } (no tool_use_id); its stdout decides:
//   {"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"|"deny",…}}}
// and exit 0 with no output decides nothing (the question in the terminal stays – our fallback, never a denial).
// The hook is injected per session with `--settings <file>` (nothing in ~/.claude changes): src/approve-hook.js
// writes a request here (same files as the chats of 016, key t-<hex> per terminal) and waits for the page's decision.
// Answered in the terminal instead: the hook sees the tool's result in the transcript (or is killed / its claude ends /
// the turn ends – Stop / UserPromptSubmit hooks cancel what waits) and the card goes away.

export const TERM_KEY_RE = /^t-[0-9a-f]{12}$/;
export const newTerminalKey = () => `t-${randomBytes(6).toString('hex')}`;
export const APPROVE_HOOK_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'approve-hook.js');
/**
 * Tools whose "allow" needs the user's answers in updatedInput (docs) – left to the terminal. 045 e2: AskUserQuestion
 * is answered from the page instead (QUESTION_TOOL below); ExitPlanMode still only in the terminal.
 */
export const TERMINAL_ONLY_TOOLS = new Set(['ExitPlanMode']);

// ---------- 045 e2: Claude's questions with options (AskUserQuestion) answered from the Inbox / Messages ----------
//
// Mechanism (docs code.claude.com/docs/en/hooks: "PermissionRequest decision control" – updatedInput: "AskUserQuestion
// and ExitPlanMode need this field"; "Tools that require user interaction": "echo back the original questions array and
// add an answers object mapping each question's text to the chosen answer"; "AskUserQuestion" input: answers "Maps
// question text to the selected option label. Multi-select answers join labels with commas"). Checked against the code
// of Claude Code 2.1.337 (its card-answer admitter): the answer may ADD only answers / annotations / response /
// followUp (none of them already in the input), every other key must equal what claude asked (else the call is refused
// – denied, "Nothing ran"), answers' keys must be question texts, values strings (≤ 32768). So: the hook echoes its own
// tool_input as it came and adds `answers` – nothing else, no updatedPermissions. No keys are sent to the PTY.
export const QUESTION_TOOL = 'AskUserQuestion';
const ANSWER_KEYS = ['answers', 'annotations', 'response', 'followUp'];

/** A question may wait much longer than a permission (the user is away): default 2 h; DOMEK_QUESTION_TIMEOUT_MS for tests. */
export function questionTimeoutMs() {
  const n = Number(envVar('QUESTION_TIMEOUT_MS'));
  return Number.isFinite(n) && n > 0 ? n : 2 * 60 * 60 * 1000;
}

/**
 * AskUserQuestion's input → the questions of the page's card (the clarify card of 043: { question, header, choices
 * (labels), descriptions, multi }), or null when the page cannot answer it (malformed; answers already in it).
 */
export function cardQuestions(input) {
  const i = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  if (!i || !Array.isArray(i.questions) || !i.questions.length || i.questions.length > 8) return null;
  if (ANSWER_KEYS.some((k) => Object.hasOwn(i, k))) return null;
  const out = [];
  const texts = new Set();
  for (const q of i.questions) {
    if (!q || typeof q !== 'object' || typeof q.question !== 'string' || !q.question.trim() || texts.has(q.question)) return null;
    texts.add(q.question);
    // 2.1.337 also knows kind "text" / "number" (a free answer): no options → a text field on the card
    const opts = Array.isArray(q.options) ? q.options.filter((o) => o && typeof o.label === 'string' && o.label) : [];
    const kind = typeof q.kind === 'string' ? q.kind : 'choice';
    if (kind !== 'choice' && kind !== 'text') return null;
    out.push({
      question: q.question,
      header: typeof q.header === 'string' ? q.header : '',
      choices: kind === 'choice' && opts.length ? opts.map((o) => o.label) : null,
      descriptions: kind === 'choice' && opts.length ? opts.map((o) => (typeof o.description === 'string' ? o.description : '')) : null,
      multi: q.multiSelect === true,
    });
  }
  return out;
}

/**
 * The page's picks ([{ pick: index | 'other', picks: [index], other, text }] in the order of the questions, like
 * clarifyKeys) → AskUserQuestion's answers { [question text]: label | "Other" text | labels joined with ", " }, or
 * null when one is missing. Built from the stored request – nothing the page sends goes to claude but its own text.
 */
export function questionAnswers(input, picks) {
  const qs = cardQuestions(input);
  if (!qs || !Array.isArray(picks)) return null;
  const line = (t) => String(t ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim().slice(0, 4000);
  const out = {};
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i];
    const a = picks[i] && typeof picks[i] === 'object' ? picks[i] : {};
    const n = q.choices ? q.choices.length : 0;
    let v;
    if (!n) v = line(a.text);
    else if (q.multi) {
      const idx = [...new Set((Array.isArray(a.picks) ? a.picks : []).filter((x) => Number.isInteger(x) && x >= 0 && x < n))].sort((x, y) => x - y);
      const labels = idx.map((x) => q.choices[x]);
      if (a.other && line(a.text)) labels.push(line(a.text));
      v = labels.join(', ');
    } else if (a.pick === 'other') v = line(a.text);
    else if (Number.isInteger(a.pick) && a.pick >= 0 && a.pick < n) v = q.choices[a.pick];
    if (!v) return null;
    out[q.question] = v;
  }
  return out;
}

export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const termMetaFile = (key) => path.join(approvalDir(key), 'meta.json');
export const readTerminalMeta = (key) => (TERM_KEY_RE.test(String(key)) ? readJson(termMetaFile(key)) : null);

/** The shell command of the hook (the app runs on Electron, hence ELECTRON_RUN_AS_NODE; paths may hold spaces). */
export function hookCommand(key, { execPath = process.execPath } = {}) {
  const env = [`ELECTRON_RUN_AS_NODE=1`, `DOMEK_HOME=${shq(envVar('HOME') || homeDir())}`];
  if (envVar('APPROVE_TIMEOUT_MS')) env.push(`DOMEK_APPROVE_TIMEOUT_MS=${shq(envVar('APPROVE_TIMEOUT_MS'))}`);
  if (envVar('QUESTION_TIMEOUT_MS')) env.push(`DOMEK_QUESTION_TIMEOUT_MS=${shq(envVar('QUESTION_TIMEOUT_MS'))}`);
  return `${env.join(' ')} exec ${shq(execPath)} ${shq(APPROVE_HOOK_SCRIPT)} --term ${key}`;
}

/**
 * Before a live claude starts: meta.json (which project / history entry / title – for the Inbox) and the settings file
 * for `--settings`: PermissionRequest → ask the page; Stop / UserPromptSubmit → whatever still waits is over.
 * → the settings file path.
 */
export function writeTerminalHooks(key, meta = {}, { execPath = process.execPath } = {}) {
  if (!TERM_KEY_RE.test(String(key))) throw new Error('invalid terminal key');
  const dir = approvalDir(key, true);
  writeAtomic(path.join(dir, 'meta.json'), { kind: 'terminal', key, ...meta, at: new Date().toISOString() });
  const cmd = hookCommand(key, { execPath });
  // the hook's own limit comes first (045 e2: a question of AskUserQuestion waits longer than a permission)
  const wait = Math.ceil(Math.max(approveTimeoutMs(), questionTimeoutMs()) / 1000) + 30;
  const done = [{ hooks: [{ type: 'command', command: `${cmd} --done`, timeout: 15 }] }];
  // Stop = the turn is over (turn.json: the Inbox may show "waits for your answer"), UserPromptSubmit = a new turn
  // (turn.json removed); Notification only of type idle_prompt (never permission_prompt – that is the card above).
  // PreToolUse --guard protects ~/.domek (approvals/config/tokens) – nothing else (233): every other call of a live
  // session is left to Claude Code's own permissions.
  const idle = [{ matcher: 'idle_prompt', hooks: [{ type: 'command', command: `${cmd} --done`, timeout: 15 }] }];
  const guard = [{ matcher: '*', hooks: [{ type: 'command', command: `${cmd} --guard`, timeout: 10 }] }];
  // SessionStart (every source: startup / resume / clear / compact / fork) = which conversation this terminal is in
  // now – /clear and /resume start another transcript file with another id (179, session.json below). async: claude
  // sends the user's prompt only after the synchronous SessionStart hooks – this one never holds it up (and its
  // stdout, which would go into the context, is ignored)
  const started = [{ hooks: [{ type: 'command', command: `${cmd} --session`, timeout: 10, async: true }] }];
  const settings = { hooks: { PreToolUse: guard, PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: wait }] }], Stop: done, UserPromptSubmit: done, Notification: idle, SessionStart: started } };
  const file = path.join(dir, 'settings.json');
  writeAtomic(file, settings);
  return file;
}

// the last turn of a live claude ended (its Stop hook) – { at (ISO), text (the answer's end) }; removed when a
// new turn starts (UserPromptSubmit). Read by the PTY's host (src/terminal.js) for the Inbox's "waits for your answer".
const turnFile = (key) => path.join(approvalDir(key), 'turn.json');
export const readTurn = (key) => (TERM_KEY_RE.test(String(key)) ? readJson(turnFile(key)) : null);
export function writeTurn(key, turn) {
  if (TERM_KEY_RE.test(String(key))) writeAtomic(turnFile(key), turn);
}
export function clearTurn(key) {
  if (!TERM_KEY_RE.test(String(key))) return;
  try {
    fs.unlinkSync(turnFile(key));
  } catch {}
}

// 212: a turn of a live claude runs – { at (ISO) }: written by UserPromptSubmit, removed by Stop / idle_prompt. The
// PTY's output says nothing (an idle claude redraws its status line), so Active's working / done comes from here.
const promptFile = (key) => path.join(approvalDir(key), 'prompt.json');
export const readPrompt = (key) => (TERM_KEY_RE.test(String(key)) ? readJson(promptFile(key)) : null);
export function writePrompt(key, rec) {
  if (TERM_KEY_RE.test(String(key))) writeAtomic(promptFile(key), rec);
}
export function clearPrompt(key) {
  if (!TERM_KEY_RE.test(String(key))) return;
  try {
    fs.unlinkSync(promptFile(key));
  } catch {}
}

// 179: the conversation a live claude is in now – { sessionId, transcript, source, at, chain: [{ sessionId, source, at }] }.
// Claude starts with --session-id, but /clear, /resume inside the session (and an older compaction) go on in another
// transcript file with another id: every hook event that carries session_id says which one is current (written by
// approve-hook.js; read by src/live-session.js for Messages, the history entry, sleep / wake).
const SESSION_ID_RE = /^[0-9a-f-]{36}$/i;
const SESSION_SOURCES = new Set(['startup', 'resume', 'clear', 'compact']);
const termSessionFile = (key) => path.join(approvalDir(key), 'session.json');
export const readTermSession = (key) => (TERM_KEY_RE.test(String(key)) ? readJson(termSessionFile(key)) : null);
/** One hook event (its stdin JSON) → session.json, written only when something changed. → the record, or null. */
export function noteTermSession(key, ev) {
  if (!TERM_KEY_RE.test(String(key)) || !ev || typeof ev !== 'object') return null;
  const sid = String(ev.session_id || '');
  if (!SESSION_ID_RE.test(sid)) return null;
  // a sub-agent / teammate (agent_id) is not the terminal's conversation; "fork" may be a background copy (/fork)
  // that the terminal does not show – its next prompt / Stop says where the terminal really is
  if (ev.agent_id || (ev.hook_event_name === 'SessionStart' && ev.source === 'fork')) return null;
  const tp = typeof ev.transcript_path === 'string' && path.isAbsolute(ev.transcript_path) && path.basename(ev.transcript_path) === `${sid}.jsonl` ? ev.transcript_path : null;
  const source = ev.hook_event_name === 'SessionStart' && SESSION_SOURCES.has(String(ev.source)) ? String(ev.source) : null;
  const cur = readJson(termSessionFile(key));
  const same = cur?.sessionId === sid;
  if (same && (cur.transcript || null) === (tp || cur.transcript || null)) return cur;
  const at = new Date().toISOString();
  const chain = (Array.isArray(cur?.chain) ? cur.chain : []).filter((c) => c && SESSION_ID_RE.test(String(c.sessionId))).slice(-49);
  if (!same) chain.push({ sessionId: sid, source, at });
  const rec = { sessionId: sid, transcript: tp || (same ? cur.transcript || null : null), source: same ? cur.source ?? source : source, at, chain };
  try {
    writeAtomic(termSessionFile(key), rec);
  } catch {
    return null; // the terminal ended (its folder removed) – nothing to keep
  }
  return rec;
}

/** More about the terminal once it runs (its PTY id – the Inbox opens it). */
export function setTerminalMeta(key, patch) {
  const m = readTerminalMeta(key);
  if (m) writeAtomic(termMetaFile(key), { ...m, ...patch });
}

/** Every live terminal with questions waiting: [{ key, meta, pending }] (the Inbox; any process – files are shared). */
export function terminalApprovals() {
  let names = [];
  try {
    names = fs.readdirSync(path.join(homeDir(), 'approvals'));
  } catch {
    return [];
  }
  const out = [];
  for (const key of names) {
    if (!TERM_KEY_RE.test(key)) continue;
    const meta = readTerminalMeta(key);
    if (!meta) continue;
    const pending = pendingRequests(key);
    if (pending.length) out.push({ key, meta, pending });
  }
  return out;
}

/**
 * "Always in this session" for claude itself – what the button says (016): Bash → this exact command, another tool →
 * the tool; destination "session" = in memory only, never a settings file. Claude's own suggestions are not used:
 * they may be broader than the card shows (e.g. "git push:*").
 */
export function sessionUpdates(tool, input) {
  const rule = /^bash$/i.test(String(tool)) && typeof input?.command === 'string' ? { toolName: String(tool), ruleContent: input.command } : { toolName: String(tool) };
  return [{ type: 'addRules', rules: [rule], behavior: 'allow', destination: 'session' }];
}

/** The hook's stdout for a decision of the page (allow without updatedInput: the call runs as claude asked it). */
export function hookOutput(decision, { tool, input, answers = null } = {}) {
  // the answers to AskUserQuestion – claude's own input echoed as it came, `answers` added (see QUESTION_TOOL)
  if (decision === 'answer') return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { ...(input || {}), answers } } } };
  const d = decision === 'deny' ? { behavior: 'deny', message: 'The user denied this action in domek.sh.' } : { behavior: 'allow' };
  if (decision === 'always') d.updatedPermissions = sessionUpdates(tool, input);
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } };
}

const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v));

/** Tool calls of this tool in the transcript's tail: { uses: [{ id, same }], results: Set<tool_use_id> }. */
export function transcriptCalls(file, tool, input, maxBytes = 2 * 1024 * 1024) {
  const uses = [];
  const results = new Set();
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { uses, results };
  }
  const want = stable(input ?? {});
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_')) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const content = Array.isArray(e?.message?.content) ? e.message.content : [];
    for (const c of content) {
      if (c?.type === 'tool_use' && c.name === tool && c.id) uses.push({ id: c.id, same: stable(c.input ?? {}) === want });
      else if (c?.type === 'tool_result' && c.tool_use_id) results.add(c.tool_use_id);
    }
  }
  return { uses, results };
}
/** Answered in the terminal: a call like this one (the same input; else the same tool) got a result since `before`. */
export function answeredSince(before, now) {
  const same = now.uses.filter((u) => u.same);
  const cands = same.length ? same : now.uses;
  return cands.some((u) => now.results.has(u.id) && !before.results.has(u.id));
}

/**
 * The hook's wait: a request (with the hook's pid) and the page's decision is polled. No rules.json shortcut: claude
 * remembers "always" itself (updatedPermissions) and asks again only for what that does not cover – that is a new card.
 * → the hook output, or null = say nothing (timeout, answered in the terminal, cancelled, gone).
 */
export async function waitTerminal(key, { tool, input, suggestions = null, transcript = null, raw = null }, { pollMs = 300, timeoutMs = null, gone = () => false, onRequest = () => {}, transcriptEveryMs = 1000 } = {}) {
  input = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const before = transcript ? transcriptCalls(transcript, tool, input) : null;
  // AskUserQuestion that the page can answer = a question (its card), else nothing here (the terminal asks)
  const question = tool === QUESTION_TOOL;
  if (question && !cardQuestions(input)) return null;
  const req = createRequest(key, { tool, input, raw, extra: { hookPid: process.pid, ...(question ? { kind: 'question' } : { suggestions: Array.isArray(suggestions) ? suggestions : null }) } });
  onRequest(req);
  const end = Date.now() + (timeoutMs ?? (question ? questionTimeoutMs() : approveTimeoutMs()));
  let nextLook = Date.now() + transcriptEveryMs;
  for (;;) {
    const d = readDecision(key, req.id);
    if (d) {
      if (question !== (d.decision === 'answer')) {
        finishRequest(key, req.id, 'cancelled'); // never happens through decide(); a hand-written file decides nothing
        return null;
      }
      finishRequest(key, req.id, d.decision);
      return hookOutput(d.decision, { tool, input, answers: d.answers });
    }
    if (readRequest(key, req.id)?.outcome) return null; // cancelled (the turn ended, the terminal closed)
    if (gone()) {
      finishRequest(key, req.id, 'cancelled');
      return null;
    }
    if (before && Date.now() >= nextLook) {
      nextLook = Date.now() + transcriptEveryMs;
      if (answeredSince(before, transcriptCalls(transcript, tool, input))) {
        finishRequest(key, req.id, 'terminal');
        return null;
      }
    }
    if (Date.now() >= end) {
      finishRequest(key, req.id, 'timeout', 'no answer in domek.sh – the question stays in the terminal');
      return null;
    }
    await new Promise((ok) => setTimeout(ok, pollMs));
  }
}
