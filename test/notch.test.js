// 192: the notch overlay of the desktop app – what it shows (window.zbNotch in desktop/renderer/notch-model.js, pure,
// loaded with node:vm like project-split.js) and where it sits (desktop/notch-geometry.js), plus the wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { detectNotch, pickDisplay, overlayBounds, hugPath, withoutHidden, NOTCH_RATIO, SHOULDER, FLANK_W, PILL_W, PILL_H, ROW_H, MORE_H, SUM_H } from '../desktop/notch-geometry.js';
import { readRendererApp } from './_renderer-src.js';

/** Just enough DOM for desktop/renderer/notch.js to load in node:vm. */
function fakeDoc() {
  const node = () => ({ style: {}, setAttribute() {}, append() {}, replaceChildren() {}, addEventListener() {}, className: '' });
  return { getElementById: node, createElement: node, createElementNS: node, createTextNode: node, documentElement: node(), querySelectorAll: () => [] };
}

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/notch-model.js', import.meta.url), 'utf8'), ctx);
const N = ctx.window.zbNotch;
const J = (x) => JSON.parse(JSON.stringify(x));
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const NOW = Date.parse('2026-12-13T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60e3).toISOString();
const term = (id, state, extra = {}) => ({ type: 'term', pty: id, dir: '/p/a', project: 'a', runId: `r-${id}`, agent: 'claude', title: id, state, startedAt: ago(30), ...extra });

test('summarize: waiting first, then working, then done-unread, then fresh done; counts from the same list', () => {
  const active = [
    term('w1', 'working', { lastAt: ago(1) }),
    term('d1', 'idle', { lastAt: ago(5) }),
    term('q1', 'waiting', { agent: 'hermes', project: 'b' }),
    { type: 'chat', dir: '/p/c', project: 'c', runId: 'c1', agent: 'claude', title: 'Chat', state: 'open', lastAt: ago(2) },
    { type: 'run', dir: '/p/d', project: 'd', runId: 'run1', agent: 'codex', title: 'Nightly', state: 'working', startedAt: ago(3) },
    term('u1', 'idle', { agent: 'antigravity', lastAt: ago(10) }),
  ];
  const unread = new Set(['term:u1']);
  const r = N.summarize(active, { now: NOW, unreadOf: (a) => unread.has(N.rowKey(a)) });
  assert.deepEqual(J(r.counts), { working: 2, waiting: 1, unread: 1 });
  assert.equal(r.quiet, false);
  assert.deepEqual(J(r.rows.map((x) => x.key)), ['term:q1', 'term:w1', 'run:/p/d:run1', 'term:u1', 'chat:/p/c:c1', 'term:d1']);
  assert.deepEqual(J(r.rows.map((x) => x.agentLabel)), ['Hermes', 'Claude', 'Codex', 'Antigravity', 'Claude', 'Claude']);
  assert.equal(r.rows[0].label, 'waiting for you');
  assert.equal(r.rows[3].label, 'done · new');
  assert.equal(r.rows[3].unread, true);
});

test('summarize: sleeping / detached / elsewhere / shells and old read turns stay out; nothing going on = quiet', () => {
  const active = [
    term('s1', 'sleeping'),
    { type: 'session', dir: '/p/a', project: 'a', runId: 'x', agent: 'claude', title: 'X', state: 'detached' },
    { type: 'session', dir: '/p/a', project: 'a', runId: 'y', agent: 'claude', title: 'Y', state: 'elsewhere' },
    term('sh', 'working', { agent: 'shell' }),
    term('old', 'idle', { lastAt: ago(300) }),
    term('fresh', 'idle', { lastAt: ago(20) }),
  ];
  const r = N.summarize(active, { now: NOW });
  assert.deepEqual(J(r.rows.map((x) => x.key)), ['term:fresh']);
  assert.deepEqual(J(r.counts), { working: 0, waiting: 0, unread: 0 });
  assert.equal(r.quiet, true);
  assert.equal(N.summarize(null).quiet, true);
});

test('summarize: limit + "more", duplicates once, keys match the tab keys of the app', () => {
  const active = Array.from({ length: 11 }, (_, i) => term(`t${i}`, 'working', { lastAt: ago(i) }));
  active.push(term('t0', 'working'));
  const r = N.summarize(active, { now: NOW, limit: 8 });
  assert.equal(r.rows.length, 8);
  assert.equal(r.more, 3);
  assert.equal(r.counts.working, 11);
  assert.equal(r.rows[0].key, 'term:t0'); // newest activity first within a group
  assert.equal(N.rowKey({ type: 'session', dir: '/d', runId: 'r' }), 'run:/d:r');
  assert.equal(N.rowKey({ type: 'term' }), null);
});

// Electron displays (points): a 14" MacBook Pro (notch, 38 pt menu bar), the same with the menu bar hidden
// automatically, a 16" MBP at "more space", a plain MacBook Air (no notch), an external monitor above-left
const mbp = { internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
const hiddenBar = { ...mbp, workArea: { ...mbp.bounds } };
const mbp16 = { internal: true, bounds: { x: 0, y: 0, width: 2056, height: 1329 }, workArea: { x: 0, y: 0, width: 2056, height: 1329 } };
const air = { internal: true, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } };
const ext = { internal: false, bounds: { x: 1512, y: -200, width: 2560, height: 1440 }, workArea: { x: 1512, y: -175, width: 2560, height: 1415 } };
const extTall = { internal: false, bounds: { x: -1200, y: -1920, width: 1200, height: 1920 }, workArea: { x: -1200, y: -1895, width: 1200, height: 1895 } };

test('geometry: the notch is found on the built-in screen – by its shape or its menu bar, also with the bar hidden', () => {
  assert.deepEqual(detectNotch(mbp), { notched: true, menuBarH: 38, notchW: Math.round(38 * NOTCH_RATIO) });
  // the menu bar hides automatically: 982 − 1512 / 1.6 = 37 pt of notch, still found
  assert.deepEqual(detectNotch(hiddenBar), { notched: true, menuBarH: 37, notchW: Math.round(37 * NOTCH_RATIO) });
  // 16" at a larger scaling: a bigger notch in points, a wider camera
  const big = detectNotch(mbp16);
  assert.equal(big.notched, true);
  assert.equal(big.menuBarH, Math.round(1329 - 2056 / 1.6));
  assert.ok(big.notchW > detectNotch(mbp).notchW && big.notchW <= 260);
  assert.equal(detectNotch(air).notched, false); // 16:10, 25 pt bar: no notch
  assert.equal(detectNotch(ext).notched, false); // not built-in
  assert.equal(detectNotch(extTall).notched, false); // portrait, not built-in
  assert.equal(detectNotch({ ...air, internal: undefined }).notched, false); // older Electron without `internal`
});

test('geometry: several screens – the notched built-in one first, else the primary one', () => {
  assert.equal(pickDisplay([ext, mbp], ext), mbp);
  assert.equal(pickDisplay([ext, hiddenBar, extTall], ext), hiddenBar);
  assert.equal(pickDisplay([ext, air], ext), ext);
  assert.equal(pickDisplay([ext, air], null), ext);
  assert.equal(pickDisplay([], null), null);
});

test('geometry: collapsed – JedeNotch sizes, glued to the top edge of the screen (bounds, not the work area)', () => {
  const belt = overlayBounds(mbp, { rows: 2 });
  assert.equal(FLANK_W, 84);
  assert.deepEqual([belt.width, belt.height, belt.y, belt.radius, belt.visible], [belt.notchW + 2 * 84, 38, 0, 18, true]);
  assert.equal(belt.x, Math.round((1512 - belt.width) / 2));
  // nothing going on: still there (count 0), as JedeNotch
  assert.deepEqual(overlayBounds(mbp, { rows: 0 }).width, belt.width);
  // auto-hidden menu bar: the belt is as tall as the notch, on top of the screen
  const hb = overlayBounds(hiddenBar, {});
  assert.deepEqual([hb.height, hb.y, hb.notched], [37, 0, true]);
  // no notch: the 210 × 34 pill, on top of that screen (its y may be negative – above the main one)
  assert.deepEqual([PILL_W, PILL_H], [210, 34]);
  const pill = overlayBounds(ext, { rows: 1 });
  assert.deepEqual([pill.width, pill.height, pill.y, pill.x, pill.visible], [210, 34, -200, 1512 + (2560 - 210) / 2, true]);
  const pa = overlayBounds(air, {});
  assert.deepEqual([pa.y, pa.height, pa.notched], [0, 34, false]); // y 0, not 25: on the menu bar, not under it
  const pt = overlayBounds(extTall, {});
  assert.deepEqual([pt.x, pt.y], [-1200 + (1200 - 210) / 2, -1920]);
});

test('geometry: expanded – 380 wide, 40 + 44 per row (at least one) + 14, grows down from the top edge', () => {
  const e = overlayBounds(mbp, { expanded: true, rows: 3 });
  // a notch: + the summary line under the rows (the camera hides the header's middle)
  assert.equal(SUM_H, 16);
  assert.deepEqual([e.width, e.height, e.y, e.radius], [380, 40 + 3 * 44 + 14 + SUM_H, 0, 22]);
  assert.equal(e.x, Math.round((1512 - 380) / 2));
  assert.equal(overlayBounds(mbp, { expanded: true, rows: 7, more: 2 }).height, 40 + 7 * ROW_H + 14 + MORE_H + SUM_H);
  const p = overlayBounds(ext, { expanded: true, rows: 0 });
  assert.deepEqual([p.width, p.height, p.y], [380, 40 + 44 + 14, -200]);
});

test('shape: JedeNotch NotchHugShape – concave top shoulders of 13, convex bottom corners; the page draws the same', () => {
  assert.equal(SHOULDER, 13);
  const d = hugPath(300, 38, 13, 18);
  assert.equal(d, 'M0 0 L300 0 Q287 0 287 13 L287 20 Q287 38 269 38 L31 38 Q13 38 13 20 L13 13 Q13 0 0 0 Z');
  // a short box: the bottom radius never passes half its height
  assert.match(hugPath(210, 30, 13, 18), /Q197 30 182 30/);
  // the page's copy (notch.js has no imports) draws exactly the same path
  const pctx = { window: {}, document: fakeDoc(), matchMedia: () => ({ matches: true }), performance, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} };
  vm.runInNewContext(read('desktop/renderer/notch.js'), pctx);
  for (const args of [[300, 38, 13, 18], [380, 150, 13, 22], [210, 34, 13, 18]]) assert.equal(pctx.window.zbNotchView.hugPath(...args), hugPath(...args));
});

test('overlay: a hidden session stays out (list and counts) until its state changes', () => {
  const data = { counts: { working: 1, waiting: 1, unread: 0 }, rows: [{ key: 'a', group: 'waiting' }, { key: 'b', group: 'working' }], more: 0 };
  const hidden = new Map([['a', 'waiting']]);
  const r = withoutHidden(data, hidden);
  assert.deepEqual(r.rows.map((x) => x.key), ['b']);
  assert.deepEqual(r.counts, { working: 1, waiting: 0, unread: 0 });
  // its state changed → back, and the mark is gone
  const r2 = withoutHidden({ ...data, rows: [{ key: 'a', group: 'working' }, data.rows[1]] }, hidden);
  assert.equal(r2.rows.length, 2);
  assert.equal(hidden.size, 0);
  // absent for a while → the mark stays
  const h2 = new Map([['z', 'working']]);
  withoutHidden(data, h2);
  assert.equal(h2.size, 1);
});

test('wiring: off by default, its own window and bridge, a click opens the session the left-column way', () => {
  const main = read('desktop/main.js');
  const win = read('desktop/notch-window.js');
  const app = readRendererApp();
  const html = read('desktop/renderer/index.html');
  assert.match(win, /\.enabled === true/); // a missing / broken notch.json = off
  assert.match(win, /focusable: false/);
  assert.match(win, /showInactive\(\)/);
  assert.match(win, /setVisibleOnAllWorkspaces\(true, \{ visibleOnFullScreen: true/);
  assert.match(win, /notch-preload\.cjs/);
  assert.match(main, /notchController\(/);
  assert.match(main, /focusTag: key\.startsWith\('#at\/'\) \? key : `active:\$\{key\}`/); // 260: #at/… = a session of another computer
  assert.match(app, /act\.focusTag\.startsWith\('active:'\)/);
  assert.match(app, /openActive\(a\)/);
  assert.match(app, /'Notch'/);
  assert.match(html, /<script\s+type="module"\s+src="app\.js"><\/script>/);
  assert.ok(app.includes("import './notch-model.js';"));
  // the overlay's page gets only its own calls, the main page's bridge stays index.html-only
  assert.match(read('desktop/preload.cjs'), /renderer\\\/index\\\.html/);
  assert.match(read('desktop/notch-preload.cjs'), /renderer\\\/notch\\\.html/);
  // truly borderless (a titled window is pushed under the menu bar), above the menu bar like JedeNotch (mainMenu + 2)
  assert.match(win, /roundedCorners: false/);
  assert.match(win, /setAlwaysOnTop\(true, 'main-menu', 2\)/);
  assert.match(win, /y: g\.y/);
});

test('tray: "Show Notch" checkbox on macOS, the same setting as Settings – both follow each other', () => {
  const main = read('desktop/main.js');
  const app = readRendererApp();
  assert.match(main, /process\.platform === 'darwin' && notch\?\.state\(\)\.supported/);
  assert.match(main, /label: 'Show Notch', type: 'checkbox', checked: !!notch\.state\(\)\.enabled, click: \(item\) => notch\?\.setEnabled\(item\.checked\)/);
  // the tray is made before the notch controller → redrawn once it exists, and on every change
  assert.ok(main.indexOf('updateTray(); // the tray was made before the notch') > main.indexOf('notch = notchController('));
  assert.match(main, /onChange: \(st\) => \{\s*updateTray\(\);\s*if \(win && !win\.isDestroyed\(\)\) win\.webContents\.send\('ccs:notchChanged', st\)/);
  assert.match(read('desktop/preload.cjs'), /onNotchChanged: listen\('ccs:notchChanged'\)/);
  assert.match(app, /window\.ccs\.onNotchChanged\?\.\(\(r\) => \{\s*setNotchOn\(!!r\?\.enabled\);\s*for \(const c of document\.querySelectorAll\('\.notch-chk'\)\) c\.checked = !!r\?\.enabled;/);
  // the controller tells only on a real change
  assert.match(read('desktop/notch-window.js'), /if \(was !== enabled\) onChange\(state\(\)\)/);
});
