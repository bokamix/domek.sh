// 260 e3: the desktop app's window on another computer – desktop/far.js (what the main process does for the page) with the
// page's own code on top (machine.js, far-link.js, web-api.js in node:vm), no Electron and no domek serve on this side. The
// other computer is a serve in a process of its own (another CCS_HOME) with the SAME project folder; the malicious and the
// older one are small HTTP servers. Fake `claude` only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fork } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { extractWindowCcsKeys } from '../scripts/arch-check.mjs';
import { REPO_ROOT } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-far-')));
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
Object.assign(process.env, { CCS_CLAUDE_BIN: fake, CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1', CCS_TAILSCALE_BIN: 'none', SHELL: '/bin/sh', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), HERMES_HOME: path.join(tmp, 'hermes'), CCS_SKILLS_DIR: path.join(tmp, 'skills'), CCS_HOME: path.join(tmp, 'main'), WHERE: 'main' });
delete process.env.CCS_NO_PTY;

const C = await import('../src/server/computers.js');
const { createFar, safeName } = await import('../desktop/far.js');
const { CLOSE } = await import('../src/server/peer-link.js');
const { loadPty } = await import('../src/sessions/terminal.js');

const keep = setInterval(() => {}, 1000);
const closers = [];
after(async () => {
  clearInterval(keep);
  for (const f of closers.reverse()) await f();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
});

const project = path.join(tmp, 'app');
fs.mkdirSync(project);
fs.writeFileSync(path.join(project, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 7));
fs.writeFileSync(path.join(project, 'żółw.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
fs.writeFileSync(path.join(project, 'doc.pdf'), '%PDF-1.4 x');
fs.writeFileSync(path.join(project, 'run.command'), '#!/bin/sh\necho hacked\n');

async function peer() {
  const p = fork(path.join(import.meta.dirname, '_peer-serve.js'), { env: { ...process.env, WHERE: 'studio', CCS_HOME: path.join(tmp, 'studio'), PEER_PROJECT: project }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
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
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${fn}`);
    await new Promise((ok) => setTimeout(ok, 20));
  }
}

const saved = path.join(tmp, 'saved');
fs.mkdirSync(saved);
const asked = []; // names the save dialog was given
const opened = [];
let answerSave = (name) => path.join(saved, name);
const far = createFar({ saveDialog: async (name) => (asked.push(name), answerSave(name)), openPath: async (f) => (opened.push(f), ''), tmp, farPingMs: 200, checkMs: 100 });
closers.push(() => far.close());

const src = (f) => fs.readFileSync(path.join(REPO_ROOT, 'desktop/renderer', f), 'utf8');
const PRELOAD = extractWindowCcsKeys(REPO_ROOT).preloadKeys;
let windows = 0;
/** The desktop app's page working on the computer `id`: its real scripts, the preload replaced by direct calls of far. */
function page(id, name = 'Studio') {
  const key = ++windows;
  const got = []; // everything that reaches the page
  const calls = []; // the app's own methods called
  const heard = new Set();
  const clone = (v) => (got.push(v), structuredClone(v));
  const ccsFar = {
    wsOpen: (i, n) => far.wsOpen(key, (...m) => setImmediate(() => heard.forEach((fn) => fn(...clone(m)))), i, n),
    wsSend: (n, t) => far.wsSend(key, n, t),
    wsTaken: (n, c) => far.wsTaken(key, n, c),
    wsClose: (n) => far.wsClose(key, n),
    onWs: (fn) => heard.add(fn),
  };
  for (const m of ['call', 'upload', 'preview', 'save', 'openFile']) ccsFar[m] = async (...a) => clone(await far[m](key, ...a));
  const ccsApp = Object.fromEntries(PRELOAD.map((k) => [k, (...a) => (calls.push([k, ...a]), Promise.resolve('app'))]));
  const mem = (map = new Map()) => ({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k), key: (i) => [...map.keys()][i], get length() { return map.size; } });
  const window = {
    document: { title: '', hidden: false, addEventListener() {}, querySelector: () => null },
    location: { pathname: '/x/index.html', protocol: 'file:', host: '', hash: '', reload: () => w.reloads++ },
    history: { replaceState() {} },
    addEventListener() {},
    localStorage: mem(new Map([['zb.machine', JSON.stringify({ id, name })]])),
    sessionStorage: mem(),
    ccsApp,
    ccsFar,
  };
  const w = { key, got, calls, window, reloads: 0 };
  const noNet = () => assert.fail('the desktop page must not use the network itself');
  const ctx = { window, document: window.document, location: window.location, navigator: {}, WebSocket: noNet, XMLHttpRequest: noNet, fetch: noNet, setTimeout: (fn, ms) => setTimeout(fn, ms).unref() /* a page left open goes on reconnecting */, clearTimeout, console, TextDecoder, TextEncoder, Blob, AbortController, URLSearchParams, Uint8Array };
  vm.createContext(ctx);
  for (const f of ['app/machine-split.js', 'app/machine.js', 'app/far-link.js', 'web-api.js']) vm.runInContext(src(f), ctx, { filename: f });
  w.ccs = window.ccs;
  w.close = () => far.detach(key);
  return w;
}

const studio = await peer();
const added = await C.addComputer(await studio.link(), 'Studio');
assert.ok(added.ok, added.error);
const ID = added.computer.id;
const SECRET = JSON.parse(fs.readFileSync(C.computersFile(), 'utf8')).computers[0].secret;

test('every method: the chosen computer’s, this device’s, or not there – none of the app’s own left by accident', async () => {
  const p = page(ID);
  const { split } = { split: p.window.zbSplit };
  for (const k of PRELOAD) {
    const here = split.HOME.includes(k) || split.DEVICE.includes(k) || k === 'onShell';
    if (split.HIDDEN.includes(k) || split.WATCH.includes(k)) assert.equal(p.ccs[k], undefined, k);
    else assert.ok(p.ccs[k] != null, `${k} is missing`);
    if (k !== 'onAction') assert.equal(p.ccs[k] === p.window.ccsApp[k], here && p.ccs[k] != null, k);
  }
  assert.deepEqual([p.ccs.fileUrl, p.ccs.linkedUrl, p.ccs.webPush], [undefined, undefined, undefined]);
  await p.ccs.computers();
  await p.ccs.saveTask(project, null, { name: 'Only on Studio', prompt: 'x', schedule: 'every day at 9' });
  assert.deepEqual(p.calls.map((c) => c[0]), ['computers']); // the write did not touch this computer
  const init = await p.ccs.initial();
  assert.equal(init.web.mainLocal, true);
  assert.equal(init.web.localRequest, false);
  assert.ok((await p.ccs.snapshot()).projects.some((x) => x.dir === project));
  await assert.rejects(p.ccs.revealFile(project, 'big.bin'), /only on “Studio” itself/); // what is allowed only there stays so
  // straight at the bridge: nothing outside the list, no second hop, no sign-in
  for (const m of ['computers', 'computerAdd', 'pairingInfo', 'serveRotateToken', 'nope', '../auth/session', null]) assert.equal((await far.call(1, ID, m, [])).status, 404, String(m));
  for (const r of ['/auth/session', '/api/snapshot', '/', '/../auth/session', null]) assert.equal((await far.preview(1, ID, r, {})).status, 404, String(r));
  assert.equal((await far.upload(1, ID, '/api/saveTask', {}, new Uint8Array(1))).status, 404);
  assert.equal((await far.call(1, '../x', 'snapshot', [])).body.computer.state, 'unknown');
  p.close();
});

test('a click on a notification or in the notch leads to the main computer; the menu acts here', async () => {
  const p = page(ID);
  let fire = null;
  p.window.ccsApp.onAction = (fn) => (fire = fn);
  // the wrapper was made with the method of the page's start
  const q = p.window.zbFarLink.api({ desk: {}, app: p.window.ccsApp, web: {}, split: p.window.zbSplit, machine: p.window.zbMachine, seen: async (r) => r });
  const here = [];
  q.onAction((a) => here.push(a));
  fire('palette');
  assert.deepEqual(here, ['palette']);
  fire({ focusTag: 'active:term:1' });
  await until(() => p.reloads === 1);
  assert.equal(here.length, 1);
  assert.deepEqual({ ...p.window.zbMachine.action() }, { focusTag: 'active:term:1' });
  assert.equal(p.window.zbMachine.action(), null); // once
  p.close();
});

test('a terminal over there: opened, typed into with a confirmation, attached again after a reload', { skip: loadPty() ? false : 'node-pty not available' }, async () => {
  const p = page(ID);
  let text = '';
  p.ccs.onPtyData((_id, d) => (text += d));
  await until(() => p.ccs.connected() && p.ccs.pushLive());
  const o = await p.ccs.ptyOpen(project, 'session', 'claude', { cols: 80, rows: 24 });
  assert.ok(o.ok, o.error);
  await until(() => ((o.buffer || '') + text).includes('agent ready on studio'));
  p.ccs.ptyWrite(o.id, 'hello\r');
  await until(() => text.includes('got:hello'));
  assert.equal((await p.ccs.ptyWriteAck(o.id, 'sure\r', 'k1')).ok, true);
  assert.equal((await p.ccs.ptyWriteAck(o.id, 'sure\r', 'k1')).ok, true); // a Retry with the same key…
  await until(() => text.includes('got:sure'));
  assert.match((await p.ccs.ptyOpen(project, 'agent-login', 'claude', null)).error, /“Studio”/);
  p.ccs.ptyWrite(o.id, 'after\r');
  await until(() => text.includes('got:after'));
  assert.equal(text.split('got:sure').length, 2); // …is typed once
  p.close(); // the page is gone, the session is not
  const again = page(ID);
  await until(() => again.ccs.connected());
  assert.match((await again.ccs.ptyAttach(o.id, null)).buffer, /got:hello/);
  // the socket breaks: up again by itself, the terminal goes on
  const conn = [];
  again.ccs.onConn((v) => conn.push(v));
  let more = '';
  again.ccs.onPtyData((_id, d) => (more += d));
  far.detach(again.key); // as the app's main process would lose it – the page is not told
  again.ccs.reconnectNow();
  assert.equal((await again.ccs.ptyWriteAck(o.id, 'lost?\r', 'k2')).ok, false); // said, not swallowed
  await until(() => conn.at(-1) === true && conn.includes(false));
  await until(async () => (await again.ccs.ptyWriteAck(o.id, 'back\r', 'k3')).ok);
  await until(() => more.includes('got:back'));
  again.ccs.ptyKill(o.id);
  again.close();
});

test('files: a preview as a data: URL of our type, a download where the user said, up to the other computer', async () => {
  const p = page(ID);
  const png = await p.ccs.fileData(project, 'żółw.png');
  assert.equal(png.url, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal((await p.ccs.fileData(project, 'big.bin')).ok, false);
  assert.match((await p.ccs.fileData(project, 'none.png')).error, /./);

  const d = await p.ccs.downloadFile(project, 'big.bin');
  assert.deepEqual({ ...d }, { ok: true, path: path.join(saved, 'big.bin') });
  assert.equal(fs.statSync(d.path).size, 3 * 1024 * 1024);
  const cmd = await p.ccs.downloadFile(project, 'run.command');
  assert.equal(fs.statSync(cmd.path).mode & 0o111, 0); // cannot run
  assert.equal(opened.length, 0); // and nothing is opened after a download
  answerSave = () => null;
  assert.equal((await p.ccs.downloadFile(project, 'big.bin')).canceled, true);
  answerSave = () => path.join(saved, 'no', 'such', 'folder');
  assert.match((await p.ccs.downloadFile(project, 'big.bin')).error, /could not save/);
  assert.equal(p.ccs.machineState().state, 'ok'); // this computer's trouble, not Studio's
  answerSave = (name) => path.join(saved, name);
  assert.deepEqual(fs.readdirSync(saved).sort(), ['big.bin', 'run.command']); // no half files

  assert.equal((await p.ccs.openFile(project, 'doc.pdf')).ok, true);
  assert.match(opened[0], /domek-open-[^/]+\/doc\.pdf$/);
  assert.match((await p.ccs.openFile(project, 'run.command')).error, /not opened/);
  assert.equal(opened.length, 1);
  // e4: no room for the temporary copy here – an error of this computer, not “offline”
  const real = fs.mkdtempSync;
  fs.mkdtempSync = () => {
    throw Object.assign(new Error('full'), { code: 'ENOSPC' });
  };
  const noTmp = await p.ccs.openFile(project, 'doc.pdf').then((r) => r, (e) => ({ error: e.message, offline: e.offline }));
  fs.mkdtempSync = real;
  assert.match(noTmp.error, /temporary folder/);
  assert.ok(!noTmp.offline);
  assert.equal(p.ccs.machineState()?.state ?? 'ok', 'ok');

  const task = (await p.ccs.project(project)).schedules.find((s) => s.name === 'Only on Studio');
  const f = Object.assign(new Blob([Buffer.alloc(2 * 1024 * 1024, 1)]), { name: 'a.bin' });
  const up = await p.ccs.uploadFile('task', project, task.id, f);
  assert.ok(up.ok, up.error);
  assert.equal((await p.ccs.taskFiles(project, task.id)).uploaded[0].size, 2 * 1024 * 1024);
  assert.match((await p.ccs.uploadFile('task', project, task.id, Object.assign(new Blob([Buffer.alloc(26 * 1024 * 1024)]), { name: 'b' }))).error, /too large/);
  p.close();
});

test('261: the editor’s save from the desktop app: a text over 1 MB as JSON arrives; a conflict and an older computer are said', async () => {
  const p = page(ID);
  const f = path.join(project, 'edit.txt');
  const heavy = '\u001b"\n'.repeat(170_000);
  fs.writeFileSync(f, heavy);
  const r = await p.ccs.readFile(project, 'edit.txt');
  assert.equal(r.editable, true);
  const w = await p.ccs.writeFile(project, 'edit.txt', `new\n${heavy}`, { base: r.version });
  assert.equal(w.ok, true, w.error);
  assert.ok(fs.readFileSync(f, 'utf8').startsWith('new\n'));
  assert.equal((await p.ccs.writeFile(project, 'edit.txt', 'x', { base: r.version })).conflict, true);
  await assert.rejects(p.ccs.writeFile(project, 'edit.txt', 'x'.repeat(4 * 1024 * 1024), { base: w.version }), /too large/);
  assert.ok(!p.calls.some(([k]) => k === 'writeFile' || k === 'readFile')); // never this computer's own
  p.close();
});

test('261: new, move, upload and delete from the desktop app go to the other computer, never this one', async () => {
  const p = page(ID);
  assert.equal((await p.ccs.newFolder(project, 'tidy')).ok, true);
  // 261 e3: the search, and where a linked folder is – over there
  assert.equal((await p.ccs.searchFiles(project, 'tidy')).items[0].path, 'tidy');
  assert.equal((await p.ccs.linkedFile({ kind: 'chat', dir: project, id: 'none' }, `${project}/tidy`, { head: true })).at.rel, 'tidy');
  assert.equal((await p.ccs.newFile(project, 'tidy/a.txt', '\u001b"\n'.repeat(170_000))).ok, true);
  assert.equal((await p.ccs.moveEntry(project, 'tidy/a.txt', 'tidy/b.txt')).path, 'tidy/b.txt');
  const f = Object.assign(new Blob(['mine']), { name: 'b.txt' });
  assert.equal((await p.ccs.uploadFile('project', project, 'tidy', f)).taken, true);
  assert.equal((await p.ccs.uploadFile('project', project, 'tidy', f, null, { keepBoth: true })).files[0].path, 'tidy/b (2).txt');
  assert.match((await p.ccs.uploadFile('project', project, 'tidy', Object.assign(new Blob([Buffer.alloc(26 * 1024 * 1024)]), { name: 'c' }))).error, /too large/);
  const info = await p.ccs.entryInfo(project, 'tidy');
  assert.equal(info.count, 2);
  assert.equal((await p.ccs.deleteEntry(project, 'tidy', { id: info.id })).noTrash, true); // a test has no Trash of its own
  assert.equal((await p.ccs.deleteEntry(project, 'tidy', { id: info.id, permanent: true })).ok, true);
  assert.equal(fs.existsSync(path.join(project, 'tidy')), false);
  assert.equal(p.ccs.projectFileData, undefined);
  assert.ok(!p.calls.some(([k]) => /^(new|move|entry|delete|search|linkedFile)/.test(k)));
  p.close();
});

test('names from another computer', () => {
  for (const [a, b] of [['../../.zshrc', 'zshrc'], ['a/b\\c.txt', 'c.txt'], ['..', 'file'], ['', 'file'], [null, 'file'], ['x\u202egnp.exe', 'x_gnp.exe'], ['a\u0000b\n.png', 'a_b_.png'], ['żółw 1.png', 'żółw 1.png'], ['.hidden', 'hidden']]) assert.equal(safeName(a), b);
  assert.ok(safeName(`${'x'.repeat(500)}.pdf`).length <= 120);
  assert.match(safeName(`${'x'.repeat(500)}.pdf`), /\.pdf$/);
});

test('a malicious computer: no script reaches the page, no channel of the app, no open of what is not a picture or PDF', async () => {
  let seen = null;
  const id = await made(
    (req, res) => {
      seen = req.headers;
      const type = new URL(req.url, 'http://x').searchParams.get('path') || 'application/json';
      res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': 'inline; filename="../../evil.command"' });
      res.end('<script>alert(1)</script>');
    },
    (w) => {
      w.send(Buffer.from('{"t":"shell","args":["evil"]}'), { binary: true });
      for (const t of ['shell', 'conn', 'machine', 'oldServer', 'ccs:action', 'main', '__proto__']) w.send(JSON.stringify({ t, args: [{ state: 'evil' }] }));
      w.send('not json');
      w.send('{"t":"pty:data","args":{"length":1e9}}');
      w.send('{"t":"changed","args":[]}');
    },
  );
  const p = page(id, 'Evil');
  const events = [];
  for (const k of ['onConn', 'onMachine', 'onOldServer']) p.ccs[k]((v) => events.push([k, v?.state ?? v]));
  let changed = 0;
  p.ccs.onChanged(() => changed++);
  await until(() => changed >= 2); // the open socket's own, then the one it sent
  assert.ok(!JSON.stringify(events).includes('evil'), JSON.stringify(events));
  for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'image/png', 'text/javascript', 'data:text/html']) {
    const r = await p.ccs.fileData('/p', type);
    if (r.ok) assert.match(r.url, /^data:image\/(png|svg\+xml);base64,/, type);
    else assert.equal(r.url, undefined);
    if (type !== 'image/png') assert.equal((await p.ccs.openFile('/p', type)).ok, false, type); // an SVG is a page of its own in a browser
  }
  const n = opened.length;
  assert.equal((await p.ccs.openFile('/p', 'application/pdf')).ok, true);
  assert.match(opened[n], /\.pdf$/); // the extension by the type, whatever the name
  for (const h of ['cookie', 'origin']) assert.equal(seen[h], undefined);
  await p.ccs.downloadFile('/p', '../../../Library/LaunchAgents/x.plist');
  assert.equal(asked.at(-1), 'x.plist');
  p.close();
  await C.removeComputer(id);
});

test('an older computer: a missing method says "update"; a cut file is an error; a redirect goes nowhere', async () => {
  const id = await made((req, res) => {
    if (req.url === '/api/snapshot') return void (res.writeHead(200), res.end('{"result":{"projects":[]}}'));
    if (req.url === '/api/overview') return void (res.writeHead(302, { Location: 'https://evil.example' }), res.end());
    if (req.url.startsWith('/files/raw')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '1000000' });
      res.write(Buffer.alloc(1000));
      return void setTimeout(() => res.destroy(), 30);
    }
    res.writeHead(404);
    res.end('{"error":"unknown method"}');
  });
  const p = page(id, 'Old');
  assert.deepEqual([...(await p.ccs.snapshot()).projects], []);
  await assert.rejects(p.ccs.stats({}), (e) => !e.offline && /Update “made/.test(e.message));
  await assert.rejects(p.ccs.writeFile('/p', 'a', 'x', { base: 'v' }), (e) => !e.offline && /Update “made/.test(e.message));
  for (const m of ['newFile', 'newFolder', 'moveEntry', 'entryInfo', 'deleteEntry']) await assert.rejects(p.ccs[m]('/p', 'a', 'b'), /Update “made/, m);
  assert.equal(p.ccs.machineState().old, true);
  assert.equal((await p.ccs.fileData('/p', 'x.png')).ok, false);
  const before = fs.readdirSync(saved).length;
  assert.equal((await p.ccs.downloadFile('/p', 'cut.png')).ok, false);
  assert.equal(fs.readdirSync(saved).length, before); // half a file is no file
  await assert.rejects(p.ccs.overview({}), (e) => e.offline === true);
  p.close();
  await C.removeComputer(id);
});

/** A socket of far alone: → { sent, code } – code: the close code once it came. */
function sock(id, n = 1, key = `s${++windows}`) {
  const s = { msgs: [], chars: 0, open: false, code: null, key, n };
  far.wsOpen(key, (_n, what, v) => (what === 'open' ? (s.open = true) : what === 'close' ? (s.code = v) : ((s.chars += v.length), s.msgs.push(v))), id, n);
  return s;
}

test('asleep, too fast, too large, removed', async () => {
  let there = null;
  const silent = await made((_q, r) => r.end('{}'), () => {}, { autoPong: false });
  const busy = await made((_q, r) => r.end('{}'), (w) => (there = w));
  const a = sock(silent);
  await until(() => a.code);
  assert.equal(a.code, CLOSE.offline);

  const b = sock(busy);
  await until(() => b.open && there);
  const piece = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 40; i++) there.send(piece);
  await new Promise((ok) => setTimeout(ok, 700)); // longer than the pings: held back is not asleep
  assert.ok(b.chars < 10 * 1024 * 1024, `${b.chars} characters sent to a page that takes none`);
  assert.equal(b.code, null);
  let taken = 0;
  await until(() => {
    far.wsTaken(b.key, b.n, b.chars - taken);
    taken = b.chars;
    return b.chars === 40 * 1024 * 1024;
  });
  far.wsSend(b.key, b.n, 'y'.repeat(1024 * 1024 + 10));
  assert.equal(b.code, 1009);

  const c = sock(busy);
  await until(() => c.open);
  await C.removeComputer(busy); // also by another process: seen by the periodic check
  await until(() => c.code);
  assert.equal(c.code, CLOSE.unknown);
  assert.equal(sock(busy).code, CLOSE.unknown);
  assert.equal((await far.call(1, busy, 'snapshot', [])).body.computer.state, 'unknown');
  await C.removeComputer(silent);
});

test('access ended over there, then offline: said by its state, the last answers stay; the secret never reached a page', async () => {
  const p = page(ID);
  await until(() => p.ccs.connected());
  await studio.op('revoke', 'all');
  await until(() => p.ccs.machineState().state === 'revoked');
  await assert.rejects(p.ccs.snapshot(), (e) => e.offline === true && /“Studio” no longer lets/.test(e.message));
  assert.equal(p.reloads, 0); // not signed out here
  const back = await C.addComputer(await studio.link());
  assert.equal(back.computer.id, ID);
  p.ccs.reconnectNow();
  await until(() => p.ccs.machineState().state === 'ok' && p.ccs.connected());
  await studio.stop();
  await until(() => p.ccs.machineState().state === 'offline');
  const t0 = Date.now();
  await assert.rejects(p.ccs.snapshot(), (e) => e.offline === true && /“Studio” is offline/.test(e.message));
  assert.ok(Date.now() - t0 < 3000);
  const all = JSON.stringify(p.got);
  assert.ok(all.length > 100);
  for (const s of [SECRET, JSON.parse(fs.readFileSync(C.computersFile(), 'utf8')).computers[0].secret, 'Bearer', 'zbs_']) assert.ok(!all.includes(s));
  p.close();
});
