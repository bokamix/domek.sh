// 228 e1: the Assistant's stale sessions (src/notify/stale.js) – waiting > 24 h / finished and idle > 2 days, one item
// per session, Remind me tomorrow, closing when the session moves, a summary asked once per conversation, the
// fallback, the daily limit, reply / end only through the deps. Injected collect / summarize / now; temporary
// CCS_HOME, no discovery, the fake `claude` points nowhere (no model is ever started here).
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-stale-')));
Object.assign(process.env, {
  CCS_CLAUDE_BIN: path.join(tmp, 'no-claude'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
  HERMES_HOME: path.join(tmp, 'no-hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
});
const S = await import('../src/notify/stale.js');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const H = 3600_000;
const T0 = Date.parse('2026-12-20T12:00:00Z');
const iso = (t) => new Date(t).toISOString();
const convo = (q) => [
  { role: 'user', text: 'Add the export of invoices to CSV' },
  { type: 'tool', name: 'Edit', summary: 'src/export.js' },
  { type: 'tool', name: 'Bash', summary: 'npm test' },
  { type: 'tool', name: 'Bash', summary: 'npm test -- export' },
  { type: 'tool', name: 'Read', summary: 'README.md' },
  { role: 'assistant', text: `Done: src/export.js writes invoices.csv, tests pass. ${q}` },
];
const row = (o) => ({ type: 'term', pty: o.pty, id: o.pty, dir: '/p/shop', project: 'shop', title: o.title || o.pty, agent: 'claude', runId: o.runId || null, state: o.state || 'idle', since: iso(o.since), waitingFor: o.waitingFor || null, entries: o.entries || convo('') });

let n = 0;
function setup(rows, { summarize, dailyMax, deps } = {}) {
  const dir = path.join(tmp, `stale-${++n}`);
  const clock = { t: T0 };
  const calls = [];
  const st = S.createStale({
    host: 'test',
    dir,
    now: () => clock.t,
    collect: async () => rows.list,
    dailyMax,
    deps,
    summarize:
      summarize === null
        ? null
        : summarize ||
          (async (input, o) => {
            calls.push({ input, o });
            return { did: 'Export of invoices to CSV in src/export.js.', stopped: 'Tests pass.', asks: 'Whether to add a header row.', recommendation: 'reply', why: 'It needs a decision.', reply: 'Yes, add the header row.' };
          }),
  });
  return { st, clock, calls, dir };
}

test('kinds: waiting after 24 h, abandoned after 2 days, never working / shells / fresh ones', () => {
  const t = T0;
  const ask = { kind: 'reply', text: 'Add a header row?' };
  assert.equal(S.staleKindOf(row({ pty: 'a', since: t - 25 * H, waitingFor: ask }), t), 'waiting');
  assert.equal(S.staleKindOf(row({ pty: 'a', since: t - 23 * H, waitingFor: ask }), t), null);
  assert.equal(S.staleKindOf(row({ pty: 'a', since: t - 47 * H }), t), null);
  assert.equal(S.staleKindOf(row({ pty: 'a', since: t - 49 * H }), t), 'abandoned');
  assert.equal(S.staleKindOf(row({ pty: 'a', since: t - 49 * H, state: 'sleeping', waitingFor: { kind: 'unseen' } }), t), 'abandoned');
  assert.equal(S.staleKindOf(row({ pty: 'a', since: t - 99 * H, state: 'working' }), t), null);
  assert.equal(S.staleKindOf({ ...row({ pty: 'a', since: t - 99 * H }), agent: 'shell' }, t), null);
  assert.equal(S.staleKindOf({ ...row({ pty: 'a', since: t - 99 * H }), type: 'chat' }, t), null);
});

test('the conversation for the model: redacted, tools folded, the tail of the last answer kept', () => {
  const long = `${'x '.repeat(4000)}So: should I add the header row?`;
  const body = S.staleConversation([...convo(''), { role: 'user', text: 'use token=abc123secretvalue please' }, { role: 'assistant', text: long }]);
  assert.match(body, /USER: Add the export/);
  assert.match(body, /TOOL Edit src\/export\.js/);
  assert.match(body, /\(\+2 more tool calls\)/);
  assert.doesNotMatch(body, /abc123secretvalue/);
  assert.match(body, /should I add the header row\?$/);
});

test('one item per session, the summary asked once, kept until the conversation changes', async () => {
  const rows = { list: [row({ pty: 'w', runId: 'r1', since: T0 - 48 * H, waitingFor: { kind: 'reply', text: 'Add a header row?' } }), row({ pty: 'a', since: T0 - 72 * H }), row({ pty: 'f', since: T0 - 2 * H })] };
  const { st, calls, clock } = setup(rows);
  let r = await st.list();
  await st.idle();
  r = await st.list({ scan: false });
  assert.equal(r.open, 2);
  assert.deepEqual(r.items.map((x) => [x.kind, x.target.pty]), [['waiting', 'w'], ['abandoned', 'a']]); // waiting first
  assert.equal(r.projects.length, 1);
  assert.equal(r.projects[0].ids.length, 2);
  const w = r.items[0];
  assert.equal(w.summary.by, 'model');
  assert.equal(w.summary.reply, 'Yes, add the header row.');
  assert.equal(w.canReply, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].o.model, S.STALE_MODEL);
  assert.equal(calls[0].o.system, S.STALE_SYSTEM);
  assert.match(calls[0].input, /Project: shop/);
  assert.match(calls[0].input, /waiting for the user for 2 days/);
  assert.match(calls[0].input, /USER: Add the export of invoices/);
  // later looks: no second call while the conversation is the same; still one item each
  clock.t += 2 * H;
  await st.scan();
  await st.idle();
  assert.equal(calls.length, 2);
  assert.equal((await st.list({ scan: false })).items.length, 2);
  // the conversation grew (same stretch): asked again, once
  rows.list[1] = { ...rows.list[1], entries: [...rows.list[1].entries, { role: 'assistant', text: 'One more note.' }] };
  await st.scan();
  await st.idle();
  await st.scan();
  await st.idle();
  assert.equal(calls.length, 3);
});

test('Remind me tomorrow: hidden, back after 24 h; a session that moves closes its item', async () => {
  const rows = { list: [row({ pty: 'w', since: T0 - 30 * H, waitingFor: { kind: 'reply', text: 'Ok?' } })] };
  const { st, clock } = setup(rows, { summarize: null });
  const [x] = (await st.list()).items;
  assert.equal(st.snooze({ id: x.id }).ok, true);
  assert.equal((await st.list({ scan: false })).items.length, 0);
  assert.equal((await st.list({ scan: false })).snoozed, 1);
  clock.t += 23 * H;
  assert.equal((await st.list()).items.length, 0);
  clock.t += 2 * H;
  const back = await st.list();
  assert.equal(back.items.length, 1);
  assert.equal(back.items[0].state, 'open');
  // the session runs again → closed (moved); quiet again for a while → a new item only after the threshold
  rows.list = [{ ...rows.list[0], state: 'working' }];
  await st.scan();
  assert.equal(st.get(x.id).state, 'closed');
  assert.equal(st.get(x.id).closedBy, 'moved');
  clock.t += 2 * H; // its turn ended an hour after the look that saw it working
  rows.list = [{ ...rows.list[0], state: 'idle', waitingFor: null, since: iso(clock.t - H) }];
  await st.scan();
  assert.equal(st.get(x.id).state, 'closed');
  clock.t += 49 * H;
  await st.scan();
  assert.equal(st.get(x.id).state, 'open');
  assert.equal(st.get(x.id).kind, 'abandoned');
});

test('a look without its conversation (the serve did not answer) changes nothing', async () => {
  const w = row({ pty: 'w', since: T0 - 30 * H, waitingFor: { kind: 'question', text: 'Which DB?' } });
  const rows = { list: [w] };
  const { st, calls, clock } = setup(rows);
  await st.list();
  await st.idle();
  const before = (await st.list({ scan: false })).items[0];
  assert.equal(before.summary.by, 'model');
  clock.t += 2 * H;
  rows.list = [{ ...w, waitingFor: null, state: 'idle', since: iso(clock.t - 10 * 60_000), entries: [], noDetail: true }];
  await st.scan();
  await st.scan();
  await st.idle();
  const mid = st.get(before.id);
  assert.equal(mid.state, 'open');
  assert.equal(mid.kind, 'waiting');
  assert.equal(mid.canReply, false);
  rows.list = [w];
  await st.scan();
  await st.idle();
  assert.equal(st.get(before.id).state, 'open');
  assert.deepEqual(st.get(before.id).summary, before.summary);
  assert.equal(calls.length, 1);
});

test('a session that is gone closes its item (after two looks here)', async () => {
  const rows = { list: [row({ pty: 'a', since: T0 - 72 * H })] };
  const { st } = setup(rows, { summarize: null });
  const [x] = (await st.list()).items;
  rows.list = [];
  await st.scan();
  assert.equal(st.get(x.id).state, 'open'); // one failed list of a serve must not close it
  await st.scan();
  assert.equal(st.get(x.id).state, 'closed');
  assert.equal(st.get(x.id).closedBy, 'ended');
  rows.list = [row({ pty: 'a', since: T0 - 72 * H })]; // back (a terminal missing from two looks): open again
  await st.scan();
  assert.equal(st.get(x.id).state, 'open');
});

test('fallback: no model, a failing model (with its error, not retried at once), the daily limit', async () => {
  const w = { kind: 'reply', text: 'Add a header row?' };
  const a = setup({ list: [row({ pty: 'w', since: T0 - 30 * H, waitingFor: w })] }, { summarize: null });
  const [x] = (await a.st.list()).items;
  assert.equal(x.summary.by, 'fallback');
  assert.equal(x.summary.recommendation, null);
  assert.match(x.summary.text, /^Waits for your answer: Add a header row\?/);

  let fails = 0;
  const b = setup({ list: [row({ pty: 'w', since: T0 - 30 * H, waitingFor: w })] }, { summarize: async () => (fails++, Promise.reject(new Error('model down'))) });
  await b.st.list();
  await b.st.idle();
  let y = (await b.st.list({ scan: false })).items[0];
  assert.equal(y.summary.by, 'fallback');
  assert.equal(y.summary.error, 'model down');
  b.clock.t += 2 * H;
  await b.st.scan();
  await b.st.idle();
  assert.equal(fails, 1);
  b.clock.t += 5 * H; // past RETRY_MS
  await b.st.scan();
  await b.st.idle();
  assert.equal(fails, 2);

  const rows = { list: [1, 2, 3].map((i) => row({ pty: `s${i}`, since: T0 - 80 * H })) };
  const c = setup(rows, { dailyMax: 2 });
  await c.st.list();
  await c.st.idle();
  const items = (await c.st.list({ scan: false })).items;
  assert.equal(c.calls.length, 2);
  assert.deepEqual(items.map((i) => i.summary.by).sort(), ['fallback', 'model', 'model']);
  assert.equal(items.find((i) => i.summary.by === 'fallback').summary.reason, 'daily-limit');
  await c.st.scan();
  await c.st.idle();
  assert.equal(c.calls.length, 2); // not again today
  c.clock.t += 24 * H; // the next day: the limit is back
  await c.st.scan();
  await c.st.idle();
  assert.equal(c.calls.length, 3);
});

test('reply and end go only through the deps; approvals are not answered with text', async () => {
  const sent = [];
  const ended = [];
  const deps = { ptyReply: async (pty, text) => (sent.push([pty, text]), { ok: true }), end: async (t) => (ended.push(t), { ok: true }) };
  const rows = { list: [row({ pty: 'w', runId: 'r1', since: T0 - 30 * H, waitingFor: { kind: 'reply', text: 'Ok?' } }), row({ pty: 'p', since: T0 - 30 * H, waitingFor: { kind: 'approval', text: 'Bash: rm -rf build' } }), row({ pty: 'a', runId: 'r3', since: T0 - 60 * H })] };
  const { st } = setup(rows, { deps });
  await st.list();
  await st.idle();
  const items = (await st.list({ scan: false })).items;
  assert.equal(sent.length + ended.length, 0); // nothing by itself
  const w = items.find((i) => i.target.pty === 'w');
  const p = items.find((i) => i.target.pty === 'p');
  const a = items.find((i) => i.target.pty === 'a');
  assert.equal((await st.reply({ id: w.id })).code, 400);
  const r = await st.reply({ id: w.id, suggested: true });
  assert.equal(r.ok, true);
  assert.deepEqual(sent, [['w', 'Yes, add the header row.']]);
  assert.equal(st.get(w.id).closedBy, 'answered');
  assert.equal((await st.reply({ id: w.id, text: 'again' })).code, 409);
  assert.equal(p.canReply, false);
  assert.equal((await st.reply({ id: p.id, text: 'yes' })).code, 409);
  assert.equal((await st.end({ id: a.id })).ok, true);
  assert.deepEqual(ended.map((t) => [t.pty, t.runId, t.dir]), [['a', 'r3', '/p/shop']]);
  assert.equal(st.get(a.id).state, 'closed');
  // ended by the user and still listed for a moment (its process stops): not reopened
  await st.scan();
  assert.equal(st.get(a.id).state, 'closed');
  assert.equal((await st.end({ id: 's-0000000000000000' })).code, 404);
});

test('from the real catch-up: a question 3 days old, a finished session 3 days idle, a fresh one', async () => {
  const c = await import('../src/sessions/catchup.js');
  const dir = fs.mkdtempSync(path.join(tmp, 'proj-'));
  const hub = { dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: 'claude', projectDir: dir }]]) };
  const ago = (d) => Date.now() - d;
  const liveTerms = [
    { id: 'p-ask', dir, agent: 'claude', title: 'Ask', runId: 'r-ask', startedAt: ago(80 * H), lastAt: ago(72 * H), sleeping: true },
    { id: 'p-old', dir, agent: 'claude', title: 'Old', runId: 'r-old', startedAt: ago(80 * H), lastAt: ago(72 * H) },
    { id: 'p-new', dir, agent: 'claude', title: 'New', startedAt: ago(2 * H), lastAt: ago(H) },
    { id: 'p-sh', dir, agent: 'shell', title: 'Shell', startedAt: ago(80 * H), lastAt: ago(72 * H) },
  ];
  const entries = { 'p-ask': [{ role: 'user', text: 'build it' }, { role: 'assistant', text: 'Built it.\nShould I deploy it now?' }], 'p-old': [{ role: 'user', text: 'fix typo' }, { role: 'assistant', text: 'Fixed and committed.' }], 'p-new': [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'Hello.' }] };
  const detail = async (ids) => ids.map((id) => (entries[id] ? { ok: true, id, agent: 'claude', source: 'claude', entries: entries[id] } : { ok: true, id, agent: 'shell', source: 'screen', screen: ['$'] }));
  const st = S.createStale({ dir: path.join(tmp, 'stale-real'), summarize: null, collect: async () => S.staleRows(await c.buildCatchup({ hub, liveTerms, detail })) });
  const r = await st.list();
  assert.deepEqual(r.items.map((x) => [x.target.pty, x.kind, x.target.runId]), [['p-ask', 'waiting', 'r-ask'], ['p-old', 'abandoned', 'r-old']]);
  assert.match(r.items[0].summary.text, /Should I deploy it now\?/);
  assert.match(r.items[1].summary.text, /Fixed and committed\./);
});

test('two hosts: one file per session, one summary', async () => {
  const rows = { list: [row({ pty: 'a', runId: 'r1', since: T0 - 72 * H })] };
  const one = setup(rows);
  const calls2 = [];
  const two = S.createStale({ host: 'other', dir: one.dir, now: () => one.clock.t, collect: async () => rows.list, summarize: async () => (calls2.push(1), {}) });
  await Promise.all([one.st.scan(), two.scan()]);
  await Promise.all([one.st.idle(), two.idle()]);
  assert.equal(fs.readdirSync(one.dir).filter((f) => f.startsWith('s-')).length, 1);
  assert.equal(one.calls.length + calls2.length, 1);
});
