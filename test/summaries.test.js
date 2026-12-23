// 242: the one generator of summaries (src/notify/summaries.js) – the prompt and result shape, redaction of every
// line, the daily ledger (a cap per kind, the old stale/budget.json kept), the cache, the slots, and the fallback when
// there is no Claude Code. A fake `claude` (CCS_CLAUDE_BIN) logs its stdin; never a real model.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-242-')));
const fake = path.join(tmp, 'fake-claude.mjs');
const log = path.join(tmp, 'model.log');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ model: a[a.indexOf('--model') + 1], budget: a[a.indexOf('--max-budget-usd') + 1], input }) + '\\n');
  const result = input.includes('PLAIN') ? 'Plain text summary.' : JSON.stringify({ summary: 'It wants a decision.', replies: ['Yes', 'yes', 'No'] });
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.002 }));
});
`,
  { mode: 0o755 },
);
Object.assign(process.env, {
  CCS_CLAUDE_BIN: fake,
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
  HERMES_HOME: path.join(tmp, 'no-hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
});
const M = await import('../src/notify/summaries.js');
const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const T0 = Date.parse('2026-12-21T10:00:00Z');
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('the result: JSON (new and the pings\' old shape), plain text, nothing usable', () => {
  const s = M.normalizeSummary({ did: 'Added CSV export.', stopped: 'Tests pass.', asks: '', recommendation: 'close', reply: 'x', why: 'Done.' });
  assert.equal(s.text, 'Added CSV export. Tests pass.');
  assert.equal(s.recommendation, 'close');
  assert.equal(s.reply, '', 'a reply only with the recommendation reply');
  const p = M.normalizeSummary({ summary: 'Wants a decision.', replies: ['Yes', 'YES', '', 'No'] });
  assert.equal(p.text, 'Wants a decision.');
  assert.deepEqual(p.replies, ['Yes', 'No']);
  assert.equal(M.normalizeSummary({ text: 'Plain.' }).text, 'Plain.');
  assert.equal(M.normalizeSummary({}), null);
  assert.equal(M.normalizeSummary(null), null);
  assert.equal(M.normalizeSummary({ recommendation: 'bogus' }), null);
  // the journal's fields: only when the answer has them (the other kinds' results keep their shape)
  assert.ok(!('title' in s) && !('points' in s));
  const j = M.normalizeSummary({ title: ' Login\nform ', summary: 'Added it.', points: ['a', ' ', 'b', 'c', 'd', 'e', 'f', 'g'] });
  assert.equal(j.title, 'Login form');
  assert.deepEqual(j.points, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(M.normalizeSummary({ title: 'Only a title' }).text, 'Only a title');
});

test('redaction: every line, structure kept; the conversation renderer folds tools and redacts', () => {
  const r = M.redactInput('Project: shop\nAGENT: use TOKEN=abc123verysecret now\n\nUSER: Authorization: Bearer sk-abcdefgh12345678');
  assert.equal(r.split('\n').length, 4);
  assert.doesNotMatch(r, /abc123verysecret|sk-abcdefgh12345678/);
  assert.match(r, /^Project: shop/);
  // file paths stay (the model must name the real files); a secret with "/" (long random parts) does not
  const pth = M.redactInput('Edited topics/zadania/242-jeden-generator-podsumowan.md and src/a.js\nkey abcdefghijklmnopqrstuvwxyz0123456789/AbCdEfGhIjKlMnOpQrStUvWx99');
  assert.match(pth, /topics\/zadania\/242-jeden-generator-podsumowan\.md and src\/a\.js/);
  assert.doesNotMatch(pth, /abcdefghijklmnopqrstuvwxyz0123456789/);
  assert.equal(M.redactInput('TOKEN=abc/def'), 'TOKEN=…');
  const c = M.conversationText([
    { role: 'user', text: 'deploy with password=hunter2hunter2' },
    { type: 'tool', name: 'Bash', summary: 'ls' },
    { type: 'tool', name: 'Bash', summary: 'ls -la' },
    { type: 'tool', name: 'Bash', summary: 'pwd' },
    { role: 'assistant', text: 'Done.' },
  ]);
  assert.match(c, /\(\+1 more tool calls\)/);
  assert.doesNotMatch(c, /hunter2/);
});

test('one call through the fake claude: the kind\'s model and cap, the one prompt, redacted input, cost in the ledger, cached', async () => {
  fs.rmSync(log, { force: true });
  const input = M.summaryInput(M.TASKS.ping(true), ['Project: shop', 'Its last message: export with API_KEY=supersecretvalue123?']);
  const s = await M.summarize('ping', input, { now: () => T0 });
  assert.equal(s.text, 'It wants a decision.');
  assert.deepEqual(s.replies, ['Yes', 'No']);
  const [c] = calls();
  assert.equal(c.budget, '0.05');
  assert.equal(c.model, 'haiku', 'pings: the global journal model (haiku by default)');
  assert.doesNotMatch(c.input, /supersecretvalue123/);
  assert.match(c.input, /^TASK: an agent is waiting/);
  // the same input again: from the cache, no second call
  const again = await M.summarize('ping', input, { now: () => T0 });
  assert.equal(again.cached, true);
  assert.equal(calls().length, 1);
  // plain text answer (the catch-up's old fake) is a summary too; catch-up and stale keep their own model / cap
  await M.summarize('catchup', 'TASK x\nPLAIN', { now: () => T0 });
  await M.summarize('stale', 'TASK y\nsomething', { now: () => T0, ledger: { file: path.join(tmp, 'l1.json'), legacyFile: null } });
  const [, cc, st] = calls();
  assert.equal(cc.model, 'haiku');
  assert.equal(cc.budget, '0.05');
  assert.equal(st.model, 'sonnet');
  assert.equal(st.budget, '0.3');
  const u = M.summaryUsage();
  assert.equal(u[0].day, '2026-12-21');
  assert.equal(u[0].kinds.ping.calls, 1);
  assert.equal(u[0].kinds.ping.usd, 0.002);
  assert.equal(u[0].kinds.catchup.calls, 1);
});

test('the daily cap is per kind; the old stale/budget.json is read and kept written; pings have no cap', async () => {
  const dir = path.join(tmp, 'ledger');
  fs.mkdirSync(dir, { recursive: true });
  const ledger = { file: path.join(dir, 'summaries-budget.json'), legacyFile: path.join(dir, 'budget.json') };
  // an older host counted 19 stale summaries today
  fs.writeFileSync(ledger.legacyFile, JSON.stringify({ day: '2026-12-21', count: 19 }));
  let n = 0;
  const call = async () => (n++, { did: 'x' });
  await M.summarize('stale', 'a', { call, now: () => T0, ledger });
  await assert.rejects(M.summarize('stale', 'b', { call, now: () => T0, ledger }), (e) => e.code === 'daily-limit');
  assert.equal(n, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger.legacyFile, 'utf8')), { day: '2026-12-21', count: 20 });
  // the next day: allowed again
  await M.summarize('stale', 'c', { call, now: () => T0 + 86_400_000, ledger });
  assert.equal(n, 2);
  // pings / catch-up: no cap
  for (let i = 0; i < 25; i++) await M.summarize('ping', `p${i}`, { call, now: () => T0, ledger });
  assert.equal(n, 27);
  assert.equal(M.usedToday('ping', T0, ledger), 25);
});

test('a failure is not cached; no Claude Code → rejects (the caller keeps its fallback)', async () => {
  let n = 0;
  const call = async () => {
    n++;
    throw new Error('model down');
  };
  await assert.rejects(M.summarize('ping', 'z', { call, now: () => T0 }), /model down/);
  await assert.rejects(M.summarize('ping', 'z', { call, now: () => T0 }), /model down/);
  assert.equal(n, 2);
  const prev = process.env.CCS_CLAUDE_BIN;
  process.env.CCS_CLAUDE_BIN = path.join(tmp, 'nowhere');
  try {
    await assert.rejects(M.summarize('catchup', 'no model here', { now: () => T0 }), /not found/);
  } finally {
    process.env.CCS_CLAUDE_BIN = prev;
  }
});

test('a summary no longer needed when its slot comes: no call, nothing counted', async () => {
  let n = 0;
  const call = async () => (n++, { summary: 'x' });
  const before = M.usedToday('ping', T0);
  await assert.rejects(M.summarize('ping', 'gone', { call, now: () => T0, shouldCall: () => false }), (e) => e.code === 'skipped');
  assert.equal(n, 0);
  assert.equal(M.usedToday('ping', T0), before);
});

test('a plain-text answer is a summary only for the catch-up', async () => {
  fs.rmSync(log, { force: true });
  await assert.rejects(M.summarize('ping', 'PLAIN for a ping', { now: () => T0 }));
  assert.equal((await M.summarize('catchup', 'PLAIN for the catch-up', { now: () => T0 })).text, 'Plain text summary.');
});

test('slots: background at most two at once, stale one at a time; a catch-up click has its own slots', async () => {
  const order = [];
  let live = 0;
  let max = 0;
  const gates = [];
  const call = (tag) => async () => {
    live++;
    max = Math.max(max, live);
    order.push(tag);
    await new Promise((ok) => gates.push(ok));
    live--;
    return { summary: tag };
  };
  const ps = [M.summarize('stale', 's1', { call: call('s1'), now: () => T0, ledger: { file: path.join(tmp, 'l2.json'), legacyFile: null } }), M.summarize('stale', 's2', { call: call('s2'), now: () => T0, ledger: { file: path.join(tmp, 'l2.json'), legacyFile: null } }), M.summarize('ping', 'p1', { call: call('p1'), now: () => T0 }), M.summarize('ping', 'p2', { call: call('p2'), now: () => T0 })];
  ps.push(M.summarize('catchup', 'c1', { call: call('c1'), now: () => T0 }));
  const tick = () => new Promise((ok) => setTimeout(ok, 20));
  await tick();
  assert.deepEqual(order, ['s1', 'p1', 'c1'], 'the catch-up does not wait behind background summaries');
  assert.equal(max, 3);
  gates.shift()();
  await tick();
  assert.equal(order[3], 'p2', 'stale stays one at a time: the next ping goes');
  while (order.length < 5 || gates.length) {
    gates.shift()?.();
    await tick();
  }
  await Promise.all(ps);
});
