// domek.sh desktop – renderer (plain DOM, no framework). All data comes from window.ccs (preload bridge).
'use strict';

const OUT = {
  done: { icon: 'check', label: 'done', cls: 'ok' },
  // 180: done, but the verifier has a remark – ⚠ everywhere (never a green ✓)
  warning: { icon: 'warning', label: 'done – check this', cls: 'warn' },
  error: { icon: 'error', label: 'error', cls: 'err' },
  running: { icon: 'running', label: 'running', cls: 'run' },
  checking: { icon: 'loader', label: 'checking', cls: 'check' },
  // a run asked for input (request_input, 028) and waits for your answer in the Inbox – not an error
  waiting: { icon: 'pause', label: 'waiting for you', cls: 'wait' },
  missed: { icon: 'skip', label: 'missed', cls: 'muted' },
  // 069 H: stopped by you – grey, never a red dot, never counted as failed
  stopped: { icon: 'skip', label: 'stopped', cls: 'muted' },
};
const TRIGGER = { schedule: 'scheduled', manual: 'manual', 'catch-up': 'catch-up', custom: 'session' };
const SWATCH = ['#D97757', '#5B8DEF', '#3FB98A', '#C678DD', '#E5B454', '#4FB8C9', '#E06C9F', '#8FA2FF', '#7BC86C', '#F08A5D'];

const state = { snap: null, dir: null, proj: null, task: null, runId: null, run: null, busy: false, screenshot: false };
const ux = window.zbUx || {};
const draftStore = ux.createDraftStore ? ux.createDraftStore() : { get: () => '', set: () => {}, del: () => {} };
const closedStack = ux.createClosedStack ? ux.createClosedStack() : { push: () => {}, pop: () => null, size: () => 0 };
const promptHist = ux.createPromptHistory ? ux.createPromptHistory() : { push: () => {}, prev: () => null, next: () => null, reset: () => {} };
// 146 e2: messages not sent from Messages (per live session) and the chats' queued follow-ups survive a reload
const noStore = { get: () => [], set: () => {}, scopes: () => [] };
const outStore = window.zbMsgOut?.store ? window.zbMsgOut.store(window.localStorage, 'zb.outbox.v1') : noStore;
const chatQStore = window.zbMsgOut?.store ? window.zbMsgOut.store(window.localStorage, 'zb.chatq.v1') : noStore;
const unreadTabs = new Set();
const prevLiveStates = new Map(); // tab key -> live state (for unread tab dot when background session finishes)
const deferredRender = new Set(); // logs whose DOM rebuild was deferred because user is selecting text
let projFilterText = '';
let projCollapsed = false;
function hasSelectionIn(el) {
  if (!el) return false;
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
  const r = sel.getRangeAt(0);
  return el.contains(r.startContainer) || el.contains(r.endContainer);
}
document.addEventListener('selectionchange', () => {
  if (!deferredRender.size) return;
  const sel = window.getSelection?.();
  if (sel && !sel.isCollapsed) return;
  const run = [...deferredRender];
  deferredRender.clear();
  for (const fn of run) try { fn(); } catch {}
});
// sessions layout – "By project" (the default: sessions nested under their project in a fixed order, Needs you on
// top, grouped Catch up / phone Active) or "Classic" (the flat Active list). Settings → Appearance; the pref
// `sessionsLayout` is 'project' | 'classic' (the experiment's old `sidebarTree` key is ignored).
const sideTreeOpen = Object.create(null); // dir -> the user's own open / closed for a project's sessions
function isByProject() {
  return !!window.zbSideTree && ux.getPref?.('sessionsLayout') !== 'classic';
}
function setSessionsLayout(byProject) {
  ux.setPref?.('sessionsLayout', byProject ? 'project' : 'classic');
  applyUxPrefs();
  state.sig = null;
  renderLive.sig = null;
  cuV.sig = null;
  renderSidebar();
  renderLive();
  if (tabs.active === 'catchup') renderCatchup();
  syncMobNav();
}
function applyUxPrefs() {
  document.body.classList.toggle('compact', ux.getPref?.('density') === 'compact');
  document.body.classList.toggle('zb-tree', isByProject());
}
applyUxPrefs();

// ---------- helpers ----------
function h(tag, props, ...kids) {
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
const $ = (id) => document.getElementById(id);
/** 145: a line in the scroll log of Settings → Diagnostics (viewport.js) – numbers and labels only. */
const noteScroll = (what, info) => window.zbViewport?.noteScroll?.(what, info);
/** A thin line icon (icons.js, 021 e3) – a fresh <svg> every call. */
const I = (name, opts) => window.icon(name, opts);
/** 063 F (P3-11): the one loading pattern – shimmering placeholder lines (as in sessions), not a bare "Loading…". */
const skel = (n = 3, cls = '') => h('div', { class: `skel-lines${cls ? ` ${cls}` : ''}`, role: 'status', 'aria-label': 'Loading' }, Array.from({ length: n }, (_, i) => h('div', { class: `sk${i === n - 1 ? ' short' : ''}` })));
const fill = (el, ...kids) => {
  // 063 B: a list row with the focus that a re-render replaces – the focus goes to the new row with the same key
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
function patchKids(parent, kids) {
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
  const nodes = kids.flat(Infinity).filter((k) => k != null && k !== false).map((k) => (k instanceof Node ? k : document.createTextNode(String(k))));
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
      patchKids(old, [...n.childNodes]);
    }
  }
  while (ref) {
    const next = ref.nextSibling;
    ref.remove();
    ref = next;
  }
  if (focusKey != null && !a.isConnected) parent.querySelector(`[data-row="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
}
/** what a kept node (patchKids) must not differ in – the data its handlers close over, and its HTML. */
const withSig = (el, ...data) => ((el.zbSig = JSON.stringify(data) + el.outerHTML), el);
/** 151: a whole part (a card, a header) kept by patchKids under `key` while it and `data` do not change; null stays null. */
const keep = (el, key, ...data) => {
  if (!el) return el;
  el.dataset.keep = key;
  return withSig(el, ...data);
};

// ---------- 151 e2: calm lists – a scrolled view (or a finger on the screen) keeps its rows where they are ----------
// Each list (the Overview's Sessions and All activity, All projects' tiles and Recent activity, the left column's
// Active / Needs you / projects / sessions under a project) asks calmRows for its rows. While its scroller is not at the
// top or a finger is down, the rows on screen keep their order and slots (zbCalm.freezeOrder): a row's state changes
// in place, a new one waits behind a "N new ↑" pill, one that ended stays (dimmed) until the list is released – by
// the pill, by scrolling back to the top, or by an action of the user on the list (its ctx changes).
const touchHeld = { n: 0, at: 0 };
const fingerOn = () => touchHeld.n > 0 && performance.now() - touchHeld.at < 8000; // capped like gestureHeld
const calmLists = new Map(); // list id -> { scroller, ctx, base, tags, pending, moved }
const calmFree = new Set(); // a scroller being released right now (its pill tapped)
function calmRows(id, scroller, ctx, items, keyOf, tagOf = null) {
  const prev = calmLists.get(id);
  const frozen = !!scroller && !!prev && prev.ctx === ctx && prev.scroller === scroller && !calmFree.has(scroller) && (scroller.scrollTop > 4 || fingerOn() || gestureHeld());
  const r = window.zbCalm.freezeOrder(frozen ? prev.base : null, items, keyOf, frozen);
  const tags = frozen ? prev.tags : new Map(r.rows.map((x) => [x.key, tagOf ? tagOf(x.item) : null]));
  for (const x of r.rows) x.tag = tags.has(x.key) ? tags.get(x.key) : tagOf ? tagOf(x.item) : null;
  calmLists.set(id, { scroller, ctx, base: r.base, tags, pending: r.pending, moved: r.moved });
  return r.rows;
}
/** a row kept only because its list is frozen (its session ended / left the list): dimmed, and signed apart. */
const calmGone = (el, gone) => (gone && el ? (el.classList.add('row-gone'), (el.zbSig = `${el.zbSig || ''}|gone`), el) : el);
const calmPills = new Map(); // scroller -> its pill (fixed, over the scroller's top – no height in the list)
function calmPill(scroller) {
  if (!scroller) return;
  let n = 0;
  for (const f of calmLists.values()) if (f.scroller === scroller) n += f.pending;
  const r = scroller.getBoundingClientRect();
  const shown = n > 0 && !scroller.classList.contains('hidden') && r.width > 0 && r.right > 4 && r.left < window.innerWidth - 4;
  let pill = calmPills.get(scroller);
  if (!pill) {
    if (!shown) return;
    pill = h('button', { type: 'button', class: `calm-pill${scroller.id === 'sidebar' ? ' calm-side' : ''}`, 'aria-live': 'polite', onclick: () => calmTop(scroller) });
    document.body.append(pill);
    calmPills.set(scroller, pill);
  }
  pill.classList.toggle('hidden', !shown);
  if (!shown) return;
  const txt = `${n} new ↑`;
  if (pill.textContent !== txt) pill.textContent = txt;
  pill.title = `${n} new item${n === 1 ? '' : 's'} – tap to show them at the top`;
  // under the view's sticky head (All projects, a project's header), not over its buttons
  const head = scroller.querySelector(':scope > .d-head, :scope > .proj-head');
  const below = head && getComputedStyle(head).position === 'sticky' ? head.getBoundingClientRect().bottom : r.top;
  pill.style.top = `${Math.round(Math.max(below, r.top, 0) + 8)}px`;
  pill.style.left = `${Math.round(Math.max(r.left, 0) + Math.min(r.width, window.innerWidth) / 2)}px`;
}
/** Draw a scroller's lists again (their sig checks skipped) – after a release. */
function calmRerender(scroller) {
  if (scroller === $('main')) state.proj && state.snap && renderMain();
  else if (scroller === $('allp')) renderAll(true);
  else if (scroller === $('sidebar')) {
    renderLive.sig = null;
    renderLive();
    renderSidebar();
  }
  calmPill(scroller);
}
/** The pill: the new rows go in, the list goes to its top. */
function calmTop(scroller) {
  noteScroll('calm-pill', { from: Math.round(scroller.scrollTop) });
  scroller.scrollTop = 0;
  calmFree.add(scroller);
  try {
    calmRerender(scroller);
  } finally {
    calmFree.delete(scroller);
  }
}
/** A scroller back at its top with no finger on it: a frozen list there catches up. */
let calmT = 0;
function calmCatchUp(only) {
  clearTimeout(calmT);
  calmT = setTimeout(() => {
    if (fingerOn()) return;
    const todo = new Set();
    for (const f of calmLists.values()) if (f.moved && f.scroller?.isConnected && f.scroller.scrollTop <= 4 && (!only || f.scroller === only)) todo.add(f.scroller);
    for (const s of todo) calmRerender(s);
  }, 120);
}
document.addEventListener('touchstart', (e) => ((touchHeld.n = e.touches.length), (touchHeld.at = performance.now())), { capture: true, passive: true });
for (const ev of ['touchend', 'touchcancel'])
  document.addEventListener(
    ev,
    (e) => {
      touchHeld.n = e.touches.length;
      if (!touchHeld.n) calmCatchUp();
    },
    { capture: true, passive: true },
  );
document.addEventListener('scroll', (e) => e.target instanceof Element && e.target.scrollTop <= 4 && calmLists.size && calmCatchUp(e.target), { capture: true, passive: true });
window.addEventListener('resize', () => calmPills.forEach((_, s) => calmPill(s)));

/** 151 e2: the one mark of a session's state – a dot (the same colour everywhere) and, unless dotOnly, its word. */
function stateMark(raw, { unread = false, dotOnly = false, title = null } = {}) {
  const s = window.zbCalm.sessState(raw, { unread });
  if (!s) return null;
  const tip = title || (s.unread ? 'done – a new reply you have not seen' : s.key === 'sleeping' ? 'sleeping – it resumes when you open it or send a message' : s.label);
  if (dotOnly) return h('i', { class: `ss-dot ${s.cls}`, title: tip, 'aria-label': s.unread ? 'done, unread' : s.label });
  return h('span', { class: `ss ${s.cls}`, title: tip }, h('i', { class: `ss-dot ${s.cls}`, 'aria-hidden': 'true' }), h('span', { class: 'ss-txt' }, s.label));
}
/** 063 B: a clickable row (a div) for the keyboard – a button in the Tab order; Enter / Space click it, ↑↓ Home End
 * move to the other rows of its list (rowKeys). key: finds the row again after a re-render (fill keeps the focus). */
const kbRow = (key) => ({ role: 'button', tabindex: '0', 'data-row': String(key) });
/** a status mark in UI text – an icon instead of a ✓ / ✗ glyph: mark('check', 'saved'), mark('error', msg). */
const mark = (name, ...text) => h('span', { class: `mk mk-${name}` }, I(name, 13), ...text);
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
function srcTag(r) {
  const [icon, label] = SOURCE[r.source] || (r.kind === 'run' ? SOURCE.schedule : SOURCE.terminal);
  const text = r.trigger === 'catch-up' ? 'catch-up' : r.origin?.by === 'mcp' ? `agent${r.origin.client ? ` · ${r.origin.client}` : ''}` : r.headless ? 'run from elsewhere' : r.helper ? 'session · with Claude' : label;
  const title = r.headless ? `claude -p started outside domek.sh (a script, cron, another scheduler)${r.dupOf ? ` – same prompt as the automation “${r.dupOf.name}”` : ''}` : r.source === 'external' ? `started outside domek.sh${r.hermesSource ? ` (Hermes: ${r.hermesSource})` : ''} – open to read and continue it` : r.kind === 'run' ? 'a run of an automation' : 'a session started in domek.sh';
  return h('span', { class: `src-tag src-${r.source || 'run'}`, title }, I(icon, 13), text);
}
const isSessionRow = (r) => r.kind === 'session' || r.kind === 'external';
const HIST_FILTERS = [
  ['all', 'All'],
  ['scheduled', 'Scheduled'],
  ['sessions', 'Sessions'],
];
function histFilter() {
  let v = state.histFilter;
  if (!v) {
    try {
      v = localStorage.getItem('ccs.histFilter');
    } catch {}
  }
  return HIST_FILTERS.some(([k]) => k === v) ? v : 'all';
}
function setHistFilter(k) {
  state.histFilter = k;
  try {
    localStorage.setItem('ccs.histFilter', k);
  } catch {}
  state.sig = null;
  render();
}
function outInfo(r) {
  if (r.kind === 'external') return r.active ? { icon: 'dot', label: 'active', cls: 'run' } : { icon: 'chat', label: 'session', cls: 'sess' };
  const o = OUT[r.outcome] || OUT.error;
  if (r.outcome === 'error' && r.status === 'interrupted') return { ...o, label: 'interrupted' };
  if (r.outcome === 'missed' && r.status === 'skipped') return { ...o, label: 'skipped' };
  if (r.outcome === 'missed' && r.status === 'blocked_config') return { ...o, label: 'not started' }; // 094
  if (r.outcome === 'missed' && r.status === 'waiting_limit') return { ...o, label: 'plan limit' }; // 090
  if (r.kind === 'session' && r.outcome === 'done') return { icon: 'terminal', label: 'session', cls: 'sess' };
  if (r.kind === 'session' && r.status === 'running' && r.detached) return { icon: 'warning', label: 'no terminal', cls: 'warn' }; // 123
  return o;
}
const pill = (r) => {
  const o = outInfo(r);
  return h('span', { class: `pill ${o.cls}` }, o.label);
};
function swatch(name) {
  let x = 0;
  for (const c of name) x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return SWATCH[x % SWATCH.length];
}
function dur(ms) {
  if (ms == null || ms < 0) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
const runDur = (r) => (r.startedAt ? dur((r.finishedAt ? new Date(r.finishedAt) : new Date()) - new Date(r.startedAt)) : '');
const cost = (c, n = 3) => (c != null ? `$${Number(c).toFixed(n)}` : '');
const tilde = (p) => String(p || '').replace(/^\/Users\/[^/]+/, '~');
// ---------- 063 D: motion helpers (the tokens live in style.css :root) ----------
const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
/** A --dur-* token of style.css in ms (0 with reduced motion: nothing moves). */
function motionMs(token) {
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
function afterAnims(el, fn) {
  let done = false;
  const go = () => !done && ((done = true), fn());
  const list = (el.getAnimations?.({ subtree: true }) || []).filter((a) => a.effect?.getComputedTiming?.().endTime !== Infinity && a.playState !== 'finished');
  if (!list.length) return go();
  Promise.allSettled(list.map((a) => a.finished)).then(go);
  setTimeout(go, 5000);
}

// ---------- toasts (063 D: a stack of up to 3, newest on top) ----------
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
function toastLeave(t) {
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
  // :hover of a toast itself, not of the box: a removed toast leaves its hover on the box until the mouse moves
  toastHold((toastPointer && !!box.querySelector('.toast:not(.leaving):hover')) || box.contains(document.activeElement));
}
/** Hover, a finger or the keyboard on a toast holds the whole stack: nothing leaves or moves under the pointer. */
function toastHold(on) {
  if (toastPaused === on) return;
  toastPaused = on;
  for (const t of $('toast').children) {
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
 * opts (063): action { label, run } – a button in the toast ("Undo", "Open", "Reopen"); ms – how long it stays
 * (default 4 s, 6 s with an action, 8 s for an error). Error texts go through humanError (no "Failed to fetch", no
 * binary paths). 063 D: toasts stack (up to 3, the newest on top, the oldest goes first); the same text again only
 * restarts its toast; each has × to dismiss it; hover / touch / focus pauses them all.
 */
function toast(text, kind = 'info', opts = {}) {
  const box = $('toast');
  if (kind === 'err') text = humanError(text);
  // a leading glyph (✓ ✗ ⚠ ▶ ■ ↻ ⧉) becomes an icon; otherwise the icon follows the kind
  const m = /^([✓✗⚠▶■↻⧉↑])\s*/u.exec(String(text));
  const ic = { '✓': 'check', '✗': 'error', '⚠': 'warning', '▶': 'play', '■': 'stop', '↻': 'refresh', '⧉': 'copy', '↑': 'arrow-up' }[m?.[1]] || { err: 'error', ok: 'check', warn: 'warning', run: 'play' }[kind] || 'info';
  const words = m ? String(text).slice(m[0].length) : String(text);
  const a = opts.action;
  const ms = opts.ms || (a ? 6000 : kind === 'err' ? 8000 : 4000);
  // 063 B: read out – errors at once (assertive), the rest politely; emptied first so the same text is read again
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

// ---------- 063: safe actions – one click = one action, a visible "in progress", offline, plain errors ----------
const OFFLINE_TEXT = 'No connection to the server – this works again once it is back';
/** The page lost its server (domek serve, 056 onConn): server actions wait – they would only fail. */
const offline = () => !!(state.web && state.connLost);
/** A raw error (browser, Node, a CLI, an agent's code) in plain words + what to do; anything already human stays as it is (plain-errors.js). */
function humanError(text) {
  return window.zbErr ? window.zbErr.plain(text) : String(text ?? '');
}
/** Only the sentence of a raw error – for a short line (a row, a tooltip). */
const errShort = (text) => (text && window.zbErr ? window.zbErr.short(text) : text);
/**
 * 181: an error for a box – the sentence and what to do, the raw text folded under "Details" when the sentence
 * replaced it (the code stays one click away, never the first thing to read).
 */
function errBlock(raw, cls = '') {
  const e = window.zbErr ? window.zbErr.explain(raw) : { text: String(raw ?? ''), fix: '', details: null };
  return h(
    'div',
    { class: `err-plain ${cls}`.trim() },
    h('div', { class: 'err-say' }, e.text, e.fix ? h('span', { class: 'err-fix' }, ` – ${e.fix}`) : null),
    e.details ? h('details', { class: 'err-details' }, h('summary', {}, 'Details'), h('pre', { class: 'answer err' }, e.details)) : null,
  );
}
/** Actions in progress: key → true. A key is "<what>:<which>" (e.g. run:<dir>:<task id>). */
const acting = new Map();
/**
 * Runs a server action once: a second call with the same key while the first goes on is ignored (double click, the
 * key shortcut). Every button with data-act=<key> shows "in progress" (disabled, aria-busy, a small spinner in place of
 * its icon – the width stays) until the answer plus `hold` ms (a fast answer must not re-enable it between two clicks).
 */
async function act(key, fn, { hold = 600 } = {}) {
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
/** Puts the "in progress" look on the buttons of running actions (and takes it off the others) – also after a re-render. */
function applyBusy() {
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

// ---------- data ----------
async function refresh() {
  if (state.busy) return void (state.again = true);
  state.busy = true;
  state.again = false;
  try {
    await loadAgentInfo(); // 108 e2
    state.snap = await window.ccs.snapshot();
    renderCodeUpdate(); // 120
    onbSync(); // the intro on the first start
    // Learn – the progress (at most every 30 s; at once when learn.json changed, e.g. a lesson done on the phone)
    const learnAt = state.snap.learnAt || 0;
    learnLoad(learnAt !== learnV.mt);
    learnV.mt = learnAt;
    const dirs =state.snap.projects.filter((p) => !p.pending).map((p) => p.dir);
    if (!dirs.includes(state.dir)) {
      state.dir = dirs[0] || null;
      state.task = null;
      state.runId = null;
    }
    const asked = state.dir;
    // Skip redundant project() fetch while viewing All projects if we already have it loaded
    const needProj = asked && (tabs.active !== 'all' || state.proj?.dir !== asked);
    const proj = needProj ? await window.ccs.project(asked) : asked ? state.proj : null;
    // another project was picked meanwhile (e.g. All projects → Next runs): this answer is stale – read again
    if (state.dir !== asked) return void (state.again = true);
    state.proj = proj;
    if (state.task && !state.proj?.schedules.some((s) => s.id === state.task)) state.task = null;
    // 173 e2: the Inbox's automations (the Assistant's folder) while one of its windows is shown (174: the Inbox tab
    // itself reads them in inboxPoll, only when its homeSig moved)
    const hd = state.snap.homeDir;
    const ct0 = curTab();
    if (hd && ct0?.dir === hd) state.home = (await window.ccs.project(hd).catch(() => null)) || state.home;
    state.runDir = ct0?.type === 'run' && ct0.dir ? ct0.dir : state.dir;
    state.run = state.runDir && state.runId ? await window.ccs.run(state.runDir, state.runId) : null;
    // the run's window (tab) is open but the entry is gone (deleted): back to the Overview
    if (!state.run && state.runId && curTab().type === 'run') closeTab(curTab().key);
    if (!state.run) state.runId = null;
    // 069 J: the automation's window, its automation gone from domek.json
    const tp = curTab().type === 'task' ? projOf(curTab().dir) : null;
    if (tp && !tp.missing && !tp.schedules.some((s) => s.id === curTab().id)) closeTab(curTab().key);
    // the left column: live windows of every project + the Inbox count (one call, 021)
    let actFresh = false;
    try {
      // chats open in a tab here stay "Active" however long they idle (031)
      const a = window.ccs.active ? await window.ccs.active(activeOpts()) : null;
      // no answer (null / an error object) keeps the last one too
      if (a && a.ok !== false) {
        state.act = a;
        actFresh = true;
        syncAutoTabs(); // 141
      } else if (!window.ccs.active) state.act = null;
    } catch {
      // a failed call keeps the last answer – null would drop the projects only live sessions / the Inbox keep on
      // the short (7 days) list for one refresh (the list blinked); its Inbox events were taken already
    }
    trackBackgroundAttention();
    if (actFresh) takeInboxEvents(state.act?.inboxEvents);
    pruneTabs();
    syncTabTitles();
    if (!gestureHeld()) {
      renderLive(); // every refresh: the elapsed times move
      renderTabbar();
      syncMobNav();
    }
    if (tabs.active === 'all') loadAll(); // All projects (026): its own call, renders itself when it comes
    // re-render only when something changed – keeps text selection and scroll while nothing happens
    const sig = JSON.stringify([{ ...state.snap, now: 0 }, state.proj, state.run, state.dir, state.task, state.runId, state.sessMore, liveSig(), state.act?.inboxDirs, projFilterText, projCollapsed, ux.getPref?.('pinnedProjects'), ux.getPref?.('projShowAll'), isByProject()]);
    // 151: no unconditional render while something runs – its clocks tick locally (tickTimes), the rest is patched
    if (sig !== state.sig) {
      // a finger on the page (017 e2): replacing the touched node mid-swipe would cut the gesture off (iOS sends
      // the rest of the touch to the detached node) – render on the next tick instead
      if (gestureHeld()) state.sig = null;
      else {
        state.sig = sig;
        render();
      }
    }
  } catch (e) {
    // a lost server is told once, by the offline line – not by a toast every 2 s
    if (!e.offline && !offline()) toast(`✗ ${e.message}`, 'err');
  } finally {
    document.body.classList.remove('booting');
    state.busy = false;
    state.refreshedAt = Date.now();
    if (state.again) setTimeout(refresh, 0);
  }
}
/**
 * 151: how often the page asks on its own. A server that pushes every change (`domek serve` with the 'sync' cap, the
 * WebSocket up) is asked only as a fallback every 12 s; otherwise (an older serve, no connection, the desktop app)
 * every 2 s as before.
 */
const FALLBACK_POLL_MS = 12000;
function pollTick() {
  if (document.hidden) return;
  // a render held back by a finger (state.sig null) is not waited out for 12 s; an open run's window that is still
  // running follows it every 2 s as before (its progress is read by refresh, not pushed line by line)
  const runOpen = state.run && (state.run.status === 'running' || state.run.outcome === 'running');
  if (window.ccs.pushLive?.() && !runOpen && state.sig !== null && Date.now() - (state.refreshedAt || 0) < FALLBACK_POLL_MS) return;
  refresh();
}
/** 151: the clocks on screen move every second by themselves – no refresh, no rebuild. */
function tickClocks() {
  if (document.hidden) return;
  for (const id of ['main', 'allp', 'sidebar']) {
    const el = $(id);
    if (el && !el.classList.contains('hidden')) tickTimes(el);
  }
}

/**
 * Background session completions → unread tab dots. 091: no system notification for "finished" (065/069: only what
 * needs you) – those come from the Inbox's events (takeInboxEvents).
 */
function trackBackgroundAttention() {
  const act = state.act;
  if (!act) return;
  // 151 e2: every live session, not only the open tabs – the phone (no tab bar) shows "done" unread in its lists too;
  // sessions gone from Active (and from the tabs) lose their marks
  if (!window.zbSideTree?.trackUnread) return;
  window.zbSideTree.trackUnread(unreadTabs, prevLiveStates, {
    tabs: tabs.list.filter((t) => t.type === 'term' || t.type === 'chat').map((t) => ({ key: t.key, type: t.type, state: liveStateOf(t) })),
    active: act.active || [],
    activeKey: tabs.active,
  });
}
/** 151 e2: a live session whose last reply nobody has looked at yet (its window was not on screen). */
const unreadOf = (a) => !!a && (unreadTabs.has(window.zbSideTree?.tabKeyOf(a) || '') || isMarkedUnread(a));

// ---------- 183: Mark as unread – by hand, kept by the server (src/unread-marks.js), shared with the phone ----------
// The server's list comes with every `active` answer (state.act.unreadMarks); a change made here wins until the server
// has it (marksLocal), so a poll answered before the write does not blink the dot back. Looks = the "unread" state.
const marksLocal = new Map(); // mark key → true / false (sent, not confirmed yet)
const markKeyOf = (a) => window.zbSideTree?.markKeyOf?.(a) || null;
const canMarkUnread = (a) => !!markKeyOf(a) && !!window.ccs?.setUnreadMark && a.type !== 'run';
function isMarkedUnread(a) {
  const k = markKeyOf(a);
  if (!k) return false;
  return marksLocal.has(k) ? marksLocal.get(k) : (state.act?.unreadMarks || []).includes(k);
}
/** on: Mark as unread; off: Mark as read – also what opening the session does (a no-op when it has no mark). */
function setMarkedUnread(a, on) {
  const k = markKeyOf(a);
  if (!k || !window.ccs?.setUnreadMark || isMarkedUnread(a) === !!on) return;
  marksLocal.set(k, !!on);
  const repaint = () => (renderTabbar(), renderLive(), renderSidebar());
  Promise.resolve(window.ccs.setUnreadMark(k, !!on))
    .then((r) => {
      if (r?.ok && Array.isArray(r.marks) && state.act) state.act.unreadMarks = r.marks;
      else if (r && r.ok === false) toast(r.error || 'Could not save the mark', 'err');
    })
    .catch(() => toast('Could not save the mark', 'err'))
    .finally(() => {
      if (marksLocal.get(k) === !!on) marksLocal.delete(k);
      repaint();
    });
  repaint();
}
/** the menu item: Mark as unread / Mark as read (null where there is nothing to mark). */
function markUnreadItem(a, label = menuItem) {
  if (!a || !canMarkUnread(a)) return null;
  const marked = isMarkedUnread(a);
  return [label === menuItem ? menuItem(marked ? 'Mark as read' : 'Mark as unread', marked ? null : 'Come back to it later – the dot stays until you open it') : label(marked ? 'check' : 'dot', marked ? 'Mark as read' : 'Mark as unread'), () => setMarkedUnread(a, !marked)];
}
// ---------- 185: Branch – a new session that starts as a copy of this one's conversation, under it in the left column ----------
/**
 * what Branch would fork: { dir, runId, type: 'chat' | 'term', title } of a row / tab / the open terminal, or null.
 * Only where the server said canBranch (its agent can fork – Claude Code – and there is a conversation); a tab or the
 * terminal head asks its row in the Active list. Not for the Assistant's conversations.
 */
function branchTarget(a) {
  if (!a || !a.dir || window.zbAssistant?.isDir(a.dir)) return null;
  const id = a.runId || (a.type === 'chat' ? a.id : null);
  if (!id) return null;
  const row = Object.prototype.hasOwnProperty.call(a, 'canBranch') ? a : (state.act?.active || []).find((x) => x.dir === a.dir && x.runId === id) || null;
  if (!row?.canBranch) return null;
  return { dir: a.dir, runId: id, type: a.type === 'chat' || row.type === 'chat' ? 'chat' : 'term', title: row.title || a.title || '' };
}
/** the parent's title of a branch row – its row now (a rename shows), else the name it had when the branch was made. */
function branchParentTitle(a) {
  const p = a?.parent;
  if (!p) return '';
  const row = (state.act?.active || []).find((x) => x.dir === a.dir && x.runId === p.runId);
  return plainTitle(row?.title || p.title || 'another session');
}
const branching = new Set(); // dir\nrunId of a Branch on its way – a double click makes one branch
async function branchSession(b) {
  if (!b) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  const k = `${b.dir}\n${b.runId}`;
  if (branching.has(k)) return;
  branching.add(k);
  setTimeout(() => branching.delete(k), 1500);
  if (b.type === 'chat') {
    let r;
    try {
      r = await window.ccs.chatStart(b.dir, { branchOf: b.runId });
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (!r?.ok) return toast(r?.error || 'Could not branch this session', 'err');
    openChat(b.dir, r.chatId);
    return refresh();
  }
  if (state.dir !== b.dir) selectProject(b.dir); // the terminal opens in the session's project
  return openTerm('branch', b.runId);
}
/** the menu item: Branch (null where the session cannot be branched). */
function branchItem(a, label = menuItem) {
  const b = branchTarget(a);
  if (!b) return null;
  return [label === menuItem ? menuItem('Branch', 'A new session with this conversation so far – it goes on by itself') : label('branch', 'Branch'), () => branchSession(b)];
}
/** every unread mark (automatic and by hand) – part of the lists' signatures. */
const unreadSig = () => `${[...unreadTabs].join('|')}#${(state.act?.unreadMarks || []).join('|')}#${[...marksLocal].join('|')}`;

// ---------- 091: system notification "<agent> in <project> is waiting for you" ----------
// The server turns new Inbox items (approval · question · request_input) into events (src/inbox-events.js) and hands
// them back with every `active` call after the cursor sent with it. A click opens exactly that session / run.
const inboxEv = { since: null, boot: null };
let recentLimit = 8; // 146 e2: ended sessions in Recent – "Show more" adds 20
let assistantLimit = 3; // 170: the Assistant's older conversations under the Inbox – "Show more" adds 20
function activeOpts() {
  // an automatic tab nobody opened does not keep its chat "open" (it would never leave Active then)
  const o = { openChats: tabs.list.filter((t) => t.type === 'chat' && t.id && !t.auto).map((t) => t.id), inboxSince: inboxEv.since, inboxBoot: inboxEv.boot };
  if (recentLimit > 8) o.recentLimit = recentLimit; // 146 e2: Recent → "Show more"
  if (assistantLimit > 3) o.assistantLimit = assistantLimit; // 170: the Assistant's conversations → "Show more"
  // this device gets Web Push – while Zeno is on screen and focused here, the server does not push to it
  const pushId = window.ccs.webPush?.id?.();
  if (pushId) Object.assign(o, { pushId, focused: !document.hidden && document.hasFocus() });
  return o;
}
/** The window (tab) an event's target is shown in – it or the Inbox on screen means the user sees it already. */
function showingTarget(tg) {
  const t = curTab();
  if (!t || !tg) return false;
  if (t.type === 'inbox') return true;
  if (tg.type === 'term') return t.type === 'term' && t.pty === tg.pty;
  if (tg.type === 'chat') return t.type === 'chat' && t.id === tg.chatId;
  if (tg.type === 'run') return t.type === 'run' && t.runId === tg.runId;
  return false;
}
function openInboxTarget(tg) {
  if (!tg || tg.type === 'inbox') return openTab({ type: 'inbox', title: 'Inbox' });
  if (tg.type === 'chat' && tg.dir && tg.chatId) return openChat(tg.dir, tg.chatId);
  if (tg.type === 'term' && tg.pty) return openTab({ type: 'term', pty: tg.pty, dir: tg.dir, runId: tg.runId || null, agent: tg.agent || 'claude', title: tg.title || 'Terminal' });
  if (tg.type === 'run' && tg.dir && tg.runId) return openTab({ type: 'run', dir: tg.dir, runId: tg.runId, title: tg.title || undefined, agent: tg.agent || 'claude' });
  return openTab({ type: 'inbox', title: 'Inbox' });
}
function takeInboxEvents(r) {
  if (!r || typeof r !== 'object') return;
  inboxEv.since = r.seq ?? inboxEv.since;
  inboxEv.boot = r.boot ?? inboxEv.boot;
  for (const ev of Array.isArray(r.events) ? r.events : []) {
    if (!ux.notifyOn?.(!!state.web)) continue;
    // one tag per item (a shared tag would replace an unread one silently); link: the desktop app's OS notification
    // sends it back on click (onAction → openHashTarget)
    ux.notify?.({ id: `inbox:${ev.id}`, title: ev.title, body: ev.body, tag: `inbox:${ev.id}`, link: ev.href || 'inbox', soundKind: 'inbox', showing: () => showingTarget(ev.target), onClick: () => openInboxTarget(ev.target) });
  }
}
/** A hidden page does not refresh (battery): with notifications on it still asks for Inbox events, less often. */
async function pollInboxHidden() {
  if (!document.hidden || state.busy || !ux.notifyOn?.(!!state.web) || !window.ccs.active) return;
  try {
    const a = await window.ccs.active(activeOpts());
    if (a) {
      state.act = a;
      takeInboxEvents(a.inboxEvents);
    }
  } catch {}
}
/** #open/<target JSON> – a link to one Inbox item's window (092 Web Push / 096 messengers put it in their links). */
function openHashTarget(hash = location.hash) {
  const m = /^#open\/(.+)$/.exec(hash || '');
  if (!m) return false;
  try {
    openInboxTarget(JSON.parse(decodeURIComponent(m[1])));
  } catch {
    openTab({ type: 'inbox', title: 'Inbox' });
  }
  if (hash === location.hash) history.replaceState?.(null, '', location.pathname + location.search);
  return true;
}

// narrow screens: the project list is a drawer (CSS shows ☰ only ≤ 600 px; elsewhere this class changes nothing)
const setDrawer = (open) => {
  document.body.classList.toggle('drawer', open);
  // 151 e2: the drawer's "N new ↑" pill follows it in / out (after its slide)
  setTimeout(() => calmPill($('sidebar')), 320);
};
function selectProject(dir) {
  setDrawer(false);
  if (mob.page) (mobSetPage(false), (mob.last.projects = 'overview')); // a row of the Projects list → its Overview
  const same = dir === state.dir;
  // the project comes back to its last window (wide screen); the selected project clicked again = its Overview;
  // the phone always goes to the Overview (windows are layers there)
  const back = same && !window.zbTabs.isGlobal(curTab(), homeDir()) ? 'overview' : isPhone() ? 'overview' : window.zbTabs.lastTab(tabs.list, tabs.last, dir);
  if (!same) {
    // the project first: the Overview tab then shows it (and the sidebar marks it) right away
    state.dir = dir;
    state.task = null;
    state.runId = null;
  }
  if (tabs.active !== back) activateTab(back);
  else renderTabbar(); // Overview → another project's Overview: the bar shows its tabs at once
  if (same) return;
  $('main').scrollTop = 0;
  refresh();
}
function selectTask(id) {
  state.task = state.task === id ? null : id;
  // 069 I: on the phone the history it opens is below the fold – bring it into view after the render
  state.scrollHist = !!state.task && isPhone();
  refresh();
}
/** A run (or a session's entry) of the shown project – in its own window (tab). */
function selectRun(id, dir = state.dir) {
  openTab({ type: 'run', dir, runId: id });
}

const runKey = (dir, id) => `run:${dir}:${id}`;
/** 173 e2: the view of a folder – the selected project, or the Inbox's automations (the Assistant's folder, state.home). */
const projOf = (dir) => (dir && dir === state.dir ? state.proj : dir && state.home?.dir === dir ? state.home : null);
/** the folder of the run shown (a run of the Inbox's automations is not of the selected project). */
const curDir = () => (state.runId && state.runDir) || state.dir;
async function runNow(s, dir = state.dir) {
  // once per click (button, r, the right panel) – the server refuses a second run of a running task as well
  const r = await act(runKey(dir, s.id), () => window.ccs.runNow(dir, s.id));
  if (!r) return;
  state.sig = null; // always re-render (e.g. put a switch back after a failed write)
  if (r.ok) toast(`▶ started "${s.name}" (${r.sessionId ? `session ${r.sessionId.slice(0, 8)}…` : runAgent(s.agent)[1]})`, 'run');
  else if (r.running) toast(`"${s.name}" is already running`, 'info', r.runId ? { action: { label: 'Open', run: () => selectRun(r.runId, dir) } } : {});
  else toast(`✗ ${r.error}`, 'err');
  refresh();
  if (projOf(dir)?.home) inboxPoll(); // 173 e2
}
async function toggle(s, { undo = true, dir = state.dir } = {}) {
  if (offline()) {
    state.sig = null;
    render(); // the switch back where it was
    return toast(OFFLINE_TEXT, 'warn');
  }
  const on = !s.enabled;
  const r = await window.ccs.setEnabled(dir, s.id, on).catch((e) => ({ ok: false, error: e.message }));
  state.sig = null; // always re-render (e.g. put a switch back after a failed write)
  if (!r.ok) toast(`✗ ${r.error}`, 'err');
  // turning an automation off is one click – and one click back
  else if (!on && undo) toast(`Paused "${s.name}" – it will not run on its schedule`, 'info', { action: { label: 'Undo', run: () => toggle({ ...s, enabled: false }, { undo: false, dir }) } });
  refresh();
  if (projOf(dir)?.home) inboxPoll(); // 173 e2
}

// ---------- header ----------
/** "Start in background" (035): the desktop app starts the daemon again (window.ccs.startDaemon – not in domek serve). */
async function startDaemonNow() {
  if (statusPop.busy) return;
  statusPop.busy = true;
  renderStatus();
  // the label stays (no width jump) – a spinner in place of the text says "in progress"
  const r = await act('daemon', () => window.ccs.startDaemon(), { hold: 0 });
  statusPop.busy = false;
  if (r?.ok) toast('Background service started – schedules keep running after you quit', 'ok');
  else toast(`Could not start it${r?.error ? `: ${r.error}` : ''} – run: domek daemon --background`, 'err');
  state.sig = null;
  refresh();
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/**
 * The status lines of the schedules (035: plain sentences, the only warning carries its action). Built anew for every
 * place it is shown (056: the popover of the dot at Settings, Settings → Status) – a cloned node would lose its click handlers.
 */
function statusItems() {
  const s = state.snap;
  if (!s) return []; // 146: no snapshot yet
  const d = s.discovery || {};
  const where = state.web ? 'this server' : 'this window';
  const line = (tone, text, title) => h('span', { class: `chip ${tone}`, title }, h('i', { class: `dot${tone === 'run' ? ' pulse' : ''}` }), text);
  const items = [];
  if (state.web) items.push(line('ok', `Schedules run on the server (${state.web.host})`, `domek serve · pid ${state.web.pid} – they keep running when this page is closed`));
  else if (s.daemon.running) items.push(line('ok', 'Background service is on – schedules keep running after you quit', `domek daemon · pid ${s.daemon.pid}`));
  else
    items.push(
      h(
        'div',
        { class: 'stat-warn' },
        h('div', { class: 'sw-title' }, h('i', { class: 'dot' }), 'Schedules stop when you quit the app'),
        h('div', { class: 'sw-text' }, 'The background service (daemon) is not running, so automations only run while this window is open.'),
        window.ccs.startDaemon
          ? h('button', { type: 'button', class: 'btn primary small start-daemon', disabled: !!statusPop.busy, 'data-act': 'daemon', onclick: (e) => (e.stopPropagation(), startDaemonNow()) }, 'Start in background')
          : h('code', { class: 'sw-cmd' }, 'domek daemon --background'),
      ),
    );
  if (s.owned) items.push(line('muted', `${where[0].toUpperCase()}${where.slice(1)} runs the schedules of ${plural(s.owned, 'project')}`, null));
  if (s.others) items.push(line('muted', `${plural(s.others, 'project')} ${s.others === 1 ? 'is' : 'are'} run by ${state.web ? 'another domek.sh process (the background service or the app)' : 'the background service or another domek.sh window'}`, null));
  if (s.active) items.push(line('run', `Running now: ${s.active}`, null));
  if (d.running) items.push(line('run', 'Searching the disk for domek.json…', null));
  else if (!d.disabled && d.lastLabel) items.push(line('muted', `Last search for projects ${d.lastLabel}${d.added ? ` · ${d.added} new` : ''}`, null));
  return items;
}
/**
 * the one problem worth a line of its own (null = all is well): the schedules stop with the app (no daemon), or
 * the page lost its server (domek serve). Everything else is in the dot's popover and in Settings → Status.
 */
/** HH:MM, or "Mon 14:02" when it is not from today */
function clockOf(t) {
  const d = new Date(t);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { weekday: 'short' })} ${hm}`;
}
function statusWarn() {
  if (state.web && state.connLost) {
    // 153: "as of" = when the data on screen came from the server (kept on this device – also over a cold start)
    const t = window.ccs.offline?.asOf?.() || state.connLostAt;
    const at = t ? clockOf(t) : null;
    return { tone: 'err', text: at ? `Offline · as of ${at}` : 'Offline – reconnecting…', title: `No connection to the server – reconnecting. The schedules keep running there. What you see is from ${at || 'before'}; messages wait in a queue, other actions until the connection is back.`, offline: true, at };
  }
  if (!state.web && state.snap && !state.snap.daemon?.running) return { tone: 'warn', text: 'Schedules stop when you quit', title: 'The background service (daemon) is off – automations only run while this window is open', start: !!window.ccs.startDaemon };
  return null;
}
function renderStatus() {
  const s = state.snap;
  // 146: no snapshot yet (the page started while the server was away) – a reconnect calls this before the first
  // refresh; it threw here and the "Connected again" refresh after it never ran
  if (!s) return;
  const d = s.discovery || {};
  // one discreet dot (green = schedules run, blue = something runs); 056: next to Settings at the bottom of the
  // left column (no bar of its own) – the details in a popover (wide) or Settings (phone)
  const w = statusWarn();
  const tone = w ? w.tone : s.active || d.running ? 'run' : 'ok';
  const short = w ? w.text : s.active ? `Running: ${s.active}` : state.web ? 'Schedules run on the server' : 'Background service on';
  const phone = isPhone();
  if (phone) statusPop.open = false;
  const dot = h(
    'button',
    {
      type: 'button',
      class: `stat-dot ${tone}`,
      title: `${short}${phone ? '' : ' – click for details'}`,
      'aria-label': `Status: ${short}`,
      'aria-expanded': statusPop.open ? 'true' : 'false',
      onclick: (e) => {
        e.stopPropagation();
        if (isPhone()) return (setDrawer(false), settingsDlg());
        statusPop.open = !statusPop.open;
        renderStatus();
      },
    },
    h('i', { class: `sd${s.active || d.running ? ' pulse' : ''}` }),
  );
  // the same dot stays (patchKids) – a rebuild every refresh restarted its pulse
  dot.dataset.keep = 'stat-dot';
  withSig(dot, phone);
  const pop = statusPop.open
    ? h(
        'div',
        { class: 'stat-pop side-pop', role: 'dialog', 'aria-label': 'Status', onclick: (e) => e.stopPropagation() },
        statusItems(),
        h('button', { type: 'button', class: 'linkish stat-more', onclick: () => ((statusPop.open = false), renderStatus(), settingsDlg()) }, 'Settings'),
      )
    : null;
  patchKids($('sideStatus'), [dot, pop]);
  // a popover of the left column's foot: fixed, above the dot, from the column's left edge (the column scrolls and can be narrow)
  if (pop) {
    const r = ($('sideStatus').querySelector('.stat-dot') || dot).getBoundingClientRect();
    const side = $('sidebar').getBoundingClientRect();
    pop.style.left = `${Math.max(8, side.left + 8)}px`;
    pop.style.bottom = `${Math.max(8, window.innerHeight - r.top + 8)}px`;
  }
  const start = (cls) => h('button', { type: 'button', class: `btn ghost small start-daemon ${cls}`, title: 'Start the background service (domek daemon) – automations keep running after you quit', disabled: !!statusPop.busy, 'data-act': 'daemon', onclick: (e) => (e.stopPropagation(), startDaemonNow()) }, 'Start in background');
  const retryConn = () => h('button', { type: 'button', class: 'btn ghost tiny reconnect-btn', onclick: (e) => (e.stopPropagation(), window.ccs.reconnectNow?.(), refresh()) }, 'Reconnect now');
  // wide: in the tab bar, right; phone: one line in the drawer above Settings (a tap opens Settings → Status)
  // an unchanged warning line stays the same node (patchKids + withSig), not rebuilt every refresh
  const kept = (el) => (el ? ((el.dataset.keep = 'stat-line'), withSig(el, w)) : null);
  // 151 e2: a page of domek serve says it is connected – "live" (quiet, the same dot as the stat-line) – in the tab bar
  // (wide) and in the phone's top bar, where "offline – reconnecting" shows too (a tap reconnects)
  const liveMark = (key) => (state.web && !w ? withSig(h('div', { class: 'stat-line conn-live', 'data-keep': key, title: 'Connected – changes show up as they happen' }, h('i', { class: 'sd' }), h('span', { class: 'sl-text' }, 'live'))) : null);
  patchKids($('tabNotice'), [kept(w ? h('div', { class: `stat-line ${w.tone}`, title: w.title }, h('i', { class: 'sd' }), h('span', { class: 'sl-text' }, w.text), w.offline && window.ccs.reconnectNow ? retryConn() : null, w.start ? start('top-start') : null) : null) || liveMark('conn-live')]);
  if ($('connMark'))
    patchKids($('connMark'), [
      state.web && w?.offline
        ? withSig(h('button', { type: 'button', class: 'stat-line err conn-off', 'data-keep': 'conn-off', title: w.title, onclick: () => (window.ccs.reconnectNow?.(), refresh()) }, h('i', { class: 'sd' }), h('span', { class: 'sl-text' }, w.text)), w)
        : liveMark('conn-live'),
    ]);
  patchKids($('sideWarn'), [kept(w ? h('button', { type: 'button', class: `stat-line ${w.tone}`, title: w.title, onclick: () => (w.offline && window.ccs.reconnectNow ? (window.ccs.reconnectNow(), refresh()) : (setDrawer(false), settingsDlg('sessions'))) }, h('i', { class: 'sd' }), h('span', { class: 'sl-text' }, w.offline ? `${w.text} · Tap to reconnect` : w.text), I('chevron-right', 12)) : null)]);
  // 153: inside a session's window (no top bar on the phone) the same words, as a quiet line over its messages
  for (const id of ['termMsgs', 'chatLog']) {
    const el = $(id);
    if (!el) continue;
    if (state.web && w?.offline) el.dataset.off = w.text;
    else delete el.dataset.off;
  }
  if (statusSec.box?.isConnected) fill(statusSec.box, statusItems());
}
/** Settings → Status – the full status (where the schedules run, how many projects, the last search). */
const statusSec = { box: null };
function statusSettings() {
  statusSec.box = h('div', { class: 'stat-pop stat-list' }, statusItems());
  return h('div', { class: 'settings-sec status-settings' }, h('div', { class: 'set-title' }, 'Status'), statusSec.box, h('div', { class: 'set-sep' }));
}
const statusPop = { open: false, busy: false };
document.addEventListener('click', () => {
  if (!statusPop.open) return;
  statusPop.open = false;
  renderStatus();
});

// ---------- update badge (src/update-actions.js behind window.ccs) ----------
// Quiet on purpose: one chip in the top bar, a small popover on click – no modal, no system notification.
const upd = { status: null, open: false, busy: false, done: null, fail: null, stopped: false };
async function loadUpdate() {
  try {
    upd.status = await window.ccs.updateStatus();
  } catch {
    upd.status = null;
  }
  const s = upd.status;
  if (s?.result && !upd.done) upd.done = { ...s.result, restart: s.restart }; // updated earlier (another tab / reload)
  // an automatic update finished and this app / server already runs it – one quiet note per device and version
  const au = s?.auto;
  if (au?.updated?.to && au.updated.to === au.runs) {
    let seen = null;
    try {
      seen = localStorage.getItem('zb.autoUpdatedSeen');
      localStorage.setItem('zb.autoUpdatedSeen', au.updated.to);
    } catch {}
    if (seen !== au.updated.to) toast(`Updated to ${au.updated.to}`, 'ok');
  }
  renderUpdate();
  renderUpdAsk();
  if (s?.running && !upd.busy) setTimeout(loadUpdate, 3000); // another page runs it – follow until it ends
}
async function updateNow() {
  upd.busy = true;
  upd.fail = null;
  upd.open = true;
  renderUpdate();
  await new Promise((ok) => setTimeout(ok, 60)); // paint "Updating…" first (the update blocks the backend)
  let r;
  try {
    r = await window.ccs.runUpdate();
  } catch (e) {
    r = { ok: false, message: e.message };
  }
  upd.busy = false;
  if (r.ok) upd.done = r;
  else upd.fail = r;
  upd.open = true;
  renderUpdate();
}
async function dismissUpd() {
  const v = upd.status?.check?.latest;
  upd.open = false;
  if (v) await window.ccs.dismissUpdate(v);
  await loadUpdate();
}
async function restartUpd() {
  const r = await window.ccs.restartApp();
  if (r?.ok && r.kind === 'exit') {
    upd.stopped = true;
    upd.open = false;
  } else if (r?.local) toast('Restart domek.sh on the computer that runs it'); // a phone – not an error
  else if (!r?.ok) toast(r?.command ? `run on the server: ${r.command}` : `✗ ${r?.error || 'could not restart'}`, 'err');
  renderUpdate();
}
/**
 * the update stopped every old daemon / serve except a serve from before 120 with live sessions (its older code
 * may end them instead of putting them to sleep) – a warning and a button that stops it anyway.
 */
function oldServeWarning(risky, btn) {
  if (!Array.isArray(risky) || !risky.length || !window.ccs.stopOldProcesses) return [];
  const which = risky.map((p) => `pid ${p.pid}${p.port ? `, port ${p.port}` : ''}`).join('; ');
  return [
    h('p', { class: 'upd-warn' }, `⚠ An old domek serve still runs (${which}) with live sessions or runs. Its code is older than sleeping sessions – stopping it may end them. Finish what runs there first, or stop it now.`),
    h('div', { class: 'upd-actions' }, btn('danger', upd.stopping ? 'Stopping…' : 'Stop old server', stopOldServe, 'stops the old domek serve – its live sessions may end')),
  ];
}
async function stopOldServe() {
  if (upd.stopping) return;
  upd.stopping = true;
  renderUpdate();
  let r;
  try {
    r = await window.ccs.stopOldProcesses();
  } catch (e) {
    r = { ok: false, log: e.message };
  }
  upd.stopping = false;
  if (upd.done) upd.done = { ...upd.done, risky: r?.risky || [], log: [upd.done.log, r?.log].filter(Boolean).join('\n') };
  toast(r?.ok ? 'old domek serve stopped' : `✗ ${r?.log || 'could not stop it'}`, r?.ok ? undefined : 'err');
  renderUpdate();
}
function renderUpdate() {
  const s = upd.status;
  const c = s?.check;
  const restart = upd.done?.restart || s?.restart || { kind: 'none' };
  let chip = null;
  let body = null;
  const btn = (cls, text, fn, title) => h('button', { class: `btn ${cls}`, title, onclick: (e) => (e.stopPropagation(), fn()) }, text);
  const logBox = (log) => (log ? h('details', { class: 'upd-log' }, h('summary', {}, 'log'), h('pre', {}, log)) : null);
  if (upd.stopped) {
    chip = ['muted', null, 'server stopped – start domek serve again'];
  } else if (upd.busy || s?.running) {
    chip = ['run', 'pulse', 'Updating…'];
    body = [h('div', { class: 'upd-title' }, 'Updating domek.sh…'), h('p', { class: 'dim' }, 'Downloading and installing. The app may not respond for a moment.')];
  } else if (upd.done) {
    chip = ['ok', null, `updated to ${upd.done.version}`];
    let how;
    if (restart.kind === 'relaunch') how = [h('p', { class: 'dim' }, 'Restart the app to use the new version.'), h('div', { class: 'upd-actions' }, btn('primary', 'Restart', restartUpd))];
    else if (restart.kind === 'exit')
      how = [
        h('p', { class: 'dim' }, 'Restart stops this server – then start it again on the server: ', h('code', {}, 'domek serve')),
        h('div', { class: 'upd-actions' }, btn('primary', 'Stop server', restartUpd, 'ends domek serve; this page goes offline until it is started again')),
      ];
    else if (restart.kind === 'command') how = [h('p', { class: 'dim' }, 'Restart the service on the server:'), h('pre', { class: 'upd-cmd' }, restart.command)];
    else how = [h('p', { class: 'dim' }, 'Restart domek to use the new version.')];
    const wn = window.zbWhatsNew && window.ccs.whatsNew ? h('div', { class: 'upd-actions' }, btn('ghost', "See what's new", () => ((upd.open = false), renderUpdate(), window.zbWhatsNew.open()), 'the release notes of domek.sh')) : null; // 176
    body = [h('div', { class: 'upd-title' }, `Updated to ${upd.done.version}`), ...how, wn, ...oldServeWarning(upd.done.risky, btn), logBox(upd.done.log)];
  } else if (upd.fail) {
    chip = ['err', null, 'update failed'];
    body = [
      h('div', { class: 'upd-title' }, 'The update failed'),
      h('pre', { class: 'upd-cmd' }, upd.fail.message || 'unknown error'),
      logBox(upd.fail.log),
      h('div', { class: 'upd-actions' }, btn('primary', 'Try again', updateNow), btn('ghost', 'Close', () => ((upd.fail = null), (upd.open = false), renderUpdate()))),
    ];
  } else if (s?.auto?.failed && s.auto.mode === 'auto') {
    // an automatic update failed – the old version runs on; tried again after a day
    const f = s.auto.failed;
    chip = ['err', null, 'update failed'];
    body = [
      h('div', { class: 'upd-title' }, 'The automatic update failed'),
      f.partial
        ? h('p', { class: 'upd-warn' }, `The update to ${f.version} stopped half-way: the new files are in place (${f.onDisk}), but a later step failed. Try again, or reinstall: curl -fsSL https://domek.sh | bash`)
        : h('p', { class: 'dim' }, `domek.sh ${f.version} could not be installed – you still have ${c?.current || s.auto.runs || 'the previous version'}, nothing changed. It tries again tomorrow.`),
      h('pre', { class: 'upd-cmd' }, f.message || 'unknown error'),
      logBox(f.log),
      h('div', { class: 'upd-actions' }, btn('primary', 'Try now', updateNow), btn('ghost', 'Hide', dismissAutoFail, 'hide this note (the next automatic try still happens)')),
    ];
  } else if (c?.available && !c.dismissed) {
    chip = ['accent', null, `${c.latest} available`];
    body = [
      h('div', { class: 'upd-title' }, `domek.sh ${c.latest} is available`),
      h('p', { class: 'dim' }, `You have ${c.current}.${s?.auto?.mode === 'auto' && s.auto.eligible ? ' It installs by itself once nothing runs.' : ''}`),
      h('div', { class: 'upd-actions' }, btn('primary', 'Update now', updateNow), btn('ghost', 'Dismiss', dismissUpd, 'hide until a newer version comes out')),
    ];
  }
  // the chip's place – the phone's top bar, or the tab bar of a wide window (no bar of its own there)
  const el = $('update');
  if (isPhone()) {
    if (el.parentNode !== $('topbar')) $('topbar').insertBefore(el, $('filesBtn'));
  } else if (el.parentNode !== $('updSlot')) $('updSlot').append(el);
  if (!chip) return fill(el);
  const [cls, dot, text] = chip;
  const pop = upd.open && body ? h('div', { class: 'upd-pop', onclick: (e) => e.stopPropagation() }, h('div', { class: 'upd-back' }, backBtn('upd')), body) : null;
  fill(
    $('update'),
    h('button', { id: 'updBadge', class: `chip ${cls} upd-chip`, title: 'domek.sh update', onclick: (e) => (e.stopPropagation(), (upd.open = !upd.open && !!body), renderUpdate()) }, dot ? h('i', { class: `dot ${dot}` }) : null, text),
    pop,
  );
  // a badge near the right edge (many chips, a narrow window): shift the popover left so it stays on screen
  if (pop) {
    const over = pop.getBoundingClientRect().right - (document.documentElement.clientWidth - 8);
    if (over > 0) pop.style.left = `${-over}px`;
  }
}
async function dismissAutoFail() {
  upd.open = false;
  try {
    await window.ccs.dismissAutoFailure?.();
  } catch {}
  await loadUpdate();
}

// ---------- automatic updates: the choice (asked once – the intro or a card), Settings → General → Updates ----------
// Kept on the server (~/.domek/config.json "updateMode"); changed only on the computer that runs domek.sh.
const canSetUpdMode = () => !!window.ccs.setUpdateMode && (!state.web || !!state.web.localRequest);
const UPD_MODES = [
  ['auto', 'Automatically', 'New versions install by themselves when nothing runs. Recommended.'],
  ['manual', 'Manually', 'A quiet note when one is out – you click Update.'],
];
/** Two radio cards; cur null = none picked yet. */
function updModeChoice(cur, onPick, disabled = false) {
  const box = h('div', { class: 'upd-modes', role: 'radiogroup', 'aria-label': 'Updates' });
  const draw = (v) =>
    fill(
      box,
      UPD_MODES.map(([m, title, text]) =>
        h('button', { type: 'button', role: 'radio', class: `upd-mode${v === m ? ' on' : ''}`, 'data-mode': m, 'aria-checked': v === m ? 'true' : 'false', disabled, onclick: () => (draw(m), onPick(m)) }, h('span', { class: 'upd-radio', 'aria-hidden': 'true' }), h('span', { class: 'upd-mode-txt' }, h('b', {}, title), h('span', { class: 'dim small' }, text))),
      ),
    );
  draw(cur);
  return box;
}
async function saveUpdMode(mode) {
  let r;
  try {
    r = await window.ccs.setUpdateMode(mode);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    toast(`✗ ${r?.error || 'could not save the update setting'}`, 'err');
    return false;
  }
  if (upd.status?.auto) upd.status.auto = { ...upd.status.auto, mode, ask: false };
  renderUpdAsk();
  renderUpdate();
  return true;
}
const updAsk = { pick: 'auto', saving: false };
/** The first-start question (an install made without a terminal, or an older install): a card, not a modal. */
function renderUpdAsk() {
  let el = document.getElementById('updAsk');
  const show = !!upd.status?.auto?.ask && canSetUpdMode() && !onb.el && !onb.parked;
  if (!show) return void el?.remove();
  if (!el) {
    el = h('div', { id: 'updAsk', class: 'upd-ask', role: 'group', 'aria-label': 'Updates' });
    document.body.append(el);
  }
  const save = async () => {
    updAsk.saving = true;
    renderUpdAsk();
    const ok = await saveUpdMode(updAsk.pick);
    updAsk.saving = false;
    if (ok) toast(updAsk.pick === 'auto' ? 'Automatic updates on' : 'Manual updates – a note shows when a new version is out', 'ok');
    renderUpdAsk();
  };
  fill(
    el,
    h('div', { class: 'upd-ask-top' }, brandLogo(22), h('b', {}, 'How should domek.sh update?')),
    updModeChoice(updAsk.pick, (m) => (updAsk.pick = m)),
    h('div', { class: 'upd-ask-acts' }, h('span', { class: 'dim small' }, 'Change it any time in Settings → General.'), h('button', { type: 'button', class: 'btn primary small upd-ask-save', disabled: updAsk.saving, onclick: save }, updAsk.saving ? 'Saving…' : 'Save')),
  );
}
/** Settings → General → Updates. */
function updatesSec() {
  const body = h('div', { class: 'upd-set-body' }, h('div', { class: 'hint' }, 'Reading…'));
  const sec = h('div', { class: 'settings-sec updates-settings' }, h('div', { class: 'set-title' }, 'Updates'), body, h('div', { class: 'set-sep' }));
  (async () => {
    let s = upd.status;
    try {
      s = await window.ccs.updateStatus();
      upd.status = s;
    } catch {}
    const a = s?.auto;
    // 176: the release notes from here too
    const wnLink = window.zbWhatsNew && window.ccs.whatsNew ? h('button', { type: 'button', class: 'linkish wn-set-link', onclick: () => (closeModal(), window.zbWhatsNew.open()) }, "What's new") : null;
    const ver = a?.runs ? h('div', { class: 'hint' }, `This is domek.sh ${a.runs}. `, wnLink) : null;
    if (!a) return fill(body, h('div', { class: 'hint' }, 'Update settings are not available here.'));
    if (!a.eligible) {
      const why =
        a.reason === 'dev'
          ? 'A developer checkout (git, on a branch): it does not install releases by itself – git pull, then Restart when the app asks.'
          : a.reason === 'source'
            ? 'Installed from a source archive without a release checksum, so it does not update by itself – reinstall once with curl -fsSL https://domek.sh | bash.'
            : 'This copy cannot update itself (started through npx or not installed) – install it with curl -fsSL https://domek.sh | bash.';
      return fill(body, h('div', { class: 'hint upd-set-dev' }, why), ver);
    }
    const can = canSetUpdMode();
    const status = h('div', { class: 'hint upd-set-status' });
    fill(
      body,
      updModeChoice(
        a.mode,
        async (m) => {
          if (await saveUpdMode(m)) fill(status, mark('check', m === 'auto' ? 'saved – new versions install by themselves when nothing runs' : 'saved – install new versions with the Update button'));
        },
        !can,
      ),
      a.mode ? null : h('div', { class: 'hint' }, 'Not chosen yet – manual until you pick.'),
      a.checkOn ? null : h('div', { class: 'hint warn' }, 'The daily check is off ("updateCheck": false) – no new version is found until it is on.'),
      can ? null : h('div', { class: 'hint' }, 'Change it on the computer that runs domek.sh – in the app, or: ', h('code', {}, 'domek update --mode auto')),
      ver,
      status,
    );
  })();
  return sec;
}

// the code on disk is newer than the running app / serve / daemon (domek update elsewhere, git pull) – a bar
// at the top: "domek.sh was updated – Restart" (snapshot.codeUpdate; not while the "updated to X" chip offers it)
const codeUpd = { restarting: false, hidden: null };
function renderCodeUpdate() {
  const cu = state.snap?.codeUpdate || null;
  let bar = document.getElementById('codeBar');
  if (codeUpd.restarting && state.web && !cu) return location.reload(); // the new serve answers – the new page too
  if (!cu || upd.done || codeUpd.hidden === cu.version) return void bar?.remove();
  if (!bar) {
    bar = h('div', { id: 'codeBar', class: 'code-bar', role: 'status' });
    document.body.append(bar);
  }
  const k = cu.restart?.kind || 'none';
  // 127 (P2-6): a phone may take the restart that brings the app back by itself (sessions sleep and wake); stopping
  // serve or a service command stays on the computer – no button that could only end in an error here
  const remote = !!state.web && !state.web.localRequest;
  const act =
    codeUpd.restarting
      ? h('span', { class: 'cb-wait' }, 'Restarting…')
      : remote && (k === 'exit' || k === 'command')
        ? h('span', { class: 'cb-wait' }, 'restart it on the computer')
      : k === 'command'
        ? h('code', { class: 'cb-cmd' }, cu.restart.command)
        : k === 'none'
          ? h('span', { class: 'cb-wait' }, 'restart domek to use it')
          : h('button', { class: 'btn primary small', title: k === 'exit' ? 'stops domek serve – start it again on the server' : 'sessions sleep and wake in the new version', onclick: restartCode }, k === 'exit' ? 'Stop server' : 'Restart');
  const ver = cu.version ? ` (${cu.version})` : '';
  fill(bar, h('i', { class: 'dot accent' }), h('span', { class: 'cb-text' }, `domek.sh was updated${ver} – restart to use the new version`), act, h('button', { class: 'btn ghost tiny cb-x', title: 'hide until the next update', onclick: () => ((codeUpd.hidden = cu.version), renderCodeUpdate()) }, '×'));
}
/**
 * 146 e2: the server's hello had no caps – its process runs code older than this page (read from disk live). A quiet
 * line at the top (not a dialog): messages are not confirmed until it is restarted. Gone once a newer server answers.
 */
const oldSrv = { on: false, hidden: false };
function renderOldServer(old) {
  if (typeof old === 'boolean') oldSrv.on = old;
  let bar = document.getElementById('oldSrvBar');
  if (!oldSrv.on || oldSrv.hidden) return void bar?.remove();
  if (!bar) {
    bar = h('div', { id: 'oldSrvBar', class: 'code-bar old-srv', role: 'status' });
    document.body.append(bar);
  }
  fill(
    bar,
    h('i', { class: 'dot warn' }),
    h('span', { class: 'cb-text', title: 'The domek.sh server process started before its code was updated – sent messages cannot be confirmed until it runs the new code.' }, 'Server runs older code – restart it'),
    h('button', { class: 'btn ghost tiny cb-x', title: 'hide', onclick: () => ((oldSrv.hidden = true), renderOldServer()) }, '×'),
  );
}
async function restartCode() {
  codeUpd.restarting = true;
  renderCodeUpdate();
  let r;
  try {
    r = await window.ccs.restartApp();
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (r?.ok && r.kind === 'exit') upd.stopped = true;
  if (!r?.ok) {
    codeUpd.restarting = false;
    // a phone asking for a restart only the computer can do → a plain note, not an error
    if (r?.local) toast('Restart domek.sh on the computer that runs it');
    else toast(r?.command ? `run on the server: ${r.command}` : `✗ ${r?.error || 'could not restart'}`, 'err');
  }
  renderCodeUpdate();
  renderUpdate();
}
// web UI: once the server runs the new code again (domek serve started anew / the service restarted – it no longer
// knows about the finished update), reload the page so it gets the new frontend too
setInterval(async () => {
  if (!state.web || !(upd.stopped || upd.done?.restart?.kind === 'command')) return;
  try {
    const s = await window.ccs.updateStatus();
    if (s && !s.result && !s.running) location.reload();
  } catch {} // still down
}, 5000);
// phone ↔ wide – the update chip changes its place, the warning its line
window.matchMedia('(max-width: 600px)').addEventListener('change', () => {
  renderUpdate();
  if (!state.snap) return;
  renderStatus();
  // 152: the phone's start / Overview (three sections + More) ↔ the desktop's cards
  if (state.proj) renderMain();
  renderAll(true);
});
document.addEventListener('click', () => {
  if (!upd.open) return;
  upd.open = false;
  renderUpdate();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && upd.open) {
    e.preventDefault(); // handled – the phone's Esc (closes the top layer) skips it
    upd.open = false;
    renderUpdate();
  }
});

/**
 * One state of a project's schedule (035) for the left column and the project's header – they never disagree, and
 * a project with nothing to run is never "active". Works on a sidebar row (counts, owner) and on the open project
 * (schedules[], isOwner, lock). key: none | off | on | other | stopped.
 */
const SCHED_BY = { daemon: 'the background service', serve: 'domek serve', app: 'the domek.sh app', tui: 'domek.sh in a terminal window' };
function schedState(p) {
  const list = Array.isArray(p.schedules) ? p.schedules : null;
  const total = list ? list.length : p.schedules || 0;
  const enabled = list ? list.filter((s) => s.enabled && !s.error).length : p.enabled || 0;
  const own = list ? !!p.isOwner : p.owner === 'this';
  const mode = list ? (p.isOwner ? null : p.lock?.mode || null) : p.owner && p.owner !== 'this' ? p.owner : null;
  // who really runs it, in plain words (was "schedule on" also after Start in background, "run by another window")
  const by = (mode === 'app' && !state.web ? 'another domek.sh window' : SCHED_BY[mode]) || (state.web ? 'another domek.sh process' : 'another domek.sh window');
  if (!total) return { key: 'none', tone: 'muted', label: 'no automations', title: 'Nothing scheduled in this project yet' };
  if (!enabled) return { key: 'off', tone: 'muted', label: total === 1 ? 'automation off' : 'all automations off', title: 'Every automation of this project is switched off' };
  if (own) {
    if (state.web) return { key: 'on', tone: 'ok', label: 'runs in domek serve', title: 'domek serve on the Mac runs this schedule' };
    const bg = !!state.snap?.daemon?.running;
    return { key: 'on', tone: 'ok', label: 'runs in this window', title: bg ? 'This window runs the schedule now – when you quit, the background service takes over' : 'This window runs the schedule – it stops when you quit (Start in background keeps it running)' };
  }
  if (mode) return { key: 'other', tone: 'info', label: `runs in ${by}`, title: `${by[0].toUpperCase()}${by.slice(1)} runs this schedule${p.lock?.pid ? ` (pid ${p.lock.pid})` : ''}` };
  return { key: 'stopped', tone: 'warn', label: 'schedule not running', title: 'No process runs this schedule right now' };
}

// ---------- sidebar ----------
/** "in 25m" · "in 3h" · "Mon" – the next run of a project, short (050: the left column; the full time in the tooltip). */
function shortNext(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = Math.round((t - now) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `in ${m}m`;
  if (m < 24 * 60) return `in ${Math.round(m / 60)}h`;
  return new Date(t).toLocaleDateString([], { weekday: 'short' });
}
/** "12m" · "3h" · "2d" since an ISO time (050: Recent – finished, so not a running clock like since()). */
function ago(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}
function togglePinProject(dir) {
  const cur = new Set(ux.getPref?.('pinnedProjects') || []);
  if (cur.has(dir)) cur.delete(dir);
  else cur.add(dir);
  ux.setPref?.('pinnedProjects', [...cur]);
  state.sig = null;
  renderSidebar();
}
/** Compact agent glyph for a nested session row inside its project (no redundant project square). */
function treeAgentPill(a) {
  const isRun = a.type === 'run';
  const ag = isRun ? 'run' : a.agent in AGENT_ICON ? a.agent : 'claude';
  const [ic, label] = isRun ? ['', 'Automation run'] : AGENT_ICON[ag];
  return h(
    'span',
    { class: `tree-ag agent-${ag}`, title: label, 'aria-hidden': 'true' },
    isRun ? I('clock', 10) : ic === '$' ? I('terminal', 10) : ic,
  );
}
function isActiveSelected(a) {
  return curTab().key === tabKey({ ...a, id: a.runId }) || (a.type === 'run' && curTab().key === `run:${a.dir}:${a.runId}`);
}
function treeSessionRow(a, { showProject = false, asst = false, home = false } = {}) {
  const on = isActiveSelected(a);
  // 170 (asst): a conversation of the Assistant under the Inbox – it opens through openAssistant (its strip, its
  // drafts), no rename (renameSession takes projects only); 177: End like a project's session (the list holds open
  // conversations only – an ended one leaves it)
  const tg = a.runId && !asst && !home ? { dir: a.dir, ref: a.runId, title: plainTitle(a.title) } : null;
  const endOk = endable(a) && (!asst || a.open !== false);
  const r = renameBtn(tg, 'side-ren');
  const e = endOk ? endBtn(a) : null;
  const actsEl = r || e ? h('span', { class: 'row-acts' }, r, e) : null;
  const unread = unreadOf(a);
  const stLabel = window.zbCalm.sessState(a.state, { unread })?.label || a.state;
  // 160: one line – the dot says the state (151 colours); the word only where you are needed (waiting for you, no
  // terminal), the rest in the tooltip
  const showStateWord = a.state === 'waiting' || a.state === 'detached';
  // 185: a branch – indented under its parent (zbSideTree.nestBranches); without its parent in the list: "from: …"
  const depth = a.branchDepth || 0;
  const from = !depth && a.parent ? branchParentTitle(a) : '';
  const row = h(
    'div',
    {
      class: `side-row tree-sess st-${a.state}${on ? ' sel' : ''}${endOk ? ' has-end' : ''}${asst ? ' asst-sess' : ''}${home ? ' home-run' : ''}${asst && a.current ? ' asst-current' : ''}${depth ? ' tree-branch' : ''}${a.parent ? ' is-branch' : ''}`,
      ...(depth ? { style: `--bd:${depth}`, 'data-depth': String(depth) } : {}),
      ...kbRow(`tsess:${a.type}:${a.dir}:${a.runId || a.pty || a.title}`),
      'data-type': a.type,
      'data-state': a.state,
      ...(asst ? { 'data-chat': a.runId } : {}),
      title: asst ? `${plainTitle(a.title)}\nAssistant · ${a.state === 'ended' ? 'ended – a message continues it' : stLabel}` : `${plainTitle(a.title)}\n${a.project} · ${TYPE_TXT[a.type] || a.type} · ${stLabel}`,
      onclick: () => (asst ? openAssistant({ chatId: a.runId }) : openActive(a)),
      ...holdToRename(tg, rowMenu(a, tg, endOk), () => sessMenuItems(a, tg, endOk)), // 183: right-click – Mark as unread · Rename · End
    },
    depth ? h('span', { class: 'tree-branch-mark', 'aria-hidden': 'true' }, '↳') : null,
    stateMark(a.state, { unread, dotOnly: true }),
    asst ? h('span', { class: 'tree-ag agent-asst', title: 'Assistant', 'aria-hidden': 'true' }, I('sparkle', 10)) : treeAgentPill(a),
    h(
      'span',
      { class: 'tree-sess-main' },
      h('span', { class: 'tree-sess-title' }, plainTitle(a.title)),
      showProject || showStateWord || a.origin || from
        ? h(
            'span',
            { class: 'tree-sess-meta' },
            // 160: the short word – the title keeps its room ("waiting for you" whole in the tooltip)
            showStateWord ? h('span', { class: `st-txt ss ${window.zbCalm.sessState(a.state, { unread })?.cls || ''}` }, a.state === 'waiting' ? 'waiting' : stLabel) : null,
            showProject && a.project ? h('span', { class: 'tree-sess-proj' }, a.project) : null,
            from ? h('span', { class: 'tree-sess-from', title: `Branched from “${from}”` }, `from: ${from}`) : null,
            originTag(a.origin, 'small'),
          )
        : null,
    ),
    h('span', { class: 'side-time', 'data-since': sinceOf(a) }),
    actsEl,
  );
  return tickTimes(withSig(row, { ...a, lastAt: null }, on, showProject, unread));
}
/** 160: the arrow's place in a row without one – every icon and name of the left column in one line. */
const chevSlot = () => h('span', { class: 'tree-chev slot', 'aria-hidden': 'true' });
/** 160: a long project name cut in the middle (its end stays: "apkadoplano…dowania"); the whole name in the tooltip. */
function projNameParts(name) {
  const s = String(name || '');
  if (s.length <= 18) return [h('span', { class: 'pn-a' }, s)];
  return [h('span', { class: 'pn-a' }, s.slice(0, -6)), h('span', { class: 'pn-b' }, s.slice(-6))];
}
/**
 * 160: one sign at the right of a project row, the most important only: a broken folder / config > a session waiting
 * for you > something working > failed automation runs (7 days) > schedule not running > the next run. Warnings and
 * the rest – the row's tooltip.
 */
function projSignal({ bad, sub, urgent, working, en, stopped, next }) {
  if (bad) return h('span', { class: 'p-sig sig-bad', 'aria-label': sub }, I('error', 13));
  if (urgent) return h('span', { class: 'p-sig sig-wait', 'aria-label': `${urgent} waiting for you` }, h('i', { class: 'sig-dot' }), urgent > 1 ? String(urgent) : null);
  if (working) return h('span', { class: 'p-sig sig-run', 'aria-label': `${working} working` }, h('i', { class: 'run-dot' }));
  if (en) return h('span', { class: 'p-sig sig-err', 'aria-label': `${en} failed in the last 7 days` }, I('close', 11), String(en));
  if (stopped) return h('span', { class: 'p-sig sig-stop', 'aria-label': sub }, I('pause', 12));
  // the text is put in after the signature (tickTimes): "in 5m" → "in 4m" does not rebuild the row
  if (next) return h('span', { class: 'pnext', 'data-next': next });
  return null;
}
function renderSidebar() {
  const ps = state.snap?.projects || [];
  $('pcount').textContent = ps.length ? String(ps.length) : '';
  $('projFilterWrap')?.classList.toggle('hidden', projCollapsed || ps.length < 6);
  $('projSec')?.classList.toggle('collapsed', projCollapsed);
  $('projToggle')?.setAttribute('aria-expanded', projCollapsed ? 'false' : 'true');
  if (!ps.length) {
    return fill(
      $('projects'),
      h(
        'div',
        { class: 'side-empty' },
        h('div', { class: 'dim' }, 'No projects yet.'),
        h('button', { type: 'button', class: 'btn ghost small side-add-cta', onclick: () => (setDrawer(false), addFolder()) }, I('plus', 14), 'Add project folder'),
      ),
    );
  }
  if (projCollapsed) return fill($('projects'));
  const pinned = new Set(ux.getPref?.('pinnedProjects') || []);
  const q = projFilterText.trim().toLowerCase();
  // the projects active in the last 7 days (+ the selected one, live / open sessions, the Inbox, ★…); the rest
  // under "Show more (N)" – a filter text searches all of them (desktop/renderer/project-split.js)
  // 172: alphabetical, the same order collapsed, expanded, filtered – a state change never moves a row
  const act = state.act;
  const seen = window.zbProjSplit?.seenFromActivity(act);
  // 188: projects with sessions under them (the same rows the tree draws: Active without the home ones) go on top
  const withSessions = new Set((act?.active || []).filter((a) => !a.home && a.dir).map((a) => a.dir));
  const ordered = window.zbProjSplit ? window.zbProjSplit.order(ps, { withSessions }) :[...ps].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
  const cut = window.zbProjSplit
    ? window.zbProjSplit.split(ordered, {
        now: Date.now(),
        selected: state.dir,
        live: new Set((act?.active || []).map((a) => a.dir).filter(Boolean)),
        inbox: new Set(act?.inboxDirs || []),
        pinned,
        seen,
        query: q,
        expanded: !!ux.getPref?.('projShowAll'),
      })
    : { list: ordered.filter((p) => !q || p.name.toLowerCase().includes(q) || p.dir.toLowerCase().includes(q)), more: 0, expanded: false };
  // 151 e2: the drawer scrolled – a project that just got busy does not jump to the top under the finger
  const projC = calmRows('side:projects', $('sidebar'), `${q}|${cut.expanded}|${[...pinned].join('|')}`, cut.list, (p) => p.dir);
  const list = projC.map((x) => x.item);
  const treeMode = isByProject();
  const tree = treeMode
    ? window.zbSideTree.groupByProject((act?.active || []).filter((a) => !a.home), {
        now: Date.now(),
        selected: state.dir,
        expandedMap: sideTreeOpen,
        visibleDirs: list.map((p) => p.dir),
      })
    : null;
  const moreRow = cut.more
    ? withSig(
        h(
          'div',
          {
            class: 'proj proj-more-row',
            ...kbRow('proj:more'),
            'aria-expanded': cut.expanded ? 'true' : 'false',
            title: cut.expanded ? 'Show only the projects active in the last 7 days' : 'Projects with no activity in the last 7 days',
            onclick: () => {
              ux.setPref?.('projShowAll', !cut.expanded);
              state.sig = null;
              renderSidebar();
            },
          },
          treeMode ? chevSlot() : null,
          h('span', { class: `sq more-sq${cut.expanded ? ' open' : ''}` }, I('chevron-down', 13)),
          h('span', { class: 'pmeta' }, h('span', { class: 'pname' }, cut.expanded ? 'Show less' : `Show more (${cut.more})`)),
        ),
      )
    : null;
  // every project at once – the start screen
  const allRow = withSig(
    h(
      'div',
      { class: `proj all-proj${tabs.active === 'all' ? ' sel' : ''}`, ...kbRow('proj:all'), title: 'Next runs, results and history of every project', onclick: () => (setDrawer(false), activateTab('all')) },
      treeMode ? chevSlot() : null,
      h('span', { class: 'sq all-sq' }, I('grid', 13)),
      h('span', { class: 'pmeta' }, h('span', { class: 'pname' }, 'All projects')),
    ),
    treeMode,
  );
  // render() runs every refresh while something runs – rows that did not change stay the same nodes (patchKids):
  // their run dot does not restart its pulse and the drawer scrolled by a finger is not rebuilt under it
  const orphanBlock =
    tree && tree.orphans.length
      ? h(
          'div',
          { class: 'tree-orphans', 'data-patch': 'tree:orphans' },
          h('div', { class: 'tree-subhead' }, 'Other active'),
          tree.orphans.map((a) => treeSessionRow(a, { showProject: true })),
        )
      : null;
  patchKids($('projects'), [
    q ? null : allRow,
    list.length
      ? list.map((p) => {
          const bad = !p.exists || p.configError;
          const wn = p.recent ? p.recent.warning : p.warning;
          const en = p.recent ? p.recent.error : p.error;
          const tally = [wn && `${wn} with warnings`, en && `${en} failed`].filter(Boolean).join(', ');
          const lp = p.lastProblem;
          // 160: what the counts said lives in the row's tooltip; the row shows one sign at most (projSignal)
          const runsTip = [p.active ? `${p.active} running now` : '', tally ? `Automation runs in the last 7 days: ${tally}` : '', lp ? `Latest – ${lp.name}${lp.startedAt ? ` (${relTime(lp.startedAt)})` : ''}: ${errShort(lp.summary) || (lp.status === 'error' ? 'failed' : 'finished with a warning')}` : ''].filter(Boolean).join('\n');
          if (p.pending) {
            return withSig(
              h(
                'div',
                { class: 'proj pending', ...kbRow(`proj:${p.dir}`), title: `${p.name}\n${p.dir}\nFound on disk – needs your approval`, onclick: () => approveDlg(p) },
                treeMode ? chevSlot() : null,
                h('span', { class: 'sq', bg: swatch(p.name) }, p.name.slice(0, 1).toUpperCase()),
                h('span', { class: 'pmeta' }, h('span', { class: 'pname' }, ...projNameParts(p.name))),
                h('span', { class: 'p-sig sig-approve', 'aria-label': 'Needs approval' }, I('warning', 13)),
              ),
              p,
              treeMode,
            );
          }
          const ss = schedState(p);
          const sub = !p.exists ? 'folder missing' : p.configError ? 'invalid config' : ss.key === 'stopped' ? ss.label : '';
          const next = !sub && (ss.key === 'on' || ss.key === 'other') && p.next ? shortNext(p.next) : '';
          const isPin = pinned.has(p.dir);
          const g = tree ? tree.byDir.get(p.dir) || null : null;
          const hasSessions = !!(g && g.items.length);
          const isExpanded = !!(g && g.expanded);
          const pill = hasSessions && !isExpanded ? window.zbSideTree.summaryPill(g) : null;
          const signal = projSignal({ bad, sub, urgent: g?.urgent || 0, working: (g?.working || 0) + (p.active || 0), en, stopped: ss.key === 'stopped', next: next ? p.next : '' });
          const toggleBtn =
            treeMode && hasSessions
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: `tree-chev${isExpanded ? ' open' : ''}`,
                    title: isExpanded ? 'Collapse sessions' : `Expand ${g.items.length} session${g.items.length === 1 ? '' : 's'}`,
                    'aria-label': isExpanded ? `Collapse sessions of ${p.name}` : `Expand sessions of ${p.name}`,
                    'aria-expanded': isExpanded ? 'true' : 'false',
                    onclick: (e) => {
                      e.stopPropagation();
                      sideTreeOpen[p.dir] = !isExpanded;
                      renderSidebar();
                    },
                  },
                  I('chevron-down', 11),
                )
              : treeMode
                ? chevSlot()
                : null;
          const quickNewBtn = treeMode
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn ghost tiny tree-add-btn',
                  title: `New session in ${p.name}`,
                  'aria-label': `New session in ${p.name}`,
                  onclick: (e) => {
                    e.stopPropagation();
                    selectProject(p.dir);
                    sessionDlg();
                  },
                },
                I('plus', 12),
              )
            : null;
          const row = h(
            'div',
            {
              class: `proj${isPin ? ' pinned' : ''}${bad ? ' is-bad' : ''}${p.dir === state.dir && sideProjSel() ? ' sel' : ''}${hasSessions ? ' has-tree' : ''}${isExpanded ? ' tree-open' : ''}`,
              ...kbRow(`proj:${p.dir}`),
              'data-dir': p.dir,
              title: [
                p.name,
                p.dir,
                sub ? `⚠ ${sub}` : '',
                ss.title,
                p.nextLabel && (ss.key === 'on' || ss.key === 'other') ? `Next run: ${p.nextLabel}` : '',
                pill ? `Sessions: ${pill.text}${g.items.length > 1 ? ` (${g.items.length} in all)` : ''}` : '',
                runsTip,
                'Right-click to pin',
              ]
                .filter(Boolean)
                .join('\n'),
              onclick: () => selectProject(p.dir),
              oncontextmenu: (ev) =>
                ctxMenu(ev, [
                  [menuItem(isPin ? 'Unpin project' : 'Pin project to top'), () => togglePinProject(p.dir)],
                  [menuItem('New session…'), () => (selectProject(p.dir), sessionDlg())],
                  [menuItem('Remove from domek.sh…', 'Files stay on disk'), () => hideProjectDlg(p)],
                ]),
            },
            toggleBtn,
            h('span', { class: 'sq', bg: swatch(p.name) }, p.name.slice(0, 1).toUpperCase()),
            h(
              'span',
              { class: 'pmeta' },
              h(
                'span',
                { class: 'pname' },
                isPin ? h('span', { class: 'pin-dot', title: 'Pinned' }, '★ ') : null,
                ...projNameParts(p.name),
                // 160: a folded project's sessions – a quiet number by its name (what they do: the sign / the tooltip)
                pill ? h('span', { class: 'p-n', 'aria-label': `${g.items.length} session${g.items.length === 1 ? '' : 's'}: ${pill.text}` }, String(g.items.length)) : null,
              ),
            ),
            signal,
            quickNewBtn,
          );
          if (!treeMode) return tickTimes(withSig(row, p, isPin));
          const signedRow = tickTimes(withSig(row, p, isPin, isExpanded, pill));
          if (!isExpanded || !hasSessions) return calmLists.delete(`side:tree:${p.dir}`), signedRow; // opened again: its rows as they are

          // 164: every open session of the project, in its fixed order (newest started on top) – no "older idle" fold
          return [
            signedRow,
            h(
              'div',
              { class: 'proj-tree-kids', 'data-patch': `tree:${p.dir}` },
              calmRows(`side:tree:${p.dir}`, $('sidebar'), '', g.items, (a) => `${a.type}:${a.runId || a.pty || a.title}`).map((x) => calmGone(treeSessionRow(x.item), x.gone)),
            ),
          ];
        })
      : h('div', { class: 'side-empty dim' }, 'No matching projects'),
    orphanBlock,
    moreRow,
  ]);
  calmPill($('sidebar'));
}

/** The project's rarely used actions behind "⋯" (035: they were two unexplained buttons, "Command…" and "Hide"). */
/** A "⋯" menu item: its name (+ key) and one line of what it does. */
const menuItem = (title, sub, key) => h('span', { class: 'mi' }, h('span', { class: 'mi-title' }, title, key ? h('kbd', {}, key) : null), sub ? h('span', { class: 'mi-sub' }, sub) : null);
/** 063 E: the "⋯" menu of an automation row (and its right click) – the keys act on the selected one, as before. */
function taskMenuItems(s, dir = state.dir) {
  // 173 e2: the Inbox's automations – no Improve (a session in a project) and no Duplicate (into a project)
  const home = !!projOf(dir)?.home;
  return [
    [menuItem('Edit…', 'Name, schedule, prompt, agent', 'e'), () => taskDialog(s.id, { dir })],
    ...(home
      ? []
      : [
          [menuItem('Improve with Claude…', 'A session that reads its recent runs and errors', 'i'), () => improveTask(s)],
          [menuItem('Duplicate…', 'A disabled copy, here or in another project', 'D'), () => taskDialog(s.id, { clone: true })],
        ]),
    [h('span', { class: 'mi danger' }, h('span', { class: 'mi-title' }, 'Delete…', h('kbd', {}, 'd')), h('span', { class: 'mi-sub' }, 'From domek.json – its history stays')), () => deleteTaskDlg(s, dir)],
  ];
}
function projMoreBtn(p) {
  const item = menuItem;
  return h(
    'button',
    {
      class: 'btn ghost icon proj-more',
      title: 'Project actions',
      'aria-label': 'Project actions',
      'aria-haspopup': 'menu',
      onclick: (e) =>
        ctxMenu(e, [
          [item('Project settings…', `Runs use “${p.command}” · where automations are kept`, 'c'), () => projectDialog({ edit: true, dir: p.dir, command: p.command })],
          // 169: the project's Timeline – the lower part of the Overview: scrolls to it
          ...(window.zbTimeline ? [[item('Timeline', 'Scroll to what happened here – conversations, runs and commits, day by day'), () => openTimeline(p.dir)]] : []),
          // the main agent – check domek, Apply and Discuss run on it
          ...mainAgentItems(p, item),
          // the project folder in Finder (desktop, and the web page on the server machine)
          ...(canReveal() ? [[item(revealLabel(true), tilde(p.dir)), () => fileAction(window.ccs.revealFile, p.dir, '')]] : []),
          // what each agent sees here (read only)
          ...(window.ccs.contextStatus ? [[item('Agent context', 'What Claude, Hermes and agy see here – instructions, skills, MCP'), () => openContext(p.dir)]] : []),
          [item('Remove from domek.sh…', 'Stops its schedule; files stay on disk', 'x'), () => hideProjectDlg(p)],
        ]),
    },
    I('more'),
  );
}

// ---------- 110: the first start – onboarding (agent → first folder → how to use it) and the empty home ----------
// A layer over the app (not a dialog: the folder picker and the agent installer open their own dialogs above it). It
// shows once, while there are no projects; "Skip intro", "Start using domek.sh" or the first project ends it for good
// (localStorage), after that an empty list gets the empty home below.
const ONB_KEY = 'zb.onboarded';
const BRAND_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="bg-app-b" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1e2127"/><stop offset="1" stop-color="#0f1115"/></linearGradient><radialGradient id="gl-app-b" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#eea87c" stop-opacity=".28"/><stop offset="1" stop-color="#eea87c" stop-opacity="0"/></radialGradient></defs><rect width="64" height="64" rx="14.5" fill="url(#bg-app-b)"/><rect x=".6" y=".6" width="62.8" height="62.8" rx="13.9" fill="none" stroke="#fff" stroke-opacity=".09" stroke-width="1.2"/><ellipse cx="32" cy="42" rx="17" ry="11.5" fill="url(#gl-app-b)"/><path d="M12.5 31.5 L29.6 17 Q32 15 34.4 17 L51.5 31.5" fill="none" stroke="#eeedea" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/><rect x="22.2" y="36.1" width="6.6" height="10.8" rx="3.3" fill="#eea87c"/><rect x="35.2" y="36.1" width="6.6" height="10.8" rx="3.3" fill="#eea87c"/></svg>';
// 16–26 px – the bolder master of the logo
const BRAND_SVG_SMALL =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="bg-sm-bs" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1e2127"/><stop offset="1" stop-color="#0f1115"/></linearGradient><radialGradient id="gl-sm-bs" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#eea87c" stop-opacity=".28"/><stop offset="1" stop-color="#eea87c" stop-opacity="0"/></radialGradient></defs><rect width="64" height="64" rx="14.5" fill="url(#bg-sm-bs)"/><rect x=".6" y=".6" width="62.8" height="62.8" rx="13.9" fill="none" stroke="#fff" stroke-opacity=".09" stroke-width="1.2"/><ellipse cx="32" cy="42" rx="17" ry="11.5" fill="url(#gl-sm-bs)"/><path d="M11 32 L29.2 16.6 Q32 14.4 34.8 16.6 L53 32" fill="none" stroke="#eeedea" stroke-width="6.4" stroke-linecap="round" stroke-linejoin="round"/><rect x="20.2" y="36.75" width="8.6" height="12.5" rx="4.3" fill="#eea87c"/><rect x="35.2" y="36.75" width="8.6" height="12.5" rx="4.3" fill="#eea87c"/></svg>';
/** The domek.sh mark – “Peek” (a constant SVG – no user data in it). */
function brandLogo(size = 56) {
  const s = h('span', { class: 'brand-mark' });
  s.innerHTML = size <= 26 ? BRAND_SVG_SMALL : BRAND_SVG;
  s.style.width = s.style.height = `${size}px`;
  return s;
}
const onboarded = () => {
  try {
    return !!localStorage.getItem(ONB_KEY);
  } catch {
    return true;
  }
};
const markOnboarded = () => {
  try {
    localStorage.setItem(ONB_KEY, String(Date.now()));
  } catch {}
};
const onb = { el: null, step: 1, parked: false, pill: null };
/** After every snapshot: open the intro on a fresh install, move on from step 2 once the first folder is added. */
function onbSync() {
  if (state.screenshot) return;
  const n = state.snap?.projects?.length || 0;
  if (onb.parked) return; // an agent's sign-in / installer runs in a terminal tab – the intro comes back after it
  if (!onb.el) {
    if (n) markOnboarded();
    else if (!onboarded()) openOnboarding(1);
    return;
  }
  if (onb.step === 2 && n) {
    markOnboarded();
    onbGo(3);
  }
}
function onbKeys(e) {
  if (!onb.el || modalOpen()) return;
  if (e.key === 'Escape') return void (e.preventDefault(), closeOnboarding());
  // the app's one-key shortcuts (n, t, a…) stay behind the intro; Tab / Enter / Space on its buttons still work
  if (!e.target?.closest?.('input, textarea')) e.stopPropagation();
}
function openOnboarding(step = 1) {
  if (!onb.el) {
    onb.el = h('div', { id: 'onboard', class: 'onb', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Welcome to domek.sh' });
    document.body.append(onb.el);
    window.addEventListener('keydown', onbKeys, true);
  }
  onbGo(step);
  renderUpdAsk(); // the intro asks about updates itself
}
/** Steps aside for the agent's terminal (it opens as a tab under the intro); a pill brings the intro back. */
function parkOnboarding() {
  if (!onb.el) return;
  window.removeEventListener('keydown', onbKeys, true);
  onb.el.remove();
  onb.el = null;
  onb.parked = true;
  onb.pill?.remove();
  onb.pill = h('button', { type: 'button', class: 'onb-resume', onclick: resumeOnboarding }, brandLogo(22), 'Continue the intro');
  document.body.append(onb.pill);
}
function resumeOnboarding() {
  onb.pill?.remove();
  onb.pill = null;
  if (!onb.parked) return;
  onb.parked = false;
  openOnboarding(onb.step);
}
function closeOnboarding() {
  markOnboarded();
  learnAuto('welcome'); // the intro = the first lesson
  onb.parked = false;
  onb.pill?.remove();
  onb.pill = null;
  window.removeEventListener('keydown', onbKeys, true);
  const el = onb.el;
  onb.el = null;
  renderUpdAsk(); // skipped before the updates question – the card asks
  if (!el) return;
  el.classList.add('leaving');
  setTimeout(() => el.remove(), 220);
}
/** Ends the intro, then does what the button says (a session, an automation, the Inbox…). */
const onbThen = (fn) => () => (closeOnboarding(), fn());
function onbGo(step) {
  onb.step = step;
  if (!onb.el) return;
  const names = ['Agent', 'Project', 'Get going'];
  const progress = h(
    'ol',
    { class: 'onb-steps', 'aria-label': `Step ${step} of 3` },
    names.map((t, i) => h('li', { class: i + 1 < step ? 'done' : i + 1 === step ? 'on' : null }, h('span', { class: 'onb-dot' }, i + 1 < step ? I('check', 12) : String(i + 1)), h('span', { class: 'onb-step-name' }, t))),
  );
  const body = step === 1 ? onbAgent() : step === 2 ? onbFolder() : onbUse();
  fill(
    onb.el,
    h(
      'div',
      { class: 'onb-card' },
      h('div', { class: 'onb-top' }, h('div', { class: 'onb-brand' }, brandLogo(26), h('b', { class: 'brand-word' }, 'domek', h('span', { class: 'brand-tld' }, '.sh'))), h('button', { type: 'button', class: 'linkish onb-skip', onclick: closeOnboarding }, 'Skip intro')),
      progress,
      h('div', { class: `onb-body onb-s${step}` }, body),
    ),
  );
  requestAnimationFrame(() => onb.el?.querySelector('.onb-body .btn.primary')?.focus());
}
/** Step 1: is there an agent to run? Ready → on; missing → its official installer (051); signed out → sign in. */
function onbAgent() {
  const box = h('div', { class: 'onb-pane' });
  let checked = false;
  const draw = () => {
    if (!box.isConnected && checked) return;
    const list = agentsInfo.list;
    const ready = (list || []).filter((a) => a.state === 'ready');
    const next = (label = 'Continue', cls = 'primary') => h('button', { type: 'button', class: `btn ${cls} onb-next`, onclick: () => onbGo(2) }, label, cls === 'primary' ? I('enter', 15) : null);
    const acts = [];
    if (!list || ready.length) acts.push(next());
    else {
      const out = list.find((a) => a.state === 'signed-out');
      const a = out || list.find((x) => x.id === 'claude') || list[0];
      const name = AGENT_NAMES[a.id] || a.id;
      // the sign-in / installer runs in a terminal tab of the app: the intro steps aside and comes back when it ends
      acts.push(h('button', { type: 'button', class: 'btn primary onb-agent-act', onclick: () => (parkOnboarding(), agentSetup(out ? 'login' : 'install', a, () => loadAgents(true).then(draw))) }, I(out ? 'enter' : 'download', 15), out ? `Sign in to ${name}…` : `Install ${name}…`));
      acts.push(next('Later', 'ghost'));
    }
    const rows = list
      ? list.map((a) => {
          const [ic, label, cls] = AGENT_STATE[a.state] || AGENT_STATE.missing;
          return h('div', { class: `onb-agent ${cls}` }, h('span', { class: `onb-ag-ic ag-${a.id}` }, agentLetter(a.id)), h('div', { class: 'onb-ag-name' }, h('b', {}, AGENT_NAMES[a.id] || a.id), a.version ? h('span', { class: 'dim small' }, a.version) : null), h('span', { class: `onb-badge ${cls}` }, I(ic, 13), label));
        })
      : [h('div', { class: 'onb-agent dim' }, checked ? 'Could not check the agents here – later: Settings → Agents.' : 'Looking for agents on this machine…')];
    fill(
      box,
      h('div', { class: 'onb-eyebrow' }, 'Welcome to domek.sh'),
      h('h1', {}, ready.length ? 'Your agent is ready' : 'First, an AI agent'),
      h('p', { class: 'onb-lead' }, 'domek.sh is a home for coding agents – Claude Code, Hermes Agent, Google Antigravity. They do the work in your folders; domek.sh keeps them running, on schedule and in one place.'),
      h('div', { class: 'onb-agents' }, rows),
      h('div', { class: 'onb-acts' }, acts),
    );
  };
  draw();
  loadAgents().then(() => ((checked = true), draw()), () => ((checked = true), draw()));
  return box;
}
/** Step 2: the first project folder – the folder picker (024) or one found on this machine. */
function onbFolder() {
  return h(
    'div',
    { class: 'onb-pane' },
    h('h1', {}, 'Add your first project'),
    h('p', { class: 'onb-lead' }, 'A project is any folder you work in – a repo, a notes folder, a website. Agents work there, and its automations are kept in it. Nothing leaves your machine.'),
    h('div', { class: 'onb-acts' }, h('button', { type: 'button', class: 'btn primary onb-add', onclick: addFolder }, I('folder', 15), 'Choose a folder…'), h('button', { type: 'button', class: 'btn ghost', onclick: () => onbGo(1) }, 'Back'), h('button', { type: 'button', class: 'linkish onb-later', onclick: () => onbGo(3) }, 'Later')),
    suggestedList(),
  );
}
/** Step 3: how to use it – one line and one button each. */
function onbUse() {
  const has = !!(state.snap?.projects || []).length;
  // automatic or manual updates – asked here once (Automatically preselected); saved by "Start using domek.sh"
  const askUpd = !!upd.status?.auto?.ask && canSetUpdMode();
  const row = (ic, title, text, btn, fn) => h('div', { class: 'onb-use' }, h('span', { class: 'onb-use-ic' }, I(ic, 18)), h('div', { class: 'onb-use-txt' }, h('b', {}, title), h('span', { class: 'dim' }, text)), btn ? h('button', { type: 'button', class: 'btn ghost small', onclick: onbThen(fn) }, btn) : null);
  return h(
    'div',
    { class: 'onb-pane' },
    h('h1', {}, has ? 'You are all set' : 'How domek.sh works'),
    h('p', { class: 'onb-lead' }, 'Four things to know – everything else is in the menus.'),
    h(
      'div',
      { class: 'onb-uses' },
      row('chat', 'Work with an agent', 'A live session with Claude Code or Hermes in your project – here and on your phone.', has ? 'New session' : null, () => sessionDlg()),
      row('clock', 'Automate it', 'Tell an agent what to do and when. It runs on schedule, also with the window closed.', has ? 'New automation' : null, () => newMenu()),
      row('inbox', 'Answer in the Inbox', 'When an agent needs you – an approval, a question – it waits in the Inbox.', 'Open Inbox', () => openTab({ type: 'inbox', title: 'Inbox' })),
      window.ccs.pairingInfo ? row('phone', 'Take it with you', 'Pair your phone to follow and answer from anywhere.', 'Connect phone', () => connectPhoneDlg()) : null,
    ),
    askUpd ? h('div', { class: 'onb-upd' }, h('div', { class: 'onb-upd-title' }, I('download', 15), h('b', {}, 'Updates')), updModeChoice(updAsk.pick, (m) => (updAsk.pick = m))) : null,
    h('div', { class: 'onb-acts' }, h('button', { type: 'button', class: 'btn primary onb-done', onclick: async () => (askUpd && (await saveUpdMode(updAsk.pick)), closeOnboarding()) }, 'Start using domek.sh'), has ? null : h('button', { type: 'button', class: 'btn ghost', onclick: () => onbGo(2) }, 'Back')),
  );
}
/** No projects (after the intro): the mark, one sentence, one main action and the folders found on this machine. */
function emptyHome() {
  return h(
    'div',
    { class: 'empty-home' },
    brandLogo(64),
    h('h2', {}, 'No projects yet'),
    h('p', {}, 'Add a folder you work in. Agents run there, automations keep it going while you are away, and anything that needs you lands in the Inbox.'),
    h('div', { class: 'onb-acts' }, h('button', { type: 'button', class: 'btn primary', onclick: addFolder }, I('plus', 15), 'Add project folder'), h('button', { type: 'button', class: 'btn ghost', onclick: () => openOnboarding(1) }, 'Show the intro')),
    suggestedList(),
  );
}
/** "Found on this machine": up to 5 suggested project folders, one click adds one. */
function suggestedList() {
  const sugWrap = h('div', { class: 'onb-sug' });
  if (window.ccs.suggestedProjects) {
    window.ccs
      .suggestedProjects()
      .then((r) => {
        const list = (r?.projects || r?.dirs || []).slice(0, 5);
        if (!list.length || !sugWrap.isConnected) return;
        fill(
          sugWrap,
          h('div', { class: 'dim small onb-sug-title' }, 'Detected on this machine'),
          h(
            'div',
            { class: 'onb-sug-list' },
            list.map((d) => {
              const p = typeof d === 'string' ? d : d.path || d.dir;
              const name = (typeof d === 'object' && d.name) || p.split('/').pop();
              return h(
                'button',
                {
                  type: 'button',
                  class: 'btn ghost small onb-sug-item',
                  title: p,
                  onclick: async () => {
                    const cmd = (await window.ccs.defaultCommand?.()) || 'claude';
                    const res = await window.ccs.saveProject(p, cmd, {});
                    if (res?.ok) {
                      toast(`Added ${name}`, 'ok');
                      await refresh();
                      selectProject(res.dir || p);
                      if (res.pending) approveDlg({ dir: res.dir || p, name });
                    } else toast(`✗ ${res?.error || 'could not add'}`, 'err');
                  },
                },
                I('folder', 14),
                h('span', {}, name),
                h('span', { class: 'dim small mono' }, tilde(p)),
              );
            }),
          ),
        );
      })
      .catch(() => {});
  }
  return sugWrap;
}
// ---------- 130: Learn – short lessons about the app; the progress lives on the server (src/learn.js, learn.json) ----------
// The left column's Learn row (a ring + "3/14", in the drawer on a phone), the panel (groups → lessons with Show me /
// Mark as done / Skip), the spotlight of Show me and one "Next to learn" line on All projects (closed for good).
// Lessons tick themselves off from the data (server) or from a few signals only the page sees (learnAuto: the intro
// done, an Inbox answer, a session started, dictation used).
const learnV = { s: null, at: 0, p: null, again: false, mt: undefined, open: null, body: null, sent: new Set(), spot: null };
const learnKey = () => (learnV.s ? `${learnV.s.done}/${learnV.s.total}:${learnV.s.next?.id || ''}:${learnV.s.hintDismissed ? 1 : 0}` : '');
/** The state from the server – at most every 30 s unless forced (refresh() calls it on every snapshot). */
function learnLoad(force = false) {
  if (!window.ccs.learnState) return Promise.resolve(null);
  if (learnV.p) {
    if (force) learnV.again = true; // a change came in while this answer was on its way – ask once more after it
    return learnV.p;
  }
  if (!force && learnV.s && Date.now() - learnV.at < 30e3) return Promise.resolve(learnV.s);
  learnV.at = Date.now();
  learnV.p = window.ccs
    .learnState()
    .then(
      (s) => (s?.ok && learnSet(s), learnV.s),
      () => learnV.s,
    )
    .finally(() => {
      learnV.p = null;
      if (learnV.again) (learnV.again = false), learnLoad(true);
    });
  return learnV.p;
}
function learnSet(s) {
  const before = learnKey();
  learnV.s = s;
  learnV.at = Date.now();
  learnSync();
  // "Next to learn" sits on All projects and on a project's Overview – the shown one is drawn again
  if (learnKey() !== before) {
    if (!$('allp').classList.contains('hidden')) renderAll(true);
    else if (state.proj && state.snap) renderMain();
  }
  // the intro done (or skipped) = the first lesson; a live session open = "Start a live session"
  if (onboarded() && !onb.el) learnAuto('welcome');
  if (state.snap?.active > 0) learnAuto('session');
}
/** A lesson done by using it – stored only if the user never marked, skipped or undid it (server: action 'auto'). */
function learnAuto(id) {
  const l = learnV.s?.lessons.find((x) => x.id === id);
  if (!l || l.state !== 'open' || learnV.sent.has(id) || !window.ccs.learnMark) return;
  learnV.sent.add(id);
  window.ccs.learnMark(id, 'auto').then(
    (s) => s?.ok && learnSet(s),
    () => {},
  );
}
window.zbLearnAuto = learnAuto; // dictation.js: a dictation turned into text
async function learnMark(id, action) {
  let s;
  try {
    s = await window.ccs.learnMark(id, action);
  } catch (e) {
    s = { ok: false, error: e.message };
  }
  if (!s?.ok) return void toast(`✗ ${s?.error || 'not saved'}`, 'err');
  if ((action === 'done' || action === 'skip') && learnV.open === id) learnV.open = s.next?.id || null; // on to the next one
  learnSet(s);
  if (action === 'dismissHint') toast('Hidden – Learn stays in the left column', 'info');
}
/** The progress ring (SVG built with the DOM, no data in markup). */
function learnRing(done, total, size = 18) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('class', 'learn-ring');
  svg.setAttribute('aria-hidden', 'true');
  const c = 2 * Math.PI * 8;
  for (const cls of ['lr-bg', 'lr-fg']) {
    const e = document.createElementNS(NS, 'circle');
    e.setAttribute('cx', '10');
    e.setAttribute('cy', '10');
    e.setAttribute('r', '8');
    e.setAttribute('class', cls);
    if (cls === 'lr-fg') {
      e.setAttribute('stroke-dasharray', `${(c * (total ? done / total : 0)).toFixed(2)} ${c.toFixed(2)}`);
      e.setAttribute('transform', 'rotate(-90 10 10)');
    }
    svg.append(e);
  }
  return svg;
}
/** The left column's row + an open panel follow the state. */
function learnSync() {
  const s = learnV.s;
  const btn = $('learnBtn');
  if (btn && s) {
    btn.classList.remove('hidden');
    const all = s.done >= s.total;
    fill(btn, h('span', { class: 'ic learn-ic' }, learnRing(s.done, s.total)), h('span', { class: 'side-main' }, 'Learn'), h('span', { class: `learn-count${all ? ' all' : ''}` }, all ? I('check', 13) : `${s.done}/${s.total}`));
    btn.title = `Learn domek.sh – ${s.done} of ${s.total} lessons done`;
  }
  if (learnV.body?.isConnected && s) fill(learnV.body, learnPanelBody());
}
/** `code` in a lesson's text → <code> (text nodes only). */
const learnText = (t) => String(t).split(/`([^`]+)`/).map((x, i) => (i % 2 ? h('code', {}, x) : x));
function learnDlg(openId = null) {
  setDrawer(false);
  learnV.open = openId || learnV.s?.next?.id || null;
  learnV.body = h('div', { class: 'learn-body' }, learnV.s ? learnPanelBody() : skel(6));
  openModal(dialogBox('Learn domek.sh', learnV.body, null, 'learn-dlg'));
  learnLoad(true);
  if (openId) requestAnimationFrame(() => learnV.body?.querySelector(`[data-lesson="${CSS.escape(openId)}"]`)?.scrollIntoView({ block: 'nearest' }));
}
function learnPanelBody() {
  const s = learnV.s;
  const all = s.done >= s.total;
  const head = h(
    'div',
    { class: 'learn-head' },
    learnRing(s.done, s.total, 46),
    h('div', { class: 'learn-head-txt' }, h('b', {}, all ? 'All lessons done' : `${s.done} of ${s.total} done`), h('span', { class: 'dim small' }, 'Short lessons about what domek.sh can do. Most tick themselves off when you use the feature.')),
  );
  const groups = s.groups.map((g) => {
    const ls = s.lessons.filter((l) => l.group === g.id);
    return h('section', { class: 'learn-group' }, h('div', { class: 'learn-gtitle' }, h('span', {}, g.title), h('span', { class: 'dim' }, `${ls.filter((l) => l.state === 'done').length}/${ls.length}`)), ls.map(learnRow));
  });
  const foot = s.hintDismissed ? h('div', { class: 'learn-foot' }, h('button', { type: 'button', class: 'linkish small', onclick: () => learnMark(null, 'showHint') }, 'Show “Next to learn” on All projects and Overview again')) : null;
  return [head, groups, foot];
}
function learnRow(l) {
  const open = learnV.open === l.id;
  const mk = h('span', { class: `learn-mk ${l.state}` }, l.state === 'done' ? I('check', 12) : l.state === 'skipped' ? I('skip', 10) : null);
  const top = h(
    'button',
    { type: 'button', class: 'learn-top', 'data-row': `learn:${l.id}`, 'aria-expanded': open ? 'true' : 'false', onclick: () => ((learnV.open = open ? null : l.id), learnSync()) },
    mk,
    h('span', { class: 'learn-title' }, l.title),
    l.state === 'skipped' ? h('span', { class: 'learn-tag' }, 'skipped') : null,
    I(open ? 'chevron-down' : 'chevron-right', 13),
  );
  const btn = (cls, label, fn, kind = 'ghost') => h('button', { type: 'button', class: `btn ${kind} small ${cls}`, onclick: fn }, label);
  const detail = open
    ? h(
        'div',
        { class: 'learn-detail' },
        h('p', {}, learnText(l.text)),
        l.state === 'done' ? h('div', { class: 'dim small learn-when' }, mark('check', l.auto ? ' Done – you used it' : ' Marked as done')) : null,
        h(
          'div',
          { class: 'learn-acts' },
          btn('learn-show', 'Show me', () => learnShow(l), 'primary'),
          l.state === 'open' ? btn('learn-done', 'Mark as done', () => learnMark(l.id, 'done')) : btn('learn-undo', l.state === 'done' ? 'Mark as not done' : 'Undo skip', () => learnMark(l.id, 'undo')),
          l.state === 'open' ? h('button', { type: 'button', class: 'linkish learn-skip', onclick: () => learnMark(l.id, 'skip') }, 'Skip') : null,
        ),
      )
    : null;
  return h('div', { class: `learn-row ls-${l.state}${open ? ' expanded' : ''}`, 'data-lesson': l.id }, top, detail);
}
/** "Next to learn" on All projects and on a project's Overview – one line (two on a narrow screen), closed for good
 * with × in both places at once (hintDismissed). Kept as the same node while it does not change (patchKids). */
function learnHint() {
  const s = learnV.s;
  if (!s?.next || s.hintDismissed || state.screenshot) return null;
  const l = s.lessons.find((x) => x.id === s.next.id);
  if (!l) return null;
  return withSig(h(
    'div',
    { class: 'learn-hint', role: 'note', 'data-keep': 'learn-hint' },
    h('span', { class: 'learn-hint-ic' }, learnRing(s.done, s.total, 20)),
    h('button', { type: 'button', class: 'learn-hint-txt', title: 'Open Learn', onclick: () => learnDlg(l.id) }, h('span', { class: 'dim' }, 'Next to learn: '), h('b', {}, l.title)),
    h('button', { type: 'button', class: 'btn ghost tiny learn-hint-show', onclick: () => learnShow(l) }, 'Show me'),
    h('button', { type: 'button', class: 'x learn-hint-x', title: 'Hide for good (Learn stays in the left column)', 'aria-label': 'Hide for good', onclick: () => learnMark(null, 'dismissHint') }, I('close', 13)),
  ));
}
const learnWait = (ms) => new Promise((ok) => setTimeout(ok, ms));
/** The first of the selectors that is drawn (a size, not in a hidden part). */
function learnTarget(sels = []) {
  for (const sel of sels)
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && !el.closest('.hidden')) return el;
    }
  return null;
}
/** Show me: the panel closes, the view opens, the element gets a ring; nothing to point at → its tip. */
async function learnShow(l) {
  if (modalOpen()) closeModal();
  await learnWait(60);
  if (!(await learnGo(l.show, l.title))) toast(l.show?.tip || 'Not on this screen', 'info', { ms: 6000 });
}
async function learnGo(sh, label) {
  if (await learnGo1(sh, label)) return true;
  return sh?.else ? learnGo1(sh.else, label) : false;
}
async function learnGo1(sh, label) {
  if (!sh || !sh.targets?.length) return false;
  const v = sh.view;
  if (v === 'all') activateTab('all');
  else if (v === 'overview') {
    if (!state.dir) return false;
    if (isPhone()) selectProject(state.dir);
    else activateTab('overview');
  } else if (v === 'inbox') openTab({ type: 'inbox', title: 'Inbox' });
  else if (v?.startsWith('settings:')) {
    // a tab this page has not got (Voice without dictation, e.g. on a phone): not opened at all – the tip says where
    const tab = v.slice(9);
    if ((tab === 'voice' && !window.zbDictation) || (tab === 'diagnostics' && !window.zbDiag)) return false;
    settingsDlg(tab);
  }
  await learnWait(v?.startsWith('settings:') ? 500 : 320);
  if (v === 'drawer' && isPhone()) setDrawer(true);
  // a folded part (All activity) holding the first target is opened, so the row itself gets the ring
  if (sh.expand) for (const d of document.querySelectorAll(sh.expand)) if (d.tagName === 'DETAILS' && !d.open && d.querySelector(sh.targets[0])) d.open = true;
  const el = learnTarget(sh.targets);
  if (!el) {
    if (v?.startsWith('settings:') && modalOpen()) closeModal();
    return v === 'drawer' && isPhone() ? (setDrawer(false), false) : false;
  }
  if (isPhone() && el.closest('#sidebar') && !document.body.classList.contains('drawer')) setDrawer(true);
  await learnWait(isPhone() ? 300 : 0);
  learnSpot(el, label);
  return true;
}
/** A ring over the element (fixed, above dialogs and the drawer) + its label; gone after a click, a key or 6 s. */
function learnSpot(el, label) {
  learnSpotOff();
  try {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  } catch {}
  const ring = h('div', { class: 'learn-spot', 'aria-hidden': 'true' });
  const bub = label ? h('div', { class: 'learn-spot-tip', role: 'status' }, label) : null;
  document.body.append(ring);
  if (bub) document.body.append(bub);
  const place = () => {
    if (!el.isConnected) return learnSpotOff();
    const r = el.getBoundingClientRect();
    const pad = 5;
    Object.assign(ring.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + 2 * pad}px`, height: `${r.height + 2 * pad}px` });
    if (!bub) return;
    const bw = bub.offsetWidth;
    const bh = bub.offsetHeight;
    const x = Math.min(Math.max(8, r.left + r.width / 2 - bw / 2), window.innerWidth - bw - 8);
    let y = r.bottom + pad + 8;
    if (y + bh > window.innerHeight - 8) y = r.top - pad - 8 - bh;
    Object.assign(bub.style, { left: `${x}px`, top: `${Math.max(8, y)}px` });
  };
  place();
  const once = () => learnSpotOff();
  learnV.spot = { ring, bub, once, iv: setInterval(place, 100), t: setTimeout(once, 6000), on: setTimeout(() => (window.addEventListener('pointerdown', once, true), window.addEventListener('keydown', once, true)), 80) };
}
function learnSpotOff() {
  const s = learnV.spot;
  if (!s) return;
  learnV.spot = null;
  clearInterval(s.iv);
  clearTimeout(s.t);
  clearTimeout(s.on);
  window.removeEventListener('pointerdown', s.once, true);
  window.removeEventListener('keydown', s.once, true);
  s.ring.remove();
  s.bub?.remove();
}
$('learnBtn')?.addEventListener('click', () => learnDlg());
// ---------- main panel ----------
function renderMain() {
  const main = $('main');
  const p = state.proj;
  if (!state.snap.projects.length) {
    return fill(main, emptyHome());
  }
  if (!p) return fill(main);
  if (p.missing) {
    return fill(
      main,
      h(
        'div',
        { class: 'proj-head' },
        h('div', { class: 'ph-row' }, h('div', {}, h('h1', {}, p.name), h('div', { class: 'dim mono small' }, tilde(p.dir))), h('div', { class: 'ph-actions' }, h('button', { class: 'btn ghost hide-project', title: 'Remove this project from domek.sh – files stay on disk (x)', onclick: () => hideProjectDlg(p) }, 'Remove from list', h('kbd', {}, 'x')))),
      ),
      h('div', { class: 'banner err' }, mark('error', `${p.error || 'project not found'} – remove it from the list (x) or add the folder again (+ Add folder)`)),
    );
  }
  // one state of the schedule (the same words as the left column) and the command – red only when wrong
  const ss = schedState(p);
  const lockTxt = h('span', { class: `chip ${ss.tone} sched-state`, title: ss.title }, h('i', { class: 'dot' }), h('span', { class: 'ss-label' }, ss.label));
  const head = h(
    'div',
    { class: 'proj-head compact' },
    h(
      'div',
      { class: 'ph-row' },
      h('span', { class: 'sq big', bg: swatch(p.name) }, p.name.slice(0, 1).toUpperCase()),
      h('div', { class: 'ph-name' }, h('h1', { title: `${p.name}\n${p.dir}` }, p.name), h('div', { class: 'dim small ph-path' }, h('span', { class: 'mono ph-dir', title: `${p.dir}\ncommand: ${p.command}` }, tilde(p.dir)), lockTxt, p.commandOk ? null : h('button', { type: 'button', class: 'chip err cmd-missing', title: `command "${p.command}" not found in PATH – open Agents to install it`, onclick: () => agentsDlg() }, humanError(`"${String(p.command || '').split(' ')[0]}" not found in PATH`).replace(/ – .*$/, ' · Install…')))),
      h(
        'div',
        { class: 'ph-actions' },
        h('button', { class: 'btn primary new-session', title: 'Claude Code, Hermes Agent or a shell in this folder – one live session for the Mac and the phone, kept in the history and summarized when it ends (t)', 'aria-label': 'New session', onclick: () => sessionDlg() }, I('plus'), h('span', { class: 'ns-label' }, 'New session')),
        projMoreBtn(p),
      ),
    ),
  );
  // 151: what the header's handlers use of the project (projMoreBtn, mainAgentItems, hideProjectDlg) – not its runs or
  // the automations' states, which move all the time (the schedule's state shows in the HTML)
  keep(head, 'proj-head', p.dir, p.name, p.command, p.commandOk, p.mainAgent, p.enabled, p.lock, p.owner, p.isOwner, p.configLocation, p.schedules.length);
  const banner = p.configError ? keep(h('div', { class: 'banner err' }, h('b', {}, mark('error', 'domek.json cannot be read')), h('div', { class: 'mono small' }, p.configError), h('div', { class: 'small dim' }, p.schedules.length ? 'Showing the last valid version of the file.' : 'Fix the file – the list will reload automatically.')), 'banner') : null;

  // ----- Automations: what the scheduler runs, each with its own last runs as dots -----
  const tasks = automationsCard(p);

  // ----- Sessions: chats, terminals and sessions started outside – live ones first, glowing -----
  // 069 L (P2-1): conversations – "Live now" above "Earlier" – and, folded at the end, the runs started from elsewhere
  // (claude -p by a script / cron / another scheduler), grouped by job, with a hint when one repeats an automation
  const sessAll = p.runs.filter(isSessionRow);
  // an open chat glows only while it lives (Active, 031) – an idle one is just a row that a message continues
  const liveOf = (r) => (r.kind === 'external' ? r.active : r.mode === 'chat' ? !!r.chatOpen && !!liveRow({ type: 'chat', dir: state.dir, id: r.id }) : r.status === 'running');
  const bgRuns = sessAll.filter((r) => r.headless);
  const conv = sessAll.filter((r) => !r.headless);
  const liveS = conv.filter(liveOf);
  const restS = conv.filter((r) => !liveOf(r));
  const SESS_N = window.zbTimeline ? 3 : 12; // 169 e2: compact – the Timeline under it tells the rest
  const cap = Math.max(3, SESS_N - liveS.length);
  const shownRest = state.sessMore ? restS : restS.slice(0, cap);
  const subHead = (text, cls = '') => withSig(h('div', { class: `sess-sub${cls ? ` ${cls}` : ''}`, role: 'heading', 'aria-level': '3', 'data-keep': `sub:${cls}` }, text));
  // 151 e2: scrolled (or a finger down) – a row keeps its slot, also across "Live now" / "Earlier"; new ones wait
  // 152: on a phone the cards are under a folded "More" – while folded their lists do not follow the view's scroll
  const phone = isPhone();
  if (phone && state.flashTask) setPilotMore('proj', true); // came to an automation (Next runs): show it
  const moreOff = phone && !pilotMoreOpen('proj');
  const sessCalm = calmRows('main:sessions', moreOff ? null : main,`${p.dir}|${!!state.sessMore}`, [...liveS, ...shownRest], (r) => r.id, (r) => (liveS.includes(r) ? 'live' : 'rest'));
  const liveRowsC = sessCalm.filter((x) => x.tag === 'live');
  const restRowsC = sessCalm.filter((x) => x.tag !== 'live');
  const calmSessRow = (x) => calmGone(sessionRow(x.item, !x.gone && liveOf(x.item)), x.gone);
  const sessions = h(
    'div',
    { class: 'card sessions', 'data-patch': 'sessions' },
    // "New session" lives once, in the project's header
    // 063 E (P3-12): no sessions yet – the title line alone, the explanation under the "i"
    withSig(h('div', { class: 'card-title', 'data-keep': 'title' }, I('chat'), 'Sessions', conv.length ? h('span', { class: 'dim' }, ` ${conv.length}`) : h('span', { class: 'dim card-empty-line' }, 'none yet', infoTip('Chats and terminal sessions in this folder show up here – also the ones started outside domek.sh. New session (t) starts one.')))),
    liveRowsC.length ? [subHead(`Live now · ${liveRowsC.length}`, 'live'), liveRowsC.map(calmSessRow)] : null,
    liveRowsC.length && restRowsC.length ? subHead('Earlier') : null,
    restRowsC.map(calmSessRow),
    restS.length > cap ? withSig(h('button', { class: 'btn ghost more-btn', 'data-keep': 'more', onclick: () => ((state.sessMore = !state.sessMore), refresh()) }, state.sessMore ? 'Show fewer' : `Show all ${conv.length}`)) : null,
    bgRuns.length ? elsewhereGroup(bgRuns, liveOf) : null,
  );

  // ----- All activity: the old mixed timeline, folded (the two lists above are the everyday view) -----
  // 069 J: an automation's runs are in its own window (openTaskView) – All activity is the project's whole history
  const taskName = null;
  const filter = taskName ? 'all' : histFilter();
  const runs = state.task ? p.runs.filter((r) => r.scheduleId === state.task) : p.runs.filter((r) => filter === 'all' || (filter === 'sessions') === isSessionRow(r));
  const filterBar = taskName
    ? null
    : h(
        'div',
        { class: 'seg hist-filter', role: 'group', 'aria-label': 'Show', onclick: (e) => e.stopPropagation() },
        HIST_FILTERS.map(([k, label]) => h('button', { class: filter === k ? 'on' : null, 'data-filter': k, 'aria-pressed': filter === k ? 'true' : 'false', onclick: (e) => (e.preventDefault(), setHistFilter(k)) }, label)),
      );
  const hist = h(
    'details',
    { class: 'card all-activity', 'data-patch': 'all-activity', open: !!taskName || !!state.histOpen, ontoggle: (e) => (state.histOpen = e.target.open) },
    keep(h('summary', { class: 'card-title' }, taskName ? `All activity · ${taskName}` : 'All activity', h('span', { class: 'dim' }, ` ${runs.length}`), h('span', { class: 'spacer' }), filterBar, taskName ? h('button', { class: 'btn ghost show-all', onclick: (e) => (e.preventDefault(), selectTask(state.task)) }, 'All history', h('kbd', {}, 'h')) : null), 'sum', state.task),
    runs.length ? null : keep(h('div', { class: 'none' }, filter === 'sessions' ? 'No sessions in this folder yet.' : 'Nothing has run yet.'), 'none'),
    calmRows('main:hist', (state.histOpen || taskName) && !moreOff ? main : null, `${p.dir}|${filter}|${state.task || ''}|${!!state.histOpen}`, runs.slice(0, 200), (r) => r.id).map((x) => calmGone(histRow(x.item, state.dir), x.gone)),
  );
  // 063 E (P2-1): what you run first – Automations, Sessions; then what happened (Recently), the folded Suggestions,
  // and All activity – right under Automations while one is selected (its runs, P3-10)
  // patched, not replaced – the session rows that did not change stay the same nodes (scroll, glow, finger)
  // 145: the scroll log (Diagnostics) gets a line when a re-render moved #main or changed its height
  const before = { top: main.scrollTop, h: main.scrollHeight };
  // 151: every card keyed or patched inside – a refresh replaces only what changed
  // 169 e2: the project's Timeline is the main part of the Overview, under what you run (desktop/renderer/timeline.js –
  // the same node every render: it keeps its pages, opened entries and scroll); without it the old "Recently" card
  const timeline = window.zbTimeline ? window.zbTimeline.view(p) : keep(journalCard(p), 'journal', p.dir, p.journal, state.journalBusy === p.dir);
  const review = keep(reviewCard(p), 'review', p.dir, p.review, p.mainAgent, state.reviewBusy);
  // 152: the phone – the project's three sections on top, every card (nothing dropped) under More
  if (phone) patchKids(main, [head, banner, pilotSections(main, p.dir, p.runs.map((r) => (r.dir ? r : { ...r, dir: p.dir }))), pilotMore('proj', learnHint(), tasks, sessions, review, hist), timeline]);
  // 169 e2: the Timeline right under what you run – Suggestions and All activity (folded, one line each) after it
  else patchKids(main, [head, banner, learnHint(), tasks, taskName ? hist : null, sessions, timeline, review, taskName ? null : hist]);
  tickTimes(main);
  if (main.scrollTop !== before.top || (before.top && main.scrollHeight !== before.h)) noteScroll('main-render', { from: Math.round(before.top), to: Math.round(main.scrollTop), h0: before.h, h: main.scrollHeight });
  if (state.scrollHist && taskName) {
    state.scrollHist = false;
    requestAnimationFrame(() => (noteScroll('main-into-view', { by: 'history' }), hist.scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' })));
  }
  // "More" of a closed journal entry only when something is hidden – points, sessions, or a summary cut at 2 lines
  for (const b of main.querySelectorAll('.jl-entry:not(.open) .jl-more:not([data-need])')) {
    const sum = b.closest('.jl-entry').querySelector('.jl-sum');
    if (!sum || sum.scrollHeight <= sum.clientHeight + 1) b.remove();
  }
  syncGlow(main);
  calmPill(main);
  // came from All projects → Next runs (026): the automation is selected – bring it into view, flash it once
  if (state.flashTask) {
    const el = main.querySelector(`.task[data-task="${CSS.escape(state.flashTask)}"]`);
    state.flashTask = null;
    if (el) {
      noteScroll('main-into-view', { by: 'flash-task' });
      el.scrollIntoView({ block: 'center' });
      el.classList.add('flash');
    }
  }
}
// ---------- 048: the project journal – the newest entry on top of the project, older ones folded as a timeline ----------
function journalRange(en) {
  const to = fullDate(en.to);
  return en.from ? `${fullDate(en.from)} → ${to}` : `Up to ${to}`;
}
/**
 * Links of an entry (050): the runs grouped by automation ("npm audit ×12", a click opens the newest, a red dot when one
 * failed), then the sessions – the first jlSess(), the rest behind "+N" (the entry's More) – and the commits (hover = list).
 * en.groups comes from the server (src/journal.js sourceGroups); an entry without it is grouped the same way here.
 */
const jlSess = () => (isPhone() ? 2 : 5);
function journalGroups(en) {
  if (en.groups) return en.groups;
  const s = en.sources || {};
  const runs = new Map();
  for (const x of s.runs || []) {
    const g = runs.get(x.name || 'Run') || { name: x.name || 'Run', count: 0, failed: 0, ref: x.ref, refs: [] };
    g.count++;
    if (x.status === 'error' || x.status === 'interrupted') (g.failed++, (g.failRef = g.failRef || x.ref));
    g.refs.push(x.ref);
    runs.set(g.name, g);
  }
  return { runs: [...runs.values()], sessions: (s.sessions || []).map((x) => ({ ...x, title: x.kind === 'external' ? x.title : sessDisplay(x.title) || 'Session' })), commits: s.commits || [] };
}
function journalLinks(en, dir, open = false) {
  const g = journalGroups(en);
  const rows = new Map((state.proj?.dir === dir ? state.proj.runs : []).map((r) => [r.id, r]));
  const go = (x) => (e) => {
    e.stopPropagation();
    if (x.kind === 'external') return openExternal(dir, { agent: x.agent, sessionId: x.sessionId, name: x.title });
    if (x.mode === 'chat' || rows.get(x.ref)?.mode === 'chat') return openChat(dir, x.ref);
    selectRun(x.ref, dir);
  };
  const agentOf = agentOrShell;
  const sess = open ? g.sessions : g.sessions.slice(0, jlSess());
  const links = [
    ...g.runs.map((x) =>
      h(
        'button',
        { class: `jl-link jl-run${x.failed ? ' has-fail' : ''}`, type: 'button', title: `${x.name}\n${x.count} run${x.count === 1 ? '' : 's'}${x.failed ? ` · ${x.failed} failed` : ''} – opens the newest${x.failed ? ' failed one' : ''}`, onclick: go({ ref: x.failRef || x.ref }) },
        h('span', { class: 'agent-ic' }, I('clock', 12)),
        h('span', { class: 'jl-name' }, x.name),
        x.count > 1 ? h('span', { class: 'jl-n' }, `×${x.count}`) : null,
        x.failed ? h('i', { class: 'jl-fail', 'aria-label': `${x.failed} failed` }) : null,
      ),
    ),
    ...sess.map((x) => h('button', { class: 'jl-link', type: 'button', title: `Open this session – ${x.title}`, onclick: go(x) }, agentIcon(agentOf(x.agent)), h('span', { class: 'jl-name' }, x.title))),
    g.sessions.length > sess.length ? h('button', { class: 'jl-link jl-more-n', type: 'button', title: 'Show every session of this entry', onclick: (e) => (e.stopPropagation(), jlToggle(en.id, true)) }, `+${g.sessions.length - sess.length} sessions`) : null,
  ];
  if (g.commits.length) links.push(h('span', { class: 'jl-commits', title: g.commits.map((c) => `${c.hash} ${c.subject}`).join('\n') }, I('branch', 12), `${g.commits.length} commit${g.commits.length === 1 ? '' : 's'}`));
  return links.some(Boolean) ? h('div', { class: 'jl-links' }, links) : null;
}
/** an entry is compact (title, two lines of the summary, the grouped links); More shows the rest – kept per entry. */
function jlToggle(id, on) {
  state.jlOpen = state.jlOpen || new Set();
  if (on ?? !state.jlOpen.has(id)) state.jlOpen.add(id);
  else state.jlOpen.delete(id);
  render();
}
function journalEntryNode(en, dir, { top = false } = {}) {
  const open = !!state.jlOpen?.has(en.id);
  const g = journalGroups(en);
  const need = (en.points?.length || 0) > 0 || g.sessions.length > jlSess();
  return h(
    'div',
    { class: `jl-entry${top ? ' top' : ''}${open ? ' open' : ''}` },
    h('div', { class: 'jl-head' }, h('span', { class: 'jl-title' }, en.title || ''), top ? null : h('span', { class: 'jl-when', title: journalRange(en) }, relTime(en.at) || '')),
    en.summary ? h('div', { class: 'jl-sum' }, en.summary) : null,
    open && en.points?.length ? h('ul', { class: 'jl-points' }, en.points.map((t) => h('li', {}, t))) : null,
    journalLinks(en, dir, open),
    h('button', { class: 'linkish jl-more', type: 'button', 'data-need': need ? '1' : null, 'aria-expanded': open ? 'true' : 'false', onclick: (e) => (e.stopPropagation(), jlToggle(en.id)) }, open ? 'Less' : `More${en.points?.length ? ` · ${en.points.length} point${en.points.length === 1 ? '' : 's'}` : ''}`),
  );
}
/** "Recently" on top of the project: the newest entry, Update now, and the older entries folded (state.journalOpen). */
function journalCard(p) {
  const j = p.journal;
  if (!j || !j.enabled) return null;
  const [latest, ...older] = j.entries || [];
  const busy = j.running || state.journalBusy === p.dir;
  const tl = window.zbTimeline ? h('button', { class: 'btn ghost tiny jl-open', title: 'The whole journal as a timeline – every entry with its conversations, runs and commits', onclick: (e) => (e.stopPropagation(), openTimeline(p.dir)) }, I('list', 13), 'Open timeline') : null;
  const upd = h('button', { class: 'btn ghost tiny jl-update', disabled: busy, title: 'Write a new entry now – about what happened since the last one', onclick: (e) => (e.stopPropagation(), journalUpdate(p.dir)) }, I(busy ? 'loader' : 'refresh', 13), busy ? 'Writing…' : 'Update now');
  return h(
    'div',
    { class: 'card journal' },
    h('div', { class: 'card-title' }, I('list'), 'Recently', latest ? h('span', { class: 'dim jl-sub', title: journalRange(latest) }, relTime(latest.at) || '') : h('span', { class: 'dim card-empty-line' }, 'nothing yet', infoTip(`Every ${j.intervalHours || 3} h, when something happened in this folder, a short entry is written here – from the conversations, the automation runs and the commits.`)), h('span', { class: 'spacer' }), tl, upd),
    // 063 E (P3-12): an empty journal is its title line alone – the explanation is under the "i"
    latest ? journalEntryNode(latest, p.dir, { top: true }) : null,
    j.lastError && !busy ? h('div', { class: 'jl-err small', title: j.lastError.at ? fullDate(j.lastError.at) : null }, mark('warning', j.lastError.message)) : null,
    older.length
      ? h(
          'details',
          { class: 'jl-all', open: !!state.journalOpen, ontoggle: (e) => (state.journalOpen = e.target.open) },
          h('summary', {}, 'Earlier', h('span', { class: 'dim' }, ` ${older.length}`)),
          h('div', { class: 'jl-timeline' }, older.map((en) => journalEntryNode(en, p.dir))),
        )
      : null,
  );
}
// ---------- 169: the Timeline view (desktop/renderer/timeline.js) – app.js gives it its helpers and opens / closes it ----------
/** 169 e2: the Timeline is part of the Overview – ⋯ → Timeline scrolls to it. */
function openTimeline(dir) {
  if (state.dir !== dir) return;
  const el = $('main').querySelector('.ptl');
  if (!el) return;
  noteScroll('main-into-view', { by: 'timeline' });
  el.scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' });
}
window.zbTimeline?.init({
  h,
  I,
  relTime: (t) => relTime(t),
  fullDate: (t) => fullDate(t),
  agentIcon: (a) => agentIcon(agentOrShell(a)),
  agentName: (a) => (AGENT_ICON[a] || AGENT_ICON.claude)[1],
  swatch: (n) => swatch(n),
  isPhone: () => isPhone(),
  reduceMotion: () => reduceMotion(),
  busy: (dir) => state.journalBusy === dir,
  updateNow: (dir) => journalUpdate(dir),
  // a source of an entry: a chat / terminal / external session or an automation run (as journalLinks)
  openSource: (dir, x) => {
    if (window.zbAssistant?.isDir(dir) && x.kind !== 'run' && x.kind !== 'external') return openAssistant({ chatId: x.ref }); // 173
    if (x.kind === 'external') return openExternal(dir, { agent: x.agent, sessionId: x.sessionId, name: x.title });
    if (x.kind !== 'run' && x.mode === 'chat') return openChat(dir, x.ref);
    selectRun(x.ref, dir);
  },
});
// ---------- 176: What's new (desktop/renderer/whats-new.js) – the sheet, the dot on its button, the automatic opening ----------
window.zbWhatsNew?.init({
  h,
  I,
  openModal: (d) => openModal(d),
  closeModal: () => closeModal(),
  reduceMotion: () => reduceMotion(),
  isPhone: () => isPhone(),
  canAutoOpen: () => !state.screenshot && !modalOpen() && !onb.el && !document.getElementById('updAsk') && !state.connLost,
  onDot: (on) => {
    const b = $('whatsNewBtn');
    if (!b) return;
    b.classList.toggle('has-new', on);
    b.title = on ? "What's new – new in this version" : "What's new";
  },
});
$('whatsNewBtn')?.addEventListener('click', () => (setDrawer(false), window.zbWhatsNew?.open()));
if (!window.ccs.whatsNew) $('whatsNewBtn')?.classList.add('hidden'); // an older server under this page
// ---------- 184: tokens and cost (desktop/renderer/usage.js) – the line above Settings and its sheet ----------
window.zbUsage?.init({ h, I, openModal: (d) => openModal(d), closeModal: () => closeModal(), dialogBox: (...a) => dialogBox(...a), isPhone: () => isPhone() });
// ---------- 168 e2: the Assistant (desktop/renderer/assistant.js) – app.js opens its chat and gives it its helpers ----------
/** Opens the Assistant's conversation (fresh: a new one – the old one's window closes, it stays in the history). */
async function openAssistant(opts = {}) {
  if (!window.zbAssistant || !window.ccs.assistantOpen) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  let r;
  try {
    r = await window.zbAssistant.open(opts);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) return toast(`✗ the Assistant: ${r?.error || 'could not open'}`, 'err');
  if (opts.preset && r.sent === false) toast(`✗ the Assistant: the question was not sent – ${r.sendError || 'try again'}`, 'warn'); // 175
  if (opts.fresh || opts.preset) for (const t of tabs.list.filter((x) => x.type === 'chat' && x.dir === r.dir && x.id !== r.chatId)) closeTab(t.key);
  setDrawer(false);
  openTab({ type: 'chat', dir: r.dir, id: r.chatId, title: 'Assistant' });
  if (opts.fresh || opts.chatId) refresh(); // 170: the left column's list – a new conversation, a new current one
}
/** The Assistant's strip and drafts in the chat view – shown only while its chat is (asst). */
function syncAssistantChat(asst) {
  const top = $('asstTop');
  const list = $('asstDrafts');
  if (!top || !list) return;
  $('chat').classList.toggle('asst-chat', asst);
  top.classList.toggle('hidden', !asst);
  if (!asst) {
    list.classList.add('hidden');
    return void window.zbAssistant?.unmountChat();
  }
  window.zbAssistant.mountChat(top, list, chatV.id);
}
window.zbAssistant?.init({
  h,
  I,
  toast: (t, k) => toast(t, k),
  offline: () => offline(),
  offlineText: OFFLINE_TEXT,
  relTime: (t) => relTime(t),
  fullDate: (t) => fullDate(t),
  isPhone: () => isPhone(),
  reduceMotion: () => reduceMotion(),
  agentName: (a) => (AGENT_ICON[a] || AGENT_ICON.claude)[1],
  projectName: (dir) => state.snap?.projects.find((p) => p.dir === dir)?.name || String(dir || '').split('/').filter(Boolean).pop() || 'project',
  // which of its views is on screen: the Inbox, or the Assistant's chat
  visible: (w) => (w === 'inbox' ? tabs.active === 'inbox' : !$('chat').classList.contains('hidden') && !!window.zbAssistant?.isDir(chatV.dir)),
  openAssistant: (o) => openAssistant(o),
  // a sent draft → its session: a live terminal (by its run) or the chat
  openSession: (d) => {
    const id = d.session_id || d.result?.session_id;
    const dir = d.result?.project || d.project;
    const row = (state.act?.active || []).find((a) => a.dir === dir && (a.runId === id || a.pty === id));
    if (row) return openActive(row);
    openChat(dir, id);
  },
  // the counters (left column, tab bar, title) follow the drafts at once, before the next refresh
  onDrafts: () => {
    if (state.act) state.act.assistantDrafts = window.zbAssistant.pendingCount();
    renderLive.sig = null;
    renderLive();
    syncMobNav();
    updateTitle();
    if (tabs.active === 'inbox') renderInbox();
  },
});
async function journalUpdate(dir) {
  state.journalBusy = dir;
  render();
  try {
    const r = await window.ccs.journalUpdate(dir);
    if (!r?.ok) toast(`✗ ${r?.error || 'could not update the journal'}`, 'err');
    else if (r.action === 'nothing') toast('Nothing new since the last entry', 'info');
    else if (r.action === 'after-backfill') toast('The new entry is written once Build history is done', 'info');
    else toast('Writing a new journal entry…', 'info');
  } catch (e) {
    toast(`✗ ${e.message}`, 'err');
  } finally {
    state.journalBusy = null;
    state.sig = null;
    refresh();
  }
}
// ---------- 049: check domek – the main agent proposes what to improve; every action only on a click ----------
// every agent's names and flags come from the server (FORM_OPTIONS.agents – the registry in src/agents/); the
// page keeps no list of its own. Loaded before the first snapshot (refresh); until then an agent shows as its id.
// An unknown agent / none reads as Claude Code's (as on the server: agentOf).
let agentInfoList = [];
const agentKnown = (a) => agentInfoList.some((x) => x.id === a);
const agentInfo = (a) => agentInfoList.find((x) => x.id === a) || agentInfoList.find((x) => x.id === 'claude') || { id: 'claude', label: a || 'claude', short: a || 'claude', bin: a || 'claude', tag: '', freeModel: false, modelPlaceholder: '', bypassOnly: false, noCostNote: '—', chat: true, chatModes: [], review: true, continueAsChat: true, messagesSource: 'claude' };
async function loadAgentInfo() {
  if (agentInfoList.length) return;
  try {
    formOpts ||= await window.ccs.formOptions();
    agentInfoList = Array.isArray(formOpts?.agents) ? formOpts.agents : [];
  } catch {}
}
/** An agent of the registry or "shell" as given, else 'claude'. */
const agentOrShell = (a) => (a === 'shell' || agentKnown(a) ? a : 'claude');
/** The agent a chat runs on: one with a chat part, else Claude Code (an Antigravity conversation has no chat). */
const chatAgent = (a) => (agentKnown(a) && agentInfo(a).chat ? a : 'claude');
/** Not the default agent (Claude Code): has a tag of its own. */
const otherAgent = (a) => agentKnown(a) && !!agentInfo(a).tag;
const AGENT_NAMES = new Proxy({}, { get: (_, id) => (typeof id === 'string' && agentKnown(id) ? agentInfo(id).label : undefined), has: (_, id) => agentKnown(id) });
// the agent of an automation / a run – short label, full name, CLI
const runAgent = (a) => {
  const x = agentInfo(a);
  return [x.short, x.label, x.bin];
};
const AGY_MODE_FLAGS = { auto: '--mode auto', acceptEdits: '--mode accept-edits', plan: '--mode plan', bypassPermissions: '--dangerously-skip-permissions' };
const agyModeLabel = (m) => `${m || 'auto'} (${AGY_MODE_FLAGS[m || 'auto'] || 'agy settings'})`;
// a run's permission mode as its agent's flags (by adapter id)
const MODE_LABEL = { antigravity: agyModeLabel };
const REVIEW_CATS = { instructions: 'Instructions', automation: 'Automation', permissions: 'Permissions', skill: 'Skill', 'recurring-error': 'Recurring error', other: 'Other' };
/** "⋯" menu: the project's main agent (a ✓ on the current one; "default" follows the global setting). */
function mainAgentItems(p, item) {
  const m = p.mainAgent || { agent: 'claude', own: false, globalDefault: 'claude' };
  const set = (agent) => async () => {
    const r = await window.ccs.setMainAgent(p.dir, agent);
    if (!r?.ok) return toast(`✗ ${r?.error || 'could not change the main agent'}`, 'err');
    toast(`Main agent: ${AGENT_NAMES[r.agent]}${r.own ? '' : ' (default)'}`, 'ok');
    state.sig = null;
    refresh();
  };
  const tick = (on) => (on ? '✓ ' : '');
  // a missing agent – greyed, its item opens Agents (Install…) instead of choosing it
  const one = (id) =>
    agentMissing(id) && !(m.own && m.agent === id)
      ? [item(`Main agent: ${AGENT_NAMES[id]} – not installed`, 'Install… – opens Agents'), () => agentsDlg()]
      : [item(`${tick(m.own && m.agent === id)}Main agent: ${AGENT_NAMES[id]}`, !agentInfo(id).review ? 'Its sessions by default; check domek, Apply and Discuss run on Claude Code' : 'Check domek, Apply and Discuss run on it'), set(id)];
  return [
    one('claude'),
    one('hermes'),
    one('antigravity'),
    [item(`${tick(!m.own)}Main agent: default`, `The global setting – now ${AGENT_NAMES[m.globalDefault] || 'Claude Code'}`), set('default')],
  ];
}
function reviewEvidence(p, dir) {
  const rows = new Map((state.proj?.dir === dir ? state.proj.runs : []).map((r) => [r.id, r]));
  const open = (x) => (e) => {
    e.stopPropagation();
    if (x.kind === 'external') return openExternal(dir, { agent: x.agent, sessionId: x.sessionId, name: x.title });
    if (x.mode === 'chat' || rows.get(x.ref)?.mode === 'chat') return openChat(dir, x.ref);
    selectRun(x.ref, dir);
  };
  const agentOf = agentOrShell;
  const links = (p.evidence || []).map((x) =>
    h('button', { class: 'jl-link', type: 'button', title: `Open ${x.kind === 'run' ? 'this run' : 'this session'}${x.title ? ` – ${x.title}` : ''}`, onclick: open(x) }, x.kind === 'run' ? h('span', { class: 'agent-ic' }, I('clock', 12)) : agentIcon(agentOf(x.agent)), h('span', {}, x.title || x.ref)),
  );
  return links.length ? h('div', { class: 'jl-links' }, links) : null;
}
function changePreview(ch = {}) {
  const what = {
    'file-edit': `Edit ${ch.file || 'a file'}`,
    'automation-prompt': `New prompt for the automation “${ch.scheduleId || '?'}”`,
    'new-automation': `New automation “${ch.name || '?'}”${ch.schedule ? ` · ${ch.schedule}` : ''} (created disabled)`,
    'allowed-tools': `Permission rule${ch.file ? ` in ${ch.file}` : ''}`,
    other: 'Proposed change',
  }[ch.kind] || 'Proposed change';
  const body = ch.diff || ch.prompt || ch.rule || ch.text || '';
  return h(
    'details',
    { class: 'rv-change', onclick: (e) => e.stopPropagation() },
    h('summary', {}, I(ch.kind === 'file-edit' ? 'diff' : ch.kind === 'allowed-tools' ? 'hand' : ch.kind?.includes('automation') ? 'clock' : 'pen', 13), h('span', {}, what)),
    body ? h('pre', { class: `rv-body${ch.diff ? ' diff' : ''}` }, ch.diff ? ch.diff.split('\n').map((l) => h('span', { class: /^\+(?!\+\+)/.test(l) ? 'add' : /^-(?!--)/.test(l) ? 'del' : null }, l + '\n')) : body) : null,
    ch.text && body !== ch.text ? h('div', { class: 'small dim rv-note' }, ch.text) : null,
  );
}
function proposalNode(p, dir, { dismissed = false } = {}) {
  const busy = state.reviewBusy === p.id;
  const btn = (action, label, icon, cls, title) => h('button', { class: `btn tiny ${cls}`, disabled: busy, title, 'data-act': `rv:${p.id}:${action}`, onclick: (e) => (e.stopPropagation(), reviewAct(dir, p, action)) }, I(icon, 13), label);
  const statusChip = p.status === 'applied' ? h('span', { class: 'chip ok rv-status' }, 'Applied') : p.status === 'discussed' ? h('span', { class: 'chip rv-status' }, 'Discussed') : null;
  const node = h(
    'div',
    { class: `rv-item${dismissed ? ' dismissed' : ''}`, 'data-proposal': p.id },
    h('div', { class: 'rv-head' }, h('span', { class: `rv-cat cat-${p.category}` }, REVIEW_CATS[p.category] || 'Other'), h('span', { class: 'rv-title' }, p.title), statusChip),
    dismissed ? null : h('div', { class: 'rv-why' }, p.why),
    dismissed ? null : reviewEvidence(p, dir),
    dismissed ? null : changePreview(p.change),
    h(
      'div',
      { class: 'rv-acts' },
      dismissed
        ? btn('restore', 'Restore', 'arrow-up', 'ghost', 'Show it again with the open proposals')
        : [
            // 063 E (P2-1): Apply is a plain button in the list – primary only once you opened its change
            btn('apply', p.chats?.apply ? 'Open Apply session' : 'Apply', 'check', 'rv-apply', `A new ${AGENT_NAMES[p.agent] || 'agent'} session makes this change – you see and approve its edits like in any chat`),
            btn('discuss', p.chats?.discuss ? 'Open discussion' : 'Discuss', 'chat', '', 'A new session with this proposal as context – nothing is changed'),
            p.status === 'new' ? btn('dismiss', 'Dismiss', 'close', 'ghost', 'Not useful – never proposed again') : null,
          ],
    ),
  );
  const det = node.querySelector(':scope > .rv-change');
  det?.addEventListener('toggle', () => node.querySelector('.rv-apply')?.classList.toggle('primary', det.open));
  return node;
}
/** "Suggestions" under "Recently": the last review (when, cost, Reviewing…), its proposals, the dismissed ones folded. */
function reviewCard(p) {
  const v = p.review;
  if (!v) return null;
  // a main agent without a review of its own (Antigravity) – the review runs on Claude Code (server: reviewAgent)
  const agent = p.mainAgent?.reviewAgent || p.mainAgent?.agent || 'claude';
  const running = v.running || state.reviewBusy === `start:${p.dir}`;
  const last = v.last;
  const btn = h(
    'button',
    { class: 'btn ghost tiny rv-start', disabled: running, title: `${AGENT_NAMES[agent]} looks at what went wrong since the last review and proposes improvements – read-only, nothing is changed`, onclick: (e) => (e.stopPropagation(), reviewStart(p.dir)) },
    I(running ? 'loader' : 'sparkle', 13),
    running ? 'Checking…' : 'Check domek',
  );
  const meta = last
    ? [
        last.state === 'running' ? `started ${relTime(last.startedAt) || 'now'}` : relTime(last.finishedAt || last.startedAt),
        `by ${AGENT_NAMES[last.agent] || 'agent'}`,
        last.costUsd != null ? cost(last.costUsd, 2) : null,
      ].filter(Boolean).join(' · ')
    : null;
  const metaNode = meta ? h('button', { class: 'dim rv-sub', type: 'button', title: 'Open the review run in the history', onclick: (e) => (e.stopPropagation(), selectRun(last.runId, p.dir)) }, meta) : null;
  const props = v.proposals || [];
  const failed = last?.state === 'failed' && !running;
  const about = `Check domek asks ${AGENT_NAMES[agent]} where the agents made mistakes in this project and what to improve – instructions, automations, permissions, skills. Read-only; you apply what you like.${v.lastDone ? ' A new review looks only at what is new since the last one.' : ''}`;
  // 063 E (P3-12): nothing to show – one line (the explanation under the "i"); a review in progress says so in it
  if (!props.length && !failed && !v.dismissed?.length) {
    return h('div', { class: 'card review rv-empty' }, h('div', { class: 'card-title' }, I('bulb'), 'Suggestions', h('span', { class: 'dim card-empty-line' }, running ? `${AGENT_NAMES[agent]} is reviewing (read-only)…` : v.lastDone ? 'none open' : 'no review yet', running ? null : infoTip(about)), metaNode, h('span', { class: 'spacer' }), btn));
  }
  // 063 E (P2-1): folded to its title line ("Suggestions 3 … Show") – the proposals only when you open it
  const open = !!state.rvOpen?.has(p.dir);
  const stop = (n) => (n?.addEventListener('click', (e) => e.preventDefault()), n); // a button in the summary does not fold it
  const node = h(
    'details',
    { class: 'card review', open, ontoggle: (e) => ((state.rvOpen ||= new Set()), e.target.open ? state.rvOpen.add(p.dir) : state.rvOpen.delete(p.dir)) },
    h('summary', { class: 'card-title' }, I('bulb'), 'Suggestions', props.length ? h('span', { class: 'dim' }, ` ${props.length}`) : null, failed ? h('span', { class: 'chip warn rv-failed', title: last.error || 'no result' }, 'last review failed') : null, stop(metaNode), h('span', { class: 'spacer' }), h('span', { class: 'rv-fold', 'aria-hidden': 'true' }, h('span', { class: 'rv-show' }, 'Show'), h('span', { class: 'rv-hide' }, 'Hide')), stop(btn)),
    failed ? h('div', { class: 'jl-err small' }, mark('warning', `The last review failed: ${last.error || 'no result'}`)) : null,
    v.lastDone?.summary ? h('div', { class: 'rv-summary' }, v.lastDone.summary) : null,
    props.length
      ? h('div', { class: 'rv-list' }, props.map((x) => proposalNode(x, p.dir)))
      : h('div', { class: 'none rv-none' }, running ? `${AGENT_NAMES[agent]} is reviewing the project (read-only)…` : v.lastDone ? 'No open suggestions. Run check domek again later – it looks only at what is new since the last one.' : about),
    v.dismissed?.length
      ? h(
          'details',
          { class: 'jl-all rv-dismissed', open: !!state.reviewDismissedOpen, ontoggle: (e) => (state.reviewDismissedOpen = e.target.open) },
          h('summary', {}, 'Dismissed', h('span', { class: 'dim' }, ` ${v.dismissed.length}`)),
          h('div', { class: 'rv-list' }, v.dismissed.map((x) => proposalNode(x, p.dir, { dismissed: true }))),
        )
      : null,
  );
  return node;
}
/** 063 E: an "i" that shows its explanation under the card's title on a click / tap (and in its tooltip). */
function infoTip(text) {
  return h(
    'button',
    {
      type: 'button',
      class: 'info-tip',
      title: text,
      'aria-label': 'What is this?',
      'aria-expanded': 'false',
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        const b = e.currentTarget;
        const card = b.closest('.card');
        const pop = card?.querySelector(':scope > .info-pop');
        if (pop) return pop.remove(), b.setAttribute('aria-expanded', 'false');
        card?.querySelector(':scope > .card-title')?.after(h('div', { class: 'info-pop', role: 'note' }, text));
        b.setAttribute('aria-expanded', 'true');
      },
    },
    h('span', { class: 'hint-ic', 'aria-hidden': 'true' }, 'i'),
  );
}
async function reviewStart(dir) {
  if (state.reviewBusy === `start:${dir}`) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  state.reviewBusy = `start:${dir}`;
  render();
  try {
    const r = await window.ccs.reviewStart(dir);
    if (!r?.ok) toast(`✗ ${r?.error || 'could not start the review'}`, 'err');
    else toast('Checking the project (read-only)…', 'info');
  } catch (e) {
    toast(`✗ ${e.message}`, 'err');
  } finally {
    state.reviewBusy = null;
    state.sig = null;
    refresh();
  }
}
async function reviewAct(dir, p, action, { undo = true } = {}) {
  if (state.reviewBusy === p.id) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  state.reviewBusy = p.id;
  render();
  try {
    // the clicked button shows "in progress", the others of the proposal are disabled (reviewBusy)
    const r = await act(`rv:${p.id}:${action}`, () => window.ccs.reviewAct(dir, p.id, action), { hold: 0 });
    if (!r) return;
    if (r.ok && (action === 'apply' || action === 'dismiss')) learnAuto('review'); // the first Apply / Dismiss
    if (!r.ok) toast(`✗ ${r.error || 'could not do that'}`, 'err');
    else if (r.chatId) openChat(dir, r.chatId);
    else if (action === 'dismiss' && undo) toast('Dismissed – it will not be proposed again', 'info', { action: { label: 'Undo', run: () => reviewAct(dir, p, 'restore', { undo: false }) } });
    else toast(action === 'dismiss' ? 'Dismissed – it will not be proposed again' : 'Restored', 'info');
  } finally {
    state.reviewBusy = null;
    state.sig = null;
    refresh();
  }
}
/** A project's name as a small chip (All projects, 026): its colour square + name; a click opens the project. */
function projChip(dir, name) {
  return h('button', { class: 'proj-chip', type: 'button', title: `Open ${name}`, onclick: (e) => (e.stopPropagation(), selectProject(dir)) }, h('span', { class: 'sq tiny', bg: swatch(name) }, name.slice(0, 1).toUpperCase()), h('span', { class: 'pc-name' }, name));
}
/**
 * One row of a history: a run or a session (the project's All activity; All projects → Recent activity with the
 * project's chip). A click opens its window: the run, or – from All projects – a chat as the chat itself.
 */
function histRow(r, dir, { chip = false } = {}) {
  const ext = r.kind === 'external';
  const live = ext ? r.active : r.mode === 'chat' ? r.chatOpen && r.status === 'running' : r.status === 'running';
  const open = () => (ext ? openExternal(dir, r) : chip && r.mode === 'chat' ? openChat(dir, r.id) : selectRun(r.id, dir));
  const run = r.kind === 'run';
  // a session reads the same as in the Sessions list; e2: the same grid too – status / agent · title + summary ·
  // type · when · cost (no pill column; no duration of a chat, which only measured its first answer)
  const st = run ? null : sessTitle(r);
  const name = run ? r.name : st.title;
  const o = outInfo(r);
  const tg = { dir, ref: r.id, title: name };
  const [kIc, kTxt, kTitle] = run ? (r.trigger === 'catch-up' ? ['clock', 'Catch-up', 'A run the schedule missed, made up for'] : r.origin?.by === 'mcp' ? ['robot', 'Agent', originTitle(r.origin).replace('Created', 'Started')] : RUN_KIND[r.source] || RUN_KIND.schedule) : SESS_KIND[r.source] || ['chat', 'Session', 'A session'];
  const agent = agentOrShell(r.agent);
  const at = ext ? r.lastAt || r.startedAt : r.startedAt;
  const took = run && r.finishedAt ? runDur(r) : '';
  const num = r.costUsd != null ? cost(r.costUsd, 2) : r.messages != null ? `${r.messages} msg${r.messages === 1 ? '' : 's'}` : '';
  const sum = r.summary && !st?.fromSummary ? errShort(r.summary) : ''; // 181: a bare error code in plain words
  const waiting = r.outcome === 'waiting';
  // a session cut off (app closed, shell ended with the server) is not a failure to flag – only a real error is
  const flag = run || (r.kind === 'session' && r.status !== 'interrupted' && ['err', 'warn', 'wait'].includes(o.cls));
  return tickTimes(withSig(h(
    'div',
    { class: `sessrow actrow${run ? ' run' : ''}${live ? ` live ${glowCls(waiting ? 'waiting' : ext ? 'idle' : 'working')}` : ''}`, 'data-source': r.source || '', 'data-id': r.id, ...kbRow(`hist:${dir}:${r.id}`), onclick: open, ...holdToRename(tg) },
    // 063 F (P2-8): All projects – one status column for every row (empty when there is nothing to flag), the project's
    // avatar always second, so the titles start in one line
    flag ? h('span', { class: `agent-ic hst ${o.cls}`, title: o.label }, I(o.icon, 14)) : chip ? h('span', { class: 'agent-ic hst blank', 'aria-hidden': 'true' }) : agentIcon(agent),
    chip ? projAvatar(r.project || dir.split('/').pop(), agent, { run }) : null,
    h(
      'div',
      { class: 'smain' },
      // the agent as a quiet label (was blue "Hermes" glued to the title); 063 F: outside the ellipsis
      h('div', { class: 'sname-row' }, h('span', { class: 'sname', title: name }, name), otherAgent(r.agent) && run ? h('span', { class: 'agent-tag small agent-quiet', title: `Runs on ${runAgent(r.agent)[1]}` }, runAgent(r.agent)[0]) : null),
      // the summary is plain text – a warning shows in its icon (orange text read like an error); red only for a failure
      chip || sum
        ? h('div', { class: `ssum dim${flag && o.cls === 'err' ? ' err' : ''}` }, chip ? projChip(dir, r.project || dir.split('/').pop()) : null, sum)
        : null,
    ),
    r.live ? h('button', { class: 'btn ghost tiny open-term', title: 'Back to this terminal (its output so far, then live)', onclick: (e) => (e.stopPropagation(), attachTerm(r.live)) }, I('terminal'), 'Open') : null,
    renameBtn(tg, 'row-ren'),
    h(
      'div',
      { class: 'smeta' },
      h('span', { class: 'stype', title: kTitle }, I(kIc, 12), kTxt),
      live
        ? h('span', { class: 'swhen' }, stateMark(waiting ? 'waiting' : 'working', { title: waiting ? null : ext ? 'working – active in the last 2 minutes' : run ? 'working – the run is in progress' : null }))
        : h('span', { class: 'swhen', title: `${ext ? 'Last activity' : 'Started'} ${fullDate(at)}${took ? ` · took ${took}` : ''}`, 'data-rel': at || '', 'data-rel-alt': r.when || null }),
      h('span', { class: 'snum', title: r.costUsd != null ? 'Cost' : r.messages != null ? 'Messages in this session' : null }, num),
    ),
  ), dir, chip, live && ext ? { ...r, lastAt: null } : r)); // its time filled after withSig // 151: kept by patchKids while it does not change
}
const RUN_KIND = {
  schedule: ['clock', 'Scheduled', 'Started by its schedule'],
  manual: ['play', 'Manual', 'Started by hand (Run now)'],
  webhook: ['webhook', 'Webhook', 'Started by a webhook call'],
};
// ---------- 069 I: the automation card – status line, history bar, legend ----------
// One entry of the bar: a glyph + word (the tooltip, the legend, screen readers) and a shape (CSS) – colour is never
// the only carrier. A verifier remark (⚠) is a done run with a mark, not a failure.
const HIST_CELL = {
  done: ['✓', 'Done', 'ok'],
  notes: ['⚠', 'Done – check this (the verifier has a remark)', 'note'], // 180
  failed: ['✗', 'Failed', 'err'],
  stopped: ['■', 'Stopped by you', 'stop'],
  missed: ['–', 'Missed', 'miss'],
  skipped: ['–', 'Skipped – the previous run was still going', 'miss'],
  'waiting-limit': ['◔', 'Plan limit – held back until the 5-hour window resets', 'miss'], // 090
  'waiting-approval': ['?', 'Waiting for your approval (Inbox)', 'run'], // 089
  running: ['●', 'Running', 'run'],
  checking: ['●', 'Checking the result', 'run'],
  waiting: ['?', 'Waiting for you', 'wait'],
};
const REASON_TXT = { timeout: 'time limit', interrupted: 'interrupted', start: 'did not start', verify: 'the check found it not done', 'missing-output': 'a required output is missing', error: 'error' };
const histCell = (e) => HIST_CELL[e.state === 'done' && e.notes ? 'notes' : e.state] || HIST_CELL.missed;
/** "When" in words: a one-time automation as "once · tue 08.12 10:00" / "once · done" (P3-2). */
function whenLabel(s) {
  if (!/^once\b/.test(s.scheduleLabel || '') || s.error) return s.scheduleLabel;
  return s.nextLabel === 'finished' ? 'once · done' : s.next ? `once · ${s.nextLabel}` : s.scheduleLabel;
}
/**
 * The status line of an automation card (069 H state → words): a glyph, one sentence, the one action that fits, and
 * under it at most one quiet line – a trend ("2 of 3 catch-ups failed …") or the last good result while it fails.
 */
function autoStatus(s, p) {
  const st = s.state || {};
  const last = st.last;
  const act = (label, fn, title) => h('button', { type: 'button', class: 'linkish as-act', title: title || label, onclick: (e) => (e.stopPropagation(), fn()) }, label);
  const openLast = (label, title) => (last?.id ? act(label, () => selectRun(last.id, p.dir), title) : null);
  let glyph = '○';
  let tone = 'muted';
  let text = errShort(st.line) || ''; // 181: "2× in a row: error_during_execution" in plain words
  let action = null;
  switch (st.status) {
    case 'invalid':
      [glyph, tone] = ['✗', 'err'];
      text = /^schedule/i.test(s.error || '') ? 'Schedule not understood – it cannot run' : 'It cannot run – check its settings';
      action = act('Fix', () => taskDialog(s.id, { dir: p.dir }), s.error || 'Edit this automation');
      break;
    case 'paused':
      [glyph, tone] = ['⏸', 'err'];
      action = act('Resume', () => toggle(s, { undo: false, dir: p.dir }), 'Turn it on again – failures count from now');
      break;
    case 'disabled':
      [glyph, tone, text] = ['⏸', 'muted', 'Paused – it does not run on its schedule'];
      break;
    case 'waiting':
      [glyph, tone, text] = ['?', 'wait', 'Waiting for you'];
      action = openLast('Answer', 'Open the run and answer its question');
      break;
    case 'running':
      [glyph, tone] = ['●', 'run'];
      action = openLast('Open', 'Watch the run');
      break;
    case 'catch-up-pending':
      [glyph, tone] = ['↻', 'muted'];
      break;
    case 'blocked': // the check before the run did not let it start (signed out / MCP not connected)
      [glyph, tone] = ['⊘', 'wait'];
      action = last?.reason === 'logged-out' ? act('Sign in…', () => agentsDlg(), 'Agents – sign in again') : openLast('Details', 'Open the entry');
      break;
    case 'waiting-limit': // held back by the plan's 5-hour window – starts after the reset
      [glyph, tone] = ['◔', 'muted'];
      break;
    case 'failing':
    case 'failed':
      [glyph, tone] = ['✗', 'err'];
      action = p?.home ? openLast('Details', 'Open the last run') : act('Fix with Claude', () => improveTask(s), 'A Claude session that reads the failed runs and fixes the automation'); // 173 e2: no project session for the Inbox
      break;
    case 'notes':
      [glyph, tone] = ['⚠', 'note']; // 180
      action = openLast('See remark', last?.note ? `The verifier: ${last.note}` : 'Open the run');
      break;
    case 'ok':
      [glyph, tone] = ['✓', 'ok'];
      break;
    case 'stopped':
      [glyph, tone] = ['■', 'muted'];
      break;
    default:
      text = 'Not run yet – ▶ runs it once now';
  }
  const trend = (st.trend || []).find((t) => t.kind !== 'error-streak');
  const lr = st.lastResult;
  const sub = trend ? `ⓘ ${errShort(trend.text)}` : lr?.text && ['failing', 'failed', 'paused', 'stopped'].includes(st.status) ? `Last good ${lr.when || ''}: ${lr.text}` : null;
  return [
    h('div', { class: `tstatus tone-${tone}`, title: [text, last?.error && errShort(last.error) !== last.error ? `Details: ${last.error}` : last?.error, last?.note].filter((x, i, all) => x && !all.slice(0, i).some((y) => y && y.includes(x))).join('\n') }, h('span', { class: 'ts-glyph', 'aria-hidden': 'true' }, glyph), h('span', { class: 'ts-text' }, text), action),
    sub ? h('div', { class: `tsub${trend ? ' tsub-trend' : ' tsub-good'}`, title: sub }, sub) : null,
  ];
}
/** The legend of the bar – once under the automations. */
function histLegend() {
  const item = (cls, label, extra = '') => h('span', { class: 'abl-item' }, h('i', { class: `ab-cell ab-${cls}${extra}`, 'aria-hidden': 'true' }), label);
  return h('div', { class: 'ab-legend', 'aria-label': 'Legend of the run bars' }, item('ok', '✓ done'), item('note', '⚠ check this'), item('err', '✗ failed'), item('stop', '■ stopped by you'), item('miss', '– missed'), item('ok', '↻ catch-up', ' cu'));
}
/**
 * The last 14 runs of an automation (069 H state.history), oldest → newest, as a bar; a tooltip says what each one was,
 * a click opens that run in its window. runs: the automation's rows (their facts give the error / remark / result).
 */
function miniHistory(runs, s, dir = state.dir) {
  const hist = s.state?.history || [];
  const byId = new Map(runs.map((r) => [r.id, r]));
  const counts = s.state?.counts;
  const sum = counts ? [counts.done && `${counts.done} done`, counts.notes && `${counts.notes} to check`, counts.failed && `${counts.failed} failed`, counts.stopped && `${counts.stopped} stopped`, counts.missed && `${counts.missed} missed`].filter(Boolean).join(' · ') : '';
  return h(
    'div',
    { class: `tlast mini-hist${hist.length ? '' : ' nohist'}`, onclick: (e) => e.stopPropagation() },
    h('div', { class: 'lbl', title: `${s.runCount} in all${sum ? `\n${sum}` : ''}` }, hist.length ? `last ${hist.length} run${hist.length === 1 ? '' : 's'}` : 'runs'),
    hist.length
      ? h(
          'div',
          { class: 'abar', role: 'list' },
          hist.map((e) => {
            const [g, label, cls] = histCell(e);
            const f = byId.get(e.id)?.facts || {};
            const why = e.state === 'failed' ? errShort(f.error) || REASON_TXT[e.reason] : e.notes ? f.note : e.state === 'done' ? f.resultLine : null;
            const meta = [e.when, TRIGGER[e.trigger] || e.trigger, f.durationMs ? dur(f.durationMs) : ''].filter(Boolean).join(' · ');
            const cu = e.catchUp ? `↻ catch-up${e.missedCount ? ` after ${e.missedCount} missed` : ''}${f.sleptMin ? ` · the computer slept ${f.sleptMin} min` : ''}` : '';
            const tip = [`${g} ${label}`, meta, cu, why].filter(Boolean).join('\n');
            return h('button', { type: 'button', role: 'listitem', class: `ab-cell ab-${cls}${e.catchUp ? ' cu' : ''}${e.state === 'running' ? ' glow-working' : e.state === 'waiting' ? ' glow-waiting' : ''}`, title: tip, 'aria-label': tip.replace(/\n/g, ', '), onclick: () => selectRun(e.id, dir) });
          }),
        )
      : h('div', { class: 'dim small' }, 'never run'),
  );
}

// ---------- 069 J: the automation's window (tab) and a run's result ----------
/** "45 s", "3 min", "1 h 32 min" – how long a run took, in words that read at a glance. */
function durWords(ms) {
  if (ms == null || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}
/** "Today" / "Yesterday" / "Wed 2 Dec" – the day a run belongs to (groups of the automation's run list). */
function dayLabel(iso, now = new Date()) {
  const t = new Date(iso || 0);
  if (!Number.isFinite(t.getTime()) || !iso) return 'Unknown day';
  const d0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((d0 - new Date(t.getFullYear(), t.getMonth(), t.getDate())) / 864e5);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return t.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(t.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}
const atHM = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
/** How a run started: [icon, word, tooltip] – catch-up, by hand, webhook, an agent over MCP, the schedule. */
function runTrigger(r) {
  if (r.trigger === 'catch-up') {
    const m = r.facts?.missedCount;
    return ['clock', 'catch-up', `A run the schedule missed${m > 1 ? ` (${m}×)` : ''}, made up for${r.facts?.sleptMin ? ` – the computer slept ${r.facts.sleptMin} min during it` : ''}`];
  }
  if (r.origin?.by === 'mcp') return ['robot', 'agent', originTitle(r.origin).replace('Created', 'Started')];
  const [ic, word, title] = RUN_KIND[r.source] || RUN_KIND.schedule;
  return [ic, word === 'Manual' ? 'by hand' : word.toLowerCase(), title];
}
/**
 * A run of an automation in words: { glyph, tone, head, text } – what the user reads first (069 J, P1-3). The error
 * is said once (the head), the result is the agent's first line; ⚠ is a remark on a done run, not a failure.
 */
function runOutcome(r) {
  const f = r.facts || {};
  const st = f.state || (r.status === 'running' ? 'running' : null);
  switch (st) {
    case 'running':
      return { glyph: '●', tone: 'run', head: 'Running', text: '' };
    case 'checking':
      return { glyph: '●', tone: 'run', head: 'Checking the result', text: f.resultLine || '' };
    case 'waiting':
      return { glyph: '?', tone: 'wait', head: 'Waiting for your answer', text: '' };
    case 'waiting-approval': // stopped at a deferred call – Approve / Deny in the Inbox
      return { glyph: '?', tone: 'wait', head: 'Waiting for your approval', text: f.error || 'Approve or deny it in the Inbox' };
    case 'failed':
      return { glyph: '✗', tone: 'err', head: f.reason === 'timeout' ? 'Time limit' : f.reason === 'verify' ? 'Not done' : f.reason === 'interrupted' ? 'Interrupted' : f.reason === 'start' ? 'Did not start' : 'Failed', text: errShort(f.error) || REASON_TXT[f.reason] || 'failed' };
    case 'stopped':
      return { glyph: '■', tone: 'muted', head: 'Stopped by you', text: '' };
    case 'missed':
      return { glyph: '–', tone: 'muted', head: 'Missed', text: 'the computer was off or asleep at that time' };
    case 'skipped':
      return { glyph: '–', tone: 'muted', head: 'Skipped', text: 'the previous run was still going' };
    case 'blocked':
      return { glyph: '⊘', tone: 'wait', head: 'Not started', text: f.error || 'the check before the run failed' };
    case 'waiting-limit': // 090
      return { glyph: '◔', tone: 'muted', head: 'Plan limit', text: f.error || 'the 5-hour window was almost used up – the run starts after the reset' };
    case 'done':
      return { glyph: f.note ? '⚠' : '✓', tone: f.note ? 'note' : 'ok', head: f.note ? 'Done – check this' : 'Done', text: f.resultLine || '' }; // 180
    default:
      return { glyph: '○', tone: 'muted', head: r.status || '—', text: errShort(r.error) || '' };
  }
}
/** The automation's runs (newest first) – the same entries as its bar (missed records folded into their catch-up are not here). */
const taskRuns = (p, id) => (p?.runs || []).filter((r) => r.kind === 'run' && r.scheduleId === id);
/** Opens an automation in its own window (tab) – also selects it (the keys r / e / i act on it). */
function openTaskView(id, dir = state.dir) {
  const s = projOf(dir)?.schedules.find((x) => x.id === id) || null;
  if (dir === state.dir) state.task = id;
  openTab({ type: 'task', dir, id, title: s?.name || null });
}
/** A run opened from the automation's window: Back returns there (not to the Overview). */
function openRunFrom(id, from) {
  const t = { type: 'run', dir: tabOf(from)?.dir || state.dir, runId: id };
  t.key = tabKey(t);
  const have = tabOf(t.key);
  (have || t).from = from;
  openTab(have || t);
}
/** ‹ previous / next › of a run: the same window shows the other run (no new tab for every step). */
function swapRun(id) {
  const t = curTab();
  if (t.type !== 'run') return selectRun(id);
  const key = tabKey({ type: 'run', dir: t.dir, runId: id });
  if (tabOf(key)) return activateTab(key);
  t.runId = id;
  t.key = key;
  t.title = null;
  tabs.active = tabs.shown = key;
  state.runId = id;
  saveTabs();
  renderTabbar();
  $('detail').scrollTop = 0;
  refresh();
}
/** One run in the automation's list: glyph · result in words · when · how long · how it started. */
function taskRunRow(r, from) {
  const o = runOutcome(r);
  const [tIc, tWord, tTitle] = runTrigger(r);
  const live = r.status === 'running';
  const took = r.facts?.durationMs ? durWords(r.facts.durationMs) : live ? 'now' : '';
  return h(
    'button',
    { type: 'button', class: `trun tone-${o.tone}${live ? ' glow-working' : ''}`, 'data-id': r.id, title: [`${o.glyph} ${o.head}`, o.text, r.facts?.note ? `⚠ ${r.facts.note}` : '', fullDate(r.startedAt)].filter(Boolean).join('\n'), onclick: () => openRunFrom(r.id, from) },
    h('span', { class: 'ts-glyph', 'aria-hidden': 'true' }, o.glyph),
    h('span', { class: 'tr-main' }, h('span', { class: 'tr-text' }, o.tone === 'err' || o.tone === 'muted' || !o.text ? h('b', {}, o.head) : null, (o.tone === 'err' || o.tone === 'muted') && o.text ? ' · ' : null, o.text), r.facts?.note ? h('span', { class: 'tr-note' }, '⚠ remark') : null),
    h('span', { class: 'tr-when' }, atHM(r.startedAt)),
    h('span', { class: 'tr-dur' }, took),
    h('span', { class: 'tr-trig', title: tTitle }, I(tIc, 12), h('span', {}, tWord)),
  );
}
/** The window of one automation (069 J, P2-2): head, status, stats, trend, the bar, its runs by day, prompt. */
function renderTaskView(t) {
  const d = $('detail');
  d.className = 'task-view';
  const p = projOf(t.dir);
  const s = p ? p.schedules.find((x) => x.id === t.id) : null;
  if (!s) return fill(d, h('div', { class: 'd-head' }, backBtn('detail'), h('div', { class: 'd-title' }, t.title || 'Automation')), h('div', { class: 'none' }, p ? 'This automation is not in domek.json any more.' : 'Loading…'));
  retitleTab(t, s.name);
  const st = s.state || {};
  const runs = taskRuns(p, s.id);
  const live = runs.some((r) => r.status === 'running');
  const stats = st.stats || {};
  const stat = (n, label, cls, title) => h('div', { class: `tv-stat ${cls}`, title }, h('b', {}, String(n)), h('span', {}, label));
  const nextTxt = s.error ? '—' : st.status === 'paused' || !s.enabled ? 'paused' : s.nextLabel;
  // the runs, by day; the first 30 unless "Show all"
  state.taskAll ||= new Set();
  const all = state.taskAll.has(s.id);
  const shown = all ? runs : runs.slice(0, 30);
  const groups = [];
  for (const r of shown) {
    const label = dayLabel(r.startedAt);
    if (groups.at(-1)?.label !== label) groups.push({ label, runs: [] });
    groups.at(-1).runs.push(r);
  }
  state.tvOpen ||= {};
  const fold = (key, title, body) => h('details', { class: 'sec tv-fold', open: !!state.tvOpen[key], ontoggle: (e) => (state.tvOpen[key] = e.target.open) }, h('summary', { class: 'sec-title' }, title), body);
  fill(
    d,
    h(
      'div',
      { class: 'd-head' },
      backBtn('detail'),
      h('div', { class: 'd-title' }, s.name),
      h(
        'div',
        { class: 'tv-acts' },
        h('button', { class: 'btn primary run-now', disabled: !!s.error || live, title: s.error ? 'It cannot run until its settings are fixed' : live ? 'Already running' : 'Run it now, once (r)', 'data-act': runKey(p.dir, s.id), onclick: () => runNow(s, p.dir) }, I('play', 12), h('span', { class: 'tv-lbl' }, live ? 'Running…' : 'Run now')),
        h('button', { class: 'btn ghost tv-edit', title: 'Edit this automation (e)', onclick: () => taskDialog(s.id, { dir: p.dir }) }, I('edit', 13), h('span', { class: 'tv-lbl' }, 'Edit')),
        h('button', { class: 'btn ghost icon task-more', title: 'More – improve, duplicate, delete', 'aria-label': `More for ${s.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-menu-key': `tv:${s.id}`, onclick: (e) => ctxMenu(e, taskMenuItems(s, p.dir), { below: true }) }, I('more')),
      ),
    ),
    h(
      'div',
      { class: 'tv-meta' },
      h(
        'label',
        { class: `switch${s.error ? ' blocked' : ''}`, title: s.error ? 'It cannot run until its settings are fixed' : s.enabled ? 'On – click to pause' : 'Paused – click to turn on' },
        h('input', { type: 'checkbox', checked: s.enabled, 'aria-label': `${s.name}: ${s.enabled ? 'on' : 'paused'}`, disabled: !!s.error && !s.prompt, onchange: () => toggle(s) }),
        h('span', { class: 'slider' }),
      ),
      h('span', {}, whenLabel(s)),
      h('span', { class: 'sep' }, '·'),
      h('span', { class: `t-agent agent-${s.agent}` }, I('robot', 12), runAgent(s.agent)[0]),
      s.timeoutMin ? [h('span', { class: 'sep' }, '·'), h('span', { title: 'Time limit of a run (timeoutMin)' }, `limit ${s.timeoutMin} min`)] : null,
      s.catchUp ? [h('span', { class: 'sep' }, '·'), h('span', { title: 'A missed run is made up for once the computer is fully awake' }, '↻ catch-up')] : null,
      h('span', { class: 'sep' }, '·'),
      h('span', { class: s.enabled && !s.error ? 'accent' : 'dim' }, `next ${nextTxt}`),
    ),
    h('div', { class: 'tv-status' }, autoStatus(s, p)),
    // the trends the status box does not say already (it shows the first one besides the streak; a streak is its line)
    (st.trend || []).filter((x, k, all) => x !== all.find((y) => y.kind !== 'error-streak') && (x.kind !== 'error-streak' || st.status !== 'failing')).map((x) => h('div', { class: 'tv-trend' }, h('span', { class: 'hint-ic', 'aria-hidden': 'true' }, 'i'), errShort(x.text))),
    runs.length
      ? h(
          'div',
          { class: 'tv-stats' },
          stat(stats.done ?? 0, 'done', 'ok', 'Runs that did their job (with or without a remark)'),
          stat(stats.notes ?? 0, 'of them with ⚠', 'note', 'Done, but the verifier noted something (⚠) – counted in done too'),
          stat(stats.failed ?? 0, 'failed', 'err', 'Runs that did not deliver – error, time limit, the check found it not done'),
          stats.stopped ? stat(stats.stopped, 'stopped', 'muted', 'Stopped by you') : null,
          stats.missed ? stat(stats.missed, 'missed', 'muted', 'Missed by the schedule (computer off or asleep)') : null,
          stat(stats.avgMs ? durWords(stats.avgMs) : '—', 'average', 'muted', 'Average time of the runs that did their job'),
        )
      : null,
    runs.length ? h('div', { class: 'tv-bar' }, miniHistory(runs, s), histLegend()) : null,
    h(
      'div',
      { class: 'sec tv-runs' },
      h('div', { class: 'sec-title' }, `Runs`, h('span', { class: 'dim' }, ` ${runs.length}`)),
      runs.length ? null : h('div', { class: 'none' }, 'Not run yet – Run now runs it once.'),
      groups.map((g) => h('div', { class: 'tv-day' }, h('div', { class: 'tv-day-h' }, g.label), g.runs.map((r) => taskRunRow(r, t.key)))),
      runs.length > shown.length ? h('button', { class: 'btn ghost more-btn', onclick: () => (state.taskAll.add(s.id), renderDetail()) }, `Show all ${runs.length}`) : null,
    ),
    fold('prompt', 'Prompt', h('pre', { class: 'prompt' }, s.prompt || '')),
    s.check ? fold('check', 'Success criteria (the verifier)', h('div', { class: 'tv-check' }, s.check)) : null,
  );
  syncGlow(d);
}
// the type of a session as a quiet icon + word (was a raw "chat" / "external" tag)
const SESS_KIND = {
  chat: ['chat', 'Chat', 'A chat started in domek.sh'],
  'chat-external': ['chat', 'Chat', 'A session started outside domek.sh, continued here as a chat'],
  terminal: ['terminal', 'Terminal', 'An interactive session in the built-in terminal'],
  shell: ['terminal', 'Shell', 'Your login shell in the built-in terminal'],
  external: ['external', 'Outside', 'Started outside domek.sh (Claude Code or Hermes Agent run directly in this folder)'],
  // 069 L: claude -p started by a script, cron or another scheduler; Zeno's own add / improve session
  elsewhere: ['external', 'Elsewhere', 'Run from elsewhere – claude -p started outside domek.sh (a script, a cron job, another scheduler)'],
  helper: ['sparkle', 'Setup', 'With Claude – the session domek.sh opened to add or improve an automation with Claude'],
};
/**
 * 069 L (P2-1): the runs started from elsewhere (claude -p, Hermes cron) – one folded row at the end of Sessions:
 * how many, how many jobs, the last one; a hint when a job repeats an automation of this project (visible folded);
 * unfolded: per job, its runs (newest first).
 */
function elsewhereGroup(rows, liveOf) {
  const jobs = new Map();
  for (const r of rows) {
    const k = r.group || sessTitle(r).title;
    if (!jobs.has(k)) jobs.set(k, []);
    jobs.get(k).push(r);
  }
  const at = (r) => r.lastAt || r.startedAt || '';
  const newest = rows.reduce((a, b) => (at(b) > at(a) ? b : a), rows[0]);
  const dups = [...new Map(rows.filter((r) => r.dupOf).map((r) => [r.dupOf.id, r.dupOf])).values()];
  const open = !!state.bgOpen;
  const liveN = rows.filter(liveOf).length;
  const names = [...jobs.keys()];
  const what = names.length === 1 ? names[0] : `${names.length} jobs`;
  const toggle = () => ((state.bgOpen = !state.bgOpen), (state.sig = null), render());
  const n = (k, one) => `${k} ${one}${k === 1 ? '' : 's'}`;
  return h(
    'div',
    { class: `bg-group${open ? ' open' : ''}` },
    h(
      'button',
      { type: 'button', class: 'bg-head', 'aria-expanded': open ? 'true' : 'false', title: 'Runs of claude -p started outside domek.sh in this folder – by a script, a cron job or another scheduler. Not conversations: shown apart.', onclick: toggle },
      I(open ? 'chevron-down' : 'chevron-right', 14),
      h('span', { class: 'bg-title' }, 'Run from elsewhere'),
      h('span', { class: 'dim' }, ` ${rows.length}`),
      liveN ? h('span', { class: 'live-dot bg-live' }, 'running') : null,
      h('span', { class: 'bg-sub dim', title: names.join('\n') }, `${what} · last ${relTime(at(newest)) || '—'}`),
    ),
    dups.map((d) =>
      h(
        'div',
        { class: 'bg-dup' },
        I('warning', 13),
        h('span', {}, 'Same prompt as your automation ', h('button', { type: 'button', class: 'linklike bg-dup-link', title: 'Open the automation', onclick: () => openTaskView(d.id) }, `“${d.name}”`), ' – the same work may run twice.'),
        infoTip('Something outside domek.sh (a cron job, a script, another scheduler) runs claude -p in this folder with the same prompt as this automation. If it is the same job, keep one: turn the automation off here, or remove the other scheduler.'),
      ),
    ),
    open
      ? h(
          'div',
          { class: 'bg-runs' },
          [...jobs].map(([name, list]) => [
            jobs.size > 1 || list.length > 1 ? h('div', { class: 'bg-job-head' }, h('span', { class: 'bg-job-name' }, name), h('span', { class: 'dim' }, ` · ${n(list.length, 'run')}`)) : null,
            (state.bgAll ? list : list.slice(0, 5)).map((r) => sessionRow(r, liveOf(r))),
            !state.bgAll && list.length > 5 ? h('button', { class: 'btn ghost more-btn', onclick: () => ((state.bgAll = true), (state.sig = null), render()) }, `Show all ${list.length}`) : null,
          ]),
        )
      : null,
  );
}
// Claude Code writes these as "user" lines – never a title (the server skips them too, src/session.js isSystemNote;
// this catches names saved before that)
const SYS_NOTE = /^\s*(\[(Request interrupted by user|Request cancelled by user|Interrupted by user)[^\]]*\]|This session is being continued from a previous conversation\b)/i;
/**
 * The title of a session row (035): a name given by hand > the first real prompt > the summary's first sentence.
 * Returns { title, fromSummary } – a title taken from the summary is not repeated under it.
 */
function sessTitle(r) {
  if (r.nameLocked && r.name) return { title: r.name, fromSummary: false };
  // shells saved before "Shell · 14:32" were all "Terminal session" – named by their start time here too
  if ((r.source === 'shell' || r.agent === 'shell') && (!r.name || /^(Terminal session|Custom session(: shell)?)$/.test(r.name))) return { title: shellTitle(r.startedAt), fromSummary: false };
  const t = String(r.name || '').replace(/^Custom session(?::\s*|$)/, '').trim();
  if (t && !SYS_NOTE.test(t)) return { title: t, fromSummary: false };
  const s = String(r.summary || (r.recap?.state === 'done' ? r.recap.summary : '') || '').replace(/\s+/g, ' ').trim();
  if (s) {
    const first = s.split(/(?<=[.!?])\s/)[0];
    return { title: first.length > 90 ? `${first.slice(0, 88)}…` : first, fromSummary: true };
  }
  // the server's title (a live terminal's first prompt, else "Claude · 14:32") – never "Untitled session"
  if (r.title && !/^Custom session\b/.test(r.title)) return { title: r.title, fromSummary: false };
  return { title: r.source === 'shell' ? 'Shell' : agentTimeTitle(r.agent, r.startedAt), fromSummary: false };
}
/** "Claude · 14:32" / "Hermes · 3 Dec 14:32" – a session with nothing to name it by (like shellTitle). */
function agentTimeTitle(agent, iso) {
  return shellTitle(iso).replace(/^Shell/, agentInfo(agent).short);
}
/** A session's automatic name without "Custom session: " ('' for the bare default) – src/session.js sessionDisplayName. */
const sessDisplay = (name) => {
  const t = String(name || '').replace(/^Custom session(?::\s*|\s*$)/, '').trim();
  return t && !SYS_NOTE.test(t) ? t : '';
};
/** a title as people see it – without the "(continued)" the server adds to a resumed terminal's title. */
const plainTitle = (t) => String(t || '').replace(/\s*\(continued\)\s*$/, '');
/** "Shell · 14:32" (today) / "Shell · 3 Dec 14:32" – like src/session.js shellName. */
function shellTitle(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 'Shell';
  const d = new Date(t);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === new Date().toDateString() ? `Shell · ${hm}` : `Shell · ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${hm}`;
}
/** "5 min ago", "3 h ago", "yesterday", "4 days ago", else the date – the full date goes into the tooltip. */
function relTime(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = Math.round((now - t) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const hrs = Math.round(m / 60);
  if (hrs < 24) return `${hrs} h ago`;
  const days = Math.round(hrs / 24);
  if (days < 2) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(new Date(t).getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
}
const fullDate = (iso) => (iso && Number.isFinite(Date.parse(iso)) ? new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
/** One row of the Sessions list (035): agent · title + up to 2 lines of summary · type · when · cost / messages; live ones glow. */
function sessionRow(r, live) {
  const ext = r.kind === 'external';
  const la = live ? liveRow({ type: r.mode === 'chat' ? 'chat' : r.live ? 'term' : 'run', dir: state.dir, id: r.id, runId: r.id, pty: r.live }) : null;
  const st = la?.state || null;
  const unread = unreadOf(la);
  const agent = agentOrShell(r.agent);
  const open = () => (ext ? openExternal(state.dir, r) : r.mode === 'chat' ? openChat(state.dir, r.id) : r.live ? attachTerm(r.live) : selectRun(r.id));
  const { title: shown, fromSummary } = sessTitle(r);
  const tg = { dir: state.dir, ref: r.id, title: shown };
  const [kIc, kTxt, kTitle] = (ext && r.headless ? SESS_KIND.elsewhere : ext && r.helper ? SESS_KIND.helper : null) || SESS_KIND[r.source] || ['chat', 'Session', 'A session'];
  const at = ext ? r.lastAt || r.startedAt : r.startedAt;
  const num = r.costUsd != null ? cost(r.costUsd, 2) : r.messages != null ? `${r.messages} msg${r.messages === 1 ? '' : 's'}` : '';
  // a row that did not change stays the same node across refreshes (patchKids) – the signature is everything its
  // handlers use; a live row shows "live", not its time, so its last activity moving (every write) does not rebuild it
  const sigData = live && ext ? { ...r, lastAt: null } : r;
  return tickTimes(withSig(h(
    'div',
    { class: `sessrow${live ? ` live ${glowCls(st || (ext ? 'idle' : 'working'))}` : ''}`, 'data-source': r.source || '', ...kbRow(`sess:${r.id}`), onclick: open, ...holdToRename(tg) },
    agentIcon(agent),
    h('div', { class: 'smain' }, h('div', { class: 'sname', title: shown }, shown), r.summary && !fromSummary ? h('div', { class: 'ssum dim' }, r.summary) : null),
    renameBtn(tg, 'row-ren'),
    h(
      'div',
      { class: 'smeta' },
      h('span', { class: 'stype', title: kTitle }, I(kIc, 12), kTxt),
      live
        ? h('span', { class: 'swhen' }, stateMark(st || 'working', { unread, title: ext && !st ? 'working – active in the last 2 minutes' : null })) // 151 e2: one state mark
        : h('span', { class: 'swhen', title: `${ext ? 'Last activity' : 'Started'} ${fullDate(at)}`, 'data-rel': at || '', 'data-rel-alt': r.when || null }),
      h('span', { class: 'snum', title: r.costUsd != null ? 'Cost of this session' : r.messages != null ? 'Messages in this session' : null }, num),
    ),
  ), state.dir, sigData, live, st, unread)); // 151: its time filled after withSig (any container)
}

// ---------- detail panel ----------
function section(title, ...body) {
  return h('div', { class: 'sec' }, h('div', { class: 'sec-title' }, title), ...body);
}
/**
 * Declared inputs / outputs of a run (028): "Waiting for your answer" (open questions, the Inbox's form), "Outputs"
 * (declared: delivered ✓ with a tile / missing ✗, plus extra ones) and "Inputs" (answers given).
 */
function runIOSections(r) {
  const io = r.io;
  if (!io) return [];
  const open = io.requests.filter((q) => q.state === 'open');
  const answered = io.requests.filter((q) => q.answer);
  const missing = new Set(r.missingOutputs || []);
  return [
    open.length
      ? h(
          'div',
          { class: 'sec waiting-answer glow-waiting' },
          h('div', { class: 'sec-title' }, 'Waiting for your answer'),
          open.map((q) => h('div', { class: 'wait-q' }, h('div', { class: 'inbox-q' }, q.question), q.name ? h('div', { class: 'dim small' }, `input "${q.name}" · ${q.type}`) : null, answerForm({ runId: r.id, requestId: q.id, inputType: q.type, options: q.options }))),
        )
      : null,
    io.outputs.length
      ? section(
          'Outputs',
          h(
            'div',
            { class: 'out-list' },
            io.outputs.map((o) =>
              o.output
                ? h('div', { class: 'out-row ok' }, h('div', { class: 'out-mark' }, I('check', 14)), outputTile(r.id, { name: o.name, ...o.output }, { dir: state.dir }))
                : h('div', { class: `out-row ${missing.has(o.name) || (o.required && r.status !== 'running' && r.outcome !== 'waiting') ? 'missing' : 'pending'}` }, h('div', { class: 'out-mark' }, missing.has(o.name) ? I('error', 14) : '·'), h('div', {}, h('b', {}, o.name), h('span', { class: 'pill small muted' }, o.type), o.required ? null : h('span', { class: 'dim small' }, ' optional'), h('div', { class: 'dim small' }, missing.has(o.name) ? 'missing – not delivered by this run' : r.status === 'running' || r.outcome === 'waiting' ? 'not delivered yet' : 'not delivered'), o.description ? h('div', { class: 'dim small' }, o.description) : null)),
            ),
          ),
        )
      : null,
    answered.length
      ? section(
          'Inputs',
          h(
            'ul',
            { class: 'in-list' },
            answered.map((q) => h('li', {}, h('b', {}, q.name || q.question.slice(0, 60)), ': ', [q.answer.choice, q.answer.text, ...(q.answer.files || []).map((f) => `file ${f}`)].filter((x) => x != null && x !== '').join(' · ') || '(empty)', h('span', { class: 'dim small' }, ` · ${since(q.answer.at)} ago`))),
          ),
        )
      : null,
  ];
}

/** Files of a run (022): pinned to the task, attached to the webhook call, warnings about them – tiles like the chat's. */
function runFilesSection(r) {
  const pinned = r.taskFiles || [];
  const hook = r.webhookFiles || [];
  const warn = r.fileWarnings || [];
  if (!pinned.length && !hook.length && !warn.length) return null;
  const dir = state.dir;
  return section(
    'Files',
    h(
      'div',
      { class: 'ftiles run-files' },
      pinned.map((p) => fileTile({ dir, path: p }, { name: p.split('/').pop(), label: /^\.(domek|zenoblue|zenobot|cc-scheduler)\/files\//.test(p) ? 'uploaded to the automation' : `pinned · ${p}` })),
      hook.map((f) => fileTile({ dir, path: f.path }, { name: f.name, size: f.size, label: f.input ? `from the webhook → input "${f.input}"` : 'from the webhook' })),
    ),
    warn.map((w) => h('div', { class: 'hint warn' }, `${w}`)),
  );
}

// ---------- 070 M2: Context – what each agent sees (instructions, skills, MCP), read only ----------
// A window like an automation's (#detail). dir = a project, null = the global layer (Settings → Agents). The scan
// (src/context.js, schema 1) runs on open and on Refresh only – never on every refresh of the page.
const CX_AGENTS = [
  ['claude', 'Claude Code', 'Claude'],
  ['hermes', 'Hermes', 'Hermes'],
  ['antigravity', 'Antigravity', 'agy'],
];
const CX_MARK = { sees: '✓', warn: '⚠', no: '✗', na: '–' };
const CX_WORD = { sees: 'sees', warn: 'divergence', no: 'does not see', na: 'not applicable' };
const ctxV = { cache: new Map(), open: {} };
/** Opens the Context window of a project (dir) or the global one (null). */
function openContext(dir = state.dir) {
  openTab({ type: 'context', dir: dir || null, title: dir ? 'Context' : 'Global context' });
}
async function loadContext(t, force = false) {
  const key = t.dir || '';
  const have = ctxV.cache.get(key);
  if (have?.loading || (have && !force)) return;
  ctxV.cache.set(key, { ...(have || {}), loading: true });
  if (tabs.shown === t.key) renderDetail();
  let r;
  try {
    r = window.ccs.contextStatus ? await window.ccs.contextStatus(t.dir || null) : { ok: false, error: 'not available here' };
  } catch (e) {
    r = { ok: false, error: e?.message || String(e) };
  }
  ctxV.cache.set(key, { loading: false, at: Date.now(), r: r?.ok ? r.context : have?.r || null, apply: r?.ok ? r.apply || null : have?.apply || null, error: r?.ok ? null : r?.error || 'the scan failed' });
  loadAgents(force).then(() => tabs.shown === curTab()?.key && curTab().type === 'context' && renderDetail());
  if (tabs.shown === t.key) renderDetail();
}
/** One ✓ ⚠ ✗ – cell: the mark, a word under it (source or kind), the reason in the tooltip. */
function cxCell(c, id, short) {
  const st = c?.state || 'na';
  const what = st === 'sees' || st === 'warn' ? c.source || c.kind || '' : '';
  const tip = [`${short}: ${CX_WORD[st]}${c?.uncertain ? ' (not confirmed)' : ''}`, c?.reason, c?.uncertainWhy].filter(Boolean).join('\n');
  return h('span', { class: `cx-cell cx-${st} cx-ag-${id}`, title: tip }, h('span', { class: 'cx-who' }, short), h('b', { class: 'cx-mk' }, CX_MARK[st] || '?', c?.uncertain ? '?' : ''), what ? h('span', { class: 'cx-what' }, what) : null);
}
/** The reasons of the cells that are not ✓ – as text (a phone has no hover). */
function cxWhy(agents) {
  const lines = CX_AGENTS.filter(([id]) => agents[id] && agents[id].state !== 'sees' && agents[id].reason).map(([id, , short]) => h('div', {}, h('b', {}, `${short} ${CX_MARK[agents[id].state]} `), agents[id].reason));
  return lines.length ? h('div', { class: 'cx-why' }, lines) : null;
}
function cxRow(name, agents, src, extra) {
  return h('div', { class: 'cx-row' }, h('div', { class: 'cx-name', title: name }, name, extra ? h('span', { class: 'cx-extra' }, extra) : null), h('div', { class: 'cx-cells' }, CX_AGENTS.map(([id, , short]) => cxCell(agents[id], id, short))), h('div', { class: 'cx-src', title: src }, src), cxWhy(agents));
}
const cxHead = () => h('div', { class: 'cx-row cx-headrow', 'aria-hidden': 'true' }, h('div', { class: 'cx-name' }), h('div', { class: 'cx-cells' }, CX_AGENTS.map(([id, label]) => h('span', { class: `cx-cell cx-ag-${id}` }, label))), h('div', { class: 'cx-src' }, 'source'));
function cxFold(key, title, body, open = false) {
  return h('details', { class: 'cx-fold', open: ctxV.open[key] ?? open, ontoggle: (e) => (ctxV.open[key] = e.target.open) }, h('summary', {}, title), body);
}
const cxLegend = () =>
  h(
    'div',
    { class: 'cx-legend dim small' },
    [
      ['sees', 'sees'],
      ['warn', 'divergence / needs trust'],
      ['no', 'does not see'],
      ['na', 'not applicable'],
    ].map(([st, w]) => h('span', { class: `cx-${st}` }, h('b', { class: 'cx-mk' }, CX_MARK[st]), ` ${w}`)),
    h('span', {}, h('b', { class: 'cx-mk' }, '?'), ' not confirmed'),
  );
/** Agents installed here (Settings → Agents): a column of an agent that is not installed is muted. */
function cxAgentsBar() {
  const list = agentsInfo.list || [];
  return h(
    'div',
    { class: 'cx-agents' },
    CX_AGENTS.map(([id, label]) => {
      const a = list.find((x) => x.id === id);
      const [tone, word] = !a ? ['muted', 'checking…'] : a.state === 'ready' ? ['ok', a.version ? `ready · ${String(a.version).split(/\s/)[0]}` : 'ready'] : a.state === 'signed-out' ? ['warn', 'installed · not signed in'] : ['err', 'not installed'];
      return h('span', { class: `chip ${tone} cx-agent`, title: a ? `${label}: ${word}${a.path ? `\n${a.path}` : ''}` : label }, h('i', { class: 'dot' }), h('b', {}, label), h('span', {}, word));
    }),
    h('button', { class: 'btn ghost tiny cx-agents-btn', type: 'button', title: 'Install or sign in (Settings → Agents)', onclick: () => agentsDlg() }, 'Agents…'),
  );
}
function cxInstructions(ins, global) {
  const rows = CX_AGENTS.map(([id, label, short]) => {
    const a = ins.agents[id] || { state: 'na', reads: [], ignored: [] };
    const reads = a.reads.filter((x) => !x.empty).map((x) => `${x.display}${x.via === 'import' ? ' (import)' : x.via === 'link' ? ' (link)' : ''}`);
    return h(
      'div',
      { class: `cx-ins cx-${a.state}` },
      h('div', { class: 'cx-ins-head' }, h('b', { class: 'cx-mk', title: CX_WORD[a.state] }, CX_MARK[a.state] || '?', a.uncertain ? '?' : ''), h('span', { class: 'cx-ins-who' }, label), h('span', { class: 'cx-ins-what mono' }, reads.join(', ') || (a.state === 'sees' ? '' : ''))),
      a.reason ? h('div', { class: 'cx-ins-note dim small' }, a.reason) : null,
      a.uncertainWhy ? h('div', { class: 'cx-ins-note dim small' }, `not confirmed: ${a.uncertainWhy}`) : null,
      a.ignored.map((x) => h('div', { class: 'cx-ins-note dim small' }, h('span', { class: 'mono' }, x.display), ` – not read: ${x.reason}`)),
    );
  });
  const g = ins.global;
  return [
    h('div', { class: 'cx-ins-list' }, rows),
    ins.shared ? h('div', { class: 'dim small cx-note' }, h('span', { class: 'mono' }, ins.shared.display), ins.shared.note ? ` – ${ins.shared.note}` : '') : null,
    !global && g
      ? h('div', { class: 'cx-ins-global small' }, h('span', { class: 'dim' }, 'Global instructions: '), CX_AGENTS.map(([id, , short]) => cxCell(g.agents[id], id, short)), h('button', { type: 'button', class: 'linkish', onclick: () => openContext(null) }, 'Global context ›'))
      : null,
  ];
}
function cxTable(kind, rows, r) {
  const layer = r.scope;
  const mine = rows.filter((x) => x.scope === layer);
  const others = rows.filter((x) => x.scope !== layer);
  const bundled = kind === 'skills' ? mine.filter((x) => x.sources.length && x.sources.every((s) => s.bundled)) : [];
  const main = mine.filter((x) => !bundled.includes(x));
  const srcOf = kind === 'skills' ? (x) => [...new Set(x.sources.map((s) => `${s.display}${s.kind === 'link' ? ' (link)' : ''}`))].join(', ') : (x) => [...new Set(x.sources.map((s) => s.display || s.origin))].join(', ');
  const extraOf = kind === 'skills' ? (x) => (x.identical ? null : 'copies differ') : (x) => [x.sources[0]?.transport, x.identical ? null : 'entries differ'].filter(Boolean).join(' · ') || null;
  const list = (xs) => h('div', { class: 'cx-table' }, cxHead(), xs.map((x) => cxRow(x.name, x.agents, srcOf(x), extraOf(x))));
  return [
    main.length ? list(main) : h('div', { class: 'dim small cx-none' }, kind === 'skills' ? (layer === 'global' ? 'No global skills.' : 'No skills in this project.') : layer === 'global' ? 'No global MCP servers.' : 'No MCP servers in this project.'),
    bundled.length ? cxFold(`${kind}:bundled`, `${bundled.length} skill${bundled.length === 1 ? '' : 's'} bundled with Hermes – only Hermes has them`, list(bundled)) : null,
    others.length && layer === 'project' ? cxFold(`${kind}:global`, `Plus ${others.length} global ${kind === 'skills' ? `skill${others.length === 1 ? '' : 's'}` : `server${others.length === 1 ? '' : 's'}`} (all projects)`, list(others)) : null,
  ];
}
// ---------- 070 M3: Apply in a project – a preview of each fix, Apply (a copy first), Undo ----------
// The server works the change out again from a fresh scan (src/context-apply.js); the page only names the proposal
// (code + item), shows the preview and sends back its hash. 070 M4: the same for the global layer (t.dir === null):
// every global change needs the confirm box, and only on the machine that runs Zeno (a phone previews only).
ctxV.plan = null; // the open preview: { key, dir, code, item, loading, res, choice, confirm }
const cxPlanKey = (p) => `${p.code}\u0000${p.item ?? ''}`;
const CX_DONE = {
  'add-agents-md': 'Renamed to AGENTS.md',
  'compare-skill': 'Skill copies made one',
  'link-global-instructions': 'Global instructions linked',
  'shared-global-instructions': 'Global instructions moved to ~/.agents/AGENTS.md',
  'share-global-skill': 'Skill shared from ~/.agents/skills',
  'replace-imported-copy': 'Hermes copy replaced by the shared skill',
  'install-zenobot-skill': 'domek skill installed',
  'move-claude-to-agents': 'CLAUDE.md moved to AGENTS.md',
  'fill-agents-md': 'AGENTS.md filled from CLAUDE.md',
  'import-agents-in-claude': 'CLAUDE.md now imports AGENTS.md',
  'move-skill-to-agents': 'Skill moved to .agents/skills',
  'link-skill-for-claude': 'Skill linked for Claude',
  'fix-skill-front-matter': 'Front matter fixed',
  'hermes-trust': 'Hermes trusts this repository',
  'add-mcp': 'MCP server added',
  'compare-mcp': 'MCP entries made the same',
};
const CX_KIND = { create: ['ok', 'new file'], modify: ['warn', 'changes'], move: ['info', 'move'], link: ['info', 'symlink'], stash: ['warn', 'to the copy folder'], replace: ['warn', 'becomes a symlink'] };
/** global Apply / Undo only where Zeno runs – the desktop app, or a browser on that machine (serve refuses others). */
const cxGlobalHere = () => !state.web || !!state.web.localRequest;
async function cxPreview(t, p, choice = null) {
  const key = cxPlanKey(p);
  const prev = ctxV.plan?.key === key && ctxV.plan.dir === t.dir ? ctxV.plan : null;
  ctxV.plan = { key, dir: t.dir, code: p.code, item: p.item ?? null, loading: true, res: prev?.res || null, choice, confirm: false };
  renderDetail();
  let res;
  try {
    res = await window.ccs.contextPlan(t.dir, p.code, p.item ?? null, choice ? { choice } : {});
  } catch (e) {
    res = { ok: false, error: e?.message || String(e) };
  }
  if (ctxV.plan?.key !== key || ctxV.plan.dir !== t.dir) return; // closed or another one opened meanwhile
  ctxV.plan = { ...ctxV.plan, loading: false, res };
  if (tabs.shown === t.key) renderDetail();
}
function cxClosePlan() {
  ctxV.plan = null;
  renderDetail();
}
async function cxApply(t, pl) {
  const x = pl.res?.plan;
  if (!x) return;
  const r = await act(`cx-apply:${pl.key}`, () => window.ccs.contextApply(t.dir, pl.code, pl.item, { expect: x.hash, confirm: pl.confirm === true, ...(pl.choice ? { choice: pl.choice } : {}) }));
  if (!r) return;
  if (r.ok && r.state === 'applied') {
    ctxV.plan = null;
    toast(`✓ ${CX_DONE[pl.code] || 'Applied'} – a copy is kept`, 'ok', { action: { label: 'Undo', run: () => cxUndo(t, r.id) } });
    for (const w of (r.warnings || []).filter((w) => !x.warnings.includes(w))) toast(`⚠ ${w}`, 'warn', { ms: 9000 });
  } else if (r.ok) {
    ctxV.plan = null;
    toast('Nothing to do – it is already fixed', 'info');
  } else {
    if (r.plan) ctxV.plan = { ...pl, res: { ok: true, plan: r.plan }, confirm: false };
    toast(`✗ ${r.error}`, 'err');
  }
  loadContext(t, true);
}
async function cxUndo(t, id = null) {
  const r = await act(`cx-undo:${t.dir}`, () => window.ccs.contextUndo(t.dir, id));
  if (!r) return;
  toast(r.ok ? `↻ Undone: ${CX_DONE[r.code] || r.title || 'the last change'}` : `✗ ${r.error}`, r.ok ? 'info' : 'err');
  loadContext(t, true);
}
/** The persistent "Undo last change" bar (the toast's Undo goes away after a few seconds). */
function cxLastChange(t, last) {
  return h(
    'div',
    { class: 'cx-last' },
    I('refresh', 14),
    h('span', { class: 'cx-last-text' }, h('b', {}, 'Last change: '), CX_DONE[last.code] || last.title, last.at ? h('span', { class: 'dim' }, ` · ${ago(last.at)}`) : null),
    h('button', { class: 'btn ghost small cx-undo-btn', type: 'button', 'data-act': `cx-undo:${t.dir}`, disabled: !t.dir && !cxGlobalHere(), title: !t.dir && !cxGlobalHere() ? 'Only on the computer that runs domek.sh' : 'Put the files back as they were before this change (only while nobody changed them since)', onclick: () => cxUndo(t, last.id) }, 'Undo last change'),
  );
}
function cxDiff(text) {
  return h(
    'pre',
    { class: 'cx-diff' },
    String(text)
      .split('\n')
      .map((l) => h('span', { class: l.startsWith('+ ') ? 'add' : l.startsWith('- ') ? 'del' : l === '…' ? 'gap' : 'ctx' }, l, '\n')),
  );
}
function cxPlanView(t, p, pl) {
  const res = pl.res;
  if (pl.loading && !res) return h('div', { class: 'cx-plan' }, skel(2));
  const close = h('button', { class: 'btn ghost small', type: 'button', onclick: cxClosePlan }, 'Close');
  if (!res?.ok) return h('div', { class: 'cx-plan' }, h('div', { class: 'banner err' }, mark('error', res?.error || 'No preview')), h('div', { class: 'cx-plan-btns' }, close));
  if (!res.plan) return h('div', { class: 'cx-plan' }, h('div', { class: 'dim small' }, 'Nothing to do – it is already fixed.'), h('div', { class: 'cx-plan-btns' }, close));
  const x = res.plan;
  const picking = x.choices && !x.choice;
  const remote = !t.dir && !cxGlobalHere();
  const can = !x.blocked && !pl.loading && !remote && (!x.needsConfirm || pl.confirm);
  return h(
    'div',
    { class: 'cx-plan', 'aria-busy': pl.loading ? 'true' : null },
    x.summary ? h('div', { class: 'cx-plan-sum small' }, x.summary) : null,
    x.choices
      ? h(
          'div',
          { class: 'cx-choices', role: 'radiogroup', 'aria-label': 'Which entry stays' },
          h('div', { class: 'small dim' }, 'Which entry stays?'),
          x.choices.map((c) =>
            h(
              'label',
              { class: `cx-choice${x.choice === c.id ? ' on' : ''}` },
              h('input', { type: 'radio', name: `cx-choice-${pl.key}`, checked: x.choice === c.id, onchange: () => cxPreview(t, p, c.id) }),
              h('span', {}, h('b', {}, c.label), h('span', { class: 'mono small cx-choice-entry' }, c.entry)),
            ),
          ),
        )
      : null,
    x.blocked && !picking ? h('div', { class: 'banner warn' }, mark('warning', x.blocked)) : null,
    !x.blocked
      ? h(
          'div',
          { class: 'cx-files' },
          x.files.map((f) => {
            const [tone, word] = CX_KIND[f.kind] || ['muted', f.kind];
            return h('div', { class: 'cx-file' }, h('div', { class: 'cx-file-head' }, h('span', { class: `chip ${tone}` }, word), h('span', { class: 'mono cx-file-name' }, f.display)), f.diff ? cxDiff(f.diff) : null, f.list?.length ? h('ul', { class: 'cx-file-list mono small' }, f.list.map((l) => h('li', {}, l))) : null);
          }),
        )
      : null,
    !x.blocked && x.commands.length ? h('div', { class: 'cx-cmds small' }, h('b', {}, 'Runs: '), x.commands.map((c) => h('code', { class: 'mono' }, c))) : null,
    !x.blocked && x.warnings.length ? h('ul', { class: 'cx-plan-warns small' }, x.warnings.map((w) => h('li', {}, h('b', { class: 'cx-mk' }, '⚠'), h('span', {}, w)))) : null,
    !x.blocked && remote ? h('div', { class: 'banner info cx-remote' }, mark('info', 'Global changes are made only on the computer that runs domek.sh (the desktop app or a browser there) – here you can preview them.')) : null,
    !x.blocked && x.needsConfirm && !remote
      ? h(
          'label',
          { class: 'cx-confirm small' },
          h('input', { type: 'checkbox', checked: !!pl.confirm, onchange: (e) => ((ctxV.plan.confirm = e.target.checked), renderDetail()) }),
          h('span', {}, pl.code === 'hermes-trust' ? 'I trust this repository – let Hermes load its skills' : !t.dir ? `I understand: this changes the agents’ settings for every project${x.commands.length ? ' and runs the command' + (x.commands.length > 1 ? 's' : '') + ' above' : ''}` : 'Run the command now (it changes the agent’s own settings)'),
        )
      : null,
    h(
      'div',
      { class: 'cx-plan-btns' },
      h('button', { class: 'btn primary small cx-apply-btn', type: 'button', disabled: !can, 'data-act': `cx-apply:${pl.key}`, onclick: () => cxApply(t, pl) }, x.needsConfirm ? (x.commands.length > 1 ? 'Run commands' : 'Run command') : 'Apply'),
      close,
    ),
  );
}
function cxProposal(t, p, codes) {
  const can = codes.includes(p.code);
  const pl = ctxV.plan && ctxV.plan.dir === t.dir && ctxV.plan.key === cxPlanKey(p) ? ctxV.plan : null;
  return h(
    'li',
    { class: `cx-prop${pl ? ' open' : ''}` },
    h(
      'div',
      { class: 'cx-prop-head' },
      h('span', { class: 'cx-prop-text' }, p.text),
      can
        ? h('button', { class: 'btn ghost small cx-prev-btn', type: 'button', 'aria-expanded': pl ? 'true' : 'false', onclick: () => (pl ? cxClosePlan() : cxPreview(t, p)) }, pl ? 'Hide' : 'Preview…')
        : h('span', { class: 'chip muted cx-byhand', title: 'domek.sh cannot do this one yet – do it by hand' }, 'by hand'),
    ),
    pl ? cxPlanView(t, p, pl) : null,
  );
}
function renderContextView(t) {
  const d = $('detail');
  // an agent that is not installed here: its column is muted (Settings → Agents installs it)
  const off = CX_AGENTS.filter(([id]) => agentsInfo.list?.some((a) => a.id === id && !a.installed && a.state !== 'ready' && a.state !== 'signed-out')).map(([id]) => ` cx-off-${id}`).join('');
  d.className = `context-view${off}`;
  const key = t.dir || '';
  const c = ctxV.cache.get(key);
  if (!c) loadContext(t);
  const r = c?.r;
  const proj = t.dir ? state.snap?.projects.find((p) => p.dir === t.dir) : null;
  const title = t.dir ? `Context · ${proj?.name || t.dir.split('/').pop()}` : 'Global context';
  const head = h(
    'div',
    { class: 'd-head' },
    backBtn('detail'),
    h('div', { class: 'd-title' }, title),
    h('button', { class: 'btn ghost tiny cx-refresh', type: 'button', title: 'Scan again', disabled: !!c?.loading, onclick: () => loadContext(t, true) }, I(c?.loading ? 'loader' : 'refresh', 13), h('span', { class: 'tv-lbl' }, c?.loading ? 'Scanning…' : 'Refresh')),
  );
  if (!r) return fill(d, head, c?.error ? h('div', { class: 'banner err' }, mark('error', `The scan failed: ${c.error}`)) : h('div', { class: 'none' }, 'Scanning what each agent sees…'));
  const g = r.scope === 'global';
  const divs = r.divergences.filter((x) => !!x.global === g);
  const builtin = divs.filter((x) => x.code === 'skill-builtin');
  const shown = divs.filter((x) => x.code !== 'skill-builtin');
  const warnN = shown.filter((x) => x.severity === 'warn').length;
  const props = r.proposals.filter((p) => !!p.global === g);
  const count = (rows) => rows.filter((x) => x.scope === r.scope && !(x.sources?.length && x.sources.every((s) => s.bundled))).length;
  fill(
    d,
    head,
    h(
      'div',
      { class: 'cx-sub dim small' },
      h('span', { class: 'mono' }, g ? tilde(r.home) : tilde(r.dir)),
      !g ? (r.gitRoot ? (r.gitRoot === r.dir ? null : ` · git root ${tilde(r.gitRoot)}`) : ' · not a git repository') : ' · applies to every project',
      !c.apply ? ' · read only – nothing is changed here' : g && !cxGlobalHere() ? ' · preview only here – apply on the computer that runs domek.sh' : ' · nothing is changed until you press Apply',
    ),
    c.error ? h('div', { class: 'banner err' }, mark('error', `Refresh failed: ${c.error} – showing the previous scan`)) : null,
    c.apply?.last ? cxLastChange(t, c.apply.last) : null,
    cxAgentsBar(),
    h(
      'div',
      { class: `cx-summary ${warnN ? 'warn' : 'ok'}` },
      mark(warnN ? 'warning' : 'check', warnN ? `${warnN} difference${warnN === 1 ? '' : 's'} between the agents` : 'The agents see the same things'),
    ),
    shown.length || builtin.length
      ? section(
          'Differences',
          h(
            'ul',
            { class: 'cx-divs' },
            shown.map((x) => h('li', { class: `cx-div ${x.severity}` }, h('b', { class: 'cx-mk' }, x.severity === 'warn' ? '⚠' : 'i'), h('span', {}, x.message, x.uncertain ? h('span', { class: 'dim' }, ' (not confirmed)') : null))),
            builtin.length ? h('li', { class: 'cx-div info' }, h('b', { class: 'cx-mk' }, 'i'), h('span', {}, `${builtin.length} skill${builtin.length === 1 ? '' : 's'} bundled with Hermes – only Hermes has them (see Skills)`)) : null,
          ),
        )
      : null,
    section(g ? 'Global instructions' : 'Instructions', cxInstructions(r.instructions, g)),
    section(`Skills (${count(r.skills)})`, cxTable('skills', r.skills, r)),
    section(`MCP servers (${count(r.mcp)})`, cxTable('mcp', r.mcp, r)),
    props.length && c.apply && window.ccs.contextPlan
      ? section(
          'Possible fixes',
          h('div', { class: 'cx-soon dim small' }, g ? 'Global: a change here reaches every project, so each one asks you to confirm. Preview shows exactly what would change; a copy goes to ~/.domek/backup first, and Undo puts it back.' : 'Preview shows exactly what would change. A copy is kept before every change, and Undo puts it back.'),
          h('ul', { class: 'cx-props cx-props-apply' }, props.map((p) => cxProposal(t, p, c.apply.codes))),
        )
      : props.length
        ? section(
            'Possible fixes',
            h('div', { class: 'cx-soon dim small' }, h('span', { class: 'chip muted' }, 'coming soon'), g ? ' Apply for the global layer comes in a later version – nothing is changed now. You can do these by hand:' : ' Apply buttons come in a later version – nothing is changed now. You can do these by hand:'),
            h('ul', { class: 'cx-props' }, props.map((p) => h('li', {}, p.text))),
          )
        : null,
    r.warnings.length ? section(`Files that could not be read (${r.warnings.length})`, h('ul', { class: 'cx-warns' }, r.warnings.map((x) => h('li', {}, h('b', { class: 'cx-mk' }, '!'), h('span', {}, x.message))))) : null,
    cxLegend(),
  );
}

function renderDetail() {
  const d = $('detail');
  const ct = curTab();
  if (ct?.type === 'task' && tabs.shown === ct.key) return renderTaskView(ct); // 069 J: the automation's window
  if (ct?.type === 'context' && tabs.shown === ct.key) return renderContextView(ct); // 070 M2
  const r = state.run;
  // keep the answer being typed – only while this same run is shown (another run / tab renders as usual)
  if (r && typingAnswer() && d.contains(document.activeElement) && !d.classList.contains('hidden') && document.activeElement.closest('.answer-form')?.dataset.run === r.id) return;
  // a session's window says its title (first prompt / summary), not "Custom session: o t…"
  const rTitle = r ? (r.kind === 'session' ? sessTitle(r).title : r.name) : '';
  if (r) retitleTab(curTab(), rTitle, r.agent);
  if (!r) {
    d.className = 'hidden';
    return fill(d);
  }
  d.className = '';
  const o = outInfo(r);
  const v = r.verify;
  const meta = [
    ['started', r.startedAt ? new Date(r.startedAt).toLocaleString() : '—'],
    ['trigger', TRIGGER[r.trigger] || r.trigger || '—'],
    r.origin?.by === 'mcp' ? ['started by', `an agent over MCP${r.origin.client ? ` (${r.origin.client})` : ''}${r.origin.task ? ` · from a run of “${r.origin.task}”` : ''}`] : null,
    ['duration', runDur(r) || '—'],
    ['agent', r.agent === 'shell' ? 'Shell (plain terminal)' : runAgent(r.agent)[1]],
    // (the agent's own usage shape: Antigravity's has total_tokens, the others' input / output)
    r.tokens && r.tokens.total_tokens != null ? ['tokens', `${r.tokens.total_tokens ?? '?'} (in ${r.tokens.input_tokens ?? '?'} · out ${r.tokens.output_tokens ?? '?'}${r.tokens.thinking_tokens ? ` · thinking ${r.tokens.thinking_tokens}` : ''}${r.tokens.cache_read_tokens ? ` · cache ${r.tokens.cache_read_tokens}` : ''})`] : null,
    r.endedBy === 'idle' ? ['ended', 'ended after a long time without activity (asleep for sessionExpireDays)'] : null,
    r.resumes ? ['continued', `${r.resumes}× · first started ${r.firstStartedAt ? new Date(r.firstStartedAt).toLocaleString() : '—'}`] : null,
    // who paid (init.apiKeySource / isUsingOverage) – a paid source is marked, a stopped run says so
    r.billing ? ['billed to', r.billing.blocked ? `${r.billing.label} – stopped, paid API not allowed` : r.billing.kind === 'api-key' || r.billing.overage ? `${r.billing.label} (paid)` : r.billing.label] : null,
    ['cost', r.costUsd != null ? cost(r.costUsd, 4) + (v?.costUsd ? ` + ${cost(v.costUsd, 4)} verify` : '') : agentInfo(r.agent).noCostNote],
    r.tokens && r.tokens.total_tokens == null ? ['tokens', `${r.tokens.input ?? 0} in · ${r.tokens.output ?? 0} out`] : null,
    ['model', r.model || 'default'],
    r.kind === 'session' && r.mode !== 'chat' ? null : ['mode', agentInfo(r.agent).bypassOnly ? (r.permissionMode === 'bypassPermissions' || r.permissionMode === 'yolo' ? '--yolo' : r.mode === 'chat' ? `${agentInfo(r.agent).short} rules` : `n/a for ${agentInfo(r.agent).short}`) : MODE_LABEL[r.agent] ? MODE_LABEL[r.agent](r.permissionMode) : r.permissionMode || '—'],
    r.numTurns != null ? ['turns', String(r.numTurns)] : null,
    r.sessionId ? ['session', r.sessionId] : null,
  ].filter(Boolean);
  const verdict = v
    ? v.state === 'checking'
      ? h('div', { class: 'verdict check' }, h('div', { class: 'vhead' }, `checking… (${v.model || 'haiku'})`))
      : r.outcome === 'error' && v.status !== 'error'
        ? h('div', { class: 'verdict muted' }, h('div', { class: 'vhead' }, I('info'), 'The verifier thinks the work got done – the run itself failed', h('span', { class: 'dim small' }, v.model ? `  · ${v.model}` : '')), v.summary ? h('div', { class: 'vsum' }, v.summary) : null) // 180: the run's error wins
        : h('div', { class: `verdict ${OUT[v.status]?.cls || 'warn'}` }, h('div', { class: 'vhead' }, I(OUT[v.status]?.icon || 'warning'), `Verification: ${v.status}`, h('span', { class: 'dim small' }, v.model ? `  · ${v.model}` : '')), v.summary ? h('div', { class: 'vsum' }, v.summary) : null)
    : null; // 063 E: no card for "no verification" – only a verdict (or a check in progress) is shown
  // 063 E (P2-2): a failed run of an automation offers the next step – run it again, or fix it with Claude
  const failed = r.outcome === 'error' && r.kind !== 'external';
  const sched = r.kind !== 'session' && r.scheduleId ? projOf(curDir())?.schedules.find((s) => s.id === r.scheduleId) : null;
  const again = failed && sched;
  const sec2 = again ? 'btn' : 'btn primary'; // the session buttons step back when "Run again" is the main action
  const rc = r.kind === 'session' ? r.recap : null;
  const recapBox =
    r.kind !== 'session'
      ? null
      : r.mode === 'chat' && r.chatOpen
        ? h('div', { class: 'verdict check recap' }, h('div', { class: 'vhead' }, r.status === 'running' ? 'Claude is answering in the chat' : 'chat open – summarized when you end it'))
      : r.status === 'running' && r.detached
        ? h('div', { class: 'verdict warn recap detached' }, h('div', { class: 'vhead' }, I('warning'), 'Detached – no terminal'), h('div', { class: 'vsum' }, r.detached === 'asleep' ? 'The domek.sh that kept this session asleep has stopped, so nothing can open it. Take over brings it back in a new terminal, right where it was.' : `The domek.sh that hosted this terminal has stopped, but ${agentInfo(r.agent).short} still runs without a screen – nothing can reach it. Take over stops that process and resumes the session (${agentInfo(r.agent).bin} --resume) in a new terminal, with its history.`))
      : r.status === 'running'
        ? h('div', { class: 'verdict check recap' }, h('div', { class: 'vhead' }, r.agent === 'shell' ? 'shell open in the terminal – its output is kept when it ends' : 'session open in the terminal – summarized when it ends'))
        : !rc || rc.state === 'checking'
          ? h('div', { class: 'verdict check recap' }, h('div', { class: 'vhead' }, `summarizing… (${rc?.model || 'haiku'})`))
          : h('div', { class: `verdict sess recap${rc.failed || rc.skipped ? ' warn' : ''}` }, h('div', { class: 'vhead' }, I('terminal'), 'Session summary', h('span', { class: 'dim small' }, rc.model ? `  · ${rc.model}${rc.costUsd ? ` · ${cost(rc.costUsd, 4)}` : ''}` : '')), rc.summary ? h('div', { class: 'vsum' }, rc.summary) : null);
  const out = r.kind === 'session' ? (r.status !== 'success' ? r.error : null) : r.result || (r.status !== 'success' ? r.error : null);
  // 181: an error the agent did not explain itself (a bare code) – in plain words, the code under "Details"
  const outSec = out ? section(r.status === 'success' || r.status === 'waiting_input' ? 'Agent answer' : 'Error', out === r.error && r.status !== 'success' && r.status !== 'waiting_input' ? errBlock(out) : h('pre', { class: `answer${r.status === 'success' || r.status === 'waiting_input' ? '' : ' err'}` }, out)) : null;
  // the transcript: open by default for a failed run, from its last lines (the error is at the end); per run
  state.trOpen ||= new Map();
  const trOpen = state.trOpen.get(r.id) ?? (state.transcriptOpen || failed);
  const TR_TAIL = 40;
  const trAll = !!state.trAll?.has(r.id) || !failed || (r.transcript?.length || 0) <= TR_TAIL + 5;
  const trShown = trAll ? r.transcript || [] : r.transcript.slice(-TR_TAIL);
  const transcriptSec = [historyBgSec(r), r.transcript?.length
    ? h(
        'details',
        { class: 'sec transcript', open: trOpen, ontoggle: (e) => state.trOpen.set(r.id, e.target.open) },
        h('summary', { class: 'sec-title' }, `Transcript (${r.transcript.length})`),
        trAll ? null : h('button', { type: 'button', class: 'btn ghost tiny tr-all', onclick: () => ((state.trAll ||= new Set()).add(r.id), renderDetail()) }, `Show all ${r.transcript.length} lines`, h('span', { class: 'dim' }, ` – the last ${TR_TAIL} are below`)),
        // the hint (029) is appended to the transcript as a last line – informational, not an error
        trShown.map((t) => h('div', { class: `tl ${r.hint && t.kind === 'error' && t.text === r.hint ? 'hint' : t.kind}`, title: /^end: /.test(t.text) && errShort(t.text) !== t.text ? t.text : null }, /^end: /.test(t.text) ? errShort(t.text) : t.text)), // 181: "end: error_during_execution" in words, the code in its tooltip
      )
    : null];
  const hintBox = r.hint ? h('div', { class: 'banner info run-hint', role: 'note' }, h('div', {}, h('span', { class: 'hint-ic', 'aria-hidden': 'true' }, 'i'), ' ', r.hint), r.missingAgent ? h('div', { class: 'small' }, h('button', { class: 'btn primary tiny run-install', onclick: () => agentsDlg() }, I('download', 12), `Install ${AGENT_NAMES[r.missingAgent] || r.missingAgent}…`)) : /subagent/i.test(r.hint) ? h('div', { class: 'small dim' }, 'The limit is in Settings (the gear at the bottom of the left column) – ', h('button', { class: 'btn ghost tiny open-settings', onclick: () => settingsDlg() }, 'Open Settings')) : null) : null;
  // 069 J (P1-3): a run (of an automation, or started by an agent): Result → What now → Details
  if (r.kind === 'run') return renderRunResult(d, r, { sched, meta, rTitle, transcriptSec, hintBox });
  fill(
    d,
    // 063 E (P3-4): no × here – the tab has it (and Cmd/Ctrl+W); the phone has ‹ Back
    h('div', { class: 'd-head' }, backBtn('detail'), h('div', { class: 'd-title' }, rTitle), (projOf(curDir())?.home ? null : renameBtn({ dir: curDir(), ref: r.id, title: rTitle }, 'head-ren'))),
    h('div', { class: 'd-status' }, h('span', { class: `pill big ${o.cls}` }, o.label), v && r.status !== 'success' && r.status !== 'running' ? h('span', { class: 'dim small' }, `process: ${r.status}`) : null),
    h(
      'div',
      { class: 'd-actions' },
      r.mode === 'chat' ? h('button', { class: 'btn primary open-chat', title: 'Show the conversation and continue it', onclick: () => openChat(curDir(), r.id) }, r.chatOpen ? 'Open chat' : 'Open chat / continue') : null,
      // a terminal session: live → back to it; closed → Continue in place (--resume / a new shell under the saved output)
      // running, but its host is gone – Take over (stop the orphaned process, resume it in a new terminal)
      !r.live && r.canTakeOver && (!state.web || state.web.terminal) ? h('button', { class: 'btn primary take-over', title: r.detached === 'asleep' ? 'Open this session again in a new terminal' : `Stop the process left without a terminal and resume: ${agentInfo(r.agent).bin} --resume ${r.sessionId || ''}`, onclick: () => takeOver(r) }, I('terminal'), 'Take over', h('kbd', {}, 'o')) : null,
      r.live ? h('button', { class: 'btn primary open-term', title: 'Back to this terminal – its output so far, then live', onclick: () => attachTerm(r.live) }, I('terminal'), 'Open terminal', h('kbd', {}, 'o')) : null,
      !r.live && r.canContinue && (!state.web || state.web.terminal)
        ? h('button', { class: `${sec2} continue-session`, title: r.agent === 'shell' ? 'A new shell in the same folder, with the saved output of this one above it' : `the same session again: ${agentInfo(r.agent).bin} --resume ${r.sessionId}`, onclick: () => openTerm('continue', r.id) }, I('terminal'), 'Continue', h('kbd', {}, 'o'))
        : null,
      !r.live && r.sessionId && r.mode !== 'chat' && r.kind !== 'session' ? h('button', { class: `${sec2} open-session`, title: `open in the terminal below: --resume ${r.sessionId}`, onclick: () => openSession(r) }, I('terminal'), 'Open session', h('kbd', {}, 'o')) : null,
      r.sessionId ? h('button', { class: 'btn ghost copy-resume', title: `copy "cd … && ${runAgent(r.agent)[2]} --resume …" to paste into your own terminal`, onclick: () => copyResume(r) }, I('copy'), 'Copy command') : null,
      !r.sessionId && r.noSession && otherAgent(r.agent) ? h('span', { class: 'dim small no-session' }, r.noSession) : null,
      r.status === 'running' ? h('button', { class: 'btn danger stop-run', title: r.detached ? 'End this entry (and stop its process) – Continue works afterwards' : null, onclick: () => stopRun(r) }, I('stop', 12), 'Stop', h('kbd', {}, 's')) : null,
      // 063 E (P2-2): Delete is not the first, strongest action of a run any more – it is in "⋯" (x still deletes)
      r.status !== 'running'
        ? h('button', { class: 'btn ghost icon run-more', title: 'More', 'aria-label': 'More for this run', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-menu-key': `run:${r.id}`, onclick: (e) => ctxMenu(e, [[h('span', { class: 'mi danger' }, h('span', { class: 'mi-title' }, 'Delete entry…', h('kbd', {}, 'x')), h('span', { class: 'mi-sub' }, 'Removes this run from the history')), () => deleteRunDlg(r)]], { below: true }) }, I('more'))
        : null,
    ),
    recapBox || verdict,
    failed ? outSec : null,
    // e.g. Hermes' subagent budget ran out – shown also when the run succeeded (the agent did the rest alone)
    hintBox,
    runIOSections(r),
    runFilesSection(r),
    h('dl', { class: 'meta' }, meta.map(([k, val]) => [h('dt', {}, k), h('dd', { class: k === 'session' ? 'mono small' : '' }, val)])),
    rc?.steps?.length ? section('What was done', h('ol', { class: 'steps' }, rc.steps.map((s) => h('li', {}, s)))) : null,
    rc?.files?.length ? section('Changed files', h('ul', { class: 'files' }, rc.files.map((s) => h('li', { class: 'mono' }, s)))) : null,
    rc?.todo?.length ? section('Left to do', h('ul', { class: 'sugg' }, rc.todo.map((s) => h('li', {}, s)))) : null,
    v?.steps?.length ? section('What the agent did', h('ol', { class: 'steps' }, v.steps.map((s) => h('li', {}, s)))) : null,
    v?.suggestions?.length ? section('Suggestions for next time', h('ul', { class: 'sugg' }, v.suggestions.map((s) => h('li', {}, s)))) : null,
    r.permissionDenials?.length ? section('Permission denials', h('ul', { class: 'denials' }, r.permissionDenials.map((s) => h('li', { class: 'mono' }, s)))) : null,
    r.guardWarnings?.length ? section('Night guard', h('ul', { class: 'denials' }, r.guardWarnings.map((s) => h('li', { class: 'mono' }, s)))) : null,
    failed ? null : outSec,
    r.kind === 'session' && !r.prompt ? null : section(r.kind === 'session' ? 'First prompt' : 'Prompt', h('pre', { class: 'prompt' }, r.prompt || '')),
    transcriptSec,
  );
}

/**
 * 069 J (P1-3): the window of a run – Result (one sentence, the agent's answer as text) → What now (the actions that
 * fit this kind of result) → Details (folded). The error is said once; ‹ older / newer › and the automation on top.
 */
/**
 * 135 e3b (D15): the background work of a history entry that has ended – the same cards as in Messages, drawn from the
 * server's `bg` alone (never guessed); read-only here (the view of one opens from the session's Messages).
 */
function historyBgSec(r) {
  const list = Array.isArray(r?.bg) ? r.bg.filter((t) => t && typeof t.anchor === 'string' && t.anchor) : [];
  if (!list.length) return null;
  const sub = { states: bgMap({ bg: list }), working: false, open: null };
  const cards = list.map((t) => {
    const id = t.anchor;
    const e = t.kind === 'cron' ? { type: 'tool', cron: { id } } : t.kind === 'subagent' || t.kind === 'delegation' || t.kind === 'task' ? { type: 'tool', agent: { id } } : { type: 'tool', shell: { id } };
    return bgCard(e, sub);
  });
  return h('div', { class: 'sec run-bg' }, h('div', { class: 'sec-title' }, `Background work (${list.length})`), h('div', { class: 'run-bg-list' }, cards));
}

function renderRunResult(d, r, { sched, meta, rTitle, transcriptSec, hintBox }) {
  const f = r.facts || {};
  const v = r.verify?.state === 'done' ? r.verify : null;
  const oc = runOutcome(r);
  const [, tWord, tTitle] = runTrigger(r);
  const p = projOf(curDir());
  // older / newer runs of the same automation (newest first in the list)
  const list = r.scheduleId ? taskRuns(p, r.scheduleId) : [];
  const i = list.findIndex((x) => x.id === r.id);
  const older = i >= 0 ? list[i + 1] : null;
  const newer = i > 0 ? list[i - 1] : null;
  const nav = r.scheduleId
    ? h(
        'div',
        { class: 'rv-nav' },
        sched ? h('button', { type: 'button', class: 'linkish rv-auto', title: 'All runs of this automation', onclick: () => openTaskView(sched.id) }, I('clock', 12), h('span', {}, sched.name), ' ›') : h('span', { class: 'dim small' }, 'automation removed'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn ghost tiny rv-older', disabled: !older, title: older ? `Older run – ${fullDate(older.startedAt)}` : 'No older run', onclick: () => older && swapRun(older.id) }, '‹ older'),
        h('button', { type: 'button', class: 'btn ghost tiny rv-newer', disabled: !newer, title: newer ? `Newer run – ${fullDate(newer.startedAt)}` : 'This is the newest run', onclick: () => newer && swapRun(newer.id) }, 'newer ›'),
      )
    : null;
  const took = f.durationMs ? durWords(f.durationMs) : r.status === 'running' ? `for ${durWords(Date.now() - Date.parse(r.startedAt))}` : '';
  const sub = [r.startedAt ? `${dayLabel(r.startedAt)} ${atHM(r.startedAt)}` : '', took, h('span', { title: tTitle }, tWord), f.sleptMin ? `the computer slept ${f.sleptMin} min` : '', r.billing ? h('span', { class: `rv-billing${r.billing.kind === 'api-key' || r.billing.overage ? ' paid' : ''}`, title: 'Who paid for this run (Claude Code: apiKeySource / extra usage)' }, r.billing.label) : ''].filter(Boolean); // 093
  const head = h(
    'div',
    { class: `rv-head tone-${oc.tone}` },
    h('span', { class: 'ts-glyph', 'aria-hidden': 'true' }, oc.glyph),
    h('div', { class: 'rv-hmain' }, h('div', { class: 'rv-verdict' }, h('b', {}, oc.head), oc.tone === 'err' && oc.text ? h('span', { class: 'rv-why' }, ` – ${oc.text}`, window.zbErr?.explain(f.error).fix ? h('span', { class: 'err-fix' }, ` – ${window.zbErr.explain(f.error).fix}`) : null) : null), h('div', { class: 'rv-sub' }, sub.map((x, k) => [k ? h('span', { class: 'sep' }, '·') : null, x]))),
  );
  // What now – by the kind of result (the audit's table); the Run again / Fix buttons act on this run's automation
  const can = sched && !sched.error;
  const again = (cls) => h('button', { class: cls, disabled: !can, title: sched ? `Run “${sched.name}” again now` : 'The automation is gone', 'data-act': sched ? runKey(curDir(), sched.id) : null, onclick: () => runNow(sched, curDir()) }, I('play', 12), 'Run again');
  let now = null;
  if (oc.tone === 'err' && sched) {
    now = h(
      'div',
      { class: 'rv-now err' },
      f.reason === 'timeout' ? h('div', { class: 'rv-now-txt' }, `It ran into the time limit${sched.timeoutMin ? ` of ${sched.timeoutMin} min` : ''}${f.catchUp ? ' – it was a catch-up, maybe right after the computer woke up' : ''}. Raise the limit in Edit, or let Claude find out why it takes so long.`) : null,
      h(
        'div',
        { class: 'rv-now-btns' },
        projOf(curDir())?.home ? null : h('button', { class: 'btn primary fix-claude', title: 'A Claude session that starts from this run – its error and last steps – proposes a fix and changes the automation after you agree', onclick: () => improveTask(sched, r.id) }, I('sparkle', 13), 'Fix with Claude'),
        again('btn run-again'),
        f.reason === 'timeout' ? h('button', { class: 'btn ghost', onclick: () => taskDialog(sched.id, { focus: 'timeoutMin' }) }, I('edit', 12), 'Edit limit…') : null,
      ),
    );
  } else if (f.note && sched) {
    now = h(
      'div',
      { class: 'rv-now warn' },
      h('div', { class: 'rv-now-txt' }, h('b', {}, '⚠ The verifier noted: '), f.note),
      h(
        'div',
        { class: 'rv-now-btns' },
        projOf(curDir())?.home ? null : h('button', { class: 'btn primary improve-prompt', title: 'A Claude session that starts from this run and its remark, and changes the prompt so it does not happen again', onclick: () => improveTask(sched, r.id) }, I('sparkle', 13), 'Improve the prompt'),
        h('button', { class: 'btn not-a-problem', title: 'Keep it as accepted for this automation: this run and the same remark later count as plain ✓ – the verifier is told too', 'data-act': `note:${r.id}`, onclick: () => acceptRemark(r) }, I('check', 12), 'Not a problem'),
      ),
    );
  } else if (f.accepted) {
    now = h('div', { class: 'rv-now muted' }, h('div', { class: 'rv-now-txt' }, h('b', {}, 'Remark accepted as not a problem: '), f.accepted, ' ', h('button', { type: 'button', class: 'linkish', onclick: () => acceptRemark(r, true) }, 'Undo')));
  } else if (f.state === 'stopped' && sched) {
    now = h('div', { class: 'rv-now muted' }, h('div', { class: 'rv-now-btns' }, again('btn primary run-again')));
  }
  const checking = r.verify?.state === 'checking' ? h('div', { class: 'verdict check' }, h('div', { class: 'vhead' }, `checking the result… (${r.verify.model || 'haiku'})`)) : null;
  // the full error, only when it says more than the one line on top (181: the head says it in plain words – the
  // raw text, a bare code too, stays here, folded under "Details")
  const fullErr = r.error && r.error.replace(/\s+/g, ' ').trim() !== (oc.text || '') && oc.tone === 'err' ? h('details', { class: 'sec rv-fold err-details' }, h('summary', { class: 'sec-title' }, 'Error details'), h('pre', { class: 'answer err' }, r.error)) : null;
  // what the verifier said that is not on top already (a done run's summary; a failure's check besides the error)
  const vsum = v?.summary && !(f.note && v.summary.replace(/\s+/g, ' ').trim() === f.note) && !(f.accepted && v.summary.replace(/\s+/g, ' ').trim() === f.accepted) && !(f.reason === 'verify' && f.error && v.summary.replace(/\s+/g, ' ').trim().startsWith(f.error.replace(/…$/, ''))) ? h('div', { class: 'rv-vsum' }, h('b', {}, `The verifier (${v.status}): `), v.summary) : null;
  state.rvOpen ||= new Map();
  const fold = (key, title, ...body) => h('details', { class: 'sec rv-fold', open: !!state.rvOpen.get(`${key}:${r.id}`), ontoggle: (e) => state.rvOpen.set(`${key}:${r.id}`, e.target.open) }, h('summary', { class: 'sec-title' }, title), ...body);
  const moreItems = [
    ...(sched && oc.tone !== 'err' && f.state !== 'stopped' ? [[menuItem('Run again', `Run “${sched.name}” now`, 'r'), () => runNow(sched, curDir())]] : []),
    ...(sched && oc.tone !== 'err' && !f.note && !projOf(curDir())?.home ? [[menuItem('Improve with Claude…', 'A session that starts from this run', 'i'), () => improveTask(sched, r.id)]] : []),
    [h('span', { class: 'mi danger' }, h('span', { class: 'mi-title' }, 'Delete entry…', h('kbd', {}, 'x')), h('span', { class: 'mi-sub' }, 'Removes this run from the history')), () => deleteRunDlg(r)],
  ];
  fill(
    d,
    h('div', { class: 'd-head' }, backBtn('detail'), h('div', { class: 'd-title' }, rTitle), (projOf(curDir())?.home ? null : renameBtn({ dir: curDir(), ref: r.id, title: rTitle }, 'head-ren'))),
    nav,
    head,
    now,
    checking,
    hintBox,
    runIOSections(r),
    r.result ? h('div', { class: 'sec rv-answer' }, h('div', { class: 'sec-title' }, 'Agent answer'), md(r.result)) : null,
    runFilesSection(r),
    h(
      'div',
      { class: 'd-actions rv-acts' },
      !r.live && r.sessionId ? h('button', { class: 'btn ghost open-session', title: `open in the terminal: --resume ${r.sessionId}`, onclick: () => openSession(r) }, I('terminal'), 'Open session', h('kbd', {}, 'o')) : null,
      r.sessionId ? h('button', { class: 'btn ghost copy-resume', title: `copy "cd … && ${runAgent(r.agent)[2]} --resume …" to paste into your own terminal`, onclick: () => copyResume(r) }, I('copy'), 'Copy command') : null,
      !r.sessionId && r.noSession && otherAgent(r.agent) ? h('span', { class: 'dim small no-session' }, r.noSession) : null,
      r.status === 'running' ? h('button', { class: 'btn danger stop-run', onclick: () => stopRun(r) }, I('stop', 12), 'Stop', h('kbd', {}, 's')) : null,
      r.status !== 'running' ? h('button', { class: 'btn ghost icon run-more', title: 'More', 'aria-label': 'More for this run', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-menu-key': `run:${r.id}`, onclick: (e) => ctxMenu(e, moreItems, { below: true }) }, I('more')) : null,
    ),
    fold(
      'details',
      'Details',
      h('dl', { class: 'meta' }, meta.map(([k, val]) => [h('dt', {}, k), h('dd', { class: k === 'session' ? 'mono small' : '' }, val)])),
      vsum,
      v?.steps?.length ? section('What the agent did', h('ol', { class: 'steps' }, v.steps.map((s) => h('li', {}, s)))) : null,
      v?.suggestions?.length ? section('Suggestions for next time', h('ul', { class: 'sugg' }, v.suggestions.map((s) => h('li', {}, s)))) : null,
      r.permissionDenials?.length ? section('Permission denials', h('ul', { class: 'denials' }, r.permissionDenials.map((s) => h('li', { class: 'mono' }, s)))) : null,
    r.guardWarnings?.length ? section('Night guard', h('ul', { class: 'denials' }, r.guardWarnings.map((s) => h('li', { class: 'mono' }, s)))) : null,
    ),
    fullErr,
    fold('prompt', 'Prompt', h('pre', { class: 'prompt' }, r.prompt || '')),
    transcriptSec,
  );
  syncGlow(d);
}
/** 069 J (P2-10): "Not a problem" on a remark – kept for the automation (the same remark does not come back); Undo. */
async function acceptRemark(r, undo = false) {
  const dir = curDir();
  const res = await act(`note:${r.id}`, () => window.ccs.acceptNote(dir, r.id, undo));
  if (!res) return;
  if (!res.ok) return toast(`✗ ${res.error}`, 'err');
  state.sig = null;
  if (undo) toast('The remark counts again', 'info');
  else toast(res.runIds?.length > 1 ? `✓ Not a problem – ${res.runIds.length} runs with this remark are plain ✓ now` : '✓ Not a problem – the same remark will not come back', 'ok', { action: { label: 'Undo', run: () => acceptRemark(r, true) } });
  refresh();
}

function render() {
  renderStatus();
  renderSidebar();
  renderMain();
  renderDetail();
  renderRpanel();
}

// ---------- windows in tabs (021) ----------
// Every chat, terminal, run and the Inbox is a window in a tab; the first tab is the Overview of the selected project
// (pinned). Exactly one window is shown – the same #main / #detail / #term / #chat / #inbox elements as before, so
// the phone's layers (017: openLayers, the drawer swipe, history entries) keep working: a window is a layer over the
// Overview there. Hiding a window keeps it alive: a terminal's xterm stays (one per tab), a chat keeps its entries,
// scroll and draft. × closes the tab: a kept terminal / chat goes on running (Active, ● live) – End session ends it.
const TABS_KEY = 'zb.tabs';
// two pinned tabs: All projects (026 – the start screen) and the Overview of the selected project
// last: { dir: key } – the last active tab of every project (046), the bar shows only the selected project's tabs
const tabs = { list: [{ key: 'all', type: 'all' }, { key: 'overview', type: 'overview' }], active: 'all', shown: null, last: {} };
/** 182: the Assistant's folder – the Inbox's own tabs (its conversations); null while not known yet. */
const homeDir = () => window.zbAssistant?.dir?.() || state.home?.dir || null;
/** 182: the bar shows the Inbox scope (the Inbox or an Assistant's conversation is active). */
const inboxScope = () => window.zbTabs.scopeOf(curTab(), homeDir()) === 'inbox';
/** The sidebar marks the selected project (not while All projects or the Inbox scope is shown). */
const sideProjSel = () => tabs.active !== 'all' && !inboxScope();
/** The tabs on the bar (046): the selected project's, the Inbox's (182), or everything when All projects is active. */
const barTabs = () => window.zbTabs.visibleTabs(tabs.list, tabs.active, state.dir, homeDir());
const isPinned = (t) => !!t && (t.type === 'overview' || t.type === 'all');
const curTab = () => tabs.list.find((t) => t.key === tabs.active) || tabs.list[0];
const tabOf = (key) => tabs.list.find((t) => t.key === key) || null;
function tabKey(t) {
  if (t.type === 'run') return `run:${t.dir}:${t.runId}`;
  if (t.type === 'task') return `task:${t.dir}:${t.id}`; // 069 J: an automation's window
  if (t.type === 'context') return `context:${t.dir || 'global'}`; // a project's Context or the global one
  if (t.type === 'chat') return `chat:${t.dir}:${t.id}`;
  if (t.type === 'ext') return `ext:${t.agent}:${t.sid}`;
  if (t.type === 'term') return `term:${t.pty}`;
  if (t.type === 'file' && t.linked) return `file:linked:${t.linked.kind}:${t.linked.id}:${t.path}`; // a file linked in Messages
  if (t.type === 'file' && t.out) return `file:out:${t.out.runId}:${t.out.name}`; // a run's output (022 e3)
  if (t.type === 'file') return `file:${t.dir}:${t.path}`; // a file's preview (021 e2b)
  if (t.type === 'diff') return `diff:${t.dir}:${t.staged ? 'staged' : 'work'}:${t.path}`; // a file can be in both
  return t.type; // overview, inbox
}
const TAB_FIELDS = ['key', 'type', 'dir', 'id', 'runId', 'pty', 'agent', 'sid', 'title', 'path', 'staged', 'out', 'mode', 'linked', 'auto'];
function saveTabs() {
  if (state.screenshot) return;
  try {
    const list = tabs.list.filter((t) => !isPinned(t)).map((t) => Object.fromEntries(TAB_FIELDS.filter((k) => t[k] != null).map((k) => [k, t[k]])));
    localStorage.setItem(TABS_KEY, JSON.stringify({ list, active: tabs.active, last: tabs.last }));
  } catch {}
}
function loadTabs() {
  try {
    const v = JSON.parse(localStorage.getItem(TABS_KEY) || 'null');
    if (v && Array.isArray(v.list)) return v;
  } catch {}
  // before 021: one chat (sessionStorage) and one terminal (localStorage) came back after a reload
  const list = [];
  try {
    const c = JSON.parse(sessionStorage.getItem('ccs.chat') || 'null');
    if (c?.dir && c.id) list.push({ type: 'chat', dir: c.dir, id: c.id });
    else if (c?.dir && c.ext?.id) list.push({ type: 'ext', dir: c.dir, agent: c.ext.agent, sid: String(c.ext.id), title: String(c.ext.title || '') });
    const t = JSON.parse(localStorage.getItem('ccs.term') || 'null');
    if (t?.dir && t.id) list.push({ type: 'term', dir: t.dir, pty: String(t.id) });
  } catch {}
  return { list, active: list[0] ? tabKey(list[0]) : 'all' };
}
/** Opens a window (or switches to it when it is already open – never twice). */
function openTab(t, { activate = true, auto = false } = {}) {
  t.key ||= tabKey(t);
  // opened by the user (a click, Reopen) – a tab closed by × earlier is wanted again
  if (!auto && Object.prototype.hasOwnProperty.call(tabDismissed, t.key)) delete tabDismissed[t.key], saveDismissed();
  let have = tabOf(t.key);
  if (!have) {
    tabs.list.push(t);
    have = t;
    t.enter = true; // a new window comes in with its entrance (034)
    if (auto) t.auto = true; // added by itself – until the user looks at it (activateTab) or opens it
  } else {
    if (!auto) delete have.auto;
    for (const k of ['title', 'agent', 'runId', 'dir']) if (t[k] != null && have[k] == null) have[k] = t[k];
  }
  if (activate) activateTab(have.key);
  else {
    saveTabs();
    renderTabbar();
  }
  return have;
}
function activateTab(key) {
  const next = tabOf(key) || tabs.list[0];
  const prev = curTab();
  if (isPhone()) mobTrack(prev, next); // the tab bar's stacks
  if (prev && prev.key !== next.key) leaveWindow(prev);
  tabs.active = next.key;
  delete next.auto; // looked at – an automatic tab becomes the user's (it no longer leaves by itself)
  unreadTabs.delete(next.key);
  setMarkedUnread(next, false); // 183: opened – a mark by hand goes too
  setDrawer(false);
  let reload = false;
  // the window's project becomes the selected one (the Overview behind it, the sidebar) – and the bar shows its tabs
  if (next.dir && next.dir !== state.dir && state.snap?.projects.some((p) => p.dir === next.dir)) {
    state.dir = next.dir;
    state.task = null;
    reload = true;
  }
  window.zbTabs.remember(tabs.last, next, state.dir, homeDir());
  saveTabs();
  showWindow(next);
  renderTabbar();
  syncSideSel();
  if (reload || next.type === 'run' || next.type === 'task') refresh();
  else renderLive();
}
/** Hides the window of a tab (it stays open in its tab). */
function leaveWindow(t) {
  if (tabs.shown !== t.key) return;
  tabs.shown = null;
  if (t.type === 'chat' || t.type === 'ext') hideChat(t);
  else if (t.type === 'term') hideTerm();
  else if (t.type === 'run' || t.type === 'task' || t.type === 'context') {
    state.runId = null;
    state.run = null;
    renderDetail();
  } else if (t.type === 'catchup') hideCatchup(); // 071
  else if (t.type === 'inbox') {
    clearTimeout(inboxV.timer);
    $('inbox').classList.add('hidden');
  } else if (t.type === 'file' || t.type === 'diff') $('fview').classList.add('hidden');
  else if (t.type === 'all') $('allp').classList.add('hidden');
}
function showWindow(t) {
  // a terminal still starting or one that failed has no tab yet: another window replaces it (034)
  if (t.type !== 'term' && !$('term').classList.contains('hidden')) term.failed ? term.failed.drop() : hideTerm();
  tabs.shown = t.key;
  document.body.dataset.win = t.type;
  $('main').classList.toggle('hidden', t.type !== 'overview');
  if (t.type === 'all') showAll();
  else if (t.type === 'chat' || t.type === 'ext') showChat(t);
  else if (t.type === 'term') showTerm(t);
  else if (t.type === 'run') {
    state.runId = t.runId;
    $('detail').scrollTop = 0;
  } else if (t.type === 'task') {
    state.runId = null;
    state.run = null;
    if (t.dir === state.dir) state.task = t.id;
    $('detail').scrollTop = 0;
    renderDetail();
  } else if (t.type === 'context') {
    state.runId = null;
    state.run = null;
    $('detail').scrollTop = 0;
    renderDetail(); // scans on the first show (loadContext)
  } else if (t.type === 'inbox') showInbox();
  else if (t.type === 'catchup') showCatchup(); // 071
  else if (t.type === 'file' || t.type === 'diff') showFview(t);
  if (rpVisible()) rpEnsure(); // the panel follows the project of the active tab
}
/** × of a tab. A live terminal without a history entry (add / improve with Claude) asks first – it would end. */
function closeTab(key, { ask = true } = {}) {
  const t = tabOf(key);
  if (!t || isPinned(t)) return;
  if (t.type === 'term') {
    const inst = terms.get(t.pty);
    if (ask && inst && !inst.ended && inst.id && !inst.runId) {
      return confirmDlg('The session is still running in this terminal. End it and close the window?', 'End and close', () => closeTab(key, { ask: false }));
    }
  }
  // 063 (P3-2): × closes the window, not the session – it keeps running (Active); say so, with one click back
  const inst = t.type === 'term' ? terms.get(t.pty) : null;
  const stillLive = ask && inst && !inst.ended && inst.runId;
  const i = tabs.list.indexOf(t);
  const wasActive = tabs.active === key;
  const near = wasActive ? window.zbTabs.neighbour(barTabs(), key) : null; // the next tab on the bar (046), same project
  const fromInbox = wasActive && inboxScope(); // 182: the last Assistant's conversation closed → back to the Inbox
  if (wasActive) leaveWindow(t);
  dismissTab(t); // no automatic tab for it until new activity
  closedStack.push(t);
  unreadTabs.delete(t.key);
  tabs.list.splice(i, 1);
  if (t.type === 'term') disposeTerm(t.pty);
  if (t.type === 'chat') endIfEmpty(t.chat);
  if (t.type === 'file' || t.type === 'diff') fv.data.delete(t.key), fv.source.delete(t.key);
  if (wasActive && isPhone()) {
    tabs.active = 'overview';
    mobGo(mobBackTarget(t)); // the screen the window was opened from
  } else if (wasActive && !near && fromInbox && t.type !== 'inbox') {
    tabs.active = 'overview';
    openTab({ type: 'inbox', title: 'Inbox' });
  } else if (wasActive) {
    const next = near || tabOf('overview');
    tabs.active = 'overview';
    activateTab(next.key); // also selects the next window's project
  } else {
    saveTabs();
    renderTabbar();
    renderLive();
  }
  if (stillLive) {
    const back = { type: 'term', pty: t.pty, dir: t.dir, runId: t.runId || inst.runId, agent: t.agent, title: t.title };
    toast(isByProject() ? 'Still running – under its project' : 'Still running – in Active', 'info', { action: { label: 'Reopen', run: () => openTab(back) } });
  }
}
/** A live glow keeps its phase when its node is rebuilt (the pulse would restart on every refresh otherwise). */
function syncGlow(root) {
  // the periods of zb-glow (2.2 s) and zb-wait (3.2 s) in style.css – 1800 made every rebuilt row jump in its
  // pulse. A node already running in phase (kept by patchKids) is left alone: a new delay would jump it.
  const now = Date.now();
  for (const [cls, ms] of [['working', 2200], ['waiting', 3200]]) {
    for (const el of root.querySelectorAll(`.glow-${cls}`)) {
      if (el.zbGlow === cls) continue;
      el.zbGlow = cls;
      el.style.animationDelay = `${-(now % ms)}ms`;
    }
  }
}
/** A tab's title from what its window knows (the chat's name, the run's name). */
function retitleTab(t, title, agent) {
  if (!t || isPinned(t) || !title) return;
  if (t.title === title && (!agent || t.agent === agent)) return;
  t.title = title;
  if (agent) t.agent = agent;
  saveTabs();
  renderTabbar();
}
// ---------- a name that stays (030): double click on a tab, ✎ in rows / window heads, hold a row on the phone ----------
/** What a window renames: { dir, ref, title } – null without a history entry (add / improve terminals, Overview). */
function renameTarget(t) {
  if (!t || !t.dir) return null;
  if (t.type === 'ext') return t.sid ? { dir: t.dir, ref: `ext-${agentOrShell(t.agent) === 'shell' ? 'claude' : agentOrShell(t.agent)}-${t.sid}`, title: t.title || '' } : null;
  if (t.type === 'chat') return t.id ? { dir: t.dir, ref: t.id, title: t.title || '' } : null;
  if (t.type === 'run' || t.type === 'term') return t.runId ? { dir: t.dir, ref: t.runId, title: plainTitle(t.title) } : null;
  return null;
}
const autoTitle = (name) => sessDisplay(name) || 'Session';
/** The new name everywhere at once: tabs, an open chat / terminal head; then the lists (Active, Recent, Overview) refresh. */
function applyRename(dir, r) {
  const title = r.locked ? r.name : autoTitle(r.name);
  for (const t of tabs.list) {
    if (t.dir !== dir || renameTarget(t)?.ref !== r.id) continue;
    t.title = title;
    if (t.chat?.ext) t.chat.ext.title = title;
    if (t.chat?.info) Object.assign(t.chat.info, t.type === 'ext' ? { title } : { name: r.name, nameLocked: r.locked });
  }
  for (const inst of terms.values()) if (inst.runId === r.id && inst.dir === dir && inst.head) inst.head.title = title;
  saveTabs();
  renderTabbar.sig = null;
  renderTabbar();
  if (chatV.dir === dir && (chatV.id === r.id || (chatV.ext && `ext-${chatV.ext.agent}-${chatV.ext.id}` === r.id))) renderChat();
  if (term.runId === r.id) paintTermHead();
  refresh();
}
async function saveRename(tg, name) {
  let r;
  try {
    r = await window.ccs.renameSession(tg.dir, tg.ref, name);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    toast(`✗ ${r?.error || 'could not rename'}`, 'err');
    return false;
  }
  applyRename(tg.dir, r);
  toast(r.locked ? `✓ renamed: "${r.name}" – the name stays` : `✓ back to the automatic name`, 'ok');
  return true;
}
/** The small rename dialog (phone, ✎): Enter saves, Esc / ‹ Back cancels, "Automatic name" unlocks. */
function renameDlg(tg) {
  if (!tg) return;
  const input = h('input', { type: 'text', class: 'rename-input', maxlength: '120', value: tg.title || '', placeholder: 'Session name', 'aria-label': 'Session name', autofocus: true, enterkeyhint: 'done' });
  const save = async () => {
    if (await saveRename(tg, input.value)) closeModal();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      save();
    }
  });
  openModal(
    dialogBox(
      'Rename session',
      [input, h('div', { class: 'dim small rename-hint' }, 'The name stays – the first prompt, the summary and Continue never change it. Empty = the automatic name again.')],
      [h('button', { class: 'btn ghost', title: 'Back to the automatic name (first prompt)', onclick: async () => (await saveRename(tg, '')) && closeModal() }, 'Automatic name'), h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary rename-save', onclick: save }, 'Save')],
      'small rename-dlg',
    ),
  );
  requestAnimationFrame(() => input.select());
}
/** Double click on a tab: its title becomes a field (Enter saves, Esc / leaving it cancels). The phone gets the dialog. */
function editTabTitle(key) {
  const t = tabOf(key);
  const tg = renameTarget(t);
  if (!tg || tabs.editing === key) return;
  if (isPhone()) return renameDlg(tg);
  const lbl = [...$('tabs').querySelectorAll('.tab')].find((el) => el.dataset.key === key)?.querySelector('.tab-lbl');
  if (!lbl) return renameDlg(tg);
  tabs.editing = key; // no rebuild of the tab bar meanwhile (a live state change would drop the field)
  const input = h('input', { type: 'text', class: 'tab-edit', maxlength: '120', value: t.title || '', 'aria-label': 'Session name' });
  let done = false;
  // a press anywhere else cancels (not blur: the window behind the tab may take the focus while it loads – then the
  // field gets it back below)
  const outside = (e) => {
    if (e.target !== input) finish(false);
  };
  const finish = async (save) => {
    if (done) return;
    done = true;
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('touchstart', outside, true);
    const v = input.value;
    if (save && v.trim() !== (t.title || '').trim()) await saveRename(tg, v);
    tabs.editing = null;
    renderTabbar.sig = null;
    const tabEl = lbl.closest('.tab');
    if (tabEl) tabEl.zbSig = null; // its label holds the field now – patchKids must not keep this node (084)
    renderTabbar();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // never the app's single-key shortcuts / Esc of a layer
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  for (const ev of ['click', 'mousedown', 'dblclick', 'auxclick']) input.addEventListener(ev, (e) => e.stopPropagation());
  document.addEventListener('mousedown', outside, true);
  document.addEventListener('touchstart', outside, true);
  lbl.replaceChildren(input);
  const grab = () => {
    if (done || document.activeElement === input) return;
    input.focus();
    input.select();
  };
  grab();
  setTimeout(grab, 60);
  setTimeout(grab, 400);
}
// the double click is counted here too: the first click may rebuild the tab bar, and a rebuilt node never gets the
// browser's dblclick
let lastTabClick = { key: null, at: 0 };
function tabClick(e, key) {
  if (e.detail >= 2 || (lastTabClick.key === key && Date.now() - lastTabClick.at < 450)) {
    lastTabClick = { key: null, at: 0 };
    return editTabTitle(key);
  }
  lastTabClick = { key, at: Date.now() };
  activateTab(key);
}
// a mouse wheel scrolls the bar sideways when its tabs do not fit (046: tabs keep a readable width instead of shrinking)
$('tabs').addEventListener(
  'wheel',
  (e) => {
    const el = $('tabs');
    if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    el.scrollLeft += e.deltaY;
    e.preventDefault();
  },
  { passive: false },
);
$('tabs').addEventListener('dblclick', (e) => {
  const el = e.target.closest?.('.tab');
  if (!el || e.target.closest('.tab-x, .tab-edit')) return;
  e.preventDefault();
  editTabTitle(el.dataset.key);
});
/** ✎ next to a name (stops the row's own click). */
const renameBtn = (tg, cls = '') => (tg ? h('button', { class: `btn ghost tiny ren-btn ${cls}`, title: 'Rename – the name stays', 'aria-label': 'Rename', onclick: (e) => (e.stopPropagation(), renameDlg(tg)) }, I('edit')) : null);
// phone: holding a row (~0.55 s, finger still) opens the rename dialog; the click / mousedown that follows is swallowed
// (only while that finger is down and right after it lifts – a quick tap on the dialog's buttons must still work)
let holdAt = 0; // a hold fired, its finger is still down
let holdUp = 0; // when that finger lifted
const holding = () => holdAt > 0 || Date.now() - holdUp < 350;
const swallowAfterHold = (e) => {
  if (holding()) {
    e.stopPropagation();
    e.preventDefault();
  }
};
document.addEventListener('click', swallowAfterHold, true);
document.addEventListener('mousedown', swallowAfterHold, true);
const holdLifted = () => {
  if (!holdAt) return;
  holdAt = 0;
  holdUp = Date.now();
};
document.addEventListener('pointerup', holdLifted, true);
document.addEventListener('pointercancel', holdLifted, true);
/** menu (183): a function giving the right-click menu's items (a mouse) – a finger's hold keeps onHold / Rename. */
function holdToRename(tg, onHold = null, menu = null) {
  if (!tg && !onHold && !menu) return {};
  let timer = null;
  let x = 0;
  let y = 0;
  const stop = () => {
    clearTimeout(timer);
    timer = null;
  };
  return {
    onpointerdown: (e) => {
      if (e.pointerType !== 'touch' || (!tg && !onHold)) return;
      x = e.clientX;
      y = e.clientY;
      stop();
      timer = setTimeout(() => {
        timer = null;
        holdAt = Date.now();
        navigator.vibrate?.(10);
        onHold ? onHold() : renameDlg(tg);
      }, 550);
    },
    onpointermove: (e) => {
      if (timer && Math.hypot(e.clientX - x, e.clientY - y) > 8) stop();
    },
    onpointerup: stop,
    onpointercancel: stop,
    oncontextmenu: (e) => {
      if (timer || holding()) return void e.preventDefault();
      const items = menu ? menu() : [];
      if (items.length) ctxMenu(e, items);
    },
  };
}
/** A tab restored from storage keeps an old title – the server's name of a renamed entry wins (Active / Recent). */
function syncTabTitles() {
  // also a live terminal titled by its first prompt (promptTitle) – its tab and head drop "New session · 14:32"
  const rows = [...(state.act?.active || []), ...(state.act?.recent || [])].filter((a) => (a.named || a.promptTitle) && a.runId);
  if (!rows.length) return;
  let changed = false;
  for (const t of tabs.list) {
    const tg = renameTarget(t);
    const a = tg && rows.find((x) => x.dir === t.dir && x.runId === tg.ref);
    if (a && t.title !== a.title) {
      t.title = a.title;
      changed = true;
      for (const inst of terms.values()) {
        if (inst.runId !== a.runId || inst.dir !== a.dir || !inst.head) continue;
        inst.head.title = a.title;
        if (term === inst) paintTermHead();
      }
    }
  }
  if (changed) saveTabs();
}

/** Terminal tabs restored after a reload whose PTY is gone meanwhile: the history entry instead, or nothing. */
function pruneTabs() {
  const act = state.act;
  if (!act || !Array.isArray(act.active)) return;
  const live = new Set(act.active.filter((a) => a.type === 'term').map((a) => a.pty));
  for (const t of [...tabs.list]) {
    if (t.type !== 'term' || terms.has(t.pty) || live.has(t.pty) || tabs.active === t.key) continue;
    const i = tabs.list.indexOf(t);
    if (t.runId && t.dir) {
      const r = { type: 'run', dir: t.dir, runId: t.runId, title: t.title, agent: t.agent };
      r.key = tabKey(r);
      if (tabOf(r.key)) tabs.list.splice(i, 1);
      else tabs.list.splice(i, 1, r);
    } else tabs.list.splice(i, 1);
    saveTabs();
  }
}

// the live state of a window, from the server's Active list (021): working · waiting (for you) · idle · null
function liveRow(t) {
  const a = state.act?.active;
  if (!a) return null;
  if (t.type === 'term') return a.find((x) => x.type === 'term' && x.pty === t.pty) || null;
  if (t.type === 'chat') return a.find((x) => x.type === 'chat' && x.runId === t.id && x.dir === t.dir) || null;
  if (t.type === 'run') return a.find((x) => (x.type === 'run' || x.type === 'chat') && x.runId === t.runId && x.dir === t.dir) || a.find((x) => x.type === 'term' && x.runId === t.runId && x.dir === t.dir) || null;
  return null;
}
const liveStateOf = (t) => liveRow(t)?.state || null;
const glowCls = (st) => (st === 'working' ? 'glow-working' : st === 'waiting' ? 'glow-waiting' : st === 'idle' ? 'live-idle' : st === 'sleeping' ? 'live-idle live-asleep' : '');
const liveSig = () => (state.act?.active || []).map((a) => `${a.type}${a.runId || a.pty}${a.state}`).join('|');
const AGENT_ICON = { claude: ['C', 'Claude Code'], hermes: ['H', 'Hermes Agent'], antigravity: ['A', 'Google Antigravity'], shell: ['$', 'Shell'] };
const agentIcon = (agent) => {
  const [ic, label] = AGENT_ICON[agent] || AGENT_ICON.claude;
  return h('span', { class: `agent-ic agent-${agent in AGENT_ICON ? agent : 'claude'}`, title: label, 'aria-label': label }, ic === '$' ? I('terminal', 14) : ic);
};
/**
 * a session shown outside its project (Active, Recent, All projects → Recent activity) – the project's avatar (the
 * coloured letter of the project list) with the agent as a small badge in its corner (an automation run: a clock).
 */
function projAvatar(project, agent, { run = false } = {}) {
  const name = String(project || '?');
  const ag = run ? 'run' : agent in AGENT_ICON ? agent : 'claude';
  const [ic, label] = run ? ['', 'Automation run'] : AGENT_ICON[ag];
  return h(
    'span',
    { class: 'sq av', bg: swatch(name), title: `${name} · ${label}`, 'aria-label': `${name} · ${label}` },
    name.slice(0, 1).toUpperCase(),
    h('span', { class: `av-badge agent-${ag}`, 'aria-hidden': 'true' }, run ? I('clock', 9) : ic === '$' ? I('terminal', 9) : ic),
  );
}
const TYPE_IC = { overview: 'folder', inbox: 'inbox', catchup: 'sparkle', run: 'clock', task: 'clock', file: 'file', diff: 'diff', context: 'robot' };
function tabLabel(t) {
  if (t.type === 'all') return 'All projects';
  if (t.type === 'overview') return state.proj?.name ? `Overview · ${state.proj.name}` : 'Overview';
  if (t.type === 'inbox') return 'Inbox';
  if (t.type === 'catchup') return CU_TITLE; // 071
  if (t.type === 'context') return t.dir ? `${t.dir.split('/').pop()} · Context` : 'Global context'; // 070 M2
  if (t.type === 'file' || t.type === 'diff') return `${t.path.split('/').pop()}${t.type === 'diff' ? (t.staged ? ' · staged' : ' · diff') : ''}`;
  if (t.type === 'chat' && window.zbAssistant?.isDir(t.dir)) return 'Assistant'; // 168 e2: not a project's chat
  const proj = t.dir ? t.dir.split('/').pop() : '';
  const title = plainTitle(t.title) || (t.type === 'term' ? 'Terminal' : t.type === 'run' ? 'Run' : t.type === 'task' ? 'Automation' : 'Chat');
  return proj ? `${proj} · ${title}` : title;
}
function tabIcon(t) {
  if (t.type === 'chat' && window.zbAssistant?.isDir(t.dir)) return h('span', { class: 'agent-ic asst-tab-ic' }, I('sparkle', 13)); // 168 e2
  if (t.type === 'chat' || t.type === 'ext' || t.type === 'term') return agentIcon(t.agent || 'claude');
  if (t.type === 'all') return h('span', { class: 'agent-ic all-tab-ic' }, I('grid'));
  return h('span', { class: 'agent-ic' }, I(TYPE_IC[t.type] || 'dot', 14));
}
/** "3m", "1h 05m" since an ISO time – the Active list (client side, so it never changes the render signature). */
function since(iso) {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso)) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
function reopenClosedTab() {
  const t = closedStack.pop();
  if (!t) return toast('No recently closed tabs', 'info');
  if (t.type === 'term' && t.pty) return attachTerm(t.pty, { dir: t.dir, runId: t.runId, agent: t.agent, title: t.title });
  openTab(t);
}
function closeOtherTabs(keepKey) {
  for (const t of [...barTabs()]) if (!isPinned(t) && t.key !== keepKey) closeTab(t.key, { ask: false });
}
function closeRightTabs(fromKey) {
  const list = barTabs();
  const idx = list.findIndex((t) => t.key === fromKey);
  if (idx < 0) return;
  for (const t of list.slice(idx + 1)) if (!isPinned(t)) closeTab(t.key, { ask: false });
}
function tabContextMenu(e, t) {
  if (isPinned(t)) return;
  const items = [
    [menuItem('Close tab'), () => closeTab(t.key)],
    [menuItem('Close other tabs'), () => closeOtherTabs(t.key)],
    [menuItem('Close tabs to the right'), () => closeRightTabs(t.key)],
  ];
  const rn = renameTarget(t);
  if (rn) items.unshift([menuItem('Rename…'), () => renameDlg(rn)]);
  const br = (t.type === 'term' || t.type === 'chat') && branchItem(t); // 185
  if (br) items.unshift(br);
  const mark = (t.type === 'term' || t.type === 'chat') && markUnreadItem(t); // 183
  if (mark) items.unshift(mark);
  if (closedStack.size()) items.push([menuItem('Reopen closed tab', null, IS_MAC ? '⌘⇧T' : 'Ctrl+Shift+T'), reopenClosedTab]);
  ctxMenu(e, items);
}
/** a tab bar wider than its room scrolls – the edge with more tabs behind it fades out (style.css #tabs.fade-*). */
function tabsFade() {
  const el = $('tabs');
  if (!el) return;
  const more = el.scrollWidth - el.clientWidth;
  el.classList.toggle('fade-l', more > 1 && el.scrollLeft > 1);
  el.classList.toggle('fade-r', more > 1 && el.scrollLeft < more - 1);
}
function renderTabbar() {
  if (tabs.editing) return; // a tab's title is being edited (030)
  const n = tabs.list.filter((t) => !isPinned(t)).length;
  const shown = barTabs();
  const short = !window.zbTabs.allScope(curTab());
  const sig = JSON.stringify([shown.map((t) => [t.key, t.title, t.agent, liveStateOf(t), unreadTabs.has(t.key), isMarkedUnread(t)]), tabs.active, state.dir, state.proj?.name]);
  if (sig === renderTabbar.sig) return;
  renderTabbar.sig = sig;
  // a tab that did not change stays the same node (patchKids) – one session changing its state does not rebuild
  // the whole bar under a finger scrolling it, nor restart the other tabs' glow
  patchKids(
    $('tabs'),
    shown.map((t, i) => {
      const st = liveStateOf(t);
      const on = t.key === tabs.active;
      const unread = (!on && unreadTabs.has(t.key)) || isMarkedUnread(t); // 183: a mark by hand shows on the open tab too
      const label = tabLabel(t);
      const pin = isPinned(t);
      const el = h(
        'div',
        {
          class: `tab tab-${t.type}${pin ? ' tab-pin' : ''}${on ? ' on' : ''}${unread ? ' unread' : ''} ${glowCls(st)}`,
          role: 'tab',
          'aria-selected': on ? 'true' : 'false',
          'aria-label': pin ? label : null,
          title: `${label}${i < 9 ? `  (${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl+'}${i + 1})` : ''}${st === 'waiting' ? ' – waiting for you' : st === 'working' ? ' – working' : st === 'sleeping' ? ' – sleeping, resumes when opened' : unread ? ' – done, new reply' : ''}${renameTarget(t) ? '\nDouble click to rename · Right-click for actions' : ''}`,
          'data-key': t.key,
          'data-row': `tab:${t.key}`,
          tabindex: on ? '0' : '-1',
          onclick: (e) => tabClick(e, t.key),
          onauxclick: (e) => e.button === 1 && closeTab(t.key),
          oncontextmenu: (e) => tabContextMenu(e, t),
        },
        pin && t.type === 'overview' && state.proj?.name ? h('span', { class: 'sq pin-sq', bg: swatch(state.proj.name), 'aria-hidden': 'true' }, state.proj.name.slice(0, 1).toUpperCase()) : tabIcon(t),
        pin ? null : h('span', { class: 'tab-lbl' }, short && t.dir && t.dir === state.dir ? window.zbTabs.shortLabel(label, t.dir) : label),
        // 151 e2: the state dot of every list (working · waiting for you · done unread · sleeping); a read "done" has none
        st && st !== 'idle' && st !== 'open' ? stateMark(st, { dotOnly: true }) : unread ? stateMark('idle', { unread: true, dotOnly: true }) : null,
        pin ? null : h('button', { class: 'tab-x', title: t.type === 'term' || t.type === 'chat' ? 'Close the window – the session keeps running (End session ends it)' : 'Close', 'aria-label': 'Close', onclick: (e) => (e.stopPropagation(), closeTab(t.key)) }, I('close')),
      );
      return withSig(el, t);
    }),
  );
  const onKey = `${tabs.active}\n${curTab()?.title || ''}`;
  if (renderTabbar.active !== onKey) $('tabs').querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  renderTabbar.active = onKey;
  tabsFade();
  const tabListBtn = $('tabListBtn');
  if (tabListBtn) {
    const overflow = shown.length > 5 || $('tabs').scrollWidth > $('tabs').clientWidth + 4;
    tabListBtn.classList.toggle('hidden', !overflow);
    tabListBtn.title = `All open tabs (${n})`;
  }
  const waiting = tabs.list.some((t) => liveStateOf(t) === 'waiting');
  fill($('winBtn'), I('windows'), String(n));
  $('winBtn').className = `btn ghost win-btn${n ? '' : ' none'}${waiting ? ' glow-waiting' : ''}`;
  $('winBtn').title = `${n} open window${n === 1 ? '' : 's'}`;
  syncGlow($('tabbar'));
  syncGlow($('topbar'));
}
/** Phone: the open windows as a list (the tab bar of a wide screen) – a dialog, so Back closes it. */
function windowsDlg() {
  const row = (t) =>
    h(
      'div',
      { class: `win-row ${glowCls(liveStateOf(t))}${t.key === tabs.active ? ' on' : ''}`, ...kbRow(`win:${t.key}`), onclick: () => (closeModal(), activateTab(t.key)) },
      tabIcon(t),
      h('span', { class: 'win-lbl' }, tabLabel(t)),
      liveStateOf(t) || unreadTabs.has(t.key) ? stateMark(liveStateOf(t) || 'idle', { unread: unreadTabs.has(t.key) && t.key !== tabs.active }) : null, // 151 e2
      isPinned(t) ? null : h('button', { class: 'x', title: 'Close', 'aria-label': 'Close', onclick: (e) => (e.stopPropagation(), closeTab(t.key), tabs.list.some((x) => !isPinned(x)) ? windowsDlg() : closeModal()) }, I('close')),
    );
  openModal(dialogBox('Windows', [tabs.list.map(row), h('button', { class: 'btn primary win-new', onclick: () => (closeModal(), sessionDlg()) }, '+ New session')], null, 'small windows-dlg'));
}

// ---------- the left column: Inbox · Active · Recent (021) ----------
/**
 * The clock of an Active row. 141: a live terminal now carries lastAt (its last output) – while it works that moves
 * every few seconds and is not in the row's signature, so a kept row would show a frozen value: a working terminal
 * shows its age since start; idle / waiting / asleep ones show the time since their last activity.
 */
function sinceOf(a) {
  return (a.type === 'term' && a.state === 'working' ? a.startedAt : a.lastAt || a.startedAt) || null;
}
// 151 e2: the words of zbCalm.sessState – one state of a session everywhere (idle / open = its turn is done)
const STATE_TXT = { working: 'working', waiting: 'waiting for you', idle: 'done', open: 'done', sleeping: 'sleeping', detached: 'no terminal', elsewhere: 'in another window' };
// a sleeping session (no process; it resumes by itself) – the tooltip of its state
const SLEEP_TIP = 'Asleep to save memory – it resumes where it was when you open it or send a message.';
const TYPE_TXT = { chat: 'chat', term: 'terminal', run: 'run', session: 'session' };
/** End from a row of Active / Recent (031): an open chat (End session + summary) or a live terminal. */
const endable = (a) => (a.type === 'chat' && (a.open || a.state)) || (a.type === 'term' && a.pty);
/** 166: the pty:exit of a terminal (End session waits for it) – resolves with its info, or null after ms. */
const exitWaiters = new Map();
function waitPtyExit(id, ms) {
  return new Promise((ok) => {
    const done = (v) => (clearTimeout(timer), ok(v));
    const timer = setTimeout(() => {
      exitWaiters.set(id, (exitWaiters.get(id) || []).filter((f) => f !== done));
      ok(null);
    }, ms);
    exitWaiters.set(id, [...(exitWaiters.get(id) || []), done]);
  });
}
function endRow(a) {
  if (a.type === 'term') {
    const shell = a.agent === 'shell';
    return confirmDlg(shell ? `End this shell (${a.title})? Its output is saved in the history.` : `End this session (${a.title})? It is summarized in the history and can be continued later.`, 'End session', async () => {
      // the server ends only a terminal this page is attached to – 166: a window of it whose connection was lost
      // (a restart of serve) is not attached either; `from` given: a sleeping session is not woken by this attach
      const inst = terms.get(a.pty);
      if (!inst || inst.ended) {
        const r = await window.ccs.ptyAttach(a.pty, { cols: 100, rows: 30 }, 0);
        if (!r?.ok) return toast('✗ this terminal has already ended', 'err'), refresh();
      }
      const exited = waitPtyExit(a.pty, 9000);
      window.ccs.ptyKill(a.pty);
      // "ended" only once it has – before, a kill that went nowhere said so too, and the session was back on refresh
      const info = await exited;
      if (info && !info.lost) toast('✓ session ended', 'ok'); // lost = the connection went, not the session
      else toast('✗ the session did not end – try End session again', 'err');
      refresh();
    });
  }
  confirmDlg(`End this chat (${a.title})? It is summarized in the history; a new message continues it later.`, 'End session', async () => afterChatEnd(a.dir, a.runId, await window.ccs.chatEnd(a.dir, a.runId), { reopen: false }));
}
const endBtn = (a) => (endable(a) ? h('button', { class: 'btn ghost tiny end-btn', title: 'End session', 'aria-label': 'End session', onclick: (e) => (e.stopPropagation(), endRow(a)) }, I('close', 14)) : null);
/**
 * Phone: holding a row opens its menu (183: Mark as unread / read · Rename · End session) – a row with nothing but a
 * name renames at once.
 */
function rowMenu(a, tg, endOk = endable(a)) {
  const mark = canMarkUnread(a);
  const br = branchTarget(a); // 185
  if (!endOk && !mark && !br) return tg ? () => renameDlg(tg) : null;
  return () => {
    const marked = isMarkedUnread(a);
    openModal(
      dialogBox(
        a.title,
        h(
          'div',
          { class: 'row-menu' },
          mark ? h('button', { class: 'btn mark-unread', onclick: () => (closeModal(), setMarkedUnread(a, !marked)) }, I(marked ? 'check' : 'dot'), marked ? 'Mark as read' : 'Mark as unread') : null,
          br ? h('button', { class: 'btn branch-sess', onclick: () => (closeModal(), branchSession(br)) }, I('branch'), 'Branch') : null,
          tg ? h('button', { class: 'btn', onclick: () => (closeModal(), renameDlg(tg)) }, I('edit'), 'Rename') : null,
          endOk ? h('button', { class: 'btn danger', onclick: () => (closeModal(), endRow(a)) }, I('close'), 'End session') : null,
        ),
        null,
        'small',
      ),
    );
  };
}
/** 183: a session row's right-click menu (desktop) – the same as the phone's hold. */
function sessMenuItems(a, tg, endOk = endable(a)) {
  return [markUnreadItem(a), branchItem(a), tg ? [menuItem('Rename…'), () => renameDlg(tg)] : null, endOk ? [menuItem('End session'), () => endRow(a)] : null].filter(Boolean);
}
/** The tab of an Active item (141: the same for a click and an automatic tab – one key). */
function tabForActive(a) {
  if (a.type === 'chat') return { type: 'chat', dir: a.dir, id: a.runId };
  if (a.type === 'term') return { type: 'term', pty: a.pty, dir: a.dir, runId: a.runId, agent: a.agent, title: a.title };
  return { type: 'run', dir: a.dir, runId: a.runId, title: a.title, agent: a.agent };
}
function openActive(a) {
  return openTab(tabForActive(a));
}
/**
 * 039 e3: "Continue: <the last session>" on top of the phone's list (zbSideTree.continuePick) – one tap opens it the way
 * its row in Active does (an asleep terminal wakes with --resume behind the same window, 064); an ended one opens its
 * entry (Continue there). Two places with the same card: the phone's start screen (All projects – allContinueEl, kept
 * across its re-renders) and the Projects screen / drawer (#continueSec). Hidden on a desktop and when there is
 * nothing to continue.
 */
const allContinueEl = h('div', { class: 'all-continue hidden', 'aria-label': 'Continue the last session' });
function renderContinue(pick) {
  for (const el of [$('continueSec'), allContinueEl]) {
    if (!el) continue;
    el.classList.toggle('hidden', !pick);
    fill(el, pick ? continueCard(pick) : null);
  }
}
function continueCard(pick) {
  const a = pick.item;
  const live = pick.from === 'active';
  const go = () => {
    setDrawer(false);
    if (live) return openActive(a);
    if (a.type === 'chat') return openChat(a.dir, a.runId);
    openTab({ type: 'run', dir: a.dir, runId: a.runId, title: a.title, agent: a.agent });
  };
  const st = live ? STATE_TXT[a.state] || a.state : a.open ? 'idle chat' : 'ended';
  const tip = live && a.state === 'sleeping' ? SLEEP_TIP : live ? 'Open it where it is' : a.type === 'chat' ? 'A message continues it' : 'Its entry – Continue starts it again where it ended';
  return h(
    'button',
    { type: 'button', class: `side-row act-row cont-row st-${live ? a.state : 'ended'}`, title: `${plainTitle(a.title)}\n${a.project} · ${tip}`, onclick: go },
    projAvatar(a.project, a.agent),
    h('span', { class: 'side-main' }, h('span', { class: 'cont-kicker' }, 'Continue'), h('span', { class: 'side-name' }, plainTitle(a.title)), h('span', { class: 'side-sub' }, live ? stateMark(a.state, { unread: unreadOf(a) }) : h('span', { class: 'st-txt' }, st), h('span', { class: 'st-proj' }, a.project))),
    I('chevron-right', 16),
  );
}
// a session that works, needs you or was used in the last 2 h gets its tab by itself – at the end of the bar,
// never activated (no focus taken). A tab closed by × stays closed until its session turns working / waiting anew:
// { tab key: its heat when closed / last seen } in localStorage, so it outlives a reload.
const DISMISSED_KEY = 'zb.tabs.dismissed';
const tabDismissed = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(DISMISSED_KEY) || 'null');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
})();
function saveDismissed() {
  if (state.screenshot) return;
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(tabDismissed));
  } catch {}
}
/** × of a session's tab: remembered with the session's heat now (working / waiting / calm). */
function dismissTab(t) {
  if (!['term', 'chat', 'run'].includes(t.type)) return;
  const T = window.zbSideTree;
  const a = (state.act?.active || []).find((x) => T.tabKeyOf(x) === t.key);
  tabDismissed[t.key] = a ? T.heatOf(a) : 'calm';
  saveDismissed();
}
/** After a fresh Active list (never on a phone – it has no tab bar). */
function syncAutoTabs() {
  if (isPhone() || state.screenshot || !state.act) return;
  const T = window.zbSideTree;
  const auto = tabs.list.filter((t) => t.auto && t.key !== tabs.active).map((t) => t.key);
  const r = T.autoTabs(state.act.active, { open: tabs.list.map((t) => t.key), auto, dismissed: tabDismissed });
  const before = JSON.stringify(tabDismissed);
  for (const k of Object.keys(tabDismissed)) delete tabDismissed[k];
  Object.assign(tabDismissed, r.dismissed);
  if (JSON.stringify(tabDismissed) !== before) saveDismissed();
  // an automatic tab nobody opened leaves with its session (ended, or 2 h+ idle) – quietly, not as a ×
  if (r.drop.length) {
    const drop = new Set(r.drop);
    for (let i = tabs.list.length - 1; i >= 0; i--) if (drop.has(tabs.list[i].key)) unreadTabs.delete(tabs.list[i].key), tabs.list.splice(i, 1);
    saveTabs();
    renderTabbar();
  }
  for (const a of r.add) openTab(tabForActive(a), { activate: false, auto: true });
}
/**
 * The running clocks of the left column ("3m", "2h", "in 5m") from their data-since / data-ago / data-next. 084: rows
 * are built with these empty and filled here after withSig – a clock moving on does not change a row's signature, so
 * patchKids keeps the row. Returns root.
 */
function tickTimes(root) {
  // 151: runs every second now – a write only when the text moves (no mutation, no layout for nothing)
  const put = (el, t) => el.textContent !== t && (el.textContent = t);
  for (const el of root.querySelectorAll('[data-since]')) put(el, since(el.dataset.since));
  for (const el of root.querySelectorAll('[data-ago]')) put(el, ago(el.dataset.ago));
  for (const el of root.querySelectorAll('[data-next]')) put(el, shortNext(el.dataset.next));
  // 151: "5 min ago" in the Overview / All projects rows – the same way, so the minute passing rebuilds nothing
  for (const el of root.querySelectorAll('[data-rel]')) {
    const t = relTime(el.dataset.rel) || el.dataset.relAlt || '';
    if (el.textContent !== t) el.textContent = t;
  }
  return root;
}
function renderLive() {
  const act = state.act;
  if (term.id && !$('term').classList.contains('hidden')) paintTermState(); // working / waiting for you / idle
  const n = inboxTotal();
  const inboxOn = inboxScope(); // 182: also while one of the Assistant's conversations is shown
  updateTitle();
  // on a phone the left column is a drawer: its ☰ button carries the Inbox counter
  if ($('menuBtn')) $('menuBtn').dataset.count = n ? String(n) : '';
  // nothing but the elapsed times changed: only those move (a rebuild restarts the glow, can swallow a click)
  const treeMode = isByProject();
  const T = window.zbSideTree;
  // 039 e3: the phone's "Continue" row – which session it points at moves with lastAt, so it is part of the signature
  const cont = isPhone() && !state.screenshot && T?.continuePick ? T.continuePick(act?.active, act?.recent) : null;
  // 170: the Assistant's conversations under the Inbox (like a project's sessions; the arrow folds them)
  const asst = window.ccs.assistantOpen && window.zbAssistant ? act?.assistant || null : null;
  const aChats = asst?.chats || [];
  // 174: runs of the Inbox's automations in progress / waiting – under the Inbox too (not in the flat list / tree)
  const homeRuns = (act?.active || []).filter((a) => a.home);
  const kidsN = aChats.length + homeRuns.length;
  const asstShown = !ux.getPref?.('asstSideClosed');
  const sig = JSON.stringify([treeMode, n, (act?.active || []).map((a) => [a.type, a.dir, a.runId, a.pty, a.state, a.title]), (act?.recent || []).map((a) => [a.runId, a.title, !!a.open]), act?.recentMore || 0, tabs.active, cont ? [cont.from, cont.item.type, cont.item.dir, cont.item.runId, cont.item.pty, cont.item.state] : null, unreadSig(), asst ? [aChats.map((c) => [c.runId, c.state, c.title, c.current]), asst.more, asstShown] : null]);
  const ticks = () => tickTimes($('sidebar'));
  if (sig === renderLive.sig) return ticks();
  renderLive.sig = sig;
  const asstChev = kidsN
    ? h(
        'button',
        {
          type: 'button',
          class: `tree-chev${asstShown ? ' open' : ''}`,
          title: asstShown ? 'Collapse the Assistant’s conversations' : aChats.length ? `Expand ${aChats.length} conversation${aChats.length === 1 ? '' : 's'} with the Assistant` : 'Expand the Inbox’s runs',
          'aria-label': asstShown ? 'Collapse the Assistant’s conversations' : 'Expand the Assistant’s conversations',
          'aria-expanded': asstShown ? 'true' : 'false',
          onclick: (e) => {
            e.stopPropagation();
            ux.setPref?.('asstSideClosed', asstShown);
            renderLive.sig = null;
            renderLive();
          },
        },
        I('chevron-down', 11),
      )
    : treeMode
      ? chevSlot()
      : null;
  const asstNew = asst || (window.ccs.assistantOpen && window.zbAssistant)
    ? h('button', { type: 'button', class: 'btn ghost tiny asst-add-btn', title: 'New conversation with the Assistant', 'aria-label': 'New conversation with the Assistant', onclick: (e) => (e.stopPropagation(), openAssistant({ fresh: true })) }, I('plus', 12))
    : null;
  // one quiet row – the counter only when something waits (amber), "N new" outputs as faint text
  patchKids($('inboxRow'), [
    withSig(h(
      'div',
      { class: `side-row inbox-row${inboxOn ? ' sel' : ''}${n ? ' has-wait' : ''}${asstNew ? ' has-asst' : ''}`, ...kbRow('inbox'), title: n ? `${n} waiting for you – questions and approvals of sessions, questions of automation runs, missing outputs` : 'Nothing waits for you', onclick: () => openTab({ type: 'inbox', title: 'Inbox' }) },
      asstNew || homeRuns.length ? asstChev : null,
      h('span', { class: 'side-ic' }, I('inbox', 15)),
      h('span', { class: 'side-main' }, h('span', { class: 'side-name' }, 'Inbox')),
      // one number – only what needs you (new outputs are shown by their project / run, not here)
      n ? h('span', { class: 'badge warn inbox-count' }, String(n)) : null,
      asstNew,
    ), asstShown, kidsN),
    // fixed order (newest started on top), the current one, every live one and the 3 newest others; "Show more"
    asstShown && kidsN
      ? h(
          'div',
          { class: 'proj-tree-kids asst-kids', 'data-patch': 'asst:kids', 'aria-label': 'Conversations with the Assistant and runs of the Inbox' },
          homeRuns.map((a) => treeSessionRow(a, { home: true })),
          aChats.map((c) => treeSessionRow(c, { asst: true })),
          asst?.more
            ? withSig(h('button', { type: 'button', class: 'linkish side-more asst-more', onclick: (e) => ((assistantLimit += 20), (e.currentTarget.disabled = true), refresh()) }, `Show more (${asst.more})`), asst.more)
            : null,
        )
      : null,
  ]);
  renderContinue(cont);
  const list = act?.active || [];
  const flat = list.filter((a) => !a.home); // 174
  // 139 (By project): "Needs you" right under the Inbox – sessions waiting for an answer / approval or with a lost host
  const needsEl = $('needsYou');
  if (needsEl) {
    // 151 e2: the drawer scrolled – the block does not appear / grow above what is on screen (the pill says so)
    const urgentC = calmRows('side:needs', $('sidebar'), String(treeMode), treeMode ? T.needsYou(list) : [], (a) => `${a.type}:${a.dir}:${a.runId || a.pty || a.title}`);
    const urgent = urgentC.map((x) => x.item);
    needsEl.classList.toggle('hidden', !urgent.length);
    if (urgent.length) {
      patchKids(needsEl, [
        withSig(h('div', { class: 'needs-head', 'data-keep': 'needs:head' }, h('span', {}, 'Needs you'), h('span', { class: 'dim side-count' }, String(urgent.length))), urgent.length),
        urgent.map((a, i) => {
          const on = isActiveSelected(a);
          const row = h(
            'div',
            {
              class: `side-row needs-row st-${a.state}${on ? ' sel' : ''}`,
              ...kbRow(`needs:${a.type}:${a.dir}:${a.runId || a.pty || a.title}`),
              title: `${plainTitle(a.title)}\n${a.project} · ${STATE_TXT[a.state] || a.state}`,
              onclick: () => openActive(a),
            },
            stateMark(a.state, { dotOnly: true }),
            h('span', { class: 'needs-main' }, h('span', { class: 'needs-title' }, plainTitle(a.title)), h('span', { class: 'needs-proj' }, a.project)),
            h('span', { class: 'side-time', 'data-since': sinceOf(a) }),
          );
          return calmGone(tickTimes(withSig(row, { ...a, lastAt: null }, on)), urgentC[i].gone);
        }),
      ]);
    } else fill(needsEl);
  }
  // the sessions live inside the project rows: their selection, titles and states move with this signature
  if (treeMode && state.snap?.projects) renderSidebar();
  $('acount').textContent = flat.length ? String(flat.length) : ''; // 174: the Inbox's runs are counted under the Inbox
  cuSideBtn(list); // 071
  // the row's actions (rename, End) float over its right end on hover – they take no width from the title (050)
  const acts = (tg, a) => {
    const r = renameBtn(tg, 'side-ren');
    const e = a ? endBtn(a) : null;
    return r || e ? h('span', { class: 'row-acts' }, r, e) : null;
  };
  // patchKids – a row that did not change stays the same node (the drawer scrolled by a finger is not rebuilt
  // under it, a state dot does not restart); the clocks are filled after the signature (tickTimes)
  // By project: the flat Active list is hidden (its sessions are under the projects) – not built either
  patchKids($('active'), [
    treeMode
      ? null
      : flat.length
      ? calmRows('side:active', $('sidebar'), '', flat, (a) => `${a.type}:${a.dir}:${a.runId || a.id || a.pty || a.title}`).map(({ item: a, gone }) => {
          const on = isActiveSelected(a);
          const unread = unreadOf(a);
          const tg = a.runId ? { dir: a.dir, ref: a.runId, title: plainTitle(a.title) } : null;
          // no glowing frame – the state is a dot + a word; only "waiting for you" and the open window stand out
          const row = h(
            'div',
            { class: `side-row act-row st-${a.state}${on ? ' sel' : ''}${endable(a) ? ' has-end' : ''}`, ...kbRow(`act:${a.type}:${a.dir}:${a.runId || a.id || a.title}`), 'data-type': a.type, 'data-state': a.state, title: `${plainTitle(a.title)}\n${a.project} · ${TYPE_TXT[a.type] || a.type} · ${STATE_TXT[a.state] || a.state}`, onclick: () => openActive(a), ...holdToRename(tg, rowMenu(a, tg), () => sessMenuItems(a, tg)) },
            projAvatar(a.project, a.agent, { run: a.type === 'run' }),
            // the title first; the state and the project under it, the type is the icon (and the tooltip)
            h('span', { class: 'side-main' }, h('span', { class: 'side-name' }, plainTitle(a.title)), h('span', { class: 'side-sub' }, stateMark(a.state, { unread }), h('span', { class: 'st-proj' }, a.project), originTag(a.origin, 'small'))),
            h('span', { class: 'side-time', 'data-since': a.startedAt || null }),
            acts(tg, a),
          );
          // lastAt (a chat's last write) moves while it works – nothing in the row shows it, so it is not signed
          return calmGone(tickTimes(withSig(row, { ...a, lastAt: null }, on, unread)), gone);
        })
      : h('div', { class: 'side-none' }, h('span', { class: 'dim' }, 'Nothing running'), h('button', { type: 'button', class: 'linkish', title: 'Chat or terminal in the selected project (t)', onclick: () => (setDrawer(false), sessionDlg()) }, 'New session')),
  ]);
  const rec = act?.recent || [];
  if (!renderLive.recInit) {
    renderLive.recInit = true;
    // By project: the project rows carry the sessions – Recent starts folded so they keep the room
    if (isPhone() || treeMode) $('recentSec').open = false;
  }
  $('recentSec').classList.toggle('hidden', !rec.length);
  fill($('recentSec').querySelector('summary'), 'Recent', h('span', { class: 'dim side-count' }, String(rec.length)));
  patchKids(
    $('recent'),
    calmRows('side:recent', $('recentSec').open ? $('sidebar') : null, String(recentLimit), rec, (a) => `${a.dir}:${a.runId}`).map(({ item: a, gone }) => {
      const tg = { dir: a.dir, ref: a.runId, title: a.title };
      const at = a.finishedAt || a.lastAt || null;
      // one line – the title, its project faint after it, how long ago; an open chat gets a small dot
      const row = h(
        'div',
        { class: `side-row rec-row${a.open ? ' rec-open has-end' : ''}`, ...kbRow(`rec:${a.dir}:${a.runId}`), title: `${a.title}\n${a.project}${a.open ? ' · chat still open – a message continues it' : at ? ` · ${fullDate(at)}` : ''}`, onclick: () => (a.type === 'chat' ? openChat(a.dir, a.runId) : openTab({ type: 'run', dir: a.dir, runId: a.runId, title: a.title, agent: a.agent })), ...holdToRename(tg, rowMenu(a, tg)) },
        projAvatar(a.project, a.agent),
        h('span', { class: 'side-main' }, h('span', { class: 'side-name' }, a.title, h('span', { class: 'rec-proj' }, a.project))),
        a.open ? h('i', { class: 'open-dot', title: 'Still open – a message continues it' }) : null,
        h('span', { class: 'side-time', 'data-ago': at }),
        acts(tg, a.open ? a : null),
      );
      return calmGone(tickTimes(withSig(row, a)), gone);
    }),
  );
  // 146 e2: older ended sessions behind "Show more" (20 more each time) instead of a hard limit of 8
  let more = document.getElementById('recentMore');
  const left = Number(act?.recentMore) || 0;
  if (left > 0) {
    if (!more) {
      more = h('button', { id: 'recentMore', type: 'button', class: 'linkish side-more', onclick: () => ((recentLimit += 20), (more.disabled = true), refresh()) });
      $('recent').after(more);
    }
    more.disabled = false;
    fill(more, `Show more (${left})`);
  } else more?.remove();
  ticks(); // the kept rows' clocks too (they keep the text of their last tick)
  syncGlow($('sidebar'));
  calmPill($('sidebar'));
}

// ---------- All projects (026): Next runs · Projects · Recent activity of every project ----------
// One call (api overview, src/overview.js – cached ~2 s on the server) per refresh while the window is shown. The first
// history page comes again every time; pages loaded with "Load more" are kept and merged by project + id.
const ALL_PAGE = 30;
const allv = { data: null, extra: [], extraFilter: null, more: false, nextBefore: null, loading: false, sig: null, open: {}, err: null };
/** Pages loaded for another filter (changed here or in a project's All activity – the filter is shared) are dropped. */
function allPagesFor(filter) {
  if (allv.extraFilter === filter) return;
  allv.extra = [];
  allv.extraFilter = filter;
  allv.more = false;
  allv.nextBefore = null;
}
const openChatIds = () => tabs.list.filter((t) => t.type === 'chat' && t.id).map((t) => t.id);
async function loadAll() {
  if (!window.ccs.overview) return;
  const filter = histFilter();
  try {
    const v = await window.ccs.overview({ days: 2, historyLimit: ALL_PAGE, filter, openChats: openChatIds() });
    if (filter !== histFilter()) return; // the filter changed meanwhile – its own call follows
    allPagesFor(filter);
    allv.err = null;
    allv.data = v;
    // nothing loaded beyond the first page yet: "Load more" follows the first page
    if (!allv.extra.length) {
      allv.more = v.history.more;
      allv.nextBefore = v.history.nextBefore;
    }
  } catch (e) {
    allv.err = e.message;
  }
  if (tabs.active === 'all') renderAll();
}
async function allMore() {
  if (allv.loading || !allv.nextBefore) return;
  allv.loading = true;
  renderAll(true);
  const filter = histFilter();
  try {
    const v = await window.ccs.overview({ days: 1, historyLimit: ALL_PAGE, filter, before: allv.nextBefore, openChats: openChatIds() });
    if (filter === histFilter()) {
      allPagesFor(filter);
      allv.extra.push(...v.history.items);
      allv.more = v.history.more;
      allv.nextBefore = v.history.nextBefore;
    }
  } catch (e) {
    toast(`✗ ${e.message}`, 'err');
  }
  allv.loading = false;
  renderAll(true);
}
function setAllFilter(k) {
  allPagesFor(k);
  setHistFilter(k); // remembered like the project's filter
  loadAll();
}
/** Next runs → the project's Overview with that automation selected (and flashed). */
function goAutomation(dir, id) {
  setDrawer(false);
  if (dir && dir === state.snap?.homeDir) return openTaskView(id, dir); // 173 e2: an automation of the Inbox – its own window
  state.dir = dir;
  state.task = id;
  state.runId = null;
  state.flashTask = id;
  state.sig = null;
  activateTab('overview');
  refresh();
}
const hhmm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const DAY_TXT = { today: 'Today', tomorrow: 'Tomorrow' };
function allSec(key, title, count, extra, ...body) {
  return h(
    'details',
    { class: `card all-sec all-${key}`, 'data-patch': `sec-${key}`, open: allv.open[key] !== false, ontoggle: (e) => (allv.open[key] = e.target.open) },
    withSig(h('summary', { class: 'card-title', 'data-keep': 'sum' }, title, count != null ? h('span', { class: 'dim' }, ` ${count}`) : null, h('span', { class: 'spacer' }), extra), histFilter()),
    ...body,
  );
}
const dayTxt = (x) => DAY_TXT[x.day] || new Date(x.at).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
/** "Today" / "Tomorrow" / "Sat, 6 Dec" of a time (local), for the tooltip of a grouped row. */
function dayOfAt(iso) {
  const d = new Date(iso);
  const t = new Date();
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(t.getFullYear(), t.getMonth(), t.getDate())) / 864e5);
  return diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}
/** Next runs: one row per automation (035 e2, src/overview.js groupUpcoming) – its first run, how often, how many. */
function upcomingNode(up) {
  const items = up?.items || [];
  const groups = up?.groups || items.map((x) => ({ ...x, count: 1, times: [x.at] }));
  if (!groups.length) return h('div', { class: 'none' }, 'Nothing scheduled for today or tomorrow.');
  const names = new Map(groups.map((x) => [`${x.dir}\n${x.scheduleId}`, x.name]));
  const out = [];
  let day = null;
  for (const x of groups) {
    if (x.day !== day) {
      day = x.day;
      out.push(h('div', { class: 'nr-day' }, dayTxt(x)));
    }
    const other = x.conflict ? x.conflictWith.map((id) => names.get(`${x.dir}\n${id}`) || id).join(', ') : '';
    // the tooltip lists every run of the window, by day: "Today 20:00, 22:00 · Tomorrow 00:00, 02:00 …"
    const byDay = [];
    for (const at of x.times) {
      const d = dayOfAt(at);
      if (byDay.at(-1)?.[0] !== d) byDay.push([d, []]);
      byDay.at(-1)[1].push(hhmm(at));
    }
    const span = byDay.map(([d]) => (DAY_TXT[d.toLowerCase()] ? d.toLowerCase() : d));
    // 063 F (P3-14): "every 15 min" says it all – "100 runs today and tomorrow" only for a few fixed times
    const repeat = x.repeating ? '' : ` · ${x.count} runs ${span.length > 2 ? `until ${span.at(-1)}` : span.join(' and ')}`;
    // 063 F (P2-7): a neutral "+1 at 09:00" (same project, same agent, same minute) instead of a warning sign
    const confN = x.conflict ? x.conflictWith.length : 0;
    const confAt = x.conflictAt || x.at;
    out.push(
      h(
        'div',
        { class: `nr-row${x.conflict ? ' conflict' : ''}`, ...kbRow(`nr:${x.dir}:${x.scheduleId}:${x.at}`), 'data-dir': x.dir, 'data-task': x.scheduleId, title: `${x.project} · ${x.name}\n${x.scheduleLabel}\n${byDay.map(([d, t]) => `${d} ${t.join(', ')}`).join('\n')}`, onclick: () => goAutomation(x.dir, x.scheduleId) },
        h('span', { class: 'nr-time' }, hhmm(x.at)),
        h('span', { class: 'sq tiny', bg: swatch(x.project) }, x.project.slice(0, 1).toUpperCase()),
        h('span', { class: 'nr-main' }, h('span', { class: 'nr-name' }, x.name), h('span', { class: 'nr-sub' }, h('span', { class: 'nr-proj' }, x.project), x.count > 1 ? h('span', { class: 'nr-rep' }, `${x.scheduleLabel}${repeat}`) : null)),
        confN ? h('span', { class: 'nr-conf', title: `Also at ${hhmm(confAt)}: ${other} – same agent, they run side by side`, 'aria-label': `${confN} more at ${hhmm(confAt)}: ${other}` }, `+${confN} at ${hhmm(confAt)}`) : null,
        h('span', { class: `agent-tag small agent-${x.agent}` }, runAgent(x.agent)[0]),
      ),
    );
  }
  if (!up.groups && up.more) out.push(h('div', { class: 'dim small nr-more' }, 'more later – only the first ones are listed'));
  return out;
}
/** 151: a tile that did not change stays the same node (patchKids). */
const projectTile = (st) => withSig(projectTileEl(st), st);
function projectTileEl(st) {
  const snapP = state.snap?.projects.find((p) => p.dir === st.dir);
  if (st.pending) {
    return h(
      'div',
      { class: 'ptile pending', ...kbRow(`ptile:${st.dir}`), title: `${st.dir} – found on disk, waiting for your approval`, onclick: () => snapP && approveDlg(snapP) },
      h('div', { class: 'pt-head' }, h('span', { class: 'sq', bg: swatch(st.name) }, st.name.slice(0, 1).toUpperCase()), h('span', { class: 'pt-name' }, st.name)),
      h('div', { class: 'psub warn' }, 'needs approval'),
    );
  }
  const last = st.last ? outInfo(st.last) : null;
  const bad = !st.exists || st.configError;
  // words instead of "0/0", "24 H –", "last never"; what is empty is left out
  const { enabled, total } = st.automations;
  const autos = !total ? 'No automations' : !enabled ? (total === 1 ? 'Automation off' : `All ${total} automations off`) : enabled === total ? `${total} automation${total === 1 ? '' : 's'}` : `${enabled} of ${total} automations on`;
  const ss = snapP ? schedState(snapP) : null;
  const b = st.runs7d;
  const d1 = st.runs24h;
  return h(
    'div',
    { class: `ptile${bad ? ' bad' : ''}`, ...kbRow(`ptile:${st.dir}`), 'data-dir': st.dir, title: st.dir, onclick: () => selectProject(st.dir) },
    h('div', { class: 'pt-head' }, h('span', { class: 'sq', bg: swatch(st.name) }, st.name.slice(0, 1).toUpperCase()), h('span', { class: 'pt-name' }, st.name), st.cost7d ? h('span', { class: 'pt-cost', title: 'Cost of the last 7 days (runs and sessions)' }, cost(st.cost7d, 2)) : null),
    bad
      ? h('div', { class: 'psub err' }, !st.exists ? 'folder missing' : 'invalid domek.json')
      : h('div', { class: 'pt-autos' }, autos, ss && (ss.key === 'stopped' || ss.key === 'other') ? h('span', { class: `pt-ss ${ss.tone}`, title: ss.title }, ` · ${ss.label}`) : null),
    // the headline of the project's newest journal entry
    st.journal?.title ? h('div', { class: 'pt-journal', title: `${st.journal.title}${st.journal.summary ? `\n${st.journal.summary}` : ''}` }, I('list', 12), h('span', {}, st.journal.title)) : null,
    b.total
      ? h(
          'div',
          { class: 'pt-stats', title: `Last 7 days: ${b.total} run${b.total === 1 ? '' : 's'}${d1.total ? ` (${d1.total} in the last 24 h)` : ''}` },
          h('span', { class: 'lbl' }, 'Last 7 days'),
          b.success ? h('span', { class: 'c ok', title: 'done' }, I('check', 12), b.success) : null,
          b.warning ? h('span', { class: 'c warn', title: `${b.warning} with warnings${snapP?.lastProblem?.status === 'warning' && snapP.lastProblem.summary ? `\nLatest – ${snapP.lastProblem.name}: ${snapP.lastProblem.summary}` : ''}` }, I('warning', 12), b.warning) : null,
          b.error ? h('span', { class: 'c err', title: 'errors' }, I('error', 12), b.error) : null,
          b.waiting ? h('span', { class: 'c wait', title: 'waiting for you' }, I('pause', 12), b.waiting) : null,
        )
      : null,
    st.nextLabel || last
      ? h(
          'div',
          { class: 'pt-when' },
          st.nextLabel ? h('span', { title: 'Next run' }, h('span', { class: 'lbl' }, 'Next '), st.nextLabel) : null,
          last ? h('span', { title: `Last run: ${last.label}` }, h('span', { class: 'lbl' }, 'Last '), h('span', { class: `c ${last.cls}` }, I(last.icon, 12)), ` ${st.last.when || ''}`) : null,
        )
      : null,
  );
}
// the Claude plan's usage from the last run (src/limits.js limitsView) – "5h 42% · resets 14:10 · week 61%"
const hm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function limitsBar(l) {
  if (!l || (!l.fiveHour && !l.sevenDay)) return null;
  const f = l.fiveHour;
  const w = l.sevenDay;
  const parts = [];
  if (f) parts.push(f.pct != null ? `5h ${f.pct}%${f.resetsAt ? ` · resets ${hm(f.resetsAt)}` : ''}` : '5h reset');
  if (w) parts.push(w.pct != null ? `week ${w.pct}%` : 'week reset');
  if (l.isUsingOverage) parts.push('extra usage');
  const read = l.at ? new Date(l.at) : null;
  const readTxt = read ? `${read.toDateString() === new Date().toDateString() ? '' : `${read.toLocaleDateString()} `}${hm(l.at)}` : '?';
  const title = [
    `Claude plan usage, read at ${readTxt} from the last run (not live).`,
    l.gate ? `Above ${l.gate.pct}% of the 5-hour window: scheduled runs wait until the reset at ${hm(l.gate.resetsAt)}.` : 'Scheduled runs wait while the 5-hour window is above 80%.',
  ].join(' ');
  return h('span', { class: `all-bar limits-bar${l.gate ? ' over' : ''}`, title, role: 'status' }, h('span', { class: 'ab-n' }, parts.join(' · ')), h('span', { class: 'lb-at' }, `read ${readTxt}`));
}
// ---------- 152: the phone as a remote – Needs you · Working now · Done recently, the rest under "More" ----------
// Only on a phone (isPhone); the desktop builds its views as before. The sections come from Active (state.act: live
// sessions, ended ones, the Inbox count) and the history rows the view already has (zbPilot.sections – pure).
const PILOT_MORE_KEY = 'zb.pilot.more';
function pilotMoreOpen(where) {
  try {
    return !!JSON.parse(localStorage.getItem(PILOT_MORE_KEY) || '{}')?.[where];
  } catch {
    return false;
  }
}
function setPilotMore(where, on) {
  let v = {};
  try {
    v = JSON.parse(localStorage.getItem(PILOT_MORE_KEY) || '{}') || {};
  } catch {}
  v[where] = !!on;
  try {
    localStorage.setItem(PILOT_MORE_KEY, JSON.stringify(v));
  } catch {}
}
/** what the sections show beyond the view's own data – part of a view's signature */
const pilotSig = () => [liveSig(), (state.act?.recent || []).map((a) => [a.dir, a.runId, a.title, a.finishedAt]), state.act?.inbox || 0, state.act?.inboxDirs, unreadSig()];
function pilotOpen(x) {
  const it = x.item;
  if (x.kind === 'live') return openActive(it);
  if (x.kind === 'ended') return it.type === 'chat' ? openChat(it.dir, it.runId) : openTab({ type: 'run', dir: it.dir, runId: it.runId, title: it.title, agent: it.agent });
  if (it.kind === 'external') return openExternal(it.dir, it);
  return it.mode === 'chat' ? openChat(it.dir, it.id) : selectRun(it.id, it.dir);
}
function pilotRow(x, chip) {
  const it = x.item;
  const live = x.kind === 'live';
  const run = x.kind === 'run' && it.kind === 'run';
  const unread = live && unreadOf(it);
  const title = x.kind === 'run' ? (run ? it.name || 'Run' : sessTitle(it).title) : plainTitle(it.title);
  const project = it.project || String(it.dir || '').split('/').pop();
  const isRun = run || it.type === 'run';
  const st = live ? stateMark(it.state, { unread }) : run ? pill(it) : stateMark('ended');
  const when = live && it.state === 'working' ? { 'data-since': sinceOf(it) } : { 'data-ago': x.at ? new Date(x.at).toISOString() : null };
  const row = h(
    'div',
    { class: `pilot-row k-${x.kind}${live ? ` st-${it.state}` : ''}`, ...kbRow(`pilot:${x.key}`), title: `${title}\n${project}`, onclick: () => pilotOpen(x) },
    chip ? projAvatar(project, it.agent, { run: isRun }) : isRun ? h('span', { class: 'agent-ic' }, I('clock', 13)) : agentIcon(agentOrShell(it.agent)),
    h('span', { class: 'pilot-main' }, h('span', { class: 'pilot-title' }, title), h('span', { class: 'pilot-sub' }, st, chip ? h('span', { class: 'pilot-proj' }, project) : null)),
    h('span', { class: 'pilot-time', ...when }),
  );
  return tickTimes(withSig(row, { ...it, lastAt: null }, x.kind, unread, chip));
}
/** The three sections – of every project (dir null, rows with the project's avatar) or of one. */
function pilotSections(scroller, dir, runs) {
  const act = state.act;
  const s = window.zbPilot.sections({ active: act?.active, recent: act?.recent, runs, dir, inboxCount: act?.inbox, inboxDirs: act?.inboxDirs });
  // one calm list over the three (a row moving between them keeps its slot while the view is scrolled)
  const all = [...s.needs.map((x) => ({ ...x, sec: 'needs' })), ...s.working.map((x) => ({ ...x, sec: 'working' })), ...s.done.map((x) => ({ ...x, sec: 'done' }))];
  // one id per view (its ctx is the project) – a list left frozen in one project must not feed the pill in another
  const rows = calmRows(dir ? 'pilot:main' : 'pilot:all', scroller, dir || '', all, (x) => x.key, (x) => x.sec);
  const inboxRow = s.inbox
    ? withSig(
        h(
          'div',
          { class: 'pilot-row pilot-inbox', ...kbRow('pilot:inbox'), title: 'Open the Inbox – questions, approvals, missing outputs', onclick: () => openTab({ type: 'inbox', title: 'Inbox' }) },
          h('span', { class: 'side-ic' }, I('inbox', 16)),
          h('span', { class: 'pilot-main' }, h('span', { class: 'pilot-title' }, 'Inbox'), h('span', { class: 'pilot-sub dim' }, dir ? 'something of this project waits for you' : `${s.inbox} waiting for you`)),
          dir ? null : h('span', { class: 'badge warn' }, String(s.inbox)),
          I('chevron-right', 16),
        ),
        s.inbox,
        dir,
      )
    : null;
  const sec = (id, title, empty, extra = null) => {
    const list = rows.filter((x) => x.tag === id);
    const n = list.length + (extra ? 1 : 0);
    return h(
      'section',
      { class: `pilot-sec pilot-${id}${n ? '' : ' is-empty'}`, 'data-patch': `pilot-${id}` },
      keep(h('div', { class: 'pilot-head', role: 'heading', 'aria-level': '2' }, h('span', { class: 'pilot-h' }, title), n ? h('span', { class: 'dim pilot-n' }, String(n)) : h('span', { class: 'dim pilot-empty' }, empty)), 'head', n),
      extra,
      list.map((x) => calmGone(pilotRow(x.item, !dir), x.gone)),
    );
  };
  return h('div', { class: 'pilot', 'data-patch': 'pilot' }, sec('needs', 'Needs you', 'nothing right now', inboxRow), sec('working', 'Working now', 'nothing running'), sec('done', 'Done recently', 'nothing in the last 24 h'));
}
/** "More" – the rest of a view, folded; open / closed remembered per view ('all' · 'proj'). */
function pilotMore(where, ...kids) {
  return h(
    'details',
    {
      class: 'pilot-more',
      'data-patch': `pilot-more-${where}`,
      open: pilotMoreOpen(where),
      ontoggle: (e) => {
        if (e.target.open === pilotMoreOpen(where)) return; // patchKids set it to what is stored – not the user
        setPilotMore(where, e.target.open);
        // the lists inside follow the view's scroll only while they are shown (calmRows)
        if (where === 'all') renderAll(true);
        else if (state.proj && state.snap) renderMain();
      },
    },
    keep(h('summary', { class: 'pilot-more-sum' }, h('span', {}, 'More'), h('span', { class: 'dim pilot-more-what' }, where === 'all' ? 'Next runs · Projects · Recent activity · limits' : window.zbTimeline ? 'Automations · Sessions · Suggestions · All activity' : 'Automations · Sessions · Recently · Suggestions · All activity')), 'sum', where),
    ...kids,
  );
}
function renderAll(force = false) {
  const el = $('allp');
  if (el.classList.contains('hidden')) return;
  const v = allv.data;
  const filter = histFilter();
  const seen = new Set();
  const rows = [];
  for (const r of [...(v?.history.items || []), ...allv.extra]) {
    const k = `${r.dir}\n${r.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    rows.push(r);
  }
  // the shown things only (not the server's time / cache flag): an unchanged view keeps scroll, focus, selection
  const phone = isPhone();
  const sig =JSON.stringify([v && { up: v.upcoming, stats: v.stats, counts: v.counts, limits: v.limits }, rows, allv.more, allv.loading, filter, allv.err, state.snap?.projects.length, phone && [pilotSig(), pilotMoreOpen('all')]]);
  if (!force && sig === allv.sig && el.childElementCount) return;
  allv.sig = sig;
  const c = v?.counts || { active: 0, inbox: 0 };
  const bar = h(
    'div',
    { class: 'all-bars' },
    h(
      'button',
      { class: 'all-bar', type: 'button', title: 'See all active sessions (Catch up)', onclick: () => (c.active ? openCatchup() : sessionDlg()) },
      h('span', { class: 'ab-n' }, String(c.active)),
      ' active',
    ),
    h(
      'button',
      { class: `all-bar${c.inbox ? ' glow-waiting' : ''}`, type: 'button', title: 'Open the Inbox', onclick: () => openTab({ type: 'inbox', title: 'Inbox' }) },
      h('span', { class: `ab-n${c.inbox ? ' warn' : ''}` }, String(c.inbox)),
      ' in Inbox',
    ),
    limitsBar(v?.limits),
  );
  // no "Back" – on the phone this is the start screen (the menu opens the projects)
  // 151: patched like the Overview – a part that did not change stays the same node (glow, scroll, a finger on it)
  const head = phone
    ? withSig(h('div', { class: 'd-head all-head pilot-head-bar', 'data-keep': 'all-head' }, h('span', { class: 'all-ic' }, I('grid', 20)), h('div', { class: 'd-title' }, 'All projects')), 'pilot')
    : withSig(h('div', { class: 'd-head all-head', 'data-keep': 'all-head' }, h('span', { class: 'all-ic' }, I('grid', 20)), h('div', { class: 'd-title' }, 'All projects'), bar), c, v?.limits);
  // 152: the phone's sections need only Active – shown while the overview loads (and offline, from its last state)
  if (!v && phone && (state.snap?.projects || []).length) {
    patchKids(el, [head, pilotSections(el, null, []), withSig(h('div', { class: 'none dim', 'data-keep': 'all-wait' }, allv.err ? mark('error', allv.err) : skel(2)), allv.err)]);
    tickTimes(el);
    return calmPill(el);
  }
  if (!v) return fill(el, head, h('div', { class: 'none dim' }, allv.err ? mark('error', allv.err) : skel(4)));
  if (!v.stats.length && !(state.snap?.projects || []).length) return fill(el, head, allContinueEl, learnHint(), emptyHome());
  // 152: on a phone the lists below are under a folded "More" – while folded they do not follow the view's scroll
  const moreOff = phone && !pilotMoreOpen('all');
  const filterBar = h(
    'div',
    { class: 'seg hist-filter', role: 'group', 'aria-label': 'Show', onclick: (e) => (e.preventDefault(), e.stopPropagation()) },
    HIST_FILTERS.map(([k, label]) => h('button', { class: filter === k ? 'on' : null, 'data-filter': k, 'aria-pressed': filter === k ? 'true' : 'false', onclick: () => setAllFilter(k) }, label)),
  );
  const next = allSec('next', 'Next runs', (v.upcoming.groups || v.upcoming.items).length, null, withSig(h('div', { class: 'nr-list', 'data-keep': 'nr-list' }, upcomingNode(v.upcoming)), v.upcoming));
  const projs = allSec('projects', 'Projects', v.stats.length, null, v.stats.length ? h('div', { class: 'ptiles', 'data-patch': 'ptiles' }, calmRows('all:tiles', moreOff ? null : el, '', v.stats, (st) => st.dir).map((x) => calmGone(projectTile(x.item), x.gone))) : withSig(h('div', { class: 'none', 'data-keep': 'none' }, h('button', { type: 'button', class: 'btn primary small', onclick: addFolder }, I('plus', 14), 'Add project folder'))));
  const recent = allSec(
    'recent',
    'Recent activity',
    null,
    filterBar,
    // 151 e2: scrolled – the rows on screen stay put, new ones wait behind the pill ("Load more" is the user's: no wait)
    rows.length ? calmRows('all:recent', allv.open.recent !== false && !moreOff ? el : null, `${filter}|${allv.extra.length}`, rows, (r) => `${r.dir}\n${r.id}`).map((x) => calmGone(histRow(x.item, x.item.dir, { chip: true }), x.gone)) : withSig(h('div', { class: 'none', 'data-keep': 'none' }, filter === 'sessions' ? 'No sessions yet.' : 'Nothing has run yet.')),
    allv.more ? withSig(h('button', { class: 'btn ghost more-btn all-more', type: 'button', 'data-keep': 'more', disabled: allv.loading, onclick: allMore }, allv.loading ? 'Loading…' : 'Load more')) : null,
  );
  allContinueEl.dataset.keep = 'all-continue'; // the one persistent node – always "the same" (allContinue fills it)
  allContinueEl.zbSig = 'all-continue';
  const before = { top: el.scrollTop, h: el.scrollHeight };
  const grid = h('div', { class: 'all-grid', 'data-patch': 'all-grid' }, h('div', { class: 'all-col', 'data-patch': 'all-col1' }, next, projs), h('div', { class: 'all-col', 'data-patch': 'all-col2' }, recent));
  // 152: the phone's start – what needs you, what works, what just finished; the rest (and the limits) under More
  if (phone) patchKids(el, [head, pilotSections(el, null, rows), pilotMore('all', learnHint(), limitsBar(v?.limits) ? keep(h('div', { class: 'pilot-limits' }, limitsBar(v?.limits)), 'limits', v?.limits) : null, grid)]);
  else patchKids(el, [head, allContinueEl, learnHint(), grid]);
  if (el.scrollTop !== before.top || (before.top && el.scrollHeight !== before.h)) noteScroll('all-render', { from: Math.round(before.top), to: Math.round(el.scrollTop), h0: before.h, h: el.scrollHeight });
  tickTimes(el);
  syncGlow(el);
  calmPill(el);
}
function showAll() {
  $('allp').classList.remove('hidden');
  allPagesFor(histFilter());
  renderAll(true);
  loadAll();
}
/** The left column's selection: "All projects" while its window is shown, otherwise the selected project. */
function syncSideSel() {
  const all = tabs.active === 'all';
  const on = sideProjSel();
  for (const el of $('projects').querySelectorAll('.proj[data-dir]')) el.classList.toggle('sel', on && el.dataset.dir === state.dir);
  $('projects').querySelector('.all-proj')?.classList.toggle('sel', all);
  $('inboxRow')?.querySelector('.inbox-row')?.classList.toggle('sel', inboxScope()); // 182
}

// ---------- Inbox window (021; 028 adds other item types: the row is type · project · source · what · since) ----------
const inboxV = { items: [], timer: null, busy: new Set(), loaded: false };
async function showInbox() {
  const entering = $('inbox').classList.contains('hidden') || !inboxV.hello;
  $('inbox').classList.remove('hidden');
  if (entering) {
    inboxV.hello = helloNode(); // 173: once per entry – never on the 2.5-second re-render
    window.zbTimeline?.globalView({ refresh: true });
  }
  renderInbox();
  await inboxPoll();
}
// ---------- 173: the Inbox's greeting – Polish first, after 3 s it turns into English (words blur out / in) ----------
const HELLO = ['Co vibujemy wariacie?', 'What are we vibing on, you madman?'];
function helloNode() {
  clearTimeout(inboxV.helloTimer);
  const line = (text, cls) =>
    h(
      'div',
      { class: `ib-hello-line ${cls}`, 'aria-hidden': 'true' },
      text.split(' ').flatMap((w, i, a) => [h('span', { class: `ib-w${i === a.length - 1 ? ' last' : ''}`, style: `--i:${i}` }, w), i < a.length - 1 ? ' ' : null]),
    );
  const el = h('div', { class: 'ib-hello', role: 'heading', 'aria-level': '1', 'aria-label': HELLO[0], lang: 'pl' }, line(HELLO[0], 'pl'), line(HELLO[1], 'en'));
  // transitions, not animations: a node put back into the page never replays them
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('in')));
  inboxV.helloTimer = setTimeout(() => {
    el.classList.add('swap');
    el.setAttribute('aria-label', HELLO[1]);
    el.setAttribute('lang', 'en');
  }, 3000);
  return el;
}
/** The Inbox's parts: the head, the greeting, what needs you (re-filled on a change) and the timeline (kept). */
function inboxSlots() {
  const box = $('inbox');
  let sl = inboxV.slots;
  if (!sl || sl.top.parentNode !== box) {
    sl = inboxV.slots = { top: h('div', { class: 'ib-top' }), hello: h('div', { class: 'ib-hello-slot' }), dyn: h('div', { class: 'ib-dyn' }), auto: h('div', { class: 'ib-auto', id: 'ib-auto' }), tl: h('div', { class: 'ib-tl' }) };
    box.replaceChildren(sl.top, sl.hello, sl.dyn, sl.auto, sl.tl);
  }
  return sl;
}
// force (default): a call after an action (save, approve, a tab switch) reads the Inbox's automations again; the
// 2.5 s timer passes false – then the full view of the Assistant's folder is read only when the Inbox's homeSig moved
// (174: its domek.json, its approval, its runs) or once a minute (next-run times)
async function inboxPoll(force = true) {
  clearTimeout(inboxV.timer);
  if (document.hidden && inboxV.loaded) return;
  try {
    const hd = state.snap?.homeDir;
    // 168 e2: + the Assistant's drafts · 173 e2: + the Inbox's automations (the Assistant's folder)
    const [r] = await Promise.all([window.ccs.inbox(), window.zbAssistant?.load()]);
    const sig = r?.homeSig;
    const stale = force || !state.home || sig === undefined || sig !== inboxV.homeSig || Date.now() - (inboxV.homeAt || 0) > 60_000;
    const home = hd && stale ? await window.ccs.project(hd).catch(() => null) : null;
    if (home) ((inboxV.homeSig = sig), (inboxV.homeAt = Date.now()));
    if (home && !home.missing) state.home = home;
    inboxV.items = Array.isArray(r?.items) ? r.items : [];
    inboxV.error = null;
    inboxV.loaded = true;
  } catch (e) {
    inboxV.error = e.message || 'Could not load Inbox';
  }
  if (tabs.active !== 'inbox') return;
  renderInbox();
  if (!document.hidden) inboxV.timer = setTimeout(() => inboxPoll(false), 2500);
}
async function inboxDecide(it, decision) {
  if (inboxV.busy.has(it.key)) return; // an answer goes once
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  inboxV.busy.add(it.key);
  // Optimistic removal from Inbox list (restored on error)
  const prevItems = inboxV.items;
  inboxV.items = inboxV.items.filter((x) => x.key !== it.key);
  renderInbox();
  let r;
  try {
    // a deferred call of an automation run – chatDecide with "defer:<hash>" (appdata.runDecideFor resumes the run)
    r = await act(`inbox:${it.key}:${typeof decision === 'string' ? decision : 'answer'}`, () => (it.termKey ? window.ccs.termDecide(it.termKey, it.requestId, decision) : it.deferRun ? window.ccs.chatDecide(it.dir, it.runId, `defer:${it.requestId}`, decision) : window.ccs.chatDecide(it.dir, it.chatId, it.requestId, decision)), { hold: 0 });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  inboxV.busy.delete(it.key);
  if (!r?.ok) {
    inboxV.items = prevItems;
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  } else learnAuto('inbox'); // 130
  await inboxPoll();
  refresh();
}
const INBOX_TYPE = { approval: 'Approval', input: 'Question', question: 'Question', waiting: 'Asks you', missing_output: 'Missing output', output: 'New output', agent: 'Signed out', paid_api: 'Paid API' };
const INBOX_GROUPS = [
  ['agent', 'Agents'], // an agent signed out for unattended runs – one card, not one per automation
  ['question', 'Sessions ask'],
  ['input', 'Needs your answer'],
  ['approval', 'Approvals'],
  ['waiting', 'Asks you'],
  ['missing_output', 'Missing outputs'],
  ['paid_api', 'Paid API'], // 093
];
const MAX_UPLOAD = 25 * 1024 * 1024;
const fmtSize = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
// half-typed answers / chosen files survive a re-render of the Inbox or the run window (key: run id + request id)
const answerDrafts = new Map();
const answerBusy = new Set();
/** True while the user types in an answer form (a re-render would take the focus away). */
const typingAnswer = () => !!document.activeElement?.matches?.('.answer-form textarea, .inbox-reply textarea, #inbox .hq-text');

/** Sends an answer: { text } | { choice } | a file (upload, ≤ 25 MB). → true when sent */
async function sendAnswer(runId, requestId, answer) {
  const key = `${runId}:${requestId}`;
  if (answerBusy.has(key)) return false;
  if (answer.file && answer.file.size > MAX_UPLOAD) {
    toast(`✗ the file is too large (max 25 MB)`, 'err');
    return false;
  }
  answerBusy.add(key);
  let r;
  try {
    if (answer.file) r = await window.ccs.answerUpload(runId, requestId, answer.file.name, await answer.file.arrayBuffer(), answer.text || null);
    else r = await window.ccs.answerInput(runId, requestId, answer);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  answerBusy.delete(key);
  if (!r?.ok) {
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
    return false;
  }
  answerDrafts.delete(key);
  learnAuto('inbox'); // 130
  if (document.activeElement?.closest?.('.answer-form')) document.activeElement.blur(); // let the list re-render
  toast(r.continued ? '✓ answer sent – the run continues' : r.live ? '✓ answer sent – the run goes on' : '✓ answer saved', 'ok');
  inboxV.sig = null;
  state.sig = null;
  await inboxPoll();
  refresh();
  return true;
}

/** The answer form of a question: text → textarea, choice → one button per option, file → file picker (+ note). */
function answerForm(q) {
  const key = `${q.runId}:${q.requestId}`;
  const d = answerDrafts.get(key) || {};
  answerDrafts.set(key, d);
  const busy = answerBusy.has(key);
  if (q.inputType === 'choice' && q.options?.length) {
    return h('div', { class: 'answer-form answer-opts', 'data-req': q.requestId }, q.options.map((o) => h('button', { class: 'btn choice-btn', disabled: busy, onclick: () => sendAnswer(q.runId, q.requestId, { choice: o }) }, o)));
  }
  const ta = h('textarea', { class: 'answer-text', rows: q.inputType === 'file' ? '1' : '3', placeholder: q.inputType === 'file' ? 'optional note' : 'Your answer…', spellcheck: 'true', oninput: (e) => (d.text = e.target.value), onkeydown: (e) => (e.key === 'Enter' && (e.metaKey || e.ctrlKey) ? (e.preventDefault(), send()) : null) });
  ta.value = d.text || '';
  const picked = h('span', { class: 'dim small picked' }, d.file ? `${d.file.name} · ${fmtSize(d.file.size)}` : 'no file chosen');
  const fileIn = h('input', {
    type: 'file',
    class: 'answer-file',
    onchange: (e) => {
      d.file = e.target.files?.[0] || null;
      picked.textContent = d.file ? `${d.file.name} · ${fmtSize(d.file.size)}${d.file.size > MAX_UPLOAD ? ' – too large (max 25 MB)' : ''}` : 'no file chosen';
      picked.classList.toggle('err', !!d.file && d.file.size > MAX_UPLOAD);
    },
  });
  const send = () => {
    if (q.inputType === 'file') {
      if (!d.file) return toast('choose a file first', 'warn');
      return sendAnswer(q.runId, q.requestId, { file: d.file, text: d.text || '' });
    }
    if (!(d.text || '').trim()) return toast('type an answer first', 'warn');
    return sendAnswer(q.runId, q.requestId, { text: d.text });
  };
  return h(
    'div',
    { class: `answer-form ${q.inputType === 'file' ? 'file' : 'text'}`, 'data-req': q.requestId, 'data-run': q.runId },
    q.inputType === 'file' ? h('label', { class: 'btn file-pick' }, I('paperclip'), 'Choose file', fileIn) : null,
    q.inputType === 'file' ? picked : null,
    ta,
    h('div', { class: 'answer-btns' }, h('button', { class: 'btn primary send-answer', disabled: busy, onclick: send }, busy ? 'Sending…' : q.inputType === 'file' ? 'Upload & send' : 'Send answer'), q.inputType === 'file' ? h('span', { class: 'dim small' }, 'max 25 MB') : h('span', { class: 'dim small' }, '⌘↵')),
  );
}

// ---------- files (022 e3): one tile and one preview tab for chat files, files of a run and outputs ----------
// A file's source is either a project file { dir, path } (GET /files/raw · ccs:fileData) or a run's output
// { runId, name, dir } (GET /output/<runId>/<name> · ccs:outputPreview). A click opens the preview tab ("file").
const fileKindOf = (name) => (/\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(name) ? 'image' : /\.pdf$/i.test(name) ? 'pdf' : /\.(md|mdx|markdown)$/i.test(name) ? 'markdown' : /\.(txt|log|csv|json|ya?ml)$/i.test(name) || window.zbView.langOf(name) ? 'text' : 'file');
const KIND_IC = { image: 'img', pdf: 'pdf', markdown: 'doc', text: 'code', file: 'plain' };
const kindIc = (kind) => h('span', { class: `fic fic-file fic-${KIND_IC[kind] || 'plain'}`, 'aria-hidden': 'true' });
const srcKey = (src) => (src.runId ? `out:${src.runId}:${src.name}` : `f:${src.dir}:${src.path}`);
// image thumbnails: the resolved src per file (the chat log is rebuilt on every change – no new load each time)
const thumbs = new Map();
function thumbSrc(src) {
  const key = srcKey(src);
  if (thumbs.has(key)) return thumbs.get(key);
  let p;
  if (src.runId) p = window.ccs.outputPreview(src.runId, src.name).then((r) => (r?.ok && r.kind === 'image' && r.src) || null);
  else if (window.ccs.fileUrl) p = Promise.resolve(window.ccs.fileUrl(src.dir, src.path));
  else p = window.ccs.fileData(src.dir, src.path).then((r) => (r?.ok ? r.url : null));
  p = p.catch(() => null).then((s) => (thumbs.set(key, s), s));
  thumbs.set(key, p);
  return p;
}
/** An image thumbnail (the kind's icon until it loads, and when it cannot). */
function thumbNode(src, alt, cls = 'thumb') {
  const box = h('span', { class: cls }, kindIc('image'));
  const put = (s) => s && fill(box, h('img', { src: s, alt, loading: 'lazy', onerror: () => fill(box, kindIc('image')) }));
  const s = thumbSrc(src);
  if (typeof s === 'string' || s === null) put(s);
  else s.then(put);
  return box;
}
function openFileSrc(src, name) {
  if (!src.runId) return openFileTab(src.dir, src.path);
  return openFresh({ type: 'file', dir: src.dir || state.dir || '', path: name, out: { runId: src.runId, name: src.name }, title: name });
}
/** Download / Reveal of a source – the same actions as the preview tab. */
function srcActions(src) {
  const out = !!src.runId;
  const dl = out ? () => window.ccs.outputOpen(src.runId, src.name, 'save') : window.ccs.downloadFile && (() => window.ccs.downloadFile(src.dir, src.path));
  const reveal = !canReveal() ? null : out ? () => window.ccs.outputOpen(src.runId, src.name, 'reveal') : () => window.ccs.revealFile(src.dir, src.path);
  return { dl, reveal };
}
/**
 * The file tile: thumbnail / icon, name, "label · size"; click → the preview tab, ⬇ Download, Reveal in Finder
 * (desktop). f: { name, size, kind, label }; extra: more buttons (the Inbox's Mark seen).
 */
function fileTile(src, f, { extra = null, warning = null } = {}) {
  const kind = f.kind && f.kind !== 'file' ? f.kind : fileKindOf(f.name);
  const { dl, reveal } = srcActions(src);
  return h(
    'div',
    { class: `ftile kind-${kind}`, 'data-file': f.name },
    h('button', { class: 'ftile-main', type: 'button', title: `Open ${f.name}`, onclick: () => openFileSrc(src, f.name) }, kind === 'image' ? thumbNode(src, f.name, 'ftile-thumb') : h('span', { class: 'ftile-thumb' }, kindIc(kind)), h('span', { class: 'ftile-txt' }, h('span', { class: 'ftile-name' }, f.name), h('span', { class: 'ftile-meta' }, [f.label, fmtSize(f.size)].filter(Boolean).join(' · ')))),
    h(
      'span',
      { class: 'ftile-acts' },
      dl ? h('button', { class: 'btn ghost tiny ftile-dl', type: 'button', title: 'Download', 'aria-label': `Download ${f.name}`, onclick: () => fileAction(dl) }, I('download')) : null,
      reveal ? h('button', { class: 'btn ghost tiny ftile-reveal', type: 'button', title: revealLabel(false), 'aria-label': 'Reveal', onclick: () => fileAction(reveal) }, I('external')) : null,
      extra,
    ),
    warning ? h('div', { class: 'hint warn ftile-warn' }, `${warning}`) : null,
  );
}
/** A delivered output: a file → the file tile; a text / json value → its text. */
function outputTile(runId, o, { seen = null, dir = null } = {}) {
  if (o.file) return h('div', { class: 'out-tile', 'data-out': o.name }, fileTile({ runId, name: o.name, dir }, { name: o.file, size: o.size, label: `output "${o.name}"` }, { extra: seen, warning: o.warning }));
  return h(
    'div',
    { class: 'out-tile', 'data-out': o.name },
    h('div', { class: 'out-head' }, h('b', {}, o.name), h('span', { class: 'pill small muted' }, o.type || 'text')),
    h('pre', { class: 'out-text' }, String(o.value ?? '')),
    o.warning ? h('div', { class: 'hint warn' }, `${o.warning}`) : null,
    seen ? h('div', { class: 'out-btns' }, seen) : null,
  );
}

/** An Inbox action: the item's buttons disabled (inboxV.busy), the clicked one (data-act inbox:<key>:<which>) in progress (063). */
async function inboxAct(it, fn, which = 'act') {
  if (inboxV.busy.has(it.key)) return null;
  if (offline()) return void toast(OFFLINE_TEXT, 'warn');
  inboxV.busy.add(it.key);
  renderInbox();
  let r;
  try {
    r = await act(`inbox:${it.key}:${which}`, fn, { hold: 0 });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  inboxV.busy.delete(it.key);
  if (r && r.ok === false) toast(`✗ ${r.error || 'failed'}`, 'err');
  else if (r?.ok && ['act', 'deny', 'send'].includes(which)) learnAuto('inbox'); // 130
  inboxV.sig = null;
  await inboxPoll();
  refresh();
  return r;
}
const openRunOf = (it) => openTab({ type: 'run', dir: it.dir, runId: it.runId, title: it.automation || it.source?.title || 'Run', agent: it.source?.agent || 'claude' });
function inboxHead(it) {
  const src = it.type === 'approval' ? ` ${it.source?.title || 'chat'}` : ` ${it.automation || it.source?.title || 'automation'}`;
  return h(
    'div',
    { class: 'inbox-head' },
    h('span', { class: `pill ${it.type === 'output' ? 'ok' : it.type === 'missing_output' ? 'err' : 'warn'}` }, INBOX_TYPE[it.type] || it.type),
    h('span', { class: 'inbox-src' }, projAvatar(it.project, it.source?.agent || 'claude', { run: it.type !== 'approval' }), h('b', {}, it.project), ' · ', src),
    h('span', { class: 'spacer' }),
    h('span', { class: 'dim small', 'data-since': it.since || null }, it.since ? `${since(it.since)} ago` : ''),
  );
}
// ---------- 045: live sessions that wait for the user – an answer nobody has seen, a question with options ----------
const replyDrafts = new Map(); // item key → the reply typed so far (survives the Inbox's re-render)
const questionPicks = new Map(); // item key → the answers picked so far
const openSessionOf = (it) => openTab({ type: 'term', pty: it.source.pty, dir: it.dir, runId: it.source.runId || null, agent: it.source.agent || 'claude', title: it.source.title || 'Terminal' });
function sessionItemHead(it) {
  return h(
    'div',
    { class: 'inbox-head' },
    h('span', { class: 'pill warn' }, INBOX_TYPE[it.type] || it.type),
    h('span', { class: 'inbox-src' }, h('b', {}, it.project), ' · ', agentIcon(it.source?.agent || 'claude'), ` ${it.source?.title || 'Terminal'}`),
    h('span', { class: 'spacer' }),
    h('span', { class: 'dim small', 'data-since': it.since || null }, it.since ? `${since(it.since)} ago` : ''),
  );
}
const openSessionBtn = (it) => (it.source?.pty ? h('button', { class: 'btn ghost open-term', onclick: () => openSessionOf(it) }, I('terminal'), 'Open') : null);
function waitingItem(it) {
  const busy = inboxV.busy.has(it.key);
  const who = AGENT_NAME[it.source?.agent] || 'Claude';
  const send = async () => {
    const text = replyDrafts.get(it.key) || '';
    if (!text.trim()) return toast('type a reply first', 'info');
    const r = await inboxAct(it, () => window.ccs.ptyReply(it.source.pty, text), 'send');
    if (r?.ok) {
      replyDrafts.delete(it.key);
      toast(`↩ sent to ${who}`, 'ok');
    }
  };
  const ta = h('textarea', {
    class: 'inbox-reply-in',
    rows: 2,
    placeholder: `Reply to ${who}…`,
    'aria-label': `Reply to ${who}`,
    enterkeyhint: 'send',
    disabled: busy,
    oninput: (e) => replyDrafts.set(it.key, e.target.value),
    // Enter sends on a keyboard (Shift+Enter = a new line); on a touch screen Enter is a new line – the button sends
    onkeydown: (e) => e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchUI() && (e.preventDefault(), send()),
  });
  ta.value = replyDrafts.get(it.key) || '';
  return h(
    'div',
    { class: 'inbox-item glow-waiting type-waiting', 'data-key': it.key },
    sessionItemHead(it),
    h('div', { class: 'approval-head' }, `${who} finished and asks you`),
    it.text ? h('blockquote', { class: 'inbox-said' }, it.text) : null,
    h('div', { class: 'inbox-reply' }, ta, h('button', { class: 'btn primary reply-send', disabled: busy, 'data-act': `inbox:${it.key}:send`, title: 'Send to the session – like Send in Messages', onclick: send }, I('enter'), 'Send')),
    h('div', { class: 'approval-btns' }, h('span', { class: 'spacer' }), openSessionBtn(it)),
  );
}
function questionItem(it) {
  const q = it.question;
  const who = AGENT_NAME[it.source?.agent] || 'Hermes';
  let st = questionPicks.get(it.key);
  if (!st) questionPicks.set(it.key, (st = { answers: blankAnswers(q) }));
  const busy = inboxV.busy.has(it.key);
  const onSend = async () => {
    if (busy || st.sent) return;
    if (!questionReady(q, st.answers)) return toast('pick an answer for every question first', 'info');
    st.sent = true;
    // Claude's AskUserQuestion → its hook (termDecide with the answers); Hermes's clarify → keys to its PTY
    const r = await inboxAct(it, () => (it.termKey ? window.ccs.termDecide(it.termKey, it.requestId, { answers: st.answers }) : window.ccs.ptyAnswer(it.source.pty, q.id, st.answers)));
    if (!r?.ok) st.sent = false;
    else toast(`↩ answer sent to ${who}`, 'ok');
    inboxV.sig = null;
    renderInbox();
  };
  const el = h('div', { class: 'inbox-item glow-waiting type-question', 'data-key': it.key }, sessionItemHead(it));
  el.append(
    clarifyCard(q, st.answers, { sent: !!st.sent || busy, onSend, rerender: () => ((inboxV.sig = null), renderInbox()), root: () => $('inbox').querySelector(`[data-key="${CSS.escape(it.key)}"]`), who, note: 'Or open the session and answer in the terminal.' }),
    h('div', { class: 'approval-btns' }, h('span', { class: 'spacer' }), openSessionBtn(it)),
  );
  return el;
}
/** one card per signed-out agent (src/preflight.js) – what happens, how to sign in, Check again. */
function agentInboxItem(it) {
  const name = it.source?.title || AGENT_NAMES[it.agent] || it.agent;
  const busy = inboxV.busy.has(it.key);
  return h(
    'div',
    { class: 'inbox-item glow-waiting type-agent', 'data-key': it.key },
    h('div', { class: 'inbox-head' }, h('span', { class: 'pill err' }, INBOX_TYPE.agent), h('span', { class: 'inbox-src' }, agentIcon(it.agent), h('b', {}, ` ${name}`)), h('span', { class: 'spacer' }), h('span', { class: 'dim small', 'data-since': it.since || null }, it.since ? `${since(it.since)} ago` : '')),
    h('div', { class: 'inbox-q' }, `${name} is signed out for unattended runs – its automations do not start until you sign in again.`),
    h('div', { class: 'dim small' }, 'On this computer: Sign in. On a server without a browser: create a long-lived token once with the command below and give it to domek.sh’s environment.'),
    cmdBox('claude setup-token'),
    h(
      'div',
      { class: 'approval-btns' },
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost ag-check-again', type: 'button', disabled: busy, onclick: () => inboxAct(it, async () => (window.ccs.agentsCheck ? window.ccs.agentsCheck() : { ok: true }), 'check') }, busy ? 'Checking…' : 'Check again'),
      h('button', { class: 'btn primary ag-signin', type: 'button', onclick: () => agentsDlg() }, I('enter', 14), 'Sign in…'),
    ),
  );
}
function inboxItem(it) {
  if (it.type === 'agent') return agentInboxItem(it);
  if (it.type === 'approval') return approvalItem(it);
  if (it.type === 'waiting') return waitingItem(it);
  if (it.type === 'question') return questionItem(it);
  const busy = inboxV.busy.has(it.key);
  const openRun = h('button', { class: 'btn ghost open-run', onclick: () => openRunOf(it) }, 'Open run');
  if (it.type === 'input') {
    return h(
      'div',
      { class: 'inbox-item glow-waiting type-input', 'data-key': it.key },
      inboxHead(it),
      h('div', { class: 'inbox-q' }, it.question),
      it.name ? h('div', { class: 'dim small' }, `input "${it.name}" · ${it.inputType || 'text'}${it.runStatus === 'waiting_input' ? ' · the run waits – your answer continues it' : ' · the run is waiting for it now'}`) : null,
      answerForm({ runId: it.runId, requestId: it.requestId, inputType: it.inputType, options: it.options }),
      h('div', { class: 'approval-btns' }, h('span', { class: 'spacer' }), openRun),
    );
  }
  if (it.type === 'paid_api') {
    // a run was stopped – billed to an API key / extra usage; Approve = "allowPaidApi": true for the project
    return h(
      'div',
      { class: 'inbox-item type-missing type-paid', 'data-key': it.key },
      inboxHead(it),
      h('div', { class: 'inbox-q' }, mark('error', h('b', {}, it.question))),
      h('div', { class: 'dim small' }, `The last run was billed to ${it.billing || 'paid API'} and was stopped. Approve lets this project's automations use paid API / extra usage; Deny keeps blocking them.`),
      h(
        'div',
        { class: 'approval-btns' },
        h('button', { class: 'btn primary paid-approve', disabled: busy, 'data-act': `inbox:${it.key}:approve`, onclick: () => inboxAct(it, async () => { const r = await window.ccs.paidApiDecide(it.dir, true); if (r?.ok) toast('paid API allowed for this project', 'ok'); return r; }, 'approve') }, I('check'), 'Approve'),
        h('button', { class: 'btn ghost paid-deny', disabled: busy, 'data-act': `inbox:${it.key}:deny`, onclick: () => inboxAct(it, () => window.ccs.paidApiDecide(it.dir, false), 'deny') }, 'Deny'),
        h('span', { class: 'spacer' }),
        openRun,
      ),
    );
  }
  if (it.type === 'missing_output') {
    return h(
      'div',
      { class: 'inbox-item type-missing', 'data-key': it.key },
      inboxHead(it),
      h('div', { class: 'inbox-q' }, mark('error', h('b', {}, it.name), ' was not delivered by this run')),
      h(
        'div',
        { class: 'approval-btns' },
        h('button', { class: 'btn primary run-again', disabled: busy || it.scheduleId == null, 'data-act': `inbox:${it.key}:again`, onclick: () => inboxAct(it, async () => { const r = await window.ccs.runNow(it.dir, it.scheduleId); if (r?.ok) { await window.ccs.dismissMissing(it.runId, it.name); toast('▶ started again', 'ok'); } return r; }, 'again') }, I('play'), 'Run again'),
        h('button', { class: 'btn ghost dismiss', disabled: busy, 'data-act': `inbox:${it.key}:dismiss`, onclick: () => inboxAct(it, () => window.ccs.dismissMissing(it.runId, it.name), 'dismiss') }, 'Dismiss'),
        h('span', { class: 'spacer' }),
        openRun,
      ),
    );
  }
  // a new output
  return h(
    'div',
    { class: 'inbox-item type-output', 'data-key': it.key },
    inboxHead(it),
    outputTile(it.runId, { name: it.name, type: it.outputType, file: it.file, size: it.size, value: it.value, warning: it.warning }, { dir: it.dir, seen: h('button', { class: 'btn ghost mark-seen', disabled: busy, 'data-act': `inbox:${it.key}:seen`, onclick: () => inboxAct(it, () => window.ccs.markOutputSeen(it.runId, it.name), 'seen') }, I('check'), 'Mark seen') }),
    h('div', { class: 'approval-btns' }, h('span', { class: 'spacer' }), openRun),
  );
}
// a run or a session started by an agent over the domek-control MCP server ({ by: "mcp", client, … })
const ORIGIN_LABEL = (o) => (o && o.by === 'mcp' ? `agent${o.client ? ` · ${o.client}` : ''}` : 'you');
const originTitle = (o) => (o && o.by === 'mcp' ? `Started over MCP by an agent${o.client ? ` (${o.client})` : ''}${o.task ? ` – from a run of “${o.task}”` : ''}` : '');
function originTag(o, cls = '') {
  return o && o.by === 'mcp' ? h('span', { class: `origin-tag ${cls}`, title: originTitle(o) }, I('robot', 12), ORIGIN_LABEL(o)) : null;
}
function approvalItem(it) {
  const busy = inboxV.busy.has(it.key);
  const who = AGENT_NAME[it.source?.agent] || 'Claude';
  const a = it.approval || {};
  const btn = (label, decision, cls, title) => h('button', { class: `btn ${cls}`, disabled: busy, title, 'data-act': `inbox:${it.key}:${decision}`, onclick: () => inboxDecide(it, decision) }, label);
  return h(
    'div',
    { class: `inbox-item glow-waiting type-${it.type}`, 'data-key': it.key },
    h(
      'div',
      { class: 'inbox-head' },
      h('span', { class: 'pill warn' }, INBOX_TYPE[it.type] || it.type),
      h('span', { class: 'inbox-src' }, h('b', {}, it.project), ' · ', agentIcon(it.source?.agent || 'claude'), ` ${it.source?.title || 'chat'}`),
      h('span', { class: 'spacer' }),
      h('span', { class: 'dim small', 'data-since': it.since || null }, it.since ? `${since(it.since)} ago` : ''),
    ),
    h('div', { class: 'approval-head' }, `${who} wants to use: `, h('b', {}, it.what)),
    a.detail ? h(a.file ? 'div' : 'pre', { class: a.file ? 'approval-file' : 'approval-cmd' }, a.detail) : null,
    a.extra ? h('pre', { class: 'approval-extra' }, a.extra) : null,
    // the run stopped at this call (no process waits) – Approve / Deny resumes it
    it.deferRun ? h('div', { class: 'dim small approval-note' }, 'The automation paused here and continues after your decision.') : null,
    h(
      'div',
      { class: 'approval-btns' },
      it.deferRun ? [btn('Approve', 'allow', 'primary', 'allow this once – the run continues'), btn('Deny', 'deny', 'danger', `${who} is told you refused – the run continues without it`)] : it.type === 'approval' ? [btn('Approve', 'allow', 'primary', 'allow this once'), btn('Deny', 'deny', 'danger', `${who} is told you refused`), btn('Always in this session', 'always', '', `allow ${a.tool || 'this'} for the rest of this ${it.termKey ? 'session' : 'chat'}`)] : null,
      h('span', { class: 'spacer' }),
      it.deferRun ? h('button', { class: 'btn ghost open-run', onclick: () => openRunOf(it) }, 'Open run') : null,
      it.chatId ? h('button', { class: 'btn ghost open-chat', onclick: () => openChat(it.dir, it.chatId) }, I('chat'), 'Open chat') : null,
      // a question of a live terminal – its session (Messages on the phone, Terminal on the Mac)
      it.termKey && it.source?.pty ? h('button', { class: 'btn ghost open-term', onclick: () => openTab({ type: 'term', pty: it.source.pty, dir: it.dir, runId: it.source.runId || null, agent: it.source.agent || 'claude', title: it.source.title || 'Terminal' }) }, I('terminal'), 'Open session') : null,
    ),
  );
}
async function dismissAllMissing(list) {
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  for (const it of list) {
    try {
      await window.ccs.dismissMissing?.(it.runId, it.name);
    } catch {}
  }
  toast(`Dismissed ${list.length} missing output${list.length === 1 ? '' : 's'}`, 'ok');
  await inboxPoll();
  refresh();
}
/**
 * The Automations card (the Overview of a project; 173 e2: also the Inbox's automations – the Assistant's folder,
 * home = true): the list with switches, ▶, the last runs, New automation. Every action goes to p.dir.
 */
function automationsCard(p, { home = false } = {}) {
  const runsOf = (id) => p.runs.filter((r) => r.kind === 'run' && r.scheduleId === id);
  return h(
    'div',
    { class: `card automations${home ? ' home-automations' : ''}`, 'data-patch': 'automations' },
    keep(h('div', { class: 'card-title' }, I('clock'), 'Automations', p.schedules.length ? h('span', { class: 'dim' }, ` ${p.schedules.length}`) : null, h('span', { class: 'spacer' }), p.schedules.length ? h('button', { class: 'btn ghost', id: home ? 'newHomeTask' : 'newTask', title: home ? 'New automation in the Inbox' : 'New automation (n)', onclick: () => newMenu(p.dir) }, I('plus'), 'New automation') : null), 'title'),
    // 173 e2: the Assistant's domek.json changed outside domek.sh – nothing of it runs until approved
    home && p.pending ? h('div', { class: 'banner warn' }, h('b', {}, mark('warning', 'The Assistant\'s domek.json changed outside domek.sh')), h('div', { class: 'small dim' }, 'Its automations do not run until you approve what is in the file now.'), window.ccs.approveProject && p.pendingSig ? h('button', { type: 'button', class: 'btn ghost small', onclick: async () => { const r = await window.ccs.approveProject(p.dir, p.pendingSig); if (!r?.ok) toast(`✗ ${r?.error || 'not approved'}`, 'err'); inboxPoll(); } }, 'Approve') : null) : null,
    // an empty project explains what an automation is and offers one way in (the menu: by hand or with Claude)
    p.schedules.length
      ? null
      : keep(h(
          'div',
          { class: 'card-empty' },
          h('div', { class: 'ce-ic' }, I('clock', 22)),
          home
            ? h('div', { class: 'ce-body' }, h('div', { class: 'ce-title' }, 'No automations yet'), h('div', { class: 'ce-text' }, 'The Assistant runs them on a schedule over all your projects – for example ', h('i', {}, '“every day at 9:00, summarize what happened in all projects”'), '. Messages to sessions wait here as drafts for your OK.'))
            : h('div', { class: 'ce-body' }, h('div', { class: 'ce-title' }, 'No automations yet'), h('div', { class: 'ce-text' }, 'Run a prompt in this folder on a schedule – for example ', h('i', {}, '“every weekday at 9:00, review new pull requests”'), '. Fill in a form or describe it to Claude.')),
          h('button', { class: 'btn primary-soft', id: home ? 'newHomeTask' : 'newTask', title: home ? 'New automation in the Inbox' : 'New automation (n)', onclick: () => newMenu(p.dir) }, I('plus'), 'New automation'),
        ), 'empty', home),
    p.schedules.map((s) => {
      const sel = !home && state.task === s.id;
      const runs = runsOf(s.id);
      const live = runs.some((r) => r.status === 'running');
      const st = s.state || {};
      const nextTxt = s.error ? '—' : st.status === 'paused' || !s.enabled ? 'paused' : s.nextLabel;
      // 069 I (P1-2): name, "when" in words, one status line with the action that fits, the 14-run bar, ▶ as an icon
      // 151: kept by patchKids while it does not change – its glow goes on, a finger on it stays
      return withSig(h(
        'div',
        { class: `task st-${st.status || 'never'}${sel ? ' sel' : ''}${s.enabled ? '' : ' off'}${live ? ' glow-working' : ''}`, ...kbRow(`task:${s.id}`), 'aria-pressed': sel ? 'true' : 'false', 'data-task': s.id, title: 'Open – its state, stats and every run', onclick: () => openTaskView(s.id, p.dir), oncontextmenu: (e) => ctxMenu(e, taskMenuItems(s, p.dir)) },
        h(
          'label',
          { class: `switch${s.error ? ' blocked' : ''}`, title: s.error ? 'It cannot run until its settings are fixed' : s.enabled ? 'On – click to pause' : st.status === 'paused' ? 'Paused after failures – click to resume' : 'Paused – click to turn on', onclick: (e) => e.stopPropagation() },
          h('input', { type: 'checkbox', checked: s.enabled, 'aria-label': `${s.name}: ${s.enabled ? 'on' : 'paused'}`, disabled: !!s.error && !s.prompt, onchange: () => toggle(s, { dir: p.dir }) }),
          h('span', { class: 'slider' }),
        ),
        h(
          'div',
          { class: 'tmain' },
          // 063 E (P3-10): the name opens the automation (edit); the rest of the row selects it (its runs in All activity)
          h('div', { class: 'tname', title: s.name }, h('button', { type: 'button', class: 'tn-text', title: `${s.name}\nEdit this automation (e)`, onclick: (e) => (e.stopPropagation(), taskDialog(s.id, { dir: p.dir })) }, s.name)),
          h(
            'div',
            { class: 'tmeta', title: `${s.scheduleLabel}\nmodel: ${s.model}${agentInfo(s.agent).bypassOnly ? '' : ` · permissions: ${s.permissionMode}`}${s.verify ? '' : '\nno verification'}` },
            h('span', {}, whenLabel(s)),
            h('span', { class: 'sep' }, '·'),
            h('span', { class: `t-agent agent-${s.agent}`, title: `runs on ${runAgent(s.agent)[1]}` }, I('robot', 12), runAgent(s.agent)[0]),
            s.error || whenLabel(s) !== s.scheduleLabel ? null : h('span', { class: 'tm-next' }, h('span', { class: 'sep' }, '·'), `next ${nextTxt}`),
          ),
          autoStatus(s, p),
        ),
        h('div', { class: 'tnext' }, h('div', { class: 'lbl' }, 'next'), h('div', { class: s.enabled && !s.error ? 'accent' : 'dim' }, nextTxt)),
        miniHistory(runs, s, p.dir),
        h(
          'div',
          { class: 'tacts', onclick: (e) => e.stopPropagation() },
          h('button', { class: 'btn ghost icon run-now', disabled: !!s.error || live, title: s.error ? 'It cannot run until its settings are fixed' : live ? 'Already running – the status line opens it' : 'Run it now, once (r)', 'aria-label': `Run ${s.name} now`, 'data-act': runKey(p.dir, s.id), onclick: () => runNow(s, p.dir) }, I('play', 14)),
          // 063 E (P2-3): Edit · Improve · Duplicate · Delete in one menu – nothing destructive on the row itself
          h('button', { class: 'btn ghost icon task-more', title: 'More – edit, improve, duplicate, delete', 'aria-label': `More for ${s.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-menu-key': `task:${s.id}`, onclick: (e) => ctxMenu(e, taskMenuItems(s, p.dir), { below: true }) }, I('more')),
        ),
      ), p.dir, s, runs, sel);
    }),
    p.schedules.some((s) => s.state?.history?.length) ? keep(histLegend(), 'legend') : null,
  );
}
function renderInbox() {
  const items = inboxV.items;
  retitleTab(tabOf('inbox'), 'Inbox');
  const ZA = window.zbAssistant;
  const sig = JSON.stringify([inboxV.loaded, inboxV.error || '', items.map((i) => i.key), [...inboxV.busy], [...answerBusy], ZA?.inboxSig() || '']);
  const sl = inboxSlots();
  if (inboxV.hello && inboxV.hello.parentNode !== sl.hello) sl.hello.replaceChildren(inboxV.hello);
  // 173 e2: the Inbox's automations – the same card as a project's Overview, patched in place (a switch keeps focus)
  if (state.home) {
    const card = automationsCard(state.home, { home: true });
    patchKids(sl.auto, [card]);
  }
  // 173: the timeline of every project under what needs you (it fetches by itself, at most once a minute)
  if (window.zbTimeline && window.ccs.journalTimelineAll) {
    const tl = window.zbTimeline.globalView();
    if (tl.parentNode !== sl.tl) sl.tl.replaceChildren(tl);
  }
  if ((sig === inboxV.sig || typingAnswer()) && sl.dyn.childElementCount) {
    for (const el of $('inbox').querySelectorAll('[data-since]')) el.textContent = `${since(el.dataset.since)} ago`;
    return;
  }
  inboxV.sig = sig;
  setTimeout(() => syncGlow($('inbox')), 0);
  fill(
    sl.top,
    h('div', { class: 'd-head' }, backBtn('inbox'), h('div', { class: 'd-title' }, 'Inbox', h('span', { class: 'dim' }, ` ${items.length + (ZA?.pendingCount() || 0)}`)), h('button', { class: 'x', title: 'Close this tab (Cmd/Ctrl+W) – the Inbox stays in the left column', 'aria-label': 'Close the Inbox tab', onclick: () => closeTab('inbox') }, I('close'))),
    h('div', { class: 'dim small inbox-note' }, 'Only what needs you, from all projects: sessions that ask you something, approvals, questions of automation runs, missing outputs.'),
  );
  fill(
    sl.dyn,
    // 168 e2: the Assistant – pinned on top (also when nothing waits), then its drafts waiting for your OK
    // 175: "What next?" next to the card (a button cannot sit inside the card's button)
    ZA && window.ccs.assistantOpen ? h('div', { class: 'asst-pin-row' }, ZA.inboxCard(() => openAssistant()), ZA.whatNextButton?.()) : null,
    ZA?.inboxDrafts(),
    inboxV.error && !inboxV.loaded
      ? h('div', { class: 'banner err' }, mark('error', inboxV.error), h('button', { type: 'button', class: 'btn ghost small', onclick: () => ((inboxV.error = null), inboxPoll()) }, 'Retry'))
      : !inboxV.loaded
        ? skel(3)
        : items.length || ZA?.pendingCount()
          ? INBOX_GROUPS.map(([type, title]) => {
              const g = items.filter((i) => i.type === type);
              if (!g.length) return null;
              return h(
                'section',
                { class: `inbox-group group-${type}` },
                h(
                  'div',
                  { class: 'inbox-gtitle' },
                  title,
                  h('span', { class: 'dim' }, ` ${g.length}`),
                  type === 'missing_output' && g.length > 1 ? h('button', { type: 'button', class: 'btn ghost tiny inbox-bulk', onclick: () => dismissAllMissing(g) }, 'Dismiss all') : null,
                ),
                g.map(inboxItem),
              );
            })
          : // 173: compact – the timeline under it stays in view
            h('div', { class: 'card-empty inbox-empty compact' }, h('div', { class: 'ce-ic ok' }, I('check', 18)), h('div', { class: 'ce-body' }, h('div', { class: 'ce-title' }, 'You are all caught up'), h('div', { class: 'ce-text' }, 'When an agent asks you something, waits for an approval or an automation run needs input, it shows up here.'))),
  );
}

// ---------- 071: "What's going on" – every active session at a glance (api catchup / catchupAi) ----------
// A singleton window like the Inbox (desktop: a tab; phone: a full-screen layer with Back). The data
// digest (brief) shows at once; the model's 2–3 sentences are asked when the panel opens – once per session state
// (id:sig) per opening, a failure never retried by itself; a working session moves on all the time, so its newer state
// is asked only by the card's Update (an idle / waiting one is asked again by itself, its state changes rarely).
// Reloaded on the 'changed' event (debounced) – no fast polling; a slow fallback keeps the times honest.
const CU_TITLE = "What's going on";
const cuV = { data: null, loaded: false, err: null, busy: false, again: false, timer: null, deb: null, sig: null, asked: new Set(), askedId: new Set(), screens: new Set(), answerPty: null };
const CU_WAIT = { approval: 'Waits for your approval', question: 'Asks you', reply: 'Waits for your reply', unseen: 'Finished – not seen yet', input: 'Waits for your input' };
const cuOpts = () => ({ openChats: openChatIds() });
/** "5m", "3 h", "3 days" – how long a state holds. */
function cuDur(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m`;
  const hrs = Math.round(m / 60);
  return hrs < 48 ? `${hrs} h` : `${Math.round(hrs / 24)} days`;
}
/** The button in Active's header (and Projects' header in grouped tree mode): shown while something is active. */
function cuSideBtn(list) {
  const w = list.filter((a) => a.state === 'waiting').length;
  const tip = `Catch up – what is going on in every active session${w ? ` (${w} ${w === 1 ? 'waits' : 'wait'} for you)` : ''}`;
  for (const id of ['catchupBtn', 'treeCatchupBtn']) {
    const b = $(id);
    if (!b) continue;
    // Classic has it in Active's header, By project in the Projects header (Active's header is hidden there)
    b.classList.toggle('hidden', !list.length || (id === 'treeCatchupBtn' && !isByProject()));
    b.classList.toggle('sel', tabs.active === 'catchup');
    b.classList.toggle('has-wait', !!w);
    const cnt = b.querySelector('.cu-count');
    if (cnt) cnt.textContent = w ? String(w) : '';
    b.title = tip;
    b.setAttribute('aria-label', tip);
  }
}
function openCatchup() {
  setDrawer(false);
  openTab({ type: 'catchup', title: CU_TITLE });
}
function showCatchup() {
  $('catchup').classList.remove('hidden');
  cuV.asked.clear(); // every opening asks the model once for what changed since
  cuV.askedId.clear();
  cuV.sig = null;
  renderCatchup();
  cuLoad();
}
function hideCatchup() {
  clearTimeout(cuV.timer);
  clearTimeout(cuV.deb);
  $('catchup').classList.add('hidden');
}
function cuChanged() {
  if (tabs.active !== 'catchup') return;
  clearTimeout(cuV.deb);
  cuV.deb = setTimeout(cuLoad, 500);
}
async function cuLoad() {
  if (!window.ccs.catchup) return;
  if (cuV.busy) return void (cuV.again = true);
  cuV.busy = true;
  cuV.again = false;
  clearTimeout(cuV.timer);
  try {
    const r = await window.ccs.catchup(cuOpts());
    if (r?.ok) {
      cuV.data = r;
      cuV.err = null;
    } else cuV.err = r?.error || 'could not read the sessions';
  } catch (e) {
    cuV.err = e.message;
  }
  cuV.loaded = true;
  cuV.busy = false;
  if (tabs.active !== 'catchup') return;
  renderCatchup();
  cuAskAi();
  // the end of a summary comes as 'changed' too; this is only the fallback
  cuV.timer = setTimeout(cuLoad, cuV.data?.items?.some((i) => i.ai?.state === 'running') ? 8000 : 30000);
  if (cuV.again) cuLoad();
}
/** Starts the model for the cards that need it (only: these ids, asked by hand). */
async function cuAskAi(only = null) {
  if (!window.ccs.catchupAi) return;
  const items = cuV.data?.items || [];
  const ids = items
    .filter((i) => {
      const a = i.ai;
      if (!a?.sig || a.state === 'running') return false;
      if (only) return only.includes(i.id) && a.state !== 'ready';
      if (a.state === 'ready' || cuV.asked.has(`${i.id}:${a.sig}`)) return false;
      return !(a.state === 'stale' && i.state === 'working' && cuV.askedId.has(i.id));
    })
    .map((i) => i.id);
  if (!ids.length) return;
  for (const id of ids) {
    const it = items.find((i) => i.id === id);
    cuV.asked.add(`${id}:${it.ai.sig}`);
    cuV.askedId.add(id);
  }
  try {
    const r = await window.ccs.catchupAi(ids, cuOpts());
    for (const [id, ai] of Object.entries(r?.ai || {})) {
      const it = (cuV.data?.items || []).find((i) => i.id === id);
      if (it && ai) it.ai = ai;
    }
  } catch (e) {
    toast(`✗ summaries: ${e.message}`, 'err');
  }
  if (tabs.active === 'catchup') renderCatchup();
}
function cuAnswer(it) {
  if (it.type === 'term' && (it.waitingFor?.kind === 'approval' || it.waitingFor?.kind === 'question')) {
    cuV.answerPty = it.pty;
    openActive(it);
    // already attached: no new start view – switch here
    if (term.id === it.pty && term.msgs) {
      cuV.answerPty = null;
      setTermMode('messages');
    }
    return;
  }
  openActive(it);
}
/** 181 (audit P2-13): a summary's inline markdown – **bold**, `code`, links – as in Messages, no stars on screen. */
const cuMd = (text) => (window.zbView?.mdInline ? mdParts(window.zbView.mdInline(String(text))) : text);
function cuSummary(it) {
  const a = it.ai || { state: 'none' };
  // the box above says what it waits for – the digest without that first part; a shell: its screen says it all
  let text = it.brief || '';
  if (it.waitingFor && text) text = text.split(' · ').slice(1).join(' · ');
  if (it.screen?.length && a.state === 'none' && !it.waitingFor) return null;
  const brief = text ? h('div', { class: 'cu-brief' }, cuMd(text)) : null;
  if (a.state === 'ready' && a.text) return h('div', { class: 'cu-sum' }, h('div', { class: 'cu-ai' }, cuMd(a.text)));
  if (a.state === 'running') return h('div', { class: 'cu-sum' }, a.text ? h('div', { class: 'cu-ai cu-old' }, cuMd(a.text)) : brief, h('div', { class: 'cu-shim', title: 'A short summary is being written' }, skel(2, 'cu-skel')));
  if (a.state === 'stale' && a.text)
    return h(
      'div',
      { class: 'cu-sum' },
      h('div', { class: 'cu-ai cu-old' }, cuMd(a.text)),
      h('div', { class: 'cu-note' }, 'Summary of an earlier moment – the session moved on. ', h('button', { type: 'button', class: 'linkish', onclick: () => cuAskAi([it.id]) }, 'Update')),
    );
  // none / failed (the model could not answer – the digest is enough) / stale without a text
  if (!brief && it.waitingFor) return null;
  return h('div', { class: 'cu-sum', title: a.state === 'failed' && a.error ? `Summary failed: ${a.error}` : null }, brief || h('div', { class: 'cu-brief dim' }, 'Nothing said yet.'));
}
// an unfolded shell screen stays unfolded across re-renders and a reload of the page (068)
try {
  for (const id of JSON.parse(sessionStorage.getItem('zb.cuScreens') || '[]')) if (typeof id === 'string') cuV.screens.add(id);
} catch {}
function cuScreenToggle(id, open) {
  if (open) cuV.screens.add(id);
  else cuV.screens.delete(id);
  try {
    sessionStorage.setItem('zb.cuScreens', JSON.stringify([...cuV.screens].slice(-20)));
  } catch {}
}
/** The line a shell's folded screen shows: the last one, unless it is a bare prompt ("webshop %", "$") – then the one before. */
function cuScreenLast(lines) {
  const last = lines.at(-1) || '';
  return lines.length > 1 && /^\S{0,40}\s?[%$#>❯]\s*$/.test(last) ? lines.at(-2) : last;
}
function cuCard(it) {
  const wf = it.waitingFor;
  const answer = wf && wf.kind !== 'unseen';
  const st = it.state;
  const dur = it.since ? cuDur(it.since) : '';
  const screen = it.screen?.length
    ? h(
        'details',
        { class: 'cu-screen', ...(cuV.screens.has(it.id) ? { open: true } : {}), ontoggle: (e) => cuScreenToggle(it.id, e.target.open) },
        h('summary', { title: `The last ${it.screen.length} ${it.screen.length === 1 ? 'line' : 'lines'} of its screen` }, h('span', { class: 'cu-scr-lbl' }, 'Screen'), h('code', { class: 'cu-scr-last' }, cuScreenLast(it.screen))),
        h('pre', { class: 'cu-pre' }, it.screen.join('\n')),
      )
    : null;
  return h(
    'article',
    { class: `cu-card st-${st}${answer ? ' cu-waits' : ''}`, 'data-id': it.id },
    h(
      'div',
      { class: 'cu-head' },
      projAvatar(it.project, it.agent, { run: it.type === 'run' }),
      h(
        'div',
        { class: 'cu-titles' },
        h('div', { class: 'cu-title' }, plainTitle(it.title) || TYPE_TXT[it.type] || 'Session'),
        h('div', { class: 'cu-sub' }, stateMark(st, { dotOnly: true }), h('span', { class: 'cu-st' }, it.stateText || STATE_TXT[st] || st), dur ? h('span', { class: 'cu-since', 'data-cu-since': it.since }, dur) : null, h('span', { class: 'cu-proj' }, it.project), h('span', { class: 'cu-type' }, `${AGENT_NAME[it.agent] || (it.agent === 'shell' ? 'Shell' : it.agent)} · ${TYPE_TXT[it.type] || it.type}`)),
      ),
    ),
    wf ? h('div', { class: `cu-wait kind-${wf.kind}` }, I(wf.kind === 'approval' ? 'hand' : wf.kind === 'unseen' ? 'check' : 'chat', 15), h('div', {}, h('b', {}, CU_WAIT[wf.kind] || 'Waits for you', wf.count > 1 ? ` (${wf.count})` : ''), wf.text ? h('div', { class: 'cu-wait-txt' }, wf.text) : null)) : null,
    cuSummary(it),
    screen,
    it.suggestEnd ? h('div', { class: 'cu-hint' }, `${st === 'sleeping' ? 'Asleep' : 'Idle'} ${cuDur(it.since)} – `, endable(it) ? h('button', { type: 'button', class: 'linkish', onclick: () => endRow(it) }, 'End?') : 'nothing has happened since') : null,
    h(
      'div',
      { class: 'cu-acts' },
      answer ? h('button', { type: 'button', class: 'btn primary small', onclick: () => cuAnswer(it) }, I('enter', 14), 'Answer') : null,
      h('button', { type: 'button', class: `btn ${answer ? 'ghost' : ''} small`, onclick: () => openActive(it) }, I(it.type === 'term' ? 'terminal' : it.type === 'run' ? 'clock' : 'chat', 14), 'Open'),
      h('span', { class: 'spacer' }),
      endable(it) ? h('button', { type: 'button', class: 'btn ghost small cu-end', onclick: () => endRow(it) }, 'End session') : null,
    ),
  );
}
function renderCatchup() {
  const el = $('catchup');
  if (!el || tabs.active !== 'catchup') return;
  const d = cuV.data;
  const items = d?.items || [];
  const grouped = isByProject();
  const sig = JSON.stringify([grouped, cuV.loaded, cuV.err, items, d?.line]);
  if (sig === cuV.sig && el.childElementCount) {
    for (const s of el.querySelectorAll('[data-cu-since]')) s.textContent = cuDur(s.dataset.cuSince);
    return;
  }
  cuV.sig = sig;
  const scroll = el.scrollTop;
  const aiBusy = items.some((i) => i.ai?.state === 'running');
  let body;
  if (!cuV.loaded) body = skel(3);
  else if (!d && cuV.err) body = h('div', { class: 'cu-line err' }, mark('error', cuV.err));
  else if (!items.length) {
    body = h('div', { class: 'card-empty inbox-empty' }, h('div', { class: 'ce-ic ok' }, I('check', 22)), h('div', { class: 'ce-body' }, h('div', { class: 'ce-title' }, 'Nothing is running'), h('div', { class: 'ce-text' }, 'Open chats, terminals and automation runs in progress show up here, each with what it is doing and whether it waits for you.')));
  } else if (grouped && window.zbSideTree) {
    const g = window.zbSideTree.groupCatchup(items, { now: Date.now() });
    body = [
      h('div', { class: 'cu-line' }, d.line, aiBusy ? h('span', { class: 'cu-line-ai dim' }, ' · summarizing…') : null),
      g.needsYou.length
        ? h(
            'section',
            { class: 'cu-group cu-group-urgent' },
            h('div', { class: 'cu-ghead urgent' }, h('span', { class: 'cu-gtitle' }, 'Needs you'), h('span', { class: 'cu-gcount' }, String(g.needsYou.length))),
            h('div', { class: 'cu-list' }, g.needsYou.map(cuCard)),
          )
        : null,
      g.projects.map((pg) =>
        h(
          'section',
          { class: 'cu-group' },
          h(
            'div',
            { class: 'cu-ghead' },
            h('span', { class: 'sq cu-gsq', bg: swatch(pg.project) }, pg.project.slice(0, 1).toUpperCase()),
            h('span', { class: 'cu-gtitle' }, pg.project),
            h('span', { class: 'cu-gcount' }, String(pg.items.length)),
          ),
          h('div', { class: 'cu-list' }, pg.items.map(cuCard)),
        ),
      ),
      g.stale.length
        ? h(
            'details',
            { class: 'cu-stale-sec', ...(g.needsYou.length === 0 && g.projects.length === 0 ? { open: true } : {}) },
            h('summary', { class: 'cu-ghead stale' }, h('span', { class: 'cu-gtitle' }, `Older idle (${g.stale.length})`), h('span', { class: 'dim small' }, '2h+ inactive')),
            h('div', { class: 'cu-list' }, g.stale.map(cuCard)),
          )
        : null,
    ];
  } else {
    body = [
      h('div', { class: 'cu-line' }, d.line, aiBusy ? h('span', { class: 'cu-line-ai dim' }, ' · summarizing…') : null),
      h('div', { class: 'cu-list' }, items.map(cuCard)),
    ];
  }
  fill(
    el,
    h(
      'div',
      { class: 'd-head' },
      backBtn('catchup'),
      h('div', { class: 'd-title' }, CU_TITLE, items.length ? h('span', { class: 'dim' }, ` ${items.length}`) : null),
      h('button', { type: 'button', class: 'btn ghost tiny cu-again', title: 'Look again and summarize what changed', 'aria-label': 'Look again', onclick: () => (cuV.asked.clear(), cuV.askedId.clear(), cuLoad()) }, I('refresh', 14)),
      h('button', { class: 'x', title: `Close this tab (Cmd/Ctrl+W) – Catch up stays in ${isByProject() ? 'the Projects header' : 'Active'}`, 'aria-label': `Close ${CU_TITLE}`, onclick: () => closeTab('catchup') }, I('close')),
    ),
    body,
  );
  el.scrollTop = scroll;
}

// ---------- task editor: declared outputs / inputs (028) ----------
/**
 * Rows of outputs (name · type · required · description) and inputs (+ options for "choice", ask before start).
 * values() → { outputs, inputs } for saveTask; rows keep fields the editor does not show (pinned value / path).
 */
function ioEditor(v) {
  const OUT_T = ['file', 'text', 'json'];
  const IN_T = ['text', 'choice', 'file'];
  const rows = { outputs: [], inputs: [] };
  const lists = { outputs: h('div', { class: 'io-rows' }), inputs: h('div', { class: 'io-rows' }) };
  const sel = (opts, val) => {
    const el = h('select', { class: 'io-type' }, opts.map((o) => h('option', { value: o }, o)));
    el.value = opts.includes(val) ? val : opts[0];
    return el;
  };
  function addRow(kind, src = {}) {
    const name = h('input', { type: 'text', class: 'io-name', placeholder: kind === 'outputs' ? 'report' : 'data', value: src.name || '', spellcheck: 'false' });
    const type = sel(kind === 'outputs' ? OUT_T : IN_T, src.type);
    const req = h('input', { type: 'checkbox', class: 'io-req', checked: src.required !== false });
    const desc = h('input', { type: 'text', class: 'io-desc', placeholder: 'description (optional)', value: src.description || '' });
    const opts = h('input', { type: 'text', class: 'io-opts', placeholder: 'options: yes, no', value: (src.options || []).join(', ') });
    const ask = h('input', { type: 'checkbox', class: 'io-ask', checked: !!src.askBeforeStart });
    const extra = kind === 'inputs' ? h('div', { class: 'io-extra' }, opts, h('label', { class: 'check small', title: 'ask in the Inbox before the run starts (no answer → the run does not start)' }, ask, 'ask before start')) : null;
    const showOpts = () => (opts.hidden = type.value !== 'choice');
    type.addEventListener('change', showOpts);
    if (kind === 'inputs') showOpts();
    const row = { src, name, type, req, desc, opts, ask, el: null };
    row.el = h(
      'div',
      { class: 'io-row' },
      h('div', { class: 'io-main' }, name, type, h('label', { class: 'check small' }, req, 'required'), h('button', { class: 'x io-del', type: 'button', title: 'remove', onclick: () => (row.el.remove(), rows[kind].splice(rows[kind].indexOf(row), 1), count()) }, I('close'))),
      desc,
      extra,
    );
    rows[kind].push(row);
    lists[kind].append(row.el);
    count();
    return row;
  }
  const outEl = h('div', { class: 'field io-field', tabindex: '-1' }, h('label', {}, 'Outputs'), h('div', { class: 'hint' }, 'what a run must deliver (submit_output) – missing required ones are flagged'), lists.outputs, h('button', { class: 'btn ghost small add-output', type: 'button', onclick: () => addRow('outputs').name.focus() }, '+ Add output'));
  const inEl = h('div', { class: 'field io-field', tabindex: '-1' }, h('label', {}, 'Inputs'), h('div', { class: 'hint' }, 'what a run needs from you – asked in the Inbox (request_input)'), lists.inputs, h('button', { class: 'btn ghost small add-input', type: 'button', onclick: () => addRow('inputs').name.focus() }, '+ Add input'));
  const sum = h('summary', {}, '');
  const el = h('details', { class: 'io-editor', open: (v.outputs?.length || 0) + (v.inputs?.length || 0) > 0 }, sum, outEl, inEl);
  function count() {
    sum.textContent = `Outputs & inputs (${rows.outputs.length} · ${rows.inputs.length})`;
  }
  for (const o of v.outputs || []) addRow('outputs', o);
  for (const i of v.inputs || []) addRow('inputs', i);
  count();
  const values = () => ({
    outputs: rows.outputs.map((r) => ({ name: r.name.value.trim(), type: r.type.value, required: r.req.checked, description: r.desc.value.trim() })),
    inputs: rows.inputs.map((r) => ({
      ...(typeof r.src.value === 'string' ? { value: r.src.value } : {}),
      ...(r.src.path ? { path: r.src.path } : {}),
      name: r.name.value.trim(),
      type: r.type.value,
      required: r.req.checked,
      description: r.desc.value.trim(),
      ...(r.type.value === 'choice' ? { options: r.opts.value.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
      askBeforeStart: r.ask.checked,
    })),
  });
  return { el, outEl, inEl, values };
}

/**
 * "Files" of the automation editor (022 e3): project paths pinned in domek.json ("files" – typed with suggestions
 * or picked in a small tree) and files uploaded to the task (.domek/files/<id>/ – removed at once; in a new task
 * they wait and go up right after the first save). Every run lists them in its prompt.
 */
function filesEditor(v, dir) {
  const pinned = [...(v.files || [])];
  const queued = [];
  let uploaded = [];
  const pinList = h('div', { class: 'pin-list' });
  const upList = h('div', { class: 'pin-list up-list' });
  const sugg = h('datalist', { id: `pinSugg${Date.now()}` });
  const pathIn = h('input', { type: 'text', class: 'pin-path', placeholder: 'path in the project, e.g. templates/report.docx', list: sugg.id, spellcheck: 'false', autocomplete: 'off' });
  const picker = h('div', { class: 'fpick hidden' });
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true, class: 'task-file-in' });
  const sum = h('summary', {}, '');
  const count = () => (sum.textContent = `Files (${pinned.length + uploaded.length + queued.length})`);
  const row = (name, sub, onDel, src) =>
    h('div', { class: 'pin-row' }, kindIc(fileKindOf(name)), src ? h('button', { class: 'pin-name', type: 'button', title: `Open ${name}`, onclick: () => openFileSrc(src, name) }, name) : h('span', { class: 'pin-name' }, name), sub ? h('span', { class: 'pin-sub dim small' }, sub) : null, h('button', { class: 'x pin-del', type: 'button', title: 'Remove', 'aria-label': `Remove ${name}`, onclick: onDel }, I('close')));
  function render() {
    fill(pinList, pinned.length ? pinned.map((p) => row(p.split('/').pop(), p, () => (pinned.splice(pinned.indexOf(p), 1), render()), { dir, path: p })) : h('div', { class: 'dim small' }, 'nothing pinned'));
    const ups = uploaded.map((f) =>
      row(f.name, fmtSize(f.size), async () => {
        const r = await window.ccs.deleteTaskFile(dir, v.editId, f.name);
        if (!r?.ok) return toast(`✗ ${r?.error || 'not removed'}`, 'err');
        uploaded = uploaded.filter((x) => x !== f);
        render();
      }, { dir, path: f.path }),
    );
    const qs = queued.map((q) => row(q.file.name, q.error ? mark('error', q.error) : q.progress != null ? `${Math.round(q.progress * 100)}%` : `${fmtSize(q.file.size)} · uploaded when saved`, () => (queued.splice(queued.indexOf(q), 1), render())));
    fill(upList, ups.length || qs.length ? [ups, qs] : h('div', { class: 'dim small' }, 'no files uploaded'));
    count();
  }
  const addPin = (p) => {
    p = String(p || '').trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (p && !pinned.includes(p)) pinned.push(p);
    pathIn.value = '';
    render();
  };
  let seq = 0;
  pathIn.addEventListener('input', async () => {
    const val = pathIn.value.trim();
    const folder = val.includes('/') ? val.slice(0, val.lastIndexOf('/')) : '';
    const my = ++seq;
    const r = await window.ccs.listDir(dir, folder).catch(() => null);
    if (my !== seq || !r?.ok) return;
    fill(sugg, r.entries.slice(0, 300).map((e) => h('option', { value: e.type === 'dir' ? `${e.path}/` : e.path })));
  });
  pathIn.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    addPin(pathIn.value);
  });
  // the small picker: one folder at a time, a file click pins it
  async function browse(rel) {
    picker.classList.remove('hidden');
    fill(picker, h('div', { class: 'dim small' }, 'loading…'));
    const r = await window.ccs.listDir(dir, rel).catch((e) => ({ ok: false, error: e.message }));
    const parts = rel ? rel.split('/') : [];
    const crumbs = h('div', { class: 'fpick-crumbs' }, h('button', { type: 'button', class: 'linkish', onclick: () => browse('') }, state.proj?.name || 'project'), parts.map((p, i) => [' / ', h('button', { type: 'button', class: 'linkish', onclick: () => browse(parts.slice(0, i + 1).join('/')) }, p)]), h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'x', title: 'Close', onclick: () => picker.classList.add('hidden') }, I('close')));
    if (!r?.ok) return fill(picker, crumbs, h('div', { class: 'hint err' }, mark('error', r?.error || 'cannot list the folder')));
    const items = r.entries.filter((e) => e.type === 'dir' || e.type === 'file');
    fill(
      picker,
      crumbs,
      h(
        'div',
        { class: 'fpick-list' },
        items.length
          ? items.map((e) =>
              h('button', { type: 'button', class: `fpick-item${pinned.includes(e.path) ? ' on' : ''}`, 'data-path': e.path, onclick: () => (e.type === 'dir' ? browse(e.path) : (addPin(e.path), browse(rel))) }, fileIc(e, e.type === 'dir'), h('span', {}, e.name), e.type === 'dir' ? h('span', { class: 'dim' }, ' ›') : pinned.includes(e.path) ? h('span', { class: 'dim small' }, ' pinned') : null),
            )
          : h('div', { class: 'dim small' }, 'empty folder'),
      ),
    );
  }
  fileIn.addEventListener('change', async () => {
    const files = [...fileIn.files];
    fileIn.value = '';
    for (const file of files) {
      if (file.size > ATT_BYTES) {
        toast(`✗ ${file.name}: too large (max 25 MB)`, 'err');
        continue;
      }
      const q = { file, progress: v.editId ? 0 : null, error: null };
      queued.push(q);
      if (v.editId) send(v.editId, q);
    }
    render();
  });
  async function send(id, q) {
    const r = await uploadOne('task', dir, id, q.file, (p) => ((q.progress = p), render())).catch((e) => ({ ok: false, error: e.message }));
    if (r?.ok && r.files?.[0]) {
      queued.splice(queued.indexOf(q), 1);
      uploaded.push(r.files[0]);
    } else q.error = r?.error || 'not uploaded';
    render();
    return r;
  }
  if (v.editId)
    window.ccs.taskFiles(dir, v.editId).then((r) => {
      if (r?.ok) uploaded = r.uploaded || [];
      render();
    });
  render();
  const el = h(
    'details',
    { class: 'io-editor files-editor', open: pinned.length > 0 || !!v.editId },
    sum,
    h('div', { class: 'field pin-field', tabindex: '-1' }, h('label', {}, 'Pinned project files'), h('div', { class: 'hint' }, 'listed in the prompt of every run – the agent reads them itself'), pinList, h('div', { class: 'pin-add' }, pathIn, sugg, h('button', { class: 'btn ghost small pin-browse', type: 'button', onclick: () => (picker.classList.contains('hidden') ? browse('') : picker.classList.add('hidden')) }, 'Browse…'), h('button', { class: 'btn ghost small pin-add-btn', type: 'button', onclick: () => addPin(pathIn.value) }, 'Pin')), picker),
    h('div', { class: 'field' }, h('label', {}, 'Uploaded files'), h('div', { class: 'hint' }, v.editId ? 'kept in .domek/files/ of this automation – removing one here deletes it' : 'uploaded right after the automation is saved (max 25 MB each)'), upList, fileIn, h('button', { class: 'btn ghost small task-upload', type: 'button', onclick: () => fileIn.click() }, '+ Upload files')),
  );
  return {
    el,
    pinEl: el.querySelector('.pin-field'),
    values: () => ({ files: [...pinned, ...(pathIn.value.trim() ? [pathIn.value.trim()] : [])] }),
    // a new task: the queued files go up now that it has an id
    async afterSave(id) {
      let bad = 0;
      for (const q of [...queued]) if (!(await send(id, q))?.ok) bad++;
      if (bad) toast(`${bad} file${bad === 1 ? '' : 's'} not uploaded – edit the automation to try again`, 'warn');
    },
  };
}

// ---------- modals ----------
let modalKeys = null; // extra keys of the open modal (e.g. y/n in a confirmation)
let modalBack = null; // 063 B: what had the focus before the dialog opened – it gets it back on close
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
/** The elements Tab can reach inside root, in order (shown ones only). */
const focusables = (root) => [...root.querySelectorAll(FOCUSABLE)].filter((el) => el.getClientRects().length && !el.closest('[inert], .hidden'));
function openModal(dialog, keys = null) {
  const m = $('modal');
  const a = document.activeElement;
  if (!modalOpen()) modalBack = a && a !== document.body && !m.contains(a) ? a : null; // a dialog replacing a dialog keeps the first opener
  setDrawer(false); // a dialog opened from the phone's project drawer (+ Add folder, approve) is not hidden behind it
  // 063 B: a real dialog for screen readers – named by its title (dialogBox: #dlgTitle; others: the head's text)
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  if (!dialog.hasAttribute('tabindex')) dialog.setAttribute('tabindex', '-1');
  const title = dialog.querySelector('.dlg-title-txt');
  if (title) dialog.setAttribute('aria-labelledby', title.id);
  else if (!dialog.hasAttribute('aria-label')) {
    const head = dialog.querySelector('.dlg-head');
    const txt = head ? [...head.childNodes].filter((n) => !(n instanceof Element && n.matches('button, .back-btn'))).map((n) => n.textContent).join('').replace(/\s+/g, ' ').trim() : '';
    if (txt) dialog.setAttribute('aria-label', txt);
  }
  modalGen++; // 063 D: a dialog opened while the last one is still leaving – its clean-up must not hide this one
  m.inert = false;
  fill(m, dialog);
  m.className = '';
  modalKeys = keys;
  m.onmousedown = (e) => {
    if (e.target === m) closeModal();
  };
  // the phone keeps dialogs inside the visible area above the keyboard through viewport.js (--vvh / --vvt, 034)
  // 063 B: nothing to type in or confirm – the focus goes to the dialog itself (Tab then walks its controls)
  requestAnimationFrame(() => (dialog.querySelector('[autofocus]') || dialog.querySelector('input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select, button.primary, .choice') || dialog).focus());
}
let modalGen = 0;
function closeModal() {
  // 063 D: closed at once for the app (modalOpen() false, keys and focus back now); on screen the dialog plays its
  // exit (.leaving, inert – no clicks, no focus) and only then is emptied
  const m = $('modal');
  if (modalOpen()) {
    const gen = ++modalGen;
    m.className = 'leaving';
    m.inert = true;
    m.onmousedown = null;
    afterAnims(m, () => {
      if (gen !== modalGen) return;
      m.className = 'hidden';
      m.inert = false;
      fill(m);
    });
  } else if (modalOpen() || !m.classList.contains('leaving')) {
    modalGen++;
    m.className = 'hidden';
    m.inert = false;
    fill(m);
  }
  modalKeys = null;
  const back = modalBack;
  modalBack = null;
  // 063 B: back to the button that opened the dialog (or its new copy after a re-render: same id / row key)
  const again = back && !back.isConnected ? (back.id && $(back.id)) || (back.getAttribute('data-row') != null && document.querySelector(`[data-row="${CSS.escape(back.getAttribute('data-row'))}"]`)) : back;
  if (again && again.isConnected && again.getClientRects().length) again.focus({ preventScroll: true });
  else if (term.id && !term.ended) focusTerm();
}
const modalOpen = () => !$('modal').classList.contains('hidden') && !$('modal').classList.contains('leaving');
let dlgN = 0;
function dialogBox(title, body, foot, cls = '') {
  const id = `dlgTitle${++dlgN}`;
  return h('div', { class: `dialog ${cls}` }, h('div', { class: 'dlg-head' }, backBtn('modal'), h('span', { class: 'dlg-title-txt', id }, title), h('span', { class: 'spacer' }), h('button', { class: 'x', title: 'close (esc)', 'aria-label': 'Close', onclick: closeModal }, I('close'))), h('div', { class: 'dlg-body' }, body), foot ? h('div', { class: 'dlg-foot' }, foot) : null);
}
// 063 B: Tab and Shift+Tab stay inside an open dialog (they walked out into the page under it)
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key !== 'Tab' || !modalOpen() || e.target.closest?.('.ctx-menu')) return;
    const m = $('modal');
    const list = focusables(m);
    const a = document.activeElement;
    if (!list.length) return e.preventDefault(), m.querySelector('.dialog')?.focus();
    const i = list.indexOf(a);
    let to = null;
    if (!m.contains(a)) to = e.shiftKey ? list.at(-1) : list[0];
    else if (e.shiftKey && (i <= 0)) to = list.at(-1);
    else if (!e.shiftKey && i === list.length - 1) to = list[0];
    if (to) e.preventDefault(), to.focus();
  },
  true,
);
// 063 B: the clickable rows of kbRow() – Enter / Space click; ↑↓ (tabs: ←→), Home, End move to the next row of the
// same list (the row's parent, or its nearest [data-rows] container)
document.addEventListener(
  'keydown',
  (e) => {
    const row = e.target;
    if (!row?.hasAttribute?.('data-row') || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    if (e.key === 'Enter' || e.key === ' ') return e.preventDefault(), e.stopPropagation(), row.click();
    const tab = row.getAttribute('role') === 'tab';
    const step = { [tab ? 'ArrowRight' : 'ArrowDown']: 1, [tab ? 'ArrowLeft' : 'ArrowUp']: -1, Home: -Infinity, End: Infinity }[e.key];
    if (!step) return;
    const box = row.parentElement?.closest('[data-rows]') || row.parentElement;
    const rows = [...box.querySelectorAll('[data-row]')].filter((r) => r.getClientRects().length && (tab ? r.getAttribute('role') === 'tab' : r.getAttribute('role') !== 'tab'));
    const i = rows.indexOf(row);
    const to = rows[step === -Infinity ? 0 : step === Infinity ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, i + step))];
    e.preventDefault();
    e.stopPropagation();
    if (to && to !== row) to.focus(), to.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  },
  true,
);

// ---------- Settings (029): Hermes Agent's subagent budget of a one-shot run ----------
// Read and written only through `hermes config get/set delegation.oneshot_max_children` (src/hermes-config.js). The
// dialog opens at once; the value comes in when hermes answers (it can take a few seconds).
const hermesSub = { value: null, at: 0 };
async function loadHermesSub(force = false) {
  if (!force && hermesSub.value && Date.now() - hermesSub.at < 60_000) return hermesSub.value;
  let r;
  try {
    r = window.ccs.hermesSubagents ? await window.ccs.hermesSubagents() : { ok: false, error: 'not available here' };
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  hermesSub.value = r;
  hermesSub.at = Date.now();
  return r;
}
const subLabel = (r) => (r?.ok ? (r.unlimited ? 'no limit' : String(r.limit)) + (r.default ? ' (Hermes default)' : '') : '?');
/**
 * Settings → Sessions – after how many minutes without activity a session sleeps (its process stops; it resumes by
 * itself when opened or written to) and after how many days asleep it ends for real (summary, Recent).
 */
function sessionSettingsSec() {
  const num = (name, max, label) => h('input', { type: 'number', name, class: 'num-input', min: '0', max: String(max), step: '1', inputmode: 'numeric', disabled: true, 'aria-label': label });
  const mins = num('idleMinutes', 1440, 'Minutes without activity before a session sleeps');
  const days = num('expireDays', 365, 'Days asleep before a session ends');
  const status = h('div', { class: 'hint ss-status', role: 'status' });
  const save = h('button', { class: 'btn primary ss-save', type: 'submit', disabled: true }, 'Save');
  let loaded = null;
  const cur = () => `${mins.value.trim()}|${days.value.trim()}`;
  const valid = () => /^\d+$/.test(mins.value.trim()) && Number(mins.value) <= 1440 && /^\d+$/.test(days.value.trim()) && Number(days.value) <= 365;
  const sync = () => (save.disabled = !(valid() && cur() !== loaded));
  mins.addEventListener('input', sync);
  days.addEventListener('input', sync);
  const show = (r) => {
    if (!r?.ok && r?.error) return void (status.textContent = r.error);
    mins.value = String(r.idleMinutes);
    days.value = String(r.expireDays);
    mins.disabled = days.disabled = false;
    loaded = cur();
    sync();
  };
  const form = h(
    'form',
    {
      class: 'ss-form',
      onsubmit: async (e) => {
        e.preventDefault();
        if (save.disabled) return;
        save.disabled = true;
        const r = await window.ccs.setSessionSettings({ idleMinutes: Number(mins.value), expireDays: Number(days.value) }).catch((err) => ({ ok: false, error: err.message }));
        if (!r?.ok) return void ((status.textContent = r?.error || 'not saved'), sync());
        show({ ...r, ok: true });
        status.textContent = 'Saved – new sessions use it; a sleeping one ends after the days you set.';
      },
    },
    h('label', { class: 'hs-label', for: 'ssMins' }, 'Sleep after (minutes without activity)'),
    h('div', { class: 'hs-row' }, mins),
    h('label', { class: 'hs-label', for: 'ssDays' }, 'End a sleeping session after (days)'),
    h('div', { class: 'hs-row' }, days, save),
    h('div', { class: 'hint' }, 'A sleeping session keeps its tab and its place in the left column and resumes where it was when you open it or send it a message. 0 = never.'),
    status,
  );
  mins.id = 'ssMins';
  days.id = 'ssDays';
  window.ccs
    .sessionSettings()
    .then((r) => show({ ok: true, ...r }))
    .catch((err) => (status.textContent = err.message));
  return h('div', { class: 'settings-sec session-settings' }, h('div', { class: 'set-title' }, 'Sessions'), form, h('div', { class: 'set-sep' }));
}
/**
 * Settings → Phone & Remote → ntfy – Inbox requests as pushes on the phone (ntfy app), approvals with Approve /
 * Deny buttons that reach domek serve at the address set here (Tailscale). Saved in ~/.domek/config.json.
 */
function ntfySec() {
  const box = h('div', { class: 'settings-sec ntfy-settings' }, h('div', { class: 'set-title' }, 'Push to phone (ntfy)'));
  const inp = (name, label, extra = {}) => h('input', { type: 'text', name, class: 'ntfy-input', autocomplete: 'off', spellcheck: 'false', 'aria-label': label, ...extra });
  const enabled = h('input', { type: 'checkbox', name: 'ntfyEnabled' });
  const server = inp('ntfyServer', 'ntfy server', { placeholder: 'https://ntfy.sh' });
  const topic = inp('ntfyTopic', 'Topic');
  const token = inp('ntfyToken', 'Access token', { type: 'password', placeholder: 'optional' });
  const base = inp('ntfyBase', 'Address of this server', { placeholder: 'http://100.x.y.z:7788' });
  const status = h('div', { class: 'hint ntfy-status', role: 'status' });
  const save = h('button', { class: 'btn primary ntfy-save', type: 'submit' }, 'Save');
  const test = h('button', { class: 'btn ghost small ntfy-test', type: 'button' }, 'Send test');
  const tokenOff = h('button', { class: 'btn ghost tiny ntfy-token-off', type: 'button', hidden: true }, 'Remove');
  const suggest = h('select', { class: 'dict-lang ntfy-suggest', 'aria-label': 'Use a pairing address', hidden: true });
  let hasToken = false;
  let dropToken = false;
  const patch = () => {
    const p = { enabled: enabled.checked, server: server.value.trim(), topic: topic.value.trim(), baseUrl: base.value.trim() };
    if (token.value.trim()) p.token = token.value.trim();
    else if (dropToken) p.token = '';
    return p;
  };
  const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
  const show = (r) => {
    if (!r?.ok) return void (status.textContent = r?.error || 'not available');
    enabled.checked = !!r.enabled;
    server.value = r.server || '';
    topic.value = r.topic || '';
    base.value = r.baseUrl || '';
    token.value = '';
    hasToken = !!r.hasToken;
    dropToken = false;
    token.placeholder = hasToken ? 'saved – type to replace' : 'optional';
    tokenOff.hidden = !hasToken;
    const bits = [];
    if (r.last) bits.push(r.last.ok ? `Last push: ${when(r.last.at)}` : `Last push failed: ${r.last.error}`);
    if (r.lastPing) bits.push(`Test button pressed: ${when(r.lastPing)}`);
    status.textContent = bits.join(' · ');
  };
  tokenOff.onclick = () => {
    dropToken = true;
    tokenOff.hidden = true;
    token.placeholder = 'removed on Save';
  };
  test.onclick = async () => {
    test.disabled = true;
    status.textContent = 'Sending…';
    const r = await window.ccs.ntfyTest(patch()).catch((e) => ({ ok: false, error: e.message }));
    test.disabled = false;
    status.textContent = r?.ok ? `Sent to ${r.sentTo} – check the ntfy app on your phone.` : r?.error || 'not sent';
  };
  const form = h(
    'form',
    {
      class: 'ntfy-form',
      onsubmit: async (e) => {
        e.preventDefault();
        save.disabled = true;
        const r = await window.ccs.setNtfySettings(patch()).catch((err) => ({ ok: false, error: err.message }));
        save.disabled = false;
        if (!r?.ok) return void (status.textContent = r?.error || 'not saved');
        show(r);
        status.textContent = r.enabled ? 'Saved – new approvals and questions go to your phone.' : 'Saved – pushes are off.';
      },
    },
    h('div', { class: 'hint' }, 'Approvals and questions from the Inbox as notifications in the ntfy app (iPhone / Android). Approvals get Approve / Deny buttons; a question with up to 3 options gets a button per option.'),
    h('label', { class: 'chk-row' }, enabled, h('span', {}, 'Send Inbox requests to ntfy')),
    h('label', { class: 'hs-label' }, 'Server'),
    h('div', { class: 'hs-row' }, server),
    h('label', { class: 'hs-label' }, 'Topic'),
    h('div', { class: 'hs-row' }, topic, h('button', { class: 'btn ghost tiny', type: 'button', title: 'A new random topic', onclick: () => (topic.value = `domek-${Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'[b & 63]).join('')}`) }, 'New')),
    h('div', { class: 'hint' }, 'The topic works like a password: anyone who knows it can read these notifications. Subscribe to it in the ntfy app.'),
    h('label', { class: 'hs-label' }, 'Access token (own server with login)'),
    h('div', { class: 'hs-row' }, token, tokenOff),
    h('label', { class: 'hs-label' }, 'Address of this server for the buttons'),
    h('div', { class: 'hs-row' }, base, suggest),
    h('div', { class: 'hint' }, 'What your phone opens to reach domek serve, e.g. its Tailscale address. Empty = no buttons and no link. A button works once, for 30 minutes.'),
    h('div', { class: 'hs-row' }, save, test),
    status,
  );
  box.append(form, h('div', { class: 'set-sep' }));
  channelLockOnPhone(box);
  window.ccs
    .ntfySettings()
    .then(show)
    .catch((e) => (status.textContent = e.message));
  // the server's addresses as ready answers for "Address of this server" (127: serveAddresses – no pairing code made)
  serverAddresses()
    .then((info) => {
      const urls = (info?.urls || []).filter((u) => u.kind !== 'local').map((u) => ({ label: u.label, url: u.url.replace(/[?#].*$/, '').replace(/\/+$/, '') }));
      if (!urls.length) return;
      fill(suggest, h('option', { value: '' }, 'Use…'), ...urls.map((u) => h('option', { value: u.url }, u.label)));
      suggest.hidden = false;
      suggest.onchange = () => suggest.value && ((base.value = suggest.value), (suggest.value = ''));
    })
    .catch(() => {});
  return box;
}
/** 127 (P2-1): the server's addresses without a pairing code; an older desktop app / serve without it: pairingInfo. */
function serverAddresses() {
  if (window.ccs.serveAddresses) return window.ccs.serveAddresses();
  return window.ccs.pairingInfo ? window.ccs.pairingInfo() : Promise.resolve(null);
}
/**
 * 127 (P2-2): a notification channel (ntfy server, Telegram bot and pairing) is set on the computer that runs domek.sh –
 * a phone or another computer sees it read-only (serve answers 403 there). A disabled fieldset also covers the buttons
 * the section adds later (Pair / Unpair).
 */
function channelLockOnPhone(box) {
  if (!state.web || state.web.localRequest) return;
  const fs = h('fieldset', { class: 'remote-lock' });
  fs.disabled = true;
  fs.append(...[...box.childNodes].slice(1)); // all but the section title
  box.append(h('div', { class: 'hint remote-lock-note' }, 'Change this on the computer that runs domek.sh (the app or a browser there) – a channel set from a phone would keep working after the phone is unpaired.'), fs);
}
/**
 * Settings → Phone & Remote → Telegram – one bot of the user (token from @BotFather, kept on the server: only
 * "saved" comes back), paired with one Telegram account by a code (/start <code>); Inbox requests arrive with buttons.
 */
function telegramSec() {
  const box = h('div', { class: 'settings-sec tg-settings' }, h('div', { class: 'set-title' }, 'Telegram'));
  const inp = (name, label, extra = {}) => h('input', { type: 'text', name, class: 'ntfy-input', autocomplete: 'off', spellcheck: 'false', 'aria-label': label, ...extra });
  const token = inp('tgToken', 'Bot token', { type: 'password', placeholder: '123456789:AAH… from @BotFather' });
  const saveToken = h('button', { class: 'btn primary small tg-save-token', type: 'button' }, 'Save token');
  const tokenOff = h('button', { class: 'btn ghost tiny tg-token-off', type: 'button', hidden: true }, 'Remove');
  const botLine = h('div', { class: 'hint tg-bot' });
  const pairBox = h('div', { class: 'tg-pair' });
  const enabled = h('input', { type: 'checkbox', name: 'tgEnabled' });
  const enabledRow = h('label', { class: 'chk-row' }, enabled, h('span', {}, 'Send Inbox requests to Telegram'));
  const base = inp('tgBase', 'Address of this server', { placeholder: 'http://100.x.y.z:7788' });
  const saveBase = h('button', { class: 'btn ghost small tg-save-base', type: 'button' }, 'Save');
  const suggest = h('select', { class: 'dict-lang ntfy-suggest', 'aria-label': 'Use a pairing address', hidden: true });
  const test = h('button', { class: 'btn ghost small tg-test', type: 'button' }, 'Send test');
  const status = h('div', { class: 'hint tg-status', role: 'status' });
  const pairedOnly = h('div', { class: 'tg-paired-only' }, enabledRow, h('div', { class: 'hs-row' }, test));
  let poll = null;
  const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
  const call = (fn, ...a) => fn(...a).catch((e) => ({ ok: false, error: e.message }));
  const stopPoll = () => (clearInterval(poll), (poll = null));
  const show = (r, keepStatus = false) => {
    if (!r?.ok) return void (status.textContent = r?.error || 'not available');
    token.value = '';
    token.placeholder = r.hasToken ? 'saved – paste a new one to replace' : '123456789:AAH… from @BotFather';
    tokenOff.hidden = !r.hasToken;
    botLine.textContent = r.hasToken ? `Bot: @${r.bot}` : 'Create a bot: open @BotFather in Telegram, send /newbot, paste the token it gives you here.';
    base.value = r.baseUrl || '';
    enabled.checked = !!r.enabled;
    pairedOnly.hidden = !r.paired;
    fill(pairBox);
    if (r.paired) {
      stopPoll();
      pairBox.append(h('div', { class: 'hs-row' }, h('span', { class: 'tg-paired' }, `Paired with ${r.paired.name}`), h('button', { class: 'btn ghost tiny tg-unpair', type: 'button', onclick: async () => show(await call(window.ccs.telegramUnpair)) }, 'Unpair')));
    } else if (r.pairing) {
      pairBox.append(
        h('div', { class: 'hint' }, 'Send this to your bot in Telegram (or open the link on the phone and tap Start):'),
        h('div', { class: 'hs-row' }, h('code', { class: 'tg-code' }, `/start ${r.pairing.code}`), r.pairing.link ? h('a', { class: 'btn ghost tiny', href: r.pairing.link, target: '_blank', rel: 'noopener' }, `Open @${r.bot}`) : null),
        h('div', { class: 'hint' }, `Valid until ${new Date(r.pairing.expiresAt).toLocaleTimeString()}. Only that Telegram account will be able to answer.`),
      );
      if (!poll) poll = setInterval(async () => (box.isConnected ? show(await call(window.ccs.telegramSettings), true) : stopPoll()), 2000);
    } else if (r.hasToken) {
      stopPoll();
      pairBox.append(h('div', { class: 'hs-row' }, h('button', { class: 'btn primary small tg-pair-btn', type: 'button', onclick: async () => show(await call(window.ccs.telegramPair)) }, 'Pair'), h('span', { class: 'hint' }, 'Not paired – nothing is sent yet.')));
    } else stopPoll();
    if (keepStatus) return;
    const bits = [];
    if (r.pollError) bits.push(`Telegram: ${r.pollError}`);
    if (r.last) bits.push(r.last.ok ? `Last message: ${when(r.last.at)}` : `Last message failed: ${r.last.error}`);
    if (r.lastPing) bits.push(`Test button pressed: ${when(r.lastPing)}`);
    status.textContent = bits.join(' · ');
  };
  saveToken.onclick = async () => {
    if (!token.value.trim()) return void (status.textContent = 'paste the bot token first');
    saveToken.disabled = true;
    status.textContent = 'Checking the token…';
    const r = await call(window.ccs.setTelegramSettings, { token: token.value.trim() });
    saveToken.disabled = false;
    show(r);
    if (r?.ok) status.textContent = `Saved – bot @${r.bot}. Now press Pair.`;
  };
  tokenOff.onclick = async () => show(await call(window.ccs.setTelegramSettings, { token: '' }));
  enabled.onchange = async () => show(await call(window.ccs.setTelegramSettings, { enabled: enabled.checked }));
  saveBase.onclick = async () => {
    const r = await call(window.ccs.setTelegramSettings, { baseUrl: base.value.trim() });
    show(r);
    if (r?.ok) status.textContent = 'Saved.';
  };
  test.onclick = async () => {
    test.disabled = true;
    status.textContent = 'Sending…';
    const r = await call(window.ccs.telegramTest);
    test.disabled = false;
    status.textContent = r?.ok ? `Sent to ${r.sentTo} – check Telegram.` : r?.error || 'not sent';
  };
  box.append(
    h('div', { class: 'hint' }, 'Approvals and questions from the Inbox as messages from your own Telegram bot, with Approve / Deny and option buttons. Reply to a message to answer a question. Needs domek serve running (the app starts it).'),
    h('label', { class: 'hs-label' }, 'Bot token'),
    h('div', { class: 'hs-row' }, token, saveToken, tokenOff),
    botLine,
    pairBox,
    pairedOnly,
    h('label', { class: 'hs-label' }, 'Address of this server for “Open in domek.sh”'),
    h('div', { class: 'hs-row' }, base, suggest, saveBase),
    h('div', { class: 'hint' }, 'Optional: what your phone opens to reach domek serve, e.g. its Tailscale address.'),
    status,
    h('div', { class: 'set-sep' }),
  );
  channelLockOnPhone(box);
  call(window.ccs.telegramSettings).then((r) => show(r));
  serverAddresses()
    .then((info) => {
      const urls = (info?.urls || []).filter((u) => u.kind !== 'local').map((u) => ({ label: u.label, url: u.url.replace(/[?#].*$/, '').replace(/\/+$/, '') }));
      if (!urls.length) return;
      fill(suggest, h('option', { value: '' }, 'Use…'), ...urls.map((u) => h('option', { value: u.url }, u.label)));
      suggest.hidden = false;
      suggest.onchange = () => suggest.value && ((base.value = suggest.value), (suggest.value = ''));
    })
    .catch(() => {});
  return box;
}
function phonePairingSec() {
  const box = h('div', { class: 'settings-sec phone-settings' }, h('div', { class: 'set-title' }, 'Phone & Remote Access'));
  box.append(phonePairBody(), phoneAwakeNote());
  return box;
}
/**
 * 039 e3: the phone reaches the sessions through the computer that runs domek.sh – asleep, it does not answer. A quiet
 * note with where to change it; nothing is changed on the computer from here.
 */
function phoneAwakeNote() {
  const mac = finderMac(); // the platform of the computer that runs domek.sh (state.web.platform), not of this phone
  return h(
    'div',
    { class: 'phone-awake', role: 'note' },
    h('b', {}, 'Keep the computer awake. '),
    'While the computer that runs domek.sh sleeps, the phone cannot connect to it – no sessions, no Inbox until it wakes.',
    mac
      ? h(
          'ul',
          {},
          h('li', {}, 'In System Settings under Battery (Energy on a desktop Mac), turn on the option that prevents automatic sleeping on power adapter.'),
          h('li', {}, 'Or only for a while: run ', h('code', {}, 'caffeinate -is'), ' in a terminal (until you stop it with Ctrl-C).'),
          h('li', {}, 'A closed MacBook lid still puts it to sleep (unless an external display is connected).'),
        )
      : h('div', {}, 'Turn off automatic sleep in the system’s power settings while you use the phone.'),
  );
}
/**
 * the QR code that opens domek.sh on a phone, signed in – Settings → Phone and the "Connect phone" dialog.
 * The link carries the install marker (install=1): the phone shows how to add the app to its Home Screen.
 */
function phonePairBody() {
  const body = h('div', { class: 'phone-body' }, skel(3));
  if (!window.ccs.pairingInfo) {
    fill(body, h('div', { class: 'hint' }, 'Run domek serve on your computer to connect your phone over Tailscale or local Wi-Fi.'));
    return body;
  }
  // 127 (P2-1): pairing codes are made on the computer only – a QR from here would open just the token prompt
  if (state.web && !state.web.localRequest) {
    fill(body, h('div', { class: 'hint' }, 'This device is already connected. To connect another phone, open Connect phone on the computer that runs domek.sh (the app or a browser there) and scan its QR code.'));
    return body;
  }
  const load = () =>
    window.ccs
      .pairingInfo()
      .then((info) => {
        if (!body.isConnected) return;
        if (!info?.ok) return void fill(body, h('div', { class: 'hint err' }, info?.error || 'Remote pairing info unavailable'));
        // localhost is no address for a phone – without a reachable one, the step that makes one instead of a dead QR
        const urls = pairUrls(info).filter((u) => u.kind !== 'local');
        if (!urls.length) return void fill(body, phoneAccessStep(info, load));
        showQr(info, urls);
      })
      .catch((e) => body.isConnected && fill(body, h('div', { class: 'hint err' }, e.message)));
  const showQr = (info, urls) => {
      let selIdx = 0;
      const qrWrap = h('div', { class: 'qr-wrap' });
      const urlOut = h('code', { class: 'qr-url' });
      const tsHint = h('div', { class: 'hint pair-ts-hint' });
      const copyBtn = h('button', { type: 'button', class: 'btn primary small', onclick: async () => {
        const u = urls[selIdx]?.url || '';
        const ok = window.ccs.copyText ? await window.ccs.copyText(u) : await navigator.clipboard?.writeText(u).then(() => true).catch(() => false);
        toast(ok ? 'Pairing link copied' : 'Copy failed', ok ? 'ok' : 'err');
      } }, I('copy', 14), 'Copy link');
      const renderQr = () => {
        const cur = urls[selIdx] || urls[0];
        urlOut.textContent = cur.url;
        fill(qrWrap, window.zbQr ? window.zbQr.svg(cur.url, 184) : h('div', { class: 'dim small' }, 'QR unavailable'));
        // plain http to an IP: no install button on Android, no dictation – the HTTPS address of Tailscale has both
        tsHint.textContent = /^https:/.test(cur.url) ? '' : 'Over plain http the phone can still add domek.sh to its Home Screen (iPhone: Safari), but Android shows no Install button and dictation needs HTTPS – see Tailscale below.';
        tsHint.hidden = !tsHint.textContent;
      };
      const pick = h(
        'select',
        {
          class: 'dict-lang',
          'aria-label': 'Connection address',
          onchange: (e) => {
            selIdx = Number(e.target.value) || 0;
            renderQr();
          },
        },
        urls.map((u, i) => h('option', { value: String(i) }, u.label)),
      );
      renderQr();
      fill(
        body,
        h('div', { class: 'hint' }, 'Scan this QR code with your phone camera. domek.sh opens signed in and shows how to add it to your Home Screen.'),
        h('div', { class: 'qr-card' }, qrWrap, h('div', { class: 'qr-side' }, h('label', { class: 'hs-label' }, 'Address'), pick, urlOut, h('div', { class: 'hs-row' }, copyBtn))),
        tsHint,
        // no HTTPS address yet (the server listens on the network) – the same one-click step, folded
        urls.some((u) => /^https:/.test(u.url)) ? null : h('details', { class: 'dict-where' }, h('summary', { class: 'dim small' }, 'Best for iPhone dictation & PWA: HTTPS via Tailscale'), phoneAccessStep(info, load)),
      );
  };
  load();
  return body;
}
/**
 * the server listens on this computer only (127.0.0.1) – the phone reaches it through `tailscale serve`. One step
 * for each state: no Tailscale → install it; not signed in → open it; running → "Turn on phone access" runs
 * `tailscale serve --bg <port>` (a free HTTPS port – never over another share), then the QR reloads (reload()).
 */
function phoneAccessStep(info, reload) {
  const ts = info?.tailscale || {};
  const box = h('div', { class: 'phone-step' });
  const status = h('div', { class: 'hint phone-step-status', role: 'status' });
  const again = h('button', { type: 'button', class: 'btn ghost small phone-step-again', onclick: () => ((again.disabled = true), (status.textContent = 'Checking…'), reload()) }, 'Check again');
  const why = h('div', { class: 'hint' }, 'domek.sh listens only on this computer. Tailscale gives your phone a private HTTPS address to it – nothing is opened to the internet.');
  const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener' }, text);
  if (!ts.installed) {
    box.append(
      h('div', { class: 'set-title' }, 'Connect through Tailscale'),
      why,
      h('ol', { class: 'phone-steps' }, h('li', {}, 'Install Tailscale on this computer and on your phone: ', link('https://tailscale.com/download', 'tailscale.com/download')), h('li', {}, 'Sign in with the same account on both.'), h('li', {}, 'Come back here and press Check again.')),
      h('div', { class: 'hs-row' }, again),
      status,
    );
    return box;
  }
  if (!ts.running) {
    fill(
      box,
      h('div', { class: 'set-title' }, 'Tailscale is not connected'),
      h('div', { class: 'hint' }, `Open the Tailscale app on this computer and sign in${ts.state && ts.state !== 'NoState' ? ` (now: ${ts.state})` : ''}, then press Check again.`),
      ts.error ? h('div', { class: 'hint dim' }, ts.error) : null,
      h('div', { class: 'hs-row' }, again),
      status,
    );
    return box;
  }
  const cmd = h('pre', { class: 'dict-cmd' }, info.tailscaleCmd || '');
  cmd.hidden = !info.tailscaleCmd;
  const on = h('button', { type: 'button', class: 'btn primary small phone-step-on', disabled: !info.tailscaleCmd || !window.ccs.enableTailscaleServe }, 'Turn on phone access');
  on.onclick = async () => {
    on.disabled = true;
    status.textContent = 'Turning on…';
    const r = await window.ccs.enableTailscaleServe().catch((e) => ({ ok: false, error: e.message }));
    if (!box.isConnected) return;
    if (r?.ok) {
      toast('Phone access is on', 'ok');
      return void reload();
    }
    on.disabled = false;
    fill(status, humanError(r?.error || 'Could not turn it on'), r?.enableUrl ? h('div', { class: 'hs-row' }, link(r.enableUrl, 'Open the Tailscale admin page')) : null, h('div', { class: 'dim small' }, 'Or run the command from Details in Terminal, then press Check again.'));
  };
  box.append(
    h('div', { class: 'set-title' }, 'One step left: let your phone reach domek.sh'),
    why,
    h('div', { class: 'hint' }, info.tailscaleCmd ? 'Only your own devices signed in to Tailscale can open it.' : 'Tailscale has no free HTTPS port on this computer – free one, then press Check again.'),
    info.tailscaleCmd ? h('details', { class: 'ag-details' }, h('summary', { class: 'dim small' }, 'Details'), h('div', { class: 'dim small' }, `Address in your tailnet${ts.dnsName ? `: ${ts.dnsName}` : ''}. It runs:`), cmd) : null,
    h('div', { class: 'hs-row' }, on, again),
    status,
  );
  return box;
}
/**
 * the addresses for the QR, each with the install marker. The page opened over HTTPS on a real host (e.g. the
 * address of `tailscale serve`) comes first; then the HTTPS address of `tailscale serve` found by pairingInfo (115),
 * http://IP:port (only when the server listens on the network), localhost.
 */
function pairUrls(info) {
  // a single-use pairing code (10 min) – the long-lived token never goes into a QR / URL
  const q = info?.pairCode ? `?pair=${encodeURIComponent(info.pairCode)}` : '';
  const list = (info?.urls || []).map((u) => ({ ...u }));
  const host = location.hostname;
  if (location.protocol === 'https:' && !/^(localhost|127\.|\[?::1\]?$)/.test(host)) {
    const here = new URL('./', location.href);
    const url = `${here.origin}${here.pathname}${q}`;
    if (!list.some((u) => u.url === url)) list.unshift({ label: `This address (HTTPS, ${host})`, url, kind: 'https' });
  }
  const order = { https: 0, tailscale: 1, lan: 2, local: 3 };
  list.sort((a, b) => (order[a.kind] ?? 2) - (order[b.kind] ?? 2));
  const link = window.zbQr?.pairLink || ((u) => u);
  return list.map((u) => ({ ...u, url: link(u.url) }));
}
/** the "Connect phone" button of the left column (a computer only) → the QR code in a dialog. */
function connectPhoneDlg() {
  openModal(dialogBox('Connect phone', phonePairBody(), h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Close'), 'small phone-dlg'));
}
// the device the page runs on – the Home Screen guide and the "Connect phone" button follow it
const pwaStandalone = () => navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
const thisDevice = () => (window.zbQr?.detectDevice ? window.zbQr.detectDevice({ ua: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints || 0, standalone: pwaStandalone() }) : { os: 'desktop', browser: 'other', standalone: false });
// Android Chrome (HTTPS only) offers its install dialog once – kept for the guide's Install button
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  document.querySelectorAll('.pwa-install-slot').forEach((s) => fill(s, installBtn()));
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  if (document.querySelector('.pwa-guide')) closeModal();
  toast('domek.sh is on your Home Screen', 'ok');
});
function installBtn() {
  if (!installPrompt) return null;
  return h('button', { type: 'button', class: 'btn primary pwa-install-btn', onclick: async () => {
    const p = installPrompt;
    installPrompt = null;
    try {
      await p.prompt();
      const r = await p.userChoice;
      if (r?.outcome === 'accepted') closeModal();
    } catch {}
  } }, I('download', 15), 'Install domek.sh');
}
/**
 * the phone opened the QR link (?install=1, not the Home Screen app, not the desktop app) – how to add domek.sh
 * to the Home Screen on this system. The marker leaves the address bar at once (a reload does not show it again).
 */
function maybeInstallGuide() {
  if (!window.zbQr?.wantsInstall(location.search)) return;
  try {
    history.replaceState(history.state, '', location.pathname + window.zbQr.dropInstall(location.search) + location.hash);
  } catch {}
  if (!state.web || state.screenshot) return;
  const dev = thisDevice();
  if (dev.standalone) return;
  installGuideDlg(dev);
}
function installGuideDlg(dev = thisDevice()) {
  const step = (n, ...txt) => h('li', { class: 'pwa-step' }, h('span', { class: 'pwa-n' }, String(n)), h('span', {}, ...txt));
  const b = (t) => h('b', {}, t);
  const ic = (name) => h('span', { class: 'pwa-ic' }, I(name, 15));
  let intro = 'Add domek.sh to your Home Screen – it opens full screen, like an app.';
  let steps = [];
  let extra = null;
  if (dev.os === 'ios' && dev.browser === 'safari') {
    steps = [step(1, 'Tap ', ic('share'), b('Share'), ' in Safari’s toolbar (on iPhone at the bottom, on iPad at the top).'), step(2, 'Scroll down and tap ', ic('plus-square'), b('Add to Home Screen'), '.'), step(3, 'Tap ', b('Add'), ', then open domek.sh from your Home Screen.')];
    extra = iosSignInNote();
  } else if (dev.os === 'ios') {
    const name = { chrome: 'Chrome', firefox: 'Firefox', edge: 'Edge', opera: 'Opera' }[dev.browser] || 'this browser';
    intro = `On iPhone and iPad, domek.sh goes to the Home Screen from Safari (or from ${name}’s Share menu on iOS 16.4 and newer).`;
    steps = [
      step(1, dev.browser === 'chrome' ? ['Tap ', ic('share'), b('Share'), ' (next to the address bar). If you see ', b('Add to Home Screen'), ', tap it and you are done.'] : ['Look for ', ic('share'), b('Share'), ' → ', b('Add to Home Screen'), ' in this browser’s menu. Nothing like that? Go on with step 2.']),
      step(2, 'Otherwise copy this page’s address, open ', b('Safari'), ', paste it and open it.'),
      step(3, 'In Safari tap ', ic('share'), b('Share'), ' → ', ic('plus-square'), b('Add to Home Screen'), ' → ', b('Add'), '.'),
    ];
    extra = h('div', {}, h('div', { class: 'hs-row' }, h('button', { type: 'button', class: 'btn ghost small', onclick: () => copyPlain(location.href, 'Address copied') }, I('copy', 14), 'Copy address')), iosSignInNote());
  } else if (dev.os === 'android' && dev.browser === 'chrome') {
    steps = [
      step(1, 'Tap ', b('Install domek.sh'), ' below – or open Chrome’s menu ', b('⋮'), '.'),
      step(2, 'Choose ', b('Install app'), ' (or ', b('Add to Home screen'), ' → ', b('Install'), ').'),
      step(3, 'Open domek.sh from your Home Screen or app drawer.'),
    ];
    extra = h('div', {}, h('div', { class: 'pwa-install-slot' }, installBtn()), window.isSecureContext ? null : h('div', { class: 'hint dim' }, 'This address is plain http, so Chrome only adds a shortcut. For a real app (and dictation) use the HTTPS address of Tailscale – Settings → Phone on your computer.'));
  } else if (dev.os === 'android') {
    const name = { samsung: 'Samsung Internet', firefox: 'Firefox', edge: 'Edge', opera: 'Opera' }[dev.browser] || 'your browser';
    steps = [step(1, `Open the menu of ${name} (☰ or ⋮).`), step(2, 'Choose ', b('Add page to'), ' → ', b('Home screen'), ' (or ', b('Install'), ' / ', b('Add to Home screen'), ').'), step(3, 'Works best in Chrome: there it installs as a real app.')];
    extra = h('div', { class: 'pwa-install-slot' }, installBtn());
  } else {
    intro = 'domek.sh can live on your Home Screen like an app.';
    steps = [step(1, 'Open this page in your phone’s main browser – Safari on iPhone and iPad, Chrome on Android.'), step(2, 'Use its menu: ', b('Share → Add to Home Screen'), ' (iPhone) or ', b('⋮ → Install app'), ' (Android).')];
    extra = h('div', { class: 'pwa-install-slot' }, installBtn());
  }
  const body = h('div', { class: 'pwa-guide' }, h('p', { class: 'pwa-intro' }, intro), h('ol', { class: 'pwa-steps' }, steps), extra);
  openModal(dialogBox('Add to Home Screen', body, h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Not now'), 'small pwa-guide-dlg'));
}
/**
 * the Home Screen app of iOS keeps its own cookies – the first start asks for the token once (013). The guide
 * offers the token to copy now, so it is one paste there.
 */
function iosSignInNote() {
  const box = h('div', { class: 'pwa-signin' });
  if (!window.ccs.pairingInfo) return box;
  window.ccs
    .pairingInfo()
    .then((info) => {
      // a phone gets a single-use sign-in code (valid 10 min), the token itself only this machine
      const code = info?.token || info?.pairCode;
      if (!box.isConnected) return;
      // 127 (P2-1): a phone makes no pairing codes – the token, or a new code from Connect phone on the computer
      if (!code)
        return void (info?.hasToken && fill(box, h('div', { class: 'hint' }, 'The Home Screen app may ask for the token once (iPhone keeps its sign-in apart from Safari). Paste the token there (domek serve --show-token on the computer), or scan the Connect phone QR on the computer again from the Home Screen app.')));
      const what = info.token ? 'token' : 'sign-in code (single use, valid 10 minutes)';
      fill(
        box,
        h('div', { class: 'hint' }, `The Home Screen app may ask for the token once (iPhone keeps its sign-in apart from Safari). Copy this ${what} now and paste it there:`),
        h('div', { class: 'hs-row' }, h('button', { type: 'button', class: 'btn ghost small', onclick: () => copyPlain(code, 'Copied – paste it in the Home Screen app if it asks') }, I('copy', 14), info.token ? 'Copy token' : 'Copy sign-in code')),
      );
    })
    .catch(() => {});
  return box;
}
async function copyPlain(text, done) {
  const ok = window.ccs.copyText ? await window.ccs.copyText(text) : await navigator.clipboard?.writeText(text).then(() => true).catch(() => false);
  toast(ok ? done : 'Copy failed', ok ? 'ok' : 'err');
}

/**
 * Settings → Notifications → "Push on this device" (domek serve only): Web Push to this phone / browser even
 * with no Zeno page open. Subscribing asks for the permission – only from the switch, never on load.
 */
function pushSettings() {
  const wp = window.ccs.webPush;
  let st = null;
  const chk = h('input', { type: 'checkbox', class: 'push-toggle', disabled: true });
  const testBtn = h('button', { type: 'button', class: 'btn ghost tiny push-test', disabled: true }, 'Send test');
  const note = h('div', { class: 'hint push-note' }, 'Checking…');
  const BLOCKERS = {
    'needs-https': 'Needs an https address (e.g. tailscale serve) – browsers allow push only there.',
    'ios-home-screen': 'On iPhone / iPad: Share → Add to Home Screen, open domek.sh from there and turn this on (iOS 16.4+).',
    unsupported: 'This browser has no Web Push.',
  };
  const paint = () => {
    const on = !!st?.on;
    chk.checked = on;
    chk.disabled = !st || !!st.blocker;
    testBtn.disabled = !on;
    note.className = `hint push-note${st?.blocker || st?.permission === 'denied' ? ' warn' : ''}`;
    note.textContent = !st
      ? 'Checking…'
      : st.blocker
        ? BLOCKERS[st.blocker] || BLOCKERS.unsupported
        : st.permission === 'denied'
          ? 'Notifications are blocked for this site – allow them in the browser / system settings.'
          : on
            ? `On – ${st.devices === 1 ? '1 device gets' : `${st.devices} devices get`} pushes. Not sent while domek.sh is open and focused on that device.`
            : 'Approvals, questions and input requests reach this device even when domek.sh is closed. Tap opens that session.';
  };
  const refresh = async () => {
    try {
      st = await wp.status();
    } catch (e) {
      st = { blocker: null, on: false, devices: 0, error: e.message };
    }
    paint();
  };
  chk.onchange = async () => {
    const want = chk.checked;
    chk.disabled = true;
    try {
      // enable() asks for the permission first thing – still inside this click (iOS needs the gesture)
      const r = want ? await wp.enable(st?.publicKey) : await wp.disable();
      if (want && !r?.ok) toast(r?.error || 'Push could not be turned on', 'warn');
      else if (want) toast('Push is on for this device', 'ok');
    } catch (e) {
      toast(`Push: ${e.message || e}`, 'warn');
    }
    await refresh();
  };
  testBtn.onclick = async () => {
    testBtn.disabled = true;
    try {
      const r = await wp.test();
      toast(r?.ok ? 'Test sent – it should arrive in a few seconds' : r?.error || 'Test failed', r?.ok ? 'ok' : 'warn');
    } catch (e) {
      toast(`Push: ${e.message || e}`, 'warn');
    }
    testBtn.disabled = !st?.on;
  };
  refresh();
  return h('div', { class: 'push-settings' }, h('label', { class: 'chk-row' }, chk, h('span', {}, 'Push on this device (phone / installed app) – also when domek.sh is closed'), testBtn), note);
}

async function settingsDlg(initialTab = 'general') {
  const input = h('input', { type: 'number', name: 'hermesSubagents', class: 'num-input hs-input', min: '0', max: '50', step: '1', inputmode: 'numeric', disabled: true, 'aria-label': 'Subagents per one-shot run' });
  const tag = h('span', { class: 'dim small hs-default' });
  const status = h('div', { class: 'hint hs-status' });
  const save = h('button', { class: 'btn primary hs-save', type: 'submit', disabled: true, title: 'Change the number first' }, 'Save');
  let loaded = null;
  const valid = () => /^\d+$/.test(input.value.trim()) && Number(input.value) <= 50;
  const syncSave = () => {
    const can = valid() && input.value.trim() !== loaded;
    save.disabled = !can;
    save.title = can ? 'Save to the Hermes config' : valid() ? 'Change the number first' : 'A whole number from 0 to 50';
  };
  input.addEventListener('input', syncSave);
  const hsState = (ic, title, text, cls = '') => h('div', { class: `hs-state ${cls}` }, I(ic, 16), h('div', {}, h('b', {}, title), text));
  const hermesBox = h('div', { class: 'hs-box' }, hsState('loader', 'Reading the Hermes config…', 'Asking hermes for its current limit – this can take a few seconds.', 'loading'));
  const form = h(
    'form',
    { class: 'hs-form', onsubmit: (e) => (e.preventDefault(), doSave()) },
    h('label', { class: 'hs-label', for: 'hsInput' }, 'Subagents per one-shot run (automations and chats)'),
    h('div', { class: 'hs-row' }, input, save, tag),
    h('div', { class: 'hint' }, '0–50 · 0 = no limit. Global for Hermes. Every subagent is a separate agent run – the cost grows with their number.'),
    status,
  );
  input.id = 'hsInput';

  const themeSeg = h(
    'div',
    { class: 'seg theme-seg', role: 'radiogroup', 'aria-label': 'Theme' },
    [
      ['auto', 'monitor', 'Auto'],
      ['dark', 'moon', 'Dark'],
      ['light', 'sun', 'Light'],
    ].map(([m, ic, lbl]) =>
      h('button', { type: 'button', role: 'radio', 'data-theme-opt': m, 'aria-checked': window.zbTheme?.get() === m ? 'true' : 'false', class: window.zbTheme?.get() === m ? 'on' : '', onclick: (e) => {
        window.zbTheme?.set(m);
        for (const b of themeSeg.children) {
          const on = b.dataset.themeOpt === m;
          b.classList.toggle('on', on);
          b.setAttribute('aria-checked', on ? 'true' : 'false');
        }
        applyAllTermAppearance();
        e.currentTarget.focus();
      } }, I(ic, 14), lbl),
    ),
  );

  // UI density + terminal font size + light terminal toggle
  const curDensity = ux.getPref?.('density') || 'normal';
  const densitySeg = h(
    'div',
    { class: 'seg', role: 'radiogroup', 'aria-label': 'Density' },
    [
      ['normal', 'Comfortable'],
      ['compact', 'Compact'],
    ].map(([d, lbl]) =>
      h('button', { type: 'button', role: 'radio', 'aria-checked': curDensity === d ? 'true' : 'false', class: curDensity === d ? 'on' : '', onclick: () => {
        ux.setPref?.('density', d);
        applyUxPrefs();
        for (const b of densitySeg.children) b.classList.toggle('on', b.textContent === lbl);
      } }, lbl),
    ),
  );
  const fsLbl = h('span', { class: 'dim small mono' }, `${ux.getPref?.('termFontSize') || 12.5}px`);
  const bumpFs = (delta) => {
    const next = Math.max(10, Math.min(20, Math.round(((ux.getPref?.('termFontSize') || 12.5) + delta) * 2) / 2));
    ux.setPref?.('termFontSize', next);
    fsLbl.textContent = `${next}px`;
    applyAllTermAppearance();
  };
  const lightTermChk = h('input', {
    type: 'checkbox',
    checked: !!ux.getPref?.('termLight'),
    onchange: (e) => {
      ux.setPref?.('termLight', e.target.checked);
      applyAllTermAppearance();
    },
  });

  // Notifications & sound settings
  // in a browser the switch is on only with the site's permission – asked here, after this click, never on load
  const notifChk = h('input', {
    type: 'checkbox',
    class: 'notify-toggle',
    checked: !!ux.notifyOn?.(!!state.web),
    onchange: async (e) => {
      const on = e.target.checked;
      if (on && state.web) {
        const perm = typeof Notification === 'undefined' ? 'unsupported' : await ux.requestNotifyPermission?.();
        if (perm !== 'granted') {
          e.target.checked = false;
          ux.setPref?.('notify', false);
          toast(perm === 'unsupported' ? 'This browser cannot show notifications' : 'Browser notifications not allowed – change it in the site settings', 'warn');
          return;
        }
      }
      ux.setPref?.('notify', on);
      if (on) toast('You will get a notification when an agent waits for you', 'ok');
    },
  });
  const soundChk = h('input', {
    type: 'checkbox',
    checked: !!ux.getPref?.('sound'),
    onchange: (e) => {
      ux.setPref?.('sound', e.target.checked);
      if (e.target.checked) ux.playChime?.('inbox');
    },
  });
  const permNote = state.web && typeof Notification !== 'undefined' && Notification.permission === 'denied' ? h('div', { class: 'hint warn' }, 'Browser notifications are blocked in site settings.') : null;
  const notifSec = h(
    'div',
    { class: 'settings-sec notif-settings' },
    h('div', { class: 'set-title' }, 'Notifications'),
    h('label', { class: 'chk-row' }, notifChk, h('span', {}, 'System notification when an agent waits for you (approval, question, input) – not while you are looking at it')),
    h('label', { class: 'chk-row' }, soundChk, h('span', {}, 'Subtle sound chime when an agent waits for you'), h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => ux.playChime?.('inbox') }, 'Test')),
    permNote,
    state.web && window.ccs.webPush ? pushSettings() : null,
    h('div', { class: 'set-sep' }),
  );

  const layoutSeg = h(
    'div',
    { class: 'seg sessions-layout-seg', role: 'radiogroup', 'aria-label': 'Sessions layout' },
    [
      [true, 'By project'],
      [false, 'Classic'],
    ].map(([on, lbl]) =>
      h('button', { type: 'button', role: 'radio', 'data-layout': on ? 'project' : 'classic', 'aria-checked': isByProject() === on ? 'true' : 'false', class: isByProject() === on ? 'on' : '', onclick: (e) => {
        setSessionsLayout(on);
        for (const b of layoutSeg.children) {
          const sel = b.dataset.layout === (on ? 'project' : 'classic');
          b.classList.toggle('on', sel);
          b.setAttribute('aria-checked', sel ? 'true' : 'false');
        }
        e.currentTarget.focus();
      } }, lbl),
    ),
  );
  const look = h(
    'div',
    { class: 'settings-sec appearance-settings' },
    h('div', { class: 'set-title' }, 'Appearance'),
    h('div', { class: 'hs-row' }, h('span', { class: 'hs-label' }, 'Theme'), themeSeg),
    h('div', { class: 'hs-row' }, h('span', { class: 'hs-label' }, 'Density'), densitySeg),
    h('div', { class: 'hs-row hs-row-wrap' }, h('span', { class: 'hs-label' }, 'Sessions layout'), layoutSeg),
    h('div', { class: 'hint' }, 'By project: live sessions under their project, the ones that need you on top. Classic: one flat list.'),
    h(
      'div',
      { class: 'hs-row' },
      h('span', { class: 'hs-label' }, 'Terminal font'),
      h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => bumpFs(-1) }, 'A−'),
      fsLbl,
      h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => bumpFs(1) }, 'A+'),
      h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => ((ux.setPref?.('termFontSize', 12.5), (fsLbl.textContent = '12.5px'), applyAllTermAppearance())) }, 'Reset'),
    ),
    h('label', { class: 'chk-row' }, lightTermChk, h('span', {}, 'Use light terminal theme in Light mode')),
    coarse() ? null : h('div', { class: 'hs-row' }, h('button', { class: 'btn ghost small kb-open', type: 'button', onclick: () => shortcutsDlg() }, I('keyboard', 14), 'Keyboard shortcuts', h('kbd', {}, '?'))),
    h('div', { class: 'set-sep' }),
  );

  const agentsSec = h(
    'div',
    { class: 'settings-sec agents-settings' },
    h('div', { class: 'set-title' }, 'Agents'),
    agentsList(h('div', { class: 'ag-list' })),
    window.ccs.contextStatus ? h('div', { class: 'hs-row' }, h('button', { class: 'btn ghost small cx-global-btn', type: 'button', title: 'Global instructions, skills and MCP servers of each agent', onclick: () => (closeModal(), openContext(null)) }, I('robot', 14), 'Global context…')) : null,
    h('div', { class: 'set-sep' }),
    h('div', { class: 'settings-sec hermes-settings' }, h('div', { class: 'set-title' }, h('span', { class: 'agent-ic agent-hermes' }, 'H'), 'Hermes Agent'), hermesBox),
  );

  // 184: tokens and cost – the phone has no line under the left column, so the sheet opens from here too
  const usageSec =
    window.zbUsage && window.ccs.usage
      ? h(
          'div',
          { class: 'settings-sec usage-settings' },
          h('div', { class: 'set-title' }, 'Usage'),
          h('div', { class: 'hs-row' }, h('button', { class: 'btn ghost small usage-open', type: 'button', onclick: () => window.zbUsage.open() }, I('usage', 14), 'Tokens and cost…')),
          h('div', { class: 'hint' }, 'Today, 7 and 30 days – by project and by agent. Plan usage is shown as its API equivalent.'),
          h('div', { class: 'set-sep' }),
        )
      : null;
  const panes = {
    general: h('div', { class: 'set-pane' }, look, usageSec, updatesSec(), notifSec),
    agents: h('div', { class: 'set-pane' }, agentsSec),
    sessions: h('div', { class: 'set-pane' }, statusSettings(), window.ccs.sessionSettings ? sessionSettingsSec() : null),
    voice: window.zbDictation ? h('div', { class: 'set-pane' }, window.zbDictation.settingsSection(null, { inDialog: true })) : null,
    phone: h('div', { class: 'set-pane' }, phonePairingSec(), window.ccs.ntfySettings ? ntfySec() : null, window.ccs.telegramSettings ? telegramSec() : null),
    diagnostics: window.zbDiag ? h('div', { class: 'set-pane' }, window.zbDiag.section()) : null,
  };
  const navItems = [
    ['general', 'settings', 'General'],
    ['agents', 'robot', 'Agents'],
    ['sessions', 'terminal', 'Sessions'],
    ...(panes.voice ? [['voice', 'mic', 'Voice']] : []),
    ['phone', 'external', 'Phone & Remote'],
    ...(panes.diagnostics ? [['diagnostics', 'info', 'Diagnostics']] : []),
  ];
  let curTabId = panes[initialTab] ? initialTab : 'general';
  const nav = h('div', { class: 'set-nav', role: 'tablist', 'aria-label': 'Settings categories' });
  const stage = h('div', { class: 'set-stage' });
  const pickTab = (id) => {
    curTabId = id;
    for (const b of nav.children) {
      const on = b.dataset.stab === id;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    fill(stage, panes[id]);
  };
  for (const [id, ic, lbl] of navItems) {
    nav.append(h('button', { type: 'button', role: 'tab', class: 'set-nav-btn', 'data-stab': id, onclick: () => pickTab(id) }, I(ic, 15), h('span', {}, lbl)));
  }
  pickTab(curTabId);
  const body = h('div', { class: 'settings-shell' }, nav, stage);
  openModal(dialogBox('Settings', body, h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Close'), 'settings-dlg settings-tabbed'));

  const show = (r) => {
    if (!r.ok) {
      const missing = r.missing || /not found/i.test(r.error || '');
      fill(hermesBox, missing ? hsState('info', 'Hermes Agent is not installed', 'Install it above to configure Hermes subagent limits.', 'hs-missing') : hsState('error', 'Could not read the Hermes config', r.error || '', 'err'));
      return;
    }
    fill(hermesBox, form);
    input.disabled = false;
    input.value = String(r.limit);
    loaded = input.value;
    syncSave();
    tag.textContent = r.default ? 'Hermes default' : r.unlimited ? 'no limit' : '';
    status.textContent = '';
    status.className = 'hint hs-status';
  };
  const doSave = async () => {
    if (save.disabled) return;
    save.disabled = true;
    status.className = 'hint hs-status';
    status.textContent = 'Saving…';
    let r;
    try {
      r = await window.ccs.setHermesSubagents(input.value.trim());
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (!r?.ok) {
      syncSave();
      status.className = 'hint err hs-status';
      fill(status, mark('error', r?.error || 'could not save'));
      return;
    }
    hermesSub.value = { ok: true, limit: r.limit, default: false, unlimited: r.unlimited };
    hermesSub.at = Date.now();
    loaded = input.value.trim();
    syncSave();
    tag.textContent = r.unlimited ? 'no limit' : '';
    status.className = 'hint ok hs-status';
    fill(status, mark('check', `saved – ${r.unlimited ? 'no limit' : `${r.limit} subagent${r.limit === 1 ? '' : 's'} per run`}`));
  };
  const r = await loadHermesSub(true);
  if (hermesBox.isConnected || panes.agents) show(r);
}
$('settingsBtn').addEventListener('click', () => settingsDlg());
$('phoneBtn')?.addEventListener('click', () => (setDrawer(false), connectPhoneDlg()));
// Feedback (above Settings): a small menu – Report a bug (the report window) / Request a feature (title + idea)
$('feedbackBtn')?.addEventListener('click', (e) =>
  ctxMenu(
    e,
    [
      [h('span', { class: 'mi mi-ic' }, I('bug', 16), h('span', {}, h('span', { class: 'mi-title' }, 'Report a bug'), h('span', { class: 'mi-sub' }, 'Something does not work as it should'))), () => (setDrawer(false), window.zbDiag?.bugReportDlg())],
      [h('span', { class: 'mi mi-ic' }, I('idea', 16), h('span', {}, h('span', { class: 'mi-title' }, 'Request a feature'), h('span', { class: 'mi-sub' }, 'An idea for the app'))), () => (setDrawer(false), window.zbDiag?.featureRequestDlg())],
    ],
    { above: true },
  ),
);

// ---------- 051: Agents – installed / signed in, Install and Sign in with each agent's official tools ----------
// The server (src/agents.js) owns the commands; the page only names the agent and the action. Install = the official
// installer in a visible terminal after a confirmation that shows the command; without a terminal: copy-paste steps.
const agentsInfo = { list: null, at: 0, p: null, subs: new Set() };
async function loadAgents(force = false) {
  if (!force && agentsInfo.list && Date.now() - agentsInfo.at < 60_000) return agentsInfo.list;
  if (agentsInfo.p) return agentsInfo.p;
  agentsInfo.p = (async () => {
    let r = null;
    try {
      r = window.ccs.agents ? await window.ccs.agents() : null;
    } catch {}
    if (r?.ok) agentsInfo.list = r.agents;
    agentsInfo.at = Date.now();
    agentsInfo.p = null;
    for (const fn of agentsInfo.subs) {
      try {
        fn();
      } catch {}
    }
    return agentsInfo.list;
  })();
  return agentsInfo.p;
}
const agentOf = (id) => agentsInfo.list?.find((a) => a.id === id) || null;
const agentMissing = (id) => agentOf(id)?.state === 'missing';
const termAvailable = () => !!window.Terminal && (!state.web || !!state.web.terminal);
const AGENT_STATE = { ready: ['check', 'Ready', 'ok'], 'signed-out': ['warning', 'Sign in needed', 'warn'], missing: ['error', 'Not installed', 'err'] };
const agentLetter = (id) => (AGENT_NAMES[id] || id).slice(0, 1).toUpperCase();
/** A command to copy: monospace, with a Copy button. */
const cmdBox = (cmd) => h('div', { class: 'ag-cmd' }, h('code', { class: 'mono' }, cmd), h('button', { class: 'btn ghost tiny ag-copy', type: 'button', title: 'Copy the command', onclick: () => copyPath(cmd) }, I('copy', 13), 'Copy'));
const docLink = (url, text = 'Documentation') => h('a', { class: 'ag-doc', href: url, target: '_blank', rel: 'noopener noreferrer' }, I('external', 12), text);

/** One agent: its state, version and path, what it is for, and Install / Sign in / Check again. */
function agentRow(a, rerender) {
  // the files say signed in, but the check before a run (the CLI itself) says signed out
  const [ic, label, cls] = a.state === 'ready' && a.health?.loggedOut ? ['warning', 'Signed out for runs', 'warn'] : AGENT_STATE[a.state] || AGENT_STATE.missing;
  const acts = [];
  if (a.state === 'missing') acts.push(h('button', { class: 'btn primary small ag-install', type: 'button', onclick: () => agentSetup('install', a, rerender) }, I('download', 14), 'Install…'));
  if (a.state === 'signed-out') acts.push(h('button', { class: 'btn primary small ag-signin', type: 'button', onclick: () => agentSetup('login', a, rerender) }, I('enter', 14), 'Sign in…'));
  if (a.state === 'ready') acts.push(h('button', { class: 'btn ghost small ag-signin', type: 'button', title: 'Sign in again or switch the account', onclick: () => agentSetup('login', a, rerender) }, 'Sign in again'));
  // 181 (audit P2-3): the state in one sentence – what it means and what to do; the rest is for "Details"
  const toolsOff = a.zeno && (a.zeno.skill !== 'current' || a.zeno.mcp !== 'current');
  if (toolsOff && a.state === 'ready' && termAvailable()) acts.unshift(h('button', { class: 'btn primary small ag-connect', type: 'button', title: 'Adds the domek.sh skill and tools to this agent – in a terminal window, so you see every step', onclick: () => (closeModal(), openTerm('agent-connect', a.id)) }, I('robot', 14), 'Connect domek.sh tools'));
  const say = a.health?.loggedOut
    ? `Signed out for runs without you${a.health.checkedAt ? ` (checked ${since(a.health.checkedAt)} ago)` : ''} – its automations do not start until you sign in again.`
    : a.state === 'signed-out'
      ? 'It cannot start sessions or automations until you sign in.'
      : a.state === 'missing'
        ? null // the chip says it, Install… is next to it
        : toolsOff
          ? 'domek.sh tools not connected – in a session it cannot see or add your automations.'
          : a.pathAdded
            ? 'Your shell does not find it – automations in the background may not start.'
            : null; // Ready – the chip says it
  const sayWarn = !!(a.health?.loggedOut || a.state === 'signed-out' || toolsOff || a.pathAdded);
  const row = (k, v) => h('div', { class: 'dim small ag-meta' }, h('span', { class: 'ag-k' }, `${k}: `), v);
  const details = !a.installed
    ? []
    : [
        a.version ? row('Version', h('span', { class: 'mono' }, a.version)) : null,
        a.path ? row('Program', h('span', { class: 'mono', title: a.path }, tilde(a.path))) : null,
        a.signInHow ? row('Signed in', a.state === 'signed-out' ? `no – Sign in runs ${a.signIn.command}` : a.signInHow) : null,
        a.health?.loggedOut ? row('On a server', h('span', { class: 'mono' }, 'claude setup-token')) : null,
        a.pathAdded ? row('PATH', `not on your PATH – add ${tilde(a.path.replace(/\/[^/]+$/, ''))} to it so the background daemon finds it`) : null,
        // the domek skill and the domek-control MCP server in this agent (Claude: user scope)
        a.zeno ? row('domek.sh tools', `skill ${{ current: '✓', outdated: 'outdated' }[a.zeno.skill] || '✗'} · MCP${a.id === 'claude' ? ' (user)' : ''} ${{ current: '✓', disabled: 'disabled', different: 'other entry' }[a.zeno.mcp] || '✗'}`) : null,
        toolsOff ? cmdBox(a.zeno.command) : null,
      ].filter(Boolean);
  return h(
    'div',
    { class: `ag-row ag-${a.state}`, 'data-agent': a.id },
    h('span', { class: `agent-ic agent-${a.id}` }, agentLetter(a.id)),
    h(
      'div',
      { class: 'ag-main' },
      h('div', { class: 'ag-head' }, h('b', {}, a.label), h('span', { class: `chip ag-state ${cls}` }, I(ic, 12), label)),
      h('div', { class: 'dim small ag-desc' }, a.description),
      say ? h('div', { class: `small ag-say${sayWarn ? ' hint warn' : ''}` }, say) : null,
      details.length ? h('details', { class: 'ag-details' }, h('summary', { class: 'dim small' }, 'Details'), details) : null,
    ),
    h('div', { class: 'ag-acts' }, acts),
  );
}
/** The list of agents in `box` (Settings and the Agents dialog); kept fresh while it is on screen. */
function agentsList(box, { force = false } = {}) {
  const render = () => {
    if (!box.isConnected && box.dataset.mounted) return agentsInfo.subs.delete(render);
    box.dataset.mounted = '1';
    const list = agentsInfo.list;
    if (!list) return fill(box, h('div', { class: 'hs-state loading' }, I('loader', 16), h('div', {}, h('b', {}, 'Checking the agents…'), 'Looking for Claude Code and Hermes Agent on this machine.')));
    const tn = agentsInfo.tonight;
    fill(
      box,
      list.map((a) => agentRow(a, () => loadAgents(true))),
      h(
        'div',
        { class: 'ag-foot' },
        h('button', { class: 'btn ghost tiny ag-recheck', type: 'button', onclick: () => (fill(box), (agentsInfo.list = null), render(), loadAgents(true)) }, I('refresh', 13), 'Check again'),
        window.ccs.agentsCheck ? h('button', { class: 'btn ghost tiny ag-tonight', type: 'button', disabled: !!tn?.busy, title: 'Asks Claude Code now, without a model: is it signed in for unattended runs, are the MCP servers of your projects connected', onclick: () => checkTonightUI() }, I(tn?.busy ? 'loader' : 'moon', 13), tn?.busy ? 'Checking…' : 'Check for tonight') : null,
      ),
      tn?.res ? tonightResult(tn.res) : null,
    );
  };
  agentsInfo.subs.add(render);
  render();
  loadAgents(force);
  return box;
}
/** Agents → Check for tonight – asks now (no model) and lists what would stop a run. */
async function checkTonightUI() {
  agentsInfo.tonight = { busy: true, res: agentsInfo.tonight?.res || null };
  const notify = () => {
    for (const fn of agentsInfo.subs) {
      try {
        fn();
      } catch {}
    }
  };
  notify();
  let res = null;
  try {
    res = await window.ccs.agentsCheck();
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  agentsInfo.tonight = { busy: false, res };
  loadAgents(true); // the row's "signed out" line follows the new answer
  notify();
  inboxV.sig = null;
  inboxPoll?.();
}
function tonightResult(res) {
  if (!res?.ok) return h('div', { class: 'ag-tonight-res' }, mark('error', res?.error || 'The check failed'));
  const row = (ok, head, text) => h('div', { class: `ag-tn-row ${ok === false ? 'err' : ok ? 'ok' : 'unknown'}` }, h('span', { class: 'ag-tn-ic' }, ok === false ? '✗' : ok ? '✓' : '?'), h('b', {}, head), text ? h('span', { class: 'dim small' }, ` – ${text}`) : null);
  const rows = [
    ...(res.agents || []).map((a) => row(a.ok, AGENT_NAMES[a.id] || a.id, a.ok ? 'signed in for unattended runs' : a.reason)),
    ...(res.projects || []).map((p) => row(p.ok, p.project, p.ok ? `MCP: ${p.servers.map((s) => s.name).join(', ')} connected` : p.reason)),
  ];
  const all = [...(res.agents || []), ...(res.projects || [])];
  const bad = all.filter((x) => x.ok === false).length;
  const unsure = all.some((x) => x.ok == null);
  return h(
    'div',
    { class: 'ag-tonight-res' },
    h('div', { class: 'ag-tn-head' }, h('b', {}, bad ? `${bad} thing${bad > 1 ? 's' : ''} would stop tonight’s runs` : unsure ? 'Not everything could be confirmed' : 'Ready for tonight'), h('span', { class: 'dim small' }, ` · checked ${since(res.at)} ago, without a model`)),
    rows,
    res.projects?.length ? null : h('div', { class: 'dim small' }, 'No project has MCP servers in .mcp.json – only the sign-in was checked.'),
  );
}
/** Settings → Agents, or on its own (first start without a ready agent; Install… from a picker). */
function agentsDlg({ firstRun = false } = {}) {
  const body = h(
    'div',
    { class: 'agents-dlg-body' },
    firstRun ? h('div', { class: 'ag-intro' }, h('b', {}, 'Set up an agent to get started'), h('div', { class: 'dim small' }, 'domek.sh runs your automations and sessions with a coding agent on this machine. Install at least one – with its official installer, in a terminal you can watch – and sign in.')) : h('div', { class: 'dim small ag-intro' }, 'The agents domek.sh can run. Install and Sign in open a terminal with the agent’s own official tools.'),
    agentsList(h('div', { class: 'ag-list' }), { force: true }),
  );
  const foot = firstRun
    ? [h('span', { class: 'spacer' }), h('button', { class: 'btn ghost ag-later', type: 'button', onclick: () => (localStorage.setItem('zb.agentsSetupLater', String(Date.now())), closeModal()) }, 'Not now')]
    : h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Close');
  openModal(dialogBox('Agents', body, foot, 'small agents-dlg'));
}
/**
 * Install / Sign in: first what will run (the official command, the docs), then a terminal on a click. No terminal
 * here (domek serve without node-pty): the same steps to do by hand.
 */
function agentSetup(action, a, after) {
  const install = action === 'install';
  const cmd = install ? a.install.command : a.signIn.command;
  const docs = install ? a.install.docs : a.signIn.docs;
  const where = state.web ? `on ${state.web.host.replace(/:\d+$/, '')} (the machine that runs domek.sh)` : 'on this Mac';
  const steps = install
    ? [
        h('li', {}, `Open a terminal ${where}.`),
        h('li', {}, 'Run the official installer:', cmdBox(cmd)),
        h('li', {}, 'Sign in:', cmdBox(a.signIn.command), h('div', { class: 'dim small' }, a.signIn.hint)),
        h('li', {}, 'Come back here and click Check again.'),
      ]
    : [h('li', {}, `Open a terminal ${where}.`), h('li', {}, 'Run:', cmdBox(cmd), h('div', { class: 'dim small' }, a.signIn.hint)), h('li', {}, 'Come back here and click Check again.')]; // by hand in a terminal: the CLI's own words fit
  const term = termAvailable();
  const run = () => {
    closeModal();
    openTerm(install ? 'agent-install' : 'agent-login', a.id);
  };
  const body = h(
    'div',
    { class: 'ag-setup' },
    install ? h('div', { class: 'small' }, `Installs ${a.label} with its official installer.`) : h('div', { class: 'small' }, a.signIn.appHint || a.signIn.hint),
    term
      ? [h('div', { class: 'dim small' }, install ? 'It runs in a terminal window – you see every step and can stop it.' : 'It opens in a terminal window.'), h('details', { class: 'ag-details' }, h('summary', { class: 'dim small' }, 'Details'), install ? h('div', { class: 'dim small' }, a.install.note) : null, cmdBox(cmd))]
      : [h('div', { class: 'banner info small' }, `The built-in terminal is not available here${state.web?.terminalError ? ` (${state.web.terminalError})` : ''} – do it by hand:`), h('ol', { class: 'ag-steps' }, steps)],
    h('div', { class: 'small' }, docLink(docs, install ? `${a.label} installation docs` : `${a.label} sign-in docs`)),
  );
  const foot = [
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn ghost', type: 'button', onclick: () => agentsDlg() }, term ? 'Cancel' : 'Back'),
    term ? h('button', { class: 'btn primary ag-run', type: 'button', onclick: run }, I('terminal', 14), install ? 'Run installer in terminal' : 'Open sign-in in terminal') : h('button', { class: 'btn primary ag-recheck', type: 'button', onclick: () => (after?.(), agentsDlg()) }, I('refresh', 14), 'Check again'),
  ];
  openModal(dialogBox(install ? `Install ${a.label}` : `Sign in · ${a.label}`, body, foot, 'small agents-dlg ag-setup-dlg'));
}
/** A setup terminal ended: check again and say what changed (the terminal stays open with the installer’s output). */
async function agentSetupEnded(id, info, kind = null) {
  const list = await loadAgents(true);
  const a = list?.find((x) => x.id === id);
  if (!a) return;
  // 181: Connect domek.sh tools – say whether the tools are there now (not "ready", which it was before)
  if (kind === 'agent-connect') {
    const on = a.zeno && a.zeno.skill === 'current' && a.zeno.mcp === 'current';
    return void toast(on ? `${a.label} can use the domek.sh tools now` : `⚠ ${a.label}: the domek.sh tools are not fully connected – see the terminal`, on ? 'ok' : 'warn');
  }
  const msg = a.state === 'ready' ? `${a.label} is ready${a.version ? ` (${a.version})` : ''}` : a.state === 'signed-out' ? `${a.label} is installed – next: Sign in (Settings → Agents)` : `${a.label} is still not installed${info?.exitCode ? ` (exit ${info.exitCode})` : ''} – see the terminal`;
  toast(a.state === 'missing' ? `✗ ${msg}` : msg, a.state === 'ready' ? 'ok' : a.state === 'missing' ? 'err' : 'info');
  // after a sign-in ask again at once – the "signed out" card goes when the CLI agrees
  if (a.state === 'ready' && window.ccs.agentsCheck) window.ccs.agentsCheck().then(() => ((inboxV.sig = null), inboxPoll(), loadAgents(true)), () => {});
  state.sig = null;
  if (onb.parked) resumeOnboarding(); // back to the intro's first step, now with the new state
  refresh();
}
/** Install… next to a missing agent in a picker – the Agents dialog (it shows the official command first). */
const installLink = (id, cls = '') => h('button', { class: `btn ghost tiny ag-install-link ${cls}`, type: 'button', onclick: (e) => (e.preventDefault(), e.stopPropagation(), closeModal(), agentsDlg()) }, I('download', 12), 'Install…');
/** First start: no agent ready → the Agents step (once a day at most after "Not now"). */
async function agentsFirstRun() {
  if (state.screenshot) return;
  if (onb.el || !onboarded()) return; // the intro's first step is this check
  const later = Number(localStorage.getItem('zb.agentsSetupLater') || 0);
  if (Date.now() - later < 24 * 3600e3) return;
  const list = await loadAgents();
  if (!list || list.some((a) => a.state === 'ready') || modalOpen()) return;
  agentsDlg({ firstRun: true });
}

/** In-window confirmation (y / enter = yes, n / esc = no). */
function confirmDlg(text, yesLabel, onYes) {
  const yes = async () => {
    closeModal();
    await onYes();
  };
  openModal(
    dialogBox('Are you sure?', h('div', { class: 'confirm-text' }, text), [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: closeModal, autofocus: true }, 'Cancel', h('kbd', {}, 'n')), h('button', { class: 'btn primary danger-bg confirm-yes', onclick: yes }, yesLabel, h('kbd', {}, 'y'))], 'small'),
    (e) => {
      if (e.key === 'y') return yes(), true; // like the TUI: only y confirms (enter on a focused button clicks it)
      if (e.key === 'n') return closeModal(), true;
      return false;
    },
  );
}

// ---------- new task: manually or with Claude ----------
function newMenu(dir = state.dir) {
  const np = projOf(dir);
  if (!np || np.missing) return addFolder();
  if (np.home) return taskDialog(null, { dir }); // 173 e2: the Inbox – the form (no session of Claude in a project)
  const choice = (ic, title, sub, key, fn) => h('button', { class: `choice choice-${key}`, onclick: () => (closeModal(), fn()) }, h('span', { class: 'ic' }, ic), h('span', {}, h('b', {}, title), h('span', { class: 'dim small' }, sub)), h('kbd', { class: 'k' }, key));
  openModal(
    dialogBox(
      'New automation',
      [
        choice(I('pen', 22), 'Manually', 'Fill in the form: name, when, prompt, permissions, model, verification.', '1', () => taskDialog(null)),
        choice(I('sparkle', 22), 'With Claude', 'Describe it to Claude in a session – the domek.sh skill writes the entry, then you are back here.', '2', () => openTerm('add', null)),
      ],
      null,
      'small',
    ),
    (e) => {
      if (e.key === '1' || e.key === 'm') return closeModal(), taskDialog(null), true;
      if (e.key === '2' || e.key === 'c') return closeModal(), openTerm('add', null), true;
      return false;
    },
  );
}

// ---------- custom session (Claude Code or Hermes Agent, kept in the history) ----------
async function sessionDlg() {
  if (!state.proj || state.proj.missing) return addFolder();
  let info;
  try {
    info = await window.ccs.sessionAgents(state.dir);
  } catch (e) {
    return toast(`✗ ${e.message}`, 'err');
  }
  if (!info?.agents) return toast(`✗ ${info?.error || 'could not start a session'}`, 'err');
  // the browser / phone (domek serve): Terminal only when the server has node-pty + xterm.js
  const termOk = !state.web || !!state.web.terminal;
  const agents = [...info.agents].sort((a, b) => (a.id === info.agent ? -1 : b.id === info.agent ? 1 : 0));
  // one item per agent – a live session (one PTY, Terminal | Messages: the Mac opens Terminal, the phone
  // Messages, then the view picked last); without a PTY (serve without node-pty) the chat engine instead. The
  // explicit chat stays one click away under "More…" (its own permission mode, allowed tools, model)
  const NOTE = termOk
    ? { claude: 'Live Claude Code – Terminal or just the messages, on the Mac and the phone alike.', hermes: 'Live Hermes Agent – Terminal or its text, on the Mac and the phone alike.', antigravity: 'Live Google Antigravity (agy) – Terminal or just the messages, on the Mac and the phone alike.' }
    : { claude: 'Just the messages, tool calls folded. Approvals here.', hermes: 'Just the messages – one hermes run per message, the same session.' };
  // Antigravity lives only in a terminal (no chat engine) – without one it is not offered
  const items = agents.filter((a) => termOk || agentInfo(a.id).chat).map((a) => ({ a, mode: 'agent', go: () => (termOk ? openTerm('session', a.id) : chatDialog(a.id)) }));
  // a plain login shell in the project folder – no agent, no summary (its content is never sent to a model)
  if (termOk) items.push({ a: { id: 'shell', label: 'Shell', found: true }, mode: 'shell', go: () => openTerm('session', 'shell') });
  const SHELL_NOTE = state.web ? 'A shell on the computer that runs domek.sh – it can do anything your account there can. Keep your phone link to yourself.' : 'A shell in this folder. Kept in the history, not summarized.';
  const choice = (it, i) =>
    h(
      'button',
      // a missing agent stays in the list, greyed, and leads to Agents (its official installer) instead
      { class: `choice choice-${it.mode} choice-${it.a.id}${it.a.found ? '' : ' missing'}`, 'aria-disabled': it.a.found ? null : 'true', title: it.a.found ? null : `${it.a.label} is not installed – Install… opens Agents`, onclick: () => (closeModal(), it.a.found ? it.go() : agentsDlg()) },
      h('span', { class: 'ic' }, I(it.mode === 'shell' ? 'terminal' : termOk ? 'terminal' : 'chat', 22)),
      h(
        'span',
        {},
        h('b', {}, it.mode === 'shell' ? 'Shell' : h('span', { class: `agent-tag agent-${it.a.id}` }, '', it.a.label), it.a.id === info.agent ? h('span', { class: 'dim small' }, '  · project default') : null),
        h('span', { class: 'dim small' }, it.mode === 'shell' ? SHELL_NOTE : !it.a.found ? 'Not installed on this machine.' : it.a.state === 'signed-out' ? `${NOTE[it.a.id]} Not signed in yet – it asks you first.` : NOTE[it.a.id]),
      ),
      it.a.found ? h('kbd', { class: 'k' }, String(i + 1)) : h('span', { class: 'btn ghost tiny ag-install-link' }, I('download', 12), 'Install…'),
    );
  // the chat engine on purpose (claude -p per message: mode ask with approvals, allowed tools) – secondary
  const more = termOk
    ? h(
        'details',
        { class: 'more-chat' },
        h('summary', { class: 'dim small' }, 'More… – chat only (no terminal)'),
        agents.filter((a) => agentInfo(a.id).chat).map((a) => (a.found ? h('button', { class: `btn ghost small choice-chat choice-chat-${a.id}`, onclick: () => (closeModal(), chatDialog(a.id)) }, I('chat', 14), `Chat · ${a.label}`) : h('button', { class: `btn ghost small choice-chat choice-chat-${a.id} missing`, 'aria-disabled': 'true', onclick: () => (closeModal(), agentsDlg()) }, I('chat', 14), `Chat · ${a.label} – Install…`))),
      )
    : null;
  openModal(
    dialogBox(
      'New session',
      [
        // one sentence; the details in its tooltip (the phone sees the choices at once)
        h('div', { class: 'dim small dlg-note', title: `Folder: ${tilde(state.dir)}\nEvery session is kept in the history and gets a short summary (Claude haiku) when it ends – not the shell.\nA terminal keeps running when you hide it; without activity it sleeps (Settings → Sessions) and resumes where it was when you open it or send a message. End session ends it for real.` }, `In ${state.proj?.name || tilde(state.dir)} · kept in the history, can be continued later.`),
        items.map(choice),
        more,
        termOk ? null : h('div', { class: 'dim small' }, `Live sessions need the built-in terminal, not available on this server${state.web?.terminalError ? ` (${state.web.terminalError})` : ''} – a chat is started instead.`),
      ],
      null,
      'small session-dlg',
    ),
    (e) => {
      const it = items[Number(e.key) - 1];
      if (it?.a.found) return closeModal(), it.go(), true;
      if (it) return closeModal(), agentsDlg(), true;
      return false;
    },
  );
}

// ---------- chat session (claude -p per message, src/chat.js) ----------
const MODE_HINT = {
  ask: 'asks you here (app, browser, phone) before anything that needs a permission: Approve, Deny or Always in this session; no answer in 10 min = denied',
  acceptEdits: 'edits files without asking; other risky tools are refused',
  auto: 'Claude Code decides what is safe; the rest is refused',
  plan: 'read-only: plans, changes nothing',
  dontAsk: 'only tools allowed in your settings; the rest is refused',
  bypassPermissions: 'everything allowed, no checks – careful',
};
let chatOpts = null;
const HERMES_MODE = {
  rules: ['Hermes rules', 'Hermes’ own approval rules: a command it flags as dangerous is refused (approvals.single_query_mode in ~/.hermes/config.yaml, default deny) – nobody can be asked'],
  yolo: ['yolo – no approvals', '--yolo: every approval prompt bypassed, dangerous commands run too – careful'],
};
async function chatDialog(agent = 'claude') {
  if (!state.proj || state.proj.missing) return toast('✗ select a project first', 'err');
  chatOpts ||= await window.ccs.chatOptions();
  const hermes = agentInfo(agent).bypassOnly; // (Hermes' chat modes: rules / yolo)
  const modes = hermes ? chatOpts.hermesModes || ['rules', 'yolo'] : chatOpts.permissionModes;
  const def = hermes ? chatOpts.hermesDefaultMode || 'rules' : chatOpts.defaultMode;
  const hintOf = (m) => (hermes ? HERMES_MODE[m]?.[1] : MODE_HINT[m]) || '';
  const mode = h('select', { name: 'mode', class: 'chat-mode' }, modes.map((m) => h('option', { value: m, selected: m === def }, hermes ? HERMES_MODE[m]?.[0] || m : m)));
  const hint = h('div', { class: 'hint' }, hintOf(def));
  mode.addEventListener('change', () => (hint.textContent = hintOf(mode.value)));
  // Hermes takes a provider model name (free text); Claude the usual aliases
  const model = hermes
    ? h('input', { type: 'text', name: 'model', class: 'chat-model', spellcheck: 'false', autocomplete: 'off', placeholder: 'Hermes default – e.g. anthropic/claude-sonnet-4.6' })
    : h('select', { name: 'model', class: 'chat-model' }, h('option', { value: '' }, 'default'), chatOpts.models.map((m) => h('option', { value: m }, m)));
  // Claude only: tools that never ask (--allowedTools), e.g. Read, Bash(git status)
  const allowed = hermes ? null : h('input', { type: 'text', name: 'allowedTools', class: 'chat-allowed', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', placeholder: chatOpts.allowedToolsExample || 'Read, Bash(git status)' });
  const err = h('div', { class: 'form-err' });
  const start = async (e) => {
    const btn = e?.currentTarget;
    if (btn?.disabled) return;
    if (btn) (btn.disabled = true), (btn.textContent = 'Starting…');
    fill(err);
    let r;
    try {
      r = await window.ccs.chatStart(state.dir, { agent, permissionMode: mode.value, model: model.value.trim() || null, ...(allowed && allowed.value.trim() ? { allowedTools: allowed.value } : {}) });
    } catch (x) {
      r = { ok: false, error: x.message };
    }
    if (btn) (btn.disabled = false), (btn.textContent = 'Start chat');
    if (!r?.ok) return void fill(err, mark('error', `${r?.error || 'could not start'} – try again`));
    closeModal();
    openChat(state.dir, r.chatId);
    learnAuto('session'); // 130
  };
  openModal(
    dialogBox(
      `New session · Chat · ${hermes ? 'Hermes Agent' : 'Claude Code'}`,
      [
        h(
          'div',
          { class: 'dim small dlg-note' },
          hermes
            ? `Hermes Agent in ${tilde(state.dir)}. Every message runs a one-shot hermes that continues the same Hermes session; nothing can stop to ask. Kept in the history, summarized (Claude haiku) when you end it.`
            : `Claude Code in ${tilde(state.dir)}. Every message runs claude -p and continues the same session. In mode ask, Claude stops before a risky action and you approve it here – also from your phone. Kept in the history, summarized (haiku) when you end it.`,
        ),
        h('div', { class: 'field' }, h('label', {}, hermes ? 'Approvals' : 'Permissions'), mode, hint),
        allowed ? h('div', { class: 'field' }, h('label', {}, 'Allowed tools ', h('span', { class: 'dim' }, '(optional)')), allowed, h('div', { class: 'hint' }, 'comma-separated, run without asking – e.g. Read, Edit, Bash(git *)')) : null,
        h('div', { class: 'field' }, h('label', {}, 'Model'), model),
        err,
      ],
      [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary chat-start', onclick: start }, 'Start chat')],
      'small chat-dlg',
    ),
  );
}

// pending: the message being sent (shown at once, before the server has it); gen: polls started before a Send are
// ignored when they come back (their "idle" would put out the waiting animation)
// approvals: questions of mode "ask" waiting for the user; deciding: ids whose answer is on its way
// chatV = the chat on screen (the state object of its tab, see showChat); an empty one while no chat is shown
let chatV = newChatState();
const BASE_TITLE = document.title;
// "(N) domek.sh" + the PWA badge: N = the Inbox counter (approvals, questions, missing outputs – 028), at least the
// approvals of the chat on screen (they come a poll sooner than the Inbox count)
let titleAsks = 0;
/** 168 e2: the Inbox counter – what needs you (the server's count) + the Assistant's drafts waiting for your OK. */
const inboxTotal = () => (state.act?.inbox || 0) + (state.act?.assistantDrafts || 0);
function updateTitle() {
  const n = Math.max(inboxTotal(), titleAsks);
  const working = (state.act?.active || []).filter((a) => a.state === 'working').length;
  const t = n ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
  if (document.title !== t) document.title = t;
  ux.setFaviconBadge?.(n, working);
  syncMobNav();
  if (updateTitle.n === n && updateTitle.w === working) return;
  updateTitle.n = n;
  updateTitle.w = working;
  window.ccs.setBadge?.(n, working)?.catch?.(() => {});
  try {
    if (n && navigator.setAppBadge) navigator.setAppBadge(n).catch(() => {});
    else if (!n && navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  } catch {}
}
function syncMobNav() {
  const nav = $('mobNav');
  if (!nav) return;
  const n = Math.max(inboxTotal(), titleAsks);
  const rawAct = state.act?.active || [];
  const actN = isByProject() && window.zbSideTree ? rawAct.filter((a) => !window.zbSideTree.isStaleIdle(a)).length : rawAct.length;
  const ib = $('mobInboxBadge');
  const ab = $('mobActiveBadge');
  if (ib) {
    ib.textContent = n > 99 ? '99+' : String(n);
    ib.classList.toggle('hidden', !n);
  }
  if (ab) {
    ab.textContent = actN > 99 ? '99+' : String(actN);
    ab.classList.toggle('hidden', !actN);
  }
  for (const b of nav.querySelectorAll('.mob-tab')) {
    const on = b.dataset.mob === mob.root;
    b.classList.toggle('on', on);
    if (b.dataset.mob !== 'new') b.setAttribute('aria-current', on ? 'page' : 'false');
  }
}

// ---------- 085: the phone's tab bar – a stack per tab, like a native iOS app ----------
// Three roots, each its own screen: Projects (the list of projects, the left column as a screen → a project's
// Overview / All projects → its windows), Inbox and Active (Catch up). A window (chat, terminal, run, file…) opened
// from a screen remembers where it came from (t.mobFrom) and which tab it belongs to (t.mobRoot): ‹ Back goes there –
// no layers to close on the way. Switching tabs keeps each tab's place (mob.last); tapping the tab you are on goes
// back to its start, and on its start scrolls it to the top. Only on a phone (≤ 600 px); the desktop never calls this.
const MOB_ROOT = { all: 'projects', overview: 'projects', inbox: 'inbox', catchup: 'active' };
const mob = { root: 'projects', page: false, last: {}, quiet: false };
function mobSetPage(on) {
  mob.page = on;
  document.body.classList.toggle('mob-projects', on);
  if (on) setDrawer(false);
  syncMobNav();
}
/** activateTab on a phone: which tab the next screen belongs to and where its Back goes. */
function mobTrack(prev, next) {
  const fromPage = mob.page;
  if (mob.page) mobSetPage(false);
  if (MOB_ROOT[next.type]) mob.root = MOB_ROOT[next.type];
  else if (mob.quiet) mob.root = next.mobRoot || mob.root; // back / a tab's place restored: its own tab, its own Back
  else if (prev && (prev.key !== next.key || fromPage) && !mobInChain(prev, next.key)) {
    next.mobFrom = fromPage ? 'projects' : prev.key;
    next.mobRoot = mob.root;
  } else if (next.mobRoot) mob.root = next.mobRoot; // B opened again from A that came from B: B keeps its own Back
  mob.last[mob.root] = next.key;
  syncMobNav();
}
/** Is `key` somewhere on t's way back (t → t.mobFrom → …)? Then pointing it at t would make Back go round in a loop. */
function mobInChain(t, key) {
  for (let i = 0, c = t; c && i < 30; i++, c = tabOf(c.mobFrom)) if (c.key === key) return true;
  return false;
}
/** Where ‹ Back of a window goes: the screen it was opened from (a key or 'projects'), else its tab's start. */
function mobBackTarget(t) {
  const from = t?.mobFrom;
  if (from === 'projects' || (from && from !== t.key && tabOf(from))) return from;
  return { root: t?.mobRoot || mob.root };
}
function mobGo(target) {
  mob.quiet = true;
  try {
    if (target && typeof target === 'object') mobRootStart(target.root);
    else if (target === 'projects') mobRootStart('projects');
    else activateTab(target);
  } finally {
    mob.quiet = false;
  }
  syncMobNav();
}
const mobBack = () => mobGo(mobBackTarget(curTab()));
/** The start screen of a tab. */
function mobRootStart(root) {
  if (root === 'inbox') openTab({ type: 'inbox', title: 'Inbox' });
  else if (root === 'active') openCatchup();
  else {
    activateTab(state.dir && tabOf('overview') ? 'overview' : 'all');
    mob.root = 'projects';
    mob.last.projects = 'projects';
    mobSetPage(true);
  }
}
const mobOnStart = (root) => (root === 'projects' ? mob.page : root === 'inbox' ? tabs.active === 'inbox' : tabs.active === 'catchup');
function mobTab(k) {
  if (k === 'new') return sessionDlg();
  if (k === mob.root) {
    if (mobOnStart(k)) {
      const el = k === 'projects' ? $('sidebar') : $(k === 'inbox' ? 'inbox' : 'catchup');
      return el?.scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' });
    }
    return mobGo({ root: k }); // back to the tab's start
  }
  // the tab's place – unless that window has moved to another tab since (opened again from there)
  const t = mob.last[k] && mob.last[k] !== 'projects' ? tabOf(mob.last[k]) : null;
  mobGo(t && (MOB_ROOT[t.type] || t.mobRoot) === k ? t.key : { root: k });
}
const AGENT_NAME = new Proxy({}, { get: (_, id) => (typeof id === 'string' && agentKnown(id) ? agentInfo(id).short : undefined), has: (_, id) => agentKnown(id) }); // from the server
const STEP_VERB = [
  [/^(read|view|cat|read_file|notebookread)$/i, 'Reading'],
  [/^(bash|terminal|shell|run|execute_code|exec|process)$/i, 'Running'],
  [/^(edit|multiedit|patch|apply_patch|str_replace|notebookedit)$/i, 'Editing'],
  [/^(write|write_file|create_file)$/i, 'Writing'],
  [/^(grep|glob|search|search_files|ls|list|find)$/i, 'Searching'],
  [/^(webfetch|fetch|web_extract|browser.*)$/i, 'Fetching'],
  [/^(websearch|web_search)$/i, 'Searching the web'],
  [/^(task|agent|delegate_task)$/i, 'Delegating'],
  [/^(todowrite|todo)$/i, 'Planning'],
];
/** The step in progress for the waiting bubble: "Reading src/x.js…", "Running npm test…". */
function stepLabel(t) {
  const verb = STEP_VERB.find(([re]) => re.test(t.name))?.[1];
  const arg = t.summary ? ` ${t.summary.length > 60 ? `${t.summary.slice(0, 59)}…` : t.summary}` : '';
  return verb ? `${verb}${arg}…` : `${t.name}${arg}…`;
}
/** Waiting bubble (dots + current step) – while a turn runs and nothing answers its last message / tool call yet. */
function workingNode(entries, busy, who) {
  if (!busy) return null;
  const last = entries[entries.length - 1];
  if (last && last.role !== 'user' && last.type !== 'tool') return null; // the answer is streaming in
  return h(
    'div',
    { class: 'chat-wait', role: 'status', 'aria-label': `${who} is working` },
    h('div', { class: 'msg assistant typing' }, h('span', { class: 'dots' }, h('i'), h('i'), h('i'))),
    last?.type === 'tool' ? h('div', { class: 'chat-step' }, stepLabel(last)) : null,
  );
}
const isPhone = () => window.matchMedia('(max-width: 600px)').matches;
const coarse = () => window.matchMedia('(pointer: coarse)').matches;
/** The state of one chat window (a tab): its entries, scroll and draft stay while another window is shown. */
function newChatState(dir = null, id = null, ext = null) {
  const C = { dir, id, ext, entries: [], next: 0, busy: false, open: true, timer: null, sig: '', openTools: new Set(), info: null, sending: false, pending: null, pendingAtt: null, att: [], gen: 0, approvals: [], deciding: new Set(), draft: '', scroll: null, queued: null, queuedId: null };
  // 146 e2: a follow-up queued before the page reloaded
  const q = dir && id && !ext ? chatQStore.get(chatQScope(dir, id))[0] : null;
  if (q?.text) Object.assign(C, { queued: q.text, queuedId: q.id });
  return C;
}
const chatQScope = (dir, id) => `${dir}\n${id}`;
/** 146 e2: the chat's queued follow-up (text, or null to clear) – kept in localStorage with its message id. */
function setQueued(C, text, id = null) {
  const item = text ? window.zbMsgOut.queueItem(text, id || undefined) : null;
  C.queued = item?.text || null;
  C.queuedId = item?.id || null;
  if (C.dir && C.id) chatQStore.set(chatQScope(C.dir, C.id), item ? [item] : []);
}
/** The chat state of a chat open in a tab (or on screen), if any. */
function chatStateOf(dir, id) {
  if (chatV.dir === dir && chatV.id === id) return chatV;
  return tabs.list.find((t) => t.chat && t.chat.dir === dir && t.chat.id === id)?.chat || null;
}
/**
 * 146 e2: queued follow-ups go out when their chat's turn ends – also when the chat is not on screen (another tab,
 * the page in the background on a computer) and after a reload. The server says "busy" while the turn runs; the
 * message id makes a second flush (the window's own, another tab of the browser) one message. A page the system
 * suspended (a phone's locked screen) sends it when it is back.
 */
const chatQFlying = new Set();
async function chatFlushQueue() {
  for (const scope of chatQStore.scopes()) {
    if (chatQFlying.has(scope)) continue;
    const [dir, id] = scope.split('\n');
    const item = chatQStore.get(scope)[0];
    if (!dir || !id || !item?.text) continue;
    const C = chatStateOf(dir, id);
    if (C?.sending) continue;
    // known to be working: the chat on screen (its poll keeps busy current), else its row in Active
    if (C && C === chatV && !document.hidden && (C.busy || C.approvals?.length)) continue;
    const row = (state.act?.active || []).find((a) => a.type === 'chat' && a.dir === dir && a.runId === id);
    if (C !== chatV && row && (row.state === 'working' || row.state === 'waiting')) continue;
    chatQFlying.add(scope);
    let r;
    try {
      r = await window.ccs.chatSend(dir, id, { text: item.text, attachments: [], mid: item.id });
    } catch (e) {
      r = { ok: false, transient: true, error: e?.message };
    } finally {
      chatQFlying.delete(scope);
    }
    if (chatQStore.get(scope)[0]?.id !== item.id) continue; // edited / cancelled meanwhile
    // the turn still runs (an older server says so only in words) / no connection – next time
    if (r?.busy || r?.transient || /still working/.test(r?.error || '')) continue;
    chatQStore.set(scope, []);
    const S = chatStateOf(dir, id);
    if (S) Object.assign(S, { queued: null, queuedId: null });
    if (r?.ok) {
      if (S) S.busy = true;
      promptHist.push(item.text);
    } else {
      if (S) chatTextBack(S, item.text);
      toast(`✗ queued message not sent – ${r?.error || 'error'}${S ? ' – the text is back in the field' : ''}`, 'err');
    }
    if (S && S === chatV) {
      renderChatQueue();
      renderChat();
      chatPoll();
    }
  }
}
setInterval(() => chatFlushQueue(), 4000);
document.addEventListener('visibilitychange', () => !document.hidden && chatFlushQueue());
/** Opens a chat in its window (tab) – or switches to it when it is open already. */
function openChat(dir, id, ext = null) {
  if (ext) return openTab({ type: 'ext', dir, agent: ext.agent, sid: String(ext.id), title: ext.title || '' });
  return openTab({ type: 'chat', dir, id });
}
/** A session started outside domek (history row kind "external"): its transcript; a message continues it as a chat. */
function openExternal(dir, r) {
  // (an agent without a chat – Antigravity – keeps its own id here: the view offers Continue in Terminal)
  return openChat(dir, null, { agent: agentKnown(r.agent) ? r.agent : 'claude', id: r.sessionId, title: r.name || '' });
}
/** The tab's chat goes on screen (#chat is shared – its content comes from the tab's state). */
async function showChat(t) {
  if (subV.open && subV.src?.kind !== 'pty') closeSub(); // another chat's subagent
  t.chat ||= t.type === 'ext' ? newChatState(t.dir, null, { agent: agentKnown(t.agent) ? t.agent : 'claude', id: t.sid, title: t.title || '' }) : newChatState(t.dir, t.id);
  if (restoredDrafts.has(t.key)) {
    t.chat.draft ||= restoredDrafts.get(t.key); // back from a reload
    restoredDrafts.delete(t.key);
  }
  t.chat.draft ||= draftStore.get(t.key);
  const C = (chatV = t.chat);
  C.sig = '';
  $('chat').classList.remove('hidden', 'ended');
  $('chat').classList.toggle('external', !!C.ext);
  document.body.classList.add('with-chat');
  $('chatInput').value = C.draft || '';
  autoGrow();
  fill($('chatLog'), C.entries.length || C.info ? null : chatSkeleton());
  renderAtt();
  syncSessionOpen();
  if (t.enter || isPhone()) enterAnim($('chat'));
  t.enter = false;
  if (C.entries.length || C.info) renderChat();
  if (C.scroll != null) $('chatLog').scrollTop = C.scroll;
  else $('chatLog')._stick = true;
  if (!coarse()) $('chatInput').focus();
  await chatPoll();
}
/** Another window is shown: the chat keeps its entries, scroll and draft; nothing is ended. */
function hideChat(t) {
  if (subV.src?.kind !== 'pty') closeSub();
  const C = t.chat;
  if (C) {
    clearTimeout(C.timer);
    C.gen++; // a poll on its way is dropped
    C.draft = $('chatInput').value;
    draftStore.set(t.key, C.draft);
    C.scroll = $('chatLog').scrollTop;
  }
  chatV = newChatState();
  titleAsks = 0;
  updateTitle();
  $('chat').classList.add('hidden');
  document.body.classList.remove('with-chat');
  syncAssistantChat(false);
  syncSessionOpen();
}
/** A chat window closed with nothing sent (known from a successful load, never assumed): no entry worth keeping. */
function endIfEmpty(C) {
  if (C?.id && C.info?.ok && C.info.total === 0 && !C.info.busy) window.ccs.chatEnd(C.dir, C.id).then(() => refresh()).catch(() => {});
}
/** × in the chat head / the back of a phone: the window closes (the chat stays open in the history and Active). */
async function chatPoll() {
  clearTimeout(chatV.timer);
  if (!chatV.id && !chatV.ext) return;
  if (document.hidden && chatV.info) return;
  const C = chatV;
  const { dir, id, ext } = C;
  const gen = ++C.gen;
  let r;
  try {
    if (ext) {
      r = await window.ccs.externalSession(dir, ext.agent, ext.id, chatV.next);
      if (r?.ok) r = { ...r, busy: !!r.working, open: true };
    } else r = await window.ccs.chatEvents(dir, id, chatV.next);
  } catch (e) {
    r = { ok: false, error: e.message, transient: true };
  }
  if (chatV !== C || chatV.id !== id || chatV.ext !== ext || gen !== chatV.gen) return; // a newer poll (a Send, another window) took over
  if (r?.ok && !chatV.sending && !r.cached) chatV.pending = chatV.pendingAtt = null; // started after the Send: the server has the message
  if (!r?.ok) {
    if (!r?.transient) {
      setChatState(mark('error', r?.error || 'chat not found'));
      chatV.open = false;
      chatV.failed = true;
      return renderChat();
    }
  } else {
    if (r.from > chatV.entries.length) chatV.next = 0;
    else {
      const wasBusy = chatV.busy;
      chatV.entries = chatV.entries.slice(0, r.from).concat(r.entries);
      chatV.next = r.next;
      chatV.busy = r.busy;
      chatV.open = r.open;
      chatV.info = r;
      chatV.approvals = Array.isArray(r.approvals) ? r.approvals : [];
      for (const d of chatV.deciding) if (!chatV.approvals.some((a) => a.id === d)) chatV.deciding.delete(d);
      if (wasBusy && !r.busy) {
        refresh(); // the history row (cost, turns) changed
        // Flush queued follow-up message automatically once current turn completes!
        // (146 e2: through the queue's own sender – with its id, also when the chat is not on screen)
        if (chatV.queued && !chatV.sending && !chatV.approvals.length) setTimeout(() => chatFlushQueue(), 80);
      }
    }
    renderChat();
  }
  if (!document.hidden) chatV.timer = setTimeout(chatPoll, chatV.busy || chatV.sending ? 1000 : 4000);
}
function setChatState(text) {
  fill($('chatState'), text);
}

/**
 * Minimal markdown → DOM (paragraphs, ``` blocks, lists, headings, quotes, `code`, **bold**, *italic*, links) – the
 * chat and the file preview (021 e2b). The tree comes from viewer.js (links only http(s)); text only via text nodes.
 */
const MD_WRAP = { b: 'strong', i: 'em', s: 'del' };
const FILE_REF_RE = /^(?:\.\/)?([\w@.-]+(?:\/[\w@.-]+)+\.[a-zA-Z0-9]{1,8})(?::(\d+))?$/;
async function copyStr(text, btn) {
  const ok = window.ccs.copyText ? await window.ccs.copyText(text) : await navigator.clipboard?.writeText(text).then(() => true).catch(() => false);
  if (btn && ok) {
    const orig = btn.textContent;
    btn.classList.add('copied');
    btn.textContent = 'Copied ✓';
    setTimeout(() => ((btn.classList.remove('copied'), (btn.textContent = orig))), 1500);
  } else if (!ok) toast('Copy failed', 'err');
}
const mdParts = (parts, dir = null, ls = null) =>
  parts.map((x) => {
    if (typeof x === 'string') return x;
    if (x.t === 'file' || (x.t === 'code' && x.path)) return linkedLink(ls, x);
    if (x.t === 'code') {
      const fm = dir && FILE_REF_RE.exec(x.text.trim());
      if (fm) return h('button', { type: 'button', class: 'md-file-ref', title: `Open ${fm[1]}`, onclick: () => openFileTab(dir, fm[1]) }, h('code', {}, x.text));
      return h('code', {}, x.text);
    }
    if (x.t === 'br') return h('br');
    if (x.t === 'task') return h('input', { type: 'checkbox', class: 'md-task', checked: x.done, disabled: true, 'aria-label': x.done ? 'Done' : 'To do' });
    if (MD_WRAP[x.t]) return h(MD_WRAP[x.t], {}, x.parts ? mdParts(x.parts, dir, ls) : x.text);
    return h('a', { href: x.href, target: '_blank', rel: 'noopener noreferrer' }, x.text);
  });
const mdLines = (lines, dir = null, ls = null) => lines.flatMap((l, i) => (i ? [h('br'), ...mdParts(l, dir, ls)] : mdParts(l, dir, ls)));
/** a GFM table in its own horizontally scrolling box – a wide table never stretches the message. */
function mdTable(b, dir = null, ls = null) {
  const cell = (tag, parts, k) => h(tag, { class: b.align[k] ? `al-${b.align[k]}` : null }, mdParts(parts, dir, ls));
  return h('div', { class: 'md-table-wrap' }, h('table', { class: 'md-table' }, h('thead', {}, h('tr', {}, b.head.map((p, k) => cell('th', p, k)))), b.rows.length ? h('tbody', {}, b.rows.map((r) => h('tr', {}, r.map((p, k) => cell('td', p, k))))) : null));
}
// ls (138): the session the text comes from – its links to local files open the linked-file preview
function md(text, dir = null, ls = null) {
  const root = h('div', { class: 'md' });
  for (const b of window.zbView.mdBlocks(text)) {
    if (b.t === 'code') {
      const copyBtn = h('button', { type: 'button', class: 'md-copy', title: 'Copy code', onclick: (e) => copyStr(b.text, e.currentTarget) }, 'Copy');
      const head = h('div', { class: 'md-code-head' }, h('span', { class: 'md-code-lang' }, b.lang || 'code'), copyBtn);
      root.append(h('div', { class: 'md-code-wrap' }, head, h('pre', { class: 'md-code' }, h('code', {}, tokSpans(b.text, b.lang ? window.zbView.langOf(`x.${b.lang}`) : null)))));
    } else if (b.t === 'table') root.append(mdTable(b, dir, ls));
    else if (b.t === 'h') root.append(h('div', { class: `md-h md-h${b.level}` }, mdParts(b.parts, dir, ls)));
    else if (b.t === 'ul' || b.t === 'ol') {
      root.append(
        h(
          b.t,
          {},
          b.items.map((it) => {
            const li = h('li', { class: it[0]?.t === 'task' ? 'md-li-task' : null }, mdParts(it, dir, ls));
            if (it.indent) li.style.marginLeft = `${Math.min(4, it.indent) * 18}px`;
            return li;
          }),
        ),
      );
    } else if (b.t === 'quote') root.append(h('blockquote', { class: 'md-q' }, mdLines(b.lines, dir, ls)));
    else if (b.t === 'hr') root.append(h('hr', { class: 'md-hr' }));
    else root.append(h('p', {}, mdLines(b.lines, dir, ls)));
  }
  return root;
}
/** Highlighted text as a fragment of spans + text nodes (viewer.js tokens; class names from a fixed set). */
function tokSpans(text, lang, lines = window.zbView.highlight(text, lang)) {
  const frag = document.createDocumentFragment();
  lines.forEach((l, i) => {
    if (i) frag.append('\n');
    for (const [c, s] of l) {
      if (!c) frag.append(s);
      else {
        const sp = document.createElement('span');
        sp.className = `tk-${c}`;
        sp.textContent = s;
        frag.append(sp);
      }
    }
  });
  return frag;
}

function toolGroup(tools, key, openTools, dir = null) {
  const bad = tools.filter((t) => t.ok === false).length;
  // Compact breakdown: "Read 4 · Edit 2 · Bash 1" instead of opaque "7 tools"
  const byName = new Map();
  for (const t of tools) byName.set(t.name, (byName.get(t.name) || 0) + 1);
  const breakdown = [...byName.entries()]
    .slice(0, 3)
    .map(([name, c]) => (c > 1 ? `${name} ×${c}` : name))
    .join(' · ');
  const extraCount = byName.size > 3 ? ` +${byName.size - 3}` : '';
  const d = h(
    'details',
    { class: 'chat-tools', open: openTools.has(key), ontoggle: (e) => (e.target.open ? openTools.add(key) : openTools.delete(key)) },
    h('summary', {}, I('settings', 13), h('span', {}, `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`), breakdown ? h('span', { class: 'dim small tool-break' }, ` · ${breakdown}${extraCount}`) : null, bad ? h('span', { class: 'bad' }, `  · ${bad} failed`) : null),
    h(
      'ul',
      {},
      tools.map((t) => {
        const sum = t.summary || '';
        const maybePath = dir && /^(read|edit|write|view|read_file|write_file|edit_file|multiedit)$/i.test(t.name) && sum && !/\s/.test(sum.trim()) ? sum.trim().replace(/^\.\//, '') : null;
        const rel = maybePath && dir && maybePath.startsWith(`${dir}/`) ? maybePath.slice(dir.length + 1) : maybePath && !maybePath.startsWith('/') ? maybePath : null;
        const detail = t.input || t.output ? h('details', { class: 'tool-io' }, h('summary', { class: 'dim small' }, 'Details'), t.input ? h('pre', { class: 'tool-pre' }, typeof t.input === 'string' ? t.input : JSON.stringify(t.input, null, 2)) : null, t.output ? h('pre', { class: 'tool-pre' }, String(t.output).slice(0, 4000)) : null) : null;
        return h(
          'li',
          { class: t.ok === false ? 'bad' : '' },
          h('span', { class: 'tmark' }, t.ok === false ? I('error', 12) : t.ok ? I('check', 12) : '·'),
          h('b', {}, t.name),
          rel ? h('button', { type: 'button', class: 'targ linkish', title: `Open ${rel}`, onclick: () => openFileTab(dir, rel) }, ` ${rel}`) : sum ? h('span', { class: 'targ' }, ` ${sum}`) : null,
          t.error ? h('div', { class: 'terr' }, t.error) : null,
          detail,
        );
      }),
    ),
  );
  return d;
}
function renderChat() {
  const info = chatV.info;
  const ext = chatV.ext;
  const asst = !ext && !!window.zbAssistant?.isDir(chatV.dir); // 168 e2: the Assistant's chat
  const title = asst ? 'Assistant' : ext ? info?.title || ext.title || 'Session' : info?.nameLocked && info.name ? info.name : sessDisplay(info?.name) || 'New chat';
  const rawAgent = ext ? ext.agent : info?.agent;
  const agent = chatAgent(rawAgent);
  const noChat = !!ext && agentKnown(rawAgent) && !agentInfo(rawAgent).continueAsChat; // continued in a terminal
  // the agent shown (badge, tab, head): the session's own – `agent` is the one a message here would run on
  const viewAgent = agentKnown(rawAgent) ? rawAgent : agent;
  const who = agentInfo(viewAgent).short;
  const busy = chatV.busy || chatV.pending != null;
  // running in a terminal outside domek.sh – the field is not that terminal: a card says so (+ Take over here)
  const foreign = !!(ext && info?.active);
  if (!foreign) chatV.takeover = chatV.confirm = false;
  renderAtt();
  renderChatNotice(foreign, viewAgent);
  syncAssistantChat(asst);
  if (info || ext) retitleTab(tabs.list.find((t) => t.chat === chatV), title, viewAgent);
  // no folder next to the state (it is in the tooltip); on a phone: back · title · state, the hint after "–" hidden
  const where = tilde(info?.cwd || chatV.dir);
  // 063 G: the same head as a live session's Messages (convTitle / convState)
  convTitle($('chatTitle'), viewAgent, title);
  if (asst) $('chatTitle').querySelector('.agent-tag')?.replaceChildren(I('sparkle', 13)); // 181 (P3-7): the Assistant's ✨, as in its tab
  $('chatTitle').title = `${title}\n${AGENT_FULL[viewAgent]} · ${where}`;
  if (ext) convState($('chatState'), chatV.pending ? HEAD_STATE.working : foreign ? (chatV.busy ? 'Working in a terminal outside domek.sh' : 'Open in a terminal outside domek.sh') : 'Outside domek.sh', chatV.pending || foreign ? null : noChat ? 'Continue in Terminal to go on with it' : 'send a message to continue it');
  const asks = ext ? [] : chatV.approvals;
  titleAsks = asks.length;
  updateTitle();
  if (!ext && asks.length) convState($('chatState'), 'Waiting for your approval');
  // the state in words first (like the terminal head); 063 G: the permission mode in plain words, model and cost as its hint
  else if (!ext) convState($('chatState'), busy ? HEAD_STATE.working : chatV.open ? (chatV.entries?.length ? HEAD_STATE.idle : 'New conversation') /* 180: no turn yet */ : 'Ended', busy ? null : chatV.open ? [permText(agent, info?.permissionMode), info?.model, info?.costUsd ? cost(info.costUsd, 4) : ''].filter(Boolean).join(' · ') : 'send a message to continue');
  $('chatState').title = !ext && info?.permissionMode ? `Permission mode: ${info.permissionMode}` : '';
  convStop($('chatStopBtn'), chatV.busy && !ext, `Stop ${who}’s answer`);
  $('chatMore').classList.toggle('hidden', !chatMenuItems().length);
  $('chat').classList.toggle('ended', !chatV.open && !busy);
  $('chat').classList.toggle('working', busy);
  // Queueing: allow sending even while busy in Chat (queues follow-up message!)
  $('chatSendBtn').disabled = (ext ? chatV.pending != null : false) || chatV.sending;
  $('chatSendBtn').title = busy && !ext ? 'Queue follow-up message (sent when current turn finishes)' : 'Send (Enter)';
  const to = asst ? 'the Assistant' : who; // 181 (P3-7): the Assistant is not "Claude" to the user
  $('chatInput').placeholder = noChat ? `${who} has no chat here – Continue in Terminal` : foreign && !chatV.takeover ? 'Take over to write here…' : busy && !ext ? `Queue next message for ${to}…` : `Message ${to}…`;
  renderChatQueue();
  $('chat').classList.toggle('asking', asks.length > 0);
  // sub-agent cards (their state comes with every poll, also for turns before `next`) + the running ones' bar
  // every card, the bar and the view from the server's `bg` (an older server: its subagents / shells)
  const sub = { states: bgMap(info), working: busy || !!info?.working, open: (s) => openSub(ext ? { kind: 'ext', dir: chatV.dir, ref: ext.id } : { kind: 'chat', dir: chatV.dir, ref: chatV.id }, s, sub.states), linked: ext ? { kind: 'ext', dir: chatV.dir, agent: ext.agent, id: ext.id } : chatV.id ? { kind: 'chat', dir: chatV.dir, id: chatV.id } : null };
  const sig = JSON.stringify([chatV.entries, chatV.busy, chatV.open, chatV.pending, agent, !!ext, !!info, !!chatV.failed, !!info?.active, asks, [...chatV.deciding], info?.bg || [info?.subagents, info?.shells]]);
  if (sig === chatV.sig) return;
  const log = $('chatLog');
  if (hasSelectionIn(log)) {
    deferredRender.add(() => renderChat());
    return;
  }
  chatV.sig = sig;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const nodes = entryNodes(chatV.entries, chatV.openTools, chatV.dir, sub);
  const shown = chatV.pending != null ? [...chatV.entries, { role: 'user', text: chatV.pending }] : chatV.entries;
  if (chatV.pending != null) nodes.push(h('div', { class: 'msg user pending' }, chatV.pendingAtt?.length ? attNodes(chatV.dir, chatV.pendingAtt) : null, chatV.pending));
  if (asks.length) {
    for (const a of asks) nodes.push(approvalNode(a, who));
    nodes.push(waitRow('Waiting for your approval'));
  } else {
    const wait = workingNode(shown, busy, who);
    if (wait) nodes.push(wait);
  }
  // an empty log says why – still loading (skeleton), a new chat (what to ask), or a session whose messages
  // were not kept (an older chat, or a transcript removed) – not the "ask anything" of a new one
  if (!shown.length && !busy) {
    if (!info && !chatV.failed) nodes.push(chatSkeleton());
    else if (!info) nodes.push(h('div', { class: 'chat-empty dim' }, 'This chat could not be opened.'));
    else if (ext || !chatV.open) nodes.push(h('div', { class: 'chat-empty dim' }, h('b', {}, 'No transcript for this session'), h('br'), `Its messages were not kept${ext ? ' in the transcript' : ''}. A message here continues the same session with ${who}.`));
    else if (asst) nodes.push(h('div', { class: 'chat-empty dim asst-empty' }, h('b', {}, 'Ask about any project'), h('br'), 'What is going on in my sessions? · What did we decide about the login last week? · Tell the session in api to run the tests. – Messages to sessions come back here as drafts: you send, edit or cancel them.'));
    else nodes.push(h('div', { class: 'chat-empty dim' }, `Ask ${who} anything about this project – it can read and change files here. Only the messages are shown; tool calls fold into one line under each answer.`));
  }
  if (ext && !chatV.pending && !foreign && noChat) {
    // no chat mode for this agent – Continue opens the conversation in a terminal (<bin> --resume <id>)
    const ai = agentInfo(rawAgent);
    nodes.push(
      h(
        'div',
        { class: 'chat-meta ext-note' },
        `Started outside domek.sh. ${ai.short} has no chat here – Continue opens this conversation in Terminal (${ai.bin} --resume).`,
        ' ',
        h('button', { type: 'button', class: 'btn small continue-ext', title: `${ai.bin} --resume ${ext.id}`, onclick: () => openTerm('external', `ext-${ai.id}-${ext.id}`) }, I('terminal', 14), 'Continue in Terminal'),
      ),
    );
  } else if (ext && !chatV.pending && !foreign)
    nodes.push(
      h(
        'div',
        { class: 'chat-meta ext-note' },
        `Started outside domek.sh. A message here continues it as a chat (${agentInfo(agent).bin} --resume, ${agentInfo(agent).bypassOnly ? `${who} rules` : 'mode ask: you approve risky actions here'}); the session's own files are not changed.`,
      ),
    );
  if (ext) nodes.push(claudeAliasHint(rawAgent));
  nodes.push(subsBar(sub));
  if (!ext && !chatV.open && chatV.entries.length) nodes.push(convEnd(`Session ended${info?.recap?.state === 'done' ? ' – summary in the history' : info?.recap ? ' – summarizing…' : ''}`));
  fill(log, nodes);
  if (atBottom || chatV.justSent || asks.length > (chatV.askN || 0)) log.scrollTop = log.scrollHeight; // a new question is always in view
  chatV.askN = asks.length;
  chatV.justSent = false;
}
/**
 * 039 e3: a Claude session started with plain `claude` (in iTerm…) – once, a quiet offer of a shell shortcut that
 * starts every next one inside domek (the Mac terminal and the phone share it). Nothing is changed on the computer:
 * the line is shown and copied, the user pastes it into their shell's startup file. × hides it for good (this device).
 */
const ALIAS_HINT_KEY = 'zb.claudeAliasHint';
const CLAUDE_ALIAS_LINE = "alias claude='domek claude'";
function claudeAliasHint(agent) {
  if (agent !== 'claude' || isPhone() || state.screenshot) return null;
  try {
    if (localStorage.getItem(ALIAS_HINT_KEY)) return null;
  } catch {
    return null;
  }
  const box = h(
    'div',
    { class: 'alias-hint', role: 'note' },
    h(
      'div',
      { class: 'alias-hint-txt' },
      h('b', {}, 'Started with plain claude?'),
      ' With this line in your shell’s startup file (~/.zshrc), every new ',
      h('code', {}, 'claude'),
      ' runs inside domek.sh – the same session in your terminal and on the phone, with approvals in Messages. It needs domek serve running; ',
      h('code', {}, 'command claude'),
      ' still starts plain Claude Code.',
    ),
    h('div', { class: 'alias-hint-row' }, h('code', { class: 'alias-hint-line' }, CLAUDE_ALIAS_LINE), h('button', { type: 'button', class: 'btn small alias-copy', onclick: async () => { if (await copyText(CLAUDE_ALIAS_LINE, 'line copied – paste it into ~/.zshrc, then open a new terminal')) try { localStorage.setItem(ALIAS_HINT_KEY, 'copied'); } catch {} } }, I('copy', 14), 'Copy')),
    h('button', { type: 'button', class: 'x alias-hint-x', title: 'Don’t show this again', 'aria-label': 'Don’t show this again', onclick: () => {
      try {
        localStorage.setItem(ALIAS_HINT_KEY, 'dismissed');
      } catch {}
      box.remove();
    } }, I('close', 13)),
  );
  return box;
}
// ----- 063 G: one conversation component – the chat (#chat) and a live session's Messages (#term) share the head,
// the state line in plain words, the bubbles / tools / cards (entryNodes, approvalNode, clarifyCard, subsBar), the
// waiting row, the end note and Stop next to Send; only the data behind them differs (chatV vs term) -----
// the full names from the server's agent list (+ the shell, which is not an agent)
const AGENT_FULL = new Proxy({}, { get: (_, id) => (id === 'shell' ? 'Shell' : typeof id === 'string' && agentKnown(id) ? agentInfo(id).label : undefined), has: (_, id) => id === 'shell' || agentKnown(id) }); // (has: `x in AGENT_FULL`)
/** A session's live state in a head (the sidebar keeps its short STATE_TXT). */
// 151 e2 / 180: the words of every list (zbCalm.sessState) – capitalised for a head; working keeps its …
const HEAD_STATE = new Proxy({}, { get: (_, k) => { const st = typeof k === 'string' ? window.zbCalm?.sessState(k) : null; if (!st) return undefined; return st.key === 'working' ? 'Working…' : st.label[0].toUpperCase() + st.label.slice(1); } });
/** Permission modes in plain words (chat: src/chat.js CHAT_PERMISSION_MODES; automations: config.js; Hermes: rules / yolo). */
const PERM_TXT = {
  ask: 'asks before risky steps',
  default: 'asks before risky steps',
  manual: 'asks before risky steps',
  acceptEdits: 'edits files without asking',
  auto: 'decides what to ask',
  plan: 'plans only, no changes',
  dontAsk: 'only pre-allowed tools',
  bypassPermissions: 'never asks',
};
const permText = (agent, mode) => (agentInfo(agent).bypassOnly ? (mode === 'yolo' || mode === 'bypassPermissions' ? 'never asks (yolo)' : `${agentInfo(agent).short} rules`) : PERM_TXT[mode] || mode || '');
/** The head's title: the agent's avatar + the session's name (+ small marks after it). */
function convTitle(el, agent, title, extra = []) {
  fill(el, h('span', { class: `agent-tag agent-${agent}`, title: AGENT_FULL[agent] || agent }, agentIcon(agent)), h('span', { class: 'tt-name' }, title), ...extra);
}
/** The head's state: the state in words, a quieter hint after "–" (hidden on a phone). */
function convState(el, main, hint = null) {
  fill(el, main || '', hint ? h('span', { class: 'st-hint' }, ` – ${hint}`) : null);
}
/** Dots + "Waiting for your approval…" under the approval cards. */
// 180 (P2-4): typing dots only while the agent works – a session waiting for you shows a still mark
const waitRow = (text) => h('div', { class: 'chat-wait asking', role: 'status', 'aria-label': 'Waiting for your approval' }, h('div', { class: 'chat-step' }, I('pause', 13), ' ', text));
/** The last line of an ended conversation. */
const convEnd = (text) => h('div', { class: 'chat-meta muted conv-end' }, text);
/** Stop next to Send: shown while the agent works (or waits on a card). */
function convStop(btn, show, title) {
  btn.classList.toggle('hidden', !show);
  btn.title = title;
  btn.setAttribute('aria-label', title);
}
/**
 * the card above the field of an external session that is open in a terminal outside domek.sh (Terminal.app,
 * iTerm…). domek.sh cannot type into that terminal: the card says so and how to get a shared session (`domek claude`),
 * and offers "Take over here" – a separate continuation (--resume) that the terminal does not see, confirmed here
 * first (also when Send is pressed before). Three steps: info → confirm → taken over (the next message continues it).
 */
function renderChatNotice(foreign, agent) {
  const el = $('chatNotice');
  const C = chatV;
  const step = !foreign || C.pending != null ? null : C.takeover ? 'taken' : C.confirm ? 'confirm' : 'info';
  const sig = JSON.stringify([C.dir, C.ext?.id || C.id, step, agent, !!C.busy, !!$('chatInput').value.trim()]); // #chatNotice is shared by every chat
  if (el._sig === sig) return;
  el._sig = sig;
  el.classList.toggle('hidden', !step);
  if (!step) return fill(el, null);
  const cmd = `domek ${chatAgent(agent)}`;
  const who = AGENT_NAME[agent] || agentInfo(agent).short;

  const mac = IS_MAC ? 'your Mac' : 'your computer';
  const card = (cls, icon, head, text, actions) => h('div', { class: `cn-card ${cls}` }, h('div', { class: 'cn-head' }, I(icon, 15), head), h('div', { class: 'cn-text' }, ...text), actions ? h('div', { class: 'cn-actions' }, ...actions) : null);
  const take = (send) => {
    C.confirm = false;
    C.takeover = true;
    renderChat();
    if (send && $('chatInput').value.trim()) chatSendNow();
    else $('chatInput').focus();
  };
  // an agent with no chat here (Antigravity) cannot be taken over as a chat – it goes on in its own terminal
  if (agentKnown(agent) && !agentInfo(agent).continueAsChat) {
    const ai = agentInfo(agent);
    return fill(
      el,
      card('warn', 'terminal', C.busy ? `${who} is working in a terminal outside domek.sh` : 'Open in a terminal outside domek.sh', [
        `This ${who} conversation is running in a terminal on `,
        IS_MAC ? 'your Mac' : 'your computer',
        `, outside domek.sh – messages from here cannot reach it, and ${who} has no chat here. Write to it in that terminal; once it is closed there, Continue in Terminal opens it here (`,
        h('code', {}, `${ai.bin} --resume`),
        ').',
      ]),
    );
  }
  if (step === 'info')
    return fill(
      el,
      card(
        'warn',
        'terminal',
        C.busy ? `${who} is working in a terminal outside domek.sh` : 'Open in a terminal outside domek.sh',
        ['This session is running in a terminal on ', mac, ', outside domek.sh – messages from here cannot reach that terminal. To write to a session from your phone too, start it with ', h('code', {}, cmd), ' in the terminal.'],
        [h('button', { class: 'btn small cn-take', type: 'button', onclick: () => ((C.confirm = true), renderChat()) }, 'Take over here')],
      ),
    );
  if (step === 'confirm') {
    const withText = !!$('chatInput').value.trim();
    return fill(
      el,
      card(
        'warn',
        'warning',
        'Take over this session here?',
        [`A message here starts a separate continuation of it (${agent} --resume). The terminal on `, mac, ` will not see it, and both copies can change the same files${C.busy ? ' – the terminal copy is working right now' : ''}.`],
        [h('button', { class: 'btn ghost small', type: 'button', onclick: () => ((C.confirm = false), renderChat()) }, 'Cancel'), h('button', { class: 'btn primary small cn-confirm', type: 'button', onclick: () => take(true) }, withText ? 'Take over and send' : 'Take over')],
      ),
    );
  }
  return fill(el, card('info', 'info', 'Taken over here', ['Your next message starts a separate continuation of this session. The terminal on ', mac, ' will not see it.'], [h('button', { class: 'btn ghost small', type: 'button', onclick: () => ((C.takeover = false), renderChat()) }, 'Undo')]));
}
/**
 * A question of mode "ask" (src/approve.js describe: title, detail, extra, file): "Claude wants to use: Bash" + the
 * command / file and change, with Approve · Deny · Always in this session. Text only via text nodes.
 */
function approvalNode(a, who, { busy = chatV.deciding.has(a.id), onDecide = decideNow, scope = 'chat' } = {}) {
  const bash = /^bash$/i.test(a.tool);
  const btn = (label, decision, cls, title) => h('button', { class: `btn ${cls}`, disabled: busy, title, onclick: () => onDecide(a.id, decision) }, label);
  return h(
    'div',
    { class: 'approval', role: 'group', 'aria-label': `${who} wants to use ${a.tool}` },
    h('div', { class: 'approval-head' }, `${who} wants to use: `, h('b', {}, a.title || a.tool)),
    a.detail ? h(a.file ? 'div' : 'pre', { class: a.file ? 'approval-file' : 'approval-cmd' }, a.detail) : null,
    a.extra ? h('pre', { class: 'approval-extra' }, a.extra) : null,
    a.note ? h('div', { class: 'approval-note' }, a.note) : null,
    h(
      'div',
      { class: 'approval-btns' },
      btn('Approve', 'allow', 'primary', 'allow this once'),
      btn('Deny', 'deny', 'danger', `${who} is told you refused`),
      btn('Always in this session', 'always', '', bash ? `allow this exact command for the rest of this ${scope}` : `allow ${a.tool} for the rest of this ${scope}`),
    ),
  );
}
async function decideNow(requestId, decision) {
  const C = chatV;
  const { dir, id } = C;
  if (!id || C.deciding.has(requestId)) return;
  C.deciding.add(requestId);
  renderChat();
  let r;
  try {
    r = await window.ccs.chatDecide(dir, id, requestId, decision);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    C.deciding.delete(requestId);
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  }
  refresh(); // the Inbox count, the amber glow
  if (chatV !== C) return;
  await chatPoll();
}
/** Chat entries (src/chat.js chatEntries) → bubbles; consecutive tool calls fold into one line. */
// sub: (047) { states: Map tool_use id → sub-agent state, open(state) } – an Agent / Task call is a card, not a tool line
function entryNodes(entries, openTools, dir = null, sub = null) {
  const nodes = [];
  let tools = [];
  let toolKey = 0;
  const flush = () => {
    if (tools.length) nodes.push(toolGroup(tools, toolKey, openTools, dir));
    tools = [];
  };
  let lastUserText = '';
  entries.forEach((e, i) => {
    if (e.type === 'tool' && (e.shell?.id || e.cron?.id)) {
      // a background command (Bash run_in_background) – a card like a sub-agent's, its output in the same view
      // a Monitor (e.shell kind monitor) and a session cron job (e.cron) – the same card
      flush();
      nodes.push(bgCard(e, sub));
      return;
    }
    if (e.type === 'tool' && e.agent?.id) {
      flush();
      // Hermes's delegate_task with several tasks – a card per task (ids "<call>#<i>")
      if (Array.isArray(e.agent.tasks) && e.agent.tasks.length) for (const t of e.agent.tasks) nodes.push(bgCard({ ...e, agent: { ...e.agent, ...t } }, sub));
      else nodes.push(bgCard(e, sub));
      return;
    }
    if (e.type === 'tool') {
      if (!tools.length) toolKey = i;
      tools.push(e);
      return;
    }
    flush();
    if (e.role === 'user') {
      lastUserText = String(e.text || '');
      nodes.push(h('div', { class: `msg user${e.attachments?.length ? ' with-att' : ''}${e.from === 'assistant' ? ' from-asst' : ''}` }, e.from === 'assistant' ? h('span', { class: 'from-asst-tag', title: 'Written by the Assistant, sent by you from its draft' }, I('sparkle', 11), 'from Assistant') : null, e.attachments?.length ? attNodes(dir, e.attachments) : null, userTextNodes(e, dir)));
    } else if (e.type === 'files' && e.files?.length)
      // files of the turn (022): the outbox ("created") and files written / edited by the agent
      nodes.push(h('div', { class: 'ftiles msg-files' }, e.files.map((f) => fileTile({ dir, path: f.path }, { name: f.name || f.path.split('/').pop(), size: f.size, kind: f.kind, label: f.source === 'outbox' ? 'created' : 'edited' }))));
    else if (e.role === 'assistant') {
      const copyBtn = h('button', { type: 'button', class: 'msg-copy', title: 'Copy message', onclick: (ev) => copyStr(e.text || '', ev.currentTarget) }, I('copy', 12), 'Copy');
      nodes.push(h('div', { class: 'msg assistant' }, md(e.text, dir, sub?.linked || null), sub?.linked ? linkedThumbs(sub.linked, e.text) : null, h('div', { class: 'msg-acts' }, copyBtn)));
    } else if (e.type === 'result') {
      const retry = !e.ok && lastUserText ? h('button', { type: 'button', class: 'btn ghost tiny msg-retry', onclick: () => {
        const el = !$('chat').classList.contains('hidden') ? $('chatInput') : $('termInput');
        if (el) {
          el.value = lastUserText;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.focus();
        }
      } }, I('refresh', 12), 'Retry') : null;
      nodes.push(h('div', { class: `chat-meta${e.ok ? '' : ' err'}` }, e.ok ? mark('check', `${dur(e.durationMs) || ''}${e.costUsd != null ? ` · ${cost(e.costUsd, 4)}` : ''}`) : mark('error', e.error || 'error'), retry));
    } else if (e.type === 'mark' && e.kind === 'compact') {
      // Claude Code's summary of a compacted conversation – a thin separator, the summary folded under it
      const key = `compact:${i}`;
      const summary = e.text.replace(/^\s*This session is being continued from a previous conversation[^\n]*\n*/i, '').trim();
      nodes.push(
        h(
          'details',
          { class: 'chat-compact', open: openTools.has(key), ontoggle: (ev) => (ev.target.open ? openTools.add(key) : openTools.delete(key)) },
          h('summary', { title: 'Claude Code compacted the conversation – show its summary' }, h('span', { class: 'cc-line', 'aria-hidden': 'true' }), h('span', { class: 'cc-label' }, 'Conversation compacted'), h('span', { class: 'cc-line', 'aria-hidden': 'true' })),
          summary ? h('div', { class: 'cc-body' }, md(summary, dir)) : null,
        ),
      );
    } else if (e.type === 'mark' && e.kind === 'session') {
      // 179: the terminal went on in another conversation (/clear, /resume) – what came before stays above
      nodes.push(h('div', { class: 'chat-compact chat-newconv', role: 'separator', title: 'Claude Code started a new conversation in this terminal – the earlier one is above' }, h('span', { class: 'cc-line', 'aria-hidden': 'true' }), h('span', { class: 'cc-label' }, e.text || 'New conversation'), h('span', { class: 'cc-line', 'aria-hidden': 'true' })));
    } else if (e.type === 'mark' && e.kind === 'branch') {
      // 185 e2: a branch – the parent's conversation up to the branch is above; this session's own messages below
      nodes.push(h('div', { class: 'chat-compact chat-newconv chat-branch', role: 'separator', title: 'This session is a branch – above: its parent’s conversation up to the branch (later messages of the parent are not shown)' }, h('span', { class: 'cc-line', 'aria-hidden': 'true' }), h('span', { class: 'cc-label' }, e.text || 'Branched'), h('span', { class: 'cc-line', 'aria-hidden': 'true' })));
    } else if (e.type === 'mark') nodes.push(h('div', { class: 'chat-meta chat-interrupted', title: e.text }, 'interrupted'));
    else if (e.type === 'note' && e.kind === 'hint') nodes.push(h('div', { class: 'chat-meta hint-note', role: 'note' }, h('span', { class: 'hint-ic', 'aria-hidden': 'true' }, 'i'), h('span', {}, e.text)));
    else if (e.type === 'note') nodes.push(h('div', { class: `chat-meta ${e.kind === 'stopped' ? 'muted' : 'err'}` }, e.kind === 'stopped' ? 'stopped' : e.text));
  });
  flush();
  return nodes;
}
// ----- 047: sub-agents in Messages – a card per Agent / Task call, the running ones in a bar, a read-only view -----
// one model for every kind and harness – the server's `bg` (src/bg/index.js bgPublic): one card, one bar and one
// view drawn from it alone; the page never guesses "running" (D10).
const SUB_STATE = { running: 'working', waiting: 'waiting on background work', done: 'done', error: 'failed', stopped: 'stopped', unknown: 'no news – state unknown', scheduled: 'scheduled' };
const SHELL_STATE = { running: 'running', waiting: 'running', done: 'finished', error: 'failed', stopped: 'stopped', unknown: 'no news – state unknown', scheduled: 'scheduled' };
/** A task that is still at work (waiting on its own background work counts – 109). */
const bgActive = (s) => s?.state === 'running' || s?.state === 'waiting';
const isShell = (s) => s?.kind === 'shell' || s?.kind === 'process'; // a Hermes background process draws as one
const MONITOR_STATE = { running: 'watching', waiting: 'watching', done: 'ended', error: 'failed', stopped: 'stopped', unknown: 'no news – state unknown' };
const CRON_STATE = { scheduled: 'scheduled', running: 'scheduled', done: 'ended', error: 'failed', stopped: 'stopped', unknown: 'no news – state unknown' };
/** "4:38" (today) / "Dec 6 4:38" – a card's fixed time (never a ticking one). */
function bgClock(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${t}`;
}
/** A server from before 135 e3: its `subagents` (047) / `shells` (133) cards → tasks of the same shape as `bg`. */
function legacyBg(subagents, shells) {
  const sub = (Array.isArray(subagents) ? subagents : []).filter((s) => s && typeof s.id === 'string').map((s) => ({ ...s, key: s.id, kind: 'subagent', anchor: s.id, aliases: [], state: s.waiting && s.state === 'running' ? 'waiting' : s.state || 'unknown', view: s.agentId || null }));
  const sh = (Array.isArray(shells) ? shells : []).filter((s) => s && typeof s.id === 'string').map((s) => ({ ...s, key: s.id, kind: 'shell', anchor: s.id, aliases: [], state: s.state || 'unknown', view: s.agentId || null }));
  return [...sub, ...sh];
}
/** The tasks of a response (`bg`, or an older server's cards) → Map tool_use id (anchor and aliases) → task. */
function bgMap(r) {
  const list = Array.isArray(r?.bg) ? r.bg : legacyBg(r?.subagents, r?.shells);
  const m = new Map();
  for (const t of list) if (t && typeof t === 'object') for (const id of [t.anchor, ...(Array.isArray(t.aliases) ? t.aliases : [])]) if (typeof id === 'string' && id && !m.has(id)) m.set(id, t);
  return m;
}
/** Every task of a map once (aliases point at the same one). */
const bgList = (states) => [...new Set(states?.values() || [])];
/**
 * The task of a card: the server's (by its tool_use id), else only what the tool call itself proves – a failed call, a
 * foreground call answered, one still pending while the session is at work; anything else is "unknown" (D10).
 */
function bgOf(e, sub) {
  const shell = !!e.shell?.id;
  const cron = !shell && !!e.cron?.id;
  const id = shell ? e.shell.id : cron ? e.cron.id : e.agent.id;
  const s = sub?.states?.get(id);
  if (s) return s;
  const state = e.ok === false ? 'error' : !shell && !cron && e.ok && !e.agent.background ? 'done' : e.ok == null && sub?.working ? 'running' : 'unknown';
  if (cron) return { key: id, kind: 'cron', anchor: id, type: 'cron', description: e.cron.prompt || '', command: e.cron.cron || '', schedule: e.cron.schedule || '', fires: 0, state, endless: true, startedAt: e.cron.startedAt || null, endedAt: null, view: null };
  return shell
    ? { key: id, kind: e.shell.kind === 'monitor' ? 'monitor' : 'shell', anchor: id, type: 'shell', description: e.shell.description, command: e.shell.command, state, endless: !!e.shell.persistent, exitCode: null, startedAt: e.shell.startedAt || null, endedAt: null, view: null }
    : { key: id, kind: 'subagent', anchor: id, type: e.agent.type, description: e.agent.description, state, steps: null, startedAt: null, endedAt: null, view: null };
}
function subTime(s) {
  const a = Date.parse(s.startedAt || '');
  if (!a) return '';
  // an ended one without a known end has no length (never "0s")
  if (!bgActive(s) && !Date.parse(s.endedAt || '')) return '';
  const b = bgActive(s) ? Date.now() : Date.parse(s.endedAt || '');
  return dur(Math.max(0, b - a));
}
/** A card's state line: "working · 3 steps · 1m 2s", "failed · exit code 1 · 4s" (a view's d: waiting as a flag). */
function bgMetaText(s) {
  const st = s.waiting && s.state === 'running' ? 'waiting' : s.state;
  // a Monitor "watching · until 4:38" / "ended"; a cron job "scheduled · Every 10 minutes · fired 3× · last 4:12"
  if (s.kind === 'monitor') return [MONITOR_STATE[st] || st, bgActive(s) ? (s.endless ? 'no time limit' : s.expiresAt ? `until ${bgClock(s.expiresAt)}` : '') : '', st === 'unknown' ? '' : subTime(s)].filter(Boolean).join(' · ');
  if (s.kind === 'cron') return [CRON_STATE[st] || st, s.fires ? `ran ${s.fires}×` : 'not run yet', s.lastFireAt ? `last ${bgClock(s.lastFireAt)}` : ''].filter(Boolean).join(' · ');
  if (isShell(s)) return [SHELL_STATE[st] || st, s.exitCode != null && !bgActive(s) ? `exit code ${s.exitCode}` : '', st === 'unknown' ? '' : subTime(s)].filter(Boolean).join(' · ');
  return [SUB_STATE[st] || st, s.steps != null ? `${s.steps} ${s.steps === 1 ? 'step' : 'steps'}` : '', st === 'unknown' ? '' : subTime(s)].filter(Boolean).join(' · ');
}
/** A whole second while something runs – the cards' "working · 3m 12s" ticks with the polls. */
const subTick = (states) => (bgList(states).some(bgActive) ? Math.floor(Date.now() / 1000) : 0);
const bgIcon = (s) => (bgActive(s) ? h('span', { class: 'ac-spin' }) : s.state === 'unknown' ? h('b', { class: 'ac-q' }, '?') : I(s.state === 'done' ? 'check' : s.state === 'error' ? 'error' : s.state === 'scheduled' ? 'clock' : 'stop', 13));
/** One card for every kind of background task (sub-agent 047, background command 133; Monitor / cron: e3b). */
function bgCard(e, sub) {
  const s = bgOf(e, sub);
  const mon = s.kind === 'monitor';
  const cron = s.kind === 'cron';
  const shell = isShell(s) || mon;
  const can = !!(sub?.open && s.view);
  const cmd = shell || cron ? String(s.command || e.shell?.command || e.cron?.cron || '') : '';
  const title = cron
    ? `A cron job of this session${cmd ? ` (${cmd})` : ''} – each run sends its prompt to the agent\n${String(s.description || '').slice(0, 300)}`
    : shell
      ? (can ? `Show the output of this ${mon ? 'monitor' : 'command'}\n${cmd.slice(0, 300)}` : cmd.slice(0, 300))
      : can ? 'Show what this subagent is doing' : s.state === 'unknown' ? 'domek.sh has no news of this subagent' : 'Nothing to show for this subagent yet';
  const st = s.state === 'waiting' ? 'running st-waiting' : s.state;
  const kind = cron ? 'Scheduled' : mon ? 'Monitor' : shell ? 'Background' : 'Subagent';
  const head = cron ? s.schedule || cmd || 'cron job' : shell ? s.description || cmd.slice(0, 80) || 'command' : s.type || 'agent';
  const top = h('span', { class: 'ac-top' }, h('span', { class: 'ac-kind' }, kind), h('b', {}, head));
  const desc = cron ? (s.description ? h('span', { class: 'ac-desc' }, String(s.description).slice(0, 200)) : null) : shell ? (cmd && s.description !== cmd ? h('code', { class: 'ac-desc ac-cmd' }, cmd.replace(/\s+/g, ' ').slice(0, 200)) : null) : s.description ? h('span', { class: 'ac-desc' }, s.description) : null;
  return h(
    'button',
    { type: 'button', class: `agent-card${shell || cron ? ' shell-card' : ''}${mon ? ' mon-card' : ''}${cron ? ' cron-card' : ''} st-${st}`, disabled: !can, title, onclick: can ? () => sub.open(s) : null },
    h('span', { class: 'ac-ic', 'aria-hidden': 'true' }, bgIcon(s)),
    h('span', { class: 'ac-body' }, top, desc, h('span', { class: 'ac-meta' }, bgMetaText(s))),
    can ? h('span', { class: 'ac-go', 'aria-hidden': 'true' }, I('chevron-right', 14)) : null,
  );
}
/**
 * "Subagents: 2 running" / "Background: 2 shells · 1 subagent running · 1 waiting" at the bottom of Messages (sticky) –
 * a chip per active one opens its view. Endless tasks (cron, a persistent Monitor) never count as running.
 */
function subsBar(sub) {
  const all = bgList(sub?.states);
  if (!all.length) return null;
  const run = all.filter((s) => bgActive(s) && !s.endless);
  const failed = all.filter((s) => s.state === 'error');
  if (!run.length && !failed.length) return null;
  const show = run.length ? run : failed;
  const sh = show.filter(isShell).length;
  const mo = show.filter((s) => s.kind === 'monitor').length; // a Monitor with a time limit
  const ag = show.length - sh - mo;
  const parts = [sh ? plural(sh, 'shell', 'shells') : '', mo ? plural(mo, 'monitor', 'monitors') : '', ag && (sh || mo) ? plural(ag, 'subagent', 'subagents') : ''].filter(Boolean);
  const what = !sh && !mo ? `Subagents: ${ag}` : `Background: ${parts.join(' · ')}`;
  const wait = run.filter((s) => s.state === 'waiting').length;
  let label = !run.length ? `${what} failed` : !wait ? `${what} running` : wait === run.length ? `${what} waiting on background work` : `${what} running · ${wait} waiting`;
  // 179: the turn is over, but work goes on in the background – said plainly, so a quiet chat is not read as "done"
  if (run.length && !wait && sub && sub.working === false) label = `Working in background: ${!sh && !mo ? plural(ag, 'agent', 'agents') : parts.join(' · ')}`;
  return h(
    'div',
    { class: `subs-bar${!run.length && failed.length ? ' has-err' : ''}`, role: 'status' },
    h('span', { class: 'sb-lbl' }, run.length ? h('span', { class: 'ac-spin' }) : I('error', 13), label),
    h('span', { class: 'sb-chips' }, show.map((s) => h('button', { type: 'button', class: `sb-chip st-${s.state}${isShell(s) || s.kind === 'monitor' ? ' sb-shell' : ''}`, disabled: !s.view || !sub.open, title: isShell(s) || s.kind === 'monitor' ? s.command || s.description : s.description || s.type, onclick: () => sub.open(s) }, isShell(s) ? h('b', {}, '$') : s.kind === 'monitor' ? h('b', {}, 'monitor') : h('b', {}, s.type || 'agent'), s.description ? ` ${s.description}` : ''))),
  );
}
// the view of one sub-agent: over Messages of its session (#term / #chat), refreshed while it works; read-only
// src: { kind:'pty', id, dir } (a live terminal) · { kind:'chat'|'ext', dir, ref } (a chat / an external session)
const subV = { open: false, src: null, agentId: null, stack: [], siblings: [], data: null, openTools: new Set(), timer: 0, gen: 0, sig: '', fresh: false };
function openSub(src, s, siblingMap = null) {
  if (!s?.view) return;
  let el = $('subView');
  if (!el) el = h('div', { id: 'subView', class: 'sub-view hidden', role: 'dialog', 'aria-label': 'Subagent', tabindex: '-1', onkeydown: (e) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), subBack()) });
  const host = $(src.kind === 'pty' ? 'term' : 'chat');
  if (el.parentNode !== host) host.append(el);
  subV.open = true;
  subV.src = src;
  subV.stack = [];
  subV.siblings = siblingMap ? bgList(siblingMap).filter((x) => x.view) : [];
  el.classList.remove('hidden');
  document.body.classList.add('with-sub');
  showSubId(s.view, s);
  if (!coarse()) el.focus({ preventScroll: true });
}
function showSubId(agentId, known = null) {
  clearTimeout(subV.timer);
  subV.gen++;
  subV.agentId = agentId;
  subV.data = known ? { ok: true, ...known, entries: null } : null;
  subV.openTools = new Set();
  subV.sig = '';
  subV.fresh = true;
  renderSub();
  subPoll();
}
function closeSub() {
  if (!subV.open) return;
  clearTimeout(subV.timer);
  subV.gen++;
  subV.open = false;
  subV.stack = [];
  subV.data = null;
  $('subView')?.classList.add('hidden');
  document.body.classList.remove('with-sub');
}
/** ‹ in the view: back to the sub-agent that started this one, or to Messages. */
function subBack() {
  if (subV.stack.length) showSubId(subV.stack.pop());
  else closeSub();
}
async function subPoll() {
  clearTimeout(subV.timer);
  if (!subV.open) return;
  const { src, agentId } = subV;
  const gen = ++subV.gen;
  let r;
  try {
    const call = src.kind === 'pty' ? window.ccs.ptySubagent?.(src.id, agentId) : window.ccs.subagentThread?.(src.dir, src.kind, src.ref, agentId);
    // a server from before 047 never answers pty:subagent – no endless wait
    r = call ? await Promise.race([call, new Promise((res) => setTimeout(() => res({ ok: false, error: 'No answer – this server may be older than the subagent view.', transient: true }), 10000))]) : { ok: false, error: 'This server cannot show subagents yet.' };
  } catch (e) {
    r = { ok: false, error: e.message, transient: true };
  }
  if (!subV.open || gen !== subV.gen) return;
  if (!r) r = { ok: false, error: 'The session has ended.' };
  if (r.ok || !subV.data?.entries) subV.data = r.ok ? r : { ...(subV.data || {}), ok: false, error: r.error };
  renderSub();
  if ((subV.data?.ok && subV.data.state === 'running') || r.transient) subV.timer = setTimeout(subPoll, 1500);
}
function renderSub() {
  const el = $('subView');
  if (!el || !subV.open) return;
  const d = subV.data;
  const states = bgMap(d);
  const shell = isShell(d) || /^shell:/.test(subV.agentId || '');
  const sig = JSON.stringify([subV.agentId, d, subV.stack.length, bgActive(d) ? Math.floor(Date.now() / 1000) : 0, subTick(states)]);
  if (sig === subV.sig) return;
  const old = el.querySelector('.sub-log');
  if (old && hasSelectionIn(old)) {
    deferredRender.add(() => renderSub());
    return;
  }
  subV.sig = sig;
  const atBottom = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 80;
  const top = old ? old.scrollTop : 0;
  const running = bgActive(d);
  const nested = { states, working: running, open: (s) => (subV.stack.push(subV.agentId), showSubId(s.view, s)) };
  const sibs = !subV.stack.length && subV.siblings.length > 1
    ? h(
        'div',
        { class: 'sub-sibs', role: 'tablist', 'aria-label': 'Subagents' },
        subV.siblings.map((s) => h('button', { type: 'button', role: 'tab', class: `sub-sib${s.view === subV.agentId ? ' on' : ''} st-${s.state}`, onclick: () => s.view !== subV.agentId && showSubId(s.view, s) }, isShell(s) ? '$' : s.kind === 'monitor' ? 'monitor' : s.type || 'agent', s.description ? `${isShell(s) ? ' ' : ' · '}${s.description.slice(0, 22)}` : '')),
      )
    : null;
  const head = h(
    'div',
    { class: 'term-head sub-head' },
    h('button', { type: 'button', class: 'back-btn sub-back', title: 'Back', 'aria-label': 'Back', onclick: subBack }, h('span', { class: 'chev', 'aria-hidden': 'true' }), h('span', { class: 'back-lbl' }, subV.stack.length ? `Parent (${subV.stack.length})` : 'Messages')),
    h('span', { class: 'term-dot' }),
    shell ? h('span', { class: 'term-title' }, d?.kind === 'monitor' ? 'Monitor' : 'Background command') :h('span', { class: 'term-title' }, h('span', { class: 'sub-kind' }, 'Subagent'), ` ${d?.type || ''}`),
    h('span', { class: 'term-state' }, d?.state ? bgMetaText(shell ? { ...d, kind: d.kind === 'monitor' ? 'monitor' : 'shell' } : d) : ''),
    h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'x sub-x', title: 'Close', 'aria-label': 'Close', onclick: closeSub }, I('close')),
  );
  const body = [];
  if (d?.description) body.push(h('div', { class: 'sub-desc' }, d.description));
  if (!d || (d.ok && !d.entries)) body.push(chatSkeleton());
  else if (!d.ok) body.push(h('div', { class: 'chat-empty dim' }, d.error || (shell ? 'This command cannot be shown.' : 'This subagent cannot be shown.')));
  else if (shell) {
    // the command and the last lines of its output (text nodes only), refreshed while it runs
    if (d.command) body.push(h('div', { class: 'shell-sec' }, h('div', { class: 'shell-lbl' }, 'Command'), h('pre', { class: 'shell-cmd' }, d.command)));
    const out = d.output;
    body.push(
      h(
        'div',
        { class: 'shell-sec shell-out-sec' },
        h('div', { class: 'shell-lbl' }, out?.truncated ? 'Output – last lines' : 'Output', out?.modifiedAt && running ? h('span', { class: 'dim' }, ` · last written ${since(out.modifiedAt)} ago`) : null),
        out?.text ? h('pre', { class: 'shell-out' }, out.text) : h('div', { class: 'chat-empty dim shell-none' }, d.outputNote || 'No output.'),
      ),
    );
    body.push(h('div', { class: 'term-hint dim small' }, running ? 'Read-only – refreshed while it runs; the agent is told when it ends.' : 'Read-only view of this command.'));
  } else {
    body.push(...entryNodes(d.entries, subV.openTools, subV.src?.dir || null, nested));
    const wait = workingNode(d.entries, running, d.type || 'Subagent');
    if (wait) body.push(wait);
    body.push(h('div', { class: 'term-hint dim small' }, running ? 'Read-only – refreshed while it works; it reports back to the main session when done.' : 'Read-only view of this subagent.'));
    const bar = subsBar(nested);
    if (bar) body.push(bar);
  }
  fill(el, head, sibs, h('div', { class: 'chat-log sub-log' }, body));
  el.classList.toggle('working', running);
  const log = el.querySelector('.sub-log');
  if (subV.fresh && d?.entries) {
    log.scrollTop = running ? log.scrollHeight : 0;
    subV.fresh = false;
  } else log.scrollTop = atBottom && running ? log.scrollHeight : top;
}

/**
 * A user's text in a bubble (044, 134): "[Image #N]" (Claude Code), "[Image N]" and paths of uploaded images become
 * an "Image N" chip; paths of any other uploaded files become a clickable file chip – a tap opens the preview tab.
 */
function userTextNodes(e, dir) {
  const parts = window.ccsTermKit.imageParts(e.text, e.images);
  if (!parts.some((p) => p.image || p.file)) return e.text;
  let k = 0;
  // Claude Code may name its own copy as the source: then the file this device sent under that number
  const sentByN = dir && dir === term?.dir ? term.imgByN : null;
  return h('span', {}, parts.map((p) => {
    if (p.file) {
      const rel = window.ccsTermKit.uploadRelPath(p.path, dir);
      const name = p.name || p.path.split('/').pop();
      return h('button', { class: 'img-ref file-ref', type: 'button', title: p.path || name, disabled: !rel, onclick: rel ? () => openFileTab(dir, rel) : null }, kindIc(fileKindOf(name)), h('span', {}, name));
    }
    if (!p.image) return p.text;
    k++;
    let rel = window.ccsTermKit.uploadRelPath(p.path, dir);
    if (!rel && p.n != null && sentByN?.[p.n]) {
      p = { ...p, path: sentByN[p.n] };
      rel = window.ccsTermKit.uploadRelPath(p.path, dir);
    }
    const label = `Image ${p.n ?? k}`;
    return h('button', { class: 'img-ref', type: 'button', title: rel ? `${label} – ${rel.split('/').pop()}` : p.path || label, disabled: !rel, onclick: rel ? () => openFileTab(dir, rel) : null }, I('image', 13), h('span', {}, label));
  }));
}
// ----- chat attachments (022 e3): 📎 / drop / paste → uploaded at once into .domek/uploads/<chat>/ -----
const ATT_MAX = 10;
const ATT_BYTES = 25 * 1024 * 1024;
/** Attachments in a bubble: images as thumbnails, other files as a chip; a click opens the preview tab. */
function attNodes(dir, list) {
  return h(
    'div',
    { class: 'att-row' },
    list.map((f) => {
      const kind = f.kind && f.kind !== 'file' ? f.kind : fileKindOf(f.name || f.path || '');
      const open = dir && f.path ? () => openFileTab(dir, f.path) : null;
      if (kind === 'image' && dir && f.path) return h('button', { class: 'att-img', type: 'button', title: f.name, onclick: open }, thumbNode({ dir, path: f.path }, f.name, 'att-thumb'));
      return h('button', { class: 'att-chip', type: 'button', title: f.name, disabled: !open, onclick: open }, kindIc(kind), h('span', { class: 'att-name' }, f.name), f.size != null ? h('span', { class: 'att-size' }, fmtSize(f.size)) : null);
    }),
  );
}
// ----- 138: files an agent linked in Messages (file:// links, absolute / ~/ paths – also outside the project) -----
// The server serves such a file only when its path was linked in an agent message of the session (ls: { kind:
// 'chat' | 'ext' | 'pty', dir, id, agent? }), see src/linked-files.js. A link opens the preview tab; images and SVG
// also get thumbnails under the message, a tap = full screen with zoom (lightbox).
const LINK_IMG = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
const lsKey = (ls) => [ls.kind, ls.dir || '', ls.agent || '', ls.id].join('|');
const linkSt = new Map(); // `<session>|<path>` → { ok, kind, size } / { ok: false, error } (or its Promise)
function linkedStat(ls, p) {
  const k = `${lsKey(ls)}|${p}`;
  if (linkSt.has(k)) return linkSt.get(k);
  const pr = Promise.resolve()
    .then(() => (window.ccs.linkedFile ? window.ccs.linkedFile(ls, p, { head: true }) : { ok: false, error: 'not supported here' }))
    .catch((e) => ({ ok: false, error: e.message }))
    .then((r) => {
      const v = r?.ok ? { ok: true, kind: r.kind, size: r.size } : { ok: false, error: r?.error || 'not available' };
      linkSt.set(k, v);
      if (!v.ok) setTimeout(() => linkSt.get(k) === v && linkSt.delete(k), 15000); // the agent may still write it
      return v;
    });
  linkSt.set(k, pr);
  return pr;
}
const whenSt = (v, fn) => (v instanceof Promise ? v.then(fn) : fn(v));
function linkedImgSrc(ls, p) {
  const key = `l:${lsKey(ls)}|${p}`;
  if (thumbs.has(key)) return thumbs.get(key);
  if (window.ccs.linkedUrl) {
    const u = window.ccs.linkedUrl(ls, p);
    thumbs.set(key, u);
    return u;
  }
  const pr = (window.ccs.linkedData ? window.ccs.linkedData(ls, p).then((r) => (r?.ok ? r.url : null)) : Promise.resolve(null)).catch(() => null).then((s) => (thumbs.set(key, s), s));
  thumbs.set(key, pr);
  return pr;
}
const openLinkedTab = (ls, p) => openFresh({ type: 'file', dir: ls.dir || state.dir || '', path: p, linked: ls, title: p.split('/').pop() });
/** A link to a local file in a message: opens the preview tab; greyed out with the reason when it is not available. */
function linkedLink(ls, x) {
  const label = x.t === 'code' ? h('code', {}, x.text) : x.text;
  if (!ls) return x.t === 'code' ? label : h('span', { class: 'md-flink off', title: x.path }, x.text);
  const btn = h('button', { type: 'button', class: `md-flink${x.t === 'code' ? ' code' : ''}`, title: x.path, 'data-path': x.path, onclick: () => openLinkedTab(ls, x.path) }, label);
  // a path in a code span or bare in the text (e.g. "/api/users.json" in prose) is a link only once the file is there
  const bare = x.t === 'code' || x.text === x.path || /^file:/i.test(x.text);
  if (bare && !/^file:/i.test(x.text)) {
    const plain = x.t === 'code' ? h('code', {}, x.text) : h('span', {}, x.text);
    const st = linkedStat(ls, x.path);
    if (!(st instanceof Promise)) return st?.ok ? btn : plain;
    st.then((v) => v?.ok && plain.isConnected && plain.replaceWith(btn));
    return plain;
  }
  whenSt(linkedStat(ls, x.path), (st) => {
    if (st && !st.ok) {
      btn.classList.add('missing');
      btn.title = `${x.path} – ${/no such file/.test(st.error) ? 'file not found' : st.error}`;
    }
  });
  return btn;
}
/** Thumbnails of the images / SVGs a message links to (at most 4, then "+N"); a tap → full screen. */
function linkedThumbs(ls, text) {
  const imgs = window.zbView.linkedPaths(text).filter((p) => LINK_IMG.test(p));
  if (!imgs.length) return null;
  const MAX = 4;
  const row = h('div', { class: 'lthumbs' });
  imgs.slice(0, MAX).forEach((p, i) => {
    const name = p.split('/').pop();
    const box = h('button', { type: 'button', class: 'lthumb', title: name, 'aria-label': `View ${name}`, 'data-path': p, onclick: () => lightbox(ls, imgs, i) }, kindIc('image'));
    whenSt(linkedStat(ls, p), (st) => {
      if (st && !st.ok) {
        // no tile for a missing file (its link in the text is greyed out with the reason)
        box.remove();
        if (!row.querySelector('.lthumb:not(.more)')) row.remove();
        return;
      }
      whenSt(linkedImgSrc(ls, p), (u) => u && fill(box, h('img', { src: u, alt: name, loading: 'lazy', onerror: () => fill(box, kindIc('image')) })));
    });
    row.append(box);
  });
  if (imgs.length > MAX) row.append(h('button', { type: 'button', class: 'lthumb more', 'aria-label': `${imgs.length - MAX} more images`, onclick: () => lightbox(ls, imgs, MAX) }, `+${imgs.length - MAX}`));
  return row.querySelector('.lthumb:not(.more)') ? row : null;
}
/** Full-screen image viewer: pinch / wheel / double tap to zoom, drag to pan, swipe or ‹ › between the images. */
let lb = null;
function closeLightbox() {
  if (!lb) return;
  document.removeEventListener('keydown', lb.key, true);
  lb.root.remove();
  lb.opener?.focus?.({ preventScroll: true });
  lb = null;
}
function lightbox(ls, list, idx) {
  const opener = document.activeElement;
  closeLightbox();
  let i = idx;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  const img = h('img', { class: 'lb-img', alt: '', draggable: 'false' });
  const stage = h('div', { class: 'lb-stage checker' }, img);
  const name = h('span', { class: 'lb-name' });
  const count = h('span', { class: 'lb-count' });
  const apply = () => {
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    root.classList.toggle('zoomed', scale > 1.01);
  };
  const zoomTo = (s, cx, cy) => {
    s = Math.min(8, Math.max(1, s));
    const r = stage.getBoundingClientRect();
    const px = (cx ?? r.left + r.width / 2) - r.left - r.width / 2;
    const py = (cy ?? r.top + r.height / 2) - r.top - r.height / 2;
    tx = px - (px - tx) * (s / scale);
    ty = py - (py - ty) * (s / scale);
    scale = s;
    if (scale === 1) tx = ty = 0;
    apply();
  };
  const go = (d) => {
    const j = i + d;
    if (j >= 0 && j < list.length) {
      i = j;
      show();
    }
  };
  const prev = h('button', { type: 'button', class: 'lb-nav lb-prev', 'aria-label': 'Previous image', onclick: () => go(-1) }, '‹');
  const next = h('button', { type: 'button', class: 'lb-nav lb-next', 'aria-label': 'Next image', onclick: () => go(1) }, '›');
  // the bar is one line: name + counter, then the actions, × always last. A phone (≤ 600 px) hides the wide
  // actions (.lb-wide) – zoom is pinch / double tap there, the rest is in the ⋯ menu (.lb-more)
  const act = (label, fn, extra = {}) => h('button', { type: 'button', class: 'btn ghost small lb-wide', onclick: fn, ...extra }, label);
  const moreItems = () => [
    ['Zoom in', () => zoomTo(scale * 1.5)],
    ['Zoom out', () => zoomTo(scale / 1.5)],
    ['Copy path', () => copyStr(list[i])],
    window.ccs.linkedDownload ? ['Download', () => fileAction(window.ccs.linkedDownload, ls, list[i])] : null,
    ['Open in a tab', () => (closeLightbox(), openLinkedTab(ls, list[i]))],
  ].filter(Boolean);
  const bar = h(
    'div',
    { class: 'lb-bar' },
    h('div', { class: 'lb-title' }, name, count),
    act('−', () => zoomTo(scale / 1.5), { 'aria-label': 'Zoom out', title: 'Zoom out' }),
    act('+', () => zoomTo(scale * 1.5), { 'aria-label': 'Zoom in', title: 'Zoom in' }),
    act('Copy path', (e) => copyStr(list[i], e.currentTarget)),
    window.ccs.linkedDownload ? act('Download', () => fileAction(window.ccs.linkedDownload, ls, list[i])) : null,
    act('Open', () => (closeLightbox(), openLinkedTab(ls, list[i])), { title: 'Open in a tab' }),
    h('button', { type: 'button', class: 'btn ghost small lb-more', title: 'More', 'aria-label': 'More', 'aria-haspopup': 'menu', onclick: (e) => ctxMenu(e, moreItems(), { below: true }) }, I('more')),
    h('button', { type: 'button', class: 'btn ghost small lb-close', onclick: closeLightbox, 'aria-label': 'Close', title: 'Close (Esc)' }, '✕'),
  );
  const root = h('div', { class: 'lightbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Image preview' }, bar, stage, list.length > 1 ? [prev, next] : null);
  function show() {
    const p = list[i];
    scale = 1;
    tx = ty = 0;
    apply();
    fill(name, p.split('/').pop());
    name.title = p;
    fill(count, list.length > 1 ? `${i + 1} / ${list.length}` : '');
    img.removeAttribute('src');
    img.alt = p.split('/').pop();
    whenSt(linkedImgSrc(ls, p), (u) => list[i] === p && (u ? (img.src = u) : toast('no preview for this file', 'err')));
    prev.disabled = i === 0;
    next.disabled = i === list.length - 1;
  }
  // one pointer: pan (zoomed) or swipe (fit); two: pinch; a double tap / double click: 2.5× ↔ fit; the wheel: zoom
  const pts = new Map();
  let pinch = null;
  let start = null;
  let lastTap = 0;
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture?.(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: scale };
      start = null;
    } else if (pts.size === 1) start = { x: e.clientX, y: e.clientY, tx, ty };
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pts.size === 2) {
      const [a, b] = [...pts.values()];
      zoomTo((pinch.s * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.d, (a.x + b.x) / 2, (a.y + b.y) / 2);
    } else if (start && scale > 1.01) {
      tx = start.tx + e.clientX - start.x;
      ty = start.ty + e.clientY - start.y;
      apply();
    }
  });
  const up = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = null;
    if (!start || pts.size) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (scale <= 1.01 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1);
    else if (Math.abs(dx) < 8 && Math.abs(dy) < 8) {
      const now = Date.now();
      if (now - lastTap < 320) {
        zoomTo(scale > 1.01 ? 1 : 2.5, e.clientX, e.clientY);
        lastTap = 0;
      } else lastTap = now;
    }
    start = null;
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  stage.addEventListener('wheel', (e) => (e.preventDefault(), zoomTo(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY)), { passive: false });
  lb = {
    root,
    opener,
    key: (e) => {
      if (document.querySelector('.ctx-menu:not(.leaving)')) return; // the ⋯ menu takes its own keys (Esc closes it first)
      if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), closeLightbox());
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'ArrowRight') go(1);
    },
  };
  document.addEventListener('keydown', lb.key, true);
  document.body.append(root);
  show();
  root.querySelector('.lb-close').focus({ preventScroll: true });
}
/** The tray above the message field: picked files with progress, × removes one before Send. */
function renderAtt() {
  const C = chatV;
  const list = C.att || [];
  const tray = $('chatAtt');
  $('chatAttach').disabled = !C.id || !!C.ext;
  $('chatAttach').title = C.ext ? 'Attachments work once this session is continued here – send a text first' : 'Attach files (or drop / paste them here) – max 10 files, 25 MB each';
  tray.classList.toggle('hidden', !list.length);
  fill(
    tray,
    list.map((a) =>
      h(
        'div',
        { class: `att-item${a.error ? ' err' : a.path ? ' done' : ' up'}`, title: a.error || a.name },
        a.local ? h('span', { class: 'att-thumb' }, h('img', { src: a.local, alt: '' })) : a.path && a.kind === 'image' ? thumbNode({ dir: C.dir, path: a.path }, a.name, 'att-thumb') : h('span', { class: 'att-thumb' }, kindIc(a.kind)),
        h('span', { class: 'att-txt' }, h('span', { class: 'att-name' }, a.name), h('span', { class: 'att-size' }, a.error ? mark('error', a.error) : a.path ? fmtSize(a.size) : `${Math.round((a.progress || 0) * 100)}%`)),
        a.path || a.error ? null : h('span', { class: 'att-bar' }, h('i')),
        h('button', { class: 'x att-del', type: 'button', title: 'Remove', 'aria-label': `Remove ${a.name}`, onclick: () => ((C.att = C.att.filter((x) => x !== a)), renderAtt()) }, I('close')),
      ),
    ),
  );
  // the progress bars: CSSOM width (style attributes are not allowed by the CSP)
  tray.querySelectorAll('.att-item.up .att-bar i').forEach((el, i) => (el.style.width = `${Math.round((list.filter((a) => !a.path && !a.error)[i]?.progress || 0) * 100)}%`));
}
/** Upload one file to the chat or to a task: web → XHR with progress; desktop → the bytes over IPC. */
async function uploadOne(kind, dir, ref, file, onProgress) {
  if (window.ccs.uploadFile) return window.ccs.uploadFile(kind, dir, ref, file, onProgress);
  const bytes = new Uint8Array(await file.arrayBuffer());
  onProgress?.(0.5);
  if (kind === 'term') return (window.ccs.termFileData || window.ccs.termImageData)(dir, ref, file.name, bytes);
  return kind === 'task' ? window.ccs.taskFileData(dir, ref, file.name, bytes) : window.ccs.attachData(dir, ref, file.name, bytes);
}
const readDataUrl = (file) => new Promise((ok) => {
  const fr = new FileReader();
  fr.onload = () => ok(String(fr.result));
  fr.onerror = () => ok(null);
  fr.readAsDataURL(file);
});
async function addAttachments(files) {
  const C = chatV;
  if (!files.length) return;
  if (!C.id || C.ext) return toast(C.ext ? 'attachments work once this session is continued here – send a text first' : 'no chat yet', 'info');
  C.att ||= [];
  const room = ATT_MAX - C.att.length;
  if (files.length > room) toast(`at most ${ATT_MAX} files per message – ${room > 0 ? `${files.length - room} not added` : 'remove some first'}`, 'err');
  for (const file of files.slice(0, Math.max(0, room))) {
    const a = { key: `${Date.now()}:${Math.random()}`, name: file.name || 'file', size: file.size, kind: fileKindOf(file.name || ''), progress: 0, path: null, error: null, local: null };
    C.att.push(a);
    if (file.size > ATT_BYTES) {
      a.error = `too large (max 25 MB, this one ${fmtSize(file.size)})`;
      continue;
    }
    if (a.kind === 'image' && file.size < 8 * 1024 * 1024) readDataUrl(file).then((u) => ((a.local = u), chatV === C && renderAtt()));
    uploadOne('chat', C.dir, C.id, file, (p) => ((a.progress = p), chatV === C && renderAtt()))
      .then((r) => {
        if (r?.ok && r.files?.[0]) Object.assign(a, { path: r.files[0].path, name: r.files[0].name, size: r.files[0].size, kind: r.files[0].kind });
        else a.error = r?.error || 'not uploaded';
      })
      .catch((e) => (a.error = e.message))
      .finally(() => chatV === C && renderAtt());
  }
  renderAtt();
}
/** 📎: desktop – the native dialog (files copied by the main process); web / phone – the file input. */
async function pickAttachments() {
  const C = chatV;
  if (!C.id || C.ext) return;
  if (state.web || !window.ccs.pickAttachments) return $('chatFile').click();
  const room = ATT_MAX - (C.att || []).length;
  if (room <= 0) return toast(`at most ${ATT_MAX} files per message`, 'err');
  const r = await window.ccs.pickAttachments(C.dir, C.id);
  if (r?.error) toast(`✗ ${r.error}`, 'err');
  C.att ||= [];
  for (const f of (r?.files || []).slice(0, room)) C.att.push({ key: f.path, name: f.name, size: f.size, kind: f.kind, path: f.path, progress: 1 });
  if ((r?.files || []).length > room) toast(`at most ${ATT_MAX} files per message`, 'err');
  if (chatV === C) renderAtt();
}
$('chatAttach').addEventListener('click', () => pickAttachments());
$('chatFile').addEventListener('change', (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = ''; // the same file can be picked again
  addAttachments(files);
});
$('chatInput').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return; // text: pasted as usual
  e.preventDefault();
  addAttachments(files);
});
{
  const chatEl = $('chat');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  chatEl.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || !chatV.id || chatV.ext) return;
    e.preventDefault();
    chatEl.classList.add('drop');
  });
  chatEl.addEventListener('dragleave', (e) => !chatEl.contains(e.relatedTarget) && chatEl.classList.remove('drop'));
  chatEl.addEventListener('drop', (e) => {
    chatEl.classList.remove('drop');
    if (!hasFiles(e)) return;
    e.preventDefault();
    addAttachments([...e.dataTransfer.files]);
  });
}
function renderChatQueue() {
  const box = $('chatQueue');
  if (!box) return;
  if (!chatV.queued) return void box.classList.add('hidden');
  box.classList.remove('hidden');
  fill(
    box,
    h('span', { class: 'cq-lbl' }, 'Queued:'),
    h('span', { class: 'cq-txt' }, chatV.queued.slice(0, 120)),
    h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => {
      const q = chatV.queued;
      setQueued(chatV, null);
      renderChatQueue();
      if (q && !$('chatInput').value) {
        $('chatInput').value = q;
        autoGrow();
        $('chatInput').focus();
      }
    } }, 'Edit'),
    h('button', { type: 'button', class: 'x', 'aria-label': 'Cancel queued message', onclick: () => (setQueued(chatV, null), renderChatQueue()) }, I('close', 13)),
  );
}
async function chatSendNow(overrideText = null) {
  const input = $('chatInput');
  const text = overrideText != null ? String(overrideText).trim() : input.value.trim();
  const C = chatV; // the window may change while this waits – everything below is about this chat
  const att = C.att || [];
  if (att.some((a) => !a.path && !a.error)) return toast('wait until the files are uploaded', 'info');
  const ready = att.filter((a) => a.path);
  // Queue follow-up message while busy (non-external chat)
  // 153: offline too – it goes out when the connection is back (chatFlushQueue on reconnect)
  if (!overrideText && (C.busy || (offline() && !C.queued)) && !C.ext && text && !ready.length) {
    setQueued(C, text); // 146 e2: kept over a reload, sent also when this chat is not on screen (chatFlushQueue)
    promptHist.push(text);
    input.value = '';
    draftStore.del(tabs.active);
    autoGrow();
    renderChatQueue();
    return;
  }
  // an external session's own work (in its terminal) does not block: it is taken over here first (036 e2)
  if ((!text && !ready.length) || (!C.id && !C.ext) || (C.busy && !C.ext) || C.sending || C.pending != null) return;
  if (C.ext && C.info?.active && !C.takeover) {
    // open in a terminal outside domek.sh: the confirmation first – the text stays in the field
    C.confirm = true;
    return renderChat();
  }
  if (text) promptHist.push(text);
  draftStore.del(tabs.active);
  // at once: the message as a bubble and the waiting dots – the server answers the Send, then the poll follows
  clearTimeout(C.timer);
  C.gen++; // a poll already on its way must not report "idle" over this
  C.sending = true;
  C.pending = text;
  C.pendingAtt = ready.map(({ name, path, size, kind }) => ({ name, path, size, kind }));
  C.att = [];
  C.justSent = true;
  const raw = overrideText != null ? overrideText : input.value;
  if (overrideText == null) {
    input.value = '';
    autoGrow();
  }
  renderChat();
  try {
    const ext = C.ext;
    // 146 e2: the message's id – the same text sent again after a failure keeps it, so a message the server took
    // while its answer got lost (a dead connection, a blocked server) is not sent a second time
    const mid = C.retry && C.retry.text === text ? C.retry.mid : window.zbMsgOut.newId();
    C.retry = { text, mid };
    const msg = { text, attachments: ready.map((a) => a.path), mid };
    const r = ext ? await window.ccs.externalContinue(C.dir, ext.agent, ext.id, text, {}) : await window.ccs.chatSend(C.dir, C.id, msg);
    if (r?.ok) C.retry = null;
    if (r?.ok && ext) {
      // it is a domek chat now (history copied into it): read it from the start, the row moves to the chat entry
      Object.assign(C, { id: r.chatId, ext: null, entries: [], next: 0, sig: '' });
      const t = tabs.list.find((x) => x.chat === C);
      if (t) {
        const was = t.key;
        Object.assign(t, { type: 'chat', id: r.chatId, sid: null });
        t.key = tabKey(t);
        if (tabs.active === was) tabs.active = t.key;
        if (tabs.shown === was) tabs.shown = t.key;
        for (const d in tabs.last) if (tabs.last[d] === was) tabs.last[d] = t.key;
        saveTabs();
        renderTabbar();
      }
      if (chatV === C) $('chat').classList.remove('external');
      refresh();
    }
    if (!r?.ok) {
      C.pending = C.pendingAtt = null;
      C.att = [...att, ...(C.att || [])]; // the files come back too
      chatTextBack(C, raw); // not sent: the text comes back
      toast(`✗ ${r?.error || 'not sent'} – the text is back in the field`, 'err');
    } else C.busy = true;
  } catch (e) {
    C.pending = C.pendingAtt = null;
    C.att = [...att, ...(C.att || [])];
    chatTextBack(C, raw);
    toast(`✗ ${e.message} – the text is back in the field`, 'err');
  } finally {
    C.sending = false;
  }
  if (chatV !== C) return;
  renderChat();
  await chatPoll();
}
/**
 * 146: a chat message that was not sent comes back – always: in front of what was typed meanwhile (it was dropped
 * when the field was not empty), or into the draft of its tab when another window is on screen now.
 */
function chatTextBack(C, raw) {
  const text = String(raw ?? '');
  if (!text.trim()) return;
  const join = (a, b) => (b ? `${a}\n${b}` : a);
  if (chatV === C) {
    const input = $('chatInput');
    if (!input.value.includes(text)) input.value = join(text, input.value);
    autoGrow();
    if (tabs.active) draftStore.set(tabs.active, input.value); // 146 e2: kept over a reload too
    return;
  }
  if (!String(C.draft || '').includes(text)) C.draft = join(text, C.draft);
  const t = tabs.list.find((x) => x.chat === C);
  if (t) draftStore.set(t.key, C.draft);
}
function autoGrow() {
  const el = $('chatInput');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight + 2, inputCap(140, 200))}px`;
}
/** The chat before its first answer from the server: faint bubbles, not an empty field (034). */
function chatSkeleton() {
  return h('div', { class: 'chat-skel', 'aria-hidden': 'true' }, h('div', { class: 'sk a' }), h('div', { class: 'sk u' }), h('div', { class: 'sk a' }));
}
/** Max height of a growing message field: ~5 lines on a phone, never more than a third of the visible area. */
function inputCap(phone, desk) {
  if (!isPhone()) return desk;
  const vh = window.zbViewport?.state()?.height || window.innerHeight;
  return Math.max(48, Math.min(phone, Math.round(vh / 3)));
}
// ----- 034: one layout for the phone's keyboard (viewport.js) -----
/** Chat / terminal window on screen: the page under it is locked (html.session-open), only the logs scroll. */
function syncSessionOpen() {
  document.documentElement.classList.toggle('session-open', !$('chat').classList.contains('hidden') || !$('term').classList.contains('hidden'));
}
/** Entrance of a window (opacity + a few px); the class goes at once when it ends. */
function enterAnim(el) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  el.classList.remove('win-enter');
  void el.offsetWidth; // restart
  el.classList.add('win-enter');
  const done = (e) => e.target === el && (el.classList.remove('win-enter'), el.removeEventListener('animationend', done), el.removeEventListener('animationcancel', done));
  el.addEventListener('animationend', done);
  el.addEventListener('animationcancel', done);
}
/** A log that keeps its bottom: while it is scrolled to the end, a smaller box (keyboard up, the field growing) or a
 * bigger one keeps the latest line in view; scrolled up by the user, it stays where it is. */
function keepBottom(el, jumpBtn) {
  el._stick = true;
  const syncJump = () => {
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    el._stick = gap < 40;
    if (jumpBtn) jumpBtn.classList.toggle('hidden', gap < 140);
  };
  el.addEventListener('scroll', syncJump, { passive: true });
  if (jumpBtn) jumpBtn.addEventListener('click', () => (el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }), jumpBtn.classList.add('hidden')));
  new ResizeObserver(() => {
    if (el._stick && el.clientHeight) el.scrollTop = el.scrollHeight;
    syncJump();
  }).observe(el);
}
keepBottom($('chatLog'), $('chatJump'));
keepBottom($('termMsgs'), $('termJump'));
// the keyboard came or went: the field's cap follows, the shown xterm fits once it settles (bottom stays bottom)
window.zbViewport?.on('after', () => {
  if (!$('chat').classList.contains('hidden')) autoGrow();
  if (!$('term').classList.contains('hidden')) growTermInput();
});
window.zbViewport?.on('settled', () => !$('term').classList.contains('hidden') && fitInst(term));
$('chatForm').addEventListener('submit', (e) => (e.preventDefault(), chatSendNow()));
$('chatInput').addEventListener('input', () => {
  autoGrow();
  if (curTab().type === 'chat' || curTab().type === 'ext') draftStore.set(curTab().key, $('chatInput').value);
  mentionCheck($('chatInput'), () => chatV.dir || state.dir);
});
$('chatInput').addEventListener('input', () => chatV.confirm && renderChatNotice(true, agentKnown(chatV.ext?.agent) ? chatV.ext.agent : 'claude')); // Take over / Take over and send
$('chatInput').addEventListener('keydown', (e) => {
  if (mentionKey(e, $('chatInput'))) return;
  if (e.key === 'ArrowUp' && !e.shiftKey && $('chatInput').selectionStart === 0 && $('chatInput').selectionEnd === 0 && !$('chatInput').value.includes('\n')) {
    const prev = promptHist.prev($('chatInput').value);
    if (prev != null) {
      e.preventDefault();
      $('chatInput').value = prev;
      autoGrow();
      return;
    }
  }
  if (e.key === 'ArrowDown' && !e.shiftKey && $('chatInput').selectionStart === $('chatInput').value.length && !$('chatInput').value.includes('\n')) {
    const next = promptHist.next();
    if (next != null) {
      e.preventDefault();
      $('chatInput').value = next;
      autoGrow();
      return;
    }
  }
  // desktop: Enter sends, Shift+Enter = new line; phones (no hardware keyboard): the Send button
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !coarse()) {
    e.preventDefault();
    chatSendNow();
  }
});
$('termStopBtn').addEventListener('click', () => termStop());
$('chatStopBtn').addEventListener('click', async () => {
  const r = await window.ccs.chatStop(chatV.dir, chatV.id);
  if (!r?.ok) toast(`✗ ${r?.error}`, 'err');
  chatPoll();
});
/** A chat was ended (its End session button, or End in its Active / Recent row – 031). */
function afterChatEnd(dir, id, r, { reopen = true } = {}) {
  if (!r?.ok) return toast(`✗ ${r?.error}`, 'err');
  chatQStore.set(chatQScope(dir, id), []); // 146 e2: a queued follow-up must not open the ended chat again
  toast('✓ session ended – the summary appears in the history', 'ok');
  const key = tabKey({ type: 'chat', dir, id });
  const had = !!tabOf(key);
  const shown = tabs.active === key; // a tab in the background must not take the focus (End from a row)
  if (had) {
    tabOf(key).chat = null; // ended: nothing to end when the tab closes
    closeTab(key);
  }
  // its history entry (the summary on its way) in its place
  // (170: not for the Assistant – its folder is no project, its conversation stays in its list under the Inbox)
  if (!r.deleted && (had || reopen) && !window.zbAssistant?.isDir(dir)) openTab({ type: 'run', dir, runId: id }, { activate: shown || reopen === true });
  refresh();
}
/** the chat head's "⋯" menu – Rename (a chat with a history entry) and End session (an open chat with messages). */
function chatMenuItems() {
  const tab = tabs.list.find((t) => t.chat === chatV);
  const tg = renameTarget(tab);
  const canEnd = !chatV.ext && chatV.open && chatV.entries.length > 0;
  const mark = tab ? markUnreadItem(tab, menuLabel) : null; // 183
  // 168 e2: the Assistant – a new conversation instead of a name
  if (window.zbAssistant?.isDir(chatV.dir)) return [[menuLabel('plus', 'New conversation'), () => openAssistant({ fresh: true })], mark, canEnd ? [menuLabel('close', 'End session'), endChatHead] : null].filter(Boolean);
  const br = tab ? branchItem(tab, menuLabel) : null; // 185
  return [mark, br, tg ? [menuLabel('edit', 'Rename'), () => renameDlg(tg)] : null, canEnd ? [menuLabel('close', 'End session'), endChatHead] : null].filter(Boolean);
}
/** End session from the chat head – asked first, like the terminal's and Active's End (053). */
function endChatHead() {
  const { dir, id } = chatV;
  if (!id || chatV.ending) return;
  confirmDlg('End this chat? It is summarized in the history; a new message continues it later.', 'End session', async () => {
    chatV.ending = true; // one End at a time (it was the disabled button before 053)
    try {
      afterChatEnd(dir, id, await window.ccs.chatEnd(dir, id));
    } finally {
      chatV.ending = false;
    }
  });
}
$('chatMore').addEventListener('click', (e) => ctxMenu(e, chatMenuItems(), { below: true, back: () => $('chatInput').focus() }));
// dictation (desktop/renderer/dictation.js) – a mic next to Send in the chat and in Messages / the terminal field;
// the text goes to the tab that was on screen when the recording started (its draft, if another tab is shown now)
let termDict = null; // the terminal head's dictation control
{
  const dictOpts = { toast, modal: (title, body) => openModal(dialogBox(title, body, h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Close'), 'small')), openSettings: (focus) => openModal(dialogBox('Dictation', window.zbDictation.settingsSection(focus, { inDialog: true }), h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Close'), 'small settings-dlg')) };
  window.zbDictation?.attach({ ...dictOpts, input: $('chatInput'), sendBtn: $('chatSendBtn'), target: () => chatV });
  window.zbDictation?.attach({ ...dictOpts, input: $('termInput'), sendBtn: $('termSendBtn'), target: () => term });
  // 063 G: the field's buttons in one order in both views – … · mic · Stop · Send
  $('chatSendBtn').before($('chatStopBtn'));
  $('termSendBtn').before($('termStopBtn'));
  // Terminal mode – the mic in the head (⌘⇧M from xterm too), the text pasted into the PTY of the session the
  // recording started in (bracketed paste, no Enter); a session that ended meanwhile gets nothing
  termDict = window.zbDictation?.attachTerminal({ ...dictOpts, btn: $('termMic'), bar: $('termDictBar'), target: () => term, deliver: deliverDictation }) || null;
  $('termMic').addEventListener('click', () => setTimeout(focusTerm, 0));
}
/** dictated text → the terminal it was meant for. */
function deliverDictation(inst, text) {
  if (!inst?.id || inst.ended || terms.get(inst.id) !== inst) return toast('Dictated text dropped – that terminal session has ended', 'warn');
  // switched to Messages meanwhile (same session): the text goes into its field, like the bar's own mic
  if (inst === term && !$('termBar').classList.contains('hidden')) {
    const el = $('termInput');
    const s = el.selectionStart ?? el.value.length;
    const r = window.zbDictation.insertAt(el.value, s, el.selectionEnd ?? s, text);
    el.value = r.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.focus();
  }
  const w = kit.pasteText(text, !!inst.t?.modes?.bracketedPasteMode);
  if (!w) return;
  window.ccs.ptyWrite(inst.id, w);
  if (inst !== term || $('term').classList.contains('hidden')) toast(`Dictated text pasted into “${plainTitle(inst.head?.title) || TERM_AGENT[inst.agent] || 'its terminal'}”`, 'info');
  else focusTerm();
}

// ---------- automation form (069 K) ----------
let formOpts = null;
const TF_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const TF_EVERY = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60];
const TF_PRESETS = [
  ['daily', 'Every day'],
  ['weekdays', 'Weekdays'],
  ['weekly', 'Some days'],
  ['every', 'Every N min'],
  ['once', 'Once'],
  ['custom', 'Custom'],
];
/** 069 K: which preset a schedule text is (only the forms the chips write; anything else is "custom"). */
function readPreset(text) {
  const t = String(text || '').trim().toLowerCase();
  const tm = '(\\d{1,2}:\\d{2})';
  let m;
  if (!t) return { kind: null };
  if ((m = new RegExp(`^daily(?: at)? ${tm}$`).exec(t))) return { kind: 'daily', time: m[1] };
  if ((m = new RegExp(`^weekdays(?: at)? ${tm}$`).exec(t))) return { kind: 'weekdays', time: m[1] };
  if ((m = new RegExp(`^((?:${TF_DAYS.join('|')})(?:,(?:${TF_DAYS.join('|')}))*)(?: at)? ${tm}$`).exec(t))) return { kind: 'weekly', days: m[1].split(','), time: m[2] };
  if ((m = /^every (\d+)\s*(?:m|min|mins|minutes?)$/.exec(t)) && TF_EVERY.includes(Number(m[1]))) return { kind: 'every', n: Number(m[1]) };
  if ((m = new RegExp(`^once (\\d{4}-\\d{2}-\\d{2}) ${tm}$`).exec(t))) return { kind: 'once', date: m[1], time: m[2] };
  return { kind: 'custom' };
}
const pad2 = (n) => String(n).padStart(2, '0');
const tfTime = (t) => (t && /^\d{1,2}:\d{2}$/.test(t) ? `${pad2(t.split(':')[0])}:${t.split(':')[1]}` : '09:00');
const tfTomorrow = () => {
  const d = new Date(Date.now() + 864e5);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

async function taskDialog(id, { clone = false, focus = null, dir = state.dir } = {}) {
  const proj = projOf(dir); // 173 e2: also the Inbox's automations (the Assistant's folder)
  if (!proj || proj.missing) return;
  formOpts ||= await window.ccs.formOptions();
  // Duplicate: the form of a clone that is not saved yet (disabled, "… (copy)") + the target project
  const v = clone ? await window.ccs.cloneForm(dir, id) : await window.ccs.taskForm(dir, id);
  if (!v || v.ok === false) return toast(`✗ ${v?.error || 'automation not found'}`, 'err');
  const inh = v.inherited || { timeoutMin: 60, pauseAfterErrors: 5, inputWaitMinutes: 10, verifyModel: 'haiku' };
  const isNew = !v.editId;
  const srcName = clone ? proj.schedules.find((s) => s.id === id)?.name || id : null;
  const cur = v.editId ? proj.schedules.find((s) => s.id === v.editId) : null;
  const target = clone ? h('select', { name: 'toDir', class: 'clone-target' }, (v.targets || []).map((t) => h('option', { value: t.dir }, t.dir === dir ? `${t.name} (this project)` : t.name))) : null;
  const targetHint = h('div', { class: 'hint target-hint' });
  if (target) {
    target.value = dir;
    const showTarget = () => {
      const t = (v.targets || []).find((x) => x.dir === target.value);
      const other = t && t.dir !== dir;
      const srcAgent = (v.targets || []).find((x) => x.dir === dir)?.agent || 'claude';
      const warn = [
        // (a Hermes task keeps its own command – Claude's project command does not apply to it)
        other && v.agent !== 'hermes' && t.command !== v.command ? `this project runs "${t.command}" (source: "${v.command}")` : '',
        other && t.agent !== srcAgent ? `its default agent is ${t.agent} (source: ${srcAgent}) – the copy keeps the agent chosen below` : '',
      ].filter(Boolean).join(' · ');
      targetHint.className = `hint target-hint${warn ? ' warn' : ''}`;
      targetHint.textContent = warn || (other ? t.dir : 'saved paused – turn it on when it is ready') + (v.webhook ? ' · webhook: a new address is made on request (the token is not copied)' : '');
    };
    target.addEventListener('change', showTarget);
    showTarget();
  }
  const err = h('div', { class: 'form-err' });
  const input = (key, attrs = {}) => h('input', { type: 'text', name: key, value: v[key] ?? '', spellcheck: 'false', ...attrs });
  const num = (key, attrs = {}) => input(key, { inputmode: 'numeric', class: 'num', autocomplete: 'off', value: v[key] ?? '', placeholder: String(inh[key] ?? ''), ...attrs });
  const select = (key, opts, labels = {}) => {
    const list = v[key] && !opts.includes(v[key]) ? [...opts, v[key]] : opts; // keep a full model name from the file
    const el = h('select', { name: key }, list.map((o) => h('option', { value: o }, labels[o] ?? (o || '(default)'))));
    el.value = v[key] ?? '';
    return el;
  };
  // one kind of control for yes / no in the form: a checkbox with its explanation under the label
  const check = (key, label, hint) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name: key, checked: !!v[key] }), h('span', { class: 'check-txt' }, label, hint ? h('span', { class: 'hint' }, hint) : null));
  const field = (label, ...kids) => h('div', { class: 'field' }, label ? h('label', {}, label) : null, kids);
  const sec = (cls, title, ...kids) => h('div', { class: `form-sec ${cls}` }, h('div', { class: 'form-sec-title' }, title), kids);
  const grow = (el) => {
    if (!el.isConnected) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, Math.max(window.innerHeight * 0.6, 200))}px`;
  };

  // ---- What
  const name = input('name', { placeholder: 'e.g. Morning PR review', autofocus: isNew });
  const prompt = h('textarea', { name: 'prompt', rows: '6', class: 'tf-prompt-ta', placeholder: 'What the agent should do – it runs alone, nobody answers its questions', spellcheck: 'true' });
  prompt.value = v.prompt || '';
  prompt.addEventListener('input', () => grow(prompt));
  const fullBtn = h('button', { type: 'button', class: 'btn ghost tiny tf-full', title: 'Write the prompt on the whole screen', onclick: () => setFull(!dlg.classList.contains('prompt-full')) }, 'Full screen');
  const setFull = (on) => {
    dlg.classList.toggle('prompt-full', on);
    fullBtn.textContent = on ? 'Done' : 'Full screen';
    prompt.style.height = on ? '' : 'auto';
    if (!on) grow(prompt);
    prompt.focus();
  };

  // ---- When: presets write the text field; the text field is what is saved
  const sched = input('schedule', { placeholder: formOpts.schedulePlaceholder, class: 'tf-sched' });
  const prev = h('div', { class: 'hint tf-prev' }, ' ');
  let kind = null;
  const chips = TF_PRESETS.map(([k, label]) => h('button', { type: 'button', class: 'tf-chip', 'data-k': k, 'aria-pressed': 'false', onclick: () => pick(k) }, label));
  const timeEl = h('input', { type: 'time', class: 'tf-time', 'aria-label': 'Time', value: '09:00' });
  const dateEl = h('input', { type: 'date', class: 'tf-date', 'aria-label': 'Date', value: tfTomorrow() });
  const everyEl = h('select', { class: 'tf-every', 'aria-label': 'Every' }, TF_EVERY.map((n) => h('option', { value: String(n) }, n === 60 ? '60 min (hourly)' : `${n} min`)));
  everyEl.value = '30';
  const dayEls = TF_DAYS.map((d) => h('label', { class: 'tf-day' }, h('input', { type: 'checkbox', value: d }), h('span', {}, d)));
  const dayRow = h('div', { class: 'tf-days', role: 'group', 'aria-label': 'Days' }, dayEls);
  const timeWrap = h('label', { class: 'tf-pf' }, h('span', { class: 'tf-pl' }, 'at'), timeEl);
  const dateWrap = h('label', { class: 'tf-pf' }, h('span', { class: 'tf-pl' }, 'on'), dateEl);
  const everyWrap = h('label', { class: 'tf-pf' }, h('span', { class: 'tf-pl' }, 'every'), everyEl);
  const presetRow = h('div', { class: 'tf-preset' }, dateWrap, dayRow, timeWrap, everyWrap);
  const schedField = field('Schedule as text', sched);
  const compose = () => {
    const t = tfTime(timeEl.value);
    if (kind === 'daily') return `daily ${t}`;
    if (kind === 'weekdays') return `weekdays ${t}`;
    if (kind === 'weekly') {
      const days = dayEls.filter((l) => l.firstChild.checked).map((l) => l.firstChild.value);
      return days.length ? `${days.join(',')} ${t}` : null;
    }
    if (kind === 'every') return `every ${everyEl.value}m`;
    if (kind === 'once') return `once ${dateEl.value || tfTomorrow()} ${t}`;
    return null;
  };
  const showKind = () => {
    for (const c of chips) c.setAttribute('aria-pressed', String(c.dataset.k === kind));
    dateWrap.hidden = kind !== 'once';
    dayRow.hidden = kind !== 'weekly';
    timeWrap.hidden = !['daily', 'weekdays', 'weekly', 'once'].includes(kind);
    everyWrap.hidden = kind !== 'every';
    presetRow.hidden = !kind || kind === 'custom';
    schedField.classList.toggle('tf-custom', kind === 'custom' || !kind);
  };
  const fromText = () => {
    const p = readPreset(sched.value);
    kind = p.kind;
    if (p.time) timeEl.value = tfTime(p.time);
    if (p.date) dateEl.value = p.date;
    if (p.n) everyEl.value = String(p.n);
    if (p.days) for (const l of dayEls) l.firstChild.checked = p.days.includes(l.firstChild.value);
    showKind();
  };
  const writeText = () => {
    const t = compose();
    if (t != null && t !== sched.value) {
      sched.value = t;
      preview();
    }
  };
  function pick(k) {
    kind = k;
    if (k === 'weekly' && !dayEls.some((l) => l.firstChild.checked)) dayEls[0].firstChild.checked = true;
    showKind();
    if (k === 'custom') return sched.focus();
    writeText();
  }
  for (const el of [timeEl, dateEl, everyEl, ...dayEls.map((l) => l.firstChild)]) el.addEventListener('change', writeText);
  timeEl.addEventListener('input', writeText);
  const asleep = h(
    'div',
    { class: 'tf-asleep', role: 'radiogroup', 'aria-label': 'If the computer is asleep at that time' },
    h('div', { class: 'tf-q' }, 'If the computer is asleep or off at that time'),
    h('label', { class: 'check' }, h('input', { type: 'radio', name: 'catchUp', value: '1', checked: !!v.catchUp }), h('span', { class: 'check-txt' }, 'Run once when it wakes up')),
    h('label', { class: 'check' }, h('input', { type: 'radio', name: 'catchUp', value: '0', checked: !v.catchUp }), h('span', { class: 'check-txt' }, 'Skip that run')),
  );

  // ---- How
  const mode = select('permissionMode', formOpts.permissionMode);
  const modeHint = h('div', { class: 'hint' });
  const showMode = () => {
    modeHint.textContent = formOpts.modeHint[mode.value] || '';
    modeHint.className = `hint${mode.value === 'bypassPermissions' ? ' warn' : ''}`;
  };
  mode.addEventListener('change', showMode);
  const agent = select('agent', formOpts.agent, formOpts.agentLabels);
  agent.value = v.agent || 'claude';
  // each agent keeps its own model control, so switching never carries a Hermes / Antigravity model name over to
  // Claude (or from one of them to the other); Hermes and Antigravity (052) take a free model name
  const freeModel = (a) => agentInfo(a).freeModel;
  const wasFree = freeModel(v.agent);
  const modelSel = wasFree ? (() => { const el = h('select', { name: 'model' }, formOpts.model.map((o) => h('option', { value: o }, o || '(default)'))); el.value = ''; return el; })() : select('model', formOpts.model);
  const modelTxt = input('modelText', { placeholder: 'Hermes default', value: wasFree ? v.model || '' : '' });
  const effort = select('effort', formOpts.effort);
  const agentHint = h('div', { class: 'hint agent-hint' });
  let shownAgent = agent.value;
  // a missing agent is greyed in the list (still kept when the automation already uses it) + Install… under the field
  const agentMiss = h('div', { class: 'hint warn agent-miss', hidden: true });
  const markAgents = () => {
    for (const o of agent.options) {
      const miss = agentMissing(o.value);
      o.textContent = `${formOpts.agentLabels?.[o.value] || o.value}${miss ? ' – not installed' : ''}`;
      o.disabled = miss && o.value !== agent.value;
    }
    const miss = agentMissing(agent.value);
    agentMiss.hidden = !miss;
    if (miss) fill(agentMiss, `${AGENT_NAMES[agent.value] || agent.value} is not installed here – its runs would fail. `, installLink(agent.value));
  };
  loadAgents().then(() => agent.isConnected && markAgents());
  agent.addEventListener('change', () => markAgents());
  // 174: the Inbox's automations run on Claude Code only – domek-control (--all) is given to Claude's runs alone
  const homeAgentNote = proj?.home ? h('div', { class: 'hint home-agent-note' }, 'Inbox automations use Claude Code – they need domek.sh tools') : null;
  if (proj?.home) ((agent.value = 'claude'), (agent.disabled = true));
  const modeField = field('Permissions', mode, modeHint);
  const subHint = h('div', { class: 'hint sub-hint', title: 'delegation.oneshot_max_children – global for Hermes; change it in Settings (the gear at the bottom of the left column)', hidden: true });
  const showAgent = () => {
    // the per-agent notes of the form (FORM_OPTIONS.hermesNotes / antigravityNotes) are keyed by agent id
    const hermes = agentInfo(agent.value).bypassOnly; // (Hermes: no permission modes)
    const agy = !!agentInfo(agent.value).tag && !hermes && !!formOpts[`${agent.value}Notes`];
    if (shownAgent !== agent.value && freeModel(shownAgent)) modelTxt.value = '';
    shownAgent = agent.value;
    modelSel.hidden = hermes || agy;
    modelTxt.hidden = !(hermes || agy);
    modelTxt.placeholder = `${agentInfo(agent.value).short} default`;
    const an = formOpts.antigravityNotes;
    agentHint.textContent = hermes
      ? `Hermes applies its own approval rules. Effort: ${formOpts.hermesNotes.effort.replace(/^Hermes: /, '')} · Model: ${formOpts.hermesNotes.model.replace(/^Hermes: /, '')}. The verifier still runs on Claude.`
      : agy && an
        ? `Runs headless (agy -p) – sign in once by running agy in a terminal. Permissions: ${an.permissionMode}. Effort: ${an.effort} · Model: ${an.model}. The verifier still runs on Claude.`
        : '';
    // 069 K: Hermes has no permission modes – the field is hidden (the saved value stays), not marked "n/a"
    modeField.hidden = hermes;
    // the global subagent budget of Hermes' one-shot runs – read once, set in Settings
    subHint.hidden = !hermes;
    if (hermes && !subHint.dataset.loaded) {
      subHint.dataset.loaded = '1';
      subHint.textContent = 'Subagents per run: …';
      loadHermesSub().then((r) => (subHint.textContent = r.ok ? `Subagents per run: ${subLabel(r)} (Settings)` : 'Subagents per run: unknown – Hermes not found (Settings)'));
    }
    summary();
  };
  agent.addEventListener('change', showAgent);
  const timeout = num('timeoutMin');
  const pauseAfter = num('pauseAfterErrors');
  const fine = h(
    'details',
    { class: 'tf-fine', open: !!(v.model || v.effort || (v.permissionMode && v.permissionMode !== 'auto')) },
    h('summary', {}, 'Model, permissions, effort'),
    h('div', { class: 'row3' }, modeField, field('Model', modelSel, modelTxt), field('Effort', effort)),
  );

  // ---- Check
  const crit = h('textarea', { name: 'check', rows: '2', class: 'tf-crit', placeholder: 'optional: what to check, e.g. "report.md with today\'s date exists"', spellcheck: 'true' });
  crit.value = v.check || '';
  crit.addEventListener('input', () => grow(crit));
  const verifyModel = select('verifyModel', formOpts.model.filter(Boolean));
  verifyModel.value = v.verifyModel || inh.verifyModel;

  // ---- Advanced
  const cwd = input('cwd', { placeholder: 'the project folder' });
  const waitIn = num('inputWaitMinutes');
  const webhookBox = check('webhook', 'Can also be started by a web request (webhook)', 'The schedule may then be empty. The address: domek hook url <id> – the request body goes to the agent as input');
  const io = clone ? null : ioEditor(v);
  const fe = clone ? null : filesEditor(v, dir); // a clone copies the source's files (src/clone.js)

  // ---- Summary (right column on a desktop, the end of the page on a phone)
  const sumWhen = h('div', { class: 'tf-sum-when' });
  const sumNext = h('div', { class: 'tf-sum-next dim' });
  const sumHow = h('div', { class: 'tf-sum-how dim' });
  const sumState = h('div', { class: 'tf-sum-state dim' });
  const enableBox = isNew ? check('enabled', 'Turn it on when saved', 'Runs on its schedule from then on') : null;
  const testBtn = clone ? null : h('button', { type: 'button', class: 'btn tf-test', title: 'Saves the automation and starts one run now – the result shows in its window', onclick: () => save({ test: true }) }, I('play', 12), isNew ? 'Save and run once to test' : 'Save and run once now');
  const tz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch {
      return '';
    }
  })();
  let lastPrev = null;
  function summary() {
    const p = lastPrev;
    const hook = webhookBox.querySelector('input').checked;
    if (p?.ok) {
      sumWhen.textContent = `${p.label}${tz ? ` (${tz})` : ''}`;
      sumNext.textContent = p.next.length ? `next: ${p.next.join(' · ')}` : 'no next run – the time is in the past';
    } else {
      sumWhen.textContent = hook && !sched.value.trim() ? 'only by its webhook' : 'no schedule yet';
      sumNext.textContent = '';
    }
    const lim = timeout.value.trim() === '' ? inh.timeoutMin : Number(timeout.value);
    const verify = body.querySelector('[name=verify]')?.checked;
    sumHow.textContent = [
      formOpts.agentLabels?.[agent.value] || agent.value,
      lim === 0 ? 'no time limit' : `limit ${lim} min`,
      asleep.querySelector('input[value="1"]').checked ? 'catches up after sleep' : 'skips missed runs',
      verify ? `verified (${verifyModel.value})` : 'not verified',
    ].join(' · ');
    sumState.textContent = cur ? (cur.enabled ? '' : 'Paused – the switch on its card turns it on') : '';
    sumState.hidden = !sumState.textContent;
  }
  let seq = 0;
  async function preview() {
    const my = ++seq;
    const p = await window.ccs.preview(sched.value);
    if (my !== seq) return;
    lastPrev = p;
    const hook = webhookBox.querySelector('input').checked;
    if (p.ok) {
      prev.className = 'hint ok tf-prev';
      fill(prev, mark('check', `${p.label}  →  ${p.next.join(', ') || 'already in the past'}`));
    } else if (p.empty) {
      prev.className = 'hint tf-prev';
      fill(prev, hook ? 'No schedule – it runs only when its webhook is called' : 'Pick when it runs above, or type it: daily 9:00 · mon,fri 10:00 · every 30m · cron "0 9 * * *"');
    } else {
      // 069 K (P2-7): one short line, not the parser's list of formats
      prev.className = 'hint err tf-prev';
      const msg = String(p.error || 'not understood').replace(/\s+–\s+try .*$/, '');
      fill(prev, mark('error', msg), /use one of|e\.g\./.test(msg) ? null : h('span', { class: 'dim' }, ' · e.g. daily 9:00 · mon,fri 10:00 · every 30m'));
    }
    summary();
  }
  sched.addEventListener('input', () => (fromText(), preview()));

  const fields = { name, schedule: sched, prompt, agent, timeoutMin: timeout, pauseAfterErrors: pauseAfter, verifyModel, cwd, inputWaitMinutes: waitIn, ...(io ? { outputs: io.outEl, inputs: io.inEl } : {}), ...(fe ? { files: fe.pinEl } : {}) };
  let saving = false;
  async function save({ test = false } = {}) {
    if (saving) return;
    for (const el of Object.values(fields)) el.closest('.field')?.classList.remove('bad');
    const values = {
      name: name.value,
      schedule: sched.value,
      prompt: prompt.value,
      agent: agent.value,
      permissionMode: mode.value,
      model: freeModel(agent.value) ? modelTxt.value : modelSel.value,
      effort: effort.value,
      check: crit.value,
      verify: body.querySelector('[name=verify]').checked,
      verifyModel: verifyModel.value,
      catchUp: asleep.querySelector('input[value="1"]').checked,
      timeoutMin: timeout.value,
      pauseAfterErrors: pauseAfter.value,
      inputWaitMinutes: waitIn.value,
      cwd: cwd.value,
      webhook: webhookBox.querySelector('input').checked,
      // 069 K: editing leaves "enabled" alone – the switch on the card / in its window is the one place for it
      ...(enableBox ? { enabled: enableBox.querySelector('input').checked } : {}),
      ...(io ? io.values() : {}),
      ...(fe ? fe.values() : {}),
    };
    saving = true;
    let r;
    try {
      r = clone ? await window.ccs.cloneSchedule(dir, v.cloneOf, { toDir: target.value, values }) : await window.ccs.saveTask(dir, v.editId, values);
    } finally {
      saving = false;
    }
    if (!r.ok) {
      fill(err, mark('error', r.error));
      const el = fields[r.field];
      if (el) {
        el.closest('.field')?.classList.add('bad');
        if (el.closest('details')) el.closest('details').open = true;
        el.focus?.();
        el.scrollIntoView?.({ block: 'center' });
      } else err.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    closeModal();
    if (fe && !v.editId) await fe.afterSave(r.id);
    const nm = values.name.trim();
    if (clone) {
      const where = r.dir && r.dir !== dir ? ` in ${(v.targets || []).find((t) => t.dir === r.dir)?.name || r.dir}` : '';
      toast(`✓ copied as "${r.name}"${where}${r.enabled ? '' : ' (paused)'}${r.files ? ` · ${r.files} file${r.files === 1 ? '' : 's'} copied` : ''}${r.warnings?.length ? ` · ${r.warnings.join(' · ')}` : ''}`, r.warnings?.length ? 'warn' : 'ok');
      // the clone in another project is not on this list – keep the selection as it was
      if (r.dir && r.dir !== dir) {
        state.sig = null;
        return refresh();
      }
    } else if (!test) {
      // 069 K (P2-9, P3-8): what happens next, and a way to try it at once
      const p = lastPrev && lastPrev.ok && values.schedule.trim() === sched.value.trim() ? lastPrev : null;
      const on = enableBox ? values.enabled : cur ? cur.enabled : true;
      const when = !on ? 'paused – it will not run on its schedule' : p ? (p.next[0] ? `next run ${p.next[0]}` : 'no next run – the time is in the past') : values.webhook ? 'runs when its webhook is called' : '';
      toast(`✓ Saved “${nm}”${when ? ` · ${when}` : ''}`, 'ok', { action: { label: 'Run once now', run: () => runNow({ id: r.id, name: nm }, dir) } });
    }
    if (dir === state.dir) state.task = r.id;
    state.sig = null;
    await refresh();
    if (proj.home) inboxPoll(); // 173 e2: the Inbox's list now
    if (test) {
      await runNow({ id: r.id, name: nm }, dir);
      openTaskView(r.id, dir);
    }
  }
  const more = v.editId
    ? h('button', {
        type: 'button',
        class: 'btn ghost icon tf-more',
        title: 'More',
        'aria-label': 'More for this automation',
        'aria-haspopup': 'menu',
        onclick: (e) =>
          ctxMenu(e, [
            [menuLabel('copy', 'Duplicate…'), () => (closeModal(), taskDialog(v.editId, { clone: true }))],
            [h('span', { class: 'mi danger' }, menuLabel('trash', 'Delete automation…')), () => deleteTaskDlg({ id: v.editId, name: v.name })],
          ]),
      }, I('more'))
    : null;

  const body = h(
    'div',
    { class: 'dlg-body tf-body' },
    h(
      'div',
      { class: 'tf-main' },
      target ? field('Project', target, targetHint) : null,
      sec('sec-what', 'What', field('Name', name), h('div', { class: 'field tf-prompt' }, h('div', { class: 'tf-lab-row' }, h('label', {}, 'Prompt'), fullBtn), prompt)),
      sec('sec-when', 'When', h('div', { class: 'tf-chips', role: 'group', 'aria-label': 'How often' }, chips), presetRow, schedField, prev, asleep),
      sec('sec-how', 'How', field('Agent', agent, homeAgentNote, agentMiss, agentHint, subHint), h('div', { class: 'tf-nums' }, field('Time limit (min)', timeout, h('div', { class: 'hint' }, '0 = no limit')), field('Pause after', pauseAfter, h('div', { class: 'hint' }, 'failures in a row · 0 = never'))), fine),
      sec('sec-check', 'Check', h('div', { class: 'tf-row tf-row-check' }, check('verify', 'Verify the result', 'A model reads the result and marks the run done / with a remark / failed'), field('Verifier model', verifyModel)), field('Criteria for the verifier', crit)),
      h('details', { class: 'form-sec sec-adv', open: !!(v.cwd || v.webhook) }, h('summary', { class: 'form-sec-title' }, 'Advanced'), h('div', { class: 'tf-adv' }, h('div', { class: 'tf-row' }, field('Folder', cwd, h('div', { class: 'hint' }, 'a subfolder of the project to run in')), field('Wait for an answer (min)', waitIn, h('div', { class: 'hint' }, 'when the agent asks you (inputs)'))), webhookBox, io ? io.el : null, fe ? fe.el : null)),
      err,
    ),
    h('aside', { class: 'tf-side', 'aria-label': 'Summary' }, h('div', { class: 'tf-side-title' }, 'Summary'), sumWhen, sumNext, sumHow, sumState, enableBox, testBtn),
  );
  const title = clone ? 'Duplicate' : v.editId ? 'Edit' : 'New automation';
  const dlg = h(
    'div',
    {
      class: `dialog task-form${isNew ? ' is-new' : ''}`,
      onkeydown: (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) return e.preventDefault(), save();
        // Esc in the full-screen prompt leaves the full screen – it does not close the form (and lose the text)
        if (e.key === 'Escape' && dlg.classList.contains('prompt-full')) return e.preventDefault(), e.stopPropagation(), setFull(false);
      },
    },
    h('div', { class: 'dlg-head tf-head' }, backBtn('modal', ''), h('span', { class: 'tf-title' }, h('span', { class: 'tf-kind' }, title), clone || v.editId ? h('span', { class: 'tf-name' }, clone ? srcName : v.name) : null, h('span', { class: 'tf-proj dim' }, proj.home ? 'Inbox · Assistant' : proj.name)), h('button', { class: 'x', title: 'close (esc)', onclick: closeModal }, I('close'))),
    body,
    h(
      'div',
      { class: 'dlg-foot tf-foot' },
      more,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn primary save', type: 'button', onclick: () => save() }, clone ? 'Create copy' : 'Save', h('span', { class: 'tf-kbd', 'aria-hidden': 'true' }, '⌘↵')),
    ),
  );
  for (const el of [webhookBox.querySelector('input'), body.querySelector('[name=verify]'), ...asleep.querySelectorAll('input')]) el.addEventListener('change', () => (el === webhookBox.querySelector('input') ? preview() : summary()));
  for (const el of [timeout, verifyModel]) el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', summary);
  showMode();
  showAgent();
  fromText();
  preview();
  openModal(dlg);
  requestAnimationFrame(() => {
    grow(prompt);
    grow(crit);
    // "Edit limit…" in a run's result opens the form at that field
    const el = focus && fields[focus];
    if (el) {
      el.closest("details")?.setAttribute("open", "");
      el.scrollIntoView?.({ block: "center" });
      el.focus();
      el.select?.();
    }
  });
}

async function deleteTaskDlg(s, dir = state.dir) {
  // files uploaded to the task (022): only with the box ticked – they may be needed elsewhere
  const tf = window.ccs.taskFiles ? await window.ccs.taskFiles(dir, s.id).catch(() => null) : null;
  const n = tf?.ok ? (tf.uploaded || []).length : 0;
  const box = n ? h('input', { type: 'checkbox', class: 'del-files' }) : null;
  const text = h('span', {}, 'Delete automation ', h('b', {}, `"${s.name}"`), ' from domek.json? The history of its runs stays.', box ? h('label', { class: 'check del-files-l' }, box, ` also delete its ${n} uploaded file${n === 1 ? '' : 's'} (.domek/files/${s.id}/)`) : null);
  confirmDlg(text, 'Delete automation', async () => {
    const r = await window.ccs.deleteTask(dir, s.id, box?.checked ? { deleteFiles: true } : undefined);
    if (!r.ok) return toast(`✗ ${r.error}`, 'err');
    if (state.task === s.id) state.task = null;
    toast(`✓ deleted "${s.name}"`, 'ok');
    state.sig = null;
    refresh();
    if (projOf(dir)?.home) inboxPoll(); // 173 e2
  });
}

// ---------- history entry ----------
function deleteRunDlg(r) {
  const dir = curDir();
  confirmDlg(h('span', {}, 'Delete history entry ', h('b', {}, `"${r.name}"`), ` from ${r.when || r.startedAt}?`), 'Delete entry', async () => {
    const x = await window.ccs.deleteRun(dir, r.id);
    if (!x.ok) return toast(`✗ ${x.error}`, 'err');
    const key = tabKey({ type: 'run', dir, runId: r.id });
    if (tabOf(key)) closeTab(key);
    state.sig = null;
    refresh();
  });
}
async function copyResume(r) {
  const x = await window.ccs.copyResume(curDir(), r.id);
  // in a browser the clipboard may be blocked (plain http) – then the toast still shows the command
  toast(x.ok ? `${x.copied === false ? '⧉ command (copy it by hand)' : '⧉ copied'}: ${x.command}` : `✗ ${x.error}`, x.ok ? 'ok' : 'err');
}
async function rescan() {
  const x = await window.ccs.rescan();
  toast(x.ok ? (x.already ? 'already searching…' : '↻ searching the disk for domek.json…') : `✗ ${x.error}`, x.ok ? 'info' : 'err');
  refresh();
}
/** Take over a detached session – its old process is stopped (when provably its own), then a new terminal. */
function takeOver(r) {
  if (r.detached === 'asleep') return openTerm('takeover', r.id);
  confirmDlg(`Take over this session? ${agentInfo(r.agent).short} still runs without a terminal (process ${r.pid || '?'}) – it is stopped (any unsaved turn is lost) and the session resumes here with its history.`, 'Take over', () => openTerm('takeover', r.id));
}
async function stopRun(r) {
  // an asleep session (no process – here or in the serve) ends in its terminal: End session
  const sleeping = r.live && (state.act?.active || []).some((a) => a.type === 'term' && a.pty === r.live && a.state === 'sleeping');
  if (r.kind === 'session' && r.mode !== 'chat' && sleeping) return endRow({ type: 'term', pty: r.live, title: plainTitle(r.title || r.name || 'session'), agent: r.agent });
  const x = await window.ccs.stopRun(curDir(), r.id);
  toast(x.ok ? (x.ended ? '■ session ended – Continue brings it back' : '■ stopping…') : `✗ ${x.error}`, x.ok ? 'run' : 'err');
  refresh();
}

// ---------- projects ----------
async function addFolder() {
  const command = await window.ccs.defaultCommand();
  if (window.ccs.searchDirs) return folderDialog(command);
  // an old backend without the folder search: the native dialog (desktop) only
  const dir = await window.ccs.pickFolder?.();
  if (dir) projectDialog({ edit: false, dir, command });
}

/** Characters of the name that match the query tokens (substring first, else in-order characters) – for <mark>. */
function matchMask(name, q) {
  const low = name.toLowerCase();
  const hit = new Array(name.length).fill(false);
  for (const t of q.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = low.indexOf(t);
    if (at >= 0) {
      for (let i = at; i < at + t.length; i++) hit[i] = true;
      continue;
    }
    const tmp = [];
    let j = 0;
    for (let i = 0; i < low.length && j < t.length; i++) if (low[i] === t[j]) (tmp.push(i), j++);
    if (j === t.length) for (const i of tmp) hit[i] = true;
  }
  return hit;
}
/** The name with matching characters in <mark> (text nodes only – folder names are untrusted). */
function markName(name, q) {
  if (!q) return name;
  const hit = matchMask(name, q);
  const out = [];
  let i = 0;
  while (i < name.length) {
    let j = i;
    while (j < name.length && hit[j] === hit[i]) j++;
    out.push(hit[i] ? h('mark', {}, name.slice(i, j)) : name.slice(i, j));
    i = j;
  }
  return out;
}

/**
 * "Add folder" (024): a search field over a list – suggestions on an empty field, fuzzy search of $HOME for text,
 * path mode (breadcrumbs + subfolders) for "~…" or "/…". A click enters a folder, "Add" (or Enter on the
 * highlighted row) adds it, ↑/↓ move, Tab completes. The native "Browse…" stays in the desktop app.
 */
function folderDialog(command) {
  const phone = isPhone();
  const fp = { seq: 0, shown: null, items: [], sel: -1, home: state.web?.home || null, cur: null, timer: null, retry: null };
  const q = h('input', { type: 'text', class: 'fp-q', name: 'folder', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', enterkeyhint: 'go', autofocus: !phone, placeholder: 'Search folders, or type ~/ to browse', 'aria-label': 'Search folders', role: 'combobox', 'aria-controls': 'fpList', 'aria-expanded': 'true' });
  const list = h('div', { class: 'fp-list', id: 'fpList', role: 'listbox', tabindex: '-1', autofocus: phone });
  const crumbs = h('div', { class: 'fp-crumbs hidden' });
  const here = h('div', { class: 'fp-here hidden' });
  const err = h('div', { class: 'form-err' });
  const cmd = h('input', { type: 'text', name: 'command', value: command || 'claude', spellcheck: 'false', autocapitalize: 'off' });
  const found = h('div', { class: 'hint' });
  const check = async () => {
    const i = await window.ccs.commandInfo(cmd.value);
    found.className = `hint ${i.found ? 'ok' : 'warn'}`;
    fill(found, i.found ? mark('check', `found "${i.bin}"`) : humanError(`"${i.bin}" not found in PATH`));
  };
  cmd.addEventListener('input', check);
  check();
  const adv = h(
    'details',
    { class: 'fp-adv' },
    h('summary', {}, 'Advanced', h('span', { class: 'dim' }, ' · which program runs Claude Code')),
    h('div', { class: 'field' }, cmd, found, h('div', { class: 'hint' }, 'Leave “claude” unless you use your own wrapper.'), h('div', { class: 'hint' }, 'It must accept Claude Code’s options (-p, --output-format stream-json, --session-id, --resume…), e.g. claude, your own wrapper, "npx @anthropic-ai/claude-code".')),
  );
  // by default nothing is written into the folder (its automations live in ~/.domek)
  const keep = keepInProjectBox();
  // "New folder…" – a small form (parent = the folder being browsed, or ~; name; optional git init)
  const canCreate = typeof window.ccs.createFolder === 'function';
  const nf = { parentEdited: false, busy: false };
  const nfParent = h('input', { type: 'text', class: 'nf-parent mono', name: 'parent', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', 'aria-label': 'Create in folder', oninput: () => (nf.parentEdited = true) });
  const nfName = h('input', { type: 'text', class: 'nf-name', name: 'newFolder', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', enterkeyhint: 'done', placeholder: 'new-project', 'aria-label': 'New folder name', maxlength: '255' });
  const nfGit = h('input', { type: 'checkbox', class: 'nf-git', name: 'gitInit' });
  const nfErr = h('div', { class: 'form-err nf-err' });
  const nfCreate = h('button', { type: 'button', class: 'btn primary nf-create', onclick: () => createFromForm() }, 'Create and add');
  const newBox = h(
    'div',
    { class: 'nf-box hidden', role: 'group', 'aria-label': 'New folder' },
    h('div', { class: 'nf-head' }, h('span', { class: 'nf-title' }, I('plus', 14), 'New folder'), h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'x nf-close', title: 'Close', 'aria-label': 'Close new folder', onclick: () => toggleNew(false) }, I('close'))),
    h('label', { class: 'nf-field' }, h('span', { class: 'nf-lab' }, 'In'), nfParent),
    h('label', { class: 'nf-field' }, h('span', { class: 'nf-lab' }, 'Name'), nfName),
    h('div', { class: 'nf-foot' }, h('label', { class: 'nf-check' }, nfGit, ' git init'), h('span', { class: 'spacer' }), nfCreate),
    nfErr,
  );
  const newBtn = canCreate ? h('button', { type: 'button', class: 'btn fp-new', title: 'Create a new folder and add it', onclick: () => toggleNew(newBox.classList.contains('hidden')) }, I('plus', 14), 'New folder…') : null;
  const dlg = dialogBox(
    'Add a folder',
    [q, crumbs, list, here, newBox, err, keep.el, adv],
    [window.ccs.pickFolder ? h('button', { class: 'btn', onclick: browse, title: 'Choose a folder in the system dialog' }, 'Browse…') : null, newBtn, h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: closeModal }, 'Cancel')],
    'folder-dlg',
  );

  const short = (p) => (fp.home && (p === fp.home || p.startsWith(`${fp.home}/`)) ? `~${p.slice(fp.home.length)}` : tilde(p));
  const alive = () => dlg.isConnected;

  // the parent shown in the form follows the browsed folder until the user edits it
  const parentDefault = () => short(fp.cur?.path || fp.home || '~');
  function toggleNew(open) {
    newBox.classList.toggle('hidden', !open);
    newBtn?.classList.toggle('on', open);
    nfErr.textContent = '';
    if (!open) return;
    if (!nf.parentEdited) nfParent.value = parentDefault();
    nfName.focus();
  }
  /** creates `name` in `parent`, then adds it as a project and opens it (add → saveProject). */
  async function createFolder(parent, name, git, errBox) {
    if (nf.busy) return;
    nf.busy = true;
    errBox.textContent = '';
    let r;
    try {
      r = await window.ccs.createFolder(parent, name, { git });
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    nf.busy = false;
    if (!alive()) return;
    if (!r?.ok) return void fill(errBox, mark('error', r?.error || 'could not create the folder'));
    await add(r.path, false, r.gitError ? [`✓ folder created and added: ${short(r.path)} – git init failed: ${r.gitError}`, 'err'] : [`✓ folder created${r.git ? ' (git init)' : ''} and added: ${short(r.path)}`, 'ok']);
  }
  const createFromForm = () => createFolder(nfParent.value.trim() || '~', nfName.value, nfGit.checked, nfErr);
  nfName.addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), createFromForm()));
  nfParent.addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), nfName.focus()));
  /** the "Create ~/x/new" row – shown in path mode when the typed last segment names no existing subfolder. */
  function createRow(parent, name) {
    const n = fp.items.length;
    const target = `${short(parent)}/${name}`.replace(/^~\/\//, '~/');
    const go = () => createFolder(parent, name, nfGit.checked, err);
    const el = h(
      'div',
      { class: 'fp-row fp-create', id: `fpRow${n}`, role: 'option', title: `Create the folder ${target} and add it`, onclick: go, onmousemove: () => fp.sel !== n && select(n, false) },
      h('span', { class: 'fp-create-ic', 'aria-hidden': 'true' }, I('plus', 14)),
      h('span', { class: 'fp-txt' }, h('span', { class: 'fp-name' }, 'Create ', h('b', {}, name)), h('span', { class: 'fp-path' }, target)),
      h('button', { type: 'button', class: 'btn tiny primary fp-add', onclick: (e) => (e.stopPropagation(), go()) }, 'Create'),
    );
    fp.items.push({ el, path: null, create: go });
    return el;
  }

  async function add(p, registered, msg /* [text, kind] instead of the default toast */) {
    err.textContent = '';
    if (registered) {
      // already added: open it (saveProject would rewrite its command)
      closeModal();
      state.dir = p;
      state.sig = null;
      return refresh();
    }
    const r = await window.ccs.saveProject(p, cmd.value, { edit: false, inProject: keep.input.checked });
    if (!r.ok) return void fill(err, mark('error', r.error));
    closeModal();
    toast(...(msg || [`✓ folder added: ${short(r.dir)}${keep.input.checked ? ' – automations in its domek.json' : ''}`, 'ok']));
    state.dir = r.dir;
    state.sig = null;
    refresh();
  }
  async function browse() {
    const d = await window.ccs.pickFolder();
    if (d) add(d, false);
  }
  /** Enter a folder: path mode on its subfolders (rendered now – setting .value fires no input event). */
  function enter(p) {
    q.value = `${short(p)}/`;
    if (!phone) q.focus();
    run(true);
  }

  function select(i, scroll = true) {
    fp.sel = fp.items.length ? Math.max(-1, Math.min(i, fp.items.length - 1)) : -1;
    fp.items.forEach((it, k) => it.el.classList.toggle('sel', k === fp.sel));
    const cur = fp.items[fp.sel];
    q.setAttribute('aria-activedescendant', cur ? cur.el.id : '');
    if (cur && scroll) cur.el.scrollIntoView({ block: 'nearest' });
  }

  function row(d, query) {
    const n = fp.items.length;
    const el = h(
      'div',
      { class: `fp-row${d.registered ? ' added' : ''}`, id: `fpRow${n}`, role: 'option', title: d.path, onclick: () => enter(d.path), onmousemove: () => fp.sel !== n && select(n, false) },
      h('span', { class: 'fic fic-dir', 'aria-hidden': 'true' }),
      h(
        'span',
        { class: 'fp-txt' },
        h('span', { class: 'fp-name' }, markName(d.name, query)),
        h('span', { class: 'fp-path' }, short(d.path)),
      ),
      h(
        'span',
        { class: 'fp-tags' },
        d.registered ? h('span', { class: 'fp-tag ok' }, mark('check', 'added')) : null,
        !d.registered && d.hasConfig ? h('span', { class: 'fp-tag cfg' }, 'domek.json') : null,
        !d.registered && d.project ? h('span', { class: 'fp-tag' }, 'project') : null,
      ),
      h('button', { type: 'button', class: `btn tiny fp-add${d.registered ? '' : ' primary'}`, onclick: (e) => (e.stopPropagation(), add(d.path, d.registered)) }, d.registered ? 'Open' : 'Add'),
    );
    fp.items.push({ el, path: d.path, registered: !!d.registered });
    return el;
  }
  const section = (title) => h('div', { class: 'fp-sec' }, title);
  const note = (text, cls = '') => h('div', { class: `fp-note ${cls}` }, text);

  function setCrumbs(r) {
    if (!r) return crumbs.classList.add('hidden');
    const rel = r.path === fp.home ? '' : r.path.slice(fp.home.length + 1);
    const segs = rel ? rel.split('/') : [];
    const parts = [h('button', { type: 'button', class: 'fp-crumb', onclick: () => enter(fp.home) }, '~')];
    segs.forEach((s, i) => {
      const p = `${fp.home}/${segs.slice(0, i + 1).join('/')}`;
      parts.push(h('span', { class: 'fp-sep' }, '/'), h('button', { type: 'button', class: 'fp-crumb', onclick: () => enter(p) }, s));
    });
    fill(crumbs, r.parent ? h('button', { type: 'button', class: 'fp-crumb fp-up', title: 'Up one folder', onclick: () => enter(r.parent) }, '‹') : null, parts);
    crumbs.classList.remove('hidden');
  }
  function setHere(r) {
    fp.cur = r?.path ? { path: r.path, registered: !!r.registered } : null;
    if (!nf.parentEdited) nfParent.value = parentDefault(); // 073
    if (!fp.cur) return here.classList.add('hidden');
    fill(
      here,
      h('span', { class: 'fic fic-dir', 'aria-hidden': 'true' }),
      h('span', { class: 'fp-here-path mono', title: r.path }, short(r.path)),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: `btn${fp.cur.registered ? '' : ' primary'} fp-here-add`, onclick: () => add(fp.cur.path, fp.cur.registered) }, fp.cur.registered ? 'Open (added)' : 'Add this folder'),
    );
    here.classList.remove('hidden');
  }

  /** Puts a result on screen; keeps the highlighted row (by path) and the scroll when the same query comes back. */
  function show(query, kids, keep) {
    const prevPath = keep ? fp.items[fp.sel]?.path : null;
    const top = list.scrollTop;
    fp.items = [];
    fill(list, kids(query));
    fp.shown = query;
    const i = prevPath ? fp.items.findIndex((it) => it.path === prevPath) : -1;
    // a browsed folder ("~/code/") starts with no row highlighted (Enter adds the folder itself); otherwise the first
    select(i >= 0 ? i : fp.items.length && !(/^[~/]/.test(query) && /[/~]$/.test(query)) ? 0 : -1, !keep);
    if (keep) list.scrollTop = top;
    else list.scrollTop = 0;
  }

  async function run(now = false, keep = false) {
    clearTimeout(fp.timer);
    clearTimeout(fp.retry);
    if (!now) return void (fp.timer = setTimeout(() => run(true), 150));
    const query = q.value.trim();
    const seq = ++fp.seq;
    err.textContent = '';
    let r;
    try {
      r = query ? await window.ccs.searchDirs(query) : await window.ccs.suggestedProjects();
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (!alive() || seq !== fp.seq) return; // closed, or a newer query is on its way
    if (r?.home) fp.home = r.home;
    const pathMode = r?.mode === 'path' || /^[~/]/.test(query);
    if (!r?.ok) {
      setCrumbs(null);
      setHere(null);
      show(query, () => note(pathMode ? `${r?.error || 'cannot open this folder'} – only folders inside your home folder (~) can be added.` : r?.error || 'search failed', 'err'), false);
      return;
    }
    if (pathMode) {
      setCrumbs(r);
      // a half-typed last segment (~/co): the list filters the parent – the bar always names the folder it shows
      setHere(r);
      show(query, (qq) => {
        const seg = qq.endsWith('/') || qq === '~' ? '' : qq.replace(/^~(?=[^/])/, '~/').split('/').pop(); // "~sm" = "~/sm"
        // "Create ~/x/new" when the typed name is not an existing subfolder (an exact, case-insensitive match –
        // macOS folders are case-insensitive); the server validates the name again
        const offer = canCreate && seg && !/^[.~]/.test(seg) && seg.trim() === seg && !r.results.some((d) => d.name.toLowerCase() === seg.toLowerCase());
        const rows = r.results.map((d) => row(d, seg));
        if (!rows.length && !offer) return note(seg ? `No folder starting with “${seg}” here.` : 'No subfolders here.', 'dim');
        return offer ? [...rows, createRow(r.path, seg)] : rows;
      }, keep);
    } else {
      setCrumbs(null);
      setHere(null);
      show(query, () => {
        const out = [];
        if (!query) {
          if (r.recent?.length) out.push(section('Recent'), ...r.recent.map((d) => row(d, '')));
          out.push(section('Suggested projects'));
          if (r.suggested?.length) out.push(...r.suggested.map((d) => row(d, '')));
          else out.push(note(r.indexing ? 'Looking for projects in your home folder…' : 'No other projects found in your home folder.', 'dim'));
          out.push(section('Browse'), row({ name: 'Home folder', path: fp.home || '~' }, ''));
        } else if (r.results.length) out.push(...r.results.map((d) => row(d, query)));
        else out.push(note(r.indexing ? 'Still indexing your home folder…' : `No folder matches “${query}”. Type a path (~/…) to browse.`, 'dim'));
        if (r.indexing) out.push(note('indexing…', 'fp-indexing'));
        return out;
      }, keep);
      if (r.indexing) fp.retry = setTimeout(() => alive() && q.value.trim() === query && run(true, true), 1500);
    }
  }

  q.addEventListener('input', () => run());
  q.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!fp.items.length) return;
      const n = fp.items.length;
      return select(fp.sel < 0 ? (e.key === 'ArrowDown' ? 0 : n - 1) : (fp.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
    }
    if (e.key === 'Tab' && !e.shiftKey && fp.items[fp.sel]?.path && fp.shown === q.value.trim()) {
      e.preventDefault();
      return enter(fp.items[fp.sel].path);
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      // only what is on screen for this exact text – never a stale list from a previous query
      if (fp.shown !== q.value.trim()) return;
      const it = fp.items[fp.sel];
      if (it?.create) it.create(); // 073
      else if (it) add(it.path, it.registered);
      else if (fp.cur && /[/~]$/.test(q.value.trim())) add(fp.cur.path, fp.cur.registered);
    }
  });
  openModal(dlg);
  run(true);
}

const KEEP_IN_PROJECT_LABEL = 'Keep automations in the project folder';
const KEEP_IN_PROJECT_HINT = 'domek.json – can be committed to git';
/** the "Keep automations in the project folder" box of Add a folder (off: nothing is written into the folder). */
function keepInProjectBox() {
  const input = h('input', { type: 'checkbox', class: 'keep-in-project', name: 'inProject' });
  const el = h(
    'label',
    { class: 'keep-box', title: 'Off: the folder stays untouched – its automations are kept in ~/.domek. You can change it later in the project settings (c).' },
    input,
    h('span', { class: 'keep-txt' }, h('span', {}, KEEP_IN_PROJECT_LABEL), h('span', { class: 'dim small' }, ` (${KEEP_IN_PROJECT_HINT})`)),
  );
  return { el, input };
}
/**
 * project settings – where its domek.json is (the project folder or domek.sh's ~/.domek) and the switch
 * that moves it there and back (the content is copied byte for byte, the approval stays).
 */
function configLocationField(dir) {
  const input = h('input', { type: 'checkbox', class: 'keep-in-project', name: 'inProject', disabled: true });
  const where = h('div', { class: 'hint mono keep-where' }, '…');
  const msg = h('div', { class: 'keep-msg' });
  const show = (loc) => {
    input.checked = loc.where === 'project';
    input.disabled = false;
    fill(where, loc.where === 'project' ? 'In the project folder: ' : 'In domek.sh (nothing in the folder): ', tilde(loc.path));
  };
  const load = async () => {
    const r = await window.ccs.configLocation?.(dir).catch((e) => ({ ok: false, error: e.message }));
    if (!r?.ok) return void fill(where, r?.error || 'unknown');
    show(r);
  };
  input.addEventListener('change', async () => {
    const to = input.checked ? 'project' : 'home';
    input.disabled = true;
    fill(msg);
    const r = await window.ccs.moveConfig(dir, to).catch((e) => ({ ok: false, error: e.message }));
    if (!r?.ok) {
      fill(msg, mark('error', r?.error || 'could not move the file'));
      return void load();
    }
    await load();
    if (r.moved) toast(to === 'project' ? `✓ automations moved into ${tilde(r.to)}` : `✓ automations moved to domek.sh – ${tilde(dir)} is untouched`, 'ok');
    if (r.warning) fill(msg, h('div', { class: 'hint warn' }, mark('warning', r.warning)));
    state.sig = null;
    refresh();
  });
  load();
  return h(
    'div',
    { class: 'field keep-field' },
    h('div', { class: 'lab' }, 'Automations'),
    h('label', { class: 'keep-box' }, input, h('span', { class: 'keep-txt' }, h('span', {}, KEEP_IN_PROJECT_LABEL), h('span', { class: 'dim small' }, ` (${KEEP_IN_PROJECT_HINT})`))),
    where,
    msg,
  );
}

function projectDialog({ edit, dir, command }) {
  const cmd = h('input', { type: 'text', name: 'command', value: command || 'claude', spellcheck: 'false', autofocus: true });
  const found = h('div', { class: 'hint' });
  const err = h('div', { class: 'form-err' });
  const check = async () => {
    const i = await window.ccs.commandInfo(cmd.value);
    found.className = `hint ${i.found ? 'ok' : 'warn'}`;
    fill(found, i.found ? mark('check', `found "${i.bin}"`) : humanError(`"${i.bin}" not found in PATH`));
  };
  cmd.addEventListener('input', check);
  check();
  const keep = edit ? null : keepInProjectBox(); // 112 e2
  const save = async () => {
    const r = await window.ccs.saveProject(dir, cmd.value, edit ? { edit } : { edit, inProject: keep.input.checked });
    if (!r.ok) return void fill(err, mark('error', r.error));
    closeModal();
    toast(`✓ ${edit ? 'command saved' : 'folder added'}: ${tilde(r.dir)}`, 'ok');
    if (!edit) state.dir = r.dir;
    state.sig = null;
    refresh();
    // the folder has its own domek.json with tasks – show them for approval right away
    if (r.pending) approveDlg({ dir: r.dir, name: r.dir.split('/').pop() });
  };
  cmd.addEventListener('keydown', (e) => e.key === 'Enter' && save());
  const folderField = h('div', { class: 'field' }, h('div', { class: 'lab' }, 'Folder'), h('div', { class: 'mono small' }, tilde(dir)));
  openModal(
    dialogBox(
      edit ? `Project settings · ${dir.split('/').pop()}` : 'Add a folder with schedules',
      [
        folderField,
        h('div', { class: 'field' }, h('label', {}, 'CLI command'), cmd, found, h('div', { class: 'hint' }, 'Must accept Claude Code flags (-p, --output-format stream-json, --session-id, --resume…), e.g. claude, your own wrapper, "npx @anthropic-ai/claude-code".')),
        edit ? configLocationField(dir) : keep.el,
        err,
      ],
      [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: save }, edit ? 'Save' : 'Add folder')],
      'small',
    ),
  );
}
function hideProjectDlg(p) {
  confirmDlg(h('span', {}, 'Remove ', h('b', {}, `"${p.name}"`), ' from domek.sh? Its schedule stops running. Nothing is deleted – domek.json and the history stay on disk; bring it back with “+ Add folder”.'), 'Remove from list', async () => {
    if (offline()) return toast(OFFLINE_TEXT, 'warn');
    const r = await window.ccs.hideProject(p.dir).catch((e) => ({ ok: false, error: e.message }));
    if (!r.ok) return toast(`✗ ${r.error}`, 'err');
    state.dir = null;
    state.sig = null;
    // one click back – the same entry (approval kept), for a few minutes
    if (r.undo && window.ccs.unhideProject)
      toast(`Removed "${p.name}" from the list`, 'info', {
        action: {
          label: 'Undo',
          run: async () => {
            const u = await window.ccs.unhideProject(p.dir).catch((e) => ({ ok: false, error: e.message }));
            if (!u?.ok) return toast(`✗ ${u?.error || 'could not undo'}`, 'err');
            state.dir = u.dir || p.dir;
            state.sig = null;
            refresh();
          },
        },
      });
    refresh();
  });
}

/** A project found by discovery: show what it would run (command + every task) before it is approved. */
async function approveDlg(p) {
  const info = window.ccs.pendingInfo ? await window.ccs.pendingInfo(p.dir).catch((e) => ({ ok: false, error: e.message })) : { ok: false, error: 'not supported' };
  if (!info.ok) return toast(`✗ ${info.error}`, 'err');
  // every field that decides what runs (per task: mode, command, cwd, webhook, agent, model and any other
  // field), the dangerous ones in red; all values are text nodes (the file may come from anyone)
  const row = (label, value, bad = false) => (value == null || value === '' ? null : h('div', { class: `mono small${bad ? ' approve-bad' : ''}` }, h('span', { class: 'dim' }, `${label}: `), String(value)));
  const tasks = info.schedules.length
    ? info.schedules.map((s) =>
        h(
          'div',
          { class: `field${s.danger?.length ? ' approve-danger' : ''}` },
          h('div', { class: 'lab' }, `${s.name || '(no name)'} · ${s.webhook ? `${s.schedule ? `${s.schedule} + ` : ''}webhook` : s.schedule}${s.enabled ? '' : ' · disabled'}`),
          s.danger?.length ? h('div', { class: 'banner err small' }, `⚠ ${s.danger.join(' · ')}`) : null,
          row('mode', s.permissionMode, s.permissionMode === 'bypassPermissions'),
          s.agent && s.agent !== 'claude' ? row('agent', s.agent) : null,
          row('model', s.model),
          row('command', s.command, true),
          row('cwd', s.cwd, (s.danger || []).some((d) => /outside/.test(d))),
          row('prompt', s.prompt),
          row('check', s.check),
          ...Object.entries(s.other || {}).map(([k, v]) => row(k, v)),
        ),
      )
    : [h('div', { class: 'small dim' }, 'No automations in this file.')];
  // approving is local only (the server answers 403 to a phone / another computer): there the dialog shows how to
  // approve on the server machine instead of a button that cannot work
  const remote = !!state.web && !state.web.localRequest;
  const cliLine = `domek projects approve ${shQuote(info.dir || p.dir)}`;
  const errBox = h('div', { class: 'banner err approve-err', role: 'alert', hidden: true });
  const remoteBox = h(
    'div',
    { class: 'field approve-remote', hidden: !remote },
    h('div', { class: 'hint warn' }, 'Approving works only on the computer that runs domek.sh (the app or a browser on it), or in its terminal:'),
    h('div', { class: 'alias-hint-row' }, h('code', { class: 'alias-hint-line mono small' }, cliLine), h('button', { type: 'button', class: 'btn small approve-copy', onclick: () => copyText(cliLine, 'command copied – run it in a terminal on that computer') }, I('copy', 14), 'Copy')),
  );
  const approveBtn = info.canApprove && !remote ? h('button', { class: 'btn primary', onclick: () => approve() }, 'Approve') : null;
  const showErr = (msg) => {
    errBox.textContent = `✗ ${msg}`;
    errBox.hidden = false;
    toast(`✗ ${msg}`, 'err');
  };
  const approve = async () => {
    let r;
    try {
      r = await window.ccs.approveProject(p.dir, info.sig);
    } catch (e) {
      r = { ok: false, error: e.message, notHere: /only from a browser on the server machine/.test(e.message || '') };
    }
    if (r?.notHere) {
      // refused: not the server machine – swap the button for the terminal command
      errBox.hidden = true;
      remoteBox.hidden = false;
      approveBtn?.remove();
      toast('Approve on the computer that runs domek.sh', 'warn');
      return;
    }
    if (!r?.ok) {
      showErr(r?.error || 'could not approve');
      if (/changed since/.test(r?.error || '')) closeModal(), approveDlg(p); // the file changed while it was open: show the new one
      return;
    }
    closeModal();
    toast(`✓ approved "${p.name}" – its schedule runs now`, 'run');
    state.sig = null;
    refresh();
  };
  const why =
    info.reason === 'command-changed'
      ? 'This domek.json changed outside domek.sh since you approved it (edited by hand, by an agent or by git).'
      : info.reason === 'agent-changed'
        ? 'The Claude Code settings of this folder changed since you approved it – hooks, env, helpers or MCP servers in .claude/settings*.json or .mcp.json (edited by hand, by an agent or by git). Claude Code runs them with every automation.'
        : 'This domek.json was not written by domek.sh (found on disk or in a folder you added).';
  // hooks / env / MCP servers Claude Code runs on its own in this folder; changed ones in red
  const ag = info.agent;
  const agentBox =
    ag && (ag.items?.length || ag.removed?.length)
      ? h(
          'div',
          { class: 'field' },
          h('div', { class: 'lab' }, 'Claude Code settings of the folder (run with every automation)'),
          ...ag.items.map((x) => row(`${x.file} › ${x.key}${ag.compared && x.status !== 'same' ? ` [${x.status}]` : ''}`, String(x.value), ag.compared ? x.status !== 'same' : true)),
          ...(ag.removed || []).map((l) => row(`${l} [removed]`, '–', true)),
        )
      : null;
  openModal(
    dialogBox(
      `Approve ${p.name}?`,
      [
        h('div', { class: 'small dim' }, `${why} Its automations do not run until you approve it – check the command, the permission mode and every prompt.`),
        h('div', { class: 'field' }, h('div', { class: 'lab' }, 'Folder'), h('div', { class: 'mono small' }, info.dir)),
        h('div', { class: 'field' }, h('div', { class: 'lab' }, 'CLI command'), h('div', { class: `mono small${info.commandOwn ? ' approve-bad' : ''}` }, info.command), info.commandOwn ? h('div', { class: 'hint warn' }, 'not the default command – it runs instead of Claude Code') : null),
        info.defaults ? h('div', { class: 'field' }, h('div', { class: 'lab' }, 'Defaults for every task'), ...Object.entries(info.defaults).map(([k, v]) => row(k, v, k === 'permissionMode' && v === 'bypassPermissions'))) : null,
        info.extra?.length ? h('div', { class: 'small dim' }, `Other settings in the file: ${info.extra.join(', ')}`) : null,
        info.error ? h('div', { class: 'banner err' }, info.error) : null,
        agentBox,
        ...tasks,
        info.canApprove ? remoteBox : null,
        errBox,
      ],
      [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: closeModal }, 'Close'), approveBtn],
    ),
  );
}
/** A folder path for a shell line: as it is when it is plain, else in single quotes. */
function shQuote(s) {
  const t = String(s);
  return /^[\w@%+=:,./~-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`;
}

// ---------- built-in terminal (xterm.js ⇄ node-pty in the main process) ----------
let term = blankTerm(); // the terminal on screen (see newTermInst)
const XTERM_THEME = {
  background: '#0b0d10',
  foreground: '#e6e8eb',
  cursor: '#3b82ff',
  cursorAccent: '#0b0d10',
  selectionBackground: 'rgba(59,130,255,0.32)',
  black: '#1c2027',
  red: '#f0605a',
  green: '#3fb950',
  yellow: '#e3b341',
  blue: '#5b8def',
  magenta: '#c678dd',
  cyan: '#4fb8c9',
  white: '#d0d4da',
  brightBlack: '#5d636e',
  brightRed: '#ff7b72',
  brightGreen: '#56d364',
  brightYellow: '#f0c75e',
  brightBlue: '#79a6ff',
  brightMagenta: '#d896ec',
  brightCyan: '#6fd3e2',
  brightWhite: '#ffffff',
  // a quiet thumb (xterm's default is the foreground at 20–50 %, a light bar on the dark terminal)
  scrollbarSliderBackground: 'rgba(255,255,255,0.13)',
  scrollbarSliderHoverBackground: 'rgba(255,255,255,0.26)',
  scrollbarSliderActiveBackground: 'rgba(255,255,255,0.34)',
};
const XTERM_THEME_LIGHT = {
  background: '#f8f9fb',
  foreground: '#17181c',
  cursor: '#2563eb',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(37,99,235,0.22)',
  black: '#1f2328',
  red: '#cf222e',
  green: '#1a7f37',
  yellow: '#9a6700',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#116329',
  brightYellow: '#7d4e00',
  brightBlue: '#0550ae',
  brightMagenta: '#6639ba',
  brightCyan: '#0e606b',
  brightWhite: '#24292f',
  scrollbarSliderBackground: 'rgba(0,0,0,0.16)',
  scrollbarSliderHoverBackground: 'rgba(0,0,0,0.3)',
  scrollbarSliderActiveBackground: 'rgba(0,0,0,0.38)',
};
function currentTermTheme() {
  return ux.getPref?.('termLight') && window.zbTheme?.effective?.() === 'light' ? XTERM_THEME_LIGHT : XTERM_THEME;
}
function applyAllTermAppearance() {
  const fs = ux.getPref?.('termFontSize') || 12.5;
  const th = currentTermTheme();
  for (const inst of terms.values()) {
    if (!inst.t) continue;
    inst.t.options.fontSize = fs;
    inst.t.options.theme = th;
    if (inst === term) fitInst(inst);
  }
}
function bumpTermFont(delta) {
  const cur = ux.getPref?.('termFontSize') || 12.5;
  const next = delta === 0 ? 12.5 : Math.max(10, Math.min(20, Math.round((cur + delta) * 2) / 2));
  ux.setPref?.('termFontSize', next);
  applyAllTermAppearance();
  toast(`Terminal font: ${next}px`, 'info', { ms: 1600 });
}
const TERM_LINK_RE = /(https?:\/\/[^\s<>()'"`]+[^\s<>()'"`.,;:!?])|((?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)+\.[a-zA-Z0-9]{1,8}(?::\d+)?)/g;
function registerTermLinks(t, inst) {
  if (!t.registerLinkProvider) return;
  t.registerLinkProvider({
    provideLinks(lineNumber, cb) {
      const line = t.buffer.active.getLine(lineNumber - 1);
      if (!line) return cb(undefined);
      const text = line.translateToString(true);
      const links = [];
      TERM_LINK_RE.lastIndex = 0;
      let m;
      while ((m = TERM_LINK_RE.exec(text))) {
        const raw = m[0];
        const isUrl = !!m[1];
        const startX = m.index + 1;
        const endX = m.index + raw.length;
        links.push({
          range: { start: { x: startX, y: lineNumber }, end: { x: endX, y: lineNumber } },
          text: raw,
          activate: () => {
            if (isUrl) window.open(raw, '_blank', 'noopener,noreferrer');
            else if (inst.dir) {
              const rel = raw.replace(/^\.\//, '').replace(/:\d+$/, '');
              openFileTab(inst.dir, rel);
            }
          },
        });
      }
      cb(links.length ? links : undefined);
    },
  });
}
// One xterm per terminal window (021): every terminal tab has its own instance in #termBody (stacked; only the
// shown one is visible – the others keep their size, scrollback and stream). `term` points at the shown one (or at
// a blank one); the head, Terminal | Messages and the input bar are shared and redrawn from it on a switch.
const terms = new Map(); // pty id -> instance
function blankTerm() {
  return { t: null, fit: null, el: null, id: null, ended: true, kind: null, runId: null, dir: null, agent: 'claude', head: null, stateText: '', stateTip: '', resumed: false, mode: 'terminal', msgs: null, mEntries: [], mNext: 0, mTimer: null, mSig: '', mFound: false, mOpenTools: new Set(), mWorking: false, mSentAt: 0, mSentLen: 0, mLastSent: 0, mAsks: [], mKey: null, mDeciding: new Set(), mText: false, mQ: null, mQAns: null, mQSent: null, mStopAt: 0, mOut: [], mUsersSeen: null };
}
function newTermInst() {
  const inst = blankTerm();
  inst.ended = false;
  const el = h('div', { class: 'term-inst' });
  $('termBody').append(el);
  const t = new window.Terminal({ fontFamily: "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, monospace", fontSize: ux.getPref?.('termFontSize') || 12.5, lineHeight: 1.15, cursorBlink: true, scrollback: 5000, theme: currentTermTheme(), macOptionIsMeta: true });
  const fit = new window.FitAddon.FitAddon();
  t.loadAddon(fit);
  // laid out before xterm measures its cells (a display:none parent gives it no size – a refit and a jump later)
  $('term').classList.remove('hidden');
  t.open(el);
  registerTermLinks(t, inst);
  // Right-click menu on terminal (Copy, Paste, Clear, Find, Font zoom)
  el.addEventListener('contextmenu', (ev) => {
    const sel = t.getSelection?.() || '';
    ctxMenu(ev, [
      ...(sel ? [[menuItem('Copy selection'), () => copyStr(sel)]] : []),
      [menuItem('Paste'), async () => {
        try {
          const txt = await navigator.clipboard.readText();
          if (txt && inst.id && !inst.ended) window.ccs.ptyWrite(inst.id, kit.pasteText(txt, !!t.modes?.bracketedPasteMode) || txt);
        } catch {
          toast('Paste with ⌘V / Ctrl+V', 'info');
        }
      }],
      [menuItem('Find in terminal', null, IS_MAC ? '⌘F' : 'Ctrl+F'), () => openFindBar('term')],
      [menuItem('Clear screen'), () => t.clear()],
      [menuItem('Zoom in', null, IS_MAC ? '⌘+' : 'Ctrl++'), () => bumpTermFont(1)],
      [menuItem('Zoom out', null, IS_MAC ? '⌘−' : 'Ctrl+-'), () => bumpTermFont(-1)],
      [menuItem('Reset font size', null, IS_MAC ? '⌘0' : 'Ctrl+0'), () => bumpTermFont(0)],
    ]);
  });
  // touch screens: a tap must not open the system keyboard over the terminal – typing goes through the bar
  if (touchUI()) el.querySelector('.xterm-helper-textarea')?.setAttribute('inputmode', 'none');
  t.onData((d) => inst.id && !inst.ended && !inst.replaying && window.ccs.ptyWrite(inst.id, d));
  t.onResize(({ cols, rows }) => inst.id && !inst.ended && window.ccs.ptyResize(inst.id, cols, rows));
  // the window shortcuts (Cmd/Ctrl+1..9, Cmd+W, Cmd+K/P/F/,/+/−/0, Ctrl+Shift+C/V) are the app's, not the program's
  t.attachCustomKeyEventHandler((e) => {
    if (termDict && window.zbDictation.isShortcut(e)) {
      if (e.type === 'keydown' && inst === term && inst.id && !inst.ended) {
        e.preventDefault();
        window.zbDictation.toggle(termDict);
      }
      return false;
    }
    // Ctrl+` – Terminal ⇄ Messages (the app's, not the program's)
    if (isModeKey(e)) {
      if (e.type === 'keydown' && inst === term) (e.preventDefault(), toggleTermMode());
      return false;
    }
    const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (e.type === 'keydown' && mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'k' || k === 'p' || k === ',' || k === 'f') return false; // let global handler open Palette / Quick Open / Settings / Find
      if (e.shiftKey && (k === 't' || k === '[' || k === ']')) return false;
      if (k === '=' || k === '+') return (e.preventDefault(), bumpTermFont(1), false);
      if (k === '-') return (e.preventDefault(), bumpTermFont(-1), false);
      if (k === '0') return (e.preventDefault(), bumpTermFont(0), false);
    }
    // Linux / Windows browsers: Ctrl+Shift+C copy, Ctrl+Shift+V paste
    if (!IS_MAC && e.type === 'keydown' && e.ctrlKey && e.shiftKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'c' && t.hasSelection?.()) {
        e.preventDefault();
        copyStr(t.getSelection());
        return false;
      }
      if (k === 'v') return false;
    }
    return !tabShortcut(e);
  });
  // fit only while shown: a hidden window would resize its PTY to nothing; debounced – one fit after a keyboard /
  // window animation, not one per frame (each is a resize of the program's screen)
  // A column being dragged: no fit until it is released (dragGrip fits once then)
  new ResizeObserver(() => !layoutDragging && termFitSoon(inst)).observe(el);
  Object.assign(inst, { t, fit, el });
  return inst;
}
function termFitSoon(inst) {
  if (!inst) return;
  clearTimeout(inst.fitT);
  inst.fitT = setTimeout(() => inst === term && !layoutDragging && fitInst(inst), 60);
}
function fitInst(inst) {
  if (!inst?.fit || $('term').classList.contains('hidden') || !inst.el.offsetWidth) return;
  const b = inst.t.buffer.active;
  const atBottom = b.viewportY >= b.baseY; // the bottom stays the bottom after the resize
  try {
    inst.fit.fit();
  } catch {}
  if (atBottom) inst.t.scrollToBottom();
}
function disposeTerm(pty) {
  const inst = terms.get(pty);
  if (!inst) return;
  terms.delete(pty);
  clearTimeout(inst.mTimer);
  if (inst === term && termDict) window.zbDictation.cancelFor(termDict); // nothing left to paste into
  if (!inst.ended && inst.id) {
    if (inst.runId) window.ccs.ptyDetach?.(inst.id); // kept: lives on, ● live in the history and Active
    else window.ccs.ptyKill(inst.id); // add / improve with Claude: nothing else could bring it back
  }
  try {
    inst.t.dispose();
  } catch {}
  inst.el.remove();
  if (term === inst) term = blankTerm();
}
/** Puts an instance on screen: the head, the mode and the bar follow it. */
function useTerm(inst) {
  // the field and its images belong to one terminal (a path uploaded for one session is not for another)
  if (term !== inst) {
    // the head and its Listening… bar are shared – another terminal on screen ends this one's dictation
    if (termDict && window.zbDictation.phaseOf(termDict)) {
      window.zbDictation.cancelFor(termDict);
      toast('Dictation cancelled – another terminal is on screen', 'info');
    }
    if (term.id) term.draft = $('termInput').value;
    $('termInput').value = inst.draft || ''; // its height: updateTermBar, once the bar is laid out
  }
  term = inst;
  renderTermAtt();
  for (const c of $('termBody').children) c.classList.toggle('on', c === inst.el);
  $('term').classList.remove('hidden');
  $('term').classList.toggle('ended', !!inst.ended);
  syncSessionOpen();
  paintTermHead();
  fitInst(inst);
}
function paintTermHead() {
  const hd = term.head;
  // the session's own title first (the same as its tab – "Shell · 14:32" tells two shells apart), the agent
  // after it when the title does not say it; the folder only in the tooltip (it pushed the title out)
  const who = TERM_AGENT[term.agent] || 'Claude Code';
  // started by an agent over MCP – the same label as in Active
  const origin = term.runId ? (state.act?.active || []).find((a) => a.runId === term.runId && a.dir === term.dir)?.origin : null;
  // the title without the technical "(continued)" – a continued session gets a small mark with a tooltip instead
  const title = plainTitle(hd?.title);
  // 063 G: the agent as the avatar in front (like the chat's head) instead of " · Claude Code" after the title
  if (hd) convTitle($('termTitle'), term.agent in AGENT_FULL ? term.agent : 'claude', title || who, [term.resumed ? h('span', { class: 'tt-resumed', title: 'Continued from the history – the same session' }, I('refresh', 12)) : null, originTag(origin, 'small')]);
  else fill($('termTitle'), 'Terminal');
  $('termTitle').title = hd ? `${title || who}\n${who} · ${tilde(hd.cwd)}${term.stateTip ? `\n${term.stateTip}` : ''}` : '';
  paintTermState();
  $('termMore').classList.toggle('hidden', !termMenuItems().length);
}
/** the head's state in plain words – a transient text (starting…, ended…) first, else the live state from Active. */
function paintTermState() {
  const row = term.id ? (state.act?.active || []).find((a) => a.type === 'term' && a.pty === term.id) : null;
  // from the same tasks as the cards (endless ones – cron, a persistent Monitor – are not "running")
  const act = (term.mBg || []).filter((s) => bgActive(s) && !s.endless);
  const runShells = act.filter(isShell).length; // 133
  const runSubs = act.length - runShells;
  const subTxt = `${runSubs ? ` · ${runSubs} subagent${runSubs === 1 ? '' : 's'}` : ''}${runShells ? ` · ${runShells} in background` : ''}`;
  $('termState').textContent = term.stateText || (term.ended || !row ? '' : `${HEAD_STATE[row.state] || STATE_TXT[row.state] || ''}${term.mModel ? ` · ${term.mModel}` : ''}${subTxt}`);
  $('termState').title = !term.stateText && row?.state === 'sleeping' ? SLEEP_TIP : term.stateTip || '';
}
function setTermState(text, inst = term) {
  inst.stateText = text;
  if (inst === term) paintTermState();
}
/** the head's "⋯" menu – Find, Clear, Rename and End session. */
function termMenuItems() {
  if (!term.id || term.ended) return [];
  const items = [
    [menuLabel('search', 'Find…'), () => openFindBar('term')],
    ...(term.mode === 'terminal' && term.t ? [[menuLabel('trash', 'Clear screen'), () => term.t?.clear()]] : []),
  ];
  const mark = markUnreadItem({ type: 'term', pty: term.id, dir: term.dir, runId: term.runId }, menuLabel); // 183
  if (mark) items.push(mark);
  const br = branchItem({ type: 'term', pty: term.id, dir: term.dir, runId: term.runId }, menuLabel); // 185
  if (br) items.push(br);
  if (term.runId) {
    const tg = { dir: term.dir, ref: term.runId, title: plainTitle(term.head?.title) };
    items.push([menuLabel('edit', 'Rename'), () => renameDlg(tg)]);
    items.push([menuLabel('close', term.agent === 'shell' ? 'End shell' : 'End session'), endTerm]);
  }
  return items;
}
const menuLabel = (icon, text) => h('span', { class: 'mi-title' }, I(icon, 14), text);
function hideTerm() {
  if (subV.src?.kind === 'pty') closeSub();
  clearTimeout(term.mTimer);
  if (term.id) {
    term.draft = $('termInput').value;
    draftStore.set(`term:${term.id}`, term.draft);
  }
  $('termWake')?.classList.add('hidden');
  term = blankTerm();
  $('term').classList.add('hidden');
  syncSessionOpen();
}
const TERM_KEY = 'ccs.term';
const liveTerm = () => !!term.id && !term.ended;
/** Kept output into xterm – its answers to queries in that output (cursor position…) must not reach the PTY. */
function replayTerm(inst, text, done = null) {
  if (!text) return done?.();
  inst.replaying = true;
  inst.t.write(text, () => {
    inst.replaying = false;
    done?.();
  });
}
const TERM_AGENT = { claude: 'Claude Code', hermes: 'Hermes Agent', antigravity: 'Google Antigravity', shell: 'Shell' };
function showTermInfo(inst, r, kind) {
  Object.assign(inst, { id: r.id, ended: false, kind: r.kind, msgs: r.messages || null, runId: r.runId || null, dir: r.dir || inst.dir || state.dir, agent: r.agent || 'claude', head: { cwd: r.cwd, title: r.title } });
  const k = kind || r.kind;
  // a "With Claude" session opened on another screen (attached here): the same short intro and "New automation saved"
  if (!inst.helper && (r.kind === 'add' || r.kind === 'improve')) inst.helper = { kind: r.kind, dir: inst.dir, task: r.helperTask || null, ids: new Set((state.dir === inst.dir ? state.proj?.schedules || [] : []).map((s) => s.id)) };
  // a session's head says its live state (working / waiting for you / idle – paintTermState); what happens to it
  // when it ends goes to the tooltip. Add / improve with Claude keeps its one-line instruction.
  const shell = inst.agent === 'shell';
  inst.resumed = k === 'continue' || k === 'resume' || /\(continued\)\s*$/.test(r.title || '');
  const sess = k === 'attach' || k === 'continue' || k === 'resume' || k === 'session' || k === 'branch';
  inst.stateText = sess ? '' : 'saves → returns here automatically';
  inst.stateTip = !sess ? '' : shell ? (k === 'continue' ? 'Continued – a new shell under the saved output. Kept in the history, not summarized.' : 'Kept in the history, not summarized.') : 'Summarized in the history when it ends – can be continued later.';
  if (inst === term) paintTermHead();
}
/** A new terminal (New session, Continue, Open session, add / improve with Claude) – in a new window (tab). */
const termOpening = new Set(); // kind:ref of terminals being opened – a double click (Continue, o) opens one
async function openTerm(kind, ref) {
  const setup = kind === 'agent-install' || kind === 'agent-login' || kind === 'agent-connect'; // no project needed
  if (!state.dir && !setup) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  const once = `${kind}:${ref ?? ''}:${state.dir || ''}`;
  if (termOpening.has(once)) return;
  termOpening.add(once);
  setTimeout(() => termOpening.delete(once), 1500);
  if (!window.Terminal) return toast('✗ the terminal is not available here (xterm.js is not installed on the server)', 'err');
  const dir = state.dir || '';
  const back = curTab();
  leaveWindow(back);
  $('main').classList.add('hidden'); // the terminal takes the whole window before its size goes to the PTY
  // the window is there at once (entrance + "Starting Claude Code…"); the bar and the mode are settled before
  // the size is measured, so the PTY starts with its final size (no resize right after the start, no jump)
  const inst = newTermInst();
  inst.dir = dir;
  // (108 e2: "external" – ext-<agent>-<id>, a conversation started outside domek.sh continued in Terminal)
  inst.agent = kind === 'session' ? ref : kind === 'external' ? agentOrShell(String(ref).split('-')[1]) : setup ? 'shell' : 'claude';
  if (setup) (inst.setup = ref), (inst.setupKind = kind);
  inst.justOpened = true;
  useTerm(inst);
  setTermMode('terminal');
  fitInst(inst);
  enterAnim($('term'));
  const label = startLabel(kind, ref);
  termLoading(inst, label);
  setTermState('starting…', inst);
  let r;
  try {
    r = await window.ccs.ptyOpen(dir, kind, ref, { cols: inst.t.cols, rows: inst.t.rows });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) return termFail(inst, label, r?.error || 'could not start', { retry: () => openTerm(kind, ref), back, missing: r?.missing });
  // that session is open already (one engine per session) and this page shows it – its window, not a copy
  if (r.reused && terms.has(r.id)) {
    termLoaded(inst, true);
    try {
      inst.t.dispose();
    } catch {}
    inst.el.remove();
    return attachTerm(r.id);
  }
  // the skeleton stays until the program's first output (onPtyData) – a kept buffer counts as output
  replayTerm(inst, r.buffer, () => termHasText(inst) && termLoaded(inst));
  terms.set(r.id, inst);
  showTermInfo(inst, r, kind);
  // the start view – the one picked last, else the phone Messages, the Mac Terminal
  if (term === inst && (kind === 'session' || kind === 'branch')) setTermMode(pickTermMode());
  // 069 L (P2-5): "With Claude" (add / improve) – a conversation, so the phone starts in Messages, not the raw terminal;
  // what the project had before, to find the new entry once the skill saved it (onPtyReturned → helperReturned)
  if (kind === 'add' || kind === 'improve') {
    inst.helper = { kind, dir, task: kind === 'improve' ? String(ref ?? '').split('\n')[0] : null, ids: new Set((state.dir === dir ? state.proj?.schedules || [] : []).map((s) => s.id)) };
    if (term === inst && isPhone()) setTermMode('messages');
  }
  // a program that prints nothing for a while: its (empty) screen rather than a skeleton forever
  inst.loadT = setTimeout(() => termLoaded(inst), 4000);
  openTab({ type: 'term', pty: r.id, dir: dir || null, runId: inst.runId, agent: inst.agent, title: r.title });
  if (kind === 'session' || kind === 'branch' || kind === 'continue' || kind === 'external' || kind === 'add' || kind === 'improve') refresh(); // add / improve have a history entry too
}
const START_LABEL = { claude: 'Starting Claude Code', hermes: 'Starting Hermes', antigravity: 'Starting Antigravity', shell: 'Opening shell' };
function startLabel(kind, ref) {
  if (kind === 'agent-install') return `Starting the ${AGENT_NAMES[ref] || ref} installer`;
  if (kind === 'agent-login') return `Opening ${AGENT_NAMES[ref] || ref} sign-in`;
  if (kind === 'agent-connect') return `Connecting domek.sh tools to ${AGENT_NAMES[ref] || ref}`;
  if (kind === 'session') return START_LABEL[ref] || 'Starting the session';
  if (kind === 'continue' || kind === 'resume' || kind === 'external') return 'Resuming the session';
  if (kind === 'branch') return 'Branching the session';
  if (kind === 'takeover') return 'Taking over the session';
  return 'Starting Claude Code'; // add / improve an automation with Claude
}
/** Over a terminal whose program has not printed yet: skeleton lines and the label with the waiting dots. */
function termLoading(inst, label) {
  termLoaded(inst, true);
  inst.load = h(
    'div',
    { class: 'term-load', role: 'status', 'aria-label': `${label}…` },
    h('div', { class: 'term-load-lbl' }, h('span', { class: 'dots' }, h('i'), h('i'), h('i')), `${label}…`),
    [1, 2, 3, 4, 5].map((n) => h('div', { class: `sk w${n}` })),
  );
  inst.el.append(inst.load);
}
/** Something readable on the terminal's screen (not only cursor / mode sequences). */
function termHasText(inst) {
  const b = inst.t?.buffer.active;
  if (!b) return false;
  for (let i = 0; i < b.length; i++) if (b.getLine(i)?.translateToString(true).trim()) return true;
  return false;
}
/** The first output is on screen (or the wait is over): the skeleton fades away. */
function termLoaded(inst, now = false) {
  clearTimeout(inst.loadT);
  const el = inst.load;
  if (!el) return;
  inst.load = null;
  if (now || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return el.remove();
  el.classList.add('out');
  setTimeout(() => el.remove(), 220);
}
/** A start that failed: a card in the window – Try again (same request) or Close (back to where it came from). */
function termFail(inst, label, error, { retry, back, missing = null }) {
  inst.ended = true;
  termLoaded(inst, true);
  setTermState('did not start', inst);
  const drop = () => {
    inst.failed = null;
    try {
      inst.t.dispose();
    } catch {}
    inst.el.remove();
    if (term === inst) hideTerm();
  };
  const close = () => {
    drop();
    if (tabs.active === back?.key) showWindow(back);
  };
  inst.failed = { drop, close };
  const who = label.replace(/^(Starting|Opening|Resuming) /, '');
  // another window was opened meanwhile: nothing on screen to put the card in
  if (term !== inst) return drop(), toast(`✗ could not start ${who}: ${error}`, 'err');
  const again = h('button', { class: 'btn primary term-retry', onclick: () => (drop(), retry()) }, 'Try again');
  inst.el.append(
    h(
      'div',
      { class: 'term-fail', role: 'alert' },
      h(
        'div',
        { class: 'term-fail-box' },
        h('b', {}, I('error'),`Could not start ${who.startsWith('the ') ? who : who.replace(/^shell$/, 'the shell')}`),
        h('pre', { class: 'term-fail-msg' }, String(error)),
        h('div', { class: 'term-fail-acts' }, h('button', { class: 'btn term-fail-close', onclick: close }, 'Close'), missing ? h('button', { class: 'btn primary term-install', onclick: () => agentsDlg() }, I('download', 14), `Install ${AGENT_NAMES[missing] || missing}…`) : null, again),
      ),
    ),
  );
  if (term === inst) {
    $('term').classList.add('ended');
    updateTermBar();
    if (!touchUI()) again.focus();
  }
}
/** Back to a live terminal (by its PTY id): its window when it is open, else a new window attached to it. */
function attachTerm(id, extra = {}) {
  if (!id || !window.ccs.ptyAttach) return;
  const row = state.act?.active?.find((a) => a.type === 'term' && a.pty === id);
  return openTab({ type: 'term', pty: id, dir: row?.dir || state.dir, runId: row?.runId || null, agent: row?.agent, title: row?.title, ...extra });
}
/** The terminal tab goes on screen: its instance, or – after a reload / from the history – a new one attached. */
async function showTerm(t) {
  if (subV.src?.kind === 'pty' && subV.src.id !== t.pty) closeSub(); // another terminal's subagent
  // 166: a window whose connection to the terminal was lost (a restart of serve) is attached again – the session
  // usually lives on there (adopted under the same id); kept as it was, it stayed dead and End session went nowhere
  if (terms.get(t.pty)?.lost) disposeTerm(t.pty);
  const have = terms.get(t.pty);
  const anim =(t.enter || isPhone()) && !have?.justOpened;
  t.enter = false;
  if (have) {
    have.justOpened = false;
    // back on screen – a sleeping session wakes with visible feedback
    const isSleeping = !have.ended && (state.act?.active || []).some((a) => a.type === 'term' && a.pty === t.pty && a.state === 'sleeping');
    if (isSleeping) {
      window.ccs.ptyWatch?.(t.pty);
      setTermState('Waking up…', have);
      $('termWake')?.classList.remove('hidden');
      clearTimeout(have.wakeT);
      have.wakeT = setTimeout(() => {
        if (have.stateText === 'Waking up…') setTermState('', have);
        if (term === have) $('termWake')?.classList.add('hidden');
      }, 4500);
    }
    useTerm(have);
    setTermMode(t.mode || have.mode || 'terminal');
    if (anim) enterAnim($('term'));
    return focusTerm();
  }
  if (!window.Terminal) {
    toast('✗ the terminal is not available here', 'err');
    return closeTab(t.key, { ask: false });
  }
  const inst = newTermInst();
  inst.id = t.pty;
  inst.dir = t.dir;
  inst.agent = t.agent || 'claude';
  // live output that comes while the attach is on its way waits until the kept buffer is on screen (no double lines)
  inst.pend = [];
  if (restoredDrafts.has(t.key)) {
    inst.draft = restoredDrafts.get(t.key); // back from a reload – useTerm puts it in the field
    restoredDrafts.delete(t.key);
  }
  inst.draft ||= draftStore.get(t.key);
  terms.set(t.pty, inst);
  useTerm(inst);
  setTermMode('terminal');
  fitInst(inst);
  if (anim) enterAnim($('term'));
  termLoading(inst, 'Connecting');
  setTermState('connecting…', inst);
  let r;
  try {
    r = await window.ccs.ptyAttach(t.pty, { cols: inst.t.cols, rows: inst.t.rows });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  const pend = inst.pend || [];
  inst.pend = null;
  if (!r?.ok) {
    inst.ended = true;
    // ended meanwhile: its history entry instead (Continue from there), or nothing
    const key = t.key;
    const entry = t.runId && t.dir ? { type: 'run', dir: t.dir, runId: t.runId, title: t.title, agent: t.agent } : null;
    closeTab(key, { ask: false });
    if (entry && isPinned(curTab()) && !isPhone()) openTab(entry);
    else if (entry) openTab(entry, { activate: false });
    return;
  }
  replayTerm(inst, (r.buffer || '') + pend.join(''),() => termLoaded(inst));
  showTermInfo(inst, r, 'attach');
  retitleTab(t, r.title, r.agent);
  if (!t.runId && r.runId) t.runId = r.runId;
  if (term === inst) {
    setTermMode(pickTermMode());
    focusTerm();
  }
}
function endTerm() {
  if (!liveTerm()) return;
  const id = term.id;
  confirmDlg(term.agent === 'shell' ? 'End this shell? Its output is saved in the history.' : 'End this session? It is summarized in the history and can be continued later.', 'End session', () => terms.has(id) && window.ccs.ptyKill(id));
}

// ---------- the terminal on touch screens + Terminal | Messages (014 e2) ----------
const kit = window.ccsTermKit;
/** Phone-sized window or a finger as the pointer (tablet): floating input bar, touch scrolling, no system keyboard. */
const touchUI = () => coarse() || isPhone();
const TERM_MODE_KEY = 'ccs.termMode';
function focusTerm() {
  if (touchUI()) return;
  // in Messages the xterm underneath must not take the keys – the text field does
  if (term.mode === 'messages') $('termInput').focus();
  else term.t?.focus();
}
/** The mode to open in: the one picked last (when this session has it), else phone → Messages, desktop → Terminal. */
function pickTermMode() {
  let saved = null;
  try {
    saved = localStorage.getItem(TERM_MODE_KEY);
  } catch {}
  // Answer on the catch-up panel – the question / approval card lives in Messages (one shot, not remembered)
  if (cuV.answerPty && cuV.answerPty === term.id) {
    cuV.answerPty = null;
    if (term.msgs) return 'messages';
  }
  const want = saved === 'messages' || saved === 'terminal' ? saved : isPhone() ? 'messages' : 'terminal';
  return want === 'messages' && term.msgs ? 'messages' : 'terminal';
}
function setTermMode(mode, byUser = false) {
  if (mode === 'messages' && !term.msgs) {
    if (byUser) toast('no messages view for this session – it has no Claude session id', 'info');
    mode = 'terminal';
  }
  if (byUser) {
    try {
      localStorage.setItem(TERM_MODE_KEY, mode); // only an explicit pick is remembered
    } catch {}
    const tab = term.id ? tabOf(`term:${term.id}`) : null;
    if (tab) {
      tab.mode = mode;
      saveTabs();
    }
  }
  term.mode = mode;
  if (mode !== 'messages' && subV.src?.kind === 'pty') closeSub();
  $('term').classList.toggle('msgs', mode === 'messages');
  for (const b of $('termModes').querySelectorAll('button')) {
    b.classList.toggle('on', b.dataset.mode === mode);
    b.setAttribute('aria-selected', String(b.dataset.mode === mode));
    const key = touchUI() ? '' : ` (${modeKeyLabel()})`; // the switch's shortcut in the tooltip
    if (b.dataset.mode === 'messages') {
      b.disabled = !term.msgs;
      b.title = term.msgs === 'text' ? `The terminal’s text without frames and colours${key}` : term.msgs ? `Only the messages of this session – tool calls folded${key}` : 'Not available for this session';
    } else b.title = `The terminal itself${key}`;
  }
  $('termMsgs').classList.toggle('hidden', mode !== 'messages');
  $('termStopBtn').classList.add('hidden'); // 063 G: Stop belongs to Messages – renderTermMsgs shows it for this session
  termInputHint(); // "Message Claude…" / "Type for the terminal…" / 061: "Answer: <question>"
  updateTermBar();
  clearTimeout(term.mTimer);
  if (mode === 'messages') {
    term.mSig = '';
    term.mJust = true; // open at the latest message
    termMsgsPoll();
    if (byUser) focusTerm();
  } else if (byUser) {
    term.t?.scrollToBottom();
    focusTerm();
  }
}
/** The floating bar: always on touch screens, on the desktop only in Messages (there is no other place to type). */
function updateTermBar() {
  const show = touchUI() || term.mode === 'messages';
  $('termBar').classList.toggle('hidden', !show);
  if (show) growTermInput(); // the field of the terminal shown now (036: each terminal keeps its own text)
  const off = !term.id || term.ended;
  $('termSendBtn').disabled = off;
  $('termAttach').disabled = off;
  for (const b of $('termBar').querySelectorAll('[data-key]')) b.disabled = off;
  // the head's mic where the bar (with its own mic) is not shown – desktop Terminal mode
  $('termMic').classList.toggle('hidden', show || !termDict);
  $('termMic').disabled = off;
}
function termSendNow() {
  const el = $('termInput');
  if (!term.id || term.ended) return;
  const text = el.value;
  const id = term.id;
  if ((term.att || []).some((a) => !a.path && !a.error)) return toast('a file is still uploading – a moment', 'info');
  // while claude's permission question is open, Enter would answer it in the terminal (the highlighted "Yes")
  if (term.mode === 'messages' && !term.ended && term.mAsks?.length) return toast('Claude waits for your approval – Approve or Deny above first', 'info');
  // Hermes's question panel takes digits and Enter – typed text would pick an option; 061: so the text is the
  // "Other" answer to the open question instead (not a blocking toast)
  if (term.mode === 'messages' && !term.ended && termQuestionOpen()) return termAnswerFromField(el);
  let queuedNow = false;
  if (text.trim()) {
    promptHist.push(text.trim());
    if (term.id) draftStore.del(`term:${term.id}`);
    // an uploaded image's path goes to Claude Code as a paste of its own (it attaches a pasted image path only
    // when the paste is the path alone – like a file dropped on a terminal window); other files & shell / Hermes get
    // the real quoted absolute path inline in the prompt (134)
    // the field shows "[Image N]" / "[File: name]" – the real paths go out
    const sent = (term.att || []).filter((a) => a.token && a.label && text.includes(a.label));
    const imgTokens = sent.filter((a) => a.isImage).map((a) => a.token);
    term.imgByN ||= {}; // what this device sent: "[Image #N]" in the transcript → the file (userTextNodes)
    for (const a of sent) {
      if (!a.isImage) continue;
      const m = /\d+/.exec(a.label);
      if (!m) continue;
      const n = Number(m[0]);
      term.imgByN[n] = a.abs;
      term.imgSent = Math.max(term.imgSent || 0, n);
    }
    const writes = kit.termWrites(kit.expandImageLabels(text, sent), imgTokens, term.agent === 'claude', !!term.t?.modes?.bracketedPasteMode);
    // Enter as its own write a moment later: TUIs (Ink, prompt_toolkit) take text + \r in one chunk as a paste;
    // after a pasted image path a longer pause – Claude Code reads the file before it puts "[Image #1]" in the prompt
    const gaps = [0];
    for (const w of writes) gaps.push(w.startsWith('\x1b[200~') && imgTokens.some((t) => w === `\x1b[200~${t}\x1b[201~`) ? 500 : 80);
    gaps[gaps.length - 1] += 40;
    // 146: every piece confirmed by the server, the message shown until the conversation has it (msg-out.js);
    // the Enter goes out even when another tab is on top meanwhile (it was dropped with the tab switch)
    const out = window.zbMsgOut.create(text.trim(), [...writes, '\r'], gaps, userCount(term.mEntries), term.mEntries.length);
    // 153: no connection (or the socket is just being made again) – in Messages it waits as "queued" and goes out
    // when the server is back (termFlushQueued); Terminal mode sends (and fails, the text back in the field) as before
    queuedNow = term.mode === 'messages' && termChat() && !!state.web && (offline() || window.ccs.connected?.() === false);
    if (queuedNow) termQueueOut(term, window.zbMsgOut.queue(out));
    else termDeliver(term, out, text);
  } else window.ccs.ptyWrite(id, '\r'); // an empty Send = Enter
  el.value = '';
  term.att = [];
  renderTermAtt();
  growTermInput();
  if (term.mode === 'messages') {
    term.mJust = true;
    if (text.trim() && termChat() && !queuedNow) {
      term.mSentAt = term.mLastSent = Date.now();
      term.mSentLen = term.mEntries.length;
      renderTermMsgs();
    }
    clearTimeout(term.mTimer);
    term.mTimer = setTimeout(termMsgsPoll, 700);
  } else term.t?.scrollToBottom();
}
/**
 * 146: one message to a live session – its writes confirmed one by one (web: ptyWriteAck; the desktop app's own
 * terminals write locally). In Messages it is a bubble ("Sending…", "Delivered – waiting…") until the conversation
 * shows it; not confirmed → "Not sent – Retry" and it stays. Elsewhere (Terminal mode) the text comes back to the field.
 */
async function termDeliver(inst, out, raw = out.text) {
  const id = inst.id;
  const shown = inst.mode === 'messages' && inst === term && termChat();
  if (shown && !inst.mOut.includes(out)) inst.mOut.push(out);
  saveOuts(inst); // 146 e2: a reload while it is on its way keeps it (back as "Not sent", Retry with the same ids)
  const ack = window.ccs.ptyWriteAck;
  await window.zbMsgOut.deliver(out, {
    // key: the write's id – a Retry after a lost confirmation is not typed twice (serve skips a key it has)
    write: (d, key) => (ack ? ack(id, d, key) : (window.ccs.ptyWrite(id, d), { ok: true })),
    wait: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    alive: () => !inst.ended && inst.id === id,
  });
  // 153: it failed because the connection went (Messages of domek serve) – it waits as "queued", not "Not sent"
  if (state.web && inst.mode === 'messages' && window.zbMsgOut.lostLink(out) && !inst.ended) {
    inst.mSentAt = 0;
    termQueueOut(inst, window.zbMsgOut.queue(out));
    return;
  }
  if (out.state === 'failed') {
    inst.mSentAt = 0; // no "working" dots for a message that did not go out
    if (!inst.mOut.includes(out)) {
      const el = $('termInput');
      if (inst === term && !el.value) {
        el.value = raw;
        growTermInput();
      } else inst.mOut.push(out); // kept: Messages shows it with Retry
      toast(`✗ not sent – ${out.error}`, 'err');
    } else toast('✗ message not sent – Retry under it', 'err');
  }
  saveOuts(inst);
  if (inst === term && term.mode === 'messages') renderTermMsgs();
}
/** 146 e2: the session's messages not delivered yet → localStorage (per terminal id); restored by loadOuts. */
function saveOuts(inst) {
  if (inst?.id) outStore.set(`term:${inst.id}`, window.zbMsgOut.toSaved(inst.mOut));
}
/** 153: a message waiting for the connection – a bubble "Queued" (Remove under it), kept over a reload. */
function termQueueOut(inst, out) {
  if (!inst.mOut.includes(out)) inst.mOut.push(out);
  saveOuts(inst);
  if (inst === term && term.mode === 'messages') renderTermMsgs();
}
/**
 * 153: back online – the queued messages of every terminal of this page go out, oldest first, one at a time (the
 * first that fails stops the rest; their ids make a second flush one message on the server). Only after a fresh read
 * of the session: an open permission prompt / question waits (Enter would answer it), an ended session fails them.
 */
async function termFlushQueued() {
  if (!state.web || !window.ccs.connected?.()) return;
  for (const inst of new Set([term, ...terms.values()])) {
    if (!inst?.id || inst.mFlushing) continue;
    loadOuts(inst);
    const q = window.zbMsgOut.queuedOf(inst.mOut);
    if (!q.length) continue;
    if (inst.ended) {
      for (const o of q) Object.assign(o, { state: 'failed', error: 'the session has ended' });
      saveOuts(inst);
      if (inst === term) renderTermMsgs();
      continue;
    }
    inst.mFlushing = true;
    try {
      const id = inst.id;
      let r = null;
      try {
        r = await window.ccs.ptyMessages(id, 0);
      } catch {}
      if (!r?.ok || r.cached || inst.id !== id || inst.ended) continue; // not read yet – the next poll / reconnect tries again
      if ((Array.isArray(r.approvals) && r.approvals.length) || r.question?.id) continue; // waits until it is answered
      const entries = Array.isArray(r.entries) ? r.entries : [];
      for (const out of q) {
        if (out.state !== 'queued' || !inst.mOut.includes(out)) continue;
        out.users = userCount(entries);
        out.len = entries.length;
        await termDeliver(inst, out);
        if (out.state !== 'sent') break;
      }
    } finally {
      inst.mFlushing = false;
    }
    if (inst === term && term.mode === 'messages') renderTermMsgs();
  }
}
function termRemoveOut(out) {
  term.mOut = term.mOut.filter((o) => o !== out);
  saveOuts(term);
  renderTermMsgs();
}
/** Once per terminal instance: the messages that were not sent before the page reloaded come back with Retry. */
function loadOuts(inst) {
  if (!inst?.id || inst.mOutFor === inst.id) return;
  inst.mOutFor = inst.id;
  const back = window.zbMsgOut.fromSaved(outStore.get(`term:${inst.id}`), inst.mOut);
  if (back.length) inst.mOut = [...back, ...inst.mOut];
}
function termRetryOut(out) {
  const inst = term;
  if (inst.ended || !inst.id) return toast('the session has ended – copy the text into a new one', 'info');
  inst.mSentAt = inst.mLastSent = Date.now();
  inst.mSentLen = inst.mEntries.length;
  out.users = userCount(inst.mEntries);
  out.len = inst.mEntries.length;
  termDeliver(inst, out);
  renderTermMsgs();
}
function termDiscardOut(out) {
  term.mOut = term.mOut.filter((o) => o !== out);
  saveOuts(term);
  const el = $('termInput');
  if (!el.value) {
    el.value = out.text; // back to the field, to edit or send again
    growTermInput();
  }
  renderTermMsgs();
}
/** The messages sent from here that the conversation does not show yet (146). */
function termOutNodes() {
  loadOuts(term);
  const who = termWho();
  return (term.mOut || []).map((o) =>
    h(
      'div',
      { class: `msg user pending out-${o.state}`, 'data-out': o.state },
      o.text,
      h(
        'div',
        { class: 'msg-out-state small' },
        o.state === 'failed' ? mark('error', window.zbMsgOut.label(o, who)) : window.zbMsgOut.label(o, who),
        o.state === 'failed' ? h('button', { type: 'button', class: 'btn ghost tiny msg-retry out-retry', onclick: () => termRetryOut(o) }, I('refresh', 12), 'Retry') : null,
        o.state === 'failed' ? h('button', { type: 'button', class: 'btn ghost tiny out-discard', title: 'Remove – the text goes back to the field', onclick: () => termDiscardOut(o) }, 'Edit') : null,
        o.state === 'queued' ? h('button', { type: 'button', class: 'btn ghost tiny out-remove', title: 'Remove this message – it will not be sent', onclick: () => termRemoveOut(o) }, I('close', 12), 'Remove') : null,
      ),
    ),
  );
}
/**
 * while a terminal is on screen (its tab on top, the page visible), its host hears it every few seconds – a
 * session someone looks at never shows in the Inbox as "waiting for your reply".
 */
function termWatchBeat() {
  if (document.hidden || !term.id || term.ended || curTab()?.type !== 'term' || $('term').classList.contains('hidden')) return;
  window.ccs.ptyWatch?.(term.id);
}
setInterval(termWatchBeat, 4000);
document.addEventListener('visibilitychange', termWatchBeat);
/** The agent's name in Messages. */
const termWho = () => agentInfo(term.agent).short;
/** Messages shows the session's own conversation (Claude's transcript, Hermes's state.db) – not the terminal's text. */
const termChat = () => !!term.msgs && agentInfoList.some((a) => a.messagesSource === term.msgs) && !term.mText;
/** Hermes's clarify question is open and not answered from here yet. */
const termQuestionOpen = () => !!term.mQ && !termQSent(term.mQ) && !termStopped();
const userCount = (entries) => entries.filter((e) => e.role === 'user').length;
/** Stop sent Ctrl+C to Hermes and no new message came since. */
const termStopped = (inst = term) => inst.mStopUsers != null && !inst.mSentAt && userCount(inst.mEntries) <= inst.mStopUsers;
/** The answer to this question went out a moment ago (10 s later it can be sent again – e.g. the terminal moved on). */
const termQSent = (q) => !!q && term.mQSent === q.id && Date.now() - (term.mQSentAt || 0) < 10000;
/**
 * Stop in Messages (039 e1): Esc to claude – it interrupts the turn; the transcript then shows it.
 * Hermes (043): Ctrl+C – but its Ctrl+C on an idle prompt quits Hermes and a second one within 2 s force-exits, so it
 * is sent only when a fresh look says the turn still runs, and never twice within 2.5 s.
 */
async function termStop() {
  if (!term.id || term.ended || !termChat()) return;
  const inst = term;
  // (the Messages source value: Hermes is stopped with Ctrl+C and its state.db watched until the turn ends)
  if (inst.msgs === 'hermes') {
    if (Date.now() - inst.mStopAt < 2500) return;
    inst.mStopAt = Date.now();
    let r = null;
    try {
      r = await window.ccs.ptyMessages(inst.id, inst.mEntries.length);
    } catch {}
    if (inst.ended || !r?.ok || r.source !== 'hermes' || !r.working || termStopped(inst)) {
      inst.mStopAt = 0;
      return toast('Hermes is not working on anything right now', 'info');
    }
    window.ccs.ptyWrite(inst.id, kit.keySeq('ctrlc'));
    // Hermes may write nothing when interrupted (the rows would still look busy): no Stop, dots or card until the
    // next message – a second Ctrl+C on its idle prompt would quit it
    inst.mStopUsers = userCount(inst.mEntries);
  } else window.ccs.ptyWrite(inst.id, kit.keySeq('esc'));
  inst.mSentAt = 0;
  if (inst !== term) return;
  clearTimeout(term.mTimer);
  term.mTimer = setTimeout(termMsgsPoll, 500);
}
/** the answers of Hermes's question → keys to its terminal panel (term-kit clarifyKeys), a moment apart. */
function termAnswerQuestion() {
  const q = term.mQ;
  if (!q || !term.id || term.ended || termQSent(q)) return;
  if (q.claude) return termAnswerClaude(q);
  if (q.agy) return termAnswerAgy(q);
  const keys = kit.clarifyKeys(q.questions, term.mQAns?.answers || []);
  if (!keys) return toast('pick an answer for every question first', 'info');
  const id = term.id;
  term.mQSent = q.id;
  term.mQSentAt = Date.now();
  let at = 0;
  for (const k of keys) {
    setTimeout(() => id === term.id && !term.ended && window.ccs.ptyWrite(id, k), at);
    at += 120;
  }
  renderTermMsgs();
  clearTimeout(term.mTimer);
  term.mTimer = setTimeout(termMsgsPoll, at + 500);
}
/** Claude's AskUserQuestion – the answers go to its waiting hook (updatedInput.answers), no keys to the PTY. */
async function termAnswerClaude(q) {
  const key = term.mKey;
  if (!key) return;
  if (!kit.clarifyKeys(q.questions, term.mQAns?.answers || [])) return toast('pick an answer for every question first', 'info');
  term.mQSent = q.id;
  term.mQSentAt = Date.now();
  renderTermMsgs();
  let r;
  try {
    r = await window.ccs.termDecide(key, q.id, { answers: term.mQAns.answers });
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    term.mQSent = null;
    term.mSig = '';
    renderTermMsgs();
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  }
  refresh(); // the Inbox count
  clearTimeout(term.mTimer);
  term.mTimer = setTimeout(termMsgsPoll, 400);
}
/**
 * Antigravity's picker – the pick goes to its host (pty:answer), which checks the screen still shows this question
 * and sends the arrows + Enter (or Esc) itself; the same path as the Inbox.
 */
async function termAnswerAgy(q) {
  const id = term.id;
  if (!questionReady(q, term.mQAns?.answers)) return toast('pick one of the options first', 'info');
  term.mQSent = q.id;
  term.mQSentAt = Date.now();
  renderTermMsgs();
  let r;
  try {
    r = await window.ccs.ptyAnswer(id, q.id, term.mQAns.answers);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok && id === term.id) {
    term.mQSent = null;
    term.mSig = '';
    renderTermMsgs();
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  }
  refresh(); // the Inbox count
  clearTimeout(term.mTimer);
  term.mTimer = setTimeout(termMsgsPoll, 600);
}
/** The card's answers are complete: agy (080) – one option or Cancel; others – clarifyKeys. */
const questionReady = (q, answers) => (q?.agy ? Number.isInteger(answers?.[0]?.pick) || answers?.[0]?.pick === 'cancel' : !!kit.clarifyKeys(q.questions, answers || []));
/**
 * text sent from the message field while a question is open = the "Other" answer of the first question without
 * one (term-kit answerFromText). All answered → sent at once; more questions left → the card shows the answer kept.
 */
function termAnswerFromField(el) {
  const q = term.mQ;
  const text = el.value;
  // agy's picker has no free answer – typed text would land in its menu
  if (q.agy) return toast('Antigravity waits for your choice above – pick an option or Cancel first', 'info');
  if (!text.trim()) return toast('type your answer, or pick one above', 'info');
  if ((term.att || []).length) return toast('attachments cannot go into an answer – remove them, or send them after the answer', 'info');
  if (!term.mQAns || term.mQAns.id !== q.id) term.mQAns = { id: q.id, answers: blankAnswers(q) };
  const r = kit.answerFromText(q.questions, term.mQAns.answers, text);
  if (!r) return;
  term.mQAns.answers = r.answers;
  term.mQCard = null; // the kept card's buttons write to the answers replaced just now – draw it again
  el.value = '';
  growTermInput();
  term.mSig = '';
  if (r.done) termAnswerQuestion(); // renders the card as sent
  else {
    renderTermMsgs();
    toast(`answer ${r.index + 1} of ${q.questions.length} kept – the next one is above`, 'info');
  }
  termInputHint();
}
/** The message field's placeholder: the open question it would answer (061), else "Message Claude…". */
function termInputHint() {
  const el = $('termInput');
  let hint = term.mode === 'messages' ? `Message ${termWho()}…` : 'Type for the terminal…';
  if (term.mode === 'messages' && !term.ended && termQuestionOpen()) {
    const qq = term.mQ.questions[kit.openQuestion(term.mQ.questions, term.mQAns?.id === term.mQ.id ? term.mQAns.answers : [])];
    const s = String(qq?.question || '').replace(/\s+/g, ' ').trim();
    hint = term.mQ.agy ? `${termWho()} waits for your choice above` : `Answer: ${s.length > 60 ? `${s.slice(0, 59)}…` : s}`;
  }
  if (el.placeholder !== hint) el.placeholder = hint;
}
/** The card of the agent's question (Hermes clarify, 045 e2: Claude AskUserQuestion): options as buttons, "Other" with a text field; one question, one tap. */
function hermesQuestionNode(q) {
  if (!term.mQAns || term.mQAns.id !== q.id) term.mQAns = { id: q.id, answers: blankAnswers(q) };
  // the same card node while nothing on it changed – a poll's re-render must not take the "Other" field (focus,
  // keyboard, caret) or a button being tapped away; the text typed lives in the field (and in answers) already
  const sent = termQSent(q);
  const key = JSON.stringify([q, sent, term.mQAns.answers.map((a) => [a.pick, a.picks, a.other])]);
  if (term.mQCard?.key === key) return term.mQCard.node;
  const rerender = () => {
    term.mSig = '';
    renderTermMsgs();
  };
  const node = clarifyCard(q, term.mQAns.answers, { sent, onSend: termAnswerQuestion, rerender, root: () => $('termMsgs'), who: q.claude ? 'Claude' : q.agy ? 'Antigravity' : 'Hermes', note: q.agy ? 'Or answer in the terminal.' : 'Or type your answer in the field below (as “Other”), or answer in the terminal.' });
  term.mQCard = { key, node };
  return node;
}
const blankAnswers = (q) => q.questions.map(() => ({ pick: null, picks: [], other: false, text: '' }));
/**
 * 043 / 045: a clarify question as a card – in Messages and in the Inbox. ans = the answers picked so far (mutated);
 * onSend() sends them (clarifyKeys), rerender() draws the card again, root() = where its text fields are.
 */
function clarifyCard(q, ans, { sent, onSend, rerender, root, who = 'Hermes', note = null }) {
  if (q.agy) return agyQuestionCard(q, ans, { sent, onSend, who, note });
  // one single-select question: a tap on an option answers at once; anything else gets "Send answer"
  const oneTap = q.questions.length === 1 && q.questions[0].choices && !q.questions[0].multi;
  const termAnswerQuestion = onSend;
  const field = (a, label, i) =>
    h('input', {
      type: 'text',
      class: 'hq-text',
      'data-q': String(i),
      value: a.text,
      placeholder: label,
      'aria-label': label,
      enterkeyhint: 'send',
      disabled: sent,
      oninput: (e) => (a.text = e.target.value),
      onkeydown: (e) => e.key === 'Enter' && !e.isComposing && (e.preventDefault(), termAnswerQuestion()),
    });
  const blocks = q.questions.map((qq, i) => {
    const a = ans[i];
    const opts = qq.choices
      ? h(
          'div',
          { class: 'hq-opts', role: qq.multi ? 'group' : 'radiogroup' },
          qq.choices.map((c, j) => {
            const on = qq.multi ? a.picks.includes(j) : a.pick === j;
            const pick = () => {
              if (qq.multi) a.picks = on ? a.picks.filter((x) => x !== j) : [...a.picks, j];
              else a.pick = j;
              if (oneTap) termAnswerQuestion();
              else rerender();
            };
            return h('button', { type: 'button', class: `btn hq-opt${on ? ' on' : ''}`, disabled: sent, 'aria-pressed': String(on), onclick: pick }, h('span', { class: 'hq-n' }, String(j + 1)), h('span', { class: 'hq-l' }, c, qq.descriptions?.[j] ? h('span', { class: 'hq-d' }, qq.descriptions[j]) : null));
          }),
          h(
            'button',
            {
              type: 'button',
              class: `btn hq-opt other${(qq.multi ? a.other : a.pick === 'other') ? ' on' : ''}`,
              disabled: sent,
              onclick: () => {
                if (qq.multi) a.other = !a.other;
                else a.pick = 'other';
                rerender();
                // focus right in the tap (iOS opens the keyboard only for a focus inside the user's gesture – the
                // old setTimeout often left the field without one); the field of this question (data-q), not the i-th
                const f = root()?.querySelector(`.hq-text[data-q="${i}"]`);
                if (f && !f.disabled) f.focus();
                else setTimeout(() => root()?.querySelector(`.hq-text[data-q="${i}"]`)?.focus(), 0); // drawn later (the Inbox while typing)
              },
            },
            h('span', { class: 'hq-n' }, '…'),
            h('span', { class: 'hq-l' }, 'Other'),
          ),
        )
      : null;
    const wantsText = !qq.choices || (qq.multi ? a.other : a.pick === 'other');
    return h('div', { class: 'hq-item' }, h('div', { class: 'hq-q' }, qq.question), qq.multi ? h('div', { class: 'dim small' }, 'Pick one or more') : null, opts, wantsText ? field(a, qq.choices ? 'Your answer' : 'Type your answer', i) : null);
  });
  const send = !oneTap || ans[0].pick === 'other' ? h('div', { class: 'approval-btns' }, h('button', { type: 'button', class: 'btn primary', disabled: sent, onclick: termAnswerQuestion }, sent ? 'Sent' : 'Send answer')) : null;
  return h(
    'div',
    { class: 'approval hq', role: 'group', 'aria-label': `${who} needs your input` },
    h('div', { class: 'approval-head' }, h('b', {}, `${who} needs your input`), q.questions.length > 1 ? ` · ${q.questions.length} questions` : ''),
    blocks,
    send,
    h('div', { class: 'approval-note' }, sent ? `Answer sent – waiting for ${who}.` : note || 'Or answer in the terminal.'),
  );
}
/**
 * Antigravity's picker from its terminal (a permission like "Run this command?" or a choice): its header, the
 * reason, the command as code, the options as in the terminal (one tap = that option: arrows + Enter in its terminal)
 * and Cancel (Esc). No "Other" – its picker has no free answer.
 */
function agyQuestionCard(q, ans, { sent, onSend, who, note }) {
  const g = q.agy || {};
  const a = ans[0];
  const go = (pick) => {
    if (sent) return;
    a.pick = pick;
    onSend();
  };
  const head = g.command || /command/i.test(g.header || '') ? `${who} wants to run a command` : g.header ? `${who} asks: ${g.header}` : `${who} needs your input`;
  return h(
    'div',
    { class: 'approval hq agy-q', role: 'group', 'aria-label': head },
    h('div', { class: 'approval-head' }, h('b', {}, head)),
    g.reason ? h('div', { class: 'agy-reason' }, g.reason) : null,
    g.command ? h('pre', { class: 'approval-cmd agy-cmd' }, h('code', {}, g.command)) : null,
    g.text ? h('div', { class: 'hq-q agy-text' }, g.text) : null,
    h('div', { class: 'hq-q' }, g.title || q.questions?.[0]?.question || ''),
    h(
      'div',
      { class: 'hq-opts', role: 'radiogroup' },
      (g.options || q.questions?.[0]?.choices || []).map((c, j) =>
        h('button', { type: 'button', class: `btn hq-opt${a.pick === j ? ' on' : ''}${/^no\b|cancel|deny|reject/i.test(c) ? ' agy-no' : ''}`, disabled: sent, 'aria-pressed': String(a.pick === j), 'data-agy-opt': String(j), onclick: () => go(j) }, h('span', { class: 'hq-n' }, String(j + 1)), h('span', { class: 'hq-l' }, c)),
      ),
    ),
    h('div', { class: 'approval-btns' }, h('button', { type: 'button', class: `btn ghost agy-cancel${a.pick === 'cancel' ? ' on' : ''}`, disabled: sent, title: 'Esc in its terminal', onclick: () => go('cancel') }, 'Cancel (Esc)')),
    h('div', { class: 'approval-note' }, sent ? `Answer sent – waiting for ${who}.` : note || 'Or answer in the terminal.'),
  );
}
function growTermInput() {
  const el = $('termInput');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight + 2, inputCap(120, 160))}px`;
}
async function termMsgsPoll() {
  clearTimeout(term.mTimer);
  if (term.mode !== 'messages' || $('term').classList.contains('hidden')) return;
  if (term.msgs === 'text') renderTermText();
  else if (term.id) {
    const id = term.id;
    let r = null;
    try {
      r = await window.ccs.ptyMessages(id, term.mNext);
    } catch {}
    if (id !== term.id || term.mode !== 'messages') return;
    // Hermes's conversation cannot be read (yet) – the terminal's own text instead, asked again next time
    term.mText = !!(r?.ok && r.source === 'text');
    if (term.mText) {
      term.mNext = 0;
      term.mEntries = [];
      term.mQ = null;
      renderTermText();
    } else if (r?.ok && agentInfoList.some((a) => a.messagesSource === r.source)) {
      // Antigravity's permission / choice on its screen comes the same way (question.agy)
      if (r.source !== 'claude') {
        term.mQ = r.question?.id && Array.isArray(r.question.questions) && r.question.questions.length ? r.question : null;
        if (!term.mQ) term.mQSent = null;
      }
      // 179: another conversation order (/clear, /resume in its terminal) – what was kept may no longer match
      const convMoved = typeof r.conv === 'string' && term.mConvId === term.id && term.mConv !== r.conv && r.from > 0;
      if (typeof r.conv === 'string') Object.assign(term, { mConv: r.conv, mConvId: term.id });
      if (r.from > term.mEntries.length || convMoved) term.mNext = 0; // out of step – everything again next time
      else {
        term.mEntries = term.mEntries.slice(0, r.from).concat(r.entries);
        term.mNext = r.next;
        term.mFound = r.found;
        term.mWorking = !!r.working;
        // 146: a message sent from here leaves its bubble once the conversation shows it (never before)
        const users = userCount(term.mEntries);
        loadOuts(term);
        // 153: a reply kept on this device (offline) says nothing about what arrived – the bubbles stay
        if (!r.cached) {
          const had = term.mOut.length;
          term.mOut = window.zbMsgOut.settle(term.mOut, term.mUsersSeen, users, term.mEntries.length, term.mWorking);
          if (term.mOut.length !== had) saveOuts(term);
          term.mUsersSeen = users;
          if (term.mOut.some((o) => o.state === 'queued')) termFlushQueued();
        }
        if (r.model !== term.mModel) { term.mModel = r.model || null; paintTermState(); } // Antigravity's model in the head
        // background tasks (sub-agents 047, commands 133) – `bg`, or an older server's cards
        term.mBg = Array.isArray(r.bg) ? r.bg : Array.isArray(r.subagents) || Array.isArray(r.shells) ? legacyBg(r.subagents, r.shells) : null;
        // permission questions of this claude (its hook waits for an answer from here or the terminal)
        const all = Array.isArray(r.approvals) ? r.approvals : [];
        term.mAsks = all.filter((a) => a.kind !== 'question');
        term.mKey = r.approvalKey || null;
        // its question with options (AskUserQuestion) – the same card as Hermes's clarify, answered via its hook
        if (r.source === 'claude') {
          const cq = all.find((a) => a.kind === 'question' && Array.isArray(a.questions) && a.questions.length);
          term.mQ = cq ? { id: cq.id, questions: cq.questions, claude: true } : null;
          if (!term.mQ) term.mQSent = null;
        }
        for (const d of term.mDeciding) if (!term.mAsks.some((a) => a.id === d)) term.mDeciding.delete(d);
        // the sent text is in the transcript (or the answer is): the optimistic dots are no longer needed
        if (term.mSentAt && (r.working || term.mEntries.length > term.mSentLen || Date.now() - term.mSentAt > 8000)) term.mSentAt = 0;
      }
    }
    if (!term.mText) renderTermMsgs();
  }
  if (!term.ended && !document.hidden) term.mTimer = setTimeout(termMsgsPoll, 1500);
}
const TERM_LOST_MS = 8000;
// one short line, and only when it helps – a message went out and nothing came back for a while (the agent
// may wait in a menu only the terminal shows); it was a permanent two-line footnote under every conversation
const TERM_MSG_HINT = 'No reply yet – Claude may be waiting in a menu only Terminal shows (trust this folder, log in, a choice).';
// (per agent, by adapter id: what each one may wait for in its own terminal; the stop key interrupt() sends)
const TERM_MSG_HINTS = { get hermes() { return TERM_MSG_HINT_HERMES; }, get antigravity() { return TERM_MSG_HINT_AGY; } };
const STOP_KEY_NAME = { hermes: 'Ctrl+C' };
const NO_TRUST_PROMPT = { hermes: true }; // no folder-trust / sign-in screen at its start
const TERM_MSG_HINT_HERMES = 'No reply yet – Hermes may be waiting in a prompt only Terminal shows (command approval, model picker).';
// agy asks its permission questions in its own terminal UI – Messages cannot answer them
const TERM_MSG_HINT_AGY = 'No reply yet – Antigravity may be waiting in a prompt only Terminal shows (a permission, sign-in, a choice).';
const TERM_HINT_MS = 10_000;
/** Messages: a message went out ≥ 10 s ago and nothing new came back, and nothing visible waits for an answer. */
const termNoReply = (asks, q) => !term.ended && !asks.length && !q && !!term.mLastSent && !term.mWorking && term.mEntries.length <= term.mSentLen && Date.now() - term.mLastSent > TERM_HINT_MS;
/** Approve / Deny / Always on a permission question of the live claude – the terminal's question goes away. */
async function termDecideNow(requestId, decision) {
  const key = term.mKey;
  if (!key || term.mDeciding.has(requestId)) return;
  term.mDeciding.add(requestId);
  renderTermMsgs();
  let r;
  try {
    r = await window.ccs.termDecide(key, requestId, decision);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    term.mDeciding.delete(requestId);
    toast(`✗ ${r?.error || 'not sent'}`, 'err');
  }
  refresh(); // the Inbox count
  clearTimeout(term.mTimer);
  term.mTimer = setTimeout(termMsgsPoll, 400);
}
function renderTermMsgs() {
  const log = $('termMsgs');
  const asks = term.ended ? [] : term.mAsks || [];
  // a message went out a while ago and claude still has no transcript – it is not saving this conversation
  // (e.g. started with a parent Claude Code session's variables): say so instead of dots that never end
  const lost = !term.ended && !asks.length && !term.mFound && !!term.mLastSent && Date.now() - term.mLastSent > TERM_LOST_MS;
  const stopped = termStopped();
  const working = !term.ended && !lost && !stopped && (term.mWorking || !!term.mSentAt);
  const who = termWho();
  // Hermes's clarify question (its panel in the terminal waits for digits / text + Enter)
  const q = term.ended || stopped ? null : term.mQ;
  $('term').classList.toggle('working', working);
  $('term').classList.toggle('asking', asks.length > 0 || !!q);
  // sub-agent cards + the running ones' bar (states with every poll)
  const states = bgMap({ bg: term.mBg || [] });
  const sub = term.id && !term.ended ? { states, working: !!working, open: (s) => openSub({ kind: 'pty', id: term.id, dir: term.dir }, s, sub.states), linked: { kind: 'pty', id: term.id, dir: term.dir || null } } : { states, open: null };
  const noReply = !lost && termNoReply(asks, q);
  const sig = JSON.stringify([term.mEntries, term.mFound, term.ended, working, asks, [...term.mDeciding], lost, q, termQSent(q), noReply, term.mBg, (term.mOut || []).map((o) => [o.text, o.state, o.error])]);
  if (sig === term.mSig) return;
  if (hasSelectionIn(log)) {
    deferredRender.add(() => renderTermMsgs());
    return;
  }
  term.mSig = sig;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.classList.remove('as-text');
  // 069 L (P2-5): "With Claude" – the long /domek instruction it starts with is one short line here
  const entries = term.helper ? term.mEntries.map((e) => (e.role === 'user' && /(DOMEK|ZENOBLUE|ZENOBOT)_RETURN_FILE/.test(String(e.text || '')) ? { ...e, text: HELPER_INTRO[term.helper.kind] } : e)) : term.mEntries;
  const nodes = entryNodes(entries, term.mOpenTools, term.dir, sub);
  nodes.push(termOutNodes()); // 146: sent from here, not in the conversation yet (or not sent – Retry)
  // just sent: the text is not in the transcript yet – dots right away, the step once a tool call shows up
  const wait = asks.length || q ? null : workingNode(term.mSentAt && !term.mWorking ? [...term.mEntries, { role: 'user' }] : term.mEntries, working, who);
  if (asks.length) {
    for (const a of asks) nodes.push(approvalNode(a, 'Claude', { busy: term.mDeciding.has(a.id), onDecide: termDecideNow, scope: 'session' }));
    nodes.push(waitRow('Waiting for your approval – here or in the terminal'));
  }
  if (q) nodes.push(hermesQuestionNode(q));
  // Stop = Esc to the live claude (what interrupts a turn in its terminal); 043: Ctrl+C to Hermes;
  // 063 G: next to Send, like the chat's (it was a row under the last message)
  const stopTitle = `Interrupt ${who} (${STOP_KEY_NAME[term.agent] || 'Esc'} in its terminal)`;
  if (wait) nodes.push(wait);
  convStop($('termStopBtn'), !term.ended && !!(wait || asks.length || q), stopTitle);
  if (lost) nodes.push(h('div', { class: 'banner info term-lost' }, mark('info', `${who} isn’t saving this conversation, so Messages can’t show it – see Terminal.`), h('div', {}, h('button', { type: 'button', class: 'btn ghost small', onclick: () => setTermMode('terminal', true) }, 'Open Terminal'))));
  else if (!term.mEntries.length && !noReply && term.helper) nodes.push(h('div', { class: 'chat-empty dim' }, term.helper.kind === 'add' ? 'Claude is starting – it asks what the automation should do and when. Answer here; once it saves the entry you see it.' : 'Claude is reading the recent runs – it proposes the changes here and saves them after you agree.'));
  else if (!term.mEntries.length && !noReply && !term.mOut?.length) nodes.push(h('div', { class: 'chat-empty dim' }, `No messages yet. What you type goes to the session in the terminal; its replies show up here.${term.mFound ? '' : ` A new session may first ask something only Terminal shows${NO_TRUST_PROMPT[term.agent] ? '' : ' (trust this folder, log in)'}.`}`));
  if (!term.ended) nodes.push(subsBar(sub));
  if (term.ended) nodes.push(convEnd('Session ended'));
  else if (noReply) nodes.push(h('div', { class: 'term-hint dim small no-reply' }, TERM_MSG_HINTS[term.agent] || TERM_MSG_HINT, ' ', h('button', { type: 'button', class: 'linkish', onclick: () => setTermMode('terminal', true) }, 'Open Terminal')));
  fillKeeping(log, nodes, q ? term.mQCard?.node : null);
  if (atBottom || term.mJust) log.scrollTop = log.scrollHeight;
  term.mJust = false;
  termInputHint();
}
/**
 * fill(), but `keep` (already in el and among nodes) is never taken out: replaceChildren would detach it for a moment –
 * a focused field in it loses focus (and the phone's keyboard), a tap on it is lost (061).
 */
function fillKeeping(el, nodes, keep) {
  const list = [nodes].flat(Infinity).filter((k) => k != null && k !== false);
  const i = keep ? list.indexOf(keep) : -1;
  if (i < 0 || keep.parentNode !== el) return fill(el, list);
  for (const c of [...el.childNodes]) if (c !== keep) c.remove();
  keep.before(...list.slice(0, i));
  keep.after(...list.slice(i + 1));
}
/**
 * Hermes whose conversation cannot be read (no sqlite3, its session not found yet, an older server): the terminal's own
 * text, frames and colours removed (src: term-kit.js).
 */
function renderTermText() {
  const log = $('termMsgs');
  $('termStopBtn').classList.add('hidden'); // nothing to stop from a plain text view (063 G)
  log.classList.add('as-text'); // the terminal's own lines: the full width, not the conversation column
  const b = term.t?.buffer.active;
  const lines = [];
  for (let i = 0; b && i < b.length; i++) {
    const l = b.getLine(i);
    if (l) lines.push({ text: l.translateToString(true), wrapped: l.isWrapped });
  }
  const text = kit.cleanTerminalText(lines);
  if (text === term.mSig) return;
  term.mSig = text;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  fill(log, h('div', { class: 'term-hint dim small' }, 'Hermes’s conversation can’t be read yet – this is the terminal’s text. Prompts and menus work only in Terminal.'), h('pre', { class: 'term-text' }, text || '(nothing yet)'));
  if (atBottom || term.mJust) log.scrollTop = log.scrollHeight;
  term.mJust = false;
}
/**
 * Touch scrolling of the terminal: a drag moves xterm's scrollback line by line, a flick keeps going (momentum).
 * In the alternate screen (full-screen TUIs) there is no scrollback: the wheel goes to the app only when it asked
 * for mouse reports; otherwise nothing – arrows or PageUp would land in the app's prompt.
 * Listeners in the capture phase: xterm's own touch handling never sees the gesture, and a tap never focuses it.
 */
(function touchScroll() {
  const el = $('termBody');
  let lastY = null;
  let lastT = 0;
  let vel = 0;
  let rest = 0;
  let raf = 0;
  let moved = false;
  const cell = () => {
    const s = term.el?.querySelector('.xterm-screen');
    return s && term.t?.rows ? s.clientHeight / term.t.rows : 16;
  };
  const scrollBy = (lines) => {
    const t = term.t;
    if (!lines || !t) return;
    if (t.buffer.active.type === 'normal') t.scrollLines(lines);
    else if (t.modes.mouseTrackingMode !== 'none') {
      const s = term.el?.querySelector('.xterm-screen');
      if (!s) return;
      const box = s.getBoundingClientRect();
      for (let i = 0; i < Math.abs(lines); i++) {
        s.dispatchEvent(new WheelEvent('wheel', { deltaY: Math.sign(lines) * cell(), deltaMode: 0, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2, bubbles: true, cancelable: true }));
      }
    }
  };
  el.addEventListener(
    'touchstart',
    (e) => {
      if (!touchUI() || e.touches.length !== 1) return;
      cancelAnimationFrame(raf);
      lastY = e.touches[0].clientY;
      lastT = e.timeStamp;
      vel = 0;
      rest = 0;
      moved = false;
      e.stopPropagation();
    },
    { capture: true, passive: true },
  );
  el.addEventListener(
    'touchmove',
    (e) => {
      if (lastY == null || e.touches.length !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      const y = e.touches[0].clientY;
      const dy = lastY - y; // finger up → newer lines
      const dt = Math.max(1, e.timeStamp - lastT);
      vel = 0.7 * (dy / dt) + 0.3 * vel;
      lastY = y;
      lastT = e.timeStamp;
      if (Math.abs(dy) > 1) moved = true;
      const [n, r] = kit.dragLines(rest + dy, cell());
      rest = r;
      scrollBy(n);
    },
    { capture: true, passive: false },
  );
  const end = (e) => {
    if (lastY == null) return;
    lastY = null;
    e.preventDefault(); // no click → xterm never focuses its textarea (the keyboard stays down)
    e.stopPropagation();
    if (!moved || Math.abs(vel) < 0.05) return;
    let v = vel * 16; // px per frame
    const step = () => {
      if (Math.abs(v) < 0.6) return;
      const [n, r] = kit.dragLines(rest + v, cell());
      rest = r;
      scrollBy(n);
      v *= 0.94;
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  };
  el.addEventListener('touchend', end, { capture: true, passive: false });
  el.addEventListener('touchcancel', end, { capture: true, passive: false });
})();
$('termModes').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (b && !b.disabled) setTermMode(b.dataset.mode, true);
});
/** Ctrl+` (all platforms – free in browsers, and what VS Code uses for its terminal) switches Terminal ⇄ Messages. */
function modeKeyLabel() {
  return /Mac|iPhone|iPad/.test(navigator.platform) ? '⌃`' : 'Ctrl+`'; // hoisted: IS_MAC is declared further down
}
function isModeKey(e) {
  return e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.code === 'Backquote' || e.key === '`');
}
/** Switches the open session window to the other view – nothing while a dialog is open or Messages is not available. */
function toggleTermMode() {
  if ($('term').classList.contains('hidden') || modalOpen() || !term?.id) return false;
  const next = term.mode === 'messages' ? 'terminal' : 'messages';
  const b = $('termModes').querySelector(`button[data-mode="${next}"]`);
  if (!b || b.disabled) return false;
  setTermMode(next, true);
  return true;
}
document.addEventListener('keydown', (e) => {
  if (isModeKey(e) && !e.defaultPrevented && toggleTermMode()) e.preventDefault();
});
$('termBar').addEventListener('submit', (e) => (e.preventDefault(), termSendNow()));
// key buttons and Send must not take the focus from the text field (the keyboard would close)
$('termBar').addEventListener('mousedown', (e) => e.target.closest('button') && e.preventDefault());
let termCtrlSticky = false;
function setTermCtrlSticky(on) {
  termCtrlSticky = !!on;
  const btn = $('termCtrlMod');
  if (btn) {
    btn.classList.toggle('on', termCtrlSticky);
    btn.setAttribute('aria-pressed', termCtrlSticky ? 'true' : 'false');
  }
}
$('termBar').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-key]');
  if (!b || !term.id || term.ended) return;
  if (b.dataset.key === 'ctrl-mod') return setTermCtrlSticky(!termCtrlSticky);
  const seq = kit.keySeq(b.dataset.key, !!term.t?.modes?.applicationCursorKeysMode);
  if (seq) window.ccs.ptyWrite(term.id, seq);
  if (term.mode === 'terminal') term.t?.scrollToBottom();
});
$('termInput').addEventListener('input', () => {
  if (termCtrlSticky && term.id && !term.ended) {
    const v = $('termInput').value;
    const ch = v.slice(-1);
    const ctrl = kit.ctrlChar(ch);
    if (ctrl) {
      $('termInput').value = v.slice(0, -1);
      window.ccs.ptyWrite(term.id, ctrl);
      setTermCtrlSticky(false);
    }
  }
  growTermInput();
  if (term.id) draftStore.set(`term:${term.id}`, $('termInput').value);
  mentionCheck($('termInput'), () => term.dir || state.dir);
});
$('termInput').addEventListener('keydown', (e) => {
  if (mentionKey(e, $('termInput'))) return;
  if (termCtrlSticky && e.key.length === 1 && term.id && !term.ended) {
    const ctrl = kit.ctrlChar(e.key);
    if (ctrl) {
      e.preventDefault();
      window.ccs.ptyWrite(term.id, ctrl);
      setTermCtrlSticky(false);
      return;
    }
  }
  if (e.key === 'ArrowUp' && !e.shiftKey && $('termInput').selectionStart === 0 && $('termInput').selectionEnd === 0 && !$('termInput').value.includes('\n')) {
    const prev = promptHist.prev($('termInput').value);
    if (prev != null) {
      e.preventDefault();
      $('termInput').value = prev;
      growTermInput();
      return;
    }
  }
  if (e.key === 'ArrowDown' && !e.shiftKey && $('termInput').selectionStart === $('termInput').value.length && !$('termInput').value.includes('\n')) {
    const next = promptHist.next();
    if (next != null) {
      e.preventDefault();
      $('termInput').value = next;
      growTermInput();
      return;
    }
  }
  // Desktop: Enter sends, Shift+Enter = new line; Phones (no hardware keyboard): Return inserts newline, Send button sends
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !coarse()) {
    e.preventDefault();
    termSendNow();
  }
});
// Drag & drop files/images onto #term (parity with #chat; in desktop Terminal mode pastes paths straight into PTY)
const termBarShown = () => !$('termBar').classList.contains('hidden');
{
  const termEl = $('term');
  let dragN = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  termEl.addEventListener('dragenter', (e) => hasFiles(e) && (e.preventDefault(), ++dragN, termEl.classList.add('drop')));
  termEl.addEventListener('dragover', (e) => hasFiles(e) && (e.preventDefault(), (e.dataTransfer.dropEffect = 'copy')));
  termEl.addEventListener('dragleave', () => dragN && !--dragN && termEl.classList.remove('drop'));
  termEl.addEventListener('drop', (e) => {
    dragN = 0;
    termEl.classList.remove('drop');
    if (!hasFiles(e)) return;
    e.preventDefault();
    const files = [...e.dataTransfer.files];
    if (termBarShown()) addTermFiles(files);
    else dropTermFilesToPty(files);
  });
}
// Paste files/images in desktop Terminal mode (when #termBar is hidden and xterm has focus)
$('termBody').addEventListener('paste', (e) => {
  if (termBarShown()) return;
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return; // text: xterm pastes as usual
  e.preventDefault();
  e.stopPropagation();
  dropTermFilesToPty(files);
}, true);
// ---------- files & images into the terminal (036, 134): paste / drop / 📎 → <data>/uploads/<PTY id>/ → path ref ----------
const TERM_IMG_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const TERM_IMG_RE = /\.(png|jpe?g|gif|webp)$/i;
const isTermImage = (f) => !!TERM_IMG_EXT[f.type] || TERM_IMG_RE.test(f.name || '');
/** A pasted image is often "image.png" or has no name at all: the extension from its type. */
function termImgName(f) {
  const n = f.name || '';
  if (TERM_IMG_RE.test(n)) return n;
  return `${n.replace(/\.[^.]*$/, '') || 'image'}${TERM_IMG_EXT[f.type] || '.png'}`;
}
/** The tiles above the field: thumbnail / file icon, name, progress / error; × removes the attachment and its label. */
function renderTermAtt() {
  const list = term.att || [];
  const tray = $('termAtt');
  tray.classList.toggle('hidden', !list.length);
  $('termAttach').disabled = !term.id || !!term.ended;
  fill(
    tray,
    list.map((a) =>
      h(
        'div',
        { class: `att-item${a.error ? ' err' : a.path ? ' done' : ' up'}`, title: a.error || a.name },
        h('span', { class: 'att-thumb' }, a.local ? h('img', { src: a.local, alt: '' }) : kindIc(a.kind || (a.isImage ? 'image' : 'file'))),
        h('span', { class: 'att-txt' }, h('span', { class: 'att-name' }, a.isImage && a.label ? a.label.slice(1, -1) : a.name), h('span', { class: 'att-size' }, a.error ? mark('error', a.error) : a.path ? fmtSize(a.size) : `uploading ${Math.round((a.progress || 0) * 100)}%`)),
        a.path || a.error ? null : h('span', { class: 'att-bar' }, h('i')),
        h('button', { class: 'x att-del', type: 'button', title: 'Remove (and its reference from the text)', 'aria-label': `Remove ${a.name}`, onclick: () => removeTermAtt(a) }, I('close')),
      ),
    ),
  );
  tray.querySelectorAll('.att-item.up .att-bar i').forEach((el, i) => (el.style.width = `${Math.round((list.filter((a) => !a.path && !a.error)[i]?.progress || 0) * 100)}%`));
}
/** Text without one occurrence of `tok` (and one space next to it). */
function dropToken(v, tok) {
  const i = v.indexOf(tok);
  if (i < 0) return v;
  let a = i;
  let b = i + tok.length;
  if (v[b] === ' ') b++;
  if (b >= v.length && a > 0 && v[a - 1] === ' ') a--; // at the end: the space put before it goes too
  return v.slice(0, a) + v.slice(b);
}
function removeTermAtt(a) {
  term.att = (term.att || []).filter((x) => x !== a);
  const el = $('termInput');
  if (a.token) el.value = dropToken(el.value, a.label || a.token);
  relabelTermAtt(term);
  growTermInput();
  renderTermAtt();
}
/**
 * the images of the message numbered 1, 2, … after those already sent – after one is removed or failed, the
 * ones after it move up ("[Image 3]" → "[Image 2]" in the field), as Claude Code will number them.
 */
/** Images already in this session: sent from here, or "[Image #N]" in its transcript (another device, a reload). */
function imgBase(inst) {
  let n = inst.imgSent || 0;
  for (const e of inst.mEntries || []) if (e.role === 'user') for (const m of String(e.text || '').matchAll(/\[Image #(\d+)\]/g)) n = Math.max(n, Number(m[1]));
  return n;
}
function relabelTermAtt(inst) {
  let v = inst === term ? $('termInput').value : inst.draft || '';
  let n = imgBase(inst);
  for (const x of inst.att || []) {
    if (x.error || !x.isImage) continue;
    const label = kit.imageLabel(++n);
    if (x.label === label) continue;
    if (x.token && x.label) v = v.split(x.label).join(label);
    x.label = label;
  }
  if (inst === term) $('termInput').value = v;
  else inst.draft = v;
}
/** The path/label into the field at the caret (or at the end of another terminal's kept draft), spaces around it. */
function insertTermText(inst, s) {
  if (inst !== term) {
    const d = inst.draft || '';
    inst.draft = `${d}${d && !/\s$/.test(d) ? ' ' : ''}${s} `;
    return;
  }
  const el = $('termInput');
  const v = el.value;
  const focused = document.activeElement === el;
  const at = focused ? el.selectionStart : v.length;
  const end = focused ? el.selectionEnd : v.length;
  const pre = at > 0 && !/\s/.test(v[at - 1]) ? ' ' : '';
  const post = end < v.length && /\s/.test(v[end]) ? '' : ' ';
  el.value = v.slice(0, at) + pre + s + post + v.slice(end);
  const caret = at + pre.length + s.length + post.length;
  if (focused) el.setSelectionRange(caret, caret);
  growTermInput();
}
function failTermAtt(inst, a, msg) {
  a.error = msg;
  a.label = null; // never in the field: the others take its number
  relabelTermAtt(inst);
  if (inst === term) growTermInput();
}
function addTermFiles(files) {
  const inst = term;
  if (!files.length) return;
  if (!inst.id || inst.ended) return toast('this terminal has ended', 'info');
  inst.att ||= [];
  const room = ATT_MAX - inst.att.length;
  if (files.length > room) toast(`at most ${ATT_MAX} files per message – ${room > 0 ? `${files.length - room} not added` : 'remove some first'}`, 'err');
  for (const file of files.slice(0, Math.max(0, room))) {
    const isImg = isTermImage(file);
    const name = isImg ? termImgName(file) : file.name || 'file';
    const kind = isImg ? 'image' : fileKindOf(name);
    const a = { name, size: file.size, kind, isImage: isImg, progress: 0, path: null, abs: null, token: null, error: null, local: null, label: null };
    inst.att.push(a);
    if (isImg) a.label = kit.imageLabel(imgBase(inst) + inst.att.filter((x) => x.isImage && !x.error).length); // shown instead of the path
    if (file.size > ATT_BYTES) {
      a.error = `too large (max 25 MB, this one ${fmtSize(file.size)})`;
      a.label = null;
      continue;
    }
    if (isImg && file.size < 8 * 1024 * 1024) readDataUrl(file).then((u) => ((a.local = u), inst === term && renderTermAtt()));
    const f = name === file.name ? file : new File([file], name, { type: file.type || (isImg ? 'image/png' : 'application/octet-stream') });
    uploadOne('term', inst.dir, inst.id, f, (p) => ((a.progress = p), inst === term && renderTermAtt()))
      .then((r) => {
        const up = r?.ok && r.files?.[0];
        if (!up?.abs) return void failTermAtt(inst, a, r?.error || 'not uploaded');
        if (!inst.att.includes(a)) return; // removed while it was uploading
        const label = a.isImage ? a.label : kit.fileLabel(up.name);
        Object.assign(a, { path: up.path, abs: up.abs, name: up.name, size: up.size, kind: up.kind || a.kind, label, token: kit.quotePath(up.abs) });
        insertTermText(inst, a.label);
      })
      .catch((e) => failTermAtt(inst, a, e.message))
      .finally(() => inst === term && renderTermAtt());
  }
  renderTermAtt();
}
/** desktop Terminal mode (no floating input bar) – upload dropped/pasted files and paste their disk paths straight into the PTY. */
async function dropTermFilesToPty(files) {
  const inst = term;
  if (!files.length) return;
  if (!inst.id || inst.ended) return toast('this terminal has ended', 'info');
  const id = inst.id;
  if (files.length > ATT_MAX) toast(`at most ${ATT_MAX} files at once – ${files.length - ATT_MAX} skipped`, 'err');
  const picked = files.slice(0, ATT_MAX);
  const uploaded = [];
  for (const file of picked) {
    const isImg = isTermImage(file);
    const name = isImg ? termImgName(file) : file.name || 'file';
    if (file.size > ATT_BYTES) {
      toast(`${name}: too large (max 25 MB, this one ${fmtSize(file.size)})`, 'err');
      continue;
    }
    const f = name === file.name ? file : new File([file], name, { type: file.type || (isImg ? 'image/png' : 'application/octet-stream') });
    try {
      const r = await uploadOne('term', inst.dir, id, f);
      const up = r?.ok && r.files?.[0];
      if (!up?.abs) toast(`${name}: ${r?.error || 'not uploaded'}`, 'err');
      else uploaded.push({ isImg, abs: up.abs, tok: kit.quotePath(up.abs) });
    } catch (e) {
      toast(`${name}: ${e.message}`, 'err');
    }
  }
  if (!uploaded.length || inst.ended) return;
  const bp = !!inst.t?.modes?.bracketedPasteMode;
  let at = 0;
  for (const u of uploaded) {
    const pasteImg = inst.agent === 'claude' && u.isImg && bp;
    const chunk = pasteImg ? `\x1b[200~${u.tok}\x1b[201~` : `${u.tok} `;
    if (!at) window.ccs.ptyWrite(id, chunk);
    else setTimeout(() => !inst.ended && window.ccs.ptyWrite(id, chunk), at);
    at += pasteImg ? 500 : 80;
  }
  if (inst === term) inst.t?.focus();
}
$('termAttach').addEventListener('click', () => {
  if (!term.id || term.ended) return;
  $('termFile').click();
});
$('termFile').addEventListener('change', (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = ''; // the same file can be picked again
  addTermFiles(files);
});
$('termInput').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return; // text: pasted as usual
  e.preventDefault();
  addTermFiles(files);
});
function openSession(r) {
  if (!r.sessionId) return toast('✗ this run has no session', 'err');
  openTerm('resume', r.id);
}
/** Improve / Fix with Claude; from a run (069 J, P2-6) the session starts from that run – "<task id>\n<run id>". */
function improveTask(s, runId = null) {
  openTerm('improve', runId ? `${s.id}\n${runId}` : s.id);
}
// every terminal window gets its own stream, shown or not (021)
window.ccs.onPtyData((id, d) => {
  const inst = terms.get(id);
  if (!inst?.t) return;
  if (inst.stateText === 'Waking up…') {
    clearTimeout(inst.wakeT);
    setTermState('', inst);
    if (inst === term) $('termWake')?.classList.add('hidden');
  }
  if (inst.pend) return void inst.pend.push(d); // attaching: after the kept buffer (showTerm)
  // the first visible output replaces the skeleton (a TUI's opening control sequences alone are a black screen)
  inst.t.write(d, inst.load ? () => termHasText(inst) && termLoaded(inst) : undefined);
});
// a reconnect whose missed output is no longer all kept: the whole buffer comes again
window.ccs.onPtyReset?.((id) => terms.get(id)?.t?.reset());
const idleLabel = (info) => (info?.idleMinutes >= 1 ? `${info.idleMinutes} min` : 'a while');
window.ccs.onPtyReturned((id) => {
  const inst = terms.get(id);
  if (!inst) return;
  setTermState('saved – closing…', inst);
  state.sig = null;
  if (!inst.helper) toast(inst.kind === 'improve' ? '✓ back from Claude – the automation was updated' : '✓ back from Claude – the new automation is on the list', 'ok');
  else helperFind(inst); // 069 L: the entry is looked up now – the window closes in 3 s
  refresh();
});
// 069 L (P2-5): the first message of a "With Claude" session, as Messages shows it
const HELPER_INTRO = { add: 'New automation with Claude', improve: 'Improve this automation with Claude' };
/** The automation the skill saved: improve → its own id; add → the id the project did not have before (null: none). */
async function helperFind(inst) {
  const hp = inst.helper;
  if (hp.task) return (hp.found = hp.task);
  for (let i = 0; i < 8 && !hp.found; i++) {
    if (state.dir === hp.dir && state.proj) hp.found = state.proj.schedules.find((s) => !hp.ids.has(s.id))?.id || null;
    if (hp.found) break;
    state.sig = null;
    await refresh();
    await new Promise((ok) => setTimeout(ok, 400));
  }
  return hp.found;
}
/**
 * 069 L (P2-5): back from "With Claude" – the window closes; the entry opens in its own window (state, schedule,
 * prompt, the switch, Fix) when that window was in front, else a toast with "Open" (also when it could not be found).
 */
async function helperReturned(inst, wasFront) {
  const hp = inst.helper;
  const id = hp.found || (await helperFind(inst));
  const s = id && state.dir === hp.dir ? state.proj?.schedules.find((x) => x.id === id) : null;
  const what = hp.kind === 'improve' ? 'Automation updated' : 'New automation saved';
  if (!id) return toast(`✓ back from Claude – ${hp.kind === 'improve' ? 'the automation was updated' : 'the new automation is on the list'}`, 'ok');
  const open = () => openTaskView(id, hp.dir);
  if (wasFront && state.dir === hp.dir) openTaskView(id);
  toast(`✓ ${what}${s ? `: “${s.name}”${s.enabled ? '' : ' – off until you turn it on'}` : ''}`, 'ok', wasFront && state.dir === hp.dir ? {} : { action: { label: 'Open', run: open } });
}
window.ccs.onPtyExit((id, info) => {
  for (const ok of exitWaiters.get(id) || []) ok(info);
  exitWaiters.delete(id);
  const inst = terms.get(id);
  if (!inst) return;
  inst.ended = true;
  if (info.lost) inst.lost = true; // 166: attached again when it is shown (showTerm)
  if (info.returned) {
    const wasFront = curTab()?.key === `term:${id}`;
    closeTab(`term:${id}`, { ask: false });
    if (inst.helper) helperReturned(inst, wasFront);
    return;
  }
  // an installer / sign-in ended – check the agents again (a toast says what changed)
  if (inst.setup) agentSetupEnded(inst.setup, info, inst.setupKind);
  const why = info.idle ? `closed after ${idleLabel(info)} without activity` : info.lost ? 'the connection to the terminal was lost' : `session ended${info.exitCode ? ` (exit ${info.exitCode})` : ''}`;
  setTermState(why, inst);
  const more = inst.runId ? ' – Continue from the history brings it back' : '';
  inst.t?.write(`\r\n\x1b[2m[${why}${more} · close the window with ${isPhone() ? '‹ Back' : 'the × on its tab'}]\x1b[0m\r\n`);
  if (inst === term) {
    $('term').classList.add('ended');
    paintTermHead();
    updateTermBar();
    if (term.mode === 'messages') term.msgs === 'text' || term.mText ? renderTermText() : renderTermMsgs();
  }
  refresh();
});

// ---------- keyboard (like the TUI; off while typing in a field or in the terminal) ----------
const curTask = () => state.proj?.schedules.find((s) => s.id === state.task) || null;
function needTask() {
  const s = curTask();
  if (!s) toast('select an automation first (click it)', 'info');
  return s;
}
/** Window shortcuts (021): Cmd/Ctrl+1..9 = that tab, Cmd/Ctrl+W = close the tab. Mac: Cmd only (Ctrl is the terminal's). */
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
function tabShortcut(e) {
  if (e.type !== 'keydown' || e.altKey || e.shiftKey || !(IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return false;
  return /^[1-9]$/.test(e.key) || e.key === 'w' || e.key === 'W';
}
function doTabShortcut(e) {
  if (e.key === 'w' || e.key === 'W') {
    if (!isPinned(curTab())) closeTab(curTab().key);
  } else {
    const t = window.zbTabs.nthTab(barTabs(), Number(e.key)); // the n-th tab of the bar (046)
    if (t) activateTab(t.key);
  }
}
/**
 * 063 G (062 P2-11): "?" – every keyboard shortcut of the app, grouped by where it works. Only what the key handlers
 * below (and dictation.js, the row keys of kbRow, the dialogs) really do; ⌘1–9 / ⌘W only in the desktop app (a browser
 * keeps them for its own tabs).
 */
function shortcutsDlg() {
  const mod = IS_MAC ? '⌘' : 'Ctrl+';
  const web = !!state.web;
  const keys = (...ks) => h('span', { class: 'sc-keys' }, ks.map((k, i) => [i ? h('span', { class: 'sc-or' }, '/') : null, h('kbd', {}, k)]));
  const row = (ks, what, note = null) => h('div', { class: 'sc-row' }, keys(...[ks].flat()), h('span', { class: 'sc-what' }, what, note ? h('span', { class: 'dim small' }, ` – ${note}`) : null));
  const group = (title, rows) => h('section', { class: 'sc-group' }, h('div', { class: 'sc-title' }, title), rows.filter(Boolean));
  const body = h(
    'div',
    { class: 'shortcuts' },
    group('Everywhere', [
      row(`${mod}K`, 'Command palette (jump to projects, sessions, automations, actions)'),
      row(`${mod}P`, 'Quick Open file in current project'),
      row(`${mod},`, 'Settings'),
      row(`${mod}F`, 'Find in conversation or terminal'),
      row('?', 'This list'),
      row(`${mod}1–9`, 'Go to the tab with that number', web ? 'desktop app only' : null),
      row(IS_MAC ? '⌘⇧[ / ⌘⇧]' : 'Alt+[ / Alt+]', 'Previous / next tab'),
      row(`${mod}W`, 'Close the tab', web ? 'desktop app only' : null),
      row(`${mod}⇧T`, 'Reopen last closed tab'),
      row('Esc', 'Close a dialog or menu; from a run, the Inbox or a file back to the Overview'),
      row('n', 'New… (session, automation, folder)'),
      row('t', 'New session'),
      row('a', 'Add a folder'),
      row('f', 'Look for projects again'),
      row(IS_MAC ? '⌘⇧M' : 'Ctrl+Shift+M', 'Dictate into the message field or the terminal'),
      row(modeKeyLabel(), 'Session window: switch Terminal / Messages'),
    ]),
    group('Project – automations', [
      row(['↑', '↓', 'j', 'k'], 'Select an automation'),
      row('r', 'Run now'),
      row('Space', 'Turn on / off'),
      row('e', 'Edit'),
      row('i', 'Improve with Claude'),
      row('D', 'Duplicate'),
      row('d', 'Delete'),
      row('h', 'Show the whole history (no filter)'),
      row('c', 'Project settings'),
      row('x', 'Hide the project'),
    ]),
    group('A selected run', [row('o', 'Open its session (continue it)'), row('s', 'Stop it while it runs'), row('x', 'Delete the entry')]),
    group('Messages and chat', [row('Enter', 'Send'), row(['Shift', 'Enter'].join('+'), 'New line'), row('Esc', 'Back from a subagent’s view')]),
    group('Lists and dialogs', [
      row(['↑', '↓', 'Home', 'End'], 'Move between rows (tabs: ← →)'),
      row(['Enter', 'Space'], 'Open the focused row'),
      row(`${mod}Enter`, 'Save an automation / send an answer'),
      row('r', 'Reload a file preview'),
    ]),
  );
  openModal(dialogBox('Keyboard shortcuts', body, h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Close'), 'shortcuts-dlg'));
}
// ---------- Command Palette (⌘K), Quick Open (⌘P), @file Mention Autocomplete, In-view Find (⌘F) ----------
const allFilesCache = new Map(); // dir -> { at, files }
async function getProjectFiles(dir) {
  if (!dir || !window.ccs.listAllFiles) return [];
  const hit = allFilesCache.get(dir);
  if (hit && Date.now() - hit.at < 15000) return hit.files;
  try {
    const r = await window.ccs.listAllFiles(dir);
    if (r?.ok && Array.isArray(r.files)) {
      allFilesCache.set(dir, { at: Date.now(), files: r.files });
      return r.files;
    }
  } catch {}
  return hit?.files || [];
}

function commandPaletteDlg() {
  learnAuto('palette'); // the palette opened = "Find anything with ⌘K"
  const items = [];
  // Actions
  items.push({ cat: 'Action', icon: 'plus', title: 'New session', sub: state.proj?.name || 'Add folder first', run: () => sessionDlg() });
  items.push({ cat: 'Action', icon: 'clock', title: 'New automation', sub: state.proj?.name || 'Add folder first', run: () => newMenu() });
  if (window.zbWhatsNew && window.ccs.whatsNew) items.push({ cat: 'Action', icon: 'gift', title: "What's new", sub: 'The release notes of domek.sh', run: () => window.zbWhatsNew.open() }); // 176
  items.push({ cat: 'Action', icon: 'inbox', title: 'Open Inbox', sub: `${inboxTotal()} waiting`, run: () => openTab({ type: 'inbox', title: 'Inbox' }) });
  items.push({ cat: 'Action', icon: 'sparkle', title: "Catch up — What's going on", sub: 'Active sessions summary', run: () => openCatchup() });
  items.push({ cat: 'Action', icon: 'grid', title: 'All projects overview', sub: 'Next runs & recent activity', run: () => activateTab('all') });
  items.push({ cat: 'Action', icon: 'folder', title: 'Add project folder…', sub: 'Register or create a folder', run: () => addFolder() });
  if (state.dir) items.push({ cat: 'Action', icon: 'file', title: 'Quick open file…', sub: state.proj?.name || '', key: IS_MAC ? '⌘P' : 'Ctrl+P', run: () => quickOpenDlg() });
  if (closedStack.size()) items.push({ cat: 'Action', icon: 'refresh', title: 'Reopen closed tab', sub: closedStack.peek()?.title || '', key: IS_MAC ? '⌘⇧T' : 'Ctrl+Shift+T', run: reopenClosedTab });
  items.push({ cat: 'Action', icon: 'settings', title: 'Settings', sub: 'Theme, notifications, agents, voice', key: IS_MAC ? '⌘,' : 'Ctrl+,', run: () => settingsDlg() });
  items.push({ cat: 'Action', icon: 'learn', title: 'Learn domek.sh', sub: 'Short lessons with your progress', run: () => learnDlg() });
  items.push({ cat: 'Action', icon: 'phone', title: 'Connect phone (QR code)', sub: 'Open domek.sh on iPhone / Android', run: () => connectPhoneDlg() });
  items.push({ cat: 'Action', icon: 'moon', title: 'Toggle Light / Dark theme', sub: `Currently ${window.zbTheme?.effective?.() || 'dark'}`, run: () => ((window.zbTheme?.set(window.zbTheme.effective() === 'dark' ? 'light' : 'dark'), applyAllTermAppearance())) });
  items.push({
    cat: 'Action',
    icon: 'panel',
    title: isByProject() ? 'Sessions layout: Classic' : 'Sessions layout: By project',
    sub: isByProject() ? 'A flat Active list instead of sessions under projects' : 'Sessions under their project, Needs you on top',
    run: () => setSessionsLayout(!isByProject()),
  });
  items.push({ cat: 'Action', icon: 'keyboard', title: 'Keyboard shortcuts', sub: 'Full cheat sheet', key: '?', run: () => shortcutsDlg() });
  if (window.zbDiag?.bugReportDlg && window.ccs.bugReport) items.push({ cat: 'Action', icon: 'bug', title: 'Report a bug', sub: 'Review a report and open it as a GitHub issue', run: () => window.zbDiag.bugReportDlg() }); // 137
  if (window.zbDiag?.featureRequestDlg && window.ccs.bugReportUrl) items.push({ cat: 'Action', icon: 'idea', title: 'Request a feature', sub: 'Describe an idea and open it as a GitHub issue', run: () => window.zbDiag.featureRequestDlg() });
  // Projects
  for (const p of state.snap?.projects || []) {
    if (p.pending) continue;
    items.push({ cat: 'Project', icon: 'folder', title: p.name, sub: tilde(p.dir), run: () => selectProject(p.dir) });
  }
  // Active & Recent sessions
  for (const a of state.act?.active || []) {
    items.push({ cat: 'Active', icon: a.type === 'chat' ? 'chat' : 'terminal', title: a.title || 'Session', sub: `${a.project || ''} · ${STATE_TXT[a.state] || a.state}`, run: () => (a.type === 'term' ? attachTerm(a.pty, { dir: a.dir, runId: a.runId, agent: a.agent, title: a.title }) : openChat(a.dir, a.id)) });
  }
  // Current project automations
  for (const s of state.proj?.schedules || []) {
    items.push({ cat: 'Automation', icon: 'clock', title: s.name, sub: `${state.proj.name} · ${s.scheduleLabel || s.schedule || ''}`, run: () => openTab({ type: 'task', dir: state.proj.dir, id: s.id, title: s.name }) });
  }
  // Open tabs
  for (const t of tabs.list) {
    if (isPinned(t)) continue;
    items.push({ cat: 'Tab', icon: 'windows', title: tabLabel(t), sub: t.dir ? t.dir.split('/').pop() : t.type, run: () => activateTab(t.key) });
  }

  let idx = 0;
  let shown = items;
  const input = h('input', { type: 'search', class: 'cmdk-input', placeholder: 'Jump to project, session, automation, or action…', autocomplete: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'cmdk-list', role: 'listbox' });
  const paint = () => {
    const q = input.value.trim();
    shown = q
      ? items
          .map((it) => ({ it, sc: Math.max(ux.fuzzy(q, it.title), ux.fuzzy(q, `${it.cat} ${it.title} ${it.sub || ''}`) * 0.85) }))
          .filter((x) => x.sc > 0)
          .sort((a, b) => b.sc - a.sc)
          .slice(0, 24)
          .map((x) => x.it)
      : items.slice(0, 24);
    idx = Math.max(0, Math.min(idx, shown.length - 1));
    fill(
      list,
      shown.length
        ? shown.map((it, i) =>
            h(
              'button',
              { type: 'button', role: 'option', 'aria-selected': i === idx ? 'true' : 'false', class: `cmdk-row${i === idx ? ' on' : ''}`, onmouseenter: () => ((idx = i), paintSel()), onclick: () => (closeModal(), it.run()) },
              I(it.icon, 15),
              h('span', { class: 'cmdk-main' }, h('span', { class: 'cmdk-title' }, it.title), it.sub ? h('span', { class: 'cmdk-sub dim small' }, it.sub) : null),
              h('span', { class: 'cmdk-cat dim small' }, it.cat),
              it.key ? h('kbd', {}, it.key) : null,
            ),
          )
        : h('div', { class: 'cmdk-empty dim' }, 'No matches'),
    );
  };
  const paintSel = () => {
    [...list.children].forEach((c, i) => {
      c.classList.toggle('on', i === idx);
      c.setAttribute('aria-selected', i === idx ? 'true' : 'false');
    });
    list.children[idx]?.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', () => ((idx = 0), paint()));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') return e.preventDefault(), (idx = Math.min(shown.length - 1, idx + 1)), paintSel();
    if (e.key === 'ArrowUp') return e.preventDefault(), (idx = Math.max(0, idx - 1)), paintSel();
    if (e.key === 'Enter' && shown[idx]) return e.preventDefault(), closeModal(), shown[idx].run();
  });
  paint();
  openModal(h('div', { class: 'dialog cmdk-dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command palette' }, h('div', { class: 'cmdk-head' }, I('search', 16), input), list));
  setTimeout(() => input.focus(), 10);
}

async function quickOpenDlg() {
  const dir = state.dir;
  if (!dir) return toast('Select a project first', 'info');
  let files = [];
  let idx = 0;
  let shown = [];
  const input = h('input', { type: 'search', class: 'cmdk-input', placeholder: `Open file in ${state.proj?.name || dir.split('/').pop()}…`, autocomplete: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'cmdk-list', role: 'listbox' }, skel(4));
  const paintSel = () => {
    [...list.children].forEach((c, i) => c.classList.toggle('on', i === idx));
    list.children[idx]?.scrollIntoView({ block: 'nearest' });
  };
  const paint = () => {
    const q = input.value.trim();
    shown = q
      ? files
          .map((f) => ({ f, sc: Math.max(ux.fuzzy(q, f.split('/').pop()) * 1.3, ux.fuzzy(q, f)) }))
          .filter((x) => x.sc > 0)
          .sort((a, b) => b.sc - a.sc)
          .slice(0, 30)
          .map((x) => x.f)
      : files.slice(0, 30);
    idx = Math.max(0, Math.min(idx, shown.length - 1));
    fill(
      list,
      shown.length
        ? shown.map((f, i) => {
            const name = f.split('/').pop();
            const parent = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
            return h(
              'button',
              { type: 'button', role: 'option', class: `cmdk-row${i === idx ? ' on' : ''}`, onmouseenter: () => ((idx = i), paintSel()), onclick: () => (closeModal(), openFileTab(dir, f)) },
              I('file', 14),
              h('span', { class: 'cmdk-main' }, h('span', { class: 'cmdk-title mono' }, name), parent ? h('span', { class: 'cmdk-sub dim small mono' }, parent) : null),
            );
          })
        : h('div', { class: 'cmdk-empty dim' }, 'No matching files'),
    );
  };
  input.addEventListener('input', () => ((idx = 0), paint()));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') return e.preventDefault(), (idx = Math.min(shown.length - 1, idx + 1)), paintSel();
    if (e.key === 'ArrowUp') return e.preventDefault(), (idx = Math.max(0, idx - 1)), paintSel();
    if (e.key === 'Enter' && shown[idx]) return e.preventDefault(), closeModal(), openFileTab(dir, shown[idx]);
  });
  openModal(h('div', { class: 'dialog cmdk-dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Quick Open file' }, h('div', { class: 'cmdk-head' }, I('file', 16), input), list));
  setTimeout(() => input.focus(), 10);
  files = await getProjectFiles(dir);
  if (list.isConnected) paint();
}

// @file mention autocomplete in #chatInput and #termInput
const mentionState = { box: null, input: null, start: 0, items: [], idx: 0 };
function closeMention() {
  mentionState.box?.remove();
  mentionState.box = null;
  mentionState.input = null;
  mentionState.items = [];
}
function applyMention(file) {
  const el = mentionState.input;
  if (!el) return;
  const end = el.selectionStart ?? el.value.length;
  if (ux.replaceField) ux.replaceField(el, mentionState.start, end, `@${file} `);
  else {
    el.value = el.value.slice(0, mentionState.start) + `@${file} ` + el.value.slice(end);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  closeMention();
  el.focus();
}
async function mentionCheck(el, getDir) {
  const dir = getDir();
  if (!dir) return closeMention();
  const pos = el.selectionStart ?? 0;
  const before = el.value.slice(0, pos);
  const m = /(?:^|\s)@([\w./-]{0,40})$/.exec(before);
  if (!m) return closeMention();
  const q = m[1];
  const start = pos - q.length - 1;
  const files = await getProjectFiles(dir);
  if (document.activeElement !== el) return closeMention();
  const hits = (q ? files.map((f) => ({ f, sc: ux.fuzzy(q, f) })).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc).map((x) => x.f) : files).slice(0, 8);
  if (!hits.length) return closeMention();
  mentionState.input = el;
  mentionState.start = start;
  mentionState.items = hits;
  mentionState.idx = 0;
  if (!mentionState.box) {
    mentionState.box = h('div', { class: 'mention-pop', role: 'listbox' });
    document.body.append(mentionState.box);
  }
  const r = el.getBoundingClientRect();
  mentionState.box.style.left = `${Math.max(8, Math.min(window.innerWidth - 320, r.left))}px`;
  mentionState.box.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`;
  mentionState.box.style.width = `${Math.min(360, Math.max(240, r.width))}px`;
  fill(
    mentionState.box,
    hits.map((f, i) => h('button', { type: 'button', class: `mention-row${i === 0 ? ' on' : ''}`, onmousedown: (e) => (e.preventDefault(), applyMention(f)) }, I('file', 13), h('span', { class: 'mono' }, f))),
  );
}
function mentionKey(e, el) {
  if (!mentionState.box || mentionState.input !== el) return false;
  if (e.key === 'Escape') return e.preventDefault(), closeMention(), true;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    mentionState.idx = (mentionState.idx + 1) % mentionState.items.length;
    [...mentionState.box.children].forEach((c, i) => c.classList.toggle('on', i === mentionState.idx));
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    mentionState.idx = (mentionState.idx - 1 + mentionState.items.length) % mentionState.items.length;
    [...mentionState.box.children].forEach((c, i) => c.classList.toggle('on', i === mentionState.idx));
    return true;
  }
  if ((e.key === 'Enter' || e.key === 'Tab') && mentionState.items[mentionState.idx]) {
    e.preventDefault();
    applyMention(mentionState.items[mentionState.idx]);
    return true;
  }
  return false;
}
document.addEventListener('click', (e) => mentionState.box && !mentionState.box.contains(e.target) && e.target !== mentionState.input && closeMention());

// In-conversation & terminal Find bar (⌘F)
function openFindBar(which) {
  const bar = $(which === 'chat' ? 'chatFind' : 'termFind');
  if (!bar) return;
  bar.classList.remove('hidden');
  let matches = [];
  let idx = 0;
  const input = h('input', { type: 'search', class: 'find-input', placeholder: 'Find…', autocomplete: 'off' });
  const count = h('span', { class: 'dim small find-count' });
  const clearHighlights = () => {
    const scope = which === 'chat' ? $('chatLog') : $('termMsgs');
    scope?.querySelectorAll('.find-hit').forEach((el) => el.classList.remove('find-hit', 'find-cur'));
  };
  const close = () => {
    clearHighlights();
    bar.classList.add('hidden');
    fill(bar);
  };
  const jump = (delta) => {
    if (!matches.length) return;
    idx = (idx + delta + matches.length) % matches.length;
    count.textContent = `${idx + 1} / ${matches.length}`;
    if (which === 'term' && term.mode === 'terminal' && term.t) {
      term.t.scrollToLine(Math.max(0, matches[idx] - 3));
      return;
    }
    matches.forEach((m, i) => m.classList.toggle('find-cur', i === idx));
    matches[idx]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };
  const run = () => {
    clearHighlights();
    const q = input.value.trim().toLowerCase();
    matches = [];
    idx = 0;
    if (!q) return void (count.textContent = '');
    if (which === 'term' && term.mode === 'terminal' && term.t) {
      const b = term.t.buffer.active;
      for (let i = 0; i < b.length; i++) {
        const line = b.getLine(i)?.translateToString(true) || '';
        if (line.toLowerCase().includes(q)) matches.push(i);
      }
      if (matches.length) {
        idx = matches.length - 1;
        count.textContent = `${idx + 1} / ${matches.length}`;
        term.t.scrollToLine(Math.max(0, matches[idx] - 3));
      } else count.textContent = '0 / 0';
      return;
    }
    const scope = which === 'chat' ? $('chatLog') : $('termMsgs');
    for (const m of scope.querySelectorAll('.msg, .chat-tools, .agent-card')) {
      if ((m.textContent || '').toLowerCase().includes(q)) {
        m.classList.add('find-hit');
        matches.push(m);
      }
    }
    if (matches.length) {
      idx = matches.length - 1;
      count.textContent = `${idx + 1} / ${matches.length}`;
      matches[idx].classList.add('find-cur');
      matches[idx].scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else count.textContent = '0 / 0';
  };
  input.addEventListener('input', run);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return e.preventDefault(), close();
    if (e.key === 'Enter') return e.preventDefault(), jump(e.shiftKey ? -1 : 1);
  });
  fill(
    bar,
    I('search', 14),
    input,
    count,
    h('button', { type: 'button', class: 'btn ghost tiny', title: 'Previous match', onclick: () => jump(-1) }, I('arrow-up', 13)),
    h('button', { type: 'button', class: 'btn ghost tiny', title: 'Next match', onclick: () => jump(1) }, I('arrow-down', 13)),
    h('button', { type: 'button', class: 'x', 'aria-label': 'Close find', onclick: close }, I('close', 13)),
  );
  input.focus();
}

function stepTab(delta) {
  const list = barTabs();
  if (list.length < 2) return;
  const i = list.findIndex((t) => t.key === tabs.active);
  const next = list[(i + delta + list.length) % list.length];
  if (next) activateTab(next.key);
}

// Electron menu / Tray / OS notification actions
window.ccs.onAction?.((act) => {
  if (act === 'settings') settingsDlg();
  else if (act === 'palette') commandPaletteDlg();
  else if (act === 'report-bug') window.zbDiag?.bugReportDlg(); // Help → Report a Bug…
  else if (act === 'request-feature') window.zbDiag?.featureRequestDlg(); // Help → Request a Feature…
  else if (act === 'quick-open') quickOpenDlg();
  else if (act === 'inbox') openTab({ type: 'inbox', title: 'Inbox' });
  else if (act === 'new-session') sessionDlg();
  else if (act === 'add-folder') addFolder();
  else if (act === 'reopen-tab') reopenClosedTab();
  else if (act && typeof act === 'object' && act.focusTag) {
    if (act.focusTag === 'inbox') openTab({ type: 'inbox', title: 'Inbox' });
    else if (act.focusTag.startsWith('#open/')) openHashTarget(act.focusTag); // that session / run
    else if (act.focusTag.startsWith('tab:')) {
      const key = act.focusTag.slice(4);
      if (tabOf(key)) activateTab(key);
    }
  }
});

// the desktop app: Cmd/Ctrl+W comes from the main process (before-input-event – the window must not close)
window.ccs.onCloseTab?.(() => !modalOpen() && !isPinned(curTab()) && closeTab(curTab().key));
document.addEventListener('keydown', (e) => {
  const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.altKey) {
    const lk = e.key.toLowerCase();
    if (!e.shiftKey && lk === 'k') return e.preventDefault(), modalOpen() ? closeModal() : commandPaletteDlg();
    if (!e.shiftKey && lk === 'p' && !modalOpen()) return e.preventDefault(), quickOpenDlg();
    if (!e.shiftKey && lk === ',') return e.preventDefault(), modalOpen() ? closeModal() : settingsDlg();
    if (e.shiftKey && lk === 't' && !modalOpen()) return e.preventDefault(), reopenClosedTab();
    if (e.shiftKey && (e.key === '[' || e.key === '{') && !modalOpen()) return e.preventDefault(), stepTab(-1);
    if (e.shiftKey && (e.key === ']' || e.key === '}') && !modalOpen()) return e.preventDefault(), stepTab(1);
    if (!e.shiftKey && lk === 'f' && !modalOpen()) {
      if (!$('chat').classList.contains('hidden')) return e.preventDefault(), openFindBar('chat');
      if (!$('term').classList.contains('hidden')) return e.preventDefault(), openFindBar('term');
    }
  }
  // Browser-safe tab cycling (Alt+[ / Alt+]) works everywhere
  if (e.altKey && !e.metaKey && !e.ctrlKey && !modalOpen()) {
    if (e.key === '[') return e.preventDefault(), stepTab(-1);
    if (e.key === ']') return e.preventDefault(), stepTab(1);
  }
  if (tabShortcut(e) && !modalOpen()) {
    e.preventDefault();
    return doTabShortcut(e);
  }
  // phone (017 e2): Esc closes the top layer like ‹ Back – not in the terminal (Esc is a key for the program there)
  if (e.key === 'Escape' && isPhone() && !e.defaultPrevented && !e.target.closest?.('#term')) {
    const top = openLayers().at(-1);
    if (top && top !== 'term') return e.preventDefault(), closeLayer(top);
  }
  if (modalOpen()) {
    if (e.key === 'Escape') return e.preventDefault(), closeModal();
    const typing = e.target.closest?.('input[type=text], textarea, select');
    if (!typing && modalKeys?.(e)) e.preventDefault();
    return;
  }
  const t = e.target;
  if (t.closest?.('#term') || t.closest?.('#chat') || t.closest?.('input, textarea, select, [contenteditable]')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  // 063 E: Space / Enter on a focused button presses that button – not also the shortcut of the selected automation
  if ((k === ' ' || k === 'Enter') && t.closest?.('button, a[href], summary, [role=menuitem]')) return;
  if (k === '?') return e.preventDefault(), shortcutsDlg(); // 063 G: the list of shortcuts, from any window
  let s;
  // another window on screen (run, Inbox): the keys of the Overview's tasks / project do nothing there (021)
  const fvTab = curTab().type === 'file' || curTab().type === 'diff';
  if (fvTab && (k === 'r' || k === 'R')) return e.preventDefault(), showFview(curTab(), { reload: true }); // refresh the preview
  if (curTab().type !== 'overview' && k !== 'Escape' && !'ntaf'.includes(k) && !(state.run && 'osx'.includes(k)) && !(curTab().type === 'task' && 'reiD '.includes(k))) return;
  if (k === 'Escape') {
    if (document.body.classList.contains('drawer')) setDrawer(false);
    else if (document.querySelector('.ctx-menu:not(.leaving)')) closeCtxMenu();
    else if (curTab().type === 'run' || curTab().type === 'task' || curTab().type === 'context' || curTab().type === 'inbox' || curTab().type === 'catchup' || fvTab) closeLayer(curTab().type === 'inbox' || curTab().type === 'catchup' ? curTab().type : 'detail');
    else if (state.task) selectTask(state.task);
  } else if (k === 'n') newMenu();
  else if (k === 't') sessionDlg();
  else if (k === 'e' && (s = needTask())) taskDialog(s.id);
  else if (k === 'd' && (s = needTask())) deleteTaskDlg(s);
  else if (k === 'D' && (s = needTask())) taskDialog(s.id, { clone: true });
  else if (k === 'r' && (s = needTask())) runNow(s);
  else if (k === ' ' && (s = needTask())) toggle(s);
  else if (k === 'i' && (s = needTask())) improveTask(s);
  else if (k === 'o') {
    if (state.run?.live) attachTerm(state.run.live);
    else if (state.run?.canContinue) openTerm('continue', state.run.id);
    else if (state.run?.canTakeOver) takeOver(state.run); // 123
    else if (state.run?.sessionId) openSession(state.run);
    else toast('select a run with a session first', 'info');
  } else if (k === 'h') {
    if (state.task) selectTask(state.task); // the task filter off = all history of the project
  } else if (k === 's') {
    if (state.run?.status === 'running') stopRun(state.run);
    else toast('select a running run first', 'info');
  } else if (k === 'x') {
    // like the TUI: x in the history deletes the entry, x on the dashboard hides the project
    if (state.run) state.run.status === 'running' ? toast('the run is still going – stop it first (s)', 'err') : deleteRunDlg(state.run);
    else if (state.proj) hideProjectDlg(state.proj);
  } else if (k === 'c') {
    if (state.proj && !state.proj.missing) projectDialog({ edit: true, dir: state.proj.dir, command: state.proj.command });
  } else if (k === 'a') addFolder();
  else if (k === 'f') rescan();
  else if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'j' || k === 'k') {
    const list = state.proj?.schedules || [];
    if (!list.length) return;
    const i = list.findIndex((x) => x.id === state.task);
    const next = k === 'ArrowDown' || k === 'j' ? Math.min(list.length - 1, i + 1) : i < 0 ? list.length - 1 : Math.max(0, i - 1);
    state.task = list[next].id;
    refresh();
  } else return;
  e.preventDefault();
});
$('addFolder').addEventListener('click', addFolder);
$('rescan').addEventListener('click', rescan);
$('cmdKBtn')?.addEventListener('click', () => commandPaletteDlg());
$('projToggle')?.addEventListener('click', () => ((projCollapsed = !projCollapsed), renderSidebar()));
$('projFilter')?.addEventListener('input', (e) => ((projFilterText = e.target.value), renderSidebar()));
$('tabListBtn')?.addEventListener('click', windowsDlg);
$('tabs')?.addEventListener('scroll', tabsFade, { passive: true });
window.addEventListener('resize', tabsFade);
$('mobNav')?.addEventListener('click', (e) => {
  const b = e.target.closest('.mob-tab');
  if (!b) return;
  mobTab(b.dataset.mob); // tabs switch screens (each keeps its place), New is an action
});
$('termMore').addEventListener('click', (e) => ctxMenu(e, termMenuItems(), { below: true, back: focusTerm }));
$('menuBtn').addEventListener('click', () => setDrawer(!document.body.classList.contains('drawer')));
$('scrim').addEventListener('click', () => setDrawer(false));
$('winBtn').addEventListener('click', windowsDlg);
$('tabNew').addEventListener('click', () => sessionDlg());

// ---------- the right panel: Files · Changes · Automations (021 e2b) ----------
// Always the project of the active tab (state.dir). A wide screen: a column right of the window, toggled with ▥, its
// width dragged on its left edge (remembered). A phone (≤ 600 px): a full-screen view opened from the top bar – a
// layer under the windows, so Back from a file's preview lands on the tree again. Read-only (src/files.js).
// Everything from the server goes into text nodes (h(), textContent), never innerHTML.
const lsGet = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const lsSet = (k, v) => {
  try {
    localStorage.setItem(k, v);
  } catch {}
};
const RP_TABS = [
  ['files', 'Files'],
  ['changes', 'Changes'],
  ['automations', 'Automations'],
];
const RP_MIN = 220;
const RP_MAX = 720;
const rp = { open: false, phone: false, tab: 'files', dir: null, tree: new Map(), expanded: new Set(), status: null, statusSig: null, timer: 0, sig: null, ver: 0 };
const rpVisible = () => !$('rpanel').classList.contains('hidden');
const rpMaxW = () => Math.max(RP_MIN, Math.min(RP_MAX, window.innerWidth - 420));
function rpSetWidth(w, save = false) {
  const px = Math.round(Math.min(rpMaxW(), Math.max(RP_MIN, Number(w) || 300)));
  $('rpanel').style.setProperty('--rp-w', `${px}px`);
  if (save) lsSet('zb.rpanelW', String(px));
}
function rpInit() {
  rp.open = lsGet('zb.rpanel') === '1' && !state.screenshot;
  const tab = lsGet('zb.rpanelTab');
  if (RP_TABS.some(([k]) => k === tab)) rp.tab = tab;
  rpSetWidth(lsGet('zb.rpanelW') || 300);
  applyRp();
}
function applyRp() {
  const show = isPhone() ? rp.phone : rp.open;
  $('rpanel').classList.toggle('hidden', !show);
  $('rpanel').classList.toggle('rp-phone', isPhone());
  $('rpanelBtn').classList.toggle('on', rp.open);
  $('filesBtn').classList.toggle('on', rp.phone);
  if (show) rpEnsure();
  else clearTimeout(rp.timer);
}
function toggleRp(force) {
  if (isPhone()) rp.phone = force ?? !rp.phone;
  else {
    rp.open = force ?? !rp.open;
    lsSet('zb.rpanel', rp.open ? '1' : '0');
  }
  applyRp();
}
function setRpTab(tab) {
  rp.tab = tab;
  lsSet('zb.rpanelTab', tab);
  rpEnsure();
}
/** The panel shows the selected project: a new one → empty tree; loads what the tab needs, polls, renders. */
const rpExpandedByDir = new Map(); // remember expanded folders per project across project switches
function rpEnsure() {
  if (!rpVisible()) return;
  if (rp.dir !== state.dir) {
    if (rp.dir) rpExpandedByDir.set(rp.dir, new Set(rp.expanded));
    rp.dir = state.dir;
    rp.tree = new Map();
    rp.expanded = rpExpandedByDir.get(state.dir) ? new Set(rpExpandedByDir.get(state.dir)) : new Set();
    rp.status = null;
    rp.statusSig = null;
    rp.ver++;
  }
  if (rp.dir && rp.tab === 'files' && !rp.tree.has('')) rpLoad('');
  if (rp.dir && (rp.tab === 'changes' || !rp.status)) rpStatus(); // the Changes count shows on its tab too
  rpPoll();
  renderRpanel();
}
/** Light polling only while the panel is on screen and page is visible: Changes every 4 s, tree every 10 s. */
function rpPoll() {
  clearTimeout(rp.timer);
  if (!rpVisible() || !rp.dir || rp.tab === 'automations' || document.hidden) return;
  rp.timer = setTimeout(
    async () => {
      if (!rpVisible() || document.hidden) return;
      if (rp.tab === 'changes') await rpStatus();
      else if (rp.tab === 'files') await rpReloadTree();
      rpPoll();
    },
    rp.tab === 'changes' ? 4000 : 10000,
  );
}
async function rpLoad(rel) {
  const dir = rp.dir;
  if (!rp.tree.has(rel)) rp.tree.set(rel, { loading: true });
  let r;
  try {
    r = await window.ccs.listDir(dir, rel);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (dir !== rp.dir) return;
  const next = r?.ok ? { entries: r.entries.map(({ mtime, ...e }) => e), truncated: r.truncated, total: r.total } : { error: r?.error || 'cannot list the folder' };
  if (JSON.stringify(next) === JSON.stringify(rp.tree.get(rel))) return; // nothing changed: no rebuild
  rp.tree.set(rel, next);
  rp.ver++;
  renderRpanel();
}
const rpReloadTree = () => Promise.all([...rp.tree.keys()].filter((rel) => rel === '' || rp.expanded.has(rel)).map(rpLoad));
async function rpStatus() {
  const dir = rp.dir;
  let s;
  try {
    s = await window.ccs.gitStatus(dir);
  } catch (e) {
    s = { git: true, error: e.message, files: [] };
  }
  if (dir !== rp.dir) return;
  const sig = JSON.stringify(s);
  if (sig === rp.statusSig) return;
  rp.statusSig = sig;
  rp.status = s;
  rp.ver++;
  renderRpanel();
}
function rpRefresh() {
  rp.tree = new Map([...rp.tree].filter(([rel]) => rel === '' || rp.expanded.has(rel)));
  rpReloadTree();
  rpStatus();
  refresh();
}
function rpToggleDir(rel) {
  if (rp.expanded.has(rel)) rp.expanded.delete(rel);
  else {
    rp.expanded.add(rel);
    if (!rp.tree.has(rel)) rpLoad(rel);
  }
  rp.ver++;
  renderRpanel();
}
/** Changes → a folder: show it in Files, its parents expanded. */
function rpRevealDir(rel) {
  const parts = rel.replace(/\/$/, '').split('/');
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join('/');
    rp.expanded.add(p);
    if (!rp.tree.has(p)) rpLoad(p);
  }
  setRpTab('files');
}
/** A click in the panel always shows the file / diff as it is now (an open tab is loaded again). */
function openFresh(t) {
  t.key = tabKey(t);
  fv.data.delete(t.key);
  if (tabs.shown === t.key) return showFview(tabOf(t.key) || t, { reload: true });
  return openTab(t);
}
const openFileTab = (dir, rel) => openFresh({ type: 'file', dir, path: rel, title: rel.split('/').pop() });
const openDiffTab = (dir, rel, staged) => openFresh({ type: 'diff', dir, path: rel, staged: !!staged, title: rel.split('/').pop() });
const absPath = (dir, rel) => `${dir.replace(/\/$/, '')}/${rel}`;

// ----- a small menu (right click / ⋯): Reveal in Finder (desktop), Download (web), Copy path -----
let ctxOpener = null; // 063 B: the button / row the menu belongs to – the focus goes back to it
function closeCtxMenu(refocus = false) {
  // 063 D: the menu plays its exit (.leaving: inert, no clicks, no longer "the open menu") and then goes
  for (const m of document.querySelectorAll('.ctx-menu:not(.leaving)')) {
    m.classList.add('leaving');
    m.inert = true;
    afterAnims(m, () => m.remove());
  }
  const o = ctxOpener;
  ctxOpener = null;
  if (!o) return;
  if (o.getAttribute('aria-expanded') === 'true') o.setAttribute('aria-expanded', 'false');
  // 063 E: a refresh may have re-created the button meanwhile (a running automation re-renders the list) – its twin
  const k = o.dataset?.menuKey;
  const to = o.isConnected ? o : k ? document.querySelector(`[data-menu-key="${CSS.escape(k)}"]`) : null;
  if (refocus && to) to.focus({ preventScroll: true });
}
/** Copies any text (the app's clipboard bridge, else the browser's) and says so in a toast. */
async function copyText(text, okMsg = '✓ copied') {
  let ok = false;
  try {
    if (window.ccs.copyText) ok = await window.ccs.copyText(text);
    else {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}
  toast(ok ? (okMsg.startsWith('✓') ? okMsg : `✓ ${okMsg}`) : `✗ could not copy – ${text}`, ok ? 'info' : 'err');
  return ok;
}
async function copyPath(text) {
  let ok = false;
  try {
    if (window.ccs.copyText) ok = await window.ccs.copyText(text);
    else {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}
  toast(ok ? `✓ copied ${tilde(text)}` : `✗ could not copy – ${text}`, ok ? 'info' : 'err');
}
async function fileAction(fn, ...args) {
  let r;
  try {
    r = await fn(...args);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (r?.ok === false) toast(`✗ ${r.error || 'failed'}`, 'err');
}
/** Reveal / Open in Finder – the desktop app, and the web page when its browser runs on the server machine
 * (initial().web.local); never on a phone or another computer. */
function canReveal() {
  return !!window.ccs.revealFile && (!state.web || !!state.web.local);
}
function finderMac() {
  return state.web ? state.web.platform === 'darwin' : IS_MAC;
}
function revealLabel(isDir) {
  if (isDir) return finderMac() ? 'Open in Finder' : 'Open folder';
  return finderMac() ? 'Reveal in Finder' : 'Show in folder';
}
/** the ⋯ menu of a linked file's preview tab (the same actions as its buttons). */
function linkedMenuItems(ls, p) {
  const items = [];
  if (!state.web && window.ccs.linkedReveal) items.push([revealLabel(false), () => fileAction(window.ccs.linkedReveal, ls, p)]);
  if (window.ccs.linkedDownload) items.push(['Download', () => fileAction(window.ccs.linkedDownload, ls, p)]);
  items.push(['Copy path', () => copyPath(p)]);
  return items;
}
function fileMenuItems(dir, rel, isDir) {
  const items = [];
  if (!isDir) items.push(['Open preview', () => openFileTab(dir, rel)]);
  if (canReveal()) items.push([revealLabel(isDir), () => fileAction(window.ccs.revealFile, dir, rel)]);
  if (!isDir && window.ccs.downloadFile) items.push(['Download', () => fileAction(window.ccs.downloadFile, dir, rel)]);
  items.push(['Copy path', () => copyPath(absPath(dir, rel))]);
  items.push(['Copy relative path', () => copyPath(rel)]);
  return items;
}
/** opts.below: under the button, its right edge on the button's (053: a window head's "⋯"); opts.back: called when
 * Esc closes the menu (the focus goes back, e.g. to the terminal). */
function ctxMenu(e, items, opts = {}) {
  e.preventDefault();
  e.stopPropagation();
  closeCtxMenu();
  if (!items.length) return;
  // 063 B: ↑↓ Home End walk the items, Tab / Esc close it, the focus goes back to what opened it
  const a = document.activeElement;
  const opener = (e.currentTarget instanceof Element && e.currentTarget) || (a && a !== document.body ? a : null);
  const keys = (ev) => {
    const list = [...m.querySelectorAll('[role=menuitem]')];
    const i = list.indexOf(document.activeElement);
    const to = { ArrowDown: list[(i + 1) % list.length], ArrowUp: list[(i - 1 + list.length) % list.length], Home: list[0], End: list.at(-1) }[ev.key];
    if (to) return ev.preventDefault(), ev.stopPropagation(), to.focus();
    if (ev.key === 'Escape') return ev.preventDefault(), ev.stopPropagation(), closeCtxMenu(!opts.back), opts.back?.();
    if (ev.key === 'Tab') return ev.preventDefault(), ev.stopPropagation(), closeCtxMenu(true);
    // 063 E: a letter typed in the menu is not a shortcut of the page behind it (d would delete the selected automation)
    if (ev.key.length === 1) ev.stopPropagation();
  };
  const m = h(
    'div',
    { class: 'ctx-menu', role: 'menu', onkeydown: keys },
    items.map(([label, fn]) => h('button', { role: 'menuitem', tabindex: '-1', onclick: (ev) => (ev.stopPropagation(), closeCtxMenu(true), fn()) }, label)),
  );
  ctxOpener = opener;
  if (opener?.getAttribute('aria-haspopup')) opener.setAttribute('aria-expanded', 'true');
  document.body.append(m);
  const r = e.currentTarget?.getBoundingClientRect?.();
  // opts.above: over the button, from its left edge (a row at the bottom of the left column)
  const x = opts.above && r ? r.left : opts.below && r ? r.right - m.offsetWidth : e.clientX || (r ? r.right : 0);
  const y = opts.above && r ? r.top - 4 - m.offsetHeight : opts.below && r ? r.bottom + 4 : e.clientY || (r ? r.bottom : 0);
  const left = Math.max(8, Math.min(x, window.innerWidth - m.offsetWidth - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - m.offsetHeight - 8));
  m.style.left = `${left}px`;
  m.style.top = `${top}px`;
  // 063 D: it grows from the corner at the button / pointer (pushed up or left by the window edge → that side)
  m.style.transformOrigin = `${opts.below || left < x - 1 ? 'right' : 'left'} ${opts.above || top < y - 1 ? 'bottom' : 'top'}`;
  m.querySelector('button')?.focus();
}
document.addEventListener('pointerdown', (e) => !e.target.closest?.('.ctx-menu') && closeCtxMenu(), true);
window.addEventListener('blur', () => closeCtxMenu());

// ----- Files: the tree -----
const GIT_TXT = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', U: 'conflict', '?': 'untracked' };
const gitCls = (m) => (m === '?' ? 'n' : m === 'U' ? 'x' : String(m || '').toLowerCase()); // n = untracked, x = conflict
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
function fileIc(e, isDir, open) {
  if (isDir) return h('span', { class: `fic fic-dir${open ? ' open' : ''}`, 'aria-hidden': 'true' });
  const kind = e.type === 'symlink' ? 'link' : IMG_EXT.test(e.name) ? 'img' : /\.(md|mdx|markdown|txt)$/i.test(e.name) ? 'doc' : /\.pdf$/i.test(e.name) ? 'pdf' : window.zbView.langOf(e.name) ? 'code' : 'plain';
  return h('span', { class: `fic fic-file fic-${kind}`, 'aria-hidden': 'true' });
}
function treeNote(depth, text, cls = '') {
  const el = h('div', { class: `ft-row ft-note ${cls}` }, text);
  el.style.setProperty('--d', depth);
  return el;
}
function treeRows(rel, depth, out) {
  const node = rp.tree.get(rel);
  if (!node || node.loading) return out.push(treeNote(depth, 'loading…', 'dim')), out;
  if (node.error) return out.push(treeNote(depth, mark('error', node.error), 'err-text')), out;
  if (!node.entries.length) out.push(treeNote(depth, 'empty', 'dim'));
  for (const e of node.entries) {
    const isDir = e.type === 'dir' || e.target === 'dir';
    const dead = e.type === 'symlink' && (e.outside || e.broken);
    const open = isDir && rp.expanded.has(e.path);
    const cls = ['ft-row', isDir ? 'ft-dir' : 'ft-file', e.name.startsWith('.') ? 'ft-hidden' : '', dead || e.type === 'other' ? 'ft-dead' : '', e.git ? `g-${gitCls(e.git)}` : ''].filter(Boolean).join(' ');
    const act = () => (dead || e.type === 'other' ? toast(e.outside ? 'the link points outside the project – not followed' : 'nothing to show', 'info') : isDir ? rpToggleDir(e.path) : openFileTab(rp.dir, e.path));
    const row = h(
      'div',
      {
        class: cls,
        role: 'treeitem',
        tabindex: '0',
        'aria-expanded': isDir ? String(open) : null,
        'data-path': e.path,
        title: `${e.path}${e.git ? ` – ${GIT_TXT[e.git] || e.git}${isDir ? ' inside' : ''}` : ''}${e.heavy ? ' – large folder, opens only on a click' : ''}`,
        onclick: act,
        onkeydown: (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') return ev.preventDefault(), act();
          if (ev.key === 'ArrowRight' && isDir && !open) return ev.preventDefault(), rpToggleDir(e.path);
          if (ev.key === 'ArrowLeft' && isDir && open) return ev.preventDefault(), rpToggleDir(e.path);
          if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
            ev.preventDefault();
            const all = [...$('rpBody').querySelectorAll('.ft-row[role="treeitem"]')];
            const idx = all.indexOf(ev.currentTarget);
            const next = all[idx + (ev.key === 'ArrowDown' ? 1 : -1)];
            next?.focus();
          }
        },
        oncontextmenu: (ev) => !dead && ctxMenu(ev, fileMenuItems(rp.dir, e.path, isDir)),
      },
      h('span', { class: `ft-chev${isDir ? (open ? ' open' : '') : ' none'}`, 'aria-hidden': 'true' }),
      fileIc(e, isDir, open),
      h('span', { class: 'ft-name' }, e.name),
      e.heavy ? h('span', { class: 'ft-tag' }, 'large') : null,
      e.type === 'symlink' ? h('span', { class: 'ft-tag' }, e.outside ? 'outside' : e.broken ? 'broken link' : 'link') : null,
      h('span', { class: 'spacer' }),
      e.git ? (isDir ? h('span', { class: 'ft-gdot', title: 'changed inside' }) : h('span', { class: 'ft-git', title: GIT_TXT[e.git] || e.git }, e.git)) : null,
      dead ? null : h('button', { class: 'ft-more', title: 'More', 'aria-label': `More for ${e.name}`, onclick: (ev) => ctxMenu(ev, fileMenuItems(rp.dir, e.path, isDir)), onkeydown: (ev) => ev.stopPropagation() }, I('more')),
    );
    row.style.setProperty('--d', depth);
    out.push(row);
    if (open) treeRows(e.path, depth + 1, out);
  }
  if (node.truncated) out.push(treeNote(depth, `… ${node.total - node.entries.length} more not shown`, 'dim'));
  return out;
}

// ----- Changes: git status -----
async function gitWriteAction(fn, dir, rel, okMsg) {
  if (!fn) return;
  try {
    const r = await fn(dir, rel);
    if (!r?.ok) return toast(`✗ ${r?.error || 'git action failed'}`, 'err');
    if (okMsg) toast(okMsg, 'ok', { ms: 2000 });
    await rpStatus();
    if (curTab().type === 'diff' && curTab().dir === dir && (rel === '.' || curTab().path === rel)) showFview(curTab(), { reload: true });
  } catch (e) {
    toast(`✗ ${e.message}`, 'err');
  }
}
function changeRow(f, group) {
  const name = f.path.replace(/\/$/, '').split('/').pop() + (f.dir ? '/' : '');
  const parent = f.path.replace(/\/$/, '').split('/').slice(0, -1).join('/');
  const mark = group === 'staged' ? (f.x === 'M' || f.x === 'T' ? 'M' : f.x === 'C' ? 'A' : f.x) : group === 'untracked' ? '?' : f.conflict ? 'U' : f.y === 'D' ? 'D' : 'M';
  const act = () => (f.dir ? rpRevealDir(f.path) : openDiffTab(rp.dir, f.path, group === 'staged'));
  const rel = f.path.replace(/\/$/, '');
  const stageBtn = group === 'staged'
    ? window.ccs.gitUnstage && h('button', { type: 'button', class: 'btn ghost tiny ch-act', title: 'Unstage file', 'aria-label': `Unstage ${name}`, onclick: (e) => (e.stopPropagation(), gitWriteAction(window.ccs.gitUnstage, rp.dir, rel, `Unstaged ${name}`)) }, '−')
    : window.ccs.gitStage && h('button', { type: 'button', class: 'btn ghost tiny ch-act', title: 'Stage file', 'aria-label': `Stage ${name}`, onclick: (e) => (e.stopPropagation(), gitWriteAction(window.ccs.gitStage, rp.dir, rel, `Staged ${name}`)) }, '+');
  const revBtn = group === 'changes' && !f.dir && window.ccs.gitRevert
    ? h('button', { type: 'button', class: 'btn ghost tiny ch-act danger', title: 'Discard unstaged changes', 'aria-label': `Revert ${name}`, onclick: (e) => (e.stopPropagation(), confirmDlg(`Discard all unstaged changes in ${f.path}?`, 'Discard changes', () => gitWriteAction(window.ccs.gitRevert, rp.dir, rel, `Reverted ${name}`))) }, '↺')
    : null;
  return h(
    'div',
    {
      class: `ch-row g-${gitCls(mark)}`,
      role: 'button',
      tabindex: '0',
      title: `${f.path}${f.orig ? ` (from ${f.orig})` : ''} – ${GIT_TXT[mark] || mark}${f.dir ? ' folder – show in Files' : ' – open the diff'}`,
      onclick: act,
      onkeydown: (ev) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), act()),
      oncontextmenu: (ev) => f.y !== 'D' && f.x !== 'D' && ctxMenu(ev, fileMenuItems(rp.dir, rel, !!f.dir)),
    },
    h('span', { class: 'ft-git' }, mark),
    h('span', { class: 'ch-name' }, name),
    h('span', { class: 'ch-dir' }, f.orig ? `${f.orig} → ` : '', parent),
    h('span', { class: 'ch-acts' }, revBtn, stageBtn),
  );
}
function changesBody() {
  const s = rp.status;
  if (!s) return skel(4, 'rp-skel');
  if (!s.git) return h('div', { class: 'rp-none' }, h('div', {}, 'Not a git repository.'), h('div', { class: 'dim small' }, s.error || 'Changes show for folders under git.'));
  const files = s.files || [];
  const groups = [
    ['staged', 'Staged', files.filter((f) => f.staged)],
    ['changes', 'Changes', files.filter((f) => f.unstaged || f.conflict)],
    ['untracked', 'Untracked', files.filter((f) => f.untracked)],
  ];
  return [
    h(
      'div',
      { class: 'ch-branch' },
      h('span', { class: 'ch-br-ic', 'aria-hidden': 'true' }, I('branch', 14)),
      h('b', { class: 'ch-br-name' }, s.detached ? `detached ${String(s.oid || '').slice(0, 7)}` : s.branch || '(no branch)'),
      s.upstream ? h('span', { class: 'dim ch-up', title: 'upstream' }, s.upstream) : h('span', { class: 'dim ch-up' }, 'no upstream'),
      h('span', { class: 'spacer' }),
      s.ahead ? h('span', { class: 'ch-ab', title: `${s.ahead} commit(s) not pushed` }, `↑${s.ahead}`) : null,
      s.behind ? h('span', { class: 'ch-ab', title: `${s.behind} commit(s) to pull` }, `↓${s.behind}`) : null,
    ),
    s.error ? h('div', { class: 'hint warn' }, `${s.error}`) : null,
    s.truncated ? h('div', { class: 'hint warn' }, 'too many changes – the list is cut') : null,
    files.length
      ? groups.map(([k, title, list]) =>
          list.length
            ? h(
                'section',
                { class: `ch-group ch-${k}` },
                h(
                  'div',
                  { class: 'ch-gtitle' },
                  title,
                  h('span', { class: 'dim' }, ` ${list.length}`),
                  h('span', { class: 'spacer' }),
                  k === 'staged' && window.ccs.gitUnstage ? h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => gitWriteAction(window.ccs.gitUnstage, rp.dir, '.', 'Unstaged all') }, 'Unstage all') : null,
                  k !== 'staged' && window.ccs.gitStage ? h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => gitWriteAction(window.ccs.gitStage, rp.dir, '.', 'Staged all') }, 'Stage all') : null,
                ),
                list.map((f) => changeRow(f, k)),
              )
            : null,
        )
      : h('div', { class: 'rp-none dim' }, mark('check', 'No changes – the working tree is clean.')),
    h('div', { class: 'dim small rp-foot' }, 'Stage, unstage or revert individual files above; commit and push in a terminal or session.'),
  ];
}

// ----- Automations: the project's automations with their last runs -----
const autosOf = () => (state.proj && state.proj.dir === rp.dir ? state.proj : null);
const autosSig = () => {
  const p = autosOf();
  return p ? JSON.stringify([p.schedules.map((s) => [s.id, s.name, s.enabled, s.nextLabel, s.scheduleLabel, s.error, s.runCount, s.state?.status, s.state?.line, (s.state?.history || []).map((e) => e.state)]), p.runs.filter((r) => r.kind === 'run').map((r) => [r.id, r.status, r.outcome])]) : '';
};
function autosBody() {
  const p = autosOf();
  if (!p) return skel(4, 'rp-skel');
  if (!p.schedules.length) return h('div', { class: 'rp-none' }, h('div', { class: 'dim' }, 'No automations in this project yet.'), h('button', { class: 'btn ghost small', onclick: () => newMenu() }, '+ New automation'));
  return p.schedules.map((s) => {
    const runs = p.runs.filter((r) => r.kind === 'run' && r.scheduleId === s.id);
    const live = runs.some((r) => r.status === 'running');
    return h(
      'div',
      { class: `rp-auto${s.enabled ? '' : ' off'}${live ? ' glow-working' : ''}`, 'data-task': s.id },
      h(
        'div',
        { class: 'rp-auto-head' },
        h('span', { class: `rp-auto-dot${s.enabled ? ' on' : ''}`, title: s.enabled ? 'enabled' : 'disabled' }),
        h('button', { class: 'rp-auto-name', title: 'Open the automation – its runs', onclick: () => openTaskView(s.id) }, s.name),
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn tiny run-now', disabled: !!s.error, title: 'Run now', 'data-act': runKey(p.dir, s.id), onclick: () => runNow(s) }, I('play', 12), 'Run now'),
      ),
      h('div', { class: 'dim small rp-auto-meta' }, s.error ? mark('error', 'invalid') : `${s.scheduleLabel} · next ${s.nextLabel}`),
      miniHistory(runs, s),
    );
  });
}

function renderRpanel() {
  if (!rpVisible()) return;
  if (rp.dir !== state.dir) return rpEnsure();
  const sig = JSON.stringify([rp.dir, rp.tab, rp.ver, rp.tab === 'automations' ? autosSig() : '', isPhone(), state.proj?.name]);
  if (sig === rp.sig) return;
  rp.sig = sig;
  const proj = state.snap?.projects.find((p) => p.dir === rp.dir);
  const nChanges = rp.status?.git ? (rp.status.files || []).length : 0;
  fill(
    $('rpHead'),
    backBtn('rpanel', ''),
    h(
      'div',
      { class: 'seg rp-tabs', role: 'tablist' },
      RP_TABS.map(([k, label]) => h('button', { class: rp.tab === k ? 'on' : '', role: 'tab', 'aria-selected': rp.tab === k ? 'true' : 'false', 'data-rptab': k, onclick: () => setRpTab(k) }, label, k === 'changes' && nChanges ? h('span', { class: 'rp-count' }, String(nChanges)) : null)),
    ),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn ghost tiny rp-refresh', title: 'Refresh', 'aria-label': 'Refresh', onclick: rpRefresh }, I('refresh')),
    h('button', { class: 'x rp-x', title: 'Hide the panel', onclick: () => toggleRp(false) }, I('close')),
  );
  fill($('rpSub'), h('span', { class: 'rp-proj' }, proj ? proj.name : 'No project'), proj ? h('span', { class: 'dim rp-path', title: proj.dir }, tilde(proj.dir)) : null);
  const keep = $('rpBody').scrollTop;
  const focused = document.activeElement?.closest?.('#rpBody [data-path]')?.dataset.path;
  if (!rp.dir) fill($('rpBody'), h('div', { class: 'rp-none dim' }, 'Select a project.'));
  else if (rp.tab === 'files') fill($('rpBody'), h('div', { class: 'ftree', role: 'tree', 'aria-label': 'Files' }, treeRows('', 0, [])));
  else if (rp.tab === 'changes') fill($('rpBody'), changesBody());
  else fill($('rpBody'), autosBody());
  $('rpBody').scrollTop = keep;
  if (focused) $('rpBody').querySelector(`[data-path="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  if (rp.tab === 'automations') syncGlow($('rpBody'));
}

// the left column's width – drag its right edge like the right panel's (remembered; off on a phone, a drawer there)
const SIDE_W = 280;
const sideMaxW = () => Math.max(220, Math.min(420, window.innerWidth - 640));
function sideSetWidth(w, save = false) {
  const px = Math.round(Math.min(sideMaxW(), Math.max(220, Number(w) || SIDE_W)));
  document.documentElement.style.setProperty('--side-w', `${px}px`);
  // 063 B: a separator the keyboard moves (←→) – its width for screen readers
  const g = $('sideResize');
  if (g) g.setAttribute('aria-valuenow', String(px)), g.setAttribute('aria-valuemin', '220'), g.setAttribute('aria-valuemax', String(sideMaxW())), g.setAttribute('aria-valuetext', `${px} pixels`);
  if (save) lsSet('zb.sideW', String(px));
}
/** A column / panel edge dragged with the pointer. The drag always ends – released anywhere (window), capture lost
 * (the terminal, a rebuilt DOM, Electron), the window blurred, or a move with no button held – so the body's
 * col-resize class never sticks. While it lasts the terminal does not fit (no PTY resize per mouse move: the
 * program's screen would redraw dozens of times); one fit when it ends. `move(dx)` gets the distance from the start. */
let layoutDragging = false;
function dragGrip(grip, cls, { begin, move, done }) {
  let drag = null;
  const end = () => {
    if (!drag) return;
    const { id } = drag;
    drag = null;
    layoutDragging = false;
    document.body.classList.remove(cls);
    try {
      if (grip.hasPointerCapture?.(id)) grip.releasePointerCapture(id);
    } catch {}
    window.removeEventListener('pointerup', end, true);
    window.removeEventListener('pointercancel', end, true);
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('blur', end);
    done();
    requestAnimationFrame(() => termFitSoon(term)); // the one PTY resize, after the layout settled
  };
  const onMove = (e) => {
    if (!drag) return;
    if (e.buttons === 0) return end(); // released where no pointerup reached us
    move(e.clientX - drag.x);
  };
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || isPhone()) return;
    e.preventDefault();
    if (drag) end();
    drag = { x: e.clientX, id: e.pointerId };
    begin();
    layoutDragging = true;
    try {
      grip.setPointerCapture(e.pointerId);
    } catch {}
    document.body.classList.add(cls);
    // window listeners (capture phase): with or without the grip's capture, the moves and the release reach us
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('blur', end);
  });
  grip.addEventListener('lostpointercapture', end);
}
(() => {
  const grip = $('sideResize');
  if (!grip) return;
  sideSetWidth(lsGet('zb.sideW') || SIDE_W);
  window.addEventListener('resize', () => sideSetWidth(lsGet('zb.sideW') || SIDE_W));
  let w0 = 0;
  dragGrip(grip, 'side-dragging', {
    begin: () => (w0 = $('sidebar').getBoundingClientRect().width),
    move: (dx) => sideSetWidth(w0 + dx),
    done: () => sideSetWidth($('sidebar').getBoundingClientRect().width, true),
  });
  grip.addEventListener('dblclick', () => sideSetWidth(SIDE_W, true));
  grip.addEventListener('keydown', (e) => {
    const d = e.key === 'ArrowLeft' ? -24 : e.key === 'ArrowRight' ? 24 : 0;
    if (d) e.preventDefault(), sideSetWidth($('sidebar').getBoundingClientRect().width + d, true);
  });
})();

// width: drag the left edge (pointer capture); remembered per browser
(() => {
  const grip = $('rpResize');
  let w0 = 0;
  dragGrip(grip, 'rp-dragging', {
    begin: () => (w0 = $('rpanel').getBoundingClientRect().width),
    move: (dx) => rpSetWidth(w0 - dx),
    done: () => rpSetWidth($('rpanel').getBoundingClientRect().width, true),
  });
  grip.addEventListener('dblclick', () => rpSetWidth(300, true));
  grip.addEventListener('keydown', (e) => {
    const d = e.key === 'ArrowLeft' ? 24 : e.key === 'ArrowRight' ? -24 : 0;
    if (d) e.preventDefault(), rpSetWidth($('rpanel').getBoundingClientRect().width + d, true);
  });
})();
$('rpanelBtn').addEventListener('click', () => toggleRp());
$('filesBtn').addEventListener('click', () => toggleRp(true));
window.matchMedia('(max-width: 600px)').addEventListener('change', () => applyRp());
window.addEventListener('resize', () => !isPhone() && rpSetWidth($('rpanel').style.getPropertyValue('--rp-w').replace('px', '')));

// ---------- a file's preview / a diff in a tab (021 e2b) ----------
// Text and code with line numbers (+ colours from viewer.js), markdown rendered like the chat (Source to see the
// text), images inline (web: GET /files/raw, desktop: ccs:fileData), PDF in its own tab / the default app, anything
// binary → Download / Reveal. R (or ↻) loads it again.
const fv = { data: new Map(), source: new Set() };
async function showFview(t, { reload = false } = {}) {
  $('fview').classList.remove('hidden');
  const cached = fv.data.get(t.key);
  // Auto-refresh stale file/diff tabs (>3s old) when returning so agent edits appear immediately!
  const stale = cached && Date.now() - (cached.at || 0) > 3000;
  if (!reload && cached && !stale) return renderFview(t);
  if (!cached) fv.data.set(t.key, null);
  renderFview(t, { loading: true });
  let r;
  try {
    if (t.linked) {
      // a file an agent linked in Messages (src/linked-files.js) – the shape of readFile; image / SVG bytes:
      // GET /files/linked (web) or a data: URL (desktop)
      r = await window.ccs.linkedFile(t.linked, t.path);
      if (r?.ok && (r.kind === 'image' || r.kind === 'svg')) {
        if (window.ccs.linkedUrl) r.src = `${window.ccs.linkedUrl(t.linked, t.path)}&v=${Date.now()}`;
        else {
          const d = await window.ccs.linkedData(t.linked, t.path);
          if (d?.ok) r.src = d.url;
          else r.imgError = d?.error || 'no preview';
        }
      }
    } else if (t.out) {
      // a run's output (022 e3): GET /output/… · ccs:outputPreview → the shape of readFile
      const p = await window.ccs.outputPreview(t.out.runId, t.out.name);
      r = !p?.ok ? p : { ok: true, kind: p.kind === 'text' ? (/\.(md|mdx|markdown)$/i.test(t.path) ? 'markdown' : 'text') : p.kind === 'file' ? 'binary' : p.kind, content: p.text, src: p.src, size: p.size, imgError: p.kind === 'image' && !p.src ? 'too large for a preview' : null };
    } else r = t.type === 'diff' ? await window.ccs.gitDiff(t.dir, t.path, { staged: !!t.staged, context: 25 /* folded in the view */ }) : await window.ccs.readFile(t.dir, t.path);
    if (r?.ok && t.type === 'file' && r.kind === 'image' && !t.out && !t.linked) {
      if (window.ccs.fileUrl) r.src = `${window.ccs.fileUrl(t.dir, t.path)}&v=${Date.now()}`;
      else {
        const d = await window.ccs.fileData(t.dir, t.path);
        if (d?.ok) r.src = d.url;
        else r.imgError = d?.error || 'no preview';
      }
    }
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  fv.data.set(t.key, { ...(r || { ok: false, error: 'no answer' }), at: Date.now() });
  if (tabs.shown === t.key) renderFview(t);
}
function fvActions(t, d) {
  if (t.linked) {
    const L = t.linked;
    const p = t.path;
    return h(
      'div',
      { class: 'fv-acts' },
      d?.kind === 'pdf' && window.ccs.linkedUrl ? h('button', { class: 'btn primary small', onclick: () => window.open(window.ccs.linkedUrl(L, p), '_blank', 'noopener') }, 'Open PDF in a new tab') : null,
      window.ccs.linkedDownload ? h('button', { class: 'btn ghost small', onclick: () => fileAction(window.ccs.linkedDownload, L, p) }, I('download'), 'Download') : null,
      h('button', { class: 'btn ghost small', onclick: (e) => copyStr(p, e.currentTarget) }, I('copy', 13), 'Copy path'),
      !state.web && window.ccs.linkedReveal ? h('button', { class: 'btn ghost small', onclick: () => fileAction(window.ccs.linkedReveal, L, p) }, revealLabel(false)) : null,
    );
  }
  if (t.out) {
    const { runId, name } = t.out;
    const act = (how) => () => fileAction(window.ccs.outputOpen, runId, name, how);
    return h(
      'div',
      { class: 'fv-acts' },
      d?.kind === 'pdf' ? h('button', { class: 'btn primary small', onclick: act('open') }, state.web ? 'Open PDF in a new tab' : 'Open PDF') : null,
      h('button', { class: 'btn ghost small', onclick: act('save') }, I('download'), 'Download'),
      canReveal() ? h('button', { class: 'btn ghost small', onclick: act('reveal') }, revealLabel(false)) : null,
    );
  }
  const dl = window.ccs.downloadFile;
  return h(
    'div',
    { class: 'fv-acts' },
    t.type === 'file' && d?.kind === 'pdf' ? h('button', { class: 'btn primary small', onclick: () => fileAction(window.ccs.openFile, t.dir, t.path) }, state.web ? 'Open PDF in a new tab' : 'Open PDF') : null,
    dl && t.type === 'file' ? h('button', { class: 'btn ghost small', onclick: () => fileAction(dl, t.dir, t.path) }, I('download'), 'Download') : null,
    canReveal() ? h('button', { class: 'btn ghost small', onclick: () => fileAction(window.ccs.revealFile, t.dir, t.path) }, revealLabel(false)) : null,
  );
}
function codeView(text, lang) {
  const lines = window.zbView.highlight(text, lang);
  if (lines.length > 1 && !lines[lines.length - 1].length) lines.pop(); // the file's last newline: no empty line
  const gut = h('pre', { class: 'cv-gut', 'aria-hidden': 'true' }, lines.map((_, i) => i + 1).join('\n'));
  const src = h('pre', { class: 'cv-src' }, h('code', {}, tokSpans(text, lang, lines)));
  return h('div', { class: `codeview${ux.getPref?.('codeWrap') ? ' wrap' : ''}` }, gut, src);
}
function fileBody(t, d) {
  const name = t.path.split('/').pop();
  const cut = d.truncated ? h('div', { class: 'hint warn fv-cut' }, `Only the first ${fmtSize(new TextEncoder().encode(d.content || '').length)} of ${fmtSize(d.size)} shown.`, fvActions(t, { kind: 'cut' })) : null;
  if (d.kind === 'text') return [cut, codeView(d.content || '', window.zbView.langOf(name))];
  if (d.kind === 'markdown') return [cut, fv.source.has(t.key) ? codeView(d.content || '', 'md') : h('div', { class: 'fv-md' }, md(d.content || '', t.dir))];
  // HTML an agent linked – a static render in a sandboxed frame (no scripts, an opaque origin), or its source
  if (d.kind === 'html') return [cut, fv.source.has(t.key) ? codeView(d.content || '', 'html') : h('iframe', { class: 'fv-html', sandbox: '', referrerpolicy: 'no-referrer', title: name, srcdoc: d.content || '' })];
  if (d.kind === 'image' || d.kind === 'svg') {
    if (!d.src) return h('div', { class: 'fv-card' }, h('div', {}, `No preview: ${d.imgError || 'image'}`), fvActions(t, d));
    const imgWrap = h('div', { class: 'fv-img checker' }, h('img', { src: d.src, alt: name, onclick: () => imgWrap.classList.toggle('actual') }));
    return h('div', { class: 'fv-img-shell' }, h('div', { class: 'fv-img-bar dim small' }, 'Click image to toggle Fit / 100%'), imgWrap);
  }
  if (d.kind === 'pdf') {
    const src = t.linked ? window.ccs.linkedUrl?.(t.linked, t.path) || null : !t.out && window.ccs.fileUrl ? window.ccs.fileUrl(t.dir, t.path) : null;
    if (src) return h('div', { class: 'fv-pdf' }, h('div', { class: 'fv-pdf-bar' }, fvActions(t, d)), h('iframe', { src, title: name, class: 'fv-pdf-frame' }));
    return h('div', { class: 'fv-card' }, h('div', { class: 'fv-card-t' }, 'PDF document'), h('div', { class: 'dim small' }, state.web ? 'It opens in a new browser tab (the browser’s own PDF viewer).' : 'It opens in your default PDF app.'), fvActions(t, d));
  }
  return h('div', { class: 'fv-card' }, h('div', { class: 'fv-card-t' }, 'Binary file – no preview'), h('div', { class: 'dim small' }, `${fmtSize(d.size)}`), fvActions(t, d));
}
function diffTextNode(text, lang, segs = null) {
  if (segs) {
    return segs.map(([changed, chunk]) => (changed ? h('mark', { class: 'df-word' }, chunk) : chunk));
  }
  if (lang) return tokSpans(text, lang);
  return text;
}
function diffRow(l, lang = null, segs = null) {
  return h('div', { class: `df-row df-${l.t}` }, h('span', { class: 'df-n' }, l.old ?? ''), h('span', { class: 'df-n' }, l.new ?? ''), h('span', { class: 'df-s' }, l.t === 'add' ? '+' : l.t === 'del' ? '−' : ''), h('span', { class: 'df-t' }, diffTextNode(l.text, lang, segs)));
}
function pairDiffLines(lines, lang) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].t === 'del') {
      const dels = [];
      const adds = [];
      while (i < lines.length && lines[i].t === 'del') dels.push(lines[i++]);
      while (i < lines.length && lines[i].t === 'add') adds.push(lines[i++]);
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) {
        const a = dels[k] || null;
        const b = adds[k] || null;
        const wd = a && b ? window.zbView.wordDiff(a.text, b.text) : null;
        out.push({ a, b, wd });
      }
    } else if (lines[i].t === 'add') {
      out.push({ a: null, b: lines[i++], wd: null });
    } else {
      const l = lines[i++];
      out.push({ a: l, b: l, ctx: true });
    }
  }
  return out;
}
function diffBody(t, d) {
  if (d.binary) return h('div', { class: 'fv-card' }, h('div', { class: 'fv-card-t' }, 'Binary file changed'), h('div', { class: 'dim small' }, 'No text diff for binary files.'));
  const p = window.zbView.parseDiff(d.diff);
  if (!p.hunks.length) return h('div', { class: 'fv-card' }, h('div', {}, t.staged ? 'Nothing staged in this file any more.' : 'No unstaged changes in this file any more (committed, reverted or staged).'), h('div', { class: 'dim small' }, 'Refresh Changes in the side panel.'));
  const lang = window.zbView.langOf(t.path);
  const sbs = !!ux.getPref?.('diffSideBySide') && !isPhone();
  let add = 0;
  let del = 0;
  const rows = [];
  const hunkNodes = [];
  for (const hk of p.hunks) {
    const hkNode = h('div', { class: 'df-hunk' }, hk.header);
    hunkNodes.push(hkNode);
    rows.push(hkNode);
    for (const l of hk.lines) (l.t === 'add' ? add++ : l.t === 'del' ? del++ : 0);
    for (const seg of window.zbView.foldLines(hk.lines, 3)) {
      if (seg.lines) {
        if (sbs) {
          for (const pr of pairDiffLines(seg.lines, lang)) {
            rows.push(
              h(
                'div',
                { class: 'df-sbs-row' },
                h('div', { class: `df-cell df-${pr.a ? pr.a.t : 'empty'}` }, h('span', { class: 'df-n' }, pr.a?.old ?? ''), h('span', { class: 'df-t' }, pr.a ? diffTextNode(pr.a.text, lang, pr.wd?.a) : '')),
                h('div', { class: `df-cell df-${pr.b ? pr.b.t : 'empty'}` }, h('span', { class: 'df-n' }, pr.b?.new ?? ''), h('span', { class: 'df-t' }, pr.b ? diffTextNode(pr.b.text, lang, pr.wd?.b) : '')),
              ),
            );
          }
        } else {
          for (const pr of pairDiffLines(seg.lines, lang)) {
            if (pr.ctx) rows.push(diffRow(pr.a, lang));
            else {
              if (pr.a) rows.push(diffRow(pr.a, lang, pr.wd?.a));
              if (pr.b) rows.push(diffRow(pr.b, lang, pr.wd?.b));
            }
          }
        }
      } else {
        const btn = h('button', { class: 'df-fold', onclick: () => btn.replaceWith(...seg.fold.map((l) => (sbs ? h('div', { class: 'df-sbs-row' }, h('div', { class: 'df-cell df-ctx' }, h('span', { class: 'df-n' }, l.old ?? ''), h('span', { class: 'df-t' }, diffTextNode(l.text, lang))), h('div', { class: 'df-cell df-ctx' }, h('span', { class: 'df-n' }, l.new ?? ''), h('span', { class: 'df-t' }, diffTextNode(l.text, lang)))) : diffRow(l, lang)))) }, `${seg.fold.length} unchanged line${seg.fold.length === 1 ? '' : 's'}`);
        rows.push(btn);
      }
    }
  }
  let hunkIdx = -1;
  const navHunk = (delta) => {
    if (!hunkNodes.length) return;
    hunkIdx = (hunkIdx + delta + hunkNodes.length) % hunkNodes.length;
    hunkNodes[hunkIdx].scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  return [
    h(
      'div',
      { class: 'df-sum' },
      d.untracked ? h('span', { class: 'pill small' }, 'new file') : null,
      h('span', { class: 'df-plus' }, `+${add}`),
      h('span', { class: 'df-minus' }, `−${del}`),
      t.staged ? h('span', { class: 'dim' }, 'staged') : h('span', { class: 'dim' }, d.untracked ? 'untracked' : 'unstaged'),
      h('span', { class: 'spacer' }),
      hunkNodes.length > 1 ? [h('button', { type: 'button', class: 'btn ghost tiny', title: 'Previous hunk', onclick: () => navHunk(-1) }, I('arrow-up', 12)), h('button', { type: 'button', class: 'btn ghost tiny', title: 'Next hunk', onclick: () => navHunk(1) }, I('arrow-down', 12))] : null,
      !isPhone()
        ? h(
            'div',
            { class: 'seg fv-mode' },
            h('button', { type: 'button', class: sbs ? '' : 'on', onclick: () => ((ux.setPref?.('diffSideBySide', false), renderFview(t))) }, 'Unified'),
            h('button', { type: 'button', class: sbs ? 'on' : '', onclick: () => ((ux.setPref?.('diffSideBySide', true), renderFview(t))) }, 'Split'),
          )
        : null,
    ),
    d.truncated ? h('div', { class: 'hint warn' }, 'The diff is too long – only its beginning is shown.') : null,
    h('div', { class: `diffview${sbs ? ' sbs' : ''}` }, rows),
  ];
}
function renderFview(t, { loading = false } = {}) {
  const d = fv.data.get(t.key);
  const isMd = t.type === 'file' && d?.ok && (d.kind === 'markdown' || d.kind === 'html'); // Preview / Source
  const isText = t.type === 'file' && d?.ok && (d.kind === 'text' || d.kind === 'markdown');
  const hasGitChange = t.type === 'file' && !t.out && !t.linked && (rp.status?.files || []).some((f) => f.path === t.path);
  const head = h(
    'div',
    { class: 'd-head fv-head' },
    backBtn('fview', ''), // only ‹ on a phone – the file name needs the room (Preview / Source and icons beside it)
    h('div', { class: 'd-title fv-title' }, h('span', { class: 'fv-name' }, t.path.split('/').pop()), t.type === 'diff' ? h('span', { class: 'pill small muted' }, t.staged ? 'staged' : 'diff') : null, t.out ? h('div', { class: 'fv-path dim small' }, `output "${t.out.name}" of a run`) : h('div', { class: 'fv-path dim small mono', title: t.linked ? t.path : absPath(t.dir, t.path) }, t.linked ? t.path.replace(/^(.{12}).{8,}(.{40})$/, '$1…$2') : t.path)),
    isMd
      ? h(
          'div',
          { class: 'seg fv-mode' },
          h('button', { class: fv.source.has(t.key) ? '' : 'on', onclick: () => (fv.source.delete(t.key), renderFview(t)) }, 'Preview'),
          h('button', { class: fv.source.has(t.key) ? 'on' : '', onclick: () => (fv.source.add(t.key), renderFview(t)) }, 'Source'),
        )
      : null,
    isText ? h('button', { type: 'button', class: `btn ghost tiny${ux.getPref?.('codeWrap') ? ' on' : ''}`, title: 'Toggle line wrap', onclick: () => ((ux.setPref?.('codeWrap', !ux.getPref?.('codeWrap')), renderFview(t))) }, 'Wrap') : null,
    isText ? h('button', { type: 'button', class: 'btn ghost tiny', title: 'Copy file contents', onclick: (e) => copyStr(d.content || '', e.currentTarget) }, I('copy', 13), 'Copy') : null,
    hasGitChange ? h('button', { type: 'button', class: 'btn ghost tiny', title: 'View git diff', onclick: () => openDiffTab(t.dir, t.path, false) }, 'Diff') : null,
    t.type === 'file' ? null : h('button', { class: 'btn ghost tiny', title: 'Open the file', onclick: () => openFileTab(t.dir, t.path) }, 'File'),
    h('button', { class: `btn ghost tiny fv-reload${loading ? ' busy' : ''}`, title: 'Refresh (r)', 'aria-label': 'Refresh', onclick: () => showFview(t, { reload: true }) }, I('refresh')),
    t.linked ? h('button', { class: 'btn ghost tiny', title: 'More', 'aria-label': 'More', onclick: (e) => ctxMenu(e, linkedMenuItems(t.linked, t.path)) }, I('more')) : t.out ? (d?.ok && d.kind !== 'pdf' && d.kind !== 'binary' ? fvActions(t, d) : null) : h('button', { class: 'btn ghost tiny', title: 'More', 'aria-label': 'More', onclick: (e) => ctxMenu(e, fileMenuItems(t.dir, t.path, false).filter(([l]) => l !== 'Open preview')) }, I('more')),
  );
  const meta = d?.ok && t.type === 'file' ? h('div', { class: 'fv-meta dim small' }, [fmtSize(d.size), d.mtime ? `modified ${new Date(d.mtime).toLocaleString()}` : '', d.kind === 'text' ? window.zbView.langOf(t.path) || 'text' : d.kind].filter(Boolean).join(' · ')) : null;
  const body = !d ? skel(6, 'fv-skel') : !d.ok ? h('div', { class: 'fv-card err-card' }, mark('error', d.error || 'cannot open')) : t.type === 'diff' ? diffBody(t, d) : fileBody(t, d);
  const keep = d && fv.shownKey === t.key ? $('fview').scrollTop : 0;
  fill($('fview'), head, meta, h('div', { class: 'fv-body' }, body));
  fv.shownKey = t.key;
  $('fview').scrollTop = keep;
}

// ---------- phone: swipe gestures and the back button (017) ----------
// Layers over the project page, bottom → top. Only on a phone-sized screen (≤ 600 px: the drawer and the
// full-screen panels exist only there); the desktop app and wide windows see none of this.
// a window (run, terminal, chat, Inbox) is a layer over the Overview – Back shows the Overview again, the window
// stays open (the windows list ⧉ in the top bar, Active in the drawer).
const G = window.ccsGestures;
function openLayers() {
  if (!isPhone()) return [];
  const L = [];
  // the Files · Changes view (021 e2b) sits under every window: Back from a file's preview lands on the tree
  // All projects (026): a layer over the project's Overview like the other windows – Back shows the Overview;
  // under the Files view (z-index), so Back from Files lands on it
  // All projects, the Inbox and Active (Catch up) are tab screens of the tab bar, not layers – no Back, no entry
  if (rp.phone && rpVisible()) L.push('rpanel');
  if ((state.runId && curTab().type === 'run') || ((curTab().type === 'task' || curTab().type === 'context') && !$('detail').classList.contains('hidden'))) L.push('detail');
  if (!$('fview').classList.contains('hidden')) L.push('fview');
  if (!$('term').classList.contains('hidden')) L.push('term');
  if (!$('chat').classList.contains('hidden')) L.push('chat');
  if (subV.open) L.push('sub'); // a subagent's view over Messages
  if (upd.open && $('update').querySelector('.upd-pop')) L.push('upd');
  if (modalOpen()) L.push('modal');
  // the drawer is drawn above everything, dialogs too (a swipe from the edge opens it over a dialog) – so it is
  // the top layer whenever it is open: the system's back and a swipe to the left close it first
  if (document.body.classList.contains('drawer')) L.push('drawer');
  return L;
}
/** Close one layer the way its × does. false = not closed now. */
function closeLayer(name) {
  if (name === 'modal') closeModal();
  else if (name === 'drawer') setDrawer(false);
  else if (name === 'upd') {
    upd.open = false;
    renderUpdate();
  } else if (name === 'detail' && curTab().type === 'run' && curTab().from && tabOf(curTab().from)) activateTab(curTab().from); // 069 J: a run opened from its automation's window – back there
  else if (name === 'chat' || name === 'detail' || name === 'term' || name === 'fview') mobBack(); // back to the screen it came from; nothing ends
  else if (name === 'inbox' || name === 'catchup' || name === 'allp') activateTab('overview');
  else if (name === 'rpanel') toggleRp(false);
  else if (name === 'sub') subBack();
  return true;
}

// History: one entry per open layer (history.state.ccsNav = depth), so Android's back button / the browser's back
// gesture closes the top layer. All the ways a layer opens or closes end in syncNav(): too few entries → push,
// too many (closed with × / Esc / ‹ Back) → go back once, and that popstate is ours (ignored).
// ready: only after the start (a chat restored after a reload is already open – no back-then-push of its entry)
const nav = { ignore: false, queued: false, timer: 0, ready: false };
// not in an iPhone home-screen app (navigator.standalone): there is no back button there, only the system's
// swipe from the left edge – and with an entry per layer that swipe went back (closed the window) instead of the
// drawer opening. No entries = nothing for it to go back to; Back is the ‹ in the header.
const iosStandalone = () => navigator.standalone === true;
const navOn = () => nav.ready && !!state.web && !iosStandalone();
const navDepth = () => (Number.isInteger(history.state?.ccsNav) ? history.state.ccsNav : 0);
function syncNav() {
  nav.queued = false;
  if (nav.ignore || !navOn()) return;
  const want = openLayers().length;
  let have = navDepth();
  if (want > have) {
    while (have < want) history.pushState({ ccsNav: ++have }, '');
  } else if (want < have) {
    nav.ignore = true;
    clearTimeout(nav.timer);
    nav.timer = setTimeout(() => ((nav.ignore = false), scheduleNav()), 1500); // should the popstate never come
    history.go(want - have);
  }
}
function scheduleNav() {
  if (nav.queued) return;
  nav.queued = true;
  setTimeout(syncNav, 0);
}
window.addEventListener('popstate', () => {
  if (nav.ignore) {
    nav.ignore = false;
    clearTimeout(nav.timer);
    return scheduleNav();
  }
  if (!navOn()) return;
  // the user went back (or forward): close the top layers down to the entry's depth
  let extra = openLayers().length - navDepth();
  while (extra-- > 0) {
    const top = openLayers().at(-1);
    if (!top || !closeLayer(top)) break;
  }
  scheduleNav();
});
new MutationObserver(scheduleNav).observe(document.body, { attributes: true, attributeFilter: ['class'] });
for (const id of ['chat', 'term', 'modal', 'detail', 'inbox', 'catchup', 'fview', 'rpanel', 'allp']) new MutationObserver(scheduleNav).observe($(id), { attributes: true, attributeFilter: ['class'] });
new MutationObserver(scheduleNav).observe($('update'), { childList: true }); // the update popover is rebuilt, not toggled

// ‹ Back (017 e2): top left of every panel and dialog on a phone (CSS shows it only ≤ 600 px, where it replaces
// the × that does the same) – closeLayer, so a terminal is only hidden (074: Back only here, no back swipe)
function backBtn(layer, label = 'Back') {
  return h(
    'button',
    { type: 'button', class: `back-btn${label ? '' : ' icon-only'}`, title: 'Back', 'aria-label': 'Back', onclick: (e) => (e.stopPropagation(), closeLayer(layer)) },
    h('span', { class: 'chev', 'aria-hidden': 'true' }),
    label ? h('span', { class: 'back-lbl' }, label) : null,
  );
}
$('termBack').addEventListener('click', () => closeLayer('term'));
// typing in the card's own field changes which question the message field would answer (its placeholder)
$('termMsgs').addEventListener('input', (e) => e.target.matches?.('.hq-text') && termInputHint());
$('chatBack').addEventListener('click', () => closeLayer('chat'));

// Swipes (061, 074): to the right from the left edge opens the drawer – in every view, over every window and dialog;
// on the project page and on the windows without sideways drags of their own (G.LAYERS 'anywhere') from anywhere too;
// to the left closes it. There is no back swipe: Back is the ‹ in the window's header (and the system's back, where
// there is one). The drawer follows the finger 1:1 – from the first pixel when the touch starts at the edge – with
// the transform set once per frame (rAF), no transition and no layout while the finger is down; letting go settles it
// open or closed by the distance and the speed, in the motion tokens (063 D: --dur-fast…--dur-slow, --ease-move).
// (reduceMotion / motionMs: with the toasts at the top)
let safeProbe = null;
function safeLeft() {
  safeProbe ||= document.body.appendChild(h('div', { class: 'safe-probe', 'aria-hidden': 'true' }));
  return parseFloat(getComputedStyle(safeProbe).paddingLeft) || 0;
}
/** A touch that must stay with the element: a field, a switch, something that scrolls sideways. */
function keepsTouch(target) {
  if (target.closest?.('input, textarea, select, .switch, [contenteditable]')) return true;
  for (let el = target; el && el !== document.body && el.nodeType === 1; el = el.parentElement) {
    const ox = getComputedStyle(el).overflowX;
    if ((ox === 'auto' || ox === 'scroll') && el.scrollWidth > el.clientWidth + 1) return true;
  }
  return false;
}
const sw = { kind: null, busy: false, raf: 0, settleT: 0 };
/** A swipe is being tracked or is animating – refresh() holds its re-render until it is over. */
function gestureHeld() {
  // capped: a touchend that never came must not stop the page from updating
  return (!!sw.kind || sw.busy) && performance.now() - (sw.at || 0) < 4000;
}
// iOS keeps sending a touch to the node it started on, even when that node has left the page – then nothing reaches
// the document listeners. Listening on the node itself as well keeps the swipe alive (used only once detached).
const onDetachedMove = (e) => !e.currentTarget.isConnected && swipeMoveEv(e);
const onDetachedEnd = (e) => !e.currentTarget.isConnected && swipeEnd(e);
function swipeReset() {
  sw.kind = null;
  sw.active = false;
  if (sw.raf) cancelAnimationFrame(sw.raf);
  sw.raf = 0;
  if (sw.tgt) {
    sw.tgt.removeEventListener('touchmove', onDetachedMove);
    sw.tgt.removeEventListener('touchend', onDetachedEnd);
    sw.tgt.removeEventListener('touchcancel', onDetachedEnd);
    sw.tgt = null;
  }
}
document.addEventListener(
  'touchstart',
  (e) => {
    if (sw.active) return swipeFinish(false); // a second finger mid-swipe: put everything back
    swipeReset();
    // on the Projects tab the left column is the screen itself – no drawer to pull over it
    if (sw.busy || !isPhone() || e.touches.length !== 1 || mob.page) return;
    const t = e.touches[0];
    const target = e.target;
    const inset = safeLeft();
    const edge = G.isEdge(t.clientX, inset);
    const top = openLayers().at(-1) || null;
    // away from the edge a selected text keeps the drag (its handles move sideways), and so does a field / a sideways
    // scroller; the style walk only where the drawer may open from anywhere
    const selected = window.getSelection()?.isCollapsed === false;
    const free = () => !selected && !keepsTouch(target);
    const kind = G.swipeKind({
      top,
      edge,
      nearEdge: G.isEdge(t.clientX, inset, 16),
      field: !!target.closest?.('input, textarea, select, [contenteditable]'),
      anywhere: !!top && G.LAYERS[top] === 'anywhere' && free(),
      onPage: !top && !!target.closest?.('#main, #allp, #inbox, #catchup') && free(), // the tab screens
    });
    if (kind !== 'open' && kind !== 'close') return;
    Object.assign(sw, { kind: 'drawer', dir: kind === 'open' ? 1 : -1, x0: t.clientX, y0: t.clientY, edge, outer: G.isEdge(t.clientX, inset, 20), lock: null, dx: 0, from: 0, tr: G.tracker(), active: false, tgt: target, at: performance.now() });
    target.addEventListener('touchmove', onDetachedMove, { passive: false });
    target.addEventListener('touchend', onDetachedEnd);
    target.addEventListener('touchcancel', onDetachedEnd);
    sw.tr.add(t.clientX, e.timeStamp);
    // the terminal scrolls on touch (capture listeners on #termBody): an edge swipe is the drawer's, not a scroll
    if (top && top !== 'drawer' && target.closest?.('#termBody')) e.stopPropagation();
  },
  { capture: true, passive: true },
);
// an iPhone home-screen app has the system's own swipe from the left edge; a touch that starts right at the edge
// (not on a button / field) is kept from it, so the drawer gets it. Only there – elsewhere the listener is not added
// (a non-passive touchstart would hold every scroll).
if (iosStandalone()) {
  document.addEventListener(
    'touchstart',
    (e) => {
      // the outer 12 px only (a tap there is rare; the page's cards start at 12 px), never over the open drawer
      if (!isPhone() || e.touches.length !== 1 || e.touches[0].clientX > safeLeft() + 12 || document.body.classList.contains('drawer')) return;
      if (e.target.closest?.('button, a, input, textarea, select, label, summary, [role="button"], [contenteditable]')) return;
      if (e.cancelable) e.preventDefault();
    },
    { capture: true, passive: false },
  );
}
document.addEventListener('touchmove', swipeMoveEv, { capture: true, passive: false });
function swipeMoveEv(e) {
  if (!sw.kind || e.touches.length !== 1) return;
  const t = e.touches[0];
  const dx = t.clientX - sw.x0;
  const dy = t.clientY - sw.y0;
  sw.tr.add(t.clientX, e.timeStamp);
  sw.at = performance.now();
  if (!sw.lock) {
    // a long press selected text (the session id, the transcript): the drag extends the selection, not the drawer
    if (!sw.edge && !sw.active && window.getSelection()?.isCollapsed === false) return swipeReset();
    sw.lock = sw.edge ? G.edgeLock(dx, dy) : G.axisLock(dx, dy);
    if (!sw.lock) {
      // undecided yet. From the edge the browser must not start a pan of its own – once it scrolls, the moves can no
      // longer be cancelled and the drawer would fight the list: a touch in the outer 20 px holds every undecided
      // move (a thumb's arc starts more down than sideways), further in only a sideways one. A drag the drawer's way
      // is followed from the first pixel (should it turn into a scroll, the drawer goes back).
      if (sw.edge && dx * sw.dir >= 0 && (sw.outer || Math.abs(dx) >= Math.abs(dy))) {
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        if (dx * sw.dir > 0 && Math.abs(dx) >= Math.abs(dy) / 2) {
          if (!sw.active) swipeBegin(0);
          sw.dx = dx;
          swipeMove();
        }
      }
      return;
    }
    if (sw.lock !== 'x' || Math.sign(dx) !== sw.dir) return sw.active ? swipeFinish(false) : swipeReset();
    // from the edge the drawer is where the finger is (a first move may already be past the slop); from anywhere
    // else it follows from here on, exactly as the finger moves – no jump of the ~10 px the direction took to decide
    if (!sw.active) swipeBegin(sw.edge ? 0 : dx);
  }
  if (e.cancelable) e.preventDefault();
  e.stopPropagation();
  sw.dx = dx;
  swipeMove();
}
function swipeEnd(e) {
  if (!sw.kind) return;
  if (!sw.active) return swipeReset();
  e.stopPropagation();
  const pos = G.drawerPos(sw.dir, sw.dx, sw.width, sw.from);
  const dist = sw.dir > 0 ? pos : sw.width - pos;
  const vel = sw.tr.velocity() * sw.dir; // towards completing
  swipeFinish(e.type === 'touchend' && G.shouldComplete(dist, sw.width, vel), vel);
}
document.addEventListener('touchend', swipeEnd, { capture: true, passive: true });
document.addEventListener('touchcancel', swipeEnd, { capture: true, passive: true });
// 151: a render held back by a finger (refresh sets state.sig = null) comes right after it lifts – with pushes the
// next poll can be 12 s away
function flushHeldRender() {
  if (state.sig !== null || !state.snap) return;
  setTimeout(() => (gestureHeld() ? setTimeout(flushHeldRender, 400) : refresh()), 60);
}
document.addEventListener('touchend', flushHeldRender, { passive: true });
document.addEventListener('touchcancel', flushHeldRender, { passive: true });

function swipeBegin(from) {
  sw.active = true;
  sw.from = from;
  sw.still = reduceMotion(); // reduced motion: nothing follows the finger, only the end result shows
  sw.el = $('sidebar');
  sw.width = sw.el.offsetWidth || window.innerWidth * 0.86; // the one layout read, before the first frame
  if (sw.still) return;
  clearTimeout(sw.settleT);
  sw.el.style.transition = $('scrim').style.transition = '';
  document.body.classList.add('swiping', 'drawer-drag');
}
/** The finger moved: the drawer follows in the next frame (one write per frame, however many events came). */
function swipeMove() {
  if (sw.still || sw.raf) return;
  sw.raf = requestAnimationFrame(swipePaint);
}
function swipePaint() {
  sw.raf = 0;
  if (!sw.active || sw.still) return;
  const pos = G.drawerPos(sw.dir, sw.dx, sw.width, sw.from);
  sw.el.style.transform = `translate3d(${pos - sw.width}px, 0, 0)`;
  $('scrim').style.opacity = String(pos / sw.width);
}
/** Let go (done = the gesture completes; vel = px/ms towards completing): open or closed from where the finger was. */
function swipeFinish(done, vel = 0) {
  const { el, dir, still, width, active } = sw;
  const pos = active ? G.drawerPos(sw.dir, sw.dx, width, sw.from) : 0;
  swipeReset();
  const open = dir > 0 ? done : !done;
  const scrim = $('scrim');
  if (active && !still && el) {
    // the rest of the way in the gesture curve: shorter for a shorter way, no slower than the flick
    const ms = G.settleMs(open ? width - pos : pos, width, done ? vel : -vel, motionMs('--dur-fast'), motionMs('--dur-slow'));
    const vis = open ? 'visibility 0s' : `visibility 0s linear ${ms}ms`;
    el.style.transition = `transform ${ms}ms var(--ease-move), ${vis}`;
    scrim.style.transition = `opacity ${ms}ms var(--ease-move), ${vis}`;
    sw.busy = true;
    sw.at = performance.now();
    clearTimeout(sw.settleT);
    sw.settleT = setTimeout(() => {
      sw.busy = false;
      el.style.transition = scrim.style.transition = '';
    }, ms + 40);
  }
  // the class change and dropping the inline transform in one frame: the transition runs from the finger
  document.body.classList.remove('swiping', 'drawer-drag');
  setDrawer(open);
  if (el) el.style.transform = '';
  scrim.style.opacity = '';
}

// ---------- 068: the look without a restart ----------
// domek serve (web-api.js) / the desktop app (main.js) tell the page that its files changed. Nobody typing, no
// dialog, no dictation or send on its way → the page reloads itself and comes back to the same view: the project,
// the window (tab) and the drafts of the chat / terminal fields (sessionStorage – this browser tab only). Otherwise a
// quiet "Update available · Reload" toast, and the reload waits until the page is idle. Never twice for one version
// (a page that comes back old again – e.g. a cache – only gets the toast).
const RELOAD_VIEW_KEY = 'zb.reloadView';
const RELOADED_FOR_KEY = 'zb.reloadedFor';
const SHELL_IDLE_MS = 15000; // no key / input for this long = nobody is typing
let lastTypedAt = 0;
document.addEventListener('keydown', () => (lastTypedAt = Date.now()), true);
document.addEventListener('input', () => (lastTypedAt = Date.now()), true);
document.addEventListener('compositionupdate', () => (lastTypedAt = Date.now()), true);
/** Drafts of the window fields that came back with a reload: tab key → text (taken when that window is shown). */
const restoredDrafts = new Map();
const shellUpd = { v: null, toast: false, timer: null };
/** Text typed somewhere a reload would lose it (the chat / terminal fields come back – they are not counted). */
function unsavedField() {
  for (const el of document.querySelectorAll('input, textarea, [contenteditable="true"]')) {
    if (el.id === 'chatInput' || el.id === 'termInput' || el.closest('.xterm, #modal') || !el.getClientRects().length) continue;
    if (el.isContentEditable ? el.textContent.trim() : ['text', 'search', 'textarea', 'url', 'email', 'number', ''].includes(el.type || '') && String(el.value || '').trim() && el.value !== el.defaultValue) return true;
  }
  return false;
}
/** Why the page must not reload itself now (null = it may). */
function shellBusy() {
  if (modalOpen()) return 'dialog';
  if (Date.now() - lastTypedAt < SHELL_IDLE_MS) return 'typing';
  if (window.zbDictation?.busy?.()) return 'dictation';
  if (chatV.sending || chatV.pending != null) return 'sending';
  // attached files / images not sent yet (uploading or ready): their "Image 1" labels would come back without them
  if ((chatV.att || []).length || (term.att || []).length) return 'attachments';
  for (const t of tabs.list) if ((t.chat?.att || []).length || (t.type === 'term' && (terms.get(t.pty)?.att || []).length)) return 'attachments';
  if (unsavedField()) return 'field';
  return null;
}
/** The view to come back to after the reload. */
function saveReloadView(v) {
  const drafts = Object.fromEntries(restoredDrafts);
  for (const t of tabs.list) {
    let d = '';
    if (t.type === 'chat' || t.type === 'ext') d = t.chat ? (t.chat === chatV ? $('chatInput').value : t.chat.draft) : drafts[t.key];
    else if (t.type === 'term') {
      const inst = terms.get(t.pty);
      d = inst ? (inst === term ? $('termInput').value : inst.draft) : drafts[t.key];
    }
    if (d) drafts[t.key] = d;
    else delete drafts[t.key];
  }
  saveTabs();
  try {
    sessionStorage.setItem(RELOAD_VIEW_KEY, JSON.stringify({ at: Date.now(), v, dir: state.dir, active: tabs.active, drafts, scroll: $('main')?.scrollTop || 0 }));
  } catch {}
}
/** Read once at start (a minute old at most – an old one is not "the same view" any more). */
function takeReloadView() {
  try {
    const v = JSON.parse(sessionStorage.getItem(RELOAD_VIEW_KEY) || 'null');
    sessionStorage.removeItem(RELOAD_VIEW_KEY);
    if (v && Date.now() - v.at < 60000) return v;
  } catch {}
  return null;
}
function shellReload() {
  clearTimeout(shellUpd.timer);
  saveReloadView(shellUpd.v);
  try {
    sessionStorage.setItem(RELOADED_FOR_KEY, String(shellUpd.v));
  } catch {}
  location.reload();
}
function shellTick() {
  clearTimeout(shellUpd.timer);
  if (!shellUpd.v) return;
  let again = false;
  try {
    again = sessionStorage.getItem(RELOADED_FOR_KEY) === String(shellUpd.v);
  } catch {}
  if (!again && !shellBusy()) return shellReload();
  // one toast for any number of edits (Reload takes the latest); it stays long only when nothing else will reload
  if (!shellUpd.toast) {
    shellUpd.toast = true;
    toast('Update available', 'info', { action: { label: 'Reload', run: shellReload }, ms: again ? 3600e3 : 10000 });
  }
  if (!again) shellUpd.timer = setTimeout(shellTick, 3000); // reloads by itself once the page is idle
}
function onShellUpdate(v) {
  if (state.screenshot) return;
  shellUpd.v = v || String(Date.now());
  shellTick();
}

// ---------- start ----------
(async () => {
  window.icon?.hydrate(); // the icons of the static markup (index.html)
  // Fix offline PWA cold-start freeze: wrap initial() in try/catch so offline state & reconnect always wire up
  let init = { screenshot: false, select: null, web: null };
  let bootOffline = false;
  try {
    init = (await window.ccs.initial()) || init;
    // 153: the server did not answer – its last answer kept on this device (the rest of the state comes the same way)
    if (init.cached) bootOffline = true;
  } catch {
    bootOffline = true;
    init = { screenshot: false, select: null, web: { host: location.host, offline: true } };
  }
  state.screenshot = !!init.screenshot;
  state.web = init.web || null; // domek serve: { host, pid, home, terminal }
  if (state.web) document.body.classList.add('web');
  if (bootOffline) {
    state.connLost = true;
    state.connLostAt = Date.now();
    document.body.classList.add('offline');
    document.body.classList.remove('booting');
  }
  const sel = init.select;
  if (sel) {
    const snap = await window.ccs.snapshot();
    const p = typeof sel.project === 'number' ? snap.projects[sel.project] : snap.projects.find((x) => x.name === sel.project);
    if (p) {
      state.dir = p.dir;
      const proj = await window.ccs.project(p.dir);
      if (sel.task) state.task = sel.task;
      const runs = state.task ? proj.runs.filter((r) => r.scheduleId === state.task) : proj.runs;
      const run = typeof sel.run === 'number' ? runs[sel.run] : sel.outcome ? runs.find((r) => r.outcome === sel.outcome) : null;
      if (run) state.selRun = run.id;
    }
  }
  state.transcriptOpen = !!sel?.openTranscript;
  if (sel) tabs.active = 'overview'; // a scripted screenshot of a project starts on its Overview, not All projects
  // back from a reload for a new look – the same project, window and drafts
  const back = !state.screenshot ? takeReloadView() : null;
  if (back) {
    if (typeof back.dir === 'string') state.dir = back.dir;
    for (const [k, d] of Object.entries(back.drafts || {})) if (typeof d === 'string') restoredDrafts.set(k, d);
  }
  rpInit();
  showWindow(curTab());
  await refresh();
  // the windows that were open before a reload (phone: the PWA was swapped out) come back – terminals keep running
  // on the server and are attached again when their tab is shown (pruneTabs drops the ones that ended meanwhile)
  if (!state.screenshot) {
    const saved = loadTabs();
    const known = (d) => state.snap?.projects.some((p) => p.dir === d);
    for (const t of saved.list) {
      if (!t || !['chat', 'ext', 'term', 'run', 'task', 'inbox', 'catchup', 'file', 'diff', 'context'].includes(t.type) || (t.type !== 'inbox' && t.type !== 'catchup' && !(t.type === 'context' && t.dir == null) && !(t.type === 'chat' && window.zbAssistant?.isDir(t.dir)) && !known(t.dir))) continue;
      if ((t.type === 'file' || t.type === 'diff') && typeof t.path !== 'string') continue;
      if (t.type === 'task' && typeof t.id !== 'string') continue;
      if (t.out && (typeof t.out.runId !== 'string' || typeof t.out.name !== 'string')) continue;
      if (t.linked && (typeof t.linked !== 'object' || typeof t.linked.id !== 'string' || t.linked.kind === 'pty')) continue; // a terminal's links end with it
      t.key = tabKey(t);
      if (!tabOf(t.key)) tabs.list.push(t);
    }
    if (saved.last && typeof saved.last === 'object') for (const [d, k] of Object.entries(saved.last)) if (typeof k === 'string') tabs.last[d] = k;
    if (back && typeof back.active === 'string' && tabOf(back.active)) activateTab(back.active);
    else if (tabOf(saved.active) && saved.active !== 'overview') activateTab(saved.active);
    else renderTabbar();
    if (back?.scroll && tabs.active === 'overview') requestAnimationFrame(() => ($('main').scrollTop = back.scroll));
  } else if (state.selRun) openTab({ type: 'run', dir: state.dir, runId: state.selRun });
  // history entries (017): a reload keeps them – match them to what is open now (openChat shows #chat at once)
  nav.ready = true;
  scheduleNav();
  // which agents are installed (pickers grey the missing ones); none ready → the Agents step
  maybeInstallGuide(); // before agentsFirstRun's dialog (it waits for a free modal)
  agentsFirstRun();
  // "Connect phone" in the left column – a computer only (a phone or the Home Screen app is already connected)
  if (window.ccs.pairingInfo && !state.screenshot) {
    const dev = thisDevice();
    $('phoneBtn')?.classList.toggle('hidden', dev.os !== 'desktop' || dev.standalone);
  }
  window.ccs.onChanged(refresh);
  window.ccs.onChanged(cuChanged); // the catch-up panel reloads on a change, not on a fast poll
  window.ccs.onChanged(() => window.zbAssistant?.changed()); // 168 e2: a new draft of the Assistant
  $('catchupBtn')?.addEventListener('click', openCatchup);
  $('treeCatchupBtn')?.addEventListener('click', openCatchup);
  window.ccs.onShell?.(onShellUpdate); // the page's files changed (serve: WebSocket; desktop: main.js watches)
  window.ccs.onOldServer?.(renderOldServer); // 146 e2: the server was not restarted since its code was updated
  // domek serve – the server lost / back (one line in the tab bar or the drawer); the desktop app has no such event
  // offline = one state for the whole page – server actions dimmed and explained (body.offline), the data shown
  // is "from HH:MM"; back → a quiet toast
  // A short drop (a phone screen unlocked, the 2 s reconnect) is not "offline": the state comes after 3 s without the link.
  let lostTimer = null;
  const onConnChange = (up) => {
    clearTimeout(lostTimer);
    if (!up) {
      const at = Date.now();
      lostTimer = setTimeout(() => {
        state.connLost = true;
        state.connLostAt = at;
        document.body.classList.add('offline');
        renderStatus();
      }, 3000);
      return;
    }
    const was = state.connLost;
    state.connLost = false;
    document.body.classList.remove('offline');
    // 146: a broken status line must never cost the catch-up below (it threw with no snapshot yet)
    try {
      renderStatus();
    } catch (e) {
      console.error(e);
    }
    if (!state.snap) refresh(); // started while the server was away: nothing shown yet
    if (was) {
      toast('Connected again', 'ok');
      state.sig = null;
      refresh();
    }
    // 153: what waited for the connection goes out – the queued messages (after the terminals are attached again)
    setTimeout(() => {
      termFlushQueued();
      chatFlushQueue();
      if (term.id && !term.ended && term.mode === 'messages') termMsgsPoll();
      if (chatV.id || chatV.ext) chatPoll();
    }, 800);
  };
  window.ccs.onConn?.(onConnChange);
  // 153: started offline and the server came meanwhile (before this listened) – the same as hearing it now
  if (state.connLost && window.ccs.connected?.()) onConnChange(true);
  // Handle PWA shortcut deep links (#inbox, #new)
  if (location.hash === '#inbox') openTab({ type: 'inbox', title: 'Inbox' });
  else if (location.hash === '#new') setTimeout(() => sessionDlg(), 200);
  else openHashTarget(); // #open/<target> – one Inbox item's window
  window.addEventListener('hashchange', () => openHashTarget());
  setInterval(pollInboxHidden, 5000); // Inbox events while the page is hidden
  // Pause polling while hidden (saves battery + Tailscale traffic); resume immediately when returning to foreground
  // 151: with a server that pushes changes (WebSocket 'sync') this is only a fallback (pollTick)
  setInterval(pollTick, 2000);
  setInterval(tickClocks, 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    refresh();
    if (tabs.active === 'inbox') inboxPoll();
    if (chatV.id || chatV.ext) chatPoll();
    if (term.id && !term.ended && term.mode === 'messages') termMsgsPoll();
    if (rpVisible()) rpPoll();
  });
  // the backend checks at most once a day (cached) – asking every hour only picks that up in a long-open window
  await loadUpdate();
  setInterval(() => !upd.busy && !upd.done && loadUpdate(), 3600e3);
  // 176: What's new – the dot, and once after an update to a newer version the sheet opens by itself (after the
  // first-start dialogs had their moment; never over another dialog or the updates question)
  if (!state.screenshot) setTimeout(() => window.zbWhatsNew?.check(), 1500);
  // scripted check (screenshots only): click elements like a user would, e.g. "Run now" or a toggle
  // steps: "selector" (click) · {key} (keydown on the focused element) · {fill:[selector, value]} · {term: text} (to the PTY)
  //        · {type: text} (typed into xterm) · {wait: ms}
  for (const q of (state.screenshot && sel?.click) || []) {
    if (typeof q === 'string') document.querySelector(q)?.click();
    else if (q.key) (document.activeElement || document).dispatchEvent(new KeyboardEvent('keydown', { key: q.key, bubbles: true }));
    else if (q.fill) {
      const el = document.querySelector(q.fill[0]);
      if (el) {
        el.value = q.fill[1];
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } else if (q.term != null && term.id) window.ccs.ptyWrite(term.id, q.term);
    else if (q.type != null && term.t) term.t.input(q.type, true); // as if typed in the terminal (xterm onData → PTY)
    await new Promise((ok) => setTimeout(ok, q.wait ?? 1200));
    await refresh();
  }
  if (state.screenshot) requestAnimationFrame(() => requestAnimationFrame(() => window.ccs.rendered()));
})();
