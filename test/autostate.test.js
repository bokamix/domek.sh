// 069 H: the automation state model (delivered vs. remarks, stopped, missed + catch-up, trends), auto-pause, catch-up
// only after a full wake, sleep not counted towards timeoutMin. Fake `claude` only, temporary CCS_HOME.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-autostate-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  const out = () => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '## Report\\n\\nReviewed 11 sessions. Suggestions: 6\\nmore', session_id: sid }));
  if (input.includes('SLEEP')) setTimeout(out, 30000);
  else out();
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');

const { Engine } = await import('../src/core/engine.js');
const { Hub, outcome, projectStats } = await import('../src/core/hub.js');
const { saveConfig, loadConfig } = await import('../src/core/config.js');
const { listRuns, saveRun, loadState, saveState } = await import('../src/core/store.js');
const { registerProject } = await import('../src/core/registry.js');
const { startVerify } = await import('../src/sessions/verify.js');
const { projectView, runSummary, stopRunning, runView } = await import('../src/appdata.js');
const { overviewView } = await import('../src/core/overview.js');
const A = await import('../src/core/autostate.js');
const { WakeTracker, awakeTimer, parseSystemState, systemWakeState } = await import('../src/server/wake.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const keepAlive = setInterval(() => {}, 1000); // claude processes and awakeTimer are unref'd
after(() => clearInterval(keepAlive));
let n = 0;
function project(schedules, extra = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules, ...extra });
  registerProject(dir, { approve: true });
  return dir;
}
const rid = (sid, tag = 'r') => `20261201-${String(100000 + ++n)}-${sid}-${tag}`;
const iso = (d) => new Date(d).toISOString();
const quiet = { mode: 'test', log: () => {} };

test('firstLine: the first line worth showing of an agent answer', () => {
  assert.equal(A.firstLine('\n\n## Daily review\n\nReviewed 11 + 10 sessions.'), 'Daily review');
  assert.equal(A.firstLine('---\n```js\ncode\n```\n**Summary:**\nDone: 6 suggestions'), 'Summary');
  assert.equal(A.firstLine('| a | b |\n|---|---|'), '| a | b |');
  assert.equal(A.firstLine('> Sugestie: 6'), 'Sugestie: 6');
  assert.equal(A.firstLine(''), null);
  assert.equal(A.firstLine(null), null);
  assert.equal(A.firstLine('x'.repeat(300), 50).length, 50);
});

test('runVerdict: delivered and remarks are separate; stopped and timeout are not mixed up', () => {
  const ok = A.runVerdict({ status: 'success', result: 'ok', verify: { state: 'done', status: 'warning', summary: 'wrote a script outside the project' } });
  assert.deepEqual([ok.state, ok.delivered, ok.note], ['done', true, 'wrote a script outside the project']);
  const notDone = A.runVerdict({ status: 'success', result: 'x', verify: { state: 'done', status: 'error', summary: 'no report file' } });
  assert.deepEqual([notDone.state, notDone.delivered, notDone.reason, notDone.error], ['failed', false, 'verify', 'no report file']);
  const to = A.runVerdict({ status: 'error', timedOut: true, error: 'timed out after 90 min – stopped', verify: { state: 'done', status: 'error', summary: '', auto: true } });
  assert.deepEqual([to.state, to.delivered, to.reason, to.error], ['failed', false, 'timeout', 'timed out after 90 min – stopped']);
  assert.equal(A.runVerdict({ status: 'interrupted', error: 'stopped (SIGTERM)' }).reason, 'interrupted');
  assert.equal(A.runVerdict({ status: 'error', error: 'failed to start "x": ENOENT' }).reason, 'start');
  const st = A.runVerdict({ status: 'stopped', error: 'stopped by you' });
  assert.deepEqual([st.state, st.delivered], ['stopped', null]);
  assert.equal(A.runVerdict({ status: 'success', verify: { state: 'checking' } }).state, 'checking');
  assert.equal(A.runVerdict({ status: 'missed' }).delivered, null);
  const miss = A.runVerdict({ status: 'success', result: 'x', missingOutputs: ['report'], verify: { state: 'done', status: 'warning', summary: 'Required output missing: report.' } });
  assert.deepEqual([miss.state, miss.delivered, miss.reason, miss.error], ['failed', false, 'missing-output', 'missing required output: report']);
  assert.equal(outcome({ status: 'stopped' }), 'stopped');
});

test('180: one run state – error wins over the verifier, a remark is warning (⚠), the same in hub and autostate', () => {
  const V = (status) => ({ state: 'done', status, summary: `verifier says ${status}` });
  const cases = [
    [{ status: 'error', error: 'error_during_execution', verify: V('done') }, 'error'], // error + pass
    [{ status: 'error', error: 'error_during_execution', verify: V('warning') }, 'error'], // error + warn
    [{ status: 'success', result: 'ok', verify: V('warning') }, 'warning'], // ok + warn
    [{ status: 'success', result: 'ok', verify: V('done') }, 'done'], // ok + pass
    [{ status: 'running' }, 'running'],
    [{ status: 'success', result: 'ok' }, 'done'],
    [{ status: 'success', result: 'ok', verify: V('error') }, 'error'],
    [{ status: 'interrupted', verify: V('done') }, 'error'],
    [{ status: 'success', result: 'ok', verify: { ...V('warning'), accepted: true } }, 'done'], // "Not a problem" – plain done
    [{ status: 'success', verify: { state: 'checking' } }, 'checking'],
    [{ status: 'waiting_input' }, 'waiting'],
    [{ status: 'waiting_approval' }, 'waiting'],
    [{ status: 'waiting_limit' }, 'missed'],
    [{ status: 'blocked_config' }, 'missed'],
    [{ status: 'skipped' }, 'missed'],
    [{ status: 'stopped' }, 'stopped'],
  ];
  for (const [r, want] of cases) {
    assert.equal(A.runOutcome(r), want, JSON.stringify(r));
    assert.equal(outcome(r), want, `hub.outcome ${JSON.stringify(r)}`);
  }
  // the automation's status line and its bar read the same run the same way
  const errPass = A.runVerdict(cases[0][0]);
  assert.equal(errPass.state, 'failed');
  const okWarn = A.runVerdict(cases[2][0]);
  assert.deepEqual([okWarn.state, !!okWarn.note], ['done', true]);
});

test('similarNotes: the same remark in other words (path folder or shared words); different remarks are not', () => {
  const a = 'The agent saved a helper script to ~/.hermes/cache/scratch/review.py, outside the allowed folders.';
  const b = 'Rule broken: scratch script written in ~/.hermes/cache/scratch/x.py';
  const c = 'Transcript truncated: only 5 of 7 suggestions visible, cannot confirm all suggestions.';
  const d = 'Shortened transcript – 5 of 7 suggestions visible; cannot confirm the remaining suggestions';
  assert.equal(A.similarNotes(a, b), true);
  assert.equal(A.similarNotes(c, d), true);
  assert.equal(A.similarNotes(a, c), false);
  assert.equal(A.similarNotes('', a), false);
});

test('taskState: missed + catch-up are one entry, runCount = entries, last result, status line, the user case trends', () => {
  // the user's case (069 report): ⚠ ⚠ ⚠, missed → catch-up interrupted after 89 min, missed → catch-up timed out, ⚠
  const s = { id: 'rv', name: 'Review', enabled: true, error: null, pauseAfterErrors: 5 };
  const day = (d, h, m = 0) => new Date(2026, 11, d, h, m).toISOString();
  const note = (p) => ({ state: 'done', status: 'warning', summary: `The agent wrote a helper script to ~/.hermes/cache/scratch/${p}.py – outside the project.` });
  const runs = [
    { id: 'r7', scheduleId: 'rv', status: 'success', trigger: 'schedule', startedAt: day(5, 7), finishedAt: day(5, 7, 4), result: '# Daily\nReviewed 11 + 10 sessions. Suggestions: 6', verify: note('a') },
    { id: 'r6', scheduleId: 'rv', status: 'error', trigger: 'catch-up', scheduledFor: day(4, 7), startedAt: day(4, 7, 3), finishedAt: day(4, 8, 35), timedOut: true, error: 'timed out after 90 min – stopped', verify: { state: 'done', status: 'error', summary: '', auto: true } },
    { id: 'm6', scheduleId: 'rv', status: 'missed', scheduledFor: day(4, 7), startedAt: day(4, 7, 3), missedCount: 1, error: 'missed 1 run(s) – the scheduler was not running then (catchUp: catching up now)' },
    { id: 'r5', scheduleId: 'rv', status: 'interrupted', trigger: 'catch-up', scheduledFor: day(3, 7), startedAt: day(3, 7, 6), finishedAt: day(3, 8, 35), error: 'waiting for model response 2364 s', verify: { state: 'done', status: 'error', summary: 'waiting for model response 2364 s', auto: true } },
    { id: 'm5', scheduleId: 'rv', status: 'missed', scheduledFor: day(3, 7), startedAt: day(3, 7, 6), missedCount: 1 },
    { id: 'r4', scheduleId: 'rv', status: 'success', trigger: 'schedule', startedAt: day(2, 7), finishedAt: day(2, 7, 5), result: 'Suggestions: 7', verify: note('b') },
    { id: 'r3', scheduleId: 'rv', status: 'success', trigger: 'schedule', startedAt: day(1, 7), finishedAt: day(1, 7, 5), result: 'Suggestions: 5', verify: { state: 'done', status: 'warning', summary: 'transcript cut: 5 of 7 visible' } },
    { id: 'o1', scheduleId: 'other', status: 'error', startedAt: day(5, 6) },
  ];
  const now = new Date(2026, 11, 5, 9, 0);
  const fold = A.foldMissed(runs);
  assert.deepEqual([...fold.hidden].sort(), ['m5', 'm6']);
  assert.deepEqual(fold.folded.get('r6'), { missedCount: 1, missedId: 'm6' });
  const st = A.taskState(s, runs, { now, fold });
  assert.equal(st.runCount, 5); // 7 run files of this task, 2 missed folded
  assert.equal(st.history.length, 5);
  assert.deepEqual(st.history.map((h) => h.state), ['done', 'done', 'failed', 'failed', 'done']); // oldest → newest
  assert.deepEqual(st.history.map((h) => h.notes), [true, true, false, false, true]);
  assert.equal(st.history[3].missedCount, 1);
  assert.equal(st.status, 'notes');
  assert.match(st.line, /^Done today 07:00 – check this · Daily$/);
  assert.deepEqual(st.lastResult, { id: 'r7', at: runs[0].startedAt, when: 'today 07:00', text: 'Daily' });
  assert.equal(st.last.delivered, true);
  assert.match(st.last.note, /scratch/);
  assert.deepEqual(st.counts, { done: 0, notes: 3, failed: 2, stopped: 0, missed: 0 });
  // trends: 2 of 2 catch-ups died (limit / interrupted); not a current streak (the newest run delivered)
  const kinds = st.trend.map((t) => t.kind);
  assert.deepEqual(kinds, ['catch-up-failing']);
  assert.match(st.trend[0].text, /^2 of 2 catch-ups failed \(stopped midway\)/);
  assert.equal(st.streak, null);
  // the error is never repeated by the verifier's automatic verdict
  assert.equal(A.runFacts(runs[1]).error, 'timed out after 90 min – stopped');
});

test('taskState: error streak, same remark 3×, stopped is neither a failure nor breaks a streak, paused, pending catch-up', () => {
  const s = { id: 't', name: 'T', enabled: true, error: null };
  const t0 = new Date(2026, 11, 5, 10, 0).getTime();
  const at = (i) => new Date(t0 - i * 3600e3).toISOString();
  const runs = [
    { id: 'a', scheduleId: 't', status: 'error', error: 'Tests failed after updating react-dom', startedAt: at(0) },
    { id: 'b', scheduleId: 't', status: 'stopped', error: 'stopped by you', startedAt: at(1) },
    { id: 'c', scheduleId: 't', status: 'error', error: 'Tests failed after updating react-dom', startedAt: at(2) },
    { id: 'd', scheduleId: 't', status: 'skipped', startedAt: at(3) },
    { id: 'e', scheduleId: 't', status: 'error', error: 'Tests failed after updating react-dom', startedAt: at(4) },
    { id: 'f', scheduleId: 't', status: 'success', result: 'ok', startedAt: at(5) },
  ];
  const st = A.taskState(s, runs, { now: new Date(t0) });
  assert.equal(st.status, 'failing');
  assert.equal(st.line, '3× in a row: Tests failed after updating react-dom');
  assert.deepEqual(st.streak, { count: 3, reason: 'error', text: '3× in a row: Tests failed after updating react-dom' });
  assert.equal(st.counts.stopped, 1);
  assert.deepEqual(A.failureStreak(runs, 't'), { count: 3, last: { id: 'a', error: 'Tests failed after updating react-dom', reason: 'error' } });
  assert.equal(A.failureStreak(runs, 't', at(2)).count, 1); // only runs after the last re-enable
  assert.equal(A.failureStreak([{ id: 'x', scheduleId: 't', status: 'running', startedAt: at(0) }, ...runs], 't'), null);
  // newest run stopped by the user: its own grey status, not a failure
  const stopped = A.taskState(s, [{ id: 's', scheduleId: 't', status: 'stopped', startedAt: at(0) }, { id: 'f', scheduleId: 't', status: 'success', result: 'ok', startedAt: at(1) }], { now: new Date(t0) });
  assert.equal(stopped.status, 'ok'); // the last delivered run decides; the stop is shown in the bar
  assert.equal(stopped.history[1].state, 'stopped');
  const onlyStopped = A.taskState(s, [{ id: 's', scheduleId: 't', status: 'stopped', startedAt: at(0) }], { now: new Date(t0) });
  assert.equal(onlyStopped.status, 'stopped');
  // the same ⚠ three times in other words
  const w = (id, i, sum) => ({ id, scheduleId: 't', status: 'success', result: 'Report written', startedAt: at(i), verify: { state: 'done', status: 'warning', summary: sum } });
  const notes = A.taskState(s, [w('1', 0, 'Script left in ~/.hermes/cache/scratch/a.py'), w('2', 1, 'The agent wrote ~/.hermes/cache/scratch/b.py, outside the project'), w('3', 2, 'helper in ~/.hermes/cache/scratch/c.py breaks the rule')], { now: new Date(t0) });
  assert.deepEqual(notes.trend.map((t) => [t.kind, t.count]), [['same-note', 3]]);
  const diff = A.taskState(s, [w('1', 0, 'Script left in ~/.hermes/cache/scratch/a.py'), w('2', 1, 'No date in the report title'), w('3', 2, 'Script left in ~/.hermes/cache/scratch/c.py')], { now: new Date(t0) });
  assert.deepEqual(diff.trend, []);
  // paused (disabled + the reason in state) and a catch-up waiting for the wake
  const paused = A.taskState({ ...s, enabled: false }, runs, { now: new Date(t0), sched: { paused: { at: at(0), errors: 5, limit: 5, error: 'boom' } } });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.line, 'Paused after 5 failures in a row: boom');
  assert.equal(A.taskState({ ...s, enabled: false }, runs, { now: new Date(t0) }).status, 'disabled');
  const pend = A.taskState(s, [runs[5]], { now: new Date(t0), sched: { pendingCatchUp: { scheduledFor: at(0), since: at(0), wake: 'dark' } } });
  assert.equal(pend.status, 'catch-up-pending');
  assert.equal(pend.catchUpPending.wake, 'dark');
  assert.equal(A.taskState(s, [], { now: new Date(t0) }).status, 'never');
});

test('WakeTracker: gaps over a minute are sleep; DarkWake waits, full wake goes, no answer → stable ticks', () => {
  let probe = 'dark';
  const w = new WakeTracker({ probe: () => probe, stableMs: 180_000 });
  const t = Date.parse('2026-12-03T05:00:00Z');
  assert.equal(w.tick(t), null);
  assert.equal(w.tick(t + 10_000), null);
  assert.deepEqual(w.fullyAwake(t + 10_000), { awake: true, state: 'no-sleep', since: null }); // never slept: the user is there
  const gap = w.tick(t + 10_000 + 2 * 3600e3);
  assert.equal(gap.to - gap.from, 2 * 3600e3);
  assert.equal(w.sleptBetween(t, t + 3 * 3600e3), 2 * 3600e3);
  assert.equal(w.sleptBetween(t + 3600e3, t + 3 * 3600e3), 3600e3 + 10_000); // clipped to the window
  assert.equal(w.fullyAwake(gap.to).awake, false);
  assert.equal(w.fullyAwake(gap.to + 14 * 60_000).awake, false);
  assert.equal(w.fullyAwake(gap.to + 15 * 60_000).awake, true, '"dark" is capped: 15 min of ticks on time = awake');
  probe = 'full';
  assert.equal(w.fullyAwake(gap.to).awake, true);
  probe = 'unknown';
  assert.equal(w.fullyAwake(gap.to + 60_000).awake, false);
  assert.equal(w.fullyAwake(gap.to + 180_000).awake, true);
  assert.equal(parseSystemState('Current System Capabilities are: CPU Graphics Audio Network\nCurrent Power State: 4'), 'full');
  assert.equal(parseSystemState('Current System Capabilities are: CPU Network\n'), 'dark');
  assert.equal(parseSystemState(''), 'unknown');
  process.env.CCS_WAKE_STATE = 'dark';
  assert.equal(systemWakeState(), 'dark');
  delete process.env.CCS_WAKE_STATE;
});

test('awakeTimer: sleep does not count towards the limit (a check that comes late counts only its planned step)', async () => {
  let clock = 0;
  let fired = null;
  const t = awakeTimer(60_000, (awake, slept) => (fired = { awake, slept }), { stepMs: 15_000, now: () => clock });
  t.stop(); // drive it by hand
  clock = 15_000;
  t._check();
  clock = 15_000 + 3600e3; // the Mac slept an hour, the timer fires on wake
  t._check();
  assert.equal(fired, null);
  assert.ok(t.sleptMs() >= 3600e3 - 15_000);
  clock += 15_000;
  t._check();
  clock += 15_000;
  t._check();
  assert.ok(fired, 'stops after 60 s awake');
  assert.equal(fired.awake, 60_000);
  // real timers: a tiny limit still fires
  const done = await new Promise((resolve) => awakeTimer(50, (awake) => resolve(awake), { stepMs: 20 }));
  assert.ok(done >= 50);
});

test('enforceTimeouts: time asleep is not run time', async () => {
  const dir = project([{ id: 't', name: 'T', schedule: 'daily 9:00', prompt: 'x' }]);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  child.unref();
  await sleep(300);
  const start = Date.now();
  saveRun(dir, { id: '20261128-090000-t-slpt', scheduleId: 't', name: 'T', status: 'running', pid: child.pid, startedAt: iso(start), timeoutMin: 1 });
  const e = new Engine(dir, quiet);
  e.wake.tick(start + 5_000);
  e.wake.tick(start + 5_000 + 10 * 60_000); // slept 10 min
  e.enforceTimeouts(new Date(start + 10 * 60_000 + 40_000)); // 10 min 40 s on the wall clock, 40 s awake
  assert.equal(listRuns(dir).find((r) => r.id === '20261128-090000-t-slpt').status, 'running');
  e.enforceTimeouts(new Date(start + 11 * 60_000 + 30_000)); // 90 s awake
  const r = listRuns(dir).find((x) => x.id === '20261128-090000-t-slpt');
  assert.equal(r.status, 'error');
  assert.match(r.error, /timed out after 1 min/);
  e.stop();
  try {
    process.kill(child.pid, 'SIGKILL');
  } catch {}
});

test('catch-up: waits through DarkWake, fires once on full wake, one entry with the missed run', async () => {
  const dir = project([{ id: 'c', name: 'C', schedule: 'daily 7:00', prompt: 'catch me', catchUp: true, verify: false }]);
  let probe = 'dark';
  const e = new Engine(dir, { ...quiet, wake: new WakeTracker({ probe: () => probe }) });
  const fired = [];
  const fire = e.fire.bind(e);
  e.fire = (...a) => {
    const r = fire(...a);
    fired.push(r);
    return r;
  };
  e.tick(new Date(2026, 11, 2, 22, 0)); // first sighting
  e.tick(new Date(2026, 11, 2, 22, 0, 10));
  // the Mac sleeps over 7:00 and wakes in the dark at 7:06
  e.tick(new Date(2026, 11, 3, 7, 6, 49));
  assert.equal(fired.length, 0, 'no catch-up in DarkWake');
  let st = loadState(dir).sched.c;
  assert.equal(st.pendingCatchUp.scheduledFor, new Date(2026, 11, 3, 7, 0).toISOString());
  assert.equal(st.pendingCatchUp.wake, 'dark');
  assert.equal(listRuns(dir).filter((r) => r.status === 'missed').length, 1);
  // more dark wakes every 15 min: still nothing
  e.tick(new Date(2026, 11, 3, 7, 21, 0));
  assert.equal(fired.length, 0);
  const hub = new Hub({ mode: 'list' });
  hub.engines.set(dir, e);
  hub.dirs = () => [dir];
  const pv = projectView(hub, dir, new Date(2026, 11, 3, 7, 22));
  assert.equal(pv.schedules[0].state.status, 'catch-up-pending');
  // the check before the run (warmed up while the catch-up waits) has its answer by the time the lid opens
  await (await import('../src/guards/preflight.js')).preflight(dir, e.schedules[0]);
  // the user opens the lid
  probe = 'full';
  e.tick(new Date(2026, 11, 3, 8, 58, 0));
  assert.equal(fired.length, 1);
  const keep = setInterval(() => {}, 1000);
  try {
    await fired[0].done;
  } finally {
    clearInterval(keep);
  }
  st = loadState(dir).sched.c;
  assert.equal(st.pendingCatchUp, undefined);
  const run = listRuns(dir).find((r) => r.trigger === 'catch-up');
  assert.equal(run.scheduledFor, new Date(2026, 11, 3, 7, 0).toISOString());
  assert.equal(run.missedCount, 1);
  assert.ok(run.catchUpWaitedMs >= 100 * 60_000);
  // one entry in the history and the bar: the missed record is folded into the catch-up
  const v = projectView(hub, dir, new Date(2026, 11, 3, 9, 0));
  const rows = v.runs.filter((r) => r.scheduleId === 'c');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].facts.missedCount, 1);
  assert.equal(rows[0].facts.catchUp, true);
  assert.equal(rows[0].facts.resultLine, 'Report');
  assert.equal(v.schedules[0].runCount, 1);
  assert.equal(v.schedules[0].state.status, 'ok');
  assert.equal(v.schedules[0].state.lastResult.text, 'Report');
  // nothing more fires
  e.tick(new Date(2026, 11, 3, 8, 58, 10));
  assert.equal(fired.length, 1);
  e.stop();
});

test('catch-up: a run on time replaces a catch-up still waiting; turning the task off drops it', () => {
  const dir = project([{ id: 'c', name: 'C', schedule: 'every 1h', prompt: 'SLEEP', catchUp: true, verify: false, timeoutMin: 0.05 }]);
  const e = new Engine(dir, { ...quiet, wake: new WakeTracker({ probe: () => 'dark' }) });
  const fired = [];
  e.fire = (s, trigger) => (fired.push(trigger), { run: {}, done: Promise.resolve({}) });
  e.tick(new Date(2026, 11, 3, 5, 30));
  e.tick(new Date(2026, 11, 3, 7, 30)); // slept: 6:00 and 7:00 missed → waits
  assert.ok(loadState(dir).sched.c.pendingCatchUp);
  e.tick(new Date(2026, 11, 3, 8, 0, 20)); // 8:00 on time
  assert.deepEqual(fired, ['schedule']);
  assert.equal(loadState(dir).sched.c.pendingCatchUp, undefined);
  e.tick(new Date(2026, 11, 3, 10, 30)); // slept again
  assert.ok(loadState(dir).sched.c.pendingCatchUp);
  saveConfig(dir, { schedules: [{ id: 'c', name: 'C', schedule: 'every 1h', prompt: 'SLEEP', catchUp: true, enabled: false }] });
  e.reload();
  e.tick(new Date(2026, 11, 3, 10, 30, 10));
  assert.equal(loadState(dir).sched.c.pendingCatchUp, undefined);
  e.stop();
});

test('auto-pause after N failures in a row: turned off with a reason; turning it on resumes and counts from zero', () => {
  const dir = project([{ id: 'd', name: 'Deps', schedule: 'daily 7:30', prompt: 'x', pauseAfterErrors: 3 }, { id: 'n', name: 'Never', schedule: 'daily 7:30', prompt: 'x', pauseAfterErrors: 0 }]);
  const e = new Engine(dir, quiet);
  e.tick(new Date(2026, 11, 5, 7, 0)); // first sighting of both
  e.tick(new Date(2026, 11, 5, 7, 0, 5)); // 069 I: the count starts here (streakFrom)
  const fail =(sid, h, extra = {}) => saveRun(dir, { id: rid(sid, 'f'), scheduleId: sid, name: sid, status: 'error', error: 'Tests failed after updating react-dom', startedAt: new Date(2026, 11, 5, h).toISOString(), finishedAt: new Date(2026, 11, 5, h, 5).toISOString(), verify: { state: 'done', status: 'error', summary: '', auto: true }, ...extra });
  fail('d', 8);
  fail('d', 9);
  saveRun(dir, { id: rid('d', 's'), scheduleId: 'd', name: 'd', status: 'stopped', startedAt: new Date(2026, 11, 5, 9, 30).toISOString() });
  e.tick(new Date(2026, 11, 5, 12, 0, 10));
  assert.equal(loadConfig(dir).schedules[0].enabled, true, '2 failures (a stop between does not count) – not yet');
  fail('d', 10);
  for (const h of [8, 9, 10, 11]) fail('n', h);
  e.tick(new Date(2026, 11, 5, 12, 0, 20));
  const c = loadConfig(dir).schedules;
  assert.equal(c[0].enabled, false, 'paused after 3');
  assert.equal(c[1].enabled, true, 'pauseAfterErrors 0 = never');
  const p = loadState(dir).sched.d.paused;
  assert.deepEqual([p.errors, p.limit, p.reason, p.error], [3, 3, 'error', 'Tests failed after updating react-dom']);
  const hub = new Hub({ mode: 'list' });
  hub.engines.set(dir, e);
  hub.dirs = () => [dir];
  const s = projectView(hub, dir, new Date(2026, 11, 5, 12, 1)).schedules[0];
  assert.equal(s.state.status, 'paused');
  assert.equal(s.state.line, 'Paused after 3 failures in a row: Tests failed after updating react-dom');
  assert.equal(s.pauseAfterErrors, 3);
  // the user turns it on (the file, like the app's toggle): resumed, the old streak no longer counts
  const raw = loadConfig(dir).config;
  raw.schedules[0].enabled = true;
  saveConfig(dir, raw);
  e.reload();
  e.tick(new Date(2026, 11, 5, 12, 5));
  assert.equal(loadConfig(dir).schedules[0].enabled, true);
  const st = loadState(dir).sched.d;
  assert.equal(st.paused, undefined);
  assert.ok(st.lastPause && st.streakFrom);
  e.tick(new Date(2026, 11, 5, 12, 5, 10));
  assert.equal(loadConfig(dir).schedules[0].enabled, true, 'not paused again by the same old failures');
  e.stop();
  // the field: task → defaults → global (5); validated
  const d2 = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }, { id: 'b', name: 'B', schedule: 'daily 9:00', prompt: 'x', pauseAfterErrors: -1 }], { defaults: { pauseAfterErrors: 2 } });
  const [a, b] = loadConfig(d2).schedules;
  assert.equal(a.pauseAfterErrors, 2);
  assert.match(b.error, /pauseAfterErrors/);
  assert.equal(loadConfig(project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }])).schedules[0].pauseAfterErrors, 5);
});

test('auto-pause counts only failures after the first look (old errors and old Stops saved as "interrupted" do not)', () => {
  const dir = project([{ id: 'd', name: 'Deps', schedule: 'daily 7:30', prompt: 'x', pauseAfterErrors: 3 }]);
  const old = (h, extra = {}) => saveRun(dir, { id: rid('d', 'o'), scheduleId: 'd', name: 'd', status: 'error', error: 'old failure', startedAt: new Date(2026, 11, 4, h).toISOString(), finishedAt: new Date(2026, 11, 4, h, 5).toISOString(), verify: { state: 'done', status: 'error', summary: '', auto: true }, ...extra });
  for (const h of [8, 9, 10]) old(h);
  old(11, { status: 'interrupted', error: 'stopped (SIGTERM)' }); // a Stop from before H
  old(12, { status: 'interrupted', error: 'stopped (SIGTERM)' });
  // state.json from before H: the task is known, no streakFrom
  saveState(dir, { sched: { d: { schedule: 'daily 7:30', handled: new Date(2026, 11, 5, 11, 0).toISOString() } } });
  const e = new Engine(dir, quiet);
  e.tick(new Date(2026, 11, 5, 12, 0));
  assert.equal(loadConfig(dir).schedules[0].enabled, true, '5 old failures – not paused');
  const st = loadState(dir).sched.d;
  assert.equal(st.streakFrom, new Date(2026, 11, 5, 12, 0).toISOString());
  assert.equal(st.paused, undefined);
  e.tick(new Date(2026, 11, 5, 12, 0, 10));
  assert.equal(loadConfig(dir).schedules[0].enabled, true, 'still not paused on the next tick');
  // new failures after the first look count
  for (const m of [10, 20]) saveRun(dir, { id: rid('d', 'n'), scheduleId: 'd', name: 'd', status: 'error', error: 'new failure', startedAt: new Date(2026, 11, 5, 12, m).toISOString(), finishedAt: new Date(2026, 11, 5, 12, m + 2).toISOString() });
  e.tick(new Date(2026, 11, 5, 12, 30));
  assert.equal(loadConfig(dir).schedules[0].enabled, true, '2 new – not yet');
  saveRun(dir, { id: rid('d', 'n'), scheduleId: 'd', name: 'd', status: 'error', error: 'new failure', startedAt: new Date(2026, 11, 5, 12, 40).toISOString(), finishedAt: new Date(2026, 11, 5, 12, 42).toISOString() });
  e.tick(new Date(2026, 11, 5, 12, 50));
  assert.equal(loadConfig(dir).schedules[0].enabled, false, 'paused after 3 new failures');
  assert.equal(loadState(dir).sched.d.paused.errors, 3);
  e.stop();
});

test('Stop by the user: status "stopped", no verification, not counted as an error anywhere', async () => {
  const dir = project([{ id: 's', name: 'S', schedule: 'daily 9:00', prompt: 'SLEEP', timeoutMin: 5 }]);
  const e = new Engine(dir, quiet);
  const keep = setInterval(() => {}, 1000);
  try {
    const { run, done } = e.runNow('s');
    for (let i = 0; i < 50 && !listRuns(dir).find((r) => r.id === run.id)?.pid; i++) await sleep(50);
    const r = stopRunning(dir, run.id);
    assert.deepEqual(r, { ok: true });
    const fin = await done;
    assert.equal(fin.status, 'stopped');
    assert.equal(fin.stoppedBy, 'user');
    assert.equal(fin.error, 'stopped by you');
    assert.equal(fin.verify, undefined, 'a stopped run is not verified');
  } finally {
    clearInterval(keep);
  }
  assert.equal(fs.existsSync(path.join(dir, '.domek', 'runs')) && fs.readdirSync(path.join(dir, '.domek', 'runs')).some((f) => f.endsWith('.stop')), false, 'the marker is gone');
  const stats = projectStats(dir, e);
  assert.equal(stats.error, 0);
  assert.deepEqual(stats.recent, { warning: 0, error: 0 }); // the left column's ⊗ does not count Stops
  assert.equal(stats.stopped, 1);
  const hub = new Hub({ mode: 'list' });
  hub.engines.set(dir, e);
  hub.dirs = () => [dir];
  const ov = overviewView(hub, { fresh: true });
  assert.equal(ov.stats[0].runs24h.error, 0);
  assert.equal(ov.stats[0].runs24h.stopped, 1);
  assert.equal(ov.history.items[0].outcome, 'stopped');
  e.stop();
});

test('verification of a run without a result does not repeat its error; the row still shows the error', () => {
  const dir = project([{ id: 'v', name: 'V', schedule: 'daily 9:00', prompt: 'x' }]);
  const run = { id: rid('v'), scheduleId: 'v', name: 'V', status: 'interrupted', error: 'waiting for model response 2364 s', startedAt: iso(Date.now() - 60_000), finishedAt: iso(Date.now()) };
  saveRun(dir, run);
  startVerify(dir, run);
  assert.equal(run.verify.status, 'error');
  assert.equal(run.verify.summary, '');
  const row = runSummary(run, new Date());
  assert.equal(row.summary, 'waiting for model response 2364 s');
  assert.equal(row.facts.error, 'waiting for model response 2364 s');
  assert.equal(row.facts.reason, 'interrupted');
  // no error text at all → the verdict says so
  const r2 = { id: rid('v'), scheduleId: 'v', status: 'error', startedAt: iso(Date.now()) };
  saveRun(dir, r2);
  startVerify(dir, r2);
  assert.equal(r2.verify.summary, 'the task did not produce a result');
  // an older record whose automatic verdict copied the error: the run view shows the error once
  const old = { id: rid('v', 'old'), scheduleId: 'v', name: 'V', status: 'error', timedOut: true, error: 'timed out after 90 min – stopped', startedAt: iso(Date.now() - 60_000), finishedAt: iso(Date.now()), verify: { state: 'done', status: 'error', summary: 'timed out after 90 min – stopped', auto: true } };
  saveRun(dir, old);
  const rv = runView(dir, old.id);
  assert.equal(rv.verify.summary, '');
  assert.equal(rv.facts.reason, 'timeout');
});

test('087: transientClass – limit, API, network, logged out, interrupted, system start; real failures stay real', () => {
  const T = (r) => A.transientClass({ status: 'error', ...r });
  assert.equal(T({ error: 'success', result: 'Claude AI usage limit reached|1765000000' }), 'limit');
  assert.equal(T({ error: 'success', result: "You've hit your 5-hour limit · resets 2:20am (Europe/Warsaw)" }), 'limit');
  assert.equal(T({ error: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}' }), 'limit');
  assert.equal(T({ error: 'success', result: "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)" }), 'network');
  assert.equal(T({ error: 'success', result: 'API Error: Your computer went to sleep mid-response. The response above may be incomplete.' }), 'interrupted');
  assert.equal(T({ error: 'Login reached its time limit · Please run /login' }), 'logged-out');
  // a task's own failure mentioning a status code is real
  assert.equal(T({ error: 'curl: expected 200, got 401 Unauthorized' }), null);
  assert.equal(T({ error: 'test failed: rate limiter returned 429 instead of 200' }), null);
  assert.equal(T({ error: 'hermes exit code 1' }), null);
  assert.equal(T({ error: 'success', result: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}' }), 'api');
  assert.equal(T({ error: 'API Error: 500 Internal server error' }), 'api');
  assert.equal(T({ error: 'getaddrinfo ENOTFOUND api.anthropic.com' }), 'network');
  assert.equal(T({ error: 'read ECONNRESET' }), 'network');
  assert.equal(T({ error: 'success', result: 'Not logged in · Please run /login' }), 'logged-out');
  assert.equal(T({ error: 'Invalid API key · Please run /login' }), 'logged-out');
  assert.equal(A.transientClass({ status: 'interrupted', error: 'stopped (SIGTERM)' }), 'interrupted');
  assert.equal(T({ error: 'failed to start "claude": spawn EAGAIN' }), 'start-system');
  // real failures
  assert.equal(T({ error: 'failed to start "claude": spawn claude ENOENT' }), null);
  assert.equal(T({ error: 'Tests failed after updating react-dom' }), null);
  assert.equal(T({ error: 'error_max_turns' }), null);
  assert.equal(T({ timedOut: true, error: 'timed out after 90 min – stopped' }), null);
  assert.equal(A.transientClass({ status: 'success', result: 'rate limit hit, retried, done' }), null);
  // logged out: one readable reason
  const v = A.runVerdict({ status: 'error', error: 'success', result: 'Not logged in · Please run /login' });
  assert.deepEqual([v.state, v.delivered, v.transient, v.error], ['failed', false, 'logged-out', 'the agent is logged out – log in to it again']);
  assert.ok(A.NOT_COUNTED.has('limit') && A.NOT_COUNTED.has('interrupted'));
  // failureStreak: transient runs neither count nor break the streak
  const at = (i) => new Date(Date.UTC(2026, 11, 6, 12, 0) - i * 3600_000).toISOString();
  const runs = [
    { id: 'a', scheduleId: 't', status: 'error', error: 'real', startedAt: at(0) },
    { id: 'b', scheduleId: 't', status: 'error', error: 'getaddrinfo ENOTFOUND api.anthropic.com', startedAt: at(1) },
    { id: 'c', scheduleId: 't', status: 'interrupted', error: 'stopped (SIGTERM)', startedAt: at(2) },
    { id: 'd', scheduleId: 't', status: 'error', error: 'real', startedAt: at(3) },
    { id: 'e', scheduleId: 't', status: 'success', result: 'ok', startedAt: at(4) },
  ];
  assert.deepEqual(A.failureStreak(runs, 't'), { count: 2, last: { id: 'a', error: 'real', reason: 'error' } });
  assert.deepEqual(A.failureStreak(runs.slice(1, 3), 't'), { count: 0, last: null });
});

test('087: 5× network / limit / API / logged out / interrupted → no auto-pause; 5 real failures → paused as before', () => {
  const kinds = {
    net: { status: 'error', error: 'getaddrinfo ENOTFOUND api.anthropic.com' },
    lim: { status: 'error', error: 'success', result: 'Claude AI usage limit reached|1765000000' },
    api: { status: 'error', error: 'success', result: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}' },
    out: { status: 'error', error: 'success', result: 'Not logged in · Please run /login' },
    int: { status: 'interrupted', error: 'stopped (SIGTERM)' },
    mix: null,
    real: { status: 'error', error: 'Tests failed after updating react-dom' },
  };
  const ids = Object.keys(kinds);
  const dir = project(ids.map((id) => ({ id, name: id, schedule: 'daily 7:30', prompt: 'x', pauseAfterErrors: 5 })));
  const e = new Engine(dir, quiet);
  e.tick(new Date(2026, 11, 6, 7, 0));
  e.tick(new Date(2026, 11, 6, 7, 0, 5)); // the count starts here
  const mixed = [kinds.net, kinds.lim, kinds.int, kinds.api, kinds.out];
  for (const id of ids)
    for (let h = 8; h < 13; h++) {
      const k = kinds[id] || mixed[h - 8];
      saveRun(dir, { id: rid(id, 'f'), scheduleId: id, name: id, ...k, startedAt: new Date(2026, 11, 6, h).toISOString(), finishedAt: new Date(2026, 11, 6, h, 5).toISOString(), verify: { state: 'done', status: 'error', summary: '', auto: true } });
    }
  e.tick(new Date(2026, 11, 6, 14, 0));
  const on = Object.fromEntries(loadConfig(dir).schedules.map((s) => [s.id, s.enabled]));
  assert.deepEqual(on, { net: true, lim: true, api: true, out: true, int: true, mix: true, real: false });
  const st = loadState(dir).sched;
  assert.equal(st.net.paused, undefined);
  assert.deepEqual([st.real.paused.errors, st.real.paused.reason], [5, 'error']);
  e.stop();
});
