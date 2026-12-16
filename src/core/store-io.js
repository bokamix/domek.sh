// Low-level storage I/O, stream-json normalization, process liveness, scheduler state, and project locks.
// Zero imports from higher-level orchestrators (runmeta, session, chat, io, usage, hermes-config).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { homeDir, privateDir } from './registry.js';
import { projectDataPath, migrateProject, busyLegacyLock, dataInProject, ensureExternalProjectDir } from './migrate.js';
import { similarNotes } from './autostate.js';

/** Cost of a continued run (src/runner.js continueRun) = earlier legs + this one. */
export function addEarlierCost(run) {
  if (run.costBefore != null) {
    run.costUsd = run.costUsd != null ? run.costBefore + run.costUsd : run.costBefore;
    delete run.costBefore;
  }
  return run;
}

/** Path of the project's data folder – no side effects (reads must not recreate a deleted project). */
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
 * "Stop" by the user leaves a marker next to the run (<runId>.stop) before the process is signalled – whichever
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

export function writeJsonAtomic(p, obj) {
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

// Cache of metadata reads (keyed by mtime) – the dashboard reads the history of many projects every second.
const cache = new Map();
export function readRunCached(p) {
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

/** Raw run metadata files in runs/ without settling or runmeta overlay (for lightweight liveness checks). */
export function readRawRuns(projectDir) {
  const dir = runsDir(projectDir);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.verify.json'));
  } catch {
    return [];
  }
  const runs = [];
  for (const f of files) {
    const id = path.basename(f, '.json');
    if (!validRunId(id)) continue;
    const run = readRunCached(path.join(dir, f));
    if (!run || typeof run !== 'object' || Array.isArray(run)) continue;
    run.id = id;
    runs.push(run);
  }
  return runs;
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

/** Antigravity's final statuses that mean "stopped", not "failed". */
const AGY_STOPPED = new Set(['CANCELED', 'INTERRUPTED']);

/** Google Antigravity `--output-format stream-json` (NDJSON) → events in the Claude Code stream-json shape. */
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

/** Codex's usage of a turn → { input, output, cacheRead }. */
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
      return [];
  }
}

/** OpenAI Codex `codex exec --json` → the Claude stream-json shape. */
function fromCodex(ev, st) {
  st.seen = true;
  if (ev.type === 'thread.started') {
    if (typeof ev.thread_id === 'string' && ev.thread_id) st.threadId = ev.thread_id;
    return [{ type: 'system', subtype: 'init', agent: 'codex', session_id: st.threadId }];
  }
  if (ev.type === 'item.completed' && ev.item && typeof ev.item === 'object') return codexItem(ev.item, st, (st.n = (st.n || 0) + 1));
  if (ev.type === 'error') {
    if (typeof ev.message === 'string' && ev.message) {
      st.errors.push(ev.message);
      return [{ type: 'system', subtype: 'agent_error', agent: 'codex', message: ev.message }];
    }
    return [];
  }
  if (ev.type === 'turn.completed' || ev.type === 'turn.failed') {
    const ok = ev.type === 'turn.completed';
    const u = codexTokens(ev.usage);
    if (u) st.usage = u;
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

// ---- verifier remarks the user marked "not a problem" ----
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
export const LOCK_STALE_MS = 60 * 1000;
export const lockPath = (projectDir) => path.join(dataPath(projectDir), 'lock');

const lockFresh = (l, now = Date.now()) => now - Date.parse(l.heartbeat || l.since || 0) < LOCK_STALE_MS;

export function readLock(projectDir) {
  const l = readJson(lockPath(projectDir));
  if (l && isAlive(l.pid) && (l.pid === process.pid || lockFresh(l))) return l;
  const old = busyLegacyLock(projectDir);
  if (old) return { ...old, legacy: true };
  return null;
}

function createExclusive(p, payload) {
  const tmp = `${p}.${process.pid}.new`;
  fs.writeFileSync(tmp, payload);
  try {
    fs.linkSync(tmp, p);
  } catch (e) {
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
  if (!fs.existsSync(projectDir)) return false;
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
  try {
    createExclusive(p, payload);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') return false;
  }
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
        if (Date.now() - st.mtimeMs < 5000) return false;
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
