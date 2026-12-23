// Project snapshots, approval workflows, project detail view, project config/lifecycle actions, and usage view.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectStats, outcome } from '../core/hub.js';
import { listRuns, loadState } from '../core/store.js';
import { moveConfig, configLocation, configPath, emptyConfig, saveConfig, updateConfig } from '../core/config.js';
import * as registry from '../core/registry.js';
import { approvalView } from '../guards/approval-view.js';
import { daemonPid } from '../server/daemon.js';
import { describeSchedule, formatWhen, nextRun } from '../core/schedule.js';
import { commandParts } from '../sessions/runner.js';
import { envVar } from '../core/brand.js';
import { learnStamp } from '../core/learn.js';
import { foldMissed, taskState } from '../core/autostate.js';
import { assistantRaw } from '../sessions/assistant-env.js';
import { usageView } from '../core/usage.js';
import { statsView } from '../core/stats.js';
import { isKnown, isAssistantDir, canApprove, pendingDirs, snapshotPending, isPending, iso, when } from './guards.js';
import { runSummary, withExternal } from './runs.js';
import { exampleList } from './examples.js';
import { projectJournal, projectMainAgent, projectReview } from './review.js';

/** Tokens and cost – today / 7 days / 30 days, by project and by agent (src/usage.js; fresh: skip the memo). */
export const usageFor = (opts) => usageView({ fresh: !!(opts && typeof opts === 'object' && opts.fresh) });

/**
 * 246: Stats – usage plus the work-hygiene measures, all projects or one (src/core/stats.js). Read-only: it only
 * filters what the overall view shows anyway, so a project no longer registered (still in the history) can be opened.
 */
export function statsFor(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const project = typeof o.project === 'string' && o.project ? o.project : null;
  if (project && (project.length > 4096 || !path.isAbsolute(project))) return { ok: false, error: 'not a project folder' };
  return statsView({ project, fresh: !!o.fresh, format: o.export === 'csv' || o.export === 'json' ? o.export : null });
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
      schedules: st.schedules,
      enabled: st.enabled,
      invalid: st.invalid,
      runs: st.runs,
      done: st.done,
      warning: st.warning,
      error: st.error,
      missed: st.missed,
      stopped: st.stopped || 0, // Stops by the user – never in error / recent.error
      active: st.active,
      recent: st.recent || { warning: 0, error: 0 }, // ⚠ / ✗ of the last 7 days (the left column)
      lastProblem: st.lastProblem || null,
      lastActivity: st.lastActivity || null, // newest run / session / chat turn – the left column's 48 h split
      addedAt: added.get(dir) || null, // a folder added in the last 48 h stays in the left column's short list
      owner: st.owner || null,
      pending: !!(st.pending || hub.engines.get(dir)?.pending), // found automatically or its command changed – waits for approval, schedule not running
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
    homeDir: assistantRaw(), // the Assistant's folder – the Inbox's automations (never in `projects`)
  };
}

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
    // the Assistant's domek.json changed outside domek.sh – approving it pins what the Inbox showed
    const e = hub.engineAt?.(dir);
    if (!e?.checkApproval()) return { ok: false, error: "the Assistant's automations are not waiting for approval" };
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
  // the Assistant's folder – the Inbox's automations (home: true; no folder yet = nothing yet, not missing)
  const home = isAssistantDir(dir);
  if (home) {
    const he = hub.engineAt?.(dir);
    if (!he) return { dir: assistantRaw(), name: 'Assistant', home: true, command: registry.defaultCommand(), commandOk: true, schedules: [], runs: [], examples: exampleList(dir, { home: true }) };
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
    // status line, last result, trends, bar, auto-pause, waiting catch-up (autostate.taskState)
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
    ...(home && e.pending ? { pendingSig: registry.commandSignature(registry.fileConfig(dir).config || {}) } : {}),
    command: e.command,
    commandOk: registry.commandExists(e.command),
    configError: e.configError,
    isOwner: e.isOwner,
    lock: e.lockInfo ? { pid: e.lockInfo.pid, mode: e.lockInfo.mode } : null,
    schedules,
    // 217: nothing scheduled yet – examples that open the filled-in form
    ...(schedules.length ? {} : { examples: exampleList(dir, { home }) }),
    // the project journal – newest entry first (the view's "Recently" card and its timeline)
    journal: projectJournal(e, dir, runs),
    // the project's main agent and check domek (the "Suggestions" card)
    mainAgent: projectMainAgent(dir),
    review: projectReview(dir, runs, now),
    // also the sessions of this folder started outside domek (scanned only here – while a page shows the project)
    runs: withExternal(dir, runs, now, fold, e.schedules),
  };
}

/** f on the TUI dashboard: search the disk for domek.json now (respects DOMEK_NO_DISCOVERY like the TUI). */
export function rescan(hub) {
  if (envVar('NO_DISCOVERY')) return { ok: false, error: 'project discovery is off (DOMEK_NO_DISCOVERY)' };
  if (hub.discovering) return { ok: true, already: true };
  hub.discover(true);
  return { ok: true };
}

// ---------- projects (a / c / x in the TUI) ----------

export const commandInfo = (command) => {
  const c = String(command || '').trim() || registry.defaultCommand();
  return { command: c, found: registry.commandExists(c), bin: commandParts(c)[0] };
};

export function defaultProjectCommand() {
  return registry.defaultCommand();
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
    const fc = registry.fileConfig(dir);
    // hooks / MCP servers of the folder are shown before they run, too
    const trivial = (!exists || registry.isTrivialConfig(fc.config)) && !registry.agentItems(dir, fc.config).length;
    const approvedNow = exists && isKnown(hub, dir) && registry.projectApproval(dir, fc.config).approved;
    if (!trivial && !approvedNow) {
      if (edit) return { ok: false, error: 'this project is waiting for approval – approve it first' };
      if (!exists) saveConfig(dir, emptyConfig(command), where); // a folder with only hooks / MCP servers gets its (empty) file
      registry.registerProject(dir);
      const e = hub.get(dir);
      e.reload();
      const pending = !registry.projectApproval(dir, registry.fileConfig(dir).config).approved;
      return { ok: true, dir: e.projectDir, pending };
    }
    if (!exists) saveConfig(dir, emptyConfig(command), where);
    else
      updateConfig(dir, (c) => {
        c.command = command;
      });
    // the user set the command here: an empty / new file is approved; an approved one follows by saveConfig's re-pin
    // (never a blanket approve – it would also approve anything written into the file since it was last approved)
    if (trivial) registry.registerProject(dir, { approve: true });
    else registry.registerProject(dir);
    const e = hub.get(dir);
    e.reload();
    return { ok: true, dir: e.projectDir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Where a project's config is – { ok, where: "project" | "home", path, exists } (for the project settings). */
export function projectConfigLocation(hub, dir) {
  if (!isKnown(hub, dir)) return { ok: false, error: 'unknown project – add the folder first' };
  return { ok: true, ...configLocation(dir) };
}

/** Moves a project's config into its folder (to = "project") or out of it ("home"); the engine follows. */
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
    const entry = registry.unregisterProject(dir);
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
    registry.restoreProjectEntry(hit.entry);
    hub.sync();
    return { ok: true, dir: key };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
