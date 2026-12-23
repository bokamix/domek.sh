// 235 e2: one strong button in the Assistant panel, an instant "in progress" for slow actions, "Done" under a turn,
// a failed turn in plain words. The renderer modules need a DOM – these check the wiring in the sources.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readRendererCss } from './_renderer-src.js';

const src = (p) => fs.readFileSync(new URL(`../desktop/renderer/${p}`, import.meta.url), 'utf8');

test('Assistant panel: Send is quiet while the field is empty ("Start with …" stays the one strong button)', () => {
  const css = readRendererCss();
  assert.match(css, /\.ap-form:has\(textarea:placeholder-shown\) \.send-btn \{ background: transparent; color: var\(--dim\); \}/);
  assert.match(src('index.html'), /id="apInput"[^>]*placeholder="/); // :placeholder-shown needs a placeholder
  assert.match(src('app/assistant-panel.js'), /class: 'btn primary bf-start'/);
});

test('phone: the folded tool line gets a taller hit area on ::before (its ::after is the chevron)', () => {
  const css = readRendererCss();
  assert.match(css, /\.chat-tools > summary::before \{ content: ''; position: absolute; inset: -11px 0; \}/);
  assert.doesNotMatch(css, /\.chat-tools > summary::after \{ content: ''; position: absolute/);
  assert.match(css, /\.chat-tools\[open\] > summary::before \{ bottom: 0; \}/); // open: the first tool row keeps its taps
});

test('busyBtn: disabled + label at once, back as it was after (also after a failure)', async () => {
  const helpers = src('app/helpers.js');
  assert.match(helpers, /export async function busyBtn\(btn, label, fn\)/);
  // run the function body on a tiny fake button
  const body = /export async function busyBtn\(btn, label, fn\) \{([\s\S]*?)\n\}\n/.exec(helpers)[1];
  const busyBtn = new Function('btn', 'label', 'fn', `return (async () => {${body}})();`);
  const attrs = new Map();
  const btn = { disabled: false, childNodes: ['Pair'], textContent: 'Pair', setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k), replaceChildren(...k) { this.childNodes = k; this.textContent = k.join(''); } };
  let seen = null;
  await busyBtn(btn, 'Pairing…', async () => (seen = { disabled: btn.disabled, text: btn.textContent, busy: attrs.get('aria-busy') }));
  assert.deepEqual(seen, { disabled: true, text: 'Pairing…', busy: 'true' });
  assert.equal(btn.disabled, false);
  assert.equal(btn.textContent, 'Pair');
  assert.equal(attrs.has('aria-busy'), false);
  await assert.rejects(busyBtn(btn, 'Pairing…', async () => { throw new Error('x'); }));
  assert.equal(btn.disabled, false);
  assert.equal(btn.textContent, 'Pair');
  // a second click while busy does nothing
  btn.disabled = true;
  assert.equal(await busyBtn(btn, 'Pairing…', async () => 'ran'), null);
});

test('slow actions say so at once: Pair / Unpair, rename Save, Automatic name, Branch', () => {
  const pair = src('app/phone-pairing.js');
  assert.match(pair, /busyBtn\(ev\.currentTarget, 'Pairing…'/);
  assert.match(pair, /busyBtn\(ev\.currentTarget, 'Unpairing…'/);
  const tabs = src('app/tabs.js');
  assert.match(tabs, /busyBtn\(saveBtn, 'Saving…'/);
  assert.match(tabs, /const auto = \(\) => \{\n\s+ctx\.closeModal\(\);\n\s+saveRename\(tg, ''\);/);
  assert.match(src('app/data.js'), /toast\('↻ Branching this session…', 'info'\)/);
  assert.match(src('app/pr-review.js'), /'data-act': `pr:\$\{dir\}:\$\{pr\.number\}`/); // Review: act() spinner
});

test('a finished turn says "Done", a failed one goes through plain-errors', () => {
  const conv = src('app/conversation.js');
  const body = /export const doneLine = \(e\) => \{([\s\S]*?)\n\};/.exec(conv)[1];
  const dur = (ms) => (ms == null ? '' : `${Math.round(ms / 1000)}s`);
  const cost = (c, n) => `$${Number(c).toFixed(n)}`;
  const doneLine = new Function('dur', 'cost', `return (e) => {${body}};`)(dur, cost);
  assert.equal(doneLine({ durationMs: 14000, costUsd: 0.12 }), 'Done in 14s · $0.1200');
  assert.equal(doneLine({}), 'Done');
  assert.match(conv, /mark\('check', doneLine\(e\)\)/);
  assert.match(conv, /mark\('error', errShort\(e\.error \|\| 'error'\)\)/);
});
