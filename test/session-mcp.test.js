// Agent sessions over the domek-control MCP server (src/session-mcp.js): start_session in a live terminal of
// `domek serve` (reached through its local socket – here a serve in this process), send_message / read_messages /
// wait_reply / answer, Claude's questions and permission questions (its hook, run as a real process), Hermes's clarify
// question (a fake look at its state.db), the chat fallback without a serve, the recursion guard and the hourly limit.
// Fake `claude` / `hermes` only (CCS_CLAUDE_BIN, DOMEK_HERMES_BIN), temporary CCS_HOME, no discovery. The terminal
// parts are skipped without node-pty.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-sessmcp-')));
const claudeDir = path.join(tmp, 'claude-config');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
if (a.includes('--json-schema') || a.includes('-p')) {
  // a summary, or one chat turn (claude -p --output-format stream-json)
  let input = '';
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    const out = (o) => console.log(JSON.stringify(o));
    if (a.includes('--json-schema')) return out({ type: 'result', subtype: 'success', structured_output: { summary: 'fake summary', steps: [], files: [], todo: [] } });
    input = input.replace(/\\n\\n\\[domek\\.sh\\][\\s\\S]*$/, '');
    const sid = at('--session-id') || at('--resume');
    out({ type: 'system', subtype: 'init', session_id: sid });
    out({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'secret thoughts' }] } });
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x/a.js' } }] } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } });
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'chat: ' + input }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'chat: ' + input, session_id: sid });
  });
} else {
  // interactive claude in a PTY: its first prompt is the argument after --session-id <id> ("--" first for "-…")
  const sid = at('--session-id');
  let first = a[a.indexOf('--session-id') + 2];
  if (first === '--') first = a[a.indexOf('--session-id') + 3];
  if (first === '--settings') first = null;
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const tr = path.join(d, sid + '.jsonl');
  const line = (o) => fs.appendFileSync(tr, JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), ...o }) + '\\n');
  const settings = a.includes('--settings') ? JSON.parse(fs.readFileSync(at('--settings'), 'utf8')) : null;
  process.stdin.setRawMode?.(true); // raw before the banner: keys typed right after it are never cooked (\\r → \\n)
  process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
  const hook = (ev, stdin) => new Promise((ok) => {
    const h = settings.hooks[ev][0].hooks[0];
    const p = spawn('/bin/sh', ['-c', h.command], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (b) => (out += b));
    p.on('close', () => ok(out));
    p.stdin.end(JSON.stringify({ session_id: sid, transcript_path: tr, cwd: process.cwd(), hook_event_name: ev, ...stdin }));
  });
  let n = 0;
  const ask = async (tool, input) => {
    const id = 'toolu_' + (++n);
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: tool, input }] } });
    const out = await hook('PermissionRequest', { permission_mode: 'default', tool_name: tool, tool_input: input });
    const dec = out ? JSON.parse(out).hookSpecificOutput.decision : { behavior: 'none' };
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } });
    return dec;
  };
  const turn = async (text) => {
    await hook('UserPromptSubmit', { prompt: text });
    line({ type: 'user', message: { role: 'user', content: text } });
    let reply = 'echo: ' + text;
    if (text.startsWith('question')) {
      const dec = await ask('AskUserQuestion', { questions: [{ question: 'Which DB?', header: 'DB', options: [{ label: 'Postgres', description: 'relational' }, { label: 'SQLite', description: 'a file' }], multiSelect: false }] });
      reply = 'picked: ' + JSON.stringify(dec.updatedInput?.answers || null);
    } else if (text.startsWith('ask ')) {
      const dec = await ask('Bash', { command: text.slice(4), description: 'test' });
      reply = 'permission: ' + dec.behavior;
    } else if (text.startsWith('slow')) await new Promise((ok) => setTimeout(ok, 1500));
    line({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden' }] } });
    line({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } });
    await hook('Stop', { last_assistant_message: reply });
  };
  let queue = Promise.resolve();
  if (first) queue = queue.then(() => turn(first));
  let buf = '';
  process.stdin.setRawMode?.(true);
  process.stdin.on('data', (b) => {
    buf += String(b);
    let i;
    while ((i = buf.search(/[\\r]/)) >= 0) {
      const cmd = buf.slice(0, i).replace(/\\x1b\\[20[01]~/g, '').trim();
      buf = buf.slice(i + 1);
      if (cmd === 'QUIT') process.exit(0);
      if (cmd) queue = queue.then(() => turn(cmd));
    }
  });
}
`,
);
fs.chmodSync(fake, 0o755);
// a Hermes TUI: prints a banner, logs every key it gets
const hermesLog = path.join(tmp, 'hermes-keys.log');
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
process.stdin.setRawMode?.(true); // raw before the banner (keys typed right after it)
process.stdout.write('Hermes Agent ready\\r\\n> ');
process.stdin.on('data', (b) => fs.appendFileSync(${JSON.stringify(hermesLog)}, JSON.stringify(String(b)) + '\\n'));
`,
);
fs.chmodSync(fakeHermes, 0o755);

Object.assign(process.env, {
  CCS_CLAUDE_BIN: fake,
  ZENOBLUE_HERMES_BIN: fakeHermes,
  CLAUDE_CONFIG_DIR: claudeDir,
  HERMES_HOME: path.join(tmp, 'no-hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
  CCS_APPROVE_TIMEOUT_MS: '20000',
  SHELL: '/bin/sh',
  PS1: '$ ',
});
delete process.env.CCS_NO_PTY;
delete process.env.CCS_TERMINAL_IDLE_MS;
delete process.env.ZENOBLUE_MCP_DEPTH;
delete process.env.CCS_MCP_DEPTH;

const { loadPty } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject, globalConfigPath } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');
const { createControl } = await import('../src/mcp/control-mcp.js');
const { picksFor, plainEntries } = await import('../src/mcp/session-mcp.js');
const { listRuns, saveRun } = await import('../src/core/store.js');
const data = await import('../src/appdata.js');

const keep = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  clearInterval(keep);
  for (const c of closers.reverse()) await c();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 30000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}
function project(extra = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [], ...extra });
  registerProject(dir, { approve: true });
  return dir;
}
const globalCfg = (o) => {
  const f = typeof globalConfigPath === 'function' ? globalConfigPath() : path.join(process.env.CCS_HOME, 'config.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(o));
};
/** The control of `domek mcp --project dir` in this process; tool(name, args) → { data, text, isError }. */
function control(dir, opts = {}) {
  const c = createControl({ projectDir: dir, pollMs: 100, parent: null, ...opts });
  closers.push(async () => c.close());
  c.tool = async (name, args = {}, client = 'test-agent') => {
    const r = await c.call(name, args, { client });
    const text = r.content[0].text;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { isError: !!r.isError, text, data: parsed };
  };
  return c;
}
let hermesLook = null;
async function serve() {
  const hub = new Hub({ mode: 'serve' }).start();
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: 'sessmcp-token-1234567890abcdef', termOpts: { hermesLook: async (info) => (hermesLook ? hermesLook(info) : { ok: true, source: 'text' }), pollMs: () => 50 } });
  closers.push(async () => {
    srv.terminals?.killAll?.();
    await srv.close().catch(() => {});
    hub.stop();
  });
  return { hub, srv };
}

test('helpers: answers → picks of the card; entries → plain lines without reasoning', () => {
  const qs = [{ question: 'Which DB?', choices: ['Postgres', 'SQLite'], multi: false }, { question: 'Extras?', choices: ['a', 'b', 'c'], multi: true }, { question: 'Why?', choices: null, multi: false }];
  assert.deepEqual(picksFor(qs, ['sqlite', ['a', 'c', 'zzz'], 'because']).picks, [{ pick: 1 }, { picks: [0, 2], other: true, text: 'zzz' }, { text: 'because' }]);
  assert.deepEqual(picksFor(qs.slice(0, 1), ['MySQL']).picks, [{ pick: 'other', text: 'MySQL' }]);
  assert.match(picksFor(qs, ['x']).error, /one answer per question/);
  const lines = plainEntries([{ role: 'user', text: 'hi' }, { type: 'tool', name: 'Bash', summary: 'npm test', ok: false, error: 'exit 1' }, { role: 'assistant', text: 'done' }, { type: 'result', ok: true }]);
  assert.deepEqual(lines, [{ i: 0, role: 'user', text: 'hi' }, { i: 1, role: 'tool', text: 'Bash: npm test – failed: exit 1' }, { i: 2, role: 'agent', text: 'done' }]);
});

test('tools: automations are not managed over MCP any more', async () => {
  const dir = project();
  const c = control(dir);
  const names = c.tools.map((t) => t.name);
  for (const gone of ['create_task', 'update_task', 'remove_task']) assert.ok(!names.includes(gone), gone);
  for (const n of ['list_sessions', 'start_session', 'send_message', 'read_messages', 'wait_reply', 'answer']) assert.ok(names.includes(n), n);
  assert.equal((await c.call('create_task', { name: 'x', schedule: 'daily 9:00', prompt: 'x' }, {})).isError, true);
});

test('no serve running: start_session falls back to a chat (claude -p) – send / read / wait_reply, origin and via in the history', async () => {
  const dir = project();
  const c = control(dir);
  const s = await c.tool('start_session', { prompt: 'hello there' });
  assert.equal(s.isError, false, s.text);
  assert.equal(s.data.engine, 'chat');
  const w = await c.tool('wait_reply', { session_id: s.data.session_id, timeoutSec: 30 });
  assert.equal(w.data.state, 'waiting', w.text);
  assert.equal(w.data.reply, 'chat: hello there');
  assert.ok(w.data.messages.some((m) => m.role === 'tool' && m.text.startsWith('Read')), 'tool as one line');
  assert.ok(!w.text.includes('secret thoughts'), 'no reasoning');
  const run = listRuns(dir).find((r) => r.id === s.data.session_id);
  assert.equal(run.via, 'mcp');
  assert.deepEqual(run.origin, { by: 'mcp', client: 'test-agent' });
  assert.equal(run.mcpDepth, 1);
  // visible in the app: Active (open chat) with its origin
  const hub = new Hub({ mode: 'serve' }).start();
  closers.push(async () => hub.stop());
  const act = data.activeView(hub, [], new Date(), { openChats: [{ dir, id: run.id }] });
  const row = [...act.active, ...act.recent].find((x) => x.runId === run.id || x.chatId === run.id || x.id === run.id);
  assert.ok(row, 'listed in Active / Recent');
  assert.equal(row.origin?.by, 'mcp');
  // a second message
  const m = await c.tool('send_message', { session_id: run.id, text: 'second' });
  assert.equal(m.isError, false, m.text);
  const w2 = await c.tool('wait_reply', { session_id: run.id, timeoutSec: 30 });
  assert.equal(w2.data.reply, 'chat: second');
  const r = await c.tool('read_messages', { session_id: run.id });
  assert.deepEqual(r.data.messages.filter((x) => x.role !== 'tool').map((x) => x.text), ['hello there', 'chat: hello there', 'second', 'chat: second']);
  const r2 = await c.tool('read_messages', { session_id: run.id, since: r.data.next });
  assert.deepEqual(r2.data.messages, []);
  const l = await c.tool('list_sessions');
  assert.equal(l.data.sessions[0].session_id, run.id);
  assert.equal(l.data.sessions[0].state, 'waiting');
});

test('recursion guard and hourly limit cover start_session', async () => {
  const dir = project();
  const deep = control(dir, { depth: 2, limit: 2 });
  const r = await deep.tool('start_session', { prompt: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.text, /2 level\(s\) deep/);
  // the limit counts runs and sessions started over MCP together
  const { listProjects } = await import('../src/core/registry.js');
  const already = listProjects().reduce((n, d) => n + listRuns(d).filter((x) => x.via === 'mcp').length, 0); // earlier tests
  globalCfg({ mcpRunsPerHour: already + 1 });
  try {
    const c = control(dir);
    const a = await c.tool('start_session', { prompt: 'one' });
    assert.equal(a.isError, false, a.text);
    const b = await c.tool('start_session', { prompt: 'two' });
    assert.equal(b.isError, true);
    assert.match(b.text, new RegExp(`limit is ${already + 1} per hour`));
    await c.tool('wait_reply', { session_id: a.data.session_id, timeoutSec: 30 });
  } finally {
    globalCfg({});
  }
  // a session started inside a session started over MCP: one level deeper (parent found by the process tree)
  const parentRun = { id: 'parent-1', kind: 'session', mcpDepth: 2, status: 'running' };
  const nested = control(dir, { parent: { dir, run: parentRun } });
  assert.match((await nested.tool('start_session', { prompt: 'x' })).text, /2 level/);
  assert.match((await nested.tool('send_message', { session_id: 'parent-1', text: 'x' })).text, /your own session/);
});

test('live terminal in zenobot serve: start_session → Active with origin, wait_reply / send_message, Claude’s question answered', { skip }, async () => {
  const { hub, srv } = await serve();
  assert.ok(srv.local?.sock, srv.local?.reason || 'local socket');
  const dir = project();
  const c = control(dir);
  const s = await c.tool('start_session', { prompt: 'plan the refactor', agent: 'claude' });
  assert.equal(s.isError, false, s.text);
  assert.equal(s.data.engine, 'terminal');
  const id = s.data.session_id;
  const w = await c.tool('wait_reply', { session_id: id, timeoutSec: 30 });
  assert.equal(w.data.state, 'waiting', w.text);
  assert.equal(w.data.reply, 'echo: plan the refactor');
  assert.ok(!w.text.includes('hidden'), 'no reasoning');
  // the app: Active row of the live terminal with the origin
  const terms = srv.terminals.terms.list();
  const act = data.activeView(hub, terms);
  const row = act.active.find((x) => x.runId === id);
  assert.ok(row, 'in Active');
  assert.equal(row.origin?.client, 'test-agent');
  const run = listRuns(dir).find((r) => r.id === id);
  assert.equal(run.via, 'mcp');
  assert.equal(run.prompt, 'plan the refactor');
  // a message; a slow turn is "working" until it ends
  assert.equal((await c.tool('send_message', { session_id: id, text: 'slow down' })).isError, false);
  const busy = await c.tool('wait_reply', { session_id: id, timeoutSec: 0 });
  assert.equal(busy.data.state, 'working');
  assert.match((await c.tool('send_message', { session_id: id, text: 'more' })).text, /still working/);
  assert.equal((await c.tool('wait_reply', { session_id: id, timeoutSec: 30 })).data.reply, 'echo: slow down');
  // Claude asks (AskUserQuestion): question state, send refused, answer by label
  assert.equal((await c.tool('send_message', { session_id: id, text: 'question db' })).isError, false);
  const q = await c.tool('wait_reply', { session_id: id, timeoutSec: 30 });
  assert.equal(q.data.state, 'question', q.text);
  assert.deepEqual(q.data.question.questions[0].options, ['Postgres', 'SQLite']);
  assert.match((await c.tool('send_message', { session_id: id, text: 'x' })).text, /asks a question/);
  assert.match((await c.tool('answer', { session_id: id, decision: 'allow' })).text, /pass "answers"/);
  const ans = await c.tool('answer', { session_id: id, answers: ['SQLite'] });
  assert.equal(ans.isError, false, ans.text);
  const after1 = await c.tool('wait_reply', { session_id: id, timeoutSec: 30 });
  assert.equal(after1.data.reply, 'picked: {"Which DB?":"SQLite"}');
  const l = await c.tool('list_sessions');
  const ls = l.data.sessions.find((x) => x.session_id === id);
  assert.equal(ls.engine, 'terminal');
  assert.equal(ls.state, 'waiting');
});

test('live terminal: permission questions – refused while mcpApprovals is off, allow / deny when it is on; never "always"', { skip }, async () => {
  await serve();
  const dir = project();
  const c = control(dir);
  const s = await c.tool('start_session', { prompt: 'ask git push', agent: 'claude' });
  const id = s.data.session_id;
  const q = await c.tool('wait_reply', { session_id: id, timeoutSec: 30 });
  assert.equal(q.data.state, 'approval', q.text);
  assert.equal(q.data.approval.tool, 'Bash');
  assert.match(q.data.note, /only the user/);
  const no = await c.tool('answer', { session_id: id, decision: 'allow' });
  assert.equal(no.isError, true);
  assert.match(no.text, /mcpApprovals/);
  assert.match((await c.tool('send_message', { session_id: id, text: 'x' })).text, /permission/);
  globalCfg({ mcpApprovals: true });
  try {
    assert.equal((await c.tool('answer', { session_id: id, decision: 'always' })).isError, true);
    const yes = await c.tool('answer', { session_id: id, decision: 'deny' });
    assert.equal(yes.isError, false, yes.text);
    const r = await c.tool('wait_reply', { session_id: id, timeoutSec: 30 });
    assert.equal(r.data.reply, 'permission: deny');
    assert.equal((await c.tool('send_message', { session_id: id, text: 'ask npm publish' })).isError, false);
    await until(async () => (await c.tool('read_messages', { session_id: id })).data.state === 'approval', 10000, 'second approval');
    assert.equal((await c.tool('answer', { session_id: id, decision: 'allow' })).isError, false);
    assert.equal((await c.tool('wait_reply', { session_id: id, timeoutSec: 30 })).data.reply, 'permission: allow');
  } finally {
    globalCfg({});
  }
});

test('live terminal: Hermes gets its first prompt typed in; its clarify question is answered with the panel keys', { skip }, async () => {
  await serve();
  const dir = project();
  const c = control(dir);
  const s = await c.tool('start_session', { prompt: 'plan the trip', agent: 'hermes' });
  assert.equal(s.isError, false, s.text);
  assert.equal(s.data.engine, 'terminal');
  const id = s.data.session_id;
  await until(() => fs.existsSync(hermesLog) && fs.readFileSync(hermesLog, 'utf8').includes('plan the trip'), 15000, 'prompt typed');
  hermesLook = () => ({ ok: true, source: 'hermes', entries: [{ role: 'user', text: 'plan the trip' }], total: 1, working: true, moved: true, question: { id: 'call_1', questions: [{ question: 'Which city?', choices: ['Rome', 'Paris'], multi: false }] } });
  try {
    const q = await until(async () => {
      const r = await c.tool('read_messages', { session_id: id });
      return r.data.state === 'question' && r;
    }, 10000, 'clarify question');
    assert.equal(q.data.question.id, 'call_1');
    assert.deepEqual(q.data.question.questions[0].options, ['Rome', 'Paris']);
    const a = await c.tool('answer', { session_id: id, answers: ['Paris'] });
    assert.equal(a.isError, false, a.text);
    // wait for the answer's key itself: counting log lines raced with the Enter of the first prompt, which is typed
    // a moment after its text and under load landed after the count was taken
    await until(() => /"2"/.test(fs.readFileSync(hermesLog, 'utf8')), 15000, 'digit 2 = Paris');
  } finally {
    hermesLook = null;
  }
});
