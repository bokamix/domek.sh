// 221: the phone's ‹ 2/5 › between the sessions of a project – the pure part (window.zbSideTree in
// desktop/renderer/project-split.js): the rows and their order are the left column's, wrap-around, the way Back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { readRendererApp } from './_renderer-src.js';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/project-split.js', import.meta.url), 'utf8'), ctx);
const T = ctx.window.zbSideTree;
const at = (min) => new Date(Date.parse('2026-12-16T10:00:00Z') + min * 60e3).toISOString();
const S = (id, min, extra = {}) => ({ type: 'term', pty: `p-${id}`, runId: id, dir: '/p/a', title: id, state: 'idle', startedAt: at(min), ...extra });
const keyOf = (a) => (a.type === 'term' ? `term:${a.pty}` : a.type === 'chat' ? `chat:${a.dir}:${a.runId}` : `run:${a.dir}:${a.runId}`);
const ids = (rows) => Array.from(rows, (a) => a.runId);
const tab = (a, extra = {}) => ({ key: keyOf(a), type: a.type, dir: a.dir, runId: a.runId, ...extra });

const active = [
  S('old', 1),
  S('other', 9, { dir: '/p/b' }),
  S('new', 5, { state: 'waiting' }),
  S('branch', 7, { parent: { runId: 'old' } }),
  S('chat', 3, { type: 'chat', pty: undefined }),
  S('homeRun', 8, { type: 'run', dir: '/home', home: true }),
];

test('the rows are exactly the left column’s: same order, branches under the parent, no other project', () => {
  const rows = T.hopRows({ active }, '/p/a', { home: '/home' });
  const column = T.groupByProject(active.filter((a) => !a.home), {}).byDir.get('/p/a').items;
  assert.deepEqual(ids(rows), ids(column));
  assert.deepEqual(ids(rows), ['new', 'chat', 'old', 'branch']);
  assert.deepEqual(ids(T.hopRows({ active }, '/p/a', { flat: true })), ['new', 'chat', 'old', 'branch'], 'the old Classic option is ignored');
  assert.equal(T.hopRows(null, '/p/a').length, 0);
});

test('a state change does not move a session', () => {
  const before = ids(T.hopRows({ active }, '/p/a'));
  assert.deepEqual(ids(T.hopRows({ active: active.map((a) => ({ ...a, state: 'working' })) }, '/p/a')), before);
});

test('Inbox: its runs, then the Assistant’s conversations in the server’s order – no project sessions', () => {
  const chats = [{ type: 'chat', dir: '/home', runId: 'c2' }, { type: 'chat', dir: '/home', runId: 'c1' }];
  assert.deepEqual(ids(T.hopRows({ active, assistant: { chats } }, '/home', { home: '/home' })), ['homeRun', 'c2', 'c1']);
});

test('steps wrap round both ends; one session or an unknown window = no switcher', () => {
  const rows = T.hopRows({ active }, '/p/a');
  assert.equal(T.hopStep(rows, 3, 1).runId, 'new');
  assert.equal(T.hopStep(rows, 0, -1).runId, 'branch');
  assert.equal(T.hopStep(rows, 0, 1).runId, 'chat');
  assert.equal(T.hopStep(rows.slice(0, 1), 0, 1), null);
  assert.equal(T.hopStep(rows, -1, 1), null);
});

test('the window’s own row: by its tab, by its run id under another pty, none once the session is gone', () => {
  const rows = T.hopRows({ active }, '/p/a');
  assert.equal(T.hopIndex(rows, tab(active[2]), keyOf), 0);
  assert.equal(T.hopIndex(rows, { key: 'term:p-was', type: 'term', dir: '/p/a', runId: 'old' }, keyOf), 2);
  assert.equal(T.hopIndex(rows, { key: 'chat:/p/a:chat', type: 'chat', dir: '/p/a', id: 'chat' }, keyOf), 1);
  const left = T.hopRows({ active: active.filter((a) => a.runId !== 'new') }, '/p/a');
  assert.equal(left.length, 3);
  assert.equal(T.hopIndex(left, tab(active[2]), keyOf), -1);
});

test('Back: the place before the sessions, however many were hopped over; never round in a loop', () => {
  const mk = (list) => {
    const m = new Map(list.map((t) => [t.key, t]));
    return (k) => m.get(k) || null;
  };
  const keys = new Set(['A', 'B', 'C']);
  const A = { key: 'A', mobFrom: 'overview' };
  const B = { key: 'B', mobFrom: 'A' };
  const C = { key: 'C' };
  assert.equal(T.hopOrigin(mk([A, B, C, { key: 'overview' }]), B, 'C', keys), 'overview');
  assert.equal(T.hopOrigin(mk([{ key: 'A', mobFrom: 'projects' }, B, C]), B, 'C', keys), 'projects');
  assert.equal(T.hopOrigin(mk([C]), C, 'A', keys), null, 'after a reload: the tab’s start');
  // A was opened from a file that was opened from B: hopping A → B must not point B at that file
  const F = { key: 'file', mobFrom: 'B' };
  const A2 = { key: 'A', mobFrom: 'file' };
  const B2 = { key: 'B', mobFrom: 'inbox' };
  assert.equal(T.hopOrigin(mk([A2, B2, F, { key: 'inbox' }]), A2, 'B', keys), 'inbox');
});

test('the dot: a question or an approval, not a lost terminal or a finished turn', () => {
  assert.equal(T.asksYou({ state: 'waiting' }), true);
  assert.equal(T.asksYou({ state: 'working', approvals: 1 }), true);
  for (const state of ['detached', 'idle', 'working', 'sleeping']) assert.equal(T.asksYou({ state }), false);
});

test('wiring: both heads have the switcher, the service worker keeps its module', () => {
  const read = (p) => fs.readFileSync(new URL(`../desktop/renderer/${p}`, import.meta.url), 'utf8');
  assert.equal(read('index.html').split('class="sess-hop hidden"').length - 1, 2);
  assert.match(read('pwa/sw.js'), /'app\/session-hop\.js'/);
  assert.match(readRendererApp(), /aria-label': 'Previous session'[\s\S]*aria-label': 'Next session'/);
});
