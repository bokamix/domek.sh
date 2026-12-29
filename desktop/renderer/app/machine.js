// 260 e2: which computer this page works on – the main one (id null) or one chosen in the switcher (machines.js). A
// change is a full reload of the page: nothing of one computer stays in memory for the other. Loaded before every other
// script of app.js, because they read localStorage as they load:
//  - the page's memory is kept per computer: while another one is chosen, localStorage / sessionStorage answer with keys
//    of its own ("zb@<id>:<key>"); only the keys of DEVICE (looks, this device's push…) are shared. A key nobody thought
//    of is per computer – two computers often have the same project paths. The main one keeps its plain keys.
//  - a #open/… or #inbox link (a notification, a messenger) is about the main computer: it leads there. One about another
//    computer names it: #at/<id>/open/… , #at/<id>/inbox (e4). It is opened only once that id is on the list
//    (machines.js openLink); a computer this device worked on before is chosen right away (the list is checked after).
// The same in the desktop app (its preload made window.ccsApp). A classic script: the page gets window.zbMachine, the
// tests load it with node:vm.
(function (root) {
  const CHOICE = 'zb.machine'; // { id, name } or 'main'; sessionStorage: this tab's, localStorage: the last one (a new tab, a PWA)
  const GONE = 'zb.machineGone';
  const PRE = /^zb@(cmp_[a-f0-9]+):/;
  const HOME_LINK = /^#(open\/|inbox$)/;
  const AT_LINK = /^#at\/(cmp_[a-f0-9]{1,40})\/(open\/.+|inbox)$/;
  /** #… → { id (null: the main computer), hash: '#open/…' | '#inbox' } | null: no such link. */
  function parseLink(hash) {
    const m = AT_LINK.exec(hash || '');
    return m ? { id: m[1], hash: `#${m[2]}` } : HOME_LINK.test(hash || '') ? { id: null, hash } : null;
  }
  const actionOf = (hash) => ({ focusTag: hash === '#inbox' ? 'inbox' : hash });
  const DEVICE = new Set([
    'zb.theme', 'zb.uxPrefs.v1', 'zb.pushId', 'zenobot.dictationMic', 'zenobot.dictationLang',
    'zb.onboarded', 'zb.agentsSetupLater', 'zb.claudeAliasHint', 'zb.whatsNewSeen', 'zb.whatsNewBase', 'zb.autoUpdatedSeen',
    'zb.sideW', 'zb.rpanel', 'zb.rpanelTab', 'zb.rpanelW', 'zb.apW', 'zb.pilot.more', 'zb.overview.timeline',
    'ccs.termMode', 'ccs.histFilter', 'ccs.sessFilter', 'zb.reloadedFor', 'zb.scrollLog', 'zb.pwaExp', 'zb.pwaGapFix',
    CHOICE, GONE,
  ]);
  const ACTION = 'zb.homeAction'; // the desktop app: what to open on the main computer after the way back
  const app = !!root.ccsApp;
  const store = (name) => {
    try {
      return root[name] || null;
    } catch {
      return null; // storage blocked by the browser
    }
  };
  const local = store('localStorage');
  const session = store('sessionStorage');
  const quiet = (fn, fallback = null) => {
    try {
      return fn() ?? fallback;
    } catch {
      return fallback;
    }
  };
  const base = root.location ? root.location.pathname.replace(/[^/]*$/, '') : '/';

  function stored() {
    for (const s of [session, local]) {
      const raw = quiet(() => s.getItem(CHOICE));
      if (raw === 'main') return null;
      const v = raw && quiet(() => JSON.parse(raw));
      if (v && /^cmp_[a-f0-9]+$/.test(v.id)) return { id: v.id, name: String(v.name || 'computer') };
    }
    return null;
  }
  function choose(m) {
    const v = m ? JSON.stringify({ id: m.id, name: m.name }) : 'main';
    quiet(() => session.setItem(CHOICE, v));
    quiet(() => local.setItem(CHOICE, v));
    if (m) quiet(() => local.setItem(`zb@${m.id}:name`, m.name)); // so its memory is found again when it is removed
  }

  let cur = stored();
  let pending = null; // a link this page was opened with, not opened yet
  if (/^#at\//.test(root.location?.hash || '')) {
    const { hash } = root.location;
    const l = parseLink(hash);
    const known = l && quiet(() => local.getItem(`zb@${l.id}:name`));
    if (known) {
      choose((cur = { id: l.id, name: known }));
      quiet(() => session.setItem(ACTION, JSON.stringify(actionOf(l.hash))));
    } else pending = hash;
    root.history?.replaceState?.(null, '', root.location.pathname);
  }
  if (cur && HOME_LINK.test(root.location?.hash || '')) choose((cur = null));
  // the choice could not be kept apart (no storage of its own) → never the other computer over the main one's memory
  if (cur && !scopeStorage(cur.id)) (cur = null), quiet(() => session.removeItem(ACTION));

  function scoped(s, id) {
    const k = (key) => (DEVICE.has(String(key)) ? String(key) : `zb@${id}:${key}`);
    return { getItem: (key) => s.getItem(k(key)), setItem: (key, v) => s.setItem(k(key), v), removeItem: (key) => s.removeItem(k(key)) };
  }
  function scopeStorage(id) {
    if (!local || !session) return false;
    try {
      for (const [name, s] of [['localStorage', scoped(local, id)], ['sessionStorage', scoped(session, id)]]) Object.defineProperty(root, name, { configurable: true, get: () => s });
      return true;
    } catch {
      return false;
    }
  }

  /** Every key of a store, plain. */
  const keysOf = (s) => quiet(() => Array.from({ length: s.length }, (_, i) => s.key(i)), []);
  const remembered = () => [...new Set(keysOf(local).concat(keysOf(session)).map((k) => PRE.exec(k)?.[1]).filter(Boolean))];
  const dbName = (id) => `domek-offline:${base}${id ? `@${id}` : ''}`;
  const dropDb = (id) => quiet(() => root.indexedDB.deleteDatabase(dbName(id)));
  /** A computer taken off the list: nothing of it stays on this device. */
  function forget(id) {
    for (const s of [local, session]) for (const k of keysOf(s)) if (PRE.exec(k)?.[1] === id) quiet(() => s.removeItem(k));
    dropDb(id);
  }

  let before = null; // machines.js: may the page be left now (text not sent)? → Promise<boolean>
  let left = false;
  /**
   * To another computer (null: the main one), optionally at a #link there, or (the desktop app) with an action of its
   * menu / notifications to do there. → false when the user stayed.
   */
  async function go(m, hash = '', action = null) {
    if ((m?.id || null) === (cur?.id || null) || left) return false;
    if (before && !(await before(m))) return false;
    left = true;
    choose(m);
    if (action) quiet(() => session.setItem(ACTION, JSON.stringify(action)));
    root.history?.replaceState?.(null, '', root.location.pathname + hash); // the window's history is the other computer's
    root.location.reload();
    return true;
  }

  if (cur && root.document) root.document.title = `${cur.name} – ${root.document.title}`;
  root.addEventListener?.('hashchange', (e) => {
    const hash = root.location.hash || '';
    const at = /^#at\//.test(hash);
    if (!at && !(cur && HOME_LINK.test(hash))) return;
    e.stopImmediatePropagation(); // app.js would look for it on this computer
    root.history?.replaceState?.(null, '', root.location.pathname);
    if (!at) return void go(null, hash);
    if (api.onLink) api.onLink(hash);
    else pending = hash; // the page is still starting
  });

  const api = {
    DEVICE,
    /** the page of the desktop app, not of a browser */
    app,
    /** What go() was given to do here – once. */
    action() {
      const v = quiet(() => JSON.parse(session.getItem(ACTION)));
      quiet(() => session.removeItem(ACTION));
      return v;
    },
    /** the chosen computer's id (null = the main one) and name */
    id: cur?.id || null,
    name: cur?.name || null,
    offlineDb: dbName(cur?.id || null),
    go,
    parseLink,
    actionOf,
    /** fn(hash) – a #at/… link while the page is open (machines.js openLink); one from before comes now. */
    linksTo(fn) {
      api.onLink = fn;
      if (pending) fn(pending);
      pending = null;
    },
    onLeave: (fn) => (before = fn),
    /** The list as the main computer has it now: what was removed is forgotten; the chosen one gone → the main one. */
    sync(list) {
      const by = new Map(list.map((c) => [c.id, c]));
      for (const id of remembered()) if (!by.has(id)) forget(id);
      if (!cur) return true;
      const c = by.get(cur.id);
      if (c) {
        if (c.name !== cur.name) (choose(c), (api.name = cur.name = c.name));
        return true;
      }
      if (api.stays?.()) return true;
      quiet(() => session.setItem(GONE, cur.name));
      quiet(() => session.removeItem(ACTION)); // what was to be opened there is not opened here
      choose(null);
      left = true;
      root.history?.replaceState?.(null, '', root.location.pathname);
      root.location.reload();
      return false;
    },
    /** The name of a computer that was removed while the page worked on it – once. */
    gone() {
      const n = quiet(() => session.getItem(GONE));
      if (n) quiet(() => session.removeItem(GONE));
      return n;
    },
    /** The main computer does not let us in any more: the kept answers of every computer go. */
    wipeOffline() {
      for (const id of remembered()) dropDb(id);
    },
  };
  root.zbMachine = api;
})(window);
