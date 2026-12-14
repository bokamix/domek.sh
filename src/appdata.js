// Plain-JSON snapshots and actions for the app UI (desktop window and `domek serve` in a browser), built from the
// same modules as the TUI (no Electron here, so it can be tested with node --test). Dates are ISO strings, labels
// are preformatted like in the TUI.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { projectStats, outcome } from './hub.js';
import { dataPath, listRuns, readRun, readStream, deleteRun, runFile, markStopRequested, takeStopMark, loadState, saveRun, loadAcceptedNotes, saveAcceptedNotes, isAcceptedNote } from './store.js';
import { moveConfig, configLocation, setEnabled, CONFIG_NAME, configPath, emptyConfig, saveConfig, updateConfig, upsertSchedule, removeSchedule, loadConfig, PERMISSION_MODES, MODEL_ALIASES, AGENTS, TASK_AGENTS, AGENT_LABELS, defaultAntigravityCommand, defaultHermesCommand } from './config.js';
import { adapterOf, agentOf, agentList, isAgentId } from './agents/index.js';
import * as registry from './registry.js';
import { commandExists, defaultCommand, registerProject, unregisterProject, restoreProjectEntry, fileConfig, isTrivialConfig, projectApproval, agentItems, commandSignature } from './registry.js';
import { approvalView } from './approval-view.js';
import { agentState, missingAgentMessage, findBin, AGENT_SETUP } from './agents.js';
import { daemonPid } from './daemon.js';
import { cloneSchedule, copyName } from './clone.js';
import { describeSchedule, formatWhen, nextRun, parseSchedule } from './schedule.js';
import { transcriptLines } from './transcript.js';
import { commandParts, resumeCommand, resumeArgv, noSessionReason, stopRun as stopProcess, deferredCall, deferExpired, decideDeferred } from './runner.js';
import { sessionPlan, branchPlan, newSessionId, defaultSessionAgent, continuePlan, sessionTitleOf, claudeTranscriptPath, fromClaudeTranscript, titlePrompt, finishSession as finishSessionEntry, hostState } from './session.js';
import * as chat from './chat.js';
import { pendingRequests, decide, readTerminalMeta, terminalApprovals, describe as describeCall } from './approve.js';
import * as external from './external.js';
import { installSkill, addWithClaudePrompt, improveWithClaudePrompt, ADD_WITH_CLAUDE_ARGS } from './skill.js';
import { envVar } from './brand.js';
import { externalNames, claudeNameArgs } from './names.js';
import { renameSession } from './rename.js';
import { inboxItems, runIOInfo } from './io.js';
import { learnStamp } from './learn.js';
import { normalizeIO, checkPinnedFiles, formInherited, isKnownModel } from './config.js';
import { chatActiveMinutes, journalEnabled, journalHours, journalModel, mainAgentOf, globalMainAgent, setMainAgent, reviewAgentFor } from './config.js';
import { journalView, requestJournal, requestBackfill, sourceGroups, sourceTitle, journalTimeline, journalTimelineAll, journalWriter } from './journal.js';
import { reviewView, startReview, reviewAct } from './review.js';
import { runFacts, foldMissed, taskState, similarNotes, runVerdict } from './autostate.js';
import { agentHealth, checkTonight } from './preflight.js';
import { billingItems } from './billing.js';
import * as assistant from './assistant.js';
import { assistantRaw, assistantDir, isAssistantDir } from './assistant-env.js';
import { armDraftWatchers } from './assistant-watch.js';
import { unreadMarks, setUnreadMark } from './unread-marks.js';
import { usageView } from './usage.js';

/** 184: tokens and cost – today / 7 days / 30 days, by project and by agent (src/usage.js; fresh: skip the memo). */
export const usageFor = (opts) => usageView({ fresh: !!(opts && typeof opts === 'object' && opts.fresh) });
export { isAssistantDir } from './assistant-env.js';
/** 173 e2: the one spelling of the Assistant's folder the automations' data is keyed by. */
export const homeKey = () => assistantRaw();
/** 174: the project label of everything that comes from the Assistant's folder (the Inbox's automations). */
export const HOME_LABEL = 'Inbox · Assistant';
/**
 * 174: the engine of the Inbox's automations when its runs may be shown (it exists, its domek.json is not waiting for
 * approval – like a project's, nothing of it is trusted then). null otherwise.
 */
function homeEngine(hub) {
  try {
    const e = hub.syncAssistant?.() || null;
    return e && !e.pending ? e : null;
  } catch {
    return null;
  }
}

// ---------- guards: only registered projects, only real run files ----------

/** Is dir one of the hub's projects (exact canonical path, as listed by snapshot)? */
export const isKnown = (hub, dir) => typeof dir === 'string' && hub.dirs().includes(dir);

/** The engine of a registered project – never creates one (hub.get would start a scheduler for any folder). */
export function engineOf(hub, dir) {
  if (isAssistantDir(dir)) {
    // 173 e2: the Inbox's automations – the Assistant's folder (created on first use), its own engine
    assistantDir();
    const e = hub.engineAt?.(dir);
    if (!e) throw new Error('the Assistant\'s automations are not available here');
    if (e.checkApproval()) throw new Error('the Assistant\'s domek.json changed outside domek.sh – approve it in the Inbox first');
    return e;
  }
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  const e = hub.engines.get(dir);
  if (!e) throw new Error('the project folder does not exist'); // every existing folder has an engine, with a config or not
  return e;
}

const RUN_ID = /^[\w-][\w.-]{0,199}$/;
export const validRunId = (id) => typeof id === 'string' && RUN_ID.test(id);

/**
 * A run by id, or null. The id must look like a file name, and the file named after it (<id>.json) must hold that
 * id – so a value taken from a run file's content never selects (or deletes) another path.
 */
export function findRun(dir, runId) {
  if (!validRunId(runId)) return null;
  try {
    if (JSON.parse(fs.readFileSync(runFile(dir, runId, 'json'), 'utf8'))?.id !== runId) return null;
  } catch {
    return null;
  }
  return listRuns(dir).find((x) => x.id === runId) || null;
}

/** ps etime ("[[dd-]hh:]mm:ss") → ms, or null. */
export function parseEtime(s) {
  const m = String(s || '')
    .trim()
    .match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  return ((((Number(m[1]) || 0) * 24 + (Number(m[2]) || 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000;
}

/**
 * Is run.pid still the process of this run? Pids get reused: the process must have started around the run's start
 * (from 5 min before to 1 min after). Unknown (no ps, bad pid) → false, so nothing unrelated is ever signalled.
 */
export function pidBelongsToRun(run, now = Date.now()) {
  const pid = Number(run?.pid);
  const runStart = Date.parse(run?.startedAt);
  if (!Number.isInteger(pid) || pid <= 1 || !Number.isFinite(runStart)) return false;
  let age;
  try {
    age = parseEtime(execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return false;
  }
  if (age == null) return false;
  const started = now - age;
  return started >= runStart - 5 * 60_000 && started <= runStart + 60_000;
}

// ---------- projects waiting for approval (found by discovery) ----------
// Expected from registry.js (task 004): pendingProjects() → [path | { path }], approveProject(dir).
// Both are looked up at call time, so the UI works with or without them.

export const canApprove = () => typeof registry.approveProject === 'function';

function pendingDirs() {
  try {
    const list = typeof registry.pendingProjects === 'function' ? registry.pendingProjects() : [];
    return (list || []).map((p) => (typeof p === 'string' ? p : p?.path)).filter(Boolean);
  } catch {
    return [];
  }
}

const iso = (d) => (d ? new Date(d).toISOString() : null);
const when = (d, now) => (d ? formatWhen(new Date(d), now) : null);

/**
 * Where a history entry comes from (the marker in the list): a run of a task – "schedule" (also catch-up), "manual",
 * "webhook" – or a session – "chat", "terminal" (built-in terminal), "external" (started outside domek).
 */
export function runSource(r) {
  if (r.kind === 'session') return r.mode === 'chat' ? (r.external ? 'chat-external' : 'chat') : r.agent === 'shell' ? 'shell' : 'terminal';
  if (r.trigger === 'manual') return 'manual';
  if (r.trigger === 'webhook') return 'webhook';
  return 'schedule';
}

/** An external session (external.js) as a history row – same fields as runSummary, kind "external". */
function externalSummary(x, now, names = null, schedules = null) {
  const named = names && Object.prototype.hasOwnProperty.call(names, x.sessionId) ? names[x.sessionId] : null;
  return {
    id: `ext-${x.agent}-${x.sessionId}`,
    kind: 'external',
    mode: null,
    chatOpen: null,
    source: 'external',
    scheduleId: null,
    // a name the user gave it (names.js, .domek/names.json) wins over the first prompt
    name: named || x.title,
    nameLocked: !!named,
    outcome: x.active ? 'running' : 'done',
    status: x.active ? 'running' : 'success',
    trigger: 'external',
    startedAt: x.startedAt,
    finishedAt: x.lastAt,
    lastAt: x.lastAt,
    when: when(x.lastAt, now),
    agent: x.agent,
    costUsd: null,
    summary: x.summary || '',
    sessionId: x.sessionId,
    active: !!x.active,
    messages: x.messages ?? null,
    hermesSource: x.hermesSource || null,
    // 069 L: started by a script / cron / another scheduler (claude -p): "Run from elsewhere", grouped by job; dupOf =
    // the automation of this project with the same prompt. helper: domek.sh's own "With Claude" session (add / improve).
    headless: !!x.headless,
    group: x.group || null,
    dupOf: x.headless && schedules ? external.sameJobAs(x.prompt, schedules) : null,
    helper: x.helper || null,
  };
}

/** Runs (newest start first) + external sessions placed by their last activity. */
function withExternal(dir, runs, now, fold = null, schedules = null) {
  let ext = [];
  try {
    ext = external.listExternal(dir, { known: external.knownSessionIds(runs), now: now.getTime() });
  } catch {}
  // 069 H: a missed record caught up by a catch-up run is that run's part, not a row of its own
  const rows = runs.filter((r) => !fold?.hidden.has(r.id)).map((r) => runSummary(r, now, fold));
  if (!ext.length) return rows;
  const names = externalNames(dir);
  const out = [];
  let i = 0;
  for (const x of ext) {
    while (i < rows.length && (rows[i].startedAt || '') >= (x.lastAt || '')) out.push(rows[i++]);
    out.push(externalSummary(x, now, names, schedules));
  }
  return out.concat(rows.slice(i));
}

/**
 * One history row. 069 H fields (runs of automations; null on sessions): state, delivered, note, reason, error,
 * resultLine, catchUp, missedCount, sleptMin, durationMs – see autostate.runFacts. fold: foldMissed(runs) (missedCount of
 * a catch-up that absorbed its missed record).
 */
export function runSummary(r, now, fold = null) {
  const v = r.verify?.state === 'done' ? r.verify : null;
  const recap = r.recap?.state === 'done' ? r.recap.summary : null;
  const facts = r.kind === 'session' ? null : runFacts(r, fold);
  return {
    ...(facts ? { facts } : {}),
    id: r.id,
    kind: r.kind === 'session' ? 'session' : 'run',
    mode: r.mode === 'chat' ? 'chat' : null,
    chatOpen: r.mode === 'chat' ? !!r.chat?.open : null,
    source: runSource(r),
    scheduleId: r.scheduleId,
    name: r.name,
    nameLocked: !!r.nameLocked,
    outcome: outcome(r),
    status: r.status,
    trigger: r.trigger || null,
    // who started it – an agent over MCP ({ by: "mcp", client, run, task }); null = the user / schedule / webhook
    origin: r.origin?.by === 'mcp' ? r.origin : r.via === 'mcp' ? { by: 'mcp' } : null,
    startedAt: r.startedAt || null,
    finishedAt: r.finishedAt || null,
    when: when(r.startedAt, now),
    agent: r.agent || 'claude',
    costUsd: r.costUsd ?? null,
    // who paid for the run – subscription / API key (…) / extra usage (src/billing.js)
    ...(r.billing?.label ? { billing: { label: r.billing.label, kind: r.billing.kind || null, overage: !!r.billing.overage, blocked: !!r.billing.blocked } } : {}),
    summary: recap ?? (v && v.status !== 'done' && v.summary ? v.summary : r.status === 'success' ? r.result || '' : r.error || r.result || ''),
    // a session's title for the page's last fallback – a live terminal's first prompt, else "Claude · 14:32"
    ...(r.kind === 'session' ? { title: r.status === 'running' && !r.nameLocked && !r.prompt && r.sessionId ? oneLineTitle(liveSessionPrompt(r.sessionId, r.agent)) || sessionTitleOf(r) : sessionTitleOf(r) } : {}),
  };
}

/** Header + sidebar: daemon, discovery, every registered project with ✓/⚠/✗ counts. */
export function snapshot(hub, now = new Date()) {
  const added = registry.projectAddedAt();
  const projects = hub.dirs().map((dir) => {
    const st = projectStats(dir, hub.engines.get(dir), now);
    return {
      dir,
      name: path.basename(dir),
      exists: st.exists, // the folder is there (a config file is optional)
      hasConfig: !!st.hasConfig,
      configError: st.configError || null,
      pending: !!st.pending, // found automatically or its command changed – waits for approval, schedule not running
      schedules: st.schedules,
      enabled: st.enabled,
      invalid: st.invalid,
      runs: st.runs,
      done: st.done,
      warning: st.warning,
      error: st.error,
      missed: st.missed,
      stopped: st.stopped || 0, // 069 H: Stops by the user – never in error / recent.error
      active: st.active,
      recent: st.recent || { warning: 0, error: 0 }, // ⚠ / ✗ of the last 7 days (the left column)
      lastProblem: st.lastProblem || null,
      lastActivity: st.lastActivity || null, // newest run / session / chat turn – the left column's 48 h split
      addedAt: added.get(dir) || null, // a folder added in the last 48 h stays in the left column's short list
      owner: st.owner || null,
      pending: !!(st.pending || hub.engines.get(dir)?.pending),
      next: iso(st.next),
      nextLabel: when(st.next, now),
      last: st.last ? runSummary(st.last, now) : null,
    };
  });
  for (const dir of pendingDirs()) {
    const known = projects.find((p) => p.dir === dir);
    if (known) known.pending = true;
    else projects.push({ dir, name: path.basename(dir), pending: true, exists: fs.existsSync(dir), hasConfig: fs.existsSync(configPath(dir)), configError: null, schedules: 0, enabled: 0, invalid: 0, runs: 0, done: 0, warning: 0, error: 0, missed: 0, active: 0, owner: null, next: null, nextLabel: null, last: null });
  }
  const pid = daemonPid();
  return {
    now: now.toISOString(),
    daemon: { pid, running: !!pid },
    discovery: {
      disabled: !!envVar('NO_DISCOVERY'),
      running: !!hub.discovering,
      lastAt: iso(hub.lastDiscovery?.at),
      lastLabel: when(hub.lastDiscovery?.at, now),
      added: hub.lastDiscovery?.added?.length || 0,
    },
    owned: projects.filter((p) => p.owner === 'this').length,
    others: projects.filter((p) => p.owner && p.owner !== 'this').length,
    active: projects.reduce((a, p) => a + p.active, 0),
    canApprove: canApprove(),
    learnAt: learnStamp(), // the Learn progress changed (also on another device) → the page reloads it
    projects,
    homeDir: assistantRaw(), // 173 e2: the Assistant's folder – the Inbox's automations (never in `projects`)
  };
}

const isPending = (hub, dir) => typeof dir === 'string' && snapshotPending(hub).includes(dir);
export const snapshotPending = (hub) => [...new Set([...pendingDirs(), ...hub.dirs().filter((d) => hub.engines.get(d)?.pending)])];

/** What a project found by discovery would run – shown before the user approves it. */
export function pendingInfo(hub, dir) {
  if (!isPending(hub, dir)) return { ok: false, error: 'this project is not waiting for approval' };
  // from the raw file (what the approval signature covers): per task also its command, cwd, webhook and any
  // other field, with the dangerous ones flagged; sig = what the user is shown – approving pins exactly that
  const v = approvalView(dir);
  const reason = hub.engines.get(dir)?.pending || (pendingDirs().includes(dir) ? 'new' : null);
  return {
    ok: true,
    dir,
    name: path.basename(dir),
    canApprove: canApprove(),
    reason,
    error: v.error,
    sig: v.sig,
    command: v.command,
    commandOwn: v.commandOwn,
    defaults: v.defaults,
    mainAgent: v.mainAgent,
    extra: v.extra,
    schedules: v.schedules,
    agent: v.agent, // hooks / env / MCP servers of the folder, with what changed since the approval
  };
}

export function approveProject(hub, dir, sig = null) {
  if (!canApprove()) return { ok: false, error: 'approving projects is not supported by this version' };
  if (isAssistantDir(dir)) {
    // 173 e2: the Assistant's domek.json changed outside domek.sh – approving it pins what the Inbox showed
    const e = hub.engineAt?.(dir);
    if (!e?.checkApproval()) return { ok: false, error: 'the Assistant\'s automations are not waiting for approval' };
    if (typeof sig !== 'string' || !sig) return { ok: false, error: 'reload the page and review the automations again' };
    try {
      registry.approveProject(dir, sig);
      e.reload();
      hub.onChange?.();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  if (!isPending(hub, dir)) return { ok: false, error: 'this project is not waiting for approval' };
  // only what the window showed (an old page that sends no signature reloads and shows the tasks again)
  if (typeof sig !== 'string' || !sig) return { ok: false, error: 'reload the page and review the tasks again – the file changed since it was shown' };
  try {
    registry.approveProject(dir, sig);
    hub.engines.get(dir)?.checkApproval?.(); // the engine caches "pending" until its next tick – refresh it now
    hub.sync?.();
    hub.onChange?.();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Main panel: tasks of one project (with the last run of each) and its whole history. */
export function projectView(hub, dir, now = new Date()) {
  // 173 e2: the Assistant's folder – the Inbox's automations (home: true; no folder yet = nothing yet, not missing)
  const home = isAssistantDir(dir);
  if (home) {
    const he = hub.engineAt?.(dir);
    if (!he) return { dir: assistantRaw(), name: 'Assistant', home: true, command: defaultCommand(), commandOk: true, schedules: [], runs: [] };
    dir = he.projectDir;
  } else if (!hub.dirs().includes(dir)) return { dir, name: path.basename(dir), missing: true, schedules: [], runs: [] };
  const e = home ? hub.engineAt(dir) : hub.engines.get(dir);
  if (!e) return { dir, name: path.basename(dir), missing: true, error: fs.existsSync(dir) ? 'the project is still loading' : 'the project folder does not exist', schedules: [], runs: [] }; // no file is fine
  const runs = listRuns(dir);
  const fold = foldMissed(runs);
  let sched = {};
  try {
    sched = loadState(dir).sched || {};
  } catch {}
  const schedules = e.schedules.map((s) => {
    const n = s.enabled && s.parsed && !s.error ? nextRun(s.parsed, now) : null;
    const last = runs.find((r) => r.scheduleId === s.id && outcome(r) !== 'missed');
    // 069 H: status line, last result, trends, bar, auto-pause, waiting catch-up (autostate.taskState)
    const state = taskState(s, runs, { now, fold, sched: sched[s.id] || null });
    return {
      id: s.id,
      name: s.name,
      schedule: String(s.schedule),
      scheduleLabel: s.parsed ? describeSchedule(s.parsed) : String(s.schedule),
      prompt: s.prompt,
      agent: s.agent || 'claude',
      model: s.model || 'default',
      permissionMode: s.permissionMode,
      effort: s.effort,
      verify: s.verify !== false,
      catchUp: s.catchUp,
      check: s.check || null,
      enabled: s.enabled,
      error: s.error,
      next: iso(n),
      nextLabel: s.error ? 'error' : !s.enabled ? 'disabled' : n ? formatWhen(n, now) : 'finished',
      timeoutMin: s.timeoutMin ?? null,
      pauseAfterErrors: s.pauseAfterErrors ?? null,
      // = the entries of this automation in `runs` below (missed records folded into their catch-up are not)
      runCount: state.runCount,
      last: last ? runSummary(last, now, fold) : null,
      state,
    };
  });
  return {
    dir,
    name: home ? 'Assistant' : path.basename(dir),
    ...(home ? { home: true, pending: e.checkApproval() || null } : {}),
    ...(home && e.pending ? { pendingSig: commandSignature(fileConfig(dir).config || {}) } : {}),
    command: e.command,
    commandOk: commandExists(e.command),
    configError: e.configError,
    isOwner: e.isOwner,
    lock: e.lockInfo ? { pid: e.lockInfo.pid, mode: e.lockInfo.mode } : null,
    schedules,
    // the project journal – newest entry first (the view's "Recently" card and its timeline)
    journal: projectJournal(e, dir, runs),
    // the project's main agent and check domek (the "Suggestions" card)
    mainAgent: projectMainAgent(dir),
    review: projectReview(dir, runs, now),
    // also the sessions of this folder started outside domek (scanned only here – while a page shows the project)
    runs: withExternal(dir, runs, now, fold, e.schedules),
  };
}

function projectJournal(e, dir, runs = []) {
  try {
    const v = journalView(dir, { enabled: journalEnabled(e.lastGood?.config) && journalHours() > 0 });
    // the sources grouped for the view (automation ×N, readable session titles) – the stored entry stays as it is
    const byId = new Map(runs.map((r) => [r.id, r]));
    return { ...v, entries: v.entries.map((en) => ({ ...en, groups: sourceGroups(en.sources, byId) })), intervalHours: journalHours() };
  } catch (err) {
    return { enabled: false, entries: [], running: false, lastError: { message: err.message }, intervalHours: journalHours() };
  }
}

/**
 * 048 "Update now": the lock owner (this process) writes the entry right away; otherwise the request is left for the
 * process that runs the project's schedules (its next tick, ≤ 10 s). → { ok, action: 'started' | 'nothing' | 'running' |
 * 'queued' | … } · { ok:false, error }
 */
export function journalUpdateNow(hub, dir) {
  let e;
  try {
    e = engineOf(hub, dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!journalEnabled(e.lastGood?.config)) return { ok: false, error: 'the journal is off for this project ("journal": false in domek.json)' };
  if (e.isOwner) {
    const r = e.journalStep(new Date(), { force: true });
    hub.onChange?.();
    if (r.action === 'error' || r.action === 'failed') return { ok: false, error: readJournalError(dir) || r.error || 'could not start' };
    return { ok: true, action: r.action };
  }
  try {
    requestJournal(dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return { ok: true, action: 'queued' };
}
/**
 * 169 e2 "Build history": entries for the past days (opts: { action: 'start' | 'stop', days, budgetUsd }). The request
 * goes through journal.backfill like "Update now"; the lock owner (this process or the daemon) picks it up.
 * → { ok, action, backfill } · { ok:false, error }
 */
export function journalBackfillFor(hub, dir, opts = {}) {
  let e;
  try {
    e = engineOf(hub, dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.action !== 'stop' && !(journalEnabled(e.lastGood?.config) && journalHours() > 0)) return { ok: false, error: 'the journal is off for this project' };
  try {
    requestBackfill(dir, { action: o.action === 'stop' ? 'stop' : 'start', days: o.days, budgetUsd: o.budgetUsd });
    let action = 'queued';
    if (e.isOwner) action = e.journalStep(new Date()).action;
    hub.onChange?.();
    return { ok: true, action, backfill: journalView(dir, { limit: 0 }).backfill };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
const readJournalError = (dir) => journalView(dir, { limit: 0 }).lastError?.message || null;

/**
 * 169: the Timeline view – a page of entries with their sources spelled out, the activity not written up yet ("Now", on
 * the first page) and who writes the next entry. opts: { before, limit } (src/journal.js journalTimeline).
 */
export function journalTimelineFor(hub, dir, opts = {}) {
  let e;
  try {
    e = engineOf(hub, dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const config = e.lastGood?.config;
  const enabled = journalEnabled(config) && journalHours() > 0;
  try {
    const writer = journalWriter({ agent: mainAgentOf(config), command: e.command, model: journalModel() });
    const o = opts && typeof opts === 'object' ? opts : {};
    return { ok: true, ...journalTimeline(dir, { before: typeof o.before === 'string' ? o.before : null, limit: o.limit, enabled, writer }), intervalHours: journalHours() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * 173: the sources of the Inbox's timeline – every registered project (its newest activity from projectStats, the
 * journal on / off) + the Assistant's folder when it has a journal or conversations (never created here).
 */
export function timelineSources(hub, now = new Date()) {
  const hours = journalHours() > 0;
  const out = hub.dirs().map((dir) => {
    const e = hub.engines.get(dir);
    let lastActivity = null;
    try {
      lastActivity = projectStats(dir, e, now).lastActivity || null;
    } catch {}
    return { dir, name: path.basename(dir), enabled: hours && journalEnabled(e?.lastGood?.config), lastActivity };
  });
  const a = assistantRaw();
  if (fs.existsSync(dataPath(a))) out.push({ dir: a, name: 'Assistant', assistant: true, enabled: hours });
  return out;
}

/** 173: the timeline of all projects (+ the Assistant's conversations), page by page. opts: { before, limit, project }. */
export function journalTimelineAllFor(hub, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  try {
    const sources = timelineSources(hub);
    // a filter is one of the sources – never a path the page made up
    const project = typeof o.project === 'string' && o.project ? o.project : null;
    if (project && !sources.some((s) => s.dir === project)) return { ok: false, error: 'not a known project' };
    return { ok: true, ...journalTimelineAll(sources, { before: typeof o.before === 'string' ? o.before : null, limit: o.limit, project }), intervalHours: journalHours() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------- 049: main agent + check domek ----------

/** { agent, own } – own = set in this project's domek.json (else the global default); read fresh from the file. */
function projectMainAgent(dir) {
  let config = null;
  try {
    config = loadConfig(dir).config;
  } catch {}
  const own = !!config && AGENTS.includes(config.mainAgent);
  const agent = mainAgentOf(config);
  // Antigravity as the main agent – its review and Apply / Discuss run on Claude Code (reviewAgentFor)
  return { agent, own, globalDefault: globalMainAgent(), reviewAgent: reviewAgentFor(agent) };
}

function projectReview(dir, runs, now) {
  try {
    const v = reviewView(dir, { runs, now });
    // evidence titles like the history's (no "Custom session: …" of the stored ones)
    const byId = new Map(runs.map((r) => [r.id, r]));
    const fix = (p) => (Array.isArray(p?.evidence) ? { ...p, evidence: p.evidence.map((x) => (x?.kind === 'run' ? x : { ...x, title: sourceTitle(x, byId.get(x?.ref)) })) } : p);
    return { ...v, proposals: (v.proposals || []).map(fix), dismissed: v.dismissed || [] };
  } catch (err) {
    return { running: false, last: null, lastDone: null, proposals: [], dismissed: [], error: err.message };
  }
}

/** Sets the project's main agent ("claude" | "hermes" | "antigravity"; null / "default" = the global default). */
export function setMainAgentFor(hub, dir, agent) {
  if (!isKnown(hub, dir)) return { ok: false, error: 'unknown project – add the folder first' };
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    setMainAgent(dir, agent === 'default' || agent == null || agent === '' ? null : agent);
    hub.engines.get(dir)?.reload?.();
    hub.onChange?.();
    return { ok: true, ...projectMainAgent(dir) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** "Check domek" in the project view: a read-only run of the project's main agent → { ok, reviewId, runId }. */
export function reviewStartFor(hub, dir) {
  let e;
  try {
    e = engineOf(hub, dir);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  try {
    const r = startReview(dir, { agent: projectMainAgent(dir).reviewAgent, command: e.command, hermesCommand: defaultHermesCommand(), onDone: () => hub.onChange?.() });
    hub.onChange?.();
    return r;
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Apply / Discuss (a new chat session of the main agent) / Dismiss / Restore a proposal. */
export function reviewActFor(hub, dir, proposalId, action) {
  if (!isKnown(hub, dir)) return { ok: false, error: 'unknown project – add the folder first' };
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    const r = reviewAct(dir, proposalId, action, { agent: projectMainAgent(dir).reviewAgent, onChange: () => hub.onChange?.() });
    hub.onChange?.();
    return r;
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** a run that could not start its agent ("failed to start \"claude\": spawn claude ENOENT") → { agent, text }. */
export function missingRunHint(r) {
  const m = /^failed to start "([^"]+)": .*ENOENT/.exec(String(r?.error || ''));
  if (!m) return null;
  // 187 e1: an agent of the registry without a setup entry yet (Codex) – never Claude's install hint
  if (isAgentId(r.agent) && !AGENT_SETUP[r.agent]) return { agent: null, text: `${adapterOf(r.agent).label} ("${m[1]}") was not found on PATH – install it${r.agent === 'codex' ? ' (npm i -g @openai/codex), sign in once with `codex login`,' : ''} and restart domek.sh (the daemon / domek serve) if it was installed meanwhile.` };
  const agent = AGENT_SETUP[r.agent] ? r.agent : 'claude';
  // installed by now (or only off the PATH of the process that ran it): say so instead of "install it"
  const found = findBin(m[1], AGENT_SETUP[agent].bins());
  if (found) return { agent: null, text: `${AGENT_SETUP[agent].label} is installed at ${found.path}, but the process that started this run did not find "${m[1]}" on its PATH – restart domek.sh (the daemon / domek serve), or add ${path.dirname(found.path)} to PATH.` };
  return { agent, text: missingAgentMessage(agent, m[1]) };
}

/** 135 e3b (D15): the background tasks of a history entry that has ended ([] while it runs, for a shell, on an error). */
function historyBg(r, events) {
  if (!r || r.status === 'running' || r.agent === 'shell') return [];
  try {
    const out = adapterOf(r).bg?.history?.(r, events);
    return Array.isArray(out) ? out : [];
  } catch {
    return [];
  }
}

/** Right panel: one run with its verification and the readable transcript. */
export function runView(dir, runId, now = new Date()) {
  const r = findRun(dir, runId);
  if (!r) return null;
  const { events } = readStream(dir, r.id);
  return {
    ...runSummary(r, now),
    prompt: r.prompt || '',
    result: r.result || null,
    error: r.error || null,
    // a readable hint next to the result (e.g. Hermes' subagent budget ran out – src/hermes-config.js)
    // the agent was not installed when the run started (spawn ENOENT) – how to install it, and Install… on the page
    hint: r.hint || missingRunHint(r)?.text || null,
    missingAgent: missingRunHint(r)?.agent || null,
    sessionId: r.sessionId || null,
    noSession: noSessionReason(r),
    tokens: r.tokens || null,
    cwd: r.cwd || null,
    // Antigravity's model id as a name ("Gemini 4 Neon (High)"); the entry keeps the id (it goes to --model)
    model: adapterOf(r).modelLabel(r.model) || null,
    permissionMode: r.permissionMode || null,
    numTurns: r.numTurns ?? null,
    durationMs: r.durationMs ?? (r.startedAt && r.finishedAt ? new Date(r.finishedAt) - new Date(r.startedAt) : null),
    permissionDenials: r.permissionDenials || [],
    guardWarnings: Array.isArray(r.guardWarnings) ? r.guardWarnings.map(String) : [], // night guard
    missedCount: r.missedCount || null,
    // 069 H: older automatic verdicts copied the run's error – shown once (the error), not twice
    verify: r.verify ? { ...r.verify, ...(r.verify.auto && r.verify.summary && r.verify.summary === r.error ? { summary: '' } : {}) } : null,
    facts: r.kind === 'session' ? null : runFacts(r), // 069 H: delivered / note / reason / resultLine … (autostate.runFacts)
    recap: r.recap ? { ...r.recap } : null,
    endedBy: r.endedBy || null,
    resumes: r.resumes || 0,
    firstStartedAt: r.firstStartedAt || null,
    // a closed terminal session (claude / hermes with a session id, or a shell) can be continued in place
    canContinue: r.kind === 'session' && r.mode !== 'chat' && r.status !== 'running' && (r.agent === 'shell' || !!r.sessionId),
    // running, but nobody holds its terminal (its host was killed) – 'process' (the agent still runs) | 'asleep'
    detached: r.kind === 'session' && r.status === 'running' ? r.detached || null : null,
    pid: r.kind === 'session' && r.detached === 'process' ? r.pid || null : null,
    canTakeOver: !!(r.kind === 'session' && r.status === 'running' && r.detached && (r.agent === 'shell' || r.sessionId)),
    transcript: r.hint ? [...transcriptLines(events), { kind: 'error', text: r.hint }] : transcriptLines(events),
    // 135 e3b (D15): background work of an entry that has ended (sub-agents, commands, Monitor, cron…) – the harness's
    // adapter reads it (never live: a running one has its own terminal / chat)
    bg: historyBg(r, events),
    // declared outputs / inputs (028): delivered ✓ / missing ✗, requests with answers – null for sessions / old runs
    io: r.kind === 'session' ? null : runIOInfo(r.id),
    missingOutputs: r.missingOutputs || null,
    // files of the run (022): pinned to the task (project-relative), attached to the webhook call, warnings about both
    taskFiles: Array.isArray(r.taskFiles) ? r.taskFiles : [],
    webhookFiles: Array.isArray(r.webhookFiles) ? r.webhookFiles : [],
    fileWarnings: Array.isArray(r.fileWarnings) ? r.fileWarnings : [],
  };
}

/** "Run now" – same as r in the TUI. */
export function runNow(hub, dir, id) {
  try {
    const { run } = engineOf(hub, dir).runNow(id);
    return { ok: true, runId: run.id, sessionId: run.sessionId };
  } catch (e) {
    // a second "Run now" while the first run goes on → the page offers "Open" (the running run)
    return e.code === 'already-running' ? { ok: false, error: e.message, running: true, runId: e.runId } : { ok: false, error: e.message };
  }
}

/** Enable/disable – same as space in the TUI (writes domek.json, then reloads the engine). */
export function toggleEnabled(hub, dir, id, enabled) {
  try {
    const e = engineOf(hub, dir);
    setEnabled(e.projectDir, id, enabled);
    e.reload();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------- task form (same rules as the TUI form) ----------

export const FORM_OPTIONS = {
  agent: TASK_AGENTS,
  agentLabels: AGENT_LABELS,
  // what the page knows of every agent – labels and flags from the registry (the page does not import src/)
  get agents() {
    return agentList();
  },
  // Google Antigravity (agy, 052) – how the form fields map to its flags (see the adapter in runner.js)
  antigravityNotes: {
    how: 'Runs headless (agy -p) – sign in once by running agy in a terminal.',
    model: 'a model slug from `agy models` (empty = Antigravity default)',
    permissionMode: 'auto → --mode auto · acceptEdits → --mode accept-edits · plan → --mode plan · bypassPermissions → --dangerously-skip-permissions · default / dontAsk → agy settings. Runs never ask: what needs approval is skipped',
    effort: 'passed as --effort',
  },
  // OpenAI Codex (codex exec, 187) – a free model name; no sandbox from domek.sh (DECYZJE 2026-12-13): Codex's config.toml
  codexNotes: {
    how: 'Runs headless (codex exec) – sign in once with codex login.',
    model: 'an OpenAI model name as Codex /model lists it (empty = Codex default)',
    placeholder: 'Codex default · e.g. gpt-5-codex',
    permissionMode: 'Codex’s own config.toml decides (sandbox_mode, approval_policy) · bypassPermissions → --dangerously-bypass-approvals-and-sandbox. Runs never ask: what its sandbox blocks is declined',
    effort: 'passed as model_reasoning_effort (max → xhigh)',
  },
  // fields Hermes has no equivalent for – the form shows "n/a for Hermes" (see the adapter in runner.js)
  hermesNotes: {
    model: 'Hermes: a provider model name, e.g. anthropic/claude-sonnet-4.6 (empty = Hermes default)',
    permissionMode: 'n/a for Hermes – it applies its own approval rules (bypassPermissions = --yolo)',
    effort: 'Hermes: passed as --reasoning',
  },
  permissionMode: PERMISSION_MODES,
  model: ['', ...MODEL_ALIASES],
  effort: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
  modeHint: {
    auto: 'Claude judges tool risk itself – recommended for unattended runs',
    acceptEdits: 'file edits without asking; anything else that needs approval is denied',
    dontAsk: 'everything that needs approval is denied',
    plan: 'read and plan only, no changes',
    bypassPermissions: 'WARNING: no restrictions at all',
  },
  schedulePlaceholder: 'daily 9:00 · weekdays 8:30 · mon,fri 10:00 · every 30m · once 2026-12-01 09:00 · cron',
};

/** Live preview under the "When" field: description + next 3 runs, or the parser error. */
export function previewSchedule(text, now = new Date()) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, empty: true, error: null };
  try {
    const p = parseSchedule(t);
    const next = [];
    let cur = now;
    for (let i = 0; i < 3; i++) {
      const n = nextRun(p, cur);
      if (!n) break;
      next.push(formatWhen(n, now));
      cur = n;
    }
    return { ok: true, label: describeSchedule(p), next };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Values for the form: an existing task (edit) or the defaults of a new one. */
export function taskForm(hub, dir, id) {
  const e = engineOf(hub, dir); // throws for a folder that is not a project
  const s = id ? e.schedules.find((x) => x.id === id) : null;
  if (id && !s) return null;
  // 069 K: what the task gets when it leaves a field alone (defaults / global config) – the form's placeholders
  const inherited = formInherited(e.lastGood?.config);
  return s
    ? { editId: s.id, name: s.name, schedule: String(s.schedule), prompt: s.prompt, agent: s.agent || 'claude', permissionMode: s.permissionMode, model: s.model || '', effort: s.effort || '', verify: s.verify !== false, check: s.check || '', catchUp: !!s.catchUp, enabled: s.enabled, outputs: s.outputs || [], inputs: s.inputs || [], files: s.files || [], timeoutMin: s.timeoutMin, pauseAfterErrors: s.pauseAfterErrors, inputWaitMinutes: s.inputWaitMinutes, verifyModel: s.verifyModel, cwd: s.cwd || '', webhook: !!s.webhook, inherited }
    : { editId: null, name: '', schedule: '', prompt: '', agent: e.lastGood?.config?.defaults?.agent || 'claude', permissionMode: 'auto', model: '', effort: '', verify: true, check: '', catchUp: false, enabled: true, outputs: [], inputs: [], files: [], ...inherited, cwd: '', webhook: false, inherited };
}

/**
 * Declared outputs / inputs from the editor (028 e2) → the compact form written to domek.json (defaults left out),
 * or { error }. undefined = the caller does not show them (TUI, domek add): the file keeps what it has. Pinned
 * values / paths of inputs (not in the editor) are kept by name from the current entry.
 */
export function ioFromForm(kind, rows, current = []) {
  if (rows === undefined) return { list: undefined };
  const { list, errs } = normalizeIO(Array.isArray(rows) ? rows.map((r) => (r && typeof r === 'object' ? { ...r, name: String(r.name ?? '').trim() } : r)) : rows, kind);
  if (errs.length) return { error: errs[0] };
  return {
    list: list.map((e) => {
      const old = (current || []).find((c) => c?.name === e.name) || {};
      const o = { name: e.name, type: e.type };
      if (!e.required) o.required = false;
      if (e.description) o.description = e.description;
      if (kind === 'inputs') {
        if (e.type === 'choice') o.options = e.options;
        if (e.askBeforeStart) o.askBeforeStart = true;
        const v = e.value ?? old.value;
        const p = e.path ?? old.path;
        if (typeof v === 'string') o.value = v;
        if (typeof p === 'string' && p) o.path = p;
      }
      return o;
    }),
  };
}

/** Validates and writes the task (upsertSchedule keeps the id and unknown fields when editing). */
/** Trimmed form values, or { error, field } – the same rules for a save and a clone. */
function checkTaskValues(values, { webhook = false } = {}) {
  const v = { ...values };
  for (const k of Object.keys(v)) if (typeof v[k] === 'string') v[k] = v[k].trim();
  if (!v.name) return { ok: false, field: 'name', error: 'enter a name' };
  // a webhook task may have no schedule at all (started only by HTTP requests)
  if (!(webhook && !v.schedule)) {
    try {
      parseSchedule(v.schedule || '');
    } catch (e) {
      return { ok: false, field: 'schedule', error: `schedule: ${e.message}` };
    }
  }
  if (!v.prompt) return { ok: false, field: 'prompt', error: 'enter a prompt' };
  if (v.agent && !TASK_AGENTS.includes(v.agent)) return { ok: false, field: 'agent', error: `unknown agent "${v.agent}" (allowed: ${TASK_AGENTS.join(', ')})` };
  // 069 K: the numbers of the app's form ("" = inherit); 0 = no limit / never pause
  const nums = { timeoutMin: ['time limit', 'minutes', false], pauseAfterErrors: ['pause after', 'failures in a row', true], inputWaitMinutes: ['wait for an answer', 'minutes', false] };
  for (const [k, [what, unit, whole]] of Object.entries(nums)) {
    if (v[k] === undefined || v[k] === null || v[k] === '') continue;
    const n = typeof v[k] === 'number' ? v[k] : Number(String(v[k]).replace(',', '.'));
    if (!Number.isFinite(n) || n < 0 || (whole && !Number.isInteger(n))) return { ok: false, field: k, error: `${what}: enter ${whole ? 'a whole number' : 'a number'} of ${unit} ≥ 0 (0 = ${k === 'pauseAfterErrors' ? 'never' : 'no limit'})` };
    v[k] = n;
  }
  if (v.verifyModel && !isKnownModel(v.verifyModel)) return { ok: false, field: 'verifyModel', error: `unknown verifier model "${v.verifyModel}"` };
  return { ok: true, v };
}
/** 069 K: the fields only the app's form sends – passed on when present (undefined leaves the file alone). */
function formExtras(v, cur = {}) {
  const o = {};
  for (const k of ['timeoutMin', 'pauseAfterErrors', 'inputWaitMinutes', 'verifyModel', 'cwd']) if (v[k] !== undefined) o[k] = v[k];
  if (v.webhook !== undefined) o.webhook = v.webhook === true;
  if (typeof o.cwd === 'string' && o.cwd && o.cwd !== (cur.cwd || '') && (path.isAbsolute(o.cwd) || o.cwd.split(/[\\/]/).includes('..'))) return { error: 'folder: a subfolder of the project, e.g. "packages/web"' };
  return o;
}

// ---------- clone ("Duplicate" in the app, D in the TUI, domek clone) ----------

/** Form values of a clone of task `id` (not saved yet) + the projects it can go to. */
export function cloneForm(hub, dir, id) {
  const e = engineOf(hub, dir);
  const s = e.schedules.find((x) => x.id === id);
  if (!s) return null;
  const f = taskForm(hub, dir, id);
  const targets = hub.dirs().map((d) => {
    let command = null;
    let agent = 'claude';
    try {
      const c = loadConfig(d).config || {};
      command = c.command || defaultCommand();
      agent = c.defaults?.agent || 'claude';
    } catch {}
    return { dir: d, name: path.basename(d), command, agent };
  });
  return {
    ...f,
    editId: null,
    cloneOf: s.id,
    webhook: !!s.webhook,
    name: copyName(s.name, e.schedules.map((x) => x.name)),
    enabled: false,
    command: (loadConfig(dir).config || {}).command || defaultCommand(),
    targets,
  };
}

/**
 * Writes a clone of task `id` of `dir` into opts.toDir (default: the same project; must be registered),
 * with opts.values from the form on top. Disabled unless the values say otherwise; no webhook token.
 */
export function cloneTask(hub, dir, id, opts = {}) {
  const toDir = opts?.toDir || dir;
  if (!isKnown(hub, dir) || !isKnown(hub, toDir)) return { ok: false, error: 'unknown project' };
  try {
    const src = engineOf(hub, dir);
    const s = src.schedules.find((x) => x.id === id);
    if (!s) return { ok: false, error: `no task "${id}"` };
    let values = null;
    if (opts.values && typeof opts.values === 'object') {
      const c = checkTaskValues(opts.values, { webhook: !!s.webhook });
      if (!c.ok) return c;
      const v = c.v;
      values = {
        name: v.name,
        schedule: v.schedule,
        prompt: v.prompt,
        ...(v.agent !== undefined ? { agent: v.agent || 'claude' } : {}),
        permissionMode: v.permissionMode || '',
        model: v.model || '',
        effort: v.effort || '',
        check: v.check || '',
        verify: v.verify !== false,
        catchUp: !!v.catchUp,
        enabled: v.enabled === true,
      };
      const extras = formExtras(v, s);
      if (extras.error) return { ok: false, field: 'cwd', error: extras.error };
      Object.assign(values, extras);
    }
    const target = engineOf(hub, toDir); // throws for a target waiting for approval
    const r = cloneSchedule(src.projectDir, id, { toDir: target.projectDir, values, enable: opts.enable === true });
    // a task with its own command may put the target back to "waiting for approval" – the clone is written anyway
    try {
      target.reload();
    } catch {}
    return { ok: true, ...r, dir: toDir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function saveTask(hub, dir, editId, values) {
  // a webhook automation may have no schedule: the form's box, else what the file says
  let webhook = values?.webhook === true;
  if (values?.webhook === undefined && editId) {
    try {
      webhook = !!engineOf(hub, dir).schedules.find((x) => x.id === editId)?.webhook;
    } catch {}
  }
  const c = checkTaskValues(values, { webhook });
  if (!c.ok) return c;
  const v = c.v;
  // 174: the Inbox's automations run on Claude Code only – domek-control (--all) is given to Claude's runs alone
  const home = isAssistantDir(dir);
  if (home && v.agent && v.agent !== 'claude') return { ok: false, field: 'agent', error: 'Inbox automations use Claude Code – they need domek.sh tools' };
  if (home) v.agent = 'claude'; // saved explicitly: a default agent of the file cannot turn it into another
  try {
    const e = engineOf(hub, dir);
    const cur = (editId && e.schedules.find((x) => x.id === editId)) || {};
    const extras = formExtras(v, cur);
    if (extras.error) return { ok: false, field: 'cwd', error: extras.error };
    const outs = ioFromForm('outputs', v.outputs, cur.outputs);
    if (outs.error) return { ok: false, field: 'outputs', error: outs.error };
    const ins = ioFromForm('inputs', v.inputs, cur.inputs);
    if (ins.error) return { ok: false, field: 'inputs', error: ins.error };
    // pinned project paths (022 e3): only the app's editor sends them; [] removes the field, undefined keeps it
    let files;
    if (v.files !== undefined) {
      if (!Array.isArray(v.files) || v.files.some((p) => typeof p !== 'string')) return { ok: false, field: 'files', error: 'files must be a list of paths relative to the project' };
      files = [...new Set(v.files.map((p) => p.trim()).filter(Boolean))];
      try {
        checkPinnedFiles(e.projectDir, { files });
      } catch (err) {
        return { ok: false, field: 'files', error: err.message };
      }
    }
    const id = upsertSchedule(e.projectDir, editId || null, {
      ...(files !== undefined ? { files } : {}),
      ...(outs.list !== undefined ? { outputs: outs.list } : {}),
      ...(ins.list !== undefined ? { inputs: ins.list } : {}),
      name: v.name,
      schedule: v.schedule,
      prompt: v.prompt,
      ...(v.agent !== undefined ? { agent: v.agent || 'claude' } : {}),
      permissionMode: v.permissionMode || '',
      model: v.model || '',
      effort: v.effort || '',
      check: v.check || '',
      verify: v.verify !== false,
      catchUp: !!v.catchUp,
      // 069 K: the app's form no longer has "Enabled" when editing – a paused automation stays paused
      ...(v.enabled !== undefined ? { enabled: v.enabled !== false } : editId ? {} : { enabled: true }),
      ...extras,
    });
    e.reload();
    return { ok: true, id };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function deleteTask(hub, dir, id) {
  try {
    const e = engineOf(hub, dir);
    removeSchedule(e.projectDir, id);
    e.reload();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------- history ----------

/** x in the TUI history: removes one entry (not while it is running). */
export function deleteHistoryEntry(dir, runId) {
  const r = findRun(dir, runId);
  if (!r) return { ok: false, error: 'entry not found' };
  if (r.status === 'running') return { ok: false, error: 'the run is still going – stop it first' };
  deleteRun(dir, runId);
  return { ok: true };
}

/**
 * 069 J (P2-10): "Not a problem" on a run's verifier remark (⚠). The remark is kept for its automation
 * (.domek/accepted-notes.json): this run and the task's other runs with the same remark become plain ✓, a later run
 * with the same remark too (store.finalizeVerify), and the verifier is told it is accepted. undo: takes it back.
 * → { ok, runIds } | { ok: false, error }
 */
export function acceptNote(hub, dir, runId, undo = false) {
  if (!isKnown(hub, dir) && !isAssistantDir(dir)) return { ok: false, error: 'unknown project' };
  const r = findRun(dir, runId);
  if (!r) return { ok: false, error: 'entry not found' };
  if (!r.scheduleId) return { ok: false, error: 'not a run of an automation' };
  const v = r.verify?.state === 'done' ? r.verify : null;
  if (v?.status !== 'warning' || !v.summary) return { ok: false, error: 'this run has no remark of the verifier' };
  const notes = loadAcceptedNotes(dir);
  const list = Array.isArray(notes[r.scheduleId]) ? notes[r.scheduleId] : [];
  const runs = listRuns(dir).filter((x) => x.scheduleId === r.scheduleId && x.verify?.state === 'done' && x.verify.status === 'warning');
  if (undo) {
    const entry = list.find((x) => x.runId === runId) || list.find((x) => similarNotes(x.note, v.summary));
    if (!entry) return { ok: true, runIds: [] };
    notes[r.scheduleId] = list.filter((x) => x !== entry);
    if (!notes[r.scheduleId].length) delete notes[r.scheduleId];
    saveAcceptedNotes(dir, notes);
    const back = new Set(entry.runIds || [entry.runId]);
    const changed = [];
    for (const x of runs) {
      if (!back.has(x.id) || !x.verify.accepted || isAcceptedNote(dir, x.scheduleId, x.verify.summary, notes)) continue;
      delete x.verify.accepted;
      saveRun(dir, x);
      changed.push(x.id);
    }
    hub.onChange?.();
    return { ok: true, runIds: changed };
  }
  const changed = [];
  for (const x of runs) {
    if (x.verify.accepted || !(x.id === runId || similarNotes(x.verify.summary, v.summary))) continue;
    x.verify.accepted = true;
    saveRun(dir, x);
    changed.push(x.id);
  }
  list.push({ note: String(v.summary).slice(0, 1000), runId, at: new Date().toISOString(), runIds: changed });
  notes[r.scheduleId] = list.slice(-20);
  saveAcceptedNotes(dir, notes);
  hub.onChange?.();
  return { ok: true, runIds: changed };
}

/** ✎ / double click on a tab (030): a name that stays (rename.js); '' = back to the automatic name. */
export function renameSessionFor(hub, dir, ref, name) {
  if (!isKnown(hub, dir)) return { ok: false, error: 'unknown project' };
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    const r = renameSession(dir, ref, name);
    if (r.ok) hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** "copy command" in the TUI open-session menu: cd <folder> && <command> --resume <session>. */
export function resumeCommandFor(dir, runId) {
  const r = findRun(dir, runId);
  if (!r) return { ok: false, error: 'this run has no session' };
  if (noSessionReason(r)) return { ok: false, error: noSessionReason(r) };
  return { ok: true, command: resumeCommand({ ...r, cwd: r.cwd || dir }) };
}

/** f on the TUI dashboard: search the disk for domek.json now (respects DOMEK_NO_DISCOVERY like the TUI). */
export function rescan(hub) {
  if (envVar('NO_DISCOVERY')) return { ok: false, error: 'project discovery is off (DOMEK_NO_DISCOVERY)' };
  if (hub.discovering) return { ok: true, already: true };
  hub.discover(true);
  return { ok: true };
}

/** s in the TUI run detail. */
export function stopRunning(dir, runId) {
  const r = findRun(dir, runId);
  if (!r || r.status !== 'running') return { ok: false, error: 'this run is not running' };
  if (r.mode === 'chat') return chat.chatStop(dir, r.id); // its process is the message in flight (run.turn)
  // a terminal session with no process of its own to stop (asleep, never got a pid, its pid gone or reused – a
  // host killed meanwhile): Stop ends the entry (interrupted, summary, Continue) instead of an error; nothing is signalled
  if (r.kind === 'session' && (!r.pid || r.asleep || !pidBelongsToRun(r))) {
    // a sleeping session a live host keeps (064) is ended there (End session), never closed behind its back
    if (r.asleep && hostState(dir, r, r.asleep.host?.pid) === 'hosted') return { ok: false, error: 'this session is asleep in another domek.sh – open it and use End session there' };
    finishSessionEntry(dir, r.id, { interrupted: true }).catch(() => {});
    return { ok: true, ended: true };
  }
  if (!pidBelongsToRun(r)) return { ok: false, error: `process ${r.pid} does not belong to this run any more – not stopping it` };
  markStopRequested(dir, r.id); // 069 H: the run ends as "stopped" (grey), not as an error
  if (stopProcess(r)) return { ok: true };
  takeStopMark(dir, r.id);
  return { ok: false, error: 'could not stop the process' };
}

// ---------- projects (a / c / x in the TUI) ----------

export const commandInfo = (command) => {
  const c = String(command || '').trim() || defaultCommand();
  return { command: c, found: commandExists(c), bin: commandParts(c)[0] };
};

export function defaultProjectCommand() {
  return defaultCommand();
}

/** Adds a folder (creates an empty domek.json if missing) or, with edit, only changes the command. */
export function saveProject(hub, dirIn, commandIn, { edit = false, inProject = false } = {}) {
  // a new config goes to ~/.domek/projects/ – inProject (the "Keep automations in the project folder" box): into the folder
  const where = { inProject: inProject === true };
  let dir = String(dirIn || '').trim().replace(/^~(?=\/|$)/, os.homedir());
  const command = String(commandIn || '').trim() || 'claude';
  if (!dir) return { ok: false, error: 'choose a folder' };
  // editing changes the command of an existing project only – never of an arbitrary folder
  if (edit && !isKnown(hub, dir)) return { ok: false, error: 'unknown project – add the folder first' };
  // a project waiting for approval may carry per-task commands the user hasn't seen – approve it (with its full list) first
  if (edit && snapshotPending(hub).includes(path.resolve(dir))) return { ok: false, error: 'this project is waiting for approval – approve it first' };
  dir = path.resolve(dir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { ok: false, error: `folder does not exist: ${dir}` };
  try {
    // a folder that already has its own domek.json with tasks (a cloned repo…) is not approved in the dark:
    // it is listed, the file is left as it is, and the app shows its tasks for approval (pending: true)
    // fresh from disk (the engine's "pending" is cached until its next reload): a task planted a moment ago counts
    const exists = fs.existsSync(configPath(dir));
    const fc = fileConfig(dir);
    // hooks / MCP servers of the folder are shown before they run, too
    const trivial = (!exists || isTrivialConfig(fc.config)) && !agentItems(dir, fc.config).length;
    const approvedNow = exists && isKnown(hub, dir) && projectApproval(dir, fc.config).approved;
    if (!trivial && !approvedNow) {
      if (edit) return { ok: false, error: 'this project is waiting for approval – approve it first' };
      if (!exists) saveConfig(dir, emptyConfig(command), where); // a folder with only hooks / MCP servers gets its (empty) file
      registerProject(dir);
      const e = hub.get(dir);
      e.reload();
      const pending = !projectApproval(dir, fileConfig(dir).config).approved;
      return { ok: true, dir: e.projectDir, pending };
    }
    if (!exists) saveConfig(dir, emptyConfig(command), where);
    else
      updateConfig(dir, (c) => {
        c.command = command;
      });
    // the user set the command here: an empty / new file is approved; an approved one follows by saveConfig's re-pin
    // (never a blanket approve – it would also approve anything written into the file since it was last approved)
    if (trivial) registerProject(dir, { approve: true });
    else registerProject(dir);
    const e = hub.get(dir);
    e.reload();
    return { ok: true, dir: e.projectDir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** where a project's config is – { ok, where: "project" | "home", path, exists } (for the project settings, e2). */
export function projectConfigLocation(hub, dir) {
  if (!isKnown(hub, dir)) return { ok: false, error: 'unknown project – add the folder first' };
  return { ok: true, ...configLocation(dir) };
}

/** moves a project's config into its folder (to = "project") or out of it ("home"); the engine follows. */
export function moveProjectConfig(hub, dir, to) {
  if (!isKnown(hub, dir)) return { ok: false, error: 'unknown project – add the folder first' };
  try {
    const r = moveConfig(dir, to);
    hub.engines.get(dir)?.reload();
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// projects removed from the list in the last minutes – "Undo" in the page's toast puts them back exactly as they
// were (only these: an Undo never registers or approves an arbitrary folder)
const recentlyHidden = new Map(); // canonical dir → { entry, at }
const UNDO_MS = 10 * 60_000;
export function hideProject(hub, dir) {
  try {
    const entry = unregisterProject(dir);
    if (entry) recentlyHidden.set(entry.path, { entry, at: Date.now() });
    hub.sync();
    return { ok: true, undo: !!entry };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function unhideProject(hub, dir) {
  try {
    const key = [...recentlyHidden.keys()].find((k) => k === dir || k === path.resolve(String(dir || '')));
    const hit = key && recentlyHidden.get(key);
    if (!hit || Date.now() - hit.at > UNDO_MS) return { ok: false, error: 'too late to undo – add the folder again with “+ Add folder”' };
    recentlyHidden.delete(key);
    restoreProjectEntry(hit.entry);
    hub.sync();
    return { ok: true, dir: key };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------- Claude sessions for the built-in terminal ----------

/**
 * What to run in the terminal panel – the same argv as the TUI builds:
 *  resume  → <command> --resume <sessionId> in the run's folder (domek resume / o)
 *  add     → <command> --disallowedTools=AskUserQuestion "<add prompt>" (new task → with Claude)
 *  improve → same with the improve prompt and the verifier's notes (i)
 * add/improve install the domek skill first and expect DOMEK_RETURN_FILE (Claude touches it when done).
 */
export function sessionSpec(hub, dir, kind, ref) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  if (kind === 'resume') {
    const r = findRun(dir, ref);
    if (!r) throw new Error('this run has no session');
    if (noSessionReason(r)) throw new Error(noSessionReason(r));
    // sessionId/agent stay on the server (per PTY) – the Messages view reads that session's transcript
    // a name the user gave the entry goes to Claude Code too (--name, 030)
    const a = adapterOf(r);
    return { kind, cwd: r.cwd || dir, argv: [...resumeArgv(r), ...a.nameArgs(r)], title: r.name, returnFile: false, sessionId: r.sessionId, agent: a.id };
  }
  if (kind === 'add' || kind === 'improve') {
    const p = helperSessionPlan(hub, dir, kind, ref);
    return { kind, cwd: p.cwd, argv: p.argv, title: p.title, returnFile: true, sessionId: p.run.sessionId, agent: 'claude', run: p.run, helper: p.helper };
  }
  throw new Error(`unknown session kind "${kind}"`);
}

/**
 * "New automation → With Claude" (add) and "Improve with Claude" (improve) as OUR live session – a plan like
 * "New session" (customSessionPlan): a history entry (kind session, fixed name, run.helper), the shared PTY of the
 * terminal host (Messages and Terminal on the Mac and the phone), DOMEK_RETURN_FILE for the skill's hand-back.
 * Without the entry the session was listed as one "started outside domek.sh" – the phone could not write to it.
 * argv: <command> --disallowedTools=AskUserQuestion "<prompt>" --session-id <uuid> (the TUI's argv + the id).
 */
export function helperSessionPlan(hub, dir, kind, ref) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  const e = engineOf(hub, dir);
  let prompt;
  let name;
  let task = null;
  if (kind === 'add') {
    prompt = addWithClaudePrompt(e.projectDir);
    name = 'New automation · with Claude';
  } else if (kind === 'improve') {
    // 069 J (P2-6): "<task id>\n<run id>" – Fix with Claude from one run: that run (its error / remark) goes first
    const [taskId, focusId] = String(ref ?? '').split('\n');
    const s = e.schedules.find((x) => x.id === ref) || e.schedules.find((x) => x.id === taskId);
    if (!s) throw new Error(`no task "${taskId}"`);
    const runs = listRuns(e.projectDir).filter((r) => r.scheduleId === s.id);
    const focus = focusId && validRunId(focusId) ? runs.find((r) => r.id === focusId) || null : null;
    if (focusId && !focus) throw new Error('this run is not a run of the automation');
    prompt = improveWithClaudePrompt(e.projectDir, s, runs, focus ? focusRunText(e.projectDir, focus) : null);
    name = `Improve “${oneLineTitle(s.name)}” · with Claude`;
    task = s.id;
  } else throw new Error(`unknown session kind "${kind}"`);
  installSkill();
  const sessionId = randomUUID(); // given up front (as for New session), so Messages can find the transcript
  const run = {
    id: newSessionId(),
    kind: 'session',
    trigger: 'custom',
    name,
    nameLocked: true, // the history title stays this – not the long /domek instruction it starts with
    helper: kind,
    ...(task ? { helperTask: task } : {}),
    prompt: '',
    cwd: e.projectDir,
    agent: 'claude',
    command: e.command,
    claudeCommand: e.command,
    sessionId,
    startedAt: null,
    finishedAt: null,
    status: 'running',
    pid: null,
    hostPid: process.pid,
  };
  return { agent: 'claude', argv: [...commandParts(e.command), ...ADD_WITH_CLAUDE_ARGS, prompt, '--session-id', sessionId], cwd: e.projectDir, run, title: name, returnFile: true, helper: { kind, task } };
}

/**
 * 069 J (P2-6): the run "Fix with Claude" was opened from, as text for the improve prompt – what went wrong (the
 * error or the verifier's remark, once), the end of the agent's answer and the last steps of its transcript.
 */
export function focusRunText(dir, r) {
  const v = runVerdict(r);
  const tail = (s, n) => (s.length > n ? `…${s.slice(-n)}` : s);
  const lines = [`Run ${r.id} (${r.trigger || 'schedule'}, started ${r.startedAt || '?'}${r.finishedAt ? `, finished ${r.finishedAt}` : ''}), process status: ${r.status}`];
  if (v.state === 'failed') lines.push(`What went wrong: ${String(r.error || v.error || '').slice(0, 1500) || v.reason}`);
  if (r.verify?.state === 'done' && r.verify.summary && r.verify.summary !== r.error) lines.push(`The verifier (${r.verify.status}): ${String(r.verify.summary).slice(0, 1000)}`);
  if (r.verify?.suggestions?.length) lines.push(`The verifier's suggestions: ${r.verify.suggestions.join(' | ')}`);
  if (r.missingOutputs?.length) lines.push(`Missing required outputs: ${r.missingOutputs.join(', ')}`);
  if (r.result) lines.push(`The agent's final answer (end):\n${tail(String(r.result), 1500)}`);
  try {
    const steps = transcriptLines(readStream(dir, r.id).events)
      .filter((t) => t.kind !== 'info')
      .slice(-15)
      .map((t) => `${t.kind === 'tool' ? '→' : t.kind === 'error' ? '✖' : ' '} ${String(t.text).slice(0, 300)}`);
    if (steps.length) lines.push(`Its last steps:\n${steps.join('\n')}`);
  } catch {}
  return lines.join('\n');
}

/**
 * "New session" in the desktop app: an interactive Claude Code / Hermes Agent session in the project folder that
 * is kept in the history (session.js). Only the desktop window hosts these – it closes the entry when the PTY ends.
 * Also for a project without automations; not for one waiting for approval (its command is not trusted yet).
 */
export function customSessionPlan(hub, dir, agent, extraArgs = []) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  return sessionPlan(dir, agent, extraArgs);
}

/**
 * "Continue" on a session started outside domek.sh in a terminal (an agent without a chat – Antigravity): a new
 * terminal session that resumes it (<bin> --resume <id>). ref = "ext-<agent>-<session id>" (the history row's id); the
 * id must be the agent's and listed for this folder – the argv comes from here, never from the page.
 */
export function externalSessionPlan(hub, dir, ref) {
  const m = /^ext-([a-z]+)-(.+)$/.exec(String(ref || ''));
  if (!m || !isAgentId(m[1])) throw new Error('no such session');
  const a = adapterOf(m[1]);
  const id = m[2];
  if (!a.external.idOk(id)) throw new Error('invalid session id');
  const v = a.external.view(dir, id, Date.now());
  if (!v || v.ok === false) throw new Error(v?.error || 'no such session in this folder');
  return customSessionPlan(hub, dir, a.id, ['--resume', id]);
}

/** 185: Branch on a terminal session – a new live session that starts as a copy of its conversation (session.js branchPlan). */
export function branchSessionPlan(hub, dir, runId) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  if (!validRunId(runId)) throw new Error('this session cannot be branched');
  return branchPlan(dir, runId);
}

/** "Continue" on a closed terminal session of the history (session.js continuePlan) – the same entry runs again. */
export function continueSessionPlan(hub, dir, runId) {
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  if (!validRunId(runId)) throw new Error('this entry is not a terminal session');
  return continuePlan(dir, runId);
}

/** The agent picker of "New session": the project's default agent and which CLIs are installed. */
export function sessionAgentInfo(hub, dir) {
  const known = isKnown(hub, dir);
  return {
    agent: known ? defaultSessionAgent(dir) : 'claude',
    // state = ready | signed-out | missing (agents.js: cheap file checks; an agent only in ~/.local/bin joins PATH first)
    agents: AGENTS.map((id) => {
      const st = agentState(id);
      const found = commandExists(adapterOf(id).newSessionCommand(known ? hub.engines.get(dir)?.command : null)) || !!st?.installed;
      return { id, label: AGENT_LABELS[id], found, state: !found ? 'missing' : st?.state === 'signed-out' ? 'signed-out' : 'ready' };
    }),
  };
}
export { startSession, finishSession, continueSession, wakePlan, sleepSession, wakeSession, sleepExpired, takeOverPlan, stopOrphan, registerPtyHost, hostState } from './session.js';
/** Messages view of a terminal session – info from the terminal registry (terminal.js info(id)), never the page. */
export const sessionMessages = (info, since) => chat.sessionMessages(info, since);
/** one sub-agent of a terminal session (read-only) – info from the terminal registry, never the page. */
export const sessionSubagent = (info, agentId) => chat.sessionSubagent(info, agentId);
/**
 * one sub-agent of a chat (kind 'chat', ref = chat id) or of an external Claude Code session (kind 'ext', ref =
 * session id) – read-only. The callers check that dir is a registered project; ids are validated in chat / external.
 */
export function subagentThreadFor(dir, kind, ref, agentId) {
  try {
    if (kind === 'chat') return chat.chatSubagent(dir, ref, agentId);
    if (kind === 'ext') return external.externalSubagent(dir, ref, agentId);
    return { ok: false, error: 'unknown kind' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Chat sessions (chat.js) for the desktop IPC and the domek serve API – the callers check that dir is a registered
 * project (onProject); a project waiting for approval is refused (its command is not trusted yet).
 */
export function chatStartFor(hub, dir, opts) {
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    // 185: { branchOf: <chat id> } – a new chat that starts as a copy of that chat's conversation (its settings too)
    const o = opts && typeof opts === 'object' ? opts : {};
    const r = o.branchOf != null ? chat.chatBranch(dir, String(o.branchOf)) : chat.chatStart(dir, o);
    if (r.ok) hub.onChange?.();
    return r.ok ? { ok: true, chatId: r.chatId } : r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
export function chatSendFor(hub, dir, chatId, text) {
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    const r = chat.chatSend(dir, chatId, text, { onChange: () => hub.onChange?.() });
    if (!r?.busy && !r?.duplicate) hub.onChange?.(); // 146 e2: a queue asking "still working?" changes nothing
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
export function chatEventsFor(dir, chatId, since) {
  try {
    return chat.chatEvents(dir, chatId, since);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
/**
 * Approve / Deny of a deferred call of an automation run (Inbox card: runId + the call's hash as requestId) –
 * the decision is written for the run's hook and the run is resumed by its engine (here at once, else its tick).
 */
export function runDecideFor(hub, dir, runId, requestId, decision) {
  try {
    // 174: a run of the Inbox's automations (the Assistant's folder) – its own engine, its approval as "pending"
    const home = isAssistantDir(dir) ? homeEngine(hub) : null;
    if (home) dir = home.projectDir;
    else if (!isKnown(hub, dir) || isPending(hub, dir)) return { ok: false, error: 'unknown project' };
    const r = decideDeferred(dir, runId, typeof requestId === 'string' ? requestId : null, decision);
    if (!r.ok) return r;
    let c = { ok: false };
    try {
      const engine = home || hub.engines?.get(dir);
      c = engine ? engine.continueDeferred(runId) : { ok: false, error: 'project not loaded' };
    } catch (e) {
      c = { ok: false, error: e.message };
    }
    hub.onChange?.();
    return { ok: true, continued: !!c.ok, ...(c.ok ? {} : { note: c.error }) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
export function chatDecideFor(hub, dir, chatId, requestId, decision) {
  // the page's Inbox sends a deferred run's Approve / Deny through chatDecide too (no new channel needed)
  if (typeof requestId === 'string' && requestId.startsWith('defer:')) return runDecideFor(hub, dir, chatId, requestId.slice(6), decision);
  try {
    return chat.chatDecide(dir, chatId, requestId, decision);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
/**
 * the answer to a permission question of a live terminal's claude (its hook waits in another process: the
 * decision is a file, so any process – the app, serve, the phone through serve – may answer). Only a terminal of a
 * registered project that is not waiting for approval.
 */
export function termDecideFor(hub, key, requestId, decision) {
  try {
    const meta = readTerminalMeta(key);
    if (!meta || !isKnown(hub, meta.dir) || isPending(hub, meta.dir)) return { ok: false, error: 'no such question – it was answered or the terminal has ended' };
    return decide(key, requestId, decision);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
export function chatStopFor(hub, dir, chatId) {
  try {
    return chat.chatStop(dir, chatId);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
export async function chatEndFor(hub, dir, chatId) {
  try {
    const r = await chat.chatEnd(dir, chatId);
    hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
// ---------- the Assistant (168, src/assistant.js) ----------

/** Open the Assistant: its current conversation (started when there is none; fresh: a new one). → { ok, dir, chatId, agent }. */
export function assistantOpenFor(hub, opts) {
  try {
    // 175: preset – a new conversation whose first message (a text of src/assistant.js PRESETS) goes out at once
    const preset = opts?.preset ?? null;
    if (preset != null && !assistant.isPreset(preset)) return { ok: false, error: 'unknown preset' };
    if (preset) {
      const r = assistant.newAssistantChat();
      if (!r.ok) return r;
      hub.onChange?.();
      armDraftWatchers();
      const s = chat.chatSend(r.dir, r.chatId, assistant.PRESETS[preset], { onChange: () => hub.onChange?.() });
      if (s?.ok) hub.onChange?.();
      return s?.ok ? { ...r, sent: true } : { ...r, sent: false, sendError: s?.error || 'could not send' };
    }
    // 170: chatId – one conversation of the left column (it becomes the current one)
    const r = opts?.fresh ? assistant.newAssistantChat() : opts?.chatId != null ? (validRunId(opts.chatId) ? assistant.useAssistantChat(opts.chatId) : { ok: false, error: 'invalid conversation id' }) : assistant.ensureAssistant();
    if (r.ok && r.created) hub.onChange?.();
    if (r.ok) armDraftWatchers(); // its drafts folder can be watched now (e2)
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
/** The Assistant's drafts (pending; all: also the decided ones), newest first. */
export function assistantDraftsFor(opts) {
  try {
    const drafts = assistant.listDrafts({ all: !!opts?.all }).map(assistant.draftView);
    // e2: the folder and the current conversation – the page knows the Assistant's chat without starting one
    const chatId = assistant.currentAssistantChat();
    return { ok: true, drafts, pending: assistant.pendingDraftCount(), ...(chatId ? { dir: assistantRaw(), chatId } : {}) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
/** Send a draft (edits: { text } | { answers } – changed before sending). */
export async function assistantDraftApproveFor(hub, id, edits) {
  try {
    const r = await assistant.approveDraft(id, edits && typeof edits === 'object' ? edits : null);
    hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
export function assistantDraftEditFor(hub, id, edits) {
  try {
    const r = assistant.editDraft(id, edits);
    if (r.ok) hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
export function assistantDraftRejectFor(hub, id) {
  try {
    const r = assistant.rejectDraft(id);
    if (r.ok) hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
/**
 * 170: the Assistant's conversations for the left column (under the Inbox, like a project's sessions) – kept apart
 * from Active / Recent (never a project, never in "Needs you", automatic tabs or Continue). The same states as a
 * project's chat in activeView: waiting (an approval) · working (a turn) · open (its turn is done); 177: an ended one
 * is never listed (closed with End like a project's session – search and the timeline still find it). Shown: the
 * current conversation and every live one (asks, works, open in a tab of this client, active in the last
 * chatActiveMinutes) plus the `limit` newest others; more = how many others are left out ("Show more"). Nothing
 * auto-ends the Assistant's chats, so the idle open ones count against the limit too. Fixed order: newest started first.
 */
export const ASSISTANT_SHOW = 3;
export function assistantChatsView(now = new Date(), opts = {}) {
  const none = { dir: null, current: null, chats: [], more: 0, total: 0 };
  const dir = assistantRaw();
  if (!fs.existsSync(dir)) return none;
  let runs;
  try {
    runs = listRuns(dir);
  } catch {
    return none;
  }
  const t = now.getTime();
  const inTabs = openChatIds(opts);
  const freshMs = chatActiveMinutes() * 60_000;
  const current = assistant.currentAssistantChat();
  // listRuns leaves out a chat nobody wrote in – the current one is listed all the same ("+" → it shows at once)
  if (current && !runs.some((r) => r.id === current)) {
    try {
      const r = readRun(dir, current);
      if (r && r.kind === 'session' && r.mode === 'chat') runs = [...runs, { ...r, id: current }];
    } catch {}
  }
  const all = [];
  for (const r of runs) {
    if (r.kind !== 'session' || r.mode !== 'chat') continue;
    const open = !!r.chat?.open;
    // 177: an ended conversation leaves the list, like an ended session under its project (the history keeps it)
    if (!open) continue;
    const asks = open ? chatApprovals(r).length : 0;
    const busy = open && chatBusy(r);
    const lastMs = chat.chatLastActivity(dir, r);
    const live = open && (asks > 0 || busy || inTabs.has(r.id) || t - lastMs < freshMs);
    all.push({
      type: 'chat',
      assistant: true,
      dir,
      project: 'Assistant',
      runId: r.id,
      agent: r.agent || 'claude',
      title: r.prompt || (r.nameLocked && r.name) ? sessionTitle(r) : 'New conversation',
      state: !open ? 'ended' : asks ? 'waiting' : busy ? 'working' : 'open',
      open,
      live: !!live,
      current: r.id === current,
      approvals: asks,
      startedAt: r.startedAt || null,
      lastAt: lastMs ? new Date(lastMs).toISOString() : null,
      finishedAt: open ? null : r.finishedAt || null,
    });
  }
  all.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')) || String(b.runId).localeCompare(String(a.runId)));
  const limit = Number.isInteger(opts?.assistantLimit) ? Math.max(ASSISTANT_SHOW, Math.min(500, opts.assistantLimit)) : ASSISTANT_SHOW;
  let others = 0;
  const chats = all.filter((a) => a.live || a.current || others++ < limit);
  return { dir, current, chats, more: Math.max(0, others - limit), total: all.length };
}
/** 170: the Assistant's conversations (the API of the left column and of the phone's drawer). */
export function assistantChatsFor(opts) {
  try {
    return { ok: true, ...assistantChatsView(new Date(), opts && typeof opts === 'object' ? opts : {}) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
const pendingDrafts = () => {
  try {
    return assistant.pendingDraftCount();
  } catch {
    return 0;
  }
};

/**
 * External sessions (external.js): the transcript in the chat view, and "continue" = a domek chat with --resume.
 * The callers check that dir is a registered project; the id is validated (and its cwd checked) in external.js.
 */
export function externalSessionFor(dir, agent, id, since) {
  try {
    return external.externalSession(dir, agent, id, since);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
export function externalContinueFor(hub, dir, agent, id, text, opts) {
  if (isPending(hub, dir)) return { ok: false, error: 'this project waits for approval – approve it first' };
  try {
    const o = opts && typeof opts === 'object' ? opts : {};
    const r = external.externalContinue(dir, agent, id, text, { permissionMode: o.permissionMode || null, onChange: () => hub.onChange?.() });
    hub.onChange?.();
    return r;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export const CHAT_OPTIONS = {
  permissionModes: chat.CHAT_PERMISSION_MODES,
  defaultMode: chat.CHAT_DEFAULT_MODE,
  models: MODEL_ALIASES,
  allowedToolsExample: 'Read, Grep, Bash(git status), Bash(npm test *)',
  // Hermes Agent chat: its own approval rules or --yolo; the model is a provider name (free text)
  hermesModes: chat.HERMES_CHAT_MODES,
  hermesDefaultMode: chat.HERMES_DEFAULT_MODE,
};

/**
 * The user's shell runs the session as a login + interactive shell, so PATH (and aliases/version managers from
 * .zprofile/.zshrc) are the same as in their terminal, also when the app was started from Finder/Dock.
 * The words are passed as positional arguments ($@), never pasted into the script – prompts contain backticks and
 * "$DOMEK_RETURN_FILE". A non-POSIX $SHELL (fish, nu, …) parses -c differently, so /bin/sh -l runs those.
 */
// ---------- the app's left column (021): Active · Recent · Inbox across all projects ----------

/** A session's title (035 e3: src/session.js sessionTitleOf – never "Custom session…"). */
const sessionTitle = (r) => sessionTitleOf(r);
/**
 * The first prompt typed into a live Claude Code terminal (035 e3), from its transcript: the history entry gets its
 * prompt only when the session ends, so Active said "Custom session · Claude Code" all along. The transcript is
 * re-read only when it changed; once found the prompt is kept (the first prompt never changes).
 */
const oneLineTitle = (s) => {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
};
/** the agent's adapter reads it (liveFirstPrompt – Claude / Antigravity their transcript; Hermes none: ''). */
export function liveSessionPrompt(sessionId, agent = 'claude') {
  if (!sessionId) return '';
  return adapterOf(agent).liveFirstPrompt(sessionId) || '';
}
/**
 * the title of a live terminal in the Inbox, like in Active (035 e3): the user's name, else its first prompt
 * (claude), else its own title – never "Custom session · …" when its history entry knows better. Each project's
 * history is read once per call of the returned function's owner (one Inbox view).
 */
function liveTitles() {
  const runs = new Map();
  return (t) => {
    let r = null;
    if (t.runId && t.dir) {
      if (!runs.has(t.dir)) {
        try {
          runs.set(t.dir, new Map(listRuns(t.dir).map((x) => [x.id, x])));
        } catch {
          runs.set(t.dir, new Map());
        }
      }
      r = runs.get(t.dir).get(t.runId) || null;
    }
    if (r?.nameLocked && r.name) return r.name;
    const agent = t.agent || 'claude';
    const title = String(t.title || '');
    if (r && r.kind === 'session' && agent !== 'shell' && !title.endsWith('(continued)')) {
      const p = liveSessionPrompt(r.sessionId, r.agent);
      if (p) return oneLineTitle(p);
    }
    if (r && (!title || /^Custom session\b/.test(title))) return sessionTitleOf(r);
    return title || 'Terminal';
  };
}
/** Open chats (a turn in flight or not) of every approved project, with their pending approvals (mode ask). */
function eachProjectRuns(hub, fn, { home = false } = {}) {
  const pend = new Set(snapshotPending(hub));
  for (const dir of hub.dirs()) {
    if (pend.has(dir)) continue; // nothing of a project waiting for approval is trusted yet
    let runs;
    try {
      runs = listRuns(dir);
    } catch {
      continue;
    }
    fn(dir, path.basename(dir), runs, false);
  }
  // 174 (home): + the runs of the Inbox's automations – not the Assistant's conversations (they have their own list
  // under the Inbox, 170, and their own view)
  const he = home ? homeEngine(hub) : null;
  if (he) {
    try {
      fn(he.projectDir, HOME_LABEL, listRuns(he.projectDir).filter((r) => r.kind !== 'session'), true);
    } catch {}
  }
}
/** the sleeping terminal sessions of every approved project – [{ dir, run }] (a host adopts them after a restart). */
export function sleepingEntries(hub) {
  const out = [];
  eachProjectRuns(hub, (dir, _p, runs) => {
    for (const r of runs) if (r.kind === 'session' && r.mode !== 'chat' && r.status === 'running' && r.asleep) out.push({ dir, run: r });
  });
  return out;
}
const chatBusy = (r) => !!(r.turn || r.status === 'running');
// (an entry of an agent without a chat part reads as Claude's chat – chat.js chatAgentOf)
const chatApprovals = (r) => (chatBusy(r) && (adapterOf(r).chat || adapterOf('claude').chat).approvals ? pendingRequests(r.id) : []);

/** The ids of the chat tabs a client has open (031) – from the page, so checked and capped. */
function openChatIds(opts) {
  const list = opts && typeof opts === 'object' && Array.isArray(opts.openChats) ? opts.openChats : [];
  return new Set(list.slice(0, 200).filter(validRunId));
}

/**
 * "Active" in the app's left column: every live window of every project – chats that live now (031: working, waiting
 * for you = an approval of mode ask, or "open": shown in a tab of this client (opts.openChats = chat ids) or active
 * in the last chatActiveMinutes), live terminals of this process (liveTerms from the terminal host: working = output
 * in the last few seconds) and task runs in progress; "Recent" = sessions that ended last plus open chats idle for
 * longer (open: true – a message continues them as usual); inbox = how many items wait in the Inbox (inboxView).
 * A chat has no process between messages, so it is never "idle" like a terminal. External sessions are not scanned
 * here (that is per shown project only).
 */
/**
 * 185: what a row of the lists knows of branching – parent: { runId, title } (the left column hangs it under its
 * parent; "from: <title>" when the parent is not open) and canBranch (its agent can fork the conversation and there
 * is one). The page shows Branch only where canBranch is true; the server checks again when it is used.
 */
function branchInfo(r) {
  const out = {};
  if (r.parentRunId && validRunId(r.parentRunId)) out.parent = { runId: r.parentRunId, title: r.parentName || '' };
  if (r.kind === 'session' && r.agent !== 'shell' && adapterOf(r).branch && r.sessionId && (r.mode !== 'chat' || r.chat?.resumable)) out.canBranch = true;
  return out;
}
export function activeView(hub, liveTerms = [], now = new Date(), opts = {}) {
  const t = now.getTime();
  const inTabs = openChatIds(opts);
  const freshMs = chatActiveMinutes() * 60_000;
  const active = [];
  const recent = [];
  // the counter comes from the same list as the Inbox window (approvals + inputs + missing outputs)
  const box = inboxView(hub, liveTerms);
  // the host's Inbox events (src/inbox-events.js) are fed from this list – no second inboxView per poll
  if (typeof opts?.onInbox === 'function') opts.onInbox(box.items);
  const inbox = box.count;
  const asking = new Set(box.items.filter((i) => i.type === 'input').map((i) => `${i.dir}\n${i.runId}`));
  const termAsks = new Map();
  // 039 e2 approvals; 045: a question of the session (Hermes clarify) or its answer unseen for a while – waits for you too
  const termWaits = new Set();
  for (const i of box.items) {
    if (i.source?.kind !== 'terminal' || !i.source.pty) continue;
    if (i.type === 'approval') termAsks.set(i.source.pty, (termAsks.get(i.source.pty) || 0) + 1);
    else if (i.type === 'question' || i.type === 'waiting') termWaits.add(i.source.pty);
  }
  // a finished turn nobody has seen is a state in Active even when it asks nothing (then it is not in the Inbox)
  for (const x of liveTerms) if (x?.waiting && x.id) termWaits.add(x.id);
  const dirs = new Set();
  const termRuns = new Set(liveTerms.filter((x) => x.runId).map((x) => `${x.dir}\n${x.runId}`));
  const named = new Map(); // dir\nrunId → the user's name of a history entry (a live terminal shows it too)
  const sessRuns = new Map(); // dir\nrunId → a session entry (035 e3: a live terminal is titled by its first prompt)
  eachProjectRuns(hub, (dir, project, runs, home) => {
    if (!home) dirs.add(dir); // (live terminals: of projects only)
    for (const r of runs) {
      if (r.nameLocked && r.name) named.set(`${dir}\n${r.id}`, r.name);
      if (r.kind === 'session') sessRuns.set(`${dir}\n${r.id}`, r);
      // a session (or run) an agent started over MCP – the row shows who; 174: home = a run of the Inbox's automations
      const base = { dir, project, runId: r.id, agent: r.agent || 'claude', startedAt: r.startedAt || null, named: !!r.nameLocked, ...(r.origin?.by === 'mcp' ? { origin: r.origin } : {}), ...(home ? { home: true } : {}), ...branchInfo(r) };
      if (r.kind === 'session' && r.mode === 'chat' && r.chat?.open) {
        const asks = chatApprovals(r).length;
        const lastMs = chat.chatLastActivity(dir, r);
        const lastAt = lastMs ? new Date(lastMs).toISOString() : null;
        if (asks || chatBusy(r) || inTabs.has(r.id) || t - lastMs < freshMs) {
          active.push({ ...base, type: 'chat', title: sessionTitle(r), state: asks ? 'waiting' : chatBusy(r) ? 'working' : 'open', approvals: asks, lastAt });
        } else recent.push({ ...base, type: 'chat', title: sessionTitle(r), open: true, finishedAt: null, lastAt });
      } else if (r.kind === 'session') {
        // running with no terminal anywhere (its host was killed) – a row of its own: Take over from its entry
        if (r.status === 'running' && r.detached && !termRuns.has(`${dir}\n${r.id}`)) {
          active.push({ ...base, type: 'session', title: sessionTitle(r), state: 'detached', detached: r.detached });
          continue;
        }
        // 146: running, its terminal held by another domek window or process (the desktop app's own terminal, a
        // second serve) – it was in neither list here (the phone did not see it at all); a row that says where it is
        if (r.status === 'running' && r.mode !== 'chat' && !termRuns.has(`${dir}\n${r.id}`)) {
          active.push({ ...base, type: 'session', title: sessionTitle(r), state: 'elsewhere' });
          continue;
        }
        if (termRuns.has(`${dir}\n${r.id}`) || r.status === 'running') continue; // live: from liveTerms below
        recent.push({ ...base, type: r.mode === 'chat' ? 'chat' : 'session', title: sessionTitle(r), finishedAt: r.finishedAt || r.startedAt || null });
      } else if (r.status === 'running' || r.status === 'waiting_input' || (r.status === 'waiting_approval' && !deferExpired(r))) {
        // waiting for you (028): a run held in "waiting_input", or a live one whose request_input is still open;
        // a run stopped at a deferred call ("waiting_approval")
        const waiting = r.status === 'waiting_input' || r.status === 'waiting_approval' || asking.has(`${dir}\n${r.id}`);
        active.push({ ...base, type: 'run', title: r.name || 'Run', scheduleId: r.scheduleId ?? null, state: waiting ? 'waiting' : 'working' });
      }
    }
  }, { home: true });
  // every live terminal carries lastAt (its last output / input) when known – the left column (139) and the
  // automatic tabs measure idleness from it, not from the session's start
  for (const x of liveTerms) {
    if (!dirs.has(x.dir)) continue;
    // busy (Antigravity) – its transcript says whether a turn runs; otherwise output / input within 5 s
    const working = typeof x.busy === 'boolean' ? x.busy : x.lastAt && t - x.lastAt < 5000;
    const asks = termAsks.get(x.id) || 0; // its claude waits for a permission answer
    const sr = x.runId && x.agent !== 'shell' ? sessRuns.get(`${x.dir}\n${x.runId}`) : null;
    const first = sr && !sr.nameLocked && !String(x.title || '').endsWith('(continued)') ? liveSessionPrompt(sr.sessionId, sr.agent) : '';
    const prompted = first ? oneLineTitle(first) : '';
    const origin = x.runId ? sessRuns.get(`${x.dir}\n${x.runId}`)?.origin : null;
    const own = x.runId ? sessRuns.get(`${x.dir}\n${x.runId}`) : null;
    active.push({ ...(asks ? { approvals: asks } : {}), ...(origin?.by === 'mcp' ? { origin } : {}), ...(own && x.agent !== 'shell' ? branchInfo(own) : {}), type: 'term', pty: x.id, dir: x.dir, project: path.basename(x.dir), runId: x.runId || null, agent: x.agent || 'claude', title: (x.runId && named.get(`${x.dir}\n${x.runId}`)) || prompted || x.title || 'Terminal', named: !!(x.runId && named.has(`${x.dir}\n${x.runId}`)), ...(prompted ? { promptTitle: true } : {}), kind: x.kind || null, startedAt: x.startedAt ? new Date(x.startedAt).toISOString() : null, state: asks || termWaits.has(x.id) ? 'waiting' : x.sleeping ? 'sleeping' : working ? 'working' : 'idle', ...(x.waiting?.since ? { waitSince: x.waiting.since } : {}), ...(x.lastAt || x.sleeping ? { lastAt: x.lastAt ? new Date(x.lastAt).toISOString() : null } : {}) });
  }
  active.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  const when = (a) => String(a.finishedAt || a.lastAt || '');
  recent.sort((a, b) => when(b).localeCompare(when(a)));
  // every open chat stays reachable (auto-end keeps them few); the ended ones: the last 8, or (146 e2: "Show more")
  // as many as the page asks for – recentMore = how many ended ones are left out
  const limit = Number.isInteger(opts?.recentLimit) ? Math.max(8, Math.min(500, opts.recentLimit)) : 8;
  let ended = 0;
  const shown = recent.filter((a) => a.open || ended++ < limit);
  const recentMore = Math.max(0, ended - limit);
  // the projects with something in the Inbox – always in the left column's short list
  const inboxDirs = [...new Set(box.items.map((i) => i.dir).filter(Boolean))];
  // 170: the Assistant's conversations – their own list (under the Inbox), not part of active / recent
  let asst = null;
  try {
    asst = assistantChatsView(now, opts);
  } catch {}
  // 183: the sessions marked unread by hand (shared by the desktop app and the phone – src/unread-marks.js)
  let marks = [];
  try {
    marks = unreadMarks(t);
  } catch {}
  return { now: now.toISOString(), active, recent: shown, recentMore, unreadMarks: marks, inbox, inboxDirs, newOutputs: box.newOutputs, assistantDrafts: box.assistantDrafts, assistant: asst && asst.dir ? { dir: asst.dir, current: asst.current, chats: asst.chats, more: asst.more } : null };
}

/** 183: Mark as unread / Mark as read (on = false – also when the session is opened). */
export function setUnreadMarkFor(key, on) {
  try {
    return setUnreadMark(key, !!on);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * The Inbox (021, base for 028): everything that waits for the user, one list across projects. Every item has a
 * type (approval · input · missing_output · 045: question – a live session asks with options; waiting – a live
 * session finished its turn, nobody has looked for a while and – 065 – its last message asks the user something) and the
 * shared row fields (065: new outputs are left out – only what needs the user):
 * dir · project · source (where it comes from) · what (what is needed) · since.
 * liveTerms: the live terminals of this process (and of the serve, in the app) with their waiting / question (src/terminal.js).
 */
export function inboxView(hub, liveTerms = []) {
  const items = [];
  let homeRuns = null;
  eachProjectRuns(hub, (dir, project, runs, home) => {
    const hm = home ? { home: true } : {}; // 174: an item of the Inbox's automations (the Assistant's folder)
    if (home) homeRuns = runs;
    for (const r of runs) {
      if (r.kind !== 'session' || r.mode !== 'chat' || !r.chat?.open) continue;
      for (const a of chatApprovals(r)) {
        items.push({ type: 'approval', key: `approval:${r.id}:${a.id}`, dir, project, source: { kind: 'chat', runId: r.id, title: sessionTitle(r), agent: r.agent || 'claude' }, what: `${a.title || a.tool}`, since: a.at || null, chatId: r.id, requestId: a.id, approval: a });
      }
    }
    // an automation run of Claude stopped at a deferred call (src/run-settings.js) – Approve / Deny resumes it
    for (const r of runs) {
      const call = r.kind !== 'session' && r.status === 'waiting_approval' && !deferExpired(r) ? deferredCall(r) : null;
      if (!call) continue;
      const a = { id: call.hash, tool: call.tool, ...describeCall(call.tool, call.input), at: call.at };
      items.push({ type: 'approval', key: `defer:${r.id}:${call.hash}`, dir, project, ...hm, source: { kind: 'run', runId: r.id, title: r.name || 'Run', agent: 'claude' }, what: `${a.title || a.tool}`, since: call.at, runId: r.id, deferRun: true, automation: r.name || null, requestId: call.hash, approval: a });
    }
  }, { home: true });
  // questions of a live claude in a terminal (any process: the app's own PTYs or serve's)
  const shown = new Set(hub.dirs().filter((d) => !snapshotPending(hub).includes(d)));
  const titleOf = liveTitles();
  const seenPty = new Set();
  for (const t of terminalApprovals()) {
    const dir = t.meta.dir;
    if (!shown.has(dir)) continue;
    const title = titleOf({ dir, runId: t.meta.runId, title: t.meta.title, agent: 'claude' });
    const source = { kind: 'terminal', runId: t.meta.runId || null, pty: t.meta.pty || null, title, agent: 'claude' };
    for (const a of t.pending) {
      // AskUserQuestion – a question card (answered through its hook: updatedInput.answers), not an approval
      if (a.kind === 'question') {
        if (!a.questions?.length) continue;
        if (source.pty) seenPty.add(source.pty); // its "waits for your answer" (if any) is this question
        items.push({ type: 'question', key: `question:${t.key}:${a.id}`, dir, project: path.basename(dir), source, what: a.questions.map((q) => q.question).join(' · '), since: a.at || null, termKey: t.key, requestId: a.id, question: { id: a.id, questions: a.questions, since: a.at || null } });
        continue;
      }
      items.push({ type: 'approval', key: `approval:${t.key}:${a.id}`, dir, project: path.basename(dir), source, what: `${a.title || a.tool}`, since: a.at || null, termKey: t.key, requestId: a.id, approval: a });
    }
  }
  // live sessions that wait for the user – a question with options (at once), an answer nobody has seen (after ~2 min)
  for (const t of Array.isArray(liveTerms) ? liveTerms : []) {
    // a finished turn only when its last message asks something (asks: true – a serve without it: no entry)
    const waits = t?.waiting?.asks === true;
    if (!t || !shown.has(t.dir) || seenPty.has(t.id) || (!waits && !t.question)) continue;
    seenPty.add(t.id);
    const agent = agentOf(t);
    const source = { kind: 'terminal', runId: t.runId || null, pty: t.id, title: titleOf(t), agent };
    const base = { dir: t.dir, project: path.basename(t.dir), source };
    if (t.question && Array.isArray(t.question.questions)) {
      items.push({ ...base, type: 'question', key: `question:${t.id}:${t.question.id}`, what: t.question.questions.map((q) => q.question).join(' · '), since: t.question.since || new Date(t.lastAt || Date.now()).toISOString(), question: t.question });
    } else if (waits) {
      items.push({ ...base, type: 'waiting', key: `waiting:${t.id}:${t.waiting.since}`, what: 'waits for your answer', since: t.waiting.since, text: t.waiting.text || '' });
    }
  }
  items.sort((a, b) => String(a.since || '').localeCompare(String(b.since || '')));
  // declared inputs / outputs of automation runs (028, src/io.js): input · missing_output · output – same row fields;
  // dir mapped back to the hub's spelling (io keeps the canonical path), projects waiting for approval left out
  const pend = new Set(snapshotPending(hub));
  const dirs = hub.dirs().filter((d) => !pend.has(d));
  // 174: + the Assistant's folder (the Inbox's automations) – its requests and billing stops, labelled as the Inbox's
  const he = homeEngine(hub);
  const hd = he ? he.projectDir : null;
  const ioDirs = hd ? [...dirs, hd] : dirs;
  const byCanon = new Map(ioDirs.map((d) => [registry.canon(d), d]));
  const homed = (it) => (hd && it.dir === hd ? { ...it, project: HOME_LABEL, home: true } : it);
  // one card per project whose run was stopped for paid API / extra usage (src/billing.js)
  items.push(...billingItems(ioDirs).map(homed));
  for (const it of inboxItems({ projects: ioDirs })) {
    if (it.type === 'output') continue; // new outputs are not something to do – the project / run shows them
    const dir = byCanon.get(it.dir);
    if (dir) items.push(homed({ ...it, dir }));
  }
  // an agent signed out for unattended runs (src/preflight.js) – one card for the agent, not one per automation
  for (const [agent, hs] of Object.entries(agentHealth())) {
    if (!hs?.loggedOut) continue;
    items.push({ type: 'agent', key: `agent:${agent}:logged-out`, dir: null, project: null, source: { kind: 'agent', agent, title: AGENT_LABELS[agent] || agent }, agent, what: 'signed out – its automations do not start', reason: hs.reason || null, since: hs.since || null, checkedAt: hs.checkedAt || null });
  }
  // 168: drafts of the Assistant waiting for the user – a number next to the counter (cards: the Assistant's view)
  return { items, ...inboxCounts(items), assistantDrafts: pendingDrafts(), homeSig: homeSignature(hub, homeRuns) };
}

/**
 * 174: what the Inbox's Automations card shows, as one short string – its domek.json (mtime, size), its approval,
 * the engine's automations and its latest runs (id, status, verifier). The page fetches the full projectView of the
 * Assistant's folder only when this moves (or once a minute for the next-run times), not on every 2.5 s poll.
 * runs: the folder's non-session runs when already listed (inboxView), else listed here. null = no such folder.
 */
export function homeSignature(hub, runs = null) {
  const e = typeof hub.syncAssistant === 'function' ? hub.syncAssistant() : null;
  if (!e) return null;
  let file = '';
  try {
    const st = fs.statSync(configPath(e.projectDir));
    file = `${st.mtimeMs}:${st.size}`;
  } catch {}
  let list = runs;
  if (!list) {
    try {
      list = listRuns(e.projectDir).filter((r) => r.kind !== 'session');
    } catch {
      list = [];
    }
  }
  const parts = [file, e.pending || '', e.configError || '', e.schedules.map((s) => `${s.id}:${s.enabled ? 1 : 0}`).join(','), list.length, ...list.slice(0, 40).map((r) => `${r.id}:${r.status}:${r.verify?.state || ''}:${r.finishedAt || ''}`)];
  let h = 0;
  for (const ch of parts.join('|')) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0;
  return `${list.length}.${(h >>> 0).toString(36)}`;
}

/**
 * "Check for tonight" (Agents) – Claude's sign-in and the MCP servers of every approved project, asked now with
 * the tasks' own commands. Asked by THIS process (serve / the app), not by the daemon if another process owns the
 * schedules – the daemon asks the same before every run.
 */
export async function agentsCheck(hub) {
  const pend = new Set(snapshotPending(hub));
  const dirs = hub.dirs().filter((d) => !pend.has(d));
  const r = await checkTonight({ dirs, schedulesOf: (d) => hub.engines.get(d)?.schedules || loadConfig(d).schedules });
  return { ok: true, ...r };
}

/** Inbox counter: things that need the user (approval, question, input, missing output, a session that asks, 094: an agent signed out). */
export const INBOX_ACTION = new Set(['approval', 'input', 'missing_output', 'question', 'waiting', 'agent', 'paid_api']);

export function inboxCounts(items) {
  const count = items.filter((i) => INBOX_ACTION.has(i.type)).length;
  return { count, newOutputs: items.length - count };
}

const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash']);
export function shellLaunch(argv, shell = process.env.SHELL || '/bin/zsh') {
  const posix = POSIX_SHELLS.has(path.basename(String(shell || '')));
  const file = posix ? shell : '/bin/sh';
  return { file, args: [...(posix ? ['-l', '-i'] : ['-l']), '-c', 'exec "$@"', 'domek', ...argv.map(String)] };
}
