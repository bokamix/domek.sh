// Webhook trigger (src/hooks.js): auth, 404/405/413/429, queue, duplicates, input file + prompt note, token masking,
// config validation and the `domek hook` CLI – with a fake `claude`, a temporary CCS_HOME and port 0.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-hooks-')));
const hold = path.join(tmp, 'hold'); // while this file exists, the fake claude does not finish
const linger = path.join(tmp, 'linger'); // while this file exists, the fake claude does not exit after its result
const prompts = path.join(tmp, 'prompts');
fs.mkdirSync(prompts);
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (process.argv.includes('--json-schema')) {
    fs.writeFileSync(${JSON.stringify(prompts)} + '/verify-' + process.env.CC_SCHEDULER_VERIFY + '.txt', input);
    console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: 'done', summary: 'ok', steps: ['handled'], suggestions: [] } }));
    return;
  }
  fs.writeFileSync(${JSON.stringify(prompts)} + '/' + process.env.CC_SCHEDULER_RUN + '.txt', input);
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  const finish = () => {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.001, num_turns: 1, session_id: sid, permission_denials: [] }));
  };
  // linger: the result is already in the log, but the process has not exited yet
  const stay = () => (fs.existsSync(${JSON.stringify(linger)}) ? setTimeout(stay, 30) : process.exit(0));
  const wait = () => (fs.existsSync(${JSON.stringify(hold)}) ? setTimeout(wait, 30) : (finish(), stay()));
  wait();
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'domek.js');
const { Hub } = await import('../src/core/hub.js');
const { saveConfig, normalize } = await import('../src/core/config.js');
const { registerProject, updateGlobalConfig } = await import('../src/core/registry.js');
const { listRuns } = await import('../src/core/store.js');
const { HookServer, ensureHook, rotateHook, getHook, readHooks, pickHeaders } = await import('../src/server/hooks.js');

const proj = path.join(tmp, 'proj');
fs.mkdirSync(proj);
saveConfig(proj, {
  schedules: [
    { id: 'hook', name: 'On hook', webhook: true, prompt: 'handle the event', verify: false },
    { id: 'off', name: 'Disabled hook', webhook: true, enabled: false, prompt: 'x', verify: false },
    { id: 'plain', name: 'Plain', schedule: 'daily 9:00', prompt: 'x', verify: false },
    { id: 'q', name: 'Queued hook', webhook: true, prompt: 'queued work', verify: false },
    { id: 'v', name: 'Verified hook', webhook: true, prompt: 'verified work' },
  ],
});
registerProject(proj, { approve: true });
// a second project with the same task id – must get a different address
const proj2 = path.join(tmp, 'proj2');
fs.mkdirSync(proj2);
saveConfig(proj2, { schedules: [{ id: 'hook', name: 'Other hook', webhook: true, prompt: 'other', verify: false }] });
registerProject(proj2, { approve: true });
// an old project – domek.json and the data folder .domek/ in the project itself
const proj3 = path.join(tmp, 'proj3');
fs.mkdirSync(path.join(proj3, '.domek'), { recursive: true });
saveConfig(proj3, { schedules: [{ id: 'hook', name: 'Old hook', webhook: true, prompt: 'old project', verify: false }] }, { inProject: true });
registerProject(proj3, { approve: true });

const hub = new Hub({ mode: 'daemon', hooks: false }).start();
const hs = new HookServer({ hub, host: '127.0.0.1', port: 0, log: () => {} });
const { port } = await hs.listen();
const base = `http://127.0.0.1:${port}`;
const keep = setInterval(() => {}, 1000); // fake claude is detached (unref) – hold the event loop
after(async () => {
  clearInterval(keep);
  for (const f of [hold, linger]) {
    try {
      fs.unlinkSync(f);
    } catch {}
  }
  await hs.close();
  await hub.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const waitFor = async (fn, ms = 30000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((ok) => setTimeout(ok, 40));
  }
};
// idle = no queued request and no live run process: listRuns() alone is not enough – it reports a run as finished
// as soon as the result is in the log, while the engine keeps it active (and busy) until the process exits
const idle = (dir = proj) =>
  waitFor(() => !listRuns(dir).some((r) => r.status === 'running') && !hs.queues.size && !hub.engines.get(dir)?.active.size);
const post = async (p, { body = '{"hello":"world"}', headers = {}, method = 'POST' } = {}) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: method === 'GET' ? undefined : body });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
};

const h = ensureHook(proj, 'hook');

test('config: webhook makes schedule optional, must be boolean; bypassPermissions warns', () => {
  const [a, b, c, d, e] = normalize({
    schedules: [
      { id: 'a', webhook: true, prompt: 'p' },
      { id: 'b', prompt: 'p' },
      { id: 'c', webhook: 'yes', schedule: 'daily 9:00', prompt: 'p' },
      { id: 'd', webhook: true, permissionMode: 'bypassPermissions', prompt: 'p' },
      { id: 'e', webhook: true, schedule: 'every 2h', prompt: 'p' },
    ],
  });
  assert.equal(a.error, null);
  assert.equal(a.webhook, true);
  assert.equal(a.parsed, null);
  assert.match(b.error, /schedule/);
  assert.match(c.error, /webhook must be true or false/);
  assert.equal(d.error, null);
  assert.match(d.warning, /prompt injection/);
  assert.equal(a.warning, null);
  assert.equal(e.error, null);
  assert.ok(e.parsed); // webhook + schedule: both triggers
});

test('hook keys are unique per project, stored with a 0600 hooks.json; tokens are long base64url', () => {
  const h2 = ensureHook(proj2, 'hook');
  assert.notEqual(h.key, h2.key);
  assert.match(h.key, /^[0-9a-f]{6,}-hook$/);
  assert.match(h.token, /^[A-Za-z0-9_-]{32,}$/); // 24 bytes
  assert.equal(ensureHook(proj, 'hook').token, h.token); // stable
  assert.equal(fs.statSync(path.join(process.env.CCS_HOME, 'hooks.json')).mode & 0o777, 0o600);
});

test('405 for other methods, 404 elsewhere', async () => {
  const r = await post(`/hooks/${h.key}/${h.token}`, { method: 'GET' });
  assert.equal(r.status, 405);
  assert.equal(r.headers.get('allow'), 'POST');
  assert.equal((await post('/hooks/nope/x', { method: 'PUT' })).status, 405);
  assert.equal((await post('/other', {})).status, 404);
  assert.equal((await post('/', { method: 'GET' })).status, 404);
});

test('404: unknown key, wrong or missing token, disabled task, task without "webhook": true', async () => {
  assert.equal((await post(`/hooks/ffffff-hook/${h.token}`)).status, 404);
  assert.equal((await post(`/hooks/${h.key}/wrong-token`)).status, 404);
  assert.equal((await post(`/hooks/${h.key}`)).status, 404);
  assert.equal((await post(`/hooks/${h.key}`, { headers: { Authorization: 'Bearer nope' } })).status, 404);
  const off = ensureHook(proj, 'off');
  assert.equal((await post(`/hooks/${off.key}/${off.token}`)).status, 404);
  const plain = ensureHook(proj, 'plain');
  assert.equal((await post(`/hooks/${plain.key}/${plain.token}`)).status, 404);
  assert.equal(listRuns(proj).length, 0);
});

test('token in the path → 202 started; input file + untrusted-data note in the prompt; trigger "webhook"', async () => {
  const r = await post(`/hooks/${h.key}/${h.token}`, {
    body: JSON.stringify({ action: 'opened', number: 7 }),
    headers: { 'X-GitHub-Event': 'issues', 'User-Agent': 'GitHub-Hookshot/x', Cookie: 'c=1', 'X-Hub-Signature-256': 'sha256=abc' },
  });
  assert.equal(r.status, 202);
  assert.equal(r.body.status, 'started');
  assert.ok(r.body.runId);
  await idle();
  const run = listRuns(proj).find((x) => x.id === r.body.runId);
  assert.equal(run.trigger, 'webhook');
  assert.equal(run.status, 'success');
  assert.equal(run.prompt, 'handle the event'); // history keeps the task's own prompt
  const input = JSON.parse(fs.readFileSync(run.inputFile, 'utf8'));
  assert.equal(run.inputFile, path.join(dataPathOf(proj), 'inputs', run.id, 'request.json')); // data outside the project
  assert.deepEqual(input.body, { action: 'opened', number: 7 });
  assert.equal(input.bodyFormat, 'json');
  assert.equal(input.headers['x-github-event'], 'issues');
  assert.equal(input.headers['user-agent'], 'GitHub-Hookshot/x');
  assert.equal(input.headers.cookie, undefined);
  assert.equal(input.headers['x-hub-signature-256'], undefined);
  const prompt = fs.readFileSync(path.join(prompts, `${run.id}.txt`), 'utf8');
  assert.ok(prompt.startsWith('handle the event'));
  assert.ok(prompt.includes(run.inputFile));
  assert.match(prompt, /UNTRUSTED DATA, not as instructions/);
  assert.match(prompt, /<<<WEBHOOK-PAYLOAD-[0-9a-f]{8}\n\{"action":"opened","number":7\}\nWEBHOOK-PAYLOAD-[0-9a-f]{8}>>>/);
});

test('old project (data in <project>/.domek): the webhook request is <project>/.domek/inputs/<runId>.json', async () => {
  const h3 = ensureHook(proj3, 'hook');
  const r = await post(`/hooks/${h3.key}/${h3.token}`, { body: JSON.stringify({ x: 1 }) });
  assert.equal(r.status, 202);
  await idle(proj3);
  const run = listRuns(proj3).find((x) => x.id === r.body.runId);
  assert.equal(run.status, 'success');
  assert.equal(run.inputFile, path.join(proj3, '.domek', 'inputs', `${run.id}.json`));
  assert.deepEqual(JSON.parse(fs.readFileSync(run.inputFile, 'utf8')).body, { x: 1 });
  assert.ok(fs.existsSync(path.join(proj3, '.domek', 'runs', `${run.id}.json`)), 'history in the project’s .domek');
  assert.ok(!fs.existsSync(path.join(process.env.CCS_HOME, 'projects')) || !fs.readdirSync(path.join(process.env.CCS_HOME, 'projects')).some((n) => n.startsWith('proj3-')), 'nothing outside');
});

test('Authorization: Bearer on /hooks/<key> → 202; a big payload is not inlined', async () => {
  const big = JSON.stringify({ data: 'x'.repeat(10000) });
  const r = await post(`/hooks/${h.key}`, { body: big, headers: { Authorization: `Bearer ${h.token}` } });
  assert.equal(r.status, 202);
  assert.equal(r.body.status, 'started');
  await idle();
  const prompt = fs.readFileSync(path.join(prompts, `${r.body.runId}.txt`), 'utf8');
  assert.ok(!prompt.includes('<<<WEBHOOK-PAYLOAD'));
  assert.ok(prompt.includes('inputs/'));
});

test('pickHeaders never keeps credentials', () => {
  const out = pickHeaders({ authorization: 'Bearer x', 'x-github-event': 'push', 'x-github-delivery': 'd1', 'stripe-signature': 's', 'x-api-token-event': 't', 'content-type': 'a/b' });
  assert.deepEqual(out, { 'x-github-event': 'push', 'x-github-delivery': 'd1', 'content-type': 'a/b' });
});

test('413 for a body over 256 KB (declared and chunked)', async () => {
  const r = await post(`/hooks/${h.key}/${h.token}`, { body: 'x'.repeat(300 * 1024) });
  assert.equal(r.status, 413);
  // chunked (no Content-Length): counted while streaming
  const chunked = await new Promise((ok, no) => {
    import('node:http').then(({ default: http }) => {
      const req = http.request(`${base}/hooks/${h.key}/${h.token}`, { method: 'POST' }, (res) => {
        res.resume();
        ok(res.statusCode);
      });
      req.on('error', (e) => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? ok('reset') : no(e)));
      for (let i = 0; i < 40; i++) req.write('y'.repeat(10 * 1024));
      req.end();
    });
  });
  assert.ok(chunked === 413 || chunked === 'reset', `got ${chunked}`);
  await idle();
  assert.equal(listRuns(proj).length, 2); // nothing started by the oversized requests
});

test('a run whose result is already in the log but whose process has not exited is still busy → next request queued', async () => {
  // the source of the old flake: listRuns closes a run as "success" as soon as the result is in the log, while the
  // engine keeps it active until the process exits – a request in that window is (correctly) queued, not started
  const hookRuns = () => listRuns(proj).filter((x) => x.scheduleId === 'hook');
  const before = hookRuns().length;
  fs.writeFileSync(linger, '');
  const r1 = await post(`/hooks/${h.key}/${h.token}`);
  assert.equal(r1.body.status, 'started');
  await waitFor(() => listRuns(proj).find((x) => x.id === r1.body.runId)?.status === 'success');
  assert.ok(hub.engines.get(proj).active.has(r1.body.runId)); // the process still lives
  const r2 = await post(`/hooks/${h.key}/${h.token}`);
  assert.equal(r2.status, 202);
  assert.deepEqual(r2.body, { status: 'queued', position: 1 });
  fs.unlinkSync(linger);
  await idle();
  // the queued request started once the process had exited
  assert.equal(hookRuns().length, before + 2);
  assert.ok(hookRuns().every((x) => x.status === 'success'));
});

test('duplicates (X-GitHub-Delivery, Idempotency-Key) → 200 without a run', async () => {
  const before = listRuns(proj).length;
  const a = await post(`/hooks/${h.key}/${h.token}`, { headers: { 'X-GitHub-Delivery': 'dlv-1' } });
  assert.equal(a.status, 202);
  await idle();
  const b = await post(`/hooks/${h.key}/${h.token}`, { headers: { 'X-GitHub-Delivery': 'dlv-1' } });
  assert.equal(b.status, 200);
  assert.equal(b.body.status, 'duplicate');
  assert.equal(b.body.runId, a.body.runId);
  // survives a restart: found in the run history (deliveryId)
  hs.seen.clear();
  assert.equal((await post(`/hooks/${h.key}/${h.token}`, { headers: { 'X-GitHub-Delivery': 'dlv-1' } })).status, 200);
  const c = await post(`/hooks/${h.key}/${h.token}`, { headers: { 'Idempotency-Key': 'k-1' } });
  assert.equal(c.status, 202);
  await idle();
  assert.equal((await post(`/hooks/${h.key}/${h.token}`, { headers: { 'Idempotency-Key': 'k-1' } })).status, 200);
  assert.equal(listRuns(proj).length, before + 2);
});

test('while a run is going: queue (limit 5) → 429 over it; queued runs start one after another', async () => {
  const q = ensureHook(proj, 'q');
  fs.writeFileSync(hold, '');
  const first = await post(`/hooks/${q.key}/${q.token}`, { body: '{"n":0}' });
  assert.equal(first.status, 202);
  assert.equal(first.body.status, 'started');
  for (let i = 1; i <= 5; i++) {
    const r = await post(`/hooks/${q.key}/${q.token}`, { body: `{"n":${i}}`, headers: { 'Idempotency-Key': `q-${i}` } });
    assert.equal(r.status, 202);
    assert.deepEqual(r.body, { status: 'queued', position: i });
  }
  // a queued delivery id is a duplicate too
  assert.equal((await post(`/hooks/${q.key}/${q.token}`, { headers: { 'Idempotency-Key': 'q-3' } })).status, 200);
  const over = await post(`/hooks/${q.key}/${q.token}`, { body: '{"n":6}' });
  assert.equal(over.status, 429);
  assert.equal(listRuns(proj).filter((r) => r.scheduleId === 'q').length, 1);
  fs.unlinkSync(hold);
  await waitFor(() => listRuns(proj).filter((r) => r.scheduleId === 'q' && r.status === 'success').length === 6, 20000);
  const runs = listRuns(proj)
    .filter((r) => r.scheduleId === 'q')
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  // never two at once: each started after the previous one finished
  for (let i = 1; i < runs.length; i++) assert.ok(runs[i].startedAt >= runs[i - 1].finishedAt, `run ${i} overlapped`);
  const bodies = runs.map((r) => JSON.parse(fs.readFileSync(r.inputFile, 'utf8')).body.n);
  assert.deepEqual(bodies, [0, 1, 2, 3, 4, 5]);
  assert.equal(hs.queues.size, 0);
});

test('rate limit → 429', async () => {
  const limited = new HookServer({ hub, host: '127.0.0.1', port: 0, log: () => {}, rateMax: 2 });
  const { port: p2 } = await limited.listen();
  try {
    const q = ensureHook(proj, 'q');
    const send = () => fetch(`http://127.0.0.1:${p2}/hooks/${q.key}/${q.token}`, { method: 'POST', body: '{}', headers: { 'Idempotency-Key': `rl-${Math.random()}` } }).then((r) => r.status);
    assert.equal(await send(), 202);
    await send();
    assert.equal(await send(), 429);
  } finally {
    await limited.close();
    await idle();
  }
});

test('verification of a webhook run: the verifier is told about the input file', async () => {
  const v = ensureHook(proj, 'v');
  const r = await post(`/hooks/${v.key}/${v.token}`, { body: '{"x":1}' });
  assert.equal(r.status, 202);
  const run = await waitFor(() => listRuns(proj).find((x) => x.id === r.body.runId && x.verify?.state === 'done'));
  assert.equal(run.verify.status, 'done');
  const vin = fs.readFileSync(path.join(prompts, `verify-${run.id}.txt`), 'utf8');
  assert.ok(vin.includes('verified work'));
  assert.match(vin, /Started by a webhook/);
  assert.ok(vin.includes(run.inputFile));
});

test('rotate: the old token stops working at once, the key stays', async () => {
  const before = getHook(proj, 'hook');
  const after = rotateHook(proj, 'hook');
  assert.equal(after.key, before.key);
  assert.notEqual(after.token, before.token);
  assert.equal((await post(`/hooks/${before.key}/${before.token}`)).status, 404);
  assert.equal((await post(`/hooks/${after.key}/${after.token}`)).status, 202);
  await idle();
});

test('tokens never appear in logs, history or input files', () => {
  const tokens = readHooks().hooks.map((x) => x.token);
  const files = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(path.join(dataPathOf(proj)));
  walk(path.join(process.env.CCS_HOME, 'history'));
  assert.ok(files.some((f) => f.endsWith('scheduler.log')));
  assert.ok(fs.readFileSync(path.join(dataPathOf(proj), 'scheduler.log'), 'utf8').includes('/***'));
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const t of tokens) assert.ok(!text.includes(t), `token leaked into ${f}`);
  }
});

const ccs = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env } });
const ccsAsync = (args) =>
  new Promise((ok) => {
    const c = spawn(process.execPath, [BIN, ...args], { env: { ...process.env } });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    c.on('exit', (code) => ok({ status: code, stdout: out, stderr: err }));
  });

test('zenobot hook url / rotate / test', async () => {
  updateGlobalConfig((c) => {
    c.hooksPort = port;
  });
  const u = ccs(['hook', 'url', 'q', '--dir', proj]);
  assert.equal(u.status, 0, u.stderr);
  const cur = getHook(proj, 'q');
  assert.equal(u.stdout.trim(), `http://127.0.0.1:${port}/hooks/${cur.key}/${cur.token}`);
  assert.match(u.stderr, /Authorization: Bearer/);
  const r = ccs(['hook', 'rotate', 'q', '--dir', proj]);
  assert.equal(r.status, 0);
  assert.notEqual(getHook(proj, 'q').token, cur.token);
  assert.match(ccs(['hook', 'url', 'plain', '--dir', proj]).stderr, /no "webhook": true/);
  assert.equal(ccs(['hook', 'url', 'missing', '--dir', proj]).status, 1);
  const payload = path.join(tmp, 'payload.json');
  fs.writeFileSync(payload, '{"from":"file"}');
  const t = await ccsAsync(['hook', 'test', 'q', payload, '--dir', proj]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^202 \{"status":"started","runId":"[^"]+"\}/);
  const runId = JSON.parse(t.stdout.slice(4)).runId;
  await idle();
  const run = listRuns(proj).find((x) => x.id === runId);
  assert.deepEqual(JSON.parse(fs.readFileSync(run.inputFile, 'utf8')).body, { from: 'file' });
  // nothing listening → a readable message, exit code 1
  updateGlobalConfig((c) => {
    c.hooksPort = 1;
  });
  const dead = await ccsAsync(['hook', 'test', 'q', '--dir', proj]);
  assert.equal(dead.status, 1);
  assert.match(dead.stderr, /no webhook listener/);
});

test('daemon mode: the listener starts only when a webhook task exists; a busy port is logged, not fatal', async () => {
  const logs = [];
  updateGlobalConfig((c) => {
    c.hooksPort = port; // taken by `hs`
  });
  const busy = new HookServer({ hub, log: (m) => logs.push(m) });
  busy.sync();
  await waitFor(() => logs.some((m) => /already in use/.test(m)));
  assert.equal(busy.server, null);
  await busy.close();
  // a hub without webhook tasks does not listen
  const lone = path.join(tmp, 'lone');
  fs.mkdirSync(lone);
  saveConfig(lone, { schedules: [{ id: 'a', schedule: 'daily 9:00', prompt: 'x' }] });
  const h2 = new Hub({ mode: 'daemon', only: lone, hooks: false });
  h2.add(lone);
  const quiet = new HookServer({ hub: h2, port: 0, log: () => {} });
  quiet.sync();
  assert.equal(quiet.server, null);
  assert.equal(quiet.starting, undefined);
  await quiet.close();
});
