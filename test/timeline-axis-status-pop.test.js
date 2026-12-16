// 216: the Timeline's circles sit on its vertical line (the line's and the cards' positions follow from the rows' grid),
// and the popover of the status dot lives in <body> – opened, placed, closed and cleaned up. The geometry on a real
// page: test/manual/216-timeline-axis-status-pop.mjs (headless Chrome).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, readRendererApp, readRendererCss } from './_renderer-src.js';

const css = readRendererCss();
const timeline = fs.readFileSync(path.join(REPO_ROOT, 'desktop/renderer/styles/08-timeline-assistant-features.css'), 'utf8');
const sidebar = fs.readFileSync(path.join(REPO_ROOT, 'desktop/renderer/app/sidebar.js'), 'utf8');

// ---------- the axis ----------
const tokens = (block) => Object.fromEntries([...block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--tl-[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const desktop = tokens(timeline.match(/^\.ptl \{[\s\S]*?^\}/m)[0]);
const phone = { ...desktop, ...tokens(timeline.match(/@media \(max-width: 600px\) \{\s*\.ptl \{[\s\S]*?\}/)[0].replace(/^@media[^{]*\{/, '')) };
const resolve = (v, t) => (/var\(/.test(v) ? resolve(v.replace(/var\((--[\w-]+)\)/g, (_, n) => t[n]), t) : v);
const px = (v, t) => {
  const e = resolve(v, t).replace(/calc/g, '').replace(/px/g, '');
  assert.match(e, /^[\d\s+*/().-]+$/, e);
  return Function(`return (${e})`)();
};

for (const [name, t, hasTime] of [['desktop', desktop, true], ['phone', phone, false]])
  test(`${name}: the line runs through the middle of the circles' column, the cards start where --tl-card-x says`, () => {
    const cols = resolve(t['--tl-cols'], t).replace('minmax(0, 1fr)', '').trim().split(/\s+/).map(parseFloat);
    assert.equal(cols.length, hasTime ? 2 : 1);
    const gap = px(t['--tl-gap'], t);
    const before = hasTime ? cols[0] + gap : 0;
    const col = cols.at(-1);
    assert.equal(px(t['--tl-rail-x'], t), before + col / 2);
    assert.equal(px(t['--tl-card-x'], t), before + col + gap);
  });

test('every row of the Timeline uses the one grid, the line and the last dot the one position', () => {
  const cols = [...timeline.matchAll(/^\s*(\.tl-(?:entry|now|bf)\b[^{]*)\{[^}]*grid-template-columns:\s*([^;]+);[^}]*column-gap:\s*([^;]+);/gm)].map((m) => [m[1].trim(), m[2], m[3]]);
  assert.deepEqual(cols, [['.tl-entry, .tl-now', 'var(--tl-cols)', 'var(--tl-gap)'], ['.tl-bf', 'var(--tl-cols)', 'var(--tl-gap)']]);
  assert.match(timeline, /\.tl-rail::before \{[^}]*left: var\(--tl-rail-x\);[^}]*width: 2px; margin-left: -1px;/);
  assert.match(timeline, /\.tl-start \{[^}]*margin-left: calc\(var\(--tl-rail-x\) - 5px\)/);
  assert.match(timeline, /\.tl-start-dot \{ width: 10px;/);
  assert.match(timeline, /\.tl-node \{[^}]*justify-items: center/);
});

// ---------- the popover ----------
/** The popover's part of sidebar.js over a page of a few fake nodes. */
function page() {
  const doc = { active: null, on: {} };
  class El {
    constructor(cls = '') {
      this.cls = cls.split(' ');
      this.kids = [];
      this.parent = null;
      this.attrs = {};
      this.style = {};
      this.on = {};
      this.disabled = false;
      this.classList = { contains: (c) => this.cls.includes(c) };
      this.rect = { left: 0, top: 700, width: 32, height: 32 };
    }
    append(...k) {
      for (const x of k) ((x.parent = this), this.kids.push(x));
    }
    remove() {
      if (this.contains(doc.active)) doc.active = null;
      this.parent.kids = this.parent.kids.filter((x) => x !== this);
      this.parent = null;
    }
    all() {
      return this.kids.flatMap((k) => [k, ...k.all()]);
    }
    contains(x) {
      return x === this || this.all().includes(x);
    }
    querySelectorAll() {
      return this.all().filter((x) => !x.disabled);
    }
    querySelector(s) {
      const [cls, not] = s.split(':not');
      return this.all().find((x) => x.cls.includes(cls.slice(1)) && !(not && x.disabled)) || null;
    }
    closest(s) {
      for (let e = this; e; e = e.parent) if (s.split(', ').some((c) => e.cls.includes(c.slice(1)))) return e;
      return null;
    }
    setAttribute(k, v) {
      this.attrs[k] = v;
    }
    getBoundingClientRect() {
      return this.rect;
    }
    focus() {
      doc.active = this;
    }
  }
  const body = new El('body');
  const side = new El('sidebar');
  const status = new El('side-status');
  const dot = new El('stat-dot');
  const main = new El('main');
  body.append(side, main);
  side.append(status);
  status.append(dot);
  const win = { innerHeight: 800, addEventListener: (k, f) => (doc.on[`win:${k}`] = f) };
  const s = { phone: false, lines: ['one'], settings: 0 };
  const h = (_tag, props, ...kids) => {
    const el = new El(props.class);
    for (const [k, v] of Object.entries(props)) if (k.startsWith('on')) el.on[k.slice(2)] = v;
    el.text = kids.filter((k) => typeof k === 'string').join('');
    return el;
  };
  const env = {
    h,
    $: (id) => ({ sideStatus: status, sidebar: side })[id],
    fill: (el, ...kids) => {
      for (const k of [...el.kids]) k.remove();
      el.append(...kids.flat());
    },
    ctx: { isPhone: () => s.phone, settingsDlg: () => s.settings++ },
    statusItems: () => s.lines.map((t) => h('button', { class: t }, t)),
    document: { body, addEventListener: (k, f, capture) => (assert.equal(capture, true, k), (doc.on[k] = f)), get activeElement() { return doc.active; } },
    window: win,
  };
  const from = sidebar.indexOf('const statusPop = {');
  const code = sidebar.slice(from, sidebar.indexOf('\n/**\n * One state of a project', from)).replace(/^export /gm, '');
  assert.ok(from > 0 && code.length > 500);
  // renderStatus: the part that matters here
  const api = Function(...Object.keys(env), `${code}\nfunction renderStatus() { paintStatusPop(); }\nreturn { openStatusPop, closeStatusPop, paintStatusPop };`)(...Object.values(env));
  const pops = () => body.all().filter((x) => x.cls.includes('side-pop'));
  const key = (k, more = {}) => {
    const e = { key: k, ...more, prevented: 0, stopped: 0, preventDefault: () => e.prevented++, stopPropagation: () => e.stopped++ };
    return e;
  };
  return { ...api, doc, body, side, dot, main, win, s, pops, key };
}

test('the popover opens in <body>, outside the left column, above the dot, with the focus in it', () => {
  const p = page();
  p.openStatusPop();
  const [el] = p.pops();
  assert.equal(p.pops().length, 1);
  assert.equal(el.parent, p.body);
  assert.equal(p.side.contains(el), false);
  assert.deepEqual([el.style.left, el.style.bottom, el.style.maxHeight], ['8px', '108px', '684px']);
  assert.equal(p.doc.active, el);
});

test('a refresh: the same node with fresh lines, the focus stays; a resize moves it to the dot', () => {
  const p = page();
  p.openStatusPop();
  const [el] = p.pops();
  el.querySelector('.stat-more').focus();
  p.s.lines = ['two', 'start-daemon'];
  p.paintStatusPop();
  assert.deepEqual(p.pops(), [el]);
  assert.deepEqual(el.kids.map((k) => k.text), ['two', 'start-daemon', 'Settings']);
  assert.equal(p.doc.active, el.querySelector('.stat-more'));
  p.win.innerHeight = 600;
  p.dot.rect = { left: 0, top: 500, width: 32, height: 32 };
  p.doc.on['win:resize']();
  assert.equal(el.style.bottom, '108px');
  assert.equal(el.style.maxHeight, '484px');
});

test('it closes by a press beside it, Esc, Tab past its end, Settings, the phone width – and leaves no node', () => {
  const p = page();
  const reopen = () => (p.openStatusPop(), p.pops()[0]);
  let el = reopen();
  p.doc.on.pointerdown({ target: el.kids[0] });
  p.doc.on.pointerdown({ target: p.dot });
  assert.equal(p.pops().length, 1, 'a press in it or on its dot is not "beside"');
  p.doc.on.pointerdown({ target: p.main });
  assert.equal(p.pops().length, 0, 'beside');
  assert.equal(p.dot.attrs['aria-expanded'], 'false');

  reopen();
  const esc = p.key('Escape');
  p.doc.on.keydown(esc);
  assert.equal(p.pops().length, 0, 'Esc');
  assert.deepEqual([esc.prevented, esc.stopped], [1, 1]);
  assert.equal(p.doc.active, p.dot, 'the focus is back on the dot');
  const again = p.key('Escape');
  p.doc.on.keydown(again);
  assert.equal(again.stopped, 0, 'closed: Esc belongs to the page');

  el = reopen();
  const first = p.key('Tab');
  el.on.keydown(first);
  assert.equal(first.prevented, 0, 'Tab goes to its first button');
  el.querySelector('.stat-more').focus();
  el.on.keydown(p.key('Tab'));
  assert.equal(p.pops().length, 0, 'Tab past its end');
  assert.equal(p.doc.active, p.dot);

  el = reopen();
  el.querySelector('.stat-more').on.click();
  assert.equal(p.pops().length, 0, 'Settings');
  assert.equal(p.s.settings, 1);

  reopen();
  p.s.phone = true;
  p.doc.on['win:resize']();
  assert.equal(p.pops().length, 0, 'the phone has no popover');
  p.s.phone = false;

  for (let i = 0; i < 3; i++) (reopen(), p.closeStatusPop());
  p.closeStatusPop();
  assert.equal(p.pops().length, 0);
});

test('another window or a dialog closes it; its styles do not depend on the left column', () => {
  const app = readRendererApp();
  assert.match(app, /export function showWindow\(t\) \{\n\s*ctx\.closeStatusPop\(\);/);
  assert.match(app, /export function openModal\([^\n]*\n[^\n]*\n\s*ctx\.closeStatusPop\(true\);/);
  assert.match(css, /\.stat-pop\.side-pop \{ position: fixed;/);
  assert.doesNotMatch(css, /(#sidebar|\.side-foot|\.side-status)[^{},]*\.(stat-pop|side-pop|stat-more)/);
});
