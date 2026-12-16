// 146: a message sent from Messages (a live session, phone or computer) never disappears without a trace.
//  - msg-out.js (pure): the bubble's states, Retry from the piece that did not get through, when it leaves
//  - web-api.js (in node:vm, a fake WebSocket and fake timers): a socket that looks open but is dead (a phone back
//    from a locked screen) is noticed by a ping and replaced; a confirmed write over no connection fails at once
//    instead of being queued and dropped as stale after the reconnect
//  - serve: `ping` answers, a confirmed pty:write of a window not attached to the session hears it went nowhere
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { WebSocket as WsClient } from 'ws';
import { readRendererApp } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-146-')));
Object.assign(process.env, {
  CCS_CLAUDE_BIN: path.join(tmp, 'no-claude'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  HERMES_HOME: path.join(tmp, 'hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
  SHELL: '/bin/sh',
  PS1: '$ ',
});
delete process.env.CCS_NO_PTY;

const keep = setInterval(() => {}, 1000);
const servers = [];
after(async () => {
  clearInterval(keep);
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const src = (f) => fs.readFileSync(new URL(`../desktop/renderer/${f}`, import.meta.url), 'utf8');
const mo = (() => {
  const ctx = { window: {} };
  vm.runInNewContext(src('msg-out.js'), ctx);
  return ctx.window.zbMsgOut;
})();

test('msg-out: confirmed piece by piece; not confirmed → failed, kept, Retry goes on from that piece', async () => {
  const got = [];
  let failAt = 1;
  const io = {
    write: async (d) => (got.length === failAt ? ((failAt = -1), { ok: false, error: 'No connection to the server' }) : (got.push(d), { ok: true })),
    wait: async () => {},
    alive: () => true,
  };
  const out = mo.create('hello', ['hello', '\r'], [0, 120]);
  assert.equal(out.state, 'sending');
  await mo.deliver(out, io);
  assert.equal(out.state, 'failed');
  assert.equal(out.error, 'No connection to the server');
  assert.equal(out.next, 1); // the text got through, Enter did not
  assert.match(mo.label(out), /^Not sent – No connection/);
  await mo.deliver(out, io); // Retry
  assert.equal(out.state, 'sent');
  assert.deepEqual(got, ['hello', '\r']); // the text is not typed twice
  assert.match(mo.label(out, 'Claude'), /Delivered – waiting for Claude/);

  // a session that ended meanwhile: failed, not "sent"
  const o2 = mo.create('x', ['x', '\r'], [0, 80]);
  await mo.deliver(o2, { ...io, alive: () => false });
  assert.equal(o2.state, 'failed');
  // a write that throws counts as not confirmed
  const o3 = mo.create('y', ['y'], [0]);
  await mo.deliver(o3, { ...io, write: async () => { throw new Error('boom'); } });
  assert.equal(o3.state, 'failed');
});

test('msg-out: a bubble leaves only when the conversation has its text – not any new entry, not after a while', () => {
  const now = Date.now();
  const user = (...t) => t.map((text) => ({ role: 'user', text }));
  const make = (text, state, entries = []) => Object.assign(mo.create(text, [text, '\r'], [0, 80], entries, [], now), { state, sentAt: state === 'sent' ? now : 0 });
  const left = (outs, entries, o) => Array.from(mo.settle(outs, entries, { now, ...o }), (x) => x.text);
  const a = make('run the tests', 'sent');
  const b = make('and the linter', 'sending');
  const f = make('not sent one', 'failed');
  assert.deepEqual(left([a, b, f], []), ['run the tests', 'and the linter', 'not sent one']);
  // a message of another device is not ours
  assert.deepEqual(left([a, b, f], user('something from the phone')), ['run the tests', 'and the linter', 'not sent one']);
  // agent idle, answered, long ago: still not in the conversation – it stays
  assert.deepEqual(left([a], [...user('x'), { role: 'assistant', text: 'y' }], { now: now + 10 * mo.SETTLE_MS }), ['run the tests']);
  assert.deepEqual(left([a, b, f], user('something from the phone', 'run  the tests')), ['and the linter', 'not sent one']);
  // several messages of the agent's queue joined into one entry
  assert.deepEqual(left([a, b], user('run the tests\nand the linter')), []);
  // twice the same text: one entry takes one bubble, also over two polls
  const ok1 = make('ok', 'sent', user('ok'));
  const ok2 = make('ok', 'sent', user('ok'));
  let rest = mo.settle([ok1, ok2], user('ok', 'ok'), { now });
  assert.equal(rest.length, 1);
  rest = mo.settle(rest, user('ok', 'ok'), { now });
  assert.equal(rest.length, 1, 'the same entry must not take the second one');
  assert.equal(mo.settle(rest, user('ok', 'ok', 'ok'), { now }).length, 0);
  // images: the field says "[Image 1]", the paste is its path, the conversation "[Image #3]"
  const img = Object.assign(mo.create('look at [Image 1]', ['look at ', '\x1b[200~/p/a.png\x1b[201~', '\r'], [0, 80, 500], [], ['/p/a.png'], now), { state: 'sent', sentAt: now });
  assert.deepEqual(left([img], user('look at [Image #3]')), []);
  // the server's log: failed → "Not sent" with the reason and the whole message again on Retry; unconfirmed → says so
  const l = make('gone', 'sent');
  l.next = 2;
  assert.deepEqual(left([l], null, { states: { [l.id]: { state: 'failed', reason: 'the session did not wake up' } } }), ['gone']);
  assert.deepEqual([l.state, l.next, mo.label(l)], ['failed', 0, 'Not sent – the session did not wake up']);
  assert.deepEqual(left([l], null, { states: { [l.id]: { state: 'arrived' } } }), []);
  // a slash command is never shown as typed: its bubble goes by time
  const c = make('/compact', 'sent');
  assert.deepEqual(left([c], []), ['/compact']);
  assert.deepEqual(left([c], [], { now: now + mo.SETTLE_MS + 1 }), []);
});

test('msg-out: the session restarted in the middle – the whole message goes out again, once; a text comes back to its field in front of what was typed', async () => {
  const got = [];
  let first = true;
  const io = { wait: async () => {}, alive: () => true, write: async (d, _k, msg) => (got.push([d, msg.i, msg.text]), d === '\r' && first ? ((first = false), { ok: false, again: true }) : { ok: true }) };
  const out = mo.create('hi', ['hi', '\r'], [0, 80]);
  await mo.deliver(out, io);
  assert.equal(out.state, 'sent');
  assert.deepEqual(got, [['hi', 0, 'hi'], ['\r', 1, undefined], ['hi', 0, 'hi'], ['\r', 1, undefined]]);
  await mo.deliver(Object.assign(mo.create('x', ['x', '\r'], [0, 80]), {}), { ...io, write: async () => ({ ok: false, again: true, error: 'restarted' }) }); // no endless loop
  assert.equal(mo.textBack('lost', ''), 'lost');
  assert.equal(mo.textBack('lost', 'typed meanwhile'), 'lost\ntyped meanwhile');
  assert.equal(mo.textBack('lost', 'lost\nx'), 'lost\nx');
});

/** web-api.js in a sandbox: fake WebSocket, fake clock, document / window events. */
function loadWebApi() {
  const timers = [];
  let clock = 0;
  const sockets = [];
  class FakeWs {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.dead = false; // looks open, nothing arrives (a phone's socket after a locked screen)
      sockets.push(this);
    }
    send(s) {
      if (this.dead) return;
      this.sent.push(JSON.parse(s));
    }
    close() {
      this.readyState = 3; // the browser fires onclose much later for a dead socket – not here at all
      this.closed = true;
    }
    open(caps = ['ack']) {
      this.readyState = 1;
      // the server's first message: its shell version and (146) what it can – an older serve sends no caps
      this.onmessage?.({ data: JSON.stringify({ t: 'shell', args: ['v1'], ...(caps ? { caps } : {}) }) });
      this.onopen?.();
    }
    reply(req, result) {
      this.onmessage?.({ data: JSON.stringify({ t: 'reply', req, result }) });
    }
  }
  const listeners = { doc: {}, win: {} };
  const add = (k) => (ev, fn) => (listeners[k][ev] ||= []).push(fn);
  const document = { hidden: false, addEventListener: add('doc'), querySelector: () => null };
  const window = { addEventListener: add('win'), isSecureContext: false };
  const ctx = {
    window,
    document,
    navigator: { userAgent: 'test' },
    location: { pathname: '/', protocol: 'http:', host: 'x', hash: '' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    WebSocket: FakeWs,
    fetch: () => Promise.reject(new Error('no fetch in this test')),
    setTimeout: (fn, ms = 0) => (timers.push({ fn, at: clock + ms, id: timers.length + 1 }), timers.length),
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.fn = null;
    },
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    JSON,
    Promise,
    Map,
    Set,
    Date,
    Math,
    Uint8Array,
    URLSearchParams,
  };
  vm.runInNewContext(src('web-api.js'), ctx);
  const advance = async (ms) => {
    clock += ms;
    for (;;) {
      const due = timers.filter((t) => t.fn && t.at <= clock).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      const fn = due.fn;
      due.fn = null;
      fn();
      await new Promise((ok) => setImmediate(ok));
    }
  };
  const fire = (k, ev) => (listeners[k][ev] || []).forEach((fn) => fn());
  return { api: window.ccs, sockets, advance, fire, document };
}
const flush = () => new Promise((ok) => setImmediate(ok));

test('web-api: a dead socket that looks open is noticed when the page comes back, and replaced', async () => {
  const w = loadWebApi();
  const conn = [];
  w.api.onConn((up) => conn.push(up));
  await w.advance(0);
  assert.equal(w.sockets.length, 1);
  w.sockets[0].open();
  await flush();
  // the phone's screen locks; the socket dies but still says "open"
  w.sockets[0].dead = true;
  w.document.hidden = true;
  w.fire('doc', 'visibilitychange');
  w.document.hidden = false;
  w.fire('doc', 'visibilitychange'); // back: a ping goes out (into the dead socket)
  await w.advance(3000);
  assert.equal(w.sockets.length, 1, 'not dropped before the ping had its time');
  await w.advance(1500);
  assert.equal(w.sockets[0].closed, true, 'the dead socket is closed');
  assert.ok(conn.includes(false), 'the page shows the lost connection');
  await w.advance(0);
  assert.equal(w.sockets.length, 2, 'a new connection is made at once');
  w.sockets[1].open();
  await flush();
  assert.deepEqual(conn.slice(-1), [true]);
});

test('web-api: a live socket answers the ping and stays', async () => {
  const w = loadWebApi();
  await w.advance(0);
  w.sockets[0].open();
  await flush();
  w.fire('doc', 'visibilitychange');
  const ping = w.sockets[0].sent.find((m) => m.t === 'ping');
  assert.ok(ping, 'a ping is sent');
  w.sockets[0].reply(ping.req, { ok: true });
  await w.advance(10_000);
  assert.equal(w.sockets.length, 1);
  assert.notEqual(w.sockets[0].closed, true);
});

test('web-api: a confirmed write never waits in the queue – no connection = "not sent" at once; a reply confirms it', async () => {
  const w = loadWebApi();
  await w.advance(0);
  // not connected yet: fails at once, nothing queued (the old queue dropped writes older than 5 s on reconnect)
  const r0 = await w.api.ptyWriteAck('t1', 'hello');
  assert.equal(r0.ok, false);
  w.sockets[0].open();
  await flush();
  assert.equal(w.sockets[0].sent.filter((m) => m.t === 'pty:write').length, 0, 'the failed write is not sent later');
  // connected: the server's reply decides
  const p = w.api.ptyWriteAck('t1', 'hello');
  await flush();
  const wr = w.sockets[0].sent.find((m) => m.t === 'pty:write');
  assert.equal(wr.d, 'hello');
  assert.equal(wr.id, 't1');
  w.sockets[0].reply(wr.req, { ok: true });
  assert.equal((await p).ok, true);
  // no reply at all (a dead socket): not confirmed within 10 s → not sent, and the connection is replaced
  w.sockets[0].dead = true;
  const p2 = w.api.ptyWriteAck('t1', 'again');
  await w.advance(10_500);
  const r2 = await p2;
  assert.equal(r2.ok, false);
  assert.equal(w.sockets[0].closed, true);
});

test('146 e2 msg-out: every write has a key, the same on Retry – the server can skip what it already has', async () => {
  const keys = [];
  let lose = true;
  const io = {
    // the first Enter "arrives" but its confirmation is lost (a blocked server, a dead socket)
    write: async (d, key) => (keys.push(key), d === '\r' && lose ? ((lose = false), { ok: false, timeout: true, error: 'No answer from the server' }) : { ok: true }),
    wait: async () => {},
    alive: () => true,
  };
  const out = mo.create('hi', ['hi', '\r'], [0, 80]);
  assert.match(out.id, /^m[0-9a-z]+$/);
  assert.notEqual(mo.create('x', ['x'], [0]).id, out.id);
  await mo.deliver(out, io);
  assert.equal(out.state, 'failed');
  await mo.deliver(out, io); // Retry
  assert.equal(out.state, 'sent');
  assert.deepEqual(keys, [`${out.id}.0`, `${out.id}.1`, `${out.id}.1`]);
});

test('146 e2 msg-out: not delivered messages survive a reload (store per session); one still sending comes back as Not sent', () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  const st = mo.store(storage, 'zb.outbox.v1');
  const failed = Object.assign(mo.create('failed one', ['failed one', '\r'], [0, 80]), { state: 'failed', error: 'No connection to the server', next: 1 });
  const sending = mo.create('on its way', ['on its way', '\r'], [0, 80]);
  const sent = Object.assign(mo.create('delivered', ['delivered', '\r'], [0, 80]), { state: 'sent', next: 2, sentAt: Date.now() });
  st.set('term:t1', mo.toSaved([failed, sending, sent]));
  // "reload": a new store over the same storage
  const st2 = mo.store(storage, 'zb.outbox.v1');
  assert.deepEqual(Array.from(st2.scopes()), ['term:t1']);
  const back = mo.fromSaved(st2.get('term:t1'));
  assert.deepEqual(JSON.parse(JSON.stringify(back.map((o) => [o.text, o.state, o.next, o.id]))), [
    ['failed one', 'failed', 1, failed.id],
    ['on its way', 'failed', 0, sending.id],
    ['delivered', 'sent', 2, sent.id], // a delivered one too: the conversation has not shown it yet
  ]);
  assert.match(back[1].error, /reloaded/);
  assert.equal(back[0].error, 'No connection to the server');
  // shown already (same id) – not twice
  assert.equal(mo.fromSaved(st2.get('term:t1'), [back[0]]).length, 2);
  // kept after a settle of the conversation (a failed one waits for Retry / Edit)
  assert.equal(mo.settle(back, [{ role: 'user', text: 'failed one' }, { role: 'user', text: 'delivered' }]).length, 2);
  // delivered / discarded → removed
  st2.set('term:t1', []);
  assert.deepEqual(Array.from(mo.store(storage, 'zb.outbox.v1').scopes()), []);
  assert.equal(mem.has('zb.outbox.v1'), false);
  // the chat queue: text + id, the same id after a reload
  const cq = mo.store(storage, 'zb.chatq.v1');
  const item = mo.queueItem('  follow-up  ');
  assert.equal(item.text, 'follow-up');
  cq.set('/p\nchat-1', [item]);
  assert.deepEqual(mo.store(storage, 'zb.chatq.v1').get('/p\nchat-1')[0], item);
  assert.equal(mo.queueItem('   '), null);
  // a broken entry in storage is no crash
  mem.set('zb.chatq.v1', '{nope');
  assert.deepEqual(Array.from(mo.store(storage, 'zb.chatq.v1').get('/p\nchat-1')), []);
});

test('146 e2 web-api: a write carries its key; a reply that never came → not sent, the Retry sends the same key', async () => {
  const w = loadWebApi();
  await w.advance(0);
  w.sockets[0].open();
  await flush();
  // the write leaves, the answer never comes (the server took it while blocked, or the reply got lost)
  const p = w.api.ptyWriteAck('t1', 'hello', 'mA.0');
  await flush();
  const first = w.sockets[0].sent.find((m) => m.t === 'pty:write');
  assert.equal(first.key, 'mA.0:0');
  await w.advance(10_500); // no reply
  assert.equal((await p).ok, false);
  w.sockets[1].open();
  await flush();
  const p2 = w.api.ptyWriteAck('t1', 'hello', 'mA.0');
  await flush();
  const second = w.sockets[1].sent.find((m) => m.t === 'pty:write');
  assert.equal(second.key, 'mA.0:0', 'the Retry carries the same key');
  w.sockets[1].reply(second.req, { ok: true, duplicate: true });
  assert.equal((await p2).ok, true);
  // a write without a key (the terminal's own keystrokes) has none
  w.api.ptyWriteAck('t1', 'k');
  await flush();
  assert.equal(w.sockets[1].sent.filter((m) => m.t === 'pty:write').at(-1).key, undefined);
});

test('146 e2 web-api: a server whose hello has no caps runs older code – the page hears it (also late), and when it is newer again', async () => {
  const w = loadWebApi();
  await w.advance(0);
  const heard = [];
  w.sockets[0].open(null);
  await flush();
  w.api.onOldServer((v) => heard.push(v)); // app.js listens after the hello came
  await w.advance(0);
  assert.deepEqual(heard, [true]);
  // restarted with the new code: a new connection whose hello has caps
  w.sockets[0].close();
  w.sockets[0].onclose();
  await w.advance(2000);
  w.sockets[1].open();
  await flush();
  assert.deepEqual(heard, [true, false]);
  // a later announcement without caps on a new server (page files changed) is not "older code"
  w.sockets[1].onmessage({ data: JSON.stringify({ t: 'shell', args: ['v2'] }) });
  assert.deepEqual(heard, [true, false]);
});

test('web-api: an older serve (not restarted after an update) – no ping, plain writes, never "not sent" for nothing', async () => {
  const w = loadWebApi();
  await w.advance(0);
  w.sockets[0].open(null);
  await flush();
  w.fire('doc', 'visibilitychange');
  assert.equal(w.sockets[0].sent.filter((m) => m.t === 'ping').length, 0);
  const r = await w.api.ptyWriteAck('t1', 'hi');
  assert.equal(r.ok, true);
  assert.equal(r.unconfirmed, true);
  const wr = w.sockets[0].sent.find((m) => m.t === 'pty:write');
  assert.equal(wr.d, 'hi');
  assert.equal(wr.req, undefined); // the old way: no reply expected
  await w.advance(30_000);
  assert.equal(w.sockets.length, 1); // nothing kicked
  const o = mo.create('hi', ['hi'], [0]);
  await mo.deliver(o, { write: async () => r, wait: async () => {}, alive: () => true });
  assert.match(mo.label(o), /not confirmed/); // never "Delivered" for a write nobody confirmed
});

test('151 web-api: pushLive only on an open socket to a server that said sync', async () => {
  const w = loadWebApi();
  await w.advance(0);
  assert.equal(w.api.pushLive(), false, 'not connected yet');
  w.sockets[0].open();
  await flush();
  w.sockets[0].onmessage({ data: JSON.stringify({ t: 'shell', args: ['v1'], caps: ['ack'] }) }); // an older serve
  assert.equal(w.api.pushLive(), false, 'no sync cap – the page keeps polling every 2 s');
  w.sockets[0].onmessage({ data: JSON.stringify({ t: 'shell', args: ['v1'], caps: ['ack', 'sync'] }) });
  assert.equal(w.api.pushLive(), true);
});

test('web-api: a later shell announcement (page files changed) keeps the confirmed writes', async () => {
  const w = loadWebApi();
  await w.advance(0);
  w.sockets[0].open();
  await flush();
  w.sockets[0].onmessage({ data: JSON.stringify({ t: 'shell', args: ['v2'] }) }); // a message without caps
  w.api.ptyWriteAck('t1', 'x');
  await flush();
  assert.ok(w.sockets[0].sent.find((m) => m.t === 'pty:write').req, 'still confirmed');
  const src = fs.readFileSync(new URL('../src/server/serve.js', import.meta.url), 'utf8');
  assert.equal((src.match(/t: 'shell', args: \[[a-zA-Z]+\], caps: \['ack'(, '[a-z]+')*\]/g) || []).length, 2, 'both shell messages of serve carry caps');
  // 151: and both say the server pushes every change ('sync')
  assert.equal((src.match(/t: 'shell', args: \[[a-zA-Z]+\], caps: \['ack', 'sync'\]/g) || []).length, 2, 'both shell messages say sync');
});

test('web-api: one listener that throws does not stop the others (reconnect → status line threw before the refresh)', async () => {
  const w = loadWebApi();
  const seen = [];
  w.api.onConn(() => {
    throw new Error("null is not an object (evaluating 's.discovery')");
  });
  w.api.onConn((up) => seen.push(up));
  const err = console.error;
  console.error = () => {};
  try {
    await w.advance(0);
    w.sockets[0].open();
    await flush();
    w.sockets[0].onclose();
    await w.advance(2000);
    w.sockets[1].open();
    await flush();
  } finally {
    console.error = err;
  }
  assert.deepEqual(seen, [true, false, true]);
  // app.js: the status line returns early without a snapshot, the reconnect handler cannot be cut short by it
  const app = readRendererApp();
  assert.match(app, /function renderStatus\(\) \{\n  const s = (?:ctx\.)?state\.snap;\n(?:  \/\/.*\n)*  if \(!s\) return;/);
  assert.match(app, /function statusItems\(\) \{\n  const s = (?:ctx\.)?state\.snap;\n  if \(!s\) return \[\];/);
  assert.match(app, /try \{\n      renderStatus\(\);\n    \} catch \(e\) \{/);
});

test('serve: ping answers; a confirmed pty:write of a window not attached hears it went nowhere; attached → ok', async () => {
  const { saveConfig } = await import('../src/core/config.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const { loadPty } = await import('../src/sessions/terminal.js');
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const TOKEN = 'tok-146-delivery-abcdefgh';
  const srv = await startServer({ hub: new Hub({ mode: 'serve', only: dir }), host: '127.0.0.1', port: 0, token: TOKEN });
  servers.push(srv);
  const ws = await new Promise((ok, no) => {
    const w = new WsClient(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    w.on('open', () => ok(w));
    w.on('error', no);
  });
  const msgs = [];
  ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
  let req = 0;
  const until = async (fn, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timeout');
      await new Promise((ok) => setTimeout(ok, 30));
    }
  };
  const call = (t, args, extra = {}) => {
    const r = ++req;
    ws.send(JSON.stringify({ ...extra, t, req: r, args }));
    return until(() => msgs.find((m) => m.t === 'reply' && m.req === r)?.result);
  };
  assert.equal((await call('ping', [])).ok, true);
  const no = await call('pty:write', [], { id: 'no-such-session', d: 'hi' });
  assert.equal(no.ok, false);
  assert.match(no.error, /not connected/);
  if (!loadPty()) return; // node-pty missing: the attached case is not checked here
  const sh = await call('pty:open', [dir, 'session', 'shell', { cols: 80, rows: 24 }]);
  assert.equal(sh.ok, true, sh.error);
  assert.equal((await call('pty:write', [], { id: sh.id, d: 'echo ok-146\r' })).ok, true);
  // 146 e2: the same piece again (Retry after a reply that got lost) – confirmed, typed once; another key – typed
  const out = () => msgs.filter((m) => m.t === 'pty:data' && m.args?.[0] === sh.id).map((m) => m.args[1]).join('');
  const once = await call('pty:write', [], { id: sh.id, d: 'echo $((40+2))QQ\r', key: 'm1.0:0' });
  assert.equal(once.ok, true);
  assert.equal(once.duplicate, undefined);
  const again = await call('pty:write', [], { id: sh.id, d: 'echo $((40+2))QQ\r', key: 'm1.0:0' });
  assert.equal(again.ok, true);
  assert.equal(again.duplicate, true);
  assert.equal((await call('pty:write', [], { id: sh.id, d: 'echo $((50+5))ZZ\r', key: 'm2.0:0' })).ok, true);
  await until(() => /55ZZ/.test(out()));
  assert.equal(out().match(/42QQ/g)?.length, 1, 'the duplicate was typed into the terminal');
  ws.send(JSON.stringify({ t: 'pty:detach', id: sh.id }));
  // detached (a page reloaded, another phone): the write is refused out loud, not dropped in silence
  const after = await call('pty:write', [], { id: sh.id, d: 'lost\r' });
  assert.equal(after.ok, false);
  ws.send(JSON.stringify({ t: 'pty:kill', id: sh.id }));
  ws.close();
});
