// `domek app` – finds and starts the desktop app (Electron in ../desktop), detached from the terminal.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { envVar, APP_NAME } from '../core/brand.js';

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

/** Folder name of the renamed Electron copy in the per-user folder (macOS), and its bundle identifier. */
export const MAC_BUNDLE_DIR = 'desktop-app';
export const MAC_BUNDLE_ID = 'sh.domek.desktop';
/** Bump when the copy's recipe (plist keys, icon, executable name) changes – existing copies are made anew. */
const MAC_BUNDLE_RECIPE = 1;

/** The stamp of the source Electron (plus the recipe and the icon): a different stamp = make the copy anew. */
export function macBundleStamp(srcApp, iconPath) {
  const st = (p) => {
    try {
      const s = fs.statSync(p);
      return `${s.size}:${Math.round(s.mtimeMs)}`;
    } catch {
      return null;
    }
  };
  let version = null;
  try {
    version = fs.readFileSync(path.join(srcApp, '..', 'version'), 'utf8').trim(); // node_modules/electron/dist/version
  } catch {}
  return { recipe: MAC_BUNDLE_RECIPE, name: APP_NAME, src: srcApp, version, plist: st(path.join(srcApp, 'Contents', 'Info.plist')), icon: iconPath ? st(iconPath) : null };
}

const sameStamp = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Default command runner for macBundle: spawnSync, true when the command exited 0. */
function runCmd(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'ignore', timeout: 120000 });
  return !r.error && r.status === 0;
}

/** Is a process running from the copy (its binary path in the command line)? Replacing a live bundle breaks it. */
function copyRunning(target) {
  const r = spawnSync('ps', ['-axo', 'command'], { encoding: 'utf8', timeout: 10000 });
  if (r.error || r.status !== 0) return false;
  return r.stdout.split('\n').some((l) => l.startsWith(target + '/'));
}

/**
 * macOS: the binary of a copy of Electron.app named after the app (<home>/desktop-app/domek.sh.app) – the menu bar,
 * Dock, Cmd+Tab and Activity Monitor take the name from the bundle's Info.plist, not from app.setName(). The copy
 * gets CFBundleName/CFBundleDisplayName, its own identifier and icon, the main executable renamed, a fresh ad-hoc
 * signature (a changed plist breaks Electron's; Apple Silicon would not start it), and is made again only when the
 * source Electron, the icon or the recipe changes. Anything going wrong → the original binary (start as before).
 * Not macOS, $DOMEK_ELECTRON_BIN set, or a binary outside an .app → the binary unchanged.
 * opts: { home, iconPath, env, platform, run(cmd, args) → bool, running(target) → bool } (tests inject them).
 */
export function macBundle(bin, opts = {}) {
  const { home, iconPath = null, env = process.env, platform = process.platform, run = runCmd, running = copyRunning } = opts;
  if (platform !== 'darwin' || !bin || !home || envVar('ELECTRON_BIN', env)) return bin;
  const m = /^(.*\.app)\/Contents\/MacOS\/([^/]+)$/.exec(bin);
  if (!m) return bin;
  const srcApp = m[1];
  const exe = APP_NAME;
  const dir = path.join(home, MAC_BUNDLE_DIR);
  const target = path.join(dir, `${APP_NAME}.app`);
  const targetBin = path.join(target, 'Contents', 'MacOS', exe);
  const stampFile = path.join(dir, 'stamp.json'); // beside the bundle: a file inside it would break the signature
  const stamp = macBundleStamp(srcApp, iconPath);
  let old = null;
  try {
    old = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  } catch {}
  if (old && sameStamp(old, stamp) && fs.existsSync(targetBin)) return targetBin;
  // an older copy still running (the app open while Electron was updated): use it as it is, renew it next time
  if (fs.existsSync(targetBin) && running(target)) return targetBin;
  const tmp = path.join(dir, `.${APP_NAME}.app.tmp-${process.pid}`);
  const plist = path.join(tmp, 'Contents', 'Info.plist');
  const set = (key, value) => run('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.rmSync(tmp, { recursive: true, force: true });
    // -c: an APFS clone (fast, almost no disk); plain copy where cloning is not possible. Symlinks stay relative.
    if (!run('/bin/cp', ['-Rc', srcApp, tmp]) && !run('/bin/cp', ['-R', srcApp, tmp])) throw new Error('copy failed');
    const oldExe = path.join(tmp, 'Contents', 'MacOS', m[2]);
    if (m[2] !== exe) fs.renameSync(oldExe, path.join(tmp, 'Contents', 'MacOS', exe));
    const ok =
      set('CFBundleName', APP_NAME) &&
      set('CFBundleDisplayName', APP_NAME) &&
      set('CFBundleIdentifier', MAC_BUNDLE_ID) &&
      set('CFBundleExecutable', exe) &&
      set('CFBundleIconFile', 'app.icns');
    if (!ok) throw new Error('plutil failed');
    // localized names would override CFBundleName in some languages
    for (const lp of fs.readdirSync(path.join(tmp, 'Contents', 'Resources'))) {
      if (lp.endsWith('.lproj')) fs.rmSync(path.join(tmp, 'Contents', 'Resources', lp, 'InfoPlist.strings'), { force: true });
    }
    const icon = path.join(tmp, 'Contents', 'Resources', 'app.icns');
    if (iconPath && fs.existsSync(iconPath)) fs.copyFileSync(iconPath, icon);
    else fs.copyFileSync(path.join(tmp, 'Contents', 'Resources', 'electron.icns'), icon);
    run('/usr/bin/xattr', ['-cr', tmp]); // quarantine/Finder info would fail the signature
    if (!run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', tmp])) throw new Error('codesign failed');
    if (!run('/usr/bin/codesign', ['--verify', '--deep', '--strict', tmp])) throw new Error('signature does not verify');
    fs.rmSync(stampFile, { force: true });
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(tmp, target);
    fs.writeFileSync(stampFile, JSON.stringify(stamp) + '\n');
    try {
      const now = new Date();
      fs.utimesSync(target, now, now); // Finder/LaunchServices pick up the new name and icon
    } catch {}
    return targetBin;
  } catch {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
    return bin;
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
