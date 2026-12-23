// Project config file: <project>/domek.json
// Edited by hand, by an AI or from the TUI. Unknown fields are preserved.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseSchedule } from './schedule.js';
import { allowPushEntry } from '../guards/guard-commands.js';
import { defaultCommand, globalConfig, updateGlobalConfig, fileConfig, repinAfterSave } from './registry.js';
import { envVar, CONFIG_NAME, LEGACY_CONFIG_NAMES } from './brand.js';
import {
  AGENTS,
  TASK_AGENTS,
  CHAT_AGENTS,
  AGENT_LABELS,
  reviewAgentFor,
  defaultHermesCommand,
  defaultAntigravityCommand,
  defaultCodexCommand,
  agentDefaultCommand,
  agentFreeModel,
  isAgentId,
} from '../agents/meta.js';
import { projectConfigPath, hasProjectConfig, projectConfigExists, configInProject, inProjectConfigPath, externalConfigPath, ensureExternalProjectDir, migrateProject } from './migrate.js';

export { CONFIG_NAME, hasProjectConfig, projectConfigExists, configInProject, AGENTS, TASK_AGENTS, CHAT_AGENTS, AGENT_LABELS, reviewAgentFor, defaultHermesCommand, defaultAntigravityCommand, defaultCodexCommand };
export const MODEL_ALIASES = ['haiku', 'sonnet', 'opus', 'fable'];
export const isKnownModel = (m) => !m || MODEL_ALIASES.includes(m) || /^claude-[a-z0-9.\-]+(\[1m\])?$/.test(m) || m === 'default';
export const PERMISSION_MODES = ['auto', 'acceptEdits', 'dontAsk', 'plan', 'default', 'bypassPermissions'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const ID_RE = /^[a-z0-9._-]+$/;
export const DEFAULTS = { agent: 'claude', permissionMode: 'auto', model: null, effort: null, verify: true, verifyModel: 'haiku', timeoutMin: 60 };

// Declared outputs / inputs of an automation: what a run must deliver and what it needs from a human.
export const OUTPUT_TYPES = ['file', 'text', 'json'];
export const INPUT_TYPES = ['file', 'text', 'choice'];
export const IO_NAME_RE = /^[a-z0-9_-]{1,64}$/;
/** How long request_input waits for an answer before the run ends as "waiting_input" (minutes). */
export const INPUT_WAIT_DEFAULT = 10;
/** ~/.domek/config.json "inputWaitMinutes", else 10. */
export function globalInputWait() {
  try {
    const v = globalConfig().inputWaitMinutes;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  } catch {}
  return INPUT_WAIT_DEFAULT;
}

/** A number from the global config in [min, max], 0 = off; anything else (missing, text, out of range) → def. */
function globalNumber(key, def, min, max) {
  let v;
  try {
    v = globalConfig()[key];
  } catch {
    return def;
  }
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) return def;
  if (n === 0) return 0;
  return n >= min && n <= max ? n : def;
}
/** 069 H: an automation that failed this many times in a row is turned off (paused) – 0 = never. */
export const PAUSE_AFTER_ERRORS_DEFAULT = 5;
export const globalPauseAfterErrors = () => Math.floor(globalNumber('pauseAfterErrors', PAUSE_AFTER_ERRORS_DEFAULT, 1, 1000));
/** Chats (031): an open chat counts as "Active" for this long after its last activity (minutes). */
export const CHAT_ACTIVE_DEFAULT = 30;
export const chatActiveMinutes = () => globalNumber('chatActiveMinutes', CHAT_ACTIVE_DEFAULT, 1, 1440);
/** Chats (031): an open chat with no activity for this long is ended like "End session" (hours, 0 = never). */
export const CHAT_AUTO_END_DEFAULT = 0; // 0 = never by default – a person ends a chat
export const chatAutoEndHours = () => globalNumber('chatAutoEndHours', CHAT_AUTO_END_DEFAULT, 1, 24 * 90);
/**
 * a terminal session asleep (its process stopped after terminalIdleMinutes, woken on open / a message) for this
 * many days ends for real – summarized, moves from Active to Recent, Continue still works (days, 0 = never).
 * default 0 = never – a session ends only when a person ends it; a value set by hand still works.
 * DOMEK_SESSION_EXPIRE_MS overrides it (tests).
 */
export const SESSION_EXPIRE_DEFAULT = 0;
export function sessionExpireDays() {
  const ms = Number(envVar('SESSION_EXPIRE_MS'));
  if (Number.isFinite(ms) && ms > 0) return ms / 86_400_000;
  return globalNumber('sessionExpireDays', SESSION_EXPIRE_DEFAULT, 1, 365);
}
/**
 * sessions end only when a person ends them. Once per home: values of terminalIdleMinutes / sessionExpireDays /
 * chatAutoEndHours written before (064 Settings, by hand) are turned off (0 = never) and the mark is saved – after that
 * a value set again (Settings → Sessions, by hand) is kept. Called when the serve / daemon / TUI / app starts.
 * → true when it changed something.
 */
export const AUTO_END_OFF_MARK = 'autoEndOff';
export function turnOffAutoEndOnce() {
  try {
    if (globalConfig()[AUTO_END_OFF_MARK]) return false;
    let changed = false;
    updateGlobalConfig((cfg) => {
      for (const k of ['terminalIdleMinutes', 'sessionExpireDays', 'chatAutoEndHours']) {
        if (cfg[k] !== undefined && Number(cfg[k]) !== 0) {
          cfg[k] = 0;
          changed = true;
        }
      }
      cfg[AUTO_END_OFF_MARK] = '071';
      return cfg;
    });
    return changed;
  } catch {
    return false; // a broken config.json is never replaced (updateGlobalConfig)
  }
}
/** the project journal gets a new entry at most this often (hours; ~/.domek/config.json, 0 = off everywhere). */
export const JOURNAL_HOURS_DEFAULT = 3;
export const journalHours = () => globalNumber('journalHours', JOURNAL_HOURS_DEFAULT, 0.25, 24 * 30);
/**
 * 169: the Claude model that writes the project journal (~/.domek/config.json "journalModel", default haiku) – used when
 * the project's main agent is Claude Code, or when the journal falls back to it. Hermes writes with its own default model.
 * An unknown name (a typo) → haiku.
 */
export function journalModel() {
  try {
    const v = globalConfig().journalModel;
    if (typeof v === 'string' && v.trim() && v.trim() !== 'default' && isKnownModel(v.trim())) return v.trim();
  } catch {}
  return 'haiku';
}
/**
 * 237: a small model (journalModel, haiku) checks whether the last message of a live Claude Code session asks the user
 * something when the heuristic says it does not (src/notify/asks-model.js) – ~/.domek/config.json "asksModel": false
 * turns it off (on by default; DOMEK_NO_ASKS_MODEL=1 too).
 */
export function asksModelSetting() {
  try {
    return globalConfig().asksModel !== false;
  } catch {
    return true;
  }
}
/** runs started over MCP (domek mcp, run_task) per hour, all projects together (0 = no limit). */
export const MCP_RUNS_PER_HOUR_DEFAULT = 20;
export const mcpRunsPerHour = () => globalNumber('mcpRunsPerHour', MCP_RUNS_PER_HOUR_DEFAULT, 1, 100000);
/** domek.json "journal": false turns the project journal off (on by default). */
export const journalEnabled = (config) => !(config && config.journal === false);
/**
 * top-level "allowPaidApi": true – automations of this project may run on an API key (ANTHROPIC_API_KEY,
 * apiKeyHelper, Console login) or on extra usage; anything else (missing, "true", 1) = no – such a run is stopped
 * (src/billing.js). Part of the approved file (registry.commandSignature): an agent cannot grant it unnoticed.
 */
export const paidApiAllowed = (config) => !!config && config.allowPaidApi === true;

/**
 * domek.json "guard": { "allowPushTo": ["owner/repo", …] } – UNUSED since 233: it let a live session push main / master
 * past the session guard, which now protects only ~/.domek (git is left to Claude Code's own permissions); automation
 * runs never read it. Still parsed and validated so existing files stay valid (and checkCommand still knows the rule).
 * Entries: "owner/repo" (GitHub), "host/owner/repo" or a git URL, normalized to "host/owner/repo". Anything else is
 * dropped. → [] when not set.
 */
export function guardAllowPushTo(config) {
  const raw = config && typeof config === 'object' ? config.guard?.allowPushTo : null;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const e of raw) {
    const p = allowPushEntry(e);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}
/**
 * the project's main agent – the one check domek runs on and Apply / Discuss sessions start with.
 * domek.json "mainAgent" ("claude" | "hermes" | "antigravity" – reviewed by Claude, reviewAgentFor), else ~/.domek/config.json "mainAgent", else Claude Code.
 * Anything else (a typo, a number) is ignored – the next level decides.
 */
export function globalMainAgent() {
  try {
    const v = globalConfig().mainAgent;
    if (AGENTS.includes(v)) return v;
  } catch {}
  return 'claude';
}
export const mainAgentOf = (config) => (config && AGENTS.includes(config.mainAgent) ? config.mainAgent : globalMainAgent());
/** Sets (or with null removes – back to the global default) domek.json "mainAgent". */
export function setMainAgent(projectDir, agent) {
  if (agent != null && !AGENTS.includes(agent)) throw new Error(`unknown agent "${String(agent).slice(0, 20)}" (allowed: ${AGENTS.join(', ')})`);
  updateConfig(projectDir, (c) => {
    if (agent == null) delete c.mainAgent;
    else c.mainAgent = agent;
  });
}
/** the port of `domek serve` without --port, also of the one the daemon / app start (0 = any free port). */
export const SERVE_PORT_DEFAULT = 7788;
export function servePort() {
  const n = globalNumber('servePort', SERVE_PORT_DEFAULT, 1, 65535);
  return Number.isInteger(n) ? n : SERVE_PORT_DEFAULT;
}
/** the daemon and the desktop app keep a `domek serve` (127.0.0.1, token) running – "autoServe": false stops that. */
export function autoServe() {
  try {
    return globalConfig().autoServe !== false;
  } catch {
    return true;
  }
}

/**
 * a live claude in a terminal of the app / `domek serve` asks its permission questions also in Messages and
 * the Inbox (a PermissionRequest hook given by --settings) – "terminalApprovals": false = only in the terminal.
 */
export function terminalApprovals() {
  try {
    return globalConfig().terminalApprovals !== false;
  } catch {
    return true;
  }
}

/**
 * may an agent over MCP (domek-control, `answer`) Allow / Deny a permission question of a session it talks
 * to? ~/.domek/config.json "mcpApprovals": true – off by default (the user decides those). "Always" never over MCP.
 */
export function mcpApprovals() {
  try {
    return globalConfig().mcpApprovals === true;
  } catch {
    return false;
  }
}

/**
 * outputs: [{ name, type, required, description }], inputs: [{ name, type, required, description, options?, askBeforeStart?,
 * value?, path? }] → { list, errs }. value / path = an input given up front ("pinned": a text/choice value, a file
 * relative to the project).
 */
export function normalizeIO(raw, kind) {
  const errs = [];
  if (raw === undefined || raw === null) return { list: [], errs };
  if (!Array.isArray(raw)) return { list: [], errs: [`${kind} must be a list`] };
  const types = kind === 'outputs' ? OUTPUT_TYPES : INPUT_TYPES;
  const seen = new Set();
  const list = [];
  raw.forEach((x, i) => {
    const o = typeof x === 'string' ? { name: x } : x && typeof x === 'object' ? x : null;
    if (!o) return errs.push(`${kind}[${i}]: expected { "name": … }`);
    const name = String(o.name ?? '');
    if (!IO_NAME_RE.test(name)) return errs.push(`${kind}[${i}]: invalid name "${name.slice(0, 40)}" (allowed: a-z 0-9 _ -)`);
    if (seen.has(name)) return errs.push(`${kind}: duplicate name "${name}"`);
    seen.add(name);
    const type = o.type ?? (kind === 'outputs' ? 'file' : 'text');
    if (!types.includes(type)) errs.push(`${kind} "${name}": unknown type "${type}" (allowed: ${types.join(', ')})`);
    const e = { name, type, required: o.required !== false, description: typeof o.description === 'string' ? o.description : '' };
    if (o.required !== undefined && typeof o.required !== 'boolean') errs.push(`${kind} "${name}": required must be true or false`);
    if (kind === 'inputs') {
      if (type === 'choice') {
        const opts = Array.isArray(o.options) ? o.options.filter((v) => typeof v === 'string' && v.trim()).map(String) : [];
        if (!opts.length) errs.push(`inputs "${name}": type "choice" needs "options" (a list of texts)`);
        e.options = opts;
      }
      e.askBeforeStart = o.askBeforeStart === true;
      if (o.askBeforeStart !== undefined && typeof o.askBeforeStart !== 'boolean') errs.push(`inputs "${name}": askBeforeStart must be true or false`);
      if (typeof o.value === 'string') e.value = o.value;
      if (typeof o.path === 'string' && o.path) e.path = o.path;
    }
    list.push(e);
  });
  return { list, errs };
}

// Files pinned to an automation: "files": ["templates/report.docx", …] – paths relative to the
// project, listed in the prompt of every run (src/taskfiles.js). Files uploaded through the app live in
// .domek/files/<taskId>/ and need no entry here.
export const PINNED_FILES_MAX = 50;

/** Lexical check of one pinned path (no project folder needed). → error text | null */
export function pinnedPathLexError(p) {
  if (typeof p !== 'string' || !p.trim()) return 'expected a path (text)';
  if (p.includes('\0')) return 'invalid path';
  if (path.isAbsolute(p) || /^~(\/|$)/.test(p) || /^[a-zA-Z]:[\\/]/.test(p)) return `"${p.slice(0, 80)}": use a path relative to the project folder`;
  const norm = path.normalize(p);
  if (norm === '..' || norm.startsWith(`..${path.sep}`)) return `"${p.slice(0, 80)}" is outside the project folder`;
  return null;
}

/**
 * The same + realpath (a symlink must not lead out of the project) – used when the config is written from the app /
 * CLI. A path that does not exist (yet) passes – a run warns about it. → error text | null
 */
export function pinnedPathError(projectDir, p) {
  const lex = pinnedPathLexError(p);
  if (lex) return lex;
  let root;
  let real;
  try {
    root = fs.realpathSync.native(projectDir);
  } catch {
    return 'no such project folder';
  }
  try {
    real = fs.realpathSync.native(path.resolve(projectDir, p));
  } catch {
    return null;
  }
  if (real !== root && !real.startsWith(root + path.sep)) return `"${p.slice(0, 80)}" leads outside the project folder`;
  return null;
}

/** "files" of a task → { list, errs } */
export function normalizeFiles(raw) {
  if (raw === undefined || raw === null) return { list: [], errs: [] };
  if (!Array.isArray(raw)) return { list: [], errs: ['files must be a list of paths relative to the project'] };
  const errs = [];
  const list = [];
  for (const p of raw) {
    const e = pinnedPathLexError(p);
    if (e) errs.push(`files: ${e}`);
    else if (!list.includes(p)) list.push(p);
  }
  if (list.length > PINNED_FILES_MAX) errs.push(`files: at most ${PINNED_FILES_MAX} paths`);
  return { list, errs };
}

/** The CLI of a task agent other than Claude Code (whose command is the project's "command"). */
export const agentCommand = (agent) => (agent !== 'claude' && isAgentId(agent) ? agentDefaultCommand(agent) : null);

/**
 * domek.json in the project folder (or the old zenobot.json / cc-scheduler.json while the project is not migrated
 * yet – src/migrate.js), else (112) ~/.domek/projects/<slug>-<hash>/domek.json.
 */
export function configPath(projectDir) {
  return projectConfigPath(projectDir);
}

export function slugify(name) {
  const s = String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || 'task';
}

export function emptyConfig(command) {
  return {
    ...(command ? { command } : {}),
    $comment:
      'domek.sh: scheduled prompts for Claude Code. "schedule" field: "daily 9:00", "weekdays 8:30", "mon,fri 10:00", "every 30m", "once 2026-12-01 09:00" or cron "0 9 * * *". Full reference: domek.sh README. "command" – a Claude Code–compatible CLI (default: claude).',
    defaults: { permissionMode: DEFAULTS.permissionMode },
    schedules: [],
  };
}

/**
 * Loads the config. Returns { config, error, schedules } where schedules are normalized entries
 * with the fields { id, name, schedule, prompt, enabled, model, permissionMode, effort, catchUp, parsed, error }.
 */
export function loadConfig(projectDir) {
  const p = configPath(projectDir);
  // no file / an empty file = {} – the same raw object the approval signature is taken from (registry.fileConfig)
  if (!fs.existsSync(p)) return { exists: false, config: { schedules: [] }, schedules: [], error: null };
  let text;
  try {
    text = fs.readFileSync(p, 'utf8');
  } catch (e) {
    return { exists: true, config: null, schedules: [], error: `cannot read: ${e.message}` };
  }
  let config;
  try {
    config = text.trim() ? JSON.parse(text) : {};
  } catch (e) {
    return { exists: true, config: null, schedules: [], error: `invalid JSON in ${CONFIG_NAME}: ${e.message}` };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { exists: true, config: null, schedules: [], error: `${CONFIG_NAME}: expected an object { "schedules": [...] }` };
  }
  if (!Array.isArray(config.schedules)) config.schedules = [];
  return { exists: true, config, schedules: normalize(config), error: null };
}

export function normalize(config) {
  const defaults = { ...DEFAULTS, ...(config.defaults || {}) };
  const seen = new Set();
  return config.schedules.map((raw, index) => {
    const s = raw && typeof raw === 'object' ? raw : {};
    let id = s.id ? String(s.id) : slugify(s.name);
    let base = id;
    for (let i = 2; seen.has(id); i++) id = `${base}-${i}`;
    seen.add(id);
    const agent = s.agent ?? defaults.agent ?? 'claude';
    const claudeCommand = config.command || defaultCommand();
    const entry = {
      index,
      id,
      name: s.name ? String(s.name) : id,
      schedule: s.schedule ?? '',
      prompt: typeof s.prompt === 'string' ? s.prompt : '',
      timeoutMin: s.timeoutMin ?? defaults.timeoutMin,
      enabled: s.enabled !== false,
      model: s.model ?? defaults.model ?? null,
      permissionMode: s.permissionMode ?? defaults.permissionMode,
      effort: s.effort ?? defaults.effort ?? null,
      catchUp: s.catchUp === true,
      verify: s.verify ?? defaults.verify,
      verifyModel: s.verifyModel ?? defaults.verifyModel,
      check: s.check ?? null,
      cwd: s.cwd ?? null,
      // started by POST /hooks/… on the daemon (see src/hooks.js); "schedule" is then optional
      webhook: s.webhook === true,
      agent,
      // the top-level "command" is the Claude Code CLI; a Hermes / Antigravity / Codex task uses its own "command"
      // or "hermes" / "agy" / "codex"
      command: s.command || agentCommand(agent) || claudeCommand,
      // the verifier always runs on Claude Code, whatever agent ran the task
      claudeCommand,
      outputs: [],
      inputs: [],
      files: [],
      inputWaitMinutes: s.inputWaitMinutes ?? defaults.inputWaitMinutes ?? globalInputWait(),
      // 069 H: turned off after this many failures in a row (0 = never); task → "defaults" → ~/.domek/config.json → 5
      pauseAfterErrors: s.pauseAfterErrors ?? defaults.pauseAfterErrors ?? globalPauseAfterErrors(),
      // the run may change the agent's files (domek.json, AGENTS.md, CLAUDE.md, .agents/, .claude/settings*.json,
      // .mcp.json) – otherwise they are protected and put back after the run
      allowAgentFiles: (s.allowAgentFiles ?? defaults.allowAgentFiles ?? false) === true,
      // 234: "only reading" – Claude Code gets only Read, Grep, Glob and read-only git commands (src/sessions/run-args.js)
      readOnly: s.readOnly === true,
      // 234: scheduled runs before this time are skipped, not missed (the undo window of a just-added automation)
      notBefore: typeof s.notBefore === 'string' ? s.notBefore : null,
      parsed: null,
      error: null,
    };
    const errs = [];
    for (const kind of ['outputs', 'inputs']) {
      const r = normalizeIO(s[kind], kind);
      entry[kind] = r.list;
      errs.push(...r.errs);
    }
    const f = normalizeFiles(s.files);
    entry.files = f.list;
    errs.push(...f.errs);
    if (typeof entry.inputWaitMinutes !== 'number' || !Number.isFinite(entry.inputWaitMinutes) || entry.inputWaitMinutes < 0) {
      errs.push(`inputWaitMinutes must be a number of minutes ≥ 0, got ${JSON.stringify(entry.inputWaitMinutes)}`);
    }
    if (!Number.isInteger(entry.pauseAfterErrors) || entry.pauseAfterErrors < 0) {
      errs.push(`pauseAfterErrors must be a whole number ≥ 0 (0 = never pause), got ${JSON.stringify(entry.pauseAfterErrors)}`);
    }
    // the id names files in .domek/runs/ – no slashes, dots-only paths or uppercase
    if (!ID_RE.test(id) || /^\.+$/.test(id)) errs.push(`invalid id "${id}" (allowed: a-z 0-9 . _ -)`);
    if (s.webhook !== undefined && typeof s.webhook !== 'boolean') errs.push('webhook must be true or false');
    const noSchedule = entry.schedule == null || String(entry.schedule).trim() === '';
    if (!(entry.webhook && noSchedule)) {
      try {
        entry.parsed = parseSchedule(String(entry.schedule));
      } catch (e) {
        errs.push(`schedule: ${e.message}${entry.webhook ? '' : ' (or "webhook": true for a task started only by HTTP requests)'}`);
      }
    }
    if (s.prompt !== undefined && typeof s.prompt !== 'string') errs.push('prompt must be text (a string)');
    else if (!entry.prompt.trim()) errs.push('missing prompt');
    if (!PERMISSION_MODES.includes(entry.permissionMode)) {
      errs.push(`unknown permissionMode "${entry.permissionMode}" (allowed: ${PERMISSION_MODES.join(', ')})`);
    }
    if (entry.effort != null && entry.effort !== '' && !EFFORTS.includes(entry.effort)) errs.push(`unknown effort "${entry.effort}" (allowed: ${EFFORTS.join(', ')})`);
    if (typeof entry.timeoutMin !== 'number' || !Number.isFinite(entry.timeoutMin) || entry.timeoutMin < 0) {
      errs.push(`timeoutMin must be a number of minutes ≥ 0 (0 = no limit), got ${JSON.stringify(entry.timeoutMin)}`);
    }
    const aaf = s.allowAgentFiles ?? defaults.allowAgentFiles;
    if (aaf !== undefined && typeof aaf !== 'boolean') errs.push(`allowAgentFiles must be true or false, got ${JSON.stringify(aaf)}`);
    if (s.readOnly !== undefined && typeof s.readOnly !== 'boolean') errs.push(`readOnly must be true or false, got ${JSON.stringify(s.readOnly)}`);
    else if (entry.readOnly && agent !== 'claude') errs.push('readOnly works with Claude Code only (agent "claude")');
    else if (entry.readOnly && /(^|\s)--(settings|bare)(=|\s|$)/.test(String(entry.command || ''))) errs.push('readOnly cannot be enforced with its own --settings / --bare in "command" – remove them');
    if (s.notBefore !== undefined && (typeof s.notBefore !== 'string' || Number.isNaN(Date.parse(s.notBefore)))) errs.push(`notBefore must be a date and time (ISO), got ${JSON.stringify(s.notBefore)}`);
    if (!TASK_AGENTS.includes(agent)) errs.push(`unknown agent "${agent}" (allowed: ${TASK_AGENTS.join(', ')})`);
    // Hermes takes provider model names (e.g. "anthropic/claude-sonnet-4.6"), Antigravity its own slugs (`agy models`), Codex OpenAI's,
    // so only Claude's are checked
    if (agentFreeModel(agent)) {
      if (entry.model != null && typeof entry.model !== 'string') errs.push('model must be text (a string)');
    } else if (!isKnownModel(entry.model)) errs.push(`unknown model "${entry.model}" (allowed: ${MODEL_ALIASES.join(', ')} or a full claude-… name)`);
    if (!isKnownModel(entry.verifyModel)) errs.push(`unknown verifyModel "${entry.verifyModel}"`);
    entry.error = errs.length ? errs.join('; ') : null;
    // a warning does not stop the task (nor fail `domek list`)
    entry.warning =
      entry.webhook && entry.permissionMode === 'bypassPermissions'
        ? 'webhook + permissionMode "bypassPermissions": the request body comes from outside and may try to steer the agent (prompt injection) – it would run with no permission checks; prefer "auto" or "dontAsk"'
        : null;
    return entry;
  });
}

/** Atomic write (tmp + rename). domek.json (an old zenobot.json / cc-scheduler.json is renamed first when possible). */
export function saveConfig(projectDir, config, opts = {}) {
  // the file as it was before this write – the approval follows domek.sh's own write only from the approved content
  const before = fileConfig(projectDir);
  if (!fs.existsSync(projectDir)) throw new Error(`project folder does not exist: ${projectDir}`);
  let p;
  if (opts.inProject === true || configInProject(projectDir)) {
    // not migrated yet (an old-version process still runs the project): keep writing the file it reads
    p = migrateProject(projectDir) ? path.join(projectDir, CONFIG_NAME) : configPath(projectDir);
  } else {
    // no domek.json in the folder – the config lives in ~/.domek/projects/<slug>-<hash>/
    ensureExternalProjectDir(projectDir);
    // an old domek.json there becomes domek.json first (deferred while an old process runs the project –
    // then externalConfigPath still names the old file, the one it reads)
    migrateProject(projectDir);
    p = externalConfigPath(projectDir);
  }
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n');
  fs.renameSync(tmp, p);
  if (opts.repin !== false && (before.config || !before.exists)) {
    try {
      repinAfterSave(projectDir, before.config, JSON.parse(JSON.stringify(config)));
    } catch {}
  }
}

/**
 * Modifies the config freshly read from disk (so changes made in the meantime are not overwritten). opts.repin = false
 * (may be set by fn): the write needs a new approval (clone of a task with its own command into another project).
 */
export function updateConfig(projectDir, fn, opts = {}) {
  const { config, error } = loadConfig(projectDir);
  if (error) throw new Error(error);
  fn(config, opts);
  saveConfig(projectDir, config, opts);
}

/**
 * Puts the values of a task form (desktop/web/TUI/`domek add`) onto a raw file entry `next` (mutated and returned).
 * Shared by upsertSchedule and the clone (src/clone.js): fields not shown by the form stay as they are.
 */
/** 069 K: what a task of this config gets when it does not set the field itself (the form's placeholders). */
export function formInherited(config) {
  const d = config?.defaults || {};
  return {
    timeoutMin: d.timeoutMin ?? DEFAULTS.timeoutMin,
    pauseAfterErrors: d.pauseAfterErrors ?? globalPauseAfterErrors(),
    inputWaitMinutes: d.inputWaitMinutes ?? globalInputWait(),
    verifyModel: d.verifyModel ?? DEFAULTS.verifyModel,
  };
}

export function applyFormValues(next, values, config) {
  next.name = values.name;
  next.schedule = values.schedule;
  next.prompt = values.prompt;
  if (values.enabled !== undefined) next.enabled = values.enabled;
  if (values.verify === false) next.verify = false;
  else if (values.verify === true) delete next.verify;
  // only callers that show the field pass it (the desktop form); the TUI form leaves the file value alone
  if (values.catchUp === true) next.catchUp = true;
  else if (values.catchUp === false) delete next.catchUp;
  // written only when it differs from the project's defaults.agent ("claude" when not set)
  if (values.agent !== undefined) {
    if (values.agent && values.agent !== (config.defaults?.agent || 'claude')) next.agent = values.agent;
    else delete next.agent;
  }
  for (const k of ['model', 'permissionMode', 'effort', 'check']) {
    if (values[k]) next[k] = values[k];
    else delete next[k];
  }
  // 069 K: fields only the app's form passes (undefined = keep the file's value); a value equal to what the task
  // inherits ("defaults", ~/.domek/config.json, built-in) is not written – 0 is a real value (no limit / never)
  const inherited = formInherited(config);
  for (const k of ['timeoutMin', 'pauseAfterErrors', 'inputWaitMinutes', 'verifyModel']) {
    if (values[k] === undefined) continue;
    if (values[k] === null || values[k] === '' || values[k] === inherited[k]) delete next[k];
    else next[k] = values[k];
  }
  if (values.cwd !== undefined) {
    if (values.cwd) next.cwd = values.cwd;
    else delete next.cwd;
  }
  if (values.webhook === true) next.webhook = true;
  else if (values.webhook === false) delete next.webhook;
  // 234: only the new-automation chat passes these (undefined = keep the file's value)
  if (values.readOnly === true) next.readOnly = true;
  else if (values.readOnly === false) delete next.readOnly;
  if (typeof values.notBefore === 'string') next.notBefore = values.notBefore;
  else if (values.notBefore === null) delete next.notBefore;
  // declared outputs / inputs (028): only the app's editor passes them (already normalized); [] removes the field
  for (const k of ['outputs', 'inputs']) {
    if (values[k] === undefined) continue;
    if (Array.isArray(values[k]) && values[k].length) next[k] = values[k];
    else delete next[k];
  }
  // files pinned by path (022 e2): only callers that show the field pass it; [] removes it
  if (values.files !== undefined) {
    if (Array.isArray(values.files) && values.files.length) next.files = values.files;
    else delete next.files;
  }
  return next;
}

/** Throws when a pinned path of this raw entry is invalid or leads outside the project (realpath). */
export function checkPinnedFiles(projectDir, entry) {
  if (entry.files === undefined) return;
  const f = normalizeFiles(entry.files);
  if (f.errs.length) throw new Error(f.errs.join('; '));
  for (const p of f.list) {
    const e = pinnedPathError(projectDir, p);
    if (e) throw new Error(`files: ${e}`);
  }
}

/** Replaces the "files" list of a task (domek files add/rm, the app) – checked with checkPinnedFiles. */
export function setPinnedFiles(projectDir, id, files) {
  let found = false;
  updateConfig(projectDir, (config) => {
    const idx = normalize(config).findIndex((s) => s.id === id);
    if (idx < 0) return;
    found = true;
    const entry = config.schedules[idx];
    if (files.length) entry.files = files;
    else delete entry.files;
    checkPinnedFiles(projectDir, entry);
  });
  if (!found) throw new Error(`no task with id "${id}"`);
}

/** Entry to write to the file: only fields set by the user, unknown fields preserved. */
export function upsertSchedule(projectDir, originalId, values) {
  let savedId = null;
  updateConfig(projectDir, (config) => {
    const list = config.schedules;
    const norm = normalize(config);
    const idx = originalId ? norm.findIndex((s) => s.id === originalId) : -1;
    const existing = idx >= 0 ? list[idx] : {};
    const taken = new Set(norm.filter((_, i) => i !== idx).map((s) => s.id));
    let id = existing.id || slugify(values.name);
    for (let i = 2, b = id; taken.has(id); i++) id = `${b}-${i}`;
    const next = applyFormValues({ ...existing, id }, values, config);
    if (values.files !== undefined) checkPinnedFiles(projectDir, next);
    if (idx >= 0) list[idx] = next;
    else list.push(next);
    savedId = id;
  });
  return savedId;
}

export function removeSchedule(projectDir, id) {
  updateConfig(projectDir, (config) => {
    const norm = normalize(config);
    const idx = norm.findIndex((s) => s.id === id);
    if (idx >= 0) config.schedules.splice(idx, 1);
  });
}

export function setEnabled(projectDir, id, enabled) {
  updateConfig(projectDir, (config) => {
    const norm = normalize(config);
    const idx = norm.findIndex((s) => s.id === id);
    if (idx >= 0) config.schedules[idx].enabled = enabled;
  });
}

/**
 * moves the project's config between the project folder (to = "project": domek.json there, can be committed)
 * and ~/.domek/projects/<slug>-<hash>/ (to = "home": nothing in the folder). The content is copied byte for byte,
 * so the approval (a signature of the content) stays. The data folder is not moved (an existing .domek/ in the
 * project stays in use). → { from, to, moved } (moved false = it was already there).
 */
export function moveConfig(projectDir, to) {
  if (to !== 'project' && to !== 'home') throw new Error('where to: "project" or "home"');
  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) throw new Error(`project folder does not exist: ${projectDir}`);
  const inside = inProjectConfigPath(projectDir);
  const outside = externalConfigPath(projectDir);
  const write = (p, text) => {
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, p);
  };
  if (to === 'project') {
    if (inside) return { from: inside, to: inside, moved: false };
    const text = fs.existsSync(outside) ? fs.readFileSync(outside, 'utf8') : JSON.stringify(emptyConfig(), null, 2) + '\n';
    const dest = path.join(projectDir, CONFIG_NAME);
    write(dest, text);
    try {
      fs.unlinkSync(outside);
    } catch {}
    return { from: outside, to: dest, moved: true };
  }
  if (!inside) return { from: outside, to: outside, moved: false };
  const text = fs.readFileSync(inside, 'utf8');
  ensureExternalProjectDir(projectDir);
  write(outside, text); // an older outside file was hidden behind the project's one – the project's wins
  // every config name in the folder goes (an old zenobot.json / cc-scheduler.json left behind would win again)
  const removed = [];
  const tracked = [];
  for (const n of [CONFIG_NAME, ...LEGACY_CONFIG_NAMES]) {
    const p = path.join(projectDir, n);
    if (!fs.existsSync(p)) continue;
    if (gitTracked(projectDir, n)) tracked.push(p);
    fs.unlinkSync(p);
    removed.push(p);
  }
  const out = { from: inside, to: outside, moved: true, removed, tracked };
  if (tracked.length) out.warning = `${tracked.map((p) => path.basename(p)).join(', ')} was tracked by git – its removal is a change to commit (or the next checkout brings it back into the folder)`;
  return out;
}

/** True when `name` in projectDir is tracked by git (its removal shows up as a change to commit). */
function gitTracked(projectDir, name) {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', name], { cwd: projectDir, stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** where the project's config is – { where: "project" | "home", path, exists }. */
export function configLocation(projectDir) {
  const inside = inProjectConfigPath(projectDir);
  const p = inside || externalConfigPath(projectDir);
  return { where: inside ? 'project' : 'home', path: p, exists: !!inside || fs.existsSync(p) };
}

/**
 * Finds the project dir: the nearest ancestor with domek.json (or an old zenobot.json / cc-scheduler.json), or – 112 –
 * one whose config lives in ~/.domek/projects/; otherwise cwd.
 */
export function findProjectDir(start = process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    if (projectConfigExists(dir)) return dir; // never migrates: this runs for every command, wherever it starts
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(start);
    dir = up;
  }
}
