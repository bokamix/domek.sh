// domek.sh UX helpers (notifications, dynamic favicon, subtle sound chime, persistent drafts,
// undo-safe textarea editing, fuzzy scoring, closed-tab stack, prompt history, UI preferences).
// Pure helpers work in Node tests; DOM helpers activate in the browser/Electron renderer.
'use strict';

(function (root) {
  // ---------- Fuzzy scorer for Command Palette (⌘K) and Quick Open (⌘P) ----------
  function fuzzy(query, text) {
    const q = String(query || '').trim().toLowerCase();
    const s = String(text || '').toLowerCase();
    if (!q) return 1;
    if (!s) return 0;
    if (s === q) return 1000;
    if (s.startsWith(q)) return 600 - (s.length - q.length) * 0.5;
    const idx = s.indexOf(q);
    if (idx >= 0) {
      const boundary = idx === 0 || /[\s/_.-]/.test(s[idx - 1]);
      return (boundary ? 420 : 280) - idx * 2 - (s.length - q.length) * 0.25;
    }
    let qi = 0;
    let score = 0;
    let streak = 0;
    for (let i = 0; i < s.length && qi < q.length; i++) {
      if (s[i] === q[qi]) {
        const boundary = i === 0 || /[\s/_.-]/.test(s[i - 1]);
        streak++;
        score += 12 + streak * 6 + (boundary ? 18 : 0);
        qi++;
      } else streak = 0;
    }
    return qi === q.length ? Math.max(1, score - s.length * 0.2) : 0;
  }

  // ---------- Closed-tab stack (⌘⇧T) ----------
  function createClosedStack(max = 20) {
    const items = [];
    return {
      push(tab) {
        if (!tab || !tab.key) return;
        const copy = { ...tab };
        delete copy.chat;
        const i = items.findIndex((x) => x.key === copy.key);
        if (i >= 0) items.splice(i, 1);
        items.push(copy);
        if (items.length > max) items.shift();
      },
      pop() {
        return items.pop() || null;
      },
      size: () => items.length,
      peek: () => items[items.length - 1] || null,
    };
  }

  // ---------- Prompt history (↑ / ↓ in composer) ----------
  function createPromptHistory(storageKey = 'zb.promptHist.v1', max = 60) {
    let list = [];
    try {
      const saved = JSON.parse(root.localStorage?.getItem(storageKey) || '[]');
      if (Array.isArray(saved)) list = saved.filter((x) => typeof x === 'string' && x.trim()).slice(-max);
    } catch {}
    let idx = -1;
    let stash = '';
    const save = () => {
      try {
        root.localStorage?.setItem(storageKey, JSON.stringify(list.slice(-max)));
      } catch {}
    };
    return {
      push(text) {
        const t = String(text || '').trim();
        if (!t) return;
        if (list[list.length - 1] !== t) list.push(t);
        if (list.length > max) list.shift();
        idx = -1;
        stash = '';
        save();
      },
      reset() {
        idx = -1;
        stash = '';
      },
      prev(current) {
        if (!list.length) return null;
        if (idx === -1) {
          stash = String(current || '');
          idx = list.length - 1;
        } else if (idx > 0) idx--;
        else return null;
        return list[idx];
      },
      next() {
        if (idx === -1) return null;
        if (idx < list.length - 1) return list[++idx];
        idx = -1;
        return stash;
      },
    };
  }

  // ---------- Persistent drafts (localStorage, 14-day TTL) ----------
  function createDraftStore(storageKey = 'zb.drafts.v1', max = 80, ttlMs = 14 * 86400e3) {
    const load = () => {
      try {
        const raw = JSON.parse(root.localStorage?.getItem(storageKey) || '{}');
        return raw && typeof raw === 'object' ? raw : {};
      } catch {
        return {};
      }
    };
    const save = (map) => {
      try {
        const now = Date.now();
        const entries = Object.entries(map)
          .filter(([, v]) => v && typeof v.t === 'string' && v.t && now - (v.at || 0) < ttlMs)
          .sort((a, b) => (b[1].at || 0) - (a[1].at || 0))
          .slice(0, max);
        root.localStorage?.setItem(storageKey, JSON.stringify(Object.fromEntries(entries)));
      } catch {}
    };
    let map = load();
    return {
      get(key) {
        if (!key) return '';
        const e = map[key];
        if (!e || typeof e.t !== 'string') return '';
        if (Date.now() - (e.at || 0) >= ttlMs) {
          delete map[key];
          return '';
        }
        return e.t;
      },
      set(key, text) {
        if (!key) return;
        const s = String(text || '');
        if (!s) delete map[key];
        else map[key] = { t: s, at: Date.now() };
        save(map);
      },
      del(key) {
        if (!key || !map[key]) return;
        delete map[key];
        save(map);
      },
    };
  }

  // ---------- UI Preferences (notifications, sound, terminal font size, pinned projects, density) ----------
  const PREFS_KEY = 'zb.uxPrefs.v1';
  const DEFAULT_PREFS = {
    notify: true,
    sound: false,
    termFontSize: 12.5,
    termLight: false,
    density: 'normal', // normal | compact
    pinnedProjects: [],
    diffSideBySide: false,
    codeWrap: false,
    // (240 e2: `sessionsLayout` is gone – "By project" is the only layout; a stored value is ignored)
  };
  // 260: the preferences are this device's, but the pinned projects belong to the computer they are on: while another one
  // is chosen (app/machine.js) they are kept under a key of their own, which is per computer
  const PINS_KEY = root.zbMachine?.id ? 'zb.pinnedProjects' : null;
  function loadPrefs() {
    try {
      const p = JSON.parse(root.localStorage?.getItem(PREFS_KEY) || '{}');
      const pins = PINS_KEY ? { pinnedProjects: JSON.parse(root.localStorage.getItem(PINS_KEY) || '[]') } : {};
      return { ...DEFAULT_PREFS, ...(p && typeof p === 'object' ? p : {}), ...pins };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  }
  let prefs = loadPrefs();
  function getPref(k) {
    return prefs[k];
  }
  function setPref(k, v) {
    prefs = { ...prefs, [k]: v };
    try {
      if (PINS_KEY && k === 'pinnedProjects') root.localStorage.setItem(PINS_KEY, JSON.stringify(v));
      else if (PINS_KEY) root.localStorage.setItem(PREFS_KEY, JSON.stringify({ ...JSON.parse(root.localStorage.getItem(PREFS_KEY) || '{}'), [k]: v }));
      else root.localStorage?.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {}
    return prefs;
  }

  // ---------- Undo-safe textarea replacement (preserves native ⌘Z undo stack when possible) ----------
  function replaceField(input, start, end, text) {
    if (!input) return;
    const s = Math.max(0, Math.min(start ?? input.value.length, input.value.length));
    const e = Math.max(s, Math.min(end ?? s, input.value.length));
    const t = String(text ?? '');
    const wasFocused = typeof document !== 'undefined' && document.activeElement === input;
    if (wasFocused && typeof document.execCommand === 'function') {
      try {
        input.setSelectionRange(s, e);
        if (document.execCommand('insertText', false, t)) return;
      } catch {}
    }
    try {
      input.setRangeText(t, s, e, 'end');
    } catch {
      input.value = input.value.slice(0, s) + t + input.value.slice(e);
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // ---------- Subtle Web Audio chime (zero audio assets, works offline) ----------
  function playChime(kind = 'inbox') {
    if (typeof window === 'undefined') return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      const ctx = new AC();
      const now = ctx.currentTime;
      const notes = kind === 'done' ? [523.25, 659.25] : [587.33, 880]; // C5->E5 or D5->A5
      notes.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + i * 0.09);
        gain.gain.setValueAtTime(0.0001, now + i * 0.09);
        gain.gain.exponentialRampToValueAtTime(0.06, now + i * 0.09 + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.09 + 0.24);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.09);
        osc.stop(now + i * 0.09 + 0.26);
      });
      setTimeout(() => ctx.close?.().catch?.(() => {}), 600);
    } catch {}
  }

  // ---------- Dynamic Favicon Badge (visible on pinned browser tabs!) ----------
  let lastFavKey = '';
  let baseFavImg = null;
  function setFaviconBadge(count = 0, working = 0) {
    if (typeof document === 'undefined') return;
    const key = `${count > 0 ? Math.min(count, 99) : 0}:${working > 0 ? 1 : 0}`;
    if (key === lastFavKey) return;
    lastFavKey = key;
    let link = document.querySelector('link[rel="icon"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      link.type = 'image/png';
      document.head.append(link);
    }
    const draw = (img) => {
      const c = document.createElement('canvas');
      c.width = 64;
      c.height = 64;
      const g = c.getContext('2d');
      if (!g) return;
      if (img) g.drawImage(img, 0, 0, 64, 64);
      else {
        // the domek.sh "Peek" mark – roof and two eyes on the dark tile
        g.fillStyle = '#16181d';
        g.beginPath();
        g.roundRect(0, 0, 64, 64, 14.5);
        g.fill();
        g.strokeStyle = '#eeedea';
        g.lineWidth = 6.4;
        g.lineCap = g.lineJoin = 'round';
        g.beginPath();
        g.moveTo(11, 32);
        g.lineTo(32, 15);
        g.lineTo(53, 32);
        g.stroke();
        g.fillStyle = '#eea87c';
        for (const x of [20.2, 35.2]) {
          g.beginPath();
          g.roundRect(x, 36.75, 8.6, 12.5, 4.3);
          g.fill();
        }
      }
      if (count > 0) {
        g.fillStyle = '#e0a53a';
        g.beginPath();
        g.arc(49, 15, 14, 0, Math.PI * 2);
        g.fill();
        g.lineWidth = 3;
        g.strokeStyle = '#111418';
        g.stroke();
        g.fillStyle = '#111418';
        g.font = 'bold 18px -apple-system, system-ui, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(count > 9 ? '9+' : String(count), 49, 16);
      } else if (working > 0) {
        g.fillStyle = '#3b82ff';
        g.beginPath();
        g.arc(51, 13, 9, 0, Math.PI * 2);
        g.fill();
        g.lineWidth = 3;
        g.strokeStyle = '#111418';
        g.stroke();
      }
      link.href = c.toDataURL('image/png');
    };
    if (baseFavImg) return draw(baseFavImg);
    const orig = link.dataset.orig || link.getAttribute('href') || '';
    if (orig && !orig.startsWith('data:')) {
      link.dataset.orig = orig;
      const im = new Image();
      im.onload = () => {
        baseFavImg = im;
        draw(im);
      };
      im.onerror = () => draw(null);
      im.src = orig;
    } else draw(null);
  }

  // ---------- Unified Notification Helper (Electron native OS + Web Notifications) ----------
  const notifiedIds = new Set();
  function canWebNotify() {
    return typeof Notification !== 'undefined' && Notification.permission === 'granted';
  }
  async function requestNotifyPermission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    if (Notification.permission === 'granted') return 'granted';
    try {
      return await Notification.requestPermission();
    } catch {
      return 'denied';
    }
  }
  /**
   * is a system notification needed? Not when the switch is off, and not when the user already sees it: the
   * page is visible, the window has the focus and the window the notification is about (or the Inbox) is the shown one.
   */
  function shouldNotify({ enabled = true, visible = true, focused = true, showing = true } = {}) {
    if (!enabled) return false;
    return !(visible && focused && showing);
  }
  /** the switch in Settings is on – and in a browser the site may notify (asked only after a click there). */
  function notifyOn(web = false) {
    if (getPref('notify') === false) return false;
    if (!web) return true;
    return typeof Notification !== 'undefined' && Notification.permission === 'granted';
  }
  // link (091): what the desktop app's OS notification hands back on click (onAction focusTag); default: tag
  function notify({ id, title, body, tag, link, onClick, soundKind = 'inbox', force = false, showing } = {}) {
    if (id && notifiedIds.has(id)) return false;
    if (id) {
      notifiedIds.add(id);
      if (notifiedIds.size > 400) {
        const first = notifiedIds.values().next().value;
        notifiedIds.delete(first);
      }
    }
    if (!force && !getPref('notify')) return false;
    if (getPref('sound')) playChime(soundKind);
    const visible = typeof document === 'undefined' || !document.hidden;
    const focused = typeof document === 'undefined' || document.hasFocus?.() !== false;
    // showing: undefined = any visible, focused page counts as "seen" (the old rule)
    if (!force && !shouldNotify({ visible, focused, showing: showing === undefined ? true : !!(typeof showing === 'function' ? showing() : showing) })) return false;
    // Electron native OS notification
    if (typeof window !== 'undefined' && window.ccs?.notify) {
      window.ccs.notify({ title: title || 'domek.sh', body: body || '', tag: link || tag || id || '' }).catch?.(() => {});
      return true;
    }
    // Browser / PWA Web Notification – not the desktop app while it works on another computer (260: no ccs.notify then)
    if (canWebNotify() && !root.zbMachine?.app) {
      try {
        const n = new Notification(title || 'domek.sh', { body: body || '', tag: tag || id || undefined, icon: 'icons/icon-192.png' });
        n.onclick = () => {
          try {
            window.focus();
            onClick?.();
          } catch {}
          n.close();
        };
        return true;
      } catch {}
    }
    return false;
  }

  const ux = {
    fuzzy,
    createClosedStack,
    createPromptHistory,
    createDraftStore,
    getPref,
    setPref,
    DEFAULT_PREFS,
    replaceField,
    playChime,
    setFaviconBadge,
    canWebNotify,
    requestNotifyPermission,
    shouldNotify,
    notifyOn,
    notify,
  };
  if (typeof module === 'object' && module.exports) module.exports = ux;
  root.zbUx = ux;
})(typeof window !== 'undefined' ? window : globalThis);
