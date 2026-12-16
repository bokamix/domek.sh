// A message sent to an agent is never lost in silence: a session that does not wake up, a process that dies with the
// message still queued, a restart of serve in the middle of a message, a prompt typed while a turn runs (Claude Code
// records it as an attachment, not as a "user" line). Every one of them ends in the message log (~/.domek/messages)
// with the right state. Fake `claude` only (CCS_CLAUDE_BIN); skipped without node-pty.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-loss-')));
const fake = path.join(tmp, 'fake-claude.mjs');
const modeFile = path.join(tmp, 'mode');
const setMode = (m) => fs.writeFileSync(modeFile, m);
setMode('normal');
// normal: each message becomes a "user" line · busy: the shape of a prompt typed during a turn (queue-operation +
// attachment, no user line) · mute: reads, records nothing · die: a resumed process lives 0.8 s and exits with 1
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const a = process.argv.slice(2);
const mode = () => fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (a.includes('--json-schema')) {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'fake', steps: [], files: [], todo: [] } })));
} else {
  process.stdin.setRawMode?.(true);
  const sid = a.includes('--session-id') ? a[a.indexOf('--session-id') + 1] : a[a.indexOf('--resume') + 1];
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const at = () => new Date().toISOString();
  const add = (...o) => fs.appendFileSync(path.join(d, sid + '.jsonl'), o.map((x) => JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: at(), ...x })).join('\\n') + '\\n');
  if (!a.includes('--resume')) add({ type: 'user', message: { role: 'user', content: 'fix the readme' } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
  process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
  if (a.includes('--resume') && mode() === 'die') setTimeout(() => process.exit(1), 800);
  let got = '';
  process.stdin.on('data', (b) => {
    got += String(b).replace(/\\x1b\\[20[01]~/g, '');
    if (!got.includes('\\r')) return;
    const t = got.replace(/\\r/g, '');
    got = '';
    process.stdout.write('GOT[' + t + ']\\r\\n');
    if (mode() === 'busy') add({ type: 'queue-operation', operation: 'enqueue', content: t }, { type: 'queue-operation', operation: 'remove', content: t }, { type: 'attachment', isSidechain: false, attachment: { type: 'queued_command', prompt: t, commandMode: 'prompt', origin: { kind: 'human' } } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'saw it' }] } });
    else if (mode() === 'normal') add({ type: 'user', message: { role: 'user', content: t } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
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

const { loadPty, createTerminals } = await import('../src/sessions/terminal.js');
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

const TOKEN = 'loss-token-1234567890abcdef';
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
async function server() {
  const srv = await startServer({ hub: new Hub({ mode: 'serve' }).start(), host: '127.0.0.1', port: 0, token: TOKEN, localSocket: false });
  servers.push(srv);
  return srv;
}
function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  return dir;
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
  return { ws, msgs, call, text, exited: (id) => msgs.find((m) => m.t === 'pty:exit' && m.args[0] === id) };
}
async function api(srv, name, ...args) {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
  return (await r.json()).result;
}
const logged = async (srv, mid) => (await api(srv, 'messageLog', { ids: [mid] }))?.messages?.[0];
const stateOf = (srv, mid, state, ms = 12000) => until(async () => ((await logged(srv, mid))?.state === state ? logged(srv, mid) : null), ms, `${mid} = ${state}`);
/** a message as the page sends it: the text, then Enter, each with its key and (first piece) the whole text */
const piece = (p, id, mid, i, d, text) => p.call('pty:write', [], { id, d, key: `${mid}.${i}:0`, msg: { id: mid, i, of: 2, via: 'messages', ...(text ? { text } : {}) } });
async function sendMsg(p, id, mid, text) {
  const a = await piece(p, id, mid, 0, text, text);
  if (!a.ok) return a;
  await wait(120);
  return piece(p, id, mid, 1, '\r');
}
async function session(srv, dir) {
  setMode('normal');
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
  return { p, id: r.id, runId: r.runId, dir };
}
async function asleep(srv, id) {
  srv.terminals.terms.sleep(id);
  await until(() => srv.terminals.terms.list().find((t) => t.id === id)?.sleeping, 8000, 'asleep');
}

test('1: a write / a reply to a sleeping session that cannot be resumed is refused, not "ok"', { skip }, async (t) => {
  for (const how of ['write', 'reply']) {
    let n = 0;
    const terms = createTerminals(loadPty());
    t.after(() => terms.killAll()); // also when an assertion below fails
    const spec = { agent: 'claude', sessionId: 'x', cwd: tmp, argv: ['/bin/cat'], title: 'x', kind: 'session' };
    const { id } = terms.openSession(spec, {
      respawn: () => {
        n++;
        throw new Error('no such conversation');
      },
      onSleep: () => {},
    });
    terms.sleep(id);
    await until(() => terms.list()[0]?.sleeping, 8000, 'asleep');
    const r = how === 'write' ? terms.write(id, 'hello') : terms.reply(id, 'hello');
    assert.equal(n, 1);
    assert.equal(how === 'write' ? r : r.ok, false, `${how} said it went through`);
  }
});

test('1: the session wakes but its process dies before the message is typed → "failed" with the text and the conversation', { skip }, async () => {
  const srv = await server();
  const s = await session(srv, project());
  await asleep(srv, s.id);
  setMode('die');
  assert.equal((await sendMsg(s.p, s.id, 'mlost00000001', 'do not lose me')).ok, true); // kept for the wake-up
  await until(() => s.p.exited(s.id), 10000, 'the terminal ended');
  const m = await stateOf(srv, 'mlost00000001', 'failed');
  assert.equal(m.text, 'do not lose me');
  assert.match(m.reason, /did not wake|could not/i);
  assert.deepEqual([m.dir, m.runId, m.agent, m.kind], [s.dir, s.runId, 'claude', 'session']);
  s.p.ws.close();
});

test('1: the same for a reply from the Inbox', { skip }, async () => {
  const srv = await server();
  const s = await session(srv, project());
  await asleep(srv, s.id);
  setMode('die');
  assert.equal((await s.p.call('pty:reply', [s.id, 'inbox answer', { mid: 'mreply0000001', via: 'inbox' }])).ok, true);
  const m = await stateOf(srv, 'mreply0000001', 'failed');
  assert.equal(m.via, 'inbox');
  assert.equal(m.text, 'inbox answer');
  s.p.ws.close();
});

test('a message the conversation shows → "arrived"; typed during a turn (an attachment, no user line) → also "arrived", never "failed"', { skip }, async () => {
  const srv = await server();
  const s = await session(srv, project());
  await sendMsg(s.p, s.id, 'mok0000000001', 'hello there');
  await stateOf(srv, 'mok0000000001', 'arrived');
  setMode('busy');
  await sendMsg(s.p, s.id, 'mbusy00000001', 'and one more thing');
  await stateOf(srv, 'mbusy00000001', 'arrived');
  // it is in Messages too – it was invisible there
  const r = await s.p.call('pty:messages', [], { id: s.id, since: 0 });
  assert.ok(r.entries.some((e) => e.role === 'user' && e.text === 'and one more thing'));
  // read, but not in the conversation yet: on its way while the session lives…
  setMode('mute');
  await sendMsg(s.p, s.id, 'mmute00000001', 'still queued in claude');
  await until(() => s.p.text(s.id).includes('GOT[still queued'), 5000, 'typed');
  await wait(2600);
  assert.equal((await logged(srv, 'mmute00000001')).state, 'pending');
  // …and "failed" once the session ended without it
  s.p.ws.send(JSON.stringify({ t: 'pty:kill', id: s.id }));
  const m = await stateOf(srv, 'mmute00000001', 'failed');
  assert.match(m.reason, /ended/);
  assert.equal((await logged(srv, 'mbusy00000001')).state, 'arrived');
  s.p.ws.close();
});

test('the same short text twice: one entry in the conversation confirms one message', { skip }, async () => {
  const srv = await server();
  const s = await session(srv, project());
  await sendMsg(s.p, s.id, 'msame00000001', 'ok');
  await stateOf(srv, 'msame00000001', 'arrived');
  setMode('mute');
  await sendMsg(s.p, s.id, 'msame00000002', 'ok');
  await wait(2600);
  assert.equal((await logged(srv, 'msame00000002')).state, 'pending', 'the first "ok" must not confirm the second');
  s.p.ws.close();
});

test('a slash command and a shell are never called lost: the command is "unconfirmed", shell input is not logged', { skip }, async () => {
  const srv = await server();
  const dir = project();
  const s = await session(srv, dir);
  setMode('mute');
  await sendMsg(s.p, s.id, 'mslash0000001', '/compact');
  await stateOf(srv, 'mslash0000001', 'unconfirmed');
  s.p.ws.send(JSON.stringify({ t: 'pty:kill', id: s.id }));
  await until(() => s.p.exited(s.id), 8000, 'ended');
  await wait(300);
  assert.equal((await logged(srv, 'mslash0000001')).state, 'unconfirmed');
  const sh = await s.p.call('pty:open', [dir, 'session', 'shell', { cols: 80, rows: 24 }]);
  assert.equal((await sendMsg(s.p, sh.id, 'mshell0000001', 'hunter2')).ok, true);
  assert.equal(await logged(srv, 'mshell0000001'), undefined);
  s.p.ws.close();
});

test('6 + restart: the terminal id survives sleep and a restart of serve; a message cut in half by it is typed whole on Retry', { skip }, async () => {
  const dir = project();
  const a = await server();
  const s = await session(a, dir);
  // the text arrived, Enter did not: serve stops in between
  assert.equal((await piece(s.p, s.id, 'mhalf00000001', 0, 'half a message', 'half a message')).ok, true);
  await a.close();
  const b = await server();
  const p = await page(b);
  const at = await p.call('pty:attach', [s.id, { cols: 80, rows: 24 }, null]);
  assert.equal(at.ok, true, 'the same id after the restart');
  // Retry goes on from Enter – the server must not confirm an Enter alone into the new process
  const r = await piece(p, s.id, 'mhalf00000001', 1, '\r');
  assert.equal(r.ok, false);
  assert.equal(r.again, true, 'asks for the whole message');
  assert.equal((await sendMsg(p, s.id, 'mhalf00000001', 'half a message')).ok, true);
  await until(() => p.text(s.id).includes('GOT[half a message]'), 30000, 'typed whole');
  await stateOf(b, 'mhalf00000001', 'arrived');
  p.ws.close();
});

test('another process reading the log (the CLI) leaves a message this serve still follows alone; one of a dead process it settles', { skip }, async () => {
  const srv = await server();
  const s = await session(srv, project());
  setMode('mute');
  await sendMsg(s.p, s.id, 'mlive00000001', 'still on its way');
  const { beginMessage } = await import('../src/sessions/message-log.js');
  const dead = { pid: 2 ** 22 + 7, at: new Date().toISOString(), token: 'x' };
  assert.equal(beginMessage({ id: 'mdead00000001', text: 'of a crashed serve', kind: 'session', dir: s.dir, runId: 'sess-crashed', agent: 'claude', host: dead }), true);
  const cli = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../bin/domek.js');
  const out = await new Promise((ok, no) => execFile(process.execPath, [cli, 'logs', '--messages', '--json'], { env: process.env }, (e, so, se) => (e ? no(new Error(se || e.message)) : ok(so))));
  const by = Object.fromEntries(out.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m.state]));
  assert.equal(by.mlive00000001, 'pending');
  assert.equal(by.mdead00000001, 'failed');
  assert.equal((await logged(srv, 'mlive00000001')).state, 'pending');
  s.p.ws.close();
});

test('restart of serve with a message still waiting for the wake-up: the next serve says "failed", the text is kept', { skip }, async () => {
  const a = await server();
  const s = await session(a, project());
  setMode('mute');
  await sendMsg(s.p, s.id, 'mgone00000001', 'lost in the restart');
  await until(() => s.p.text(s.id).includes('GOT[lost in'), 5000, 'typed');
  await a.close();
  const b = await server();
  const m = await stateOf(b, 'mgone00000001', 'failed');
  assert.equal(m.text, 'lost in the restart');
  assert.match(m.reason, /restart/);
});
