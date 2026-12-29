// 263: the page's side of typing while a session starts (desktop/renderer/app/start-input.js): what is written into the
// program – the whole flow runs in test/manual/263-start.mjs and 263-electron.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.MutationObserver = class { observe() {} };
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.document = { addEventListener() {}, getElementById: () => null };
await import('../desktop/renderer/term-kit.js');
const { startWrite, startKeyOf } = await import('../desktop/renderer/app/start-input.js');

test('one line goes in as typed, several lines as one paste with their breaks', () => {
  assert.equal(startWrite('zażółć gęślą', true), 'zażółć gęślą');
  assert.equal(startWrite('a\r\nb\n\tc', true), '\x1b[200~a\rb\r\tc\x1b[201~');
});
test('nothing in the text can end the paste or press a key', () => {
  const w = startWrite('a\x1b[201~\x03b\nc', true);
  assert.equal(w, '\x1b[200~a[201~b\rc\x1b[201~');
  assert.equal(startWrite('a\x1bb\x7f', false), 'ab');
});
test('without bracketed paste no tab (completion) and no lost line', () => {
  const w = startWrite('a\tb', false);
  assert.ok(!w.includes('\t') && w.startsWith('a b'));
  assert.deepEqual(startWrite('one\ntwo', false).match(/one|two/g), ['one', 'two']);
});
test('drafts of different starts do not mix', () => {
  const keys = [startKeyOf('session', 'claude', '/a'), startKeyOf('session', 'codex', '/a'), startKeyOf('session', 'claude', '/b'), startKeyOf('continue', 'claude', '/a')];
  assert.equal(new Set(keys).size, 4);
});
test('the page and the service worker know the module and its styles', () => {
  const r = path.join(import.meta.dirname, '..', 'desktop', 'renderer');
  const sw = fs.readFileSync(path.join(r, 'pwa', 'sw.js'), 'utf8');
  assert.match(sw, /'app\/start-input\.js'/);
  assert.match(sw, /'styles\/21-start-input\.css'/);
});
