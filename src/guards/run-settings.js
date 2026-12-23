// the per-run `--settings` file of an automation run of Claude Code (`claude -p`, src/runner.js) and the state of
// its deferred approval. 095 adds its deny rules here (runSettings → permissions.deny).
//
// Deferred approval (defer + --resume, https://code.claude.com/docs/en/hooks.md "Defer a tool call for later"):
// what "needs approval" is decided by Claude Code itself, never guessed here – a call that runs today must never be
// held. src/defer-hook.js is hooked to three events:
//   PermissionRequest  – in -p a call that would prompt is denied (nobody can answer): the hook remembers the call
//                        (tool + input hash, asked.json) and denies it with "call it again exactly as it was";
//   PermissionDenied   – auto mode's classifier refused the call: the same, with retry: true;
//   PreToolUse         – a remembered call → "defer": the run ends with stop_reason "tool_deferred" and
//                        deferred_tool_use, the call is written to pending.json (here, in ~/.domek – the card reads
//                        it from there, never from the project). After the user's decision (decision.json, bound to the
//                        hash of what the card showed, used once) the run is resumed (`claude -p --resume`, no prompt)
//                        and the hook answers that call allow / deny. Anything else: no output (Claude decides).
// Not hooked: bypassPermissions (nothing is asked) and plan (nothing runs); a user's own --settings / --bare in the
// task's command wins (no per-run settings at all). dontAsk denies without PermissionRequest – stays as it was.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { homeDir, privateDir } from '../core/registry.js';
import { envVar } from '../core/brand.js';
import { AGENT_FILE_NAMES, AGENT_DIR_NAMES } from './guard-commands.js';
import { dataInProject, projectOutboxPath } from '../core/migrate.js';

export const DEFER_HOOK_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'defer-hook.js');
/** Claude Code keeps a session 30 days (cleanupPeriodDays) – a deferred call cannot be resumed after that. */
export const DEFER_EXPIRE_MS = 30 * 24 * 3600 * 1000;
/** How many times one call (tool + input) is sent back with "call it again" in one run. */
export const DEFER_NUDGES = 2;
export const DEFER_MODES_OFF = new Set(['bypassPermissions', 'plan']);
const RUN_ID_RE = /^[\w-][\w.-]*$/;

export function runSettingsDir(runId, create = false) {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) throw new Error('invalid run id');
  const d = path.join(homeDir(), 'run-settings', runId);
  return create ? privateDir(d) : d;
}
const file = (runId, name) => path.join(runSettingsDir(runId), name);
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
function writeAtomic(p, obj) {
  const tmp = `${p}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, p);
}
const shq = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/** A stable hash of one tool call: tool name + input with sorted keys. */
export function callHash(tool, input) {
  const norm = (v) => (Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : v);
  return createHash('sha256').update(`${String(tool || '')}\n${JSON.stringify(norm(input ?? {}))}`).digest('hex').slice(0, 32);
}

/** Does this run get the per-run settings (deferred approval)? Claude only, not in bypass / plan, not over the user's own --settings / --bare. */
export function deferEnabled(run, argv = []) {
  if (!run || run.agent !== 'claude' || run.kind === 'session') return false;
  if (DEFER_MODES_OFF.has(run.permissionMode)) return false;
  return !argv.some((a) => /^--(settings|bare)(=|$)/.test(String(a)));
}

/**
 * does this run get the per-run settings at all? The night guards (src/guard-commands.js) and the protection of
 * the agent files go into every automation run of Claude – bypassPermissions and plan included (deny rules and a
 * PreToolUse deny hold in every mode) – except over the user's own --settings / --bare (only one --settings is used).
 */
export function runSettingsEnabled(run, argv = []) {
  if (!run || run.agent !== 'claude' || run.kind === 'session') return false;
  return !argv.some((a) => /^--(settings|bare)(=|$)/.test(String(a)));
}

/** The folders a run's guards treat as "the project": the project and the task's cwd (when it is elsewhere). */
export function guardRoots(projectDir, run) {
  return [...new Set([projectDir, run?.cwd].filter(Boolean).map((d) => path.resolve(d)))];
}

export function hookCommand(runId, { execPath = process.execPath, roots = [], agentFiles = false, outbox = null, readOnly = false } = {}) {
  const env = ['ELECTRON_RUN_AS_NODE=1', `DOMEK_HOME=${shq(envVar('HOME') || homeDir())}`];
  const extra = [...roots.map((r) => `--root ${shq(r)}`), ...(agentFiles ? ['--agent-files'] : []), ...(outbox ? [`--outbox ${shq(outbox)}`] : []), ...(readOnly ? ['--read-only'] : [])];
  return `${env.join(' ')} exec ${shq(execPath)} ${shq(DEFER_HOOK_SCRIPT)} --run ${runId}${extra.length ? ` ${extra.join(' ')}` : ''}`;
}

/** 234: a readOnly run's deny rules (besides the hook): no built-in tool that writes files. */
export const READ_ONLY_DENY = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

/** Claude Code's absolute path rule: //Users/me/x (a single "/" would be relative to the settings file). */
const ruleAbs = (p) => `//${p.replace(/^\/+/, '')}`;

/**
 * deny rules for the file tools on the agent's files (Edit rules cover every built-in tool that edits files;
 * Write is listed too, as tested in r24). Bash is left to the hook: a matching deny rule would stop it before the hook
 * could record what was blocked.
 */
export function agentFileDenyRules(roots, zenoHome = homeDir()) {
  const pats = [];
  for (const r of roots) {
    for (const f of AGENT_FILE_NAMES) pats.push(ruleAbs(path.join(r, f)));
    for (const d of AGENT_DIR_NAMES) pats.push(ruleAbs(path.join(r, d, '**')));
  }
  if (zenoHome) pats.push(ruleAbs(path.join(path.resolve(zenoHome), '**')));
  return [...new Set(pats)].flatMap((p) => [`Edit(${p})`, `Write(${p})`]);
}

/**
 * The settings object of a run. defer (089): PreToolUse + PermissionRequest + PermissionDenied; otherwise (bypass,
 * plan) only PreToolUse for the night guards. 095: permissions.deny on the agent files unless the task has
 * allowAgentFiles: true.
 */
export function runSettings(run, { execPath, projectDir = null, defer = !DEFER_MODES_OFF.has(run?.permissionMode) } = {}) {
  const roots = guardRoots(projectDir, run);
  const agentFiles = run?.allowAgentFiles === true;
  // the run's own outbox in ~/.domek-outbox/ (data outside the project) – the only place there the night
  // guard lets it write; it is not under the deny rule of ~/.domek/** below (a deny always wins over --add-dir)
  const outbox = projectDir && !dataInProject(projectDir) ? path.join(projectOutboxPath(projectDir), run.id) : null;
  const readOnly = run?.readOnly === true; // 234: the hook refuses everything but reading (src/guards/read-only.js)
  const hook = [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand(run.id, { execPath, roots, agentFiles, outbox, readOnly }), timeout: 15 }] }];
  const out = { hooks: defer ? { PreToolUse: hook, PermissionRequest: hook, PermissionDenied: hook } : { PreToolUse: hook } };
  const deny = [...(!agentFiles && roots.length ? agentFileDenyRules(roots) : []), ...(readOnly ? READ_ONLY_DENY : [])];
  if (deny.length) out.permissions = { deny };
  return out;
}

/** Writes ~/.domek/run-settings/<runId>/settings.json (again at every leg) → its path. */
export function writeRunSettings(run, opts = {}) {
  runSettingsDir(run.id, true);
  const p = file(run.id, 'settings.json');
  writeAtomic(p, runSettings(run, opts));
  return p;
}

// ---- state of the hook (one run) ----
export const readAsked = (runId) => readJson(file(runId, 'asked.json')) || {};
export const readRefused = (runId) => readJson(file(runId, 'refused.json')) || [];
export const readApproved = (runId) => readJson(file(runId, 'approved.json')) || [];
/** Drops a decision that no longer fits the deferred call (so it never resumes a run for nothing). */
export function dropDecision(runId) {
  try {
    fs.unlinkSync(file(runId, 'decision.json'));
  } catch {}
}
/** The call the hook deferred: { toolUseId, tool, input, hash, at } (null: none). */
export const readPending = (runId) => {
  try {
    return readJson(file(runId, 'pending.json'));
  } catch {
    return null;
  }
};
export const readDecision = (runId) => {
  try {
    return readJson(file(runId, 'decision.json'));
  } catch {
    return null;
  }
};

/** PermissionRequest / PermissionDenied: remember the call → true while it may still be sent back ("call it again"). */
export function noteAsked(runId, hash, now = new Date()) {
  runSettingsDir(runId, true);
  // the user said no – Claude's own denial, no new card; the user said yes once – never a second card for it (if
  // Claude still refuses an approved call, e.g. auto mode's classifier after the hook's allow, that refusal stands)
  if (readRefused(runId).includes(hash) || readApproved(runId).includes(hash)) return false;
  const asked = readAsked(runId);
  const n = (asked[hash]?.n || 0) + 1;
  asked[hash] = { n, at: now.toISOString() };
  writeAtomic(file(runId, 'asked.json'), asked);
  return n <= DEFER_NUDGES;
}

/**
 * PreToolUse → { decision: 'allow'|'deny'|'defer', reason } or null (no output: Claude's own flow).
 * A user's decision bound to this very call (hash) is used once.
 */
export function preToolDecision(runId, ev, now = new Date()) {
  const tool = String(ev?.tool_name || '');
  if (!tool) return null;
  const hash = callHash(tool, ev.tool_input);
  const d = readDecision(runId);
  if (d && d.hash === hash && (d.decision === 'allow' || d.decision === 'deny')) {
    try {
      fs.unlinkSync(file(runId, 'decision.json'));
    } catch {}
    try {
      fs.unlinkSync(file(runId, 'pending.json'));
    } catch {}
    const asked = readAsked(runId);
    delete asked[hash];
    writeAtomic(file(runId, 'asked.json'), asked);
    if (d.decision === 'deny') {
      writeAtomic(file(runId, 'refused.json'), [...readRefused(runId), hash].slice(-200));
      return { decision: 'deny', reason: 'The user denied this action in domek.sh. Do not try it again; finish the task without it or explain what is missing.' };
    }
    writeAtomic(file(runId, 'approved.json'), [...readApproved(runId), hash].slice(-200));
    return { decision: 'allow', reason: 'approved by the user in domek.sh' };
  }
  if (readRefused(runId).includes(hash) || readApproved(runId).includes(hash) || !readAsked(runId)[hash]) return null;
  writeAtomic(file(runId, 'pending.json'), { toolUseId: ev.tool_use_id || null, tool, input: ev.tool_input ?? {}, hash, at: now.toISOString() });
  return { decision: 'defer', reason: 'waiting for the user’s approval in domek.sh' };
}

/** The user's answer to the deferred call (hash = what the card showed). */
export function writeDecision(runId, hash, decision, now = new Date()) {
  runSettingsDir(runId, true);
  writeAtomic(file(runId, 'decision.json'), { hash, decision, at: now.toISOString() });
}

/** One resume per deferred call: the claim file of the call's hash is created once. */
export function claimDeferResume(runId, hash) {
  try {
    fs.writeFileSync(file(runId, `resume-${hash}.claim`), String(process.pid), { flag: 'wx', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

// ---- 095: what the night guards blocked (one run, read by src/guard-files.js after each leg) ----
export function noteGuardBlock(runId, entry, now = new Date()) {
  runSettingsDir(runId, true);
  const p = file(runId, 'guard-log.json');
  const log = readJson(p) || [];
  log.push({ ...entry, at: now.toISOString() });
  writeAtomic(p, log.slice(-100));
}
/** The blocked calls since the last read (the log is emptied). */
export function takeGuardLog(runId) {
  let p;
  try {
    p = file(runId, 'guard-log.json');
  } catch {
    return [];
  }
  const log = readJson(p);
  try {
    fs.unlinkSync(p);
  } catch {}
  return Array.isArray(log) ? log : [];
}

/** The run is over (not waiting for an approval): its hook state goes. */
export function clearRunSettings(runId) {
  try {
    fs.rmSync(runSettingsDir(runId), { recursive: true, force: true });
  } catch {}
}
