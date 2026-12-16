// 151: the server's cheap watch over what no engine event tells (terminal states, the Inbox's items)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { termsSig, inboxSig, startLiveWatch, WORKING_MS } from '../src/sessions/live-watch.js';

test('termsSig: working turns into idle after the quiet time; clocks alone change nothing', () => {
  const t = 1_000_000;
  const a = [{ id: 'x', dir: '/p', runId: 'r', title: 'S', lastAt: t - 100 }];
  assert.equal(termsSig(a, t), termsSig(a, t + 1000)); // still working
  assert.notEqual(termsSig(a, t), termsSig(a, t + WORKING_MS)); // went quiet → idle
  assert.equal(termsSig([{ ...a[0], lastAt: t - 50 }], t), termsSig(a, t)); // new output, the same state
  assert.notEqual(termsSig([{ ...a[0], sleeping: true }], t), termsSig(a, t));
  assert.notEqual(termsSig([{ ...a[0], waiting: { since: 5 } }], t), termsSig(a, t));
  assert.notEqual(termsSig([{ ...a[0], title: 'Renamed' }], t), termsSig(a, t));
  assert.equal(termsSig([{ id: 'b' }, { id: 'a' }], t), termsSig([{ id: 'a' }, { id: 'b' }], t)); // order-free
  assert.equal(termsSig(null), '[]');
});

test('inboxSig: the set of items', () => {
  assert.equal(inboxSig([{ key: 'b' }, { key: 'a' }]), inboxSig([{ key: 'a' }, { key: 'b' }]));
  assert.notEqual(inboxSig([{ key: 'a' }]), inboxSig([]));
});

test('startLiveWatch: the first look remembers, a change calls once, nothing while no page watches', () => {
  let now = 1_000_000;
  let list = [{ id: 'x', lastAt: now }];
  let watching = true;
  const calls = [];
  const w = startLiveWatch({ list: () => list, onChange: (k) => calls.push(k), everyMs: 1e6, watching: () => watching, now: () => now });
  try {
    assert.equal(w.check(), false);
    assert.equal(w.check(), false);
    now += WORKING_MS; // quiet
    assert.equal(w.check(), true);
    assert.deepEqual(calls, ['terms']);
    assert.equal(w.check(), false);
    watching = false;
    list = [];
    assert.equal(w.check(), false);
    assert.equal(calls.length, 1);
    watching = true;
    assert.equal(w.check(), true);
  } finally {
    w.stop();
  }
});
