// Background daemon: keeps schedules running after the domek window is closed.
// One per user (pid file in ~/.domek/daemon.pid). The desktop app starts it automatically
// (disable with "autoDaemon": false in ~/.domek/config.json).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { homeDir, globalConfig } from '../core/registry.js';
import { isAlive, processCommand } from '../core/store.js';
import { envVar, PROCESS_RE } from '../core/brand.js';
import { autoServe, servePort } from '../core/config.js';
import { findServer } from '../sessions/session-host.js';

export const pidFile = () => path.join(homeDir(), 'daemon.pid');

/** pid of the running background daemon, or null. */
export function daemonPid() {
  try {
    const pid = Number(fs.readFileSync(pidFile(), 'utf8').trim());
    if (!isAlive(pid)) return null;
    if (pid === process.pid) return pid;
    // after a reboot the pid may belong to an unrelated process – never treat (or kill) that as the daemon
    const cmd = processCommand(pid);
    if (cmd === null) return null;
    if (cmd !== undefined && !PROCESS_RE.test(cmd)) return null;
    return pid;
  } catch {
    return null;
  }
}

/** Claims the pid file for this process. Returns false if another daemon is alive. */
export function claimDaemon() {
  const cur = daemonPid();
  if (cur && cur !== process.pid) return false;
  fs.writeFileSync(pidFile(), String(process.pid));
  return true;
}

export function releaseDaemon() {
  try {
    if (Number(fs.readFileSync(pidFile(), 'utf8').trim()) === process.pid) fs.unlinkSync(pidFile());
  } catch {}
}

/**
 * Starts the background daemon if it isn't running. Returns its pid (or null if disabled).
 * execPath/env: the desktop app (Electron) passes a node binary, since its process.execPath is Electron.
 * force: the user asked for it ("Start in background" in the app, 035) – "autoDaemon": false does not stop it;
 * CCS_NO_AUTO_DAEMON (tests, manual checks) always does.
 */
export function ensureDaemon(binPath, { execPath = process.execPath, env = process.env, force = false } = {}) {
  if ((!force && globalConfig().autoDaemon === false) || envVar('NO_AUTO_DAEMON')) return null;
  const cur = daemonPid();
  if (cur) return cur;
  const log = fs.openSync(path.join(homeDir(), 'daemon.log'), 'a');
  const child = spawn(execPath, [binPath, 'daemon', '--background'], { detached: true, stdio: ['ignore', log, log], env });
  fs.closeSync(log);
  child.unref();
  return child.pid;
}

/**
 * the sessions on the Mac live in `domek serve` (the PTYs the app, `domek claude` and the phone share) – so one
 * is kept running whenever the daemon or the app runs. Started only when no serve hosts the shared sessions yet
 * (findServer: ~/.domek/serve.json + a live pid + its socket): a serve you run yourself is never doubled.
 * Always 127.0.0.1 with the saved token (no new port on the network: the phone gets there through `tailscale serve`
 * like before), port "servePort" (default 7788). Off with "autoServe": false or DOMEK_NO_AUTO_DAEMON.
 * Returns the pid of the running / started serve, or null.
 */
export function ensureServe(binPath, { execPath = process.execPath, env = process.env, find = findServer } = {}) {
  // "autoDaemon": false = no background processes at all – the serve neither
  if (!autoServe() || globalConfig().autoDaemon === false || envVar('NO_AUTO_DAEMON')) return null;
  const cur = find();
  if (cur) return cur.pid;
  const log = fs.openSync(path.join(homeDir(), 'serve.log'), 'a');
  const child = spawn(execPath, [binPath, 'serve', '--quiet', '--host', '127.0.0.1', '--port', String(servePort())], { detached: true, stdio: ['ignore', log, log], env });
  fs.closeSync(log);
  child.unref();
  try {
    fs.writeFileSync(autoServePidFile(), String(child.pid));
  } catch {}
  return child.pid;
}
export const autoServePidFile = () => path.join(homeDir(), 'serve-auto.pid');

/** Stops the serve started by ensureServe (an update: it runs the old code) – never a serve the user started, never us. */
export function stopAutoServe(find = findServer) {
  try {
    const pid = Number(fs.readFileSync(autoServePidFile(), 'utf8').trim());
    const cur = find();
    if (!pid || pid === process.pid || !cur || cur.pid !== pid) return false;
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

export function stopDaemon() {
  const pid = daemonPid();
  if (!pid) return false;
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}
