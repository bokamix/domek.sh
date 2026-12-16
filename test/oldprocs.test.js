// after an update every daemon / serve still on old code is stopped (records with another stamp, pid files and
// the process list without a record = before 120); a serve without a record that has child processes (live sessions)
// is only stopped with force; `domek daemon stop` stops those from before 120 too; the short project list keeps its
// data when a read fails. Only stand-ins: `node <temporary code tree>/bin/domek.js daemon|serve` (DOMEK_CODE_DIR
// points there – the process list is searched only for that tree), a temporary CCS_HOME. No real process is touched.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-oldprocs-')));
for (const k of ['HOME', 'NO_DISCOVERY', 'NO_AUTO_DAEMON', 'CODE_DIR', 'CODE_CHECK_MS']) delete process.env[`ZENOBLUE_${k}`];
const home = path.join(tmp, 'home');
process.env.CCS_HOME = home;
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
fs.mkdirSync(home, { recursive: true });
const code = path.join(tmp, 'code');
fs.mkdirSync(path.join(code, 'src'), { recursive: true });
fs.mkdirSync(path.join(code, 'bin'), { recursive: true });
fs.writeFileSync(path.join(code, 'package.json'), JSON.stringify({ name: 'zenoblue', version: '1.0.0' }));
fs.writeFileSync(path.join(code, 'src', 'a.js'), 'exports.a = 1;\n');
// the stand-in: records itself (DUMMY_RECORD), starts a child (DUMMY_CHILD – a live session), ends on SIGTERM
const DUMMY = path.join(code, 'bin', 'domek.js');
fs.writeFileSync(
  DUMMY,
  `const fs = require('fs'); const path = require('path'); const { spawn } = require('child_process');
const home = process.env.CCS_HOME;
if (process.env.DUMMY_RECORD) {
  fs.mkdirSync(path.join(home, 'running'), { recursive: true });
  fs.writeFileSync(path.join(home, 'running', process.argv[2] + '-' + process.pid + '.json'), JSON.stringify({ kind: process.argv[2], pid: process.pid, startedAt: new Date().toISOString(), ...JSON.parse(process.env.DUMMY_RECORD) }));
}
let kid = null;
if (process.env.DUMMY_CHILD) kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
process.on('SIGTERM', () => { try { kid && kid.kill('SIGKILL'); } catch {} process.exit(0); });
setInterval(() => {}, 1000);
fs.writeFileSync(path.join(home, 'ready-' + process.pid), kid ? String(kid.pid) : '');
`,
);
process.env.CCS_CODE_DIR = code;

const cs = await import('../src/server/codestamp.js');
const op = await import('../src/server/oldprocs.js');
const { saveHistoryActivity, historyLastMs } = await import('../src/sessions/history-folders.js');
const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'domek.js');
const disk = cs.readStamp(code);
const kids = new Set();
after(() => {
  for (const pid of kids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(fn, ms = 15000) {
  const keep = setInterval(() => {}, 1000);
  try {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      const v = await fn();
      if (v) return v;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    return null;
  } finally {
    clearInterval(keep);
  }
}
/** A stand-in `node <code>/bin/domek.js <args>`; resolves once it is up: { pid, child }. */
async function dummy(args, { record = null, child = false } = {}) {
  const env = { ...process.env, DUMMY_RECORD: record ? JSON.stringify(record) : '', DUMMY_CHILD: child ? '1' : '' };
  const p = spawn(process.execPath, [DUMMY, ...args], { detached: true, stdio: 'ignore', env });
  p.unref();
  kids.add(p.pid);
  const ready = path.join(home, `ready-${p.pid}`);
  assert.ok(await until(() => fs.existsSync(ready)), 'the stand-in started');
  const c = Number(fs.readFileSync(ready, 'utf8')) || null;
  if (c) kids.add(c);
  return { pid: p.pid, child: c };
}
function run(args) {
  return new Promise((ok) => {
    const p = spawn(process.execPath, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (status) => ok({ status, stdout, stderr }));
  });
}
const clean = () => {
  for (const f of ['daemon.pid', 'serve-auto.pid', 'serve.json']) fs.rmSync(path.join(home, f), { force: true });
};

test('matchCommand: only this install (the script resolved through links), daemon / serve', () => {
  const link = path.join(tmp, 'zb');
  fs.symlinkSync(DUMMY, link);
  assert.deepEqual(op.matchCommand(`/usr/local/bin/node ${DUMMY} serve --port 7000`)?.kind, 'serve');
  assert.equal(op.matchCommand(`node ${link} daemon --background`)?.kind, 'daemon');
  assert.equal(op.matchCommand(`node /elsewhere/bin/domek.js serve`), null);
  assert.equal(op.matchCommand(`node ${DUMMY} list`), null);
});

test('findOldProcesses / stopOldProcesses: old record, pid file and process list without a record stop; current code, --dir and a risky serve stay', async () => {
  clean();
  const oldDaemon = await dummy(['daemon', '--background'], { record: { version: '0.9.0', hash: 'old0000000000000' } });
  const current = await dummy(['serve', '--port', '7001'], { record: { version: '1.0.0', hash: disk.hash, port: 7001 } });
  const autoOld = await dummy(['serve', '--quiet', '--port', '7002']); // before 120: no record, serve-auto.pid
  fs.writeFileSync(path.join(home, 'serve-auto.pid'), String(autoOld.pid));
  const manualOld = await dummy(['serve', '--port', '7003']); // before 120, another port, started by hand – no pid file
  const withSessions = await dummy(['serve', '--port', '7004'], { child: true });
  const slowStart = await dummy(['serve', '--port', '7008'], { record: { version: '0.9.1', hash: 'old0000000000001', port: 7008, startedAt: new Date(Date.now() + 20000).toISOString() } }); // recorded long after it started
  const service = await dummy(['serve', '--port', '7009'], { record: { version: '0.9.1', hash: 'old0000000000001', port: 7009, supervised: 'systemd' } });
  const helper = await dummy(['daemon', '--dir', tmp]); // an open TUI's helper
  const unrelated = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  unrelated.unref();
  kids.add(unrelated.pid);
  fs.writeFileSync(path.join(home, 'daemon.pid'), String(unrelated.pid));

  const found = op.findOldProcesses();
  const by = new Map(found.map((p) => [p.pid, p]));
  assert.equal(by.get(oldDaemon.pid)?.recorded, true);
  assert.equal(by.get(oldDaemon.pid)?.version, '0.9.0');
  assert.equal(by.get(autoOld.pid)?.how, 'serve-auto.pid');
  assert.equal(by.get(autoOld.pid)?.risky, false);
  assert.equal(by.get(manualOld.pid)?.how, 'process list');
  assert.equal(by.get(manualOld.pid)?.port, 7003);
  assert.equal(by.get(withSessions.pid)?.risky, true);
  assert.ok(by.get(withSessions.pid)?.children >= 1);
  for (const p of [current.pid, helper.pid, unrelated.pid]) assert.ok(!by.has(p), `pid ${p} is not old`);
  assert.equal(by.get(slowStart.pid)?.recorded, true, 'a record written after a slow start is not a reused pid');
  // `zb update` typed in a session of a serve: that serve is skipped with a note, never stopped from inside
  const inside = op.findOldProcesses({ self: withSessions.child }).find((p) => p.pid === withSessions.pid);
  assert.equal(inside?.ancestor, true);
  const fromInside = await op.stopOldProcesses({ force: true, pids: [withSessions.pid], find: () => [inside] });
  assert.match(fromInside.skipped[0]?.reason || '', /another terminal/);
  assert.equal(alive(withSessions.pid), true);
  assert.equal(found[0].kind, 'daemon', 'the daemon goes first');
  // no scan outside this code tree: with the home overridden and no code folder, the process list is not searched
  assert.equal(op.findOldProcesses({ scan: false }).some((p) => p.pid === manualOld.pid), false);

  const res = await op.stopOldProcesses();
  assert.deepEqual(res.stopped.map((p) => p.pid).sort(), [oldDaemon.pid, autoOld.pid, manualOld.pid, slowStart.pid].sort());
  assert.deepEqual(res.skipped.map((p) => p.pid), [service.pid], 'a systemd service is not stopped (it would not come back)');
  assert.deepEqual(res.risky.map((p) => p.pid), [withSessions.pid]);
  for (const p of [oldDaemon, autoOld, manualOld]) assert.equal(alive(p.pid), false);
  for (const p of [current, withSessions, helper]) assert.equal(alive(p.pid), true);
  assert.equal(alive(unrelated.pid), true, 'a pid file pointing elsewhere is never followed');
  assert.ok(op.stopLines(res).some((l) => /may end them/.test(l)));

  // the button / [y] answer: force, only that pid
  const forced = await op.stopOldProcesses({ force: true, pids: [withSessions.pid] });
  assert.deepEqual(forced.stopped.map((p) => p.pid), [withSessions.pid]);
  assert.equal(alive(withSessions.pid), false);
  for (const p of [current, helper, service]) process.kill(p.pid, 'SIGTERM');
  process.kill(unrelated.pid, 'SIGKILL');
  clean();
});

test('zenoblue daemon stop: a serve from before 120 (no record) goes too; one with sessions is left with a note (no terminal)', async () => {
  clean();
  const old = await dummy(['serve', '--port', '7005']);
  fs.writeFileSync(path.join(home, 'serve.json'), JSON.stringify({ pid: old.pid, port: 7005, host: '127.0.0.1', sock: path.join(tmp, 'nosock') }));
  const busy = await dummy(['serve', '--port', '7006'], { child: true });
  const current = await dummy(['serve', '--port', '7007'], { record: { version: '1.0.0', hash: 'whatever00000000', port: 7007 } }); // a record = 120+, not daemon stop's business
  // async: the stand-ins are children of this test – it must reap them while the command waits for them to go
  const r = await run([BIN, 'daemon', 'stop']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`stopped old serve pid ${old.pid} \\(port 7005, version unknown\\)`));
  assert.match(r.stdout, new RegExp(`serve pid ${busy.pid}.*live sessions`));
  assert.match(r.stdout, new RegExp(`left running – end its sessions, then: kill ${busy.pid}`));
  assert.equal(await until(() => !alive(old.pid)), true);
  assert.equal(alive(busy.pid), true);
  assert.equal(alive(current.pid), true);
  for (const p of [busy, current]) process.kill(p.pid, 'SIGTERM');
  clean();
});

test('update actions: after an update the old processes are stopped (log), a risky serve waits for stopOldProcesses()', async () => {
  // an npm install that is already up to date – runUpdate succeeds without touching anything
  const prefix = path.join(tmp, 'prefix');
  const app = path.join(prefix, 'lib', 'node_modules', 'zenoblue');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'zenoblue', version: '1.0.0' }));
  const tags = path.join(tmp, 'tags.json');
  fs.writeFileSync(tags, JSON.stringify({ latest: '1.0.0' }));
  process.env.ZENOBLUE_UPDATE_URL = tags;
  const calls = [];
  const risky = { pid: 4242, kind: 'serve', port: 7788, version: null, recorded: false, children: 2, risky: true, how: 'serve.json' };
  const stopOld = async (opts = {}) => {
    calls.push(opts);
    if (opts.force) return { stopped: [risky], risky: [], stillRunning: [], skipped: [] };
    return { stopped: [{ pid: 4141, kind: 'daemon', version: '0.9.0', recorded: true, how: 'record' }], risky: [risky], stillRunning: [], skipped: [] };
  };
  const { updateActions } = await import('../src/server/update-actions.js');
  const a = updateActions({ dir: app, mode: 'app', restart: () => {}, stopOld });
  const r = await a.runUpdate();
  delete process.env.ZENOBLUE_UPDATE_URL;
  assert.equal(r.ok, true, r.message);
  assert.match(r.log, /stopped old daemon pid 4141 \(code 0\.9\.0\)/);
  assert.deepEqual(r.risky.map((p) => p.pid), [4242]);
  assert.deepEqual((await a.updateStatus()).result.risky.map((p) => p.pid), [4242], 'a reloaded page still offers the button');
  const s = await a.stopOldProcesses();
  assert.equal(s.ok, true);
  assert.deepEqual(calls.at(-1), { force: true, pids: [4242] });
  assert.deepEqual((await a.updateStatus()).result.risky, []);
});

test('historyLastMs: a failed read keeps the last times; saveHistoryActivity does not overwrite a file it cannot read', { skip: process.getuid?.() === 0 }, () => {
  const file = path.join(home, 'history-activity.json');
  saveHistoryActivity(new Map([['/p/a', 1000], ['/p/b', 2000]]));
  const t0 = Date.now();
  assert.equal(historyLastMs('/p/a', t0), 1000);
  fs.chmodSync(file, 0o000);
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)); // looks changed
  assert.equal(historyLastMs('/p/a', t0 + 4000), 1000, 'unreadable → the last map, not an empty one');
  saveHistoryActivity(new Map([['/p/c', 3000]]));
  fs.chmodSync(file, 0o600);
  assert.equal(historyLastMs('/p/b', t0 + 8000), 2000, 'the file was not overwritten with only /p/c');
  saveHistoryActivity(new Map([['/p/c', 3000]]));
  assert.equal(historyLastMs('/p/c', t0 + 12000), 3000);
  assert.equal(historyLastMs('/p/a', t0 + 12000), 1000);
  fs.writeFileSync(file, '{"dirs": {"/p/a"'); // damaged
  assert.equal(historyLastMs('/p/a', t0 + 16000), 1000, 'a damaged file keeps the last good times');
  saveHistoryActivity(new Map([['/p/d', 4000]])); // a scan writes it again
  assert.equal(historyLastMs('/p/d', t0 + 20000), 4000);
});
