// 153: offline mode on the phone – the last state kept on the device (offline-store.js), the replies web-api.js gives
// without a connection, and the queued Messages (msg-out.js). Pure, in node:vm – no browser, no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = (f) => fs.readFileSync(new URL(`../desktop/renderer/${f}`, import.meta.url), 'utf8');
const load = (file, name, extra = {}) => {
  const ctx = { window: {}, setTimeout, clearTimeout, JSON, Promise, Map, Set, Date, Math, ...extra };
  vm.runInNewContext(src(file), ctx);
  return ctx.window[name];
};
const off = load('offline-store.js', 'zbOffline');
const mo = load('msg-out.js', 'zbMsgOut');
const plain = (v) => JSON.parse(JSON.stringify(v));

/** a backend like IndexedDB, in memory – survives a "reload" (a new cache over the same map) */
function memBackend(map = new Map()) {
  return { map, load: async () => [...map], put: async (k, v) => void map.set(k, plain(v)), del: async (k) => void map.delete(k), clear: async () => map.clear() };
}

test('cache: kept answers survive a reload; "as of" is the newest answer; the same answer is not written again', async () => {
  const be = memBackend();
  let t = 1000;
  const c = off.createCache({ backend: be, now: () => t, limits: { writeDelay: 0 } });
  await c.ready;
  assert.equal(c.savedAt(), 0);
  c.put('c:snapshot', { projects: [{ dir: '/p', name: 'p' }] });
  await c.flush();
  assert.ok(be.map.has('c:snapshot'));
  const writes = [];
  const put = be.put;
  be.put = async (k, v) => (writes.push(k), put(k, v));
  t = 5000;
  c.put('c:snapshot', { projects: [{ dir: '/p', name: 'p' }] });
  await c.flush();
  assert.deepEqual(writes, ['__meta']); // only "as of" moved
  const c2 = off.createCache({ backend: be });
  await c2.ready;
  assert.equal(c2.savedAt(), 5000);
  assert.deepEqual(plain(c2.get('c:snapshot')), { projects: [{ dir: '/p', name: 'p' }] });
  // a copy, not the kept object
  c2.get('c:snapshot').projects.length = 0;
  assert.equal(c2.get('c:snapshot').projects.length, 1);
});

test('cache: limits – an item too big is not kept, the oldest go over the total / count', async () => {
  let t = 0;
  const c = off.createCache({ now: () => ++t, limits: { maxItem: 100, maxTotal: 200, maxKeys: 3, writeDelay: 0 } });
  assert.equal(c.put('big', 'x'.repeat(200)), false);
  assert.equal(c.has('big'), false);
  c.put('a', 'a'.repeat(80));
  c.put('b', 'b'.repeat(80));
  c.put('c', 'c'.repeat(80));
  assert.deepEqual(Array.from(c.keys()).sort(), ['b', 'c']); // 3 × 82 chars > 200: the oldest went
  c.put('d', 'd');
  c.put('e', 'e');
  assert.ok(c.keys().length <= 3);
  assert.ok(c.has('e') && c.has('d'));
});

test('cache: another server at this address (its home differs) wipes everything; clear() empties the store', async () => {
  const be = memBackend();
  const c = off.createCache({ backend: be, limits: { writeDelay: 0 } });
  c.scope('/Users/a');
  c.put('c:snapshot', { x: 1 });
  await c.flush();
  c.scope('/Users/a');
  assert.ok(c.has('c:snapshot'));
  c.scope('/Users/b');
  assert.equal(c.has('c:snapshot'), false);
  assert.equal(c.savedAt(), 0);
  c.put('c:snapshot', { x: 2 });
  await c.flush();
  await c.clear();
  assert.equal(be.map.size, 0);
});

test('conversations: merged piece by piece, a tail kept, replayed from 0 without approvals', () => {
  let s = off.mergeStream(null, { ok: true, from: 0, entries: [1, 2, 3], next: 3, working: true, approvals: [{ id: 'a' }], model: 'm' }, 4);
  assert.deepEqual(plain(s), { base: 0, entries: [1, 2, 3], next: 3, meta: { ok: true, working: true, model: 'm' } });
  s = off.mergeStream(s, { ok: true, from: 3, entries: [4, 5], next: 5 }, 4);
  assert.deepEqual(plain(s.entries), [2, 3, 4, 5]);
  assert.equal(s.base, 1);
  // the last entry re-sent (it grew): replaced, not doubled
  s = off.mergeStream(s, { ok: true, from: 4, entries: ['5b', 6], next: 6 }, 4);
  assert.deepEqual(plain(s.entries), [3, 4, '5b', 6]);
  // a piece out of step keeps what there is; an error too
  assert.equal(off.mergeStream(s, { ok: true, from: 40, entries: [9], next: 41 }, 4), s);
  assert.equal(off.mergeStream(s, { ok: false }, 4), s);
  const r = off.replayStream(s);
  assert.deepEqual(plain(r), { ok: true, working: false, from: 0, entries: [3, 4, '5b', 6], next: 0, approvals: [], cached: true });
  assert.equal(off.streamKey('ptyMessages', ['p1', 7]), 's:pty:p1');
  assert.equal(off.streamKey('chatEvents', ['/d', 'c1', 3]), 's:chat:/d\nc1');
  assert.equal(off.readKey('project', ['/d']), 'c:project:/d');
  assert.equal(off.readKey('active', [{ inboxSince: 5 }]), 'c:active');
  assert.equal(off.readKey('runNow', ['/d', 't']), null); // actions are never kept
  assert.equal(off.readKey('assistantPings', [{ limit: 40 }]), 'c:assistantPings'); // 210 e3: offline, the last pings
  assert.equal(off.readKey('assistantPingReply', [{ pingId: 'p-1' }]), null);
  // 246: Stats – one answer per project, the "fresh" flag does not change it
  assert.equal(off.readKey('stats', [{ fresh: true }]), off.readKey('stats', [{}]));
  assert.equal(off.readKey('stats', []), 'c:stats:');
  assert.equal(off.readKey('stats', [{ export: 'csv' }]), null); // never kept over the screen's answer
  assert.equal(off.readKey('stats', [{ project: '/a', fresh: true }]), 'c:stats:/a');
  assert.notEqual(off.readKey('stats', [{ project: '/a' }]), off.readKey('stats', [{ project: '/b' }]));
  assert.deepEqual(plain(off.forReplay('active', { active: [1], inboxEvents: [{ id: 'e' }] })), { active: [1], inboxEvents: [], cached: true });
});

test('msg-out: a queued message survives a reload as queued, is not taken by a new user entry, a lost write turns queued', async () => {
  const out = mo.queue(mo.create('hi', ['hi', '\r'], [0, 80]));
  assert.equal(out.state, 'queued');
  assert.match(mo.label(out), /^Queued/);
  const back = mo.fromSaved(plain(mo.toSaved([out])));
  assert.equal(back.length, 1);
  assert.equal(back[0].state, 'queued');
  assert.equal(back[0].id, out.id); // the same id – the server takes it once
  // settle never removes a queued one (it has not gone anywhere)
  assert.equal(mo.settle([out], [{ role: 'user', text: 'hi' }], { now: Date.now() + 1e9 }).length, 1);
  // a write that failed for want of a connection → lostLink; another error → not
  const o2 = mo.create('x', ['x', '\r'], [0, 80]);
  await mo.deliver(o2, { write: async () => ({ ok: false, offline: true, error: 'No connection to the server' }), wait: async () => {}, alive: () => true });
  assert.equal(mo.lostLink(o2), true);
  const o3 = mo.create('y', ['y'], [0]);
  await mo.deliver(o3, { write: async () => ({ ok: false, error: 'the session has ended' }), wait: async () => {}, alive: () => true });
  assert.equal(mo.lostLink(o3), false);
  // order: oldest first; sent ones are not queued
  const a = { ...mo.create('a', ['a'], [0], [], [], 10), state: 'queued' };
  const b = { ...mo.create('b', ['b'], [0], [], [], 5), state: 'queued' };
  const c = { ...mo.create('c', ['c'], [0], [], [], 1), state: 'sent' };
  assert.deepEqual(Array.from(mo.queuedOf([a, c, b]), (o) => o.text), ['b', 'a']);
});

test('web-api: without the server a kept read answers (marked cached), actions still fail; 401 wipes the kept state', async () => {
  // offline-store.js and web-api.js in one page-like sandbox (no IndexedDB → a memory-only cache)
  let net = 'up';
  const answers = { snapshot: { projects: [{ dir: '/p', name: 'p' }] }, active: { active: [], inboxEvents: [{ id: 'e1' }] }, initial: { web: { home: '/Users/a', host: 'x' } } };
  let reloaded = 0;
  const ctx = {
    window: { addEventListener() {}, isSecureContext: false },
    document: { hidden: false, addEventListener() {}, querySelector: () => null },
    navigator: { userAgent: 'test' },
    location: { pathname: '/', protocol: 'http:', host: 'x', hash: '', reload: () => reloaded++ },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    WebSocket: class {
      constructor() {
        this.readyState = 0;
      }
      send() {}
      close() {}
    },
    fetch: async (url) => {
      if (net === 'down') throw new TypeError('Failed to fetch');
      const name = String(url).replace(/.*api\//, '');
      if (net === '401') return { status: 401, ok: false, json: async () => ({}) };
      return { status: 200, ok: true, json: async () => ({ result: answers[name] ?? { ok: true } }) };
    },
    AbortController,
    setTimeout,
    clearTimeout,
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
  vm.runInNewContext(src('offline-store.js'), ctx);
  vm.runInNewContext(src('web-api.js'), ctx);
  const ccs = ctx.window.ccs;
  assert.equal(ccs.offline.asOf(), 0);
  await ccs.initial();
  await ccs.snapshot();
  await ccs.active({ inboxSince: 1 });
  assert.ok(ccs.offline.asOf() > 0);
  net = 'down';
  const snap = await ccs.snapshot();
  assert.equal(snap.cached, true);
  assert.equal(snap.projects[0].name, 'p');
  const act = await ccs.active({ inboxSince: 2 });
  assert.equal(act.inboxEvents.length, 0); // no notification fired twice from a kept answer
  assert.equal((await ccs.initial()).cached, true);
  await assert.rejects(ccs.runNow('/p', 't1'), (e) => e.offline === true); // never answered from the cache
  await assert.rejects(ccs.inbox(), (e) => e.offline === true); // nothing kept for it: offline as before
  // one read found no server: the next kept ones answer at once, without asking the network (a hanging server)
  net = '401';
  assert.equal((await ccs.snapshot()).cached, true);
  await assert.rejects(ccs.chatOptions()); // nothing kept for it: asks – the token is refused
  assert.equal(reloaded, 1);
  net = 'down';
  await assert.rejects(ccs.snapshot(), (e) => e.offline === true); // wiped with the refused token
  assert.equal(ccs.offline.asOf(), 0);
});

test('web-api: while the socket stays down, a kept read asks the network again every ~15 s and fresh answers come back', async () => {
  let net = 'up';
  let calls = 0;
  let clock = Date.parse('2026-12-09T12:00:00Z');
  class FakeDate extends Date {
    static now() {
      return clock;
    }
  }
  let snapN = 0;
  const ctx = {
    window: { addEventListener() {}, isSecureContext: false },
    document: { hidden: false, addEventListener() {}, querySelector: () => null },
    navigator: { userAgent: 'test' },
    location: { pathname: '/', protocol: 'http:', host: 'x', hash: '', reload() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    WebSocket: class {
      constructor() {
        this.readyState = 0; // never opens: only reads can find the server again
      }
      send() {}
      close() {}
    },
    fetch: async (url) => {
      calls++;
      if (net === 'down') throw new TypeError('Failed to fetch');
      const name = String(url).replace(/.*api\//, '');
      const result = name === 'snapshot' ? { projects: [], n: ++snapN } : name === 'initial' ? { web: { home: '/Users/a' } } : { ok: true };
      return { status: 200, ok: true, json: async () => ({ result }) };
    },
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    JSON,
    Promise,
    Map,
    Set,
    Date: FakeDate,
    Math,
    Uint8Array,
    URLSearchParams,
  };
  vm.runInNewContext(src('offline-store.js'), ctx);
  vm.runInNewContext(src('web-api.js'), ctx);
  const ccs = ctx.window.ccs;
  await ccs.initial();
  assert.equal((await ccs.snapshot()).n, 1);
  net = 'down';
  assert.equal((await ccs.snapshot()).cached, true); // found no server
  const before = calls;
  clock += 5000;
  net = 'up';
  assert.equal((await ccs.snapshot()).cached, true); // inside the window: the cache, the network is not asked
  assert.equal(calls, before);
  clock += 11000;
  const fresh = await ccs.snapshot(); // past ~15 s: one read tries the network – the server is back
  assert.equal(calls, before + 1);
  assert.equal(fresh.cached, undefined);
  assert.equal(fresh.n, 2);
  assert.equal((await ccs.snapshot()).n, 3); // and the next reads go to the network again
  // down again: the probe fails, the window starts over
  net = 'down';
  assert.equal((await ccs.snapshot()).cached, true);
  clock += 16000;
  const c2 = calls;
  assert.equal((await ccs.snapshot()).cached, true); // probe failed → cache
  assert.equal(calls, c2 + 1);
  net = 'up';
  clock += 1000;
  assert.equal((await ccs.snapshot()).cached, true); // inside the new window
  assert.equal(calls, c2 + 1);
});
