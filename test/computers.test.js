// 260 e1: several computers in one app – pairing with another domek serve, its state, extending and ending the access.
// The main computer is a serve in this process, the other one a serve in a process of its own (another CCS_HOME).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-computers-')));
const env = { CCS_CLAUDE_BIN: '/usr/bin/false', CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1', CCS_NO_PTY: '1', CCS_TAILSCALE_BIN: 'none', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), HERMES_HOME: path.join(tmp, 'hermes') };
Object.assign(process.env, env, { CCS_HOME: path.join(tmp, 'main') });

const C = await import('../src/server/computers.js');
const auth = await import('../src/server/serve-auth.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
const { initDiag, flushDiag, exportText, logsDir } = await import('../src/server/diag.js');
initDiag({ proc: 'test' });

const keep = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  clearInterval(keep);
  for (const f of closers.reverse()) await f();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {} // an agent's version check started by a serve may still write there
});

let peerN = 0;
async function peer({ home = path.join(tmp, `peer${++peerN}`), port = 0 } = {}) {
  const p = fork(path.join(import.meta.dirname, '_peer-serve.js'), { env: { ...process.env, CCS_HOME: home, PEER_PORT: String(port) }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const waits = new Map();
  let n = 0;
  const ready = await new Promise((ok, no) => {
    p.once('exit', () => no(new Error('peer did not start')));
    p.on('message', (m) => (m.ready ? ok(m.ready) : (waits.get(m.n)?.(m.r), waits.delete(m.n))));
  });
  const stop = () => (p.exitCode != null || p.signalCode ? null : new Promise((ok) => (p.once('exit', ok), p.kill('SIGKILL'))));
  closers.push(stop);
  const op = (name, arg) => new Promise((ok) => (waits.set(++n, ok), p.send({ n, op: name, arg })));
  return { home, port: ready, url: `http://127.0.0.1:${ready}/`, op, stop, link: async (base = `http://127.0.0.1:${ready}/`) => `${base}?pair=${await op('pair')}` };
}
/** A small HTTP server of the test. */
async function httpServer(fn) {
  const s = http.createServer(fn);
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  closers.push(() => new Promise((ok) => (s.close(ok), s.closeAllConnections())));
  return { url: `http://127.0.0.1:${s.address().port}/`, port: s.address().port };
}
/** A proxy to a peer: before(req, res) → true when it answered itself. */
const proxy = (target, before, extra = {}) =>
  httpServer((req, res) => {
    if (before?.(req, res)) return;
    req.pipe(http.request({ host: '127.0.0.1', port: target.port, method: req.method, path: req.url, headers: { ...req.headers, ...extra } }, (r) => (res.writeHead(r.statusCode, r.headers), r.pipe(res))).on('error', () => (res.writeHead(502), res.end())));
  });
const store = () => JSON.parse(fs.readFileSync(C.computersFile(), 'utf8'));
const setStore = (fn) => {
  const s = store();
  fn(s.computers);
  fs.writeFileSync(C.computersFile(), JSON.stringify(s));
};
const DAY = 24 * 3600_000;

const TOKEN = 'main-master-token-0123456789';
let main = null;
async function api(name, args = [], headers = { Authorization: `Bearer ${TOKEN}` }) {
  main ||= await (async () => {
    const s = await startServer({ hub: new Hub({ mode: 'serve' }), port: 0, token: TOKEN, localSocket: false });
    closers.push(() => s.close());
    return s;
  })();
  const r = await fetch(`http://127.0.0.1:${main.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
  const text = await r.text();
  return { status: r.status, text, result: JSON.parse(text).result };
}

test('addresses: https anywhere, plain http only to this machine and Tailscale 100.64.0.0/10', () => {
  const p = (l) => C.parsePairLink(l);
  const code = 'zbp_abcdefghijklmnopqrstuvwxyz';
  for (const ok of ['https://box.tail1.ts.net/', 'https://example.com:8443/domek/', 'http://127.0.0.1:7000/', 'http://localhost:7000/', 'http://[::1]:7000/', 'http://100.64.0.1:7788/', 'http://100.127.255.254:7788/']) assert.deepEqual(p(`${ok}?pair=${code}`), { url: ok, code });
  assert.equal(p(`  Tailscale: https://box.ts.net/?install=1&pair=${code}\n`).url, 'https://box.ts.net/');
  for (const bad of ['http://192.168.1.5:7788/', 'http://100.63.255.255/', 'http://100.128.0.1/', 'http://box.ts.net/', 'http://127.0.0.1.evil.example/', 'http://100.64.0.1.evil.example/', 'http://x.localhost/', 'https://user:pw@localhost/']) {
    const r = p(`${bad}?pair=${code}`);
    assert.ok(r.error && !r.url, bad);
    assert.ok(!r.error.includes(code));
  }
  for (const none of ['', 'hello', 'https://box.ts.net/', 'https://box.ts.net/?token=abcdefghijklmnopqrstuvwxyz', 'ftp://box/?pair=x']) assert.ok(p(none).error, none);
});

test('pairing: the link of `serve pair` → on the list, online; the secret stays in the 0600 file and in no answer or log', async () => {
  const b = await peer();
  const link = await b.link();
  const r = (await api('computerAdd', [link])).result;
  assert.equal(r.ok, true, r.error);
  assert.ok(r.computer.name && r.computer.url === b.url);
  assert.equal(fs.statSync(C.computersFile()).mode & 0o777, 0o600);
  const { secret, id } = store().computers[0];
  assert.match(secret, /^zbs_/);
  const [dev] = await b.op('sessions');
  assert.ok(dev.remote && dev.ua.startsWith('domek.sh-computer/'));
  // online, the same version
  const st = (await api('computerStatus', [id])).result;
  assert.deepEqual([st.state, st.versions, st.detail], ['online', 'same', null]);
  // a used link, the same computer again, this very computer
  const used = await C.addComputer(link);
  assert.match(used.error, /already on the list/);
  const again = await C.addComputer(await b.link());
  assert.match(again.error, /already on the list as/);
  const own = await C.addComputer(`${b.url}?pair=${auth.createPairCode().code}`);
  assert.match(own.error, /this very computer/);
  // the same computer at another address: refused, and the session made on the way is ended there
  const other = await proxy(b);
  const dup = await C.addComputer(await b.link(other.url));
  assert.match(dup.error, /already on the list as/);
  assert.equal((await b.op('sessions')).length, 1);
  // nothing secret in what the page can get, nor in the logs
  C.renameComputer(id, 'Studio');
  const answers = [(await api('computers')).text, (await api('computerStatus', [id])).text, (await api('computerRename', [id, 'Studio\u202e\nMac'])).text, (await api('computerAdd', [link])).text, (await api('diagStatus')).text, (await api('bugReport', [{}])).text, (await api('snapshot')).text, JSON.stringify(C.listComputers())];
  for (const a of answers) assert.ok(!/zbs_|zbp_/.test(a) && !a.includes('"secret"'), a.slice(0, 300));
  assert.equal(C.listComputers().computers[0].name, 'Studio Mac');
  flushDiag();
  const logs = fs.existsSync(logsDir()) ? fs.readdirSync(logsDir()).map((f) => fs.readFileSync(path.join(logsDir(), f), 'utf8')).join('\n') : '';
  assert.ok(!logs.includes(secret) && !/zb[sp]_/.test(logs + JSON.stringify(await exportText())));
  // removed: gone here, and signed out there – a phone paired with it stays
  await b.op('phone');
  const rem = (await api('computerRemove', [id])).result;
  assert.deepEqual(rem, { ok: true, signedOut: true });
  assert.ok(!fs.readFileSync(C.computersFile(), 'utf8').includes(secret));
  const left = await b.op('sessions');
  assert.deepEqual(left.map((s) => s.ua), ['iPhone Safari']);
  // now the used link says so
  assert.match((await C.addComputer(link)).error, /already used or has expired/);
  await b.stop();
});

test('from a phone: the list is read-only, and a phone cannot extend its own access', async () => {
  const b = await peer();
  const { computer } = await C.addComputer(await b.link(), 'Box');
  const phone = auth.createSession({ ua: 'iPhone', remote: true });
  const h = { Authorization: `Bearer ${phone.token}` };
  assert.equal((await api('computers', [], h)).result.computers[0].name, 'Box');
  assert.equal((await api('computerStatus', [computer.id], h)).result.state, 'online');
  for (const [m, a] of [['computerAdd', ['x']], ['computerRename', [computer.id, 'x']], ['computerRemove', [computer.id]]]) assert.equal((await api(m, a, h)).status, 403, m);
  // /auth/session: by cookie or with the master token – no; a phone's own secret may look, not extend
  const url = `http://127.0.0.1:${main.port}/auth/session`;
  assert.equal((await fetch(url, { method: 'POST', headers: { Cookie: `ccs_token_${main.port}=${phone.token}` } })).status, 401);
  assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: h })).status, 403);
  assert.equal((await fetch(url, { headers: { ...h, Origin: 'https://evil.example' } })).status, 403);
  assert.equal(auth.listSessions().find((s) => s.id === phone.id).expiresAt, phone.expiresAt);
  // what a computer allows only locally stays closed to the main one
  const secret = store().computers[0].secret;
  const dev = await fetch(`${b.url}api/serveDevices`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: '[]' });
  assert.equal(dev.status, 403);
  await C.removeComputer(computer.id);
  await b.stop();
});

test('extending: about once a day the same session gets 30 more days; a revoked, rotated or expired one never comes back', async () => {
  const b = await peer();
  const { computer } = await C.addComputer(await b.link(), 'Box');
  const days = async () => (Date.parse((await b.op('sessions'))[0].expiresAt) - Date.now()) / DAY;
  const old = () => setStore((l) => (l[0].renewedAt = new Date(Date.now() - 2 * DAY).toISOString()));
  await b.op('expire', 3 * DAY);
  assert.equal((await C.computerStatus(computer.id)).state, 'online');
  assert.ok((await days()) < 4, 'extended a moment ago – not again');
  assert.match((await C.computerStatus(computer.id)).detail, /could not be extended and ends on \d{4}-/);
  old();
  await C.renewDue(); // no Settings open
  assert.ok((await days()) > 29);
  assert.ok(Date.parse(C.listComputers().computers[0].expiresAt) - Date.now() > 29 * DAY);
  // signed out there: seen at once, and nothing brings it back
  const [s] = await b.op('sessions');
  await b.op('revoke', s.id);
  old();
  const st = await C.computerStatus(computer.id);
  assert.equal(st.state, 'revoked');
  assert.match(st.detail, /Box/);
  assert.equal((await b.op('sessions')).length, 0);
  // a new link brings the same entry back – the same id and name
  const re = await C.addComputer(await b.link());
  assert.deepEqual([re.ok, re.repaired, re.computer.id, re.computer.name], [true, true, computer.id, 'Box']);
  assert.equal(await b.op('rotate'), 1);
  old();
  assert.equal((await C.computerStatus(computer.id)).state, 'revoked');
  await C.addComputer(await b.link());
  await b.op('expire', -1000);
  old();
  assert.equal((await C.computerStatus(computer.id)).state, 'revoked');
  assert.equal((await b.op('sessions')).length, 0);
  await C.removeComputer(computer.id);
  await b.stop();
});

test('through https (tailscale serve) the cookie is __Host-…; an older domek.sh: works, says it must be updated', async () => {
  const b = await peer();
  let cookie = '';
  const tls = await proxy(b, null, { 'x-forwarded-proto': 'https' });
  const spy = await proxy(tls, (req, res) => {
    const wh = res.writeHead.bind(res);
    res.writeHead = (c, h) => ((cookie ||= String(h?.['set-cookie'] || '')), wh(c, h));
    return false;
  });
  const r = await C.addComputer(await b.link(spy.url));
  assert.equal(r.ok, true, r.error);
  assert.match(cookie, /^__Host-ccs_token/);
  await C.removeComputer(r.computer.id);

  const older = await proxy(b, (req, res) => {
    if (req.url !== '/auth/session') return false;
    res.writeHead(req.method === 'GET' ? 404 : 405);
    res.end('not found');
    return true;
  });
  const o = await C.addComputer(await b.link(older.url), 'Old');
  assert.equal(o.ok, true, o.error);
  setStore((l) => (l[0].renewedAt = new Date(Date.now() - 2 * DAY).toISOString()));
  const st = await C.computerStatus(o.computer.id);
  assert.deepEqual([st.state, st.versions], ['online', 'unsupported']);
  assert.match(st.detail, /older domek\.sh.*Update it before \d{4}-\d\d-\d\d/);
  const rem = await C.removeComputer(o.computer.id);
  assert.equal(rem.signedOut, false);
  assert.match(rem.note, /serve revoke/);
  await b.stop();
});

test('offline: said in time, a silent computer does not hold up the others; removed here with a note', async () => {
  const [b, c] = await Promise.all([peer(), peer()]);
  const one = (await C.addComputer(await b.link(), 'One')).computer;
  const two = (await C.addComputer(await c.link(), 'Two')).computer;
  const silent = net.createServer((s) => s.on('error', () => {}).resume()); // resume: notices when the client gives up
  await new Promise((ok) => silent.listen(0, '127.0.0.1', ok));
  closers.push(() => new Promise((ok) => silent.close(ok)));
  setStore((l) => l.push({ ...l[0], id: 'cmp_silent', name: 'Silent', url: `http://127.0.0.1:${silent.address().port}/` }));
  await b.stop();
  const t0 = Date.now();
  const slow = C.computerStatus('cmp_silent');
  const [s1, s2] = await Promise.all([C.computerStatus(one.id), C.computerStatus(two.id)]);
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual([s1.state, s2.state], ['offline', 'online']);
  assert.match(s1.detail, /One.*offline/);
  assert.equal((await slow).state, 'offline');
  assert.ok(Date.now() - t0 < C.STATUS_TIMEOUT_MS + 1500);
  const rem = await C.removeComputer(one.id);
  assert.equal(rem.ok, true);
  assert.equal(rem.signedOut, false);
  assert.match(rem.note, /still lists this computer/);
  assert.deepEqual(C.listComputers().computers.map((x) => x.name), ['Two', 'Silent']);
  await C.removeComputer(two.id);
  setStore((l) => l.splice(0));
  await c.stop();
});

test('redirects are not followed: neither the code nor the secret reaches another address', async () => {
  const seen = [];
  const evil = await httpServer((req, res) => (seen.push(req.url), res.end('{}')));
  const b = await peer();
  let on = true;
  const redir = await proxy(b, (req, res) => {
    if (!on) return false;
    res.writeHead(307, { Location: `${evil.url}x` });
    res.end();
    return true;
  });
  const link = await b.link(redir.url);
  const r = await C.addComputer(link);
  assert.match(r.error, /redirects somewhere else/);
  assert.ok(!r.error.includes('zbp_'));
  on = false;
  const { computer } = await C.addComputer(link); // the code was not used up
  on = true;
  const st = await C.computerStatus(computer.id);
  assert.equal(st.state, 'offline');
  assert.match(st.detail, /redirects/);
  await assert.rejects(C.requestComputer(computer.id, { method: 'POST', path: '/api/snapshot', body: '[]' }), { code: 'REDIRECT' });
  assert.deepEqual(seen, []);
  on = false;
  // e2's request: our own Authorization, never the caller's; "//host" stays a path of that computer
  const res = await C.requestComputer(computer.id, { method: 'POST', path: '/api/snapshot', headers: { 'Content-Type': 'application/json', authorization: 'Bearer x', Cookie: 'a=b', Origin: 'https://evil.example' }, body: '[]' });
  assert.equal(res.statusCode, 200);
  res.resume();
  const odd = await C.requestComputer(computer.id, { path: `//127.0.0.1:${evil.port}/` });
  odd.resume();
  assert.deepEqual(seen, []);
  assert.match(C.computerTarget(computer.id).headers.Authorization, /^Bearer zbs_/);
  // an address changed by hand to plain http elsewhere: nothing is sent
  setStore((l) => (l[0].url = 'http://192.168.1.9/'));
  assert.equal(C.computerTarget(computer.id), null);
  assert.match((await C.computerStatus(computer.id)).detail, /not safe/);
  setStore((l) => l.splice(0));
  await b.stop();
});

test('a broken computers.json is an error, never overwritten; the paired side still answers', async () => {
  const keepText = fs.readFileSync(C.computersFile(), 'utf8');
  fs.writeFileSync(C.computersFile(), '{ broken');
  assert.equal(C.listComputers().ok, false);
  assert.equal((await C.addComputer('https://127.0.0.1:1/?pair=zbp_abcdefghijklmnopqrstuvwxyz')).ok, false);
  assert.equal(fs.readFileSync(C.computersFile(), 'utf8'), '{ broken');
  const s = auth.createSession({ ua: `${auth.COMPUTER_UA}1`, remote: true });
  await api('computers');
  assert.equal((await fetch(`http://127.0.0.1:${main.port}/auth/session`, { headers: { Authorization: `Bearer ${s.token}` } })).status, 200);
  fs.writeFileSync(C.computersFile(), keepText);
});

test('the limit of paired devices drops the oldest phone, not a main computer', () => {
  auth.revokeSession('all');
  const hub = auth.createSession({ ua: `${auth.COMPUTER_UA}0.6.0 (Mac)`, remote: true });
  const first = auth.createSession({ ua: 'phone 0', remote: true });
  for (let i = 1; i < 32; i++) auth.createSession({ ua: `phone ${i}`, remote: true });
  const ids = auth.listSessions().map((s) => s.id);
  assert.equal(ids.length, 30);
  assert.ok(ids.includes(hub.id) && !ids.includes(first.id));
});
