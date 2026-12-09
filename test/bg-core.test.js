// the state machine of background work (src/bg/core.js) – pure functions, no files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold, settle, reduce, bgTasks } from '../src/bg/index.js';

const start = (taskId, seq = 0, extra = {}) => ({ type: 'start', taskId, kind: 'subagent', alias: `toolu_${taskId}`, seq, ...extra });
const one = (events) => fold(events).get('A');

test('events replay in seq order, not in input order; ties keep input order', () => {
  const t = one([{ type: 'end', taskId: 'A', status: 'done', seq: 5 }, { type: 'waiting', taskId: 'A', seq: 3 }, start('A', 1)]);
  assert.equal(t.state, 'done');
  assert.equal(t.ended, true);
  assert.equal(one([start('A'), { type: 'end', taskId: 'A', status: 'error', seq: 2 }, { type: 'end', taskId: 'A', status: 'done', seq: 2 }]).state, 'done');
});

test('waiting → end = done; end → resume = running → end = done (D3)', () => {
  assert.equal(one([start('A'), { type: 'waiting', taskId: 'A', seq: 1 }]).state, 'waiting');
  assert.equal(one([start('A'), { type: 'waiting', taskId: 'A', seq: 1 }, { type: 'end', taskId: 'A', status: 'done', seq: 2 }]).state, 'done');
  const resumed = one([start('A'), { type: 'end', taskId: 'A', status: 'done', seq: 2, at: 'x' }, { type: 'resume', taskId: 'A', alias: 'toolu_SM', seq: 3 }]);
  assert.equal(resumed.state, 'running');
  assert.equal(resumed.ended, false);
  assert.equal(resumed.endedAt, null);
  assert.deepEqual(resumed.aliases, ['toolu_A', 'toolu_SM']);
  assert.equal(one([start('A'), { type: 'end', taskId: 'A', status: 'done', seq: 2 }, { type: 'resume', taskId: 'A', seq: 3 }, { type: 'end', taskId: 'A', status: 'stopped', seq: 4 }]).state, 'stopped');
});

test('a weak end only ends a task without an end', () => {
  assert.equal(one([start('A'), { type: 'end', taskId: 'A', status: 'error', seq: 1 }, { type: 'end', taskId: 'A', status: 'done', seq: 2, weak: true }]).state, 'error');
  assert.equal(one([start('A'), { type: 'end', taskId: 'A', status: 'done', seq: 2, weak: true }]).state, 'done');
  assert.equal(one([start('A'), { type: 'waiting', taskId: 'A', seq: 1 }, { type: 'end', taskId: 'A', status: 'done', seq: 2, weak: true }]).state, 'done');
  // a resume reopens what a weak end closed
  assert.equal(one([start('A'), { type: 'end', taskId: 'A', status: 'done', seq: 2, weak: true }, { type: 'resume', taskId: 'A', seq: 3 }]).state, 'running');
});

test('exit code: from the end that set the state; a resume clears it', () => {
  assert.equal(one([start('A'), { type: 'end', taskId: 'A', status: 'error', exitCode: 2, seq: 1 }]).exitCode, 2);
  assert.equal(one([start('A'), { type: 'end', taskId: 'A', status: 'error', exitCode: 2, seq: 1 }, { type: 'resume', taskId: 'A', seq: 2 }]).exitCode, null);
});

test('events of a task never started are dropped; a second start only adds its alias', () => {
  const m = fold([{ type: 'end', taskId: 'X', status: 'done', seq: 1 }, start('A'), start('A', 2, { alias: 'toolu_2' })]);
  assert.equal(m.has('X'), false);
  assert.deepEqual(m.get('A').aliases, ['toolu_A', 'toolu_2']);
  assert.equal(reduce(null, { type: 'end', taskId: 'X', status: 'done' }), null);
});

test('settle: no end → running while live / moving, waiting while live, else stopped; an end stays', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const open = () => one([start('A')]);
  const policy = { now, liveMs: 30 * 60_000, staleMs: 10 * 60_000 };
  assert.equal(settle(open(), { ...policy, live: true, movedAt: now - 5 * 60_000 }).state, 'running');
  assert.equal(settle(open(), { ...policy, live: true, movedAt: now - 40 * 60_000 }).state, 'stopped');
  assert.equal(settle(open(), { ...policy, live: false, movedAt: now - 5 * 60_000 }).state, 'running');
  assert.equal(settle(open(), { ...policy, live: false, movedAt: now - 20 * 60_000 }).state, 'stopped');
  assert.equal(settle(open(), { ...policy, live: true, movedAt: null }).state, 'running');
  assert.equal(settle(open(), { ...policy, live: true, movedAt: null, liveWithoutSign: false }).state, 'stopped');
  const waiting = () => one([start('A'), { type: 'waiting', taskId: 'A', seq: 1 }]);
  assert.equal(settle(waiting(), { ...policy, live: true, movedAt: now - 5 * 3600e3 }).state, 'waiting');
  assert.equal(settle(waiting(), { ...policy, live: false, movedAt: now - 5 * 3600e3 }).state, 'stopped');
  const done = one([start('A'), { type: 'end', taskId: 'A', status: 'done', seq: 1 }]);
  assert.equal(settle(done, { ...policy, live: false, movedAt: null }).state, 'done');
});

test('bgTasks: a harness without an adapter yet → []', () => {
  assert.deepEqual(bgTasks('antigravity', [{ type: 'tool', agent: { id: 'x' } }]), []);
  assert.deepEqual(bgTasks('claude', []), []);
});
