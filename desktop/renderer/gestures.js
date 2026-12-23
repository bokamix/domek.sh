// Pure helpers for the swipe gestures on a phone (domek serve / PWA, no DOM): which way a drag goes, whether it
// started at the left edge, whether letting go completes it. A classic script – the page gets window.ccsGestures;
// the tests load it with node:vm. The DOM side (drawer, back from a panel, history) lives in app.js.
(function (root) {
  const SLOP = 10; // px before the direction is decided
  // px from the left edge (after the safe area) that start a "back" / "open the drawer" swipe. 32, not 24 (017 e2):
  // a thumb's first contact on a real iPhone often lands 20–35 px in, and a standalone PWA has no system back
  // gesture of its own to collide with
  const EDGE = 32;
  const RATIO = 1 / 3; // dragged this part of the width → completes
  const FLICK = 0.5; // px/ms (500 px/s): a quick flick completes even when short
  const WINDOW = 100; // ms of samples the release velocity is measured over

  /** First ~10 px of a drag → 'x' (sideways), 'y' (scrolling) or null (not decided yet). Ties go to 'y'. */
  function axisLock(dx, dy, slop = SLOP) {
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    if (Math.max(ax, ay) < slop) return null;
    return ax > ay ? 'x' : 'y';
  }

  /**
   * The direction of a drag that started at the left edge (074): a thumb sweeping in from the edge moves in an arc –
   * its first few px often go more down than sideways. 'x' once it went 6 px sideways (either way) at up to ~63° from
   * the horizontal; 'y' only after 20 px of a steeper drag; null until then.
   */
  function edgeLock(dx, dy) {
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    if (ax >= 6 && ax >= ay / 2) return 'x';
    if (ay >= 2 * SLOP) return 'y';
    return null;
  }

  /** A touch at x (CSS px from the left of the viewport) is at the left edge: within the band after the safe area. */
  function isEdge(x, insetLeft = 0, band = EDGE) {
    const inset = Number.isFinite(insetLeft) && insetLeft > 0 ? insetLeft : 0;
    return x >= 0 && x <= inset + band;
  }

  /**
   * Release velocity in px/ms from samples [{ x, t }] (t in ms, oldest first): the movement over the last
   * `win` ms. Positive = to the right. 0 with fewer than two samples or no time passed.
   */
  function velocity(samples, win = WINDOW) {
    if (!samples || samples.length < 2) return 0;
    const last = samples[samples.length - 1];
    let first = samples[0];
    for (let i = samples.length - 2; i >= 0; i--) {
      if (last.t - samples[i].t > win) break;
      first = samples[i];
    }
    const dt = last.t - first.t;
    return dt > 0 ? (last.x - first.x) / dt : 0;
  }

  /**
   * Letting go completes the gesture? dist = px moved in the gesture's direction (>= 0), width = the full
   * travel (panel / drawer width), vel = px/ms in the gesture's direction (positive = towards completing).
   * A flick decides by itself (forward → yes, back → no); otherwise past 1/3 of the width.
   */
  function shouldComplete(dist, width, vel = 0, opts = {}) {
    const ratio = opts.ratio ?? RATIO;
    const flick = opts.flick ?? FLICK;
    if (vel >= flick && dist > 0) return true;
    if (vel <= -flick) return false;
    return width > 0 && dist >= width * ratio;
  }

  /** Keep a drag offset within [min, max]. */
  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  /** Records touch samples and keeps only the recent ones (enough for velocity()). */
  function tracker(win = WINDOW) {
    const s = [];
    return {
      add(x, t) {
        s.push({ x, t });
        while (s.length > 2 && t - s[0].t > win * 2) s.shift();
      },
      velocity: () => velocity(s, win),
      /** At the moment of letting go: a finger that stood still before it lifted throws nothing. */
      release: (t) => (s.length && t - s[s.length - 1].t > win ? 0 : velocity(s, win)),
      samples: s,
    };
  }

  /**
   * Every layer app.js's openLayers() can put over the project page, with where a swipe to the right that opens the
   * drawer may start on it (074): 'edge' = only in the left band (the layer has its own sideways drags: the terminal
   * scrolls, Messages selects text, a file's code scrolls sideways); 'anywhere' = from anywhere too, minus fields and
   * sideways scrollers (like the project page). There is no back swipe (061, 074): Back is the ‹ in the header.
   * A new window = a new row here (test/gestures.test.js fails on a layer of openLayers() that is missing).
   */
  const LAYERS = {
    allp: 'anywhere', // All projects (026)
    rpanel: 'anywhere', // Files · Changes · Automations panel
    detail: 'anywhere', // a run, an automation's window (069 J), Context (070 M2)
    fview: 'edge', // a file's preview: code scrolls sideways
    inbox: 'anywhere',
    term: 'edge', // Terminal: xterm scrolls on touch
    chat: 'edge', // Messages: text selection
    sub: 'edge', // a subagent's view over Messages (047)
    upd: 'anywhere', // the update popover
    asst: 'edge', // 210 e3: the Assistant's sheet (fields, its own drag down) – the edge opens the drawer, the sheet goes
    modal: 'edge', // a dialog (fields, lists): the drawer opens above it
  };

  /**
   * What a one-finger touch starting here may become (061, 074): 'open' (the drawer), 'close' (the drawer) or null –
   * never "back". top = the top layer (null = the project page, 'drawer' = the drawer is open); edge = in the band;
   * nearEdge = in the narrow 16 px band (a text field reaching into the band keeps a drag that starts on it, except
   * right at the edge); field = the touch is on a text field; anywhere = the layer lets the drawer open from anywhere
   * (LAYERS) and the touch is not on something that keeps it; onPage = on the project page (same, for no layer).
   * The left edge opens the drawer over every window and dialog – Back is the ‹ in its header.
   */
  function swipeKind({ top = null, edge = false, nearEdge = false, field = false, anywhere = false, onPage = false } = {}) {
    if (top === 'drawer') return 'close';
    if (!top) return edge || onPage ? 'open' : null;
    if (edge && (!field || nearEdge)) return 'open';
    return anywhere && LAYERS[top] === 'anywhere' ? 'open' : null;
  }

  /**
   * Where the drawer is while a finger drags it: px of it on screen (0 = closed, width = open). dir 1 = opening,
   * -1 = closing; dx = the finger's movement since the touch began; from = the dx the drawer started following at
   * (0 when it followed from the first pixel; the direction lock otherwise) – the drawer moves exactly as the finger
   * does after that, never jumps.
   */
  function drawerPos(dir, dx, width, from = 0) {
    return clamp((dir > 0 ? 0 : width) + dx - from, 0, width);
  }

  /** Dragged `over` px past the end: how far the thing still gives (a rubber band, never more than `max` px). */
  function rubber(over, max = 28) {
    return over > 0 ? max * (1 - Math.exp(-over / (max * 2))) : 0;
  }

  const SPRING_FREQ = 0.022; // rad/ms: about a quarter of a second to the target
  const SPRING_DAMP = 0.84; // < 1: a light touch past the target and back
  const SPRING_MS = 460; // never longer than this
  const SPRING_VEL = 4; // px/ms: a faster flick adds nothing
  /**
   * 252: a spring from where the finger let go to where the thing settles, starting at the finger's own speed – the
   * movement goes on, it does not start again. from / to in px, vel = px/ms (signed, the way `from` grows), step = ms
   * between two frames, over = px it may go past the target. → { ms, pos: [px, …] }: the position every `step` ms, first
   * = from, last = to; for element.animate() with even frames.
   */
  function spring(from, to, vel = 0, { step = 1000 / 120, over = 24 } = {}) {
    const x0 = from - to;
    const v = clamp(Number.isFinite(vel) ? vel : 0, -SPRING_VEL, SPRING_VEL);
    if (Math.abs(x0) < 0.5 && Math.abs(v) < 0.05) return { ms: 0, pos: [to] };
    const decay = SPRING_FREQ * SPRING_DAMP;
    const wd = SPRING_FREQ * Math.sqrt(1 - SPRING_DAMP * SPRING_DAMP);
    const b = (v + decay * x0) / wd;
    const side = x0 ? Math.sign(x0) : -Math.sign(v); // the side it comes from; the other one is "past the target"
    const at = (t) => {
      const x = Math.exp(-decay * t) * (x0 * Math.cos(wd * t) + b * Math.sin(wd * t));
      return x * side < 0 ? -side * over * (1 - Math.exp(-Math.abs(x) / over)) : x;
    };
    // the end: from here on it stays within half a pixel
    const n = Math.ceil(SPRING_MS / step);
    let last = 1;
    for (let i = 1; i <= n; i++) if (Math.abs(at(i * step)) >= 0.5) last = Math.min(n, i + 1);
    const pos = [from];
    for (let i = 1; i < last; i++) pos.push(to + at(i * step));
    pos.push(to);
    return { ms: Math.round(last * step), pos };
  }

  const g = { axisLock, edgeLock, isEdge, velocity, shouldComplete, clamp, tracker, swipeKind, drawerPos, rubber, spring, LAYERS, SLOP, EDGE, RATIO, FLICK };
  if (typeof module === 'object' && module.exports) module.exports = g;
  root.ccsGestures = g;
})(typeof window !== 'undefined' ? window : globalThis);
