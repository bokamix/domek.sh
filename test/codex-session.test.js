// OpenAI Codex CLI live sessions (187 e2): the rollout parser ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl →
// Messages entries), finding a live terminal's thread, a New session in a PTY of `domek serve` with a fake interactive
// codex (DOMEK_CODEX_BIN) and a fake CODEX_HOME, Messages, the history entry, Continue (`codex resume <id>`), "Open
// session" of an automation run (a Codex PTY, not Claude), MCP start_session (`codex -- <prompt>`), the Agents
// entry. Never the real codex / claude; temporary CCS_HOME.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-codex-sess-')));
const codexHome = path.join(tmp, 'codex-home');
fs.mkdirSync(codexHome, { recursive: true });

// an interactive codex: prints its argv; `resume <id>` continues that thread's file, `fork <id>` copies it into a new
// thread; a prompt argument (after "--") is the first turn; the first typed line (or the prompt) creates the thread's
// rollout (session_meta first) – every line is a turn (user message, a shell call with its output, an answer); "q" quits
const fakeCodex = path.join(tmp, 'fake-codex.mjs');
fs.writeFileSync(
  fakeCodex,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const a = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const day = path.join(home, 'sessions', String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
const ts = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + 'T' + pad(now.getHours()) + '-' + pad(now.getMinutes()) + '-' + pad(now.getSeconds());
const find = (id) => { for (const f of fs.readdirSync(day)) if (f.endsWith(id + '.jsonl')) return path.join(day, f); return null; };
fs.mkdirSync(day, { recursive: true });
let file = null;
let id = null;
if (a[0] === 'resume') { id = a[1]; file = find(id); }
const line = (type, payload) => fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\\n');
const start = (extra = {}) => {
  id = randomUUID();
  file = path.join(day, 'rollout-' + ts + '-' + id + '.jsonl');
  line('session_meta', { id, timestamp: new Date().toISOString(), cwd: process.cwd(), originator: 'codex_cli_rs', cli_version: '0.0.0', source: 'cli', history_mode: 'legacy', ...extra });
  line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for ' + process.cwd() + '\\n\\n<INSTRUCTIONS>\\nbe nice\\n</INSTRUCTIONS>' }] });
  line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\\n  <cwd>' + process.cwd() + '</cwd>\\n</environment_context>' }] });
};
if (a[0] === 'fork') {
  const parent = find(a[1]);
  const old = fs.readFileSync(parent, 'utf8').split('\\n').filter(Boolean).slice(1);
  start({ forked_from_id: a[1] });
  for (const l of old) fs.appendFileSync(file, l + '\\n');
}
process.stdin.setRawMode?.(true);
process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
const turn = (text) => {
  if (!file) start();
  line('event_msg', { type: 'task_started', turn_id: 't' });
  line('turn_context', { cwd: process.cwd(), model: 'gpt-5-codex', approval_policy: 'on-request' });
  line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  if (text === 'hang') return;
  line('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] });
  line('response_item', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'] }), call_id: 'call_' + text.length });
  line('response_item', { type: 'function_call_output', call_id: 'call_' + text.length, output: JSON.stringify({ output: 'all tests pass', metadata: { exit_code: 0 } }) });
  line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'echo: ' + text }] });
  line('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 40, total_tokens: 340 } } });
  line('event_msg', { type: 'task_complete', turn_id: 't', last_agent_message: 'echo: ' + text });
};
const di = a.indexOf('--');
if (di >= 0 && a[di + 1] != null) turn(a[di + 1]);
let buf = '';
process.stdin.on('data', (b) => {
  buf += String(b);
  let i;
  while ((i = buf.search(/[\\r]/)) >= 0) {
    const cmd = buf.slice(0, i).replace(/\\x1b\\[20[01]~/g, '').trim();
    buf = buf.slice(i + 1);
    if (cmd === 'q') process.exit(0);
    if (cmd) turn(cmd);
  }
});
`,
);
fs.chmodSync(fakeCodex, 0o755);
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'fake summary', steps: [], files: [], todo: [] } })));
`,
);
fs.chmodSync(fakeClaude, 0o755);

Object.assign(process.env, {
  CCS_CLAUDE_BIN: fakeClaude,
  ZENOBLUE_CODEX_BIN: fakeCodex,
  DOMEK_EXPERIMENTAL_CODEX: '1', // 189: Codex is hidden without the flag
  CODEX_HOME: codexHome,
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
  HERMES_HOME: path.join(tmp, 'no-hermes'),
  ZENOBLUE_AGY_HOME: path.join(tmp, 'no-agy'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
  SHELL: '/bin/sh',
  ZENOBLUE_INBOX_WAIT_MS: '0',
  ZENOBLUE_INBOX_POLL_MS: '100',
});
delete process.env.CCS_NO_PTY;
delete process.env.CCS_TERMINAL_IDLE_MS;
delete process.env.CODEX_API_KEY;

const live = await import('../src/agents/codex-live.js');
const { chatEntries } = await import('../src/sessions/chat.js');
const { loadPty, messagesSource, createTermHost } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns, saveRun } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');
const appdata = await import('../src/appdata.js');
const agents = await import('../src/agents/agents.js');

const keep = setInterval(() => {}, 1000); // agent processes are unref'd – hold the event loop
const servers = [];
after(async () => {
  clearInterval(keep);
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const TOKEN = 'codex-session-token-1234567890abcdef';
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
// the upper bound of every wait (it ends as soon as the condition holds): on a loaded machine starting a process alone takes > 8 s
const LIMIT = 60_000;
async function until(fn, ms = LIMIT, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(40);
  }
}
const L = (type, payload) => ({ timestamp: '2026-12-13T10:00:00.000Z', type, payload });
const ID = '0199a213-81c0-7800-8aa1-bbab2a035a53';

test('rollout → Messages entries: injected context dropped, shell call + output, apply_patch, web search, tokens, model, turn state', () => {
  const lines = [
    L('session_meta', { id: ID, timestamp: '2026-12-13T10:00:00.000Z', cwd: '/p', source: 'cli' }),
    L('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions>…' }] }),
    L('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /p\n\n<INSTRUCTIONS>x</INSTRUCTIONS>' }] }),
    L('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>/p</cwd>\n</environment_context>' }] }),
    L('event_msg', { type: 'task_started', turn_id: '1' }),
    L('turn_context', { cwd: '/p', model: 'gpt-5-codex', effort: 'high' }),
    L('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the readme' }] }),
    L('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'hidden' }], encrypted_content: 'x' }),
    L('response_item', { type: 'function_call', name: 'shell', arguments: '{"command":["bash","-lc","ls -la"],"workdir":"/p"}', call_id: 'c1' }),
    L('response_item', { type: 'function_call_output', call_id: 'c1', output: '{"output":"README.md\\n","metadata":{"exit_code":0,"duration_seconds":0.1}}' }),
    L('response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', input: '*** Begin Patch\n*** Update File: README.md\n@@\n-a\n+b\n*** End Patch' }),
    L('response_item', { type: 'custom_tool_call_output', call_id: 'c2', output: 'Exit code: 1\nWall time: 0 seconds\nOutput:\npatch failed' }),
    L('response_item', { type: 'web_search_call', id: 'ws1', status: 'completed', action: { type: 'search', query: 'node zstd' } }),
    L('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done – README fixed.' }], phase: 'final_answer' }),
    L('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 } } }),
    L('event_msg', { type: 'task_complete', turn_id: '1', last_agent_message: 'Done – README fixed.' }),
  ];
  const t = live.fromCodexRollout(lines);
  assert.deepEqual(t.prompts, ['fix the readme']);
  assert.equal(t.model, 'gpt-5-codex');
  assert.deepEqual(t.tokens, { input: 1000, output: 50, cacheRead: 400 });
  assert.deepEqual(t.turn, { state: 'done', text: 'Done – README fixed.' });
  assert.equal(t.meta.id, ID);
  const e = chatEntries(t.events);
  assert.deepEqual(
    e.map((x) => [x.role || x.type, x.text || x.summary]),
    [
      ['user', 'fix the readme'],
      ['tool', 'ls -la'],
      ['tool', 'README.md'],
      ['tool', 'node zstd'],
      ['assistant', 'Done – README fixed.'],
    ],
  );
  assert.ok(!JSON.stringify(e).includes('AGENTS.md instructions'), 'no injected context');
  assert.ok(!JSON.stringify(e).includes('environment_context'));
  // a turn still running: the user's message (task_started, no task_complete) / an open call
  assert.equal(live.fromCodexRollout(lines.slice(0, 9)).turn.state, 'working');
  assert.equal(live.fromCodexRollout(lines.slice(0, 7)).turn.state, 'working');
  // older rollouts without task events: the answer after the last message ends the turn
  const old = lines.filter((l) => !(l.type === 'event_msg' && /^task_/.test(l.payload.type)));
  assert.equal(live.fromCodexRollout(old).turn.state, 'done');
  assert.equal(live.codexUserText([{ type: 'input_text', text: '<user_instructions>x</user_instructions>' }]), '');
});

function rollout(dir, { id, cwd, source = 'cli', startedAt = new Date(), lines = [], name } = {}) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = startedAt;
  const day = path.join(codexHome, 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
  fs.mkdirSync(day, { recursive: true });
  const f = path.join(day, name || `rollout-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}-${id}.jsonl`);
  fs.writeFileSync(f, [L('session_meta', { id, timestamp: d.toISOString(), cwd, source }), ...lines].map((l) => JSON.stringify(l)).join('\n') + '\n');
  return f;
}

test('finding threads: by id (newest file), by folder since a moment – never an exec (automation) thread or another folder; a paginated fork reads its parent', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'find-'));
  const other = fs.mkdtempSync(path.join(tmp, 'other-'));
  const since = Date.now() - 1000;
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  const c = '33333333-3333-4333-8333-333333333333';
  rollout(dir, { id: a, cwd: dir, source: 'exec' });
  rollout(dir, { id: b, cwd: other });
  const fc = rollout(dir, { id: c, cwd: dir, lines: [L('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'parent says hi' }] })] });
  live.clearCodexCache();
  assert.deepEqual(live.codexThreadsSince(dir, since).map((x) => x.id), [c]);
  assert.equal(live.findRollout(c), fc);
  assert.equal(live.findRollout('not-an-id'), null);
  // two terminals in one folder: the second never takes the first one's thread
  const i1 = { cwd: dir, codexSince: since };
  const i2 = { cwd: dir, codexSince: since };
  let found = null;
  i1.onConversation = (id) => (found = id);
  assert.equal(live.liveCodexThread(i1), c);
  assert.equal(found, c);
  assert.equal(live.liveCodexThread(i2), null);
  assert.equal(messagesSource({ agent: 'codex' }), 'codex');
  const none = live.codexSessionMessages({ cwd: other, codexSince: Date.now() + 60_000 }, 0);
  assert.equal(none.source, 'none');
  assert.match(none.reason, /first message/);
  // a paginated fork: its own file points at the parent's history (history_base) – the parent's lines come first
  const d = '44444444-4444-4444-8444-444444444444';
  const end = fs.statSync(fc).size;
  rollout(dir, { id: d, cwd: other, lines: [L('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'child goes on' }] })] });
  const fd = live.findRollout(d);
  const text = fs.readFileSync(fd, 'utf8').split('\n');
  const meta = JSON.parse(text[0]);
  meta.payload = { ...meta.payload, forked_from_id: c, history_mode: 'paginated', history_base: { thread_id: c, end_ordinal_exclusive: 2, end_byte_offset: end } };
  text[0] = JSON.stringify(meta);
  fs.writeFileSync(fd, text.join('\n'));
  assert.deepEqual(live.readCodexThread(d).prompts, ['parent says hi', 'child goes on']);
});

async function setup() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  servers.push(srv);
  return { dir, srv, hub };
}
async function page(srv) {
  const ws = await new Promise((ok, no) => {
    const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    w.on('open', () => ok(w));
    w.on('error', no);
  });
  const msgs = [];
  const out = new Map();
  ws.on('message', (m) => {
    const j = JSON.parse(String(m));
    msgs.push(j);
    if (j.t === 'pty:data') out.set(j.args[0], (out.get(j.args[0]) || '') + j.args[1]);
  });
  let req = 0;
  const call = async (t, args, extra = {}) => {
    const r = ++req;
    ws.send(JSON.stringify({ t, req: r, args, ...extra }));
    return until(() => msgs.find((m) => m.t === 'reply' && m.req === r)?.result, LIMIT, `reply to ${t}`);
  };
  return { call, send: (m) => ws.send(JSON.stringify(m)), text: (id) => out.get(id) || '', exited: (id) => msgs.find((m) => m.t === 'pty:exit' && m.args[0] === id), close: () => ws.close() };
}
const argvOf = (text) => JSON.parse(text.match(/ARGV (\[.*?\])/)[1]);

test('New session on Codex: plain `codex`, Messages from its rollout, the entry learns the thread, Continue = codex resume, Branch = codex fork', { skip }, async () => {
  const { dir, srv, hub } = await setup();
  const p = await page(srv);
  assert.ok(appdata.sessionAgentInfo(hub, dir).agents.some((a) => a.id === 'codex' && a.found));
  const r = await p.call('pty:open', [dir, 'session', 'codex', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.messages, 'codex');
  await until(() => p.text(r.id).includes('ARGV'), LIMIT, 'codex started');
  assert.deepEqual(argvOf(p.text(r.id)), []); // no sandbox / approval flags
  assert.equal((await p.call('pty:messages', [], { id: r.id, since: 0 })).source, 'none');
  p.send({ t: 'pty:write', id: r.id, d: 'fix the readme\r' });
  const m = await until(async () => {
    const x = await p.call('pty:messages', [], { id: r.id, since: 0 });
    return x?.source === 'codex' && x.entries.some((e) => e.role === 'assistant') && x;
  }, LIMIT, 'messages');
  assert.deepEqual(
    m.entries.map((e) => [e.role || e.type, e.text || e.summary]),
    [
      ['user', 'fix the readme'],
      ['tool', 'npm test'],
      ['assistant', 'echo: fix the readme'],
    ],
  );
  assert.equal(m.model, 'gpt-5-codex');
  const sid = m.sessionId;
  await until(() => listRuns(dir).find((x) => x.id === r.runId)?.sessionId === sid, LIMIT, 'entry sessionId');
  const act = appdata.activeView(hub, [{ id: r.id, dir, runId: r.runId, agent: 'codex', title: 'New session · 10:00', startedAt: Date.now(), lastAt: Date.now() }]);
  const row = act.active.find((x) => x.pty === r.id);
  assert.equal(row.agent, 'codex');
  assert.equal(row.title, 'fix the readme');
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), LIMIT, 'exit');
  const done = await until(() => {
    const x = listRuns(dir).find((y) => y.id === r.runId);
    return x?.status !== 'running' && x?.recap?.state === 'done' && x;
  }, LIMIT, 'closed entry');
  assert.equal(done.status, 'success');
  assert.equal(done.agent, 'codex');
  assert.equal(done.sessionId, sid);
  assert.equal(done.prompt, 'fix the readme');
  assert.equal(done.model, 'gpt-5-codex');
  assert.deepEqual(done.tokens, { input: 300, output: 40, cacheRead: 100 });

  // Continue: codex resume <thread>, the same entry, Messages shows the thread so far
  const c = await p.call('pty:open', [dir, 'continue', r.runId, { cols: 80, rows: 24 }]);
  assert.equal(c.ok, true, c.error);
  assert.equal(c.runId, r.runId);
  assert.equal(c.messages, 'codex');
  await until(() => p.text(c.id).includes('ARGV'), LIMIT, 'resumed');
  assert.deepEqual(argvOf(p.text(c.id)), ['resume', sid]);
  const cm = await p.call('pty:messages', [], { id: c.id, since: 0 });
  assert.equal(cm.source, 'codex');
  assert.ok(cm.entries.some((e) => e.text === 'fix the readme'));
  assert.equal(cm.working, false, 'nothing moved since this terminal started');
  p.send({ t: 'pty:write', id: c.id, d: 'q\r' });
  await until(() => p.exited(c.id), LIMIT, 'exit 2');
  await until(() => listRuns(dir).find((y) => y.id === r.runId)?.status !== 'running', LIMIT, 'closed again');

  // 185 Branch: codex fork <parent> – a new entry under the parent, its own (new) thread with the parent's history
  const b = await p.call('pty:open', [dir, 'branch', r.runId, { cols: 80, rows: 24 }]);
  assert.equal(b.ok, true, b.error);
  await until(() => p.text(b.id).includes('ARGV'), LIMIT, 'forked');
  assert.deepEqual(argvOf(p.text(b.id)), ['fork', sid]);
  const bm = await until(async () => {
    const x = await p.call('pty:messages', [], { id: b.id, since: 0 });
    return x?.source === 'codex' && x.sessionId && x;
  }, LIMIT, 'branch messages');
  assert.notEqual(bm.sessionId, sid);
  assert.ok(bm.entries.some((e) => e.text === 'fix the readme'), 'the parent history');
  const br = listRuns(dir).find((x) => x.id === b.runId);
  assert.equal(br.parentRunId, r.runId);
  p.send({ t: 'pty:write', id: b.id, d: 'q\r' });
  await until(() => p.exited(b.id), LIMIT, 'exit 3');
  p.close();
});

test('Open session of a Codex automation run is a Codex PTY (codex resume <thread>) with Codex Messages; MCP start_session = codex -- <prompt>', { skip }, async (t) => {
  const { dir, srv, hub } = await setup();
  const p = await page(srv);
  const thread = '55555555-5555-4555-8555-555555555555';
  rollout(dir, { id: thread, cwd: dir, source: 'exec', lines: [L('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'nightly report' }] }), L('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'report written' }] })] });
  live.clearCodexCache();
  const runId = '20261213-090000-t';
  saveRun(dir, { id: runId, scheduleId: 't', name: 'Nightly', trigger: 'schedule', agent: 'codex', command: fakeCodex, cwd: dir, sessionId: thread, status: 'success', startedAt: new Date(Date.now() - 60_000).toISOString(), finishedAt: new Date().toISOString(), prompt: 'nightly report' });
  const r = await p.call('pty:open', [dir, 'resume', runId, { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.messages, 'codex');
  await until(() => p.text(r.id).includes('ARGV'), LIMIT, 'codex resumed');
  assert.deepEqual(argvOf(p.text(r.id)), ['resume', thread]);
  const m = await p.call('pty:messages', [], { id: r.id, since: 0 });
  assert.equal(m.source, 'codex');
  assert.deepEqual(m.entries.map((e) => e.text), ['nightly report', 'report written']);
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), LIMIT, 'exit');

  // 040 e3 start_session with agent "codex": the prompt as `codex -- <prompt>` (a prompt starting with "-" stays one)
  const host = createTermHost(loadPty(), hub);
  t.after(() => host.killAll()); // a failed assertion must not leave its PTY alive: the file would never end
  const s = host.startMcp({ dir, agent: 'codex', prompt: '-plan the trip' });
  assert.equal(s.ok, true, s.error);
  const run = await until(() => listRuns(dir).find((x) => x.id === s.runId && x.sessionId), LIMIT, 'thread of the MCP session');
  assert.equal(run.via, 'mcp');
  // the rollout begins with session_meta (the thread id), the first message is written after it: wait for the message
  assert.equal(await until(() => live.codexFirstPrompt(run.sessionId), LIMIT, 'first message in the rollout'), '-plan the trip');
  host.terms.write(s.id, 'q\r');
  await until(() => !host.list().some((t) => t.id === s.id), LIMIT, 'mcp session ended');
  p.close();
});

test('Agents: Codex install (npm) and sign-in (codex login); signed in from auth.json, keyring → `codex login status`', async () => {
  assert.ok(agents.AGENT_SETUP.codex);
  const inst = agents.setupPlan('install', 'codex');
  assert.equal(inst.command, 'npm install -g @openai/codex');
  const login = agents.setupPlan('login', 'codex');
  assert.equal(login.command, `${fakeCodex} login`); // (the command of this test: DOMEK_CODEX_BIN)
  assert.ok(login.exec.args[1].includes(`exec ${fakeCodex} login`));
  const env = { CODEX_HOME: path.join(tmp, 'auth-home') };
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  assert.deepEqual(agents.codexSignIn(env).signedIn, false);
  fs.writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n');
  assert.equal(agents.codexSignIn(env).signedIn, null);
  fs.writeFileSync(path.join(env.CODEX_HOME, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'x' } }));
  assert.deepEqual(agents.codexSignIn(env), { signedIn: true, how: 'ChatGPT plan' });
  // `codex login status`: exit 0 → signed in, 1 → not (stderr line shown)
  const st = path.join(tmp, 'status-codex.mjs');
  fs.writeFileSync(st, `#!/usr/bin/env node\nconsole.error(process.argv.slice(2).join(' ') === 'login status' ? 'Logged in using ChatGPT' : 'usage');\nprocess.exit(process.argv[2] === 'login' ? 0 : 2);\n`);
  fs.chmodSync(st, 0o755);
  assert.deepEqual(await agents.agentLoginStatus(st, ['login', 'status'], { timeout: LIMIT }), { ok: true, text: 'Logged in using ChatGPT' });
  const no = path.join(tmp, 'status-no.mjs');
  fs.writeFileSync(no, `#!/usr/bin/env node\nconsole.error('Not logged in');\nprocess.exit(1);\n`);
  fs.chmodSync(no, 0o755);
  assert.deepEqual(await agents.agentLoginStatus(no, ['login', 'status'], { timeout: LIMIT }), { ok: false, text: 'Not logged in' });
  // the Agents screen lists it; no domek skill / MCP for Codex yet
  const list = await agents.agentsStatus();
  const cx = list.find((a) => a.id === 'codex');
  assert.ok(cx && cx.installed);
  assert.equal(cx.zeno, null);
  assert.match(agents.agentsFromFlag('codex').error, /unknown agent/);
  assert.ok(!agents.agentsFromFlag('all').ids.includes('codex'));
});
