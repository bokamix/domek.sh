// 212: only the Claude terminal that really runs a turn is "working" – an idle claude keeps printing (its status line
// redraws), which used to light every session blue. Fake node-pty, the real hook script, temporary CCS_HOME.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-term-busy-')));
const fake = path.join(tmp, 'fake-claude.sh');
fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n');
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const approve = await import('../src/guards/approve.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { createTermHost } = await import('../src/sessions/terminal.js');
const data = await import('../src/appdata.js');

const hubs = [];
const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  for (const h of hubs) h.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  return dir;
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
/** A fake node-pty whose processes can print (emit). */
function fakePty() {
  const procs = [];
  return {
    procs,
    spawn(file, args) {
      const p = { pid: 910000 + procs.length, file, args, writes: [], data: null, exit: null, onData(fn) { p.data = fn; }, onExit(fn) { p.exit = fn; }, write(d) { p.writes.push(d); }, resize() {}, kill() { p.exit?.({ exitCode: 0, signal: 1 }); }, emit(d) { p.data?.(d); } };
      procs.push(p);
      return p;
    },
  };
}
function runHook(settingsFile, ev, stdin) {
  const cmd = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).hooks[ev][0].hooks[0].command;
  return new Promise((ok) => {
    const p = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'inherit'] });
    p.on('close', (code) => ok(code));
    p.stdin.end(JSON.stringify(stdin));
  });
}

test('three Claude terminals printing all the time (status line), one runs a turn → only that one is working; Esc and Stop end it', async () => {
  const dirs = [project(), project(), project()];
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  const pty = fakePty();
  const host = createTermHost(pty, hub);
  const ids = dirs.map((dir) => {
    const r = host.open('page-1', () => {}, dir, 'session', 'claude', { cols: 80, rows: 24 });
    assert.equal(r.ok, true, r.error);
    return r.id;
  });
  const settingsOf = (id) => path.join(approve.approvalDir(host.terms.info(id).approvals), 'settings.json');
  // every idle claude redraws its status line – output within the last second, all the time
  const redraw = () => pty.procs.forEach((p) => p.emit('\x1b[2K status line'));
  const states = () => {
    redraw();
    const act = data.activeView(hub, host.terms.list());
    return ids.map((id) => act.active.find((x) => x.pty === id)?.state);
  };
  await sleep(20);
  assert.deepEqual(states(), ['idle', 'idle', 'idle'], 'printing is not working');

  // the second one gets a prompt: only it works
  await runHook(settingsOf(ids[1]), 'UserPromptSubmit', { session_id: 's', hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  assert.deepEqual(states(), ['idle', 'working', 'idle']);
  // the projects' dots follow the same state (live-watch signature, the overview key)
  const live = host.terms.list().filter((x) => typeof x.busy === 'boolean');
  assert.equal(live.length, 3, 'every Claude terminal says busy true / false');
  assert.deepEqual(live.map((x) => x.busy), [false, true, false]);
  // an idle one's lastAt is not its last redraw (the list said "3s" all the time) – here: when it started
  await sleep(30);
  redraw();
  const idle0 = host.terms.list().find((x) => x.id === ids[0]);
  assert.equal(idle0.lastAt, idle0.startedAt, 'redraws are no activity');

  // a sub-agent's prompt says nothing about the terminal's turn
  await runHook(settingsOf(ids[0]), 'UserPromptSubmit', { session_id: 's', agent_id: 'a1', hook_event_name: 'UserPromptSubmit', prompt: 'sub' });
  assert.equal(states()[0], 'idle');

  // Esc interrupts the turn (claude runs no Stop hook then)
  host.write('page-1', ids[1], '\x1b');
  assert.equal(states()[1], 'idle', 'interrupted');
  // …but a tool call of the main conversation after it (an Esc that only closed a menu) says the turn still runs
  await sleep(5);
  await runHook(settingsOf(ids[1]), 'PreToolUse', { session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/x' } });
  assert.equal(states()[1], 'working', 'PreToolUse = a turn runs');
  host.write('page-1', ids[1], '\x03');
  assert.equal(states()[1], 'idle', 'Ctrl+C interrupts');
  // a sub-agent's tool call does not
  await runHook(settingsOf(ids[1]), 'PreToolUse', { session_id: 's', agent_id: 'a1', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/x' } });
  assert.equal(states()[1], 'idle', 'a sub-agent is not the turn');
  // idle_prompt (a turn interrupted without Stop, 60 s later) clears what is left
  await runHook(settingsOf(ids[2]), 'UserPromptSubmit', { session_id: 's', hook_event_name: 'UserPromptSubmit', prompt: 'x' });
  assert.equal(states()[2], 'working');
  await runHook(settingsOf(ids[2]), 'Notification', { session_id: 's', hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'waiting' });
  assert.equal(states()[2], 'idle', 'idle_prompt');

  // a new turn, then Stop: done (watched – no "waiting for you")
  await sleep(5);
  await runHook(settingsOf(ids[1]), 'UserPromptSubmit', { session_id: 's', hook_event_name: 'UserPromptSubmit', prompt: 'again' });
  assert.equal(states()[1], 'working');
  host.watch('page-1', ids[1]);
  await runHook(settingsOf(ids[1]), 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: 'Done.' });
  host.watch('page-1', ids[1]);
  assert.notEqual(states()[1], 'working', 'Stop ends the turn');
  for (const id of ids) host.kill('page-1', id);
});
