// "Update available" badge in domek serve (src/update-actions.js through the JSON API): token + POST + Origin like
// every other method, the check, dismiss, a real update of a COPY of the app (from a local .tar.gz) and Restart.
// Never the real network: CCS_UPDATE_URL is a local file, the archive is a local path.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-serve-upd-')));
// the tests switch the old CCS_* names; a ZENOBLUE_* value (CI, a dev shell) would win over them in envVar()
for (const k of ['HOME', 'NO_DISCOVERY', 'NO_UPDATE_CHECK', 'NO_AUTO_DAEMON', 'UPDATE_URL']) delete process.env[`ZENOBLUE_${k}`];
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config'); // never the real ~/.claude (external sessions)
process.env.HERMES_HOME = path.join(tmp, 'hermes-home'); // never the real ~/.hermes
process.env.CCS_NO_PTY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
delete process.env.CCS_NO_UPDATE_CHECK;
delete process.env.CCS_REPO;
delete process.env.INVOCATION_ID;
const remote = path.join(tmp, 'remote.json');
fs.writeFileSync(remote, JSON.stringify({ name: 'cc-scheduler', version: '9.9.9' }));
process.env.CCS_UPDATE_URL = remote;

// the "installed" app: a copy in tmp, installed from an archive (.zenobot-install.json → a local .tar.gz with 9.9.9)
const app = path.join(tmp, 'app');
fs.mkdirSync(app);
fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'cc-scheduler', version: '0.2.0', private: true }));
const src = path.join(tmp, 'src', 'cc-scheduler-main');
fs.mkdirSync(src, { recursive: true });
fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'cc-scheduler', version: '9.9.9', private: true }));
fs.writeFileSync(path.join(src, 'NEW'), 'new code');
const archive = path.join(tmp, 'app.tar.gz');
assert.equal(spawnSync('tar', ['-czf', archive, '-C', path.join(tmp, 'src'), 'cc-scheduler-main']).status, 0);
fs.writeFileSync(path.join(app, '.zenobot-install.json'), JSON.stringify({ source: archive }));

const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
const { updateActions } = await import('../src/server/update-actions.js');

let restarted = 0;
const TOKEN = 'test-token-update-1234567890';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const srv = await startServer({ hub: new Hub({ mode: 'serve' }), host: '127.0.0.1', port: 0, token: TOKEN, appDir: app, onRestart: () => restarted++ });
const keep = setInterval(() => {}, 1000);
after(async () => {
  clearInterval(keep);
  await srv.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const base = `http://127.0.0.1:${srv.port}`;
const api = async (name, args = [], { headers = AUTH, method = 'POST' } = {}) => {
  const r = await fetch(`${base}/api/${name}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: method === 'POST' ? JSON.stringify(args) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};

test('update methods are protected like the rest of the API: token, POST only, same Origin', async () => {
  for (const m of ['updateStatus', 'dismissUpdate', 'runUpdate', 'restartApp']) {
    assert.equal((await api(m, [], { headers: {} })).status, 401, m);
    assert.equal((await api(m, [], { headers: { Authorization: 'Bearer wrong-token-000000000' } })).status, 401, m);
    assert.equal((await api(m, [], { method: 'GET' })).status, 405, m);
    assert.equal((await api(m, [], { headers: { ...AUTH, Origin: 'http://evil.example' } })).status, 403, m);
  }
  assert.equal(fs.readFileSync(path.join(app, 'package.json'), 'utf8').includes('0.2.0'), true); // nothing ran
  assert.equal(restarted, 0);
});

test('updateStatus → newer version; dismiss hides it (and rejects junk); restart before an update is refused', async () => {
  let r = await api('updateStatus');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.result.check, { current: '0.2.0', latest: '9.9.9', available: true, dismissed: false });
  assert.equal(r.body.result.running, false);
  assert.equal(r.body.result.result, null);
  assert.deepEqual(r.body.result.restart, { kind: 'exit' }); // plain process with onRestart
  assert.equal((await api('dismissUpdate', ['../../etc'])).body.result.ok, false);
  assert.equal((await api('dismissUpdate', [{ x: 1 }])).body.result.ok, false);
  assert.equal((await api('dismissUpdate', ['9.9.9'])).body.result.ok, true);
  r = await api('updateStatus');
  assert.equal(r.body.result.check.dismissed, true);
  r = await api('restartApp');
  assert.equal(r.body.result.ok, false);
  assert.equal(restarted, 0);
});

test('runUpdate updates the app copy from the archive, returns the log; Restart calls onRestart once', async () => {
  const r = await api('runUpdate');
  assert.equal(r.status, 200);
  const res = r.body.result;
  assert.equal(res.ok, true, res.message);
  assert.equal(res.version, '9.9.9');
  assert.match(res.message, /updated to 9\.9\.9/);
  assert.match(res.log, /downloading /);
  assert.deepEqual(res.restart, { kind: 'exit' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8')).version, '9.9.9');
  assert.equal(fs.readFileSync(path.join(app, 'NEW'), 'utf8'), 'new code');
  assert.ok(fs.existsSync(path.join(app, '.domek-install.json'))); // kept for the next update (under the new name)
  // a reloaded page still sees the finished update (and no check runs any more)
  const st = (await api('updateStatus')).body.result;
  assert.equal(st.result.version, '9.9.9');
  assert.equal(st.check, null);
  // a second click does not update again
  assert.equal((await api('runUpdate')).body.result.version, '9.9.9');
  const rs = (await api('restartApp')).body.result;
  assert.deepEqual(rs, { ok: true, kind: 'exit' });
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(restarted, 1);
});

test('under systemd (INVOCATION_ID) serve shows the command instead of a Restart button', async () => {
  const a = updateActions({ dir: app, mode: 'serve', restart: () => assert.fail('must not restart'), env: { INVOCATION_ID: 'x' }, bySystemd: () => true });
  const st = await a.updateStatus();
  assert.equal(st.restart.kind, 'command');
  assert.match(st.restart.command, /systemctl/);
  // desktop: relaunch; no restart callback: nothing to click
  assert.equal((await updateActions({ dir: app, mode: 'app', restart: () => {} }).updateStatus()).restart.kind, 'relaunch');
  assert.equal((await updateActions({ dir: app, mode: 'serve' }).updateStatus()).restart.kind, 'none');
});
