// ntfy as a channel of Inbox events (src/ntfy.js) – the message (short, no secrets), the buttons, one-time
// tokens (used / expired / unknown / sibling), the actions they carry out, settings in ~/.domek/config.json, and the
// whole path through domek serve: a pending approval of a terminal → a push to a FAKE ntfy server (local HTTP, never
// ntfy.sh) → its Approve button POSTed without a cookie → the decision is written. Temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-ntfy-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ntfy = await import('../src/notify/ntfy.js');
const { itemEvent } = await import('../src/notify/inbox-events.js');

/** A fake ntfy server: records every published JSON message. */
async function fakeNtfy(status = 200) {
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push({ url: req.url, method: req.method, auth: req.headers.authorization || null, body: b ? JSON.parse(b) : null });
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(status === 200 ? '{"id":"x"}' : '{"error":"forbidden"}');
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { got, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((ok) => srv.close(ok)) };
}
const until = async (fn, ms = 8000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
};

const approvalItem = (cmd) => ({
  type: 'approval',
  key: 'approval:t-0123456789ab:11111111-1111-4111-8111-111111111111',
  dir: '/p/shop',
  project: 'shop',
  source: { kind: 'terminal', pty: 'p1', title: 'Fix login', agent: 'claude' },
  what: 'Bash',
  termKey: 't-0123456789ab',
  requestId: '11111111-1111-4111-8111-111111111111',
  approval: { id: '11111111-1111-4111-8111-111111111111', tool: 'Bash', title: 'Bash', detail: cmd },
});

test('message: short, secrets and env values hidden, click → the PWA, Approve / Deny buttons with one-time tokens', () => {
  const cmd = 'API_KEY=sk-live-abcdef1234567890 SECRET="x y" curl -H "Authorization: Bearer abcdefgh12345678" https://api.example.com/v1/items --token ghp_ABCDEFGHIJKLMNOP1234567890 && echo done';
  const it = approvalItem(cmd);
  const ev = itemEvent(it);
  const minted = [];
  const msg = ntfy.buildMessage(ev, it, { topic: 'zenobot-t', baseUrl: 'http://100.64.0.1:7788', mint: (key, act, group) => (minted.push({ key, act, group }), `tok${minted.length}`) });
  const all = JSON.stringify(msg);
  for (const s of ['sk-live-abcdef1234567890', 'abcdefgh12345678', 'ghp_ABCDEFGHIJKLMNOP1234567890', 'x y', 'API_KEY']) assert.ok(!all.includes(s), `leaked: ${s}`);
  assert.equal(msg.topic, 'zenobot-t');
  assert.equal(msg.title, 'Claude in shop is waiting for you');
  assert.match(msg.message, /^Approval: Bash: curl /);
  assert.ok(msg.message.split('\n')[0].length <= 100);
  assert.match(msg.message, /\nFix login$/);
  assert.equal(msg.priority, 5);
  assert.equal(msg.click, `http://100.64.0.1:7788/${ev.href}`);
  assert.deepEqual(msg.actions, [
    { action: 'http', label: 'Approve', url: 'http://100.64.0.1:7788/ntfy/act/tok1', method: 'POST', clear: true },
    { action: 'http', label: 'Deny', url: 'http://100.64.0.1:7788/ntfy/act/tok2', method: 'POST', clear: true },
  ]);
  assert.deepEqual(minted.map((m) => [m.key, m.act.value]), [[it.key, 'allow'], [it.key, 'deny']]);
  assert.equal(minted[0].group, minted[1].group);
  // no address of the server: no click, no buttons (the phone could not reach them)
  const bare = ntfy.buildMessage(ev, it, { topic: 'zenobot-t', baseUrl: '', mint: () => 'never' });
  assert.equal(bare.click, undefined);
  assert.equal(bare.actions, undefined);
  // a file tool: only the file's name
  assert.equal(ntfy.shortAction({ title: 'Edit', detail: '/Users/me/secret-project/src/app.js', file: true }), 'Edit: app.js');
});

test('buttons: a single question with ≤ 3 options, a choice input ≤ 3 options, nothing else', () => {
  const q = (questions, extra = {}) => ({ type: 'question', key: 'question:t-0123456789ab:r', termKey: 't-0123456789ab', requestId: 'r', question: { id: 'r', questions }, ...extra });
  assert.deepEqual(ntfy.itemButtons(q([{ question: 'Which?', choices: ['A', 'B', 'C'] }])).map((b) => [b.label, b.act.index]), [['A', 0], ['B', 1], ['C', 2]]);
  assert.deepEqual(ntfy.itemButtons(q([{ question: 'Which?', choices: ['A', 'B', 'C', 'D'] }])), []);
  assert.deepEqual(ntfy.itemButtons(q([{ question: 'Which?', choices: ['A', 'B'], multi: true }])), []);
  assert.deepEqual(ntfy.itemButtons(q([{ question: 'One?', choices: ['A'] }, { question: 'Two?', choices: ['B'] }])), []);
  assert.deepEqual(ntfy.itemButtons(q([{ question: 'Name?', choices: null }])), []);
  // a Hermes / agy question of a live PTY (no hook): still buttons (answered through the PTY)
  assert.equal(ntfy.itemButtons({ type: 'question', source: { pty: 'p1' }, question: { id: 'q1', questions: [{ question: 'Go?', choices: ['yes', 'no'] }] } }).length, 2);
  assert.deepEqual(ntfy.itemButtons({ type: 'input', runId: 'r1', requestId: 'q', inputType: 'choice', options: ['red', 'blue'] }).map((b) => b.act), [{ kind: 'choice', value: 'red' }, { kind: 'choice', value: 'blue' }]);
  assert.deepEqual(ntfy.itemButtons({ type: 'input', runId: 'r1', requestId: 'q', inputType: 'text' }), []);
  assert.deepEqual(ntfy.itemButtons({ type: 'waiting', source: { pty: 'p1' } }), []);
  // a waiting session: click only, its text shortened and redacted
  const w = { type: 'waiting', key: 'waiting:p1:x', dir: '/p/shop', project: 'shop', source: { kind: 'terminal', pty: 'p1', title: 'T', agent: 'hermes' }, what: 'waits for your answer', text: 'Shall I deploy with TOKEN=abc?' };
  const m = ntfy.buildMessage(itemEvent(w), w, { topic: 't', baseUrl: 'http://h:1', mint: () => 'x' });
  assert.equal(m.actions, undefined);
  assert.match(m.message, /^Waiting: Shall I deploy with TOKEN=…/);
});

test('tokens: one use, the sibling dies with it, expired after 30 min, unknown, garbage', () => {
  let t = 1_000_000;
  const tk = ntfy.createActionTokens({ now: () => t });
  const a = tk.mint('k1', { kind: 'decision', value: 'allow' }, 'g1');
  const d = tk.mint('k1', { kind: 'decision', value: 'deny' }, 'g1');
  const other = tk.mint('k2', { kind: 'decision', value: 'allow' }, 'g2');
  assert.ok(a.length >= 40 && a !== d);
  assert.deepEqual(tk.take(a), { ok: true, key: 'k1', act: { kind: 'decision', value: 'allow' } });
  assert.equal(tk.take(a).code, 409); // used
  assert.equal(tk.take(d).code, 409); // Deny after Approve: refused
  assert.equal(tk.take('A'.repeat(43)).code, 404); // unknown
  assert.equal(tk.take('../../etc').code, 404);
  t += ntfy.ACTION_TTL_MS + 1;
  assert.equal(tk.take(other).code, 410); // expired
});

test('performAction: each kind goes to its own answer; a vanished request or a wrong kind is refused', async () => {
  const calls = [];
  const deps = {
    termDecide: (...a) => (calls.push(['term', ...a]), { ok: true }),
    chatDecide: (...a) => (calls.push(['chat', ...a]), { ok: true }),
    ptyAnswer: (...a) => (calls.push(['pty', ...a]), { ok: true }),
    answerInput: async (...a) => (calls.push(['input', ...a]), { ok: true }),
  };
  const it = approvalItem('ls');
  assert.deepEqual(await ntfy.performAction(it, { kind: 'decision', value: 'allow' }, deps), { ok: true });
  assert.equal((await ntfy.performAction(it, { kind: 'decision', value: 'always' }, deps)).ok, false); // never "always"
  await ntfy.performAction({ type: 'approval', dir: '/p', chatId: 'c1', requestId: 'r' }, { kind: 'decision', value: 'deny' }, deps);
  await ntfy.performAction({ type: 'question', termKey: 't-0123456789ab', requestId: 'r', question: { id: 'r' } }, { kind: 'pick', index: 1 }, deps);
  await ntfy.performAction({ type: 'question', source: { pty: 'p9' }, question: { id: 'q7' } }, { kind: 'pick', index: 0 }, deps);
  await ntfy.performAction({ type: 'input', runId: 'run1', requestId: 'q' }, { kind: 'choice', value: 'red' }, deps);
  assert.deepEqual(calls, [
    ['term', 't-0123456789ab', it.requestId, 'allow'],
    ['chat', '/p', 'c1', 'r', 'deny'],
    ['term', 't-0123456789ab', 'r', { answers: [{ pick: 1 }] }],
    ['pty', 'p9', 'q7', [{ pick: 0 }]],
    ['input', 'run1', 'q', { choice: 'red' }],
  ]);
  assert.equal((await ntfy.performAction(null, { kind: 'decision', value: 'allow' }, deps)).code, 410);
  assert.equal((await ntfy.performAction(it, { kind: 'pick', index: 0 }, deps)).ok, false);
});

test('settings: off by default, nothing written by reading, saved in ~/.domek/config.json, the token never returned', () => {
  const s = ntfy.ntfySettings();
  assert.equal(s.enabled, false);
  assert.equal(s.server, 'https://ntfy.sh');
  assert.match(s.topic, /^domek-[A-Za-z0-9_-]{24}$/);
  assert.equal(s.topicSaved, false);
  assert.notEqual(ntfy.ntfySettings().topic, s.topic); // a fresh suggestion each time until saved
  assert.ok(!fs.existsSync(path.join(process.env.CCS_HOME, 'config.json')));
  assert.match(ntfy.setNtfySettings({ server: 'ftp://x' }).error, /server/);
  assert.match(ntfy.setNtfySettings({ topic: 'a b' }).error, /topic/);
  assert.match(ntfy.setNtfySettings({ baseUrl: 'javascript:alert(1)' }).error, /address/);
  const r = ntfy.setNtfySettings({ enabled: true, server: 'https://ntfy.example.com/', topic: 'zenobot-abc', token: 'tk_secret', baseUrl: 'http://100.64.0.1:7788/?token=SERVE#x' });
  assert.equal(r.ok, true);
  assert.deepEqual([r.enabled, r.server, r.topic, r.topicSaved, r.hasToken, r.baseUrl], [true, 'https://ntfy.example.com', 'zenobot-abc', true, true, 'http://100.64.0.1:7788']);
  assert.ok(!JSON.stringify(r).includes('tk_secret'));
  const file = JSON.parse(fs.readFileSync(path.join(process.env.CCS_HOME, 'config.json'), 'utf8'));
  assert.equal(file.ntfy.token, 'tk_secret');
  assert.ok(!JSON.stringify(file).includes('SERVE')); // the serve token of a pairing link is never kept
  assert.equal(ntfy.setNtfySettings({ server: '' }).server, 'https://ntfy.sh'); // token kept when not sent
  assert.equal(ntfy.ntfyConfig().token, 'tk_secret');
  assert.equal(ntfy.setNtfySettings({ token: '' }).hasToken, false);
  assert.equal(ntfy.setNtfySettings({ enabled: false }).enabled, false);
});

test('channel: disabled → nothing sent; enabled → JSON to the server root with Bearer; test push with a test button', async () => {
  const fake = await fakeNtfy();
  try {
    let cfg = { enabled: false, server: fake.url, topic: 'zenobot-q', token: 'tk', baseUrl: 'http://h:9' };
    const it = approvalItem('npm test');
    const ch = ntfy.createNtfy({ getItem: (k) => (k === it.key ? it : null), deps: {}, config: () => cfg });
    assert.equal(await ch.onEvent(itemEvent(it)), null);
    assert.equal(fake.got.length, 0);
    cfg = { ...cfg, enabled: true };
    assert.deepEqual(await ch.onEvent(itemEvent(it)), { ok: true, status: 200 });
    assert.equal(fake.got[0].url, '/');
    assert.equal(fake.got[0].auth, 'Bearer tk');
    assert.equal(fake.got[0].body.topic, 'zenobot-q');
    assert.equal(fake.got[0].body.actions.length, 2);
    // the test push: unsaved form values, a test button that answers "works" once
    const t = await ch.test({ topic: 'zenobot-other' });
    assert.deepEqual(t, { ok: true, sentTo: `${fake.url}/zenobot-other` });
    const tm = fake.got[1].body;
    assert.equal(tm.topic, 'zenobot-other');
    const tok = tm.actions[0].url.split('/').pop();
    assert.equal((await ch.act(tok)).ok, true);
    assert.ok(ch.status().lastPing);
    assert.equal((await ch.act(tok)).code, 409);
    assert.equal((await ch.test({}, { button: false })).ok, true);
    assert.equal(fake.got[2].body.actions, undefined);
  } finally {
    await fake.close();
  }
  // an error of the server is reported, not thrown
  const bad = await fakeNtfy(403);
  try {
    const r = await ntfy.publish({ server: bad.url, token: '' }, { topic: 'x', message: 'y' });
    assert.equal(r.ok, false);
    assert.match(r.error, /403/);
  } finally {
    await bad.close();
  }
  const down = await ntfy.publish({ server: 'http://127.0.0.1:1', token: '' }, { topic: 'x', message: 'y' });
  assert.equal(down.ok, false);
});

test('zenobot serve: a terminal approval → push to the fake ntfy → Approve without a cookie → decided; replay, Deny, GET refused', async () => {
  const fake = await fakeNtfy();
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { startServer } = await import('../src/server/serve.js');
  const ap = await import('../src/guards/approve.js');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'proj-')));
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'ntfy-test-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN, localSocket: false });
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const call = async (name, args) => (await (await fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) })).json()).result;
    // the settings through the API (the access token stays on the server)
    const s = await call('setNtfySettings', [{ enabled: true, server: fake.url, topic: 'zenobot-serve', token: 'tk2', baseUrl: base }]);
    assert.equal(s.ok, true);
    assert.equal(s.hasToken, true);
    assert.ok(!JSON.stringify(await call('ntfySettings', [])).includes('tk2'));
    await call('active', []); // the baseline (nothing waits yet)
    const key = 't-00000000aaaa';
    ap.writeTerminalHooks(key, { dir, title: 'Deploy' });
    const req = ap.createRequest(key, { tool: 'Bash', input: { command: 'DEPLOY_TOKEN=s3cr3t-value-1234567890 ./deploy.sh --prod' } });
    const q = ap.createRequest(key, { tool: 'AskUserQuestion', input: { questions: [{ question: 'Which env?', options: [{ label: 'staging' }, { label: 'prod' }] }] }, extra: { kind: 'question' } });
    await call('active', []); // a page's poll feeds the events too (the server's own timer would, within 4 s)
    await until(() => fake.got.length >= 2);
    const byKind = Object.fromEntries(fake.got.map((g) => [g.body.message.split(':')[0], g.body]));
    const pa = byKind.Approval;
    assert.equal(pa.topic, 'zenobot-serve');
    assert.equal(fake.got[0].auth, 'Bearer tk2');
    assert.ok(!JSON.stringify(pa).includes('s3cr3t'));
    assert.match(pa.message, /deploy\.sh --prod/);
    assert.equal(pa.click, `${base}/#inbox`); // no PTY id in this terminal's meta → the Inbox
    const [approve, deny] = pa.actions.map((a) => a.url);
    // GET never acts; unknown token; then Approve with no cookie, no Origin, no Authorization
    assert.equal((await fetch(approve)).status, 405);
    assert.equal((await fetch(`${base}/ntfy/act/${'x'.repeat(43)}`, { method: 'POST' })).status, 404);
    const ok = await fetch(approve, { method: 'POST' });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, message: 'Approved.' });
    assert.equal(ap.readDecision(key, req.id).decision, 'allow');
    assert.equal((await fetch(approve, { method: 'POST' })).status, 409); // replay
    assert.equal((await fetch(deny, { method: 'POST' })).status, 409); // the sibling
    assert.equal(ap.readDecision(key, req.id).decision, 'allow');
    // the question: a button per option → the hook's answers
    const pq = byKind.Question;
    assert.deepEqual(pq.actions.map((a) => a.label), ['staging', 'prod']);
    const r2 = await fetch(pq.actions[1].url, { method: 'POST' });
    assert.equal(r2.status, 200);
    assert.deepEqual(ap.readDecision(key, q.id).answers, { 'Which env?': 'prod' });
  } finally {
    clearInterval(keepAlive);
    await srv.close();
    await fake.close();
  }
});
