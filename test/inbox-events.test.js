// Inbox event → notification channels (src/inbox-events.js) and the renderer's "should I notify" rule.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createInboxEvents, itemEvent, itemTarget, pingIdOf, targetHref } from '../src/notify/inbox-events.js';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const approval = { type: 'approval', key: 'approval:t1:a1', dir: '/p/shop', project: 'shop', source: { kind: 'terminal', pty: 'pty-1', runId: 'r1', title: 'Fix login', agent: 'claude' }, what: 'Bash: rm -rf dist', since: '2026-12-06T10:00:00Z' };
const input = { type: 'input', key: 'input:run9:q1', dir: '/p/blog', project: 'blog', source: { kind: 'run', runId: 'run9', title: 'Daily post', agent: 'hermes' }, runId: 'run9', what: 'Which topic?', since: '2026-12-06T10:01:00Z' };
const chatQ = { type: 'approval', key: 'approval:c7:a2', dir: '/p/shop', project: 'shop', source: { kind: 'chat', runId: 'c7', title: 'Chat', agent: 'claude' }, chatId: 'c7', what: 'Edit', since: null };
const waiting = { type: 'waiting', key: 'waiting:pty-2:2026', dir: '/p/shop', project: 'shop', source: { kind: 'terminal', pty: 'pty-2', agent: 'antigravity', title: 'Refactor' }, what: 'waits for your answer', text: 'Should I also update the tests?' };
const missing = { type: 'missing_output', key: 'missing_output:run9:x', dir: '/p/blog', project: 'blog', source: { kind: 'run', runId: 'run9' }, runId: 'run9' };
const output = { type: 'output', key: 'output:run9:x', dir: '/p/blog', project: 'blog', source: { kind: 'run', runId: 'run9' }, runId: 'run9' };

test('210 e3: an item with an Assistant ping carries its id and a #open/ link with it; signed out / paid API do not', () => {
  const e = itemEvent(approval);
  assert.match(e.pingId, /^p-[0-9a-f]{16}$/);
  assert.equal(e.pingId, pingIdOf(approval.key));
  assert.ok(e.pingHref.startsWith('#open/'));
  assert.deepEqual(JSON.parse(decodeURIComponent(e.pingHref.slice(6))), { ...e.target, ping: e.pingId });
  assert.equal(e.href, targetHref(e.target)); // the messengers' link (096) is unchanged
  assert.ok(itemEvent(waiting).pingId && itemEvent(input).pingId);
  const agent = itemEvent({ type: 'agent', key: 'agent:claude', source: { agent: 'claude' } });
  assert.equal(agent.pingId, null);
  assert.equal(agent.pingHref, null);
  assert.equal(itemEvent({ ...approval, type: 'paid_api', key: 'paid:1' }).pingId, null);
});

test('itemEvent: title "<agent> in <project> is waiting for you", body, target and link per source', () => {
  const e = itemEvent(approval);
  assert.equal(e.title, 'Claude in shop is waiting for you');
  assert.equal(e.kind, 'approval');
  assert.match(e.body, /^Approval: Bash: rm -rf dist · Fix login$/);
  assert.equal(itemEvent({ ...approval, what: 'Bash', approval: { input: { command: 'npm   test' } } }).what, 'Bash – npm test');
  assert.deepEqual(e.target, { type: 'term', dir: '/p/shop', pty: 'pty-1', runId: 'r1', agent: 'claude', title: 'Fix login' });
  assert.equal(JSON.parse(decodeURIComponent(e.href.slice('#open/'.length))).pty, 'pty-1');
  assert.equal(itemEvent(input).title, 'Hermes in blog is waiting for you');
  assert.equal(itemEvent(input).kind, 'input');
  assert.deepEqual(itemTarget(input), { type: 'run', dir: '/p/blog', runId: 'run9', title: 'Daily post', agent: 'hermes' });
  assert.deepEqual(itemTarget(chatQ), { type: 'chat', dir: '/p/shop', chatId: 'c7' });
  const w = itemEvent(waiting);
  assert.equal(w.kind, 'question');
  assert.match(w.body, /Should I also update the tests\?/);
  assert.equal(itemEvent(missing), null);
  assert.equal(itemEvent(output), null);
  assert.equal(targetHref({ type: 'inbox' }), '#inbox');
});

test('createInboxEvents: baseline, one event per new item, cursor, subscribers, forgetting', () => {
  let t = 1000;
  const ev = createInboxEvents({ now: () => t, forgetMs: 60_000, max: 3 });
  const got = [];
  ev.subscribe((e) => got.push(e.id));
  ev.subscribe(() => {
    throw new Error('a broken channel does not stop the others');
  });
  ev.subscribe(async () => {
    throw new Error('nor a rejected one');
  });
  // first look = what already waited at start: no events
  assert.deepEqual(ev.observe([approval, missing]), []);
  const c0 = ev.since(null);
  assert.equal(c0.seq, 0);
  assert.deepEqual(c0.events, []);
  // a new request_input + a missing output (no event) + the same approval again (no event)
  t += 1000;
  const fresh = ev.observe([approval, missing, input, output]);
  assert.deepEqual(fresh.map((e) => e.id), ['input:run9:q1']);
  assert.deepEqual(got, ['input:run9:q1']);
  const c1 = ev.since(c0.seq, c0.boot);
  assert.deepEqual(c1.events.map((e) => e.id), ['input:run9:q1']);
  assert.equal(c1.events[0].seq, 1);
  assert.deepEqual(ev.since(c1.seq, c1.boot).events, []);
  // another process (boot) or a cursor from the future: nothing, just the cursor
  assert.deepEqual(ev.since(0, 'other').events, []);
  assert.deepEqual(ev.since(99, ev.boot).events, []);
  // an item missing from one poll and back (a terminal list hiccup) does not notify again
  t += 1000;
  ev.observe([]);
  t += 1000;
  assert.deepEqual(ev.observe([approval, input]), []);
  // …but long gone and back is new again
  t += 120_000;
  ev.observe([]);
  t += 1000;
  assert.deepEqual(ev.observe([approval]).map((e) => e.id), ['approval:t1:a1']);
  // the ring keeps the last `max`
  ev.observe([approval, chatQ, waiting, { ...input, key: 'input:run9:q2' }, { ...input, key: 'input:run9:q3' }]);
  assert.equal(ev.events().length, 3);
  assert.equal(ev.events().at(-1).id, 'input:run9:q3');
});

test('createInboxEvents.start: its own poll feeds the channels (092/096: no page open)', async () => {
  const ev = createInboxEvents();
  let calls = 0;
  const lists = [[], [approval]];
  const got = [];
  ev.subscribe((e) => got.push(e.id));
  const stop = ev.start(async () => ({ items: lists[Math.min(calls++, 1)] }), 20);
  const keep = setInterval(() => {}, 10);
  await new Promise((ok) => setTimeout(ok, 120));
  stop();
  clearInterval(keep);
  assert.deepEqual(got, ['approval:t1:a1']);
});

test('ux-plus: shouldNotify / notifyOn – no notification while the user looks at it, browser needs permission', () => {
  const store = new Map();
  const localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  const Notification = { permission: 'default' };
  const ctx = { localStorage, Notification };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/renderer/ux-plus.js'), 'utf8'), ctx);
  const ux = ctx.zbUx;
  assert.equal(ux.shouldNotify({ visible: true, focused: true, showing: true }), false);
  assert.equal(ux.shouldNotify({ visible: true, focused: true, showing: false }), true); // another window of the app
  assert.equal(ux.shouldNotify({ visible: true, focused: false, showing: true }), true); // another app on top
  assert.equal(ux.shouldNotify({ visible: false, focused: true, showing: true }), true); // another browser tab
  assert.equal(ux.shouldNotify({ enabled: false, visible: false }), false);
  assert.equal(ux.notifyOn(false), true); // desktop app: on by default
  assert.equal(ux.notifyOn(true), false); // browser: not before permission
  Notification.permission = 'granted';
  assert.equal(ux.notifyOn(true), true);
  ux.setPref('notify', false);
  assert.equal(ux.notifyOn(true), false);
  assert.equal(ux.notifyOn(false), false);
});
