// Which Claude Code sessions are open right now in a terminal outside domek.sh (219) – also ones idle since yesterday,
// whose transcript has not moved for hours.
//
// Where it comes from: every interactive Claude Code process keeps <CLAUDE_CONFIG_DIR>/sessions/<pid>.json with its
// pid, the conversation it shows NOW (sessionId – it follows /clear and /resume), kind, entrypoint and status
// (idle / busy / waiting). That file is the only thing that names the conversation: the command line does not (after
// /clear its --resume id is an ended conversation) and neither does the newest transcript of the folder. A process
// without the file (an old Claude Code) is therefore left out instead of guessed.
// `ps` says whether the file still tells the truth: the pid lives, it is a claude in a terminal, it started before the
// file was written (a crash leaves the file behind and the pid is used again) and it is not domek.sh's own – no
// ancestor of it is a domek.sh process (its PTYs, the app, the TUI) and it has none of our approval settings.
//
// Only a long-lived host looks (serve, the desktop app: startExternalLive), asynchronously and every few seconds; the
// readers get the last result at once. Without a host, on Windows, or when ps fails, nothing is "open" and the two
// minutes of external-readers.js decide, as before. Read-only: nothing under ~/.claude is ever changed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { UUID_RE } from '../agents/meta.js';
import { envVar } from '../core/brand.js';

const EVERY_MS = 5000;
/** A process once recognized is looked up in ps again this often (its pid could be another one's by then). */
const VERDICT_MS = 60_000;
/** After a failed ps: no new try for this long. */
const RETRY_MS = 30_000;
/** A result older than this counts for nothing (the host's timer stopped, a disk that does not answer). */
const SNAP_MS = 60_000;
const PS_TIMEOUT_MS = 3000;
/** ps shows whole seconds, and Linux computes them from the boot time – this much later is still the same start. */
const START_SLACK_MS = 5000;

export const claudeRegistryDir = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');

/** Command lines of domek.sh itself: our script, our command, the desktop app (installed and from source). */
const OWN_RE = /(^|\/)(domek|zenoblue|zenobot|ccs|cc-scheduler|zb)\.js(\s|$)|^(\S*\/)?(domek|zenoblue|zenobot|ccs|cc-scheduler|zb)(\s|$)|\/bin\/(domek|zenoblue|zenobot|ccs|cc-scheduler|zb)(\s|$)|\/\.(domek|zenoblue|zenobot)\/desktop-app\/|\bElectron\b.*\/desktop(\s|$)/;
/** claude started by domek.sh carries its settings file (guards/approve.js) – also after its host was killed. */
const OWN_ARGS_RE = /--settings[\s=]\S*\/approvals\/[^/\s]+\//;

/** The machine's processes: Map pid → { ppid, start (ms), tty, cmd }, or null when ps fails or takes too long. */
export function psList({ timeout = PS_TIMEOUT_MS, bin = 'ps' } = {}) {
  return new Promise((resolve) => {
    execFile(bin, ['-A', '-o', 'pid=,ppid=,lstart=,tty=,command='], { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' } }, (err, out) => {
      const rows = err ? null : parsePs(out);
      resolve(rows?.size ? rows : null);
    });
  });
}

/** The output of psList's ps (times in UTC) → Map. */
export function parsePs(out) {
  const m = new Map();
  for (const line of String(out || '').split('\n')) {
    const x = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (x) m.set(Number(x[1]), { ppid: Number(x[2]), start: Date.parse(`${x[3]} UTC`), tty: x[4], cmd: x[5] });
  }
  return m;
}

/** Whether the registry entry is a claude in a terminal outside domek.sh, by the process list. */
export function isOutside(entry, rows, self = process.pid) {
  const p = rows.get(entry.pid);
  if (!p || !/claude/i.test(p.cmd) || /^\?+$|^-$/.test(p.tty)) return false;
  if (!(p.start <= entry.startedAt + START_SLACK_MS)) return false; // the pid was used again
  if (OWN_ARGS_RE.test(p.cmd)) return false;
  const seen = new Set([entry.pid]);
  for (let pid = p.ppid; pid > 1 && !seen.has(pid); pid = rows.get(pid)?.ppid) {
    if (pid === self || OWN_RE.test(rows.get(pid)?.cmd || '')) return false;
    seen.add(pid);
  }
  return true;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // gone, or (EPERM) another user's
  }
}

/** One registry file → { pid, sessionId, cwd, startedAt, busy } or null when it is not an interactive terminal session. */
function entryOf(j, pid) {
  if (!j || j.pid !== pid || !UUID_RE.test(String(j.sessionId || '')) || !Number.isFinite(j.startedAt)) return null;
  if (j.kind !== 'interactive' || j.entrypoint !== 'cli') return null; // claude -p, an editor's or another app's
  return { pid, sessionId: j.sessionId, cwd: typeof j.cwd === 'string' ? j.cwd : null, startedAt: j.startedAt, busy: typeof j.status === 'string' ? j.status === 'busy' : null };
}

const lastGood = new Map(); // file → its entry; a file read while it is being written keeps the one before
async function readRegistry(dir) {
  let names = [];
  try {
    names = await fs.promises.readdir(dir);
  } catch {}
  const files = names.filter((n) => /^\d+\.json$/.test(n));
  for (const f of lastGood.keys()) if (!files.includes(f)) lastGood.delete(f);
  const all = await Promise.all(
    files.map(async (f) => {
      const pid = Number(f.slice(0, -5));
      if (!pidAlive(pid)) return null;
      try {
        lastGood.set(f, entryOf(JSON.parse(await fs.promises.readFile(path.join(dir, f), 'utf8')), pid));
      } catch {}
      return lastGood.get(f) || null;
    }),
  );
  return all.filter(Boolean);
}

let snap = null; // { at, sessions } of the last look
let version = 0;

/** The sessions open in a terminal outside domek.sh: [{ pid, sessionId, cwd, startedAt, busy (null: not told) }]. */
export function openOutside(now = Date.now()) {
  if (!snap || Math.abs(now - snap.at) > SNAP_MS) return [];
  return snap.sessions.filter((s) => pidAlive(s.pid)); // closed since the last look: gone at once
}
/** The open session that shows this conversation, or null. */
export const openOutsideFor = (sessionId, now) => openOutside(now).find((s) => s.sessionId === sessionId) || null;
/** Moves when the list does – for caches that keep "live". */
export const openOutsideVersion = () => version;

/**
 * Starts looking (the first look at once). onChange: a session opened, closed, switched its conversation or turned
 * busy / idle. → { check (one look now), stop }. ps: for the tests.
 */
export function startExternalLive({ onChange = () => {}, everyMs = EVERY_MS, ps = psList, platform = process.platform } = {}) {
  const verdicts = new Map(); // "<pid>:<startedAt>" → { ok, at }
  let running = null;
  let retryAt = 0;
  let stopped = false;

  const look = async () => {
    const entries = await readRegistry(claudeRegistryDir());
    const now = Date.now();
    const key = (e) => `${e.pid}:${e.startedAt}`;
    const fresh = (e) => now - (verdicts.get(key(e))?.at ?? -Infinity) < VERDICT_MS;
    let ok = true;
    if (!entries.every(fresh)) {
      const rows = now < retryAt ? null : await ps();
      if (rows) {
        verdicts.clear();
        for (const e of entries) verdicts.set(key(e), { ok: isOutside(e, rows), at: now });
      } else {
        ok = false;
        if (now >= retryAt) retryAt = now + RETRY_MS;
      }
    }
    if (stopped) return;
    const sessions = ok ? entries.filter((e) => verdicts.get(key(e))?.ok) : [];
    const sig = (list) => JSON.stringify((list || []).map((s) => [s.pid, s.sessionId, s.busy]).sort());
    const moved = sig(snap?.sessions) !== sig(sessions);
    snap = { at: Date.now(), sessions };
    if (!moved) return;
    version++;
    try {
      onChange();
    } catch {}
  };
  const check = () => (running ||= look().catch(() => {}).finally(() => (running = null)));
  // another domek home (tests, manual checks) without its own Claude folder: never this user's real sessions
  const foreignHome = ps === psList && !!envVar('HOME') && !process.env.CLAUDE_CONFIG_DIR;
  if (platform === 'win32' || foreignHome) return { check: async () => {}, stop() {} };
  const timer = setInterval(check, Math.max(50, everyMs));
  timer.unref?.();
  check();
  return {
    check,
    stop() {
      stopped = true;
      clearInterval(timer);
      snap = null;
    },
  };
}
