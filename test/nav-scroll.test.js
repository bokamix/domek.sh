// the left column (the phone's drawer) and the tab bar re-render every refresh while something runs – rows that
// did not change must stay the same nodes (patchKids + withSig, as the Overview's Sessions card in 079): the project
// rows' run dots do not restart their pulse, and a list scrolled by a finger is not rebuilt under it. Measured in
// headless Chrome (iPhone 390 px with the drawer open, desktop 1440 px): no child-list mutations of #projects /
// #active / #recent / #tabs and no animationstart there over several refreshes. These guard the pieces in the source.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(root, 'desktop/renderer/app.js'), 'utf8');
const fnBody = (name) => {
  const i = app.indexOf(`function ${name}(`);
  assert.ok(i >= 0, `${name} exists`);
  return app.slice(i, app.indexOf('\n}\n', i));
};

test('the project list is patched, its rows carry a signature; the "next run" clock is not part of it', () => {
  const s = fnBody('renderSidebar');
  assert.match(s, /patchKids\(\$\('projects'\), \[/);
  assert.doesNotMatch(s, /fill\(\s*\$\('projects'\),\s*q \? null/);
  assert.match(s, /return tickTimes\(withSig\(row, p, isPin\)\)/);
  assert.match(s, /'data-next': p\.next \}\)/, 'the span is built empty – tickTimes fills it after withSig');
});

test('Active, Recent and the Inbox row are patched; their clocks are filled after the signature', () => {
  const s = fnBody('renderLive');
  assert.match(s, /patchKids\(\$\('active'\), \[/);
  assert.match(s, /patchKids\(\s*\$\('recent'\)/);
  assert.match(s, /patchKids\(\$\('inboxRow'\), \[/);
  // 151 e2: + its unread "done", and calmGone (a row kept by a frozen list after its session left)
  assert.match(s, /tickTimes\(withSig\(row, \{ \.\.\.a, lastAt: null \}, on(, unread)?\)\)/, "a chat's lastAt moving does not rebuild its row");
  assert.match(s, /\n  ticks\(\);/, 'kept rows get their clocks moved after a rebuild pass');
  assert.match(s, /return calmGone\(tickTimes\(withSig\(row, a\)\), gone\)/);
  assert.match(s, /'data-since': a\.startedAt \|\| null \}\)/);
  const t = fnBody('tickTimes');
  for (const k of ['since', 'ago', 'next']) assert.match(t, new RegExp(`\\[data-${k}\\]`));
});

test('the tab bar is patched; a tab whose label held the rename field is never kept', () => {
  const s = fnBody('renderTabbar');
  assert.match(s, /patchKids\(\s*\$\('tabs'\)/);
  assert.match(s, /return withSig\(el, t\)/);
  assert.match(fnBody('editTabTitle'), /tabEl\.zbSig = null/);
});

test('the status dot and the warning lines in the column foot stay the same nodes', () => {
  const s = fnBody('renderStatus');
  assert.match(s, /dot\.dataset\.keep = 'stat-dot'/);
  assert.match(s, /patchKids\(\$\('sideStatus'\), \[dot, pop\]\)/);
  assert.match(s, /patchKids\(\$\('sideWarn'\)/);
  assert.match(s, /querySelector\('\.stat-dot'\) \|\| dot\)\.getBoundingClientRect/, 'the popover is placed by the dot on the page');
});
