// The log of messages sent to agents (src/sessions/message-log.js): one file per message (0600), states, limits, two
// processes writing at once, what a page reports; the text never reaches the diagnostic logs, their export or a bug
// report. The desktop app's confirmed write (remote-terms.js) and its bridge.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import http from 'node:http';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-mlog-')));
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const HOME = path.join(tmp, 'home');
Object.assign(process.env, {
  CCS_HOME: HOME,
  CCS_CLAUDE_BIN: path.join(tmp, 'no-claude'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  HERMES_HOME: path.join(tmp, 'hermes'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_NO_UPDATE_CHECK: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
});
const L = await import('../src/sessions/message-log.js');
const T = await import('../src/sessions/message-track.js');
const diag = await import('../src/server/diag.js');
const bug = await import('../src/server/bugreport.js');
const data = await import('../src/appdata.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { createRemoteTerms } = await import('../src/sessions/remote-terms.js');

const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  diag.stopDiag();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const SECRET = 'PURPLE-ELEPHANT-4471';
const file = (id) => path.join(HOME, 'messages', `${id}.jsonl`);

test('one file per message, private; a Retry is the same entry; a removed one stays removed', () => {
  const id = L.newMessageId();
  assert.ok(L.validMessageId(id));
  assert.equal(L.beginMessage({ id, text: 'hello', dir: '/p', runId: 'sess-1', agent: 'claude', kind: 'session', via: 'messages' }), true);
  assert.equal(fs.statSync(file(id)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file(id))).mode & 0o777, 0o700);
  assert.equal(L.readMessage(id).state, 'pending');
  L.noteMessage(id, 'failed', { reason: 'why' });
  assert.deepEqual([L.readMessage(id).state, L.readMessage(id).reason], ['failed', 'why']);
  L.beginMessage({ id, text: 'hello', dir: '/p', runId: 'sess-1' }); // Retry
  assert.deepEqual([L.readMessage(id).state, L.readMessage(id).attempts, L.readMessages().length], ['pending', 2, 1]);
  L.noteMessage(id, 'sent');
  L.noteMessage(id, 'failed', { reason: 'no answer', from: 'page' }); // the page did not hear it was typed
  assert.equal(L.readMessage(id).state, 'pending');
  L.noteMessage(id, 'arrived');
  L.noteMessage(id, 'failed', { reason: 'late' });
  assert.equal(L.readMessage(id).state, 'arrived');
  const pub = L.publicMessage(L.readMessage(id));
  assert.deepEqual(Object.keys(pub).sort(), ['agent', 'at', 'attempts', 'dir', 'id', 'kind', 'reason', 'runId', 'sent', 'sessionId', 'state', 'text', 'title', 'updatedAt', 'via']);
  assert.equal(L.removeMessage(id), true);
  assert.equal(L.noteMessage(id, 'failed'), false, 'a late event must not bring it back');
  assert.equal(fs.existsSync(file(id)), false);
  // an id from a page is never a path
  for (const bad of ['../x', 'm/../../etc', 'm', '', null, 'M123456789']) assert.equal(L.beginMessage({ id: bad, text: 'x' }), false);
});

test('limits: the old go, over the number those that arrived go first; a folder that cannot be written stops nothing', () => {
  for (const f of fs.readdirSync(path.join(HOME, 'messages'))) fs.unlinkSync(path.join(HOME, 'messages', f));
  const made = [];
  for (let i = 0; i < 8; i++) {
    const id = `mlimit0000${i}`;
    L.beginMessage({ id, text: `t${i}`, dir: '/p' }, [i % 2 ? { e: 'arrived' } : { e: 'failed', reason: 'x' }]);
    const at = new Date(Date.now() - (i === 0 ? 40 : 8 - i) * 86400e3);
    fs.utimesSync(file(id), at, at);
    made.push(id);
  }
  L.pruneMessages({ force: true, max: 4 });
  const left = L.readMessages().map((m) => m.id).sort();
  assert.deepEqual(left, [made[2], made[4], made[6], made[7]]); // 0 too old; arrived 1, 3, 5 before any failed one
  fs.chmodSync(path.join(HOME, 'messages'), 0o500);
  try {
    if (process.getuid?.() !== 0) assert.equal(L.beginMessage({ id: 'mnowrite0001', text: 'x' }), false);
  } finally {
    fs.chmodSync(path.join(HOME, 'messages'), 0o700);
  }
});

test('several processes append to the same message at once: every line whole', async () => {
  const id = 'mparallel001';
  L.beginMessage({ id, text: 'x', dir: '/p' });
  const script = path.join(tmp, 'w.mjs');
  fs.writeFileSync(script, `import { noteMessage } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/sessions/message-log.js')).href)};\nfor (let i = 0; i < 200; i++) noteMessage('${id}', 'failed', { reason: 'r'.repeat(300) });`);
  await Promise.all([1, 2, 3].map(() => new Promise((ok) => spawn(process.execPath, [script], { env: process.env }).once('exit', ok))));
  const lines = fs.readFileSync(file(id), 'utf8').trim().split('\n');
  assert.equal(lines.length, 601);
  for (const l of lines) JSON.parse(l);
});

test('what a page reports: a message that never reached the server; a known one only when it was not typed', () => {
  const it = { id: 'mreport00001', text: 'from the train', at: Date.now() - 60_000, kind: 'session', via: 'messages', dir: '/p', runId: 'sess-9', agent: 'claude', reason: 'No connection to the server' };
  assert.deepEqual(T.messageReport([it, { ...it, id: 'mreport00002', dir: '/elsewhere' }, { id: '../x', text: 'y' }], (d) => d === '/p').states, { mreport00001: 'failed', mreport00002: 'unknown' });
  const m = L.readMessage(it.id);
  assert.deepEqual([m.text, m.reason, m.runId, m.state], ['from the train', 'No connection to the server', 'sess-9', 'failed']);
  assert.ok(Math.abs(Date.parse(m.at) - it.at) < 1000, 'the time it was written, not the time it was told');
  L.beginMessage({ id: 'mreport00003', text: 'typed', dir: '/p' });
  L.noteMessage('mreport00003', 'sent');
  assert.equal(T.messageReport([{ ...it, id: 'mreport00003' }]).states.mreport00003, 'pending');
});

test('chat: sent = arrived, refused = failed with its reason, a queue that waits for the turn is not logged', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve', only: dir });
  const c = data.chatStartFor(hub, dir, {});
  assert.equal(c.ok, true, c.error);
  const bad = data.chatSendFor(hub, dir, 'chat-gone', { text: 'to a chat that is gone', mid: 'mchat0000001' });
  assert.equal(bad.ok, false);
  const m = L.readMessage('mchat0000001');
  assert.deepEqual([m.state, m.kind, m.runId, m.dir, m.reason], ['failed', 'chat', 'chat-gone', dir, bad.error]);
  const r = data.chatSendFor(hub, dir, c.chatId, { text: 'x'.repeat(200_001), mid: 'mchat0000002' });
  assert.equal(r.ok, false);
  assert.equal(L.readMessage('mchat0000002').state, 'failed');
  assert.ok(L.readMessage('mchat0000002').text.length <= L.MAX_TEXT);
});

test('the text never reaches the diagnostic logs, their export or a bug report', async () => {
  diag.initDiag({ proc: 'serve', home: HOME });
  L.beginMessage({ id: 'msecret00001', text: SECRET, dir: '/p', runId: 'sess-1' }, [{ e: 'failed', reason: 'the session ended' }]);
  fs.chmodSync(file('msecret00001'), 0o400);
  L.noteMessage('msecret00001', 'failed', { reason: SECRET }); // a failing write is logged – without what it was
  diag.flushDiag();
  const logs = fs.readdirSync(diag.logsDir()).map((f) => fs.readFileSync(path.join(diag.logsDir(), f), 'utf8')).join('\n');
  if (process.getuid?.() !== 0) assert.match(logs, /message log: a write failed/);
  assert.ok(!logs.includes(SECRET));
  const text = diag.exportText();
  assert.equal(text.ok, true);
  assert.ok(!text.text.includes(SECRET));
  const tar = diag.exportLogs({ out: path.join(tmp, 'x.tar.gz') });
  assert.equal(tar.ok, true, tar.error);
  assert.doesNotMatch(execFileSync('tar', ['-tzf', tar.file], { encoding: 'utf8' }), /messages/);
  const rep = await bug.bugReport({ mode: 'web', info: {} });
  assert.ok(!JSON.stringify(rep).includes(SECRET));
});

test('domek logs --messages: what did not arrive, --all, --json, rm', () => {
  const run = (...a) => execFileSync(process.execPath, [path.join(ROOT, 'bin/domek.js'), 'logs', '--messages', ...a], { encoding: 'utf8', env: process.env });
  L.beginMessage({ id: 'mcli00000001', text: 'cli lost', dir: '/work/shop', runId: 'sess-7', agent: 'claude' }, [{ e: 'failed', reason: 'the session did not wake up' }]);
  L.beginMessage({ id: 'mcli00000002', text: 'cli fine', dir: '/work/shop' }, [{ e: 'arrived' }]);
  const out = run();
  assert.match(out, /not delivered – the session did not wake up\n\s+shop · claude {2}\[session sess-7\]\n\s+cli lost/);
  assert.doesNotMatch(out, /cli fine/);
  assert.match(run('--all'), /cli fine/);
  assert.ok(run('--json').trim().split('\n').map((l) => JSON.parse(l)).some((m) => m.id === 'mcli00000001' && m.state === 'failed'));
  run('rm', 'mcli00000001');
  assert.equal(L.readMessage('mcli00000001'), null);
});

test('desktop: a message to a session of the serve is confirmed with its key; an older serve, no answer and no connection are told', async () => {
  const seen = [];
  let answer = true;
  let caps = ['ack'];
  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ t: 'shell', args: ['v'], ...(caps ? { caps } : {}) }));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      seen.push(m);
      if (m.t === 'pty:attach') ws.send(JSON.stringify({ t: 'reply', req: m.req, result: { ok: true, id: m.args[0] } }));
      if (m.t === 'pty:write' && m.req != null && answer) ws.send(JSON.stringify({ t: 'reply', req: m.req, result: { ok: true } }));
    });
  });
  const sock = path.join(tmp, 's.sock');
  await new Promise((ok) => server.listen(sock, ok));
  const open = async () => {
    const r = createRemoteTerms({ find: () => ({ sock }), writeWaitMs: 300 });
    assert.equal((await r.attach('k', () => {}, 'term1', null, 0)).ok, true);
    return r;
  };
  const msg = { id: 'mdesk0000001', i: 0, of: 2, text: 'hi', via: 'messages' };
  const a = await open();
  assert.deepEqual(await a.writeAck('k', 'term1', 'hi', 'mdesk0000001.0', msg), { ok: true });
  assert.deepEqual([seen.at(-1).key, seen.at(-1).msg], ['mdesk0000001.0:0', msg]);
  await a.writeAck('k', 'term1', 'y'.repeat(70_000), 'mdesk0000002.0', msg);
  assert.deepEqual(seen.slice(-2).map((m) => [m.key, m.d.length, !!m.msg.more]), [['mdesk0000002.0:0', 65536, true], ['mdesk0000002.0:65536', 4464, false]]);
  answer = false;
  assert.equal((await a.writeAck('k', 'term1', 'hi', 'k.0', msg)).timeout, true);
  assert.equal((await a.writeAck('k', 'other', 'hi', 'k.0', msg)).ok, false, 'a terminal this page is not attached to');
  a.close();
  assert.equal((await a.writeAck('k', 'term1', 'hi', 'k.0', msg)).ok, false, 'the connection is gone');
  caps = null;
  const b = await open();
  assert.deepEqual(await b.writeAck('k', 'term1', 'hi', 'k.0', msg), { ok: true, unconfirmed: true });
  b.close();
  for (const c of wss.clients) c.terminate();
  await new Promise((ok) => server.close(ok));
  // the bridge: the page of the desktop app has the confirmed write too (it had none and took every write for sent)
  const preload = fs.readFileSync(path.join(ROOT, 'desktop/preload.cjs'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'desktop/main.js'), 'utf8');
  assert.match(preload, /ptyWriteAck: \(id, d, key, msg\) => ipcRenderer\.invoke\('pty:writeAck'/);
  assert.match(main, /handle\('pty:writeAck'/);
});
