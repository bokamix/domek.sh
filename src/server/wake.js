// 069 H: sleep of the computer, as seen by a running process – no native modules.
//
// Why not a monotonic clock: on macOS Node's monotonic clock (process.hrtime, performance.now and the timers of
// setTimeout / setInterval) keeps running while the Mac sleeps (checked: hrtime ≈ os.uptime() on a Mac that slept),
// so a clock drift never shows a sleep. What shows it is a timer that fires much later than planned: a 10 s tick
// that comes 15 min later means the process was frozen – the computer slept. Gaps over SLEEP_GAP_MS count as sleep.
//
// Full wake vs DarkWake: a Mac asleep wakes every ~15 min for a few seconds ("DarkWake", no display), long enough for a
// tick to start a catch-up that then freezes with the Mac (069: two catch-ups died at the 90 min limit). Seen on the
// user's Mac: awake, `pmset -g systemstate` → "Current System Capabilities are: CPU Graphics Audio Network", and
// `pmset -g log` marks DarkWakes [CDNP] (CPU Disk Network Push) vs full wakes [CDNVA] (V = video). ASSUMED, not seen
// live: in a DarkWake systemstate lists no Graphics. Because that is an assumption, "dark" is capped: ticks on time for
// DARK_CAP_MS mean the computer is awake whatever the probe says (a Mac without a display must catch up too).
import { spawnSync } from 'node:child_process';
import { envVar } from '../core/brand.js';

export const SLEEP_GAP_MS = 60_000; // a tick this much later than planned = the process was frozen (sleep)
export const WAKE_STABLE_MS = 3 * 60_000; // no probe answer: ticks on time this long = awake for real
export const DARK_CAP_MS = 15 * 60_000; // the probe says "dark", but ticks came on time this long → awake (DarkWakes last seconds)
const PMSET = '/usr/bin/pmset'; // a launchd daemon may have no /usr/bin in its PATH

/**
 * Is the computer fully awake? 'full' | 'dark' (DarkWake / maintenance wake) | 'unknown' (not macOS, pmset missing).
 * DOMEK_WAKE_STATE (full | dark | unknown) overrides it – tests never call the real pmset.
 */
export function systemWakeState() {
  const forced = envVar('WAKE_STATE');
  if (forced) return ['full', 'dark'].includes(forced) ? forced : 'unknown';
  if (process.platform !== 'darwin') return 'unknown';
  try {
    const r = spawnSync(PMSET, ['-g', 'systemstate'], { encoding: 'utf8', timeout: 2000 });
    return parseSystemState(r.status === 0 ? r.stdout : '');
  } catch {
    return 'unknown';
  }
}

/** `pmset -g systemstate` output → 'full' | 'dark' | 'unknown'. */
export function parseSystemState(text) {
  const m = /Capabilities are:([^\n]*)/i.exec(String(text || ''));
  if (!m) return 'unknown';
  return /\bGraphics\b/i.test(m[1]) ? 'full' : 'dark';
}

/**
 * Sleep gaps of this process, fed by the engine's tick (its `now`, so tests drive it with any clock).
 * probe: () => 'full' | 'dark' | 'unknown' (default systemWakeState), asked only by fullyAwake().
 */
export class WakeTracker {
  constructor({ probe = systemWakeState, stableMs = WAKE_STABLE_MS, gapMs = SLEEP_GAP_MS, darkCapMs = DARK_CAP_MS } = {}) {
    this.probe = probe;
    this.stableMs = stableMs;
    this.darkCapMs = darkCapMs;
    this.gapMs = gapMs;
    this.last = null; // time of the previous tick
    this.gaps = []; // [{ from, to }] – newest last, at most 50
  }

  /** One tick at time t (ms). → the sleep gap it ended ({ from, to }) or null. */
  tick(t) {
    const prev = this.last;
    this.last = t;
    if (prev == null || t - prev <= this.gapMs) return null;
    const gap = { from: prev, to: t };
    this.gaps.push(gap);
    if (this.gaps.length > 50) this.gaps.shift();
    return gap;
  }

  /** The end of the newest sleep gap (ms) or null. */
  get lastWake() {
    return this.gaps.length ? this.gaps[this.gaps.length - 1].to : null;
  }

  /** Milliseconds of sleep this process saw between a and b (ms). */
  sleptBetween(a, b) {
    let ms = 0;
    for (const g of this.gaps) {
      const from = Math.max(g.from, a);
      const to = Math.min(g.to, b);
      if (to > from) ms += to - from;
    }
    return ms;
  }

  /**
   * Fully awake at t: no sleep seen yet (the process started with the user there), or the system says so
   * (macOS: Graphics capability), or – when it cannot tell – the ticks came on time for stableMs since the last wake.
   * DarkWake ('dark') always waits. → { awake, state, since }
   */
  fullyAwake(t) {
    const since = this.lastWake;
    if (since == null) return { awake: true, state: 'no-sleep', since: null };
    let state = 'unknown';
    try {
      state = this.probe();
    } catch {}
    if (state === 'full') return { awake: true, state, since };
    if (state === 'dark') return { awake: t - since >= this.darkCapMs, state, since };
    return { awake: t - since >= this.stableMs, state, since };
  }
}

/**
 * A run's time limit counted only while the computer is awake (069 H: sleep does not count towards timeoutMin).
 * Checks every stepMs; a check that comes more than SLEEP_GAP_MS late counts only the planned step as awake.
 * onTimeout(awakeMs, sleptMs) is called once. → { stop(), sleptMs() }
 */
export function awakeTimer(limitMs, onTimeout, { stepMs = 15_000, gapMs = SLEEP_GAP_MS, now = Date.now } = {}) {
  let awake = 0;
  let slept = 0;
  let last = now();
  let planned = 0;
  let timer = null;
  let stopped = false;
  const plan = () => {
    if (stopped) return;
    planned = Math.max(10, Math.min(stepMs, limitMs - awake));
    timer = setTimeout(check, planned);
    timer.unref?.();
  };
  const check = () => {
    const t = now();
    const delta = t - last;
    last = t;
    if (delta > planned + gapMs) {
      awake += planned;
      slept += delta - planned;
    } else awake += delta;
    if (awake >= limitMs) {
      stopped = true;
      onTimeout(awake, slept);
    } else plan();
  };
  plan();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    sleptMs: () => slept,
    _check: check, // tests
  };
}
