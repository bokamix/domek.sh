// pure helpers of the phone swipe gestures (desktop/renderer/gestures.js) – direction lock, the left-edge band
// with the safe area, release velocity and the "completes?" rule. The page side is checked in headless Chrome.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { readRendererApp } from './_renderer-src.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/renderer/gestures.js'), 'utf8'), ctx);
const g = ctx.window.ccsGestures;

test('direction: undecided under ~10 px, then the dominant axis (a tie scrolls)', () => {
  assert.equal(g.axisLock(0, 0), null);
  assert.equal(g.axisLock(9, 3), null);
  assert.equal(g.axisLock(-9, 9), null);
  assert.equal(g.axisLock(12, 3), 'x');
  assert.equal(g.axisLock(-12, 5), 'x');
  assert.equal(g.axisLock(4, 11), 'y');
  assert.equal(g.axisLock(10, -10), 'y');
  assert.equal(g.axisLock(5, 1, 4), 'x'); // own slop
});

test('left edge: 32 px band after the safe-area inset', () => {
  assert.equal(g.isEdge(0), true);
  assert.equal(g.isEdge(32), true);
  assert.equal(g.isEdge(33), false);
  assert.equal(g.isEdge(52, 20), true); // landscape iPhone: notch inset 20 px
  assert.equal(g.isEdge(53, 20), false);
  assert.equal(g.isEdge(10, NaN), true); // an unreadable inset counts as 0
  assert.equal(g.isEdge(40, -5), false);
  assert.equal(g.isEdge(-1), false);
  assert.equal(g.isEdge(30, 0, 40), true); // own band
});

test('velocity over the last 100 ms, px/ms, sign = direction', () => {
  assert.equal(g.velocity([]), 0);
  assert.equal(g.velocity([{ x: 5, t: 0 }]), 0);
  assert.equal(g.velocity([{ x: 0, t: 0 }, { x: 100, t: 100 }]), 1);
  assert.equal(g.velocity([{ x: 100, t: 0 }, { x: 50, t: 50 }]), -1);
  // a slow start then a fast end: only the recent part counts
  const s = [{ x: 0, t: 0 }, { x: 10, t: 400 }, { x: 20, t: 800 }, { x: 60, t: 850 }, { x: 120, t: 900 }];
  assert.equal(g.velocity(s), 1); // (120 - 20) / (900 - 800), the slow start (0.025 px/ms) is ignored
  assert.equal(g.velocity([{ x: 0, t: 5 }, { x: 10, t: 5 }]), 0); // no time passed
  const tr = g.tracker();
  for (let i = 0; i <= 20; i++) tr.add(i * 10, i * 50);
  assert.ok(tr.samples.length < 10, 'old samples dropped');
  assert.equal(tr.velocity(), 0.2);
});

test('completes: past 1/3 of the width, or a quick flick (a flick back cancels)', () => {
  assert.equal(g.shouldComplete(0, 390, 0), false);
  assert.equal(g.shouldComplete(129, 390, 0), false);
  assert.equal(g.shouldComplete(130, 390, 0), true);
  assert.equal(g.shouldComplete(60, 390, 0.2), false); // short and slow → back
  assert.equal(g.shouldComplete(60, 390, 0.8), true); // short but quick
  assert.equal(g.shouldComplete(0, 390, 0.8), false); // nothing moved
  assert.equal(g.shouldComplete(300, 390, -0.9), false); // far, but flicked back
  assert.equal(g.shouldComplete(100, 300, 0, { ratio: 0.25 }), true);
  assert.equal(g.shouldComplete(50, 0, 0), false);
  assert.equal(g.clamp(-5, 0, 10), 0);
  assert.equal(g.clamp(15, 0, 10), 10);
  assert.equal(g.clamp(7, 0, 10), 7);
});

test('061/074: the left edge opens the drawer over every window and dialog; nothing goes back; fields keep a drag except right at the edge', () => {
  assert.equal(g.swipeKind({ top: 'term', edge: true }), 'open', 'Terminal / Messages: the drawer at once, not back');
  assert.equal(g.swipeKind({ top: 'chat', edge: true }), 'open');
  assert.equal(g.swipeKind({ top: 'sub', edge: true }), 'open');
  assert.equal(g.swipeKind({ top: 'term', edge: false }), null, 'away from the edge the terminal keeps the touch');
  assert.equal(g.swipeKind({ top: 'term', edge: false, anywhere: true }), null, 'the terminal: only from the edge');
  assert.equal(g.swipeKind({ top: 'detail', edge: false, anywhere: true }), 'open', '074: an automation / run / Context window: the drawer from anywhere, not back');
  assert.equal(g.swipeKind({ top: 'detail', edge: false, anywhere: false }), null, 'on a field / sideways scroller: nothing');
  assert.equal(g.swipeKind({ top: 'detail', edge: true, anywhere: true }), 'open');
  assert.equal(g.swipeKind({ top: 'modal', edge: true }), 'open', '074: a dialog – the drawer opens above it');
  assert.equal(g.swipeKind({ top: 'modal', edge: false, anywhere: true }), null, 'a dialog: only from the edge');
  assert.equal(g.swipeKind({ top: 'term', edge: true, field: true }), null, 'a field in the band keeps its drag');
  assert.equal(g.swipeKind({ top: 'term', edge: true, field: true, nearEdge: true }), 'open');
  assert.equal(g.swipeKind({ top: 'drawer', edge: true }), 'close');
  assert.equal(g.swipeKind({ top: null, edge: true }), 'open');
  assert.equal(g.swipeKind({ top: null, onPage: true }), 'open');
  assert.equal(g.swipeKind({ top: null }), null);
});

// a regression guard – each window added after 061 (069 J, 070 M2, 071 e2) brought a "back" swipe again. Every
// layer openLayers() (app.js) can report must have a row in G.LAYERS, and for every one of them the left edge opens
// the drawer and no swipe ever goes back.
test('074: view → edge effect table – every layer of openLayers() is listed, the edge always opens the drawer, nothing goes back', () => {
  const src = readRendererApp(root);
  const body = src.slice(src.indexOf('function openLayers()'), src.indexOf('function closeLayer('));
  const pushed = [...body.matchAll(/L\.push\('([a-z]+)'\)/g)].map((m) => m[1]).filter((n) => n !== 'drawer');
  // All projects and the Inbox are tab screens of the phone's tab bar now, not layers (8 left; Catch up gone in 194)
  assert.ok(pushed.length >= 8, `openLayers() parsed: ${pushed.join(', ')}`);
  for (const screen of ['allp', 'inbox']) assert.ok(!pushed.includes(screen), `${screen} is a tab screen (085), not a layer`);
  // …and a swipe on them opens the drawer from anywhere, like on the project page
  assert.match(src, /onPage: !top && !!target\.closest\?\.\('#main, #allp, #inbox'\)/);
  for (const name of pushed) assert.ok(g.LAYERS[name], `layer "${name}" of openLayers() has no row in G.LAYERS (gestures.js)`);
  assert.ok(body.lastIndexOf("L.push('drawer')") > body.lastIndexOf("L.push('modal')"), 'the drawer is the top layer (drawn above dialogs)');
  const views = [null, ...Object.keys(g.LAYERS)];
  for (const top of views) {
    for (const edge of [true, false]) {
      for (const anywhere of [true, false]) {
        for (const field of [true, false]) {
          for (const nearEdge of [true, false]) {
            const k = g.swipeKind({ top, edge, anywhere, field, nearEdge, onPage: anywhere });
            assert.notEqual(k, 'back', `${top} edge=${edge} anywhere=${anywhere}: never back`);
            assert.ok(k === null || k === 'open', `${top}: ${k}`);
          }
        }
      }
    }
    assert.equal(g.swipeKind({ top, edge: true }), 'open', `${top ?? 'project page'}: the left edge opens the drawer`);
    const mid = g.swipeKind({ top, edge: false, anywhere: true, onPage: true });
    assert.equal(mid, !top || g.LAYERS[top] === 'anywhere' ? 'open' : null, `${top}: a swipe mid-screen`);
  }
  // the windows the user named in 074, as they appear in openLayers()
  for (const [view, layer] of Object.entries({ Overview: null, Terminal: 'term', Messages: 'chat', 'automation window': 'detail', run: 'detail', Context: 'detail', Inbox: null, dialog: 'modal', 'file preview': 'fview', 'All projects': null })) {
    assert.equal(g.swipeKind({ top: layer, edge: true }), 'open', view);
  }
  assert.equal(g.swipeKind({ top: 'drawer', edge: true }), 'close');
  assert.equal(g.swipeKind({ top: 'drawer' }), 'close');
});

test('074: from the edge a thumb arc (first moves more down than sideways) still opens the drawer; a steep drag scrolls', () => {
  assert.equal(g.edgeLock(2, 6), null);
  assert.equal(g.edgeLock(5, 12), null, 'the plain lock would have said y here');
  assert.equal(g.axisLock(5, 12), 'y');
  assert.equal(g.edgeLock(10, 17), 'x');
  assert.equal(g.edgeLock(6, 12), 'x');
  assert.equal(g.edgeLock(-7, 3), 'x', 'sideways the other way: the swipe drops it (wrong direction)');
  assert.equal(g.edgeLock(3, 20), 'y');
  assert.equal(g.edgeLock(0, 19), null);
});

test('074: the drawer follows the finger 1:1 and settles in the motion tokens', () => {
  // opening from the edge: from the first pixel; from anywhere: from the lock on, exactly as the finger moves
  for (let dx = 0; dx <= 300; dx++) assert.equal(g.drawerPos(1, dx, 300), dx);
  for (let dx = 13; dx <= 300; dx++) assert.equal(g.drawerPos(1, dx, 300, 12) - g.drawerPos(1, dx - 1, 300, 12), 1);
  assert.equal(g.drawerPos(1, 12, 300, 12), 0, 'no jump at the lock');
  assert.equal(g.drawerPos(1, 400, 300), 300);
  assert.equal(g.drawerPos(1, -20, 300), 0);
  // closing: from open, the finger to the left
  assert.equal(g.drawerPos(-1, -11, 300, -11), 300);
  assert.equal(g.drawerPos(-1, -111, 300, -11), 200);
  assert.equal(g.drawerPos(-1, -500, 300, -11), 0);
});

test('252: letting go – a spring that goes on at the finger’s speed, ends exactly on the target, never far past it', () => {
  const STEP = 1000 / 120;
  for (const [from, to] of [[120, 335], [120, 0], [335, 0], [10, 335], [320, 335], [190, 812]]) {
    for (const v of [-9, -2, -0.4, 0, 0.4, 2, 9]) {
      const s = g.spring(from, to, v);
      const tag = `${from} → ${to} at ${v}`;
      assert.equal(s.pos[0], from, tag);
      assert.equal(s.pos.at(-1), to, tag);
      assert.ok(s.ms > 0 && s.ms <= 470, `${tag}: ${s.ms} ms`);
      assert.equal(Math.round((s.pos.length - 1) * STEP), s.ms, `${tag}: even frames`);
      const past = Math.max(...s.pos.map((x) => (from < to ? x - to : to - x)));
      assert.ok(past <= 24, `${tag}: ${past} px past the target`);
      assert.ok(Math.abs(s.pos.at(-2) - to) < 1.5, `${tag}: no jump at the end`);
      // the first frame moves about as far as the finger did in that time (a flick faster than 4 px/ms counts as 4)
      const cap = Math.max(-4, Math.min(4, v));
      const x1 = s.pos[1] - from;
      if (Math.abs(to - from) > 100) assert.ok(Math.abs(x1 - cap * STEP) < 0.0004 * Math.abs(to - from) * STEP * STEP + 4, `${tag}: first frame ${x1}`);
    }
  }
  assert.equal(g.spring(300, 300, 0).ms, 0, 'already there');
  assert.equal(g.spring(0, 300, NaN).pos.at(-1), 300);
  // a quicker flick towards the target gets there no later
  const reach = (v) => g.spring(100, 335, v).pos.findIndex((x) => x >= 330);
  assert.ok(reach(2) < reach(0));
});

test('252: a finger that stopped before it let go throws nothing; past the end the drag gives less and less', () => {
  const tr = g.tracker();
  for (let i = 0; i <= 10; i++) tr.add(i * 20, i * 10);
  assert.equal(tr.velocity(), 2);
  assert.equal(tr.release(110), 2, 'let go right after the last move');
  assert.equal(tr.release(400), 0, 'let go 300 ms later');
  assert.equal(g.rubber(-5), 0);
  assert.equal(g.rubber(0), 0);
  assert.ok(g.rubber(10) < 10 && g.rubber(40) > g.rubber(10) && g.rubber(4000) <= 28);
});
