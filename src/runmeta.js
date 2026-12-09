// what a history entry runs with comes from domek.sh itself, never from the project.
//
// <project>/.domek/runs/<id>.json can be written by anyone who can write in the project: the author of a cloned repo
// (discovery adds the folder by itself), an agent in acceptEdits / auto, a prompt injection. So nothing in it is a launch
// parameter. When domek.sh creates an entry, the launch parameters (command, permission mode, tools, cwd, MCP depth, …)
// are copied to ~/.domek/runmeta/<project key>/<id>.json (0600). Every read of an entry (store.listRuns / readRun)
// replaces these fields with that copy. An entry without a copy (written by someone else, or from before 075) gets
// safe values: the command from the approved domek.json / the global default, the project folder (or a folder inside
// it) as cwd, no permission mode / tool lists / MCP depth. Such an entry is shown and can be continued, but no summary,
// verification, Hermes export or Inbox continuation runs for it (ownRun).
//
// Why a copy and not an HMAC over the fields: an entry read from disk is saved back in many places (listRuns settles a
// finished run). A signature computed in saveRun would sign whatever the file said; the copy is written only when an
// entry is created (saveRun(…, { launch: true }) in chatStart, startSession, startRun, review, recordMeta, the MCP
// session start) from values in memory – never because a file is missing (it could be deleted on purpose) – so it
// cannot be laundered through a read-and-save. The copy is also the "created by this domek.sh" marker.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { homeDir, privateDir, canon, defaultCommand, projectApproval } from './registry.js';
import { loadConfig, AGENTS, EFFORTS } from './config.js';
import { adapterOf } from './agents/index.js';

/** Fields of an entry that only the copy in ~/.domek may supply. */
export const LAUNCH_KEYS = ['agent', 'command', 'claudeCommand', 'verifyCommand', 'permissionMode', 'allowedTools', 'disallowedTools', 'model', 'effort', 'cwd', 'mcpDepth', 'verifyCfg', 'allowAgentFiles'];

/** A session id given to --resume / --session-id / --conversation: never empty, never starting with "-". */
export const SESSION_ID_RE = /^[A-Za-z0-9][\w.-]{0,127}$/;
export const validSessionId = (id) => typeof id === 'string' && SESSION_ID_RE.test(id);
/** A model name kept from an entry without a copy (shown, passed as one argv value): a plain name only. */
const MODEL_RE = /^[A-Za-z0-9][\w.:[\]-]{0,99}$/;
/** src/approve.js TERM_KEY_RE – a live terminal's permission-hook key (its settings file lives under ~/.domek/approvals). */
const TERM_KEY_RE = /^t-[0-9a-f]{12}$/;
const RUN_ID_RE = /^[\w-][\w.-]*$/;

// the key of a project folder (realpath + sha256) – memoized: listRuns asks for it once per entry
const keys = new Map();
function projectKey(dir) {
  let k = keys.get(dir);
  if (!k) {
    k = createHash('sha256').update(canon(dir)).digest('hex').slice(0, 24);
    if (keys.size > 500) keys.clear();
    keys.set(dir, k);
  }
  return k;
}
const metaFile = (dir, runId) => path.join(homeDir(), 'runmeta', projectKey(dir), `${runId}.json`);

/** Text shown on an entry without a trusted copy (planted in the project, or older than 075) when nothing runs for it. */
export const NOT_OWN = 'it has no launch record in ~/.domek (written outside domek.sh, or older than this version)';

function pick(run) {
  const out = {};
  for (const k of LAUNCH_KEYS) if (run[k] !== undefined) out[k] = structuredClone(run[k]);
  return out;
}

function writeMeta(dir, runId, meta) {
  const file = metaFile(dir, runId);
  privateDir(path.join(homeDir(), 'runmeta'));
  privateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 });
  fs.renameSync(tmp, file);
  cache.delete(file);
}

/** saveRun of a NEW entry (or on purpose, launch:true): the launch fields of the entry in memory become the trusted copy. */
export function recordLaunch(dir, run) {
  if (!run || !RUN_ID_RE.test(String(run.id || ''))) return;
  const old = readLaunch(dir, run.id);
  writeMeta(dir, run.id, { project: canon(dir), id: run.id, own: true, at: old?.at || new Date().toISOString(), launch: { ...(old?.launch || {}), ...pick(run) } });
}

// reads are cached by mtime (listRuns reads every entry of every project on each refresh)
const cache = new Map();
/** The trusted copy { project, id, own, launch } of an entry, or null. */
export function readLaunch(dir, runId) {
  if (!RUN_ID_RE.test(String(runId || ''))) return null;
  const file = metaFile(dir, runId);
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    cache.delete(file);
    return null;
  }
  const c = cache.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.meta;
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  if (!meta || typeof meta !== 'object' || meta.id !== runId || !meta.launch || typeof meta.launch !== 'object') meta = null;
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta });
  return meta;
}

/**
 * Entry created by this domek.sh (summary, verification, Hermes export, Inbox continuation run only for these): its
 * copy in ~/.domek/runmeta, or – a task run from before 075 – its ~/.domek/io/<id>/run.json (written by
 * src/io.js prepareRunIO for every task run, kept until the entry is deleted) naming this project. Such an old run gets
 * its parameters from the approved task (trustRun), never from the entry.
 */
export function ownRun(dir, runId, run = null) {
  if (readLaunch(dir, runId)?.own) return true;
  // the old-run rule is for task runs only (a session / chat never had an io record) – the caller passes the entry
  return !!run && run.kind !== 'session' && !!legacyIo(dir, runId);
}

/** ~/.domek/io/<id>/run.json of a task run domek.sh started (before 075 too) in this project – { scheduleId, … } or null. */
function legacyIo(dir, runId) {
  if (!RUN_ID_RE.test(String(runId || ''))) return null;
  try {
    const io = JSON.parse(fs.readFileSync(path.join(homeDir(), 'io', runId, 'run.json'), 'utf8'));
    return io?.runId === runId && typeof io.scheduleId === 'string' && io.scheduleId && io.project === canon(dir) ? io : null;
  } catch {
    return null;
  }
}

export function forgetLaunch(dir, runId) {
  if (!RUN_ID_RE.test(String(runId || ''))) return;
  const file = metaFile(dir, runId);
  try {
    fs.unlinkSync(file);
  } catch {}
  cache.delete(file);
}

/**
 * What an entry without a copy falls back to: the command of the APPROVED domek.json (a project waiting for approval,
 * or whose commands changed since, gives the global default) and its tasks (by scheduleId).
 */
export function launchDefaults(dir) {
  let lc = null;
  try {
    lc = loadConfig(dir);
  } catch {}
  let approved = false;
  try {
    approved = projectApproval(dir, lc?.config || null).approved;
  } catch {}
  const claudeCommand = approved && lc?.config?.command ? String(lc.config.command) : defaultCommand();
  return { claudeCommand, schedules: approved ? lc?.schedules || [] : [] };
}

/** One per listRuns call: the project's canonical path and the fallback values, computed once and only when needed. */
export function trustContext(dir) {
  let defaults = null;
  let root = null;
  const seen = new Map();
  const ctx = {
    defaults: () => (defaults ??= launchDefaults(dir)),
    root: () => (root ??= canon(dir)),
    /** Whether a folder named by an entry is the project or inside it (symlinks resolved) – memoized per call. */
    inside: (p) => {
      if (typeof p !== 'string' || !p || !path.isAbsolute(p)) return false;
      if (!seen.has(p)) {
        const c = canon(p);
        const r = ctx.root();
        seen.set(p, c === r || c.startsWith(r + path.sep));
      }
      return seen.get(p);
    },
  };
  return ctx;
}

const cleanVerifyCfg = (v) => (v && typeof v === 'object' ? { enabled: v.enabled !== false, model: typeof v.model === 'string' && MODEL_RE.test(v.model) ? v.model : 'haiku', check: typeof v.check === 'string' ? v.check : null } : undefined);

/**
 * The entry as domek.sh may use it: launch fields from the copy (or safe values), a valid session id or none, no file
 * paths from the file (logPath is derived from the id, a sleeping session's --settings from its permission-hook key).
 * Changes and returns `run` (a fresh object from the reader).
 */
export function trustRun(dir, run, ctx = trustContext(dir)) {
  if (!run || typeof run !== 'object') return run;
  const meta = readLaunch(dir, run.id);
  const rec = { model: run.model, effort: run.effort, cwd: run.cwd, agent: run.agent, verifyCfg: run.verifyCfg };
  for (const k of LAUNCH_KEYS) delete run[k];
  const safeModel = typeof rec.model === 'string' && MODEL_RE.test(rec.model) ? rec.model : null;
  const safeEffort = EFFORTS.includes(rec.effort) ? rec.effort : null;
  // a terminal session never passes a model / effort of its own: these are shown only (filled from its transcript)
  const shownOnly = run.kind === 'session' && run.mode !== 'chat';
  if (meta) {
    Object.assign(run, structuredClone(meta.launch));
    if (!('model' in meta.launch) && shownOnly) run.model = safeModel;
    if (!('effort' in meta.launch) && shownOnly && rec.effort !== undefined) run.effort = safeEffort;
  } else {
    const d = ctx.defaults();
    const agent = AGENTS.includes(rec.agent) || rec.agent === 'shell' ? rec.agent : 'claude';
    // which task: only from the io record domek.sh wrote for a task run, never from the entry's own "scheduleId"
    // (a chat / session never takes a task's mode, folder or command)
    const io = run.kind !== 'session' ? legacyIo(dir, run.id) : null;
    if (io) run.scheduleId = io.scheduleId;
    const task = io ? d.schedules.find((s) => s.id === io.scheduleId && s.agent === agent) : null;
    run.agent = agent;
    run.claudeCommand = d.claudeCommand;
    // the adapter's command (Claude: the project's approved command – never one from the entry)
    if (agent !== 'shell') run.command = task?.command || adapterOf(agent).sessionCommand({}, d.claudeCommand);
    if (agent !== 'claude' && agent !== 'shell') run.verifyCommand = d.claudeCommand;
    if (task) {
      // a task run: everything from the approved task (an old run of a task domek.sh ran keeps working – ownRun)
      run.permissionMode = task.permissionMode || 'default';
      run.model = task.model || null;
      run.effort = task.effort || null;
      run.cwd = task.cwd ? path.resolve(ctx.root(), task.cwd) : ctx.root();
      run.verifyCfg = { enabled: task.verify !== false, model: task.verifyModel || 'haiku', check: task.check || null };
      if (task.allowAgentFiles === true) run.allowAgentFiles = true; // 095
    } else {
      if (run.kind !== 'session') run.permissionMode = 'default'; // a task run without its task: never "auto" by default
      run.model = shownOnly ? safeModel : null;
      if (rec.effort !== undefined) run.effort = shownOnly ? safeEffort : null;
      run.cwd = ctx.inside(rec.cwd) ? rec.cwd : ctx.root();
      if (rec.verifyCfg !== undefined) run.verifyCfg = cleanVerifyCfg(rec.verifyCfg); // shown; verify needs ownRun
    }
  }
  delete run.logPath;
  delete run.agyLog; // (the name of logPath before 108 e2)
  if (run.sessionId != null && !validSessionId(run.sessionId)) run.sessionId = null;
  if (run.asleep && typeof run.asleep === 'object') {
    const key = run.asleep.approvals;
    delete run.asleep.settings;
    if (key != null && !TERM_KEY_RE.test(String(key))) delete run.asleep.approvals;
    else if (key != null) run.asleep.settings = path.join(homeDir(), 'approvals', key, 'settings.json');
  }
  return run;
}
