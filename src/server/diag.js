// local diagnostic logs – errors and performance, never sent anywhere.
// ~/.domek/logs/<YYYY-MM-DD>.<proc>.jsonl (one JSON object per line, one file per day and process, so processes
// never write into one file) + summary.<proc>.json (p50/p95 per method, memory). Old files go after 14 days or when
// the folder grows past ~50 MB.
//
// Writing is off until initDiag() – only entry points call it (bin/domek.js, desktop/main.js), so a module used in a
// test without a temporary home never touches the real ~/.domek. Every public function swallows its own errors:
// they run inside Engine.tick / Hub.sync, where a throw would take down the hub.
//
// Event: { t, lvl, proc, pid, src, msg, ms?, stack?, ctx?, repeat?, v, os }
//   lvl: error | warn | slow | info | debug; src: where it came from (api, ipc, tick, spawn, pty, uncaught, window …)
// No prompts, messages or request bodies ever go in: ctx is a whitelist of small fields, text is masked (redact()).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { envVar } from '../core/brand.js';
import { resolveHome } from '../core/migrate.js';

export const SLOW_MS = 300;
export const MAX_DAYS = 14;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const FLUSH_MS = 2000;
const SUMMARY_MS = 60 * 1000;
const MEMORY_MS = 5 * 60 * 1000;
const DEDUP_MS = 60 * 1000;
const RATE_PER_MIN = 120;
const SAMPLES = 256;
export const LEVELS = ['error', 'warn', 'slow', 'info', 'debug'];

const S = {
  on: false,
  dir: null,
  proc: 'node',
  version: null,
  debug: false,
  slowMs: SLOW_MS,
  buf: [],
  file: null, // { day, name, size, part }
  stats: new Map(), // "kind:name" -> { kind, name, n, err, slow, max, sum, bytes, samples[] }
  statsDirty: false,
  dedup: new Map(), // key -> { at, n, ev, maxMs }
  rate: { min: 0, n: 0, dropped: 0 },
  mem: [], // [iso, rssMB, heapMB]
  timers: [],
  startedAt: null,
  hooked: false,
  limits: { maxDays: MAX_DAYS, maxTotal: MAX_TOTAL_BYTES, maxFile: MAX_FILE_BYTES },
};

const safe = (fn) => (...a) => {
  try {
    return fn(...a);
  } catch {
    return undefined;
  }
};

function appVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return JSON.parse(fs.readFileSync(path.join(here, '..', '..', 'package.json'), 'utf8')).version || null;
  } catch {
    return null;
  }
}

/** Folder of the logs (for `domek logs`, Settings → Diagnostics); home: the data folder, default ~/.domek. */
export function logsDir(home) {
  return path.join(home || resolveHome(), 'logs');
}

/**
 * Turns logging on for this process. proc: daemon | serve | desktop-main | cli | tui | mcp …
 * memory: sample memory every 5 min (long-lived processes). Returns the logs folder.
 */
export function initDiag({ proc = 'node', home, memory = false, limits } = {}) {
  try {
    if (envVar('NO_DIAG')) return null;
    S.proc = String(proc).replace(/[^a-z0-9-]/gi, '').slice(0, 24) || 'node';
    S.dir = logsDir(home);
    fs.mkdirSync(S.dir, { recursive: true, mode: 0o700 });
    S.version = appVersion();
    S.debug = !!envVar('DEBUG') && envVar('DEBUG') !== '0';
    const slow = Number(envVar('SLOW_MS'));
    S.slowMs = slow > 0 ? slow : SLOW_MS;
    if (limits) Object.assign(S.limits, limits);
    S.on = true;
    S.startedAt = new Date().toISOString();
    S.file = null;
    for (const t of S.timers) clearInterval(t);
    S.timers = [];
    const every = (ms, fn) => {
      const t = setInterval(safe(fn), ms);
      t.unref?.();
      S.timers.push(t);
    };
    every(FLUSH_MS, () => flushDiag());
    every(SUMMARY_MS, () => writeSummary());
    every(60 * 60 * 1000, () => pruneLogs(S.dir, S.limits));
    if (memory) {
      sampleMemory();
      every(MEMORY_MS, sampleMemory);
    }
    pruneLogs(S.dir, S.limits);
    hookProcess();
    return S.dir;
  } catch {
    S.on = false;
    return null;
  }
}

/** Stops logging (tests): flushes and clears the timers. */
export function stopDiag() {
  try {
    flushDiag();
    writeSummary();
  } catch {}
  for (const t of S.timers) clearInterval(t);
  S.timers = [];
  S.on = false;
  S.stats.clear();
  S.dedup.clear();
  S.mem = [];
  S.rate = { min: 0, n: 0, dropped: 0 };
}

export const diagEnabled = () => S.on;

function hookProcess() {
  if (S.hooked) return;
  S.hooked = true;
  // the monitor sees uncaught exceptions (and unhandled rejections Node turns into them) without changing what
  // happens next: the process still dies as before
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    logEvent('error', origin === 'unhandledRejection' ? 'unhandledRejection' : 'uncaught', errMessage(err), { stack: err?.stack, immediate: true });
    flushDiag();
    writeSummary();
  });
  // Electron's main process only warns about unhandled rejections (they never reach the monitor) – a listener
  // there changes nothing. In plain Node a listener would keep a crashing process alive, so none there.
  if (process.versions.electron) process.on('unhandledRejection', (r) => logEvent('error', 'unhandledRejection', errMessage(r), { stack: r?.stack }));
  process.on('exit', () => {
    flushDiag();
    writeSummary();
  });
}

// ---------- masking ----------
const SECRET_KEYS = 'authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|ccs_token_\\d+|zenobot_token|pair';
const RE_KV = new RegExp(`\\b(${SECRET_KEYS})(\\\\?["']?\\s*[:=]\\s*\\\\?["']?)(?!\\*\\*\\*)([^\\s"'&;,\\\\}]+)`, 'gi');
const RE_BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const RE_KEYS = /\b(sk-(?:ant-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{10,})/g;
const RE_HOOK = /(\/hooks\/[^/\s"'?#]+\/)[^/\s"'?#]+/g;
const RE_HEX = /\b[a-f0-9]{32,}\b/gi;
const RE_B64 = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{40,}\b/g;

// 128 (P2-10): device session secrets (zbs_…) and one-time pairing codes (zbp_…) by their prefix
const RE_ZB = /\bzb[sp]_[A-Za-z0-9_-]{16,}/g;
// ntfy access tokens (tk_ + 29 characters)
const RE_NTFY = /\btk_[A-Za-z0-9]{12,}/g;

// 128 (P2-10): the master serve token has no prefix (32 random base64url characters) – a pattern would also hit ids
// and hashes, so its exact value is masked: the one in ~/.domek/config.json (re-read at most every 5 s) and any
// given with `serve --token` (addSecret).
const extraSecrets = new Set();
export function addSecret(v) {
  if (typeof v === 'string' && v.length >= 12) extraSecrets.add(v);
}
let tokenCache = { at: 0, val: null };
function exactSecrets() {
  const now = Date.now();
  if (now - tokenCache.at > 5000) {
    tokenCache = { at: now, val: null };
    try {
      const c = JSON.parse(fs.readFileSync(path.join(resolveHome(), 'config.json'), 'utf8'));
      if (typeof c?.serveToken === 'string' && c.serveToken.length >= 12) tokenCache.val = c.serveToken;
    } catch {}
  }
  const out = [...extraSecrets];
  if (tokenCache.val) out.push(tokenCache.val);
  return out;
}
/** Forgets the cached config token (tests, after rotate-token). */
export function resetSecretCache() {
  tokenCache = { at: 0, val: null };
}

/** Masks secrets in a text: tokens, keys, Authorization / cookie values, webhook tokens, long random strings. */
export function redact(s) {
  if (s == null) return s;
  let t = String(s);
  for (const v of exactSecrets()) {
    if (t.includes(v)) t = t.split(v).join('***');
    const enc = encodeURIComponent(v);
    if (enc !== v && t.includes(enc)) t = t.split(enc).join('***');
  }
  t = t.replace(RE_ZB, '***');
  t = t.replace(RE_NTFY, '***');
  t = t.replace(RE_BEARER, '$1 ***');
  t = t.replace(RE_KV, '$1$2***');
  t = t.replace(RE_KEYS, '***');
  t = t.replace(RE_HOOK, '$1***');
  t = t.replace(RE_HEX, '***');
  t = t.replace(RE_B64, '***');
  return t;
}

// what context may carry – never arguments, bodies, prompts or messages
const CTX_KEYS = new Set(['method', 'project', 'runId', 'sessionId', 'id', 'agent', 'kind', 'view', 'bytes', 'size', 'count', 'code', 'signal', 'exitCode', 'reason', 'status', 'url', 'file', 'line', 'col', 'origin', 'task', 'what', 'rssMB', 'heapMB', 'limitMB', 'dropped', 'browser']);

/** Whitelisted, masked, short context fields. */
export function cleanCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(ctx)) {
    if (!CTX_KEYS.has(k) || v == null) continue;
    if (typeof v === 'number') out[k] = Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = redact(k === 'url' ? v.replace(/[?#].*$/, '') : v).slice(0, 200);
    else continue;
    if (++n >= 12) break;
  }
  return n ? out : undefined;
}

const errMessage = (e) => {
  if (e == null) return 'unknown error';
  if (typeof e === 'string') return e;
  return e.message || e.code || String(e);
};

// ---------- events ----------
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * One event. opts: { stack, ctx, ms, proc (reported on behalf of: renderer / web), immediate (write now – crash) }.
 * Repeats of the same level+source+message within a minute become one line with repeat: N.
 */
export const logEvent = safe((lvl, src, msg, opts = {}) => {
  if (!S.on) return;
  if (!LEVELS.includes(lvl)) lvl = 'info';
  if ((lvl === 'debug' || lvl === 'info') && !S.debug && !opts.always) return;
  const now = Date.now();
  const text = redact(String(msg ?? '')).slice(0, 500);
  const key = `${opts.proc || ''}|${lvl}|${src}|${text.slice(0, 200)}`;
  const d = S.dedup.get(key);
  if (d && now - d.at < DEDUP_MS) {
    d.n++;
    if (opts.ms > (d.maxMs || 0)) d.maxMs = opts.ms;
    return;
  }
  if (d) emitRepeat(key, d);
  // rate limit per minute (a loop of errors must not fill the disk)
  const minute = Math.floor(now / 60000);
  if (S.rate.min !== minute) {
    if (S.rate.dropped) push({ t: new Date(now).toISOString(), lvl: 'warn', proc: S.proc, pid: process.pid, src: 'diag', msg: `${S.rate.dropped} events dropped (more than ${RATE_PER_MIN} a minute)` });
    S.rate = { min: minute, n: 0, dropped: 0 };
  }
  if (++S.rate.n > RATE_PER_MIN && !opts.immediate) {
    S.rate.dropped++;
    return;
  }
  const ev = { t: new Date(now).toISOString(), lvl, proc: opts.proc || S.proc, pid: process.pid, src: String(src || 'app').slice(0, 40), msg: text };
  if (opts.ms != null) ev.ms = Math.round(opts.ms);
  if (opts.stack) ev.stack = redact(String(opts.stack)).slice(0, 4000);
  const ctx = cleanCtx(opts.ctx);
  if (ctx) ev.ctx = ctx;
  ev.v = S.version;
  ev.os = `${process.platform}-${process.arch}`;
  if (S.dedup.size > 500) S.dedup.clear();
  S.dedup.set(key, { at: now, n: 0, ev, maxMs: opts.ms || 0 });
  push(ev);
  if (opts.immediate) flushDiag();
});

function emitRepeat(key, d) {
  S.dedup.delete(key);
  if (!d.n) return;
  const ev = { ...d.ev, t: new Date().toISOString(), repeat: d.n };
  delete ev.stack;
  if (d.maxMs) ev.ms = Math.round(d.maxMs);
  push(ev);
}

function push(ev) {
  S.buf.push(JSON.stringify(ev));
  if (S.buf.length > 2000) S.buf.splice(0, S.buf.length - 2000);
}

/** An error with its stack. */
export const logError = (src, err, ctx) => logEvent('error', src, errMessage(err), { stack: err?.stack, ctx });
export const logWarn = (src, msg, ctx) => logEvent('warn', src, msg, { ctx });

function currentFile() {
  const day = localDay();
  if (S.file && S.file.day === day && S.file.size < S.limits.maxFile) return S.file;
  let part = S.file && S.file.day === day ? S.file.part + 1 : 0;
  for (;;) {
    const name = path.join(S.dir, `${day}.${S.proc}${part ? `.${part}` : ''}.jsonl`);
    let size = 0;
    try {
      size = fs.statSync(name).size;
    } catch {}
    if (size < S.limits.maxFile || part > 50) return (S.file = { day, name, size, part });
    part++;
  }
}

/** Writes the buffered events (one append per flush, every 2 s; synchronously at exit / crash). */
export const flushDiag = safe(() => {
  if (!S.on) return;
  const now = Date.now();
  for (const [key, d] of S.dedup) if (now - d.at >= DEDUP_MS) emitRepeat(key, d);
  if (!S.buf.length) return;
  const chunk = S.buf.join('\n') + '\n';
  S.buf = [];
  const f = currentFile();
  fs.appendFileSync(f.name, chunk, { mode: 0o600 });
  f.size += Buffer.byteLength(chunk);
  if (f.size >= S.limits.maxFile) pruneLogs(S.dir, S.limits);
});

// ---------- timings ----------
/**
 * One measured call. kind: api | ipc | tick | render | read …; name: the method. Feeds p50/p95 (summary file);
 * over the slow limit → a "slow" event. opts: { error, bytes, ctx, slowMs (Infinity: never slow – long polls) }.
 */
export const timing = safe((kind, name, ms, opts = {}) => {
  if (!S.on || !(ms >= 0)) return;
  const key = `${kind}:${name}`;
  let st = S.stats.get(key);
  if (!st) {
    if (S.stats.size > 400) return;
    st = { kind, name: String(name).slice(0, 60), n: 0, err: 0, slow: 0, max: 0, sum: 0, bytes: 0, samples: [] };
    S.stats.set(key, st);
  }
  st.n++;
  st.sum += ms;
  if (ms > st.max) st.max = ms;
  if (opts.error) st.err++;
  if (opts.bytes > st.bytes) st.bytes = opts.bytes;
  if (st.samples.length < SAMPLES) st.samples.push(ms);
  else st.samples[st.n % SAMPLES] = ms;
  S.statsDirty = true;
  const limit = opts.slowMs ?? S.slowMs;
  if (ms > limit) {
    st.slow++;
    logEvent('slow', kind, st.name, { ms, ctx: { ...(opts.ctx || {}), ...(opts.bytes ? { bytes: opts.bytes } : {}) }, proc: opts.proc });
  } else if (S.debug && ms >= 50) logEvent('debug', kind, st.name, { ms, ctx: opts.ctx, proc: opts.proc });
});

/** Runs fn (sync or async), times it, logs a throw as an error and rethrows. */
export function timed(kind, name, fn, opts = {}) {
  if (!S.on) return fn();
  const t0 = performance.now();
  const done = (error) => {
    timing(kind, name, performance.now() - t0, { ...opts, error: !!error });
    if (error) logError(kind, error, { method: name, ...(opts.ctx || {}) });
  };
  let r;
  try {
    r = fn();
  } catch (e) {
    done(e);
    throw e;
  }
  if (r && typeof r.then === 'function') {
    return r.then(
      (v) => (done(null), v),
      (e) => {
        done(e);
        throw e;
      },
    );
  }
  done(null);
  return r;
}

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0);

/** p50 / p95 / max per method of this process. */
export function statsSnapshot() {
  const out = {};
  for (const [key, st] of S.stats) {
    const s = [...st.samples].sort((a, b) => a - b);
    out[key] = { kind: st.kind, name: st.name, n: st.n, err: st.err, slow: st.slow, p50: Math.round(pct(s, 50)), p95: Math.round(pct(s, 95)), max: Math.round(st.max), avg: Math.round(st.sum / st.n), ...(st.bytes ? { maxBytes: st.bytes } : {}) };
  }
  return out;
}

const sampleMemory = safe(() => {
  const m = process.memoryUsage();
  const rss = Math.round(m.rss / 1048576);
  const heap = Math.round(m.heapUsed / 1048576);
  S.mem.push([new Date().toISOString(), rss, heap]);
  if (S.mem.length > 288) S.mem.shift(); // a day at one sample per 5 min
  S.statsDirty = true;
  if (rss > 1536) logEvent('warn', 'memory', 'high memory use', { ctx: { rssMB: rss, heapMB: heap } });
  else logEvent('debug', 'memory', 'memory', { ctx: { rssMB: rss, heapMB: heap } });
});

/** summary.<proc>.json: aggregates since the process started (rewritten every minute and at exit). */
export const writeSummary = safe(() => {
  if (!S.on || !S.statsDirty) return;
  S.statsDirty = false;
  const m = process.memoryUsage();
  const sum = {
    proc: S.proc,
    pid: process.pid,
    v: S.version,
    os: `${process.platform}-${process.arch}`,
    node: process.versions.node,
    electron: process.versions.electron || undefined,
    startedAt: S.startedAt,
    updated: new Date().toISOString(),
    mem: { rssMB: Math.round(m.rss / 1048576), heapMB: Math.round(m.heapUsed / 1048576) },
    memHistory: S.mem,
    methods: statsSnapshot(),
  };
  const p = path.join(S.dir, `summary.${S.proc}.json`);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(sum, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, p);
});

// ---------- rotation ----------
/** Deletes logs older than maxDays, then the oldest until the folder is under maxTotal. */
export function pruneLogs(dir, { maxDays = MAX_DAYS, maxTotal = MAX_TOTAL_BYTES } = {}) {
  try {
    const cut = Date.now() - maxDays * 86400000;
    const files = [];
    for (const name of fs.readdirSync(dir)) {
      if (!/\.(jsonl|json)$/.test(name)) continue;
      const p = path.join(dir, name);
      let st;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (st.mtimeMs < cut) {
        fs.rmSync(p, { force: true });
        continue;
      }
      if (name.endsWith('.jsonl')) files.push({ p, size: st.size, at: st.mtimeMs });
    }
    let total = files.reduce((a, f) => a + f.size, 0);
    files.sort((a, b) => a.at - b.at);
    for (const f of files) {
      if (total <= maxTotal) break;
      if (S.file && f.p === S.file.name) continue; // the file this process writes right now
      fs.rmSync(f.p, { force: true });
      total -= f.size;
    }
  } catch {}
}

// ---------- reports from the page (untrusted) ----------
const PAGE_SRC = new Set(['window', 'promise', 'console', 'longtask', 'render', 'view', 'fetch']);
/**
 * Events sent by the page (renderer / browser): capped, masked, rate-limited like everything else.
 * Each: { lvl: error|warn|slow, src, msg, stack, ms, ctx }; longtask / render timings go into the aggregates.
 */
export function reportFromPage(events, proc = 'web') {
  try {
    if (!S.on || !Array.isArray(events)) return { ok: true, n: 0 };
    const who = proc === 'renderer' ? 'renderer' : 'web';
    let n = 0;
    for (const e of events.slice(0, 50)) {
      if (!e || typeof e !== 'object') continue;
      const src = PAGE_SRC.has(e.src) ? e.src : 'window';
      const ms = Number(e.ms);
      if ((src === 'longtask' || src === 'render') && ms >= 0) {
        timing('render', src === 'longtask' ? 'longtask' : String(e.msg || 'view').slice(0, 40), Math.min(ms, 600000), { proc: who, ctx: e.ctx });
      } else {
        const lvl = ['error', 'warn'].includes(e.lvl) ? e.lvl : 'error';
        logEvent(lvl, src, String(e.msg || '').slice(0, 500), { stack: typeof e.stack === 'string' ? e.stack.slice(0, 4000) : undefined, ctx: e.ctx, proc: who });
      }
      n++;
    }
    return { ok: true, n };
  } catch {
    return { ok: false };
  }
}

// ---------- reading (CLI, Settings) ----------
/** "30m" / "2h" / "3d" / an ISO date → Date; null when it cannot be read. */
export function parseSince(s, now = Date.now()) {
  if (s == null || s === true) return null;
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|min|h|d|w)$/i.exec(String(s).trim());
  if (m) {
    const mult = { s: 1e3, m: 6e4, min: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2].toLowerCase()];
    return new Date(now - Number(m[1]) * mult);
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Log files (oldest first) that may hold events after `since`. */
export function logFiles(dir = logsDir(), since = null) {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.jsonl'))
      .map((n) => {
        const p = path.join(dir, n);
        const st = fs.statSync(p);
        return { p, name: n, size: st.size, at: st.mtimeMs };
      })
      .filter((f) => !since || f.at >= since.getTime())
      .sort((a, b) => a.at - b.at);
  } catch {
    return [];
  }
}

/** Events, oldest first. levels: a list (default all); since: Date; limit: the newest N. */
export function readEvents({ dir = logsDir(), since = null, levels = null, limit = 0 } = {}) {
  const out = [];
  for (const f of logFiles(dir, since)) {
    let text;
    try {
      text = fs.readFileSync(f.p, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (since && !(new Date(e.t) >= since)) continue;
      if (levels && !levels.includes(e.lvl)) continue;
      out.push(e);
    }
  }
  out.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  return limit > 0 ? out.slice(-limit) : out;
}

export function readSummaries(dir = logsDir()) {
  const out = [];
  try {
    for (const n of fs.readdirSync(dir)) {
      if (!/^summary\..+\.json$/.test(n)) continue;
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
      } catch {}
    }
  } catch {}
  return out;
}

/** The slowest methods across all processes (by p95), for `domek logs --slow` and Settings. */
export function slowestMethods(summaries, top = 8) {
  const rows = [];
  for (const s of summaries) for (const m of Object.values(s.methods || {})) rows.push({ proc: s.proc, ...m });
  return rows.sort((a, b) => b.p95 - a.p95 || b.max - a.max).slice(0, top);
}

/** Settings → Diagnostics: counts of the last 24 h, the slowest methods, the folder. */
export function diagStatus({ dir = logsDir() } = {}) {
  try {
    flushDiag();
    writeSummary();
    const since = new Date(Date.now() - 86400000);
    const ev = readEvents({ dir, since, levels: ['error', 'warn', 'slow'] });
    const count = (lvl) => ev.filter((e) => e.lvl === lvl).reduce((a, e) => a + 1 + (e.repeat || 0), 0);
    const files = logFiles(dir);
    const recent = ev.filter((e) => e.lvl === 'error').slice(-5).reverse().map((e) => ({ t: e.t, proc: e.proc, src: e.src, msg: e.msg.slice(0, 200), repeat: e.repeat || 0 }));
    return {
      ok: true,
      dir,
      errors24h: count('error'),
      warnings24h: count('warn'),
      slow24h: count('slow'),
      recent,
      slowest: slowestMethods(readSummaries(dir)).map((m) => ({ proc: m.proc, kind: m.kind, name: m.name, n: m.n, p50: m.p50, p95: m.p95, max: m.max })),
      files: files.length,
      bytes: files.reduce((a, f) => a + f.size, 0),
      debug: S.debug,
    };
  } catch (e) {
    return { ok: false, error: e.message, dir };
  }
}

const stamp = (d = new Date()) => `${localDay(d).replaceAll('-', '')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;

/** logs/ packed as .tar.gz (system tar) into outDir (or the exact file out). Returns { ok, file }. */
export function exportLogs({ dir = logsDir(), out = null, outDir = process.cwd() } = {}) {
  try {
    flushDiag();
    writeSummary();
    if (!fs.existsSync(dir)) return { ok: false, error: `no logs yet (${dir})` };
    const file = path.resolve(out || path.join(outDir, `domek-logs-${stamp()}.tar.gz`));
    const r = spawnSync('tar', ['-czf', file, '-C', path.dirname(dir), path.basename(dir)], { encoding: 'utf8' });
    if (r.status !== 0) return { ok: false, error: (r.stderr || r.error?.message || 'tar failed').trim() };
    return { ok: true, file, bytes: fs.statSync(file).size };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** The last days of logs as one JSONL text (+ summaries) – the browser's "Export" (a download made by the page). */
export function exportText({ dir = logsDir(), days = 7, maxBytes = 5 * 1024 * 1024 } = {}) {
  try {
    flushDiag();
    writeSummary();
    const since = new Date(Date.now() - days * 86400000);
    const lines = readEvents({ dir, since }).map((e) => JSON.stringify(e));
    for (const s of readSummaries(dir)) lines.push(JSON.stringify({ summary: s }));
    let text = lines.join('\n') + '\n';
    if (text.length > maxBytes) text = text.slice(text.length - maxBytes).replace(/^[^\n]*\n/, '');
    return { ok: true, name: `domek-logs-${stamp()}.jsonl`, text };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** One event as a line for the terminal. */
export function formatEvent(e, { stack = true } = {}) {
  const t = new Date(e.t);
  const when = Number.isNaN(t.getTime()) ? e.t : `${localDay(t)} ${t.toTimeString().slice(0, 8)}`;
  const ms = e.ms != null ? ` ${e.ms} ms` : '';
  const rep = e.repeat ? ` (×${e.repeat + 1})` : '';
  const ctx = e.ctx ? ` ${Object.entries(e.ctx).map(([k, v]) => `${k}=${v}`).join(' ')}` : '';
  let line = `${when} ${String(e.lvl).padEnd(5)} ${e.proc}/${e.src}: ${e.msg}${ms}${rep}${ctx}`;
  if (stack && e.stack) line += '\n' + e.stack.split('\n').slice(1, 4).map((l) => `      ${l.trim()}`).join('\n');
  return line;
}

/** Tests: the state of this module. */
export const _state = S;
