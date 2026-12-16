// after `domek update` (CLI, the TUI, the app's / page's "Update now") every domek.sh daemon and serve still on
// older code is stopped – also a serve on another port, one started by hand, one from before 120 ("version unknown",
// no record in ~/.domek/running). Found by:
//   - the records in ~/.domek/running (120) whose code stamp differs from the disk (or have none)
//   - the pid files: daemon.pid, serve-auto.pid, serve.json (a process there without a record = before 120)
//   - the process list: `node <this install>/bin/domek.js daemon|serve` of this user (the script resolved through
//     links – the `zb` / `zenoblue` command – must lie in this install's bin folder). Off when the home is overridden
//     (tests, manual checks) unless the code folder is too (ZENOBLUE_CODE_DIR – then only processes of that fake tree).
// Never this process, another user's process, a daemon with --dir (an open TUI's helper), a systemd-supervised one
// (it would not come back – the command is shown), a serve this process runs inside (`zb update` typed in one of its
// sessions – skipped with a note: stop it from another terminal; an ancestor daemon is stopped, its serve is detached).
// Sessions: a serve with a record (120+) puts its live sessions to sleep on SIGTERM (064 – the next serve adopts
// them). A serve without one may not: with child processes (live sessions / runs) it is "risky" – stopped only with
// force (the CLI asks [y/N], the app shows a button with a warning).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { envVar, PROCESS_RE } from '../core/brand.js';
import { codeRoot, readStamp, runningProcesses, startedBySystemd } from './codestamp.js';
import { isAlive, processCommand, processStart } from '../core/store.js';
import { daemonPid, autoServePidFile } from './daemon.js';
import { infoFile } from '../sessions/session-host.js';

const KIND_RE = /\b(daemon|serve)\b/;
const SCRIPT_RE = /(\S*\/(?:domek|zenoblue|zenobot|ccs|cc-scheduler|zb)(?:\.js)?)\s+(daemon|serve)(?=\s|$)(.*)$/;

/** The process list of this machine: Map pid → { ppid, uid, cmd }, or null (ps unavailable). */
export function psTable() {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,uid=,command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C' }, timeout: 5000, maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  const m = new Map();
  for (const line of String(r.stdout || '').split('\n')) {
    const x = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (x) m.set(Number(x[1]), { ppid: Number(x[2]), uid: Number(x[3]), cmd: x[4] });
  }
  return m;
}

/** Whether the process list may be searched (never another home's processes from a test / manual check). */
export const scanAllowed = () => !!envVar('CODE_DIR') || !envVar('HOME');

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};
const readPid = (file) => {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
};
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** The record's pid belongs to a process started after the record was written (the pid was reused). */
function reused(r) {
  const began = Date.parse(r.startedAt || '');
  if (Number.isNaN(began)) return false;
  const start = processStart(r.pid);
  return Number.isFinite(start) && start > began + 2000; // lstart has 1 s resolution
}
/**
 * Linux: the process is a systemd service (INVOCATION_ID in its environment – readable for our own processes – and
 * started by systemd itself; 126: a process that only inherited the variable, e.g. under a CI runner, is not).
 */
function linuxSystemd(pid) {
  if (process.platform !== 'linux') return false;
  try {
    if (!fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').some((v) => v.startsWith('INVOCATION_ID='))) return false;
  } catch {
    return false;
  }
  return startedBySystemd(pid);
}

/** The `daemon` / `serve` process of this install in a command line: { kind, rest } or null. */
export function matchCommand(cmd, binDir = real(path.join(codeRoot(), 'bin'))) {
  const x = SCRIPT_RE.exec(String(cmd || ''));
  if (!x || !binDir) return null;
  const script = real(x[1]);
  if (!script || path.dirname(script) !== binDir) return null;
  return { kind: x[2], rest: x[3] || '' };
}

/**
 * The daemon / serve processes on older code: [{ pid, kind, version, recorded, port, how, children, risky, supervised }]
 *   version null = unknown (no record); children = its child processes (null: unknown); risky = a serve without a record
 *   that has (or may have) child processes – live sessions it may not put to sleep.
 */
export function findOldProcesses({ self = process.pid, table = psTable(), scan = scanAllowed() } = {}) {
  const disk = readStamp();
  const uid = process.getuid?.();
  const ancestors = new Set();
  if (table) for (let p = table.get(self)?.ppid; p && p > 1 && !ancestors.has(p); p = table.get(p)?.ppid) ancestors.add(p);
  if (self === process.pid && process.ppid) ancestors.add(process.ppid);
  const records = runningProcesses();
  const recorded = new Map(records.map((r) => [r.pid, r]));
  const found = new Map();
  const cmdOf = (pid) => (table ? table.get(pid)?.cmd ?? null : processCommand(pid));
  const childrenOf = (pid) => (table ? [...table.values()].filter((r) => r.ppid === pid).length : null);

  const add = (pid, kind, extra) => {
    if (!Number.isInteger(pid) || pid === self || pid === process.pid || found.has(pid) || !isAlive(pid)) return;
    const row = table?.get(pid);
    if (row && uid !== undefined && row.uid !== uid) return;
    const cmd = cmdOf(pid);
    if (cmd === null) return; // gone
    if (cmd !== undefined && (!PROCESS_RE.test(cmd) || !KIND_RE.test(cmd))) return; // the pid belongs to something else now
    if (cmd && /\s--dir(\s|=|$)/.test(cmd)) return; // an open TUI's helper daemon
    const p = { pid, kind, version: null, recorded: false, port: null, children: null, supervised: null, ancestor: ancestors.has(pid), ...extra };
    if (!p.supervised && linuxSystemd(pid)) p.supervised = 'systemd'; // a record from before 122 does not say
    found.set(pid, p);
  };

  // 1. the records (120+): another code stamp than the disk
  for (const r of records) {
    if (r.kind !== 'daemon' && r.kind !== 'serve') continue;
    if (disk?.hash && r.hash && r.hash === disk.hash) continue;
    if (reused(r)) continue;
    add(r.pid, r.kind, { version: r.version || null, recorded: true, port: r.port ?? null, supervised: r.supervised || null, how: 'record' });
  }
  // 2. the pid files – a live process there without a record runs code from before 120
  const unrecorded = (pid) => pid && !recorded.has(pid);
  const dp = daemonPid();
  if (unrecorded(dp)) add(dp, 'daemon', { how: 'daemon.pid' });
  const ap = readPid(autoServePidFile());
  if (unrecorded(ap)) add(ap, 'serve', { how: 'serve-auto.pid' });
  const info = readJson(infoFile());
  if (Number.isInteger(info?.pid) && unrecorded(info.pid)) add(info.pid, 'serve', { how: 'serve.json', port: info.port ?? null });
  // 3. the process list: this install's daemon / serve without a record (another port, started by hand)
  if (scan && table) {
    const binDir = real(path.join(codeRoot(), 'bin'));
    for (const [pid, row] of table) {
      if (recorded.has(pid) || found.has(pid)) continue;
      const m = matchCommand(row.cmd, binDir);
      if (!m) continue;
      const port = /--port[\s=](\d+)/.exec(m.rest);
      add(pid, m.kind, { how: 'process list', port: port ? Number(port[1]) : null });
    }
  }
  const out = [...found.values()];
  for (const p of out) {
    if (p.kind === 'serve') p.children = childrenOf(p.pid);
    p.risky = p.kind === 'serve' && !p.recorded && p.children !== 0;
  }
  // the daemon first: it starts a serve again within a minute
  return out.sort((a, b) => (a.kind === b.kind ? a.pid - b.pid : a.kind === 'daemon' ? -1 : 1));
}

/** "serve pid 70888 (port 7788, version unknown)" */
export function describeProcess(p) {
  const bits = [];
  if (p.port) bits.push(`port ${p.port}`);
  bits.push(p.version ? `code ${p.version}` : 'version unknown');
  return `${p.kind} pid ${p.pid} (${bits.join(', ')})`;
}

async function waitGone(pids, ms) {
  const end = Date.now() + ms;
  let left = pids.filter(isAlive);
  while (left.length && Date.now() < end) {
    await new Promise((ok) => setTimeout(ok, 100));
    left = left.filter(isAlive);
  }
  return new Set(left);
}

/**
 * Stops the old processes (SIGTERM – never SIGKILL: a serve saves its sessions asleep first). Returns
 *   { stopped: [p], risky: [p] (not stopped – live sessions), stillRunning: [p], skipped: [{ ...p, reason }] }
 * force: the risky ones too; pids: only these; filter(p): only those it accepts (`domek daemon stop`: no record).
 */
export async function stopOldProcesses({ force = false, pids = null, filter = null, waitMs = 10_000, find = findOldProcesses } = {}) {
  const res = { stopped: [], risky: [], stillRunning: [], skipped: [] };
  let list = find();
  if (pids) list = list.filter((p) => pids.includes(p.pid));
  if (filter) list = list.filter(filter);
  for (const group of ['daemon', 'serve']) {
    const batch = [];
    for (const p of list.filter((x) => x.kind === group)) {
      if (p.ancestor && p.kind === 'serve') {
        res.skipped.push({ ...p, reason: `this terminal runs inside it – stop it from another terminal (kill ${p.pid}: its sessions sleep${p.recorded ? '' : ' or, on older code, may end'})` });
        continue;
      }
      if (p.supervised === 'systemd') {
        res.skipped.push({ ...p, reason: 'a systemd service – restart it with systemctl' });
        continue;
      }
      if (p.risky && !force) {
        res.risky.push(p);
        continue;
      }
      try {
        process.kill(p.pid, 'SIGTERM');
        batch.push(p);
      } catch {
        if (isAlive(p.pid)) res.stillRunning.push(p);
      }
    }
    // the daemon is gone before the serves go (it would start one again); a serve takes a moment (sessions asleep)
    const left = await waitGone(batch.map((p) => p.pid), group === 'daemon' ? Math.min(waitMs, 3000) : waitMs);
    for (const p of batch) (left.has(p.pid) ? res.stillRunning : res.stopped).push(p);
  }
  return res;
}

/** Lines for the terminal / the update log. */
export function stopLines(res) {
  const out = [];
  for (const p of res.stopped) out.push(`stopped old ${describeProcess(p)}${p.kind === 'serve' && !p.recorded && p.how === 'process list' ? ' – a serve you started: start it again with domek serve' : ''}`);
  for (const p of res.stillRunning) out.push(`⚠ ${describeProcess(p)} did not stop yet – check: domek daemon status (or kill ${p.pid})`);
  for (const p of res.skipped) out.push(`⚠ ${describeProcess(p)} not stopped: ${p.reason}`);
  for (const p of res.risky) out.push(`⚠ ${describeProcess(p)} runs old code and has ${p.children ?? 'maybe some'} child process${p.children === 1 ? '' : 'es'} (live sessions / runs) – older code may end them instead of putting them to sleep`);
  return out;
}
