// The optional node-pty of the built-in terminal (src/sessions/terminal.js) and its settings: where the module is found,
// why it is not available, and the idle / expiry limits of sessions. Kept apart so terminal.js holds the sessions only.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { globalConfig, updateGlobalConfig } from '../core/registry.js';
import { SESSION_EXPIRE_DEFAULT } from '../core/config.js';
import { envVar } from '../core/brand.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// where the optional modules may live: the CLI install (optionalDependencies) or the desktop app folder
const SEARCH = [path.join(ROOT, 'package.json'), path.join(ROOT, 'desktop', 'package.json')];

/** Directory of an installed package (e.g. "@xterm/xterm"), searched in the CLI and the desktop node_modules. */
export function packageDir(name) {
  for (const base of SEARCH) {
    const dir = path.join(path.dirname(base), 'node_modules', name);
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return null;
}

let ptyCache;
let ptyError = null;

/** node-pty or null (DOMEK_NO_PTY=1 forces null – tests of the "no terminal" path). */
export function loadPty() {
  if (ptyCache !== undefined) return ptyCache;
  ptyCache = null;
  if (envVar('NO_PTY')) {
    ptyError = 'the terminal is turned off (DOMEK_NO_PTY)';
    return null;
  }
  for (const base of SEARCH) {
    try {
      const req = createRequire(base);
      const mod = req('node-pty');
      fixSpawnHelper(path.dirname(req.resolve('node-pty/package.json')));
      ptyCache = mod;
      return mod;
    } catch (e) {
      ptyError = e.code === 'MODULE_NOT_FOUND' ? null : e.message;
    }
  }
  ptyError ||= 'node-pty is not installed on this machine – run npm install in the domek folder (it is an optional dependency) to enable the terminal';
  return null;
}

export const ptyUnavailableReason = () => (loadPty() ? null : ptyError);

/** npm may unpack node-pty's spawn-helper without the executable bit – every spawn then fails with "posix_spawnp failed". */
function fixSpawnHelper(dir) {
  const pre = path.join(dir, 'prebuilds');
  let entries = [];
  try {
    entries = fs.readdirSync(pre);
  } catch {
    return;
  }
  for (const e of entries) {
    const helper = path.join(pre, e, 'spawn-helper');
    try {
      const st = fs.statSync(helper);
      if (!(st.mode & 0o111)) fs.chmodSync(helper, 0o755);
    } catch {}
  }
}

// ---------- idle timeout ----------

/** sessions never stop on their own by default – only a person ends them. */
export const IDLE_DEFAULT_MINUTES = 0;
/** Until its first output a process is not idle: it is closed only after max(limit, this). */
export const START_GRACE_MS = 60_000;
/** terminalIdleMinutes from the global config: a number 1–1440, 0 = never; anything else → the default (071: 0 = never). */
export function idleMinutes(v) {
  if (v === undefined || v === null || v === '') return IDLE_DEFAULT_MINUTES;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) return IDLE_DEFAULT_MINUTES;
  if (n === 0) return 0;
  return n >= 1 && n <= 1440 ? n : IDLE_DEFAULT_MINUTES;
}
/**
 * Settings → Sessions: minutes without activity before a session sleeps (terminalIdleMinutes) and days asleep
 * before it ends for real (sessionExpireDays) – both in ~/.domek/config.json, 0 = never.
 */
export function sessionSettings() {
  let cfg = {};
  try {
    cfg = globalConfig();
  } catch {}
  const days = Number(cfg.sessionExpireDays);
  return { idleMinutes: idleMinutes(cfg.terminalIdleMinutes), expireDays: days === 0 ? 0 : Number.isInteger(days) && days >= 1 && days <= 365 ? days : SESSION_EXPIRE_DEFAULT, defaults: { idleMinutes: IDLE_DEFAULT_MINUTES, expireDays: SESSION_EXPIRE_DEFAULT } };
}
export function setSessionSettings(v) {
  const o = v && typeof v === 'object' ? v : {};
  const whole = (x, max) => (x === '' || x == null ? undefined : Number.isInteger(Number(x)) && Number(x) >= 0 && Number(x) <= max ? Number(x) : NaN);
  const m = whole(o.idleMinutes, 1440);
  const d = whole(o.expireDays, 365);
  if (Number.isNaN(m)) return { ok: false, error: 'minutes: a whole number from 0 to 1440' };
  if (Number.isNaN(d)) return { ok: false, error: 'days: a whole number from 0 to 365' };
  try {
    updateGlobalConfig((cfg) => {
      if (m !== undefined) cfg.terminalIdleMinutes = m;
      if (d !== undefined) cfg.sessionExpireDays = d;
      cfg.autoEndOff ||= '071'; // a value set here is the user's own – never turned off again
      return cfg;
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: true, ...sessionSettings() };
}
/** The idle limit in ms (0 = never). DOMEK_TERMINAL_IDLE_MS overrides it (tests). */
export function terminalIdleMs() {
  const env = envVar('TERMINAL_IDLE_MS');
  if (env != null && env !== '' && Number.isFinite(Number(env)) && Number(env) >= 0) return Number(env);
  let cfg = {};
  try {
    cfg = globalConfig() || {};
  } catch {}
  return idleMinutes(cfg.terminalIdleMinutes) * 60_000;
}
