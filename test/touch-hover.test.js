// on a phone a finger leaves :hover behind (iOS/Android keep it after a tap, iOS also while sliding over rows) –
// a row looked selected though nobody picked it. Every :hover look of the app sits under @media (hover: hover), so a
// touch screen never shows it; a mouse still does.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../desktop/renderer/style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Every rule: its selector and the at-rule preludes around it. */
function rules(src) {
  const out = [];
  const stack = [];
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      const e = src.indexOf(c, i + 1);
      i = e < 0 ? src.length : e;
    } else if (c === '{') {
      const prelude = src.slice(start, i).trim();
      if (!prelude.startsWith('@')) out.push({ sel: prelude, ctx: [...stack] });
      stack.push(prelude);
      start = i + 1;
    } else if (c === '}') {
      stack.pop();
      start = i + 1;
    } else if (c === ';') start = i + 1;
  }
  return out;
}

test('every :hover rule of style.css only applies where the device can hover', () => {
  const all = rules(css);
  const hover = all.filter((r) => r.sel.includes(':hover') && !r.ctx.some((p) => p.startsWith('@keyframes')));
  assert.ok(hover.length > 50, 'the hover looks are still there for a mouse');
  const loose = hover.filter((r) => !r.ctx.some((p) => /^@media[^{]*\(\s*hover\s*:\s*hover\s*\)/.test(p)));
  assert.deepEqual(loose.map((r) => r.sel), [], 'a :hover look outside @media (hover: hover) sticks on a touch screen');
});

test('touch: no grey tap box; rows/cards/buttons select no text, fields/chat/code/terminal/file viewer still do', () => {
  const all = rules(css);
  const decl = (sel) => css.slice(css.indexOf('{', css.indexOf(sel)) + 1, css.indexOf('}', css.indexOf(sel)));
  assert.ok(all.some((r) => r.sel === 'html' && !r.ctx.length) && /html \{ -webkit-tap-highlight-color: transparent; \}/.test(css));
  const noSel = all.filter((r) => r.ctx.some((p) => /\(pointer: coarse\)/.test(p)) && /\buser-select: none/.test(decl(r.sel + ' {')));
  const sels = noSel.flatMap((r) => r.sel.split(/,\s*/).map((s) => s.trim()));
  for (const s of ['.side-row', '.proj', '.nr-row', '.ptile', '.task', '.sessrow', '.runrow', '.inbox-head', '.mob-tab', 'button', '[role=\'button\']'])
    assert.ok(sels.includes(s), `${s} selects no text on touch`);
  for (const s of sels) assert.doesNotMatch(s, /input|textarea|contenteditable|\.msg|\.chat|code|pre|\.xterm|#term|\.codeview|\.viewer|\.md\b|\.inbox-item/, `${s}: copying must keep working`);
  const callout = noSel.find((r) => r.sel.includes('.nr-row'));
  assert.match(decl(callout.sel + ' {'), /-webkit-touch-callout: none/);
});

test('the touch-only halves of split rules stay ungated (focus, open, selected)', () => {
  const sels = rules(css).filter((r) => !r.ctx.some((p) => /hover\s*:\s*hover/.test(p))).map((r) => r.sel);
  for (const s of ['.ft-row:focus-within .ft-more', '.row-acts:focus-within', '.cmdk-row.on', '.mention-row.on', '.task.sel .btn.icon', '.fp-row.sel .fp-add']) assert.ok(sels.includes(s), s);
});
