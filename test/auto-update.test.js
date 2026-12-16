// Automatic updates: the choice (asked once, kept in config.json), the decision "update now?" (mode, install kind,
// runs, sessions, other processes, a recent failure), the round itself on an npm install (a fake npm + a local
// dist-tags file – never the network), a failure keeping the old version, a developer checkout never updated, the
// status the page reads and `domek update --mode`.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-auto-update-')));
const home = path.join(tmp, 'home');
fs.mkdirSync(home);
process.env.CCS_HOME = home;
process.env.CCS_NO_DISCOVERY = '1';
process.env.ZENOBLUE_SKILLS_DIR = path.join(tmp, 'skills');
process.env.ZENOBLUE_BIN_DIR = path.join(tmp, 'nobin');
for (const p of ['CCS_', 'ZENOBOT_', 'ZENOBLUE_', 'DOMEK_']) for (const k of ['UPDATE_URL', 'NO_UPDATE_CHECK', 'UPDATE_CHANNEL', 'NPM_REGISTRY', 'REPO', 'RELEASES_URL']) delete process.env[p + k];
delete process.env.DOMEK_HOME;

const au = await import('../src/server/auto-update.js');
const { updateActions } = await import('../src/server/update-actions.js');

// an npm install of version 0.2.0 and a fake npm that "installs" the asked version (or fails)
const prefix = path.join(tmp, 'prefix');
const app = path.join(prefix, 'lib', 'node_modules', 'domek.sh');
fs.mkdirSync(path.join(app, 'bin'), { recursive: true });
const setVersion = (v) => fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'domek.sh', version: v }));
setVersion('0.2.0');
const tags = path.join(tmp, 'dist-tags.json');
const npmLog = path.join(tmp, 'npm-args.json');
const fakeNpm = path.join(tmp, 'fake-npm.mjs');
fs.writeFileSync(
  fakeNpm,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(npmLog)}, JSON.stringify(a));
if (process.env.FAKE_NPM_FAIL) { console.error('E404 simulated'); process.exit(1); }
const spec = a.find((x) => x.startsWith('domek.sh@'));
fs.writeFileSync(${JSON.stringify(path.join(app, 'package.json'))}, JSON.stringify({ name: 'domek.sh', version: spec.split('@')[1] }));
`,
  { mode: 0o755 },
);
process.env.ZENOBLUE_NPM_BIN = fakeNpm;
process.env.ZENOBLUE_UPDATE_URL = tags; // the check is on under NO_DISCOVERY only with a source set

const cfgFile = path.join(home, 'config.json');
const stateFile = path.join(home, 'update-check.json');
const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const reset = ({ latest = '0.3.0', mode } = {}) => {
  fs.rmSync(stateFile, { force: true });
  fs.rmSync(cfgFile, { force: true });
  fs.rmSync(npmLog, { force: true });
  fs.rmSync(path.join(home, 'auto-update.lock'), { force: true });
  delete process.env.FAKE_NPM_FAIL;
  setVersion('0.2.0');
  fs.writeFileSync(tags, JSON.stringify({ latest }));
  if (mode) au.setUpdateMode(mode);
};
const quietOthers = [];

test('autoDecision: mode, install kind, availability, a recent failure, runs and sessions', () => {
  const ok = { ok: true };
  const check = { current: '1.0.0', latest: '1.1.0', available: true };
  const now = Date.parse('2026-12-09T12:00:00Z');
  const d = (x) => au.autoDecision({ mode: 'auto', eligible: ok, check, now, ...x });
  assert.deepEqual(d({}), { go: true, reason: 'update' });
  assert.equal(d({ mode: 'manual' }).reason, 'manual');
  assert.equal(d({ mode: null }).reason, 'not-asked'); // not answered yet = manual
  assert.equal(d({ eligible: { ok: false, reason: 'dev' } }).reason, 'dev');
  assert.equal(d({ check: { ...check, available: false } }).reason, 'up-to-date');
  assert.equal(d({ check: null }).reason, 'up-to-date'); // the check failed / off
  assert.equal(d({ failed: { version: '1.1.0', at: now - 3600e3 } }).reason, 'failed-recently');
  assert.equal(d({ failed: { version: '1.1.0', at: now - 25 * 3600e3 } }).go, true, 'tried again after a day');
  assert.equal(d({ failed: { version: '1.0.5', at: now } }).go, true, 'a newer version is tried at once');
  assert.equal(d({ own: { busy: true, working: 0 } }).reason, 'run');
  assert.equal(d({ own: { busy: false, working: 1 } }).reason, 'session');
  assert.equal(d({ others: [{ busy: false, working: 0 }, { busy: true, working: 0 }] }).reason, 'run');
  assert.equal(d({ others: [{ busy: false, working: 2 }] }).reason, 'session');
});

test('workingSessions: awake and busy, waiting or with output within 10 min; asleep / quiet ones do not count', () => {
  const now = 1_000_000_000;
  const n = au.workingSessions(
    [
      { lastAt: now - 1000 }, // printed a second ago
      { lastAt: now - 11 * 60e3 }, // quiet for 11 min
      { sleeping: true, lastAt: now },
      { busy: true, lastAt: now - 60 * 60e3 }, // Antigravity: a turn runs
      { busy: false, lastAt: now }, // Antigravity: no turn
      { waiting: true },
      {},
    ],
    now,
  );
  assert.equal(n, 3);
  assert.deepEqual(au.activityOf({ busy: 1, sessions: [{ lastAt: now }] }, now), { at: new Date(now).toISOString(), busy: true, working: 1 });
  // reports of other processes: only fresh ones, never this process
  const list = [
    { pid: process.pid, kind: 'serve', activity: { at: new Date(now).toISOString(), busy: true, working: 0 } },
    { pid: 11, kind: 'serve', activity: { at: new Date(now - 60e3).toISOString(), busy: false, working: 2 } },
    { pid: 12, kind: 'app', activity: { at: new Date(now - 10 * 60e3).toISOString(), busy: true, working: 0 } }, // stale report
    { pid: 13, kind: 'daemon' }, // older code: no report
  ];
  assert.deepEqual(au.otherActivity(now, process.pid, list, () => []), [{ pid: 11, kind: 'serve', busy: false, working: 2 }]);
  // a scheduled run of any process still going (its agent alive) counts as a run; a finished / dead one does not
  const runs = [
    { status: 'running', scheduleId: 'a', pid: process.pid, startedAt: new Date(now - 60e3).toISOString() },
    { status: 'success', scheduleId: 'b', pid: process.pid, startedAt: new Date(now).toISOString() },
  ];
  assert.deepEqual(au.otherActivity(now, process.pid, [], () => runs), [{ pid: null, kind: 'run', busy: true, working: 0 }]);
  assert.deepEqual(au.otherActivity(now, process.pid, [], () => [{ ...runs[0], pid: 999999 }]), []);
});

test('the choice: not asked → asked once; saved in config.json; junk refused; eligibility by install kind', () => {
  reset();
  assert.equal(au.updateMode(), null);
  assert.deepEqual(au.autoEligible(app), { ok: true, kind: 'npm', reason: null });
  assert.equal(au.shouldAsk(app), true);
  assert.deepEqual(au.setUpdateMode('auto'), { ok: true, mode: 'auto' });
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).updateMode, 'auto');
  assert.equal(au.shouldAsk(app), false, 'no question on the second start');
  assert.equal(au.setUpdateMode('sometimes').ok, false);
  assert.equal(au.updateMode(), 'auto');
  au.setUpdateMode('manual');
  assert.equal(au.updateMode(), 'manual');
  // the check turned off → no question, no automatic update
  fs.writeFileSync(cfgFile, JSON.stringify({ updateCheck: false }));
  assert.equal(au.shouldAsk(app), false);
  // a plain folder / a source archive without a release sum cannot update by itself
  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(au.autoEligible(plain).ok, false);
  const arch = path.join(tmp, 'arch');
  fs.mkdirSync(arch, { recursive: true });
  fs.writeFileSync(path.join(arch, '.domek-install.json'), JSON.stringify({ source: 'https://codeload.github.com/x/y/tar.gz/main' }));
  assert.deepEqual(au.autoEligible(arch), { ok: false, kind: 'archive', reason: 'source' });
  fs.writeFileSync(path.join(arch, '.domek-install.json'), JSON.stringify({ source: 'https://x/domek-1.0.0.tar.gz', release: true }));
  assert.equal(au.autoEligible(arch).ok, true, 'a release archive (SHA-256 checked) may');
});

test('tick on an npm install: auto + nothing works → updated, outcome kept; then up to date', async () => {
  reset({ mode: 'auto' });
  const r = await au.autoUpdateTick({ dir: app, others: quietOthers });
  assert.equal(r.go, true);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.version, '0.3.0');
  assert.ok(JSON.parse(fs.readFileSync(npmLog, 'utf8')).includes('domek.sh@0.3.0'));
  const st = readState();
  assert.equal(st.autoUpdated.from, '0.2.0');
  assert.equal(st.autoUpdated.to, '0.3.0');
  assert.equal(st.autoFailed, undefined);
  assert.equal((await au.autoUpdateTick({ dir: app, others: quietOthers })).reason, 'up-to-date');
  assert.equal(fs.existsSync(path.join(home, 'auto-update.lock')), false, 'the lock is released');
});

test('tick waits while something works, and never runs in manual / not-asked mode', async () => {
  let calls = 0;
  const run = async () => (calls++, { ok: true, version: '0.3.0' });
  reset({ mode: 'auto' });
  assert.equal((await au.autoUpdateTick({ dir: app, run, others: quietOthers, activity: () => ({ busy: true }) })).reason, 'run');
  assert.equal((await au.autoUpdateTick({ dir: app, run, others: quietOthers, activity: () => ({ sessions: [{ lastAt: Date.now() - 1000 }] }) })).reason, 'session');
  assert.equal((await au.autoUpdateTick({ dir: app, run, others: [{ busy: false, working: 1 }] })).reason, 'session');
  // another update holds the lock (a live process, fresh)
  fs.writeFileSync(path.join(home, 'auto-update.lock'), JSON.stringify({ pid: process.ppid, at: Date.now() }));
  assert.equal((await au.autoUpdateTick({ dir: app, run, others: quietOthers })).reason, 'locked');
  fs.rmSync(path.join(home, 'auto-update.lock'));
  reset({ mode: 'manual' });
  assert.equal((await au.autoUpdateTick({ dir: app, run, others: quietOthers })).reason, 'manual');
  reset();
  assert.equal((await au.autoUpdateTick({ dir: app, run, others: quietOthers })).reason, 'not-asked');
  assert.equal(calls, 0);
});

test('a failed update keeps the old version, is reported, and is not retried for a day', async () => {
  reset({ mode: 'auto' });
  process.env.FAKE_NPM_FAIL = '1';
  const now = Date.now();
  const r = await au.autoUpdateTick({ dir: app, others: quietOthers, now });
  assert.equal(r.go, true);
  assert.equal(r.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8')).version, '0.2.0', 'the old version stays');
  const st = readState();
  assert.equal(st.autoFailed.version, '0.3.0');
  assert.match(st.autoFailed.message, /npm install/);
  let calls = 0;
  const run = async () => (calls++, { ok: true, version: '0.3.0' });
  assert.equal((await au.autoUpdateTick({ dir: app, run, others: quietOthers, now: now + 3600e3 })).reason, 'failed-recently');
  assert.equal(calls, 0);
  // the page sees it; dismissing it clears the failure
  const acts = updateActions({ dir: app, mode: 'app', restart: () => {}, runsVersion: () => '0.2.0' });
  const s = await acts.updateStatus();
  assert.equal(s.auto.failed.version, '0.3.0');
  assert.equal(s.auto.mode, 'auto');
  assert.equal(s.auto.runs, '0.2.0');
  assert.deepEqual(acts.dismissAutoFailure(), { ok: true });
  assert.equal((await acts.updateStatus()).auto.failed, null);
  assert.equal((await au.autoUpdateTick({ dir: app, run, others: quietOthers, now: now + 7200e3 })).reason, 'failed-recently', 'hiding the note keeps the one-day wait');
  assert.equal(calls, 0);
  // a day later: tried again
  delete process.env.FAKE_NPM_FAIL;
  patchFailed(now - 25 * 3600e3);
  const again = await au.autoUpdateTick({ dir: app, others: quietOthers, now: now + 25 * 3600e3 });
  assert.equal(again.ok, true, again.message);
});
function patchFailed(at) {
  const st = readState();
  st.autoFailed = { version: '0.3.0', at, message: 'x' };
  fs.writeFileSync(stateFile, JSON.stringify(st));
}

test('a failure after the files were swapped is recorded as half-way (never "nothing changed")', async () => {
  reset({ mode: 'auto' });
  const run = async () => (setVersion('0.3.0'), { ok: false, message: '✗ npm install failed' });
  const r = await au.autoUpdateTick({ dir: app, run, others: quietOthers });
  assert.equal(r.ok, false);
  assert.equal(r.partial, true);
  const f = readState().autoFailed;
  assert.equal(f.partial, true);
  assert.equal(f.onDisk, '0.3.0');
});

test('a developer checkout on a branch never updates by itself (no git pull from the timer)', async () => {
  const dev = path.join(tmp, 'dev');
  fs.mkdirSync(dev, { recursive: true });
  fs.writeFileSync(path.join(dev, 'package.json'), JSON.stringify({ name: 'domek.sh', version: '0.1.0' }));
  const git = (...a) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dev, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'x');
  reset({ mode: 'auto' });
  assert.deepEqual(au.autoEligible(dev), { ok: false, kind: 'git', reason: 'dev' });
  assert.equal(au.shouldAsk(dev), false, 'no question for a developer checkout');
  let calls = 0;
  let checked = 0;
  const r = await au.autoUpdateTick({ dir: dev, run: async () => (calls++, { ok: true }), check: async () => (checked++, { available: true, latest: '9.9.9', current: '0.1.0' }), others: quietOthers });
  assert.equal(r.reason, 'dev');
  assert.equal(calls, 0);
  assert.equal(checked, 0, 'not even a network check');
});

test('updateActions: setUpdateMode, the status the page reads ("Updated to X" after the restart)', async () => {
  reset();
  const acts = updateActions({ dir: app, mode: 'serve', runsVersion: () => '0.3.0' });
  let s = await acts.updateStatus();
  assert.equal(s.auto.ask, true);
  assert.equal(s.auto.mode, null);
  assert.equal(s.auto.eligible, true);
  assert.equal(acts.setUpdateMode('nope').ok, false);
  assert.deepEqual(acts.setUpdateMode('auto'), { ok: true, mode: 'auto' });
  await au.autoUpdateTick({ dir: app, others: quietOthers });
  s = await acts.updateStatus();
  assert.equal(s.auto.ask, false);
  assert.equal(s.auto.updated.to, '0.3.0');
  assert.equal(s.auto.runs, '0.3.0');
});

test('domek update --mode: shows, sets and refuses junk', () => {
  reset();
  const env = { ...process.env, CCS_HOME: home, CCS_NO_AUTO_DAEMON: '1' };
  const cli = (...a) => spawnSync(process.execPath, [path.join(root, 'bin', 'domek.js'), 'update', ...a], { encoding: 'utf8', env });
  assert.equal(cli('--mode', '--quiet').stdout.trim(), 'unset');
  let r = cli('--mode=auto');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /automatic/);
  assert.match(r.stdout, /developer checkout|not an installed copy/, 'this repo is a checkout – it says it does not update by itself');
  assert.equal(cli('--mode', '--quiet').stdout.trim(), 'auto');
  r = cli('--mode', 'manual');
  assert.match(r.stdout, /manual/);
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).updateMode, 'manual');
  r = cli('--mode=weekly');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /auto.*manual/);
});
