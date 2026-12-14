// 186: a tab closed by × must not come back by itself until its session has really new activity (a new turn, a question).
// Pure logic of window.zbSideTree.autoTabs (desktop/renderer/project-split.js); the "close" step is what app.js
// dismissTab stores. Each hypothesis of the task file gets its own case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/project-split.js', import.meta.url), 'utf8'), ctx);
const T = ctx.window.zbSideTree;
const J = (x) => JSON.parse(JSON.stringify(x));

const NOW = Date.parse('2026-12-13T12:00:00Z');
const at = (s) => new Date(NOW + s * 1000).toISOString(); // seconds from the close
const term = (pty, extra = {}) => ({ type: 'term', pty, runId: 'r1', dir: '/p/a', agent: 'claude', title: 'X', state: 'idle', startedAt: at(-3600), lastAt: at(-600), ...extra });

/** What app.js stores on × (dismissTab): before 186 { tab key: heat }, now through zbSideTree. */
function close(map, a, now = NOW) {
  const out = { ...map };
  if (T.dismissEntry) Object.assign(out, T.dismissEntry(a, now));
  else out[T.tabKeyOf(a)] = T.heatOf(a);
  return out;
}
/** One poll of the Active list: returns { added keys, map }. */
function poll(map, active, now) {
  const r = T.autoTabs(active, { now, dismissed: map });
  return { added: J(r.add.map((a) => T.tabKeyOf(a))), map: r.dismissed };
}

test('H3 (the cause): a blip of output around the close (redraw / focus on attach) is not new activity', () => {
  // the poll the app had when × was clicked still said idle; showing the tab made it print (resize, focus) –
  // working (output < 5 s) on the next polls
  let m = close({}, term('p1'));
  let r = poll(m, [term('p1', { state: 'working', lastAt: at(1) })], NOW + 2000);
  assert.deepEqual(r.added, [], 'the blip of the close brings the tab back');
  r = poll(r.map, [term('p1', { lastAt: at(1) })], NOW + 8000);
  assert.deepEqual(r.added, []);
  // the next tab came on screen when the first one closed and got its blip – closed quickly too
  m = close({}, term('p2', { runId: 'r2' }), NOW + 500);
  r = poll(m, [term('p2', { runId: 'r2', state: 'working', lastAt: at(0.2) })], NOW + 2000);
  assert.deepEqual(r.added, []);
  // a real turn that starts right after the × (typed on the phone) is back once it goes on past the grace
  r = poll(r.map, [term('p2', { runId: 'r2', state: 'working', lastAt: at(10) })], NOW + 10000);
  assert.deepEqual(r.added, []);
  r = poll(r.map, [term('p2', { runId: 'r2', state: 'working', lastAt: at(20) })], NOW + 20000);
  assert.deepEqual(r.added, ['term:p2']);
  // the map is not rewritten on every refresh (localStorage): same entry while nothing changes
  m = close({}, term('p3', { runId: 'r3' }));
  const a1 = poll(m, [term('p3', { runId: 'r3' })], NOW + 2000);
  const a2 = poll(a1.map, [term('p3', { runId: 'r3' })], NOW + 4000);
  assert.deepEqual(J(a2.map), J(m));
});

test('H3: closed while working, the turn goes on – stays closed; it ends and a new turn starts later – back', () => {
  let m = close({}, term('p1', { state: 'working', lastAt: at(0) }));
  let r = poll(m, [term('p1', { state: 'working', lastAt: at(30) })], NOW + 31000);
  assert.deepEqual(r.added, []);
  r = poll(r.map, [term('p1', { lastAt: at(40) })], NOW + 60000);
  assert.deepEqual(r.added, []);
  r = poll(r.map, [term('p1', { state: 'working', lastAt: at(300) })], NOW + 301000);
  assert.deepEqual(r.added, ['term:p1'], 'a new turn is new activity');
});

test('H3: a turn that ended before × and shows as "waiting" later is not new; a question after × is', () => {
  let m = close({}, term('p1', { lastAt: at(-5) }));
  // the unseen finished turn turns into "waiting" after the Inbox's wait – its turn ended before the close
  let r = poll(m, [term('p1', { state: 'waiting', waitSince: at(-5), lastAt: at(-5) })], NOW + 60000);
  assert.deepEqual(r.added, [], 'an old turn shown as waiting later');
  // a new turn ends after the close and waits for you – back
  r = poll(r.map, [term('p1', { lastAt: at(100) })], NOW + 101000);
  r = poll(r.map, [term('p1', { state: 'waiting', waitSince: at(120), lastAt: at(120) })], NOW + 200000);
  assert.deepEqual(r.added, ['term:p1']);
  // a permission question (approvals) – back
  m = close({}, term('p2', { runId: 'r2' }));
  r = poll(m, [term('p2', { runId: 'r2', state: 'waiting', approvals: 1, lastAt: at(50) })], NOW + 51000);
  assert.deepEqual(r.added, ['term:p2']);
});

test('H2: the session missing from one Active list does not forget the ×', () => {
  let m = close({}, term('p1'));
  let r = poll(m, [], NOW + 2000);
  r = poll(r.map, [term('p1')], NOW + 4000);
  assert.deepEqual(r.added, [], 'gone for one refresh, back as a new tab');
});

test('H1: the same session under another key (new pty, a "session" row) stays closed', () => {
  // a restart of serve: the session wakes under a new pty id
  let m = close({}, term('p1'));
  let r = poll(m, [term('p9')], NOW + 2000);
  assert.deepEqual(r.added, [], 'new pty');
  // held by another window / its host gone: a "session" row of the same runId
  m = close({}, term('p1'));
  r = poll(m, [{ type: 'session', dir: '/p/a', runId: 'r1', state: 'elsewhere', startedAt: at(-600) }], NOW + 2000);
  assert.deepEqual(r.added, [], 'elsewhere');
  r = poll(m, [{ type: 'session', dir: '/p/a', runId: 'r1', state: 'detached', startedAt: at(-600) }], NOW + 2000);
  assert.deepEqual(r.added, [], 'detached is not activity of the session');
  // a terminal closed before it had its history entry: the runId shows up later
  m = close({}, term('p3', { runId: null }));
  r = poll(m, [term('p3', { runId: 'r3' })], NOW + 2000);
  assert.deepEqual(r.added, []);
  r = poll(r.map, [term('p3', { runId: 'r3' })], NOW + 4000);
  assert.deepEqual(r.added, [], 'still closed once keyed by its runId');
});

test('the map: old { key: heat } entries still work; gone sessions leave it after a day; an open tab clears it', () => {
  // stored before 186 (a reload keeps it)
  let r = poll({ 'term:p1': 'calm' }, [term('p1')], NOW);
  assert.deepEqual(r.added, []);
  r = poll({ 'term:p1': 'calm' }, [term('p1', { state: 'working', lastAt: at(0) })], NOW);
  assert.deepEqual(r.added, ['term:p1'], 'an old entry: working anew = back (as before)');
  // gone: kept for a while, then dropped
  let m = close({}, term('p1'));
  r = poll(m, [], NOW + 3600e3);
  assert.notDeepEqual(J(r.map), {});
  r = poll(r.map, [], NOW + 25 * 3600e3);
  assert.deepEqual(J(r.map), {});
  // open again (a click): no entry left for it
  m = close({}, term('p1'));
  const o = T.autoTabs([term('p1')], { now: NOW + 1000, dismissed: m, open: ['term:p1'] });
  assert.deepEqual(J(o.dismissed), {});
  if (T.undismiss) {
    const u = T.undismiss(close({}, term('p1')), { type: 'term', key: 'term:p1', pty: 'p1', dir: '/p/a', runId: 'r1' });
    assert.deepEqual(J(u), {});
  }
});
