// 235: the keyboard of the APG patterns (desktop/renderer/app/a11y-keys.js) – the pure part, plus the wiring in the
// renderer sources. The keys in a real page: test/manual/235-keys.mjs (headless Chrome).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stepIndex, typeaheadIndex, typeBuffer, isTypeKey } from '../desktop/renderer/app/a11y-keys.js';

const src = (p) => fs.readFileSync(new URL(`../desktop/renderer/${p}`, import.meta.url), 'utf8');

test('arrows wrap around, Home/End go to the ends, other keys do not move', () => {
  assert.equal(stepIndex(3, 0, 'ArrowRight'), 1);
  assert.equal(stepIndex(3, 2, 'ArrowRight'), 0);
  assert.equal(stepIndex(3, 0, 'ArrowLeft'), 2);
  assert.equal(stepIndex(3, 1, 'ArrowDown'), 2);
  assert.equal(stepIndex(3, 0, 'ArrowUp'), 2);
  assert.equal(stepIndex(3, 1, 'Home'), 0);
  assert.equal(stepIndex(3, 1, 'End'), 2);
  assert.equal(stepIndex(3, 1, 'Enter'), null);
  assert.equal(stepIndex(3, 1, 'a'), null);
  assert.equal(stepIndex(0, 0, 'ArrowRight'), null);
  assert.equal(stepIndex(3, -1, 'ArrowDown'), 0);
  assert.equal(stepIndex(3, -1, 'ArrowUp'), 2);
});

test('disabled tabs are skipped (Messages of a plain shell)', () => {
  const off = (j) => j === 1;
  assert.equal(stepIndex(2, 0, 'ArrowRight', off), 0);
  assert.equal(stepIndex(3, 0, 'ArrowRight', off), 2);
  assert.equal(stepIndex(3, 2, 'ArrowLeft', off), 0);
  assert.equal(stepIndex(3, 0, 'End', (j) => j === 2), 1);
  assert.equal(stepIndex(3, 0, 'Home', (j) => j === 0), 1);
  assert.equal(stepIndex(2, 0, 'ArrowRight', () => true), null);
});

test('typeahead: a letter goes to the next item with it, again cycles, a word stays, accents and case ignored', () => {
  const labels = ['Open preview', 'Reveal in Finder', 'Download', 'Copy path', 'Copy relative path', 'Élan'];
  assert.equal(typeaheadIndex(labels, 0, 'c'), 3);
  assert.equal(typeaheadIndex(labels, 3, 'c'), 4); // the same letter again → the next one
  assert.equal(typeaheadIndex(labels, 4, 'c'), 3); // wraps around
  assert.equal(typeaheadIndex(labels, 3, 'cc'), 4); // a repeated letter cycles
  assert.equal(typeaheadIndex(labels, 3, 'copy r'), 4);
  assert.equal(typeaheadIndex(labels, 3, 'copy'), 3); // a word being typed keeps a matching item
  assert.equal(typeaheadIndex(labels, 0, 'D'), 2);
  assert.equal(typeaheadIndex(labels, 0, 'e'), 5);
  assert.equal(typeaheadIndex(labels, 0, 'z'), -1);
  assert.equal(typeaheadIndex(labels, -1, 'o'), 0);
  assert.equal(typeaheadIndex([], 0, 'o'), -1);
});

test('the typeahead buffer forgets after a pause; only printable keys count', () => {
  const t = typeBuffer(500);
  assert.equal(t('c', 1000), 'c');
  assert.equal(t('o', 1200), 'co');
  assert.equal(t('d', 2000), 'd');
  assert.ok(isTypeKey({ key: 'a' }));
  assert.ok(!isTypeKey({ key: ' ' }));
  assert.ok(!isTypeKey({ key: 'Enter' }));
  assert.ok(!isTypeKey({ key: 'c', metaKey: true }));
});

test('wiring: menu typeahead, tab keys, roving tabindex on every tablist, menu buttons say they open a menu', () => {
  const rp = src('app/right-panel.js');
  assert.match(rp, /typeaheadIndex\(list\.map\(itemLabel\)/);
  assert.match(rp, /role: 'menu', 'aria-label'/);
  assert.doesNotMatch(rp, /title: 'More', 'aria-label': [^,]+, onclick/, 'every ⋯ of the files panel has aria-haspopup');
  const set = src('app/settings.js');
  assert.match(set, /addEventListener\('keydown', tabKeydown, true\)/);
  assert.match(set, /addEventListener\('keydown', menuButtonKeydown, true\)/);
  assert.match(set, /syncRoving\(nav\)/);
  assert.match(src('app/terminal-touch.js'), /syncRoving\(\$\('termModes'\)\)/);
  assert.match(rp, /'aria-selected': rp\.tab === k \? 'true' : 'false', tabindex:/);
  assert.match(src('app/conversation.js'), /role: 'tab', 'aria-selected': s\.view === subV\.agentId/);
  assert.match(src('pwa/sw.js'), /'app\/a11y-keys\.js'/);
});
