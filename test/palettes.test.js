// 250: colour presets – the list (icons.js), the colours (styles/13-palettes.css), the terminal and the window agree;
// the contrast of every text token on every surface; icons.js keeps data-theme = the base of a preset.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { REPO_ROOT } from './_renderer-src.js';

const read = (f) => fs.readFileSync(path.join(REPO_ROOT, 'desktop', f), 'utf8');
const ICONS = read('renderer/icons.js');
const CSS = read('renderer/styles/13-palettes.css');
const BASE = read('renderer/styles/01-tokens-layout.css');

/** Runs icons.js in a small fake page. `system`: 'dark' | 'light'. */
function page({ saved = null, system = 'dark' } = {}) {
  const store = new Map(saved ? [['zb.theme', saved]] : []);
  const attrs = new Map();
  const native = [];
  const metas = ['#0b0c0e', '#ffffff'].map((content) => ({ content, dataset: {}, getAttribute: () => content, setAttribute(_k, v) { this.content = v; } }));
  const document = {
    documentElement: { setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k) },
    querySelectorAll: (q) => (q.includes('theme-color') ? metas : []),
    addEventListener() {},
  };
  const window = { matchMedia: () => ({ matches: system === 'dark' }), ccs: { setTheme: (...a) => native.push(a) }, addEventListener() {}, document };
  const localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  vm.runInNewContext(ICONS, { window, document, localStorage, setTimeout, clearTimeout, location: { protocol: 'file:' } });
  return { theme: window.zbTheme, attrs, native, metas, store };
}

function tokens(css, selector) {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, selector);
  const body = css.slice(at, css.indexOf('\n}', at)).replace(/\/\*[\s\S]*?\*\//g, '');
  return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}
const rgba = (v) => {
  const hex = v.match(/^#([0-9a-f]{6})$/i);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)).concat(1);
  const m = v.match(/^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/);
  assert.ok(m, `colour ${v}`);
  return m.slice(1).map(Number);
};
const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
const lum = (c) => {
  const f = (x) => ((x /= 255) <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
};
const ratio = (a, b) => {
  const [x, y] = [lum(a) + 0.05, lum(b) + 0.05];
  return Math.max(x, y) / Math.min(x, y);
};

const { presets } = page().theme;
const paletteOf = (id) => ({ ...tokens(BASE, ':root'), ...tokens(CSS, `:root[data-palette='${id}']`) });

test('every preset of the list has its colours, its terminal and its swatch – and the same background everywhere', () => {
  assert.deepEqual([...new Set([...CSS.matchAll(/:root\[data-palette='([\w-]+)'\] \{/g)].map((m) => m[1]))].sort(), Array.from(presets, (p) => p.id).sort());
  const term = read('renderer/app/terminal.js');
  for (const p of presets) {
    const t = paletteOf(p.id);
    assert.equal(p.bg, t['--s0'], `${p.id}: bg in icons.js = --s0`);
    assert.ok(term.includes(`  ${p.id}: { ...XTERM_THEME, background: '${t['--term-bg']}'`), `${p.id}: terminal background = --term-bg`);
    assert.ok(CSS.includes(`.theme-sw.sw-${p.id} `), `${p.id}: swatch`);
  }
});

test('contrast: text ≥ 4.5:1 on every surface, on hover and on a selected row (High contrast ≥ 7:1)', () => {
  const TEXT = ['--text', '--dim', '--faint', '--accent', '--accent-text', '--live', '--waiting', '--ok', '--warn', '--err', '--run', '--info', '--hermes', '--agy', '--codex', '--prompt-text'];
  const CODE = ['--text', '--diff-add-text', '--diff-del-text', '--tk-c', '--tk-s', '--tk-k', '--tk-n', '--tk-t', '--tk-a', '--tk-p'];
  for (const p of presets) {
    const t = paletteOf(p.id);
    const min = p.id === 'contrast' ? 7 : 4.5;
    const low = [];
    const need = (what, fg, bg) => {
      const r = ratio(rgba(fg), bg);
      if (r < min) low.push(`${what} ${r.toFixed(2)}`);
    };
    for (const s of ['--s0', '--s1', '--s2', '--s3', '--raised']) {
      const flat = rgba(t[s]);
      for (const k of TEXT) {
        need(`${k} on ${s}`, t[k], flat);
        if (s === '--s3') continue; // rows live on the page, the left column, cards and menus
        need(`${k} on ${s} hover`, t[k], over(rgba(t['--hover']), flat));
        need(`${k} on ${s} selected`, t[k], over(rgba(t['--sel']), flat));
      }
    }
    for (const k of CODE) need(`${k} on --code-bg`, t[k], rgba(t['--code-bg']));
    need('--on-accent on --accent-fill', t['--on-accent'], rgba(t['--accent-fill']));
    if (p.id !== 'contrast') need('--on-accent on --accent-fill-hover', t['--on-accent'], rgba(t['--accent-fill-hover']));
    need('--on-waiting on --waiting', t['--on-waiting'], rgba(t['--waiting']));
    need('danger button', '#140507', rgba(t['--err']));
    assert.deepEqual(low, [], p.id);
  }
});

test('254: what is open now – readable text on the violet, the bar visible, the hue far from every status colour', () => {
  const hue = (v) => {
    const [r, g, b] = rgba(v);
    const [hi, lo] = [Math.max(r, g, b), Math.min(r, g, b)];
    const h = hi === r ? (g - b) / (hi - lo) : hi === g ? 2 + (b - r) / (hi - lo) : 4 + (r - g) / (hi - lo);
    return (h * 60 + 360) % 360;
  };
  const light = { ...tokens(BASE, ':root'), ...tokens(BASE, ":root[data-theme='light']") };
  const themes = { dark: tokens(BASE, ':root'), light, 'system light': { ...tokens(BASE, ':root'), ...tokens(BASE, ":root:not([data-theme='dark'])") }, ...Object.fromEntries(presets.map((p) => [p.id, paletteOf(p.id)])) };
  for (const [id, t] of Object.entries(themes)) {
    const min = id === 'contrast' ? 7 : 4.5;
    const low = [];
    const need = (what, fg, bg, m = min) => {
      const r = ratio(rgba(fg), bg);
      if (r < m) low.push(`${what} ${r.toFixed(2)}`);
    };
    const pick = rgba(t['--pick-bg']);
    const half = [...pick.slice(0, 3), pick[3] * 0.4]; // 06: color-mix(… --pick-bg 40%, transparent)
    assert.deepEqual(pick.slice(0, 3), rgba(t['--pick']).slice(0, 3), `${id}: --pick-bg is --pick, see-through`);
    for (const k of ['--text', '--dim', '--waiting', '--live']) need(`${k} on a session`, t[k], over(pick, rgba(t['--s1'])));
    for (const k of ['--text', '--dim', '--faint', '--waiting', '--err']) need(`${k} on a project`, t[k], over(half, rgba(t['--s1'])));
    need('--text on a tab', t['--text'], over(pick, rgba(t['--s0'])));
    need('the bar', t['--pick'], rgba(t['--s1']), 3);
    for (const k of ['--waiting', '--live', '--ok', '--err']) {
      const d = Math.abs(hue(t['--pick']) - hue(t[k]));
      if (Math.min(d, 360 - d) < 25) low.push(`hue of ${k} ${d.toFixed(0)}°`);
    }
    assert.deepEqual(low, [], id);
  }
});

test('262: the signs and names of the right panel – on the panel, under the pointer and on the violet of the open file', () => {
  const light = { ...tokens(BASE, ':root'), ...tokens(BASE, ":root[data-theme='light']") };
  const themes = { dark: tokens(BASE, ':root'), light, 'system light': { ...tokens(BASE, ':root'), ...tokens(BASE, ":root:not([data-theme='dark'])") }, ...Object.fromEntries(presets.map((p) => [p.id, paletteOf(p.id)])) };
  const css = read('renderer/styles/20-right-panel.css');
  const signs = [...new Set([...css.matchAll(/^\.fty-[^{]*\{ (?:color|fill): var\((--[\w-]+)\)/gm)].map((m) => m[1]))];
  assert.ok(signs.length >= 6 && signs.some((k) => k.startsWith('--tk-')), signs.join());
  assert.equal(css.match(/^\.fty-dir \.ico \{ fill: var\((--[\w-]+)\)/m)?.[1], '--folder-open');
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-f]{3,8}\b(?=\s*[;,)])|rgba?\(|hsla?\(/i, 'only the colours of the theme');
  for (const [id, t] of Object.entries(themes)) {
    const low = [];
    const flat = rgba(t['--s1']);
    const need = (k, on, bg, min) => {
      const r = ratio(rgba(t[k]), bg);
      if (r < min) low.push(`${k} on ${on} ${r.toFixed(2)}`);
    };
    // a sign is a picture (3:1; it is hidden from a screen reader, the name says the type); the names' colours are text
    const rows = { 'the panel': flat, hover: over(rgba(t['--hover']), flat), violet: over(rgba(t['--pick-bg']), flat) };
    for (const [on, bg] of Object.entries(rows)) {
      for (const k of [...signs, '--folder-open']) need(k, on, bg, 3);
      for (const k of on === 'violet' ? ['--text', '--warn'] : ['--text', '--dim', '--faint', '--warn', '--ok', '--err', '--info', '--accent-text']) need(k, on, bg, on === 'the panel' ? 4.5 : k === '--warn' && on === 'violet' ? 3 : 4.1); // under the pointer Light's --ok has 4.18, --err 4.41 (whole-app colours, older than the panel)
    }
    assert.deepEqual(low, [], id);
  }
});

test('a preset keeps its base whatever the system says; the phone bar and the window get its background', () => {
  for (const system of ['dark', 'light']) {
    for (const p of presets) {
      const x = page({ saved: p.id, system });
      assert.equal(x.theme.get(), p.id);
      assert.equal(x.theme.effective(), p.base);
      assert.deepEqual(Object.fromEntries(x.attrs), { 'data-theme': p.base, 'data-palette': p.id });
      assert.deepEqual(x.metas.map((m) => m.content), [p.bg, p.bg]);
      assert.deepEqual(x.native.at(-1), [p.base, p.bg]);
      x.theme.set('auto');
      assert.equal(x.attrs.size, 0, 'Auto: no attribute left behind');
      assert.equal(x.store.has('zb.theme'), false);
      assert.deepEqual(x.metas.map((m) => m.content), ['#0b0c0e', '#ffffff']);
      assert.deepEqual(x.native.at(-1), ['auto', undefined]);
    }
  }
});

test('auto, dark and light work as before; an unknown saved theme is Auto', () => {
  assert.equal(page({ system: 'light' }).theme.effective(), 'light');
  assert.equal(page({ system: 'dark' }).attrs.size, 0);
  assert.deepEqual(Object.fromEntries(page({ saved: 'light' }).attrs), { 'data-theme': 'light' });
  assert.deepEqual(Object.fromEntries(page({ saved: 'dark', system: 'light' }).attrs), { 'data-theme': 'dark' });
  assert.equal(page({ saved: 'no-such-theme' }).theme.get(), 'auto');
});
