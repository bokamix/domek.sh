// Chat sessions (src/chat.js): claude -p per message + --resume, the entries for the chat view, stop, end → summary,
// a turn left behind by a restarted server, and the domek serve API. Fake `claude` only (CCS_CLAUDE_BIN), temporary
// CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-chat-')));
const argvLog = path.join(tmp, 'argv.log');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  input = input.replace(/\\n\\n\\[domek\\.sh\\] Files you create[\\s\\S]*$/, ''); // the per-turn outbox line (022, test/chat-files.test.js)
  if (a.includes('--json-schema')) {
    const ok = input.includes('USER: hello there') && input.includes('AGENT:');
    console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { summary: ok ? 'chatted about the repo' : 'bad input', steps: ['read a.js'], files: [], todo: [] } }));
    return;
  }
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv: a, input, cwd: process.cwd() }) + '\\n');
  const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
  const sid = at('--session-id') || at('--resume');
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-test', cwd: process.cwd(), permissionMode: at('--permission-mode') });
  if (input === 'fail') {
    process.stderr.write('boom: something broke\\n');
    process.exit(1);
  }
  if (input === 'slow') {
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'working on it' }] } });
    setTimeout(() => {}, 30000);
    return;
  }
  out({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'secret thoughts' }] } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Let me look.' }] } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x/a.js' } }] } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'rm -rf build' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'const a = 1' }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'Claude requested permissions to use Bash, but you have not granted it yet.' }] } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: '**Done**: ' + input }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Done', total_cost_usd: 0.01, duration_ms: 1200, num_turns: 3, session_id: sid, permission_denials: [{ tool_name: 'Bash' }] });
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config'); // never the real ~/.claude (external sessions)
process.env.HERMES_HOME = path.join(tmp, 'hermes-home'); // never the real ~/.hermes
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const chat = await import('../src/sessions/chat.js');
const { listRuns, saveRun, runFile } = await import('../src/core/store.js');
const { saveConfig } = await import('../src/core/config.js');
const { runView } = await import('../src/appdata.js');

const keep = setInterval(() => {}, 1000); // fake claude is unref'd – hold the event loop
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  return dir;
}
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}
const idle = (dir, id) => until(() => {
  const e = chat.chatEvents(dir, id, 0);
  return !e.busy && e;
});
const argvLines = () => fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('chatEntries: thinking dropped, tool calls paired with their results (✗ on error/denial)', () => {
  const entries = chat.chatEntries([
    { type: 'system', subtype: 'init', session_id: 's' },
    { type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Looking' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'x.js' } }, { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: [{ type: 'text', text: 'denied' }] }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } },
    { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.02, duration_ms: 500 },
    { type: 'zenobot', subtype: 'stopped', text: 'stopped' },
  ]);
  assert.deepEqual(entries, [
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: 'Looking' },
    { type: 'tool', name: 'Read', summary: 'x.js', ok: null },
    { type: 'tool', name: 'Bash', summary: 'ls', ok: false, error: 'denied' },
    { role: 'assistant', text: 'ok' },
    { type: 'result', ok: true, costUsd: 0.02, durationMs: 500 },
    { type: 'note', kind: 'stopped', text: 'stopped' },
  ]);
  assert.ok(!JSON.stringify(entries).includes('hmm'));
});

test('chatEntries: a sub-agent\'s own messages (parent_tool_use_id) stay folded', () => {
  const entries = chat.chatEntries([
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'k', name: 'Task', input: { description: 'explore' } }] } },
    { type: 'assistant', parent_tool_use_id: 'k', message: { content: [{ type: 'text', text: 'sub-agent talk' }, { type: 'tool_use', id: 'z', name: 'Read', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'k', content: 'found it' }] } },
  ]);
  // the call itself is a sub-agent card (its own messages are in its view, not here)
  assert.deepEqual(entries, [{ type: 'tool', name: 'Task', summary: 'explore', ok: true, agent: { id: 'k', type: 'general-purpose', description: 'explore' } }]);
});

test('an empty chat is not listed in the history; Stop from the history stops the message in flight', async () => {
  const { stopRunning } = await import('../src/appdata.js');
  const dir = project();
  const { chatId } = chat.chatStart(dir);
  assert.ok(!listRuns(dir).some((r) => r.id === chatId));
  chat.chatSend(dir, chatId, 'slow');
  await until(() => listRuns(dir).find((r) => r.id === chatId)?.status === 'running');
  assert.deepEqual(stopRunning(dir, chatId), { ok: true });
  const e = await idle(dir, chatId);
  assert.equal(e.entries.at(-1).kind, 'stopped');
});

test('chatStart validates the permission mode and the model', () => {
  const dir = project();
  assert.equal(chat.chatStart(dir, { permissionMode: 'manual' }).ok, false);
  assert.equal(chat.chatStart(dir, { model: '--dangerously-skip-permissions' }).ok, false);
  const r = chat.chatStart(dir, { model: 'sonnet' });
  assert.equal(r.ok, true);
  assert.equal(r.run.permissionMode, 'ask');
});

test('send → answer → second message resumes the session; reload reads everything again', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { permissionMode: 'plan', model: 'haiku' });
  fs.rmSync(argvLog, { force: true });
  assert.deepEqual(chat.chatSend(dir, chatId, '  hello there  '), { ok: true });
  assert.equal(chat.chatSend(dir, chatId, 'again').ok, false, 'one message at a time');
  const e1 = await idle(dir, chatId);
  assert.equal(e1.open, true);
  const roles = e1.entries.map((e) => e.role || e.type);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'tool', 'assistant', 'result']);
  assert.equal(e1.entries[0].text, 'hello there');
  assert.deepEqual(e1.entries[2], { type: 'tool', name: 'Read', summary: '/x/a.js', ok: true });
  assert.equal(e1.entries[3].ok, false);
  assert.match(e1.entries[3].error, /permissions/);
  assert.equal(e1.entries[4].text, '**Done**: hello there');
  assert.equal(e1.next, e1.total);

  const [first] = argvLines();
  assert.equal(first.input, 'hello there', 'the message goes through stdin, not argv');
  assert.equal(first.cwd, dir);
  const sid = first.argv[first.argv.indexOf('--session-id') + 1];
  assert.match(sid, /^[0-9a-f-]{36}$/);
  assert.ok(!first.argv.includes('--resume'));
  for (const f of ['-p', '--verbose']) assert.ok(first.argv.includes(f));
  assert.equal(first.argv[first.argv.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(first.argv[first.argv.indexOf('--permission-mode') + 1], 'plan');
  assert.equal(first.argv[first.argv.indexOf('--model') + 1], 'haiku');

  assert.equal(chat.chatSend(dir, chatId, '-rf second').ok, true);
  const e2 = await idle(dir, chatId);
  const second = argvLines()[1];
  assert.equal(second.argv[second.argv.indexOf('--resume') + 1], sid);
  assert.equal(second.argv[second.argv.indexOf('--permission-mode') + 1], 'plan');
  assert.ok(!second.argv.includes('--session-id'));
  assert.equal(second.input, '-rf second');
  assert.equal(e2.total, 12);

  // incremental: from `next` of the first answer only the second turn comes back
  const inc = chat.chatEvents(dir, chatId, e1.next);
  assert.equal(inc.from, 6);
  assert.equal(inc.entries[0].text, '-rf second');
  // "reload": from 0 again
  assert.equal(chat.chatEvents(dir, chatId, 0).entries.length, 12);

  const run = listRuns(dir).find((r) => r.id === chatId);
  assert.equal(run.kind, 'session');
  assert.equal(run.trigger, 'custom');
  assert.equal(run.mode, 'chat');
  assert.equal(run.status, 'success');
  assert.equal(run.sessionId, sid);
  assert.equal(run.costUsd, 0.02);
  assert.equal(run.numTurns, 2);
  assert.match(run.name, /^Custom session: hello there/);
  const view = runView(dir, chatId);
  assert.equal(view.mode, 'chat');
  assert.equal(view.chatOpen, true);
  assert.ok(view.transcript.some((t) => t.kind === 'prompt' && t.text === 'hello there'));
});

test('stop ends the message in flight; a failing message shows stderr', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir);
  assert.equal(chat.chatStop(dir, chatId).ok, false, 'nothing running');
  chat.chatSend(dir, chatId, 'slow');
  const busy = await until(() => {
    const e = chat.chatEvents(dir, chatId, 0);
    return e.busy && e.entries.some((x) => x.role === 'assistant') && e;
  });
  assert.equal(busy.next, 0, 'the turn in flight starts at the user message');
  assert.equal(chat.chatStop(dir, chatId).ok, true);
  const e = await idle(dir, chatId);
  assert.deepEqual(e.entries.at(-1), { type: 'note', kind: 'stopped', text: 'stopped' });

  chat.chatSend(dir, chatId, 'fail');
  const f = await idle(dir, chatId);
  assert.equal(f.entries.at(-1).type, 'note');
  assert.equal(f.entries.at(-1).kind, 'error');
  assert.match(f.entries.at(-1).text, /boom: something broke/);
});

test('a turn left "running" by a server that went away is closed on the next read', () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir);
  const run = JSON.parse(fs.readFileSync(runFile(dir, chatId, 'json'), 'utf8'));
  fs.appendFileSync(runFile(dir, chatId, 'jsonl'), JSON.stringify({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: 'q' }] } }) + '\n{"type":"assist');
  saveRun(dir, { ...run, status: 'running', turn: { pid: 2 ** 22 + 12345, startedAt: new Date().toISOString(), errAt: 0 } });
  const e = chat.chatEvents(dir, chatId, 0);
  assert.equal(e.busy, false);
  assert.equal(e.entries.at(-1).type, 'note');
  // the half line is not glued to our note
  assert.ok(fs.readFileSync(runFile(dir, chatId, 'jsonl'), 'utf8').includes('{"type":"assist\n{"type":"zenobot"'));
});

test('end: empty chat is dropped; otherwise summary (haiku, fake) and the chat can be continued', async () => {
  const dir = project();
  const empty = chat.chatStart(dir).chatId;
  assert.deepEqual(await chat.chatEnd(dir, empty), { ok: true, deleted: true });
  assert.ok(!listRuns(dir).some((r) => r.id === empty));

  const { chatId } = chat.chatStart(dir);
  chat.chatSend(dir, chatId, 'hello there');
  await idle(dir, chatId);
  assert.deepEqual(await chat.chatEnd(dir, chatId), { ok: true });
  const done = await until(() => {
    const r = listRuns(dir).find((x) => x.id === chatId);
    return r?.recap?.state === 'done' && r;
  });
  assert.equal(done.recap.summary, 'chatted about the repo');
  assert.equal(done.chat.open, false);
  assert.ok(done.finishedAt);
  assert.equal(chat.chatEvents(dir, chatId, 0).open, false);
  // continue from the history: open again, the old summary goes
  assert.equal(chat.chatSend(dir, chatId, 'more').ok, true);
  const e = await idle(dir, chatId);
  assert.equal(e.open, true);
  assert.equal(e.recap, null);
  const last = argvLines().at(-1);
  assert.ok(last.argv.includes('--resume'));
});

test('zenobot serve API: token, Origin, registered projects only', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { startServer } = await import('../src/server/serve.js');
  const dir = project();
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'chat-test-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const call = (name, args, headers = { Authorization: `Bearer ${TOKEN}` }) =>
      fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
    assert.equal((await call('chatStart', [dir, {}], {})).status, 401);
    assert.equal((await call('chatStart', [dir, {}], { Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.example' })).status, 403);
    const other = fs.mkdtempSync(path.join(tmp, 'other-'));
    const r0 = await (await call('chatStart', [other, {}])).json();
    assert.deepEqual(r0.result, { ok: false, error: 'unknown project' });
    assert.ok(!fs.existsSync(path.join(other, '.domek')));
    const opts = await (await call('chatOptions', [])).json();
    assert.equal(opts.result.defaultMode, 'ask');
    const s = (await (await call('chatStart', [dir, { permissionMode: 'acceptEdits' }])).json()).result;
    assert.equal(s.ok, true);
    assert.deepEqual((await (await call('chatSend', [dir, s.chatId, 'hello there'])).json()).result, { ok: true });
    assert.deepEqual((await (await call('chatSend', [other, s.chatId, 'x'])).json()).result, { ok: false, error: 'unknown project' });
    let res;
    const end = Date.now() + 10000;
    do {
      res = (await (await call('chatEvents', [dir, s.chatId, 0])).json()).result;
      if (!res.busy) break;
      await new Promise((ok) => setTimeout(ok, 50));
    } while (Date.now() < end);
    assert.equal(res.busy, false);
    assert.equal(res.entries.at(-1).type, 'result');
    assert.equal((await (await call('chatEvents', [dir, '../../etc', 0])).json()).result.ok, false);
    assert.deepEqual((await (await call('chatEnd', [dir, s.chatId])).json()).result, { ok: true });
  } finally {
    await srv.close();
  }
});
