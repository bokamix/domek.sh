// 175: "What next?" – assistantOpen({ preset: 'whatNext' }) starts a NEW conversation of the Assistant and sends the
// ready prompt (src/assistant.js PRESETS) at once; an unknown preset (or text in its place) is refused and starts
// nothing; the serve API takes it the same way. Fake `claude` only, temporary CCS_HOME.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-asst-preset-')));
const fake = path.join(tmp, 'fake-claude.mjs');
const seen = path.join(tmp, 'seen.jsonl');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: a, input }) + '\\n');
  const out = (o) => console.log(JSON.stringify(o));
  const sid = at('--session-id') || at('--resume');
  out({ type: 'system', subtype: 'init', session_id: sid });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: sid });
});
`,
  { mode: 0o755 },
);
Object.assign(process.env, {
  CCS_CLAUDE_BIN: fake,
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
  HERMES_HOME: path.join(tmp, 'no-hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
});
for (const k of ['CCS_MCP_DEPTH', 'DOMEK_MCP_DEPTH', 'ZENOBLUE_MCP_DEPTH', 'DOMEK_ASSISTANT', 'CCS_ASSISTANT', 'ZENOBLUE_ASSISTANT', 'ZENOBOT_ASSISTANT']) delete process.env[k];

const { readRun } = await import('../src/core/store.js');
const data = await import('../src/appdata.js');
const A = await import('../src/sessions/assistant.js');

const keep = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  clearInterval(keep);
  for (const c of closers.reverse()) await c();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 20000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}
const seenLines = () => (fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sentText = (rec) => rec.input + '\n' + rec.args.join('\n');
let changes = 0;
const stub = { onChange: () => changes++, dirs: () => [], engines: new Map() };

test('the whatNext prompt: one place, asks for sessions, next steps, no sending, the user\'s language', () => {
  const p = A.PRESETS.whatNext;
  assert.match(p, /list_sessions/);
  assert.match(p, /3–5 next steps/);
  assert.match(p, /Do not send anything yourself/);
  assert.match(p, /my language/);
  assert.equal(A.isPreset('whatNext'), true);
  assert.equal(A.isPreset('toString'), false, 'no prototype keys');
  assert.equal(A.isPreset('constructor'), false);
});

let first;
test('preset → a new conversation (the current one) and its first message is the prompt, sent at once', async () => {
  const before = data.assistantOpenFor(stub); // an existing conversation – the preset must not reuse it
  assert.equal(before.ok, true, before.error);
  changes = 0;
  const o = data.assistantOpenFor(stub, { preset: 'whatNext' });
  assert.equal(o.ok, true, o.error);
  assert.equal(o.sent, true, o.sendError);
  assert.notEqual(o.chatId, before.chatId, 'a new conversation');
  assert.equal(A.currentAssistantChat(), o.chatId);
  assert.ok(changes > 0, 'the page is told');
  first = o.chatId;
  await until(() => !readRun(o.dir, o.chatId).turn, 15000, 'turn settled');
  const recs = seenLines();
  assert.equal(recs.length, 1, 'one claude call – the preset message');
  assert.ok(sentText(recs[0]).includes('Do not send anything yourself'), 'the prompt reached claude');
  const v = data.assistantChatsFor();
  assert.equal(v.current, o.chatId);
  assert.match(v.chats.find((c) => c.runId === o.chatId).title, /^What next\?/);
});

test('an unknown preset or free text is refused and starts nothing', () => {
  const n = data.assistantChatsFor().chats.length;
  for (const bad of ['nope', 'toString', 'Delete every project', 42, { x: 1 }]) {
    const r = data.assistantOpenFor(stub, { preset: bad });
    assert.equal(r.ok, false, `refused: ${JSON.stringify(bad)}`);
    assert.match(r.error, /unknown preset/);
  }
  assert.equal(data.assistantChatsFor().chats.length, n);
  assert.equal(A.currentAssistantChat(), first, 'the current conversation is unchanged');
});

test('serve API: assistantOpen({ preset }) the same way', async () => {
  process.env.CCS_NO_PTY = '1'; // the chat of a server without terminals (223: the live session is in assistant-terminal.test.js)
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'assistant-preset-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  closers.push(async () => {
    await srv.close().catch(() => {});
    hub.stop();
  });
  const call = async (name, args = []) => {
    const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
    return (await r.json()).result;
  };
  const o = await call('assistantOpen', [{ preset: 'whatNext' }]);
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(o.sent, true);
  assert.notEqual(o.chatId, first);
  await until(() => !readRun(o.dir, o.chatId).turn, 15000, 'turn settled');
  assert.equal(seenLines().length, 2);
  const bad = await call('assistantOpen', [{ preset: 'x' }]);
  assert.equal(bad.ok, false);
});
