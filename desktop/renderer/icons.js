// domek.sh – thin line icons (24 × 24 grid, 1.5 px stroke, currentColor) and the light / dark theme (021 e3).
// Loaded in <head> (before the page paints): applies the saved theme at once, so there is no flash of the wrong one.
// Also the screen shown when app.js cannot load (213, 224 – at the end), see there why it lives in this file.
// The icons are built with the DOM (createElementNS) – never innerHTML, never from data.
'use strict';

(function () {
  // a path string, or 'c:cx,cy,r' for a circle
  const P = {
    folder: ['M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z'],
    file: ['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5'],
    bug: ['M9 8a3 3 0 0 1 6 0', 'M8 9.5h8V14a4 4 0 0 1-8 0z', 'M12 11.5v6', 'M8 12.5H4.5', 'M16 12.5h3.5', 'M8.4 16.5l-2.9 2', 'M15.6 16.5l2.9 2', 'M8.3 9.6 6 7.5', 'M15.7 9.6 18 7.5'], // Report a bug
    // Feedback (a speech bubble with "!") and Request a feature (a light bulb)
    feedback: ['M20 11.5a7.5 7.5 0 0 1-10.9 6.7L4.5 19.5l1.2-4A7.5 7.5 0 1 1 20 11.5z', 'M12 8v3.8', 'M12 14.6v.2'],
    gift: ['M4.5 11h15v8.5a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1z', 'M3.5 7.5h17V11h-17z', 'M12 7.5v13', 'M12 7.5C10.5 4 6.5 3.6 7 6.1c.3 1.4 5 1.4 5 1.4z', 'M12 7.5c1.5-3.5 5.5-3.9 5-1.4-.3 1.4-5 1.4-5 1.4z'], // 176: What's new
    usage: ['M4 19.5h16', 'M7 16.5v-4', 'M12 16.5v-9', 'M17 16.5v-6'], // 184: tokens and cost
    idea: ['M9.5 18h5', 'M10.5 21h3', 'M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z'],
    chat: ['M20 11.5a7.5 7.5 0 0 1-10.9 6.7L4.5 19.5l1.2-4A7.5 7.5 0 1 1 20 11.5z'],
    terminal: ['M4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11A1.5 1.5 0 0 1 4.5 5z', 'M7 9.5l3 2.5-3 2.5', 'M12.5 15h4'],
    clock: ['c:12,12,8.5', 'M12 7.5V12l3 2'],
    webhook: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
    hand: ['M8 11V5.5a1.5 1.5 0 0 1 3 0V11', 'M11 10V4.5a1.5 1.5 0 0 1 3 0V10', 'M14 10V6a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-7 7h-.5a6 6 0 0 1-4.6-2.2L3.6 15a1.5 1.5 0 0 1 2.3-1.9L8 15'],
    edit: ['M4 20l1-4L16 5a2.1 2.1 0 0 1 3 3L8 19z', 'M14.5 6.5l3 3'],
    copy: ['M9.5 9h9A1.5 1.5 0 0 1 20 10.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 8 19.5v-9A1.5 1.5 0 0 1 9.5 9z', 'M16 9V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8'],
    trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12', 'M9 7V4.5h6V7'],
    play: ['M8 5.5v13l10.5-6.5z'],
    // an agent (task / run created over MCP)
    robot: ['M6.5 9h11A1.5 1.5 0 0 1 19 10.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 17.5v-7A1.5 1.5 0 0 1 6.5 9z', 'M12 9V6', 'c:12,4.8,1.2', 'c:9.5,13.5,1', 'c:14.5,13.5,1'],
    stop: ['M7.5 6.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z'],
    pause: ['M9 6v12', 'M15 6v12'],
    // Learn (a graduation cap)
    learn: ['M2.5 9.5L12 5l9.5 4.5L12 14z', 'M6.5 11.6v4.2c0 1.5 2.5 2.7 5.5 2.7s5.5-1.2 5.5-2.7v-4.2', 'M21.5 9.5v5'],
    skip: ['M6 6l8 6-8 6z', 'M18 6v12'],
    // a gear (the old rays-around-a-circle read as a sun / brightness – user 2026-12-14)
    settings: ['c:12,12,3', 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z'],
    inbox: ['M3 13l3-8h12l3 8v5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18z', 'M3 13h5l1.5 2.5h5L16 13h5'],
    bell: ['M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9', 'M10.3 21a1.94 1.94 0 0 0 3.4 0'],
    mail: ['M4.5 5.5h15A1.5 1.5 0 0 1 21 7v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17V7a1.5 1.5 0 0 1 1.5-1.5z', 'M3.5 7l8.5 6 8.5-6'],
    paperclip: ['M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9'],
    download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
    // dictation
    mic: ['M12 3.5a2.5 2.5 0 0 1 2.5 2.5v5.5a2.5 2.5 0 0 1-5 0V6A2.5 2.5 0 0 1 12 3.5z', 'M6.5 11a5.5 5.5 0 0 0 11 0', 'M12 16.5v4', 'M9 20.5h6'],
    external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
    // Connect phone, Share (iOS), Add to Home Screen
    phone: ['M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 16 21H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3z', 'M11 18h2'],
    share: ['M12 15V4', 'M8 7.5L12 4l4 3.5', 'M8 10H6.5A1.5 1.5 0 0 0 5 11.5v8A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-8a1.5 1.5 0 0 0-1.5-1.5H16'],
    'plus-square': ['M5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-13A1.5 1.5 0 0 1 5.5 4z', 'M12 8.5v7', 'M8.5 12h7'],
    'arrow-up': ['M12 19V5', 'M6 11l6-6 6 6'],
    'arrow-down': ['M12 5v14', 'M6 13l6 6 6-6'],
    'arrow-left': ['M19 12H5', 'M11 6l-6 6 6 6'],
    'arrow-right': ['M5 12h14', 'M13 6l6 6-6 6'],
    enter: ['M19 5v7a2 2 0 0 1-2 2H6', 'M10 10l-4 4 4 4'],
    check: ['M5 12.5l4.5 4.5L19 7.5'],
    warning: ['M10.3 4.7L2.9 17.5A2 2 0 0 0 4.6 20.5h14.8a2 2 0 0 0 1.7-3L13.7 4.7a2 2 0 0 0-3.4 0z', 'M12 9.5v4', 'M12 16.8v.2'],
    error: ['c:12,12,8.5', 'M9 9l6 6', 'M15 9l-6 6'],
    info: ['c:12,12,8.5', 'M12 11v5', 'M12 7.8v.2'],
    back: ['M15 5l-7 7 7 7'],
    'chevron-right': ['M9 5l7 7-7 7'],
    'chevron-down': ['M5 9l7 7 7-7'],
    menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
    grid: ['M5 3.5h4A1.5 1.5 0 0 1 10.5 5v4A1.5 1.5 0 0 1 9 10.5H5A1.5 1.5 0 0 1 3.5 9V5A1.5 1.5 0 0 1 5 3.5z', 'M15 3.5h4A1.5 1.5 0 0 1 20.5 5v4a1.5 1.5 0 0 1-1.5 1.5h-4A1.5 1.5 0 0 1 13.5 9V5A1.5 1.5 0 0 1 15 3.5z', 'M5 13.5h4a1.5 1.5 0 0 1 1.5 1.5v4A1.5 1.5 0 0 1 9 20.5H5A1.5 1.5 0 0 1 3.5 19v-4A1.5 1.5 0 0 1 5 13.5z', 'M15 13.5h4a1.5 1.5 0 0 1 1.5 1.5v4a1.5 1.5 0 0 1-1.5 1.5h-4a1.5 1.5 0 0 1-1.5-1.5v-4a1.5 1.5 0 0 1 1.5-1.5z'],
    plus: ['M12 5v14', 'M5 12h14'],
    minus: ['M5 12h14'],
    close: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
    refresh: ['M19.5 11a7.5 7.5 0 1 0-2.2 5.8', 'M20 4.5V11h-6.5'],
    undo: ['M4.5 11a7.5 7.5 0 1 1 2.2 5.8', 'M4 4.5V11h6.5'],
    sparkle: ['M12 3.5l1.7 5 5 1.7-5 1.7-1.7 5-1.7-5-5-1.7 5-1.7z', 'M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z'],
    asterisk: ['M12 3.5v17', 'M3.5 12h17', 'M6 6l12 12', 'M18 6L6 18'], // Claude Code in the left column
    more: ['M5.5 12h.01', 'M12 12h.01', 'M18.5 12h.01'],
    branch: ['c:7,18,2', 'c:7,6,2', 'c:17,6,2', 'M7 8v8', 'M17 8c0 5-10 3-10 8'],
    panel: ['M4.5 4.5h15A1.5 1.5 0 0 1 21 6v12a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18V6a1.5 1.5 0 0 1 1.5-1.5z', 'M15 4.5v15'],
    windows: ['M9 8.5h10A1.5 1.5 0 0 1 20.5 10v8a1.5 1.5 0 0 1-1.5 1.5H9A1.5 1.5 0 0 1 7.5 18v-8A1.5 1.5 0 0 1 9 8.5z', 'M4.5 15.5V6A1.5 1.5 0 0 1 6 4.5h10.5'],
    keyboard: ['M4.5 6h15A1.5 1.5 0 0 1 21 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 16.5v-9A1.5 1.5 0 0 1 4.5 6z', 'M7 10h.01M10.5 10h.01M14 10h.01M17 10h.01', 'M8 14h8'],
    running: ['c:12,12,8.5', 'M12 3.5a8.5 8.5 0 0 1 0 17'],
    loader: ['M12 3.5v3', 'M12 17.5v3', 'M3.5 12h3', 'M17.5 12h3', 'M6 6l2.1 2.1', 'M15.9 15.9L18 18', 'M6 18l2.1-2.1', 'M15.9 8.1L18 6'],
    sun: ['c:12,12,4', 'M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4'],
    moon: ['M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z'],
    monitor: ['M4.5 4.5h15A1.5 1.5 0 0 1 21 6v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 15V6a1.5 1.5 0 0 1 1.5-1.5z', 'M9 20.5h6', 'M12 16.5v4'],
    list: ['M5 7h14', 'M5 12h14', 'M5 17h9'],
    diff: ['M12 4.5v8', 'M8 8.5h8', 'M8 18.5h8'],
    search: ['c:11,11,6.5', 'M16 16l4 4'],
    bulb: ['M9 18h6', 'M10 21h4', 'M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z'],
    pen: ['M4 20l1-4L16 5a2.1 2.1 0 0 1 3 3L8 19z', 'M13 20h7'],
    upload: ['M12 20V9', 'M7 14l5-5 5 5', 'M5 4h14'],
    dot: ['c:12,12,4'],
    image: ['M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z', 'c:9,9,1.5', 'M20 15l-5-5L5 20'], // a picture
  };
  const NS = 'http://www.w3.org/2000/svg';
  /** icon('trash') → <svg class="ico">; opts: size (px), label (makes it an image with a name), cls. */
  function icon(name, opts) {
    const o = typeof opts === 'number' ? { size: opts } : opts || {};
    const size = o.size || 16;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('class', `ico ico-${name}${size >= 20 ? ' ico-20' : ''}${o.cls ? ` ${o.cls}` : ''}`);
    if (o.label) {
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', o.label);
    } else svg.setAttribute('aria-hidden', 'true');
    for (const d of P[name] || P.dot) {
      let el;
      if (d.startsWith('c:')) {
        const [cx, cy, r] = d.slice(2).split(',');
        el = document.createElementNS(NS, 'circle');
        el.setAttribute('cx', cx);
        el.setAttribute('cy', cy);
        el.setAttribute('r', r);
      } else {
        el = document.createElementNS(NS, 'path');
        el.setAttribute('d', d);
      }
      svg.append(el);
    }
    if (name === 'more') svg.style.strokeWidth = '2.6';
    if (name === 'play' || name === 'stop') svg.style.fill = 'currentColor';
    return svg;
  }
  icon.names = Object.keys(P);
  /** Static markup: <span data-icon="name"> gets its icon (index.html; once, at startup). */
  icon.hydrate = (root) => {
    for (const el of (root || document).querySelectorAll('[data-icon]')) {
      if (el.querySelector(':scope > svg.ico')) continue;
      el.prepend(icon(el.dataset.icon, { size: Number(el.dataset.iconSize) || 16 }));
    }
  };
  window.icon = icon;

  // ---------- the theme: auto (the system) · dark · light · a preset (250) ----------
  // A preset has a fixed base: data-theme = the base (every light / dark rule keeps working, the system's setting does
  // not matter) and data-palette = the preset, whose colours are in styles/13-palettes.css. `bg` = its --bg, for what
  // CSS cannot reach: the phone's status bar and the desktop window before the first paint.
  const KEY = 'zb.theme';
  const META = { dark: '#0b0c0e', light: '#ffffff' };
  const PRESETS = [
    { id: 'crimson', label: 'Crimson', base: 'dark', bg: '#0e0506' },
    { id: 'contrast', label: 'High contrast', base: 'dark', bg: '#000000' },
    { id: 'slate', label: 'Slate', base: 'dark', bg: '#1c1f26' },
  ];
  const presetOf = (m) => PRESETS.find((p) => p.id === m) || null;
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const get = () => {
    try {
      const v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' || presetOf(v) ? v : 'auto';
    } catch {
      return 'auto';
    }
  };
  // always 'light' or 'dark' – for a preset its base
  const effective = (m = get()) => (m === 'auto' ? (media && !media.matches ? 'light' : 'dark') : presetOf(m)?.base || m);
  const syncMeta = (m) => {
    // the phone's status bar (PWA): the two media-scoped metas of domek serve follow the system; a forced theme sets both
    for (const el of document.querySelectorAll('meta[name="theme-color"]')) {
      if (!el.dataset.orig) el.dataset.orig = el.getAttribute('content') || '';
      el.setAttribute('content', m === 'auto' ? el.dataset.orig : presetOf(m)?.bg || META[m]);
    }
  };
  function apply(m) {
    const root = document.documentElement;
    const p = presetOf(m);
    const base = p ? p.base : m;
    if (base === 'light' || base === 'dark') root.setAttribute('data-theme', base);
    else root.removeAttribute('data-theme');
    if (p) root.setAttribute('data-palette', p.id);
    else root.removeAttribute('data-palette');
    syncMeta(m);
    try {
      window.ccs?.setTheme?.(base, p?.bg)?.catch?.(() => {}); // the desktop app: nativeTheme + the window background
    } catch {}
  }
  window.zbTheme = {
    presets: PRESETS,
    get,
    effective,
    set(m) {
      try {
        if (m === 'auto') localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, m);
      } catch {}
      apply(m);
    },
  };
  apply(get());
  // the metas are in <head> after this script in domek serve – sync them once the document is parsed
  document.addEventListener('DOMContentLoaded', () => syncMeta(get()));
})();

// 213 / 224: never a blank page. app.js is an ES module: when one of its imports is missing or throws while loading, the
// browser runs none of it and the page stays empty. This plain script notices that – the module <script> fires "error",
// or the page finished loading and app.js never started (window.zbBooted, set first thing in app.js) – and shows a screen:
//   the server runs older code than these files (an update swapped them under a running 0.3.0: it answers 404 for
//     app/*.js) → "Restart" through its own restartApp API; the page comes back by itself once the new server answers
//   anything else (a new server, the desktop app's file://, offline) → "Reload"
// It lives in icons.js, not in a file of its own: domek serve 0.3.0 has a fixed list of page files, and of the plain
// scripts in index.html only icons.js is on it (test/old-server-update.test.js keeps it that way).
(function () {
  // a file every server since 213 serves and 0.3.0 does not (its list is fixed at start)
  const PROBE = 'app/ctx.js';
  const POLL_MS = 2000;
  // the old server notices the new code after two checks a minute apart; until then it refuses to restart
  const NOTICE_MS = 150000;
  const OLD_TEXT = 'The server still runs the previous version. Restart it to open the new one – live sessions sleep and wake up after it.';
  let shown = false;
  let why = '';
  let ui = null;

  const el = (tag, css, text) => {
    const e = document.createElement(tag);
    e.style.cssText = css;
    if (text) e.textContent = text;
    return e;
  };
  function draw() {
    const dark = window.zbTheme.effective() === 'dark';
    const c = dark ? { bg: '#0b0c0e', box: '#17181c', text: '#ececef', dim: '#9b9da6', code: '#1f2025' } : { bg: '#f4f5f7', box: '#ffffff', text: '#17181c', dim: '#5b5f69', code: '#eceef1' };
    const wrap = el('div', `position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:${c.bg};color:${c.text};font:15px/1.5 -apple-system,BlinkMacSystemFont,'Inter','Segoe UI',system-ui,sans-serif;padding:env(safe-area-inset-top) 16px env(safe-area-inset-bottom);box-sizing:border-box`);
    wrap.id = 'boot-fail';
    wrap.setAttribute('role', 'alertdialog');
    wrap.setAttribute('aria-labelledby', 'boot-fail-title');
    const box = el('div', `width:min(420px,100%);background:${c.box};border-radius:14px;padding:28px 24px 24px;box-sizing:border-box;box-shadow:0 12px 40px rgb(0 0 0 / .12)`);
    const h = el('h1', 'font-size:20px;font-weight:650;margin:0 0 8px');
    h.id = 'boot-fail-title';
    const p = el('p', `margin:0;color:${c.dim}`);
    p.setAttribute('role', 'status');
    const cmd = el('code', `display:none;margin:12px 0 0;padding:8px 10px;border-radius:8px;background:${c.code};color:${c.text};font:13px ui-monospace,'SF Mono',Menlo,monospace;word-break:break-word;user-select:all;-webkit-user-select:all`);
    const btn = el('button', 'min-height:44px;width:100%;margin:20px 0 0;background:#2563eb;color:#fff;border:0;border-radius:10px;padding:8px 18px;font-size:16px;font-weight:600;cursor:pointer');
    btn.type = 'button';
    box.append(h, p, cmd, btn);
    wrap.append(box);
    (document.body || document.documentElement).append(wrap);
    ui = { box, h, p, cmd, btn, dim: c.dim };
  }
  /** What the screen says now: text, a command to copy (or none), a button (or none). */
  function say(text, { command = '', button = '', busy = false, onclick = null } = {}) {
    ui.p.textContent = text;
    ui.cmd.textContent = command;
    ui.cmd.style.display = command ? 'block' : 'none';
    ui.btn.style.display = button ? '' : 'none';
    ui.btn.textContent = button;
    ui.btn.disabled = busy;
    ui.btn.style.opacity = busy ? '.6' : '';
    ui.btn.onclick = onclick;
  }

  // ---------- the page could not load, the server is fine (213) ----------
  function showReload() {
    // 153: offline, a part of the page this device has not saved yet – not an update; Reload once back online
    const offline = navigator.onLine === false;
    ui.h.textContent = offline ? 'You are offline' : `${document.title || 'domek.sh'} was updated`;
    say(offline ? 'Part of the page is not saved on this device yet. Reload when you are back online.' : 'Part of the page could not load – this usually happens right after an update. Reload to get the new version.', { button: 'Reload', onclick: reload });
    if (why) ui.box.append(el('p', `margin:14px 0 0;color:${ui.dim};font:12px ui-monospace,'SF Mono',Menlo,monospace;word-break:break-word`, why));
    ui.btn.focus();
  }
  // the service worker (domek serve) is asked for its newest script first, so a new cache is not missed; never
  // waits long for it – the page is reloaded within ~1.5 s either way
  async function reload() {
    try {
      const reg = await Promise.race([navigator.serviceWorker?.getRegistration?.(), new Promise((ok) => setTimeout(ok, 800))]);
      if (reg) await Promise.race([reg.update(), new Promise((ok) => setTimeout(ok, 700))]);
    } catch {}
    location.reload();
  }

  // ---------- an old server under the new files (224) ----------
  /** fetch that gives up after `ms` (a server that never answers). */
  async function get(url, opts, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal: ctl.signal, ...opts });
      return { status: r.status, body: opts ? await r.json().catch(() => null) : null };
    } catch {
      return { status: 0, body: null }; // no server
    } finally {
      clearTimeout(t);
    }
  }
  // the query keeps the service worker out: it answers only for addresses without one
  const probe = async (ms = 4000) => {
    const { status } = await get(`${PROBE}?boot=${Date.now()}`, null, ms);
    return status === 404 ? 'old' : status === 200 ? 'new' : status === 401 ? 'token' : 'down';
  };
  const call = async (name) => {
    const r = await get(`api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[]' }, 10000);
    return { status: r.status, result: r.body?.result ?? null };
  };
  const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const onComputer = () => say('Restart it on the computer that runs domek.sh: open domek.sh there and choose Restart, or stop the server and start it again. This page then opens by itself.', { command: 'domek serve' });

  function showOldServer() {
    ui.h.textContent = `${document.title || 'domek.sh'} was updated`;
    say(OLD_TEXT, { button: 'Restart', onclick: restart });
    ui.btn.focus();
    comeBack();
  }
  /** Until the new server answers – also one that restarted without the button (an auto-started serve does). */
  async function comeBack() {
    for (;;) {
      await wait(POLL_MS);
      const s = await probe();
      if (s === 'new' || s === 'token') return location.reload();
    }
  }
  async function restart() {
    say('Restarting…', { button: 'Restart', busy: true });
    for (let first = true, end = Date.now() + NOTICE_MS; ; first = false) {
      const { status, result: r } = await call('restartApp');
      if (status === 0) return say('Restarting… This page opens by itself.'); // it went down while answering
      if (r?.ok && r.kind === 'exit') return say('The server has stopped. Start it again on the computer that runs domek.sh – this page then opens by itself.', { command: 'domek serve' });
      if (r?.ok) return say('Restarting… This page opens by itself.');
      if (r?.command) return say('Restart the server on the computer that runs domek.sh – this page then opens by itself.', { command: r.command });
      // refused: either the server has not noticed the new code yet (ask again), or only the computer may do it
      const kind = r?.local ? (await call('snapshot')).result?.codeUpdate?.restart?.kind : null;
      if (Date.now() > end || (kind && kind !== 'respawn')) return onComputer();
      // the update was made by this very server: it waits for a restart from the computer, not for the new code
      if (first && r?.local && !kind && (await call('updateStatus')).result?.result) return onComputer();
      say('Restarting… The server first has to notice the new version – this can take up to 2 minutes.', { button: 'Restart', busy: true });
      await wait(POLL_MS);
    }
  }

  async function show() {
    if (shown || window.zbBooted) return;
    shown = true;
    const old = /^https?:$/.test(location.protocol) && navigator.onLine !== false && (await probe(2500)) === 'old';
    if (window.zbBooted) return;
    draw();
    if (old) showOldServer();
    else showReload();
  }
  window.addEventListener(
    'error',
    (e) => {
      if (window.zbBooted) return;
      const t = e.target;
      // a module that could not be fetched: the module <script> itself gets "error" (seen here in the capture phase)
      if (t && t.tagName === 'SCRIPT' && t.type === 'module') {
        why = 'A script of the page could not be loaded.';
        return show();
      }
      // a module that threw while loading: wait for "load" – app.js then has not started
      if (e.message) why = String(e.message).slice(0, 200);
    },
    true,
  );
  window.addEventListener('load', () => setTimeout(show, 0));
})();
