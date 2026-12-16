// npm installs – detection by path, dist-tags as the version source (stable / beta channel), the update through
// `npm install -g --prefix …` (a fake npm records its arguments), silence while the package is not published.
// Never the real registry or the real npm.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-update-npm-')));
const home = path.join(tmp, 'home');
fs.mkdirSync(home);
process.env.CCS_HOME = home;
process.env.CCS_NO_DISCOVERY = '1';
process.env.ZENOBLUE_SKILLS_DIR = path.join(tmp, 'skills');
process.env.ZENOBLUE_BIN_DIR = path.join(tmp, 'nobin');
for (const k of ['CCS_UPDATE_URL', 'ZENOBLUE_UPDATE_URL', 'CCS_NO_UPDATE_CHECK', 'ZENOBLUE_NO_UPDATE_CHECK', 'ZENOBLUE_UPDATE_CHANNEL', 'ZENOBLUE_NPM_REGISTRY', 'CCS_REPO', 'ZENOBLUE_REPO']) delete process.env[k];
const { installKind, npmPrefix, updateUrl, checkForUpdate, runUpdate, updateChannel } = await import('../src/server/update.js');

const prefix = path.join(tmp, 'prefix');
const app = path.join(prefix, 'lib', 'node_modules', 'zenoblue');
fs.mkdirSync(path.join(app, 'bin'), { recursive: true });
fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'zenoblue', version: '0.2.0' }));
const tags = path.join(tmp, 'dist-tags.json');
const cacheFile = path.join(home, 'update-check.json');
const reset = (doc) => {
  fs.rmSync(cacheFile, { force: true });
  fs.rmSync(path.join(home, 'config.json'), { force: true });
  delete process.env.ZENOBLUE_UPDATE_CHANNEL;
  if (doc === undefined) fs.rmSync(tags, { force: true });
  else fs.writeFileSync(tags, JSON.stringify(doc));
  process.env.ZENOBLUE_UPDATE_URL = tags;
};

// fake npm: records argv, "installs" by writing the requested version into the app's package.json
const npmLog = path.join(tmp, 'npm-args.json');
const fakeNpm = path.join(tmp, 'fake-npm.mjs');
fs.writeFileSync(
  fakeNpm,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(npmLog)}, JSON.stringify(a));
const spec = a.find((x) => x.startsWith('domek.sh@'));
if (process.env.FAKE_NPM_FAIL) process.exit(1);
fs.writeFileSync(${JSON.stringify(path.join(app, 'package.json'))}, JSON.stringify({ name: 'zenoblue', version: spec.split('@')[1] }));
`,
  { mode: 0o755 },
);
process.env.ZENOBLUE_NPM_BIN = fakeNpm;

test('installKind: npm by path (<prefix>/lib/node_modules/zenoblue), npx cache, git, plain copy', () => {
  assert.equal(installKind(app), 'npm');
  assert.equal(npmPrefix(app), prefix);
  assert.equal(npmPrefix(path.join(tmp, 'win', 'node_modules', 'zenoblue')), path.join(tmp, 'win')); // Windows layout
  const npx = path.join(tmp, '_npx', 'abc', 'node_modules', 'zenoblue');
  fs.mkdirSync(npx, { recursive: true });
  assert.equal(installKind(npx), 'npx');
  const git = path.join(tmp, 'checkout');
  fs.mkdirSync(path.join(git, '.git'), { recursive: true });
  assert.equal(installKind(git), 'git');
  assert.equal(installKind(path.join(tmp, 'home')), null);
});

test('updateUrl: an npm install reads the registry dist-tags (custom registry honoured), env URL wins', () => {
  delete process.env.ZENOBLUE_UPDATE_URL;
  assert.equal(updateUrl(app), 'https://registry.npmjs.org/-/package/domek.sh/dist-tags');
  process.env.ZENOBLUE_NPM_REGISTRY = 'http://127.0.0.1:9/reg/';
  assert.equal(updateUrl(app), 'http://127.0.0.1:9/reg/-/package/domek.sh/dist-tags');
  delete process.env.ZENOBLUE_NPM_REGISTRY;
  process.env.ZENOBLUE_UPDATE_URL = tags;
  assert.equal(updateUrl(app), tags);
});

test('check: dist-tags latest on stable, the newer of beta/latest on beta (config or env)', async () => {
  reset({ latest: '0.3.0', beta: '0.4.0-beta.1' });
  assert.equal(updateChannel(), 'stable');
  assert.deepEqual(await checkForUpdate({ dir: app }), { current: '0.2.0', latest: '0.3.0', available: true, dismissed: false });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ updateChannel: 'beta' }));
  assert.equal(updateChannel(), 'beta');
  // the channel is part of the cache key – no stale stable answer
  assert.equal((await checkForUpdate({ dir: app }))?.latest, '0.4.0-beta.1');
  reset({ latest: '0.5.0', beta: '0.4.0-beta.1' });
  process.env.ZENOBLUE_UPDATE_CHANNEL = 'beta';
  assert.equal((await checkForUpdate({ dir: app, force: true }))?.latest, '0.5.0', 'an older beta never wins over latest');
});

test('not published yet (404 from the registry) → silence: no notice, update says so and never calls npm', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"Not found"}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const keep = setInterval(() => {}, 1000);
  try {
    reset({});
    delete process.env.ZENOBLUE_UPDATE_URL;
    process.env.ZENOBLUE_NPM_REGISTRY = `http://127.0.0.1:${srv.address().port}`;
    fs.rmSync(npmLog, { force: true });
    assert.equal(await checkForUpdate({ dir: app, force: true }), null);
    const r = await runUpdate({ dir: app, inherit: false, onLog: () => {} });
    assert.equal(r.ok, false);
    assert.equal(r.notInstalled, true);
    assert.match(r.message, /no published domek version/);
    assert.equal(fs.existsSync(npmLog), false, 'npm not called');
  } finally {
    delete process.env.ZENOBLUE_NPM_REGISTRY;
    clearInterval(keep);
    srv.close();
  }
});

test('update: npm install -g --prefix <prefix> zenoblue@<latest>, outside the app folder; up to date → no npm', async () => {
  reset({ latest: '0.3.0' });
  fs.rmSync(npmLog, { force: true });
  const logs = [];
  const r = await runUpdate({ dir: app, inherit: false, onLog: (l) => logs.push(l) });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.version, '0.3.0');
  const args = JSON.parse(fs.readFileSync(npmLog, 'utf8'));
  assert.deepEqual(args.slice(0, 5), ['install', '-g', '--prefix', prefix, 'domek.sh@0.3.0']);
  assert.ok(fs.existsSync(path.join(tmp, 'skills', 'domek', 'SKILL.md')), 'skill refreshed');
  // now 0.3.0 is installed → nothing to do
  fs.rmSync(npmLog);
  const again = await runUpdate({ dir: app, inherit: false, onLog: () => {} });
  assert.equal(again.ok, true);
  assert.match(again.message, /already up to date/);
  assert.equal(fs.existsSync(npmLog), false);
  // npm fails → a clear message with the command to run
  reset({ latest: '0.4.0' });
  process.env.FAKE_NPM_FAIL = '1';
  try {
    const bad = await runUpdate({ dir: app, inherit: false, onLog: () => {} });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /npm install -g --prefix .* domek\.sh@0\.4\.0/);
  } finally {
    delete process.env.FAKE_NPM_FAIL;
  }
});

test('npx: no check, update explains npx', async () => {
  reset({ latest: '9.0.0' });
  const npx = path.join(tmp, '_npx', 'abc', 'node_modules', 'zenoblue');
  fs.mkdirSync(npx, { recursive: true });
  fs.writeFileSync(path.join(npx, 'package.json'), JSON.stringify({ name: 'zenoblue', version: '0.2.0' }));
  assert.equal(await checkForUpdate({ dir: npx, force: true }), null);
  const r = await runUpdate({ dir: npx, inherit: false, onLog: () => {} });
  assert.equal(r.notInstalled, true);
  assert.match(r.message, /npx domek\.sh@latest/);
});
