// 170: the Assistant's conversations in the left column – their own list (activeView().assistant / assistantChats),
// newest started first, with the states of a project's chat; an ended one leaves the list (177) and the Inbox card then
// takes the newest open one or a new one; older ones behind "Show more";
// assistantOpen({ chatId }) opens exactly that conversation (and makes it the current one); a bad id or a project
// chat's id is refused; the Assistant never shows up in Active / Recent. Fake `claude` only, temporary CCS_HOME.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-asst-chats-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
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

const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { readRun, saveRun } = await import('../src/core/store.js');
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

const proj = fs.mkdtempSync(path.join(tmp, 'proj-'));
saveConfig(proj, { schedules: [] });
registerProject(proj, { approve: true });
const stub = { onChange: () => {}, dirs: () => [proj], engines: new Map() };

test('no Assistant folder yet → no list (activeView.assistant null, assistantChats empty)', () => {
  const r = data.assistantChatsFor();
  assert.equal(r.ok, true);
  assert.deepEqual(r.chats, []);
});

const ids = []; // oldest first
test('three conversations: newest started first, titled by their first message; a working one says so', async () => {
  for (const [i, text] of ['first: deploy status', 'second: what broke', 'third: plan the week'].entries()) {
    const o = i === 0 ? data.assistantOpenFor(stub) : data.assistantOpenFor(stub, { fresh: true });
    assert.equal(o.ok, true, o.error);
    ids.push(o.chatId);
    // distinct start times – the fixed order is by start
    const r = readRun(o.dir, o.chatId);
    saveRun(o.dir, { ...r, startedAt: new Date(Date.now() - (3 - i) * 60_000).toISOString() });
    assert.equal(data.chatSendFor(stub, o.dir, o.chatId, text).ok, true);
  }
  const busy = data.assistantChatsFor();
  assert.ok(busy.chats.some((c) => c.state === 'working'), 'a turn in flight → working');
  for (const id of ids) await until(() => !readRun(A.assistantDir(), id).turn, 15000, 'turn settled');
  const v = data.assistantChatsFor();
  assert.equal(v.ok, true, v.error);
  assert.deepEqual(v.chats.map((c) => c.runId), [...ids].reverse());
  assert.deepEqual(v.chats.map((c) => c.title), ['third: plan the week', 'second: what broke', 'first: deploy status']);
  assert.ok(v.chats.every((c) => c.state === 'open' && c.assistant && c.type === 'chat' && c.dir === v.dir));
  assert.equal(v.current, ids[2]);
  assert.deepEqual(v.chats.map((c) => c.current), [true, false, false]);
});

test('a new conversation nobody wrote in yet is listed (the current one) as "New conversation"', () => {
  const o = data.assistantOpenFor(stub, { fresh: true });
  const v = data.assistantChatsFor();
  assert.equal(v.chats[0].runId, o.chatId);
  assert.equal(v.chats[0].title, 'New conversation');
  // another one: the empty one before is no longer current → not listed (listRuns leaves it out, as in a project)
  const o2 = data.assistantOpenFor(stub, { fresh: true });
  const v2 = data.assistantChatsFor();
  assert.equal(v2.chats[0].runId, o2.chatId);
  assert.ok(!v2.chats.some((c) => c.runId === o.chatId));
  assert.equal(v2.chats.length, 4);
});

test('assistantOpen({ chatId }) opens exactly that conversation and makes it the current one', () => {
  const o = data.assistantOpenFor(stub, { chatId: ids[0] });
  assert.equal(o.ok, true, o.error);
  assert.equal(o.chatId, ids[0]);
  assert.equal(data.assistantOpenFor(stub).chatId, ids[0], 'the Inbox card opens it next');
  assert.equal(data.assistantChatsFor().current, ids[0]);
  // refused: a bad id, an unknown one, a project chat's id
  assert.equal(data.assistantOpenFor(stub, { chatId: '../x' }).ok, false);
  assert.equal(data.assistantOpenFor(stub, { chatId: 'nope-123' }).ok, false);
  const pc = data.chatStartFor(stub, proj, {});
  assert.equal(pc.ok, true, pc.error);
  assert.match(data.assistantOpenFor(stub, { chatId: pc.chatId }).error, /no such conversation/);
  assert.equal(data.assistantOpenFor(stub).chatId, ids[0], 'a refused id changes nothing');
});

test('177: an ended conversation leaves the list (even in a tab, even with Show more); idle ones beyond the limit go behind "Show more"', async () => {
  const end = await data.chatEndFor(stub, A.assistantDir(), ids[1]);
  assert.equal(end.ok, true, end.error);
  const v = data.assistantChatsFor();
  assert.ok(!v.chats.some((c) => c.runId === ids[1]), 'ended → not listed');
  // three more → six, five of them open; a day later none is fresh: the current one + the 3 newest others, 1 left out
  for (const t of ['fourth', 'fifth', 'sixth']) {
    const o = data.assistantOpenFor(stub, { fresh: true });
    ids.push(o.chatId);
    data.chatSendFor(stub, o.dir, o.chatId, t);
    await until(() => !readRun(o.dir, o.chatId).turn, 15000, 'turn settled');
  }
  data.assistantOpenFor(stub, { chatId: ids[0] }); // the oldest is the current one
  const later = new Date(Date.now() + 24 * 3600e3);
  const lv = data.assistantChatsView(later, {});
  assert.equal(lv.total, 5, 'the ended one is not counted');
  assert.deepEqual(lv.chats.map((c) => c.runId), [ids[5], ids[4], ids[3], ids[0]]);
  assert.equal(lv.more, 1);
  const all = data.assistantChatsView(later, { assistantLimit: 23 });
  assert.deepEqual(all.chats.map((c) => c.runId), [ids[5], ids[4], ids[3], ids[2], ids[0]]);
  assert.ok(all.chats.every((c) => c.open && c.state !== 'ended'));
  assert.equal(all.more, 0);
  data.assistantOpenFor(stub, { chatId: ids[5] });
  const plain = data.assistantChatsView(later, {});
  assert.deepEqual(plain.chats.map((c) => c.runId), [ids[5], ids[4], ids[3], ids[2]]);
  assert.equal(plain.more, 1);
  // open in a tab of this client → live, shown whatever the limit; an ended one is not brought back by its tab
  const tabbed = data.assistantChatsView(later, { openChats: [ids[0], ids[1]] });
  assert.deepEqual(tabbed.chats.map((c) => c.runId), [ids[5], ids[4], ids[3], ids[2], ids[0]]);
  assert.equal(tabbed.more, 0);
});

test('activeView: the Assistant has its own list – never in Active or Recent', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const hub = new Hub({ mode: 'serve' }).start();
  closers.push(async () => hub.stop());
  const v = data.activeView(hub, [], new Date(), {});
  assert.ok(v.assistant, 'assistant list');
  assert.equal(v.assistant.chats.length >= 4, true);
  const dir = A.assistantDir();
  assert.ok(!v.active.some((a) => a.dir === dir || ids.includes(a.runId)));
  assert.ok(!v.recent.some((a) => a.dir === dir || ids.includes(a.runId)));
});

test('177: ending the current conversation → the Inbox card takes the newest open one, none open → a new one', async () => {
  const dir = A.assistantDir();
  assert.equal(data.assistantChatsFor().current, ids[5]);
  assert.equal((await data.chatEndFor(stub, dir, ids[5])).ok, true);
  const o = data.assistantOpenFor(stub);
  assert.equal(o.ok, true, o.error);
  assert.equal(o.chatId, ids[4], 'the newest open one, not the ended current one');
  assert.equal(data.assistantChatsFor().current, ids[4]);
  assert.ok(!data.assistantChatsFor().chats.some((c) => c.runId === ids[5]));
  // the history keeps the ended one (its entry is there, ended)
  assert.equal(readRun(dir, ids[5]).chat.open, false);
  for (const id of [ids[4], ids[3], ids[2], ids[0]]) assert.equal((await data.chatEndFor(stub, dir, id)).ok, true);
  const n = data.assistantOpenFor(stub);
  assert.equal(n.ok, true, n.error);
  assert.ok(!ids.includes(n.chatId), 'nothing open → a new conversation');
  const v = data.assistantChatsFor();
  assert.deepEqual(v.chats.map((c) => c.runId), [n.chatId]);
  assert.equal(v.chats[0].title, 'New conversation');
  // the empty new one ended → deleted; the next open starts another new one
  const e = await data.chatEndFor(stub, dir, n.chatId);
  assert.equal(e.deleted, true);
  const n2 = data.assistantOpenFor(stub);
  assert.ok(n2.ok && n2.chatId !== n.chatId && !ids.includes(n2.chatId));
});

test('serve API: assistantChats lists them, assistantOpen({ chatId }) opens one', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'assistant-chats-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  closers.push(async () => {
    await srv.close().catch(() => {});
    hub.stop();
  });
  const call = async (name, args = []) => {
    const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
    return (await r.json()).result;
  };
  const l = await call('assistantChats', [{ assistantLimit: 50 }]);
  assert.equal(l.ok, true, JSON.stringify(l));
  // everything of ids ended in the test before – only the new empty current conversation is listed
  assert.equal(l.chats.length, 1);
  assert.ok(!ids.includes(l.chats[0].runId) && l.chats[0].current);
  // an ended one opened by its id (search, history) becomes the current one – a message continues it
  const o = await call('assistantOpen', [{ chatId: ids[2] }]);
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(o.chatId, ids[2]);
  assert.equal((await call('assistantChats')).current, ids[2]);
  assert.equal((await call('active', [{}])).assistant.current, ids[2]);
});
