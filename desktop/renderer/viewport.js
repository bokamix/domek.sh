// One layout source for the phone's on-screen keyboard (034): the visible area (visualViewport) as CSS variables on
// <html> – --vvh (its height) and --vvt (its offsetTop: iOS scrolls the layout viewport under a focused field, the
// panels move with it so nothing is shifted twice) – and the class kb-open while a keyboard covers the bottom.
// The chat, the terminal and dialogs take top/height from these in style.css; nothing else measures the viewport.
// A classic script: the page gets window.zbViewport; the pure helper is loaded by the tests with node:vm.
(function (root) {
  const KB_MIN = 120; // px lost at the bottom that count as a keyboard (not the URL bar coming and going)

  /**
   * The next state from one measurement: `base` = the tallest visible height seen at this width (the height without
   * a keyboard – with interactive-widget=resizes-content Android shrinks the layout viewport too, so innerHeight
   * cannot be the reference). A new width (rotation, a resized window) starts over.
   */
  function measure(prev, { width, height, offsetTop = 0, layoutHeight = 0 }) {
    const h = Math.max(0, Math.round(height));
    const sameWidth = prev && Math.abs(prev.width - width) < 2;
    const base = Math.max(sameWidth ? prev.base : 0, h, sameWidth ? 0 : Math.round(layoutHeight || 0));
    const top = Math.max(0, Math.round(offsetTop));
    return { width, base, height: h, top, kb: base - h >= KB_MIN };
  }

  /**
   * a touch move that would zoom the page – a pinch (iOS: scale ≠ 1) or more than one finger – except in the
   * terminal (#termBody: touch-action none, its own scrolling). `inTerminal` = the target is inside it.
   */
  function zoomTouch({ touches = 1, scale, inTerminal = false } = {}) {
    if (inTerminal) return false;
    return touches > 1 || (typeof scale === 'number' && scale !== 1);
  }

  /** What the user agent says about the system. Safari 26 freezes the OS token (iOS 26 reads "OS 18_6"); the Safari
   *  version (Version/26.x) follows the OS but a home-screen app's UA may lack it – then ask the phone's Settings. */
  function uaInfo(ua = '') {
    const os = /OS (\d+)[_.](\d+)(?:[_.](\d+))? like Mac OS X/.exec(ua);
    const ver = /Version\/(\d+(?:\.\d+)*)/.exec(ua);
    return { os: os ? [os[1], os[2], os[3]].filter(Boolean).join('.') : '', safari: ver ? ver[1] : '' };
  }

  const SETTLE_MS = 150; // no finger and no document scroll for this long = the gesture (and iOS's rubber band) is over

  /**
   * 145: may the home-screen app scroll the document back to the top now? Only a phone in standalone (html.pwa-full,
   * a root taller than the viewport), only when it is scrolled, never with the keyboard up (iOS lifts the page for a
   * field), never while a finger is down and only once nothing moved for SETTLE_MS – a snap during a drag or the
   * rubber band was the jump of the Overview on the iPhone.
   */
  function snapBack({ full, narrow, scrollY, kbOpen, touching, idleMs }) {
    return !!full && !!narrow && scrollY > 0 && !kbOpen && !touching && idleMs >= SETTLE_MS;
  }

  /** 145: a short "who" from a stack – the first frame outside viewport.js, as file:line (function) – no content. */
  function caller(stack = '') {
    for (const line of String(stack).split('\n').slice(1)) {
      if (/viewport\.js/.test(line)) continue;
      // V8: "    at fn (https://h/app.js:618:20)" · WebKit: "fn@https://h/app.js:618:20"
      const t = line.trim();
      const m = /([^\s/()@]+\.js):(\d+)(?::\d+)?\)?$/.exec(t);
      if (!m) continue;
      const fn = (/^at\s+(\S+)\s+\(/.exec(t) || /^([^@\s]+)@/.exec(t) || [])[1] || '';
      return `${m[1]}:${m[2]}${fn ? ` ${fn}` : ''}`;
    }
    return '';
  }

  /** 145: one line of the scroll log – "12:03:04.512 main-set 504→0 h 2575 · app.js:618 selectProject · finger". */
  function scrollLine(e = {}) {
    const d = new Date(e.at || 0);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
    const move = e.from != null && e.to != null ? ` ${e.from}→${e.to}` : e.to != null ? ` →${e.to}` : '';
    const hgt = e.h0 != null && e.h != null && e.h0 !== e.h ? ` h ${e.h0}→${e.h}` : e.h != null ? ` h ${e.h}` : '';
    return `${time} ${e.what || '?'}${move}${hgt}${e.n > 1 ? ` ×${e.n}` : ''}${e.by ? ` · ${e.by}` : ''}${e.touch ? ' · finger' : ''}`;
  }

  const api = { measure, zoomTouch, KB_MIN, uaInfo, snapBack, caller, scrollLine, SETTLE_MS };
  root.zbViewport = api;
  if (typeof document === 'undefined' || !root.addEventListener) return;

  // ---- 145: the scroll log (Settings → Diagnostics) – every programmatic change of #main's / the document's scroll
  // and every move of the document, with who did it and whether a finger was down. Numbers and labels only. Kept in
  // sessionStorage so a reload (it looks exactly like a jump to the top) shows up as a new "start" after the old lines.
  const LOG_KEY = 'zb.scrollLog';
  const LOG_MAX = 120;
  const clock = () => Math.round(root.performance?.now?.() || 0);
  let slog = [];
  try { slog = JSON.parse(root.sessionStorage?.getItem(LOG_KEY) || '[]'); } catch {}
  if (!Array.isArray(slog)) slog = [];
  let saveT = 0;
  const saveLog = () => { saveT = 0; try { root.sessionStorage?.setItem(LOG_KEY, JSON.stringify(slog)); } catch {} };
  const touch = { n: 0, at: 0 }; // fingers down, the last touch event (a touchend on a node removed by a re-render may never come)
  const touching = () => touch.n > 0 && clock() - touch.at < 4000;
  function noteScroll(what, info = {}) {
    const e = { at: Date.now(), t: clock(), what, ...info, touch: touching() };
    const last = slog[slog.length - 1];
    // a stream of document moves (rubber band, momentum) is one line: from the first value to the last
    if (what === 'doc-scroll' && last?.what === 'doc-scroll' && e.t - last.t < 400 && e.t >= last.t) {
      last.to = e.to;
      last.t = e.t;
      last.n = (last.n || 1) + 1;
      last.touch = last.touch || e.touch;
    } else {
      slog.push(e);
      if (slog.length > LOG_MAX) slog.splice(0, slog.length - LOG_MAX);
    }
    if (!saveT) saveT = setTimeout(saveLog, 500);
  }
  api.noteScroll = noteScroll;
  api.scrollLog = () => slog.map((e) => ({ ...e }));
  api.clearScrollLog = () => { slog = []; saveLog(); };
  {
    const nav = root.performance?.getEntriesByType?.('navigation')?.[0];
    noteScroll('start', { by: nav?.type || 'navigate', to: Math.round(root.scrollY || 0) });
  }
  // #main (the Overview) – a write to its scrollTop / scrollTo from code is logged with the caller
  const mainEl = document.getElementById('main');
  const stDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  let progAt = 0; // the last programmatic write (a scroll event right after it is not a "jump")
  if (mainEl && stDesc?.set && stDesc.get) {
    Object.defineProperty(mainEl, 'scrollTop', {
      configurable: true,
      get() { return stDesc.get.call(this); },
      set(v) {
        const from = Math.round(stDesc.get.call(this));
        stDesc.set.call(this, v);
        const to = Math.round(stDesc.get.call(this));
        if (from !== to) (progAt = clock()), noteScroll('main-set', { from, to, by: caller(new Error().stack) });
      },
    });
    for (const k of ['scrollTo', 'scrollBy', 'scroll']) {
      const orig = mainEl[k];
      if (typeof orig !== 'function') continue;
      mainEl[k] = function (...a) {
        const from = Math.round(stDesc.get.call(mainEl));
        const r = orig.apply(this, a);
        progAt = clock();
        noteScroll(`main-${k}`, { from, by: caller(new Error().stack) });
        return r;
      };
    }
    // a big step in one scroll event without a finger and without code behind it – the "jump" to look for
    let lastTop = Math.round(stDesc.get.call(mainEl));
    mainEl.addEventListener('scroll', () => {
      const top = Math.round(stDesc.get.call(mainEl));
      if (Math.abs(top - lastTop) > 150 && !touching() && clock() - progAt > 150) noteScroll('main-jump', { from: lastTop, to: top, h: mainEl.scrollHeight });
      lastTop = top;
    }, { passive: true });
  }
  // scrollIntoView / focus move every scrolled ancestor – the document too: logged when #main or the page moved
  // (not in the desktop app: no touch, no Diagnostics scroll log there – no extra layout per focus)
  const electron = /Electron/.test(root.navigator?.userAgent || '');
  for (const [proto, k] of electron ? [] : [[Element.prototype, 'scrollIntoView'], [root.HTMLElement?.prototype, 'focus']]) {
    const orig = proto?.[k];
    if (typeof orig !== 'function') continue;
    proto[k] = function (...a) {
      const y0 = Math.round(root.scrollY || 0);
      const m0 = mainEl && stDesc?.get ? Math.round(stDesc.get.call(mainEl)) : 0;
      const r = orig.apply(this, a);
      const y1 = Math.round(root.scrollY || 0);
      const m1 = mainEl && stDesc?.get ? Math.round(stDesc.get.call(mainEl)) : 0;
      if (y1 !== y0) noteScroll(`doc-${k}`, { from: y0, to: y1, by: caller(new Error().stack) });
      if (m1 !== m0) (progAt = clock()), noteScroll(`main-${k}`, { from: m0, to: m1, by: caller(new Error().stack) });
      return r;
    };
  }
  const origTo = root.scrollTo;
  {
    if (typeof origTo === 'function')
      root.scrollTo = function (...a) {
        const from = Math.round(root.scrollY || 0);
        const r = origTo.apply(this, a);
        noteScroll('doc-scrollTo', { from, to: Math.round(root.scrollY || 0), by: caller(new Error().stack) });
        return r;
      };
  }

  // no zoom on a phone (web/PWA only – Electron has no touch and its own zoom). iOS Safari ignores
  // user-scalable=no and maximum-scale for a pinch: its gesture* events and a two-finger touchmove are cancelled here.
  if (!/Electron/.test(root.navigator?.userAgent || '')) {
    const stop = (e) => { if (e.cancelable !== false) e.preventDefault(); };
    for (const t of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(t, stop, { passive: false });
    document.addEventListener(
      'touchmove',
      (e) => {
        const inTerminal = !!e.target?.closest?.('#termBody');
        if (zoomTouch({ touches: e.touches?.length || 1, scale: e.scale, inTerminal })) stop(e);
      },
      { passive: false },
    );
  }

  const vv = root.visualViewport;
  const de = document.documentElement;
  let st = null;
  let raf = 0;
  let settle = 0;
  const before = new Set(); // called before the new size applies (remember "was at the bottom")
  const after = new Set(); // called once it applied (layout is up to date)
  const settled = new Set(); // called ~120 ms after the last change (the expensive things: xterm fit)

  const standalone = () => root.navigator?.standalone === true || !!root.matchMedia?.('(display-mode: standalone)').matches;

  // an iPhone home-screen app on iOS 26 starts with a layout viewport shorter than the screen by the top safe
  // area (inner 844 · screen 912 · safe top 68): an empty band under the tab bar. A page as tall as the screen
  // (html, body 100vh – style.css html.pwa-full, phones only) fills it; tried on a device against min-height lvh,
  // 100lvh, a nudge after start and shifting the fixed layers down (e1: iOS clips below 844) – this one won (e2, "A").
  // Only in standalone: Safari's toolbars and the desktop app stay as they were. The e1/e2 switches are gone – their
  // stored choices are dropped once.
  try { root.localStorage?.removeItem('zb.pwaGapFix'); root.localStorage?.removeItem('zb.pwaExp'); } catch {}
  const full = standalone();
  if (full) de.classList.add('pwa-full');
  // a timeline of innerHeight since the page started (iOS was reported to grow the viewport ~0.4–0.9 s after launch)
  const now = () => Math.round(root.performance?.now?.() || 0);
  const heights = [];
  function noteHeight() {
    const h = root.innerHeight;
    if (heights.length && heights[heights.length - 1].h === h) return;
    if (heights.length < 8) heights.push({ h, t: now() });
  }
  noteHeight();
  api.heights = () => heights.slice();
  // a root taller than a viewport iOS did not grow could still be scrolled (body's overflow: hidden does not stop a
  // script or, on iOS, a finger): the page goes back to the top – the keyboard's own scrolling is left alone
  const narrow = () => !!root.matchMedia?.('(max-width: 600px)').matches; // style.css: html.pwa-full is phone-only
  // 145: not on every scroll event any more – a snap while a finger drags #main or iOS rubber-bands the page was the
  // Overview's jump. Fingers are counted (touches.length, a timeout covers a lost touchend); the snap waits until the
  // finger is up and nothing moved for SETTLE_MS (momentum and the rubber band end first).
  let lastMove = 0;
  let snapT = 0;
  const planTop = (why) => {
    clearTimeout(snapT);
    snapT = setTimeout(() => toTop(why), SETTLE_MS + 10);
  };
  function toTop(why) {
    const y = root.scrollY || 0;
    if (!(y > 0)) return;
    const idleMs = clock() - lastMove;
    const ok = snapBack({ full, narrow: narrow(), scrollY: y, kbOpen: de.classList.contains('kb-open'), touching: touching(), idleMs });
    if (!ok) {
      // a finger or a move: look again (a touchend lost with a re-rendered node ends touching() after 4 s)
      if (full && narrow() && !de.classList.contains('kb-open')) planTop(why);
      return;
    }
    origTo.call(root, 0, 0);
    noteScroll('toTop', { from: Math.round(y), to: Math.round(root.scrollY || 0), by: why });
  }
  const onTouch = (e) => {
    touch.n = e.touches ? e.touches.length : 0;
    touch.at = clock();
    lastMove = touch.at;
    if (!touch.n && (root.scrollY || 0) > 0) planTop('touchend');
  };
  for (const t of ['touchstart', 'touchend', 'touchcancel']) document.addEventListener(t, onTouch, { passive: true, capture: true });
  document.addEventListener('touchmove', (e) => ((touch.n = e.touches ? e.touches.length : touch.n), (touch.at = lastMove = clock())), { passive: true, capture: true });
  root.addEventListener('scroll', () => {
    lastMove = clock();
    const y = Math.round(root.scrollY || 0);
    noteScroll('doc-scroll', { to: y });
    if (full && y > 0) planTop('scroll');
  }, { passive: true });
  // #main's own momentum counts as a move too (a scroll event does not bubble – capture sees it)
  document.addEventListener('scroll', () => (lastMove = clock()), { passive: true, capture: true });
  // a few late looks at the height (iOS may grow it without a resize event reaching us)
  for (const ms of [250, 600, 1200, 2500]) setTimeout(() => { noteHeight(); update(); }, ms);

  function apply() {
    raf = 0;
    noteHeight();
    const next = measure(st, { width: root.innerWidth, height: vv ? vv.height : root.innerHeight, offsetTop: vv ? vv.offsetTop : 0, layoutHeight: de.clientHeight });
    const changed = !st || next.height !== st.height || next.top !== st.top || next.kb !== st.kb || next.width !== st.width;
    if (!changed) return;
    for (const f of before) try { f(next, st); } catch {}
    const was = st;
    st = next;
    de.style.setProperty('--vvh', `${next.height}px`);
    de.style.setProperty('--vvt', `${next.top}px`);
    de.classList.toggle('kb-open', next.kb);
    if (was?.kb && !next.kb) planTop('keyboard'); // the keyboard went away: iOS may leave the page scrolled by what it lifted
    // a window of the app (chat / terminal) is fixed to the visible area – the document itself never scrolls then
    const sc = document.scrollingElement;
    if (sc && sc.scrollTop && de.classList.contains('session-open')) {
      const from = Math.round(sc.scrollTop);
      sc.scrollTop = 0;
      noteScroll('doc-reset', { from, to: 0, by: 'session-open' });
    }
    for (const f of after) try { f(next); } catch {}
    clearTimeout(settle);
    settle = setTimeout(() => { for (const f of settled) try { f(st); } catch {} }, 120);
  }
  /** Measure on the next frame (several events of one keyboard animation → one layout). */
  function update() {
    if (!raf) raf = root.requestAnimationFrame(apply);
  }
  api.update = update;
  api.now = () => { if (raf) root.cancelAnimationFrame(raf); apply(); };
  api.state = () => st;
  api.standalone = standalone;
  api.on = (kind, f) => ({ before, after, settled })[kind].add(f);
  vv?.addEventListener('resize', update);
  vv?.addEventListener('scroll', update);
  root.addEventListener('resize', update);
  root.addEventListener('orientationchange', update);
  // the safe-area insets may resolve after this script without a resize – measure again then
  root.addEventListener('load', update);
  root.addEventListener('pageshow', update);
  apply();
})(typeof window !== 'undefined' ? window : globalThis);
