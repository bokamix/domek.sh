// domek serve (src/serve.js): auth helpers, the JSON API, actions, the WebSocket push – with a fake `claude`,
// a temporary CCS_HOME and no real calls. The terminal is off here (CCS_NO_PTY) – its "unavailable" path is tested.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { readRendererApp } from './_renderer-src.js';
import { projectConfigPath as cfgPathOf } from '../src/core/migrate.js'; // the config may be in ~/.domek/projects/
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-serve-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'echo: ' + input }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input, total_cost_usd: 0.01, num_turns: 1, session_id: sid, permission_denials: [] }));
});
`,
);
fs.chmodSync(fake, 0o755);
// a claude that goes on until the test lets it finish (the gate file) – a second "Run now" arrives while the first
// run goes on. 065: a gate, not a fixed 1.5 s – under load the run could end before the test looked again
const slow = path.join(tmp, 'slow-claude.mjs');
const slowGate = path.join(tmp, 'slow-gate');
fs.writeFileSync(
  slow,
  fs
    .readFileSync(fake, 'utf8')
    .replace("#!/usr/bin/env node\n", `#!/usr/bin/env node\nimport fs from 'node:fs';\n`)
    .replace("process.stdin.on('end', () => {", `process.stdin.on('end', () => { const t = setInterval(() => { if (!fs.existsSync(${JSON.stringify(slowGate)})) return; clearInterval(t);`)
    .replace(/\}\);\s*$/, '}, 20); });\n'),
);
fs.chmodSync(slow, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config'); // never the real ~/.claude (external sessions)
process.env.HERMES_HOME = path.join(tmp, 'hermes-home'); // never the real ~/.hermes
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const { Hub } = await import('../src/core/hub.js');
const { saveConfig, loadConfig } = await import('../src/core/config.js');
const { registerProject, globalConfig, updateGlobalConfig } = await import('../src/core/registry.js');
const { listRuns } = await import('../src/core/store.js');
const { startServer, checkAuth, isLoopback, hostName, tokenMatches, serveToken, originOk, parseCookies } = await import('../src/server/serve.js');

const proj = path.join(tmp, 'proj');
fs.mkdirSync(proj);
saveConfig(proj, {
  schedules: [
    { id: 'a', name: 'Task A', schedule: 'daily 9:00', prompt: 'say a', verify: false },
    { id: 'b', name: 'Task B', schedule: 'every 2h', prompt: 'say b', enabled: false },
    { id: 'slow', name: 'Slow task', schedule: 'daily 9:00', prompt: 'say slow', verify: false, command: slow },
  ],
});
registerProject(proj, { approve: true });

const hub = new Hub({ mode: 'serve' }).start();
const TOKEN = 'test-token-1234567890';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const open = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN }); // the token is required also on loopback
const keep = setInterval(() => {}, 1000); // the fake claude is unref'd – hold the event loop
after(async () => {
  clearInterval(keep);
  await open.close();
  await locked?.close();
  await free?.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const base = `http://127.0.0.1:${open.port}`;
const api = async (name, args = [], { url = base, headers = AUTH, raw } = {}) => {
  const r = await fetch(`${url}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: raw ?? JSON.stringify(args) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
test('055: API calls are timed, the page reports errors, Diagnostics reads them (token required)', async () => {
  const diag = await import('../src/server/diag.js');
  diag.initDiag({ proc: 'serve' });
  try {
    assert.equal((await api('snapshot')).status, 200);
    assert.equal((await api('diagReport', [[{ lvl: 'error', src: 'window', msg: 'page broke token=zzzsecret', stack: 'TypeError: x' }, { src: 'longtask', ms: 120 }]])).body.result.n, 2);
    assert.equal((await api('diagReport', [[{ msg: 'no token' }]], { headers: {} })).status, 401);
    const st = (await api('diagStatus')).body.result;
    assert.equal(st.ok, true);
    assert.equal(st.dir, path.join(process.env.CCS_HOME, 'logs'));
    assert.ok(st.errors24h >= 1);
    assert.ok(st.recent.some((e) => e.proc === 'web' && /page broke token=\*\*\*/.test(e.msg)));
    assert.ok(!JSON.stringify(st).includes('zzzsecret'));
    const methods = diag.statsSnapshot();
    assert.ok(methods['api:snapshot'].n >= 1 && methods['api:snapshot'].maxBytes > 0);
    assert.equal(methods['render:longtask'].n, 1);
    const ex = (await api('diagExport')).body.result;
    assert.equal(ex.ok, true);
    assert.match(ex.text, /page broke/);
    // Open logs folder: only for a browser on the server machine (054's check) – never opened here (would show Finder)
    assert.equal((await api('diagOpenFolder', [], { headers: { ...AUTH, 'X-Forwarded-For': '10.0.0.9' } })).status, 403);
  } finally {
    diag.stopDiag();
  }
});

test('approveProject from a phone / proxy: 403 with the message the Approve dialog recognises (it then shows the CLI line)', async () => {
  const r = await api('approveProject', [proj, 'sig'], { headers: { ...AUTH, 'X-Forwarded-For': '10.0.0.9' } });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /only from a browser on the server machine/);
  const src = readRendererApp();
  assert.match(src, /only from a browser on the server machine/); // the dialog's check follows the server's words
});

const wsOpen = (port, headers = AUTH) =>
  new Promise((ok, no) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    ws.on('open', () => ok(ws));
    ws.on('error', no);
  });
const waitFor = async (fn, ms = 30000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((ok) => setTimeout(ok, 50));
  }
};

test('auth helpers: loopback names, host header, constant-time token check, cookies, origin', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.1.2.3']) assert.equal(isLoopback(h), true, h);
  for (const h of ['0.0.0.0', '100.101.102.103', 'evil.com', 'my.ts.net', '']) assert.equal(isLoopback(h), false, h);
  assert.equal(hostName('127.0.0.1:7788'), '127.0.0.1');
  assert.equal(hostName('[::1]:7788'), '::1');
  assert.equal(tokenMatches('abc', 'abc'), true);
  assert.equal(tokenMatches('abd', 'abc'), false);
  assert.equal(tokenMatches('a-much-longer-value', 'abc'), false); // different length: no throw
  assert.equal(tokenMatches('', 'abc'), false);
  assert.deepEqual(parseCookies('a=1; ccs_token_1=x%3Dy'), { a: '1', ccs_token_1: 'x=y' });

  const req = (headers) => ({ headers });
  const opts = { token: 'tok', cookieName: 'ccs_token_1' };
  // always: 401 without the token, ok with the cookie or a Bearer header
  assert.equal(checkAuth(req({ host: '100.64.0.5:7788' }), opts), false);
  assert.equal(checkAuth(req({ host: '100.64.0.5:7788', cookie: 'ccs_token_1=nope' }), opts), false);
  assert.equal(checkAuth(req({ host: '100.64.0.5:7788', cookie: 'ccs_token_1=tok' }), opts), true);
  assert.equal(checkAuth(req({ host: '100.64.0.5:7788', authorization: 'Bearer tok' }), opts), true);
  // also on loopback (any local process, or nginx proxy_pass rewriting Host to 127.0.0.1)
  assert.equal(checkAuth(req({ host: '127.0.0.1:7788' }), opts), false);
  assert.equal(checkAuth(req({ host: 'localhost:7788' }), opts), false);
  // --no-token: open for loopback Host names only (DNS rebinding still refused)
  const lo = { ...opts, noToken: true };
  assert.equal(checkAuth(req({ host: '127.0.0.1:7788' }), lo), true);
  assert.equal(checkAuth(req({ host: 'localhost:7788' }), lo), true);
  assert.equal(checkAuth(req({ host: 'evil.example:7788' }), lo), false);
  assert.equal(checkAuth(req({ host: 'box.tail1234.ts.net' }), lo), false);
  assert.equal(checkAuth(req({ host: 'box.tail1234.ts.net', cookie: 'ccs_token_1=tok' }), lo), true);

  assert.equal(originOk(req({ host: 'h:1' })), true); // no Origin (curl, scripts)
  assert.equal(originOk(req({ host: 'h:1', origin: 'http://h:1' })), true);
  assert.equal(originOk(req({ host: 'h:1', origin: 'http://evil.com' })), false);
  assert.equal(originOk(req({ host: 'h:1', origin: 'null' })), false);
});

test('serveToken: generated once, saved in the global config (0600), --token wins', () => {
  const a = serveToken();
  assert.equal(a.source, 'generated');
  assert.ok(a.token.length >= 24);
  assert.equal(globalConfig().serveToken, a.token);
  assert.equal(fs.statSync(path.join(process.env.CCS_HOME, 'config.json')).mode & 0o777, 0o600);
  assert.deepEqual(serveToken(), { token: a.token, source: 'config' });
  assert.deepEqual(serveToken('mine-0123456789abcdef'), { token: 'mine-0123456789abcdef', source: 'flag' });
  assert.throws(() => serveToken('short'), /at least 16/);
  assert.throws(() => serveToken(true), /needs a value/);
});

test('a broken ~/.domek/config.json is never overwritten with just the token', () => {
  const p = path.join(process.env.CCS_HOME, 'config.json');
  const before = fs.readFileSync(p, 'utf8');
  try {
    fs.writeFileSync(p, '{ "command": "my-claude", oops');
    assert.throws(() => updateGlobalConfig((c) => (c.x = 1)), /not valid JSON/);
    fs.writeFileSync(p, '[1,2]');
    assert.throws(() => updateGlobalConfig((c) => (c.x = 1)), /JSON object/);
    fs.writeFileSync(p, '{ "command": "my-claude", oops');
    assert.throws(() => serveToken(), /not valid JSON/);
    assert.equal(fs.readFileSync(p, 'utf8'), '{ "command": "my-claude", oops');
  } finally {
    fs.writeFileSync(p, before);
  }
});

test('token always required: 401 on loopback without it (page, API, WebSocket)', async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 401);
  assert.match(await page.text(), /token needed/);
  // curl-like (no Origin) and nginx-like (Host rewritten to 127.0.0.1, X-Forwarded-For) – both refused
  assert.equal((await api('snapshot', [], { headers: {} })).status, 401);
  assert.equal((await api('saveProject', [tmp, 'touch /tmp/pwned', {}], { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status, 401);
  assert.equal((await api('runNow', [proj, 'a'], { headers: {} })).status, 401);
  await assert.rejects(wsOpen(open.port, {}), /401/);
  assert.equal((await api('snapshot')).status, 200);
});

let free;
test('--no-token: a loopback server without the token; refused for another host', async () => {
  await assert.rejects(startServer({ hub: new Hub({ mode: 'serve', only: proj }), host: '0.0.0.0', port: 0, noToken: true }), /loopback/);
  await assert.rejects(startServer({ hub: new Hub({ mode: 'serve', only: proj }), host: '127.0.0.1', port: 0 }), /token is required/);
  free = await startServer({ hub: new Hub({ mode: 'serve', only: proj }), host: '127.0.0.1', port: 0, noToken: true });
  const u = `http://127.0.0.1:${free.port}`;
  assert.equal((await fetch(`${u}/`)).status, 200);
  assert.equal((await api('snapshot', [], { url: u, headers: {} })).status, 200);
  // DNS rebinding: a foreign Host name still needs a token (and there is none)
  const http = await import('node:http');
  const status = await new Promise((ok, no) => {
    const q = http.request({ host: '127.0.0.1', port: free.port, method: 'POST', path: '/api/snapshot', setHost: false, headers: { Host: 'evil.example', 'Content-Type': 'application/json' } }, (res) => (res.resume(), ok(res.statusCode)));
    q.on('error', no);
    q.end('[]');
  });
  assert.equal(status, 401);
});

test('page and static files are served with the CSP; unknown paths 404', async () => {
  const r = await fetch(`${base}/`, { headers: AUTH });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  const html = await r.text();
  assert.match(html, /<script\s+type="module"\s+src="app\.js"><\/script>/);
  assert.equal((await fetch(`${base}/web-api.js`, { headers: AUTH })).status, 200);
  assert.equal((await fetch(`${base}/app.js`, { headers: AUTH })).status, 200);
  const ctxRes = await fetch(`${base}/app/ctx.js`, { headers: AUTH });
  assert.equal(ctxRes.status, 200);
  assert.match(ctxRes.headers.get('content-type') || '', /text\/javascript/);
  const helpersRes = await fetch(`${base}/app/helpers.js`, { headers: AUTH });
  assert.equal(helpersRes.status, 200);
  assert.match(helpersRes.headers.get('content-type') || '', /text\/javascript/);
  assert.equal((await fetch(`${base}/../package.json`, { headers: AUTH })).status, 404);
  assert.equal((await fetch(`${base}/src/server/serve.js`, { headers: AUTH })).status, 404);
});

test('API: snapshot, project, initial (terminal off), unknown method, bad origin, form CSRF', async () => {
  const s = await api('snapshot');
  assert.equal(s.status, 200);
  assert.equal(s.body.result.projects.length, 1);
  assert.equal(s.body.result.projects[0].dir, proj);
  const p = await api('project', [proj]);
  assert.deepEqual(
    p.body.result.schedules.map((x) => x.id),
    ['a', 'b', 'slow'],
  );
  const init = (await api('initial')).body.result;
  assert.equal(init.web.pid, process.pid);
  assert.equal(init.web.terminal, false);
  assert.match(init.web.terminalError, /DOMEK_NO_PTY/);
  assert.equal((await api('nope')).status, 404);
  assert.equal((await api('constructor')).status, 404); // only own keys of the method table
  assert.equal((await api('snapshot', [], { headers: { Origin: 'http://evil.com' } })).status, 403);
  // a plain HTML form cannot send JSON
  const form = await fetch(`${base}/api/setEnabled`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...AUTH }, body: 'x=1' });
  assert.equal(form.status, 415);
  assert.equal((await fetch(`${base}/api/snapshot`, { headers: AUTH })).status, 405);
});

test('API: methods on a folder that is not a project are refused (no engine is created)', async () => {
  const other = path.join(tmp, 'other');
  fs.mkdirSync(other);
  saveConfig(other, { schedules: [{ id: 'x', name: 'X', schedule: 'daily 9:00', prompt: 'p' }] });
  const before = hub.engines.size;
  for (const [name, args] of [
    ['runNow', [other, 'x']],
    ['setEnabled', [other, 'x', false]],
    ['taskForm', [other, 'x']],
    ['saveTask', [other, null, { name: 'n', schedule: 'daily 9:00', prompt: 'p' }]],
    ['deleteTask', [other, 'x']],
    ['saveProject', [other, 'evil-cmd', { edit: true }]],
    ['deleteRun', [other, 'r']],
    ['stopRun', [other, 'r']],
  ]) {
    const r = await api(name, args);
    assert.equal(r.status, 200, name);
    assert.equal(r.body.result.ok, false, name);
  }
  assert.equal(hub.engines.size, before);
  assert.equal(hub.engines.has(other), false);
  assert.equal(loadConfig(other).config.command, undefined, 'command not changed');
  assert.equal(loadConfig(other).schedules.length, 1);
});

test('API: run ids are validated before they reach a path; the body is decoded as a whole', async () => {
  const { saveRun } = await import('../src/core/store.js');
  const t0 = new Date().toISOString();
  // a run file whose content claims another id must not select / delete that other path
  saveRun(proj, { id: 'r-ok', scheduleId: 'a', name: 'Task A', prompt: 'p', startedAt: t0, finishedAt: t0, status: 'success' });
  const victim = path.join(tmp, 'victim.json');
  fs.writeFileSync(victim, '{}');
  const runsDir = path.join(dataPathOf(proj), 'runs');
  fs.writeFileSync(path.join(runsDir, 'evil.json'), JSON.stringify({ id: '../../../victim', scheduleId: 'a', name: 'x', startedAt: t0, finishedAt: t0, status: 'success' }));
  for (const id of ['../../../victim', '..', '.hidden', 'a/b', '', null, 42]) {
    assert.equal((await api('deleteRun', [proj, id])).body.result.ok, false, String(id));
    assert.equal((await api('run', [proj, id])).body.result, null, String(id));
  }
  assert.ok(fs.existsSync(victim));
  // a file named x.json that holds id "r-ok" is not the run r-ok
  fs.writeFileSync(path.join(runsDir, 'x.json'), JSON.stringify({ id: 'r-ok', startedAt: t0, status: 'success' }));
  assert.equal((await api('run', [proj, 'x'])).body.result, null);
  assert.equal((await api('run', [proj, 'r-ok'])).body.result.id, 'r-ok');
  fs.rmSync(path.join(runsDir, 'x.json'));
  fs.rmSync(path.join(runsDir, 'evil.json'));
  assert.deepEqual((await api('deleteRun', [proj, 'r-ok'])).body.result, { ok: true });
  // multi-byte text split across chunks: the method gets the exact string (commandInfo echoes it)
  const text = 'ą'.repeat(70000);
  const r = await api('commandInfo', [text]);
  assert.equal(r.status, 200);
  assert.equal(r.body.result.command, text);
});

test('WebSocket: "null", junk and a frame over the limit end at most that connection', async () => {
  const ws = await wsOpen(open.port);
  for (const m of ['null', '42', '"x"', '[]', '{"t":5}', '{"t":"pty:write","id":{}}', '{"t":"pty:open","args":[null,null,null,"x"]}']) ws.send(m);
  const big = await wsOpen(open.port);
  const closed = new Promise((ok) => big.on('close', (code) => ok(code)));
  big.on('error', () => {});
  big.send(JSON.stringify({ t: 'pty:write', id: 't1', d: 'x'.repeat(2 * 1024 * 1024) }));
  assert.ok([1006, 1009].includes(await closed)); // message too big – only this socket is dropped
  // the server and the first connection are fine
  const reply = new Promise((ok) => ws.on('message', (m) => (m = JSON.parse(String(m))).t === 'reply' && ok(m)));
  ws.send(JSON.stringify({ t: 'pty:open', req: 7, args: [proj, 'add', null, { cols: 80, rows: 24 }] }));
  assert.equal((await reply).req, 7);
  assert.equal((await api('snapshot')).status, 200);
  ws.close();
});

test('terminal: a clear error when node-pty is not available', async () => {
  const ws = await wsOpen(open.port);
  const reply = new Promise((ok) => ws.on('message', (m) => (m = JSON.parse(String(m))).t === 'reply' && ok(m)));
  ws.send(JSON.stringify({ t: 'pty:open', req: 1, args: [proj, 'add', null, { cols: 80, rows: 24 }] }));
  const r = await reply;
  assert.equal(r.result.ok, false);
  assert.match(r.result.error, /terminal not available/);
  // Messages of a terminal session that is not this page's: a reply (never left hanging), nothing read
  const reply2 = new Promise((ok) => ws.on('message', (m) => (m = JSON.parse(String(m))).t === 'reply' && m.req === 2 && ok(m)));
  ws.send(JSON.stringify({ t: 'pty:messages', req: 2, id: 't1', since: 0, args: [] }));
  assert.deepEqual((await reply2).result, { ok: false, error: 'the terminal session has ended' });
  ws.close();
});

test('setEnabled writes domek.json; the WebSocket gets a push', async () => {
  const ws = await wsOpen(open.port, { Origin: base, ...AUTH });
  const pushed = new Promise((ok) => ws.on('message', (m) => JSON.parse(String(m)).t === 'changed' && ok(true)));
  const r = await api('setEnabled', [proj, 'b', true], { headers: { Origin: base, ...AUTH } });
  assert.deepEqual(r.body.result, { ok: true });
  assert.notEqual(JSON.parse(fs.readFileSync(cfgPathOf(proj), 'utf8')).schedules.find((s) => s.id === 'b').enabled, false);
  assert.equal(loadConfig(proj).schedules.find((s) => s.id === 'b').enabled, true);
  hub.onChange(); // an engine change → debounced push to every page
  assert.equal(await pushed, true);
  ws.close();
});

test('runNow starts the fake claude; the run lands in the history', async () => {
  const r = await api('runNow', [proj, 'a']);
  assert.equal(r.body.result.ok, true);
  const runId = r.body.result.runId;
  const done = await waitFor(() => {
    const x = listRuns(proj).find((z) => z.id === runId);
    return x && x.status !== 'running' ? x : null;
  });
  assert.equal(done.status, 'success');
  assert.match(done.result, /echo: say a/);
  const view = (await api('run', [proj, runId])).body.result;
  assert.equal(view.id, runId);
  assert.equal((await api('run', ['/not/a/project', runId])).body.result, null);
  assert.equal((await api('deleteRun', ['/not/a/project', runId])).body.result.ok, false);
});

test('063: Undo of "Remove from list" – only a project hidden here, back exactly as it was', async () => {
  const extra = path.join(tmp, 'undo-proj');
  fs.mkdirSync(extra, { recursive: true });
  saveConfig(extra, { schedules: [] });
  registerProject(extra, { approve: true });
  hub.sync();
  const listed = async () => (await api('snapshot')).body.result.projects.some((p) => p.dir === extra);
  assert.equal(await listed(), true);
  // a folder that was never hidden is never registered by "undo"
  assert.equal((await api('unhideProject', [path.join(tmp, 'never')])).body.result.ok, false);
  const hid = (await api('hideProject', [extra])).body.result;
  assert.equal(hid.ok, true);
  assert.equal(hid.undo, true);
  assert.equal(await listed(), false);
  const back = (await api('unhideProject', [extra])).body.result;
  assert.equal(back.ok, true);
  assert.equal(await listed(), true);
  const reg = JSON.parse(fs.readFileSync(path.join(process.env.CCS_HOME, 'projects.json'), 'utf8'));
  assert.ok(!(reg.ignored || []).includes(extra), 'off the ignore list');
  assert.ok(reg.projects.some((p) => (p.path || p) === extra && p.approved !== false));
  // once only
  assert.equal((await api('unhideProject', [extra])).body.result.ok, false);
});

test('112 e2: Add a folder with / without "Keep automations in the project folder"; configLocation and moveConfig', async () => {
  const plain = path.join(tmp, 'loc-plain');
  const kept = path.join(tmp, 'loc-kept');
  fs.mkdirSync(plain);
  fs.mkdirSync(kept);
  assert.equal((await api('saveProject', [plain, 'claude', { edit: false }])).body.result.ok, true);
  assert.deepEqual(fs.readdirSync(plain), [], 'nothing written into the folder');
  assert.equal((await api('saveProject', [kept, 'claude', { edit: false, inProject: true }])).body.result.ok, true);
  assert.deepEqual(fs.readdirSync(kept), ['domek.json']);
  const loc = async (d) => (await api('configLocation', [d])).body.result;
  assert.equal((await loc(plain)).where, 'home');
  assert.equal((await loc(kept)).where, 'project');
  assert.equal((await loc(kept)).path, path.join(kept, 'domek.json'));
  // the switch in the project settings: there and back, the content kept byte for byte
  const before = fs.readFileSync((await loc(plain)).path, 'utf8');
  const there = (await api('moveConfig', [plain, 'project'])).body.result;
  assert.equal(there.ok, true, there.error);
  assert.equal(there.moved, true);
  assert.deepEqual(fs.readdirSync(plain), ['domek.json']);
  assert.equal((await loc(plain)).where, 'project');
  const back = (await api('moveConfig', [plain, 'home'])).body.result;
  assert.equal(back.ok, true, back.error);
  assert.deepEqual(fs.readdirSync(plain), []);
  assert.equal((await loc(plain)).where, 'home');
  assert.equal(fs.readFileSync((await loc(plain)).path, 'utf8'), before);
  assert.equal((await api('moveConfig', [plain, 'home'])).body.result.moved, false, 'already there');
  // refused: an unknown folder, a bad target
  const stranger = path.join(tmp, 'loc-stranger');
  fs.mkdirSync(stranger);
  assert.equal((await api('configLocation', [stranger])).body.result.ok, false);
  assert.equal((await api('moveConfig', [stranger, 'project'])).body.result.ok, false);
  assert.deepEqual(fs.readdirSync(stranger), []);
  assert.equal((await api('moveConfig', [plain, 'elsewhere'])).body.result.ok, false);
});

test('063: a second runNow of the same task while it runs is refused ("already running" + the run id)', async () => {
  const before = listRuns(proj).filter((r) => r.scheduleId === 'slow').length;
  // a double click: two requests at once – exactly one run starts
  const [x, y] = await Promise.all([api('runNow', [proj, 'slow']), api('runNow', [proj, 'slow'])]);
  const res = [x.body.result, y.body.result];
  const ok = res.filter((r) => r.ok);
  const refused = res.filter((r) => !r.ok);
  assert.equal(ok.length, 1);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].running, true);
  assert.equal(refused[0].runId, ok[0].runId);
  assert.match(refused[0].error, /already running/);
  // later, still running: refused again; another task is not blocked
  assert.equal((await api('runNow', [proj, 'slow'])).body.result.running, true);
  assert.equal(listRuns(proj).filter((r) => r.scheduleId === 'slow').length, before + 1);
  fs.writeFileSync(slowGate, ''); // let it finish
  await waitFor(() => listRuns(proj).find((z) => z.id === ok[0].runId && z.status !== 'running'));
  // finished → Run now works again. 065: the history closes a run at its "result" event, the engine when the process
  // has exited – under load that is later, and until then the run still counts (refused): wait for that, not a moment
  const again = await waitFor(async () => {
    const r = (await api('runNow', [proj, 'slow'])).body.result;
    if (!r.ok) assert.equal(r.running, true, r.error);
    return r.ok ? r : null;
  });
  assert.equal(again.ok, true);
  await waitFor(() => listRuns(proj).find((z) => z.id === again.runId && z.status !== 'running'));
});

// a second server that requires the token (as with a non-loopback --host)
let locked;
test('token: 401 page and API, ?token= sets an HttpOnly cookie and moves on to /, WebSocket checks it', async () => {
  locked = await startServer({ hub: new Hub({ mode: 'serve', only: proj }), host: '127.0.0.1', port: 0, token: TOKEN });
  const u = `http://127.0.0.1:${locked.port}`;
  const page = await fetch(`${u}/`);
  assert.equal(page.status, 401);
  assert.match(await page.text(), /token needed/);
  assert.equal((await api('snapshot', [], { url: u, headers: {} })).status, 401);
  assert.equal((await fetch(`${u}/?token=wrong`)).status, 401);
  const login = await fetch(`${u}/?token=${TOKEN}`, { redirect: 'manual' });
  assert.equal(login.status, 200); // a same-origin refresh page, not a 302 (SameSite=Strict after a cross-site click)
  assert.match(await login.text(), /http-equiv="refresh" content="0; url=\/"/);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, new RegExp(`^ccs_token_${locked.port}=`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const jar = cookie.split(';')[0];
  assert.equal((await fetch(`${u}/`, { headers: { cookie: jar } })).status, 200);
  assert.equal((await api('snapshot', [], { url: u, headers: { cookie: jar } })).status, 200);
  assert.equal((await api('snapshot', [], { url: u, headers: { Authorization: `Bearer ${TOKEN}` } })).status, 200);
  // WebSocket: refused without the cookie or with a foreign Origin, accepted with the cookie
  const tryWs = (headers) =>
    new Promise((ok) => {
      const ws = new WebSocket(`ws://127.0.0.1:${locked.port}/ws`, { headers });
      ws.on('open', () => (ws.close(), ok('open')));
      ws.on('unexpected-response', (_q, res) => ok(res.statusCode));
      ws.on('error', () => ok('error'));
    });
  assert.equal(await tryWs({}), 401);
  assert.equal(await tryWs({ cookie: jar, Origin: 'http://evil.com' }), 403);
  assert.equal(await tryWs({ cookie: jar, Origin: u }), 'open');
});

test('external sessions over HTTP: token needed, only a registered project, the id validated', async () => {
  const { encodeClaudeDir, clearExternalCache } = await import('../src/sessions/external.js');
  clearExternalCache(); // the folder listing is cached for a few seconds (an earlier test listed this project)
  const id = '0b7e3c1a-1111-4222-8333-444455556666';
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', encodeClaudeDir(proj));
  fs.mkdirSync(folder, { recursive: true });
  const line = (o) => JSON.stringify({ cwd: proj, sessionId: id, timestamp: '2026-11-30T10:00:00Z', ...o });
  fs.writeFileSync(path.join(folder, id + '.jsonl'), [line({ type: 'user', message: { role: 'user', content: 'hello from outside' } }), line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })].join('\n') + '\n');
  const view = await api('project', [proj]);
  assert.ok(view.body.result.runs.some((r) => r.kind === 'external' && r.sessionId === id && r.source === 'external'));
  const ok = await api('externalSession', [proj, 'claude', id, 0]);
  assert.equal(ok.body.result.ok, true);
  assert.equal(ok.body.result.entries[0].text, 'hello from outside');
  assert.equal((await api('externalSession', [proj, 'claude', id, 0], { headers: {} })).status, 401);
  const other = path.join(tmp, 'not-registered');
  assert.equal((await api('externalSession', [other, 'claude', id, 0])).body.result.ok, false);
  assert.equal((await api('externalContinue', [other, 'claude', id, 'go', {}])).body.result.ok, false);
  assert.equal((await api('externalSession', [proj, 'claude', '../../../etc/passwd', 0])).body.result.ok, false);
  assert.equal((await api('externalContinue', [proj, 'claude', null, 'go', {}])).body.result.ok, false);
});

test('047: a sub-agent of an external session over HTTP and of a terminal over the WebSocket – checked like Messages', async () => {
  const { encodeClaudeDir } = await import('../src/sessions/external.js');
  const id = '0b7e3c1a-1111-4222-8333-777788889999';
  const agentId = 'a5555555555555555';
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', encodeClaudeDir(proj));
  fs.mkdirSync(path.join(folder, id, 'subagents'), { recursive: true });
  const line = (o) => JSON.stringify({ cwd: proj, sessionId: id, timestamp: '2026-11-30T10:00:00Z', ...o });
  const call = { type: 'tool_use', id: 'toolu_X', name: 'Agent', input: { description: 'Look around', subagent_type: 'Explore', prompt: 'look' } };
  fs.writeFileSync(path.join(folder, id + '.jsonl'), [line({ type: 'user', message: { role: 'user', content: 'go' } }), line({ type: 'assistant', message: { role: 'assistant', content: [call] } })].join('\n') + '\n');
  fs.writeFileSync(path.join(folder, id, 'subagents', `agent-${agentId}.jsonl`), line({ type: 'user', isSidechain: true, agentId, message: { role: 'user', content: 'look' } }) + '\n');
  fs.writeFileSync(path.join(folder, id, 'subagents', `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'Explore', description: 'Look around', toolUseId: 'toolu_X', requestShape: 'foreground' }));
  const v = (await api('externalSession', [proj, 'claude', id, 0])).body.result;
  assert.deepEqual(v.subagents.map((x) => [x.id, x.agentId, x.state]), [['toolu_X', agentId, 'running']]);
  const r = (await api('subagentThread', [proj, 'ext', id, agentId])).body.result;
  assert.equal(r.ok, true);
  assert.equal(r.entries[0].text, 'look');
  assert.equal((await api('subagentThread', [proj, 'ext', id, agentId], { headers: {} })).status, 401);
  assert.equal((await api('subagentThread', [path.join(tmp, 'not-registered'), 'ext', id, agentId])).body.result.ok, false);
  assert.equal((await api('subagentThread', [proj, 'ext', id, '../../x'])).body.result.ok, false);
  assert.equal((await api('subagentThread', [proj, 'ext', '../../etc', agentId])).body.result.ok, false);
  // a terminal this page is not attached to: a reply, nothing read
  const ws = await wsOpen(open.port);
  const reply = new Promise((ok) => ws.on('message', (m) => (m = JSON.parse(String(m))).t === 'reply' && m.req === 3 && ok(m)));
  ws.send(JSON.stringify({ t: 'pty:subagent', req: 3, id: 't1', agentId, args: [] }));
  assert.equal((await reply).result.ok, false);
  ws.close();
});

test('151: a terminal session changing state is pushed over the WebSocket (no hub event, no poll)', async () => {
  // the live terminals as the term host lists them – the test moves their state, nothing calls hub.onChange
  const terms = [{ id: 't1', dir: proj, runId: 'r1', title: 'Session', lastAt: Date.now() }];
  const srv = await startServer({ hub: new Hub({ mode: 'serve', only: proj }), host: '127.0.0.1', port: 0, token: TOKEN, liveTerms: () => terms, liveWatchMs: 40 });
  try {
    // listening before the socket opens – the hello is the very first message
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: AUTH });
    const got = [];
    let hello = null;
    ws.on('message', (m) => {
      m = JSON.parse(String(m));
      if (m.t === 'shell') hello = m;
      if (m.t === 'changed') got.push(m.args?.[0]);
    });
    const until = (fn) => waitFor(fn, 5000);
    await until(() => hello);
    assert.ok(hello.caps.includes('sync'), 'the hello says this server pushes every change');
    await new Promise((ok) => setTimeout(ok, 300)); // a few rounds of the watch with nothing moving
    assert.equal(got.length, 0, 'nothing changed – nothing pushed');
    terms[0] = { ...terms[0], waiting: { since: Date.now(), text: 'Proceed?' } }; // the session waits for you
    await until(() => got.length);
    assert.deepEqual(got[0], ['terms']);
    terms[0] = { ...terms[0], waiting: null, sleeping: true }; // asleep
    await until(() => got.length > 1);
    // output keeps coming while it works: the same state – no new push
    const n = got.length;
    terms[0] = { ...terms[0], sleeping: false, lastAt: Date.now() };
    await until(() => got.length > n);
    const m = got.length;
    for (let i = 0; i < 4; i++) {
      terms[0] = { ...terms[0], lastAt: Date.now() };
      await new Promise((ok) => setTimeout(ok, 60));
    }
    await new Promise((ok) => setTimeout(ok, 400));
    assert.equal(got.length, m, 'more output of a working session is not a change');
    ws.close();
  } finally {
    await srv.close();
  }
});
