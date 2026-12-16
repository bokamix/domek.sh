// "Not delivered" of the Inbox (src/appdata/messages.js): which messages are there and count, what a row knows of its
// conversation, nothing of it in notifications; Send again (the same id) types a message once, only into its own
// conversation; a message dismissed on one device leaves the others. Fake `claude` only (CCS_CLAUDE_BIN).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-undel-')));
const fake = path.join(tmp, 'fake-claude.mjs');
const modeFile = path.join(tmp, 'mode');
const setMode = (m) => fs.writeFileSync(modeFile, m);
setMode('normal');
// normal: each message becomes a "user" line · mute: reads it, records nothing. Everything typed goes to typed.log
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const a = process.argv.slice(2);
if (a.includes('--json-schema')) {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'fake', steps: [], files: [], todo: [] } })));
} else {
  process.stdin.setRawMode?.(true);
  const sid = a.includes('--session-id') ? a[a.indexOf('--session-id') + 1] : a[a.indexOf('--resume') + 1];
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const add = (...o) => fs.appendFileSync(path.join(d, sid + '.jsonl'), o.map((x) => JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), ...x })).join('\\n') + '\\n');
  if (!a.includes('--resume')) add({ type: 'user', message: { role: 'user', content: 'fix the readme' } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
  process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
  let got = '';
  process.stdin.on('data', (b) => {
    got += String(b).replace(/\\x1b\\[20[01]~/g, '');
    if (!got.includes('\\r')) return;
    const t = got.replace(/\\r/g, '');
    got = '';
    fs.appendFileSync(${JSON.stringify(path.join(tmp, 'typed.log'))}, t + '\\n');
    if (fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8') === 'normal') add({ type: 'user', message: { role: 'user', content: t } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
  });
}
`,
);
fs.chmodSync(fake, 0o755);
Object.assign(process.env, {
  CCS_CLAUDE_BIN: fake,
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
  HERMES_HOME: path.join(tmp, 'no-hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
  SHELL: '/bin/sh',
  PS1: '$ ',
});
delete process.env.CCS_NO_PTY;
delete process.env.CCS_TERMINAL_IDLE_MS;

const L = await import('../src/sessions/message-log.js');
const T = await import('../src/sessions/message-track.js');
const data = await import('../src/appdata.js');
const { itemEvent, createInboxEvents } = await import('../src/notify/inbox-events.js');
const { createPings } = await import('../src/notify/pings.js');
const { loadPty } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');

const keep = setInterval(() => {}, 1000);
const servers = [];
after(async () => {
  clearInterval(keep);
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const TOKEN = 'undelivered-token-1234567890';
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 15000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(40);
  }
}
function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  return dir;
}
const typed = (t) => (fs.existsSync(path.join(tmp, 'typed.log')) ? fs.readFileSync(path.join(tmp, 'typed.log'), 'utf8').split('\n').filter((l) => l === t).length : 0);
const SECRET = 'GREEN-GIRAFFE-9917';

test('the Inbox: failed messages only, counted, with their conversation; gone when it is not there; a removed project only in the log', async () => {
  const dir = project();
  const hub = new Hub({ mode: 'serve' });
  const c = data.chatStartFor(hub, dir, {});
  assert.equal(c.ok, true, c.error);
  const mk = (id, over, more) => L.beginMessage({ id, text: `text of ${id}`, kind: 'chat', via: 'chat', dir, runId: c.chatId, agent: 'claude', title: 'A chat', ...over }, more);
  const failed = [{ e: 'failed', reason: 'why not' }];
  mk('munit0000001', { text: SECRET, at: Date.now() - 60_000 }, failed);
  mk('munit0000002', { runId: 'sess-deleted', kind: 'session', text: 'x'.repeat(9000) }, failed);
  mk('munit0000003', { dir: path.join(tmp, 'not-a-project') }, failed);
  mk('munit0000004', {}, [{ e: 'unconfirmed', reason: 'a command' }]);
  mk('munit0000005', {}, [{ e: 'arrived' }]);
  mk('munit0000006', { host: { pid: process.pid, token: 'other' }, at: Date.now() - 180_000 }); // left by a stopped host before it was typed
  mk('munit0000008', { host: { pid: process.pid, token: 'other' } }, [{ e: 'sent' }]); // …typed, but nothing says it arrived
  mk('munit0000007', { runId: null, sessionId: 'abc-outside', at: Date.now() - 120_000 }, failed);
  const box = data.inboxView(hub, []);
  const items = box.items.filter((i) => i.type === 'not_delivered');
  assert.deepEqual(items.map((i) => [i.message.id, i.message.gone]), [['munit0000002', true], ['munit0000001', false], ['munit0000007', false], ['munit0000006', false]], 'newest first; a chat from outside opens by its session id');
  assert.equal(box.count, 4);
  assert.equal(box.newOutputs, 0);
  assert.deepEqual([...box.undelivered].sort(), ['munit0000001', 'munit0000002', 'munit0000003', 'munit0000006', 'munit0000007']);
  const act = data.activeView(hub, []);
  assert.equal(act.inbox, 4);
  assert.ok(act.inboxDirs.includes(dir));
  assert.deepEqual([...act.undelivered].sort(), [...box.undelivered].sort());
  const [long, it] = items;
  assert.deepEqual([long.message.more, long.message.text.length], [true, 4000]);
  assert.deepEqual([it.message.text, it.message.reason, it.source.runId, it.project], [SECRET, 'why not', c.chatId, path.basename(dir)]);
  // no notification of any kind, no ping of the Assistant; the text only in the message itself
  assert.equal(itemEvent(it), null);
  const ev = createInboxEvents();
  ev.observe([]);
  assert.deepEqual(ev.observe(items), []);
  const pings = createPings({ dir: path.join(tmp, 'pings'), summarize: null });
  assert.equal(pings.observe(items).created.length, 0);
  assert.ok(!JSON.stringify({ ...it, message: null }).includes(SECRET));
  // the whole log: the removed project too, with gone
  const log = await data.messageLogView(hub, {});
  const by = Object.fromEntries(log.messages.map((m) => [m.id, m]));
  assert.equal(by.munit0000003.gone, true);
  assert.equal(by.munit0000002.text.length, 9000);
  assert.equal(by.munit0000005.state, 'arrived');
  // Dismiss: out of the Inbox and the counter, told to the other devices by its id, never reported back
  assert.equal(T.messageLogRemove('munit0000001').ok, true);
  assert.equal(data.inboxView(hub, []).items.some((i) => i.key === 'message:munit0000001'), false);
  assert.deepEqual((await data.messageLogView(hub, { ids: ['munit0000001', 'munit0000002', 'mnever000001'] })).removed, ['munit0000001']);
  assert.equal(T.messageReport([{ id: 'munit0000001', text: SECRET, dir }]).states.munit0000001, 'removed');
  assert.equal(L.readMessage('munit0000001'), null);
  assert.ok(!fs.readdirSync(L.messagesDir()).some((f) => fs.readFileSync(path.join(L.messagesDir(), f), 'utf8').includes(SECRET)), 'the text is gone from the disk');
  // …until the user sends it again: the same id, a normal entry
  L.beginMessage({ id: 'munit0000001', text: 'again', dir, runId: c.chatId });
  assert.equal(L.wasRemoved('munit0000001'), false);
  for (const m of L.readMessages()) L.removeMessage(m.id);
});

test('chat: sent again with the same id after a failure → one message in the conversation, the entry is "arrived"', async () => {
  const dir = project();
  const hub = new Hub({ mode: 'serve' });
  const c = data.chatStartFor(hub, dir, {});
  L.beginMessage({ id: 'mchatagain01', text: 'once please', kind: 'chat', dir, runId: c.chatId }, [{ e: 'failed', reason: 'no connection' }]);
  for (let i = 0; i < 2; i++) assert.equal(data.chatSendFor(hub, dir, c.chatId, { text: 'once please', mid: 'mchatagain01' }).ok, true);
  assert.equal(L.readMessage('mchatagain01').state, 'arrived');
  const said = data.chatEventsFor(dir, c.chatId, 0).entries.filter((e) => e.role === 'user' && e.text === 'once please');
  assert.equal(said.length, 1);
  assert.equal(data.inboxView(hub, []).items.some((i) => i.type === 'not_delivered'), false);
});

test('the bubble: dismissed elsewhere → it goes; one the log does not know stays', () => {
  const box = {};
  box.globalThis = box;
  vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/msg-out.js', import.meta.url), 'utf8'), box);
  const K = box.zbMsgOut;
  const outs = () => ['failed', 'sent', 'sending', 'queued'].map((state) => ({ id: `m${state}`, text: state, state, at: Date.now(), sentAt: Date.now() }));
  const removed = Object.fromEntries(outs().map((o) => [o.id, { state: 'removed' }]));
  assert.deepEqual([...K.settle(outs(), null, { states: removed })].map((o) => o.state), ['sending', 'queued'], 'one being sent again stays');
  assert.equal(K.settle(outs(), null, { states: {} }).length, 4);
  // the copy for a device that did not send it: a "Not sent" bubble with Retry, the same id
  const [o] = K.fromSaved([K.savedOf({ id: 'mother000001', text: 'two\nlines', at: '2026-12-16T10:00:00.000Z', reason: 'it ended' }, ['\x1b[200~two\rlines\x1b[201~'], { dir: '/p', runId: 'r' })]);
  assert.deepEqual([o.id, o.state, o.error, o.next, o.writes.length, o.writes.at(-1)], ['mother000001', 'failed', 'it ended', 0, 2, '\r']);
});

// ---------- live sessions through domek serve ----------
async function server() {
  const srv = await startServer({ hub: new Hub({ mode: 'serve' }).start(), host: '127.0.0.1', port: 0, token: TOKEN, localSocket: false });
  servers.push(srv);
  return srv;
}
async function page(srv) {
  const ws = await new Promise((ok, no) => {
    const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    w.on('open', () => ok(w));
    w.on('error', no);
  });
  const msgs = [];
  ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
  let req = 0;
  const call = async (t, args, extra = {}) => {
    const r = ++req;
    ws.send(JSON.stringify({ t, req: r, args, ...extra }));
    return until(() => msgs.find((m) => m.t === 'reply' && m.req === r)?.result, 8000, `reply to ${t}`);
  };
  const text = (id) => msgs.filter((m) => m.t === 'pty:data' && m.args[0] === id).map((m) => m.args[1]).join('');
  return { ws, msgs, call, text };
}
async function api(srv, name, ...args) {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
  return (await r.json()).result;
}
const stateOf = (id, state) => until(() => L.readMessage(id)?.state === state, 15000, `${id} = ${state}`);
const piece = (p, id, mid, i, d, text) => p.call('pty:write', [], { id, d, key: `${mid}.${i}:0`, msg: { id: mid, i, of: 2, via: 'messages', ...(text ? { text } : {}) } });
async function sendMsg(p, id, mid, text) {
  const a = await piece(p, id, mid, 0, text, text);
  if (!a.ok || a.done) return a;
  await wait(120);
  return piece(p, id, mid, 1, '\r');
}
async function session(srv, dir) {
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
  return { p, id: r.id, runId: r.runId };
}

test('Send again to a live session: typed once more under the same id, then never again – from any device, any way', { skip }, async () => {
  const srv = await server();
  const dir = project();
  const s = await session(srv, dir);
  const other = await session(srv, dir);
  // typed, but the session goes to sleep without it → "failed" on the very same terminal (its write keys are known there)
  setMode('mute');
  const text = 'send me again';
  assert.equal((await s.p.call('pty:reply', [s.id, text, { mid: 'magain000001', via: 'inbox' }])).ok, true);
  await until(() => typed(text) === 1, 8000, 'typed');
  srv.terminals.terms.sleep(s.id);
  await stateOf('magain000001', 'failed');
  const it = (await api(srv, 'inbox')).items.find((i) => i.key === 'message:magain000001');
  assert.deepEqual([it.message.runId, it.message.gone], [s.runId, false]);
  setMode('normal');
  // not into another conversation, not without an entry
  const wrong = await other.p.call('pty:reply', [other.id, text, { mid: 'magain000001', again: true }]);
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /another conversation/);
  assert.equal((await s.p.call('pty:reply', [s.id, text, { mid: 'mnotthere001', again: true }])).ok, false);
  // two devices at once, and a Retry of the bubble on a third
  const b = await page(srv);
  await b.call('pty:attach', [s.id, { cols: 80, rows: 24 }, null]);
  const r = await Promise.all([s.p.call('pty:reply', [s.id, text, { mid: 'magain000001', again: true }]), b.call('pty:reply', [s.id, text, { mid: 'magain000001', again: true }])]);
  assert.deepEqual(r.map((x) => x.ok), [true, true], JSON.stringify(r));
  assert.equal((await sendMsg(b, s.id, 'magain000001', text)).ok, true);
  await stateOf('magain000001', 'arrived');
  assert.equal((await api(srv, 'inbox')).items.some((i) => i.type === 'not_delivered'), false);
  // it got there: neither the Inbox nor a stale bubble types it again
  assert.equal((await s.p.call('pty:reply', [s.id, text, { mid: 'magain000001', again: true }])).done, true);
  assert.equal((await sendMsg(b, s.id, 'magain000001', text)).done, true);
  await wait(600);
  assert.equal(typed(text), 2, 'the lost one and exactly one more');
  // Dismiss on one page: the others are told at once, the bubble's poll hears "removed"
  L.beginMessage({ id: 'mdismiss0001', text: 'x', kind: 'session', dir, runId: s.runId }, [{ e: 'failed', reason: 'r' }]);
  await api(srv, 'inbox');
  await wait(500);
  const seen = b.msgs.length;
  assert.equal((await api(srv, 'messageLogRemove', 'mdismiss0001')).ok, true);
  await until(() => b.msgs.slice(seen).some((m) => m.t === 'changed' && m.args?.[0]?.includes('inbox')), 2000, 'changed');
  const m = await b.call('pty:messages', [], { id: s.id, since: 0, sent: ['mdismiss0001'] });
  assert.equal(m.out.mdismiss0001.state, 'removed');
  for (const x of [s.p, other.p, b]) x.ws.close();
});
