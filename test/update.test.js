// New-version check: semver, 24 h cache, turning it off, dismiss, errors = silence, domek update --check.
// Never the real network: CCS_UPDATE_URL points at a local file or a local HTTP server.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-update-')));
const home = path.join(tmp, 'home');
// the tests switch the old CCS_* names; a ZENOBLUE_* value (CI, a dev shell) would win over them in envVar()
for (const k of ['HOME', 'NO_DISCOVERY', 'NO_UPDATE_CHECK', 'NO_AUTO_DAEMON', 'UPDATE_URL']) delete process.env[`ZENOBLUE_${k}`];
process.env.CCS_HOME = home;
process.env.CCS_NO_DISCOVERY = '1';
delete process.env.CCS_NO_UPDATE_CHECK;
delete process.env.CCS_REPO;
const { compareVersions, checkForUpdate, dismissUpdate, updateUrl, updateCheckEnabled, currentVersion } = await import('../src/server/update.js');

const remote = path.join(tmp, 'remote.json');
const setRemote = (version) => fs.writeFileSync(remote, JSON.stringify({ name: 'cc-scheduler', version }));
const cacheFile = path.join(home, 'update-check.json');
const reset = () => {
  fs.rmSync(cacheFile, { force: true });
  fs.rmSync(path.join(home, 'config.json'), { force: true });
  process.env.CCS_UPDATE_URL = remote;
  delete process.env.CCS_NO_UPDATE_CHECK;
};
const app = path.join(tmp, 'app');
fs.mkdirSync(app);
fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'cc-scheduler', version: '0.2.0' }));

test('compareVersions: numeric parts, pre-releases, v prefix', () => {
  assert.equal(compareVersions('0.2.0', '0.1.0'), 1);
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.10'), -1);
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-beta'), -1);
  assert.equal(compareVersions('2.0.0', '10.0.0'), -1);
  assert.equal(compareVersions('junk', '1.0.0'), 0);
});

test('check: newer version → available; the result is cached for 24 h (second check without the source)', async () => {
  reset();
  setRemote('0.3.0');
  const now = Date.now();
  assert.deepEqual(await checkForUpdate({ dir: app, now }), { current: '0.2.0', latest: '0.3.0', available: true, dismissed: false });
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cache.latest, '0.3.0');
  assert.equal(cache.checkedAt, now);
  fs.rmSync(remote); // no source – the cache answers
  assert.equal((await checkForUpdate({ dir: app, now: now + 23 * 3600e3 }))?.latest, '0.3.0');
  // after 24 h it asks again – the source is gone → silence (null), not a throw
  assert.equal(await checkForUpdate({ dir: app, now: now + 25 * 3600e3 }), null);
  setRemote('0.4.0');
  assert.equal((await checkForUpdate({ dir: app, now: now + 25 * 3600e3 }))?.latest, '0.4.0');
  // force skips the cache
  setRemote('0.5.0');
  assert.equal((await checkForUpdate({ dir: app, force: true }))?.latest, '0.5.0');
});

test('check: same or older version → not available; file:// URLs work', async () => {
  reset();
  setRemote('0.2.0');
  process.env.CCS_UPDATE_URL = pathToFileURL(remote).href;
  assert.deepEqual(await checkForUpdate({ dir: app }), { current: '0.2.0', latest: '0.2.0', available: false, dismissed: false });
  setRemote('0.1.5');
  assert.equal((await checkForUpdate({ dir: app, force: true }))?.available, false);
});

test('off: updateCheck false in config.json, CCS_NO_UPDATE_CHECK=1, and a test env without CCS_UPDATE_URL', async () => {
  reset();
  setRemote('9.9.9');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ updateCheck: false }));
  assert.equal(await checkForUpdate({ dir: app }), null);
  assert.equal(fs.existsSync(cacheFile), false);
  assert.equal((await checkForUpdate({ dir: app, force: true }))?.latest, '9.9.9'); // domek update --check still answers
  reset();
  process.env.CCS_NO_UPDATE_CHECK = '1';
  assert.equal(updateCheckEnabled(), false);
  assert.equal(await checkForUpdate({ dir: app }), null);
  reset();
  delete process.env.CCS_UPDATE_URL; // CCS_NO_DISCOVERY is set here: no background check (never the network)
  assert.equal(updateCheckEnabled(), false);
  assert.equal(await checkForUpdate({ dir: app }), null);
  assert.equal(updateCheckEnabled({ force: true }), true); // domek update --check still asks (not called here)
});

test('dismiss hides this version only; a newer one shows again', async () => {
  reset();
  setRemote('0.3.0');
  assert.equal((await checkForUpdate({ dir: app }))?.dismissed, false);
  dismissUpdate('0.3.0');
  assert.deepEqual(await checkForUpdate({ dir: app }), { current: '0.2.0', latest: '0.3.0', available: true, dismissed: true });
  setRemote('0.4.0');
  assert.deepEqual(await checkForUpdate({ dir: app, force: true }), { current: '0.2.0', latest: '0.4.0', available: true, dismissed: false });
});

test('errors are silent: HTTP 500, broken JSON, no version, connection refused, timeout', async () => {
  reset();
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    if (mode === '500') return res.writeHead(500).end('no');
    if (mode === 'junk') return res.end('{not json');
    if (mode === 'noversion') return res.end('{"name":"cc-scheduler"}');
    if (mode === 'hang') return; // never answers
    res.end(JSON.stringify({ version: '1.0.0' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/package.json`;
  process.env.CCS_UPDATE_URL = url;
  try {
    assert.equal((await checkForUpdate({ dir: app, force: true }))?.latest, '1.0.0');
    for (const m of ['500', 'junk', 'noversion']) {
      mode = m;
      assert.equal(await checkForUpdate({ dir: app, force: true }), null, m);
    }
    mode = 'hang';
    const t0 = Date.now();
    assert.equal(await checkForUpdate({ dir: app, force: true, timeoutMs: 300 }), null);
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  process.env.CCS_UPDATE_URL = `http://127.0.0.1:${port}/package.json`;
  assert.equal(await checkForUpdate({ dir: app, force: true }), null);
});

test('updateUrl: public repo by default, the repo/ref from .zenobot-install.json, CCS_REPO', () => {
  delete process.env.CCS_UPDATE_URL;
  assert.equal(updateUrl(app), 'https://raw.githubusercontent.com/bokamix/domek.sh/main/package.json');
  const inst = path.join(tmp, 'inst');
  fs.mkdirSync(inst, { recursive: true });
  fs.writeFileSync(path.join(inst, '.zenobot-install.json'), JSON.stringify({ source: 'https://codeload.github.com/someone/fork/tar.gz/dev', ref: 'dev' }));
  assert.equal(updateUrl(inst), 'https://raw.githubusercontent.com/someone/fork/dev/package.json');
  process.env.CCS_REPO = 'git@github.com:other/cc-scheduler.git';
  assert.equal(updateUrl(app), 'https://raw.githubusercontent.com/other/cc-scheduler/main/package.json');
  delete process.env.CCS_REPO;
  process.env.CCS_UPDATE_URL = remote;
});

test('runUpdate never exits: no git and no .zenobot-install.json → notInstalled; a bad archive → ok:false', async () => {
  const { runUpdate } = await import('../src/server/update.js');
  const logs = [];
  const plain = path.join(tmp, 'plain', 'app');
  fs.mkdirSync(plain, { recursive: true });
  let r = await runUpdate({ dir: plain, inherit: false, onLog: (l) => logs.push(l) });
  assert.equal(r.ok, false);
  assert.equal(r.notInstalled, true);
  assert.match(r.message, /is not a git checkout/);
  const arch = path.join(tmp, 'arch', 'app');
  fs.mkdirSync(arch, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'arch', 'bad.tar.gz'), 'not a tarball');
  fs.writeFileSync(path.join(arch, '.zenobot-install.json'), JSON.stringify({ source: path.join(tmp, 'arch', 'bad.tar.gz') }));
  fs.writeFileSync(path.join(arch, 'package.json'), '{"name":"cc-scheduler","version":"0.1.0"}');
  r = await runUpdate({ dir: arch, inherit: false, onLog: (l) => logs.push(l) });
  assert.equal(r.ok, false);
  assert.match(r.message, /✗ update failed: could not unpack/);
  assert.ok(fs.existsSync(path.join(arch, 'package.json'))); // the app folder is untouched
  assert.ok(logs.some((l) => l.startsWith('downloading ')));
});

// the version of package.json (bumped at every release) – not a literal that breaks on the next bump
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
test('the app version is the one in package.json', () => {
  assert.match(PKG_VERSION, /^\d+\.\d+\.\d+/);
  assert.equal(currentVersion(root), PKG_VERSION);
});

test('zenobot update --check: newer / same version, and help mentions it', () => {
  const env = { ...process.env, CCS_HOME: path.join(tmp, 'home-cli'), CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1', CCS_UPDATE_URL: remote };
  delete env.CCS_NO_UPDATE_CHECK;
  const ccs = (...args) => spawnSync(process.execPath, [path.join(root, 'bin', 'domek.js'), ...args], { cwd: tmp, env, encoding: 'utf8' });
  setRemote('9.9.9');
  let r = ccs('update', '--check');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `update available: ${PKG_VERSION} → 9.9.9 – run: domek update`);
  setRemote(PKG_VERSION);
  r = ccs('update', '--check');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `up to date (${PKG_VERSION})`);
  env.CCS_UPDATE_URL = path.join(tmp, 'missing.json');
  r = ccs('update', '--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not check for updates/);
  assert.match(ccs('--help').stdout, /domek update --check/);
});
