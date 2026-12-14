// install.sh (110): the look without a terminal, the desktop app by default / DOMEK_DESKTOP=0, the macOS launcher and
// its removal. Offline: npm installs a tiny stand-in package (a .tgz), HOME is a temp folder, nothing is opened.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-install-'));
const isMac = process.platform === 'darwin';
const ANSI = /\u001b\[/;

// a dependency-free stand-in package with a desktop/ folder; its domek.js records how it was called
const pkg = path.join(tmp, 'fakepkg');
for (const d of ['bin', 'desktop/build']) fs.mkdirSync(path.join(pkg, d), { recursive: true });
fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'domek.sh', version: '9.9.9', type: 'module', bin: { domek: 'bin/domek.js' } }));
fs.writeFileSync(path.join(pkg, 'bin', 'domek.js'), "#!/usr/bin/env node\nimport fs from 'node:fs';\nif (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, process.argv.slice(2).join(' ') + '\\n');\nconsole.log('9.9.9');\n", { mode: 0o755 });
// postinstall leaves a marker: npm install --no-save (198) writes no package-lock.json to show it ran
fs.writeFileSync(path.join(pkg, 'desktop', 'package.json'), JSON.stringify({ name: 'domek-desktop', version: '9.9.9', private: true, scripts: { postinstall: "node -e \"require('fs').writeFileSync('installed.txt', '')\"" } }));
fs.writeFileSync(path.join(pkg, 'desktop', 'build', 'icon.icns'), 'icns');
const pk = spawnSync('npm', ['pack', '--pack-destination', tmp, '--loglevel=error'], { cwd: pkg, encoding: 'utf8' });
const tgz = pk.status === 0 ? path.join(tmp, pk.stdout.trim().split('\n').pop()) : null;
// install.sh copied out of the checkout (next to package.json it would install the checkout itself)
const inst = path.join(tmp, 'inst', 'install.sh');
fs.mkdirSync(path.dirname(inst));
fs.copyFileSync(path.join(root, 'install.sh'), inst);

function setup(name, extra = {}) {
  const h = path.join(tmp, name);
  fs.mkdirSync(h);
  const env = {
    PATH: process.env.PATH,
    HOME: h,
    npm_config_cache: path.join(tmp, '.npm'),
    DOMEK_HOME: path.join(h, '.domek'),
    DOMEK_BIN_DIR: path.join(h, 'bin'),
    DOMEK_SKILLS_DIR: path.join(h, 'skills'),
    DOMEK_LAUNCH_AGENTS_DIR: path.join(h, 'LaunchAgents'),
    DOMEK_SYSTEMD_DIR: path.join(h, 'systemd'),
    DOMEK_APPS_DIR: path.join(h, 'Applications'),
    DOMEK_NO_CLAUDE: '1',
    DOMEK_NO_SKILL: '1',
    DOMEK_NO_LAUNCHCTL: '1',
    DOMEK_NO_SYSTEMCTL: '1',
    DOMEK_NPM_SPEC: tgz,
    STUB_LOG: path.join(h, 'stub.log'),
    ...extra,
  };
  const app = path.join(h, '.domek', 'npm', 'lib', 'node_modules', 'domek.sh');
  return { h, env, app, launcher: path.join(h, 'Applications', 'domek.app') };
}
const run = (env, args = []) => spawnSync('bash', [inst, ...args], { env, encoding: 'utf8' });

test('install.sh is valid bash and documents the new options', () => {
  assert.equal(pk.status, 0, pk.stderr);
  assert.equal(spawnSync('bash', ['-n', inst]).status, 0);
  if (fs.existsSync('/bin/bash')) assert.equal(spawnSync('/bin/bash', ['-n', inst]).status, 0, 'bash 3.2 (macOS) parses it');
  const text = fs.readFileSync(inst, 'utf8');
  for (const o of ['DOMEK_DESKTOP=0', '--no-app', 'DOMEK_NO_OPEN=1', '--verbose', 'DOMEK_APPS_DIR', 'NO_COLOR']) assert.ok(text.includes(o), o);
});

test('install.sh without a terminal: plain lines (no ANSI), numbered steps, desktop app by default on a Mac, the launcher, nothing opened; --uninstall removes the launcher', () => {
  const s = setup('plain');
  const r = run(s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, ANSI, 'no escape codes when the output is not a terminal');
  assert.match(r.stdout, /\[1\/\d\] Node\.js/);
  assert.match(r.stdout, /domek\.sh 9\.9\.9 \(npm\)/);
  assert.match(r.stdout, /domek\.sh is ready\./);
  assert.doesNotMatch(r.stdout, /Opening domek\.sh/);
  const calls = fs.existsSync(s.env.STUB_LOG) ? fs.readFileSync(s.env.STUB_LOG, 'utf8') : '';
  assert.doesNotMatch(calls, /^app/m, 'the app is not opened without a terminal');
  assert.ok(fs.existsSync(path.join(s.env.DOMEK_HOME, 'install.log')), 'the details are in the log');
  if (isMac) {
    assert.match(r.stdout, /Desktop app installed/);
    assert.ok(fs.existsSync(path.join(s.app, 'desktop', 'installed.txt')), 'npm install ran in desktop/');
    assert.equal(fs.existsSync(path.join(s.app, 'desktop', 'package-lock.json')), false, 'npm install --no-save: no lockfile written');
    const plist = fs.readFileSync(path.join(s.launcher, 'Contents', 'Info.plist'), 'utf8');
    assert.match(plist, /sh\.domek\.launcher/);
    if (fs.existsSync('/usr/bin/plutil')) assert.equal(spawnSync('/usr/bin/plutil', ['-lint', path.join(s.launcher, 'Contents', 'Info.plist')]).status, 0);
    assert.ok(fs.existsSync(path.join(s.launcher, 'Contents', 'Resources', 'icon.icns')));
    // the launcher runs `domek app` with absolute paths
    const exe = path.join(s.launcher, 'Contents', 'MacOS', 'domek-launcher');
    const l = spawnSync(exe, [], { env: { HOME: s.h, PATH: '/usr/bin:/bin', STUB_LOG: s.env.STUB_LOG }, encoding: 'utf8' });
    assert.equal(l.status, 0, l.stderr);
    assert.match(fs.readFileSync(s.env.STUB_LOG, 'utf8'), /^app$/m);
  }
  const u = run(s.env, ['--uninstall']);
  assert.equal(u.status, 0, u.stderr);
  assert.doesNotMatch(u.stdout, ANSI);
  assert.equal(fs.existsSync(s.launcher), false, 'launcher removed');
  assert.equal(fs.existsSync(path.join(s.h, 'bin', 'domek')), false);
});

test('install.sh DOMEK_DESKTOP=0 (and --no-app) skips Electron and the launcher; NO_COLOR', () => {
  for (const [name, extra, args] of [
    ['nodesk', { DOMEK_DESKTOP: '0' }, []],
    ['noapp', { NO_COLOR: '1' }, ['--no-app']],
  ]) {
    const s = setup(name, extra);
    const r = run(s.env, args);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /Desktop app/);
    assert.doesNotMatch(r.stdout + r.stderr, ANSI);
    assert.equal(fs.existsSync(path.join(s.app, 'desktop', 'installed.txt')), false, 'no npm install in desktop/');
    assert.equal(fs.existsSync(s.launcher), false);
    assert.match(r.stdout, /domek serve/, 'without the app: the browser UI');
  }
});

test('install.sh --uninstall leaves a "domek.app" it did not make', () => {
  const s = setup('foreign');
  fs.mkdirSync(path.join(s.launcher, 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(s.launcher, 'Contents', 'Info.plist'), '<plist><string>com.example.other</string></plist>');
  const u = run(s.env, ['--uninstall']);
  assert.equal(u.status, 0, u.stderr);
  assert.ok(fs.existsSync(s.launcher));
});

test('install.sh --server: no desktop app, the link with the token, nothing opened', () => {
  const s = setup('server');
  const r = run(s.env, ['--server']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /Desktop app/);
  assert.match(r.stdout, /Web server not started/); // no systemd in tests
  // stdout is not a terminal (cloud-init, CI): the link without the token, and how to get it
  assert.match(r.stdout, /http:\/\/127\.0\.0\.1:7788\/\?token=…/);
  assert.match(r.stdout, /serve --show-token/);
  assert.doesNotMatch(r.stdout, /\?token=9\.9\.9/, 'the master token never goes into a log');
  assert.doesNotMatch(fs.existsSync(s.env.STUB_LOG) ? fs.readFileSync(s.env.STUB_LOG, 'utf8') : '', /^app/m);
});

test('install.sh --server: the token link is printed only behind a terminal check', () => {
  const text = fs.readFileSync(inst, 'utf8');
  assert.match(text, /if \[ -t 1 \] && \[ -n "\$TOKEN" \]; then\n\s+say "  \$\{B\}Open\$\{N\}   http:\/\/127\.0\.0\.1:\$PORT\/\?token=\$TOKEN"/);
});

test('install.sh: the data folder is created 0700, the env file empty and 0600; an existing env keeps its content', () => {
  let s = setup('perms');
  let r = run(s.env, ['--server']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const data = s.env.DOMEK_HOME;
  assert.equal(fs.statSync(data).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(data, 'env')).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(data, 'env'), 'utf8'), '');
  // a second install over an existing, too open env file: the keys stay, the mode is tightened
  s = setup('perms-existing');
  fs.mkdirSync(s.env.DOMEK_HOME, { recursive: true });
  fs.writeFileSync(path.join(s.env.DOMEK_HOME, 'env'), 'ANTHROPIC_API_KEY=sk-ant-test\n', { mode: 0o644 });
  fs.chmodSync(path.join(s.env.DOMEK_HOME, 'env'), 0o644);
  r = run(s.env, ['--server']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(path.join(s.env.DOMEK_HOME, 'env'), 'utf8'), 'ANTHROPIC_API_KEY=sk-ant-test\n');
  assert.equal(fs.statSync(path.join(s.env.DOMEK_HOME, 'env')).mode & 0o777, 0o600);
});

test('install.sh: a failing step says which one, why and where the log is (exit 1)', () => {
  const s = setup('fail', { DOMEK_INSTALL_METHOD: 'npm', DOMEK_NPM_SPEC: path.join(tmp, 'missing.tgz') });
  const r = run(s.env);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /✗ \[3\/\d\] Downloading domek\.sh/);
  assert.match(r.stderr, /npm install -g .*missing\.tgz failed/);
  assert.match(r.stderr, /Full log: .*install\.log/);
  assert.doesNotMatch(r.stdout + r.stderr, ANSI);
});

test('install.sh over a Zeno Blue install (142): ~/.zenoblue → ~/.domek + symlink, domek/zb linked, old launcher replaced; --uninstall removes old names too', () => {
  const s = setup('upgrade');
  delete s.env.DOMEK_HOME; // the default ~/.domek, so the move happens (HOME is the temp folder)
  const old = path.join(s.h, '.zenoblue');
  fs.mkdirSync(path.join(old, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(old, 'projects.json'), '[]');
  fs.symlinkSync('.zenoblue', path.join(s.h, '.zenobot')); // the Zeno Bot name already pointed at it
  const oldLauncher = path.join(s.h, 'Applications', 'Zeno Blue.app');
  fs.mkdirSync(path.join(oldLauncher, 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(oldLauncher, 'Contents', 'Info.plist'), '<plist><string>com.zenoblue.launcher</string></plist>');
  fs.mkdirSync(path.join(s.env.DOMEK_SKILLS_DIR, 'zenoblue'), { recursive: true });
  const r = run(s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const home = path.join(s.h, '.domek');
  assert.ok(fs.statSync(home).isDirectory() && !fs.lstatSync(home).isSymbolicLink());
  assert.ok(fs.existsSync(path.join(home, 'projects.json')), 'data moved');
  assert.equal(fs.readlinkSync(old), '.domek');
  assert.equal(fs.readlinkSync(path.join(s.h, '.zenobot')), '.domek');
  assert.match(r.stdout, /data moved from .*\.zenoblue to .*\.domek/);
  for (const c of ['domek', 'zb']) assert.equal(fs.realpathSync(path.join(s.h, 'bin', c)), fs.realpathSync(path.join(home, 'npm', 'lib', 'node_modules', 'domek.sh', 'bin', 'domek.js')), c);
  if (isMac) {
    assert.equal(fs.existsSync(oldLauncher), false, 'Zeno Blue.app replaced');
    assert.ok(fs.existsSync(path.join(s.h, 'Applications', 'domek.app')));
  }
  const u = run(s.env, ['--uninstall']);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(fs.existsSync(path.join(s.env.DOMEK_SKILLS_DIR, 'zenoblue')), false, 'old skill removed');
  for (const c of ['domek', 'zb', 'zenoblue']) assert.equal(fs.existsSync(path.join(s.h, 'bin', c)), false, c);
  assert.ok(fs.existsSync(path.join(home, 'projects.json')), 'data kept');
});

test('install.sh --uninstall removes the old Zeno Blue launcher, launchd agent and systemd unit', () => {
  const s = setup('olduninst');
  const oldLauncher = path.join(s.h, 'Applications', 'Zeno Blue.app');
  fs.mkdirSync(path.join(oldLauncher, 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(oldLauncher, 'Contents', 'Info.plist'), '<plist><string>com.zenoblue.launcher</string></plist>');
  fs.mkdirSync(s.env.DOMEK_LAUNCH_AGENTS_DIR, { recursive: true });
  fs.mkdirSync(s.env.DOMEK_SYSTEMD_DIR, { recursive: true });
  for (const f of ['com.zenoblue.daemon.plist', 'sh.domek.daemon.plist']) fs.writeFileSync(path.join(s.env.DOMEK_LAUNCH_AGENTS_DIR, f), '<plist/>');
  for (const f of ['zenoblue.service', 'domek.service']) fs.writeFileSync(path.join(s.env.DOMEK_SYSTEMD_DIR, f), '[Unit]');
  const u = run(s.env, ['--uninstall']);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(fs.existsSync(oldLauncher), false);
  assert.deepEqual(fs.readdirSync(s.env.DOMEK_LAUNCH_AGENTS_DIR), []);
  assert.deepEqual(fs.readdirSync(s.env.DOMEK_SYSTEMD_DIR), []);
});

test('install.sh --uninstall of a Zeno Blue install that was never moved (only ~/.zenoblue): its app, Node.js and pid go', () => {
  const s = setup('oldhome');
  delete s.env.DOMEK_HOME;
  const old = path.join(s.h, '.zenoblue');
  for (const d of ['app/bin', 'node/bin', 'runs']) fs.mkdirSync(path.join(old, d), { recursive: true });
  fs.writeFileSync(path.join(old, 'projects.json'), '[]');
  const u = run(s.env, ['--uninstall']);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(fs.existsSync(path.join(old, 'app')), false, 'app removed');
  assert.equal(fs.existsSync(path.join(old, 'node')), false, 'downloaded node removed');
  assert.ok(fs.existsSync(path.join(old, 'projects.json')), 'data kept');
  assert.equal(fs.existsSync(path.join(s.h, '.domek')), false, 'nothing created');
});

test('install.sh: an unknown option is a clear error', () => {
  const r = run(setup('badarg').env, ['--nope']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown option: --nope/);
});

test('install.sh updates question: without a terminal not asked; with one (DOMEK_TTY_IN) Enter = auto, "n" = manual; DOMEK_UPDATES / --auto-updates set it; --server not asked', () => {
  const calls = (s) => (fs.existsSync(s.env.STUB_LOG) ? fs.readFileSync(s.env.STUB_LOG, 'utf8') : '');
  const desk = { DOMEK_DESKTOP: '0' };
  const ans = (name, text) => {
    const f = path.join(tmp, `${name}.ans`);
    fs.writeFileSync(f, text);
    return f;
  };
  // no terminal (curl | bash): no question, nothing saved – the app asks
  let s = setup('upd-notty', desk);
  let r = run(s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /\[Y\/n\]/);
  assert.doesNotMatch(calls(s), /update --mode (auto|manual)/);
  // a terminal: Enter → automatic, n → manual
  s = setup('upd-enter', { ...desk, DOMEK_TTY_IN: ans('enter', '\n') });
  r = run(s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Updates – install new versions automatically/);
  assert.match(calls(s), /^update --mode auto$/m);
  s = setup('upd-no', { ...desk, DOMEK_TTY_IN: ans('no', 'n\n') });
  r = run(s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(calls(s), /^update --mode manual$/m);
  // set without asking
  s = setup('upd-env', { ...desk, DOMEK_UPDATES: 'manual', DOMEK_TTY_IN: ans('never', 'y\n') });
  r = run(s.env);
  assert.doesNotMatch(r.stdout, /\[Y\/n\]/);
  assert.match(calls(s), /^update --mode manual$/m);
  s = setup('upd-flag', desk);
  r = run(s.env, ['--auto-updates']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(calls(s), /^update --mode auto$/m);
  // --server: never asked (a service – nobody at this terminal later)
  s = setup('upd-server', { ...desk, DOMEK_TTY_IN: ans('srv', '\n') });
  r = run(s.env, ['--server']);
  assert.doesNotMatch(r.stdout, /\[Y\/n\]/);
});
