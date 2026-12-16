// long-lived processes (the daemon, `domek serve`, the desktop app) notice that the code on disk is newer than
// the code they run – after `domek update`, a `git pull` / merge into a checkout install or an npm update – so an
// old process does not keep running (and fighting) the new one.
//   stamp      = package.json version + a digest of the size and mtime of src/**/*.js, bin/*.js, desktop/*.js|cjs
//                (the renderer is left out: its files reach the page live – 068)
//   codeStale() → null | { version, hash, since }   the code changed and stayed the same for two checks in a row
//                                                  (a half-done pull or archive swap does not count yet)
//   watchCode({ onStale }) – checks every minute (DOMEK_CODE_CHECK_MS in tests), onStale(stale) on every check
//                            while stale (the daemon waits until nothing runs)
//   recordProcess(kind)    – ~/.domek/running/<kind>-<pid>.json { kind, pid, version, hash, startedAt }
//   runningProcesses()     → those records of live processes, each with stale: its code differs from the disk
// ZENOBLUE_CODE_DIR: the folder whose code is stamped (tests – never the real app folder touched).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { envVar } from '../core/brand.js';
import { homeDir } from '../core/registry.js';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const codeRoot = () => envVar('CODE_DIR') || HERE;

function walkJs(dir, out, depth = 0) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < 4 && e.name !== 'node_modules' && !e.name.startsWith('.')) walkJs(p, out, depth + 1);
    } else if (/\.(c|m)?js$/.test(e.name)) out.push(p);
  }
}

/** { version, hash } of the code in root, or null (unreadable – never counts as a change). */
export function readStamp(root = codeRoot()) {
  try {
    const pkg = path.join(root, 'package.json');
    const version = JSON.parse(fs.readFileSync(pkg, 'utf8')).version || null;
    const files = [pkg];
    walkJs(path.join(root, 'src'), files);
    walkJs(path.join(root, 'bin'), files, 4); // top level only
    for (const n of safeList(path.join(root, 'desktop'))) if (/\.(c|m)?js$/.test(n)) files.push(path.join(root, 'desktop', n));
    const h = crypto.createHash('sha1');
    for (const f of files.sort()) {
      try {
        const st = fs.statSync(f);
        h.update(`${path.relative(root, f)}:${st.size}:${Math.round(st.mtimeMs)}\n`);
      } catch {}
    }
    return { version, hash: h.digest('hex').slice(0, 16) };
  } catch {
    return null;
  }
}
const safeList = (d) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

// a stamp read for comparisons (status, the desktop banner) – kept a few seconds: the snapshot asks often
let diskCache = { at: 0, root: null, stamp: null };
export function diskStamp() {
  const root = codeRoot();
  if (Date.now() - diskCache.at > 5000 || diskCache.root !== root) diskCache = { at: Date.now(), root, stamp: readStamp(root) };
  return diskCache.stamp;
}

let start = null;
let seen = null;
let stale = null;
/** The stamp of the code this process started with (taken on the first call – call early). */
export function startStamp() {
  if (!start) start = readStamp() || { version: null, hash: null };
  return start;
}

/** One check: compares the disk with the start. Returns codeStale(). */
export function checkCode() {
  const s0 = startStamp();
  const now = readStamp();
  if (!s0.hash || !now) return stale;
  if (now.hash === s0.hash) {
    seen = null;
    stale = null;
    return null;
  }
  if (seen && seen.hash === now.hash) stale = { version: now.version, hash: now.hash, startedWith: s0.version, since: stale?.hash === now.hash ? stale.since : new Date().toISOString() };
  seen = now;
  return stale;
}
export const codeStale = () => stale;

/** Checks every `every` ms (unref'd). onStale(stale) is called on every check while the code on disk is newer. */
export function watchCode({ every = Number(envVar('CODE_CHECK_MS')) || 60_000, onStale = () => {} } = {}) {
  startStamp();
  const t = setInterval(() => {
    const s = checkCode();
    if (s) {
      try {
        onStale(s);
      } catch {}
    }
  }, every);
  t.unref?.();
  return () => clearInterval(t);
}

// ---------- which code the running processes run (status) ----------
const runDir = () => path.join(homeDir(), 'running');
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

let ownRecord = null;
/** Merges keys into this process's record (written by recordProcess) – e.g. { activity } for the automatic update. */
export function updateRecord(patch) {
  if (!ownRecord) return false;
  try {
    const cur = JSON.parse(fs.readFileSync(ownRecord, 'utf8'));
    const tmp = `${ownRecord}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...cur, ...patch }));
    fs.renameSync(tmp, ownRecord);
    return true;
  } catch {
    return false;
  }
}

/** Writes this process's record; removed when it exits. */
export function recordProcess(kind, extra = {}) {
  const s = startStamp();
  const file = path.join(runDir(), `${kind}-${process.pid}.json`);
  ownRecord = file;
  try {
    fs.mkdirSync(runDir(), { recursive: true, mode: 0o700 });
    // 122 supervised: `domek update` does not stop a systemd service (it would not come back) – it says the command
    fs.writeFileSync(file, JSON.stringify({ kind, pid: process.pid, version: s.version, hash: s.hash, startedAt: new Date().toISOString(), supervised: supervised(), ...extra }));
  } catch {}
  process.once('exit', () => {
    try {
      fs.unlinkSync(file);
    } catch {}
  });
  return file;
}

/** Records of the live processes (dead ones are cleaned up): [{ kind, pid, version, hash, startedAt, stale }]. */
export function runningProcesses() {
  const disk = diskStamp();
  const out = [];
  for (const n of safeList(runDir())) {
    if (!n.endsWith('.json')) continue; // updateRecord's temporary file
    const f = path.join(runDir(), n);
    let r;
    try {
      r = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      continue;
    }
    if (!Number.isInteger(r?.pid) || !alive(r.pid)) {
      try {
        fs.unlinkSync(f);
      } catch {}
      continue;
    }
    out.push({ ...r, stale: !!(disk?.hash && r.hash && r.hash !== disk.hash) });
  }
  return out.sort((a, b) => String(a.kind).localeCompare(String(b.kind)) || a.pid - b.pid);
}

/** The record of one pid, or null (a process started before 120 has none). */
export const processRecord = (pid) => runningProcesses().find((r) => r.pid === pid) || null;

/**
 * INVOCATION_ID is inherited by everything a systemd unit starts (a shell in a service, a CI runner, a terminal
 * started as a user service), so on Linux it counts only for the unit's own process: its parent is systemd (pid 1 or
 * `systemd --user`). Other systems: true (no /proc – the variable alone decides, as before).
 */
export function startedBySystemd(pid) {
  if (process.platform !== 'linux') return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); // "pid (comm) state ppid …"
    if (!Number.isInteger(ppid) || ppid < 1) return false;
    return fs.readFileSync(`/proc/${ppid}/comm`, 'utf8').trim() === 'systemd';
  } catch {
    return false;
  }
}

/** Started by launchd (our label) or systemd – the supervisor restarts it after a non-zero exit. */
export function supervised(env = process.env, { bySystemd = () => startedBySystemd(process.pid) } = {}) {
  if (env.INVOCATION_ID && bySystemd()) return 'systemd';
  if (/domek|zenoblue|zenobot|cc-scheduler/.test(env.XPC_SERVICE_NAME || '')) return 'launchd';
  return null;
}

/** Starts this same command again (detached, output to logName in ~/.domek) – the caller exits right after. */
export function respawnSelf(logName) {
  let log = 'ignore';
  try {
    log = fs.openSync(path.join(homeDir(), logName), 'a');
  } catch {}
  const child = spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: ['ignore', log, log], env: process.env, cwd: process.cwd() });
  if (typeof log === 'number') fs.closeSync(log);
  child.unref();
  return child.pid;
}

/** For tests: forget the start stamp (the next call takes a new one). */
export function _resetCodeStamp() {
  start = seen = stale = null;
  diskCache = { at: 0, root: null, stamp: null };
}
