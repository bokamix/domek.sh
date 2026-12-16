// Many projects at once: one engine per registered folder.
import fs from 'node:fs';
import path from 'node:path';
import { Engine } from './engine.js';
import { projectConfigExists } from './config.js';
import { listProjects, canon } from './registry.js';
import { discoverProjects } from './discover.js';
import { historyLastMs } from '../sessions/history-folders.js';
import { dataDir, listRuns, runFile } from './store.js';
import { assistantRaw, isAssistantDir } from '../sessions/assistant-env.js';
import { nextRun } from './schedule.js';
import { HookServer } from '../server/hooks.js';
import { timing, logError } from '../server/diag.js';
import { runOutcome } from './autostate.js';


const isFolder = (d) => {
  try {
    return fs.statSync(d).isDirectory();
  } catch {
    return false;
  }
};

export class Hub {
  constructor({ mode = 'tui', echo = false, only = null, hooks = mode === 'daemon' } = {}) {
    this.hooksEnabled = hooks; // webhook listener (src/hooks.js) – only the daemon has it
    this.mode = mode;
    this.echo = echo; // daemon: also log to stdout
    this.only = only; // restrict to a single folder (domek daemon --dir)
    this.engines = new Map();
    this.onChange = () => {};
    this.timer = null;
  }

  dirs() {
    return this.only ? [canon(this.only)] : listProjects();
  }

  logger(dir) {
    return (msg) => {
      const line = `${new Date().toISOString()} ${msg}\n`;
      try {
        fs.appendFileSync(path.join(dataDir(dir), 'scheduler.log'), line);
      } catch {}
      if (this.echo) process.stdout.write(`[${path.basename(dir)}] ${line}`);
    };
  }

  /** Syncs engines with the registry (new folders – start, removed – stop). */
  sync() {
    const t0 = performance.now();
    try {
      this._sync();
    } finally {
      timing('tick', 'hub.sync', performance.now() - t0); // 055
    }
    this.syncAssistant();
  }

  /**
   * 173 e2: the Assistant's folder (the Inbox's "home project") has an engine of its own – its automations, its journal
   * (the Inbox's timeline) – though it is no registered project: kept out of this.engines (lists, Projects, _sync).
   * Started once the folder exists; never in a hub for one folder (domek daemon --dir). Never throws.
   */
  syncAssistant() {
    if (this.only) return null;
    try {
      if (!this.assistant) {
        const dir = assistantRaw();
        if (!isFolder(dir)) return null;
        this.assistant = new Engine(dir, { mode: this.mode, log: this.logger(dir), onChange: () => this.onChange(), home: true });
      }
      if (this.timer && !this.assistant.timer) this.assistant.start();
    } catch (e) {
      logError('hub', e, { what: 'assistant engine' });
    }
    return this.assistant || null;
  }

  /**
   * 174: every folder whose runs can wait for the user or be in progress – the projects (dirs()) plus the Assistant's
   * folder (the Inbox's "home project", in its assistantRaw() spelling) once it exists. For "Needs you" / Active /
   * answers and decisions only: lists of projects (Projects, All projects, overview) stay on dirs().
   */
  allDirs() {
    const home = this.syncAssistant();
    return home ? [...this.dirs(), home.projectDir] : this.dirs();
  }

  /** 174: the engines of allDirs() – the projects' and the Assistant's (when it has one). */
  allEngines() {
    const home = this.syncAssistant();
    return home ? [...this.engines.values(), home] : [...this.engines.values()];
  }

  /** The engine of a folder: a project's, or (173 e2) the Assistant's – never creates one for an unknown folder. */
  engineAt(dir) {
    if (typeof dir !== 'string' || !dir) return null;
    return this.engines.get(dir) || this.engines.get(canon(dir)) || (isAssistantDir(dir) ? this.syncAssistant() : null);
  }

  _sync() {
    // runs from setInterval: an exception (e.g. EACCES) must not take down the hub with all projects
    try {
      // every registered folder that exists is a project – a config file is optional (no file = no automations)
      const want = new Set(this.dirs().filter((d) => isFolder(d)));
      for (const d of want) {
        if (this.engines.has(d)) continue;
        try {
          this.add(d);
        } catch (e) {
          this.logger(d)(`cannot start the project: ${e.message}`);
          logError('hub', e, { project: d });
        }
      }
      for (const [d, e] of this.engines) {
        if (!want.has(d)) {
          try {
            e.stop();
          } catch {}
          this.engines.delete(d);
        }
      }
    } catch (e) {
      if (this.echo) process.stderr.write(`sync error: ${e.message}\n`);
      logError('hub', e);
    }
  }

  add(dir) {
    const d = canon(dir);
    if (this.engines.has(d)) return this.engines.get(d);
    const e = new Engine(d, { mode: this.mode, log: this.logger(d), onChange: () => this.onChange() });
    this.engines.set(d, e);
    if (this.timer) e.start();
    return e;
  }

  get(dir) {
    if (isAssistantDir(dir) && !this.only) return this.syncAssistant() || this.add(dir); // 173 e2: never registered
    return this.engines.get(canon(dir)) || this.add(dir);
  }

  /** Global search for domek.json (in the background), then picks up new folders. */
  discover(full = true) {
    if (this.only || this.discovering) return;
    this.discovering = true;
    const t0 = performance.now();
    discoverProjects({ walk: full, history: full ? true : 'auto' }) // + the folders of the agents' history
      .finally(() => timing('tick', full ? 'hub.discover.full' : 'hub.discover', performance.now() - t0, { slowMs: 30_000 })) // Spotlight / a folder walk
      .then((added) => {
        this.lastDiscovery = { at: new Date(), added };
        if (this.timer) this.sync();
        this.onChange();
      })
      .catch(() => {})
      .finally(() => (this.discovering = false));
  }

  start() {
    this.timer = setInterval(() => this.sync(), 5000);
    let n = 0;
    this.discoverTimer = setInterval(() => this.discover(++n % 10 === 0), 60 * 1000); // Spotlight every minute, full walk every 10 min
    this.sync();
    this.discover();
    for (const e of this.engines.values()) if (!e.timer) e.start();
    this.syncAssistant();
    if (this.hooksEnabled && !this.hooks) this.hooks = new HookServer({ hub: this }).start();
    return this;
  }

  /** a run started by this process is still going (a task, a resume) – a restart onto new code waits for it. */
  busy() {
    for (const e of this.engines.values()) if (e.active?.size) return true;
    return !!this.assistant?.active?.size;
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.discoverTimer);
    this.timer = null;
    for (const e of this.engines.values()) e.stop();
    if (this.assistant) {
      try {
        this.assistant.stop();
      } catch {}
      this.assistant = null;
    }
    const h = this.hooks;
    this.hooks = null;
    return h ? h.close() : Promise.resolve();
  }
}

/**
 * Classifies a run: done | warning | error | missed | running | checking | waiting (for input) | stopped.
 * 180: the one state function (autostate.runOutcome) – an error run stays an error whatever the verifier says.
 */
export const outcome = runOutcome;

/**
 * the projects' order in the TUI dashboard and `domek projects` (like the app's left column, without ★ – pins
 * are the app's preference): the newest activity first (lastActivity, last run), a tie / none → folder name, then path.
 */
export function sortByActivity(stats) {
  const ms = (v) => {
    const t = Date.parse(v || '');
    return Number.isFinite(t) ? t : 0;
  };
  const at = (s) => Math.max(ms(s.lastActivity), ms(s.last?.finishedAt), ms(s.last?.startedAt));
  const nm = (s) => path.basename(s.dir || '').toLowerCase();
  return [...stats].sort((a, b) => at(b) - at(a) || (nm(a) < nm(b) ? -1 : nm(a) > nm(b) ? 1 : 0) || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
}

/** Project stats for the dashboard. */
export function projectStats(dir, engine, now = new Date()) {
  // exists = the folder is there (a project needs no file); hasConfig = it has a domek.json (here or outside)
  const exists = isFolder(dir);
  const st = { dir, exists, hasConfig: exists && projectConfigExists(dir), schedules: 0, enabled: 0, invalid: 0, runs: 0, done: 0, warning: 0, error: 0, missed: 0, active: 0, last: null, next: null };
  if (!exists) return st;
  if (!engine) {
    // no engine yet (a folder just added, the CLI) – at least the agents' activity the history scan saw
    const h = historyLastMs(dir);
    st.lastActivity = h ? new Date(h).toISOString() : null;
    return st;
  }
  st.configError = engine.configError;
  st.command = engine.command;
  // found automatically / command changed: shown, but its schedule doesn't run until approved
  st.pending = !!engine.pending;
  st.pendingReason = engine.pending || null;
  st.commands = [...new Set(engine.schedules.map((s) => s.command))];
  st.projectError = engine.error || null; // e.g. EACCES on .domek/ (st.error is the count of failed runs)
  for (const s of engine.schedules) {
    st.schedules++;
    if (s.error) st.invalid++;
    else if (s.enabled && engine.pending) st.enabled++; // shown, but no next run until approved
    else if (s.enabled) {
      st.enabled++;
      const n = s.parsed ? nextRun(s.parsed, now) : null;
      if (n && (!st.next || n < st.next)) st.next = n;
    }
  }
  // custom sessions (desktop "New session") are history only – they never count towards the automations' status
  const all = listRuns(dir);
  // the newest activity of any kind (a run, a session of any agent, a chat turn) – the left column shows the
  // projects active in the last 48 h; skipped / missed runs never started, so they are not activity
  let lastMs = 0;
  for (const r of all) {
    if (r.kind !== 'session' && outcome(r) === 'missed') continue;
    for (const v of [r.startedAt, r.finishedAt, r.turn?.startedAt]) {
      const ms = Date.parse(v || '');
      if (ms > lastMs) lastMs = ms;
    }
    // an open chat has no end time and its finished turn is cleared – its log's last write is the last message
    if (r.kind === 'session' && r.mode === 'chat' && r.chat?.open) {
      try {
        const m = fs.statSync(runFile(dir, r.id, 'jsonl')).mtimeMs;
        if (m > lastMs) lastMs = m;
      } catch {}
    }
  }
  // a session of an agent outside domek.sh (Claude Code, Hermes, Antigravity) – seen by the last history scan
  lastMs = Math.max(lastMs, historyLastMs(dir));
  st.lastActivity = lastMs ? new Date(lastMs).toISOString() : null;
  const runs = all.filter((r) => r.kind !== 'session');
  // the left column's ⚠ / ✗ are the last 7 days (like the All projects tiles) – the whole history kept old
  // warnings there forever; lastProblem names the newest one in the tooltip
  const weekAgo = now.getTime() - 7 * 86400e3;
  st.recent = { warning: 0, error: 0 };
  st.lastProblem = null;
  for (const r of runs) {
    const o = outcome(r);
    if (o === 'missed') st.missed++;
    else {
      st.runs++;
      if (o === 'running' || o === 'checking') st.active++;
      else st[o] = (st[o] || 0) + 1;
      if ((o === 'warning' || o === 'error') && Date.parse(r.startedAt || '') >= weekAgo) {
        st.recent[o]++;
        if (!st.lastProblem) st.lastProblem = { status: o, name: r.name || '', summary: String((r.verify?.state === 'done' && r.verify.summary) || r.error || '').slice(0, 300), startedAt: r.startedAt || null };
      }
    }
  }
  st.last = runs.find((r) => outcome(r) !== 'missed') || null;
  st.owner = engine.isOwner ? 'this' : engine.lockInfo ? engine.lockInfo.mode : null;
  return st;
}
