// the keyboard math of desktop/renderer/viewport.js (pure helper, no DOM) – the visible height, its top offset
// and "a keyboard covers the bottom" against the tallest height seen at this width.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/renderer/viewport.js'), 'utf8'), ctx);
const { measure } = ctx.zbViewport;

test('iOS: the layout viewport stays, the visual one shrinks and moves – keyboard open, offset kept', () => {
  let s = measure(null, { width: 390, height: 844, offsetTop: 0, layoutHeight: 844 });
  assert.equal(s.kb, false);
  assert.equal(s.height, 844);
  s = measure(s, { width: 390, height: 508.4, offsetTop: 120.6, layoutHeight: 844 });
  assert.equal(s.kb, true);
  assert.equal(s.height, 508);
  assert.equal(s.top, 121);
  s = measure(s, { width: 390, height: 844, offsetTop: 0, layoutHeight: 844 });
  assert.equal(s.kb, false);
  assert.equal(s.top, 0);
});

test('Android resizes-content: the layout viewport shrinks too – still a keyboard (remembered height)', () => {
  let s = measure(null, { width: 412, height: 915, layoutHeight: 915 });
  s = measure(s, { width: 412, height: 560, layoutHeight: 560 });
  assert.equal(s.kb, true);
  assert.equal(s.base, 915);
});

test('the URL bar coming and going is not a keyboard; a rotation starts over', () => {
  let s = measure(null, { width: 390, height: 750, layoutHeight: 750 });
  s = measure(s, { width: 390, height: 844, layoutHeight: 844 });
  s = measure(s, { width: 390, height: 780, layoutHeight: 780 });
  assert.equal(s.kb, false);
  s = measure(s, { width: 844, height: 390, layoutHeight: 390 });
  assert.equal(s.kb, false);
  assert.equal(s.base, 390);
  s = measure(s, { width: 844, height: 200, layoutHeight: 390 });
  assert.equal(s.kb, true);
});

// the iPhone home-screen app keeps variant "A" of e2 for good (html.pwa-full: html, body 100vh) – no
// switches, no --pwa-gap correction, the old stored choices dropped
const { uaInfo } = ctx.zbViewport;
test('086: page 100vh in standalone only, the e1/e2 switches gone', () => {
  const api = ctx.zbViewport;
  for (const k of ['pwaGap', 'EXPERIMENTS', 'expOf', 'setExperiment', 'setGapFix', 'gap', 'experiment']) assert.equal(api[k], undefined, k);
  const css = fs.readFileSync(path.join(root, 'desktop/renderer/style.css'), 'utf8');
  assert.match(css, /html\.pwa-full, html\.pwa-full body \{ height: 100vh; \}/);
  assert.match(css, /html\.pwa-full body \{ padding-bottom: max\(0px, calc\(100vh - 100dvh\)\); \}/);
  assert.doesNotMatch(css, /pwa-gap|pwa-exp/);
  const js = fs.readFileSync(path.join(root, 'desktop/renderer/viewport.js'), 'utf8');
  assert.match(js, /const full = standalone\(\);\s*if \(full\) de\.classList\.add\('pwa-full'\)/);
  const diag = fs.readFileSync(path.join(root, 'desktop/renderer/diag.js'), 'utf8');
  assert.doesNotMatch(diag, /Layout experiment|Bottom gap fix|gap fix/);
});
test('uaInfo: the (frozen) OS token and the Safari version, empty when missing', () => {
  const safari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
  assert.deepEqual({ ...uaInfo(safari) }, { os: '18.6', safari: '26.1' });
  const app = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
  assert.deepEqual({ ...uaInfo(app) }, { os: '18.6.2', safari: '' });
  assert.deepEqual({ ...uaInfo('') }, { os: '', safari: '' });
});

// 145: the home-screen app's snap back to the top waits for the finger and the rubber band; the scroll log's helpers
const { snapBack, caller, scrollLine, SETTLE_MS } = ctx.zbViewport;
test('145 snapBack: never while a finger is down or the page still moves, never with the keyboard', () => {
  const ok = { full: true, narrow: true, scrollY: 40, kbOpen: false, touching: false, idleMs: SETTLE_MS };
  assert.equal(snapBack(ok), true);
  assert.equal(snapBack({ ...ok, touching: true }), false);
  assert.equal(snapBack({ ...ok, idleMs: SETTLE_MS - 1 }), false);
  assert.equal(snapBack({ ...ok, kbOpen: true }), false);
  assert.equal(snapBack({ ...ok, scrollY: 0 }), false);
  assert.equal(snapBack({ ...ok, full: false }), false);
  assert.equal(snapBack({ ...ok, narrow: false }), false);
});
test('145 caller: the first frame outside viewport.js, V8 and WebKit stacks', () => {
  const v8 = 'Error\n    at set (http://h/viewport.js:120:9)\n    at selectProject (http://h/app.js:618:20)\n    at HTMLDivElement.<anonymous> (http://h/app.js:900:3)';
  assert.equal(caller(v8), 'app.js:618 selectProject');
  const wk = 'set@http://h/viewport.js:120:9\nselectProject@http://h/app.js:618:20\n@http://h/app.js:900:3';
  assert.equal(caller('Error\n' + wk), 'app.js:618 selectProject');
  assert.equal(caller(''), '');
});
test('145 scrollLine: time, what, from→to, height, who, finger – numbers and labels only', () => {
  const at = new Date(2026, 11, 9, 12, 3, 4, 512).getTime();
  assert.equal(scrollLine({ at, what: 'main-set', from: 504, to: 0, by: 'app.js:618 selectProject' }), '12:03:04.512 main-set 504→0 · app.js:618 selectProject');
  assert.equal(scrollLine({ at, what: 'doc-scroll', to: 68, n: 3, touch: true }), '12:03:04.512 doc-scroll →68 ×3 · finger');
  assert.equal(scrollLine({ at, what: 'main-render', from: 500, to: 500, h0: 2500, h: 2575 }), '12:03:04.512 main-render 500→500 h 2500→2575');
});
test('145 CSS: #main and #detail keep their scroll to themselves, the standalone page has no rubber band', () => {
  const css = fs.readFileSync(path.join(root, 'desktop/renderer/style.css'), 'utf8');
  assert.match(css, /#main, #detail \{ overscroll-behavior-y: contain; \}/);
  assert.match(css, /html\.pwa-full, html\.pwa-full body \{ overscroll-behavior-y: none; \}/);
  const js = fs.readFileSync(path.join(root, 'desktop/renderer/viewport.js'), 'utf8');
  assert.doesNotMatch(js, /addEventListener\('scroll', toTop/, 'no snap on every scroll event');
});
