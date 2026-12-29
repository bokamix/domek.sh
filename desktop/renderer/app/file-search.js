// 261 e3: the search by name over the tree of the Files panel. The server looks through the project (src/files/find.js,
// at most 200 results, best first); a file opens in its tab, a folder is shown in the tree. The field is made once and
// stays out of what the panel builds anew every few seconds, so the text and the focus are never lost. It shows only where
// the server can search (listDir → search: true). ⌘P (palette.js) stays: files only, from anywhere, over a short list.
import { ctx } from './ctx.js';
import { $, h, I, mark, offline } from './helpers.js';
import { markRanges } from './panel-model.js';
import { fileSign, iconBtn, inFolder, nameNode } from './panel-rows.js';

/** right-panel.js gives its part (no import cycle): { rp, render(), openFile(dir, rel), showFolder(dir, rel) }. */
let panel = null;
export const wireSearch = (p) => (panel = p);

const WAIT = 160; // ms after the last letter
const v = { dir: null, q: '', got: null, i: 0, asked: 0, busy: false, enter: false, timer: 0 }; // got: { q, items, total, partial } | { q, error }
let box = null;
let input = null;

/** What is searched for ('' = the tree is on screen). */
export const searching = () => v.q;
function build() {
  input = h('input', {
    type: 'text',
    id: 'rpFind',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-controls': 'rpFound',
    'aria-expanded': 'false',
    autocomplete: 'off',
    autocapitalize: 'off',
    autocorrect: 'off',
    spellcheck: 'false',
    enterkeyhint: 'go',
    maxlength: '400',
    oninput: () => ask(input.value),
    onkeydown: keys,
  });
  const x = iconBtn('close', 'Clear the search', { class: 'rp-find-x hidden', title: 'Clear', onclick: () => (leaveSearch(), panel.render(), input.focus()) }, 13);
  box = h('label', { class: 'rp-find hidden', role: 'search' }, I('search', 15), input, x);
  $('rpSub').after(box);
}
/** Called with every render of the panel: the field is on screen or not; another project starts with an empty one. */
export function paintSearch(show, dir, name) {
  if (!box) build();
  // the field says which project it is; the whole path is in its tooltip (.rp-path: the panel's project, one at a time)
  if (input.placeholder !== `Find in ${name}`) (input.placeholder = `Find in ${name}`), input.setAttribute('aria-label', `Find a file or folder by name in ${name}`);
  box.title = dir || '';
  box.classList.toggle('rp-path', show);
  if (v.dir !== dir) (leaveSearch(), (v.dir = dir));
  if (!show && v.q) leaveSearch();
  box.classList.toggle('hidden', !show);
}
export function leaveSearch() {
  clearTimeout(v.timer);
  Object.assign(v, { q: '', got: null, i: 0, asked: v.asked + 1, busy: false, enter: false });
  if (input) (input.value = ''), sync();
  panel.rp.ver++;
}
function sync() {
  const on = v.got?.items?.[v.i];
  input.setAttribute('aria-expanded', String(!!v.got?.items?.length));
  if (on) input.setAttribute('aria-activedescendant', `rpFound${v.i}`);
  else input.removeAttribute('aria-activedescendant');
  box.querySelector('.rp-find-x').classList.toggle('hidden', !input.value);
}
const paint = () => (panel.rp.ver++, sync(), panel.render());

function ask(text) {
  const q = text.trim();
  if (!q) return sync(), v.q && (clearTimeout(v.timer), Object.assign(v, { q: '', got: null, i: 0, asked: v.asked + 1, busy: false, enter: false }), paint());
  sync();
  if (q === v.q) return;
  Object.assign(v, { q, busy: true, enter: false });
  clearTimeout(v.timer);
  const me = ++v.asked;
  v.timer = setTimeout(async () => {
    const { dir } = v;
    let r;
    try {
      r = offline() ? { ok: false, error: 'Offline – try again when the connection is back.' } : await window.ccs.searchFiles(dir, q);
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (me !== v.asked) return; // another letter, another project, or the search was left
    Object.assign(v, { busy: false, i: 0, got: r?.ok ? { q, items: r.items, total: r.total, partial: r.partial } : { q, error: r?.error || 'no answer' } });
    paint();
    if (v.enter && v.got.items?.length) open(v.got.items[0]);
    v.enter = false;
  }, WAIT);
  paint();
}
function open(it) {
  const { dir } = v;
  if (it.dir || ctx.isPhone()) input.blur(); // a phone: the keyboard goes away
  if (!it.dir) return panel.openFile(dir, it.path);
  panel.showFolder(dir, it.path);
}
function keys(e) {
  if (e.isComposing) return;
  const n = v.got?.items?.length || 0;
  if (e.key === 'Escape') {
    if (!input.value) return void (e.stopPropagation(), input.blur()); // Esc in the field never closes what is around it
    e.preventDefault();
    e.stopPropagation();
    leaveSearch();
    panel.render();
  } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && n) {
    e.preventDefault();
    v.i = (v.i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    paint();
    $(`rpFound${v.i}`)?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (v.busy) v.enter = true; // the list on screen is of the text before: the first of the new one opens
    else if (n) open(v.got.items[v.i]);
  }
}

function says(g) {
  const n = g.items.length;
  const many = g.total > n ? `The first ${n} of ${g.total.toLocaleString('en')} – type more to narrow it down.` : n ? `${n} found` : `Nothing is called “${g.q}”.`;
  return g.partial ? `${many} This project is very large: only a part of it was searched.` : many;
}
/** The panel's content while something is searched for. */
export function searchBody() {
  const g = v.got;
  if (!g) return h('div', { class: 'rp-found', role: 'status' }, 'Searching…');
  if (g.error) return h('div', { class: 'rp-found err-text', role: 'alert' }, mark('error', g.error));
  return [
    h('div', { class: 'rp-found', role: 'status' }, says(g)),
    h(
      'div',
      { class: 'ftree', id: 'rpFound', role: 'listbox', 'aria-label': 'Files and folders found' },
      g.items.map((it, i) =>
        h(
          'div',
          {
            class: `ft-row ff-row ${it.dir ? 'ft-dir' : 'ft-file'}${i === v.i ? ' on' : ''}`,
            id: `rpFound${i}`,
            role: 'option',
            'aria-selected': i === v.i ? 'true' : 'false',
            'data-path': it.path,
            title: it.path,
            'aria-label': it.path.includes('/') ? `${it.name}, in ${it.path.slice(0, it.path.lastIndexOf('/'))}` : it.name,
            onmousedown: (e) => e.preventDefault(), // the field keeps the focus: ↑ ↓ go on from here
            onclick: () => ((v.i = i), paint(), open(it)),
          },
          fileSign(it.name, it.dir),
          nameNode(it.name, 'ft-name', markRanges(it.name, g.q)),
          inFolder(it.path.slice(0, Math.max(0, it.path.lastIndexOf('/')))),
        ),
      ),
    ),
  ];
}
