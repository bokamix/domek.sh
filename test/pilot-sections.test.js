// 152: the phone as a remote – Needs you / Working now / Done recently (window.zbPilot in
// desktop/renderer/project-split.js – pure, loaded with node:vm like the other tests of that file) + the wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { readRendererApp, readRendererCss } from './_renderer-src.js';

const ctx = { window: {} };
vm.createContext(ctx);
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/project-split.js', import.meta.url), 'utf8'), ctx);
const { sections, liveSection, sessionCard } = ctx.window.zbPilot;
const NOW = Date.parse('2026-12-09T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const titles = (rows) => rows.map((x) => x.item.title || x.item.name).join(',');

const active = [
  { type: 'term', pty: 'p1', dir: '/a', runId: 'r1', title: 'asks', state: 'waiting', startedAt: ago(30) },
  { type: 'term', pty: 'p2', dir: '/a', runId: 'r2', title: 'works', state: 'working', startedAt: ago(5) },
  { type: 'chat', dir: '/b', runId: 'r3', title: 'approve', state: 'open', approvals: 1, startedAt: ago(10) },
  { type: 'term', pty: 'p4', dir: '/b', runId: 'r4', title: 'idle', state: 'idle', startedAt: ago(90), lastAt: ago(20) },
  { type: 'term', pty: 'p5', dir: '/a', runId: 'r5', title: 'asleep', state: 'sleeping', startedAt: ago(600), lastAt: ago(60) },
  { type: 'session', dir: '/b', runId: 'r6', title: 'lost', state: 'detached', startedAt: ago(100) },
  { type: 'session', dir: '/a', runId: 'r7', title: 'other window', state: 'elsewhere', startedAt: ago(3) },
  { type: 'run', dir: '/a', runId: 'r8', title: 'nightly', state: 'working', startedAt: ago(1) },
  { type: 'term', pty: 'p9', dir: '/a', runId: 'r9', title: 'old idle', state: 'idle', startedAt: ago(3000), lastAt: ago(2000) },
];
const recent = [
  { type: 'chat', dir: '/a', runId: 'e1', title: 'ended chat', finishedAt: ago(15) },
  { type: 'session', dir: '/a', runId: 'r2', title: 'dup of live', finishedAt: ago(1) },
  { type: 'session', dir: '/b', runId: 'e2', title: 'yesterday', finishedAt: ago(60 * 30) },
];
const runs = [
  { id: 'h1', kind: 'run', dir: '/a', name: 'audit', outcome: 'done', finishedAt: ago(40) },
  { id: 'h2', kind: 'run', dir: '/a', name: 'running', outcome: 'running', status: 'running', startedAt: ago(2) },
  { id: 'e1', kind: 'session', dir: '/a', title: 'ended chat', finishedAt: ago(15) },
  { id: 'h3', kind: 'run', dir: '/b', name: 'failed', outcome: 'error', finishedAt: ago(25) },
  { id: 'h4', kind: 'run', dir: '/a', name: 'verifying', outcome: 'checking', finishedAt: ago(1) },
  { id: 'h5', kind: 'run', dir: '/a', name: 'asks input', outcome: 'waiting', startedAt: ago(1) },
];

test('liveSection: the odd states have a home', () => {
  assert.equal(liveSection({ state: 'waiting' }), 'needs');
  assert.equal(liveSection({ state: 'detached' }), 'needs');
  assert.equal(liveSection({ state: 'open', approvals: 2 }), 'needs');
  assert.equal(liveSection({ state: 'working' }), 'working');
  assert.equal(liveSection({ state: 'elsewhere' }), 'working');
  assert.equal(liveSection({ state: 'idle' }), 'done');
  assert.equal(liveSection({ state: 'open' }), 'done');
  assert.equal(liveSection({ state: 'sleeping' }), 'done');
});

test('all projects: each thing in one section, newest first, Inbox as a count', () => {
  const s = sections({ active, recent, runs, inboxCount: 3, now: NOW });
  assert.equal(titles(s.needs), 'approve,asks,lost');
  assert.equal(titles(s.working), 'nightly,other window,works');
  // ended chat once (Active's recent + its history row), the live dup and the running run not at all, older than 24 h out
  assert.equal(titles(s.done), 'ended chat,idle,failed,audit,asleep');
  assert.equal(s.inbox, 3);
  assert.equal(s.doneMore, 0);
  const keys = [...s.needs, ...s.working, ...s.done].map((x) => x.key);
  assert.equal(new Set(keys).size, keys.length);
});

test('one project: only its rows; Inbox = 1 when the project has something there', () => {
  const s = sections({ active, recent, runs, dir: '/b', inboxCount: 3, inboxDirs: ['/b'], now: NOW });
  assert.equal(titles(s.needs), 'approve,lost');
  assert.equal(titles(s.working), '');
  assert.equal(titles(s.done), 'idle,failed');
  assert.equal(s.inbox, 1);
  assert.equal(sections({ active, dir: '/a', inboxDirs: ['/b'], now: NOW }).inbox, 0);
});

test('working: the order follows the start, not the last output (no swapping while they print)', () => {
  const w = (lastA, lastB) => [
    { type: 'term', pty: 'a', dir: '/a', title: 'A', state: 'working', startedAt: ago(10), lastAt: ago(lastA) },
    { type: 'term', pty: 'b', dir: '/a', title: 'B', state: 'working', startedAt: ago(20), lastAt: ago(lastB) },
  ];
  assert.equal(titles(sections({ active: w(0, 5), now: NOW }).working), 'A,B');
  assert.equal(titles(sections({ active: w(5, 0), now: NOW }).working), 'A,B');
});

test('an outside session started days ago but active now is recent (its lastAt)', () => {
  const s = sections({ runs: [{ id: 'x', kind: 'external', dir: '/a', title: 'outside', startedAt: ago(5000), lastAt: ago(30) }], now: NOW });
  assert.equal(titles(s.done), 'outside');
});

test('done is capped – the rest counted', () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ id: `x${i}`, kind: 'run', dir: '/a', name: `r${i}`, outcome: 'done', finishedAt: ago(i + 1) }));
  const s = sections({ runs: many, now: NOW, doneLimit: 4 });
  assert.equal(titles(s.done), 'r0,r1,r2,r3');
  assert.equal(s.doneMore, 5);
});

test('empty input: empty sections', () => {
  const s = sections({});
  assert.deepEqual([s.needs.length, s.working.length, s.done.length, s.inbox], [0, 0, 0, 0]);
});

test('wiring: the phone start and Overview build the three sections, More remembered, desktop untouched', () => {
  const app = readRendererApp();
  assert.match(app, /zbPilot\.sections\(/);
  assert.match(app, /'Needs you'/);
  assert.match(app, /'Working now'/);
  assert.match(app, /'Done recently'/);
  assert.match(app, /PILOT_MORE_KEY/);
  const css = readRendererCss();
  assert.match(css, /\.pilot-sec/);
});

test('219: an outside session open in a terminal is a live row – working, or done while idle; a closed one as before', () => {
  const x = (id, extra) => ({ id, kind: 'external', dir: '/a', name: id, sessionId: id, agent: 'claude', startedAt: ago(5000), lastAt: ago(30), ...extra });
  const s = sections({ runs: [x('busy', { active: true, open: true, working: true }), x('idle', { active: true, open: true, working: false }), x('moved', { active: true }), x('closed', {})], now: NOW });
  assert.deepEqual([titles(s.needs), titles(s.working), titles(s.done)], ['', 'busy', 'idle,closed']);
  const row = s.done.find((r) => r.item.title === 'idle');
  assert.deepEqual([row.kind, row.item.type, row.item.state], ['live', 'ext', 'idle']);
});

// ---------- 244 e3: the project's Sessions card (zbPilot.sessionCard) with what the sections on top show ----------
const sess = (id, min, extra = {}) => ({ id, kind: 'session', dir: '/a', title: id, status: 'success', startedAt: ago(min), finishedAt: ago(min), ...extra });
const liveSess = (id, min) => sess(id, min, { status: 'running', finishedAt: null });
const act = (id, min, state = 'idle') => ({ type: 'term', pty: `p-${id}`, dir: '/a', runId: id, title: id, state, startedAt: ago(min), lastAt: ago(min) });
const ids = (rows) => rows.map((r) => r.id).join(',');
/** a project's card: phone = under the sections (their live ids, as pilotSections' liveIds), else the desktop's */
function card({ runs = [], active = [], phone = true, ...o }) {
  const s = sections({ active, runs, dir: '/a', now: NOW });
  const top = [...s.needs, ...s.working, ...s.done].filter((x) => x.kind === 'live').map((x) => x.item.runId);
  const c = sessionCard({ runs, isSession: (r) => r.kind === 'session' || r.kind === 'external', isLive: (r) => r.status === 'running', filter: 'sessions', size: 8, above: phone ? new Set(top) : null, ...o });
  return { ...c, top };
}

test('244 e3: phone – a session open for 3 days, idle for over a day, is the first row of the card, not behind "Show more"', () => {
  const runs = [...Array.from({ length: 10 }, (_, i) => sess(`h${i}`, 60 * (30 + i))), liveSess('old', 60 * 72)];
  const c = card({ runs, active: [act('old', 60 * 48)] });
  assert.deepEqual(c.top, [], 'the sections leave it out');
  assert.equal(ids(c.rest), 'old,h0,h1,h2,h3,h4,h5,h6,h7');
  assert.deepEqual([c.live.length, c.left, c.total, c.openAbove], [0, 2, 11, false]);
});

test('244 e3: phone – every live session exactly once: on top or, over the limit there / idle for long, first in the card', () => {
  const recentIds = Array.from({ length: 20 }, (_, i) => `r${i}`);
  const oldIds = Array.from({ length: 3 }, (_, i) => `o${i}`);
  const history = Array.from({ length: 12 }, (_, i) => sess(`h${i}`, 1500 + i));
  const runs = [...history, ...recentIds.map((id, i) => liveSess(id, 10 + i)), ...oldIds.map((id) => liveSess(id, 5000))];
  const active = [...recentIds.map((id, i) => act(id, 10 + i, i === 0 ? 'waiting' : i === 1 ? 'working' : 'idle')), ...oldIds.map((id) => act(id, 3000))];
  for (const filter of ['sessions', 'all']) {
    const c = card({ runs, active, filter });
    assert.equal(c.top.length, 8, 'needs 1 + working 1 + done 6');
    const all = [...c.top, ...c.rest.map((r) => r.id)];
    for (const id of [...recentIds, ...oldIds]) assert.equal(all.filter((x) => x === id).length, 1, id);
    assert.equal(ids(c.rest.slice(15)), 'h0,h1,h2,h3,h4,h5,h6,h7', 'the open ones first, then the cut history');
    assert.deepEqual([c.left, c.openAbove], [4, true]);
  }
});

test('244 e3: phone – "the open ones are at the top" only with an open session there, not for an automation run', () => {
  const run = { id: 'n1', kind: 'run', dir: '/a', name: 'nightly', scheduleId: 'n', status: 'running', outcome: 'running', startedAt: ago(1) };
  for (const state of ['working', 'waiting']) {
    const c = card({ runs: [run], active: [{ type: 'run', dir: '/a', runId: 'n1', title: 'nightly', state, startedAt: ago(1) }] });
    assert.deepEqual([c.top.join(), c.rest.length, c.total, c.openAbove], ['n1', 0, 0, false]);
  }
  const c = card({ runs: [liveSess('s1', 5)], active: [act('s1', 5)] });
  assert.deepEqual([c.top.join(), c.rest.length, c.total, c.openAbove], ['s1', 0, 0, true]);
});

test('244: desktop – Live now with every open session, then the history cut to what is left of 8 rows (at least 3)', () => {
  const history = Array.from({ length: 12 }, (_, i) => sess(`h${i}`, 100 + i));
  const run = { id: 'n1', kind: 'run', dir: '/a', scheduleId: 'n', status: 'success' };
  const other = { id: 'm1', kind: 'run', dir: '/a', scheduleId: 'm', status: 'success' };
  const headless = sess('bg', 1, { kind: 'external', headless: true });
  const runs = [run, other, headless, ...history, liveSess('a', 5), liveSess('b', 5000)];
  const c = card({ runs, phone: false });
  assert.deepEqual([ids(c.live), ids(c.rest), c.total, c.left, c.openAbove], ['a,b', 'h0,h1,h2,h3,h4,h5', 14, 6, false]);
  assert.equal(card({ runs, phone: false, more: 20 }).left, 0);
  assert.equal(card({ runs: [...history, ...Array.from({ length: 9 }, (_, i) => liveSess(`l${i}`, i))], phone: false }).rest.length, 3);
  // Runs: no sessions; one automation selected: only its runs, the sessions stay
  assert.equal(ids(card({ runs, phone: false, filter: 'scheduled' }).rest), 'n1,m1');
  assert.equal(ids(card({ runs, phone: false, filter: 'all', taskId: 'n' }).rest), 'n1,h0,h1,h2,h3,h4');
});
