// Engine with a fake `claude` (CCS_CLAUDE_BIN) – no real calls.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

// realpath: on macOS /var is a symlink to /private/var and the registry stores canonical paths
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-test-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (process.argv.includes('--json-schema')) {
    const ok = input.includes('echo:');
    console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: ok ? 'done' : 'error', summary: ok ? 'confirmed' : 'missing', steps: ['read input', 'echoed it'], suggestions: ok ? [] : ['be specific'] } }));
    return;
  }
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd() }));
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'echo: ' + input }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input, total_cost_usd: 0.01, num_turns: 1, session_id: sid, permission_denials: [] }));
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';

const { Engine } = await import('../src/core/engine.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns, loadState, saveState } = await import('../src/core/store.js');

function project(schedules) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules });
  return dir;
}

test('fires a due run within the grace window and records the result and session', async () => {
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'hi "quoted" -x' }]);
  const e = new Engine(dir, { mode: 'test' });
  // wait for the run's own `done` (process exit + history written), not for a fixed time – that was flaky under load
  const fired = [];
  const fire = e.fire.bind(e);
  e.fire = (...a) => {
    const r = fire(...a);
    fired.push(r.done);
    return r;
  };
  e.tick(new Date('2026-11-28T08:59:00')); // first sighting
  e.tick(new Date('2026-11-28T09:00:20'));
  assert.equal(e.active.size, 1);
  assert.equal(fired.length, 1);
  const keep = setInterval(() => {}, 1000); // the fake claude is detached (unref) – hold the event loop
  try {
    await fired[0];
  } finally {
    clearInterval(keep);
  }
  assert.equal(e.active.size, 0);
  const runs = listRuns(dir);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'success');
  assert.equal(runs[0].result, 'echo: hi "quoted" -x');
  assert.match(runs[0].sessionId, /^[0-9a-f-]{36}$/);
  // a second tick in the same minute does not fire again
  e.tick(new Date('2026-11-28T09:00:50'));
  assert.equal(listRuns(dir).length, 1);
  e.stop();
});

test('overdue runs are recorded as missed, without running', () => {
  const dir = project([{ id: 'b', name: 'B', schedule: 'codziennie 9:00', prompt: 'x' }]);
  const e = new Engine(dir, { mode: 'test' });
  e.tick(new Date('2026-11-25T12:00:00'));
  e.tick(new Date('2026-11-28T12:00:00'));
  const runs = listRuns(dir);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'missed');
  assert.equal(runs[0].missedCount, 3);
  assert.equal(e.active.size, 0);
  e.stop();
});

test('a second instance does not take over the lock', () => {
  const dir = project([{ id: 'c', name: 'C', schedule: 'every 5m', prompt: 'x' }]);
  const e1 = new Engine(dir, { mode: 'test' });
  e1.tick();
  assert.equal(e1.isOwner, true);
  // simulate another live process as the owner
  fs.writeFileSync(path.join(dataPathOf(dir), 'lock'), JSON.stringify({ pid: process.ppid, mode: 'daemon', heartbeat: new Date().toISOString() }));
  const e2 = new Engine(dir, { mode: 'test' });
  e2.tick();
  assert.equal(e2.isOwner, false);
  assert.equal(e2.lockInfo.mode, 'daemon');
  e1.stop();
  e2.stop();
});

test('invalid JSON: the last valid version is kept', () => {
  const dir = project([{ id: 'd', name: 'D', schedule: 'every 5m', prompt: 'x' }]);
  const e = new Engine(dir, { mode: 'test' });
  fs.writeFileSync(path.join(dir, 'domek.json'), '{ "schedules": [ ');
  e.reload();
  assert.match(e.configError, /invalid JSON/);
  assert.equal(e.schedules.length, 1);
  e.stop();
});

test('changing the schedule resets the marker (no false backlog)', () => {
  const dir = project([{ id: 'f', name: 'F', schedule: 'daily 9:00', prompt: 'x' }]);
  const e = new Engine(dir, { mode: 'test' });
  e.tick(new Date('2026-11-20T12:00:00'));
  const st = loadState(dir);
  saveState(dir, st);
  saveConfig(dir, { schedules: [{ id: 'f', name: 'F', schedule: 'daily 10:00', prompt: 'x' }] });
  e.reload();
  e.tick(new Date('2026-11-28T12:00:00'));
  assert.equal(listRuns(dir).length, 0);
  e.stop();
});

const { setTimeout: wait } = await import('node:timers/promises');
const keepAlive = setInterval(() => {}, 1000); // claude processes are detached (unref)
after(() => clearInterval(keepAlive));

test('after finishing, the verifier sets status done', async () => {
  const dir = project([{ id: 'v', name: 'V', schedule: 'every 5m', prompt: 'do something' }]);
  const e = new Engine(dir, { mode: 'test' });
  const { done } = e.runNow('v');
  const r = await done;
  assert.equal(r.status, 'success');
  assert.equal(r.verify.state, 'checking');
  let v;
  for (let i = 0; i < 30 && v?.state !== 'done'; i++) {
    await wait(200);
    v = listRuns(dir)[0].verify;
  }
  assert.equal(v.status, 'done');
  assert.equal(v.summary, 'confirmed');
  assert.deepEqual(v.steps, ['read input', 'echoed it']);
  assert.deepEqual(v.suggestions, []);
  e.stop();
});

test('verify: false – no verification', async () => {
  const dir = project([{ id: 'nv', name: 'NV', schedule: 'every 5m', prompt: 'x', verify: false }]);
  const e = new Engine(dir, { mode: 'test' });
  const r = await e.runNow('nv').done;
  assert.equal(r.verify, undefined);
  e.stop();
});

test('model typo: error and no firing', () => {
  const dir = project([{ id: 'm', name: 'M', schedule: 'daily 9:00', prompt: 'x', model: 'heiku' }]);
  const e = new Engine(dir, { mode: 'test' });
  assert.match(e.schedules[0].error, /unknown model "heiku"/);
  e.tick(new Date('2026-11-28T08:59:00'));
  e.tick(new Date('2026-11-28T09:00:10'));
  assert.equal(e.active.size, 0);
  assert.throws(() => e.runNow('m'), /unknown model/);
  e.stop();
});

const { registerProject, listProjects, unregisterProject, ignoredProjects, splitCommand, canon } = await import('../src/core/registry.js');
const { Hub, projectStats } = await import('../src/core/hub.js');
const { discoverProjects } = await import('../src/core/discover.js');

test('project registry and a hub running many folders', async () => {
  const a = project([{ id: 'a1', name: 'A1', schedule: 'every 5m', prompt: 'x' }]);
  const b = project([{ id: 'b1', name: 'B1', schedule: 'every 5m', prompt: 'y', verify: false }]);
  registerProject(a, { approve: true });
  registerProject(b, { approve: true });
  registerProject(a, { approve: true });
  assert.deepEqual(listProjects().slice(-2), [a, b]);
  const hub = new Hub({ mode: 'test' }).start();
  assert.ok(hub.engines.get(a)?.isOwner);
  assert.ok(hub.engines.get(b)?.isOwner);
  await hub.get(a).runNow('a1').done;
  const st = projectStats(a, hub.get(a));
  assert.equal(st.schedules, 1);
  assert.equal(st.runs, 1);
  unregisterProject(b, { approve: true });
  hub.sync();
  assert.equal(hub.engines.has(b), false);
  hub.stop();
});

test('custom command with arguments ("command" in domek.json)', async () => {
  const wrapper = path.join(tmp, 'wrapper.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nshift\nexec "${fake}" "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  assert.deepEqual(splitCommand('npx "a b" c'), ['npx', 'a b', 'c']);
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { command: `${wrapper} --extra`, schedules: [{ id: 'w', name: 'W', schedule: 'every 5m', prompt: 'via wrapper', verify: false }] });
  const e = new Engine(dir, { mode: 'test' });
  const r = await e.runNow('w').done;
  assert.equal(r.status, 'success');
  assert.equal(r.result, 'echo: via wrapper');
  assert.equal(r.command, `${wrapper} --extra`);
  e.stop();
});

test('discovery finds domek.json, skips node_modules and foreign files, respects hiding', async () => {
  const root = path.join(tmp, 'scan');
  const write = (rel, text) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  write('klient/repo-a/domek.json', '{"schedules":[]}');
  write('node_modules/pkg/domek.json', '{"schedules":[]}');
  write('notatki/domek.json', '{"other":"format"}');
  const deep = canon(path.join(root, 'klient/repo-a'));
  const opts = { force: true, spotlight: false, roots: [root] };

  const added = await discoverProjects(opts);
  assert.deepEqual(added, [deep]);
  assert.ok(listProjects().includes(deep));
  assert.ok(!listProjects().includes(canon(path.join(root, 'node_modules/pkg'))));
  assert.ok(!listProjects().includes(canon(path.join(root, 'notatki'))));

  // hidden by the user: not added back by discovery
  unregisterProject(deep, { approve: true });
  assert.ok(ignoredProjects().includes(deep));
  assert.deepEqual(await discoverProjects(opts), []);
  assert.ok(!listProjects().includes(deep));

  // explicit add restores it
  registerProject(deep, { approve: true });
  assert.ok(listProjects().includes(deep));
  assert.ok(!ignoredProjects().includes(deep));

  // file deleted → stays (a project needs no file); folder deleted → drops off the list on the next discovery
  fs.unlinkSync(path.join(deep, 'domek.json'));
  await discoverProjects(opts);
  assert.ok(listProjects().includes(deep));
  fs.rmSync(deep, { recursive: true });
  await discoverProjects(opts);
  assert.ok(!listProjects().includes(deep));
});
