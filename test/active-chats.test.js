// Active shows only chats that live now (working / waiting / open in a tab of this client / active in the last
// chatActiveMinutes); other open chats go to Recent ("open – continue"); the owner's tick ends chats idle for
// chatAutoEndHours (summary as with End, never during a turn, 0 = never, idempotent). Global config fields.
// Fake `claude` only, temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-031-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const out = (o) => console.log(JSON.stringify(o));
  if (a.includes('--json-schema')) return out({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { summary: 'a summary', steps: [], files: [], todo: [] } });
  const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
  const sid = at('--session-id') || at('--resume');
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-test' });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok: ' + input }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.01, duration_ms: 5, num_turns: 1, session_id: sid });
});
`,
);
fs.chmodSync(fake, 0o755);

process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');

const chat = await import('../src/sessions/chat.js');
const data = await import('../src/appdata.js');
const { Engine } = await import('../src/core/engine.js');
const { listRuns, readJson, runFile, saveRun } = await import('../src/core/store.js');
const { saveConfig, chatActiveMinutes, chatAutoEndHours } = await import('../src/core/config.js');
const registry = await import('../src/core/registry.js');
const approve = await import('../src/guards/approve.js');
const updateGlobalConfig = (o) => registry.updateGlobalConfig((cfg) => Object.assign(cfg, o));

const keep = setInterval(() => {}, 1000); // fake claude is unref'd – hold the event loop
const kids = [];
after(() => {
  clearInterval(keep);
  for (const k of kids) k.kill('SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  return dir;
}
const hubOf = (dir) => ({ dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: 'claude', projectDir: dir }]]) });
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((ok) => setTimeout(ok, 50));
  }
}
const run = (dir, id) => readJson(runFile(dir, id, 'json'));
/** A chat with one answered message. */
async function chatWithMessage(dir, text = 'hello') {
  const s = chat.chatStart(dir, { permissionMode: 'acceptEdits' });
  assert.equal(s.ok, true, s.error);
  assert.equal(chat.chatSend(dir, s.chatId, text).ok, true);
  await until(() => !chat.chatEvents(dir, s.chatId, 0).busy);
  return s.chatId;
}
/** A chat with a turn in flight: its "process" is a live child that never answers. */
function busyChat(dir) {
  const s = chat.chatStart(dir, { permissionMode: 'acceptEdits' });
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  kids.push(child);
  const r = run(dir, s.chatId);
  const startedAt = new Date().toISOString();
  fs.appendFileSync(runFile(dir, s.chatId, 'jsonl'), JSON.stringify({ type: 'user', ccsPrompt: true, message: { role: 'user', content: 'long job' } }) + '\n');
  saveRun(dir, { ...r, status: 'running', turn: { pid: child.pid, startedAt, errAt: 0, stopping: false } });
  return s.chatId;
}
const H = 3_600_000;

test('config: chatActiveMinutes / chatAutoEndHours – defaults, 0, invalid values', () => {
  assert.equal(chatActiveMinutes(), 30);
  assert.equal(chatAutoEndHours(), 0); // never by default
  updateGlobalConfig({ chatActiveMinutes: 5, chatAutoEndHours: 0 });
  assert.equal(chatActiveMinutes(), 5);
  assert.equal(chatAutoEndHours(), 0);
  updateGlobalConfig({ chatActiveMinutes: 'abc', chatAutoEndHours: -3 });
  assert.equal(chatActiveMinutes(), 30);
  assert.equal(chatAutoEndHours(), 0);
  updateGlobalConfig({ chatActiveMinutes: '45', chatAutoEndHours: 24 });
  assert.equal(chatActiveMinutes(), 45);
  assert.equal(chatAutoEndHours(), 24);
  updateGlobalConfig({ chatActiveMinutes: undefined, chatAutoEndHours: undefined });
  assert.equal(chatActiveMinutes(), 30);
});

test('activeView: a fresh chat is Active ("open"), an old one goes to Recent, a tab keeps it Active, working always Active', async () => {
  const dir = project();
  const hub = hubOf(dir);
  const id = await chatWithMessage(dir);
  const busy = busyChat(dir);
  const now = new Date();
  let v = data.activeView(hub, [], now);
  const row = v.active.find((a) => a.runId === id);
  assert.equal(row?.type, 'chat');
  assert.equal(row.state, 'open'); // never "idle" for a chat
  assert.ok(row.lastAt);
  assert.equal(v.active.find((a) => a.runId === busy)?.state, 'working');
  assert.ok(!v.active.some((a) => a.state === 'idle'));

  // 31 minutes later: the idle chat leaves Active and shows in Recent as open; the busy one stays
  const later = new Date(now.getTime() + 31 * 60_000);
  v = data.activeView(hub, [], later);
  assert.equal(v.active.find((a) => a.runId === id), undefined);
  const rec = v.recent.find((a) => a.runId === id);
  assert.equal(rec?.open, true);
  assert.equal(rec.type, 'chat');
  assert.equal(rec.finishedAt, null);
  assert.equal(v.active.find((a) => a.runId === busy)?.state, 'working');

  // open in a tab of this client → Active again; junk in the list is ignored
  v = data.activeView(hub, [], later, { openChats: [id, '../x', 42, null] });
  assert.equal(v.active.find((a) => a.runId === id)?.state, 'open');
  assert.equal(v.recent.find((a) => a.runId === id), undefined);
  v = data.activeView(hub, [], later, { openChats: 'nope' });
  assert.equal(v.active.find((a) => a.runId === id), undefined);

  // chatActiveMinutes from the global config
  updateGlobalConfig({ chatActiveMinutes: 60 });
  v = data.activeView(hub, [], later);
  assert.equal(v.active.find((a) => a.runId === id)?.state, 'open');
  updateGlobalConfig({ chatActiveMinutes: undefined });

  // activity = the transcript's mtime: a new message makes an aged chat fresh again
  const old = new Date(Date.now() - 2 * H);
  fs.utimesSync(runFile(dir, id, 'jsonl'), old, old);
  const r = run(dir, id);
  saveRun(dir, { ...r, startedAt: old.toISOString() });
  v = data.activeView(hub, []);
  assert.equal(v.recent.find((a) => a.runId === id)?.open, true);
  assert.equal(chat.chatSend(dir, id, 'again').ok, true);
  await until(() => !chat.chatEvents(dir, id, 0).busy);
  v = data.activeView(hub, []);
  assert.equal(v.active.find((a) => a.runId === id)?.state, 'open');
});

test('waiting for an approval: Active ("waiting") however old, never auto-ended', async () => {
  const dir = project();
  const hub = hubOf(dir);
  const id = busyChat(dir);
  approve.createRequest(id, { tool: 'Bash', input: { command: 'rm -rf build' } });
  const old = new Date(Date.now() - 20 * H);
  fs.utimesSync(runFile(dir, id, 'jsonl'), old, old);
  saveRun(dir, { ...run(dir, id), startedAt: old.toISOString() });
  const v = data.activeView(hub, [], new Date());
  assert.equal(v.active.find((a) => a.runId === id)?.state, 'waiting');
  assert.deepEqual(chat.autoEndIdleChats(dir, listRuns(dir), { now: Date.now(), limitMs: 12 * H }), []);
  assert.equal(run(dir, id).chat.open, true);
});

test('activeView: every open chat stays in Recent next to the last 8 ended sessions', async () => {
  const dir = project();
  const hub = hubOf(dir);
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push(await chatWithMessage(dir, `m${i}`));
  for (const id of ids.slice(0, 9)) await chat.chatEnd(dir, id);
  const v = data.activeView(hub, [], new Date(Date.now() + 2 * H));
  assert.equal(v.recent.filter((a) => !a.open).length, 8);
  assert.equal(v.recent.find((a) => a.runId === ids[9])?.open, true);
});

test('auto-end: the owner ends an idle chat with a summary; not during a turn; second tick does nothing; 0 = never', async () => {
  const dir = project();
  const lines = [];
  const e = new Engine(dir, { mode: 'test', log: (m) => lines.push(m) });
  const id = await chatWithMessage(dir);
  const fresh = await chatWithMessage(dir, 'fresh');
  const busy = busyChat(dir);
  const empty = chat.chatStart(dir, {}).chatId; // never got a message

  // 0 = never
  updateGlobalConfig({ chatAutoEndHours: 0 });
  e.tick(new Date(Date.now() + 100 * H));
  assert.equal(run(dir, id).chat.open, true);
  // the default is never too
  updateGlobalConfig({ chatAutoEndHours: undefined });
  e.tick(new Date(Date.now() + 100 * H));
  assert.equal(run(dir, id).chat.open, true);
  updateGlobalConfig({ chatAutoEndHours: 12 });

  // 11 h: nothing yet
  e.tick(new Date(Date.now() + 11 * H));
  assert.equal(run(dir, id).chat.open, true);

  // the fresh chat gets a new message "later" – age the others' transcripts by 13 h instead of moving the clock
  const old = new Date(Date.now() - 13 * H);
  for (const x of [id, busy, empty]) {
    fs.utimesSync(runFile(dir, x, 'jsonl'), old, old);
    saveRun(dir, { ...run(dir, x), startedAt: old.toISOString(), ...(run(dir, x).turn ? { turn: run(dir, x).turn } : {}) });
  }
  e.tick(new Date());
  await until(() => lines.some((l) => l.includes(id)));
  const r = run(dir, id);
  assert.equal(r.chat.open, false);
  assert.ok(r.finishedAt);
  assert.match(lines.find((l) => l.includes(id)), /ended after 1[34](\.\d)? h without activity/);
  await until(() => (listRuns(dir), run(dir, id).recap?.state === 'done'));
  assert.equal(run(dir, id).recap.summary, 'a summary');
  // the busy chat (turn in flight) and the fresh one are left alone; an empty chat is not listed at all (listRuns
  // drops it a day after its start) – auto-end never touches it
  assert.equal(run(dir, busy).chat.open, true);
  assert.equal(run(dir, fresh).chat.open, true);
  assert.equal(run(dir, empty).chat.open, true);
  assert.ok(!lines.some((l) => l.includes(empty) || l.includes(busy) || l.includes(fresh)));

  // idempotent: a second tick ends nothing again
  const n = lines.length;
  e.tick(new Date());
  await new Promise((ok) => setTimeout(ok, 200));
  assert.equal(lines.slice(n).filter((l) => l.startsWith('[chat]')).length, 0);
  updateGlobalConfig({ chatAutoEndHours: undefined });
  e.stop();
});

test('auto-end: at most two chats per tick (no pile of summaries at once)', async () => {
  const dir = project();
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await chatWithMessage(dir, `x${i}`));
  const ended = chat.autoEndIdleChats(dir, listRuns(dir), { now: Date.now() + 13 * H, limitMs: 12 * H });
  assert.equal(ended.length, 2);
  await until(() => ended.every((x) => run(dir, x).chat.open === false));
  const rest = chat.autoEndIdleChats(dir, listRuns(dir), { now: Date.now() + 13 * H, limitMs: 12 * H });
  assert.deepEqual(rest, ids.filter((x) => !ended.includes(x)));
  assert.deepEqual(chat.autoEndIdleChats(dir, listRuns(dir), { now: Date.now() + 13 * H, limitMs: 0 }), []);
});

// 146 e2: the page gives each message an id – the same id again (Retry after a lost answer, a queue flushed twice)
// is answered ok and never sent a second time, also while the first one still runs
test('chatSend with the same message id twice: one message, the second answered ok (duplicate)', async () => {
  const dir = project();
  const s = chat.chatStart(dir, { permissionMode: 'acceptEdits' });
  assert.equal(s.ok, true, s.error);
  const users = () => chat.chatEvents(dir, s.chatId, 0).entries.filter((e) => e.type === 'user' || e.role === 'user').length;
  const r1 = chat.chatSend(dir, s.chatId, { text: 'once only', mid: 'mtest1' });
  assert.equal(r1.ok, true, r1.error);
  const r2 = chat.chatSend(dir, s.chatId, { text: 'once only', mid: 'mtest1' }); // its turn may still run
  assert.equal(r2.ok, true, r2.error);
  assert.equal(r2.duplicate, true);
  await until(() => !chat.chatEvents(dir, s.chatId, 0).busy);
  assert.equal(chat.chatSend(dir, s.chatId, { text: 'once only', mid: 'mtest1' }).duplicate, true); // and after it
  const log = fs.readFileSync(runFile(dir, s.chatId, 'jsonl'), 'utf8');
  assert.equal(log.match(/once only/g).length >= 1, true);
  assert.equal(log.split('\n').filter((l) => l.includes('"ccsPrompt":true')).length, 1, 'the message was sent twice');
  assert.ok(users() >= 1);
  // a new id is a new message; a busy turn says so (busy: the page's queue waits)
  assert.equal(chat.chatSend(dir, s.chatId, { text: 'second', mid: 'mtest2' }).ok, true);
  const busy = chat.chatSend(dir, s.chatId, { text: 'third', mid: 'mtest3' });
  if (!busy.ok) assert.equal(busy.busy, true);
  await until(() => !chat.chatEvents(dir, s.chatId, 0).busy);
  // an id that is no id is ignored (sent as usual)
  assert.equal(chat.chatSend(dir, s.chatId, { text: 'odd', mid: 'bad id with spaces' }).ok, true);
  await until(() => !chat.chatEvents(dir, s.chatId, 0).busy);
  assert.ok(run(dir, s.chatId).chat.mids.includes('mtest2'));
});
