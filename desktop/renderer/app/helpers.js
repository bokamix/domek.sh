// Low-level renderer helpers: DOM builders, formatting, keyed patching, calm lists, motion, toasts, and safe actions.
import { ctx } from './ctx.js';
import { listMoves, rowsDiffer } from './motion.js';

export const OUT = {
  done: { icon: 'check', label: 'done', cls: 'ok' },
  // done, but the verifier has a remark – warning everywhere (never a green check)
  warning: { icon: 'warning', label: 'done – check this', cls: 'warn' },
  error: { icon: 'error', label: 'error', cls: 'err' },
  running: { icon: 'running', label: 'running', cls: 'run' },
  checking: { icon: 'loader', label: 'checking', cls: 'check' },
  // a run asked for input (request_input) and waits for your answer in the Inbox – not an error
  waiting: { icon: 'pause', label: 'waiting for you', cls: 'wait' },
  missed: { icon: 'skip', label: 'missed', cls: 'muted' },
  // stopped by you – grey, never a red dot, never counted as failed
  stopped: { icon: 'skip', label: 'stopped', cls: 'muted' },
};
export const TRIGGER = { schedule: 'scheduled', manual: 'manual', 'catch-up': 'catch-up', custom: 'session' };
export const SWATCH = ['#D97757', '#5B8DEF', '#3FB98A', '#C678DD', '#E5B454', '#4FB8C9', '#E06C9F', '#8FA2FF', '#7BC86C', '#F08A5D'];

// ---------- helpers ----------
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'bg') el.style.background = v; // CSSOM, allowed by the CSP (style attributes are not)
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}
export const $ = (id) => document.getElementById(id);

/**
 * 211: "ctx 22%" with a thin bar – how full a conversation's context window is. c: the server's
 * { used, window, pct, model, assumed } (src/core/context-window.js contextView) | null → hidden (no number, no guess).
 * < 60 % plain, 60–85 % warning, > 85 % red; the phone shows the percentage only (CSS).
 */
export function paintCtx(el, c) {
  if (!el) return;
  const on = !!(c && c.window > 0 && c.used > 0);
  el.classList.toggle('hidden', !on);
  if (!on) return;
  const pct = Math.max(0, Math.min(100, Math.round(Number(c.pct) || 0)));
  const sig = `${c.used}|${c.window}|${pct}|${c.model}|${c.assumed}|${c.learned}`;
  if (el.zbCtx === sig) return;
  el.zbCtx = sig;
  el.classList.toggle('ctx-warn', pct >= 60 && pct <= 85);
  el.classList.toggle('ctx-hot', pct > 85);
  const n = (x) => Number(x).toLocaleString('en-US');
  el.title = `Context: ${n(c.used)} / ${n(c.window)} tokens (${pct}%)${c.assumed ? ' – window assumed (200k)' : c.learned ? ' – window as Claude reported it for this model' : ''}${c.model ? `\nModel: ${c.model}` : ''}`;
  el.setAttribute('aria-label', `Context ${pct}% full`);
  const fill = h('span', { class: 'ctx-fill' });
  fill.style.width = `${pct}%`; // CSSOM (the CSP forbids style attributes)
  el.replaceChildren(h('span', { class: 'ctx-lbl' }, 'ctx'), h('span', { class: 'ctx-pct' }, `${pct}%`), h('span', { class: 'ctx-bar', 'aria-hidden': 'true' }, fill));
}
/** 211: a new indicator node (the Assistant panel's head is rebuilt). */
export const ctxNode = (c) => {
  const el = h('span', { class: 'ctx-meter hidden', role: 'img' });
  paintCtx(el, c);
  return el;
};
/** A line in the scroll log of Settings → Diagnostics (viewport.js) – numbers and labels only. */
export const noteScroll = (what, info) => window.zbViewport?.noteScroll?.(what, info);
/** A thin line icon (icons.js) – a fresh <svg> every call. */
export const I = (name, opts) => window.icon(name, opts);
/** The one loading pattern – shimmering placeholder lines (as in sessions), not a bare "Loading…". */
export const skel = (n = 3, cls = '') =>
  h(
    'div',
    { class: `skel-lines${cls ? ` ${cls}` : ''}`, role: 'status', 'aria-label': 'Loading' },
    Array.from({ length: n }, (_, i) => h('div', { class: `sk${i === n - 1 ? ' short' : ''}` })),
  );
/** 253: something selected that could not be read – why, and once more (offline: it comes by itself). */
export const loadError = (err) =>
  h(
    'div',
    { class: `banner ${err.offline ? 'info' : 'err'} load-err`, role: 'alert' },
    mark(err.offline ? 'info' : 'error', err.offline ? err.text : `Could not load this – ${err.text}`),
    err.offline ? null : h('div', {}, h('button', { type: 'button', class: 'btn small pv-retry', onclick: () => ctx.refresh() }, 'Try again')),
  );
export const fill = (el, ...kids) => {
  // a list row with the focus that a re-render replaces – the focus goes to the new row with the same key
  const a = document.activeElement;
  const key = a && a !== el && el.contains(a) ? a.getAttribute('data-row') : null;
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
  if (key != null && !a.isConnected) el.querySelector(`[data-row="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
};
/**
 * fill() for the project's Overview – it re-renders every 2 s while something runs. A row with the same key
 * (data-row / data-keep) and the same build signature (el.zbSig: its data + HTML at build time, withSig) stays the
 * very node on the page: its glow does not restart, the node under a finger stays attached (iOS keeps scrolling it),
 * the list does not flicker. A container marked data-patch="name" on both sides is patched inside the same way;
 * anything else is replaced where it stands. Kept nodes are not taken out and put back where avoidable – that would
 * restart their CSS animations.
 */
export function patchKids(parent, kids) {
  const nodes = kids
    .flat(Infinity)
    .filter((k) => k != null && k !== false)
    .map((k) => (k instanceof Node ? k : document.createTextNode(String(k))));
  // 252: rows that came, went or changed places move there; a refresh with the same rows plays nothing
  if (rowsDiffer(parent, nodes)) listMoves(parent, () => patchIn(parent, nodes));
  else patchIn(parent, nodes);
}
function patchIn(parent, nodes) {
  const a = document.activeElement;
  const focusKey = a && a !== parent && parent.contains(a) ? a.getAttribute('data-row') : null;
  const keyOf = (el) => (el.zbSig && (el.dataset.row || el.dataset.keep)) || null;
  // the old children a new one may take over: rows by key (with a signature), containers by their mark
  const byKey = new Map();
  const byMark = new Map();
  for (const c of parent.children) {
    if (keyOf(c)) byKey.set(keyOf(c), c);
    else if (c.dataset.patch) byMark.set(`${c.tagName}:${c.dataset.patch}`, c);
  }
  const takes = (n) => {
    if (n.nodeType !== 1) return null;
    const old = keyOf(n) ? byKey.get(keyOf(n)) : null;
    if (old) return old.zbSig === n.zbSig ? old : null;
    return n.dataset.patch ? byMark.get(`${n.tagName}:${n.dataset.patch}`) || null : null;
  };
  // reserved: an old node some new one takes – the rest may be dropped / replaced right where they are
  const reserved = new Set(nodes.map(takes).filter(Boolean));
  let ref = parent.firstChild;
  for (const n of nodes) {
    let old = takes(n);
    if (old && !reserved.has(old)) old = null; // already taken (the same key twice)
    if (!old) {
      if (ref && !reserved.has(ref)) {
        const next = ref.nextSibling;
        ref.replaceWith(n);
        ref = next;
      } else parent.insertBefore(n, ref);
      continue;
    }
    reserved.delete(old);
    // the old nodes in between that nothing takes go now – the kept one then needs no move
    while (ref && ref !== old && !reserved.has(ref)) {
      const next = ref.nextSibling;
      ref.remove();
      ref = next;
    }
    if (old === ref) ref = ref.nextSibling;
    else parent.insertBefore(old, ref);
    if (!keyOf(n)) {
      // a marked container: its attributes from the new one, its children patched
      for (const { name } of [...old.attributes]) if (!n.hasAttribute(name)) old.removeAttribute(name);
      for (const { name, value } of n.attributes) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
      patchIn(old, [...n.childNodes]);
    }
  }
  while (ref) {
    const next = ref.nextSibling;
    ref.remove();
    ref = next;
  }
  if (focusKey != null && !a.isConnected) parent.querySelector(`[data-row="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
}
/** What a kept node (patchKids) must not differ in – the data its handlers close over, and its HTML. */
export const withSig = (el, ...data) => ((el.zbSig = JSON.stringify(data) + el.outerHTML), el);
/** A whole part (a card, a header) kept by patchKids under `key` while it and `data` do not change; null stays null. */
export const keep = (el, key, ...data) => {
  if (!el) return el;
  el.dataset.keep = key;
  return withSig(el, ...data);
};

// ---------- calm lists – a scrolled view (or a finger on the screen) keeps its rows where they are ----------
// Each list (the Overview's Sessions and All activity, All projects' tiles and Recent activity, the left column's
// Active / Needs you / projects / sessions under a project) asks calmRows for its rows. While its scroller is not at the
// top or a finger is down, the rows on screen keep their order and slots (zbCalm.freezeOrder): a row's state changes
// in place, a new one waits behind a "N new ↑" pill, one that ended stays (dimmed) until the list is released – by
// the pill, by scrolling back to the top, or by an action of the user on the list (its listCtx changes).
// 258: with { dropGone } (the sessions under a project) an ended row leaves the scrolled list too – a left column can
// stay scrolled for hours and the row looked like a session that cannot be closed. Only a finger on the screen holds it.
const touchHeld = { n: 0, at: 0 };
export const fingerOn = () => touchHeld.n > 0 && performance.now() - touchHeld.at < 8000; // capped like gestureHeld
export const calmLists = new Map(); // list id -> { scroller, ctx, base, tags, pending, moved, held }
const calmFree = new Set(); // a scroller being released right now (its pill tapped)
export function calmRows(id, scroller, listCtx, items, keyOf, tagOf = null, { dropGone = false } = {}) {
  const prev = calmLists.get(id);
  const frozen =
    !!scroller &&
    !!prev &&
    prev.ctx === listCtx &&
    prev.scroller === scroller &&
    !calmFree.has(scroller) &&
    (scroller.scrollTop > 4 || fingerOn() || !!ctx.gestureHeld?.());
  const r = window.zbCalm.freezeOrder(frozen ? prev.base : null, items, keyOf, frozen, { dropGone: dropGone && !fingerOn() });
  const tags = frozen ? prev.tags : new Map(r.rows.map((x) => [x.key, tagOf ? tagOf(x.item) : null]));
  for (const x of r.rows) x.tag = tags.has(x.key) ? tags.get(x.key) : tagOf ? tagOf(x.item) : null;
  calmLists.set(id, { scroller, ctx: listCtx, base: r.base, tags, pending: r.pending, moved: r.moved, held: dropGone && r.rows.some((x) => x.gone) });
  return r.rows;
}
/** A row kept only because its list is frozen (its session ended / left the list): dimmed, and signed apart. */
export const calmGone = (el, gone) => (gone && el ? (el.classList.add('row-gone'), (el.zbSig = `${el.zbSig || ''}|gone`), el) : el);
const calmPills = new Map(); // scroller -> its pill (fixed, over the scroller's top – no height in the list)
export function calmPill(scroller) {
  if (!scroller) return;
  let n = 0;
  for (const f of calmLists.values()) if (f.scroller === scroller) n += f.pending;
  const r = scroller.getBoundingClientRect();
  const shown = n > 0 && !scroller.classList.contains('hidden') && r.width > 0 && r.right > 4 && r.left < window.innerWidth - 4;
  let pillEl = calmPills.get(scroller);
  if (!pillEl) {
    if (!shown) return;
    pillEl = h('button', {
      type: 'button',
      class: `calm-pill${scroller.id === 'sidebar' ? ' calm-side' : ''}`,
      'aria-live': 'polite',
      onclick: () => calmTop(scroller),
    });
    document.body.append(pillEl);
    calmPills.set(scroller, pillEl);
  }
  pillEl.classList.toggle('hidden', !shown);
  if (!shown) return;
  const txt = `${n} new ↑`;
  if (pillEl.textContent !== txt) pillEl.textContent = txt;
  pillEl.title = `${n} new item${n === 1 ? '' : 's'} – tap to show them at the top`;
  // under the view's sticky head (All projects, a project's header), not over its buttons
  const head = scroller.querySelector(':scope > .d-head, :scope > .proj-head');
  const below = head && getComputedStyle(head).position === 'sticky' ? head.getBoundingClientRect().bottom : r.top;
  pillEl.style.top = `${Math.round(Math.max(below, r.top, 0) + 8)}px`;
  pillEl.style.left = `${Math.round(Math.max(r.left, 0) + Math.min(r.width, window.innerWidth) / 2)}px`;
}
/** Draw a scroller's lists again (their sig checks skipped) – after a release. */
export function calmRerender(scroller) {
  if (scroller === $('main')) ctx.state?.proj && ctx.state?.snap && ctx.renderMain?.();
  else if (scroller === $('allp')) ctx.renderAll?.(true);
  else if (scroller === $('sidebar')) {
    if (ctx.renderLive) {
      ctx.renderLive.sig = null;
      ctx.renderLive();
    }
    ctx.renderSidebar?.();
  }
  calmPill(scroller);
}
/** The pill: the new rows go in, the list goes to its top. */
export function calmTop(scroller) {
  noteScroll('calm-pill', { from: Math.round(scroller.scrollTop) });
  scroller.scrollTop = 0;
  calmFree.add(scroller);
  try {
    calmRerender(scroller);
  } finally {
    calmFree.delete(scroller);
  }
}
/** A scroller back at its top with no finger on it: a frozen list there catches up (an ended row a finger held: anywhere). */
let calmT = 0;
export function calmCatchUp(only) {
  clearTimeout(calmT);
  calmT = setTimeout(() => {
    if (fingerOn()) return;
    const todo = new Set();
    for (const f of calmLists.values())
      if (f.moved && f.scroller?.isConnected && (f.held || f.scroller.scrollTop <= 4) && (!only || f.scroller === only)) todo.add(f.scroller);
    for (const s of todo) calmRerender(s);
  }, 120);
}
document.addEventListener('touchstart', (e) => ((touchHeld.n = e.touches.length), (touchHeld.at = performance.now())), {
  capture: true,
  passive: true,
});
for (const ev of ['touchend', 'touchcancel'])
  document.addEventListener(
    ev,
    (e) => {
      touchHeld.n = e.touches.length;
      if (!touchHeld.n) calmCatchUp();
    },
    { capture: true, passive: true },
  );
document.addEventListener(
  'scroll',
  (e) => e.target instanceof Element && e.target.scrollTop <= 4 && calmLists.size && calmCatchUp(e.target),
  { capture: true, passive: true },
);
window.addEventListener('resize', () => calmPills.forEach((_, s) => calmPill(s)));

/** The one mark of a session's state – a dot (the same colour everywhere) and, unless dotOnly, its word. */
export function stateMark(raw, { unread = false, dotOnly = false, title = null } = {}) {
  const s = window.zbCalm.sessState(raw, { unread });
  if (!s) return null;
  const tip =
    title ||
    (s.unread
      ? 'done – a new reply you have not seen'
      : s.key === 'sleeping'
        ? 'sleeping – it resumes when you open it or send a message'
        : s.label);
  if (dotOnly) return h('i', { class: `ss-dot ${s.cls}`, title: tip, 'aria-label': s.unread ? 'done, unread' : s.label });
  return h('span', { class: `ss ${s.cls}`, title: tip }, h('i', { class: `ss-dot ${s.cls}`, 'aria-hidden': 'true' }), h('span', { class: 'ss-txt' }, s.label));
}
/**
 * A clickable row (a div) for the keyboard – a button in the Tab order; Enter / Space click it, arrow keys / Home / End
 * move to the other rows of its list (rowKeys). key: finds the row again after a re-render (fill keeps the focus).
 */
export const kbRow = (key) => ({ role: 'button', tabindex: '0', 'data-row': String(key) });
/** A status mark in UI text – an icon instead of a glyph: mark('check', 'saved'), mark('error', msg). */
export const mark = (name, ...text) => h('span', { class: `mk mk-${name}` }, I(name, 13), ...text);
// where a history row comes from (appdata.js runSource): tasks' runs vs sessions
const SOURCE = {
  schedule: ['clock', 'scheduled'],
  manual: ['play', 'manual'],
  webhook: ['webhook', 'webhook'],
  chat: ['chat', 'session · chat'],
  'chat-external': ['chat', 'session · chat (continued)'],
  terminal: ['terminal', 'session · terminal'],
  shell: ['terminal', 'session · shell'],
  external: ['external', 'session · external'],
};
export function srcTag(r) {
  const [icon, label] = SOURCE[r.source] || (r.kind === 'run' ? SOURCE.schedule : SOURCE.terminal);
  const text =
    r.trigger === 'catch-up'
      ? 'catch-up'
      : r.origin?.by === 'mcp'
        ? `agent${r.origin.client ? ` · ${r.origin.client}` : ''}`
        : r.headless
          ? 'run from elsewhere'
          : r.helper
            ? 'session · with Claude'
            : label;
  const title = r.headless
    ? `claude -p started outside domek.sh (a script, cron, another scheduler)${r.dupOf ? ` – same prompt as the automation “${r.dupOf.name}”` : ''}`
    : r.source === 'external'
      ? `started outside domek.sh${r.hermesSource ? ` (Hermes: ${r.hermesSource})` : ''} – open to read and continue it`
      : r.kind === 'run'
        ? 'a run of an automation'
        : 'a session started in domek.sh';
  return h('span', { class: `src-tag src-${r.source || 'run'}`, title }, I(icon, 13), text);
}
export const isSessionRow = (r) => r.kind === 'session' || r.kind === 'external';
export const HIST_FILTERS = [
  ['all', 'All'],
  ['scheduled', 'Scheduled'],
  ['sessions', 'Sessions'],
];
export function histFilter() {
  let v = ctx.state?.histFilter;
  if (!v) {
    try {
      v = localStorage.getItem('ccs.histFilter');
    } catch {}
  }
  return HIST_FILTERS.some(([k]) => k === v) ? v : 'all';
}
export function setHistFilter(k) {
  if (ctx.state) ctx.state.histFilter = k;
  try {
    localStorage.setItem('ccs.histFilter', k);
  } catch {}
  if (ctx.state) ctx.state.sig = null;
  ctx.render?.();
}
export function outInfo(r) {
  if (r.kind === 'external') return r.active ? { icon: 'dot', label: 'active', cls: 'run' } : { icon: 'chat', label: 'session', cls: 'sess' };
  const o = OUT[r.outcome] || OUT.error;
  if (r.outcome === 'error' && r.status === 'interrupted') return { ...o, label: 'interrupted' };
  if (r.outcome === 'missed' && r.status === 'skipped') return { ...o, label: 'skipped' };
  if (r.outcome === 'missed' && r.status === 'blocked_config') return { ...o, label: 'not started' };
  if (r.outcome === 'missed' && r.status === 'waiting_limit') return { ...o, label: 'plan limit' };
  if (r.kind === 'session' && r.outcome === 'done') return { icon: 'terminal', label: 'session', cls: 'sess' };
  if (r.kind === 'session' && r.status === 'running' && r.detached) return { icon: 'warning', label: 'no terminal', cls: 'warn' };
  return o;
}
export const pill = (r) => {
  const o = outInfo(r);
  return h('span', { class: `pill ${o.cls}` }, o.label);
};
export function swatch(name) {
  let x = 0;
  for (const c of name) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return SWATCH[x % SWATCH.length];
}
export function dur(ms) {
  if (ms == null || ms < 0) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
export const runDur = (r) => (r.startedAt ? dur((r.finishedAt ? new Date(r.finishedAt) : new Date()) - new Date(r.startedAt)) : '');
export const cost = (c, n = 3) => (c != null ? `$${Number(c).toFixed(n)}` : '');
export const tilde = (p) => String(p || '').replace(/^\/Users\/[^/]+/, '~');

// ---------- motion helpers (the tokens live in style.css :root) ----------
export const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
/** A --dur-* token of style.css in ms (0 with reduced motion: nothing moves). */
export function motionMs(token) {
  if (reduceMotion()) return 0;
  const v = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  const n = parseFloat(v);
  return Number.isFinite(n) ? (v.endsWith('ms') ? n : n * 1000) : 0;
}
/**
 * Runs fn once the finite CSS animations of el (and inside it) are over – an exit (.leaving) plays to its end before
 * the element goes. No animation (reduced motion) → at once. Waits on the animations themselves, not a timer of the
 * token's length, so a slowed-down page (devtools) still sees the whole exit; a 5 s fuse covers anything stuck.
 */
export function afterAnims(el, fn) {
  let done = false;
  const go = () => !done && ((done = true), fn());
  const list = (el.getAnimations?.({ subtree: true }) || []).filter(
    (a) => a.effect?.getComputedTiming?.().endTime !== Infinity && a.playState !== 'finished',
  );
  if (!list.length) return go();
  Promise.allSettled(list.map((a) => a.finished)).then(go);
  setTimeout(go, 5000);
}

// ---------- toasts (a stack of up to 3, newest on top) ----------
const TOAST_MAX = 3;
let toastPaused = false;
/** Starts (or resumes) a toast's countdown with what is left of it. */
function toastRun(t) {
  clearTimeout(t._timer);
  if (toastPaused || t.classList.contains('leaving')) return;
  t._start = Date.now();
  t._timer = setTimeout(() => toastLeave(t), Math.max(t._left, 0));
}
/** A toast goes: fades out (--dur-fast), then the ones above it slide down into its place (--dur-base). */
export function toastLeave(t) {
  if (!t || t.classList.contains('leaving')) return;
  clearTimeout(t._timer);
  t.classList.add('leaving');
  t.inert = true;
  afterAnims(t, () => {
    const box = t.parentNode;
    if (!box) return;
    const rest = [...box.children].filter((x) => x !== t);
    const before = rest.map((x) => x.getBoundingClientRect().top);
    t.remove();
    toastSync();
    const ms = motionMs('--dur-base');
    if (!ms) return;
    rest.forEach((x, i) => {
      const dy = before[i] - x.getBoundingClientRect().top;
      if (dy) x.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: ms, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
    });
  });
}
/** The hold worked out again from the page (a clicked × / Undo leaves with its toast – no pointerleave / focusout). */
let toastPointer = false; // a mouse / finger is on the stack (pointerenter … pointerleave; a finger only while down)
function toastSync() {
  const box = $('toast');
  if (!box) return;
  // :hover of a toast itself, not of the box: a removed toast leaves its hover on the box until the mouse moves
  toastHold((toastPointer && !!box.querySelector('.toast:not(.leaving):hover')) || box.contains(document.activeElement));
}
/** Hover, a finger or the keyboard on a toast holds the whole stack: nothing leaves or moves under the pointer. */
function toastHold(on) {
  if (toastPaused === on) return;
  toastPaused = on;
  const box = $('toast');
  if (!box) return;
  for (const t of box.children) {
    if (on) {
      clearTimeout(t._timer);
      t._left -= Date.now() - (t._start || Date.now());
    } else {
      t._left = Math.max(t._left, 1500); // a moment to read it after the pointer leaves
      toastRun(t);
    }
  }
}
{
  const box = document.getElementById('toast');
  if (box) {
    box.addEventListener('pointerenter', () => ((toastPointer = true), toastHold(true)));
    box.addEventListener('pointerleave', () => ((toastPointer = false), toastSync()));
    box.addEventListener('focusin', () => toastHold(true));
    box.addEventListener('focusout', () => setTimeout(toastSync));
  }
}
/**
 * opts: action { label, run } – a button in the toast ("Undo", "Open", "Reopen"); ms – how long it stays
 * (default 4 s, 6 s with an action, 8 s for an error). Error texts go through humanError (no "Failed to fetch", no
 * binary paths). Toasts stack (up to 3, the newest on top, the oldest goes first); the same text again only
 * restarts its toast; each has × to dismiss it; hover / touch / focus pauses them all.
 */
export function toast(text, kind = 'info', opts = {}) {
  const box = $('toast');
  if (kind === 'err') text = humanError(text);
  // a leading glyph becomes an icon; otherwise the icon follows the kind
  const m = /^([✓✗⚠▶■↻⧉↑])\s*/u.exec(String(text));
  const ic =
    { '✓': 'check', '✗': 'error', '⚠': 'warning', '▶': 'play', '■': 'stop', '↻': 'refresh', '⧉': 'copy', '↑': 'arrow-up' }[m?.[1]] ||
    { err: 'error', ok: 'check', warn: 'warning', run: 'play' }[kind] ||
    'info';
  const words = m ? String(text).slice(m[0].length) : String(text);
  const a = opts.action;
  const ms = opts.ms || (a ? 6000 : kind === 'err' ? 8000 : 4000);
  // read out – errors at once (assertive), the rest politely; emptied first so the same text is read again
  const say = $(kind === 'err' ? 'toastAlert' : 'toastSay');
  if (say) {
    say.textContent = '';
    setTimeout(() => (say.textContent = words), 50);
  }
  const key = `${kind}\n${text}`;
  const live = [...box.children].filter((x) => !x.classList.contains('leaving'));
  const same = !a && live.find((x) => x._key === key && !x._act);
  if (same) {
    same._left = ms;
    return toastRun(same);
  }
  const t = h('div', { class: `toast ${kind}${a ? ' has-act' : ''}` });
  const btn = a ? h('button', { type: 'button', class: 'toast-act', onclick: () => (toastLeave(t), a.run()) }, a.label) : null;
  const x = h('button', { type: 'button', class: 'toast-x', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: () => toastLeave(t) }, I('close', 14));
  fill(t, I(ic), h('span', { class: 'toast-text' }, words), btn, x);
  t._key = key;
  t._act = !!a;
  t._left = ms;
  box.prepend(t);
  // the oldest go first once there are more than TOAST_MAX
  for (const old of live.slice(TOAST_MAX - 1)) toastLeave(old);
  toastRun(t);
}

// ---------- safe actions – one click = one action, a visible "in progress", offline, plain errors ----------
export const OFFLINE_TEXT = 'No connection to the server – this works again once it is back';
/** The page runs in a browser – not the desktop app, also while that one works on another computer (260: state.web is then that computer's). */
export const inBrowser = () => !!ctx.state?.web && !window.zbMachine?.app;
/** The page lost its server (domek serve, onConn): server actions wait – they would only fail. */
export const offline = () => !!(ctx.state?.web && ctx.state?.connLost);
/** A raw error (browser, Node, a CLI, an agent's code) in plain words + what to do; anything already human stays as it is (plain-errors.js). */
export function humanError(text) {
  return window.zbErr ? window.zbErr.plain(text) : String(text ?? '');
}
/** Only the sentence of a raw error – for a short line (a row, a tooltip). */
export const errShort = (text) => (text && window.zbErr ? window.zbErr.short(text) : text);
/**
 * An error for a box – the sentence and what to do, the raw text folded under "Details" when the sentence
 * replaced it (the code stays one click away, never the first thing to read).
 */
export function errBlock(raw, cls = '') {
  const e = window.zbErr ? window.zbErr.explain(raw) : { text: String(raw ?? ''), fix: '', details: null };
  return h(
    'div',
    { class: `err-plain ${cls}`.trim() },
    h('div', { class: 'err-say' }, e.text, e.fix ? h('span', { class: 'err-fix' }, ` – ${e.fix}`) : null),
    e.details ? h('details', { class: 'err-details' }, h('summary', {}, 'Details'), h('pre', { class: 'answer err' }, e.details)) : null,
  );
}
/** Actions in progress: key → true. A key is "<what>:<which>" (e.g. run:<dir>:<task id>). */
export const acting = new Map();
/**
 * Runs a server action once: a second call with the same key while the first goes on is ignored (double click, the
 * key shortcut). Every button with data-act=<key> shows "in progress" (disabled, aria-busy, a small spinner in place of
 * its icon – the width stays) until the answer plus `hold` ms (a fast answer must not re-enable it between two clicks).
 */
export async function act(key, fn, { hold = 600 } = {}) {
  if (acting.has(key)) return null;
  if (offline()) return void toast(OFFLINE_TEXT, 'warn');
  acting.set(key, true);
  applyBusy();
  try {
    return await fn();
  } catch (e) {
    toast(`✗ ${e.message}`, 'err');
    return { ok: false, error: e.message };
  } finally {
    setTimeout(() => {
      acting.delete(key);
      applyBusy();
    }, hold);
  }
}
/**
 * 235 e2 (Doherty): a button whose action waits on the server says so at once – disabled, aria-busy, its label
 * replaced ("Pairing…") – and comes back as it was when `fn` ends (unless a re-render replaced it meanwhile).
 */
export async function busyBtn(btn, label, fn) {
  if (!btn || btn.disabled) return null;
  const kids = [...btn.childNodes];
  btn.disabled = true;
  btn.setAttribute('aria-busy', 'true');
  btn.textContent = label;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    btn.replaceChildren(...kids);
  }
}
/** Puts the "in progress" look on the buttons of running actions (and takes it off the others) – also after a re-render. */
export function applyBusy() {
  for (const el of document.querySelectorAll('[data-act]')) {
    const busy = acting.has(el.dataset.act);
    if (busy === el.classList.contains('is-busy')) continue;
    el.classList.toggle('is-busy', busy);
    if (busy) {
      el.dataset.wasDisabled = el.disabled ? '1' : '';
      el.disabled = true;
      el.setAttribute('aria-busy', 'true');
      const ico = el.querySelector(':scope > svg');
      if (ico) {
        const sp = h('span', { class: 'btn-spin', 'aria-hidden': 'true' });
        sp.style.width = sp.style.height = `${ico.getAttribute('width') || 14}px`;
        ico.replaceWith(sp);
        el._ico = ico;
      } else el.classList.add('spin-over');
    } else {
      el.disabled = el.dataset.wasDisabled === '1';
      el.removeAttribute('aria-busy');
      el.classList.remove('spin-over');
      const sp = el.querySelector(':scope > .btn-spin');
      if (sp && el._ico) sp.replaceWith(el._ico);
      el._ico = null;
    }
  }
}
// a server call without its own catch (dialogs, menus) while the server is gone: one plain sentence instead of nothing
window.addEventListener('unhandledrejection', (e) => {
  if (!e.reason?.offline) return;
  e.preventDefault();
  toast(OFFLINE_TEXT, 'warn');
});
// a refresh re-creates the buttons: the new ones get the look again (only while something is in progress)
new MutationObserver(() => acting.size && applyBusy()).observe(document.documentElement, { childList: true, subtree: true });

export const IS_MAC = /Mac|iPhone|iPad/.test(navigator?.platform || '');
export const lsGet = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
export const lsSet = (k, v) => {
  try {
    localStorage.setItem(k, v);
  } catch {}
};
