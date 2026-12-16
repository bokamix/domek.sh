// long-lived processes notice newer code on disk – the stamp, the daemon restarting itself, the auto-started
// serve restarting itself (no live session) / a serve you started showing the "was updated – Restart" bar, and the
// registry an older process does not take projects off. Only temporary folders: ZENOBLUE_CODE_DIR is a fake code
// tree (never the real app), CCS_HOME a temporary home, nothing touches the real daemon / serve.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-code-upd-')));
for (const k of ['HOME', 'NO_DISCOVERY', 'NO_AUTO_DAEMON', 'CODE_DIR', 'CODE_CHECK_MS']) delete process.env[`ZENOBLUE_${k}`];
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
fs.mkdirSync(process.env.CCS_HOME, { recursive: true });
const code = path.join(tmp, 'code');
fs.mkdirSync(path.join(code, 'src'), { recursive: true });
fs.mkdirSync(path.join(code, 'bin'), { recursive: true });
fs.writeFileSync(path.join(code, 'package.json'), JSON.stringify({ name: 'zenoblue', version: '1.0.0' }));
fs.writeFileSync(path.join(code, 'src', 'a.js'), 'export const a = 1;\n');
process.env.CCS_CODE_DIR = code;

const cs = await import('../src/server/codestamp.js');
const registry = await import('../src/core/registry.js');
const { updateActions } = await import('../src/server/update-actions.js');
const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'domek.js');
const kids = new Set();
after(() => {
  for (const pid of kids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const bump = (n) => fs.writeFileSync(path.join(code, 'src', 'a.js'), `export const a = ${n}; // ${'x'.repeat(n)}\n`);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(fn, ms = 20000) {
  const keep = setInterval(() => {}, 1000); // the children are detached
  try {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      const v = await fn();
      if (v) return v;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    return null;
  } finally {
    clearInterval(keep);
  }
}
const readPid = (f) => {
  try {
    return Number(fs.readFileSync(f, 'utf8').trim()) || null;
  } catch {
    return null;
  }
};

test('stamp: a change counts once it is the same on two checks in a row; the same code again → not stale', () => {
  cs._resetCodeStamp();
  const s0 = cs.startStamp();
  assert.equal(s0.version, '1.0.0');
  assert.ok(s0.hash);
  assert.equal(cs.checkCode(), null);
  bump(3);
  assert.equal(cs.checkCode(), null, 'first sighting – maybe a half-done pull');
  const st = cs.checkCode();
  assert.ok(st, 'stale after the second check');
  assert.equal(st.version, '1.0.0');
  assert.equal(st.startedWith, '1.0.0');
  fs.writeFileSync(path.join(code, 'src', 'a.js'), 'export const a = 1;\n');
  fs.utimesSync(path.join(code, 'src', 'a.js'), new Date(), new Date(0)); // mtime differs – still a change
  cs.checkCode();
  assert.ok(cs.checkCode());
});

test('stamp: an unreadable code folder is never a change', () => {
  cs._resetCodeStamp();
  cs.startStamp();
  process.env.CCS_CODE_DIR = path.join(tmp, 'nope');
  try {
    assert.equal(cs.checkCode(), null);
    assert.equal(cs.checkCode(), null);
  } finally {
    process.env.CCS_CODE_DIR = code;
  }
});

test('recordProcess / runningProcesses: this process with its version; stale once the disk changes', () => {
  cs._resetCodeStamp();
  cs.recordProcess('test');
  let me = cs.runningProcesses().find((r) => r.pid === process.pid);
  assert.equal(me.kind, 'test');
  assert.equal(me.stale, false);
  bump(7);
  cs._resetCodeStamp(); // drops the disk cache (the record keeps the old hash)
  me = cs.runningProcesses().find((r) => r.pid === process.pid);
  assert.equal(me.stale, true);
  // a record of a dead process is cleaned up
  const dead = path.join(process.env.CCS_HOME, 'running', 'serve-999999.json');
  fs.writeFileSync(dead, JSON.stringify({ kind: 'serve', pid: 999999 }));
  assert.ok(!cs.runningProcesses().some((r) => r.pid === 999999));
  assert.equal(fs.existsSync(dead), false);
});

test('supervised: launchd (our label) or systemd, not a plain terminal', () => {
  assert.equal(cs.supervised({ XPC_SERVICE_NAME: 'com.zenoblue.daemon' }), 'launchd');
  assert.equal(cs.supervised({ XPC_SERVICE_NAME: '0' }), null);
  assert.equal(cs.supervised({ XPC_SERVICE_NAME: 'application.com.apple.Terminal.123' }), null);
  assert.equal(cs.supervised({ INVOCATION_ID: 'abc' }, { bySystemd: () => true }), 'systemd');
  // INVOCATION_ID only inherited (a shell or CI runner inside a systemd unit) – not a service
  assert.equal(cs.supervised({ INVOCATION_ID: 'abc' }, { bySystemd: () => false }), null);
  if (process.platform === 'linux') assert.equal(cs.startedBySystemd(process.pid), fs.readFileSync(`/proc/${process.ppid}/comm`, 'utf8').trim() === 'systemd');
  else assert.equal(cs.startedBySystemd(process.pid), true);
});

test('registry: every write stamps registryVersion; an automatic removal by older code than the registry is refused', () => {
  const a = path.join(tmp, 'proj-a');
  fs.mkdirSync(a);
  registry.registerProject(a);
  const file = path.join(process.env.CCS_HOME, 'projects.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).registryVersion, registry.REGISTRY_VERSION);
  // a newer process wrote it
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  d.registryVersion = registry.REGISTRY_VERSION + 1;
  fs.writeFileSync(file, JSON.stringify(d));
  assert.equal(registry.registryNewer(), true);
  assert.equal(registry.unregisterProject(a, { ignore: false, auto: true }), null);
  assert.ok(registry.listProjects().includes(registry.canon(a)), 'kept');
  // the user's own removal still works – and never lowers the number
  assert.ok(registry.unregisterProject(a));
  assert.ok(!registry.listProjects().includes(registry.canon(a)));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).registryVersion, registry.REGISTRY_VERSION + 1);
});

test('update actions: codeUpdate() while stale; Restart works without an update done here; nothing otherwise', async () => {
  let stale = null;
  let restarted = 0;
  const u = updateActions({ dir: code, mode: 'serve', restart: () => {}, env: {}, staleInfo: () => stale, restartStale: () => restarted++, staleKind: 'respawn' });
  assert.equal(u.codeUpdate(), null);
  assert.equal(u.restartApp().ok, false, 'nothing to restart');
  stale = { version: '1.1.0', startedWith: '1.0.0' };
  assert.deepEqual(u.codeUpdate(), { version: '1.1.0', startedWith: '1.0.0', restart: { kind: 'respawn' } });
  assert.deepEqual(u.restartApp(), { ok: true, kind: 'respawn' });
  await new Promise((ok) => setTimeout(ok, 250));
  assert.equal(restarted, 1);
  // a serve you started yourself: Restart stops it (the old "exit"); under systemd: the command
  const own = updateActions({ dir: code, mode: 'serve', restart: () => {}, env: {}, staleInfo: () => stale });
  assert.equal(own.codeUpdate().restart.kind, 'exit');
  const sysd = updateActions({ dir: code, mode: 'serve', restart: () => {}, env: { INVOCATION_ID: 'x' }, staleInfo: () => stale, bySystemd: () => true });
  assert.equal(sysd.codeUpdate().restart.kind, 'command');
  // INVOCATION_ID only inherited (not started by systemd) – Restart stops it as usual
  const inherited = updateActions({ dir: code, mode: 'serve', restart: () => {}, env: { INVOCATION_ID: 'x' }, staleInfo: () => stale, bySystemd: () => false });
  assert.equal(inherited.codeUpdate().restart.kind, 'exit');
  assert.equal(sysd.restartApp().ok, false);
});

const childEnv = (extra = {}) => ({ ...process.env, CCS_CODE_CHECK_MS: '150', CCS_NO_PTY: '1', XPC_SERVICE_NAME: '0', INVOCATION_ID: '', ...extra });

test('daemon --background: new code on disk and nothing running → it starts itself again (a new pid)', async () => {
  const pidFile = path.join(process.env.CCS_HOME, 'daemon.pid');
  const log = fs.openSync(path.join(tmp, 'daemon-test.log'), 'a');
  const child = spawn(process.execPath, [BIN, 'daemon', '--background'], { detached: true, stdio: ['ignore', log, log], env: childEnv() });
  child.unref();
  kids.add(child.pid);
  const first = await until(() => readPid(pidFile) === child.pid && cs.runningProcesses().some((r) => r.kind === 'daemon' && r.pid === child.pid) && child.pid);
  assert.equal(first, child.pid, 'the daemon came up and recorded its version');
  bump(11);
  const next = await until(() => {
    const p = readPid(pidFile);
    return p && p !== first && alive(p) ? p : null;
  });
  if (next) kids.add(next);
  assert.ok(next, `a new daemon took over – log:\n${fs.readFileSync(path.join(tmp, 'daemon-test.log'), 'utf8')}`);
  assert.ok(await until(() => !alive(first)), 'the old one exited');
  assert.ok(fs.readFileSync(path.join(tmp, 'daemon-test.log'), 'utf8').includes('code updated'));
  process.kill(next, 'SIGTERM');
  assert.ok(await until(() => !alive(next)));
});

const TOKEN = 'test-token-code-update-1234567890';
async function snapshotOf(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/snapshot`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: '[]' });
    return r.ok ? (await r.json()).result : null;
  } catch {
    return null;
  }
}
const freePort = () => 41000 + Math.floor(Math.random() * 8000);

test('serve you started: new code → the page gets codeUpdate (Stop server), the serve keeps running', async () => {
  const port = freePort();
  const child = spawn(process.execPath, [BIN, 'serve', '--quiet', '--port', String(port), '--token', TOKEN], { detached: true, stdio: 'ignore', env: childEnv() });
  child.unref();
  kids.add(child.pid);
  assert.ok(await until(async () => (await snapshotOf(port)) !== null), 'serve answers');
  assert.equal((await snapshotOf(port)).codeUpdate, null);
  bump(13);
  const s = await until(async () => (await snapshotOf(port))?.codeUpdate);
  assert.ok(s, 'codeUpdate in the snapshot');
  assert.equal(s.restart.kind, 'exit');
  assert.ok(alive(child.pid), 'not restarted on its own');
  process.kill(child.pid, 'SIGTERM');
  assert.ok(await until(() => !alive(child.pid)));
});

test('auto-started serve, no live session: new code → it starts itself again (serve-auto.pid → the new pid)', async () => {
  const port = freePort();
  const autoFile = path.join(process.env.CCS_HOME, 'serve-auto.pid');
  const log = fs.openSync(path.join(tmp, 'serve-test.log'), 'a');
  const child = spawn(process.execPath, [BIN, 'serve', '--quiet', '--host', '127.0.0.1', '--port', String(port), '--token', TOKEN], { detached: true, stdio: ['ignore', log, log], env: childEnv() });
  child.unref();
  fs.writeFileSync(autoFile, String(child.pid)); // what ensureServe does
  kids.add(child.pid);
  assert.ok(await until(async () => (await snapshotOf(port)) !== null), 'serve answers');
  bump(17);
  const next = await until(() => {
    const p = readPid(autoFile);
    return p && p !== child.pid && alive(p) ? p : null;
  });
  if (next) kids.add(next);
  assert.ok(next, `restarted – log:\n${fs.readFileSync(path.join(tmp, 'serve-test.log'), 'utf8')}`);
  assert.ok(await until(() => !alive(child.pid)), 'the old serve exited');
  const snap = await until(async () => snapshotOf(port));
  assert.ok(snap, 'the new serve answers on the same port');
  assert.equal(snap.codeUpdate, null, 'the new one runs the code on disk');
  process.kill(next, 'SIGTERM');
  assert.ok(await until(() => !alive(next)));
});
