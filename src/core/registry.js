// Global project registry and settings: ~/.domek/ (or $DOMEK_HOME)
//   projects.json – list of folders with schedules
//   config.json   – global settings, e.g. { "command": "claude" }
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { envVar } from './brand.js';
import { resolveHome, projectConfigPath } from './migrate.js';

export const DEFAULT_COMMAND = 'claude';

const tightened = new Set();
/** Creates a private (0700) directory; an existing one is tightened once per process. */
export function privateDir(d) {
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  if (!tightened.has(d)) {
    tightened.add(d);
    try {
      fs.chmodSync(d, 0o700);
    } catch {}
  }
  return d;
}

export function homeDir() {
  return privateDir(resolveHome()); // $DOMEK_HOME / $CCS_HOME, else ~/.domek (moved from ~/.cc-scheduler once)
}

const readJson = (p, fb) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fb;
  }
};
const writeJson = (p, obj, mode) => {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', mode ? { mode } : undefined);
  fs.renameSync(tmp, p);
};

/** Canonical path (realpath), so /var and /private/var don't duplicate a folder. */
export function canon(dir) {
  try {
    return fs.realpathSync.native(path.resolve(dir));
  } catch {
    return path.resolve(dir);
  }
}

const projectsFile = () => path.join(homeDir(), 'projects.json');

/*
 * a lock between processes. The daemon, auto-serve and the app each run a Hub (discovery, approval checks) and all
 * write projects.json: a read → change → write with no lock let one process put back its old copy over what another had
 * just added – projects vanished from the list until the next history scan (the list "blinking"). A lock file made with
 * O_EXCL ("pid time"); a waiter backs off (1 → 50 ms); a lock whose process is gone, or older than LOCK_STALE_MS (a
 * write holds it for milliseconds), is taken over. Re-entrant within one process.
 */
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;
const pause = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const t = Date.now() + ms;
    while (Date.now() < t);
  }
};
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const heldLocks = new Set();
/** Runs fn() holding <file>.lock (sync). Throws when another live process holds it for longer than LOCK_WAIT_MS. */
export function withFileLock(file, fn) {
  const lock = `${file}.lock`;
  if (heldLocks.has(lock)) return fn();
  const deadline = Date.now() + LOCK_WAIT_MS;
  // unique, so a holder that stalled past LOCK_STALE_MS (sleep) never removes the lock another process took over since
  const token = `${process.pid} ${Date.now()} ${crypto.randomBytes(6).toString('hex')}\n`;
  let wait = 1;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      try {
        fs.writeSync(fd, token);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let text;
    let age;
    try {
      text = fs.readFileSync(lock, 'utf8');
      age = Date.now() - fs.statSync(lock).mtimeMs;
    } catch {
      continue; // released meanwhile
    }
    const pid = parseInt(text, 10);
    // an empty lock is one being written right now – stale only by its age
    const dead = text.trim() !== '' && (!pidAlive(pid) || pid === process.pid);
    if (dead || age > LOCK_STALE_MS) {
      // taken over by renaming it away: of two waiters that both saw it stale only one gets it; a fresh lock taken by
      // mistake (made between our read and the rename) is put back while its place is still free
      const grab = `${lock}.${process.pid}.${Date.now()}.stale`;
      try {
        fs.renameSync(lock, grab);
        if (fs.readFileSync(grab, 'utf8') !== text) {
          try {
            fs.linkSync(grab, lock);
          } catch {}
        }
        fs.unlinkSync(grab);
      } catch {}
      continue;
    }
    if (Date.now() > deadline) throw new Error(`${path.basename(file)} is locked by process ${pid} – try again`);
    pause(wait + Math.random() * wait);
    wait = Math.min(wait * 2, 50);
  }
  heldLocks.add(lock);
  try {
    return fn();
  } finally {
    heldLocks.delete(lock);
    try {
      if (fs.readFileSync(lock, 'utf8') === token) fs.unlinkSync(lock);
    } catch {}
  }
}

/** projects.json for a change: missing = empty, unreadable / invalid = an error (an empty list is never written over it). */
function readProjectsForWrite(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { projects: [] };
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${e.message}) – fix or delete it, then try again`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file} must hold a JSON object – fix or delete it, then try again`);
  if (!Array.isArray(data.projects)) data.projects = [];
  return data;
}

/**
 * what the registry means, bumped when it changes (2 = 116: a project needs no config file). Every write stamps
 * "registryVersion" (never lowered) – a process still running older code, seeing a newer number, does not take projects
 * off the list on its own (it would fight the newer process: the list blinking). A removal the user asked for still works.
 */
export const REGISTRY_VERSION = 2;
function writeProjects(data) {
  data.registryVersion = Math.max(Number(data.registryVersion) || 0, REGISTRY_VERSION);
  writeJson(projectsFile(), data);
}
/**
 * the only way projects.json changes – under the lock, on the file as it is now (never a copy read earlier).
 * fn(data) changes data in place and returns whether to write it. Slow work (fileConfig, agentState) is done before.
 */
function mutateProjects(fn) {
  const file = projectsFile();
  return withFileLock(file, () => {
    const data = readProjectsForWrite(file);
    if (fn(data)) writeProjects(data);
  });
}
/** projects.json was written by newer code than this process runs. */
export const registryNewer = () => (Number(readJson(projectsFile(), {}).registryVersion) || 0) > REGISTRY_VERSION;

/** Registered folders (absolute paths), in the order they were added. */
export function listProjects() {
  const data = readJson(projectsFile(), { projects: [] });
  return (data.projects || []).map((p) => (typeof p === 'string' ? p : p.path)).filter(Boolean);
}

/** when each registered folder was added (path → ISO time; entries from before addedAt was kept: none). */
export function projectAddedAt() {
  const data = readJson(projectsFile(), { projects: [] });
  const m = new Map();
  for (const p of data.projects || []) if (p && typeof p === 'object' && p.path && p.addedAt) m.set(p.path, p.addedAt);
  return m;
}

/*
 * 173 e2: the Assistant's folder (~/.domek/assistant – src/assistant-env.js, not imported: cycle) runs automations
 * like a project (the Inbox), but it is never a registered project. Its domek.json has its own approval pin
 * (assistant-approval.json in the domek home): the Assistant's chat works in that folder, and a domek.json written
 * there by an agent must not run (with domek-control --all) until the user approves it.
 */
const realOf = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
export const isAssistantFolder = (dir) => typeof dir === 'string' && !!dir && realOf(dir) === realOf(path.join(resolveHome(), 'assistant'));
const assistantPinFile = () => path.join(homeDir(), 'assistant-approval.json');
const assistantPin = () => readJson(assistantPinFile(), {})?.sig || null;
const setAssistantPin = (sig) => writeJson(assistantPinFile(), { sig, at: new Date().toISOString() }, 0o600);
/** The Assistant folder's config may run: no tasks (trivial), or exactly what domek.sh wrote / the user approved. */
export function assistantApproval(cfg) {
  if (cfg == null || (typeof cfg === 'object' && isTrivialConfig(cfg))) return { approved: true, reason: null };
  const sig = typeof cfg === 'string' ? cfg : commandSignature(cfg);
  return sig && sig === assistantPin() ? { approved: true, reason: null } : { approved: false, reason: 'command-changed' };
}

/** Folders hidden by the user – discovery does not add them back. */
export function ignoredProjects() {
  return readJson(projectsFile(), {}).ignored || [];
}

/**
 * Before 075 e2: every command a domek.json can run (the top-level "command" plus per-task "command" overrides).
 * Kept as the "commandSig" field of projects.json so an older domek.sh process still running reads its own value, and to
 * move entries approved before e2 to the full signature without asking again (only when this value still matches).
 */
export function legacyCommandSignature(config) {
  if (!config || typeof config !== 'object') return null;
  const cmds = new Set([config.command ? String(config.command) : '']);
  for (const s of Array.isArray(config.schedules) ? config.schedules : []) if (s && typeof s === 'object' && s.command) cmds.add(String(s.command));
  return JSON.stringify([...cmds].sort());
}

// keys that only label things – everything else in the file (command, permissionMode, prompt, cwd, agent, model,
// allowedTools, webhook, schedule, defaults, mainAgent, fields added later…) is part of what the user approves
const LABEL_KEYS = new Set(['$comment', 'name', 'description']);
const stable = (v) => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
};
/**
 * what a domek.json makes domek.sh run – a hash of the RAW file (never normalize(): that pulls in global settings
 * and environment variables, so two processes would disagree): top-level fields and every field of every task except
 * labels. Approval is bound to this value: any change made outside domek.sh (by hand, git pull, an agent) needs a new
 * approval; domek.sh's own writes re-pin it (saveConfig → repinAfterSave).
 */
export function commandSignature(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const top = {};
  for (const [k, v] of Object.entries(config)) if (k !== 'schedules' && !LABEL_KEYS.has(k)) top[k] = v;
  const tasks = (Array.isArray(config.schedules) ? config.schedules : []).map((s) => {
    if (!s || typeof s !== 'object') return s ?? null;
    const t = {};
    for (const [k, v] of Object.entries(s)) if (!LABEL_KEYS.has(k)) t[k] = v;
    return t;
  });
  return `v2:${crypto.createHash('sha256').update(stable({ top, tasks })).digest('hex').slice(0, 32)}`;
}
export const configSignature = commandSignature;

/*
 * what Claude Code itself runs in the project, beyond domek.json. A `claude -p` run loads the folder's
 * .claude/settings.json, .claude/settings.local.json and .mcp.json without a trust prompt: hooks, env, credential
 * helpers, plugins and MCP servers there run with every automation. Only these executable parts are signed – never the
 * whole files (Claude Code writes "don't ask again" rules into settings.local.json: permissions.allow/ask/deny, theme,
 * model… must not stop the automations).
 */
const AGENT_KEYS = [
  'hooks', 'env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'policyHelper',
  'processWrapper', 'statusLine', 'subagentStatusLine', 'fileSuggestion', 'defaultShell', 'diffTool', 'sshConfigs', 'sshHostAllowlist',
  'enabledPlugins', 'extraKnownMarketplaces', 'pluginConfigs', 'enableAllProjectMcpServers', 'enabledMcpjsonServers',
  'disabledMcpjsonServers', 'allowedMcpServers', 'deniedMcpServers', 'disableAllHooks', 'allowedHttpHookUrls',
  'httpHookAllowedEnvVars', 'allowManagedHooksOnly', 'sandbox', 'agent', 'autoMode', 'worktree', 'enableWorkflows',
  'skipDangerousModePermissionPrompt', 'disableSkillShellExecution',
];
const AGENT_PERMISSION_KEYS = ['defaultMode', 'additionalDirectories']; // permissions.allow/ask/deny are left out on purpose
const AGENT_FILES = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json'];
const readAgentJson = (p) => {
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (e) {
    // unreadable or invalid: Claude Code skips it too – but a file that exists and can't be read is shown as such
    return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : { __invalid: String(e.message || e).slice(0, 200) };
  }
};
const isGitRoot = (d) => fs.existsSync(path.join(d, '.git'));
/**
 * The folders whose agent files a run of the project may load: the project folder and every task's cwd, each up to its
 * git root (settings.local.json is read at the repository root; .mcp.json is looked up in parent folders).
 */
function agentDirs(dir, config) {
  const root = canon(dir);
  const starts = new Set([root]);
  for (const s of Array.isArray(config?.schedules) ? config.schedules : []) if (s && typeof s === 'object' && typeof s.cwd === 'string' && s.cwd) starts.add(canon(path.resolve(root, s.cwd)));
  const home = canon(os.homedir());
  const out = new Set();
  for (const start of starts) {
    const chain = [];
    let found = false;
    let cur = start;
    for (let i = 0; i < 30; i++) {
      if (cur === home && cur !== start) break; // ~/.claude/settings.json is the user's own scope, not the project's
      chain.push(cur);
      if (isGitRoot(cur)) {
        found = true;
        break;
      }
      const up = path.dirname(cur);
      if (up === cur || cur === home) break;
      cur = up;
    }
    // no git root on the way: the start folder, and the folders up to the project for a cwd inside it
    for (const d of found ? chain : chain.filter((d) => d === start || d === root || d.startsWith(root + path.sep))) out.add(d);
  }
  return [...out];
}
/** The agent files a run may load (absolute paths, existing or not). */
export function agentFiles(dir, config = fileConfig(dir).config) {
  return agentDirs(dir, config).flatMap((d) => AGENT_FILES.map((f) => path.join(d, f)));
}
/**
 * The executable parts of those files, one item per hook event, env variable, MCP server or key:
 * [{ file (relative to the project), key, value }].
 */
export function agentItems(dir, config = fileConfig(dir).config) {
  const root = canon(dir);
  const items = [];
  for (const p of agentFiles(root, config)) {
    const j = readAgentJson(p);
    if (!j) continue;
    const file = path.relative(root, p) || p;
    if (j.__invalid) {
      items.push({ file, key: '(unreadable)', value: j.__invalid });
      continue;
    }
    if (p.endsWith('.mcp.json')) {
      const servers = j.mcpServers && typeof j.mcpServers === 'object' ? j.mcpServers : {};
      for (const [name, v] of Object.entries(servers)) items.push({ file, key: `mcpServers.${name}`, value: v });
      continue;
    }
    for (const k of AGENT_KEYS) {
      if (j[k] === undefined) continue;
      if ((k === 'hooks' || k === 'env') && j[k] && typeof j[k] === 'object' && !Array.isArray(j[k])) {
        for (const [sub, v] of Object.entries(j[k])) items.push({ file, key: `${k}.${sub}`, value: v });
      } else items.push({ file, key: k, value: j[k] });
    }
    const perm = j.permissions && typeof j.permissions === 'object' ? j.permissions : {};
    for (const k of AGENT_PERMISSION_KEYS) if (perm[k] !== undefined) items.push({ file, key: `permissions.${k}`, value: perm[k] });
  }
  return items;
}
const itemLabel = (x) => `${x.file} › ${x.key}`;
const itemHash = (v) => crypto.createHash('sha256').update(stable(v)).digest('hex').slice(0, 16);
/** { sig, parts: { label: hash } } – parts lets the approval window say what changed without storing the values. */
export function agentState(dir, config = fileConfig(dir).config) {
  const parts = {};
  for (const x of agentItems(dir, config)) parts[itemLabel(x)] = itemHash(x.value);
  const sig = `a1:${crypto.createHash('sha256').update(stable(parts)).digest('hex').slice(0, 32)}`;
  return { sig, parts };
}
export const agentSignature = (dir, config) => agentState(dir, config).sig;
/** What the approval window shows: every item with its status against the approved state (new / changed / same) + removed. */
export function agentChanges(dir, config = fileConfig(dir).config) {
  const abs = canon(dir);
  const entry = (readJson(projectsFile(), { projects: [] }).projects || []).map(asEntry).find((p) => p.path === abs);
  const prev = entry && entry.approved !== false && entry.agentParts && typeof entry.agentParts === 'object' ? entry.agentParts : null;
  const items = agentItems(abs, config).map((x) => {
    const label = itemLabel(x);
    const h = itemHash(x.value);
    return { file: x.file, key: x.key, value: x.value, status: !prev ? 'new' : prev[label] === undefined ? 'new' : prev[label] === h ? 'same' : 'changed' };
  });
  const now = new Set(items.map((x) => `${x.file} › ${x.key}`));
  const removed = prev ? Object.keys(prev).filter((l) => !now.has(l)) : [];
  return { items, removed, compared: !!prev };
}
const agentFields = (st) => ({ agentSig: st.sig, agentParts: st.parts });

/** The raw domek.json of a folder: { exists, config (object | null), error }. */
export function fileConfig(dir) {
  const p = projectConfigPath(dir);
  let text;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch (e) {
    return { exists: e.code !== 'ENOENT', config: null, error: e.code === 'ENOENT' ? null : e.message };
  }
  try {
    const c = text.trim() ? JSON.parse(text) : {};
    if (!c || typeof c !== 'object' || Array.isArray(c)) return { exists: true, config: null, error: 'not an object' };
    return { exists: true, config: c, error: null };
  } catch (e) {
    return { exists: true, config: null, error: e.message };
  }
}

/** Signature of the file on disk (null when missing or invalid). */
export function fileCommandSignature(dir) {
  return commandSignature(fileConfig(dir).config);
}

/**
 * a domek.json that runs nothing on its own – no tasks, the default command (or none), nothing with no
 * permission checks. Such a file (a new one made by domek.sh, an empty one) is approved right away when a folder is added.
 */
export function isTrivialConfig(config) {
  if (!config || typeof config !== 'object') return false;
  if (Array.isArray(config.schedules) && config.schedules.length) return false;
  if (config.schedules !== undefined && !Array.isArray(config.schedules)) return false;
  if (config.command != null && config.command !== '' && String(config.command) !== defaultCommand()) return false;
  const d = config.defaults;
  if (d != null && (typeof d !== 'object' || d.permissionMode === 'bypassPermissions')) return false;
  for (const k of Object.keys(config)) if (!['$comment', 'command', 'defaults', 'schedules', 'mainAgent', 'name', 'description'].includes(k)) return false;
  return true;
}

const findEntry = (data, abs) => (data.projects || []).findIndex((p) => (p.path || p) === abs);
const asEntry = (p) => (typeof p === 'string' ? { path: p } : p);
// what an approval stores: the full signature + the legacy one (read by older processes) + which legacy value the full
// one was taken with (an older process that re-approves changes only commandSig → the full one is re-derived)
const sigFields = (config, sig = commandSignature(config)) => {
  const legacy = legacyCommandSignature(config);
  return sig == null ? {} : { commandSig: legacy, approvedSig: sig, approvedSigLegacy: legacy };
};
const stripSig = ({ commandSig, approvedSig, approvedSigLegacy, agentSig, agentParts, ...rest }) => rest;
/** the signature the approval window shows and approveProject checks – domek.json + the agent files. */
export const shownSignature = (dir, config) => `${commandSignature(config)}+${agentSignature(dir, config)}`;

/**
 * Registers a folder. An explicit add (domek init, "a" on the dashboard, domek in the folder, Add folder) removes
 * it from the ignore list. A NEW entry is approved right away only when its domek.json runs nothing on its own
 * (isTrivialConfig), is the one the user approved before removing the folder, or approve=true; otherwise it waits for
 * approval like a folder found by discovery (explicit=false): the schedule does not run until the user has seen the tasks.
 * approve=true also approves an existing entry (pending, or changed) – only for deliberate approvals; sig = the
 * signature of what the user was shown (refused when the file changed since).
 * history=true – a folder found in the agents' history (discovery, src/discover.js): never taken off the ignore
 * list (like explicit=false), but checked like an explicit add – with no config and no agent files (hooks, MCP servers)
 * it is a project right away (nothing runs without a config), with either it waits for approval. Its entry has
 * source "history" and no addedAt (an old folder is not "newly added" – the left column's 7-day rule, 105 / 172).
 * → true when the entry was added.
 */
export function registerProject(dir, { explicit = true, approve = false, sig = null, history = false } = {}) {
  const abs = canon(dir);
  if (isAssistantFolder(abs)) {
    // 173 e2: never a project – approving it pins its domek.json
    if (approve) {
      const cur = commandSignature(fileConfig(abs).config || {});
      if (sig != null && sig !== cur && !String(sig).startsWith(`${cur}+`)) throw new Error('the Assistant\'s domek.json changed since it was shown – review it again');
      setAssistantPin(cur);
    }
    return false;
  }
  if (history) return registerHistoryProjects([abs]).length > 0;
  // the files are read before the lock; under it only the entry is merged into the current list
  const fc = explicit ? fileConfig(abs) : { exists: true, config: null };
  // no file yet = an empty one: a file domek.sh writes next re-pins it (saveConfig), one written by anything else waits
  const eff = fc.exists ? fc.config : {};
  const cur = commandSignature(eff);
  // the agent files (hooks, env, MCP servers…) are part of what is approved
  const agent = explicit ? agentState(abs, eff) : null;
  const curFull = agent ? `${cur}+${agent.sig}` : cur;
  if (approve && sig != null && sig !== curFull) throw new Error(`${path.basename(projectConfigPath(abs))} or the project's Claude Code settings changed since they were shown – review them again`);
  const approvedFields = { approved: true, ...sigFields(eff, cur), ...(agent ? agentFields(agent) : {}) };
  let added = false;
  mutateProjects((data) => {
    let dirty = false;
    if (explicit && data.ignored?.includes(abs)) {
      data.ignored = data.ignored.filter((p) => p !== abs);
      dirty = true;
    }
    const i = findEntry(data, abs);
    if (i < 0) {
      const noAgent = agent && !Object.keys(agent.parts).length;
      const t = data.trusted?.[abs];
      const trustedBefore = cur != null && t != null && (String(t).includes('+') ? t === curFull : t === cur && noAgent);
      const trusted = explicit && (approve || ((!fc.exists || isTrivialConfig(fc.config)) && noAgent) || trustedBefore);
      data.projects.push({ path: abs, addedAt: new Date().toISOString(), ...(trusted ? approvedFields : { approved: false }) });
      dirty = added = true;
    } else if (approve) {
      data.projects[i] = { ...stripSig(asEntry(data.projects[i])), ...approvedFields };
      dirty = true;
    }
    if (data.trusted?.[abs] && (approve || added)) {
      delete data.trusted[abs];
      dirty = true;
    }
    return dirty;
  });
  return added;
}

/**
 * 116/121: folders found in the agents' history (discovery), registered with one write. Folders already on the list or
 * hidden are skipped. A folder with no config and no agent files is a project right away, otherwise it waits for approval
 * (see registerProject). → the folders added.
 */
export function registerHistoryProjects(dirs) {
  const snap = readJson(projectsFile(), { projects: [] });
  const skip = new Set([...(snap.projects || []).map((p) => p?.path || p), ...(snap.ignored || [])]);
  const entries = [];
  for (const abs of new Set(dirs.map(canon))) {
    if (skip.has(abs) || isAssistantFolder(abs)) continue;
    const fc = fileConfig(abs);
    const eff = fc.exists ? fc.config : {};
    const agent = agentState(abs, eff);
    const trusted = !fc.exists && !Object.keys(agent.parts).length;
    entries.push({ path: abs, source: 'history', ...(trusted ? { approved: true, ...sigFields(eff, commandSignature(eff)), ...agentFields(agent) } : { approved: false }) });
  }
  const added = [];
  if (!entries.length) return added;
  mutateProjects((data) => {
    for (const e of entries) {
      if (findEntry(data, e.path) >= 0 || data.ignored?.includes(e.path)) continue;
      data.projects.push(e);
      added.push(e.path);
    }
    return added.length > 0;
  });
  return added;
}

/** Folders waiting for approval (found by discovery) – [{ path, … }]. They are also in listProjects()/hub.dirs(). */
export function pendingProjects() {
  return (readJson(projectsFile(), { projects: [] }).projects || []).map(asEntry).filter((p) => p.approved === false);
}

// store.listRuns asks this for every project on every refresh – cached by the stat of projects.json and of the
// project's domek.json (the same check as the engine: projectApproval with the file's command signature)
const approvalCache = new Map();
const statKey = (p) => {
  try {
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return '-';
  }
};
/**
 * A project waiting for approval – found by discovery, or its commands changed since it was approved: its history is
 * read without side effects (store.listRuns). Folders not on the list (used explicitly) are not waiting.
 */
export function awaitingApproval(dir) {
  const pk = statKey(projectsFile());
  if (pk === '-') return false;
  // also the agent files (hooks, MCP servers) the last check read
  const agentKey = (files) => files.map(statKey).join(',');
  const c = approvalCache.get(dir);
  const key = `${homeDir()}|${pk}|${statKey(projectConfigPath(dir))}|${c ? agentKey(c.files) : ''}`;
  if (c && c.key === key) return c.value;
  let value = false;
  let files = [];
  try {
    const config = fileConfig(dir).config;
    files = agentFiles(dir, config);
    value = !projectApproval(dir, config).approved;
  } catch {}
  if (approvalCache.size > 500) approvalCache.clear();
  approvalCache.set(dir, { key: `${homeDir()}|${statKey(projectsFile())}|${statKey(projectConfigPath(dir))}|${agentKey(files)}`, value, files });
  return value;
}

/**
 * Approves a project (registers it if needed). sig = the signature of the file the user was shown (pendingInfo, the
 * CLI list): refused when the file changed since. Without sig: the file as it is now (CLI `projects approve`).
 */
export function approveProject(dir, sig = null) {
  registerProject(dir, { explicit: true, approve: true, sig });
}

/**
 * Whether the project's schedule may run. cfg = the raw config the caller loaded (or a signature string, or null =
 * nothing to compare). Returns { approved, reason } – reason: "new" (found automatically or added with tasks the user
 * has not seen) "command-changed" (the file changed outside domek.sh since the approval) or "agent-changed" (088: hooks, env, helpers
 * or MCP servers in .claude/settings*.json / .mcp.json changed since the approval).
 * Entries from before approvals existed count as approved and are pinned on first check; entries approved before
 * 075 e2 (only the command list pinned) move to the full signature silently while that command list still matches.
 */
export function projectApproval(dir, cfg) {
  const r = configApproval(dir, cfg);
  if (!r.approved) return r;
  // the project's Claude Code files – hooks, env, helpers, plugins (.claude/settings*.json), MCP servers (.mcp.json)
  const abs = canon(dir);
  const data = readJson(projectsFile(), { projects: [] });
  const i = findEntry(data, abs);
  if (i < 0) return r;
  const p = asEntry(data.projects[i]);
  const st = agentState(abs, cfg && typeof cfg === 'object' ? cfg : fileConfig(abs).config);
  if (p.agentSig === undefined) {
    // approved before 088: what is there now is taken as approved (no mass re-approval after an update)
    try {
      mutateProjects((fresh) => {
        const j = findEntry(fresh, abs);
        if (j < 0 || asEntry(fresh.projects[j]).agentSig !== undefined) return false;
        fresh.projects[j] = { ...asEntry(fresh.projects[j]), ...agentFields(st) };
        return true;
      });
    } catch {}
    return r;
  }
  if (p.agentSig !== st.sig) return { approved: false, reason: 'agent-changed' };
  return r;
}

function configApproval(dir, cfg) {
  const abs = canon(dir);
  const data = readJson(projectsFile(), { projects: [] });
  const i = findEntry(data, abs);
  if (i < 0) return isAssistantFolder(abs) ? assistantApproval(cfg) : { approved: true, reason: null }; // not on the list: used explicitly (domek run, --dir)
  const p = asEntry(data.projects[i]);
  if (p.approved === false) return { approved: false, reason: 'new' };
  const isCfg = cfg && typeof cfg === 'object';
  const sig = isCfg ? commandSignature(cfg) : typeof cfg === 'string' ? cfg : null;
  // pins the signature on the current entry – only while it is still the one read above (not approved / changed
  // meanwhile by another process)
  const save = () => {
    try {
      mutateProjects((fresh) => {
        const j = findEntry(fresh, abs);
        if (j < 0) return false;
        const e = asEntry(fresh.projects[j]);
        if (e.approved === false || e.commandSig !== p.commandSig || e.approvedSig !== p.approvedSig || e.approvedSigLegacy !== p.approvedSigLegacy) return false;
        fresh.projects[j] = { ...e, approved: true, ...sigFields(cfg, sig) };
        return true;
      });
    } catch {}
  };
  // the config file of an approved project is gone – nothing runs, nothing to approve. The approved signature is
  // kept (e1b): the same file back (git checkout there and back) needs no new approval, any other content waits again
  const goneFile = () => !fileConfig(abs).exists;
  if (p.approvedSig && p.approvedSigLegacy === p.commandSig) {
    if (sig != null && p.approvedSig !== sig) return goneFile() ? { approved: true, reason: null } : { approved: false, reason: 'command-changed' };
    return { approved: true, reason: null };
  }
  if (p.commandSig === undefined) {
    if (isCfg) save();
    return { approved: true, reason: null };
  }
  // approved before e2 (or re-approved by an older process): only the command list is pinned
  if (sig == null) return { approved: true, reason: null };
  if (!isCfg || legacyCommandSignature(cfg) !== p.commandSig) return goneFile() ? { approved: true, reason: null } : { approved: false, reason: 'command-changed' };
  save();
  return { approved: true, reason: null };
}

/**
 * The project's raw domek.json only when it is exactly the file the user approved – for settings that loosen a guard
 * (guard.allowPushTo), where "not on the list = used explicitly" or a silent pin of an old entry would let an agent
 * grant itself the exception. Read-only: never pins or migrates an entry.
 * → { config: object | null, approved: boolean, reason: null | 'no-file' | 'not-registered' | 'pending' | 'changed' }
 * (config is the raw file in every case it could be read; use it only when approved is true).
 */
export function approvedFileConfig(dir) {
  const abs = canon(dir);
  const fc = fileConfig(abs);
  const config = fc.config || null;
  if (!config) return { config: null, approved: false, reason: 'no-file' };
  const data = readJson(projectsFile(), { projects: [] });
  const i = findEntry(data, abs);
  if (i < 0) return { config, approved: false, reason: 'not-registered' };
  const p = asEntry(data.projects[i]);
  if (p.approved === false) return { config, approved: false, reason: 'pending' };
  if (!p.approvedSig || p.approvedSigLegacy !== p.commandSig || p.approvedSig !== commandSignature(config)) return { config, approved: false, reason: 'changed' };
  return { config, approved: true, reason: null };
}

/**
 * the Claude Code command a new session / chat of the project starts with – the file's "command" only while the
 * project is approved (a planted or changed domek.json must not pick the program that runs), else the default.
 */
export function approvedCommand(dir, config) {
  if (!config?.command) return defaultCommand();
  try {
    return projectApproval(dir, config).approved ? String(config.command) : defaultCommand();
  } catch {
    return defaultCommand();
  }
}

/**
 * domek.sh itself wrote the project's domek.json (a form, a toggle, `domek add`, auto-pause…). When the file
 * before the write was the approved one, the approval moves to the new content; a file already changed outside domek.sh
 * stays waiting (an unrelated toggle must not approve a planted task). before/after = raw configs (before null = no file).
 */
export function repinAfterSave(dir, before, after) {
  const abs = canon(dir);
  const data = readJson(projectsFile(), { projects: [] });
  const i = findEntry(data, abs);
  if (i < 0 && isAssistantFolder(abs)) {
    // 173 e2: domek.sh wrote the Assistant's domek.json – the pin follows only from approved content
    const next = commandSignature(after);
    if (next == null || !assistantApproval(before ?? {}).approved) return false;
    setAssistantPin(next);
    return true;
  }
  if (i < 0) return false;
  const p = asEntry(data.projects[i]);
  if (p.approved === false) return false;
  const next = commandSignature(after);
  if (next == null || (p.approvedSig === next && p.approvedSigLegacy === p.commandSig)) return false;
  if (!projectApproval(abs, before ?? {}).approved) return false;
  let done = false;
  mutateProjects((fresh) => {
    // projectApproval may have pinned / migrated the entry; another process may have removed or reset it
    const j = findEntry(fresh, abs);
    if (j < 0 || asEntry(fresh.projects[j]).approved === false) return false;
    fresh.projects[j] = { ...asEntry(fresh.projects[j]), approved: true, ...sigFields(after, next) };
    return (done = true);
  });
  return done;
}

/**
 * domek.sh itself wrote one of the agent files (domek mcp install → .mcp.json). beforeSig = agentSignature() taken
 * just before the write: when that was the approved state, the approval moves to the new content.
 */
export function repinAgentFiles(dir, beforeSig) {
  const abs = canon(dir);
  const data = readJson(projectsFile(), { projects: [] });
  const i = findEntry(data, abs);
  if (i < 0) return false;
  const p = asEntry(data.projects[i]);
  if (p.approved === false || !beforeSig || p.agentSig !== beforeSig) return false;
  const st = agentState(abs);
  let done = false;
  mutateProjects((fresh) => {
    const j = findEntry(fresh, abs);
    const e = j < 0 ? null : asEntry(fresh.projects[j]);
    if (!e || e.approved === false || e.agentSig !== beforeSig) return false;
    fresh.projects[j] = { ...e, ...agentFields(st) };
    return (done = true);
  });
  return done;
}

/** Removes from the list. ignore=true (default) – discovery won't add it again. */
export function unregisterProject(dir, { ignore = true, auto = false } = {}) {
  const abs = canon(dir);
  let removed = null;
  mutateProjects((data) => {
    // an automatic removal (discovery) by older code than the registry's – left to the newer process
    if (auto && (Number(data.registryVersion) || 0) > REGISTRY_VERSION) return false;
    removed = data.projects.find((p) => (p.path || p) === abs) || null;
    data.projects = data.projects.filter((p) => (p.path || p) !== abs);
    if (ignore) data.ignored = [...new Set([...(data.ignored || []), abs])];
    // the approved content is remembered – adding the folder back with the same file needs no new approval
    const e = removed && asEntry(removed);
    if (e && e.approved !== false && e.approvedSig && e.approvedSigLegacy === e.commandSig) {
      data.trusted = { ...(data.trusted || {}), [abs]: e.agentSig ? `${e.approvedSig}+${e.agentSig}` : e.approvedSig };
      const keys = Object.keys(data.trusted);
      for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete data.trusted[k];
    }
    return true;
  });
  return removed ? asEntry(removed) : null; // Undo puts this exact entry back (approval and command signature kept)
}

/** Undo of unregisterProject – the removed entry back as it was, off the ignore list. */
export function restoreProjectEntry(entry) {
  const abs = canon(entry.path);
  mutateProjects((data) => {
    data.projects = data.projects.filter((p) => (p.path || p) !== abs);
    data.projects.push({ ...entry, path: abs });
    data.ignored = (data.ignored || []).filter((p) => p !== abs);
    return true;
  });
}

export function globalConfig() {
  return readJson(path.join(homeDir(), 'config.json'), {});
}

/** Changes ~/.domek/config.json (other keys are kept). The file is private (0600): it may hold the serve token. */
export function updateGlobalConfig(fn) {
  const p = path.join(homeDir(), 'config.json');
  return withFileLock(p, () => updateGlobalConfigLocked(p, fn)); // read → change → write by one process at a time
}
function updateGlobalConfigLocked(p, fn) {
  let cfg = {};
  let text = null;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`cannot read ${p}: ${e.message}`);
  }
  // a broken file is never replaced (it may hold settings the user wants back) – they fix or delete it
  if (text != null && text.trim()) {
    try {
      cfg = JSON.parse(text);
    } catch (e) {
      throw new Error(`${p} is not valid JSON (${e.message}) – fix or delete it, then try again`);
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`${p} must hold a JSON object – fix or delete it, then try again`);
  }
  fn(cfg);
  writeJson(p, cfg, 0o600);
  return cfg;
}

/** Default CLI command:$DOMEK_CLAUDE_BIN > ~/.domek/config.json "command" > "claude". */
export function defaultCommand() {
  return envVar('CLAUDE_BIN') || globalConfig().command || DEFAULT_COMMAND;
}

/** "npx @anthropic-ai/claude-code --foo" → ["npx", "@anthropic-ai/claude-code", "--foo"] (handles quotes). */
export function splitCommand(cmd) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(cmd || '')))) out.push(m[1] ?? m[2] ?? m[3]);
  return out.length ? out : [DEFAULT_COMMAND];
}

/** Whether the command's first word can be found (path or PATH). */
export function commandExists(cmd) {
  const bin = splitCommand(cmd)[0].replace(/^~(?=\/)/, os.homedir());
  if (bin.includes('/')) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}
