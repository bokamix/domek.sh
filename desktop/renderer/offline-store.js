// The last state a phone saw, kept on the device (domek serve only – the desktop app never uses it). Without a
// connection – also a cold start of the Home Screen app from the service worker's cached shell – the page shows
// these answers instead of an empty app, marked "Offline · as of HH:MM". A classic script like msg-out.js: the page
// gets window.zbOffline (web-api.js uses it), the tests load it with node:vm and a memory backend.
//  - plain reads (snapshot, project, active, …): the last answer per key
//  - conversations read piece by piece (Messages, chats): the last LIMITS.tail entries, replayed from the start
//  - one IndexedDB per origin + path (the browser keeps it per origin; the path tells two servers behind one proxy
//    apart), wiped when another server answers there (its home differs) and when the token is refused (401)
(function (root) {
  const LIMITS = { maxItem: 1_500_000, maxTotal: 8_000_000, maxKeys: 150, tail: 150, writeDelay: 400 };
  const META = '__meta';

  /** One conversation's cached part: entries from absolute index `base`, merged with a reply { from, entries, next }. */
  function mergeStream(prev, r, tail = LIMITS.tail) {
    if (!r || r.ok === false || !Array.isArray(r.entries)) return prev || null;
    const from = Number(r.from) || 0;
    let base = prev?.base || 0;
    let entries = prev?.entries || [];
    if (prev && from >= base && from <= base + entries.length) entries = entries.slice(0, from - base).concat(r.entries);
    else if (from === 0) {
      base = 0;
      entries = r.entries.slice();
    } else return prev || null; // out of step (a piece from the middle of nothing): keep what there is
    if (entries.length > tail) {
      base += entries.length - tail;
      entries = entries.slice(-tail);
    }
    const meta = {};
    for (const [k, v] of Object.entries(r)) if (!['entries', 'from', 'next', 'approvals', 'question', 'inboxEvents'].includes(k)) meta[k] = v;
    return { base, entries, next: Number(r.next) || 0, meta };
  }
  /**
   * The cached conversation as a reply that starts at 0 with next 0: the first live poll reads it all again and
   * replaces it. No approvals / questions – what waited then may be answered by now.
   */
  function replayStream(s) {
    if (!s) return null;
    return { ...s.meta, ok: true, from: 0, entries: s.entries.slice(), next: 0, working: false, approvals: [], cached: true };
  }

  /**
   * backend: { load() → [[key, rec]], put(key, rec), del(key), clear() } (IndexedDB in the page, memory in the tests);
   * null = nothing is kept across a reload (the memory mirror still answers while the page is open).
   */
  function createCache({ backend = null, now = () => Date.now(), limits = {} } = {}) {
    const L = { ...LIMITS, ...limits };
    const mem = new Map(); // key -> { json, at }
    let meta = { savedAt: 0, scope: null };
    const dirty = new Set();
    let timer = null;
    const ready = (async () => {
      if (!backend) return;
      try {
        for (const [k, rec] of await backend.load()) {
          if (k === META) meta = { ...meta, ...(rec || {}) };
          else if (rec && typeof rec.json === 'string') mem.set(k, { json: rec.json, at: rec.at || 0 });
        }
      } catch {}
    })();
    const flush = async () => {
      timer = null;
      if (!backend) return dirty.clear();
      const keys = [...dirty];
      dirty.clear();
      for (const k of keys) {
        try {
          if (k === META) await backend.put(META, meta);
          else if (mem.has(k)) await backend.put(k, mem.get(k));
          else await backend.del(k);
        } catch {}
      }
    };
    const touch = (k) => {
      dirty.add(k);
      if (!timer) timer = setTimeout(flush, L.writeDelay);
    };
    function evict() {
      let total = 0;
      for (const r of mem.values()) total += r.json.length;
      if (total <= L.maxTotal && mem.size <= L.maxKeys) return;
      for (const [k, r] of [...mem].sort((a, b) => a[1].at - b[1].at)) {
        if (total <= L.maxTotal && mem.size <= L.maxKeys) break;
        total -= r.json.length;
        mem.delete(k);
        touch(k);
      }
    }
    function put(key, value) {
      let json;
      try {
        json = JSON.stringify(value);
      } catch {
        return false;
      }
      const t = now();
      meta.savedAt = t;
      touch(META);
      if (json === undefined || json.length > L.maxItem) return false;
      const old = mem.get(key);
      mem.set(key, { json, at: t });
      if (!old || old.json !== json) touch(key); // the same answer again: only "as of" moves
      evict();
      return true;
    }
    function get(key) {
      const r = mem.get(key);
      if (!r) return null;
      try {
        return JSON.parse(r.json);
      } catch {
        return null;
      }
    }
    return {
      ready,
      put,
      get,
      has: (key) => mem.has(key),
      keys: () => [...mem.keys()],
      /** when the newest answer from the server came (0 = never) – the "as of" of the offline marker */
      savedAt: () => meta.savedAt || 0,
      /** a conversation's reply: merged into what is kept */
      stream(key, r) {
        const next = mergeStream(get(key), r, L.tail);
        if (next) put(key, next);
      },
      replay: (key) => replayStream(get(key)),
      /** The server this page talks to (its home folder): another one than the data was from → everything goes. */
      scope(id) {
        if (!id) return;
        if (meta.scope && meta.scope !== id) this.clear();
        if (meta.scope !== id) {
          meta.scope = id;
          touch(META);
        }
      },
      async clear() {
        mem.clear();
        dirty.clear();
        clearTimeout(timer);
        timer = null;
        meta = { savedAt: 0, scope: null };
        try {
          await backend?.clear();
        } catch {}
      },
      flush,
    };
  }

  /** The page's backend: one IndexedDB, one object store; null where IndexedDB is missing (private mode, old browser). */
  function idbBackend(name, idb = root.indexedDB) {
    if (!idb) return null;
    let dbp = null;
    const db = () =>
      (dbp ||= new Promise((ok, no) => {
        const r = idb.open(name, 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => ok(r.result);
        r.onerror = () => no(r.error);
      }));
    const run = async (mode, fn) => {
      const d = await db();
      return new Promise((ok, no) => {
        const t = d.transaction('kv', mode);
        const out = fn(t.objectStore('kv'));
        t.oncomplete = () => ok(out);
        t.onerror = t.onabort = () => no(t.error);
      });
    };
    return {
      load: () =>
        run('readonly', (s) => {
          const all = [];
          const c = s.openCursor();
          c.onsuccess = () => {
            const cur = c.result;
            if (!cur) return;
            all.push([cur.key, cur.value]);
            cur.continue();
          };
          return all;
        }),
      put: (k, v) => run('readwrite', (s) => void s.put(v, k)),
      del: (k) => run('readwrite', (s) => void s.delete(k)),
      clear: () => run('readwrite', (s) => void s.clear()),
    };
  }

  /** The cache key of a read (null = not kept). Answers that depend on cursors / options are kept per method. */
  function readKey(name, args = []) {
    switch (name) {
      case 'initial':
      case 'snapshot':
      case 'active':
      case 'inbox':
      case 'overview':
      case 'formOptions':
      case 'sessionAgents':
      case 'chatOptions':
      case 'assistantPings': // 210 e3: the Assistant's last pings (offline: readable, not answerable)
      case 'assistantStale': // 228 e2: the sessions left alone of the briefing (the same)
        return `c:${name}`;
      case 'project':
        return `c:project:${args[0]}`;
      case 'stats': // 246: the last Stats per project (the "fresh" flag does not change the answer; an export is another one)
        if (args[0]?.export) return null;
        return `c:stats:${(args[0] && typeof args[0] === 'object' && args[0].project) || ''}`;
      case 'run':
        return `c:run:${args[0]}\n${args[1]}`;
      default:
        return null;
    }
  }
  /** The key of a conversation read piece by piece (the last argument is its cursor); null = not one. */
  function streamKey(name, args = []) {
    if (name === 'chatEvents') return `s:chat:${args[0]}\n${args[1]}`;
    if (name === 'externalSession') return `s:ext:${args[0]}\n${args[1]}\n${args[2]}`;
    if (name === 'ptyMessages') return `s:pty:${args[0]}`;
    return null;
  }
  /** A kept answer as the page gets it: never the events a live answer carried once (notifications). */
  function forReplay(name, v) {
    if (!v || typeof v !== 'object') return v;
    if (name === 'active') return { ...v, inboxEvents: [], cached: true };
    return v;
  }

  const api = { LIMITS, createCache, idbBackend, mergeStream, replayStream, readKey, streamKey, forReplay };
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.zbOffline = api;
})(typeof window !== 'undefined' ? window : globalThis);
