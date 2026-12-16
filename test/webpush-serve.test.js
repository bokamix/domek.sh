// Web Push wired into domek serve – the API of Settings (status / subscribe / test / unsubscribe), keys in
// CCS_HOME, a new Inbox event pushed to the device, no push while the device has Zeno focused (pushId + focused in
// `active`). A fake push service on 127.0.0.1 (CCS_WEBPUSH_INSECURE=1 allows its http address), fake `claude`.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-wpserve-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_NO_PTY = '1';
process.env.CCS_NO_UPDATE_CHECK = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CCS_WEBPUSH_INSECURE = '1';

const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
const { b64u } = await import('../src/notify/webpush.js');

const got = [];
const push = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    got.push({ path: req.url, body: Buffer.concat(chunks) });
    res.writeHead(201);
    res.end();
  });
});
await new Promise((r) => push.listen(0, '127.0.0.1', r));

const TOKEN = 'webpush-token-1234567890';
const hub = new Hub({ mode: 'serve' }).start();
const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
after(async () => {
  await srv.close();
  hub.stop?.();
  await new Promise((r) => push.close(r));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const call = async (name, ...args) => {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
  assert.equal(r.status, 200, name);
  return (await r.json()).result;
};
const waitFor = async (fn, n = 150) => {
  const keep = setInterval(() => {}, 50);
  try {
    for (let i = 0; i < n && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
  } finally {
    clearInterval(keep);
  }
};

test('serve: Settings API, keys in CCS_HOME, Inbox event → push, none while focused, test, unsubscribe', async () => {
  assert.ok(!fs.existsSync(path.join(tmp, 'home', 'webpush.json')), 'no keys until push is used');
  const st = await call('webpushStatus', null);
  assert.equal(st.subscribed, false);
  assert.equal(Buffer.from(st.publicKey, 'base64url').length, 65);
  assert.equal(fs.statSync(path.join(tmp, 'home', 'webpush.json')).mode & 0o777, 0o600);

  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const sub = { endpoint: `http://127.0.0.1:${push.address().port}/dev1`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(crypto.randomBytes(16)) } };
  const r = await call('webpushSubscribe', sub, 'https://mac.ts.net/', 'iPhone');
  assert.equal(r.ok, true);
  assert.equal((await call('webpushStatus', r.id)).subscribed, true);

  // the page's poll (also the baseline of the events), then a new approval → one push
  await call('active', {});
  const item = { type: 'approval', key: 'approval:c1:a1', dir: '/p/shop', project: 'shop', source: { kind: 'chat', runId: 'c1', title: 'Chat', agent: 'claude' }, chatId: 'c1', what: 'Edit' };
  srv.inboxEvents.observe([item]);
  await waitFor(() => got.length >= 1);
  assert.equal(got.length, 1);
  assert.equal(got[0].path, '/dev1');

  // the device reports Zeno focused: the next event is not pushed (the page shows it itself)
  await call('active', { pushId: r.id, focused: true });
  srv.inboxEvents.observe([item, { ...item, key: 'approval:c1:a2' }]);
  await waitFor(() => got.length > 1, 25);
  assert.equal(got.length, 1);

  // "Send test": only this device, even focused
  assert.deepEqual(await call('webpushTest', r.id), { ok: true });
  assert.equal(got.length, 2);
  assert.equal((await call('webpushUnsubscribe', r.id)).removed, 1);
  assert.equal((await call('webpushTest', r.id)).ok, false);
});
