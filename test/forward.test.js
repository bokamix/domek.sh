// 260 e2: work on another computer through the main one (src/server/forward.js). The main computer is a serve in this
// process, the other one a serve in a process of its own (another CCS_HOME) with the SAME project folder in both; the
// malicious and the older one are small HTTP servers. Fake `claude` only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { WebSocket, WebSocketServer } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-forward-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
if (process.argv.includes('--json-schema')) { process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); }
else {
  process.stdout.write('agent ready on ' + process.env.WHERE + '\\r\\n');
  process.stdin.on('data', (d) => process.stdout.write('got:' + String(d).trim() + '\\r\\n'));
  setTimeout(() => process.exit(0), 60000);
}
`,
);
fs.chmodSync(fake, 0o755);
const env = { CCS_CLAUDE_BIN: fake, CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1', CCS_TAILSCALE_BIN: 'none', SHELL: '/bin/sh', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), HERMES_HOME: path.join(tmp, 'hermes'), CCS_SKILLS_DIR: path.join(tmp, 'skills') };
Object.assign(process.env, env, { CCS_HOME: path.join(tmp, 'main'), WHERE: 'main' });
delete process.env.CCS_NO_PTY;

const C = await import('../src/server/computers.js');
const F = await import('../src/server/forward.js');
const auth = await import('../src/server/serve-auth.js');
const { loadPty } = await import('../src/sessions/terminal.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
const { registerProject } = await import('../src/core/registry.js');
const { saveConfig } = await import('../src/core/config.js');

const keep = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  clearInterval(keep);
  for (const f of closers.reverse()) await f();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
});

const project = path.join(tmp, 'app'); // the same path on both
process.env.DOMEK_TRASH_CMD = path.join(tmp, 'to-trash.sh'); // never the user's Trash
fs.writeFileSync(process.env.DOMEK_TRASH_CMD, `#!/bin/sh\nexec mv -- "$1" ${JSON.stringify(path.join(tmp, 'trash'))}/\n`, { mode: 0o755 });
fs.mkdirSync(project);
fs.writeFileSync(path.join(project, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 7));
fs.writeFileSync(path.join(project, 'żółw.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
fs.writeFileSync(path.join(project, 'page.html'), '<script>alert(1)</script>');
saveConfig(project, { schedules: [] });
registerProject(project, { approve: true });

async function peer(extra = {}) {
  const p = fork(path.join(import.meta.dirname, '_peer-serve.js'), { env: { ...process.env, WHERE: 'studio', CCS_HOME: path.join(tmp, 'studio'), PEER_PROJECT: project, ...extra }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const waits = new Map();
  let n = 0;
  const port = await new Promise((ok, no) => {
    p.once('exit', () => no(new Error('peer did not start')));
    p.on('message', (m) => (m.ready ? ok(m.ready) : (waits.get(m.n)?.(m.r), waits.delete(m.n))));
  });
  const stop = () => (p.exitCode != null || p.signalCode ? null : new Promise((ok) => (p.once('exit', ok), p.kill('SIGKILL'))));
  closers.push(stop);
  const op = (name, arg) => new Promise((ok) => (waits.set(++n, ok), p.send({ n, op: name, arg })));
  return { port, op, stop, link: async () => `http://127.0.0.1:${port}/?pair=${await op('pair')}` };
}
/** A hand-made "computer": pairs like domek.sh, the rest is fn(req, res). */
async function made(fn, ws = null, wsOpts = {}) {
  const s = http.createServer((req, res) => {
    if (req.url === '/auth/login') return void (res.setHeader('Set-Cookie', 'ccs_token_1=zbs_abcdefghijklmnopqrstuvwxyz012345; Path=/'), res.end('{}'));
    if (req.url === '/auth/session') return void res.end(JSON.stringify({ app: 'domek.sh', version: '0.5.0', machineId: `mac_${s.address().port}`, name: 'x', renews: false }));
    fn(req, res);
  });
  if (ws) s.on('upgrade', (req, sock, head) => new WebSocketServer({ noServer: true, ...wsOpts }).handleUpgrade(req, sock, head, ws));
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  closers.push(() => new Promise((ok) => (s.close(ok), s.closeAllConnections())));
  const r = await C.addComputer(`http://127.0.0.1:${s.address().port}/?pair=zbp_abcdefghijklmnopqrstuvwx`, `made ${s.address().port}`);
  assert.ok(r.ok, r.error);
  return r.computer.id;
}

const TOKEN = 'main-master-token-0123456789';
const hub = new Hub({ mode: 'serve' }).start();
const srv = await startServer({ hub, port: 0, token: TOKEN, tokenFromConfig: false, localSocket: false, accessCheckMs: 100 });
closers.push(() => srv.close());
const base = `http://127.0.0.1:${srv.port}`;
const phone = () => auth.createSession({ ua: 'iPhone Safari', remote: true });
const H = (t) => ({ Authorization: `Bearer ${t}` });
/** An API call as the page makes it: at = a computer id | null (the main one). */
async function api(at, name, args = [], { token = TOKEN, headers = {} } = {}) {
  const r = await fetch(`${base}${at ? `/at/${at}` : ''}/api/${name}`, { method: 'POST', headers: { ...H(token), 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
  return { status: r.status, headers: r.headers, json: await r.json().catch(() => null) };
}
/** A page's WebSocket: hub = frames from the main computer (binary), msgs = the other computer's. */
function socket(at, token = TOKEN) {
  const w = new WebSocket(`ws://127.0.0.1:${srv.port}${at ? `/at/${at}` : ''}/ws`, { headers: H(token) });
  const s = { w, msgs: [], main: [], closed: null, n: 0 };
  w.on('message', (d, bin) => (bin ? s.main : s.msgs).push(JSON.parse(String(d))));
  w.on('error', () => {});
  s.end = new Promise((ok) => w.on('close', (code, why) => ok((s.closed = { code, why: String(why) }))));
  s.open = new Promise((ok, no) => (w.on('open', ok), w.on('unexpected-response', (_q, r) => no(new Error(`HTTP ${r.statusCode}`)))));
  s.open.catch(() => {});
  s.ask = async (t, args, extra = {}) => {
    const req = ++s.n;
    w.send(JSON.stringify({ t, req, args, ...extra }));
    return (await until(() => s.msgs.find((m) => m.t === 'reply' && m.req === req))).result;
  };
  s.text = () => s.msgs.filter((m) => m.t === 'pty:data').map((m) => m.args[1]).join('');
  return s;
}
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${fn}`);
    await new Promise((ok) => setTimeout(ok, 25));
  }
}

const studio = await peer();
const added = await C.addComputer(await studio.link(), 'Studio');
assert.ok(added.ok, added.error);
const ID = added.computer.id;

test('the routes: a fixed list, one hop, no sign-in and no list of computers', () => {
  for (const ok of ['/api/snapshot', '/api/runNow', '/files/raw', '/files/linked', '/output/r1/out.txt', '/upload/answer', '/files/upload', '/files/task', '/dictation/transcribe']) assert.ok(F.routeOf(ok), ok);
  for (const no of ['/', '/index.html', '/app.js', '/sw.js', '/auth/login', '/auth/session', '/ntfy/act/x', '/api/computers', '/api/computerAdd', '/api/pairingInfo', '/api/serveRotateToken', '/api/webpushSubscribe', '/api/restartApp', '/api/nope', `/at/${ID}/api/snapshot`, '/output/a/b/c', '/api/snapshot/x', '/ws']) assert.equal(F.routeOf(no), null, no);
});

test('API: the same project path on both computers, each answers for itself; also from a phone paired only with the main one', async () => {
  const p = phone();
  for (const token of [TOKEN, p.token]) {
    const far = await api(ID, 'initial', [], { token });
    assert.equal(far.status, 200);
    assert.equal(far.json.result.web.localRequest, false); // for Studio we are a remote device
    assert.match(far.json.result.web.host, new RegExp(`:${studio.port}$`));
  }
  const r = await api(ID, 'saveTask', [project, null, { name: 'Only on Studio', prompt: 'x', schedule: 'every day at 9' }]);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok((await api(ID, 'snapshot')).json.result.projects.some((x) => x.dir === project));
  assert.ok((await api(null, 'snapshot')).json.result.projects.some((x) => x.dir === project));
  assert.equal((await studio.op('sessions')).length, 1); // the phone is not known there, only the main computer
});

test('who may: token and Origin on the main computer first; local-only methods stay closed over there', async () => {
  assert.equal((await api(ID, 'snapshot', [], { token: 'wrong-token-000000000' })).status, 401);
  assert.equal((await api(ID, 'snapshot', [], { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${base}/at/${ID}/files/raw?dir=x&path=y`)).status, 401);
  assert.equal((await fetch(`${base}/at/${ID}/api/snapshot`, { headers: H(TOKEN) })).status, 405);
  assert.equal((await api(ID, 'computers')).status, 404);
  assert.equal((await fetch(`${base}/at/${ID}/`, { headers: H(TOKEN) })).status, 404); // never its page
  assert.equal((await fetch(`${base}/at/${ID}/auth/session`, { headers: H(TOKEN) })).status, 404);
  const local = await api(ID, 'revealFile', [project, 'page.html']);
  assert.equal(local.status, 403);
  await assert.rejects(socket(ID, 'wrong-token-000000000').open, /401/);
  assert.equal((await api('cmp_000000', 'snapshot')).json.computer.state, 'unknown');
});

test('files: streamed whole, both ways; HTML from there is a download', async () => {
  const q = (p, more = '') => `${base}/at/${ID}/files/raw?${new URLSearchParams({ dir: project, path: p })}${more}`;
  const big = await fetch(q('big.bin'), { headers: H(TOKEN) });
  assert.equal(big.headers.get('content-length'), String(3 * 1024 * 1024));
  assert.equal((await big.arrayBuffer()).byteLength, 3 * 1024 * 1024);
  const png = await fetch(q('żółw.png'), { headers: H(TOKEN) });
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.match(png.headers.get('content-disposition'), /^inline; .*UTF-8''%C5%BC%C3%B3%C5%82w\.png/);
  const html = await fetch(q('page.html'), { headers: H(TOKEN) });
  assert.equal(html.headers.get('content-type'), 'application/octet-stream');
  assert.match(html.headers.get('content-disposition'), /^attachment/);

  const task = (await api(ID, 'project', [project])).json.result.schedules.find((s) => s.name === 'Only on Studio');
  const up = (body, headers = {}) => fetch(`${base}/at/${ID}/files/task?${new URLSearchParams({ dir: project, task: task.id, name: 'a.bin' })}`, { method: 'POST', headers: { ...H(TOKEN), 'Content-Type': 'application/octet-stream', ...headers }, body, duplex: 'half' });
  const sent = await up(Buffer.alloc(5 * 1024 * 1024, 1));
  assert.equal(sent.status, 200, await sent.clone().text());
  assert.equal((await api(ID, 'taskFiles', [project, task.id])).json.result.uploaded[0].size, 5 * 1024 * 1024);
  assert.equal((await up(Buffer.alloc(26 * 1024 * 1024))).status, 413); // said by its length
  let n = 0;
  const endless = new ReadableStream({ pull: (c) => (n++ < 27 ? c.enqueue(new Uint8Array(1024 * 1024)) : c.close()) });
  const over = await up(endless).then((r) => r.status, () => 'cut'); // and without one, by counting
  assert.ok(over === 413 || over === 'cut', String(over));
});

test('the editor’s save goes to the computer the file came from, also a text that is over 1 MB as JSON; elsewhere it is refused', async () => {
  const notes = path.join(project, 'notes.txt');
  const heavy = '\u001b"\n'.repeat(170_000); // 510 KB on the disk, 1 MB+ as JSON
  fs.writeFileSync(notes, heavy);
  assert.ok(JSON.stringify([heavy]).length > 1024 * 1024);
  const p = phone();
  for (const at of [ID, null]) {
    const r = (await api(at, 'readFile', [project, 'notes.txt'], { token: p.token })).json.result;
    assert.equal(r.editable, true);
    const w = await api(at, 'writeFile', [project, 'notes.txt', `${at || 'main'}\n${heavy}`, { base: r.version }], { token: p.token });
    assert.equal(w.json.result?.ok, true, JSON.stringify(w.json));
    assert.ok(fs.readFileSync(notes, 'utf8').startsWith(at || 'main'));
    const old = await api(at, 'writeFile', [project, 'notes.txt', 'mine', { base: r.version }]);
    assert.equal(old.json.result.conflict, true);
    fs.writeFileSync(notes, heavy);
  }
  const huge = await api(ID, 'writeFile', [project, 'notes.txt', 'x'.repeat(4 * 1024 * 1024), { base: 'v' }]);
  assert.equal(huge.status, 413);
  assert.match(huge.json.error, /too large/);
  assert.equal(fs.readFileSync(notes, 'utf8'), heavy);
  // other calls keep their limit
  assert.equal((await api(ID, 'readFile', [project, 'x'.repeat(1024 * 1024)])).status, 413);
  // a folder that only the main computer has: the other one refuses it, and nothing is written here either
  const only = path.join(tmp, 'only-main');
  fs.mkdirSync(only);
  fs.writeFileSync(path.join(only, 'a.txt'), 'keep\n');
  saveConfig(only, { schedules: [] });
  registerProject(only, { approve: true });
  const base = (await until(async () => (await api(null, 'readFile', [only, 'a.txt'])).json.result?.version));
  const no = await api(ID, 'writeFile', [only, 'a.txt', 'wrong computer\n', { base }]);
  assert.notEqual(no.json.result?.ok, true);
  assert.equal(fs.readFileSync(path.join(only, 'a.txt'), 'utf8'), 'keep\n');
  // outside the project: refused on both
  for (const at of [ID, null]) for (const rel of ['../only-main/a.txt', path.join(only, 'a.txt'), '.git/config', 'missing.txt']) assert.equal((await api(at, 'writeFile', [project, rel, 'x', { base }])).json.result.ok, false, rel);
});

test('261: new, move, delete and upload go to the chosen computer and stay in its projects; a phone may too', async () => {
  const bin = path.join(tmp, 'trash');
  fs.mkdirSync(bin);
  const p = phone();
  const only = path.join(tmp, 'only-main'); // the main computer's project alone (above)
  const send = (at, dir, folder, name, body, more = {}, headers = {}) =>
    fetch(`${base}${at ? `/at/${at}` : ''}/files/project?${new URLSearchParams({ dir, folder, name, ...more })}`, { method: 'POST', headers: { ...H(p.token), 'Content-Type': 'application/octet-stream', ...headers }, body });
  for (const at of [ID, null]) {
    const call = async (name, ...args) => (await api(at, name, args, { token: p.token })).json.result;
    assert.equal((await call('listDir', project, '')).manage, true);
    assert.equal((await call('newFolder', project, 'tidy')).ok, true);
    // 261 e3: the search and a folder's place are the chosen computer's
    assert.deepEqual((await call('searchFiles', project, 'TIDY')).items, [{ path: 'tidy', name: 'tidy', dir: true }]);
    const place = async (p) => (await call('linkedFile', { kind: 'chat', dir: project, id: 'none' }, p, { head: true })).at;
    assert.deepEqual(await place(`${project}/tidy/`), { dir: project, rel: 'tidy' });
    assert.equal(await place(only), undefined);
    assert.equal((await call('newFile', project, 'tidy/a.txt', '\u001b"\n'.repeat(170_000))).ok, true); // over 1 MB as JSON
    assert.equal((await call('newFile', project, 'tidy/a.txt')).taken, true);
    assert.deepEqual(await call('moveEntry', project, 'tidy/a.txt', 'tidy/b.txt'), { ok: true, path: 'tidy/b.txt', dir: false });
    const sent = await send(at, project, 'tidy', 'żółw 1.bin', Buffer.alloc(3 * 1024 * 1024, 5));
    assert.deepEqual((await sent.json()).result, { ok: true, files: [{ name: 'żółw 1.bin', path: 'tidy/żółw 1.bin', size: 3 * 1024 * 1024 }] });
    assert.equal((await (await send(at, project, 'tidy', 'b.txt', 'x')).json()).result.taken, true);
    assert.equal((await (await send(at, project, 'tidy', 'b.txt', 'x', { both: '1' })).json()).result.files[0].name, 'b (2).txt');
    assert.equal((await send(at, project, 'tidy', 'big', Buffer.alloc(26 * 1024 * 1024))).status, 413);
    assert.equal((await (await send(at, project, '../only-main', 'x', 'x')).json()).result.ok, false);
    const info = await call('entryInfo', project, 'tidy');
    assert.equal(info.count, 3);
    assert.equal(info.trash, true);
    assert.deepEqual(await call('deleteEntry', project, 'tidy', { id: info.id }), { ok: true, permanent: false });
    assert.equal(fs.existsSync(path.join(project, 'tidy')), false);
    assert.ok(fs.existsSync(path.join(bin, 'tidy', 'b.txt')));
    fs.rmSync(path.join(bin, 'tidy'), { recursive: true });
    for (const [name, ...args] of [['newFile', '../only-main/x'], ['newFolder', '.git/x'], ['moveEntry', 'notes.txt', '../only-main/n'], ['entryInfo', ''], ['deleteEntry', '../only-main/a.txt', { permanent: true }]]) assert.equal((await call(name, project, ...args)).ok, false, name);
  }
  // a project that only the main computer has: the other one refuses, and the main one does not do it instead
  for (const [name, ...args] of [['newFile', 'x'], ['newFolder', 'x'], ['moveEntry', 'a.txt', 'x'], ['entryInfo', 'a.txt'], ['deleteEntry', 'a.txt', { permanent: true }], ['searchFiles', 'a']]) assert.notEqual((await api(ID, name, [only, ...args])).json.result?.ok, true, name);
  assert.equal((await send(ID, only, '', 'x', 'x')).status, 404);
  assert.equal(fs.readFileSync(path.join(only, 'a.txt'), 'utf8'), 'keep\n');
  assert.equal(fs.existsSync(path.join(only, 'x')), false);
  // not signed in · another site
  assert.equal((await send(null, project, '', 'x', 'x', {}, { Authorization: 'Bearer nope' })).status, 401);
  assert.equal((await send(null, project, '', 'x', 'x', {}, { Origin: 'https://evil.example' })).status, 403);
  assert.equal(fs.existsSync(path.join(project, 'x')), false);
});

test('a terminal over there: opened, typed into, attached again; the page hears the main computer’s own page version', { skip: loadPty() ? false : 'node-pty not available' }, async () => {
  const p = phone();
  const s = socket(ID, p.token);
  await s.open;
  await until(() => s.main.length);
  assert.equal(s.main[0].t, 'main');
  const mine = socket(null);
  await mine.open;
  assert.equal(s.main[0].args[0].shell, (await until(() => mine.msgs[0])).args[0]);
  const o = await s.ask('pty:open', [project, 'session', 'claude', { cols: 80, rows: 24 }]);
  assert.ok(o.ok, o.error);
  await until(() => ((o.buffer || '') + s.text()).includes('agent ready on studio'));
  s.w.send(JSON.stringify({ t: 'pty:write', id: o.id, d: 'hello\r' }));
  await until(() => s.text().includes('got:hello'));
  const login = await s.ask('pty:open', [project, 'agent-login', 'claude', null]);
  assert.match(login.error, /only allowed on the computer/);
  s.w.terminate();
  const again = socket(ID, p.token);
  await again.open;
  assert.match((await again.ask('pty:attach', [o.id, null, null])).buffer, /got:hello/); // it kept running
  assert.equal((await mine.ask('pty:attach', [o.id, null, null])).ok, false); // not a session of the main one
  again.w.send(JSON.stringify({ t: 'pty:kill', id: o.id }));

  // the phone is revoked on the main computer → its way to Studio is cut too
  auth.revokeSession(p.id || auth.listSessions().at(-1).id);
  assert.equal((await again.end).code, 1006);
  await assert.rejects(socket(ID, p.token).open, /401/);
  mine.w.terminate();
});

test('a malicious computer: no script on our origin, no cookies, no sign-out, no posing as the main one', async () => {
  let seen = null;
  const evil = '<script>fetch("/api/snapshot")</script>';
  const id = await made(
    (req, res) => {
      seen = req.headers;
      const type = new URL(req.url, 'http://x').searchParams.get('path') || '';
      res.writeHead(200, { 'Content-Type': type || 'text/html', 'Content-Disposition': 'inline; filename="a\\\\".html"', 'Set-Cookie': 'ccs_token=evil', 'Access-Control-Allow-Origin': '*', 'Clear-Site-Data': '"*"', Refresh: '0; url=https://evil.example', Link: '</x>; rel=preload', 'Content-Security-Policy': '', 'Service-Worker-Allowed': '/' });
      res.end(evil);
    },
    (w) => (w.send(Buffer.from('{"t":"main","args":[{"shell":"evil"}]}'), { binary: true }), w.send('{"t":"shell","args":["evil"]}')),
  );
  for (const type of ['text/html', 'TEXT/HTML; charset=utf-8', 'application/xhtml+xml', 'text/xml', 'application/xml', 'image/svg+xml', 'text/javascript', 'application/pdf', 'text/plain', 'multipart/x-mixed-replace', 'nonsense']) {
    const r = await fetch(`${base}/at/${id}/files/raw?path=${encodeURIComponent(type)}`, { headers: { ...H(TOKEN), 'X-Forwarded-For': '1.2.3.4', 'Tailscale-User-Login': 'me@example.com', Cookie: 'a=b' } });
    const t = r.headers.get('content-type');
    assert.ok(['application/octet-stream', 'text/plain; charset=utf-8', 'image/svg+xml', 'application/pdf'].includes(t), `${type} → ${t}`);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    if (t !== 'application/pdf') assert.match(r.headers.get('content-security-policy'), /^default-src 'none'.*sandbox$/);
    if (!['text/plain; charset=utf-8', 'application/pdf'].includes(t)) assert.match(r.headers.get('content-disposition'), /^attachment/);
    for (const h of ['set-cookie', 'access-control-allow-origin', 'clear-site-data', 'refresh', 'link', 'service-worker-allowed']) assert.equal(r.headers.get(h), null, h);
  }
  for (const h of ['x-forwarded-for', 'tailscale-user-login', 'cookie']) assert.equal(seen[h], undefined, h);
  assert.ok(!JSON.stringify(seen).includes(TOKEN));
  const r = await api(id, 'snapshot');
  assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const s = socket(id);
  await until(() => s.msgs.length);
  assert.equal(s.main.length, 1);
  assert.notEqual(s.main[0].args[0].shell, 'evil');
  await C.removeComputer(id);
  // removed by another process (the desktop app): seen by the periodic check
  assert.equal((await s.end).code, F.CLOSE.unknown);
});

test('an older computer: a missing method says "update", redirects and strange answers do not pass', async () => {
  const id = await made((req, res) => {
    if (req.url === '/api/snapshot') return void (res.writeHead(200), res.end('{"result":{"projects":[]}}'));
    if (req.url === '/api/overview') return void (res.writeHead(302, { Location: 'https://evil.example' }), res.end());
    res.writeHead(req.url.startsWith('/api/') ? 404 : 405);
    res.end('{"error":"unknown method"}');
  });
  assert.deepEqual((await api(id, 'snapshot')).json.result.projects, []);
  const r = await api(id, 'stats');
  assert.equal(r.status, 502);
  assert.equal(r.json.computer.state, 'old');
  assert.match(r.json.error, /Update “made/);
  assert.equal((await api(id, 'overview')).json.computer.state, 'offline');
  assert.match((await api(id, 'writeFile', ['/p', 'a', 'x', { base: 'v' }])).json.error, /Update “made/); // 261: before the editor
  for (const m of ['searchFiles', 'newFile', 'newFolder', 'moveEntry', 'entryInfo', 'deleteEntry']) assert.match((await api(id, m, [project, 'x', 'y'])).json.error, /Update “made/, m);
  const up = await fetch(`${base}/at/${id}/files/project?${new URLSearchParams({ dir: project, folder: '', name: 'x' })}`, { method: 'POST', headers: H(TOKEN), body: 'x' });
  assert.equal(up.status, 502);
  assert.match((await up.json()).error, /Update “made/);
  assert.equal(fs.existsSync(path.join(project, 'x')), false); // not done here instead
  await C.removeComputer(id);
});

test('cut in the middle: half a file is an error; a page that leaves stops the other side', async () => {
  let gone = null;
  const left = new Promise((ok) => (gone = ok));
  const id = await made((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '1000000' });
    res.write(Buffer.alloc(1000));
    if (req.url.includes('cut')) setTimeout(() => res.destroy(), 50);
    else res.on('close', gone);
  });
  await assert.rejects(fetch(`${base}/at/${id}/files/raw?path=cut`, { headers: H(TOKEN) }).then((r) => r.arrayBuffer()));
  const ctl = new AbortController();
  await fetch(`${base}/at/${id}/files/raw?path=leave`, { headers: H(TOKEN), signal: ctl.signal });
  ctl.abort();
  await left;
  await C.removeComputer(id);
});

test('access ended over there: 502 "revoked", never a 401 of ours; the main one works on. Offline in the middle: said, and quickly', async () => {
  const s = socket(ID);
  await s.open;
  await studio.op('revoke', 'all');
  assert.equal((await s.end).code, F.CLOSE.offline);
  const again = socket(ID);
  assert.equal((await again.end).code, F.CLOSE.revoked);
  const r = await api(ID, 'snapshot');
  assert.equal(r.status, 502);
  assert.equal(r.json.computer.state, 'revoked');
  assert.match(r.json.error, /“Studio” no longer lets/);
  assert.equal((await api(null, 'snapshot')).status, 200);

  const back = await C.addComputer(await studio.link());
  assert.equal(back.computer.id, ID); // the same entry again
  const s2 = socket(ID);
  await s2.open;
  await studio.stop();
  assert.equal((await s2.end).code, F.CLOSE.offline);
  const t0 = Date.now();
  const off = await api(ID, 'snapshot');
  assert.equal(off.json.computer.state, 'offline');
  assert.match(off.json.error, /“Studio” is offline/);
  assert.ok(Date.now() - t0 < 3000);
});

test('a computer that fell asleep (its socket closes nothing) is noticed; a slow page holds the other side back; a huge frame ends it', async () => {
  let there = null;
  const silent = await made((_q, res) => res.end('{}'), () => {}, { autoPong: false });
  const busy = await made((_q, res) => res.end('{}'), (w) => (there = w));
  const f = F.createForward({ sendJson() {}, headers() {}, originOk: () => true, auth: () => ({ ok: true, owner: null }), alive: () => true, hello: () => ({ shell: 'v' }), farPingMs: 100 });
  const s = http.createServer();
  s.on('upgrade', (req, sock, head) => f.upgrade(req, sock, head, F.atPath(new URL(req.url, 'http://x').pathname)));
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  closers.push(() => (f.close(), new Promise((ok) => (s.close(ok), s.closeAllConnections()))));
  const dial = (id) => new WebSocket(`ws://127.0.0.1:${s.address().port}/at/${id}/ws`);
  const code = await new Promise((ok) => dial(silent).on('close', ok));
  assert.equal(code, F.CLOSE.offline);

  const page = dial(busy);
  await new Promise((ok) => page.on('open', ok));
  await until(() => there);
  let got = 0;
  page.on('message', (d, bin) => (got += bin ? 0 : d.length));
  page.pause();
  const piece = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 40; i++) there.send(piece);
  await new Promise((ok) => setTimeout(ok, 600)); // longer than the pings: held back is not asleep
  assert.ok(there.bufferedAmount > 5 * 1024 * 1024, `all ${40 - there.bufferedAmount / 1048576} MB taken into memory`);
  assert.equal(page.readyState, 1);
  page.resume();
  await until(() => got === 40 * 1024 * 1024);
  page.send('y'.repeat(1024 * 1024 + 10));
  // cut, as on our own WebSocket: 1009 when the server's reason still gets here before the cut, else 1006
  assert.ok([1006, 1009].includes(await new Promise((ok) => page.on('close', ok))));
  await until(() => there.readyState === 3);
  await C.removeComputer(silent);
  await C.removeComputer(busy);
});

test('rotating the main computer’s token cuts what goes on to the others', async () => {
  const id = await made((_q, res) => res.end('{}'), () => {});
  const s = socket(id, phone().token);
  await s.open;
  auth.rotateServeToken();
  assert.equal((await s.end).code, 1006);
});
