// Phone swipe gestures, back-navigation layer stack, and live-reload shell updates without restart.
import { ctx } from './ctx.js';
import { $, h, inBrowser, reduceMotion, toast } from './helpers.js';

// ---------- phone: swipe gestures and the back button (017) ----------
// Layers over the project page, bottom → top. Only on a phone-sized screen (≤ 600 px: the drawer and the
// full-screen panels exist only there); the desktop app and wide windows see none of this.
// a window (run, terminal, chat, Inbox) is a layer over the Overview – Back shows the Overview again, the window
// stays open (the windows list ⧉ in the top bar, Active in the drawer).
const G = window.ccsGestures;
export function openLayers() {
  if (!ctx.isPhone()) return [];
  const L = [];
  // the Files · Changes view (021 e2b) sits under every window: Back from a file's preview lands on the tree
  // All projects (026): a layer over the project's Overview like the other windows – Back shows the Overview;
  // under the Files view (z-index), so Back from Files lands on it
  // All projects and the Inbox are tab screens of the tab bar, not layers – no Back, no entry
  if (ctx.rp.phone && ctx.rpVisible()) L.push('rpanel');
  const cur = ctx.curTab();
  if ((ctx.state.runId && cur.type === 'run') || ((cur.type === 'task' || cur.type === 'context') && !$('detail').classList.contains('hidden'))) L.push('detail');
  if (!$('fview').classList.contains('hidden')) L.push('fview');
  if (!$('term').classList.contains('hidden')) L.push('term');
  if (!$('chat').classList.contains('hidden')) L.push('chat');
  if (ctx.subV.open) L.push('sub'); // a subagent's view over Messages
  if (ctx.upd.open && $('update').querySelector('.upd-pop')) L.push('upd');
  if (document.body.classList.contains('ap-sheet-open')) L.push('asst'); // 210 e3: the Assistant's sheet
  if (ctx.modalOpen()) L.push('modal');
  // the drawer is drawn above everything, dialogs too (a swipe from the edge opens it over a dialog) – so it is
  // the top layer whenever it is open: the system's back and a swipe to the left close it first
  if (document.body.classList.contains('drawer')) L.push('drawer');
  return L;
}
/** Close one layer the way its × does. false = not closed now. */
export function closeLayer(name) {
  const cur = ctx.curTab();
  if (name === 'modal') ctx.closeModal();
  else if (name === 'drawer') ctx.setDrawer(false);
  else if (name === 'upd') {
    ctx.upd.open = false;
    ctx.renderUpdate();
  } else if (name === 'detail' && cur.type === 'run' && cur.from && ctx.tabOf(cur.from)) ctx.activateTab(cur.from); // 069 J: a run opened from its automation's window – back there
  else if (name === 'chat' || name === 'detail' || name === 'term' || name === 'fview') ctx.mobBack(); // back to the screen it came from; nothing ends
  else if (name === 'inbox' || name === 'allp') ctx.activateTab('overview');
  else if (name === 'rpanel') ctx.closeFiles();
  else if (name === 'sub') ctx.subBack();
  else if (name === 'asst') ctx.toggleAp(false);
  return true;
}

// History: one entry per open layer (history.state.ccsNav = depth), so Android's back button / the browser's back
// gesture closes the top layer. All the ways a layer opens or closes end in syncNav(): too few entries → push,
// too many (closed with × / Esc / ‹ Back) → go back once, and that popstate is ours (ignored).
// ready: only after the start (a chat restored after a reload is already open – no back-then-push of its entry)
export const nav = { ignore: false, queued: false, timer: 0, ready: false };
// not in an iPhone home-screen app (navigator.standalone): there is no back button there, only the system's
// swipe from the left edge – and with an entry per layer that swipe went back (closed the window) instead of the
// drawer opening. No entries = nothing for it to go back to; Back is the ‹ in the header.
const iosStandalone = () => navigator.standalone === true;
const navOn = () => nav.ready && inBrowser() && !iosStandalone();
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
export function scheduleNav() {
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
for (const id of ['chat', 'term', 'modal', 'detail', 'inbox', 'fview', 'rpanel', 'allp']) new MutationObserver(scheduleNav).observe($(id), { attributes: true, attributeFilter: ['class'] });
new MutationObserver(scheduleNav).observe($('update'), { childList: true }); // the update popover is rebuilt, not toggled

// ‹ Back (017 e2): top left of every panel and dialog on a phone (CSS shows it only ≤ 600 px, where it replaces
// the × that does the same) – closeLayer, so a terminal is only hidden (074: Back only here, no back swipe)
export function backBtn(layer, label = 'Back') {
  return h(
    'button',
    { type: 'button', class: `back-btn${label ? '' : ' icon-only'}`, title: 'Back', 'aria-label': 'Back', onclick: (e) => (e.stopPropagation(), closeLayer(layer)) },
    h('span', { class: 'chev', 'aria-hidden': 'true' }),
    label ? h('span', { class: 'back-lbl' }, label) : null,
  );
}
$('termBack').addEventListener('click', () => closeLayer('term'));
// typing in the card's own field changes which question the message field would answer (its placeholder)
$('termMsgs').addEventListener('input', (e) => e.target.matches?.('.hq-text') && ctx.termInputHint());
$('chatBack').addEventListener('click', () => closeLayer('chat'));

// Swipes (061, 074): to the right from the left edge opens the drawer – in every view, over every window and dialog;
// on the project page and on the windows without sideways drags of their own (G.LAYERS 'anywhere') from anywhere too;
// to the left closes it. There is no back swipe: Back is the ‹ in the window's header (and the system's back, where
// there is one). The drawer follows the finger 1:1 – from the first pixel when the touch starts at the edge – with
// the transform set once per frame (rAF), no transition and no layout while the finger is down; letting go settles it
// open or closed by the distance and the speed – 252: with a spring that starts at the finger's own speed (G.spring),
// and a finger put down while it is still moving catches it where it is.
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
const sw = { kind: null, busy: false, raf: 0, anims: [], goal: false };
/** Where the drawer is now, in px on screen (0 = closed) – mid-animation too. */
const drawerAt = (el, width) => {
  const t = getComputedStyle(el).transform;
  return G.clamp(width + (t && t !== 'none' ? new DOMMatrix(t).m41 : 0), 0, width + 28);
};
/** The spring is over, or something else takes the drawer (a finger, a tap that closes it): hold = it stays where it is. */
function drawerStop(hold = false) {
  if (!sw.busy) return;
  const el = $('sidebar');
  const scrim = $('scrim');
  if (hold) {
    const { transform } = getComputedStyle(el);
    const { opacity } = getComputedStyle(scrim);
    el.style.transition = scrim.style.transition = 'none';
    el.style.transform = transform;
    scrim.style.opacity = opacity;
  } else el.style.transition = scrim.style.transition = '';
  sw.busy = false;
  for (const a of sw.anims.splice(0)) a.cancel();
}
// the drawer opened / closed by something else while the spring runs (a tap on the scrim, a row): on from where it is
new MutationObserver(() => {
  if (!sw.busy || document.body.classList.contains('drawer') === sw.goal) return;
  drawerStop(true);
  const [el, scrim] = [$('sidebar'), $('scrim')];
  void el.offsetWidth;
  el.style.transition = scrim.style.transition = el.style.transform = scrim.style.opacity = '';
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });
/** A swipe is being tracked or is animating – refresh() holds its re-render until it is over. */
export function gestureHeld() {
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
    if (sw.active) return swipeFinish(sw.caught ? sw.goal : false); // a second finger mid-swipe: put everything back
    swipeReset();
    // on the Projects tab the left column is the screen itself – no drawer to pull over it
    if (sw.busy) return swipeCatch(e);
    if (!ctx.isPhone() || e.touches.length !== 1 || ctx.mob.page) return;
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
      onPage: !top && !!target.closest?.('#main, #allp, #inbox') && free(), // the tab screens
    });
    if (kind !== 'open' && kind !== 'close') return;
    Object.assign(sw, { kind: 'drawer', caught: false, dir: kind === 'open' ? 1 : -1, x0: t.clientX, y0: t.clientY, edge, outer: G.isEdge(t.clientX, inset, 20), lock: null, dx: 0, from: 0, tr: G.tracker(), active: false, tgt: target, at: performance.now() });
    followTarget(target);
    sw.tr.add(t.clientX, e.timeStamp);
    // the terminal scrolls on touch (capture listeners on #termBody): an edge swipe is the drawer's, not a scroll
    if (top && top !== 'drawer' && target.closest?.('#termBody')) e.stopPropagation();
  },
  { capture: true, passive: true },
);
function followTarget(target) {
  target.addEventListener('touchmove', onDetachedMove, { passive: false });
  target.addEventListener('touchend', onDetachedEnd);
  target.addEventListener('touchcancel', onDetachedEnd);
}
/** 252: a finger while the drawer still moves: on it (or anywhere, when it is opening) it stops under the finger. */
function swipeCatch(e) {
  const el = $('sidebar');
  const width = el.offsetWidth;
  const at = drawerAt(el, width);
  const t = e.touches[0];
  if (e.touches.length !== 1 || (!sw.goal && t.clientX > at + 12)) return;
  drawerStop(true);
  document.body.classList.add('swiping', 'drawer-drag');
  el.style.transition = $('scrim').style.transition = '';
  Object.assign(sw, { kind: 'drawer', caught: true, active: true, still: false, el, width, dir: 1, from: -at, x0: t.clientX, y0: t.clientY, edge: false, outer: false, lock: null, dx: 0, tr: G.tracker(), tgt: e.target, at: performance.now() });
  sw.tr.add(t.clientX, e.timeStamp);
  followTarget(e.target);
}
// an iPhone home-screen app has the system's own swipe from the left edge; a touch that starts right at the edge
// (not on a button / field) is kept from it, so the drawer gets it. Only there – elsewhere the listener is not added
// (a non-passive touchstart would hold every scroll).
if (iosStandalone()) {
  document.addEventListener(
    'touchstart',
    (e) => {
      // the outer 12 px only (a tap there is rare; the page's cards start at 12 px), never over the open drawer
      if (!ctx.isPhone() || e.touches.length !== 1 || e.touches[0].clientX > safeLeft() + 12 || document.body.classList.contains('drawer')) return;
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
    if (sw.caught) {
      if (sw.lock === 'y') return swipeFinish(sw.goal); // a scroll: the drawer goes on where it was going
      if (!sw.lock && Math.abs(dx) < Math.abs(dy)) return;
    } else if (!sw.lock) {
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
    if (!sw.caught && (sw.lock !== 'x' || Math.sign(dx) !== sw.dir)) return sw.active ? swipeFinish(false) : swipeReset();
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
  const vel = sw.tr.release(e.timeStamp) * sw.dir; // towards completing
  if (sw.caught && (!sw.lock || e.type !== 'touchend')) return swipeFinish(sw.goal); // only a tap: on it goes
  swipeFinish(e.type === 'touchend' && G.shouldComplete(dist, sw.width, vel, sw.caught ? { ratio: 0.5 } : {}), vel);
}
document.addEventListener('touchend', swipeEnd, { capture: true, passive: true });
document.addEventListener('touchcancel', swipeEnd, { capture: true, passive: true });
// 151: a render held back by a finger (refresh sets state.sig = null) comes right after it lifts – with pushes the
// next poll can be 12 s away
function flushHeldRender() {
  if (ctx.state?.sig !== null || !ctx.state?.snap) return;
  setTimeout(() => (gestureHeld() ? setTimeout(flushHeldRender, 400) : ctx.refresh()), 60);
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
  // a tap opened / closed it a moment ago and it still slides: on from where it is
  const at = drawerAt(sw.el, sw.width);
  const rest = sw.dir > 0 ? 0 : sw.width;
  if (Math.abs(at - rest) > 1 && getComputedStyle(sw.el).visibility !== 'hidden') sw.from += rest - at;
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
  const pos = drawerDrag();
  sw.el.style.transform = `translate3d(${pos - sw.width}px, 0, 0)`;
  $('scrim').style.opacity = String(Math.min(1, pos / sw.width));
}
/** The drawer under the finger: 1:1, past fully open it gives a little and holds back. */
function drawerDrag() {
  const raw = (sw.dir > 0 ? 0 : sw.width) + sw.dx - sw.from;
  return G.drawerPos(sw.dir, sw.dx, sw.width, sw.from) + G.rubber(raw - sw.width);
}
/** Let go (done = the gesture completes; vel = px/ms towards completing): open or closed from where the finger was. */
function swipeFinish(done, vel = 0) {
  const { el, dir, still, width, active } = sw;
  const pos = active && !still ? drawerDrag() : 0;
  swipeReset();
  const open = dir > 0 ? done : !done;
  const scrim = $('scrim');
  // the rest of the way: a spring from where the finger was, at the finger's speed
  const s = active && !still && el ? G.spring(pos, open ? width : 0, vel * dir) : null;
  if (s?.ms) {
    const vis = open ? 'visibility 0s' : `visibility 0s linear ${s.ms}ms`;
    el.style.transition = scrim.style.transition = vis; // the spring moves them, not the transition of the class
    sw.goal = open;
    sw.at = performance.now();
    const o = { duration: s.ms, easing: 'linear', fill: 'forwards' };
    sw.anims = [
      el.animate({ transform: s.pos.map((x) => `translate3d(${(x - width).toFixed(2)}px, 0, 0)`) }, o),
      scrim.animate({ opacity: s.pos.map((x) => G.clamp(x / width, 0, 1)) }, o),
    ];
    const mine = sw.anims;
    mine[0].finished.then(() => sw.anims === mine && drawerStop(), () => {});
  }
  document.body.classList.remove('swiping', 'drawer-drag');
  ctx.setDrawer(open);
  if (el) el.style.transform = '';
  scrim.style.opacity = '';
  if (s?.ms) sw.busy = true;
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
export const restoredDrafts = new Map();
const shellUpd = { v: null, toast: false, timer: null };
/** Text typed somewhere a reload would lose it (the chat / terminal fields come back, the Files search is no loss – not counted). */
function unsavedField() {
  for (const el of document.querySelectorAll('input, textarea, [contenteditable="true"]')) {
    if (el.id === 'chatInput' || el.id === 'termInput' || el.id === 'rpFind' || el.closest('.xterm, #modal, .cm-editor') || !el.getClientRects().length) continue;
    if (el.isContentEditable ? el.textContent.trim() : ['text', 'search', 'textarea', 'url', 'email', 'number', ''].includes(el.type || '') && String(el.value || '').trim() && el.value !== el.defaultValue) return true;
  }
  return false;
}
/** Why the page must not reload itself now (null = it may). */
function shellBusy() {
  if (ctx.modalOpen()) return 'dialog';
  if (Date.now() - lastTypedAt < SHELL_IDLE_MS) return 'typing';
  return notKept();
}
/** What a reload would lose (null = nothing: the texts of the chat / terminal fields are kept as they are typed). */
export function notKept() {
  const chatV = ctx.getChatV();
  const term = ctx.getTerm();
  if (window.zbDictation?.busy?.()) return 'dictation';
  if (chatV.sending || chatV.pending != null) return 'sending';
  // attached files / images not sent yet (uploading or ready): their "Image 1" labels would come back without them
  if ((chatV.att || []).length || (term.att || []).length) return 'attachments';
  for (const t of ctx.tabs.list) if ((t.chat?.att || []).length || (t.type === 'term' && (ctx.terms.get(t.pty)?.att || []).length)) return 'attachments';
  if (ctx.anyFileDirty?.()) return 'file'; // 231: the file editor
  if (unsavedField()) return 'field';
  return null;
}
/** The view to come back to after the reload. */
export function saveReloadView(v) {
  const chatV = ctx.getChatV();
  const term = ctx.getTerm();
  const drafts = Object.fromEntries(restoredDrafts);
  for (const t of ctx.tabs.list) {
    let d = '';
    if (t.type === 'chat' || t.type === 'ext') d = t.chat ? (t.chat === chatV ? $('chatInput').value : t.chat.draft) : drafts[t.key];
    else if (t.type === 'term') {
      const inst = ctx.terms.get(t.pty);
      d = inst ? (inst === term ? $('termInput').value : inst.draft) : drafts[t.key];
    }
    if (d) drafts[t.key] = d;
    else delete drafts[t.key];
  }
  ctx.saveTabs();
  try {
    sessionStorage.setItem(RELOAD_VIEW_KEY, JSON.stringify({ at: Date.now(), v, dir: ctx.state.dir, active: ctx.tabs.active, drafts, scroll: $('main')?.scrollTop || 0 }));
  } catch {}
}
/** Read once at start (a minute old at most – an old one is not "the same view" any more). */
export function takeReloadView() {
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
export function onShellUpdate(v) {
  if (ctx.state.screenshot) return;
  shellUpd.v = v || String(Date.now());
  shellTick();
}
