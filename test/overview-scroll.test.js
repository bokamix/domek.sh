// the project's Overview re-renders every 2 s while something runs – the session rows that did not change must
// stay the same nodes (no glow restart, the node under a finger stays attached), and a rebuilt glow keeps its phase.
// The behaviour itself was checked in headless Chrome (iPhone emulation); these guard the pieces in the source.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRendererApp, readRendererCss } from './_renderer-src.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = readRendererApp(root);
const css = readRendererCss(root);
const fnBody = (name) => {
  const i = app.indexOf(`function ${name}(`);
  assert.ok(i >= 0, `${name} exists`);
  return app.slice(i, app.indexOf('\n}\n', i));
};

test('renderMain patches #main instead of replacing it, the Sessions card is patched inside', () => {
  const main = fnBody('renderMain');
  assert.match(main, /patchKids\(main, \[head, banner, prs, sessions, tasks, timeline, review, stats, /); // 251: sessions first, the rest one line each
  assert.match(main, /mountTimeline\(main, p\)/, '251: the Timeline is put in its slot after the patch – its node never leaves the page');
  assert.doesNotMatch(main, /fill\(main, head, banner, tasks/);
  assert.match(main, /class: 'card sessions', 'data-patch': 'sessions'/);
});

test('a session row carries a build signature with the data its handlers use', () => {
  const row = fnBody('sessionRow');
  // 151: its time ("5 min ago") is filled after withSig (tickTimes) – a minute passing does not change the signature
  assert.match(row, /return (?:ctx\.)?tickTimes\(withSig\(h\(/);
  assert.match(row, /\), (?:ctx\.)?state\.dir, sigData, live, st, unread\)\);/); // 151 e2: + its unread "done"
  assert.match(row, /'data-rel': at/);
  assert.match(row, /kbRow\(`sess:\$\{r\.id\}`\)/, 'a key to find it again');
});

test('patchKids keeps a node only with the same key and signature, and does not move kept nodes needlessly', () => {
  const p = fnBody('patchIn');
  assert.match(p, /old\.zbSig === n\.zbSig \? old : null/);
  assert.match(p, /reserved/);
  assert.match(p, /ref\.replaceWith\(n\)/);
});

test('syncGlow uses the CSS periods of zb-glow / zb-wait and leaves a node in phase alone', () => {
  const g = fnBody('syncGlow');
  const period = (name) => Number(css.match(new RegExp(`\\.${name} \\{ animation: zb-\\w+ ([\\d.]+)s`))[1]) * 1000;
  assert.match(g, new RegExp(`\\['working', ${period('glow-working')}\\]`));
  assert.match(g, new RegExp(`\\['waiting', ${period('glow-waiting')}\\]`));
  assert.match(g, /el\.zbGlow === cls\) continue/);
});
