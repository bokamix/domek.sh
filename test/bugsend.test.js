// 190: "Send to domek.sh" – the report goes by POST only when asked (button / `domek bug --send`), to $DOMEK_BUGS_URL,
// masked once more, with only the short facts; errors become readable messages. Always a local fake server here –
// never bugs.domek.sh (DOMEK_BUGS_URL is set before anything is imported).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-190-')));
for (const k of ['DOMEK_', 'ZENOBLUE_', 'CCS_']) {
  process.env[`${k}HOME`] = path.join(tmp, 'data');
  process.env[`${k}NO_DISCOVERY`] = '1';
}
process.env.DOMEK_BUGS_URL = 'http://127.0.0.1:9/report'; // nothing listens there – a forgotten url would fail, not leak
const br = await import('../src/server/bugreport.js');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const INFO = { version: '0.2.0', install: 'release', platform: 'darwin', arch: 'arm64', osName: 'macOS', osVersion: '15.2', node: '22.0.0', agents: {} };
const mask = { home: '/Users/alice', appDir: '/Users/alice/.domek/app' };

/** A fake bugs.domek.sh: answer(req, body) → [status, text]; records every request. */
async function fakeServer(answer = () => [201, '{"id":7}']) {
  const reqs = [];
  const srv = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      reqs.push({ method: req.method, url: req.url, headers: req.headers, body: data });
      const [status, text] = answer(req, data);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(text);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { reqs, url: `http://127.0.0.1:${srv.address().port}/report`, close: () => new Promise((r) => srv.close(r)) };
}

test('bugsUrl: DOMEK_BUGS_URL (or an old prefix) wins, else bugs.domek.sh', () => {
  assert.equal(br.bugsUrl({}), 'https://bugs.domek.sh/report');
  assert.equal(br.bugsUrl({ DOMEK_BUGS_URL: 'http://127.0.0.1:1/r' }), 'http://127.0.0.1:1/r');
  assert.equal(br.bugsUrl({ CCS_BUGS_URL: 'http://x/r' }), 'http://x/r');
  assert.equal(br.bugsUrl(process.env), 'http://127.0.0.1:9/report');
});

test('199: SEND_READY on (Worker live) – sending is available without $DOMEK_BUGS_URL', () => {
  assert.equal(br.SEND_READY, true);
  assert.equal(br.sendReady({}), true);
});

test('199: with SEND_READY off, only $DOMEK_BUGS_URL turns sending on', { skip: br.SEND_READY && 'SEND_READY is on' }, async () => {
  assert.equal(br.sendReady({}), false);
  assert.equal(br.sendReady({ DOMEK_BUGS_URL: 'http://127.0.0.1:1/r' }), true);
  assert.equal(br.sendReady({ CCS_BUGS_URL: 'http://x/r' }), true);
  const old = process.env.DOMEK_BUGS_URL;
  delete process.env.DOMEK_BUGS_URL;
  try {
    const r = await br.sendBugReport({ title: 't', body: 'b', url: 'http://127.0.0.1:9/report', info: INFO, fetchImpl: () => assert.fail('must not post') });
    assert.equal(r.ok, false);
    assert.equal(r.notReady, true);
    assert.match(r.error, /isn't available yet/);
    assert.equal((await br.bugReport({ dir: path.join(tmp, 'nologs'), info: INFO })).sendReady, false);
  } finally {
    process.env.DOMEK_BUGS_URL = old;
  }
  assert.equal((await br.bugReport({ dir: path.join(tmp, 'nologs'), info: INFO })).sendReady, true);
});

test('sendBugReport posts the masked title and text plus the short facts – nothing more', async () => {
  const s = await fakeServer();
  try {
    const body = '### What happened\nopen /Users/alice/Clients/Acme/plan.md?token=abcdefgh12345 failed\n\n### Environment\n- domek.sh: 0.2.0';
    const r = await br.sendBugReport({ title: 'Crash in /Users/alice/x', body, mode: 'phone', url: s.url, info: INFO, ...mask });
    assert.deepEqual({ ok: r.ok, id: r.id }, { ok: true, id: '7' });
    assert.equal(s.reqs.length, 1);
    const q = s.reqs[0];
    assert.equal(q.method, 'POST');
    assert.equal(q.url, '/report');
    assert.match(q.headers['content-type'], /^application\/json/);
    assert.match(q.headers['user-agent'], /^domek\.sh\/0\.2\.0$/);
    const p = JSON.parse(q.body);
    assert.deepEqual(Object.keys(p).sort(), ['body', 'kind', 'meta', 'title']);
    assert.equal(p.kind, 'bug');
    assert.equal(p.title, 'Crash in ~/x');
    assert.doesNotMatch(q.body, /alice|Acme|abcdefgh12345/);
    assert.match(p.body, /open ~\/…\/plan\.md\?token=\*\*\* failed/);
    assert.equal(p.body, r.body);
    assert.deepEqual(p.meta, { version: '0.2.0', install: 'release', os: 'macOS 15.2', arch: 'arm64', mode: 'phone' });
  } finally {
    await s.close();
  }
});

test('errors are readable: 429, 413, 500, no id, network down, empty and too long (not sent at all)', async () => {
  let status = 429;
  const s = await fakeServer(() => [status, status === 200 ? '<html>' : '{"error":"x"}']);
  try {
    const send = (extra = {}) => br.sendBugReport({ title: 't', body: 'b', url: s.url, info: INFO, ...extra });
    let r = await send();
    assert.equal(r.ok, false);
    assert.match(r.error, /Too many reports .* last hour/);
    status = 413;
    assert.match((await send()).error, /too long for the server/);
    status = 503;
    assert.match((await send()).error, /127\.0\.0\.1:\d+ could not take the report right now \(HTTP 503\)/);
    status = 200;
    assert.match((await send()).error, /without a report number/);
    assert.equal(s.reqs.length, 4);
    r = await send({ body: 'x'.repeat(br.SEND_LIMIT) });
    assert.match(r.error, /too long to send \(\d+ KB, at most 64 KB\)/);
    assert.match((await send({ body: '   ' })).error, /empty/);
    assert.equal(s.reqs.length, 4, 'empty / too long reports are not sent');
  } finally {
    await s.close();
  }
  const down = await br.sendBugReport({ title: 't', body: 'b', info: INFO }); // DOMEK_BUGS_URL → port 9, nothing there
  assert.equal(down.ok, false);
  assert.match(down.error, /^Could not reach 127\.0\.0\.1:9 \(.+\) – check the connection, or use Open on GitHub/);
  assert.match((await br.sendBugReport({ title: 't', body: 'b', url: 'not a url', info: INFO })).error, /Invalid server address/);
});

test('nothing in the background: building the report and the GitHub link sends nothing', async () => {
  const s = await fakeServer();
  const old = process.env.DOMEK_BUGS_URL;
  process.env.DOMEK_BUGS_URL = s.url;
  try {
    const r = await br.bugReport({ mode: 'web', info: INFO, dir: path.join(tmp, 'nologs'), ...mask });
    assert.equal(r.ok, true);
    br.bugReportUrl({ title: r.title, body: r.body, saveDir: path.join(tmp, 'reports') });
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(s.reqs.length, 0);
    const sent = await br.sendBugReport({ title: r.title, body: r.body, mode: 'web', info: INFO });
    assert.equal(sent.ok, true);
    assert.equal(s.reqs.length, 1);
  } finally {
    process.env.DOMEK_BUGS_URL = old;
    await s.close();
  }
});

test('every entry point has bugSend: serve api, Electron IPC + preload, web-api, the dialog', () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  assert.match(read('src/server/serve.js'), /bugSend: async \(o\) => \(await import\('\.\/bugreport\.js'\)\)\.sendBugReport\(/);
  assert.match(read('desktop/main.js'), /handle\('ccs:bugSend'/);
  assert.match(read('desktop/preload.cjs'), /bugSend: \(o\) => ipcRenderer\.invoke\('ccs:bugSend'/);
  assert.match(read('desktop/renderer/web-api.js'), /bugSend: api\('bugSend'\)/);
  const diag = read('desktop/renderer/diag.js');
  assert.match(diag, /'Send to domek\.sh'\)/);
  assert.match(diag, /Sent – report #\$\{r\.id\}/);
  assert.match(diag, /if \(r\.sendReady\) showSend\(\)/); // 199: hidden unless the server says sending works
});

test('domek bug --send: prints the report, posts it to DOMEK_BUGS_URL, no browser; a failure exits 1', async () => {
  const s = await fakeServer(() => [201, '{"id":42}']);
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fake = path.join(bin, 'claude');
  fs.writeFileSync(fake, '#!/bin/sh\necho "9.8.7 (Claude Code)"\n', { mode: 0o755 });
  const home = path.join(tmp, 'userhome');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin`, CCS_CLAUDE_BIN: fake, DOMEK_HOME: path.join(tmp, 'clihome'), CCS_HOME: path.join(tmp, 'clihome'), ZENOBLUE_HOME: path.join(tmp, 'clihome'), CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1', DOMEK_BUGS_URL: s.url };
  const cli = path.join(ROOT, 'bin', 'domek.js');
  // async spawn: the fake server lives in this process and must keep answering
  const run = (args, e = env) =>
    new Promise((resolve) => {
      const ch = spawn(process.execPath, [cli, ...args], { env: e });
      let out = '';
      let err = '';
      ch.stdout.on('data', (d) => (out += d));
      ch.stderr.on('data', (d) => (err += d));
      ch.on('close', (code) => resolve({ code, out, err }));
    });
  const keep = setInterval(() => {}, 1000);
  try {
    const r = await run(['bug', '--send', '--title', 'Blank window', '--what', `crash in ${home}/proj/a.js`]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^# Blank window\n/);
    assert.match(r.out, /✓ Sent – report #42\./);
    assert.doesNotMatch(r.out, /opening a new issue|github\.com/);
    assert.equal(s.reqs.length, 1);
    const p = JSON.parse(s.reqs[0].body);
    assert.equal(p.title, 'Blank window');
    assert.match(p.body, /crash in ~\/…\/a\.js/);
    assert.equal(p.meta.mode, 'cli');
    assert.ok(!fs.existsSync(path.join(tmp, 'clihome', 'reports')), 'no report file with --send');
    const bad = await run(['bug', '--send', '--what', 'x'], { ...env, DOMEK_BUGS_URL: 'http://127.0.0.1:9/report' });
    assert.equal(bad.code, 1);
    assert.match(bad.err + bad.out, /Could not reach 127\.0\.0\.1:9/);
    assert.match(bad.err + bad.out, /domek bug \(opens a GitHub issue\)/);
    // 199: without $DOMEK_BUGS_URL (and SEND_READY false) --send is refused and --help does not promise it.
    // Skipped while SEND_READY is on – without the env it would post to the real bugs.domek.sh.
    if (br.SEND_READY) return;
    const off = { ...env };
    for (const k of ['DOMEK_BUGS_URL', 'ZENOBLUE_BUGS_URL', 'ZENOBOT_BUGS_URL', 'CCS_BUGS_URL']) delete off[k];
    const n = s.reqs.length;
    const no = await run(['bug', '--send', '--what', 'x'], off);
    assert.equal(no.code, 1);
    assert.match(no.err + no.out, /Sending to the domek\.sh team isn't available yet – run domek bug without --send to open a GitHub issue\./);
    assert.equal(s.reqs.length, n, 'nothing posted');
    const help = await run(['bug', '--help'], off);
    assert.doesNotMatch(help.out, /--send/);
    assert.match((await run(['bug', '--help'])).out, /--send/);
  } finally {
    clearInterval(keep);
    await s.close();
  }
});
