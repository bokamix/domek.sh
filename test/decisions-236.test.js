// 236: ⌘D holds the decisions and the Assistant's chat (desktop/renderer/app/decisions-model.js – the pure part – and
// the wiring in the renderer sources). The keys in a real page: test/manual/236-cmd-d-chat.mjs (headless Chrome).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { escTarget, headText, newKeys, tabTarget } from '../desktop/renderer/app/decisions-model.js';

const src = (p) => fs.readFileSync(new URL(`../desktop/renderer/${p}`, import.meta.url), 'utf8');

test('the heading: what is known at once, "Nothing waits" only after this opening looked', () => {
  assert.equal(headText(0, false), 'Looking for what waits…');
  assert.equal(headText(0, true), 'Nothing waits for you.');
  assert.equal(headText(1, false), '1 thing waits for you');
  assert.equal(headText(3, true), '3 things wait for you');
});

test('new items: the keys not known at opening; nothing known then → nothing marked', () => {
  assert.deepEqual([...newKeys(new Set(['p:a', 's:b']), ['p:a', 's:c', 's:b', 'p:d'])], ['s:c', 'p:d']);
  assert.equal(newKeys(new Set(['p:a']), ['p:a']).size, 0);
  assert.equal(newKeys(null, ['p:a', 's:b']).size, 0);
});

test('Tab: list → field (both ways), field → list, Shift+Tab in the field and elsewhere: the usual order', () => {
  assert.equal(tabTarget('list', false), 'field');
  assert.equal(tabTarget('list', true), 'field');
  assert.equal(tabTarget('field', false), 'list');
  assert.equal(tabTarget('field', true), null);
  assert.equal(tabTarget('other', false), null);
});

test('Esc: the field goes back to the list; with nothing waiting (or from the list) the window closes', () => {
  assert.equal(escTarget('field', true), 'list');
  assert.equal(escTarget('field', false), 'close');
  assert.equal(escTarget('list', true), 'close');
});

test('wiring: no column on a wide screen, ⌘J / ✨ / a ping open the ⌘D window, the chat nodes are lent and returned', () => {
  const ap = src('app/assistant-panel.js');
  assert.match(ap, /export const apShown = \(\) => supported\(\) && !WIDE\.matches && ap\.sheet;/);
  assert.match(ap, /ctx\.toggleDecisions\?\.\(\{ chat: true \}\)/);
  assert.match(ap, /if \(WIDE\.matches\) return ctx\.showDecisions\?\.\(\{ ping \}\)/);
  assert.match(ap, /export function apChatTo\(host\)/);
  assert.doesNotMatch(ap, /ap\.open = lsGet\('zb\.ap'\)/, 'a remembered open column is ignored');
  const dec = src('app/decisions.js');
  assert.match(dec, /ctx\.openModal\(dl\.el, onKey, \(\) => \{/, 'the chat goes back as the window closes');
  assert.match(dec, /loadBrief\(true\)\.then\(/, 'the look at the sources on every opening');
  assert.match(dec, /headText\(n, dl\.fresh\)/);
  const set = src('app/settings.js');
  assert.match(set, /export function openModal\(dialog, keys = null, onClose = null\)/);
  assert.match(set, /runGone\(\); \/\/ before the dialog is emptied/);
  assert.match(src('pwa/sw.js'), /'app\/decisions-model\.js'/);
});
