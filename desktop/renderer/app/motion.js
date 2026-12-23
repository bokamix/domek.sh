// 252: motion – one screen turning into another and list rows that come, go and move. Only `translate` and `opacity`
// (their own CSS properties, so they never fight a `transform` of the style), always on top of a change the app has
// already made: the new view takes clicks and keys at once, a second change cuts the first animation short. Reduced
// motion: nothing here runs. The styles of the classes used here: styles/15-motion.css.
import { ctx } from './ctx.js';
import { $, fingerOn, motionMs, reduceMotion } from './helpers.js';

const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'; // --ease-move
const EASE_OUT = 'cubic-bezier(0.2, 0, 0, 1)'; // --ease-out
const still = () => document.hidden || reduceMotion() || document.body.classList.contains('booting');

// ---------- screens ----------
const PANE = { overview: 'main', all: 'allp', inbox: 'inbox', chat: 'chat', ext: 'chat', term: 'term', run: 'detail', task: 'detail', context: 'detail', file: 'fview', diff: 'fview' };
/** What is on screen: its element, how deep it is (0 a tab's start, 1 a project, 2 a window) and the phone's tab. */
function screenNow() {
  if (ctx.isPhone() && ctx.mob.page) return { key: 'projects', id: 'sidebar', el: $('sidebar'), depth: 0, root: 'projects' };
  const t = ctx.curTab();
  const id = PANE[t.type] || 'main';
  return { key: t.key, id, el: $(id), depth: id === 'inbox' ? 0 : id === 'main' || id === 'allp' ? 1 : 2, root: ctx.mob.root };
}
const run = { from: null, quiet: false, side: 0, anims: [], undo: [], gen: 0 };
/** The end of a screen change, or the next one cutting it short: everything as the app left it. */
function settle() {
  run.gen++;
  for (const a of run.anims.splice(0)) a.cancel();
  for (const f of run.undo.splice(0)) f();
}
/**
 * Called before the app changes the view (activateTab, the phone's Projects page). Any number of calls in one go is one
 * change: what was on screen first → what is there when the code is done, before the browser paints.
 */
export function viewChanges(side = 0) {
  if (ctx.mob?.quiet) run.quiet = true;
  if (side) run.side = side;
  if (run.from || !ctx.mob || !ctx.tabs?.list?.length) return;
  settle();
  run.quiet = !!ctx.mob.quiet;
  const from = screenNow();
  // a new terminal is on screen before it has its tab (openTerm plays its entrance)
  from.termUp = from.id !== 'term' && !$('term').classList.contains('hidden');
  // a run's / an automation's window is emptied when it is left – its picture goes out in its place
  if (from.id === 'detail' && ctx.isPhone() && !still() && !from.el.classList.contains('hidden')) {
    from.copy = from.el.cloneNode(true);
    from.top = from.el.scrollTop;
  }
  run.from = from;
  queueMicrotask(() => {
    const { quiet, side: s } = run;
    Object.assign(run, { from: null, quiet: false, side: 0 });
    changed(from, screenNow(), quiet, s);
  });
}
function changed(a, b, back, side) {
  if (a.key === b.key) return;
  const phone = ctx.isPhone();
  if (phone && a.id === 'sidebar') dropPage();
  if (still() || (b.id === 'term' && a.termUp) || (b.id !== 'main' && b.el.classList.contains('hidden'))) return;
  if (!phone) {
    // a wide window: the tab's view comes up a touch – short, it is read while it moves
    if (!b.el.classList.contains('win-enter')) play([b.el], { opacity: [0.35, 1], translate: ['0 5px', '0 0'] }, motionMs('--dur-base'), EASE_OUT);
    return;
  }
  b.el.classList.remove('win-enter');
  if (a.el === b.el || side) {
    // another session in the same place (‹ 2/5 ›): its content moves, the head stays
    const body = b.el.querySelector(':scope > .term-stack, :scope > .chat-log-wrap') || b.el;
    const dx = 28 * (side || (back ? -1 : 1));
    return play([body], { opacity: [0, 1], translate: [`${dx}px 0`, '0 0'] }, motionMs('--dur-slow'), EASE);
  }
  const ms = motionMs('--dur-page');
  if (a.root !== b.root && (back || b.depth < 2)) {
    // another tab of the bar: no direction, one view fades into the other
    if (a.id === 'sidebar') (kept(a, false), raise(parts(b), 'pane-mid'), play(parts(b), { opacity: [0, 1] }, motionMs('--dur-base'), 'linear'));
    else play(kept(a), { opacity: [1, 0] }, motionMs('--dur-base'), 'linear');
    return;
  }
  if (back || b.depth < a.depth) {
    // back: the window goes off to the right, what was under it comes along from the left
    play(kept(a), { translate: ['0 0', '100% 0'] }, ms, EASE);
    play(parts(b), { translate: ['-24% 0', '0 0'] }, ms, EASE);
  } else {
    const under = kept(a, false);
    raise(parts(b), b.depth < 2 ? 'pane-mid' : 'pane-top');
    play(parts(b), { translate: ['100% 0', '0 0'] }, ms, EASE);
    play(under, { translate: ['0 0', '-24% 0'] }, ms, EASE);
  }
}
/** The project page and All projects are the screen together with the top bar. */
const parts = (s) => (s.id === 'main' || s.id === 'allp' ? [$('topbar'), s.el] : [s.el]);
/** The screen that is left, still drawn until the change is over (it takes no touches). */
function kept(s, above = true) {
  if (s.id === 'sidebar') {
    // the Projects page is the left column under this class
    document.body.classList.add('mob-projects');
    run.undo.push(() => !ctx.mob.page && (document.body.classList.remove('mob-projects'), dropPage()));
    return [s.el];
  }
  let els = parts(s);
  if (s.copy) {
    s.copy.inert = true;
    s.copy.setAttribute('aria-hidden', 'true');
    s.el.after(s.copy);
    s.copy.scrollTop = s.top;
    run.undo.push(() => s.copy.remove());
    els = [s.copy];
  } else mark(els, 'pane-keep');
  if (above) raise(els, s.depth < 2 ? 'pane-mid' : 'pane-top');
  return els;
}
const raise = (els, cls) => mark(els, cls);
function mark(els, cls) {
  for (const el of els) el.classList.add(cls);
  run.undo.push(() => els.forEach((el) => el.classList.remove(cls)));
}
/** The left column stops being the Projects page: at once back off the edge (as the drawer it would slide out over the new view). */
function dropPage() {
  const el = $('sidebar');
  if (document.body.classList.contains('mob-projects')) return;
  el.style.transition = 'none';
  void el.offsetWidth;
  el.style.transition = '';
}
function play(els, frames, duration, easing) {
  if (!duration) return settle();
  const gen = run.gen;
  const list = els.map((el) => el.animate(frames, { duration, easing, fill: 'both' }));
  run.anims.push(...list);
  Promise.all(list.map((a) => a.finished)).then(() => gen === run.gen && settle(), () => {});
}
/**
 * renderMain drew the selected project (waits: only its head, the data on its way – 253). Another project than the last
 * time: its page comes in (a wide window – a phone slides the screen); the data after a wait: it fades in under the head.
 */
let mainDir = null;
let mainWaits = false;
export function mainDrawn(dir, waits = false) {
  const [was, waited] = [mainDir, mainWaits];
  mainDir = dir;
  mainWaits = waits;
  if (was == null || still() || $('main').classList.contains('hidden')) return;
  if (was !== dir) {
    if (!ctx.isPhone() && !run.anims.length) play([$('main')], { opacity: [0.35, 1], translate: ['0 5px', '0 0'] }, motionMs('--dur-base'), EASE_OUT);
  } else if (waited && !waits) for (const el of $('main').children) if (!el.classList.contains('proj-head')) el.animate({ opacity: [0, 1] }, { duration: motionMs('--dur-base'), easing: EASE_OUT });
}
/** A full-screen panel of the phone (Files · Changes) in / out, after its `hidden` was set. */
export function panelMoves(el, shown) {
  settle();
  if (still()) return;
  mark([el], 'pane-top');
  if (!shown) mark([el], 'pane-keep');
  play([el], { translate: shown ? ['100% 0', '0 0'] : ['0 0', '100% 0'] }, motionMs('--dur-page'), EASE);
}

// ---------- lists ----------
// A row that is new comes in, one that is gone fades where it was, the ones in between slide to their new place. Only
// when the rows really changed (listMoves is not called otherwise), only what is on screen, never under a finger.
const MAX = 240; // a longer view does not animate (reading that many places would cost a frame)
const moving = new Set(); // running row animations
const ghosts = new Set(); // rows that are gone and still fading
/** A row (its key) or a part that holds rows (its mark) – what listMoves follows; null = not followed. */
function idOf(c) {
  if (c.nodeType !== 1 || ghosts.has(c)) return null;
  const { row, keep, patch, flip, key } = c.dataset;
  if (row || (keep && c.zbSig)) return `row:${row || keep}`;
  if (patch || flip) return `part:${patch || flip}`;
  return key && c.classList.contains('bf-item') ? `row:${key}` : null;
}
const isPart = (c) => !!(c.dataset.patch || c.dataset.flip);
/** Would these new children (patchKids) change which rows there are, or their order? */
export function rowsDiffer(parent, nodes) {
  const a = [...parent.children].filter(idOf);
  const b = nodes.filter(idOf);
  if (a.length !== b.length) return true;
  return b.some((n, i) => idOf(n) !== idOf(a[i]) || (n !== a[i] && isPart(n) && rowsDiffer(a[i], [...n.children])));
}
/** Every followed row under root: id → { el, up (its part's id), rect }. null = too many. */
function places(root) {
  const out = new Map();
  let ok = true;
  const walk = (el, up) => {
    for (const c of el.children) {
      if (ghosts.has(c)) continue;
      const known = idOf(c);
      // a part without a key (Stats, a heading, a button under the list) only moves along with the rows above it
      let id = known || `${up}/el:${c.tagName}.${c.classList[0] || ''}`;
      if (out.has(id)) id = `${up}/${id}`;
      if (out.has(id)) continue;
      if (out.size >= MAX) return void (ok = false);
      out.set(id, { el: c, up, rect: c.getBoundingClientRect(), row: !!known && !isPart(c), known: !!known });
      if (isPart(c)) walk(c, id);
    }
  };
  walk(root, '');
  return ok ? out : null;
}
const onScreen = (r) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth;
function rowPlays(el, frames, ms, easing, then) {
  const a = el.animate(frames, { duration: ms, easing });
  moving.add(a);
  const end = () => (moving.delete(a), then?.());
  a.finished.then(end, end);
}
const lastDir = new WeakMap(); // a view → the project it showed: another project's rows are not "new rows"
/** Runs change() – it puts root's rows in their new order – and plays the way there. */
export function listMoves(root, change) {
  for (const g of [...ghosts]) if (root.contains(g)) (ghosts.delete(g), g.remove());
  const dir = ctx.state?.dir;
  const same = !lastDir.has(root) || lastDir.get(root) === dir || root.id === 'projects';
  lastDir.set(root, dir);
  const box = root.getBoundingClientRect();
  if (still() || !same || !onScreen(box) || fingerOn() || ctx.gestureHeld?.()) return change();
  const was = places(root);
  change();
  if (!was || ![...was.values()].some((x) => x.row)) return;
  for (const a of [...moving]) if (root.contains(a.effect.target)) (moving.delete(a), a.cancel()); // from where they are now
  const now = places(root);
  if (!now || ![...now].some(([id, x]) => x.row && was.has(id))) return; // nothing stayed: another list, not a changed one
  const shift = new Map([['', [0, 0]]]); // how far each part is already moved (its rows move along)
  const [moveMs, inMs, outMs] = [motionMs('--dur-slow'), motionMs('--dur-base'), motionMs('--dur-fast')];
  for (const [id, x] of now) {
    const old = was.get(id);
    const [px, py] = shift.get(x.up) || [0, 0];
    shift.set(id, [px, py]);
    if (x.up && !was.has(x.up)) continue; // comes in with its part
    if (!old || !old.rect.height) {
      if (!x.known) continue;
      // (Timeline's entries and the Assistant's drafts have an entrance of their own)
      if (onScreen(x.rect) && !x.el.matches('.tl-in, .ad-new')) rowPlays(x.el, { opacity: [0, 1], translate: ['0 -8px', '0 0'] }, inMs, EASE_OUT);
      continue;
    }
    const dx = old.rect.left - x.rect.left;
    const dy = old.rect.top - x.rect.top;
    if (Math.abs(dx - px) < 1 && Math.abs(dy - py) < 1) continue;
    if (!onScreen(old.rect) && !onScreen(x.rect)) continue;
    if (Math.abs(dy) > window.innerHeight) continue;
    shift.set(id, [dx, dy]);
    rowPlays(x.el, { translate: [`${dx - px}px ${dy - py}px`, '0 0'] }, moveMs, EASE);
  }
  for (const [id, x] of was) if (!now.has(id) && x.row && !x.el.isConnected && onScreen(x.rect)) fadeOut(x, was, now, outMs);
}
/** A row that is gone: the node itself, out of the flow at its old place, fades and leaves. */
function fadeOut(x, was, now, ms) {
  const part = x.up ? was.get(x.up)?.el : null;
  const kin = [...now.values()].find((y) => y.up === x.up && y.row);
  const box = part || kin?.el.parentElement;
  if (!box?.isConnected || !onScreen(box.getBoundingClientRect())) return;
  const el = x.el;
  ghosts.add(el);
  for (const a of ['data-row', 'data-keep', 'data-key', 'tabindex', 'id']) el.removeAttribute(a);
  el.zbSig = null;
  el.inert = true;
  el.setAttribute('aria-hidden', 'true');
  el.classList.add('row-ghost');
  Object.assign(el.style, { width: `${x.rect.width}px`, height: `${x.rect.height}px` });
  box.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = `${x.rect.left - r.left}px`;
  el.style.top = `${x.rect.top - r.top}px`;
  rowPlays(el, { opacity: [1, 0] }, ms, 'linear', () => (ghosts.delete(el), el.remove()));
}
