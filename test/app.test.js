// `domek app`: finding the desktop app, missing dependencies, no display, detached/foreground start.
// A fake Electron (CCS_ELECTRON_BIN) and a fake desktop/ folder (CCS_DESKTOP_DIR) – never the real Electron or claude.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hasDisplay, electronBin, desktopDir, npmEnv, electronEnv, macBundle, MAC_BUNDLE_ID } from '../src/server/app.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'bin', 'domek.js');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-app-')));
const desk = path.join(tmp, 'desktop');
fs.mkdirSync(desk);
fs.writeFileSync(path.join(desk, 'package.json'), JSON.stringify({ name: 'cc-scheduler-desktop', main: 'main.js' }));
const out = path.join(tmp, 'electron.json');
const fakeElectron = path.join(tmp, 'fake-electron.mjs');
fs.writeFileSync(
  fakeElectron,
  `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), runAsNode: process.env.ELECTRON_RUN_AS_NODE || null, stdinTTY: !!process.stdin.isTTY }));
console.log('fake electron up');
`,
);
fs.chmodSync(fakeElectron, 0o755);
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(fakeClaude, '#!/usr/bin/env node\n');
fs.chmodSync(fakeClaude, 0o755);
const home = path.join(tmp, 'home');
const baseEnv = {
  ...process.env,
  CCS_CLAUDE_BIN: fakeClaude,
  CCS_HOME: home,
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_NO_LAUNCHCTL: '1',
  CCS_DESKTOP_DIR: desk,
  ELECTRON_RUN_AS_NODE: '1', // must not leak into Electron
  DISPLAY: process.env.DISPLAY || ':0', // a headless Linux CI has no display; the fake Electron does not need one
};
delete baseEnv.CCS_ELECTRON_BIN;
const ccs = (args, extra = {}) => spawnSync(process.execPath, [bin, ...args], { cwd: tmp, env: { ...baseEnv, ...extra }, encoding: 'utf8', input: '' });

/** Waits (keeping the event loop alive) until the detached fake Electron wrote its file. */
function waitFor(file, ms = 30000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').endsWith('}')) {
        clearInterval(iv);
        resolve(JSON.parse(fs.readFileSync(file, 'utf8')));
      } else if (Date.now() - t0 > ms) {
        clearInterval(iv);
        reject(new Error(`${file} not written`));
      }
    }, 50);
  });
}

test('hasDisplay: macOS/Windows always, Linux only with DISPLAY or WAYLAND_DISPLAY', () => {
  assert.equal(hasDisplay({}, 'darwin'), true);
  assert.equal(hasDisplay({}, 'win32'), true);
  assert.equal(hasDisplay({}, 'linux'), false);
  assert.equal(hasDisplay({ DISPLAY: ':0' }, 'linux'), true);
  assert.equal(hasDisplay({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), true);
});

test('electronBin: CCS_ELECTRON_BIN wins; no node_modules → null; resolves electron inside desktop/', () => {
  assert.equal(electronBin(desk, { CCS_ELECTRON_BIN: '/x/electron' }), '/x/electron');
  assert.equal(electronBin(desk, {}), null);
  // a minimal electron package like the real one: index.js exports the binary's path
  const d2 = path.join(tmp, 'desktop2');
  const pkg = path.join(d2, 'node_modules', 'electron');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(d2, 'package.json'), '{}');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'electron', main: 'index.js' }));
  const fakeBin = path.join(pkg, 'Electron');
  fs.writeFileSync(path.join(pkg, 'index.js'), `module.exports = ${JSON.stringify(fakeBin)};`);
  assert.equal(electronBin(d2, {}), null, 'binary not downloaded yet');
  fs.writeFileSync(fakeBin, '');
  assert.equal(electronBin(d2, {}), fakeBin);
});

test('macBundle: renamed Electron copy on macOS, made once, renewed on change, fallback on errors', () => {
  // a fake Electron.app; cp/plutil/codesign through an injected runner (no real tools, works on Linux CI too)
  const dist = path.join(tmp, 'mb', 'dist');
  const src = path.join(dist, 'Electron.app');
  fs.mkdirSync(path.join(src, 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(src, 'Contents', 'Resources', 'en.lproj'), { recursive: true });
  fs.writeFileSync(path.join(src, 'Contents', 'MacOS', 'Electron'), 'bin');
  fs.writeFileSync(path.join(src, 'Contents', 'Info.plist'), '<plist/>');
  fs.writeFileSync(path.join(src, 'Contents', 'Resources', 'electron.icns'), 'eicon');
  fs.writeFileSync(path.join(src, 'Contents', 'Resources', 'en.lproj', 'InfoPlist.strings'), 'CFBundleName = "Electron";');
  fs.writeFileSync(path.join(dist, 'version'), '45.5.0');
  const icon = path.join(tmp, 'mb', 'icon.icns');
  fs.writeFileSync(icon, 'ours');
  const srcBin = path.join(src, 'Contents', 'MacOS', 'Electron');
  const home2 = path.join(tmp, 'mb', 'home');
  let calls = [];
  let failOn = null;
  const run = (cmd, args) => {
    calls.push([path.basename(cmd), ...args]);
    if (failOn && cmd.endsWith(failOn)) return false;
    if (cmd === '/bin/cp') fs.cpSync(args[1], args[2], { recursive: true });
    return true;
  };
  const opts = { home: home2, iconPath: icon, env: {}, platform: 'darwin', run, running: () => false };
  const target = path.join(home2, 'desktop-app', 'domek.sh.app');
  const want = path.join(target, 'Contents', 'MacOS', 'domek.sh');

  // not macOS / $DOMEK_ELECTRON_BIN / not inside an .app → unchanged, nothing run
  assert.equal(macBundle(srcBin, { ...opts, platform: 'linux' }), srcBin);
  assert.equal(macBundle(srcBin, { ...opts, env: { DOMEK_ELECTRON_BIN: srcBin } }), srcBin);
  assert.equal(macBundle('/usr/bin/electron', opts), '/usr/bin/electron');
  assert.equal(calls.length, 0);

  // first start: the copy
  assert.equal(macBundle(srcBin, opts), want);
  assert.ok(fs.existsSync(want), 'executable renamed');
  assert.ok(!fs.existsSync(path.join(target, 'Contents', 'MacOS', 'Electron')));
  assert.equal(fs.readFileSync(path.join(target, 'Contents', 'Resources', 'app.icns'), 'utf8'), 'ours');
  assert.ok(!fs.existsSync(path.join(target, 'Contents', 'Resources', 'en.lproj', 'InfoPlist.strings')), 'localized name removed');
  const plistSets = calls.filter((c) => c[0] === 'plutil').map((c) => `${c[2]}=${c[4]}`);
  assert.deepEqual(plistSets, ['CFBundleName=domek.sh', 'CFBundleDisplayName=domek.sh', `CFBundleIdentifier=${MAC_BUNDLE_ID}`, 'CFBundleExecutable=domek.sh', 'CFBundleIconFile=app.icns']);
  assert.ok(calls.some((c) => c[0] === 'codesign' && c.includes('--force') && c.includes('-')), 'ad-hoc signature');
  assert.ok(fs.existsSync(path.join(home2, 'desktop-app', 'stamp.json')), 'stamp beside the bundle');
  assert.deepEqual(fs.readdirSync(path.join(home2, 'desktop-app')).sort(), ['domek.sh.app', 'stamp.json'], 'no temp folder left');

  // second start: nothing copied
  calls = [];
  assert.equal(macBundle(srcBin, opts), want);
  assert.equal(calls.length, 0);

  // Electron updated → made anew, unless the old copy is running (then used as it is)
  fs.writeFileSync(path.join(dist, 'version'), '46.0.0');
  assert.equal(macBundle(srcBin, { ...opts, running: () => true }), want);
  assert.equal(calls.length, 0);
  assert.equal(macBundle(srcBin, opts), want);
  assert.ok(calls.some((c) => c[0] === 'cp'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(home2, 'desktop-app', 'stamp.json'), 'utf8')).version, '46.0.0');

  // a new icon → made anew
  calls = [];
  fs.writeFileSync(icon, 'ours, new and longer');
  assert.equal(macBundle(srcBin, opts), want);
  assert.ok(calls.some((c) => c[0] === 'cp'));

  // codesign fails → the original Electron, temp folder removed, old copy and stamp untouched
  fs.writeFileSync(path.join(dist, 'version'), '47.0.0');
  failOn = 'codesign';
  assert.equal(macBundle(srcBin, opts), srcBin);
  assert.deepEqual(fs.readdirSync(path.join(home2, 'desktop-app')).sort(), ['domek.sh.app', 'stamp.json']);
  // copy fails → the original Electron
  fs.rmSync(path.join(home2, 'desktop-app'), { recursive: true, force: true });
  failOn = 'cp';
  assert.equal(macBundle(srcBin, opts), srcBin);
  assert.ok(!fs.existsSync(target));
});

test('desktopDir / npmEnv / electronEnv', () => {
  const prev = process.env.CCS_DESKTOP_DIR;
  delete process.env.CCS_DESKTOP_DIR;
  assert.equal(desktopDir('/opt/app'), path.resolve('/opt/app/desktop'));
  if (prev !== undefined) process.env.CCS_DESKTOP_DIR = prev;
  assert.equal(npmEnv('/home/u/.domek/node/bin/node', { PATH: '/usr/bin' }).PATH, `/home/u/.domek/node/bin${path.delimiter}/usr/bin`);
  assert.equal(electronEnv({ ELECTRON_RUN_AS_NODE: '1', A: 'b' }).ELECTRON_RUN_AS_NODE, undefined);
});

test('zenobot app without dependencies and without a terminal: install command, exit code ≠ 0, nothing started', () => {
  const r = ccs(['app']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not installed/);
  assert.match(r.stderr, /domek app --yes/);
  assert.match(r.stderr, /npm install/);
});

test('zenobot app: no desktop/ folder → hint to update, exit code ≠ 0', () => {
  const r = ccs(['app'], { CCS_DESKTOP_DIR: path.join(tmp, 'nope'), CCS_ELECTRON_BIN: fakeElectron });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no desktop app/);
});

test('zenobot app on Linux without a display → points to zenobot serve', { skip: process.platform !== 'linux' }, () => {
  const env = { CCS_ELECTRON_BIN: fakeElectron, DISPLAY: '', WAYLAND_DISPLAY: '' };
  const r = ccs(['app'], env);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /zenoblue serve/);
});

test('zenobot app --foreground: runs Electron with the desktop folder, waits, passes the exit code', () => {
  fs.rmSync(out, { force: true });
  const r = ccs(['app', '--foreground'], { CCS_ELECTRON_BIN: fakeElectron });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /fake electron up/);
  const got = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(got.argv, [desk]);
  assert.equal(got.runAsNode, null);
});

test('zenobot app: starts Electron detached, returns at once, output goes to app.log', async () => {
  fs.rmSync(out, { force: true });
  const r = ccs(['app'], { CCS_ELECTRON_BIN: fakeElectron });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /domek\.sh app started/);
  const got = await waitFor(out);
  assert.deepEqual(got.argv, [desk]);
  assert.equal(got.runAsNode, null);
  const log = path.join(home, 'app.log');
  await waitFor2(() => fs.existsSync(log) && /fake electron up/.test(fs.readFileSync(log, 'utf8')));
});

test('zenobot app: Electron binary that cannot start → error, exit code ≠ 0', () => {
  const r = ccs(['app'], { CCS_ELECTRON_BIN: path.join(tmp, 'missing-electron') });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /could not start/);
});

function waitFor2(cond, ms = 30000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (cond()) {
        clearInterval(iv);
        resolve();
      } else if (Date.now() - t0 > ms) {
        clearInterval(iv);
        reject(new Error('timed out'));
      }
    }, 50);
  });
}

test('zenobot --help lists zenobot app', () => {
  assert.match(ccs(['--help']).stdout, /domek app/);
});
