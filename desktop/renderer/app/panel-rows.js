// 262: the small parts the rows of the right panel share (Files, the search in it, Changes).
import { h, I } from './helpers.js';
import { fileBadge, markedPieces, splitName } from './panel-model.js';

/** A name that keeps its end when there is no room for all of it (20-right-panel.css); ranges: what the search found in it. */
export function nameNode(name, cls, ranges = []) {
  const [a, b] = splitName(name);
  const text = (part, from) => (ranges.length ? markedPieces(part, from, ranges).map(([t, hit]) => (hit ? h('mark', {}, t) : t)) : part);
  if (!b) return h('span', { class: cls }, text(a, 0));
  return h('span', { class: `${cls} nm` }, h('span', { class: 'nm-a' }, text(a, 0)), h('span', { class: 'nm-b' }, text(b, a.length)));
}
/** What stands before a name: a file's type ("TS", "{}", a picture …), for a folder found by the search a folder. */
export function fileSign(name, isDir = false) {
  if (isDir) return h('span', { class: 'fty fty-dir', 'aria-hidden': 'true' }, I('folder', 15));
  const { text, kind } = fileBadge(name);
  return h('span', { class: `fty fty-${kind}`, 'aria-hidden': 'true' }, text || I(kind === 'img' ? 'image' : 'file', 14));
}
/** The folder beside a name: cut on its left – its end is what tells two rows apart (\u200e keeps "/" and "." in place). */
export const inFolder = (text) => (text ? h('span', { class: 'in-dir' }, `\u200e${text}\u200e`) : null);
/** A small button that is only a picture; its name is a tooltip and what a screen reader says. */
export const iconBtn = (icon, label, props = {}, size = 16) => h('button', { type: 'button', title: label, 'aria-label': label, ...props, class: `rp-ib ${props.class || ''}`.trim() }, I(icon, size));

// ---------- the space CSS leaves after "…" ----------
// An ellipsis cuts at a whole letter, so up to one letter of room stays between it and the end of the name. For the rows on
// screen (only those, however long the list is) the text that fits is measured on a canvas and its box made just as wide.
// Without it everything is still right, only looser.
const pen = document.createElement('canvas').getContext('2d');
const SLACK = 1; // px: the canvas and the page differ by less, so the letter counted on always fits
/** The width the beginning of a name (.nm-a) really needs, or null: all of it is there. */
function widthOf(a) {
  const room = a.getBoundingClientRect().width;
  if (!room || a.scrollWidth <= Math.ceil(room)) return null;
  const cs = getComputedStyle(a);
  pen.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  pen.letterSpacing = cs.letterSpacing === 'normal' ? '0px' : cs.letterSpacing;
  const text = a.textContent;
  const wide = (k) => pen.measureText(`${text.slice(0, k)}…`).width + SLACK;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const k = (lo + hi + 1) >> 1;
    if (wide(k) <= room) lo = k;
    else hi = k - 1;
  }
  return lo ? wide(lo) : null;
}
/** Called after a render, a scroll, a new width, and when ⋯ comes or goes in a row. */
export function tighten(panel) {
  const body = panel.querySelector('.rp-body');
  const box = body.getBoundingClientRect();
  const all = body.querySelectorAll('.nm');
  // the names lie one under another: the first one on screen is found by halves
  let lo = 0;
  let hi = all.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (all[m].getBoundingClientRect().bottom < box.top) lo = m + 1;
    else hi = m;
  }
  const seen = [...panel.querySelectorAll('.rp-sub .nm, .rp-up .nm')];
  for (let i = lo; i < all.length && all[i].getBoundingClientRect().top < box.bottom; i++) seen.push(all[i]);
  const heads = seen.map((el) => el.firstChild);
  for (const a of heads) if (a.style.maxWidth) a.style.maxWidth = '';
  const widths = heads.map(widthOf); // all read, then all written: one layout
  heads.forEach((a, i) => widths[i] && (a.style.maxWidth = `${widths[i].toFixed(2)}px`));
}
export function tightenOn(panel, body) {
  let asked = 0;
  const soon = () => (asked ||= requestAnimationFrame(() => ((asked = 0), tighten(panel))));
  body.addEventListener('scroll', soon, { passive: true });
  for (const type of ['pointerover', 'pointerout', 'focusin', 'focusout']) body.addEventListener(type, soon);
  new ResizeObserver(() => tighten(panel)).observe(body);
}
