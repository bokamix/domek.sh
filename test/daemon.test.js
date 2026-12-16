// ensureDaemon with an explicit execPath/env (used by the desktop app, where process.execPath is Electron).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-daemon-')));
// the tests switch the old CCS_* names; a ZENOBLUE_* value (CI, a dev shell) would win over them in envVar()
for (const k of ['HOME', 'NO_DISCOVERY', 'NO_UPDATE_CHECK', 'NO_AUTO_DAEMON', 'UPDATE_URL']) delete process.env[`ZENOBLUE_${k}`];
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
delete process.env.CCS_NO_AUTO_DAEMON;
const { ensureDaemon, ensureServe, stopAutoServe, autoServePidFile } = await import('../src/server/daemon.js');
const { servePort } = await import('../src/core/config.js');
const { spawn } = await import('node:child_process');
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// stand-in for bin/domek.js: records its argv and one env variable, then exits
const script = path.join(tmp, 'fake-ccs.mjs');
const marker = path.join(tmp, 'marker.json');
fs.writeFileSync(script, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(2), probe: process.env.CCS_PROBE || null }));\n`);

test('ensureDaemon spawns the given execPath with the given env', async () => {
  const pid = ensureDaemon(script, { execPath: process.execPath, env: { ...process.env, CCS_PROBE: 'yes' } });
  assert.ok(pid > 0);
  const keep = setInterval(() => {}, 1000); // the child is detached (unref)
  // the marker is parsed in the loop: it may exist but still be empty (being written)
  let got = null;
  for (const end = Date.now() + 15000; !got && Date.now() < end; ) {
    await new Promise((ok) => setTimeout(ok, 100));
    try {
      got = JSON.parse(fs.readFileSync(marker, 'utf8'));
    } catch {}
  }
  clearInterval(keep);
  assert.ok(got, 'the spawned stand-in wrote its marker');
  assert.deepEqual(got.argv, ['daemon', '--background']);
  assert.equal(got.probe, 'yes');
});

// a domek serve (the owner of the shared sessions) is kept running by the daemon and the app
const serveScript = path.join(tmp, 'fake-serve.mjs');
const serveMarker = path.join(tmp, 'serve-marker.json');
fs.writeFileSync(serveScript, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(serveMarker)}, JSON.stringify({ argv: process.argv.slice(2) }));\n`);
const writeGlobal = (o) => {
  fs.mkdirSync(process.env.CCS_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.CCS_HOME, 'config.json'), JSON.stringify(o));
};

test('ensureServe: starts zenobot serve on 127.0.0.1 and the servePort when none hosts the sessions', async () => {
  writeGlobal({ servePort: 45678 });
  const pid = ensureServe(serveScript, { execPath: process.execPath, find: () => null });
  assert.ok(pid > 0);
  const keep = setInterval(() => {}, 1000);
  for (let i = 0; i < 50 && !fs.existsSync(serveMarker); i++) await new Promise((ok) => setTimeout(ok, 100));
  clearInterval(keep);
  assert.deepEqual(JSON.parse(fs.readFileSync(serveMarker, 'utf8')).argv, ['serve', '--quiet', '--host', '127.0.0.1', '--port', '45678']);
  assert.equal(fs.readFileSync(autoServePidFile(), 'utf8').trim(), String(pid));
  // a serve that is not ours (or already gone) is never stopped
  assert.equal(stopAutoServe(() => ({ pid: process.pid + 100000 })), false);
  assert.equal(stopAutoServe(() => null), false);
});

test('ensureServe: a running serve is never doubled; "autoServe": false and CCS_NO_AUTO_DAEMON turn it off', () => {
  writeGlobal({});
  fs.rmSync(serveMarker, { force: true });
  assert.equal(ensureServe(serveScript, { execPath: process.execPath, find: () => ({ pid: 4242, sock: '/x' }) }), 4242);
  writeGlobal({ autoServe: false });
  assert.equal(ensureServe(serveScript, { execPath: process.execPath, find: () => null }), null);
  writeGlobal({ autoDaemon: false }); // no background processes at all
  assert.equal(ensureServe(serveScript, { execPath: process.execPath, find: () => null }), null);
  writeGlobal({});
  process.env.CCS_NO_AUTO_DAEMON = '1';
  try {
    assert.equal(ensureServe(serveScript, { execPath: process.execPath, find: () => null }), null);
  } finally {
    delete process.env.CCS_NO_AUTO_DAEMON;
  }
  assert.equal(fs.existsSync(serveMarker), false);
});

test('servePort: the configured port, 0 = any free port, nonsense → 7788', () => {
  writeGlobal({ servePort: 7790 });
  assert.equal(servePort(), 7790);
  writeGlobal({ servePort: 0 });
  assert.equal(servePort(), 0);
  writeGlobal({ servePort: 'abc' });
  assert.equal(servePort(), 7788);
  writeGlobal({ servePort: 70000 });
  assert.equal(servePort(), 7788);
  writeGlobal({});
  assert.equal(servePort(), 7788);
});

test('zenobot daemon starts a zenobot serve that hosts the shared sessions (local socket, 127.0.0.1, token)', async () => {
  const home = path.join(tmp, 'home-e2e');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ servePort: 0, hooksPort: 0 })); // any free ports – never 7788/7789
  const env = { ...process.env, CCS_HOME: home, ZENOBLUE_HOME: home, CCS_NO_DISCOVERY: '1', CCS_CLAUDE_BIN: '/usr/bin/true' };
  delete env.CCS_NO_AUTO_DAEMON;
  delete env.ZENOBLUE_NO_AUTO_DAEMON;
  const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..', 'bin', 'domek.js');
  const d = spawn(process.execPath, [bin, 'daemon', '--quiet'], { env, stdio: 'ignore' });
  const info = path.join(home, 'serve.json');
  let got = null;
  try {
    for (const end = Date.now() + 30000; !got && Date.now() < end; ) {
      await new Promise((ok) => setTimeout(ok, 100));
      try {
        got = JSON.parse(fs.readFileSync(info, 'utf8'));
      } catch {}
    }
    assert.ok(got, 'serve.json written by the started serve');
    assert.equal(got.host, '127.0.0.1');
    assert.ok(got.port > 0 && got.port !== 7788);
    assert.ok(fs.existsSync(got.sock));
    assert.equal(fs.statSync(got.sock).mode & 0o777, 0o600);
    assert.equal(Number(fs.readFileSync(path.join(home, 'serve-auto.pid'), 'utf8')), got.pid);
    // the token is required on the TCP port, also on 127.0.0.1
    const r = await fetch(`http://127.0.0.1:${got.port}/api/snapshot`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${got.port}` }, body: '[]' });
    assert.equal(r.status, 401);
  } finally {
    d.kill('SIGTERM');
    let auto = null;
    try {
      auto = Number(fs.readFileSync(path.join(home, 'serve-auto.pid'), 'utf8'));
    } catch {}
    const pids = [...new Set([got?.pid, auto].filter(Boolean))];
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    }
    // wait until the daemon and its serve are gone: on SIGTERM they still write (logs/) into home-e2e, which the
    // after() hook removes – a race that failed the whole file with ENOTEMPTY
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const dGone = d.exitCode !== null || d.signalCode !== null ? Promise.resolve() : new Promise((ok) => d.once('exit', ok));
    await Promise.race([dGone, new Promise((ok) => setTimeout(ok, 15000))]);
    for (const end = Date.now() + 15000; pids.some(alive) && Date.now() < end; ) await new Promise((ok) => setTimeout(ok, 100));
    for (const pid of [d.pid, ...pids].filter(alive)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
});

test('ensureDaemon is a no-op with CCS_NO_AUTO_DAEMON', () => {
  process.env.CCS_NO_AUTO_DAEMON = '1';
  try {
    assert.equal(ensureDaemon(script, { execPath: process.execPath }), null);
  } finally {
    delete process.env.CCS_NO_AUTO_DAEMON;
  }
});
