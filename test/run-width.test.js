// on a phone the run window (and the automation window) was wider than the screen – long inline code, paths and
// links in the agent's answer pushed #detail sideways. Checked by hand in headless Chrome;
// these guard the CSS pieces.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = fs.readFileSync(path.join(root, 'desktop/renderer/style.css'), 'utf8');
const rule = (sel) => {
  const re = new RegExp(`(^|\\n)\\s*${sel.replace(/[.*+?^${}()|[\]\\#]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g');
  return [...css.matchAll(re)].map((m) => m[2]).join(';');
};

test('#detail never scrolls sideways, its children may shrink', () => {
  assert.match(rule('#detail'), /overflow-x:\s*hidden/);
  assert.match(rule('#detail'), /overflow-wrap:\s*break-word/);
  assert.match(rule('#detail > *'), /min-width:\s*0/);
});

test('inline code and links break, code blocks keep their own scroll', () => {
  assert.match(rule('.md code'), /overflow-wrap:\s*anywhere/);
  assert.match(rule('.md a'), /overflow-wrap:\s*anywhere/);
  assert.match(rule('.md'), /overflow-wrap:\s*break-word/);
  assert.match(rule('.md-code code'), /white-space:\s*pre;[^;]*overflow-wrap:\s*normal/);
  assert.match(rule('.md-code'), /overflow-x:\s*auto/);
  assert.match(rule('.md-table-wrap'), /overflow-x:\s*auto/);
});

test('phone: a long title takes at most 2 lines of the sticky head', () => {
  assert.match(rule('.d-head > .d-title:not(.fv-title)'), /-webkit-line-clamp:\s*2/);
});
