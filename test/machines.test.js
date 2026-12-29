// 260 e2: the page's side of several computers – which method goes where (app/machine-split.js), whose memory it is
// (app/machine.js) and what web-api.js does with a computer that does not answer. In node:vm, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { extractWindowCcsKeys } from '../scripts/arch-check.mjs';
import { REPO_ROOT } from './_renderer-src.js';

const src = (f) => fs.readFileSync(new URL(`../desktop/renderer/${f}`, import.meta.url), 'utf8');
const ID = 'cmp_0a1b2c3d4e5f';
const tick = () => new Promise((ok) => setImmediate(ok));

function memStore(map = new Map()) {
  return { map, getItem: (k) => map.get(String(k)) ?? null, setItem: (k, v) => void map.set(String(k), String(v)), removeItem: (k) => void map.delete(String(k)), key: (i) => [...map.keys()][i] ?? null, get length() { return map.size; } };
}
/** A page: machine-split.js, machine.js and (api) web-api.js in one sandbox. local / session live on between "reloads". */
function page({ local = memStore(), session = memStore(), hash = '', ccsApp = null, ccsFar = null, fetchFn = null, api = false } = {}) {
  const w = { listeners: {}, reloads: 0, dropped: [], sockets: [] };
  const window = {
    document: { title: 'domek.sh', hidden: false, addEventListener() {}, querySelector: () => null },
    location: { pathname: '/', protocol: 'http:', host: 'x', hash, reload: () => w.reloads++ },
    history: { replaceState: (_s, _t, url) => (window.location.hash = String(url).replace(/^[^#]*/, '')) },
    indexedDB: { deleteDatabase: (n) => void w.dropped.push(n) },
    addEventListener: (t, fn) => (w.listeners[t] ||= []).push(fn),
    isSecureContext: false,
    localStorage: local,
    sessionStorage: session,
    ...(ccsApp ? { ccsApp, ccsFar } : {}),
  };
  class Ws {
    constructor(url) {
      Object.assign(this, { url, readyState: 0, sent: [] });
      w.sockets.push(this);
    }
    send(s) { this.sent.push(JSON.parse(s)); }
    close() { this.readyState = 3; }
  }
  const ctx = { window, document: window.document, location: window.location, navigator: { userAgent: 'test' }, WebSocket: Ws, fetch: fetchFn, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, console, TextDecoder, TextEncoder, Blob, AbortController, URLSearchParams, Uint8Array };
  Object.defineProperty(ctx, 'localStorage', { get: () => window.localStorage });
  vm.createContext(ctx);
  for (const f of ['app/machine-split.js', 'app/machine.js', ...(api ? ['app/far-link.js', 'web-api.js'] : [])]) vm.runInContext(src(f), ctx);
  return { ...w, w, window, M: window.zbMachine, split: window.zbSplit, ccs: window.ccs, fire: (t, e) => (w.listeners[t] || []).forEach((fn) => fn(e)) };
}
const chosen = (id = ID, name = 'Studio') => memStore(new Map([['zb.machine', JSON.stringify({ id, name })]]));

test('the split: every method of window.ccs and of the serve API is on exactly one list', () => {
  const { split } = page();
  const lists = { HOME: split.HOME, THERE: split.THERE, PAGE: split.PAGE, DEVICE: split.DEVICE, WATCH: split.WATCH, HIDDEN: split.HIDDEN };
  const where = (n) => Object.keys(lists).filter((k) => lists[k].includes(n));
  const { webApiKeys, preloadKeys } = extractWindowCcsKeys(REPO_ROOT);
  const serve = fs.readFileSync(`${REPO_ROOT}/src/server/serve.js`, 'utf8');
  const body = serve.slice(serve.indexOf('  const api = {'), serve.indexOf('* Answer file from the user'));
  const apiKeys = [...body.matchAll(/^    ([a-zA-Z]+):/gm)].map((m) => m[1]);
  assert.ok(apiKeys.length > 120);
  const all = new Set([...webApiKeys, ...preloadKeys, ...apiKeys]);
  for (const n of all) assert.equal(where(n).length, 1, `"${n}" must be on one list of desktop/renderer/app/machine-split.js (is on: ${where(n).join(', ') || 'none'})`);
  for (const l of Object.values(lists)) for (const n of l) assert.ok(all.has(n), `"${n}" does not exist any more`);
  for (const n of split.THERE) assert.ok(!/^computer|^webpush|^serve(Devices|Revoke|Rotate)/.test(n), n);
});

test('memory: the main computer keeps its plain keys; another one has its own, only the device’s looks are shared', () => {
  const local = memStore(new Map([['zb.tabs', 'main tabs'], ['zb.theme', 'light']]));
  const a = page({ local });
  assert.equal(a.M.id, null);
  assert.equal(a.window.localStorage, local); // untouched
  assert.equal(a.M.offlineDb, 'domek-offline:/');

  local.setItem('zb.machine', JSON.stringify({ id: ID, name: 'Studio' }));
  const b = page({ local });
  assert.equal(b.M.id, ID);
  assert.equal(b.M.offlineDb, `domek-offline:/@${ID}`);
  assert.match(b.window.document.title, /^Studio/);
  const ls = b.window.localStorage;
  assert.equal(ls.getItem('zb.tabs'), null);
  assert.equal(ls.getItem('zb.theme'), 'light');
  ls.setItem('zb.tabs', 'studio tabs');
  ls.setItem('a.key.nobody.thought.of', '1'); // per computer by default
  ls.setItem('zb.theme', 'dark');
  assert.equal(local.getItem('zb.tabs'), 'main tabs');
  assert.equal(local.getItem('a.key.nobody.thought.of'), null);
  assert.equal(local.getItem('zb.theme'), 'dark');

  // removed from the list: back to the main one, its memory gone, the main one's stays
  assert.equal(b.M.sync([]), false);
  assert.equal(b.w.reloads, 1);
  assert.ok(![...local.map.keys()].some((k) => k.includes(ID)), [...local.map.keys()].join());
  assert.deepEqual(b.w.dropped, [`domek-offline:/@${ID}`]);
  assert.equal(local.getItem('zb.tabs'), 'main tabs');
});

test('261: unsaved edits – a computer taken off the list does not take the page away; nobody leaves without agreeing', async () => {
  const p = page({ local: chosen() });
  let dirty = true;
  p.M.stays = () => dirty;
  assert.equal(p.M.sync([]), true);
  assert.equal(p.w.reloads, 0);
  assert.equal(p.M.id, ID); // still that computer: a save is refused there, never sent to the main one
  p.M.onLeave(async () => false);
  assert.equal(await p.M.go(null), false);
  assert.equal(p.w.reloads, 0);
  dirty = false;
  assert.equal(p.M.sync([]), false);
  assert.equal(p.w.reloads, 1);
});

test('the choice: this tab’s first, a link to #open/ or #inbox leads to the main one; the same in the desktop app', async () => {
  const local = chosen();
  assert.equal(page({ local, session: memStore(new Map([['zb.machine', 'main']])) }).M.id, null);
  assert.equal(page({ local }).M.app, false);
  const inApp = page({ local, ccsApp: {} });
  assert.deepEqual([inApp.M.id, inApp.M.app], [ID, true]);
  assert.equal(page({ local: chosen('../../x') }).M.id, null);
  assert.equal(page({ local: chosen(), hash: '#new' }).M.id, ID);
  assert.equal(page({ local: chosen(), hash: '#open/%7B%7D' }).M.id, null);

  const session = memStore();
  const p = page({ local, session });
  let stopped = 0;
  p.window.location.hash = '#open/x';
  p.fire('hashchange', { stopImmediatePropagation: () => stopped++ });
  await tick();
  assert.equal(stopped, 1); // app.js would open it on Studio
  assert.equal(p.w.reloads, 1);
  assert.equal(p.window.location.hash, '#open/x');
  assert.equal(page({ local, session, hash: '#open/x' }).M.id, null);

  const q = page({ local: chosen() });
  q.M.onLeave(async () => false); // the user keeps what is not sent
  assert.equal(await q.M.go(null), false);
  assert.equal(q.w.reloads, 0);
});

test('a link that names its computer (#at/<id>/…): chosen at once when this device knows it, else left for the list; never opened on the main one', async () => {
  const local = memStore(new Map([[`zb@${ID}:name`, 'Studio'], ['zb.tabs', 'main tabs']]));
  const session = memStore();
  const a = page({ local, session, hash: `#at/${ID}/open/%7B%22type%22%3A%22term%22%7D` });
  assert.deepEqual([a.M.id, a.M.name, a.window.location.hash], [ID, 'Studio', '']);
  assert.deepEqual(JSON.parse(session.getItem('zb.homeAction')), { focusTag: '#open/%7B%22type%22%3A%22term%22%7D' });
  // removed meanwhile: what was to be opened there does not open here
  a.M.sync([]);
  assert.equal(session.getItem('zb.homeAction'), null);

  for (const hash of ['#at/cmp_beef/inbox', '#at/../../x/open/1', '#at/cmp_beef/new', `#at/${ID}`]) {
    const s = memStore();
    const b = page({ hash, session: s });
    assert.deepEqual([b.M.id, b.window.location.hash, s.getItem('zb.homeAction')], [null, '', null], hash);
    const got = [];
    b.M.linksTo((x) => got.push(x));
    assert.deepEqual(got, [hash]); // machines.js looks the id up – and says when it is not there
    // while the page is open: app.js never sees it
    let stopped = 0;
    b.window.location.hash = hash;
    b.fire('hashchange', { stopImmediatePropagation: () => stopped++ });
    assert.deepEqual([stopped, got.length, b.window.location.hash, b.w.reloads], [1, 2, '', 0]);
  }
  const p = page();
  assert.deepEqual({ ...p.M.parseLink(`#at/${ID}/inbox`) }, { id: ID, hash: '#inbox' });
  assert.deepEqual({ ...p.M.parseLink('#open/x') }, { id: null, hash: '#open/x' });
  for (const h of ['#at/cmp_ABC/inbox', '#at/cmp_1/javascript:1', 'https://x/#inbox', '', '#new']) assert.equal(p.M.parseLink(h), null, h);
  // on the main one a plain link stays app.js's
  let stopped = 0;
  p.window.location.hash = '#open/x';
  p.fire('hashchange', { stopImmediatePropagation: () => stopped++ });
  assert.equal(stopped, 0);
});

test('rows of other computers: one list, one count, no session of this one touched; the notch leads there', async () => {
  const { farRows, inboxCount, leftAloneCount, mergeItems, rowText } = await import('../desktop/renderer/app/decisions-model.js');
  const it = (n, id) => ({ key: `${id}:${n}`, type: 'question', project: 'shop', agent: 'claude', title: `S${n}`, text: `Asks ${n}`, since: `2026-01-01T00:00:0${n}Z`, href: `#at/${id}/open/${n}` });
  const r = { ok: true, main: { name: 'MacBook', items: [{ ...it(1, 'main'), href: '#open/1' }] }, computers: [{ id: ID, name: 'Studio', items: [it(2, ID)] }, { id: 'cmp_b', name: 'VPS', items: [it(3, 'cmp_b')] }] };
  assert.deepEqual(farRows(r, null).map((x) => x.computer), ['Studio', 'VPS']); // the page is on the main one
  assert.deepEqual(farRows(r, ID).map((x) => x.computer), ['MacBook', 'VPS']); // on Studio: its own come from itself
  assert.deepEqual(farRows(null, null), []);
  const stale = [{ id: 's', state: 'open', kind: 'abandoned', project: 'shop', dir: '/p/shop', since: '2026-01-01T00:00:09Z', target: { type: 'term', pty: 'p1', dir: '/p/shop' }, summary: { text: 'x' } }];
  const rows = mergeItems([], stale, () => false, [], farRows(r, null));
  assert.deepEqual(rows.map((x) => !!x.far), [false, true, true]); // newest first
  assert.deepEqual([rows[2].dir, rows[2].target, rows[2].stale, rows[2].ping], [null, null, null, null]);
  assert.equal(rowText(rows[1]).text, 'Asks 3');
  assert.equal(inboxCount({ inbox: 4, drafts: 1, items: rows }), 4 + 1 + leftAloneCount(rows) + 2);

  const ctx = { window: {} };
  vm.runInNewContext(src('notch-model.js'), ctx);
  const n = ctx.window.zbNotch.summarize([], { far: [...farRows(r, null), { ...it(4, ID), href: 'https://evil.example', computer: 'Studio' }, it(2, ID)] });
  assert.equal(n.counts.waiting, 2);
  assert.deepEqual([...n.rows].map((x) => x.key).sort(), [`#at/${ID}/open/2`, '#at/cmp_b/open/3'].sort());
  assert.match(n.rows[0].project, /shop · (Studio|VPS)/);
});

test('calls: each to its computer; "revoked" over there does not sign the page out; missing there → older', async () => {
  const urls = [];
  let answer = { status: 200, body: { result: { ok: true } } };
  const reply = (a) => ({ status: a.status, ok: a.status === 200, statusText: '', json: async () => a.body, clone() { return this; } });
  const fetchFn = async (url, o) => (urls.push([url, JSON.parse(o.body)]), reply(url.startsWith('/at/') ? answer : { status: 200, body: { result: { web: { localRequest: true } } } }));
  const p = page({ local: chosen(), api: true, fetchFn });
  const { ccs } = p;
  await ccs.snapshot();
  await ccs.computers();
  await ccs.active({ pushId: 'x', focused: true });
  assert.deepEqual(urls.map((u) => u[0]), [`/at/${ID}/api/snapshot`, '/api/computers', `/at/${ID}/api/active`]);
  assert.equal(urls[2][1][0].pushId, undefined);
  assert.equal(p.w.sockets[0].url, `ws://x/at/${ID}/ws`);
  assert.ok(ccs.fileUrl('/p', 'a').startsWith(`/at/${ID}/files/raw?`));
  assert.ok(ccs.linkedUrl({}, 'a').startsWith(`/at/${ID}/files/linked?`));
  const init = await ccs.initial();
  assert.equal(init.web.mainLocal, true);

  urls.length = 0;
  await ccs.writeFile('/p', 'a.txt', 'text', { base: 'v1' }); // 261: only to the computer the page works on
  assert.deepEqual(urls, [[`/at/${ID}/api/writeFile`, ['/p', 'a.txt', 'text', { base: 'v1' }]]]);

  const states = [];
  ccs.onMachine((s) => states.push(s.state));
  answer = { status: 502, body: { error: '“Studio” no longer lets this computer in.', computer: { id: ID, state: 'revoked' } } };
  await assert.rejects(ccs.snapshot(), (e) => e.offline === true && /no longer lets/.test(e.message));
  assert.deepEqual(states, ['revoked']);
  assert.equal(p.w.reloads, 0);
  answer = { status: 502, body: { error: 'Update “Studio”.', computer: { id: ID, state: 'old' } } };
  await assert.rejects(ccs.stats({}), (e) => !e.offline && /Update “Studio”/.test(e.message));
  assert.equal(ccs.machineState().old, true);
  await assert.rejects(ccs.writeFile('/p', 'a', 'x', { base: 'v' }), (e) => !e.offline && /Update “Studio”/.test(e.message));
  answer = { status: 403, body: { error: 'only from a browser on the server machine' } };
  await assert.rejects(ccs.revealFile('/p', 'a'), /only on “Studio” itself/);
});

test('the socket: up only when the main one says it reached the other; page versions only from the main one', async () => {
  const p = page({ local: chosen(), api: true, fetchFn: async () => ({ status: 200, ok: true, json: async () => ({ result: null }) }) });
  const s = p.w.sockets[0];
  const conn = [];
  p.ccs.onConn((v) => conn.push(v));
  s.readyState = 1;
  s.onopen?.();
  assert.deepEqual(conn, []);
  s.onmessage({ data: new TextEncoder().encode('{"t":"main","args":[{"shell":"v1"}]}').buffer });
  assert.deepEqual(conn, [true]);
  s.onmessage({ data: '{"t":"shell","args":["other version"]}' }); // no caps: an older computer
  assert.equal(p.ccs.machineState().old, true);
  s.onclose({ code: 4503 });
  assert.deepEqual(conn, [true, false]);
  assert.equal(p.ccs.machineState().state, 'offline');
});

test('the desktop app on another computer: the Dock number, the notch and notifications stay this computer’s', async () => {
  const { register } = await import('../desktop/renderer/app/ctx.js');
  register({ ux: { getPref: () => false, notifyOn: () => true } });
  const calls = [];
  const asked = [];
  const answers = [
    { inbox: 2, assistantDrafts: 1, active: [{ type: 'term', pty: 'a', state: 'working' }], inboxEvents: { boot: 'b', seq: 4, events: [] } },
    { inbox: 3, active: [], inboxEvents: { boot: 'b', seq: 5, events: [{ title: 'Claude asks', body: 'x', href: '#open/1' }] } },
  ];
  const app = {
    active: async (o) => (asked.push(o), answers.shift()),
    assistantPings: async () => ({ ok: true, pings: [] }),
    assistantStale: async () => ({ ok: true, items: [] }),
    notch: async () => ({ enabled: true }),
    setBadge: (...a) => calls.push(['badge', ...a]),
    notify: async (o) => void calls.push(['notify', o.title, o.tag]),
    notchData: () => calls.push(['notch']),
    onNotchChanged() {}, onNotchTick() {}, onChanged() {},
  };
  const { initMainWatch } = await import('../desktop/renderer/app/main-watch.js');
  const every = globalThis.setInterval;
  globalThis.setInterval = () => 0;
  try {
    globalThis.window = { zbMachine: { app: true, id: null } };
    assert.equal(initMainWatch(app), null); // on the main computer the page does it itself
    globalThis.window = { zbMachine: { app: true, id: ID }, zbNotch: { summarize: () => ({}) } };
    const look = initMainWatch(app);
    await tick();
    await look();
    await tick();
  } finally {
    globalThis.setInterval = every;
    delete globalThis.window;
  }
  assert.deepEqual(calls.filter((c) => c[0] === 'badge'), [['badge', 3, 1], ['badge', 3, 0]]);
  assert.deepEqual(calls.filter((c) => c[0] === 'notify'), [['notify', 'Claude asks', '#open/1']]);
  assert.equal(calls.filter((c) => c[0] === 'notch').length, 1); // only a change
  assert.deepEqual({ ...asked[1] }, { inboxSince: 4, inboxBoot: 'b' });
});
