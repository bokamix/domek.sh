// Chat sessions with Hermes Agent (src/chat.js) – a fake `hermes` (CCS_HERMES_BIN) modelled on `hermes chat --help` and
// hermes_cli/stream_json.py, and a fake `claude` for the summary. No real hermes / claude is ever started.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-chat-hermes-')));
const argvLog = path.join(tmp, 'argv.log');
const recapIn = path.join(tmp, 'recap-input.txt');
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
let a = process.argv.slice(2);
const all = [...a];
let usage = null;
if (a[0] === '--usage-file') { usage = a[1]; a = a.slice(2); }
const ok = a[0] === 'chat' && a[a.indexOf('--query-file') + 1] === '-' && a.includes('--oneshot') && a[a.indexOf('--format') + 1] === 'stream-json';
if (!ok) { console.error('usage error'); process.exit(2); }
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  input = input.replace(/\\n\\n\\[domek\\.sh\\] Files you create[\\s\\S]*$/, ''); // the per-turn outbox line (022, test/chat-files.test.js)
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv: all, input, cwd: process.cwd() }) + '\\n');
  const resume = a.includes('--resume') ? a[a.indexOf('--resume') + 1] : null;
  // like the real one: every --resume continues the talk under a NEW id (local-4bf0… → local-b425… → …)
  const sid = resume ? resume + 'r' : 'sess_h1';
  console.error('Session: ' + sid + '\\n');
  // Python's json.dumps: ", " and ": " separators
  const out = (o) => console.log(JSON.stringify({ ...o, timestamp: Date.now() }).replace(/("(?:[^"\\\\]|\\\\.)*")|([,:])/g, (m, s, p) => s || p + ' '));
  // the id is never in init (always empty), only in the result
  out({ type: 'system', subtype: 'init', model: '', session_id: '' });
  if (input === 'ORPHAN') {
    // dies mid-turn: tool call, no result (killed from outside)
    out({ type: 'tool_use', name: 'terminal', tool_call_id: 'call_o1', input: { command: 'sleep 99' } });
    console.error('Traceback: provider connection reset');
    process.kill(process.pid, 'SIGKILL');
  }
  if (input.startsWith('WAIT ')) {
    // streams the first part, waits for a file, then the rest – a long answer split in many deltas
    const gate = input.slice(5);
    out({ type: 'text', text: 'Part one.' });
    const t = setInterval(() => {
      if (!fs.existsSync(gate)) return;
      clearInterval(t);
      const rest = ['1. first', '2. second', '3. third'];
      for (const r of rest) out({ type: 'text', text: r }); // the line breaks are lost in the deltas
      out({ type: 'result', session_id: sid, exit_code: 0, text: 'Part one.\\n\\n' + rest.join('\\n'), tokens: {}, duration_ms: 50 });
    }, 20);
    return;
  }
  if (input === 'FAIL') {
    out({ type: 'result', session_id: sid, exit_code: 1, text: '', tokens: {}, duration_ms: 5, error: 'provider error: no credits' });
    process.exit(1);
  }
  if (input === 'slow') {
    out({ type: 'tool_use', name: 'terminal', tool_call_id: 'c9', input: { command: 'npm test' } });
    process.on('SIGTERM', () => {
      out({ type: 'result', session_id: sid, exit_code: 1, text: '', tokens: {}, duration_ms: 5, error: 'interrupted' });
      process.exit(143);
    });
    setInterval(() => {}, 1000);
    return;
  }
  out({ type: 'text', text: 'Looking. ' });
  // tool output is a string holding JSON; a failure may come with is_error false (the reason is inside)
  out({ type: 'tool_use', name: 'terminal', tool_call_id: 'c1', input: { command: 'ls' } });
  out({ type: 'tool_result', name: 'terminal', tool_call_id: 'c1', output: JSON.stringify({ output: 'README.md', exit_code: 0, error: null }), duration_ms: 3, is_error: false });
  out({ type: 'tool_use', name: 'read_file', input: { path: 'README.md' } });
  out({ type: 'tool_result', name: 'read_file', output: JSON.stringify({ error: 'no such file' }), duration_ms: 1, is_error: false });
  out({ type: 'tool_use', name: 'execute_code', tool_call_id: 'c3', input: { code: 'print(1)\\nprint(2)' } });
  out({ type: 'tool_result', name: 'execute_code', tool_call_id: 'c3', output: JSON.stringify({ status: 'error', error: 'BLOCKED: execute_code runs arbitrary local Python' }), duration_ms: 1, is_error: false });
  // deltas without the line break of the result text
  out({ type: 'text', text: 'Hi' });
  out({ type: 'text', text: input });
  if (usage) fs.writeFileSync(usage, JSON.stringify({ estimated_cost_usd: 0.005 }));
  out({ type: 'result', session_id: sid, exit_code: 0, text: 'Hi\\n' + input, tokens: { input: 3, output: 2, total: 5 }, duration_ms: 40 });
  console.error('\\nsession_id: ' + sid);
});
`,
);
fs.chmodSync(fakeHermes, 0o755);
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(recapIn)}, input);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { summary: 'talked to hermes', steps: [], files: [], todo: [] } }));
});
`,
);
fs.chmodSync(fakeClaude, 0o755);
process.env.CCS_CLAUDE_BIN = fakeClaude;
process.env.CCS_HERMES_BIN = fakeHermes;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config'); // never the real ~/.claude (external sessions)
process.env.HERMES_HOME = path.join(tmp, 'hermes-home'); // never the real ~/.hermes
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const chat = await import('../src/sessions/chat.js');
const { listRuns } = await import('../src/core/store.js');
const { saveConfig } = await import('../src/core/config.js');
const { runView } = await import('../src/appdata.js');

const keep = setInterval(() => {}, 1000); // the fake hermes is unref'd – hold the event loop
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

test('chatStart (Hermes): agent, approval mode and model are checked; the command never comes from the caller', () => {
  const dir = project();
  assert.match(chat.chatStart(dir, { agent: 'bash' }).error, /unknown agent/);
  assert.match(chat.chatStart(dir, { agent: 'hermes', permissionMode: 'acceptEdits' }).error, /unknown permission mode/);
  assert.match(chat.chatStart(dir, { agent: 'claude', permissionMode: 'yolo' }).error, /unknown permission mode/);
  assert.match(chat.chatStart(dir, { agent: 'hermes', model: '-x; rm' }).error, /invalid model/);
  const r = chat.chatStart(dir, { agent: 'hermes', command: '/bin/sh' });
  assert.equal(r.ok, true);
  assert.equal(r.run.agent, 'hermes');
  assert.equal(r.run.permissionMode, 'rules');
  assert.equal(r.run.command, fakeHermes);
  const prev = process.env.CCS_HERMES_BIN;
  process.env.CCS_HERMES_BIN = path.join(tmp, 'no-such-hermes');
  try {
    assert.match(chat.chatStart(dir, { agent: 'hermes' }).error, /Hermes Agent .* not found/);
  } finally {
    process.env.CCS_HERMES_BIN = prev;
  }
});

test('Hermes chat: one-shot per message, message on stdin, --resume from the 2nd message, tools paired, cost summed', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { agent: 'hermes', model: 'anthropic/claude-sonnet-4.6' });
  fs.rmSync(argvLog, { force: true });
  assert.deepEqual(chat.chatSend(dir, chatId, '-z --yolo hello'), { ok: true });
  assert.match(chat.chatSend(dir, chatId, 'again').error, /Hermes is still working/);
  const e1 = await idle(dir, chatId);
  assert.equal(e1.agent, 'hermes');
  assert.deepEqual(e1.entries.map((e) => e.role || e.type), ['user', 'assistant', 'tool', 'tool', 'tool', 'assistant', 'result']);
  assert.equal(e1.entries[0].text, '-z --yolo hello');
  assert.deepEqual(e1.entries[2], { type: 'tool', name: 'terminal', summary: 'ls', ok: true });
  assert.equal(e1.entries[3].name, 'read_file');
  assert.equal(e1.entries[3].ok, false, 'a result without tool_call_id pairs with its call by name; the error is inside its JSON');
  assert.equal(e1.entries[3].error, 'no such file');
  assert.equal(e1.entries[4].name, 'execute_code');
  assert.match(e1.entries[4].summary, /^print\(1\)/, 'the code, not the raw input JSON');
  assert.equal(e1.entries[4].ok, false);
  assert.match(e1.entries[4].error, /^BLOCKED: execute_code/);
  assert.equal(e1.entries[5].text, 'Hi\n-z --yolo hello', 'the result text (line breaks kept), not the glued deltas');
  assert.equal(e1.entries[6].ok, true);

  const [first] = argvLines();
  assert.equal(first.input, '-z --yolo hello', 'the message goes through stdin');
  assert.ok(!first.argv.some((x) => x.includes('hello')), 'never in argv – a text starting with "-" is no flag');
  assert.ok(!first.argv.includes('--yolo'), 'Hermes rules by default');
  assert.ok(!first.argv.includes('--resume'));
  assert.ok(!first.argv.includes('-z'));
  assert.equal(first.argv[first.argv.indexOf('-m') + 1], 'anthropic/claude-sonnet-4.6');
  assert.equal(first.cwd, dir);

  let run = listRuns(dir).find((r) => r.id === chatId);
  assert.equal(run.sessionId, 'sess_h1', 'the id comes from the result (init had none)');
  assert.equal(run.costUsd, 0.005);

  assert.equal(chat.chatSend(dir, chatId, 'second').ok, true);
  const e2 = await idle(dir, chatId);
  assert.equal(e2.total, 14);
  const second = argvLines()[1];
  assert.equal(second.argv[second.argv.indexOf('--resume') + 1], 'sess_h1');
  assert.ok(!second.argv.includes('-m'), 'a resume keeps the model the session was created with');
  run = listRuns(dir).find((r) => r.id === chatId);
  assert.equal(run.sessionId, 'sess_h1r', 'Hermes gives a new id on --resume – the latest one is kept');
  assert.equal(chat.chatSend(dir, chatId, 'third').ok, true);
  await idle(dir, chatId);
  const third = argvLines()[2];
  assert.equal(third.argv[third.argv.indexOf('--resume') + 1], 'sess_h1r');
  run = listRuns(dir).find((r) => r.id === chatId);
  assert.equal(run.costUsd, 0.015);
  assert.equal(run.numTurns, 3);
  assert.match(run.name, /^Custom session: -z --yolo hello/);
  const view = runView(dir, chatId);
  assert.equal(view.agent, 'hermes');
  assert.ok(view.transcript.some((t) => t.kind === 'prompt' && t.text === 'second'));
});

/** Polls like the page (desktop/renderer/app.js chatPoll): keeps its entries before `from`, asks again from `next`. */
function pager(dir, id) {
  const v = { entries: [], next: 0, busy: false };
  v.poll = () => {
    const r = chat.chatEvents(dir, id, v.next);
    if (r.from > v.entries.length) v.next = 0;
    else {
      v.entries = v.entries.slice(0, r.from).concat(r.entries);
      v.next = r.next;
      v.busy = r.busy;
    }
    return v;
  };
  return v;
}
const runJson = (dir, id) => path.join(dataPathOf(dir), 'runs', `${id}.json`);
/** What a zenobot from before chat sessions (an old daemon / serve) does to a "running" chat: applyResult as a plain run. */
function oldCcsRewrites(dir, id, fields) {
  const r = JSON.parse(fs.readFileSync(runJson(dir, id), 'utf8'));
  fs.writeFileSync(runJson(dir, id), JSON.stringify({ ...r, ...fields }, null, 2));
}

test('Hermes chat: a turn stays "working" (and its whole answer arrives) when an older zenobot rewrites the status mid-turn', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { agent: 'hermes' });
  const gate = path.join(tmp, `gate-${chatId}`);
  const page = pager(dir, chatId);
  assert.equal(chat.chatSend(dir, chatId, `WAIT ${gate}`).ok, true);
  await until(() => page.poll().entries.some((e) => e.role === 'assistant'));
  assert.equal(page.busy, true);
  // the old daemon: no "kind: session" – status success / interrupted, an end time, the turn left as it was
  oldCcsRewrites(dir, chatId, { status: 'success', finishedAt: new Date().toISOString(), result: 'old', durationMs: 1 });
  page.poll();
  assert.equal(page.busy, true, 'still working – the dots stay');
  assert.match(chat.chatSend(dir, chatId, 'another').error, /still working/, 'no second process on the same chat');
  oldCcsRewrites(dir, chatId, { status: 'interrupted', error: 'Session: x' });
  assert.equal(page.poll().busy, true);
  assert.equal(page.entries.at(-1).text, 'Part one.');
  fs.writeFileSync(gate, '');
  await until(() => !page.poll().busy);
  page.poll();
  const full = chat.chatEvents(dir, chatId, 0).entries;
  assert.deepEqual(page.entries, full, 'the page has the same answer as a full reload – nothing cut off');
  assert.equal(full.at(-2).text, 'Part one.\n\n1. first\n2. second\n3. third');
  assert.equal(full.at(-1).type, 'result');
  const run = JSON.parse(fs.readFileSync(runJson(dir, chatId), 'utf8'));
  assert.equal(run.turn, null, 'the turn is closed');
  assert.equal(run.status, 'success');
  assert.equal(run.finishedAt, null, 'an open chat has no end time');
  assert.equal(run.sessionId, 'sess_h1');
});

test('Hermes chat: a turn whose process died without a result ends with a visible error; the chat goes on', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { agent: 'hermes' });
  fs.rmSync(argvLog, { force: true });
  chat.chatSend(dir, chatId, 'hello');
  await idle(dir, chatId);
  chat.chatSend(dir, chatId, 'ORPHAN');
  const e = await idle(dir, chatId);
  const note = e.entries.at(-1);
  assert.equal(note.type, 'note');
  assert.equal(note.kind, 'error');
  assert.match(note.text, /^Hermes stopped without an answer/);
  assert.match(note.text, /provider connection reset/, 'the end of its stderr');
  assert.doesNotMatch(note.text, /Session:/, 'not the session id line');
  assert.equal(e.busy, false);
  let run = JSON.parse(fs.readFileSync(runJson(dir, chatId), 'utf8'));
  assert.equal(run.turn, null);
  assert.equal(run.sessionId, 'sess_h1r', 'the id it printed before dying – the next message resumes it');
  // listing again never adds a second note
  listRuns(dir);
  chat.chatEvents(dir, chatId, 0);
  assert.equal(chat.chatEvents(dir, chatId, 0).entries.filter((x) => x.type === 'note').length, 1);
  assert.equal(chat.chatSend(dir, chatId, 'after').ok, true);
  const e2 = await idle(dir, chatId);
  assert.equal(e2.entries.at(-2).text, 'Hi\nafter');
  const last = argvLines().at(-1);
  assert.equal(last.argv[last.argv.indexOf('--resume') + 1], 'sess_h1r');
});

test('Hermes chat: an orphaned turn found later (process gone, server restarted) is closed by chatEvents', () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { agent: 'hermes' });
  const runs = path.join(dataPathOf(dir), 'runs');
  const r = JSON.parse(fs.readFileSync(runJson(dir, chatId), 'utf8'));
  const py = (o) => JSON.stringify(o).replace(/("(?:[^"\\]|\\.)*")|([,:])/g, (m, s, p) => s || p + ' ');
  fs.writeFileSync(
    path.join(runs, `${chatId}.jsonl`),
    [
      JSON.stringify({ type: 'user', ccsPrompt: true, at: new Date().toISOString(), message: { content: [{ type: 'text', text: 'Dawaj' }] } }),
      py({ type: 'system', subtype: 'init', model: '', session_id: '' }),
      py({ type: 'tool_use', name: 'terminal', tool_call_id: 'call_a', input: { command: 'ls -la' } }),
      py({ type: 'tool_result', name: 'terminal', tool_call_id: 'call_a', output: JSON.stringify({ output: 'total 24', exit_code: 0, error: null }), duration_ms: 1, is_error: false }),
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(runs, `${chatId}.err`), 'Session: local-abc123\n\nsession_id: local-abc123\n');
  // what an old zenobot left: "success" with a turn of a dead process
  fs.writeFileSync(runJson(dir, chatId), JSON.stringify({ ...r, prompt: 'Dawaj', status: 'success', turn: { pid: 999999, startedAt: new Date().toISOString(), errAt: 0, stopping: false } }));
  const e = chat.chatEvents(dir, chatId, 0);
  assert.equal(e.busy, false);
  assert.deepEqual(e.entries.map((x) => x.role || x.type), ['user', 'tool', 'note']);
  assert.equal(e.entries[1].summary, 'ls -la');
  assert.equal(e.entries[2].text, 'Hermes stopped without an answer');
  assert.equal(e.sessionId, 'local-abc123');
});

test('Hermes chat: --yolo only when chosen, on every message', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { agent: 'hermes', permissionMode: 'yolo' });
  fs.rmSync(argvLog, { force: true });
  chat.chatSend(dir, chatId, 'one');
  await idle(dir, chatId);
  chat.chatSend(dir, chatId, 'two');
  await idle(dir, chatId);
  const [a, b] = argvLines();
  assert.ok(a.argv.includes('--yolo'));
  assert.ok(b.argv.includes('--yolo'));
  assert.ok(b.argv.includes('--resume'));
});

test('Hermes chat: Stop – a result written after SIGTERM still counts as stopped; the step in progress is visible', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { agent: 'hermes' });
  chat.chatSend(dir, chatId, 'slow');
  const busy = await until(() => {
    const e = chat.chatEvents(dir, chatId, 0);
    return e.busy && e.entries.some((x) => x.type === 'tool') && e;
  });
  assert.equal(chat.turnInProgress(busy.entries), true, 'last entry is a tool call → still working');
  assert.equal(busy.entries.at(-1).summary, 'npm test');
  assert.equal(chat.chatStop(dir, chatId).ok, true);
  const e = await idle(dir, chatId);
  const note = e.entries.find((x) => x.type === 'note');
  assert.equal(note?.kind, 'stopped');
  assert.ok(!e.entries.some((x) => x.type === 'result'), 'its failed result is not shown next to "stopped"');
  assert.equal(e.error, null);
  assert.equal(chat.turnInProgress(e.entries), false);
});

test('Hermes chat: a failed turn shows Hermes\' own error', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { agent: 'hermes' });
  chat.chatSend(dir, chatId, 'FAIL');
  const e = await idle(dir, chatId);
  const res = e.entries.at(-1);
  assert.equal(res.type, 'result');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'provider error: no credits');
});

test('Messages view: "working" only after the transcript moved in this terminal', () => {
  const sid = '11111111-2222-3333-4444-555555555555';
  const tdir = path.join(tmp, 'claude-config', 'projects', 'x');
  fs.mkdirSync(tdir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
  const file = path.join(tdir, `${sid}.jsonl`);
  const line = (o) => JSON.stringify({ sessionId: sid, cwd: tmp, timestamp: new Date().toISOString(), ...o }) + '\n';
  // a resumed session that ended in the middle of a turn: its last entry is a tool call
  fs.writeFileSync(file, line({ type: 'user', message: { role: 'user', content: 'old question' } }) + line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.js' } }] } }));
  const info = { agent: 'claude', sessionId: sid };
  const r1 = chat.sessionMessages(info, 0);
  assert.equal(r1.source, 'claude');
  assert.equal(r1.entries.at(-1).type, 'tool');
  assert.equal(r1.working, false, 'nothing happened in this terminal yet');
  fs.appendFileSync(file, line({ type: 'user', message: { role: 'user', content: 'new question' } }));
  const r2 = chat.sessionMessages(info, 0);
  assert.equal(r2.working, true);
  fs.appendFileSync(file, line({ type: 'assistant', message: { content: [{ type: 'text', text: 'answer' }] } }));
  assert.equal(chat.sessionMessages(info, 0).working, false);
});

test('Hermes chat: End → summary by Claude (haiku) over the chat transcript', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { agent: 'hermes' });
  chat.chatSend(dir, chatId, 'hello hermes');
  await idle(dir, chatId);
  assert.deepEqual(await chat.chatEnd(dir, chatId), { ok: true });
  const done = await until(() => {
    const r = listRuns(dir).find((x) => x.id === chatId);
    return r?.recap?.state === 'done' && r;
  });
  assert.equal(done.recap.summary, 'talked to hermes');
  const input = fs.readFileSync(recapIn, 'utf8');
  assert.match(input, /Agent: Hermes Agent/);
  assert.match(input, /USER: hello hermes/);
  assert.match(input, /AGENT: Looking\./);
});

test('turnInProgress: user message or tool call last → working', () => {
  assert.equal(chat.turnInProgress([]), false);
  assert.equal(chat.turnInProgress([{ role: 'user', text: 'x' }]), true);
  assert.equal(chat.turnInProgress([{ role: 'user', text: 'x' }, { type: 'tool', name: 'Read', ok: null }]), true);
  assert.equal(chat.turnInProgress([{ role: 'user', text: 'x' }, { role: 'assistant', text: 'y' }]), false);
});

test('zenobot serve API: Hermes chat and the agent picker behind token, Origin and registered projects', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { startServer } = await import('../src/server/serve.js');
  const dir = project();
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'chat-hermes-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const call = (name, args, headers = { Authorization: `Bearer ${TOKEN}` }) =>
      fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
    assert.equal((await call('chatStart', [dir, { agent: 'hermes' }], {})).status, 401);
    assert.equal((await call('sessionAgents', [dir], {})).status, 401);
    assert.equal((await call('chatStart', [dir, { agent: 'hermes' }], { Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.example' })).status, 403);
    const other = fs.mkdtempSync(path.join(tmp, 'other-'));
    assert.deepEqual((await (await call('chatStart', [other, { agent: 'hermes' }])).json()).result, { ok: false, error: 'unknown project' });
    assert.deepEqual((await (await call('sessionAgents', [other])).json()).result, { ok: false, error: 'unknown project' });
    const agents = (await (await call('sessionAgents', [dir])).json()).result;
    // + Google Antigravity (found or not – depends on this machine)
    assert.deepEqual(agents.agents.map((a) => [a.id, a.id === 'antigravity' || a.found]), [['claude', true], ['hermes', true], ['antigravity', true]]);
    const opts = (await (await call('chatOptions', [])).json()).result;
    assert.deepEqual(opts.hermesModes, ['rules', 'yolo']);
    assert.equal(opts.hermesDefaultMode, 'rules');
    const s = (await (await call('chatStart', [dir, { agent: 'hermes', permissionMode: 'yolo' }])).json()).result;
    assert.equal(s.ok, true);
    assert.deepEqual((await (await call('chatSend', [dir, s.chatId, 'from the phone'])).json()).result, { ok: true });
    let res;
    const end = Date.now() + 10000;
    do {
      res = (await (await call('chatEvents', [dir, s.chatId, 0])).json()).result;
      if (!res.busy) break;
      await new Promise((ok) => setTimeout(ok, 50));
    } while (Date.now() < end);
    assert.equal(res.busy, false);
    assert.equal(res.agent, 'hermes');
    assert.equal(res.permissionMode, 'yolo');
    assert.equal(res.entries.at(-2).text, 'Hi\nfrom the phone');
    assert.deepEqual((await (await call('chatEnd', [dir, s.chatId])).json()).result, { ok: true });
  } finally {
    await srv.close();
  }
});
