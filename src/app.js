// `domek app` – finds and starts the desktop app (Electron in ../desktop), detached from the terminal.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { envVar } from './brand.js';

/** The desktop/ folder next to the installed code (DOMEK_DESKTOP_DIR overrides it – tests). */
export function desktopDir(appDir) {
  return path.resolve(envVar('DESKTOP_DIR') || path.join(appDir, 'desktop'));
}

/** Linux/BSD without X11/Wayland has no screen for a window (macOS and Windows always have one). */
export function hasDisplay(env = process.env, platform = process.platform) {
  if (platform === 'darwin' || platform === 'win32') return true;
  return !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * The Electron binary to run: $DOMEK_ELECTRON_BIN, else what `require('electron')` resolves to inside desktop/
 * (the real binary, not node_modules/.bin/electron – that script needs `node` in PATH, which a bundled Node is not).
 * null = the desktop dependencies are not installed.
 */
export function electronBin(dir, env = process.env) {
  const fromEnv = envVar('ELECTRON_BIN', env); // old name still works
  if (fromEnv) return fromEnv;
  try {
    const bin = createRequire(path.join(dir, 'package.json'))('electron');
    return typeof bin === 'string' && fs.existsSync(bin) ? bin : null;
  } catch {
    // no node_modules/electron, or no binary and the lazy download inside require('electron') failed
    // (desktop/scripts/postinstall.cjs downloads it during npm install, so this is the exception)
    return null;
  }
}

/** Environment for npm: the node running domek first in PATH (install.sh may have downloaded one that is not in PATH). */
export function npmEnv(execPath = process.execPath, env = process.env) {
  return { ...env, PATH: `${path.dirname(execPath)}${path.delimiter}${env.PATH || ''}` };
}

/** Environment for Electron: never in node mode (a parent Electron/daemon may have set it). */
export function electronEnv(env = process.env) {
  const e = { ...env };
  delete e.ELECTRON_RUN_AS_NODE;
  return e;
}
