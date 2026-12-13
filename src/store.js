// Run history and scheduler state: <project>/.domek/
//   runs/<runId>.json   – run metadata
//   runs/<runId>.jsonl  – raw `claude -p --output-format stream-json` stream
//   runs/<runId>.err    – stderr
//   state.json          – last fired times, heartbeat
//   lock                – which process runs the schedule
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { homeDir, privateDir, awaitingApproval } from './registry.js';
import { recordLaunch, forgetLaunch, trustRun, trustContext } from './runmeta.js';
import { projectDataPath, projectOutboxPath, migrateProject, busyLegacyLock, dataInProject, ensureExternalProjectDir } from './migrate.js';
import { settleOrphanSession, finalizeRecap } from './session.js';
import { settleChat } from './chat.js';
import { budgetHint } from './hermes-config.js';
import { settleIO, foldMissing, removeIO } from './io.js';
import { similarNotes } from './autostate.js';
import { guardAfter } from './guard-files.js';
import { claudeTokens } from './usage.js';

/** Cost of a continued run (src/runner.js continueRun) = earlier legs + this one. */
export function addEarlierCost(run) {
  if (run.costBefore != null) {
    run.costUsd = run.costUsd != null ? run.costBefore + run.costUsd : run.costBefore;
    delete run.costBefore;
  }
  return run;
}

/** Path of the project's data folder – no side effects (reads must not recreate a deleted project). */
/** (.domek/, or the old .zenobot/ / .cc-scheduler/ while the project is not migrated yet – src/migrate.js) */
export const dataPath = (projectDir) => projectDataPath(projectDir);

/** Creates the data folder (0700) – only for writes. Throws if the project folder itself is gone. */
export function dataDir(projectDir) {
  if (!fs.existsSync(projectDir)) throw new Error(`project folder does not exist: ${projectDir}`);
  migrateProject(projectDir);
  const d = dataPath(projectDir);
  const inProject = dataInProject(projectDir);
  const fresh = !fs.existsSync(d);
  if (!inProject) ensureExternalProjectDir(projectDir); // ~/.domek/projects/<slug>-<hash>/
  privateDir(path.join(d, 'runs'));
  privateDir(d);
  if (fresh && inProject) fs.writeFileSync(path.join(d, '.gitignore'), '*\n');
  return d;
}

/** Run ids name files in runs/ – anything else (slashes, "..") is rejected, never turned into a path. */
export const RUN_ID_RE = /^[\w-][\w.-]*$/;
export const validRunId = (id) => typeof id === 'string' && RUN_ID_RE.test(id);

export const runsDir = (projectDir) => path.join(dataPath(projectDir), 'runs');
export const runFile = (projectDir, runId, ext) => path.join(runsDir(projectDir), `${runId}.${ext}`);

/**
 * 069 H: "Stop" by the user leaves a marker next to the run (<runId>.stop) before the process is signalled – whichever
 * process closes the run (the runner that started it, or listRuns for an orphan) marks it "stopped", not an error.
 */
export function markStopRequested(projectDir, runId) {
  try {
    fs.writeFileSync(runFile(projectDir, runId, 'stop'), JSON.stringify({ at: new Date().toISOString(), by: 'user' }));
    return true;
  } catch {
    return false;
  }
}

/** Reads and removes the stop marker of a run. → { at, by } | null */
export function takeStopMark(projectDir, runId) {
  const p = runFile(projectDir, runId, 'stop');
  let mark = null;
  try {
    mark = JSON.parse(fs.readFileSync(p, 'utf8')) || { by: 'user' };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    mark = { by: 'user' };
  }
  try {
    fs.unlinkSync(p);
  } catch {}
  return mark;
}

/** A run that ended without finishing its job (no success) after the user's Stop → status "stopped". */
export function applyStopMark(run, mark) {
  if (!mark || run.status === 'success' || run.timedOut) return run;
  run.status = 'stopped';
  run.stoppedBy = mark.by || 'user';
  run.stoppedAt = mark.at || new Date().toISOString();
  run.error = 'stopped by you';
  return run;
}

function writeJsonAtomic(p, obj) {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, p);
}

export function readJson(p, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Writes an entry. launch:true – the code that CREATES the entry (chatStart, startSession, startRun, review, …) – also
 * writes the trusted copy of its launch fields to ~/.domek/runmeta (src/runmeta.js, 075), from the values in memory.
 * Every other write leaves that copy alone (a missing file is no proof of a new entry: it may have been deleted).
 */
export function saveRun(projectDir, run, { launch = false } = {}) {
  if (!validRunId(run.id)) throw new Error(`invalid run id "${run.id}"`);
  dataDir(projectDir);
  const file = runFile(projectDir, run.id, 'json');
  if (launch) recordLaunch(projectDir, run);
  // a name given by hand (030, names.js: nameRev grows with every rename) is never undone by a writer that held an
  // older copy of the entry across a wait (a task run, its verification): the newer name on disk is kept
  const disk = readJson(file);
  if (disk && (disk.nameRev || 0) > (run.nameRev || 0)) {
    for (const k of ['name', 'nameLocked', 'autoName', 'nameRev']) {
      if (disk[k] === undefined) delete run[k];
      else run[k] = disk[k];
    }
  }
  writeJsonAtomic(runFile(projectDir, run.id, 'json'), run);
  // global copy of the metadata (~/.domek/history) – one place to read the history of all projects
  try {
    const dir = privateDir(path.join(homeDir(), 'history'));
    writeJsonAtomic(path.join(dir, `${run.id}.json`), { ...run, project: projectDir });
  } catch {}
}

/** All runs of all projects from the global copy, newest first. */
export function listGlobalRuns() {
  const dir = path.join(homeDir(), 'history');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  return files
    .map((f) => readRunCached(path.join(dir, f)))
    .filter(Boolean)
    .sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const psEnv = () => ({ ...process.env, LC_ALL: 'C', LANG: 'C' });

/** Start time of a process (ms) via `ps -o lstart=` (macOS + Linux). null = no such process, undefined = unknown. */
export function processStart(pid) {
  if (!pid) return null;
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: psEnv(), timeout: 3000 });
  if (r.error) return undefined;
  const out = (r.stdout || '').trim();
  // a ps that rejects the options (e.g. BusyBox) must not make live processes look dead
  if (r.status !== 0 || !out) return isAlive(pid) ? undefined : null;
  const t = Date.parse(out);
  return Number.isNaN(t) ? undefined : t;
}

/** Command line of a process, null when it doesn't exist, undefined when `ps` is unavailable. */
export function processCommand(pid) {
  if (!pid) return null;
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', env: psEnv(), timeout: 3000 });
  if (r.error) return undefined;
  const out = (r.stdout || '').trim();
  if (r.status === 0 && out) return out;
  return isAlive(pid) ? undefined : null;
}

/**
 * Whether pid is still the process started at startedAt (ISO), not a different one that reused the pid.
 * true / false, or null when it can't be told (ps unavailable or unparseable).
 */
export function sameProcess(pid, startedAt) {
  if (!isAlive(pid)) return false;
  const start = processStart(pid);
  if (start === null) return false;
  const began = Date.parse(startedAt);
  if (start === undefined || Number.isNaN(began)) return null;
  // lstart has 1 s resolution; the run record is written just before spawn
  return start >= began - 5000 && start <= began + 60000;
}

// identity checks are cached – listRuns() is called every second by the UI
const aliveCache = new Map();
/** Whether the run's process is alive (and is really that process). Unknown identity counts as alive. */
export function runProcessAlive(pid, startedAt) {
  if (!isAlive(pid)) return false;
  const key = `${pid}:${startedAt}`;
  const c = aliveCache.get(key);
  if (c && Date.now() - c.at < 60 * 1000) return c.alive;
  const alive = sameProcess(pid, startedAt) !== false;
  aliveCache.set(key, { at: Date.now(), alive });
  return alive;
}

/** Parses the stream-json stream; returns { events, result }. */
export function readStream(projectDir, runId) {
  let text = '';
  if (!validRunId(runId)) return { events: [], result: null };
  try {
    text = fs.readFileSync(runFile(projectDir, runId, 'jsonl'), 'utf8');
  } catch {
    return { events: [], result: null };
  }
  const events = [];
  let result = null;
  let textEv = null; // Hermes streams text in deltas – consecutive ones become one assistant message
  let lastText = null; // the latest text block of the current turn (Hermes)
  const agy = { steps: new Map(), lastText: null }; // Antigravity: text of each agent_response step (by step_index)
  const cx = codexState(); // Codex: the thread id, the turn's last answer, usage, errors and declined commands
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    if (typeof ev.event === 'string' && ev.type === undefined) {
      // Google Antigravity `agy -p … --output-format stream-json` (src/runner.js) → the Claude shape
      textEv = null;
      for (const e of fromAntigravity(ev, agy, events)) {
        events.push(e);
        if (e.type === 'result') result = e;
      }
      continue;
    }
    if (typeof ev.type === 'string' && (CODEX_TYPE.test(ev.type) || (cx.seen && ev.type === 'error' && !('subtype' in ev)))) {
      // OpenAI Codex `codex exec --json` (src/runner.js codexArgs) → the Claude shape
      textEv = null;
      for (const e of fromCodex(ev, cx)) {
        events.push(e);
        if (e.type === 'result') result = e;
      }
      continue;
    }
    if (ev.type === 'text') {
      if (textEv) textEv.message.content[0].text += String(ev.text ?? '');
      else events.push((lastText = textEv = { type: 'assistant', message: { content: [{ type: 'text', text: String(ev.text ?? '') }] } }));
      continue;
    }
    textEv = null;
    // a continued run (src/runner.js continueRun): the earlier leg's result is not this leg's
    if (ev.type === 'user' && ev.zenobotContinue) {
      result = null;
      agy.steps.clear();
      agy.lastText = null;
      Object.assign(cx, codexState(), { seen: cx.seen, threadId: cx.threadId });
    }
    ev = fromHermes(ev);
    if (ev.type === 'user' && ev.ccsPrompt) lastText = null;
    // (108: Hermes' stream format – readStream tags the events of each agent's own output)
    if (ev.agent === 'hermes' && ev.type === 'result' && ev.result.trim()) {
      // Hermes' deltas lose line breaks ("…summary- next item"); its result text is the answer as written
      if (!lastText) events.push({ type: 'assistant', message: { content: [{ type: 'text', text: ev.result }] } });
      else {
        const fixed = alignedTail(ev.result, lastText.message.content[0].text);
        if (fixed != null) lastText.message.content[0].text = fixed;
      }
      lastText = null;
    }
    events.push(ev);
    if (ev.type === 'result') result = ev;
  }
  return { events, result };
}

/**
 * The end of `full` that holds the same text as `part` once whitespace is ignored (Hermes' result text vs the
 * deltas of its last text block) – null when `full` doesn't end with it.
 */
function alignedTail(full, part) {
  const strip = (s) => s.replace(/\s+/g, '');
  const p = strip(part);
  if (!p || !strip(full).endsWith(p)) return null;
  let k = p.length;
  let i = full.length;
  while (k > 0 && i > 0) {
    i--;
    if (!/\s/.test(full[i])) k--;
  }
  return full.slice(i);
}

/**
 * Hermes' tool output is a string holding JSON ({"output": …, "exit_code": …, "error": …} for terminal,
 * {"content": …} for read_file, {"status":"error","error":…} for a blocked call) → readable text + whether it failed.
 */
function hermesToolOutput(ev) {
  const raw = ev.output;
  let failed = !!ev.is_error;
  let o = raw && typeof raw === 'object' ? raw : null;
  if (typeof raw === 'string' && /^\s*\{/.test(raw)) {
    try {
      o = JSON.parse(raw);
    } catch {}
  }
  if (!o || Array.isArray(o)) return { text: typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''), failed };
  const msg = typeof o.error === 'string' && o.error ? o.error : null;
  if (msg || o.status === 'error' || o.success === false) failed = true;
  const exit = typeof o.exit_code === 'number' && o.exit_code !== 0 ? o.exit_code : null;
  if (exit != null) failed = true;
  const body = [o.output, o.content, o.result, o.stdout].find((x) => typeof x === 'string');
  let text = body ?? (typeof raw === 'string' ? raw : JSON.stringify(raw));
  if (failed) text = msg || (exit != null ? `exit code ${exit}${body?.trim() ? `: ${body.trim()}` : ''}` : text);
  return { text, failed };
}

/**
 * Hermes Agent `--format stream-json` events → the Claude Code stream-json shape the rest of the app reads
 * (transcript, verifier, applyResult). Claude events pass through unchanged (Claude never emits top-level
 * "tool_use"/"tool_result", and its "result" has a "subtype", never an "exit_code").
 */
function fromHermes(ev) {
  // tool_call_id (when Hermes gives one) pairs a result with its call – chat.js chatEntries
  const id = typeof ev.tool_call_id === 'string' && ev.tool_call_id ? ev.tool_call_id : null;
  if (ev.type === 'tool_use') return { type: 'assistant', message: { content: [{ type: 'tool_use', name: ev.name, input: ev.input || {}, ...(id ? { id } : {}) }] } };
  if (ev.type === 'tool_result') {
    const { text, failed } = hermesToolOutput(ev);
    return { type: 'user', message: { content: [{ type: 'tool_result', name: ev.name, content: text, is_error: failed, ...(id ? { tool_use_id: id } : {}) }] } };
  }
  if (ev.type === 'result' && 'exit_code' in ev && !('subtype' in ev)) {
    const ok = ev.exit_code === 0 && !ev.error;
    return {
      type: 'result',
      subtype: ok ? 'success' : 'error',
      is_error: !ok,
      result: typeof ev.text === 'string' ? ev.text : '',
      error: ev.error || (ok ? null : `hermes exit code ${ev.exit_code}`),
      duration_ms: ev.duration_ms ?? null,
      session_id: ev.session_id || null,
      usage: ev.tokens || null,
      agent: 'hermes',
    };
  }
  return ev;
}

/** Antigravity's final statuses that mean "stopped", not "failed" (docs: cli/headless – status values). */
const AGY_STOPPED = new Set(['CANCELED', 'INTERRUPTED']);

/**
 * Google Antigravity `--output-format stream-json` (NDJSON, https://antigravity.google/docs/cli/headless/) → events in
 * the Claude Code stream-json shape (an array – a finished tool step gives its call and its result):
 *  {event:"init", conversation_id, init:{cwd, tools, permission_mode, model?}}         → system/init (session_id)
 *  {event:"step_update", step_update:{conversation_id, step_index, state, step_type, text_delta?, tool_name?,
 *     tool_info?:{name, parameters, output, error?:{type, message}}, usage?}}           → text / tool_use + tool_result
 *  {event:"result", result:{conversation_id, status, response, error?, duration_seconds, num_turns, usage}} → result
 * Text comes as deltas of an agent_response step; whether a DONE update repeats the whole text is not documented,
 * so a delta that starts with the text so far replaces it. The result's "response" is the answer as written.
 */
function fromAntigravity(ev, st, events) {
  if (ev.event === 'init') {
    const i = ev.init && typeof ev.init === 'object' ? ev.init : {};
    return [{ type: 'system', subtype: 'init', agent: 'antigravity', session_id: ev.conversation_id || null, cwd: i.cwd || null, model: i.model || null, permissionMode: i.permission_mode || null }];
  }
  if (ev.event === 'step_update') {
    const s = ev.step_update && typeof ev.step_update === 'object' ? ev.step_update : {};
    const type = String(s.step_type || '').toLowerCase();
    if (type === 'agent_response' && typeof s.text_delta === 'string' && s.text_delta) {
      const key = s.step_index ?? 'x';
      let te = st.steps.get(key);
      if (!te) {
        te = { type: 'assistant', message: { content: [{ type: 'text', text: s.text_delta }] } };
        st.steps.set(key, te);
        st.lastText = te;
        return [te];
      }
      const c = te.message.content[0];
      c.text = c.text && s.text_delta.startsWith(c.text) ? s.text_delta : c.text + s.text_delta;
      return [];
    }
    if (type === 'tool' && String(s.state || '').toUpperCase() === 'DONE') {
      const info = s.tool_info && typeof s.tool_info === 'object' ? s.tool_info : {};
      const name = info.name || s.tool_name || 'tool';
      const id = `agy-${s.step_index ?? events.length}`;
      const err = info.error && typeof info.error === 'object' ? info.error.message || info.error.type || 'error' : typeof info.error === 'string' ? info.error : null;
      const out = typeof info.output === 'string' ? info.output : info.output == null ? '' : JSON.stringify(info.output);
      return [
        { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: info.parameters && typeof info.parameters === 'object' ? info.parameters : {} }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, name, content: err ? `${err}${out ? `\n${out}` : ''}` : out, is_error: !!err }] } },
      ];
    }
    return [];
  }
  if (ev.event === 'result') {
    const r = ev.result && typeof ev.result === 'object' ? ev.result : {};
    const status = String(r.status || '').toUpperCase();
    const ok = status === 'SUCCESS' && !r.error;
    const response = typeof r.response === 'string' ? r.response : '';
    const out = [];
    if (response.trim()) {
      const last = st.lastText?.message.content[0];
      if (!last) out.push({ type: 'assistant', message: { content: [{ type: 'text', text: response }] } });
      // the answer as written – unless it is the whole turn (earlier text blocks + this one): then keep the blocks
      else if (!response.trim().endsWith(last.text.trim())) last.text = response;
    }
    st.steps.clear();
    st.lastText = null;
    out.push({
      type: 'result',
      subtype: ok ? 'success' : 'error',
      is_error: !ok,
      result: response,
      error: r.error ? String(r.error) : ok ? null : `antigravity status ${status || 'unknown'}`,
      stopped: AGY_STOPPED.has(status),
      agentStatus: status || null,
      duration_ms: typeof r.duration_seconds === 'number' ? Math.round(r.duration_seconds * 1000) : null,
      num_turns: r.num_turns ?? null,
      session_id: r.conversation_id || null,
      usage: r.usage && typeof r.usage === 'object' ? r.usage : null,
      agent: 'antigravity',
    });
    return out;
  }
  return [];
}

/** `codex exec --json` event types (thread.started, turn.completed, item.completed …). */
const CODEX_TYPE = /^(thread|turn|item)\.[a-z_.]+$/;
const codexState = () => ({ seen: false, threadId: null, lastText: null, usage: null, errors: [], denials: [] });
const cxText = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

/**
 * Codex's usage of a turn → { input, output, cacheRead } (src/usage.js normalizeTokens reads it as is). input_tokens
 * already holds the cached ones (cached_input_tokens is a part of it – docs example: 24763 input, 24448 cached);
 * reasoning_output_tokens is not added to output (not confirmed whether it is a part of output_tokens or extra).
 */
export function codexTokens(u) {
  if (!u || typeof u !== 'object') return null;
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const t = { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: Math.min(n(u.cached_input_tokens), n(u.input_tokens)) };
  return t.input || t.output ? t : null;
}

/** One finished Codex item → Claude-shaped events (a tool call: its tool_use and its tool_result). */
function codexItem(it, st, n) {
  const id = `cx-${typeof it.id === 'string' && it.id ? it.id : n}`;
  const tool = (name, input, content, isError) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, name, content, is_error: !!isError }] } },
  ];
  const status = String(it.status || '');
  switch (it.type) {
    case 'agent_message': {
      if (typeof it.text !== 'string' || !it.text) return [];
      const ev = { type: 'assistant', message: { content: [{ type: 'text', text: it.text }] } };
      st.lastText = ev;
      return [ev];
    }
    case 'command_execution': {
      const out = cxText(it.aggregated_output);
      if (status === 'declined') st.denials.push({ tool_name: 'shell' });
      const failed = status === 'failed' || status === 'declined' || (typeof it.exit_code === 'number' && it.exit_code !== 0);
      const why = status === 'declined' ? 'declined (not allowed by the sandbox / approval policy)' : typeof it.exit_code === 'number' && it.exit_code !== 0 ? `exit code ${it.exit_code}` : '';
      return tool('shell', { command: cxText(it.command) }, why ? `${why}${out.trim() ? `\n${out}` : ''}` : out, failed);
    }
    case 'file_change': {
      const changes = Array.isArray(it.changes) ? it.changes.filter((c) => c && typeof c === 'object') : [];
      const lines = changes.map((c) => `${c.kind || 'update'} ${c.path || '?'}`).join('\n');
      return tool('apply_patch', { changes: changes.map((c) => ({ path: cxText(c.path), kind: cxText(c.kind) })) }, status === 'failed' ? `failed\n${lines}` : lines, status === 'failed');
    }
    case 'mcp_tool_call': {
      const err = it.error && typeof it.error === 'object' ? cxText(it.error.message) || 'error' : null;
      const content = Array.isArray(it.result?.content) ? it.result.content.map((c) => (c && c.type === 'text' ? cxText(c.text) : cxText(c))).join('\n') : cxText(it.result?.structured_content ?? '');
      return tool(`mcp__${cxText(it.server) || 'server'}__${cxText(it.tool) || 'tool'}`, it.arguments && typeof it.arguments === 'object' ? it.arguments : {}, err || content, !!err || status === 'failed');
    }
    case 'web_search':
      return tool('web_search', { query: cxText(it.query) }, Array.isArray(it.results) ? `${it.results.length} results` : '', false);
    case 'todo_list': {
      const items = Array.isArray(it.items) ? it.items : [];
      return tool('update_plan', { items: items.map((x) => ({ text: cxText(x?.text), completed: x?.completed === true })) }, items.map((x) => `${x?.completed ? '[x]' : '[ ]'} ${cxText(x?.text)}`).join('\n'), false);
    }
    case 'collab_tool_call':
      return tool(cxText(it.tool) || 'collab', { prompt: cxText(it.prompt), receivers: Array.isArray(it.receiver_thread_ids) ? it.receiver_thread_ids.map(cxText) : [] }, status, status === 'failed');
    case 'error':
      if (typeof it.message === 'string' && it.message && it.severity !== 'warning') st.errors.push(it.message);
      return [];
    default:
      return []; // reasoning, tool_call, hook_prompt, sub_agent_activity … – not shown
  }
}

/**
 * OpenAI Codex `codex exec --json` (JSONL, discriminator "type" with a dot – src/runner.js codexArgs) → the Claude
 * stream-json shape. Only finished items count (item.completed); a result event is made at turn.completed /
 * turn.failed (never at the end of the file – the stream may still be written): the turn's last agent_message as the
 * answer, the thread id as the session id, the usage as tokens; declined commands as permission denials.
 */
function fromCodex(ev, st) {
  st.seen = true;
  if (ev.type === 'thread.started') {
    if (typeof ev.thread_id === 'string' && ev.thread_id) st.threadId = ev.thread_id;
    return [{ type: 'system', subtype: 'init', agent: 'codex', session_id: st.threadId }];
  }
  if (ev.type === 'item.completed' && ev.item && typeof ev.item === 'object') return codexItem(ev.item, st, st.n = (st.n || 0) + 1);
  if (ev.type === 'error') {
    // may be a passing notice (a retried stream) – the turn's end decides the status
    // kept as a system event (not shown in the transcript) – store.finishCodex uses it when no turn ended
    if (typeof ev.message === 'string' && ev.message) {
      st.errors.push(ev.message);
      return [{ type: 'system', subtype: 'agent_error', agent: 'codex', message: ev.message }];
    }
    return [];
  }
  if (ev.type === 'turn.completed' || ev.type === 'turn.failed') {
    const ok = ev.type === 'turn.completed';
    const u = codexTokens(ev.usage);
    if (u) st.usage = u; // (one turn per exec; whether it is the turn's or the thread's total on resume: not confirmed)
    const answer = st.lastText?.message.content[0].text || '';
    const msg = ok ? null : cxText(ev.error?.message) || st.errors.at(-1) || 'turn failed';
    const out = {
      type: 'result',
      subtype: ok ? 'success' : 'error',
      is_error: !ok,
      result: answer,
      error: msg,
      session_id: st.threadId,
      usage: st.usage,
      permission_denials: [...st.denials],
      agent: 'codex',
    };
    st.lastText = null;
    return [out];
  }
  return [];
}

/** Fills run metadata from the "result" event. */
export function applyResult(run, result, exitCode) {
  run.finishedAt = run.finishedAt || new Date().toISOString();
  if (exitCode !== undefined) run.exitCode = exitCode;
  if (result) {
    run.result = typeof result.result === 'string' ? result.result : null;
    run.costUsd = result.total_cost_usd ?? null;
    run.numTurns = result.num_turns ?? null;
    run.durationMs = result.duration_ms ?? null;
    run.permissionDenials = (result.permission_denials || []).map((d) => d.tool_name || JSON.stringify(d));
    run.status = result.is_error || result.subtype !== 'success' ? 'error' : 'success';
    const other = !!result.agent && result.agent !== 'claude'; // readStream tags the events of the other agents' streams
    if (run.status === 'error' && !run.error) run.error = (other && result.error) || result.subtype || result.api_error_status || 'error';
    // Antigravity: canceled / interrupted (e.g. SIGINT) – stopped, not failed
    if (result.stopped && run.status === 'error') run.status = 'interrupted';
    // Hermes / Antigravity name their own session – known only from the stream
    if (!run.sessionId && result.session_id) run.sessionId = result.session_id;
    if (other && result.usage) run.tokens = result.usage;
    else if (!other && result.usage) {
      const tk = claudeTokens(result.usage); // 184: { input (cache included), output, cacheRead } for src/usage.js
      if (tk) run.tokens = tk;
    }
    // a call deferred by the run's hook (src/run-settings.js) – the run waits for the user's approval (not a
    // failure, not verified yet); its card reads the call from ~/.domek, this is only its summary
    delete run.deferred;
    if (result.stop_reason === 'tool_deferred' && result.deferred_tool_use && typeof result.deferred_tool_use === 'object') {
      const d = result.deferred_tool_use;
      run.status = 'waiting_approval';
      delete run.error;
      run.deferred = { id: typeof d.id === 'string' ? d.id.slice(0, 120) : null, name: String(d.name || 'tool').slice(0, 200), input: String(JSON.stringify(d.input ?? {})).slice(0, 2000), at: run.finishedAt };
    } else if (result.stop_reason === 'tool_deferred_unavailable') {
      run.status = 'error';
      run.error = `the approved action could not run: ${String(result.deferred_tool_use?.name || 'its tool')} is not available any more`;
    }
  } else {
    run.status = 'error';
    if (!run.error) {
      let err = '';
      try {
        err = fs.readFileSync(run._errPath, 'utf8').trim();
      } catch {}
      run.error = err.split('\n').slice(-3).join(' ') || `process exited without a result (code ${run.exitCode ?? '?'})`;
    }
  }
  delete run._errPath;
  return run;
}

/**
 * Hermes extras after a run: cost from its usage report (`--usage-file`, <runId>.usage – no ".json" suffix, so it is
 * never listed as a run) and the session id from the init event when the run stopped before its result.
 */
export function finishHermes(projectDir, run, events) {
  if (run.agent !== 'hermes') return run; // (Hermes' own stderr and usage file)
  let errBuf = Buffer.alloc(0);
  try {
    errBuf = fs.readFileSync(runFile(projectDir, run.id, 'err'));
  } catch {}
  const errText = errBuf.toString('utf8');
  // Hermes gives the talk a NEW id on every --resume (018): the id of this leg (the last start or continuation)
  // replaces the earlier one, so the next continuation resumes the latest session – from its result, else its
  // stderr since this leg started (run.errAt): the closing line "session_id: <id>" (hermes_cli/stream_json.py,
  // cli_single_query.py), else its init event
  const legStart = events.findLastIndex((e) => e.type === 'user' && e.zenobotContinue);
  const leg = events.slice(legStart + 1);
  const legErr = errBuf.subarray(run.errAt || 0).toString('utf8');
  const errIds = [...legErr.matchAll(/^session_id:\s*([\w.:-]+)\s*$/gm)].map((m) => m[1]);
  const legId =
    leg.findLast((e) => e.type === 'result' && e.session_id)?.session_id ||
    errIds.at(-1) ||
    leg.find((e) => e.type === 'system' && e.subtype === 'init' && e.session_id)?.session_id ||
    null;
  if (legId) run.sessionId = legId;
  else if (!run.sessionId) run.sessionId = null;
  const usage = readJson(runFile(projectDir, run.id, 'usage'));
  if (usage && typeof usage.estimated_cost_usd === 'number') run.costUsd = usage.estimated_cost_usd;
  // the one-shot subagent budget ran out (delegate_task refused) – say how to raise it (src/hermes-config.js)
  const hint = budgetHint(events, errText);
  if (hint) {
    run.hint = hint;
    if (run.status === 'error' && !String(run.error || '').includes(hint)) run.error = run.error ? `${run.error} · ${hint}` : hint;
  }
  return run;
}

/** Hint for a run that failed because Antigravity is not signed in (headless uses cached credentials only). */
export const AGY_LOGIN_HINT = 'Antigravity is not signed in – run `agy` once in a terminal and sign in with Google, then run the task again';

/**
 * Antigravity extras after a run (also for a run closed later from the history):
 *  - the conversation id of this leg – from its result, else its init event (a stopped run still gets it, so
 *    Continue / "Open session" can resume it with `agy --conversation <id>`);
 *  - "authentication required" (in the result or on stderr) → a hint how to sign in;
 *  - what agy said on stderr in this leg when the run succeeded: headless mode never asks – an action that needs
 *    approval is skipped (soft-denied), the run still exits 0 and only a notice on stderr tells (docs: cli/headless).
 */
export function finishAntigravity(projectDir, run, events) {
  if (run.agent !== 'antigravity') return run; // (agy's own stderr notices)
  const legStart = events.findLastIndex((e) => e.type === 'user' && e.zenobotContinue);
  const leg = events.slice(legStart + 1);
  const legId = leg.findLast((e) => e.type === 'result' && e.session_id)?.session_id || leg.find((e) => e.type === 'system' && e.subtype === 'init' && e.session_id)?.session_id || null;
  if (legId) run.sessionId = legId;
  else if (!run.sessionId) run.sessionId = null;
  let legErr = '';
  try {
    legErr = fs.readFileSync(runFile(projectDir, run.id, 'err')).subarray(run.errAt || 0).toString('utf8').trim();
  } catch {}
  const res = leg.findLast((e) => e.type === 'result');
  if (run.status !== 'success' && /auth(entication|orization)? required|not (signed|logged) in|please (sign|log) in|\blogin required/i.test(`${res?.error || ''}\n${legErr}`)) {
    run.hint = AGY_LOGIN_HINT;
    if (run.status === 'error' && !String(run.error || '').includes(AGY_LOGIN_HINT)) run.error = run.error ? `${run.error} · ${AGY_LOGIN_HINT}` : AGY_LOGIN_HINT;
  } else if (legErr && run.status === 'success') {
    const tail = legErr.split('\n').filter((l) => l.trim()).slice(-3).join(' · ');
    run.hint = `Antigravity notes (stderr): ${tail.length > 400 ? `${tail.slice(0, 400)}…` : tail} – headless runs skip actions that need approval; see the Permissions field`;
  }
  return run;
}

/** Hint for a run that failed because Codex is not signed in. */
export const CODEX_LOGIN_HINT = 'Codex is not signed in – run `codex login` once in a terminal (ChatGPT account or an API key), then run the task again';

/**
 * Codex extras after a run (also for a run closed later from the history):
 *  - the thread id of this leg – from its result, else its thread.started (a stopped run still gets it, so Continue /
 *    "Open session" can resume it with `codex exec resume <id>` / `codex resume <id>`);
 *  - not signed in (in the result or on stderr) → a hint how to sign in;
 * Codex prints progress on stderr, so (unlike agy) stderr of a successful run is not shown as a note.
 */
export function finishCodex(projectDir, run, events) {
  if (run.agent !== 'codex') return run;
  const legStart = events.findLastIndex((e) => e.type === 'user' && e.zenobotContinue);
  const leg = events.slice(legStart + 1);
  const legId = leg.findLast((e) => e.type === 'result' && e.session_id)?.session_id || leg.find((e) => e.type === 'system' && e.subtype === 'init' && e.session_id)?.session_id || null;
  if (legId) run.sessionId = legId;
  else if (!run.sessionId) run.sessionId = null;
  let legErr = '';
  try {
    legErr = fs.readFileSync(runFile(projectDir, run.id, 'err')).subarray(run.errAt || 0).toString('utf8').trim();
  } catch {}
  const res = leg.findLast((e) => e.type === 'result');
  // Codex stopped with an error event and no turn.failed: its message, not the stderr banner
  const lastErr = res ? null : leg.findLast((e) => e.type === 'system' && e.subtype === 'agent_error')?.message;
  if (lastErr && run.status === 'error' && !run.timedOut && !String(run.error || '').startsWith('failed to start')) run.error = String(lastErr).slice(0, 1000);
  if (run.status !== 'success' && /not (signed|logged) in|please (sign|log) ?in|\bcodex login\b|401 Unauthorized|missing (bearer|api key)|no (api key|credentials)/i.test(`${res?.error || lastErr || ''}\n${legErr.slice(-4000)}`)) {
    run.hint = CODEX_LOGIN_HINT;
    if (run.status === 'error' && !String(run.error || '').includes(CODEX_LOGIN_HINT)) run.error = run.error ? `${run.error} · ${CODEX_LOGIN_HINT}` : CODEX_LOGIN_HINT;
  }
  return run;
}

/** Agent-specific extras after a run (Hermes, Antigravity, Codex); nothing for Claude Code. */
export function finishAgent(projectDir, run, events) {
  finishHermes(projectDir, run, events);
  finishCodex(projectDir, run, events);
  return finishAntigravity(projectDir, run, events);
}

// Cache of metadata reads (keyed by mtime) – the dashboard reads the history of many projects every second.
const cache = new Map();
function readRunCached(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    cache.delete(p);
    return null;
  }
  const c = cache.get(p);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return structuredClone(c.run);
  const run = readJson(p);
  if (run) cache.set(p, { mtimeMs: st.mtimeMs, size: st.size, run });
  return run ? structuredClone(run) : null;
}

/**
 * One entry as domek.sh may use it (075): launch fields from ~/.domek/runmeta, never from the file (src/runmeta.js).
 * Every read of an entry that may start something goes through here or listRuns. → run | null
 */
export function readRun(projectDir, runId, ctx = null) {
  if (!validRunId(runId)) return null;
  const run = readJson(runFile(projectDir, runId, 'json'));
  if (!run || typeof run !== 'object' || Array.isArray(run)) return null;
  run.id = runId;
  return trustRun(projectDir, run, ctx || trustContext(projectDir));
}

/**
 * List of runs, newest first. Closes "orphaned" runs (process dead, no finishedAt).
 * A project waiting for approval (found by discovery, or its commands changed – 075) is only read: nothing is closed, summarized, verified or
 * deleted – its files may come from anyone.
 */
export function listRuns(projectDir) {
  const dir = runsDir(projectDir);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.verify.json'));
  } catch {
    return [];
  }
  const readOnly = awaitingApproval(projectDir);
  const ctx = trustContext(projectDir);
  const runs = [];
  for (const f of files) {
    // the id comes from the file name, never from the (editable) file content
    const id = path.basename(f, '.json');
    if (!validRunId(id)) continue;
    let run = readRunCached(path.join(dir, f));
    if (!run || typeof run !== 'object' || Array.isArray(run)) continue;
    run.id = id;
    trustRun(projectDir, run, ctx);
    if (readOnly) {
      if (run.kind === 'session' && run.mode === 'chat' && !run.prompt && !run.parentRunId && run.status !== 'running') continue;
      runs.push(run);
      continue;
    }
    if (run.kind === 'session') {
      // custom session (session.js): closed by the app that hosts it, summarized in the background
      if (run.mode === 'chat') {
        // a chat nobody wrote in is not listed (it may be open right now); a day later it is dropped
        // (185: a branch is listed at once – it holds its parent's conversation; End drops it while it has nothing new)
        if (!run.prompt && !run.parentRunId && run.status !== 'running') {
          if (Date.now() - Date.parse(run.startedAt) > 24 * 3600e3) deleteRun(projectDir, run.id);
          continue;
        }
        run = settleChat(projectDir, run, runProcessAlive);
      } else settleOrphanSession(projectDir, run, runProcessAlive);
      if (run.recap?.state === 'checking' && finalizeRecap(projectDir, run, runProcessAlive)) {
        try {
          saveRun(projectDir, run);
        } catch {}
      }
      runs.push(run);
      continue;
    }
    if (run.status === 'running') {
      // the process died or finished while nobody was listening – close it from the log.
      // A "result" event in the log also means it's done (a zombie process still answers kill(pid, 0)).
      const { result, events } = readStream(projectDir, run.id);
      if (!result && runProcessAlive(run.pid, run.startedAt)) {
        runs.push(run);
        continue;
      }
      run._errPath = runFile(projectDir, run.id, 'err');
      applyResult(run, result);
      finishAgent(projectDir, run, events);
      if (!result) run.status = 'interrupted';
      try {
        guardAfter(projectDir, run); // a run whose starter is gone – the agent files put back here
      } catch {}
      applyStopMark(run, takeStopMark(projectDir, run.id)); // 069 H: the user's Stop is not a failure
      addEarlierCost(run);
      try {
        settleIO(projectDir, run); // declared outputs / input requests (src/io.js) → waiting_input, missingOutputs
      } catch {}
      try {
        saveRun(projectDir, run);
      } catch {}
    }
    if (run.verify?.state === 'checking' && finalizeVerify(projectDir, run)) {
      try {
        saveRun(projectDir, run);
      } catch {}
    }
    runs.push(run);
  }
  runs.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
  return runs;
}

/** Finalizes verification from <runId>.verify.json. Returns true if run.verify was changed. */
export function finalizeVerify(projectDir, run) {
  let text = '';
  try {
    text = fs.readFileSync(runFile(projectDir, run.id, 'verify.json'), 'utf8').trim();
  } catch {}
  let res = null;
  try {
    res = text ? JSON.parse(text.split('\n').filter(Boolean).pop()) : null;
  } catch {}
  if (!res && runProcessAlive(run.verify.pid, run.verify.startedAt)) return false;
  const base = { model: run.verify.model, checkedAt: new Date().toISOString() };
  const so = res?.structured_output;
  if (so && ['done', 'warning', 'error'].includes(so.status)) {
    const strs = (a) => (Array.isArray(a) ? a.map(String).filter(Boolean) : []);
    run.verify = { ...base, state: 'done', status: so.status, summary: String(so.summary || ''), steps: strs(so.steps), suggestions: strs(so.suggestions), costUsd: res.total_cost_usd ?? null };
    // 069 J (P2-10): the same remark the user already said is not a problem – not raised again
    if (so.status === 'warning' && isAcceptedNote(projectDir, run.scheduleId, run.verify.summary)) run.verify.accepted = true;
  } else {
    let err = '';
    try {
      err = fs.readFileSync(runFile(projectDir, run.id, 'verify.err'), 'utf8').trim().split('\n').slice(-2).join(' ');
    } catch {}
    run.verify = {
      ...base,
      state: 'done',
      status: 'warning',
      summary: `could not verify: ${res?.subtype || res?.result || err || 'verifier exited without a result'}`.slice(0, 300),
      costUsd: res?.total_cost_usd ?? null,
    };
  }
  foldMissing(run); // a required output is missing → never "done"
  return true;
}

export function deleteRun(projectDir, runId) {
  if (!validRunId(runId)) return;
  try {
    fs.unlinkSync(path.join(homeDir(), 'history', `${runId}.json`));
  } catch {}
  forgetLaunch(projectDir, runId);
  for (const ext of ['json', 'jsonl', 'err', 'verify.json', 'verify.err', 'usage', 'recap', 'recap.err', 'term', 'stop']) {
    try {
      fs.unlinkSync(runFile(projectDir, runId, ext));
    } catch {}
  }
  try {
    fs.unlinkSync(path.join(dataPath(projectDir), 'inputs', `${runId}.json`)); // webhook request (src/runner.js)
  } catch {}
  try {
    fs.rmSync(path.join(homeDir(), 'approvals', runId), { recursive: true, force: true }); // chat mode "ask" (src/approve.js)
  } catch {}
  // declared outputs / inputs (src/io.js): requests, answers, the outbox and the answer files
  removeIO(runId);
  for (const sub of ['outbox', 'inputs', 'uploads']) { // uploads: chat attachments (src/uploads.js)
    try {
      fs.rmSync(path.join(sub === 'outbox' ? projectOutboxPath(projectDir) : path.join(dataPath(projectDir), sub), runId), { recursive: true, force: true });
    } catch {}
  }
}

// ---- scheduler state ----
export const statePath = (projectDir) => path.join(dataPath(projectDir), 'state.json');

export function loadState(projectDir) {
  const s = readJson(statePath(projectDir), {});
  return { lastFired: {}, heartbeat: null, ...s };
}

export function saveState(projectDir, state) {
  dataDir(projectDir);
  writeJsonAtomic(statePath(projectDir), state);
}

// ---- 069 J (P2-10): verifier remarks the user marked "not a problem" ----
// .domek/accepted-notes.json: { "<task id>": [{ note, runId, at, runIds }] }. A later remark that says the same
// (autostate.similarNotes) is marked verify.accepted when the verifier finishes – the run is a plain ✓ then.
export const acceptedNotesPath = (projectDir) => path.join(dataPath(projectDir), 'accepted-notes.json');
export function loadAcceptedNotes(projectDir) {
  const v = readJson(acceptedNotesPath(projectDir), {});
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
export function saveAcceptedNotes(projectDir, notes) {
  dataDir(projectDir);
  writeJsonAtomic(acceptedNotesPath(projectDir), notes);
}
/** Is this remark one the user already accepted for the task? */
export function isAcceptedNote(projectDir, scheduleId, note, notes = null) {
  if (!scheduleId || !note) return false;
  const list = (notes || loadAcceptedNotes(projectDir))[scheduleId];
  return Array.isArray(list) && list.some((x) => x?.note && similarNotes(x.note, note));
}

// ---- lock: only one process fires the schedule of a given project ----
// The owner refreshes "heartbeat" every tick; a lock whose heartbeat is older than LOCK_STALE_MS is free
// (the owner hangs, or its pid was reused by another process).
export const LOCK_STALE_MS = 60 * 1000;
export const lockPath = (projectDir) => path.join(dataPath(projectDir), 'lock');

const lockFresh = (l, now = Date.now()) => now - Date.parse(l.heartbeat || l.since || 0) < LOCK_STALE_MS;

export function readLock(projectDir) {
  const l = readJson(lockPath(projectDir));
  if (l && isAlive(l.pid) && (l.pid === process.pid || lockFresh(l))) return l;
  // an old-version process (zenobot / cc-scheduler) still running this project from its old data folder: never both
  const old = busyLegacyLock(projectDir);
  if (old) return { ...old, legacy: true };
  return null;
}

// Atomic O_EXCL create that never exposes a half-written file: write the payload to a private temp file, then
// hard-link it into place (link fails with EEXIST like 'wx'). With plain writeFileSync(..., 'wx') the lock is
// briefly empty between open and write; a racer reading it then sees "no lock" and may unlink the new owner's file.
function createExclusive(p, payload) {
  const tmp = `${p}.${process.pid}.new`;
  fs.writeFileSync(tmp, payload);
  try {
    fs.linkSync(tmp, p);
  } catch (e) {
    // file systems without hard links (exFAT, some network mounts): fall back to the plain O_EXCL create
    if (e.code === 'EEXIST') throw e;
    fs.writeFileSync(p, payload, { flag: 'wx' });
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

/** Tries to acquire (or keep, refreshing the heartbeat) the lock. Returns true if this process is the owner. */
export function acquireLock(projectDir, mode) {
  if (!fs.existsSync(projectDir)) return false; // deleted project: don't recreate its folder
  const p = lockPath(projectDir);
  const now = new Date().toISOString();
  const payload = JSON.stringify({ pid: process.pid, mode, since: now, heartbeat: now });
  const raw = readJson(p);
  if (raw && raw.pid === process.pid) {
    writeJsonAtomic(p, { ...raw, heartbeat: now });
    return true;
  }
  if (readLock(projectDir)) return false;
  dataDir(projectDir);
  // Fast path: no lock file yet – atomic O_EXCL create (zero race between concurrent processes)
  try {
    createExclusive(p, payload);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') return false;
  }
  // Stale lock takeover: serialize via a short-lived O_EXCL takeover mutex so two processes racing on a stale lock
  // can never unlink each other's freshly created lock file.
  const takeover = `${p}.takeover`;
  let gotTakeover = false;
  for (let attempt = 0; attempt < 2 && !gotTakeover; attempt++) {
    try {
      fs.writeFileSync(takeover, String(process.pid), { flag: 'wx' });
      gotTakeover = true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      try {
        const st = fs.statSync(takeover);
        if (Date.now() - st.mtimeMs < 5000) return false; // another process is actively taking over
        fs.unlinkSync(takeover);
      } catch {
        return false;
      }
    }
  }
  if (!gotTakeover) return false;
  try {
    if (readLock(projectDir)) return false;
    try {
      fs.unlinkSync(p);
    } catch {}
    try {
      createExclusive(p, payload);
    } catch {
      return false;
    }
    return readJson(p)?.pid === process.pid;
  } finally {
    try {
      fs.unlinkSync(takeover);
    } catch {}
  }
}

export function releaseLock(projectDir) {
  const l = readJson(lockPath(projectDir));
  if (l && l.pid === process.pid) {
    try {
      fs.unlinkSync(lockPath(projectDir));
    } catch {}
  }
}
