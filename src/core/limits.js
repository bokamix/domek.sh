// the plan's usage limits (Claude subscription) – read from the `rate_limit_event` every `claude -p
// --output-format stream-json --verbose` prints, kept on the run and as the last global reading
// (~/.domek/limits.json), shown as one bar in the app / PWA, and a gate: a background run (schedule, catch-up) of a
// Claude task does not start while the last 5-hour window is above LIMIT_GATE and its reset has not passed – it gets
// the status "waiting for the plan limit" (a run record `waiting_limit`, not a failure) and starts after the reset.
//
// The event (Claude Code 2.1.33x, subscription account):
// {"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1796550000,"rateLimitType":"five_hour",
//  "overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false,
//  "unifiedWindows":{"five_hour":{"utilization":0.13,"resetsAt":1796550000,"status":"allowed"},
//                    "seven_day":{"utilization":0.44,"resetsAt":1796796000,"status":"allowed"}}}}
// utilization is a fraction (0.13 = 13%), resetsAt epoch seconds. API-key users get no such event – nothing is saved.
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './registry.js';

export const LIMIT_GATE = 0.8; // a background run waits while the 5-hour window is above 80%
export const LIMITS_FILE = 'limits.json';
// background triggers the gate holds back; "Run now", webhooks and the user's own sessions / chats always start
export const GATED_TRIGGERS = new Set(['schedule', 'catch-up']);

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** epoch seconds (or ms, or an ISO date) → ISO string | null */
function isoTime(v) {
  if (typeof v === 'string' && v && !/^\d+$/.test(v)) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  const n = typeof v === 'string' ? Number(v) : num(v);
  if (n == null || n <= 0) return null;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}
function windowOf(w) {
  if (!w || typeof w !== 'object') return null;
  const utilization = num(w.utilization);
  const resetsAt = isoTime(w.resetsAt);
  if (utilization == null && !resetsAt) return null;
  return { utilization, resetsAt, status: typeof w.status === 'string' ? w.status : null };
}

/**
 * One `rate_limit_event` → { fiveHour, sevenDay, status, overageStatus, isUsingOverage, at } | null. `at`: when it
 * was read (the event carries no time of its own).
 */
export function parseRateLimit(ev, at = new Date()) {
  const info = ev?.type === 'rate_limit_event' ? ev.rate_limit_info : null;
  if (!info || typeof info !== 'object') return null;
  const win = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : {};
  let fiveHour = windowOf(win.five_hour);
  const sevenDay = windowOf(win.seven_day);
  // an older shape without unifiedWindows: the top-level resetsAt belongs to rateLimitType
  if (!fiveHour && info.rateLimitType === 'five_hour' && info.resetsAt) fiveHour = { utilization: num(info.utilization), resetsAt: isoTime(info.resetsAt), status: info.status || null };
  if (!fiveHour && !sevenDay) return null;
  return {
    fiveHour,
    sevenDay,
    status: typeof info.status === 'string' ? info.status : null,
    overageStatus: typeof info.overageStatus === 'string' ? info.overageStatus : null,
    isUsingOverage: typeof info.isUsingOverage === 'boolean' ? info.isUsingOverage : null,
    at: (at instanceof Date ? at : new Date(at)).toISOString(),
  };
}

/** The last rate_limit_event of a run's stream (store.readStream events) → parsed | null */
export function limitsFromEvents(events, at = new Date()) {
  for (let i = (events?.length || 0) - 1; i >= 0; i--) {
    const p = events[i]?.type === 'rate_limit_event' ? parseRateLimit(events[i], at) : null;
    if (p) return p;
  }
  return null;
}

export const limitsPath = () => path.join(homeDir(), LIMITS_FILE);

/** The last global reading – null when there is none (or the file is broken). */
export function readLimits() {
  try {
    const v = JSON.parse(fs.readFileSync(limitsPath(), 'utf8'));
    return v && typeof v === 'object' && (v.fiveHour || v.sevenDay) ? v : null;
  } catch {
    return null;
  }
}

/** Saves a reading as the global one unless the file holds a newer one (runs of many projects finish at once). */
export function saveLimits(lim, source = null) {
  if (!lim) return false;
  const cur = readLimits();
  if (cur?.at && Date.parse(cur.at) > Date.parse(lim.at)) return false;
  const p = limitsPath();
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ ...lim, ...(source ? { source } : {}) }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, p);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    return false;
  }
}

/**
 * runner.js: a finished Claude run → its last reading on the run (run.limits) and in limits.json. Never throws.
 * → the reading | null
 */
export function recordRunLimits(run, events, now = new Date()) {
  try {
    if (!run || (run.agent && run.agent !== 'claude')) return null;
    const lim = limitsFromEvents(events, now);
    if (!lim) return null;
    run.limits = lim;
    saveLimits(lim, { runId: run.id, task: run.scheduleId || null });
    return lim;
  } catch {
    return null;
  }
}

/**
 * The gate: → { resetsAt, utilization } while a background run must wait (the last 5-hour window above LIMIT_GATE
 * and its reset still ahead), else null.
 */
export function limitGate(now = new Date(), lim = readLimits()) {
  const w = lim?.fiveHour;
  if (!w || w.utilization == null || !(w.utilization > LIMIT_GATE) || !w.resetsAt) return null;
  const reset = Date.parse(w.resetsAt);
  if (!Number.isFinite(reset) || reset <= now.getTime()) return null;
  return { resetsAt: w.resetsAt, utilization: w.utilization };
}

/** The bar for the app / PWA (formatting of times is the client's): the reading, or null when there is none. */
export function limitsView(now = new Date(), lim = readLimits()) {
  if (!lim) return null;
  const t = now.getTime();
  const win = (w) => {
    if (!w) return null;
    const reset = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    const stale = Number.isFinite(reset) && reset <= t; // the window has reset since – its % is not current any more
    return { pct: w.utilization == null || stale ? null : Math.round(w.utilization * 100), resetsAt: w.resetsAt || null, stale };
  };
  const gate = limitGate(now, lim);
  return { fiveHour: win(lim.fiveHour), sevenDay: win(lim.sevenDay), at: lim.at || null, isUsingOverage: lim.isUsingOverage ?? null, overageStatus: lim.overageStatus || null, gate: gate ? { pct: Math.round(LIMIT_GATE * 100), resetsAt: gate.resetsAt } : null };
}

const isClaude = (s) => (s.agent || 'claude') === 'claude';
const hhmm = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * engine.js (the only call site, in front of a background start): → true when the run must wait for the limit. The
 * first held run of a task gets one `waiting_limit` record and state.sched[id].pendingLimit; runs due while it waits
 * fold into it (one start after the reset, like one catch-up).
 */
export function holdForLimit(engine, s, st, trigger, when, { extra = null, now = new Date() } = {}) {
  if (!st || !GATED_TRIGGERS.has(trigger) || !isClaude(s)) return false;
  const gate = st.pendingLimit ? { resetsAt: st.pendingLimit.resetsAt } : limitGate(now);
  if (!gate) return false;
  if (st.pendingLimit) {
    st.pendingLimit.scheduledFor = (when || now).toISOString(); // the newest due time – one run after the reset
    return true;
  }
  st.pendingLimit = { trigger, scheduledFor: (when || now).toISOString(), resetsAt: gate.resetsAt, since: now.toISOString(), ...(extra?.missedCount ? { missedCount: extra.missedCount } : {}) };
  const pct = gate.utilization != null ? `${Math.round(gate.utilization * 100)}%` : `over ${Math.round(LIMIT_GATE * 100)}%`;
  engine.recordMeta(s, 'waiting_limit', when || now, { trigger, limitResetsAt: gate.resetsAt, limitUtilization: gate.utilization ?? null, error: `waits for the plan limit – the 5-hour window is at ${pct}; starts after the reset at ${hhmm(gate.resetsAt)}` });
  return true;
}

/**
 * engine.js: a task waiting for the limit starts once the reset has passed (or a newer reading is below the gate).
 * A disabled task forgets the wait. → true when it started the run now
 */
export function resumeAfterLimit(engine, s, st, runs, now = new Date()) {
  const p = st?.pendingLimit;
  if (!p) return false;
  if (!s.enabled || s.error) {
    delete st.pendingLimit;
    return false;
  }
  const lim = readLimits();
  const newer = lim?.at && Date.parse(lim.at) > Date.parse(p.since);
  const clear = Date.parse(p.resetsAt) <= now.getTime() || (newer && !limitGate(now, lim));
  if (!clear) return false;
  if (runs.some((r) => r.scheduleId === s.id && r.status === 'running')) return false; // next tick
  if (engine.wake && !engine.wake.fullyAwake(now.getTime()).awake) return false; // like a catch-up: not in a DarkWake
  delete st.pendingLimit;
  const waited = now - new Date(p.since);
  engine.log(`[${s.name}] the plan limit has reset – starting the run that waited`);
  engine.fire(s, p.trigger === 'catch-up' ? 'catch-up' : 'schedule', new Date(p.scheduledFor), { extra: { limitWaitedMs: waited, ...(p.missedCount ? { missedCount: p.missedCount } : {}) } });
  return true;
}
