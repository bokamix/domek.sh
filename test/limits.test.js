// plan limits – rate_limit_event parsing, run.limits + ~/.domek/limits.json, the gate "waits for the plan limit"
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-limits-')));
const mode = path.join(tmp, 'fake-mode'); // "event" → the fake prints a rate_limit_event, anything else → none
// the verbatim line from Claude Code 2.1.337
const REAL = '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1796550000,"rateLimitType":"five_hour","overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":0.13,"resetsAt":1796550000,"status":"allowed"},"seven_day":{"utilization":0.44,"resetsAt":1796796000,"status":"allowed"}}},"uuid":"027fbdd4-fe49-4ba4-9403-a38a9678ef2a","session_id":"94d4be17-ecfc-43c9-b406-e6fda8f32131"}';
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }));
  let m = '';
  try { m = fs.readFileSync(${JSON.stringify(mode)}, 'utf8').trim(); } catch {}
  if (m === 'event') console.log(${JSON.stringify(REAL)});
  if (m === 'high') {
    const reset = Math.floor(Date.now() / 1000) + 3600;
    console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: reset, rateLimitType: 'five_hour', isUsingOverage: false, unifiedWindows: { five_hour: { utilization: 0.92, resetsAt: reset }, seven_day: { utilization: 0.5, resetsAt: reset + 86400 } } } }));
  }
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.01, num_turns: 1, session_id: sid, permission_denials: [] }));
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';

const L = await import('../src/core/limits.js');
const { Engine } = await import('../src/core/engine.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns, loadState } = await import('../src/core/store.js');
const { runVerdict, failureStreak, NOT_COUNTED, taskState } = await import('../src/core/autostate.js');
const { outcome } = await import('../src/core/hub.js');
const { WakeTracker } = await import('../src/server/wake.js');

function project(schedules) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules });
  return dir;
}
const writeLimits = (o) => {
  fs.mkdirSync(path.dirname(L.limitsPath()), { recursive: true });
  fs.writeFileSync(L.limitsPath(), JSON.stringify(o));
};
const clearLimits = () => fs.rmSync(L.limitsPath(), { force: true });
const reading = (util, resetsAt, at = '2026-11-28T07:00:00.000Z') => ({ fiveHour: { utilization: util, resetsAt, status: 'allowed' }, sevenDay: { utilization: 0.61, resetsAt: '2026-12-01T00:00:00.000Z', status: 'allowed' }, at });

test('parses the real rate_limit_event (fractions, epoch seconds, overage)', () => {
  const p = L.parseRateLimit(JSON.parse(REAL), new Date('2026-12-06T06:42:52Z'));
  assert.equal(p.fiveHour.utilization, 0.13);
  assert.equal(p.fiveHour.resetsAt, new Date(1796550000 * 1000).toISOString());
  assert.equal(p.sevenDay.utilization, 0.44);
  assert.equal(p.sevenDay.resetsAt, new Date(1796796000 * 1000).toISOString());
  assert.equal(p.overageStatus, 'rejected');
  assert.equal(p.isUsingOverage, false);
  assert.equal(p.at, '2026-12-06T06:42:52.000Z');
  assert.equal(L.parseRateLimit({ type: 'result' }), null);
  assert.equal(L.parseRateLimit({ type: 'rate_limit_event', rate_limit_info: {} }), null);
  // the last event of a stream wins
  const later = JSON.parse(REAL);
  later.rate_limit_info.unifiedWindows.five_hour.utilization = 0.5;
  assert.equal(L.limitsFromEvents([JSON.parse(REAL), { type: 'assistant' }, later]).fiveHour.utilization, 0.5);
});

test('a Claude run saves its reading on the run and in limits.json; a run without the event leaves the file alone', async () => {
  clearLimits();
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'hi' }]);
  const e = new Engine(dir, { mode: 'test' });
  const keep = setInterval(() => {}, 1000); // the fake claude is detached (unref) – hold the event loop
  try {
    fs.writeFileSync(mode, 'event');
    const r1 = await e.runNow('a').done;
    assert.equal(r1.limits.fiveHour.utilization, 0.13);
    assert.equal(r1.limits.sevenDay.utilization, 0.44);
    const saved = L.readLimits();
    assert.equal(saved.fiveHour.utilization, 0.13);
    assert.equal(saved.source.runId, r1.id);
    const before = fs.readFileSync(L.limitsPath(), 'utf8');
    fs.writeFileSync(mode, 'none');
    const r2 = await e.runNow('a').done;
    assert.equal(r2.limits, undefined);
    assert.equal(fs.readFileSync(L.limitsPath(), 'utf8'), before);
    assert.equal(listRuns(dir).find((r) => r.id === r1.id).limits.fiveHour.utilization, 0.13);
  } finally {
    clearInterval(keep);
  }
});

test('an older reading never replaces a newer one', () => {
  clearLimits();
  assert.ok(L.saveLimits(reading(0.5, '2026-11-28T12:00:00Z', '2026-11-28T08:00:00.000Z')));
  assert.equal(L.saveLimits(reading(0.9, '2026-11-28T12:00:00Z', '2026-11-28T07:00:00.000Z')), false);
  assert.equal(L.readLimits().fiveHour.utilization, 0.5);
});

test('gate: a scheduled Claude run above 80% waits (one record, no start), then starts after the reset', () => {
  writeLimits(reading(0.86, '2026-11-28T10:30:00.000Z'));
  const dir = project([
    { id: 'a', name: 'A', schedule: 'every 1 minutes', prompt: 'hi' },
    { id: 'h', name: 'H', schedule: 'every 1 minutes', prompt: 'hi', agent: 'hermes' },
  ]);
  const e = new Engine(dir, { mode: 'test', wake: new WakeTracker({ probe: () => 'full' }) });
  const fired = [];
  e.fire = (s, trigger, when, opts) => {
    fired.push({ id: s.id, trigger, when, opts });
    return { run: { id: 'x' }, done: Promise.resolve({}) };
  };
  e.tick(new Date('2026-11-28T09:00:05Z')); // first sighting
  e.tick(new Date('2026-11-28T09:01:05Z'));
  assert.deepEqual(fired.map((f) => f.id), ['h'], 'the Hermes task is not gated, the Claude one is');
  let waits = listRuns(dir).filter((r) => r.status === 'waiting_limit');
  assert.equal(waits.length, 1);
  assert.equal(waits[0].scheduleId, 'a');
  assert.equal(waits[0].limitResetsAt, '2026-11-28T10:30:00.000Z');
  assert.match(waits[0].error, /86%/);
  assert.ok(loadState(dir).sched.a.pendingLimit);
  // still waiting: more due runs fold into the one waiting – no second record, no start
  e.tick(new Date('2026-11-28T09:02:05Z'));
  e.tick(new Date('2026-11-28T09:03:05Z'));
  waits = listRuns(dir).filter((r) => r.status === 'waiting_limit');
  assert.equal(waits.length, 1);
  assert.equal(fired.filter((f) => f.id === 'a').length, 0);
  // the automation's status says why, with the reset time
  const runs = listRuns(dir);
  const st = taskState(e.schedules.find((s) => s.id === 'a'), runs, { sched: loadState(dir).sched.a });
  assert.equal(st.status, 'waiting-limit');
  assert.match(st.line, /plan limit/);
  // after the reset: exactly one start, the wait is gone
  e.tick(new Date('2026-11-28T10:30:10Z'));
  const a = fired.filter((f) => f.id === 'a');
  assert.equal(a.length, 1);
  assert.equal(a[0].trigger, 'schedule');
  assert.ok(a[0].opts.extra.limitWaitedMs > 0);
  assert.equal(loadState(dir).sched.a.pendingLimit, undefined);
  e.tick(new Date('2026-11-28T10:30:20Z'));
  assert.equal(fired.filter((f) => f.id === 'a').length, 1);
});

test('gate: below 80%, or a reset already past, lets the run start; a newer low reading releases the wait early', () => {
  assert.equal(L.limitGate(new Date('2026-11-28T09:00:00Z'), reading(0.8, '2026-11-28T10:00:00Z')), null);
  assert.equal(L.limitGate(new Date('2026-11-28T11:00:00Z'), reading(0.95, '2026-11-28T10:00:00Z')), null);
  assert.ok(L.limitGate(new Date('2026-11-28T09:00:00Z'), reading(0.81, '2026-11-28T10:00:00Z')));
  writeLimits(reading(0.9, '2026-11-28T12:00:00.000Z'));
  const dir = project([{ id: 'a', name: 'A', schedule: 'every 1 minutes', prompt: 'hi' }]);
  const e = new Engine(dir, { mode: 'test' });
  const fired = [];
  e.fire = (s, trigger) => (fired.push(trigger), { run: { id: 'x' }, done: Promise.resolve({}) });
  e.tick(new Date('2026-11-28T09:00:05Z'));
  e.tick(new Date('2026-11-28T09:01:05Z'));
  assert.equal(fired.length, 0);
  // a human's session read 30% after the wait began → the run starts before the reset
  writeLimits(reading(0.3, '2026-11-28T12:00:00.000Z', '2026-11-28T09:01:30.000Z'));
  e.tick(new Date('2026-11-28T09:01:40Z'));
  assert.deepEqual(fired, ['schedule']);
});

test('"waits for the plan limit" is not a failure: no auto-pause count, no streak break, grey outcome', () => {
  assert.ok(NOT_COUNTED.has('waiting-limit'));
  const w = { id: '2', scheduleId: 'a', status: 'waiting_limit', startedAt: '2026-11-28T09:02:00Z', error: 'waits for the plan limit' };
  const v = runVerdict(w);
  assert.equal(v.state, 'waiting-limit');
  assert.equal(v.delivered, null);
  assert.equal(outcome(w), 'missed');
  const runs = [
    { id: '3', scheduleId: 'a', status: 'error', error: 'boom', startedAt: '2026-11-28T09:03:00Z' },
    w,
    { id: '1', scheduleId: 'a', status: 'error', error: 'boom', startedAt: '2026-11-28T09:01:00Z' },
  ];
  assert.equal(failureStreak(runs, 'a').count, 2);
  assert.equal(failureStreak([w], 'a').count, 0);
});

test('limitsView: the bar data, a reset window shows no stale %', () => {
  const lim = reading(0.42, '2026-11-28T14:10:00.000Z');
  const v = L.limitsView(new Date('2026-11-28T12:00:00Z'), lim);
  assert.equal(v.fiveHour.pct, 42);
  assert.equal(v.sevenDay.pct, 61);
  assert.equal(v.at, lim.at);
  assert.equal(v.gate, null);
  const after = L.limitsView(new Date('2026-11-28T15:00:00Z'), lim);
  assert.equal(after.fiveHour.pct, null);
  assert.equal(after.fiveHour.stale, true);
  assert.ok(L.limitsView(new Date('2026-11-28T12:00:00Z'), reading(0.9, '2026-11-28T14:10:00.000Z')).gate);
  assert.equal(L.limitsView(new Date(), null), null);
});

test('end to end: a run that reports 92% of the 5-hour window holds the next scheduled run', async () => {
  clearLimits();
  const dir = project([{ id: 'a', name: 'A', schedule: 'every 1 minutes', prompt: 'hi' }]);
  const e = new Engine(dir, { mode: 'test', wake: new WakeTracker({ probe: () => 'full' }) });
  const keep = setInterval(() => {}, 1000);
  try {
    fs.writeFileSync(mode, 'high');
    const r = await e.runNow('a').done; // "Run now" is never gated
    assert.equal(r.status, 'success');
    assert.equal(r.limits.fiveHour.utilization, 0.92);
  } finally {
    clearInterval(keep);
  }
  const fired = [];
  e.fire = (s, trigger) => (fired.push(trigger), { run: { id: 'x' }, done: Promise.resolve({}) });
  const t0 = Date.now();
  e.tick(new Date(t0));
  e.tick(new Date(t0 + 61_000));
  assert.deepEqual(fired, []);
  assert.equal(listRuns(dir).filter((x) => x.status === 'waiting_limit').length, 1);
});

test('the run that waited does not start in a DarkWake after the reset – only once the computer is fully awake', () => {
  writeLimits(reading(0.9, '2026-11-28T10:00:00.000Z'));
  const dir = project([{ id: 'a', name: 'A', schedule: 'every 1 minutes', prompt: 'hi' }]);
  let probe = 'full';
  const e = new Engine(dir, { mode: 'test', wake: new WakeTracker({ probe: () => probe }) });
  const fired = [];
  e.fire = (s, trigger) => (fired.push(trigger), { run: { id: 'x' }, done: Promise.resolve({}) });
  e.tick(new Date('2026-11-28T09:00:05Z'));
  e.tick(new Date('2026-11-28T09:01:05Z'));
  assert.ok(loadState(dir).sched.a.pendingLimit);
  probe = 'dark'; // slept through the reset, woke in a DarkWake
  e.tick(new Date('2026-11-28T10:05:00Z'));
  assert.deepEqual(fired, []);
  probe = 'full';
  e.tick(new Date('2026-11-28T10:05:10Z'));
  assert.deepEqual(fired, ['schedule']);
});
