// 176: What's new – the CHANGELOG.md of the installed copy (src/whats-new.js, window.ccs.whatsNew()) as a sheet:
// a hero with the version you are on, the changes of that version as cards grouped by kind (New / Improved / Fixed …),
// "Coming next" (a developer's clone only) and the earlier versions folded underneath. Built with the DOM only –
// the changelog's inline marks arrive as tokens (text / code / b / em / link) and never become HTML.
// When it opens by itself: once after the app runs a newer version than the one last seen on this device. A fresh
// install gets only the dot on the button (zb.whatsNewBase marks its first version). app.js hooks it in:
// zbWhatsNew.init(ctx) once, check() at start (and after an update), open() from the menu / the "updated to X" chip.
'use strict';

(function () {
  const SEEN = 'zb.whatsNewSeen'; // the last version whose notes this device opened
  const BASE = 'zb.whatsNewBase'; // the version a fresh install started with – no automatic opening for it
  const CHANGELOG_URL = 'https://github.com/bokamix/domek.sh/blob/main/CHANGELOG.md';
  const ls = {
    get: (k) => {
      try {
        return localStorage.getItem(k);
      } catch {
        return null;
      }
    },
    set: (k, v) => {
      try {
        localStorage.setItem(k, v);
      } catch {}
    },
  };
  // was this device used before this file existed? (read before app.js writes its own keys on this start)
  const hadState = ['zb.tabs', 'zb.onboarded', 'zb.theme', 'zb.autoUpdatedSeen', 'zb.rpanel'].some((k) => ls.get(k) != null);

  // kind → [label, icon, css modifier]
  const KIND = {
    added: ['New', 'plus', 'add'],
    changed: ['Improved', 'sparkle', 'chg'],
    fixed: ['Fixed', 'check', 'fix'],
    security: ['Security', 'warning', 'sec'],
    removed: ['Removed', 'trash', 'rem'],
    deprecated: ['Deprecated', 'clock', 'dep'],
    notes: ['Notes', 'info', 'note'],
    other: [null, 'dot', 'note'],
  };
  const kindOf = (s) => KIND[s.kind] || KIND.other;
  const label = (s) => kindOf(s)[0] || s.title || 'Notes';

  let C = null; // ctx from app.js: h, I, openModal, closeModal, reduceMotion, isPhone, canAutoOpen, onDot
  let data = null;
  let loading = null;
  let dot = false;
  let waitTimer = null;

  function cmpVer(a, b) {
    const re = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;
    const x = re.exec(String(a || ''));
    const y = re.exec(String(b || ''));
    if (!x || !y) return null;
    for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
    if (x[4] && !y[4]) return -1;
    if (!x[4] && y[4]) return 1;
    return String(x[4] || '').localeCompare(String(y[4] || ''));
  }
  function niceDate(iso) {
    if (!iso) return '';
    const d = new Date(`${iso}T12:00:00`);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  }
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  async function load(force = false) {
    if (data && !force) return data;
    if (loading) return loading;
    if (!window.ccs?.whatsNew) return null; // an older server under a newer page
    loading = (async () => {
      try {
        const r = await window.ccs.whatsNew();
        if (r?.ok) data = r;
      } catch {}
      loading = null;
      return data;
    })();
    return loading;
  }

  function setDot(on) {
    dot = !!on;
    try {
      C?.onDot?.(dot);
    } catch {}
  }

  // ---------- rendering ----------
  /** Tokens from src/whats-new.js → DOM nodes (text nodes, <code>, <b>, <em>, <a> to http(s) only). */
  function rich(tokens) {
    const { h } = C;
    return (Array.isArray(tokens) ? tokens : []).map((t) => {
      if (!t || typeof t.v !== 'string') return null;
      if (t.t === 'code') return h('code', {}, t.v);
      if (t.t === 'b') return h('b', {}, t.v);
      if (t.t === 'em') return h('em', {}, t.v);
      if (t.t === 'link' && /^https?:\/\//i.test(t.href || '')) return h('a', { href: t.href, target: '_blank', rel: 'noopener noreferrer' }, t.v);
      return t.v;
    });
  }

  let cardN = 0; // the stagger of the entrance (only the cards visible first)
  function card(item, mod) {
    const { h } = C;
    const i = cardN++;
    const el = h('li', { class: `wn-card wn-k-${mod}` }, item.title ? h('h4', { class: 'wn-card-title' }, item.title) : null, item.text?.length ? h('p', { class: 'wn-card-text' }, rich(item.text)) : null);
    el.style.setProperty('--i', String(Math.min(i, 12)));
    return el;
  }
  function section(s) {
    const { h, I } = C;
    const [, ic, mod] = kindOf(s);
    return h(
      'section',
      { class: `wn-sec wn-k-${mod}` },
      h('h3', { class: 'wn-sec-head' }, h('span', { class: 'wn-sec-ic', 'aria-hidden': 'true' }, I(ic, 14)), h('span', {}, label(s)), h('span', { class: 'wn-sec-n' }, String(s.items.length))),
      h('ul', { class: 'wn-cards' }, s.items.map((it) => card(it, mod))),
    );
  }
  function counts(v) {
    const { h } = C;
    return h(
      'div',
      { class: 'wn-counts' },
      v.sections.map((s) => {
        const [, , mod] = kindOf(s);
        return h('span', { class: `wn-count wn-k-${mod}` }, h('i', { class: 'wn-count-dot' }), `${s.items.length} ${label(s).toLowerCase()}`);
      }),
    );
  }
  function hero(v, d) {
    const { h, I } = C;
    const cur = d.current;
    const isCur = v && v.version === cur;
    const title = v ? `domek.sh ${v.version}` : `domek.sh ${cur || ''}`.trim();
    const pills = [
      cur ? h('span', { class: 'wn-pill wn-pill-on' }, I('check', 13), `You're on ${cur}`) : null,
      d.dev ? h('span', { class: 'wn-pill wn-pill-dev', title: 'A developer copy (a git branch) – the notes of the next release show under Coming next' }, I('branch', 13), 'Development build') : null,
    ];
    const sub = v?.date ? `${isCur ? 'Released' : 'The newest release'} · ${niceDate(v.date)}` : isCur ? '' : v ? 'The newest release' : 'No release notes for this version yet';
    return h(
      'header',
      { class: 'wn-hero' },
      h('div', { class: 'wn-hero-glow', 'aria-hidden': 'true' }),
      h('div', { class: 'wn-eyebrow' }, I('sparkle', 14), "What's new"),
      h('h1', { class: 'wn-hero-title' }, title),
      sub ? h('div', { class: 'wn-hero-sub' }, sub) : null,
      h('div', { class: 'wn-pills' }, pills),
      v ? counts(v) : null,
    );
  }
  function older(v) {
    const { h, I } = C;
    const n = v.sections.reduce((a, s) => a + s.items.length, 0);
    const body = h('div', { class: 'wn-old-body' });
    const el = h(
      'details',
      { class: 'wn-old' },
      h('summary', { class: 'wn-old-sum' }, h('span', { class: 'wn-old-ver' }, v.version), v.date ? h('span', { class: 'wn-old-date' }, niceDate(v.date)) : null, h('span', { class: 'wn-old-n' }, plural(n, 'change')), h('span', { class: 'wn-old-chev', 'aria-hidden': 'true' }, I('back', 14))),
      body,
    );
    // filled on the first opening (cards animate in then)
    el.addEventListener('toggle', () => {
      if (el.open && !body.childNodes.length) {
        cardN = 0;
        body.append(...v.sections.map(section));
      }
    });
    return el;
  }
  function next(v) {
    const { h, I } = C;
    const n = v.sections.reduce((a, s) => a + s.items.length, 0);
    const body = h('div', { class: 'wn-old-body' });
    const el = h(
      'details',
      { class: 'wn-old wn-next' },
      h('summary', { class: 'wn-old-sum' }, h('span', { class: 'wn-next-ic', 'aria-hidden': 'true' }, I('loader', 14)), h('span', { class: 'wn-old-ver' }, 'Coming next'), h('span', { class: 'wn-old-date' }, 'not released yet'), h('span', { class: 'wn-old-n' }, plural(n, 'change')), h('span', { class: 'wn-old-chev', 'aria-hidden': 'true' }, I('back', 14))),
      body,
    );
    el.addEventListener('toggle', () => {
      if (el.open && !body.childNodes.length) {
        cardN = 0;
        body.append(...v.sections.map(section));
      }
    });
    return el;
  }

  /**
   * The version on top: the newest one when it is newer than the running one (updated, not restarted yet – the notes
   * of what was just installed), else the running one's notes, else the newest.
   */
  function heroOf(d) {
    const list = d.versions || [];
    const newest = list[0] || null;
    if (newest && d.current && (cmpVer(newest.version, d.current) ?? 0) > 0) return newest;
    return list.find((v) => v.version === d.current) || newest;
  }
  /** What "seen" means after opening: the newer of the running version and the one shown on top. */
  function seenOf(d) {
    const top = heroOf(d)?.version;
    if (!d.current) return top || null;
    return top && (cmpVer(top, d.current) ?? 0) > 0 ? top : d.current;
  }

  /** The whole sheet's content for the data (a node – the container may change later). */
  function view(d) {
    const { h } = C;
    cardN = 0;
    const list = d.versions || [];
    const main = heroOf(d);
    const rest = list.filter((v) => v !== main);
    return h(
      'div',
      { class: 'wn' },
      hero(main, d),
      d.next ? next(d.next) : null,
      main ? h('div', { class: 'wn-main' }, main.sections.map(section)) : h('p', { class: 'wn-empty' }, 'The release notes are not in this copy (CHANGELOG.md is missing).'),
      rest.length ? h('div', { class: 'wn-older' }, h('h2', { class: 'wn-older-title' }, 'Earlier versions'), rest.map(older)) : null,
      h('div', { class: 'wn-foot' }, h('a', { href: CHANGELOG_URL, target: '_blank', rel: 'noopener noreferrer', class: 'wn-foot-link' }, 'Full changelog on GitHub')),
    );
  }

  function sheet(content) {
    const { h, I } = C;
    return h(
      'div',
      { class: `dialog wn-dlg${C.reduceMotion() ? ' wn-still' : ''}`, 'aria-label': "What's new" },
      h('button', { type: 'button', class: 'x wn-x', title: 'close (esc)', 'aria-label': 'Close', onclick: () => C.closeModal() }, I('close')),
      h('div', { class: 'wn-scroll' }, content),
    );
  }

  async function open() {
    if (!C) return;
    const { h } = C;
    const box = h('div', { class: 'wn wn-loading' }, h('div', { class: 'wn-hero' }, h('div', { class: 'wn-hero-glow', 'aria-hidden': 'true' }), h('div', { class: 'skel-lines', role: 'status', 'aria-label': 'Loading' }, h('div', { class: 'sk' }), h('div', { class: 'sk' }), h('div', { class: 'sk short' }))));
    const dlg = sheet(box);
    C.openModal(dlg);
    const d = await load(true);
    if (!dlg.isConnected) return;
    const scroll = dlg.querySelector('.wn-scroll');
    scroll.replaceChildren(d ? view(d) : C.h('p', { class: 'wn-empty' }, 'Could not read the release notes.'));
    const s = d ? seenOf(d) : null;
    const prev = ls.get(SEEN);
    if (s && !(prev && (cmpVer(prev, s) ?? -1) >= 0)) ls.set(SEEN, s); // never back to an older version
    setDot(false);
  }

  /**
   * At start (and after an update): the dot when this version's notes were not opened here yet; opens the sheet by
   * itself once when the app runs a newer version than the one seen before (never on a fresh install).
   */
  async function check() {
    const d = await load(true);
    const cur = d?.current;
    if (!cur || !(d.versions?.length || d.next)) return setDot(false);
    const seen = ls.get(SEEN);
    let base = ls.get(BASE);
    // seen this version (or a newer one: its notes were opened before a restart, or a downgrade) – nothing to say
    if (seen === cur || (seen != null && (cmpVer(seen, cur) ?? -1) >= 0)) return setDot(false);
    if (seen == null && !hadState && base == null) {
      ls.set(BASE, cur); // a fresh install: the dot only
      base = cur;
    }
    setDot(true);
    if (base === cur) return;
    // another dialog, the intro or the updates question is up – wait for a free moment (checked every few seconds,
    // given up after 15 minutes: the dot stays)
    clearInterval(waitTimer);
    let tries = 0;
    const tryOpen = () => {
      if (!dot || ls.get(SEEN) === cur || ++tries > 225) return clearInterval(waitTimer);
      if (C?.canAutoOpen && !C.canAutoOpen()) return;
      clearInterval(waitTimer);
      if (!document.hidden) open();
      else document.addEventListener('visibilitychange', () => dot && ls.get(SEEN) !== cur && open(), { once: true });
    };
    waitTimer = setInterval(tryOpen, 4000);
    tryOpen();
  }

  window.zbWhatsNew = {
    init(ctx) {
      C = ctx;
    },
    open,
    check,
    hasNew: () => dot,
    /** for tests: the pure helpers */
    _cmpVer: cmpVer,
  };
})();
