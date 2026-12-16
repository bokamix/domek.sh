// Telegram as a channel of Inbox events (src/telegram.js) – against a FAKE Bot API (a local HTTP server; never
// api.telegram.org): settings (the bot token never comes back), pairing by /start <code> (wrong / group / expired /
// stranger), the message (short, no secrets, buttons as one-time callback ids), and the whole path through domek serve:
// long polling → pairing → a terminal approval → a stranger's tap refused → the owner's Approve decides it, the message
// is edited; a question answered by a reply. Temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-tg-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const BOT = '123456789:AAHfakeTokenForTestsOnly_abcdefghijkl';
const OTHER_BOT = '987654321:BBHanotherFakeTokenForTests_abcdefghij';

/** A fake Bot API: records calls; getUpdates answers queued updates (after offset) or empty after a short hold. */
async function fakeTelegram() {
  const calls = [];
  const updates = [];
  let msgId = 100;
  let nextUpdate = 1;
  const waiting = new Set();
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url) || [];
      const token = m[1];
      const method = m[2];
      const body = b ? JSON.parse(b) : {};
      const send = (code, j) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(j));
      };
      calls.push({ token, method, body });
      if (token !== BOT && token !== OTHER_BOT) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' });
      if (method === 'getMe') return send(200, { ok: true, result: { id: 1, is_bot: true, username: token === BOT ? 'zeno_test_bot' : 'other_bot' } });
      if (method === 'sendMessage') return send(200, { ok: true, result: { message_id: ++msgId, chat: { id: body.chat_id }, text: body.text, reply_markup: body.reply_markup } });
      if (method === 'getUpdates') {
        const answer = () => send(200, { ok: true, result: updates.filter((u) => u.update_id >= (body.offset || 0)) });
        if (updates.some((u) => u.update_id >= (body.offset || 0))) return answer();
        const w = () => (waiting.delete(w), clearTimeout(t), answer());
        const t = setTimeout(w, 150);
        waiting.add(w);
        return;
      }
      return send(200, { ok: true, result: true });
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return {
    calls,
    url: `http://127.0.0.1:${srv.address().port}`,
    push(u) {
      updates.push({ update_id: nextUpdate++, ...u });
      for (const w of [...waiting]) w();
    },
    of: (method) => calls.filter((c) => c.method === method),
    close: () => new Promise((ok) => (srv.closeAllConnections?.(), srv.close(ok))),
  };
}
const until = async (fn, ms = 8000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 30));
  }
};

const fake = await fakeTelegram();
after(() => fake.close());
process.env.CCS_TELEGRAM_API = fake.url;
const tg = await import('../src/notify/telegram.js');
const { itemEvent } = await import('../src/notify/inbox-events.js');
const { updateGlobalConfig } = await import('../src/core/registry.js');
const reset = () => updateGlobalConfig((g) => (delete g.telegram, g));

const OWNER = 555001;
const STRANGER = 777002;
const privMsg = (from, text, extra = {}) => ({ message: { message_id: 1, from: { id: from, username: from === OWNER ? 'owner' : 'stranger', first_name: 'X' }, chat: { id: from, type: 'private' }, text, ...extra } });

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

test('message: short, no secrets, Approve | Deny as one-time callback ids ≤ 64 bytes, link with a base URL, reply hint for questions', () => {
  const it = approvalItem('API_KEY=sk-live-abcdef1234567890 curl -H "Authorization: Bearer abcdefgh12345678" https://x.example/v1 --token ghp_ABCDEFGHIJKLMNOP1234567890');
  const tokens = [];
  const mint = (k, act) => (tokens.push({ k, act }), 'T'.repeat(43));
  const m = tg.buildTelegram(itemEvent(it), it, { baseUrl: 'http://100.64.0.1:7788', mint });
  assert.doesNotMatch(m.text, /sk-live|abcdefgh12345678|ghp_/);
  assert.match(m.text, /Approval: Bash: curl/);
  const kb = m.reply_markup.inline_keyboard;
  assert.deepEqual(kb[0].map((b) => b.text), ['Approve', 'Deny']);
  assert.ok(kb[0].every((b) => Buffer.byteLength(b.callback_data) <= 64));
  assert.match(kb[1][0].url, /^http:\/\/100\.64\.0\.1:7788\/#open\//); // the window of that terminal
  assert.equal(m.replies, false); // an approval: only its buttons decide it
  assert.doesNotMatch(m.text, /Reply to this/);
  // a question with 5 options: a row per option (more than ntfy's 3), and a text reply answers it
  const q = { type: 'question', key: 'question:t-0123456789ab:q1', dir: '/p/shop', project: 'shop', source: { kind: 'terminal', title: 'T', agent: 'claude' }, termKey: 't-0123456789ab', requestId: 'q1', what: 'Which?', question: { id: 'q1', questions: [{ question: 'Which?', choices: ['a', 'b', 'c', 'd', 'e'], multi: false }] } };
  const mq = tg.buildTelegram(itemEvent(q), q, { mint });
  assert.equal(mq.reply_markup.inline_keyboard.length, 5);
  assert.equal(mq.replies, true);
  assert.match(mq.text, /Reply to this message/);
});

test('settings: token checked with getMe, never returned; a new bot unpairs; garbage refused', async () => {
  reset();
  assert.equal((await tg.setTelegramSettings({ token: 'nope' })).ok, false);
  const bad = await tg.setTelegramSettings({ token: '111111111:CCHunknownTokenNotKnownByTheFake_abcd' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /does not know/);
  assert.ok(!bad.error.includes('CCHunknown'));
  const s = await tg.setTelegramSettings({ token: BOT, baseUrl: 'http://100.64.0.1:7788/?token=x' });
  assert.equal(s.ok, true);
  assert.equal(s.bot, 'zeno_test_bot');
  assert.equal(s.hasToken, true);
  assert.equal(s.baseUrl, 'http://100.64.0.1:7788'); // never the ?token= of a pairing link
  assert.ok(!JSON.stringify(s).includes(BOT));
  assert.ok(!JSON.stringify(tg.telegramSettings()).includes(BOT));
  const cfgFile = path.join(process.env.CCS_HOME, 'config.json');
  assert.equal(fs.statSync(cfgFile).mode & 0o077, 0); // 0600
  updateGlobalConfig((g) => ((g.telegram.chatId = OWNER), (g.telegram.userId = OWNER), (g.telegram.name = '@owner'), g));
  assert.ok(tg.telegramSettings().paired);
  const o = await tg.setTelegramSettings({ token: OTHER_BOT });
  assert.equal(o.bot, 'other_bot');
  assert.equal(o.paired, null);
  const off = await tg.setTelegramSettings({ token: '' });
  assert.equal(off.hasToken, false);
});

test('pairing: wrong code counted, group refused, stranger ignored, the right code pairs; 5 wrong kill the code', async () => {
  reset();
  await tg.setTelegramSettings({ token: BOT });
  const decided = [];
  const ch = tg.createTelegram({ getItem: () => null, deps: { termDecide: (...a) => (decided.push(a), { ok: true }) } });
  // no pairing open: a /start only gets a hint
  const before = fake.of('sendMessage').length;
  await ch.handleUpdate(privMsg(STRANGER, '/start ABCDEFGH'));
  assert.match(fake.of('sendMessage').at(-1).body.text, /No pairing is open/);
  const p = tg.telegramPair();
  assert.equal(p.ok, true);
  assert.match(p.pairing.code, /^[A-Z2-9]{8}$/);
  assert.equal(p.pairing.link, `https://t.me/zeno_test_bot?start=${p.pairing.code}`);
  await ch.handleUpdate(privMsg(STRANGER, '/start WRONGCOD'));
  assert.match(fake.of('sendMessage').at(-1).body.text, /Wrong or expired/);
  // the right code in a group: refused
  await ch.handleUpdate({ message: { message_id: 2, from: { id: OWNER }, chat: { id: -100123, type: 'group' }, text: `/start ${p.pairing.code}` } });
  assert.match(fake.of('sendMessage').at(-1).body.text, /private chat/);
  assert.equal(tg.telegramSettings().paired, null);
  // the right code (lower case is fine) in the owner's private chat
  await ch.handleUpdate(privMsg(OWNER, `/start ${p.pairing.code.toLowerCase()}`));
  const s = tg.telegramSettings();
  assert.deepEqual(s.paired, { name: '@owner' });
  assert.equal(s.pairing, null);
  assert.equal(s.enabled, true);
  assert.match(fake.of('sendMessage').at(-1).body.text, /Paired with domek\.sh/);
  // a stranger's plain message and a stranger's reply: no answer at all
  const n = fake.of('sendMessage').length;
  await ch.handleUpdate(privMsg(STRANGER, 'hello'));
  await ch.handleUpdate(privMsg(STRANGER, 'allow', { reply_to_message: { message_id: 101 } }));
  assert.equal(fake.of('sendMessage').length, n);
  assert.ok(n > before);
  // a new pairing: five wrong codes and it is gone (the right one does not work any more)
  const p2 = tg.telegramPair();
  for (let i = 0; i < 5; i++) await ch.handleUpdate(privMsg(STRANGER, '/start ZZZZZZZZ'));
  assert.equal(tg.telegramSettings().pairing, null);
  await ch.handleUpdate(privMsg(STRANGER, `/start ${p2.pairing.code}`));
  assert.deepEqual(tg.telegramSettings().paired, { name: '@owner' }); // still the owner
  // an expired code
  tg.telegramPair({ now: Date.now() - tg.PAIR_TTL_MS - 1000 });
  assert.equal(tg.telegramSettings().pairing, null);
  // Unpair: nothing is sent any more
  assert.equal(tg.telegramUnpair().paired, null);
  const it = approvalItem('ls');
  assert.equal(await ch.onEvent(itemEvent(it)), null);
  assert.equal(decided.length, 0);
});

test('callbacks and replies: only the paired user; Approve once (Deny after it refused); text never decides an approval', async () => {
  reset();
  await tg.setTelegramSettings({ token: BOT });
  updateGlobalConfig((g) => Object.assign(g.telegram, { chatId: OWNER, userId: OWNER, name: '@owner', enabled: true }) && g);
  const it = approvalItem('npm test');
  const decided = [];
  const live = new Set([it.key]);
  const ch = tg.createTelegram({ getItem: (k) => (live.has(k) ? it : null), deps: { termDecide: (...a) => (decided.push(a), live.delete(it.key), { ok: true }) } });
  const r = await ch.onEvent(itemEvent(it));
  assert.equal(r.ok, true);
  const sentMsg = r.result;
  const [approve, deny] = sentMsg.reply_markup.inline_keyboard[0];
  const cb = (from, data) => ({ callback_query: { id: `cq${Math.random()}`, from: { id: from }, data, message: { ...sentMsg, chat: { id: OWNER, type: 'private' } } } });
  await ch.handleUpdate(cb(STRANGER, approve.callback_data));
  assert.equal(decided.length, 0);
  assert.match(fake.of('answerCallbackQuery').at(-1).body.text, /Not allowed/);
  // a text reply to an approval: refused
  await ch.handleUpdate(privMsg(OWNER, 'yes', { reply_to_message: { message_id: sentMsg.message_id } }));
  assert.equal(decided.length, 0);
  await ch.handleUpdate(cb(OWNER, approve.callback_data));
  assert.deepEqual(decided, [[it.termKey, it.requestId, 'allow']]);
  const ed = fake.of('editMessageText').at(-1).body;
  assert.equal(ed.message_id, sentMsg.message_id);
  assert.match(ed.text, /✓ Approved from Telegram$/);
  assert.equal(ed.reply_markup, undefined); // the buttons are gone
  assert.equal(fake.of('answerCallbackQuery').at(-1).body.text, 'Approved.');
  await ch.handleUpdate(cb(OWNER, deny.callback_data));
  assert.match(fake.of('answerCallbackQuery').at(-1).body.text, /already used/);
  assert.equal(decided.length, 1);
});

test('zenobot serve: no token → no request to Telegram; pairing by long polling; approval tapped; question answered by a reply', async () => {
  reset();
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { startServer } = await import('../src/server/serve.js');
  const ap = await import('../src/guards/approve.js');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'proj-')));
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'tg-test-token-1234567890';
  const n0 = fake.calls.length;
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN, localSocket: false });
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const call = async (name, args) => (await (await fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) })).json()).result;
    await call('active', []); // the baseline
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fake.calls.length, n0); // no bot token: not one request
    const s = await call('setTelegramSettings', [{ token: BOT, baseUrl: base }]);
    assert.equal(s.ok, true);
    assert.ok(!JSON.stringify(s).includes(BOT));
    const p = await call('telegramPair', []);
    assert.ok(!JSON.stringify(p).includes(BOT));
    await until(() => fake.of('getUpdates').length > 0); // the poller is up
    fake.push(privMsg(OWNER, `/start ${p.pairing.code}`));
    await until(async () => (await call('telegramSettings', [])).paired);
    // the "Paired" confirmation is sent after `paired` is saved: wait for THIS test's one (an earlier test sent one too),
    // or on a slower machine it lands among the two messages below
    await until(() => fake.calls.slice(n0).some((c) => c.method === 'sendMessage' && /Paired with/.test(c.body.text)));
    // a terminal approval and a question → two messages
    const key = 't-00000000bbbb';
    ap.writeTerminalHooks(key, { dir, title: 'Deploy' });
    const req = ap.createRequest(key, { tool: 'Bash', input: { command: 'DEPLOY_TOKEN=s3cr3t-value-1234567890 ./deploy.sh --prod' } });
    const q = ap.createRequest(key, { tool: 'AskUserQuestion', input: { questions: [{ question: 'Which env?', options: [{ label: 'staging' }, { label: 'prod' }] }] }, extra: { kind: 'question' } });
    const sentBefore = fake.of('sendMessage').length;
    await call('active', []);
    await until(() => fake.of('sendMessage').length >= sentBefore + 2);
    const msgs = fake.of('sendMessage').slice(sentBefore).map((c) => c.body);
    const ma = msgs.find((m) => /Approval/.test(m.text));
    const mq = msgs.find((m) => /Question/.test(m.text));
    assert.equal(ma.chat_id, OWNER);
    assert.ok(!JSON.stringify(msgs).includes('s3cr3t'));
    assert.ok(!JSON.stringify(fake.calls.map((c) => c.body)).includes(BOT));
    assert.match(ma.text, /deploy\.sh --prod/);
    const kb = ma.reply_markup.inline_keyboard;
    assert.equal(kb.at(-1)[0].url, `${base}/#inbox`);
    const sendResults = fake.of('sendMessage').slice(sentBefore);
    const idOf = (m) => 101 + fake.calls.filter((c) => c.method === 'sendMessage').indexOf(sendResults[msgs.indexOf(m)]);
    const maId = idOf(ma);
    const mqId = idOf(mq);
    const cbq = (from, data, id, m) => ({ callback_query: { id: `cq-${from}-${id}`, from: { id: from }, data, message: { message_id: id, chat: { id: OWNER, type: 'private' }, text: m.text, reply_markup: m.reply_markup } } });
    // a stranger's tap: refused, nothing decided
    fake.push(cbq(STRANGER, kb[0][0].callback_data, maId, ma));
    await until(() => fake.of('answerCallbackQuery').some((c) => c.body.callback_query_id === `cq-${STRANGER}-${maId}`));
    assert.equal(ap.readDecision(key, req.id), null);
    // the owner's Approve
    fake.push(cbq(OWNER, kb[0][0].callback_data, maId, ma));
    await until(() => ap.readDecision(key, req.id));
    assert.equal(ap.readDecision(key, req.id).decision, 'allow');
    await until(() => fake.of('editMessageText').some((c) => c.body.message_id === maId && /✓ Approved from Telegram/.test(c.body.text)));
    // the question: a stranger's reply ignored, the owner's reply = the "Other" answer
    assert.deepEqual(mq.reply_markup.inline_keyboard.slice(0, 2).map((r) => r[0].text), ['staging', 'prod']);
    fake.push(privMsg(STRANGER, 'stranger-text', { reply_to_message: { message_id: mqId } }));
    fake.push(privMsg(OWNER, 'canary please', { reply_to_message: { message_id: mqId, text: mq.text } }));
    await until(() => ap.readDecision(key, q.id));
    assert.deepEqual(ap.readDecision(key, q.id).answers, { 'Which env?': 'canary please' });
    await until(() => fake.of('sendMessage').some((c) => c.body.text === '✓ Answer sent.'));
  } finally {
    clearInterval(keepAlive);
    await srv.close();
  }
});
