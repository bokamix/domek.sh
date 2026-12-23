// Scheduler engine – no UI. Used by the TUI and by `domek daemon`.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, configPath, chatAutoEndHours, journalHours, journalEnabled, journalModel, mainAgentOf, AGENT_LABELS, setEnabled, globalMainAgent } from './config.js';
import { WakeTracker } from '../server/wake.js';
import { failureStreak } from './autostate.js';
import { journalTick } from '../sessions/journal.js';
import { autoEndIdleChats } from '../sessions/chat.js';
import { migrateProject, projectDataPath } from './migrate.js';
import { defaultCommand, projectApproval } from './registry.js';
import { runsBetween, nextRun } from './schedule.js';
import { listRuns, loadState, saveState, acquireLock, releaseLock, readLock, saveRun, sameProcess } from './store.js';
import { startRun, stopRun, continueRun, continueDeferred, deferExpired } from '../sessions/runner.js';
import { readDecision, clearRunSettings } from '../guards/run-settings.js';
import { settleIO, undelivered, readAnswer } from '../mcp/io.js';
import { startVerify, needsVerify } from '../sessions/verify.js';
import { ownRun } from './runmeta.js';
import { holdForLimit, resumeAfterLimit } from './limits.js';
import { timing, logError } from '../server/diag.js';
import { preflightGate, preflightWarm, preflightReady } from '../guards/preflight.js';
import { paidGate } from './billing.js';

export const GRACE_MS = 2 * 60 * 1000; // max lateness at which a due run still fires normally
export const MAX_DUE = 1000; // backlog walked per task and tick
const TICK_MS = 10 * 1000;

export class Engine {
  constructor(projectDir, { mode = 'tui', log = () => {}, onChange = () => {}, wake = null, home = false } = {}) {
    this.projectDir = projectDir;
    // 173 e2: the Assistant's folder (the Inbox's automations) – its journal always on, written by the global main
    // agent; its conversations are never ended by the idle rule (they are the Assistant's history)
    this.home = home;
    // 069 H: sleep gaps seen by this process's ticks + "fully awake?" (catch-ups wait out DarkWake; sleep is not run time)
    this.wake = wake || new WakeTracker();
    this.mode = mode;
    this.log = log;
    this.onChange = onChange;
    this.timer = null;
    this.isOwner = false;
    this.lockInfo = null;
    this.lastGood = { schedules: [], config: null };
    this.configError = null;
    this.configExists = false;
    this.active = new Map(); // runId -> run (started by this process)
    this.runs = [];
    this.command = defaultCommand();
    this.reload();
  }

  reload() {
    const r = loadConfig(this.projectDir);
    this.configExists = r.exists;
    if (r.error) {
      this.configError = r.error; // keep the last valid config
    } else {
      this.configError = null;
      this.lastGood = { schedules: r.schedules, config: r.config };
      this.command = r.config.command || defaultCommand();
    }
    this.checkApproval();
  }

  /**
   * Projects found by discovery (or whose command changed) wait for the user's approval: no schedule,
   * no verification, no manual runs from the dashboard. One-off CLI use (`domek run`) is explicit.
   */
  checkApproval() {
    if (this.mode === 'cli') return (this.pending = null);
    try {
      const a = projectApproval(this.projectDir, this.lastGood.config || null);
      this.pending = a.approved ? null : a.reason;
    } catch {
      this.pending = this.pending ?? null;
    }
    return this.pending;
  }

  get schedules() {
    return this.lastGood.schedules;
  }

  start() {
    this._onFile = () => {
      if (this.timer) this._watch(); // the config moved between the project and ~/.domek/projects/
      this.reload();
      this.onChange();
    };
    migrateProject(this.projectDir); // the new version runs this project: zenobot.json, cc-scheduler.json / .zenobot/, .cc-scheduler/ → new names
    this._watch();
    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    return this;
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null; // without this hub.start() would not resume the engine after a handoff
    if (this._watched) fs.unwatchFile(this._watched, this._onFile);
    this._watched = null;
    releaseLock(this.projectDir);
    this.isOwner = false;
  }

  /** Watches the config file; follows it when a deferred migration renamed it (old name → domek.json). */
  _watch() {
    const p = configPath(this.projectDir);
    // an idle project (no config, no runs – a folder from the agents' history) polls its config every 5 s
    const interval = this._idleWatch ? 5000 : 1000;
    if (p === this._watched && interval === this._watchInterval) return;
    if (this._watched) fs.unwatchFile(this._watched, this._onFile);
    fs.watchFile(p, { interval }, this._onFile);
    this._watched = p;
    this._watchInterval = interval;
  }

  tick(now = new Date()) {
    const t0 = performance.now();
    try {
      this._tick(now);
    } finally {
      timing('tick', 'engine', performance.now() - t0, { ctx: { project: this.projectDir } }); // 055
    }
  }

  /**
   * a project with no config and no history in domek.sh yet (a folder found in the agents' history): nothing to
   * schedule, verify or resume – no lock, no state, no log written for it (nothing in ~/.domek/projects/ either).
   */
  idle() {
    if (this.configExists) return false;
    try {
      return !fs.existsSync(path.join(projectDataPath(this.projectDir), 'runs'));
    } catch {
      return false;
    }
  }

  _tick(now) {
    // nothing here may throw: it runs from setInterval, and an exception would kill the whole hub (all projects)
    let idle = false;
    try {
      // a config file created later (domek.json in the folder, or Add automation → ~/.domek/projects/) is followed
      if (this.timer && configPath(this.projectDir) !== this._watched) {
        this._watch();
        this.reload();
      }
      idle = this.idle();
      if (this._watched && idle !== !!this._idleWatch) {
        this._idleWatch = idle;
        this._watch();
      }
    } catch {}
    try {
      const gap = this.wake.tick(now.getTime());
      if (gap && !idle) this.log(`the computer slept ${Math.round((gap.to - gap.from) / 60000)} min (no ticks since ${new Date(gap.from).toISOString()})`);
    } catch {}
    try {
      // an idle project has nothing to migrate and nothing that could run – no approval check (it reads
      // projects.json and the agent files up to the git root) until a config or runs/ shows up; reload() (start, the
      // config file changing) and the app's approve / the chat start (hooks.js) still check it directly
      if (!idle) {
        if (this.timer && this._watched && migrateProject(this.projectDir)) this._watch(); // retried while an old process held it
        this.checkApproval();
      }
      if (this.pending || idle) {
        if (this.isOwner) releaseLock(this.projectDir);
        this.isOwner = false;
        this.lockInfo = null;
      } else {
        this.isOwner = acquireLock(this.projectDir, this.mode);
        this.lockInfo = this.isOwner ? null : readLock(this.projectDir);
      }
      this.error = null;
    } catch (e) {
      // e.g. EACCES on .domek/ – the project is marked, the others keep running
      this.isOwner = false;
      this.lockInfo = null;
      this.error = e.message;
      this.log(`project error: ${e.message}`);
      logError('engine', e, { project: this.projectDir });
    }
    if (this.isOwner) {
      for (const [what, fn] of [
        ['scheduler', () => this.checkSchedules(now)],
        ['verification', () => this.verifyPending(now)],
        ['timeout', () => this.enforceTimeouts(now)],
        ['inputs', () => this.resumeAnswered()],
        ['approvals', () => this.resumeDecided(now)], // 089
        ['chats', () => this.autoEndChats(now)],
        ['journal', () => this.journalStep(now)],
      ]) {
        try {
          fn();
        } catch (e) {
          this.error = e.message;
          this.log(`${what} error: ${e.stack || e.message}`);
          logError('engine', e, { project: this.projectDir, what });
        }
      }
    }
    try {
      this.onChange();
    } catch {}
  }

  checkSchedules(now) {
    const state = loadState(this.projectDir);
    state.sched = state.sched || {};
    const runs = listRuns(this.projectDir);
    let paused = false;
    try {
      for (const s of this.schedules) {
        try {
          if (this.autoPause(s, state, runs, now)) {
            paused = true;
            continue;
          }
          this.checkOne(s, state, runs, now);
          preflightWarm(this, s, state.sched[s.id], now); // checks before a run, warmed up ahead of it
        } catch (e) {
          // one bad task must not stop the others (nor the state save below)
          this.log(`[${s.name}] error: ${e.stack || e.message}`);
        }
      }
    } finally {
      if (paused) this.reload();
      state.heartbeat = now.toISOString();
      state.owner = { pid: process.pid, mode: this.mode };
      saveState(this.projectDir, state);
    }
  }

  checkOne(s, state, runs, now) {
    if (!s.parsed || s.error) return; // an invalid task (e.g. a typo in the model) never fires
    const key = s.id;
    const st = state.sched[key];
    const sig = `${s.schedule}`;
    // new entry or changed schedule – count from now (an auto-pause and its streak start survive an edit)
    if (!st || st.schedule !== sig) {
      state.sched[key] = { schedule: sig, handled: now.toISOString(), ...(st?.paused ? { paused: st.paused } : {}), ...(st?.streakFrom ? { streakFrom: st.streakFrom } : {}) };
      return;
    }
    // 234: the undo window of a just-added automation – runs due before notBefore are skipped (not missed)
    if (s.notBefore && now.getTime() < Date.parse(s.notBefore)) {
      st.handled = now.toISOString();
      delete st.pendingCatchUp;
      return;
    }
    // a run held back by the plan limit starts after the reset (src/limits.js)
    if (resumeAfterLimit(this, s, st, runs, now)) {
      st.handled = now.toISOString();
      delete st.pendingCatchUp;
      return;
    }
    if (!s.enabled) {
      // disabled: move the marker forward so re-enabling doesn't produce a backlog
      st.handled = now.toISOString();
      delete st.pendingCatchUp;
      return;
    }
    const due = runsBetween(s.parsed, new Date(st.handled), now, MAX_DUE);
    if (!due.length) return this.pendingCatchUp(s, st, runs, now);
    let latest = due[due.length - 1];
    let missedCount;
    if (due.length >= MAX_DUE) {
      // a long gap (e.g. every-minute task after days off): don't walk the backlog in chunks – everything up to
      // now is handled at once; only the run inside the grace window (if any) counts as on time
      const recent = runsBetween(s.parsed, new Date(now - GRACE_MS), now, MAX_DUE);
      latest = recent.length ? recent[recent.length - 1] : latest;
      st.handled = now.toISOString();
      missedCount = `${MAX_DUE}+`;
    } else {
      st.handled = latest.toISOString();
    }
    const onTime = now - latest <= GRACE_MS;
    const missed = onTime ? due.slice(0, -1) : due;
    if (missed.length) {
      const n = missedCount || missed.length;
      this.recordMeta(s, 'missed', missed[missed.length - 1], {
        missedCount: typeof n === 'number' ? n : MAX_DUE,
        error: `missed ${n} run(s) – the scheduler was not running then${s.catchUp && !onTime ? ' (catchUp: catching up now)' : ''}`,
      });
    }
    if (onTime) {
      delete st.pendingCatchUp; // the run on time covers a catch-up still waiting for the computer to wake
      if (!this.blocked(s, runs, latest) && !holdForLimit(this, s, st, 'schedule', latest, { now })) this.fire(s, 'schedule', latest);
    } else if (s.catchUp) {
      // 069 H: one catch-up, and only once the computer is fully awake (not in a DarkWake – it would freeze mid-run)
      st.pendingCatchUp = { scheduledFor: latest.toISOString(), since: st.pendingCatchUp?.since || now.toISOString(), missedCount: typeof missedCount === 'string' ? MAX_DUE : missed.length };
      this.pendingCatchUp(s, st, runs, now);
    }
  }

  /** A run still going (or held back by askBeforeStart) blocks the next one: recorded as "skipped". → true if blocked */
  blocked(s, runs, when) {
    const running = runs.find((r) => r.scheduleId === s.id && r.status === 'running');
    // a run held back by askBeforeStart blocks the next one too (no pile of identical questions in the Inbox)
    const held = runs.find((r) => r.scheduleId === s.id && r.status === 'waiting_input' && r.pendingStart);
    if (running) this.recordMeta(s, 'skipped', when, { error: `previous run (${running.id}) is still running` });
    else if (held) this.recordMeta(s, 'skipped', when, { error: `previous run (${held.id}) is waiting for input – answer it in the Inbox` });
    return !!(running || held);
  }

  /** 069 H: fires the waiting catch-up once the computer is fully awake (state.sched[id].pendingCatchUp). */
  pendingCatchUp(s, st, runs, now) {
    const p = st.pendingCatchUp;
    if (!p) return;
    const w = this.wake.fullyAwake(now.getTime());
    if (!w.awake) {
      if (p.wake !== w.state) this.log(`[${s.name}] catch-up waits until the computer is fully awake (${w.state})`);
      p.wake = w.state;
      return;
    }
    if (!preflightReady(this, s, p)) return; // after a sleep the checks are cold – ask them first (one tick)
    delete st.pendingCatchUp;
    const when = new Date(p.scheduledFor);
    if (this.blocked(s, runs, when)) return;
    if (holdForLimit(this, s, st, 'catch-up', when, { extra: { missedCount: p.missedCount || 1 }, now })) return; // 090
    const waited = now - new Date(p.since);
    this.fire(s, 'catch-up', when, { extra: { missedCount: p.missedCount || 1, ...(waited >= 60_000 ? { catchUpWaitedMs: waited } : {}) } });
  }

  /**
   * 069 H: N failures in a row (pauseAfterErrors, 0 = never) turn the task off – enabled: false in domek.json, the
   * reason in state.sched[id].paused. Turning it on again (app, TUI, file) clears it and the count starts over.
   * transient failures (plan limit, API down, no network, agent logged out, interrupted, system start failure –
   * autostate.js NOT_COUNTED) neither count nor reset the streak.
   * → true when it paused the task now
   */
  autoPause(s, state, runs, now) {
    const st = state.sched[s.id];
    if (!st) return false;
    if (s.enabled && st.paused) {
      st.lastPause = st.paused;
      delete st.paused;
      st.streakFrom = now.toISOString();
      this.log(`[${s.name}] turned on again after the auto-pause – counting failures from now`);
      return false;
    }
    // 069 I: the first look at a task (after the update to H, or a new task) only marks where the count starts – old
    // failures (and old Stops saved as "interrupted" before H) never pause it
    if (!st.streakFrom) {
      st.streakFrom = now.toISOString();
      return false;
    }
    const limit = s.pauseAfterErrors;
    if (!s.enabled || s.error || !(limit > 0)) return false;
    const streak = failureStreak(runs, s.id, st.streakFrom || null);
    if (!streak || streak.count < limit) return false;
    setEnabled(this.projectDir, s.id, false);
    st.paused = { at: now.toISOString(), errors: streak.count, limit, error: streak.last?.error || null, reason: streak.last?.reason || null, runId: streak.last?.id || null };
    delete st.pendingCatchUp;
    delete st.pendingLimit;
    this.log(`[${s.name}] paused after ${streak.count} failures in a row (pauseAfterErrors ${limit}) – turn it on to resume`);
    return true;
  }

  /** Stops runs that exceed their timeoutMin – also ones started by a process that is gone. Sleep does not count. */
  enforceTimeouts(now = new Date()) {
    for (const r of listRuns(this.projectDir)) {
      if (r.status !== 'running' || !(r.timeoutMin > 0) || this.active.has(r.id)) continue;
      const start = new Date(r.startedAt).getTime();
      if (now - start - this.wake.sleptBetween(start, now.getTime()) < r.timeoutMin * 60 * 1000) continue;
      // only kill what is provably the run's own process (pids get reused)
      if (sameProcess(r.pid, r.startedAt) !== true) continue;
      stopRun(r);
      r.status = 'error';
      r.timedOut = true;
      r.error = `timed out after ${r.timeoutMin} min – stopped`;
      r.finishedAt = now.toISOString();
      settleIO(this.projectDir, r); // its open input requests leave the Inbox
      saveRun(this.projectDir, r);
      this.log(`[${r.name}] ${r.error} (${r.id})`);
    }
  }

  recordMeta(s, status, when, extra = {}) {
    const id = `${new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14)}-${s.id}-${status}`;
    saveRun(this.projectDir, {
      id,
      scheduleId: s.id,
      name: s.name,
      prompt: s.prompt,
      schedule: String(s.schedule),
      trigger: 'schedule',
      scheduledFor: when.toISOString(),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      status,
      ...extra,
    }, { launch: true }); // created by domek.sh (src/runmeta.js)
    this.log(`[${s.name}] ${status}: ${extra.error || ''}`);
  }

  fire(s, trigger, scheduledFor = null, { input = null, extra = null } = {}) {
    // a scheduled run / catch-up whose agent is signed out or whose MCP servers are not connected does not start
    const held = preflightGate(this, s, trigger, scheduledFor, extra) || paidGate(this, s, trigger, scheduledFor, extra); // 093
    if (held) return held;
    let started;
    try {
      started = startRun(this.projectDir, s, { trigger, scheduledFor, input, extra });
    } catch (e) {
      // record the failure instead of losing the run (the schedule marker has already moved on)
      try {
        this.recordMeta(s, 'error', scheduledFor || new Date(), { trigger, error: `failed to start: ${e.message}` });
      } catch {}
      logError('spawn', e, { project: this.projectDir, task: s.id, agent: s.agent });
      throw e;
    }
    const { run, done } = started;
    this.active.set(run.id, run);
    this.log(`[${s.name}] start ${run.id} (${run.sessionId ? `session ${run.sessionId}` : AGENT_LABELS[run.agent] || 'Hermes Agent'})`);
    this.onChange();
    const verified = done.then((r) => {
      this.active.delete(r.id);
      // nobody awaits tick-fired runs: a throw here (e.g. the project folder was deleted mid-run) would be an
      // unhandled rejection and kill the hub
      try {
        this.log(`[${s.name}] finished ${r.id}: ${r.status}${r.costUsd != null ? ` ${r.costUsd.toFixed(4)}` : ''}`);
        this.verify(r);
        this.onChange();
      } catch (e) {
        this.log(`[${s.name}] after-run error: ${e.message}`);
      }
      return r;
    });
    return { run, done: verified };
  }

  /** Starts verification of a finished task (if enabled). */
  verify(run) {
    const cfg = this.verifyCfgFor(run);
    if (!cfg.enabled || !needsVerify(run)) return;
    startVerify(this.projectDir, run, { model: cfg.model, check: cfg.check });
    this.log(`[${run.name}] verification ${run.id}: ${run.verify?.state === 'done' ? run.verify.status : 'start'}`);
  }

  verifyCfgFor(run) {
    if (run.verifyCfg) return run.verifyCfg;
    const s = this.schedules.find((x) => x.id === run.scheduleId);
    return { enabled: s ? s.verify !== false : true, model: s?.verifyModel || 'haiku', check: s?.check || null };
  }

  /** Catches up on verifying tasks that finished unattended (e.g. after the window was closed). */
  verifyPending(now = new Date()) {
    for (const r of listRuns(this.projectDir)) {
      // only entries this domek.sh created (a file put in .domek/runs is never verified)
      if (!r.verifyCfg || !needsVerify(r) || !r.finishedAt || this.active.has(r.id) || !ownRun(this.projectDir, r.id, r)) continue;
      const age = now - new Date(r.finishedAt);
      if (age < 30 * 1000 || age > 48 * 3600 * 1000) continue;
      this.verify(r);
    }
  }

  /**
   * Continues a run in "waiting_input" whose requests are all answered: tracked like a fired run and
   * verified when it ends. → { ok, run, done } | { ok:false, error }
   */
  continueWaiting(runId) {
    if (this.checkApproval()) return { ok: false, error: 'the project is waiting for approval – approve it first' };
    const r = continueRun(this.projectDir, runId);
    if (!r.ok) return r;
    this.active.set(r.run.id, r.run);
    this.log(`[${r.run.name}] continue ${r.run.id} with the answers from the Inbox`);
    this.onChange();
    const done = r.done.then((x) => {
      this.active.delete(x.id);
      try {
        this.log(`[${x.name}] finished ${x.id}: ${x.status}`);
        this.verify(x);
        this.onChange();
      } catch (e) {
        this.log(`[${x.name}] after-run error: ${e.message}`);
      }
      return x;
    });
    return { ...r, done };
  }

  /** Answers that came while nobody continued the run (e.g. written by another process) – the owner picks them up. */
  resumeAnswered() {
    for (const r of listRuns(this.projectDir)) {
      if (r.status !== 'waiting_input' || this.active.has(r.id)) continue;
      const pending = undelivered(r.id);
      if (pending.length && pending.every((q) => readAnswer(r.id, q.id))) this.continueWaiting(r.id);
    }
  }

  /**
   * resumes a run in "waiting_approval" the user decided on (Inbox Approve / Deny): tracked like a fired run and
   * verified when it ends. → { ok, run, done } | { ok:false, error }
   */
  continueDeferred(runId) {
    if (this.checkApproval()) return { ok: false, error: 'the project is waiting for approval – approve it first' };
    const r = continueDeferred(this.projectDir, runId);
    if (!r.ok) return r;
    this.active.set(r.run.id, r.run);
    this.log(`[${r.run.name}] continue ${r.run.id} after the approval in the Inbox`);
    this.onChange();
    const done = r.done.then((x) => {
      this.active.delete(x.id);
      try {
        this.log(`[${x.name}] finished ${x.id}: ${x.status}`);
        this.verify(x);
        this.onChange();
      } catch (e) {
        this.log(`[${x.name}] after-run error: ${e.message}`);
      }
      return x;
    });
    return { ...r, done };
  }

  /** decisions written by another process are picked up here; a call nobody decided on in 30 days expires. */
  resumeDecided(now = new Date()) {
    for (const r of listRuns(this.projectDir)) {
      if (r.status !== 'waiting_approval' || this.active.has(r.id)) continue;
      if (readDecision(r.id)) this.continueDeferred(r.id);
      else if (deferExpired(r, now.getTime())) {
        Object.assign(r, { status: 'stopped', stoppedBy: 'expired', error: 'the approval waited more than 30 days – expired (Claude Code keeps a session 30 days)' });
        delete r.deferred;
        try {
          saveRun(this.projectDir, r);
        } catch {}
        clearRunSettings(r.id);
        this.onChange();
      }
    }
  }

  /** Open chats idle for chatAutoEndHours (global config, 0 = never) are ended with a summary (031). */
  autoEndChats(now = new Date()) {
    const hours = chatAutoEndHours();
    if (!hours || this.home) return [];
    return autoEndIdleChats(this.projectDir, listRuns(this.projectDir), {
      now: now.getTime(),
      limitMs: hours * 3_600_000,
      log: (msg) => {
        this.log(msg);
        try {
          this.onChange();
        } catch {}
      },
    });
  }

  /** the project journal – a new entry every few hours when something happened (src/journal.js). */
  journalStep(now = new Date(), { force = false } = {}) {
    // 169: written by the project's main agent (Claude Code, or Hermes in its one-shot mode; anything else → Claude)
    if (this.home) return journalTick(this.projectDir, { now, force, enabled: true, intervalMs: journalHours() * 3_600_000, command: defaultCommand(), agent: globalMainAgent(), model: journalModel(), log: this.log });
    return journalTick(this.projectDir, { now, force, enabled: journalEnabled(this.lastGood.config), intervalMs: journalHours() * 3_600_000, command: this.command, agent: mainAgentOf(this.lastGood.config), model: journalModel(), log: this.log });
  }

  /** "Run now" (CLI, app, MCP control server). extra: fields saved on the run (e.g. { mcpDepth, via: 'mcp' }). */
  runNow(id, { extra = null, parallel = false } = {}) {
    const s = this.schedules.find((x) => x.id === id);
    if (!s) throw new Error(`no task "${id}"`);
    if (s.error) throw new Error(s.error);
    if (this.checkApproval()) throw new Error(`the project is waiting for approval (${this.pending === 'command-changed' ? 'its domek.json changed outside domek.sh' : this.pending === 'agent-changed' ? 'hooks, env or MCP servers in its .claude/settings*.json or .mcp.json changed' : 'its domek.json was not written by domek.sh'}) – approve it first: domek projects approve ${this.projectDir}`);
    // one run of a task at a time – a double click (or the app and the CLI at once) must not start it twice.
    // Same rule as the schedule (tick: "previous run is still running"); listRuns closes runs whose process is gone.
    // parallel (the MCP control server): an agent's chain of runs of the same task – guarded by its depth limit instead
    const running = parallel ? null : this.runningOf(s.id);
    if (running) {
      const err = new Error(`"${s.name}" is already running – started ${running.startedAt ? new Date(running.startedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : 'just now'}`);
      err.code = 'already-running';
      err.runId = running.id;
      throw err;
    }
    return this.fire(s, 'manual', null, { extra });
  }

  /** The run of a task that is running now (this process or another one, e.g. the daemon) – null when none. */
  runningOf(id) {
    for (const r of this.active.values()) if (r.scheduleId === id && (r.status === 'running' || r.status == null)) return r;
    return listRuns(this.projectDir).find((r) => r.scheduleId === id && r.status === 'running') || null;
  }

  nextRunOf(s, now = new Date()) {
    if (!s.parsed || !s.enabled) return null;
    return nextRun(s.parsed, now);
  }
}
