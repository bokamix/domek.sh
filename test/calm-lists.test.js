// 151 e2: calm lists and one session state (window.zbCalm in desktop/renderer/project-split.js – pure, loaded with
// node:vm like the other tests of that file) + the wiring in app.js / index.html / style.css.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx = { window: {} };
vm.createContext(ctx);
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/project-split.js', import.meta.url), 'utf8'), ctx);
const { freezeOrder, sessState } = ctx.window.zbCalm;
const key = (x) => x.id;
const ids = (r) => r.rows.map((x) => x.key).join(',');

test('not frozen: the natural order, nothing pending, it becomes the base', () => {
  const r = freezeOrder(null, [{ id: 'a' }, { id: 'b' }], key, false);
  assert.equal(ids(r), 'a,b');
  assert.equal(r.pending, 0);
  assert.equal(r.moved, false);
  assert.deepEqual([...r.base.keys], ['a', 'b']);
});

test('frozen: new rows wait (pending), rows on screen keep their order, their data is fresh', () => {
  const base = freezeOrder(null, [{ id: 'a', st: 'working' }, { id: 'b', st: 'idle' }], key, false).base;
  // c is new on top, b moved above a (it started working), a turned waiting
  const r = freezeOrder(base, [{ id: 'c' }, { id: 'b', st: 'working' }, { id: 'a', st: 'waiting' }], key, true);
  assert.equal(ids(r), 'a,b');
  assert.equal(r.pending, 1);
  assert.equal(r.moved, true);
  assert.equal(r.rows[0].item.st, 'waiting');
  assert.equal(r.rows[1].item.st, 'working');
});

test('frozen: a row that vanished keeps its slot with its last data (gone), until released', () => {
  const base = freezeOrder(null, [{ id: 'a', t: 1 }, { id: 'b' }], key, false).base;
  const r = freezeOrder(base, [{ id: 'b' }], key, true);
  assert.equal(ids(r), 'a,b');
  assert.equal(r.rows[0].gone, true);
  assert.equal(r.rows[0].item.t, 1);
  assert.equal(r.moved, true);
  // a second frozen pass still has it (its data from the base)
  const r2 = freezeOrder(r.base, [{ id: 'b' }], key, true);
  assert.equal(ids(r2), 'a,b');
  assert.equal(r2.rows[0].item.t, 1);
  // released: gone for good
  assert.equal(ids(freezeOrder(r2.base, [{ id: 'b' }], key, false)), 'b');
});

test('frozen with nothing changed: not moved (a release has nothing to do)', () => {
  const base = freezeOrder(null, [{ id: 'a' }, { id: 'b' }], key, false).base;
  const r = freezeOrder(base, [{ id: 'a' }, { id: 'b' }], key, true);
  assert.equal(r.moved, false);
  assert.equal(r.pending, 0);
});

test('one session state: working · waiting for you · done (unread) · sleeping', () => {
  assert.equal(sessState('working').label, 'working');
  assert.equal(sessState('running').key, 'working');
  assert.equal(sessState('waiting').label, 'waiting for you');
  assert.equal(sessState('idle').label, 'done');
  assert.equal(sessState('open').key, 'done');
  assert.equal(sessState('idle').unread, false);
  assert.equal(sessState('idle', { unread: true }).cls, 'ss-done ss-unread');
  assert.equal(sessState('working', { unread: true }).unread, false); // unread is a done session's
  assert.equal(sessState('sleeping').label, 'sleeping');
  assert.equal(sessState('detached').label, 'no terminal');
  assert.equal(sessState(null), null);
});

test('wiring: the lists ask calmRows, the state mark and the connection marker are in the page', () => {
  const app = fs.readFileSync(new URL('../desktop/renderer/app.js', import.meta.url), 'utf8');
  for (const id of ['main:sessions', 'main:hist', 'all:recent', 'all:tiles', 'side:active', 'side:needs', 'side:projects', 'side:recent']) assert.ok(app.includes(`'${id}'`), id);
  assert.match(app, /function stateMark\(/);
  assert.match(app, /Offline · as of/); // 153: the marker says from when the data on screen is
  assert.match(fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8'), /id="connMark"/);
  const css = fs.readFileSync(new URL('../desktop/renderer/style.css', import.meta.url), 'utf8');
  for (const sel of ['.calm-pill', '.ss-dot.ss-working', '.ss-dot.ss-waiting', '.ss-dot.ss-done.ss-unread', '.ss-dot.ss-sleeping', '.conn-mark']) assert.ok(css.includes(sel), sel);
});
