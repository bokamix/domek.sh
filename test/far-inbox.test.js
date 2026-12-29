// 260 e4: what waits on the other computers (src/server/far-inbox.js) – three real serves, each with its own CCS_HOME and
// the SAME project path (this process = the main one; Studio and Laptop in processes of their own, Studio also has the
// main one on its list), hand-made computers for the malicious / old / slow ones. Fake `claude` only.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-farbox-')));
const env = { CCS_CLAUDE_BIN: path.join(tmp, 'no-claude'), CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1', CCS_NO_UPDATE_CHECK: '1', CCS_NO_PTY: '1', CCS_TAILSCALE_BIN: 'none', CCS_WEBPUSH_INSECURE: '1', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), HERMES_HOME: path.join(tmp, 'hermes'), CCS_SKILLS_DIR: path.join(tmp, 'skills') };
Object.assign(process.env, env, { CCS_HOME: path.join(tmp, 'main') });

const C = await import('../src/server/computers.js');
const FI = await import('../src/server/far-inbox.js');
const auth = await import('../src/server/serve-auth.js');
const approve = await import('../src/guards/approve.js');
const { createInboxEvents, pingIdOf } = await import('../src/notify/inbox-events.js');
const { createChannels } = await import('../src/server/channels.js');
const { b64u, pushPayload } = await import('../src/notify/webpush.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
const { registerProject } = await import('../src/core/registry.js');
const { saveConfig } = await import('../src/core/config.js');

const keep = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  clearInterval(keep);
  for (const f of closers.reverse()) await f();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
async function until(fn, what = String(fn), ms = 20000) {
  for (const end = Date.now() + ms; ; ) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((ok) => setTimeout(ok, 20));
  }
}

const project = path.join(tmp, 'shop'); // the same path on all three
fs.mkdirSync(project);
saveConfig(project, { schedules: [] });
registerProject(project, { approve: true });

async function peer(name, extra = {}) {
  const p = fork(path.join(import.meta.dirname, '_peer-serve.js'), { env: { ...process.env, CCS_HOME: path.join(tmp, name), PEER_PROJECT: project, ...extra }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const waits = new Map();
  let n = 0;
  const port = await new Promise((ok, no) => {
    p.once('exit', () => no(new Error('peer did not start')));
    p.on('message', (m) => (m.ready ? ok(m.ready) : (waits.get(m.n)?.(m.r), waits.delete(m.n))));
  });
  const stop = () => (p.exitCode != null || p.signalCode ? null : new Promise((ok) => (p.once('exit', ok), p.kill('SIGKILL'))));
  closers.push(stop);
  const op = (o, arg) => new Promise((ok) => (waits.set(++n, ok), p.send({ n, op: o, arg })));
  return { port, op, stop, link: async () => `http://127.0.0.1:${port}/?pair=${await op('pair')}` };
}
/** A hand-made "computer": answers /api/<name> with fn(name, res) → the result (undefined: fn answered itself). */
async function made(name, fn) {
  const asked = [];
  const s = http.createServer((req, res) => {
    if (req.url === '/auth/login') return void (res.setHeader('Set-Cookie', `ccs_token_1=zbs_${crypto.randomBytes(24).toString('hex')}; Path=/`), res.end('{}'));
    if (req.url === '/auth/session') return void res.end(JSON.stringify({ app: 'domek.sh', version: '0.5.0', machineId: `mac_${s.address().port}`, name: 'x', renews: false }));
    const m = req.url.replace('/api/', '');
    asked.push(m);
    const r = fn(m, res);
    if (r !== undefined) res.end(JSON.stringify({ result: r }));
  });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  closers.push(() => new Promise((ok) => (s.close(ok), s.closeAllConnections())));
  const r = await C.addComputer(`http://127.0.0.1:${s.address().port}/?pair=zbp_abcdefghijklmnopqrstuvwx`, name);
  assert.ok(r.ok, r.error);
  return { id: r.computer.id, asked, remove: () => C.removeComputer(r.computer.id) };
}
const FAST = { everyMs: 60, retryMs: 30, awayMs: [60, 120], tickMs: 20, timeoutMs: 5000 };
const running = []; // the collectors of the test – only they ask its computers
afterEach(() => running.splice(0).forEach((f) => f.close()));
/** A collector of its own: view(), the events it gave, stop. */
function collector(opts = {}) {
  const inboxEvents = createInboxEvents();
  inboxEvents.observe([]);
  const events = [];
  inboxEvents.subscribe((e) => void events.push(e));
  const far = FI.createFarInbox({ inboxEvents, own: async () => ({ items: [] }), ...FAST, ...opts });
  running.push(far);
  const of = async (id) => (await far.view()).computers.find((c) => c.id === id);
  return { far, events, inboxEvents, of };
}
const item = (n, more = {}) => ({ type: 'question', key: `question:t${n}:q`, dir: project, project: 'shop', source: { kind: 'terminal', pty: `t${n}`, runId: `r${n}`, title: `Session ${n}`, agent: 'claude' }, what: `Question ${n}?`, since: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(), ...more });
const targetIn = (href) => JSON.parse(decodeURIComponent(/open\/(.+)$/.exec(href)[1]));
/** Something that waits on this computer: a permission question of a live terminal. */
function askHere(pty, command) {
  const key = approve.newTerminalKey();
  approve.writeTerminalHooks(key, { dir: project, runId: `run-${pty}`, pty, title: `On ${pty}` });
  const r = approve.createRequest(key, { tool: 'Bash', input: { command } });
  return () => approve.finishRequest(key, r.id, 'allow');
}

const TOKEN = 'main-master-token-0123456789';
const hub = new Hub({ mode: 'serve' }).start();
const srv = await startServer({ hub, port: 0, token: TOKEN, tokenFromConfig: false, localSocket: false, accessCheckMs: 100, farInboxOpts: FAST });
closers.push(() => srv.close()); // (twice is fine)
async function api(name, args = [], { token = TOKEN, at = null } = {}) {
  const r = await fetch(`http://127.0.0.1:${srv.port}${at ? `/at/${at}` : ''}/api/${name}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  return { status: r.status, text: await r.text() };
}
const view = async (o = {}, opts) => JSON.parse((await api('otherInboxes', [o], opts)).text).result;

test('no other computer: nothing is asked, nothing is there', async () => {
  const v = await view({ main: true });
  assert.deepEqual([v.computers, v.main], [[], null]);
});

test('three computers, one project path: each item with its computer and a link there; a phone of the main one sees them; no way back A ↔ B', async () => {
  const studio = await peer('studio');
  const laptop = await peer('laptop');
  const S = (await C.addComputer(await studio.link(), 'Studio')).computer.id;
  const L = (await C.addComputer(await laptop.link(), 'Laptop')).computer.id;
  // Studio has the main one on its list too
  const back = await studio.op('add', { link: `http://127.0.0.1:${srv.port}/?pair=${auth.createPairCode().code}`, name: 'Main' });
  assert.ok(back.ok, back.error);
  await until(async () => (await view()).computers.every((c) => c.state === 'online'), 'all online');

  const done = askHere('pty-main', 'echo main');
  await studio.op('ask', { pty: 'pty-studio', command: 'echo studio' });
  await laptop.op('ask', { pty: 'pty-laptop', command: 'echo laptop' });
  const phone = auth.createSession({ ua: 'iPhone Safari', remote: true });
  const v = await until(async () => {
    const x = await view({ main: true }, { token: phone.token });
    return x.computers.every((c) => c.items.length) && x.main.items.length ? x : null;
  }, 'items of all three');
  const by = (id) => v.computers.find((c) => c.id === id);
  assert.deepEqual([by(S).items.length, by(L).items.length, v.main.items.length], [1, 1, 1]);
  assert.match(by(S).items[0].text, /^Asks for permission – .*echo studio/);
  assert.ok(by(S).items[0].href.startsWith(`#at/${S}/open/`));
  assert.ok(by(L).items[0].href.startsWith(`#at/${L}/open/`));
  assert.ok(v.main.items[0].href.startsWith('#open/')); // no id = the main one
  assert.deepEqual([S, L].map((id) => [targetIn(by(id).items[0].href).dir, targetIn(by(id).items[0].href).pty]), [[project, 'pty-studio'], [project, 'pty-laptop']]);
  assert.equal(new Set([by(S), by(L), v.main].map((c) => c.items[0].key)).size, 3);

  // A ↔ B: Studio collected the main one's item – and does not hand it on: not in its Inbox, not over the way through us
  await until(async () => (await studio.op('others'))[0]?.items.length === 1, 'Studio sees the main one');
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal((await view()).computers.find((c) => c.id === S).items.length, 1);
  assert.equal(JSON.parse((await api('inbox', [], { at: S })).text).result.items.length, 1);
  assert.equal((await api('otherInboxes', [{}], { at: S })).status, 404);

  // no secret, no address, nothing of the access in what a page gets
  const store = JSON.parse(fs.readFileSync(C.computersFile(), 'utf8'));
  const text = JSON.stringify(await view({ main: true }));
  for (const c of store.computers) for (const s of [c.secret, c.url, c.machineId]) assert.ok(!text.includes(s));
  for (const m of C.accessMarks().values()) assert.ok(!text.includes(m));

  // answered here → gone from the main one's list
  done();
  await until(async () => (await view({ main: true })).main.items.length === 0, 'the main one is done');

  // access ended over there: its rows go at once, the state says why
  for (const d of await studio.op('sessions')) await studio.op('revoke', d.id);
  const r = await until(async () => ((x) => (x.state === 'revoked' ? x : null))((await view()).computers.find((c) => c.id === S)), 'revoked');
  assert.deepEqual([r.items, r.had], [[], null]);
  // off the list: gone from the very next answer
  await C.removeComputer(L);
  assert.ok(!(await view()).computers.some((c) => c.id === L));
  await C.removeComputer(S);
  await srv.close(); // from here on only the collectors of the tests ask
});

test('a new one = one event with the computer’s name; the first look is silent; back after being away or many at once = one', async () => {
  let items = [item(1), item(2)];
  let up = true;
  const m = await made('Studio', (name, res) => (up ? (name === 'inbox' ? { items } : { items: [] }) : void res.socket.destroy()));
  const c = collector();
  await until(async () => (await c.of(m.id))?.items.length === 2, 'first look');
  assert.equal(c.events.length, 0);

  items = [item(3), ...items];
  await until(() => c.events.length, 'the event');
  const [e] = c.events;
  assert.equal(e.title, 'Studio: Claude in shop is waiting for you');
  assert.deepEqual(e.computer, { id: m.id, name: 'Studio' });
  assert.ok(e.href.startsWith(`#at/${m.id}/open/`));
  assert.equal(targetIn(e.pingHref).ping, pingIdOf('question:t3:q')); // opens the same ping as over there
  assert.equal(c.far.count(), 3);
  assert.deepEqual(c.inboxEvents.since(0).events.map((x) => x.id), [e.id]);

  up = false; // away: the rows go, what is said is how many and when
  const gone = await until(async () => ((x) => (x.state === 'offline' ? x : null))(await c.of(m.id)), 'offline');
  assert.deepEqual([gone.items.length, gone.had.count], [0, 3]);
  assert.ok(Math.abs(Date.parse(gone.had.at) - Date.now()) < 20000);
  assert.equal(c.far.count(), 0);

  items = [item(7), item(6), item(5), item(4), ...items]; // four came meanwhile
  up = true;
  await until(async () => (await c.of(m.id)).items.length === 7, 'back');
  assert.equal(c.events.length, 2);
  assert.equal(c.events[1].title, 'Studio: 4 things wait for you');
  assert.equal(c.events[1].href, `#at/${m.id}/inbox`);

  items = [...Array.from({ length: 50 }, (_, i) => item(100 + i)), ...items]; // many at once
  await until(() => c.events.length > 2, 'one for all');
  assert.equal(c.events[2].title, 'Studio: 50 things wait for you');
  await m.remove();
});

test('one lost answer changes nothing', async () => {
  let n = 0;
  const m = await made('Studio', (name, res) => (name === 'inbox' && ++n % 2 === 0 ? void res.socket.destroy() : { items: name === 'inbox' ? [item(1)] : [] }));
  const states = new Set();
  const c = collector({ onChange: async () => states.add((await c.of(m.id))?.state) });
  await until(() => n > 9, 'a few rounds');
  states.delete(null);
  assert.deepEqual([...states], ['online']);
  assert.equal((await c.of(m.id)).items.length, 1);
  await m.remove();
});

test('a slow computer holds up nobody; one too old for an Inbox says so', async () => {
  const slow = await made('Slow', () => undefined); // never answers
  const quick = await made('Quick', (name) => ({ items: name === 'inbox' ? [item(1)] : [] }));
  const old = await made('Old', (_n, res) => void ((res.statusCode = 404), res.end('{"error":"unknown method"}')));
  const c = collector({ timeoutMs: 60_000 });
  await until(async () => (await c.of(quick.id))?.items.length === 1 && (await c.of(old.id)).state === 'old', 'the others');
  const asked = quick.asked.length;
  await until(() => quick.asked.length > asked + 3, 'quick goes on');
  assert.equal(slow.asked.filter((x) => x === 'inbox').length, 1); // one question on the way, not more
  assert.equal((await c.of(slow.id)).state, null);
  for (const m of [slow, quick, old]) await m.remove();
});

test('untrusted: known fields only, text as text, no link of theirs, limits', async () => {
  const evil = [
    item(1, { project: '<img src=x onerror=alert(1)>', what: 'Click \u202Ehttps://evil.example\u0000 <b>now</b>', href: 'https://evil.example', pingHref: 'javascript:alert(1)', computer: { id: 'x' }, extra: 'secret-field', source: { kind: 'terminal', pty: 't1', runId: '../../etc', title: 'x'.repeat(5000), agent: 'claude" onclick="x' } }),
    item(2, { dir: 'https://evil.example/', source: { kind: 'terminal', pty: 't2' } }),
    item(3, { source: { kind: 'terminal', pty: 'a/../b' }, since: '2999-01-01T00:00:00Z' }),
    { type: 'approval', key: 'k4', approval: { detail: 'd'.repeat(100_000) }, what: { toString: 'no' }, source: 'x' },
    { type: 'script', key: 'k5' }, { type: 'question' }, null, 7, 'x', [],
    item(1),
  ];
  const list = FI.cleanItems(evil);
  assert.equal(list.length, 4);
  const one = list.find((x) => x.key === 'question:t1:q');
  assert.equal(one.project, '<img src=x onerror=alert(1)>'); // a page draws it as text
  assert.equal(one.what, 'Click https://evil.example <b>now</b>');
  assert.deepEqual([one.source.runId, one.source.agent, one.source.title.length], [null, 'claude', 120]);
  assert.equal(list.find((x) => x.key === 'question:t3:q').since, null);
  assert.ok(!/secret-field|javascript:|"href"/.test(JSON.stringify(list)));
  assert.deepEqual(FI.cleanItems(list), list); // clean stays clean (the app takes it from serve)

  let mode = 'evil';
  const m = await made('Evil', (name) => (name !== 'inbox' ? { items: 'x' } : mode === 'evil' ? { items: evil, assistantDrafts: 1e9 } : mode === 'many' ? { items: Array.from({ length: 5000 }, (_, i) => item(i)) } : { items: [item(1, { what: 'y'.repeat(3 * 1024 * 1024) })] }));
  const c = collector();
  const v = await until(async () => ((x) => (x?.items.length ? x : null))(await c.of(m.id)), 'evil items');
  assert.equal(v.items.filter((i) => i.type !== 'draft').length, 4);
  assert.equal(v.items.filter((i) => i.type === 'draft').length, 20);
  for (const i of v.items) {
    assert.deepEqual(Object.keys(i).sort(), ['agent', 'href', 'key', 'project', 'since', 'text', 'title', 'type']);
    assert.match(i.href, new RegExp(`^#at/${m.id}/(inbox|open/[\\w%.!~*'()-]+)$`));
    assert.ok(i.text.length < 700);
  }
  assert.equal(v.items.find((i) => i.text.startsWith('Question 2')).href, `#at/${m.id}/inbox`); // no folder that is one
  assert.equal(v.items.find((i) => i.text.startsWith('Question 3')).href, `#at/${m.id}/inbox`);
  mode = 'many';
  await until(async () => (await c.of(m.id)).items.length === FI.MAX_ITEMS, 'the limit');
  assert.ok(c.events.length <= 1);
  mode = 'huge'; // over the size of an answer: not read, so it counts as away
  await until(async () => (await c.of(m.id)).state === 'offline', 'too large');
  await m.remove();
});

test('an entry per thing its own Inbox counts: a session left alone only when it is no item, drafts', () => {
  const stale = (id, pty, kind = 'abandoned') => ({ id, state: 'open', kind, project: 'shop', dir: project, title: 'Old one', agent: 'claude', since: '2026-01-01T00:00:00Z', target: { type: 'term', pty, dir: project }, summary: { text: 'Stopped at the tests.' } });
  const list = FI.allOf({ items: [item(1)], drafts: 2, stale: [stale('a', 't1'), stale('b', 't9'), stale('c', 't8', 'waiting')] });
  assert.deepEqual(list.map((x) => x.type).sort(), ['draft', 'draft', 'left', 'question']);
});

test('the desktop app takes it from a serve here – and asks itself when there is none; the events are its own', async () => {
  let items = [item(1)];
  const m = await made('Studio', (name) => ({ items: name === 'inbox' ? items : [] }));
  const s = collector();
  await until(async () => (await s.of(m.id))?.items.length === 1, 'serve has it');
  const app = collector({ adopt: async () => JSON.parse(JSON.stringify(s.far.records())), everyMs: 1 });
  await until(async () => (await app.of(m.id))?.items.length === 1, 'the app has it');
  items = [item(2), ...items];
  await until(() => app.events.length && s.events.length, 'both tell their own pages');
  assert.deepEqual(app.events.map((e) => e.id), s.events.map((e) => e.id));
  assert.deepEqual((await app.of(m.id)).items, (await s.of(m.id)).items);
  // what only the serve says is what the app shows: it asks nothing itself
  let at = Date.now();
  const only = collector({ adopt: async () => [{ id: m.id, state: 'online', at: ++at, items: [item(9)] }] });
  await until(async () => (await only.of(m.id))?.items.length === 1, 'from the serve');
  await new Promise((ok) => setTimeout(ok, 200));
  assert.match((await only.of(m.id)).items[0].text, /^Question 9/);
  const alone = collector({ adopt: async () => null });
  await until(async () => (await alone.of(m.id))?.items.length === 2, 'asks itself');
  await m.remove();
});

test('channels: Web Push for every computer with the number of all; ntfy and Telegram only this one’s own', async () => {
  const got = { push: 0, other: [] };
  const push = http.createServer((req, res) => (req.resume(), got.push++, res.writeHead(201), res.end()));
  await new Promise((ok) => push.listen(0, '127.0.0.1', ok));
  closers.push(() => new Promise((ok) => (push.close(ok), push.closeAllConnections())));
  const { setNtfySettings } = await import('../src/notify/ntfy.js');
  const ntfy = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => (got.other.push(b), res.end('{}')));
  });
  await new Promise((ok) => ntfy.listen(0, '127.0.0.1', ok));
  closers.push(() => new Promise((ok) => (ntfy.close(ok), ntfy.closeAllConnections())));
  setNtfySettings({ enabled: true, server: `http://127.0.0.1:${ntfy.address().port}`, topic: 'abcdefghijkl' });
  const inboxEvents = createInboxEvents();
  const badges = [];
  const here = item(1);
  const ch = createChannels({ inboxEvents, opts: { getItem: () => here, deps: {} }, badge: () => (badges.push(5), 5) });
  closers.push(() => ch.telegram.stop());
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  assert.ok(ch.webpush.subscribe({ endpoint: `http://127.0.0.1:${push.address().port}/d`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(crypto.randomBytes(16)) } }, { base: 'https://mac.ts.net/' }).ok);
  inboxEvents.observe([]);
  const far = { id: 'cmp_1:x', title: 'Studio: Claude in shop is waiting for you', body: 'b', href: '#at/cmp_1/open/%7B%7D', computer: { id: 'cmp_1', name: 'Studio' } };
  inboxEvents.push(far);
  await until(() => got.push === 1, 'pushed');
  inboxEvents.observe([here]);
  await until(() => got.push === 2 && got.other.length === 1, 'our own on both');
  assert.ok(!got.other.join().includes('Studio'));
  assert.deepEqual(badges, [5, 5]);
  const msg = JSON.parse(pushPayload(far, { base: 'https://mac.ts.net/', badge: 5 }));
  assert.equal(msg.notification.navigate, 'https://mac.ts.net/#at/cmp_1/open/%7B%7D');
  assert.equal(msg.zb.href, far.href);
  setNtfySettings({ enabled: false });
});
