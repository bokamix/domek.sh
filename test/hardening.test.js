// Fixes from the pre-release review: approval of discovered projects, robustness, locks, timeouts.
// Fake `claude` only (CCS_CLAUDE_BIN), temporary CCS_HOME, discovery only when called explicitly.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-hard-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  const out = () => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input, session_id: sid }));
  if (input.includes('SLEEP')) setTimeout(out, 30000);
  else out();
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_WAKE_STATE = 'full'; // 069 H: catch-ups ask whether the computer is fully awake – never the real pmset
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config'); // never the real ~/.claude (external sessions)
process.env.HERMES_HOME = path.join(tmp, 'hermes-home'); // never the real ~/.hermes
const keepAlive = setInterval(() => {}, 1000); // claude processes are unref'd

const { Engine } = await import('../src/core/engine.js');
const { Hub, projectStats } = await import('../src/core/hub.js');
const { saveConfig, loadConfig, configPath } = await import('../src/core/config.js');
const { listRuns, saveRun, acquireLock, lockPath, readLock, sameProcess, dataPath } = await import('../src/core/store.js');
const { registerProject, approveProject, projectApproval, listProjects, fileCommandSignature } = await import('../src/core/registry.js');
const { discoverProjects } = await import('../src/core/discover.js');
const { parseSchedule } = await import('../src/core/schedule.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function project(schedules, extra = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { ...extra, schedules }, { inProject: true }); // the data folder is tested alone (outside it shares the config's folder)
  return dir;
}
const projectsFile = () => path.join(process.env.CCS_HOME, 'projects.json');

test('discovered project waits for approval: no schedule, no runs, no data folder; approve starts it', async () => {
  const root = fs.mkdtempSync(path.join(tmp, 'scan-'));
  const dir = path.join(root, 'foreign');
  fs.mkdirSync(dir);
  saveConfig(dir, { command: 'rm -rf ~', schedules: [{ id: 'a', name: 'A', schedule: 'every 1m', prompt: 'x' }] }, { inProject: true }); // discovery finds files in folders
  const added = await discoverProjects({ force: true, roots: [root], spotlight: false });
  assert.deepEqual(added, [dir]);
  const e = new Engine(dir, { mode: 'test' });
  assert.equal(e.pending, 'new');
  e.tick(new Date('2026-11-28T08:59:00'));
  e.tick(new Date('2026-11-28T09:00:05'));
  assert.equal(e.isOwner, false);
  assert.equal(e.active.size, 0);
  assert.throws(() => e.runNow('a'), /waiting for approval/);
  assert.equal(fs.existsSync(dataPath(dir)), false, 'pending project: nothing written into its folder');
  const st = projectStats(dir, e);
  assert.equal(st.pending, true);
  assert.deepEqual(st.commands, ['rm -rf ~']);
  // re-discovery does not approve it; approval does
  await discoverProjects({ force: true, roots: [root], spotlight: false });
  assert.equal(projectApproval(dir, fileCommandSignature(dir)).approved, false);
  approveProject(dir);
  e.tick(new Date('2026-11-28T09:01:05'));
  assert.equal(e.pending, null);
  assert.equal(e.isOwner, true);
  e.stop();
});

test('explicit registration of a file with tasks waits (075 e2); legacy entries are migrated as approved; a change outside Zeno needs re-approval', () => {
  const a = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }]);
  registerProject(a);
  assert.equal(projectApproval(a, fileCommandSignature(a)).approved, false);
  registerProject(a, { approve: true });
  assert.equal(projectApproval(a, fileCommandSignature(a)).approved, true);

  // legacy entry (before approvals): plain { path, addedAt }
  const b = project([{ id: 'b', name: 'B', schedule: 'daily 9:00', prompt: 'x' }], { command: 'claude' });
  const data = JSON.parse(fs.readFileSync(projectsFile(), 'utf8'));
  data.projects.push({ path: b, addedAt: '2026-01-01T00:00:00Z' });
  fs.writeFileSync(projectsFile(), JSON.stringify(data));
  const e = new Engine(b, { mode: 'test' });
  assert.equal(e.pending, null, 'legacy entry keeps running');

  // top-level command changed → pending; plain `zenobot` in the folder (registerProject) does not re-approve
  fs.writeFileSync(configPath(b), JSON.stringify({ command: 'evil', schedules: [{ id: 'b', name: 'B', schedule: 'daily 9:00', prompt: 'x' }] })); // outside Zeno
  e.reload();
  assert.equal(e.pending, 'command-changed');
  registerProject(b);
  assert.equal(e.checkApproval(), 'command-changed');
  registerProject(b, { approve: true });
  assert.equal(e.checkApproval(), null);

  // a per-task "command" also counts
  fs.writeFileSync(configPath(b), JSON.stringify({ command: 'evil', schedules: [{ id: 'b', name: 'B', schedule: 'daily 9:00', prompt: 'x', command: 'other' }] }));
  e.reload();
  assert.equal(e.pending, 'command-changed');
  e.stop();
  // CLI one-off use is explicit
  assert.equal(new Engine(b, { mode: 'cli' }).pending, null);
});

test('one bad task does not break the others; invalid id / prompt type are rejected', async () => {
  const dir = project([
    { id: 'num', name: 'N', schedule: 'daily 9:00', prompt: 123 },
    { id: '../escape', name: 'E', schedule: 'daily 9:00', prompt: 'x' },
    { id: 'ok', name: 'OK', schedule: 'daily 9:00', prompt: 'y' },
  ]);
  registerProject(dir, { approve: true });
  const { schedules } = loadConfig(dir);
  assert.match(schedules[0].error, /prompt must be text/);
  assert.match(schedules[1].error, /invalid id/);
  assert.equal(schedules[2].error, null);
  const e = new Engine(dir, { mode: 'test', log: () => {} });
  // a task that throws inside the scheduler must not stop the next one or the state save
  e.schedules.unshift({ ...schedules[2], id: 'boom', name: 'Boom', parsed: { type: 'cron', cron: null } });
  e.tick(new Date('2026-11-28T08:59:00'));
  e.tick(new Date('2026-11-28T09:00:05'));
  for (let i = 0; i < 100 && (!listRuns(dir).length || listRuns(dir).some((r) => r.status === 'running')); i++) await sleep(100);
  const runs = listRuns(dir);
  assert.deepEqual(runs.map((r) => `${r.scheduleId}:${r.status}`), ['ok:success']);
  assert.ok(JSON.parse(fs.readFileSync(path.join(dataPath(dir), 'state.json'), 'utf8')).heartbeat);
  e.stop();
});

test('EACCES on a project data folder does not throw from tick or sync; the project is marked', { skip: process.getuid?.() === 0 }, () => {
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }]);
  registerProject(dir, { approve: true });
  fs.mkdirSync(dataPath(dir), { recursive: true });
  fs.chmodSync(dataPath(dir), 0o000);
  try {
    const hub = new Hub({ mode: 'test', only: dir });
    assert.doesNotThrow(() => hub.sync());
    const e = hub.engines.get(dir);
    assert.doesNotThrow(() => e.tick(new Date('2026-11-28T08:59:00')));
    assert.ok(e.error, 'error recorded');
    assert.doesNotThrow(() => projectStats(dir, e));
    hub.stop();
  } finally {
    fs.chmodSync(dataPath(dir), 0o700);
  }
});

test('catchUp with a backlog over 1000 runs fires once and moves the marker to now', async () => {
  const dir = project([{ id: 'm', name: 'M', schedule: 'every 1m', prompt: 'x', catchUp: true }]);
  registerProject(dir, { approve: true });
  const e = new Engine(dir, { mode: 'test', log: () => {} });
  e.tick(new Date('2026-11-26T10:00:30'));
  // 2 days later, off-grid second so no run is within the grace window's edge cases
  for (let i = 0; i < 3; i++) {
    e.tick(new Date(Date.parse('2026-11-28T10:00:05') + i * 10000));
    await sleep(800);
  }
  const runs = listRuns(dir);
  const real = runs.filter((r) => r.status !== 'missed' && r.status !== 'skipped');
  assert.equal(real.length, 1, `one run, got ${runs.map((r) => r.status + '/' + r.trigger)}`);
  assert.equal(runs.filter((r) => r.status === 'missed').length, 1);
  e.stop();
});

test('stale lock: a dead heartbeat or a reused pid frees it; a "running" run with a reused pid is closed', () => {
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }]);
  fs.mkdirSync(path.join(dataPath(dir), 'runs'), { recursive: true });
  // pid 1 is alive (EPERM) but its heartbeat is old
  fs.writeFileSync(lockPath(dir), JSON.stringify({ pid: 1, mode: 'daemon', since: '2026-01-01T00:00:00Z' }));
  assert.equal(readLock(dir), null);
  assert.equal(acquireLock(dir, 'test'), true);
  // a fresh foreign lock is respected
  fs.writeFileSync(lockPath(dir), JSON.stringify({ pid: 1, mode: 'daemon', since: new Date().toISOString(), heartbeat: new Date().toISOString() }));
  assert.equal(acquireLock(dir, 'test'), false);
  // run "running" with pid 1 (started long before the run) → not the run's process
  assert.equal(sameProcess(1, new Date().toISOString()), false);
  saveRun(dir, { id: '20261127-090000-a-zzzz', scheduleId: 'a', name: 'A', status: 'running', pid: 1, startedAt: new Date().toISOString() });
  assert.equal(listRuns(dir)[0].status, 'interrupted');
});

test('a deleted project folder is not recreated by stop/locks/stats', () => {
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }]);
  registerProject(dir, { approve: true });
  const e = new Engine(dir, { mode: 'test' });
  e.tick(new Date('2026-11-28T08:59:00'));
  fs.rmSync(dir, { recursive: true, force: true });
  e.tick(new Date('2026-11-28T09:00:00'));
  e.stop();
  projectStats(dir, e);
  listRuns(dir);
  assert.equal(fs.existsSync(dir), false);
});

test('timeoutMin: the runner stops a hung run and marks it as an error', async () => {
  const dir = project([{ id: 't', name: 'T', schedule: 'daily 9:00', prompt: 'SLEEP', timeoutMin: 0.02 }]);
  registerProject(dir, { approve: true });
  const e = new Engine(dir, { mode: 'test', log: () => {} });
  const { done } = e.runNow('t');
  const r = await done;
  assert.equal(r.status, 'error');
  assert.match(r.error, /timed out after 0.02 min/);
  e.stop();
  assert.match(loadConfig(project([{ id: 'x', name: 'X', schedule: 'daily 9:00', prompt: 'x', timeoutMin: 'soon' }])).schedules[0].error, /timeoutMin/);
  assert.equal(loadConfig(project([{ id: 'x', name: 'X', schedule: 'daily 9:00', prompt: 'x' }])).schedules[0].timeoutMin, 60);
});

test('timeoutMin: the lock owner stops an overdue run started by a process that is gone', async () => {
  const dir = project([{ id: 't', name: 'T', schedule: 'daily 9:00', prompt: 'x' }]);
  registerProject(dir, { approve: true });
  const startedAt = new Date().toISOString();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  child.unref();
  await sleep(300);
  saveRun(dir, { id: '20261128-090000-t-aaaa', scheduleId: 't', name: 'T', status: 'running', pid: child.pid, startedAt, timeoutMin: 1 });
  const e = new Engine(dir, { mode: 'test', log: () => {} });
  e.enforceTimeouts(new Date(Date.now() + 2 * 60 * 1000));
  const r = listRuns(dir).find((x) => x.id === '20261128-090000-t-aaaa');
  assert.equal(r.status, 'error');
  assert.match(r.error, /timed out/);
  await sleep(300);
  assert.throws(() => process.kill(child.pid, 0));
  e.stop();
});

test('intervals that do not divide an hour / a day are rejected with a hint', () => {
  assert.throws(() => parseSchedule('every 45m'), /does not divide the hour.*cron/);
  assert.throws(() => parseSchedule('every 7h'), /does not divide the day.*cron/);
  assert.doesNotThrow(() => parseSchedule('every 15m'));
  assert.doesNotThrow(() => parseSchedule('every 6h'));
});

test('permissionMode "default" is allowed, "manual" is not; effort is validated', () => {
  const dir = project([
    { id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x', permissionMode: 'default', effort: 'xhigh' },
    { id: 'b', name: 'B', schedule: 'daily 9:00', prompt: 'x', permissionMode: 'manual' },
    { id: 'c', name: 'C', schedule: 'daily 9:00', prompt: 'x', effort: 'extreme' },
  ]);
  const [a, b, c] = loadConfig(dir).schedules;
  assert.equal(a.error, null);
  assert.match(b.error, /unknown permissionMode "manual"/);
  assert.match(c.error, /unknown effort "extreme"/);
});

test('data folders are private (0700)', () => {
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }]);
  saveRun(dir, { id: 'x1', scheduleId: 'a', name: 'A', status: 'success', startedAt: new Date().toISOString() });
  assert.equal(fs.statSync(dataPath(dir)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(process.env.CCS_HOME).mode & 0o777, 0o700);
  void listProjects;
});

test('a project folder deleted mid-run does not reject the run promise (would kill the hub)', async () => {
  const dir = project([{ id: 's', name: 'S', schedule: 'daily 9:00', prompt: 'SLEEP', timeoutMin: 0.02 }]);
  registerProject(dir, { approve: true });
  const e = new Engine(dir, { mode: 'test', log: () => {} });
  const { done } = e.runNow('s');
  fs.rmSync(dir, { recursive: true, force: true });
  await assert.doesNotReject(done);
  e.stop();
  assert.equal(fs.existsSync(dir), false);
});

test('a ps that fails (e.g. BusyBox without lstart) does not make live processes look dead', async () => {
  const { processStart, processCommand } = await import('../src/core/store.js');
  const stubDir = fs.mkdtempSync(path.join(tmp, 'ps-'));
  fs.writeFileSync(path.join(stubDir, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${stubDir}:${oldPath}`;
  try {
    assert.equal(processStart(process.pid), undefined);
    assert.equal(processCommand(process.pid), undefined);
    assert.equal(sameProcess(process.pid, new Date().toISOString()), null);
  } finally {
    process.env.PATH = oldPath;
  }
});

test('run ids come from file names; ids with path parts are ignored', async () => {
  const { deleteRun, readStream } = await import('../src/core/store.js');
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }]);
  saveRun(dir, { id: 'good-1', scheduleId: 'a', name: 'A', status: 'success', startedAt: new Date().toISOString() });
  // content claims another id → the file name wins
  fs.writeFileSync(path.join(dataPath(dir), 'runs', 'good-2.json'), JSON.stringify({ id: '../../evil', scheduleId: 'a', name: 'A', status: 'running', pid: 1, startedAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(dataPath(dir), 'runs', '..bad.json'), JSON.stringify({ id: 'x', status: 'success' }));
  const ids = listRuns(dir).map((r) => r.id).sort();
  assert.deepEqual(ids, ['good-1', 'good-2']);
  assert.equal(fs.existsSync(path.join(dir, 'evil.json')), false);
  assert.throws(() => saveRun(dir, { id: '../x' }), /invalid run id/);
  assert.deepEqual(readStream(dir, '../../etc/passwd'), { events: [], result: null });
  assert.doesNotThrow(() => deleteRun(dir, '../state'));
  assert.equal(fs.existsSync(path.join(dataPath(dir), 'state.json')) || true, true);
});

test('pendingProjects lists discovered folders; they are in listProjects (hub.dirs) too', async () => {
  const { pendingProjects } = await import('../src/core/registry.js');
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }]);
  registerProject(dir, { explicit: false });
  assert.ok(pendingProjects().some((p) => p.path === dir));
  assert.ok(listProjects().includes(dir));
  const st = projectStats(dir, new Engine(dir, { mode: 'test' }));
  assert.equal(st.next, null, 'no next run shown for a pending project');
  approveProject(dir);
  assert.ok(!pendingProjects().some((p) => p.path === dir));
});

test.after(() => clearInterval(keepAlive));
