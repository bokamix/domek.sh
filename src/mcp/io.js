// Declared outputs / inputs of automation runs + human in the loop.
//
// A run of an automation gets the stdio MCP server "domek" (src/io-mcp.js, `--mcp-config`) with three tools:
//   submit_output(name, path | value)   marks a file (in the project or in $DOMEK_OUTBOX) or a value as an output
//   request_input(name?, question, type, options?)   asks the human (Inbox) and waits up to inputWaitMinutes
//   get_inputs()                         inputs given up front (pinned values/files) and answers from the Inbox
// Without MCP (Hermes) the convention is: files named <output>.<ext> in $DOMEK_OUTBOX, and
// $DOMEK_OUTBOX/needs-input.json ({ "requests": [{ name?, question, type?, options? }] }; a bare list or a single
// request is read too) to ask for input. Both are read once the agent's process ended (settleIO); the answer
// resumes the session (`hermes … --resume <latest id>`) with "Input <name>: …" and the paths of answer files.
//
// State lives in DOMEK_HOME (~/.domek/io/<runId>/), NOT in the project: the agent may edit project files and
// must never write its own answers. Per run:
//   run.json          what the run declared (project, cwd, outbox, outputs, inputs, wait) – written before the start
//   req-<rid>.json    an input request { id, name, question, type, options, state: open|answered|cancelled, delivered }
//   ans-<rid>.json    the human's answer (created exclusively – the first one wins)
//   out-<name>.json   an output { name, type, path?, value?, at, source: tool|outbox, warning? }
//   seen.json         outputs already looked at in the Inbox { <name>: at }
//   missing.json      required outputs the finished run did not deliver (lets the Inbox skip the other runs cheaply)
//   mcp.json          the --mcp-config file
//   prompt.txt        the full prompt of a run held back by askBeforeStart (started once answered)
//   resume-<n>.claim  one continuation per round (exclusive create)
// Answer files go to <data>/inputs/<runId>/ (<data>: the project's data folder, src/migrate.js), outputs written by the
// agent to <outbox>/<runId>/ (projectOutboxPath: ~/.domek-outbox/<slug>-<hash>/, or <project>/.domek/outbox/).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { homeDir, privateDir, listProjects, canon } from '../core/registry.js';
import { projectDataPath, projectOutboxPath, dataInProject } from '../core/migrate.js';
import { envVar, envPair } from '../core/brand.js';
import { copyInto } from '../files/uploads.js';
import { isAssistantDir, assistantMcpServers, ASSISTANT_CONTROL_SERVER } from '../sessions/assistant-env.js';

export const IO_SERVER = 'domek';
export const IO_TOOLS = ['submit_output', 'request_input', 'get_inputs'].map((t) => `mcp__${IO_SERVER}__${t}`);
/**
 * 173 e2: a run in the Assistant's folder (unattended – nobody approves a call) may read every project and save drafts
 * (send_message / answer / start_session only save one there); it may never start another project's automation.
 */
const ASSISTANT_RUN_OK = ['list_projects', 'list_tasks', 'task_status', 'get_result', 'wait_run', 'list_sessions', 'start_session', 'send_message', 'read_messages', 'wait_reply', 'answer', 'search_sessions', 'session_summary', 'project_timeline', 'draft_status'];
export const ASSISTANT_RUN_TOOLS = ASSISTANT_RUN_OK.map((t) => `mcp__${ASSISTANT_CONTROL_SERVER}__${t}`);
export const ASSISTANT_RUN_DENIED = [`mcp__${ASSISTANT_CONTROL_SERVER}__run_task`];
export const IO_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'io-mcp.js');
export const REQ_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUN_ID_RE = /^[\w-][\w.-]*$/;
const NAME_RE = /^[a-z0-9_-]{1,64}$/;
export const NEEDS_INPUT = 'needs-input.json';
const MISSING = 'missing.json'; // marker in the io folder: required outputs the run did not deliver (inboxItems)
const MAX_VALUE = 100 * 1024;
const MAX_FILE = 50 * 1024 * 1024;

export const validRun = (id) => typeof id === 'string' && RUN_ID_RE.test(id) && !/^\.+$/.test(id);

export function ioDir(runId, create = false) {
  if (!validRun(runId)) throw new Error('invalid run id');
  const d = path.join(homeDir(), 'io', runId);
  return create ? privateDir(d) : d;
}
// a project with its data outside: ~/.domek-outbox/<slug>-<hash>/<run> (writable for the run, see migrate.js)
export const outboxDir = (projectDir, runId) => path.join(projectOutboxPath(projectDir), runId);
export const inputsDir = (projectDir, runId) => path.join(projectDataPath(projectDir), 'inputs', runId);

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
function writeAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const realOr = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

/** Wait of request_input in ms: DOMEK_INPUT_WAIT_MS (tests) or the run's inputWaitMinutes. */
export function inputWaitMs(minutes) {
  const n = Number(envVar('INPUT_WAIT_MS'));
  if (Number.isFinite(n) && n > 0) return n;
  return (typeof minutes === 'number' && minutes >= 0 ? minutes : 10) * 60 * 1000;
}

export const readMeta = (runId) => (validRun(runId) ? readJson(path.join(ioDir(runId), 'run.json')) : null);

/** A pinned input is given up front: a non-empty value, or a non-empty file (relative to the project). */
export function pinnedValue(projectDir, inp) {
  if (typeof inp.value === 'string' && inp.value.trim()) return { value: inp.value };
  if (inp.path) {
    const p = path.resolve(projectDir, inp.path);
    try {
      if (fs.statSync(p).size > 0) return { path: p };
    } catch {}
  }
  return null;
}

/**
 * Before a run starts: run.json, the outbox and the --mcp-config. → { outbox, mcpConfig, env }
 * env goes to the agent process (DOMEK_OUTBOX, DOMEK_RUN_ID, MCP_TOOL_TIMEOUT).
 */
export function prepareRunIO(projectDir, run, schedule, { execPath = process.execPath } = {}) {
  const dir = ioDir(run.id, true);
  const outbox = privateDir(outboxDir(projectDir, run.id));
  // data outside the project – inputs/<run>/ exists from the start, so its --add-dir is there before an answer
  // (request_input answered during the same leg hands the agent files from it)
  if (!dataInProject(projectDir)) privateDir(inputsDir(projectDir, run.id));
  const waitMs = inputWaitMs(schedule.inputWaitMinutes);
  const meta = {
    runId: run.id,
    project: canon(projectDir),
    cwd: canon(run.cwd || projectDir),
    outbox: canon(outbox),
    scheduleId: schedule.id,
    name: schedule.name,
    agent: run.agent,
    outputs: schedule.outputs || [],
    inputs: schedule.inputs || [],
    inputWaitMs: waitMs,
    createdAt: new Date().toISOString(),
  };
  writeAtomic(path.join(dir, 'run.json'), meta);
  return { ...runIO(run.id, { execPath }), meta };
}

/**
 * The --mcp-config of a run (rewritten before every start and continuation: the node binary of this process, nothing
 * the agent could have changed) and the env of the agent process. → { outbox, mcpConfig, env } | null (no run.json)
 */
export function runIO(runId, { execPath = process.execPath } = {}) {
  const meta = readMeta(runId);
  if (!meta) return null;
  const mcpConfig = path.join(ioDir(runId, true), 'mcp.json');
  const env = { ELECTRON_RUN_AS_NODE: '1', DOMEK_HOME: envVar('HOME') || homeDir(), DOMEK_IO_RUN: runId };
  if (envVar('INPUT_WAIT_MS')) env.DOMEK_INPUT_WAIT_MS = envVar('INPUT_WAIT_MS');
  // 173 e2: a run of the Inbox's automations (the Assistant's folder) gets the Assistant's domek-control --all – its
  // marker only in that server's env (never in the agent's), so its send_message / start_session only save drafts
  const assistant = isAssistantDir(meta.project);
  writeAtomic(mcpConfig, { mcpServers: { [IO_SERVER]: { type: 'stdio', command: execPath, args: [IO_SCRIPT, '--run', runId], env }, ...(assistant ? assistantMcpServers({ execPath }) : {}) } });
  try {
    privateDir(meta.outbox);
  } catch {}
  const childEnv = { ...envPair('OUTBOX', meta.outbox), ...envPair('RUN_ID', runId) };
  // request_input may wait longer than the default MCP tool call timeout
  if (!process.env.MCP_TOOL_TIMEOUT) childEnv.MCP_TOOL_TIMEOUT = String((meta.inputWaitMs || 600000) + 60_000);
  return { outbox: meta.outbox, mcpConfig, env: childEnv, ...(assistant ? { assistant: true } : {}) };
}

/**
 * The short note added to the prompt – only when the automation declares outputs or inputs (every run pays its
 * tokens; without declarations the tools still describe themselves).
 */
export function ioInstructions(projectDir, schedule, outbox, { mcp = true } = {}) {
  const outs = schedule.outputs || [];
  const ins = schedule.inputs || [];
  if (!outs.length && !ins.length) return '';
  const desc = (x) => `${x.name} (${x.type}${x.required ? ', required' : ', optional'}${x.options?.length ? `: ${x.options.join(' | ')}` : ''})${x.description ? ` – ${x.description}` : ''}`;
  const lines = ['', '', '---', 'domek.sh (the scheduler running this task) declared for this run:'];
  if (outs.length) lines.push('Outputs to deliver:', ...outs.map((o) => `- ${desc(o)}`));
  if (ins.length) {
    lines.push('Inputs:');
    for (const i of ins) {
      const pin = pinnedValue(projectDir, i);
      const given = !pin ? '' : mcp ? ' [given – see get_inputs]' : pin.value != null ? ` = ${JSON.stringify(pin.value.slice(0, 500))}` : ` = file ${pin.path}`;
      lines.push(`- ${desc(i)}${given}`);
    }
  }
  if (mcp) {
    lines.push(
      `Use the tools of the MCP server "${IO_SERVER}": submit_output(name, path | value) for each output (files inside the project or in ${outbox});`,
      'get_inputs() to read the inputs; request_input(name, question, type, options) when something must come from a human.',
      'If request_input answers "no answer yet", end your turn – the run will be resumed with the answer.',
    );
  } else {
    lines.push(
      `Save each file output as ${outbox}/<name>.<ext> (text outputs as <name>.txt, json as <name>.json).`,
      `If you need something from a human, write ${path.join(outbox, NEEDS_INPUT)} as {"requests": [{"name": …, "question": …, "type": "text|choice|file", "options": […]}]} and end your turn – the run will be resumed in this session with the answer ("Input <name>: …"; files as paths).`,
    );
  }
  return lines.join('\n');
}

// ---------- requests ----------
const reqFile = (runId, rid) => path.join(ioDir(runId), `req-${rid}.json`);
const ansFile = (runId, rid) => path.join(ioDir(runId), `ans-${rid}.json`);

export function createRequest(runId, { name = null, question, type = null, options = null, source = 'tool' }) {
  ioDir(runId, true);
  const meta = readMeta(runId) || {};
  const decl = name ? (meta.inputs || []).find((i) => i.name === name) : null;
  const t = ['text', 'choice', 'file'].includes(type) ? type : decl?.type || 'text';
  const opts = Array.isArray(options) && options.length ? options.map(String).slice(0, 20) : decl?.options || null;
  const req = {
    id: randomUUID(),
    runId,
    name: name && NAME_RE.test(name) ? name : null,
    question: String(question || decl?.description || (name ? `Provide input "${name}"` : 'Input needed')).slice(0, 2000),
    type: t === 'choice' && !opts?.length ? 'text' : t,
    options: t === 'choice' ? opts : null,
    source,
    at: new Date().toISOString(),
    state: 'open',
    delivered: false,
  };
  writeAtomic(reqFile(runId, req.id), req);
  return req;
}
export function readRequest(runId, rid) {
  if (!validRun(runId) || !REQ_ID_RE.test(String(rid))) return null;
  return readJson(reqFile(runId, rid));
}
function updateRequest(runId, rid, patch) {
  const r = readRequest(runId, rid);
  if (!r) return null;
  Object.assign(r, patch);
  writeAtomic(reqFile(runId, rid), r);
  return r;
}
export const readAnswer = (runId, rid) => (REQ_ID_RE.test(String(rid)) ? readJson(ansFile(runId, rid)) : null);

export function listRequests(runId) {
  let names = [];
  try {
    names = fs.readdirSync(ioDir(runId));
  } catch {
    return [];
  }
  return names
    .filter((n) => /^req-.*\.json$/.test(n))
    .map((n) => readJson(path.join(ioDir(runId), n)))
    .filter((r) => r && REQ_ID_RE.test(r.id || ''))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/** Requests the agent asked and never got an answer for (in its process). */
export const undelivered = (runId) => listRequests(runId).filter((r) => r.state !== 'cancelled' && !r.delivered);

/** Answer text for the agent: "Input <name>: …" (+ the saved files). */
export function answerText(req, ans) {
  const label = req.name ? `Input ${req.name}` : `Answer to "${req.question.slice(0, 200)}"`;
  const parts = [];
  if (ans.choice != null) parts.push(String(ans.choice));
  if (ans.text != null && ans.text !== '') parts.push(String(ans.text));
  for (const f of ans.files || []) parts.push(`file ${f}`);
  return `${label}: ${parts.join('; ') || '(empty)'}`;
}

/**
 * Waits for the human (request_input of the MCP server). → { answered: true, text } | { answered: false }
 * The request stays open after the wait: the answer then resumes the run (continuation).
 */
export async function waitForAnswer(runId, rid, { timeoutMs, pollMs = 300, isClosed = () => false } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const ans = readAnswer(runId, rid);
    const req = readRequest(runId, rid);
    if (ans && req) {
      updateRequest(runId, rid, { delivered: true, deliveredAt: new Date().toISOString() });
      return { answered: true, text: answerText(req, ans), answer: ans };
    }
    if (!req || req.state === 'cancelled') return { answered: false, cancelled: true };
    if (isClosed() || Date.now() >= end) {
      updateRequest(runId, rid, { waitedOut: true });
      return { answered: false };
    }
    await new Promise((ok) => setTimeout(ok, pollMs));
  }
}

/** Inputs for get_inputs: pinned ones and every answer from the Inbox (marked delivered). */
export function getInputs(runId) {
  const meta = readMeta(runId) || {};
  const given = [];
  for (const i of meta.inputs || []) {
    const pin = pinnedValue(meta.project || meta.cwd || '.', i);
    if (pin) given.push({ name: i.name, type: i.type, ...(pin.value != null ? { value: pin.value } : { file: pin.path }), source: 'pinned' });
  }
  for (const r of listRequests(runId)) {
    const ans = readAnswer(runId, r.id);
    if (!ans) continue;
    if (!r.delivered) updateRequest(runId, r.id, { delivered: true, deliveredAt: new Date().toISOString() });
    given.push({ name: r.name, question: r.question, ...(ans.choice != null ? { choice: ans.choice } : {}), ...(ans.text != null ? { value: ans.text } : {}), ...(ans.files?.length ? { files: ans.files } : {}), source: 'inbox' });
  }
  const missing = (meta.inputs || []).filter((i) => i.required && !given.some((g) => g.name === i.name)).map((i) => i.name);
  return { declared: meta.inputs || [], given, missing };
}

// ---------- outputs ----------
const outFile = (runId, name) => path.join(ioDir(runId), `out-${name}.json`);

/** The folders an output file may be in: the project (not its .domek/ data, except the outbox) or the outbox. */
export function allowedOutputPath(meta, p) {
  if (!meta || typeof p !== 'string' || !p) return { ok: false, error: 'no path' };
  const abs = path.resolve(meta.cwd || meta.project, p.replace(/^~(?=$|\/)/, process.env.HOME || '~'));
  let real;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    return { ok: false, error: `no such file: ${abs}` };
  }
  const project = realOr(meta.project);
  const outbox = realOr(meta.outbox);
  const data = realOr(projectDataPath(meta.project));
  const ok = inside(real, outbox) || (inside(real, project) && !inside(real, data));
  if (!ok) return { ok: false, error: `not allowed: ${abs} – outputs must be inside the project folder or in ${meta.outbox}` };
  let st;
  try {
    st = fs.statSync(real);
  } catch {
    return { ok: false, error: `no such file: ${abs}` };
  }
  if (!st.isFile()) return { ok: false, error: `not a file: ${abs}` };
  return { ok: true, path: real, size: st.size };
}

/** submit_output: { ok, text } – an undeclared name is a warning, not an error. */
export function submitOutput(runId, { name, path: p, value } = {}) {
  const meta = readMeta(runId);
  if (!meta) return { ok: false, text: 'this run is unknown to domek.sh' };
  if (typeof name !== 'string' || !NAME_RE.test(name)) return { ok: false, text: 'invalid name (allowed: a-z 0-9 _ -, up to 64 characters)' };
  const decl = (meta.outputs || []).find((o) => o.name === name);
  const warnings = [];
  if (!decl) warnings.push(`"${name}" is not a declared output (declared: ${(meta.outputs || []).map((o) => o.name).join(', ') || 'none'}) – saved anyway`);
  const out = { name, type: decl?.type || (p ? 'file' : 'text'), at: new Date().toISOString(), source: 'tool' };
  if (p != null && p !== '') {
    const a = allowedOutputPath(meta, String(p));
    if (!a.ok) return { ok: false, text: a.error };
    if (a.size === 0) warnings.push('the file is empty');
    out.path = a.path;
    out.size = a.size;
    if (decl && decl.type !== 'file') warnings.push(`"${name}" is declared as ${decl.type}, got a file`);
  } else if (value !== undefined && value !== null) {
    let v = typeof value === 'string' ? value : JSON.stringify(value);
    if (out.type === 'json') {
      try {
        JSON.parse(v);
      } catch {
        return { ok: false, text: `"${name}" is declared as json – value must be valid JSON` };
      }
    }
    if (decl?.type === 'file') warnings.push(`"${name}" is declared as a file – pass "path"`);
    if (v.length > MAX_VALUE) {
      v = v.slice(0, MAX_VALUE);
      warnings.push(`value cut to ${MAX_VALUE} characters`);
    }
    if (!v.trim()) warnings.push('the value is empty');
    out.value = v;
  } else return { ok: false, text: 'pass "path" (a file) or "value"' };
  if (warnings.length) out.warning = warnings.join('; ');
  writeAtomic(outFile(runId, name), out);
  return { ok: true, text: `Output "${name}" saved.${warnings.length ? ` Warning: ${warnings.join('; ')}` : ''}` };
}

export function listOutputs(runId) {
  let names = [];
  try {
    names = fs.readdirSync(ioDir(runId));
  } catch {
    return [];
  }
  return names
    .filter((n) => /^out-[a-z0-9_-]+\.json$/.test(n))
    .map((n) => readJson(path.join(ioDir(runId), n)))
    .filter((o) => o && NAME_RE.test(o.name || ''))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/** Files the agent left in the outbox become outputs named after the file (report.pdf → "report"). */
function collectOutbox(runId, meta) {
  let names = [];
  try {
    names = fs.readdirSync(meta.outbox);
  } catch {
    return;
  }
  const have = new Set(listOutputs(runId).map((o) => o.name));
  for (const f of names) {
    if (f === NEEDS_INPUT || f.startsWith('needs-input')) continue;
    const name = f.replace(/\.[^.]*$/, '').toLowerCase();
    if (!NAME_RE.test(name) || have.has(name)) continue;
    const p = path.join(meta.outbox, f);
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    if (!st.isFile()) continue; // no symlinks or folders
    const decl = (meta.outputs || []).find((o) => o.name === name);
    writeAtomic(outFile(runId, name), { name, type: decl?.type || 'file', path: p, size: st.size, at: new Date().toISOString(), source: 'outbox', ...(decl ? {} : { warning: `"${name}" is not a declared output` }) });
    have.add(name);
  }
}

/** Whether a declared output was delivered: a non-empty value, or a file that still exists and is not empty. */
export function outputDelivered(o) {
  if (!o) return false;
  if (o.path) {
    try {
      return fs.statSync(o.path).size > 0;
    } catch {
      return false;
    }
  }
  return typeof o.value === 'string' && o.value.trim() !== '';
}

/**
 * Hermes / any agent without MCP: $DOMEK_OUTBOX/needs-input.json → requests. Read once, then renamed to
 * needs-input.<ts>.done.json (skipped by collectOutbox and never read again), so the next round starts clean.
 */
function collectNeedsInput(runId, meta) {
  const file = path.join(meta.outbox, NEEDS_INPUT);
  let raw;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return;
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  try {
    fs.renameSync(file, path.join(meta.outbox, `needs-input.${Date.now()}.done.json`));
  } catch {}
  const all = Array.isArray(raw) ? raw : Array.isArray(raw?.requests) ? raw.requests : [raw];
  const list = all.filter((x) => x && typeof x === 'object' && (typeof x.question === 'string' || typeof x.name === 'string')).slice(0, 10);
  for (const x of list) createRequest(runId, { name: typeof x.name === 'string' ? x.name : null, question: x.question, type: x.type, options: x.options, source: 'outbox' });
}

/** Ends the open requests of a run (stopped, failed, deleted) – they leave the Inbox. */
export function cancelRequests(runId) {
  for (const r of listRequests(runId)) if (r.state === 'open' && !readAnswer(runId, r.id)) updateRequest(runId, r.id, { state: 'cancelled', cancelledAt: new Date().toISOString() });
}

/**
 * After the agent's process ended (runner finish, listRuns orphan path, timeout): idempotent.
 * - outbox files and needs-input.json are collected;
 * - requests the agent never got answered → status "waiting_input" (not an error);
 * - required outputs that are missing → run.missingOutputs (the verifier's verdict becomes a warning; without a
 *   verifier the run gets a "warning" verdict itself);
 * - a failed / stopped run cancels its open requests.
 */
export function settleIO(projectDir, run) {
  if (!run || !validRun(run.id) || run.kind === 'session') return run;
  const meta = readMeta(run.id);
  if (!meta) return run;
  try {
    collectOutbox(run.id, meta);
    collectNeedsInput(run.id, meta);
  } catch {}
  try {
    if (!fs.readdirSync(meta.outbox).length) fs.rmdirSync(meta.outbox); // most runs leave nothing there
  } catch {}
  const outs = listOutputs(run.id);
  run.outputs = outs.map((o) => ({ name: o.name, type: o.type, ...(o.path ? { path: o.path, size: o.size } : {}), ...(o.value != null ? { value: o.value.slice(0, 500) } : {}), at: o.at, ...(o.warning ? { warning: o.warning } : {}) }));
  if (run.status !== 'success') {
    if (run.status !== 'waiting_input' && run.status !== 'waiting_approval') cancelRequests(run.id); // it goes on later
    return run;
  }
  const waiting = undelivered(run.id);
  if (waiting.length) {
    run.status = 'waiting_input';
    run.waitingFor = waiting.map((r) => r.name || r.question.slice(0, 80));
    return run;
  }
  delete run.waitingFor;
  const missing = (meta.outputs || []).filter((o) => o.required && !outputDelivered(outs.find((x) => x.name === o.name))).map((o) => o.name);
  const marker = path.join(ioDir(run.id), MISSING);
  if (missing.length) writeAtomic(marker, missing);
  else fs.rmSync(marker, { force: true });
  if (missing.length) {
    run.missingOutputs = missing;
    if (run.verifyCfg?.enabled === false && !run.verify) run.verify = { state: 'done', status: 'warning', summary: missingText(missing), auto: true, checkedAt: new Date().toISOString() };
  } else delete run.missingOutputs;
  return run;
}
export const missingText = (names) => names.map((n) => `missing output: ${n}`).join('; ');

/** The verifier's verdict with the missing outputs folded in (done → warning, summary prefixed). */
export function foldMissing(run) {
  if (!run.missingOutputs?.length || run.verify?.state !== 'done') return run;
  const note = missingText(run.missingOutputs);
  if (!String(run.verify.summary || '').startsWith(note)) run.verify.summary = `${note}. ${run.verify.summary || ''}`.trim();
  if (run.verify.status === 'done') run.verify.status = 'warning';
  return run;
}

// ---------- answers (Inbox) ----------

/**
 * Saves the human's answer to a request. answer: { text } | { choice } | { filePath } (a file to copy into
 * <data>/inputs/<runId>/) | { files: [...] }. The first answer wins. → { ok, request } | { ok:false, error }
 */
export function saveAnswer(runId, rid, answer = {}) {
  if (!validRun(runId)) return { ok: false, error: 'invalid run id' };
  if (typeof rid !== 'string' || !REQ_ID_RE.test(rid)) return { ok: false, error: 'invalid request id' };
  const meta = readMeta(runId);
  const req = readRequest(runId, rid);
  if (!meta || !req || req.runId !== runId) return { ok: false, error: 'no such request' };
  if (req.state !== 'open' || readAnswer(runId, rid)) return { ok: false, error: 'this request was already answered' };
  const a = answer && typeof answer === 'object' ? answer : {};
  const ans = { at: new Date().toISOString() };
  if (req.type === 'choice') {
    if (typeof a.choice !== 'string' || !(req.options || []).includes(a.choice)) return { ok: false, error: `choose one of: ${(req.options || []).join(', ')}` };
    ans.choice = a.choice;
  }
  if (typeof a.text === 'string') ans.text = a.text.slice(0, MAX_VALUE);
  const files = [];
  const srcs = [a.filePath, ...(Array.isArray(a.files) ? a.files : [])].filter((x) => typeof x === 'string' && x);
  if (srcs.length) {
    const dir = privateDir(inputsDir(meta.project, runId));
    const realDir = fs.realpathSync.native(dir);
    for (const src of srcs.slice(0, 10)) {
      let st;
      try {
        st = fs.statSync(src);
      } catch {
        return { ok: false, error: `no such file: ${src}` };
      }
      if (!st.isFile()) return { ok: false, error: `not a file: ${src}` };
      if (st.size > MAX_FILE) return { ok: false, error: `file too large (max ${MAX_FILE / 1024 / 1024} MB)` };
      // already saved in this run's inputs folder (an upload from the user's device, src/uploads.js saveInto) → as is;
      // otherwise copied in with the same naming rules (cleanName, " (2)" on collisions)
      let real = null;
      try {
        real = fs.realpathSync.native(src);
      } catch {}
      files.push(real && path.dirname(real) === realDir ? real : copyInto(dir, src));
    }
    ans.files = files;
  }
  if (ans.choice == null && !ans.text?.trim() && !files.length) return { ok: false, error: req.type === 'file' ? 'attach a file' : 'empty answer' };
  try {
    fs.writeFileSync(ansFile(runId, rid), JSON.stringify(ans), { flag: 'wx', mode: 0o600 });
  } catch {
    return { ok: false, error: 'this request was already answered' };
  }
  updateRequest(runId, rid, { state: 'answered', answeredAt: ans.at });
  return { ok: true, request: readRequest(runId, rid), answer: ans };
}

/** One continuation per round: the first caller (API, owner's tick, runner) wins. */
export function claimResume(runId, round) {
  try {
    fs.writeFileSync(path.join(ioDir(runId, true), `resume-${round}.claim`), String(process.pid), { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Marks answered, undelivered requests as delivered and returns the message for the resumed agent. */
export function takeAnswers(runId) {
  const lines = [];
  for (const r of undelivered(runId)) {
    const ans = readAnswer(runId, r.id);
    if (!ans) continue;
    updateRequest(runId, r.id, { delivered: true, deliveredAt: new Date().toISOString() });
    lines.push(answerText(r, ans));
  }
  return lines;
}

export const savePrompt = (runId, text) => fs.writeFileSync(path.join(ioDir(runId, true), 'prompt.txt'), text, { mode: 0o600 });
export function readPrompt(runId) {
  try {
    return fs.readFileSync(path.join(ioDir(runId), 'prompt.txt'), 'utf8');
  } catch {
    return null;
  }
}

/** Seen outputs (Inbox): markSeen(runId, name) – name omitted = every output of the run. */
export function markSeen(runId, name = null) {
  if (!validRun(runId) || !readMeta(runId)) return { ok: false, error: 'unknown run' };
  if (name != null && (typeof name !== 'string' || !NAME_RE.test(name))) return { ok: false, error: 'invalid output name' };
  const file = path.join(ioDir(runId), 'seen.json');
  const seen = readJson(file) || {};
  const at = new Date().toISOString();
  for (const o of listOutputs(runId)) if (name == null || o.name === name) seen[o.name] = at;
  if (name != null && !seen[name]) return { ok: false, error: 'no such output' };
  writeAtomic(file, seen);
  return { ok: true };
}

/** "Dismiss" on a missing output in the Inbox (028 e2): seen.json key "missing:<name>" – the run keeps its warning. */
export function dismissMissing(runId, name) {
  if (!validRun(runId) || !readMeta(runId)) return { ok: false, error: 'unknown run' };
  if (typeof name !== 'string' || !NAME_RE.test(name)) return { ok: false, error: 'invalid output name' };
  const file = path.join(ioDir(runId), 'seen.json');
  const seen = readJson(file) || {};
  seen[`missing:${name}`] = new Date().toISOString();
  writeAtomic(file, seen);
  return { ok: true };
}

/**
 * The run window's "Outputs" / "Inputs" (028 e2): declared outputs with what was delivered, extra outputs, and every
 * input request with its answer (file names only). null = the run has no io state (a session, an old run).
 */
export function runIOInfo(runId) {
  const meta = readMeta(runId);
  if (!meta) return null;
  const outs = listOutputs(runId);
  const view = (o) => (o ? { type: o.type, at: o.at, ...(o.path ? { file: path.basename(o.path), size: o.size } : { value: String(o.value ?? '').slice(0, 2000) }), warning: o.warning || null, delivered: outputDelivered(o) } : null);
  const declared = (meta.outputs || []).map((d) => ({ name: d.name, type: d.type, required: d.required !== false, description: d.description || '', output: view(outs.find((o) => o.name === d.name)) }));
  const extra = outs.filter((o) => !declared.some((d) => d.name === o.name)).map((o) => ({ name: o.name, type: o.type, required: false, description: '', output: view(o), extra: true }));
  const requests = listRequests(runId).map((r) => {
    const a = readAnswer(runId, r.id);
    return { id: r.id, name: r.name, question: r.question, type: r.type, options: r.options || null, state: a ? 'answered' : r.state, at: r.at, answer: a ? { at: a.at, text: a.text ?? null, choice: a.choice ?? null, files: (a.files || []).map((f) => path.basename(f)) } : null };
  });
  return { outputs: [...declared, ...extra], inputs: (meta.inputs || []).map((i) => ({ name: i.name, type: i.type, required: i.required !== false, description: i.description || '' })), requests };
}

/** An output's file for preview/download – only from the allowed folders, re-checked now. → { ok, path, size } */
export function outputFile(runId, name) {
  if (!validRun(runId)) return { ok: false, error: 'invalid run id' };
  if (typeof name !== 'string' || !NAME_RE.test(name)) return { ok: false, error: 'invalid output name' };
  const meta = readMeta(runId);
  const o = meta && readJson(outFile(runId, name));
  if (!o || !o.path) return { ok: false, error: 'no such output file' };
  const a = allowedOutputPath(meta, o.path);
  return a.ok ? { ok: true, path: a.path, size: a.size, name: path.basename(a.path) } : { ok: false, error: a.error };
}

export function removeIO(runId) {
  if (!validRun(runId)) return;
  try {
    fs.rmSync(ioDir(runId), { recursive: true, force: true });
  } catch {}
}

/** Outputs / missing outputs older than this leave the Inbox (the run's history keeps them). */
export const INBOX_DAYS = 14;

const runJson = (project, runId) => readJson(path.join(projectDataPath(project), 'runs', `${runId}.json`));

/**
 * Inbox entries of every registered project (newest first):
 *  input           an open request (question, type, options)
 *  missing_output  a finished run without a required output
 *  output          an output not looked at yet (markSeen)
 * Approvals of chats (016) are listed by the chat API, not here.
 */
export function inboxItems({ projects = listProjects() } = {}) {
  const known = new Set(projects.map((p) => canon(p)));
  let ids = [];
  try {
    ids = fs.readdirSync(path.join(homeDir(), 'io'));
  } catch {
    return [];
  }
  const items = [];
  const cutoff = Date.now() - INBOX_DAYS * 24 * 3600e3;
  for (const runId of ids) {
    if (!validRun(runId)) continue;
    // every Claude run has an io folder – only the ones with a request or an output can give an Inbox entry
    let files = [];
    try {
      files = fs.readdirSync(path.join(homeDir(), 'io', runId));
    } catch {
      continue;
    }
    // …or a missing required output (missing.json – a run that delivered nothing has no out- file)
    if (!files.some((f) => f.startsWith('req-') || f.startsWith('out-') || f === MISSING)) continue;
    const meta = readMeta(runId);
    if (!meta || !known.has(meta.project)) continue;
    const run = runJson(meta.project, runId);
    if (!run) continue;
    // the row fields of the 021 Inbox (appdata.inboxView): key · dir · project · source · what · since
    const base = { dir: meta.project, project: path.basename(meta.project), source: { kind: 'run', runId, title: meta.name, scheduleId: meta.scheduleId, agent: meta.agent || 'claude' }, scheduleId: meta.scheduleId, automation: meta.name, runId, runStatus: run.status };
    for (const r of listRequests(runId)) {
      if (r.state !== 'open' || readAnswer(runId, r.id)) continue;
      items.push({ ...base, type: 'input', key: `input:${runId}:${r.id}`, id: r.id, requestId: r.id, name: r.name, what: r.question, question: r.question, inputType: r.type, options: r.options || null, since: r.at });
    }
    // outputs and missing outputs of recent runs only (open requests stay until answered or cancelled)
    if (Date.parse(run.finishedAt || run.startedAt || 0) < cutoff) continue;
    const seen = readJson(path.join(ioDir(runId), 'seen.json')) || {};
    if (run.status !== 'running' && run.status !== 'waiting_input' && run.status !== 'waiting_approval' && run.missingOutputs?.length) {
      for (const n of run.missingOutputs) if (!seen[`missing:${n}`]) items.push({ ...base, type: 'missing_output', key: `missing_output:${runId}:${n}`, id: `${runId}:${n}`, name: n, what: `missing output: ${n}`, question: `missing output: ${n}`, since: run.finishedAt || run.startedAt });
    }
    for (const o of listOutputs(runId)) {
      if (seen[o.name]) continue;
      items.push({ ...base, type: 'output', key: `output:${runId}:${o.name}`, id: `${runId}:${o.name}`, name: o.name, what: o.name, outputType: o.type, ...(o.path ? { file: path.basename(o.path), size: o.size } : { value: String(o.value || '').slice(0, 500) }), warning: o.warning || null, since: o.at });
    }
  }
  return items.sort((a, b) => String(b.since).localeCompare(String(a.since)));
}
