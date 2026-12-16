// Automatic updates – the user's choice, asked once (install.sh with a terminal, else the app / page / TUI on the
// first start) and kept in ~/.domek/config.json as "updateMode": "auto" | "manual" (missing = not asked yet, which
// behaves as manual). In "auto" the daemon (or `domek serve` where no daemon runs) updates by itself:
//   the daily check (checkForUpdate – the same cache as the badge) → a newer version → nothing works (no run of this
//   process, no session that printed or got input in the last QUIET_MS, no other domek.sh process reporting work)
//   → runUpdate (a release checked against its SHA256SUMS, or npm) → every process moves onto the new code through
//   the code-change watchers (codestamp.js: the daemon restarts when idle, an auto-started serve without live
//   sessions too, the app and a hand-started serve show the "was updated – Restart" bar).
// Only installs that follow the releases (archive or git checkout made by install.sh) or npm update by themselves –
// a developer checkout on a branch never does (runUpdate would `git pull` it). updateCheck: false turns it off too.
// The outcome is kept in ~/.domek/update-check.json:
//   autoUpdated { from, to, at }          – the page says "Updated to X" once, after the restart
//   autoFailed  { version, at, message }  – the old version stays; the same version is tried again after a day
// Activity of the other processes: each session host writes { activity: { at, busy, working } } into its record in
// ~/.domek/running (codestamp.updateRecord) every minute; a record without it (older code) does not block.
import fs from 'node:fs';
import path from 'node:path';
import { globalConfig, updateGlobalConfig, homeDir } from '../core/registry.js';
import { envVar } from '../core/brand.js';
import { checkForUpdate, runUpdate, installKind, releaseMode, updateCheckEnabled, readUpdateState, patchUpdateState, compareVersions, currentVersion, APP_DIR } from './update.js';
import { runningProcesses, updateRecord } from './codestamp.js';
import { listGlobalRuns, isAlive } from '../core/store.js';

export const UPDATE_MODES = ['auto', 'manual'];
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
/** A session that printed or got input within this time counts as working. */
export const QUIET_MS = 10 * MIN;
/** An activity report older than this is ignored (the process stopped reporting). */
const ACTIVITY_FRESH_MS = 3 * MIN;
/** A lock older than this is taken over (a crashed update). */
const LOCK_STALE_MS = 30 * MIN;

/** "auto" | "manual" | null (not asked yet). */
export function updateMode() {
  const v = globalConfig().updateMode;
  return UPDATE_MODES.includes(v) ? v : null;
}

/** Saves the choice. @returns {{ ok: true, mode } | { ok: false, error }} */
export function setUpdateMode(mode) {
  if (!UPDATE_MODES.includes(mode)) return { ok: false, error: 'updateMode must be "auto" or "manual"' };
  try {
    updateGlobalConfig((c) => {
      c.updateMode = mode;
    });
    return { ok: true, mode };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * May this copy update itself? { ok, kind, reason }: reason 'dev' (a checkout on a branch – git pull / restart only),
 * 'source' (an archive install without a release sum), 'npx', 'copy' (not installed).
 */
export function autoEligible(dir = APP_DIR) {
  const kind = installKind(dir);
  if (kind === 'npm') return { ok: true, kind, reason: null };
  if (kind === 'git' || kind === 'archive') return releaseMode(dir, kind) ? { ok: true, kind, reason: null } : { ok: false, kind, reason: kind === 'git' ? 'dev' : 'source' };
  return { ok: false, kind, reason: kind === 'npx' ? 'npx' : 'copy' };
}

/** Should the first-start question be shown: not answered, the check is on and this copy can update by itself. */
export function shouldAsk(dir = APP_DIR) {
  return updateMode() === null && updateCheckEnabled() && autoEligible(dir).ok;
}

/** How many of these sessions work: awake and busy (Antigravity's own flag) or output / input within quietMs. */
export function workingSessions(sessions = [], now = Date.now(), quietMs = QUIET_MS) {
  let n = 0;
  for (const s of sessions || []) {
    if (!s || s.sleeping) continue;
    if (s.busy === true || s.waiting) n++;
    else if (s.busy !== false && s.lastAt && now - Number(s.lastAt) < quietMs) n++;
  }
  return n;
}

/** This process's activity: { at, busy, working }. */
export const activityOf = ({ busy = false, sessions = [] } = {}, now = Date.now()) => ({ at: new Date(now).toISOString(), busy: !!busy, working: workingSessions(sessions, now) });

/** The other processes' fresh activity reports (their records in ~/.domek/running), plus scheduled runs started by
 * any process (the TUI, `domek run`, an agent over MCP) that are still going – from the global run history. */
export function otherActivity(now = Date.now(), self = process.pid, list = runningProcesses(), runs = recentRuns) {
  const out = list.filter((r) => r.pid !== self && r.activity && now - Date.parse(r.activity.at) < ACTIVITY_FRESH_MS).map((r) => ({ pid: r.pid, kind: r.kind, busy: !!r.activity.busy, working: Number(r.activity.working) || 0 }));
  try {
    const going = runs().filter((r) => r?.status === 'running' && r.scheduleId && isAlive(r.pid) && now - Date.parse(r.startedAt || 0) < DAY);
    if (going.length) out.push({ pid: null, kind: 'run', busy: true, working: 0 });
  } catch {}
  return out;
}
const recentRuns = () => listGlobalRuns().slice(0, 50);

/**
 * The decision, without side effects.
 * @param {{ mode, eligible, check, own: { busy, working }, others: { busy, working }[], failed, now }} a
 * @returns {{ go: boolean, reason: string }}
 */
export function autoDecision({ mode, eligible, check, own = { busy: false, working: 0 }, others = [], failed = null, now = Date.now() }) {
  if (mode !== 'auto') return { go: false, reason: mode ? 'manual' : 'not-asked' };
  if (!eligible?.ok) return { go: false, reason: eligible?.reason || 'not-eligible' };
  if (!check?.available) return { go: false, reason: 'up-to-date' };
  if (failed && failed.version === check.latest && now - Number(failed.at) < DAY) return { go: false, reason: 'failed-recently' };
  if (own.busy || others.some((o) => o.busy)) return { go: false, reason: 'run' };
  if (own.working || others.some((o) => o.working)) return { go: false, reason: 'session' };
  return { go: true, reason: 'update' };
}

// ---------- one update at a time (the daemon and a serve may both tick) ----------
const lockFile = () => path.join(homeDir(), 'auto-update.lock');
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
function takeLock(now) {
  const f = lockFile();
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ pid: process.pid, at: now }), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      let held = null;
      try {
        held = JSON.parse(fs.readFileSync(f, 'utf8'));
      } catch {}
      if (held && alive(held.pid) && now - Number(held.at) < LOCK_STALE_MS) return false;
      try {
        fs.unlinkSync(f);
      } catch {}
    }
  }
  return false;
}
const dropLock = () => {
  try {
    const held = JSON.parse(fs.readFileSync(lockFile(), 'utf8'));
    if (held.pid === process.pid) fs.unlinkSync(lockFile());
  } catch {}
};

let ticking = false;
/**
 * One round: check → decide → update. Never throws.
 * @param {{ dir?, activity?: () => { busy, sessions }, now?, check?, run?, others? }} opts  check / run / others: tests
 * @returns {Promise<{ go: boolean, reason: string, ok?: boolean, version?: string, message?: string }>}
 */
export async function autoUpdateTick({ dir = APP_DIR, activity = () => ({}), now = Date.now(), check = checkForUpdate, run = runUpdate, others = null, onLog = () => {} } = {}) {
  if (ticking) return { go: false, reason: 'running' };
  ticking = true;
  try {
    const mode = updateMode();
    const eligible = autoEligible(dir);
    // nothing to ask the network for unless an update could follow
    if (mode !== 'auto' || !eligible.ok || !updateCheckEnabled()) return autoDecision({ mode, eligible: updateCheckEnabled() ? eligible : { ok: false, reason: 'check-off' }, check: null, now });
    const c = await check({ dir, now });
    const own = activityOf(activity() || {}, now);
    const d = autoDecision({ mode, eligible, check: c, own, others: others ?? otherActivity(now), failed: readUpdateState().autoFailed || null, now });
    if (!d.go) return d;
    if (!takeLock(now)) return { go: false, reason: 'locked' };
    try {
      const from = currentVersion(dir) || c.current;
      const log = [];
      onLog(`automatic update ${from} → ${c.latest} …`);
      let r;
      try {
        r = await run({ dir, inherit: false, onLog: (l) => log.push(String(l)) });
      } catch (e) {
        r = { ok: false, message: e.message };
      }
      if (r?.ok && r.version && compareVersions(r.version, from) > 0) {
        patchUpdateState({ autoUpdated: { from, to: r.version, at: now }, autoFailed: undefined });
        onLog(`automatic update done: ${r.version}`);
        return { go: true, ok: true, reason: 'update', version: r.version, message: r.message };
      }
      if (r?.ok) return { go: true, ok: true, reason: 'update', version: r.version, message: r.message }; // already there
      const message = String(r?.message || 'unknown error');
      // a step after the swap failed (npm install of the new code): the files changed – say so, never "nothing changed"
      const onDisk = currentVersion(dir);
      const partial = !!onDisk && onDisk !== from;
      patchUpdateState({ autoFailed: { version: c.latest, at: now, message, log: log.join('\n').slice(-4000), ...(partial ? { partial: true, onDisk } : {}) } });
      onLog(partial ? `automatic update failed half-way (${onDisk} on disk): ${message}` : `automatic update failed – ${from} stays: ${message}`);
      return { go: true, ok: false, reason: 'update', message, partial };
    } finally {
      dropLock();
    }
  } catch (e) {
    return { go: false, reason: 'error', message: e.message };
  } finally {
    ticking = false;
  }
}

/**
 * What the page needs: { mode, eligible, ask, updated, failed }. updated: the last automatic update (for "Updated to
 * X" once the processes run it – the page compares with the version it runs); failed: the last failure (the old
 * version stays).
 */
export function autoUpdateStatus(dir = APP_DIR) {
  const st = readUpdateState();
  const eligible = autoEligible(dir);
  const fresh = (x) => (x && typeof x === 'object' && Date.now() - Number(x.at) < 7 * DAY ? x : null);
  const failed = fresh(st.autoFailed);
  return { mode: updateMode(), eligible: eligible.ok, reason: eligible.reason, checkOn: updateCheckEnabled(), ask: shouldAsk(dir), updated: fresh(st.autoUpdated), failed: failed && !failed.hidden ? failed : null };
}

/** Forgets a failure (an update by hand succeeded). */
export const clearAutoFailure = () => patchUpdateState({ autoFailed: undefined });
/** Hides the failure note – the failure stays recorded, so the next try still waits a day. */
export function hideAutoFailure() {
  const f = readUpdateState().autoFailed;
  if (f && typeof f === 'object') patchUpdateState({ autoFailed: { ...f, hidden: true } });
}

/**
 * Reports this process's activity every minute (session hosts: serve, the app) and – with tick: true – runs the
 * automatic update every `every` ms (first after `first`). unref'd timers. Returns stop().
 */
export function startAutoUpdates({ dir = APP_DIR, activity = () => ({}), tick = true, every = Number(envVar('AUTO_UPDATE_MS')) || 15 * MIN, first = Number(envVar('AUTO_UPDATE_FIRST_MS')) || 2 * MIN, onLog = () => {} } = {}) {
  const beat = () => {
    try {
      updateRecord({ activity: activityOf(activity() || {}) });
    } catch {}
  };
  beat();
  const timers = [setInterval(beat, MIN)];
  if (tick) {
    const go = () => autoUpdateTick({ dir, activity, onLog }).catch(() => {});
    timers.push(setTimeout(go, first), setInterval(go, every));
  }
  for (const t of timers) t.unref?.();
  return () => timers.forEach((t) => (clearInterval(t), clearTimeout(t)));
}
