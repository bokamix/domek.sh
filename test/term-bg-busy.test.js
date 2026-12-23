// 237: a live Claude terminal whose background sub-agent / command still works after its Stop hook ("Waiting for 1
// background agent to finish") is working – sidebar, notch, Active – and the Inbox does not say "waiting for you"
// until that work ended. Fake node-pty, the real hook script, synthetic transcripts in a temporary CLAUDE_CONFIG_DIR.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-term-bg-')));
const fake = path.join(tmp, 'fake-claude.sh');
fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n');
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CCS_INBOX_WAIT_MS = '0'; // "waiting for you" right after the end of a turn
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');

const approve = await import('../src/guards/approve.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { createTermHost } = await import('../src/sessions/terminal.js');
const { bgBusy } = await import('../src/bg/index.js');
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
function fakePty() {
  const procs = [];
  return {
    procs,
    spawn(file, args) {
      const p = { pid: 920000 + procs.length, file, args, writes: [], data: null, exit: null, onData(fn) { p.data = fn; }, onExit(fn) { p.exit = fn; }, write(d) { p.writes.push(d); }, resize() {}, kill() { p.exit?.({ exitCode: 0, signal: 1 }); }, emit(d) { p.data?.(d); } };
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

const A1 = 'a540b59bccef19ab3';
const jl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const iso = (ms) => new Date(ms).toISOString();
/** The transcript of a terminal's conversation: a prompt, a background Agent call and its launch. */
function transcript(dir, sid, t0) {
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'));
  const sb = path.join(folder, sid, 'subagents');
  fs.mkdirSync(sb, { recursive: true });
  const file = path.join(folder, `${sid}.jsonl`);
  const base = { cwd: dir, sessionId: sid, version: '2.1.353', isSidechain: false, userType: 'external' };
  const add = (lines, f = file) => fs.appendFileSync(f, jl(lines));
  add([
    { ...base, type: 'user', timestamp: iso(t0), message: { role: 'user', content: 'go' } },
    { ...base, type: 'assistant', timestamp: iso(t0 + 1000), message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: { description: 'x', subagent_type: 'general-purpose', prompt: 'p', run_in_background: true } }] } },
    { ...base, type: 'user', timestamp: iso(t0 + 2000), toolUseResult: { isAsync: true, status: 'async_launched', agentId: A1, description: 'x' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_A', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] } },
    { ...base, type: 'assistant', timestamp: iso(t0 + 3000), message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Zlecone, czekam na raport.' }] } },
  ]);
  const agentFile = path.join(sb, `agent-${A1}.jsonl`);
  add([{ cwd: dir, sessionId: sid, isSidechain: true, agentId: A1, type: 'user', timestamp: iso(t0 + 2000), message: { role: 'user', content: 'task' } }], agentFile);
  const meta = (m = {}) => fs.writeFileSync(path.join(sb, `agent-${A1}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: 'x', requestShape: 'background', toolUseId: 'toolu_A', ...m }));
  meta();
  return {
    agentFile,
    meta,
    /** the sub-agent's end as Claude Code writes it (a notice; the session was idle) */
    finish: (at) => {
      const n = `<task-notification>\n<task-id>${A1}</task-id>\n<tool-use-id>toolu_A</tool-use-id>\n<status>completed</status>\n<summary>Agent "x" finished</summary>\n</task-notification>`;
      add([{ type: 'queue-operation', operation: 'enqueue', timestamp: iso(at), sessionId: sid, content: n }, { ...base, type: 'user', timestamp: iso(at), origin: { kind: 'task-notification' }, message: { role: 'user', content: n } }]);
      meta({ finished: true });
    },
  };
}

function setup(opts = {}) {
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  const pty = fakePty();
  const host = createTermHost(pty, hub, { bgLookMs: 0, ...opts });
  const dir = project();
  const r = host.open('page-1', () => {}, dir, 'session', 'claude', { cols: 80, rows: 24 });
  assert.equal(r.ok, true, r.error);
  const info = host.terms.info(r.id);
  assert.ok(info.sessionId, 'a claude terminal starts with --session-id');
  const settings = path.join(approve.approvalDir(info.approvals), 'settings.json');
  const row = () => host.terms.list().find((x) => x.id === r.id);
  const state = () => data.activeView(hub, host.terms.list()).active.find((x) => x.pty === r.id)?.state;
  return { hub, pty, host, dir, id: r.id, info, settings, row, state };
}

test('Stop while a background sub-agent works: busy and no "waiting for you"; its notice ends both', async () => {
  const t = setup();
  const now = Date.now();
  const tr = transcript(t.dir, t.info.sessionId, now - 120_000);
  fs.utimesSync(tr.agentFile, new Date(), new Date()); // it works: its file moves
  await runHook(t.settings, 'UserPromptSubmit', { session_id: t.info.sessionId, hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  assert.equal(t.row().busy, true);
  // the main agent ends its turn; the sub-agent goes on
  await runHook(t.settings, 'Stop', { session_id: t.info.sessionId, hook_event_name: 'Stop', last_assistant_message: 'Zlecone, czekam na raport.' });
  await sleep(5);
  assert.ok(approve.readTurn(t.info.approvals), 'Stop wrote turn.json');
  assert.equal(approve.readPrompt(t.info.approvals), null, 'and removed prompt.json');
  assert.equal(t.row().busy, true, 'a background sub-agent = working');
  assert.equal(t.row().waiting, null, 'no "waiting for you" while it works');
  assert.equal(t.state(), 'working', 'Active / notch: working');

  // a sub-agent from the same terminal's hook (agent_id) changes nothing
  await runHook(t.settings, 'Stop', { session_id: t.info.sessionId, agent_id: A1, hook_event_name: 'Stop' });
  assert.equal(t.row().busy, true);

  // its notice: done – and the Inbox clock counts from that moment
  tr.finish(Date.now());
  await sleep(5);
  const r = t.row();
  assert.equal(r.busy, false, 'the sub-agent ended');
  assert.ok(r.waiting, 'waiting for you once the background work ended');
  assert.ok(Date.parse(r.waiting.since) > Date.parse(approve.readTurn(t.info.approvals).at), 'since: the end of the background work, not the old Stop');
  // the notice's own turn (maybe without UserPromptSubmit): its first tool call makes it busy – no ping with the old text
  await sleep(5);
  await runHook(t.settings, 'PreToolUse', { session_id: t.info.sessionId, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/x' } });
  t.pty.procs[0].emit('spinner');
  assert.equal(t.row().busy, true, 'the notice turn runs');
  assert.equal(t.row().waiting, null, 'no "waiting for you" during it');
  // …and ends with Stop: a newer turn.json
  await sleep(5);
  await runHook(t.settings, 'Stop', { session_id: t.info.sessionId, hook_event_name: 'Stop', last_assistant_message: 'Raport przyszedł.' });
  assert.match(t.row().waiting.text, /Raport/);
  t.host.kill('page-1', t.id);
});

test('a sub-agent that hangs without a notice (its file quiet past STALE_LIVE_MS) does not keep the session working', async () => {
  const t = setup();
  const old = Date.now() - 40 * 60_000;
  const tr = transcript(t.dir, t.info.sessionId, old);
  fs.utimesSync(tr.agentFile, new Date(old), new Date(old));
  await runHook(t.settings, 'Stop', { session_id: t.info.sessionId, hook_event_name: 'Stop', last_assistant_message: 'x' });
  assert.equal(t.row().busy, false);
  assert.ok(t.row().waiting, 'waiting for you as before');
  t.host.kill('page-1', t.id);
});

test('no transcript (yet): unchanged – Stop = done', async () => {
  const t = setup();
  await runHook(t.settings, 'UserPromptSubmit', { session_id: t.info.sessionId, hook_event_name: 'UserPromptSubmit', prompt: 'go' });
  assert.equal(t.row().busy, true);
  await runHook(t.settings, 'Stop', { session_id: t.info.sessionId, hook_event_name: 'Stop', last_assistant_message: 'x' });
  assert.equal(t.row().busy, false);
  assert.ok(t.row().waiting);
  t.host.kill('page-1', t.id);
});

test('the look-up is throttled (bgLookMs) and an idle session with background work is not put to sleep', async () => {
  let calls = 0;
  const busyBg = [{ kind: 'subagent', state: 'running', background: true, steps: 3 }];
  let bg = busyBg;
  const t = setup({ bgLookMs: 100, bgLook: () => (calls++, bg), idleMs: () => 40, startGraceMs: 40 });
  t.pty.procs[0].emit('hello'); // started: printed something
  await runHook(t.settings, 'Stop', { session_id: t.info.sessionId, hook_event_name: 'Stop', last_assistant_message: 'x' });
  const c0 = calls;
  for (let i = 0; i < 5; i++) assert.equal(t.row().busy, true);
  assert.ok(calls - c0 <= 1, 'at most one look per bgLookMs');
  await sleep(300); // well past idleMs
  assert.ok(t.row() && !t.row().sleeping, 'not put to sleep / closed while its sub-agent works');
  // its work ended: the next look lets it idle out as before
  bg = [];
  await sleep(400);
  const r = t.row();
  assert.ok(!r || r.sleeping, 'idle again once the background work ended');
  if (r) t.host.kill('page-1', t.id);
});

test('bgBusy: which background tasks keep a session working', () => {
  const sub = { kind: 'subagent', state: 'running', background: true, steps: 2 };
  assert.equal(bgBusy([sub]), true);
  assert.equal(bgBusy([{ ...sub, state: 'waiting' }]), true, 'waiting on its own background work (109)');
  assert.equal(bgBusy([{ ...sub, steps: null }]), false, 'no file: nothing would ever make it stale');
  assert.equal(bgBusy([{ ...sub, background: false }]), false, 'a foreground call is the turn itself');
  for (const state of ['done', 'error', 'stopped', 'unknown']) assert.equal(bgBusy([{ ...sub, state }]), false, state);
  assert.equal(bgBusy([{ kind: 'shell', state: 'running', background: true, startedAt: '2026-12-20T10:00:00.000Z' }]), true, 'a background command');
  assert.equal(bgBusy([{ kind: 'shell', state: 'running', background: true, startedAt: null }]), false, 'no start, no file: could never go stale');
  assert.equal(bgBusy([{ kind: 'monitor', state: 'running', background: true, endless: true }]), false, 'a persistent Monitor');
  assert.equal(bgBusy([{ kind: 'monitor', state: 'running', background: true }]), false, 'a Monitor with a limit');
  assert.equal(bgBusy([{ kind: 'cron', state: 'scheduled', endless: true }]), false, 'a cron job');
  assert.equal(bgBusy(null), false);
});
