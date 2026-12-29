// window.ccs for a browser (domek serve): the same interface as desktop/preload.cjs, realised with
// fetch (POST api/<method>, JSON array of arguments → { result }) and one WebSocket (pushes + the terminal).
// In Electron the preload has the app's own methods (window.ccsApp): they are window.ccs, unless the page works on another
// computer (260 e3) – then it is this file's, over IPC instead of the network (app/far-link.js).
/** @typedef {import('../../types/window-ccs.d.ts').WindowCcsApi} WindowCcsApi */
/** @typedef {import('../../types/domain.d.ts').WsEvent} WsEvent */
(() => {
  if (window.ccs) return; // a preload from before 260 e3 (the app was updated under a running window): its own methods
  const app = window.ccsApp || null;
  if (app && !window.zbMachine?.id) return void (window.ccs = app);

  const base = location.pathname.replace(/[^/]*$/, ''); // works behind a proxy that serves us under a sub-path
  // 260: the computer chosen in the switcher (app/machine.js; id null = the main one, which this page comes from). The
  // methods of zbSplit.THERE go to it through the main one, under at/<id>/ (src/server/forward.js); the rest never does.
  const M = window.zbMachine?.id ? window.zbMachine : null;
  const far = M ? `${base}at/${M.id}/` : base;
  const desk = app ? window.zbFarLink(window.ccsFar, M.id) : null;

  // PWA (install on a phone): the service worker caches only the static shell. Browsers allow it only in a secure
  // context (HTTPS, e.g. `tailscale serve`, or localhost); the desktop app returned above and never gets here.
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => navigator.serviceWorker.register(`${base}sw.js`, { scope: base }).catch(() => {}));
    // a click on a push notification while this page is open – the worker asks it to open that window
    navigator.serviceWorker.addEventListener('message', (e) => {
      const href = e.data?.type === 'zb-open' ? String(e.data.href || '') : '';
      if (/^#(at\/cmp_[a-f0-9]+\/)?(open\/|inbox$)/.test(href)) location.hash = href; // app.js opens it on hashchange (091; at/<id>/ = another computer, 260)
    });
  }

  // ---------- 092: Web Push on this device (Settings → Notifications) ----------
  // The device's id (a hash of its push endpoint, from the server) is kept here: the page sends it with `active` so the
  // server does not push to a device that has Zeno focused on screen.
  const PUSH_KEY = 'zb.pushId';
  const pushId = () => {
    try {
      return localStorage.getItem(PUSH_KEY) || null;
    } catch {
      return null;
    }
  };
  const setPushId = (v) => {
    try {
      if (v) localStorage.setItem(PUSH_KEY, v);
      else localStorage.removeItem(PUSH_KEY);
    } catch {}
  };
  const keyBytes = (b64u) => {
    const b = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(b + '='.repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0));
  };
  const sameKey = (buf, key) => {
    if (!buf) return false;
    const a = new Uint8Array(buf);
    return a.length === key.length && a.every((x, i) => x === key[i]);
  };
  /** Why push cannot work here (null = it can). iPhone/iPad: only in the app added to the Home Screen. */
  function pushBlocker() {
    if (!window.isSecureContext) return 'needs-https';
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') return ios && navigator.standalone !== true ? 'ios-home-screen' : 'unsupported';
    return null;
  }
  async function swReg() {
    await navigator.serviceWorker.register(`${base}sw.js`, { scope: base });
    return navigator.serviceWorker.ready;
  }
  const webPush = {
    id: pushId,
    blocker: pushBlocker,
    /** { blocker, permission, on, devices, publicKey } – on: this browser has a subscription the server knows. */
    async status() {
      const blocker = pushBlocker();
      if (blocker) return { blocker, on: false };
      const st = (await call('webpushStatus', pushId())) || {};
      let sub = null;
      try {
        sub = await (await navigator.serviceWorker.getRegistration(base))?.pushManager.getSubscription();
      } catch {}
      return { blocker: null, permission: Notification.permission, on: !!(sub && st.subscribed), devices: st.devices || 0, publicKey: st.publicKey || null };
    },
    /** Call straight from a click, publicKey fetched before (status): the permission prompt needs the user's gesture. */
    async enable(publicKey) {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return { ok: false, error: perm === 'denied' ? 'Notifications are blocked for this site – allow them in the browser / system settings' : 'Notifications not allowed' };
      const key = keyBytes(publicKey || (await call('webpushStatus', null))?.publicKey);
      const reg = await swReg();
      let sub = await reg.pushManager.getSubscription();
      if (sub && !sameKey(sub.options?.applicationServerKey, key)) {
        await sub.unsubscribe().catch(() => {}); // made for another server key (Zeno's data folder was reset)
        sub = null;
      }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const r = await call('webpushSubscribe', sub.toJSON(), location.origin + base, navigator.userAgent);
      if (r?.ok) setPushId(r.id);
      return r || { ok: false, error: 'no answer' };
    },
    async disable() {
      try {
        const sub = await (await navigator.serviceWorker.getRegistration(base))?.pushManager.getSubscription();
        await sub?.unsubscribe();
      } catch {}
      const id = pushId();
      setPushId(null);
      return id ? call('webpushUnsubscribe', id) : { ok: true };
    },
    test: () => call('webpushTest', pushId()),
  };

  const outputUrl = (runId, name) => `${far}output/${encodeURIComponent(runId)}/${encodeURIComponent(name)}`;
  // a project file (021 e2b): GET files/raw – inline only for raster images and PDF, the rest is an attachment
  const fileUrl = (dir, rel, download) => `${far}files/raw?${new URLSearchParams({ dir, path: rel, ...(download ? { download: '1' } : {}) })}`;
  /** Opens a link like a click would: a new tab, or a download (the token cookie goes along – same origin). */
  function clickLink(href, save) {
    const a = document.createElement('a');
    a.href = href;
    if (save) a.download = '';
    else a.target = '_blank';
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
  }

  // ---------- 153: the last state, kept on this device (offline-store.js) ----------
  const OFF = window.zbOffline || null;
  const offCache = OFF ? OFF.createCache({ backend: OFF.idbBackend(window.zbMachine?.offlineDb || `domek-offline:${base}`) }) : null;
  const READ_WAIT_MS = 5000; // a read without the socket up: a server that does not answer is "offline" after this
  /** A kept answer for a read the server did not answer (null = none). */
  async function cachedRead(name, args) {
    if (!offCache) return null;
    await offCache.ready;
    const sk = OFF.streamKey(name, args);
    if (sk) return offCache.replay(sk);
    const rk = OFF.readKey(name, args);
    const v = rk ? offCache.get(rk) : null;
    if (v == null) return null;
    const out = OFF.forReplay(name, v);
    return out && typeof out === 'object' && !Array.isArray(out) ? { ...out, cached: true } : out;
  }
  function keepRead(name, args, result) {
    if (!offCache || result == null) return;
    if (name === 'initial') offCache.scope(result?.web?.home ? `${result.web.home}` : null); // another server here: wipe
    const sk = OFF.streamKey(name, args);
    if (sk) return void offCache.stream(sk, result);
    const rk = OFF.readKey(name, args);
    if (rk) offCache.put(rk, result);
  }

  let readsDown = false; // 153: a kept read found no server while the socket is down – the next ones do not wait again
  let readsDownAt = 0; // when the network was last tried for such a read
  const READS_RETRY_MS = 15000; // while down, one read asks the network again this often (the socket may stay down)
  /**
   * Calls a server RPC method over `POST api/<name>` with offline cache fallback for read calls.
   * @param {string} name
   * @param {...unknown} args
   * @returns {Promise<any>}
   */
  async function call(name, ...args) {
    if (M && !window.zbSplit.isThere(name)) {
      if (desk) throw new Error(`"${name}" is not of this computer`); // the app's own are set below (zbFarLink.api)
      const r = await post(base, name, args).catch(() => null);
      if (!r) throw Object.assign(new Error('No connection to the server'), { offline: true });
      return answer(r);
    }
    const key = offCache ? OFF.readKey(name, args) || OFF.streamKey(name, args) : null;
    const kept = !!key;
    if (kept) await offCache.ready; // a fresh answer is never overwritten by the stored one loading late
    const sockUp = !!(ws && ws.readyState === 1);
    const have = kept && offCache.has(key);
    // 153: one read already found no server (a phone away from Tailscale, the Mac asleep) – the kept answers show at
    // once instead of a few seconds each; the socket coming back or a read that reaches the server clears it. Every
    // ~15 s one read tries the network again (stamped first: the reads meanwhile still answer from the cache)
    if (have && readsDown && !sockUp) {
      if (Date.now() - readsDownAt < READS_RETRY_MS) {
        const back = await cachedRead(name, args);
        if (back != null) return back;
      } else readsDownAt = Date.now();
    }
    // a read while the socket is not up must not hang for minutes on a server that does not answer: with a kept
    // answer it gives up after a few seconds (a first-ever load waits as long as it takes)
    const ctl = have && !sockUp && typeof AbortController === 'function' ? new AbortController() : null;
    const tm = ctl ? setTimeout(() => ctl.abort(), READ_WAIT_MS) : null;
    let r;
    try {
      r = await post(far, name, args, ctl?.signal);
      // 260: the chosen computer does not answer (the main one does and says so) – the same as no server at all
      if (r.away) throw r.away;
    } catch (e) {
      clearTimeout(tm);
      if (M) setPeer(e.peer || { state: 'main' });
      if (kept) {
        if (!(ws && ws.readyState === 1)) (readsDown = true), (readsDownAt = Date.now());
        const back = await cachedRead(name, args);
        if (back != null) return back;
      }
      // the browser's own words differ ("Failed to fetch", "Load failed", "NetworkError…") – one plain message;
      // the connection line itself follows the WebSocket (onConn)
      const err = new Error(e.peer ? e.message : 'No connection to the server');
      err.offline = true;
      throw err;
    }
    clearTimeout(tm);
    readsDown = false; // the server answered
    if (M && r.status === 200) setPeer({ state: 'ok' });
    const out = await answer(r);
    if (kept) keepRead(name, args, out);
    return out;
  }
  function post(to, name, args, signal) {
    if (desk) return desk.post(name, args, signal).then(peerAnswer);
    const p = fetch(`${to}api/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(args),
      ...(signal ? { signal } : {}),
    });
    return to === base ? p : p.then(peerAnswer);
  }
  /** 260: 502 + { computer } = the main computer could not pass the call on. `old`: only this method is missing there. */
  async function peerAnswer(r) {
    if (r.status !== 502) return r;
    const j = await r.clone().json().catch(() => null);
    if (!j?.computer) return r;
    if (j.computer.state === 'old') setPeer({ state: 'ok', old: true });
    else r.away = Object.assign(new Error(j.error), { peer: { state: j.computer.state, error: j.error } });
    return r;
  }
  /** What is allowed only on the computer itself: which one that is, by name. */
  const onlyThere = (text) => (M && typeof text === 'string' ? (/^only from a browser on the server machine$/.test(text) ? `This is done only on “${M.name}” itself (the app or a browser there).` : text.replace(/the computer that runs domek\.sh/g, `“${M.name}”`)) : text);
  // the chosen computer as the page last heard: ok · offline · revoked · unknown · main (the main one is away too)
  let peer = { state: 'ok', old: false, error: null };
  function setPeer(p) {
    const next = { state: p.state, old: !!p.old || (p.state === 'ok' && p.old !== false && peer.old), error: p.error || null };
    if (next.state === peer.state && next.old === peer.old && next.error === peer.error) return;
    peer = next;
    emit('machine', peer);
  }
  async function answer(r) {
    if (r.status === 401) {
      await offCache?.clear(); // the token was refused (rotated, unpaired): nothing of this server stays here
      window.zbMachine?.wipeOffline(); // 260: nor of the computers behind it
      location.reload(); // the token cookie is gone – show the "token needed" page
      throw new Error('not authorised');
    }
    let j = null;
    try {
      j = await r.json();
    } catch {}
    if (!r.ok) throw new Error(onlyThere(j?.error) || `${r.status} ${r.statusText}`);
    return j ? j.result : null;
  }

  // ---------- push channel ----------
  const listeners = new Map(); // channel -> Set(fn)
  const on = (channel) => (fn) => {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(fn);
    return () => listeners.get(channel).delete(fn);
  };
  const emit = (channel, ...args) => {
    for (const fn of listeners.get(channel) || []) {
      try {
        fn(...args);
      } catch (e) {
        console.error(e);
      }
    }
  };

  // the look without a restart – the shell version this page was served with (index.html, set by domek serve)
  // against the one the server announces (on connect and after every edit of the page's files). Another one → the
  // service worker checks its script (a new cache) and the page hears "shell" (app.js: reload or "Reload" toast).
  // Kept until app.js listens: the first announcement comes before the page has finished starting.
  const myShell = document.querySelector('meta[name="zenobot-shell"]')?.content || null;
  let newShell = null;
  function shellSeen(v) {
    if (!myShell || !v || v === myShell || v === newShell) return;
    newShell = v;
    if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.getRegistration(base).then((r) => r?.update()).catch(() => {});
    emit('shell', v);
  }

  const PUSHED = new Set(['changed', 'pty:data', 'pty:exit', 'pty:reset', 'pty:ready']); // what another computer may say
  let ws = null;
  let seq = 0;
  let queue = [];
  let retryMs = 1000;
  let retryTimer = null;
  let lostAt = 0;
  let ackCap = false; // 146: the server answers ping and confirms writes (its `shell` hello says so)
  let syncCap = false; // 151: the server pushes `changed` for every state a page shows (its hello says so)
  let oldServer = false; // 146 e2: its hello had no caps – it was not restarted since the page's files changed
  function setOldServer(v) {
    if (oldServer === v) return;
    oldServer = v;
    emit('oldServer', v);
  }
  const pending = new Map(); // req -> resolve
  // terminals this page shows: id -> characters of output received so far (a reconnect asks only for the rest)
  const openPtys = new Map();

  /** After a reconnect (phone screen locked, network gone): attach again – the PTYs kept running on the server. */
  async function reattach() {
    const jobs = [];
    for (const [id, got] of openPtys) {
      jobs.push(
        request('pty:attach', [id, null, got]).then((r) => {
          if (!openPtys.has(id)) return;
          if (!r?.ok) {
            if (!r?.gone) return; // the connection dropped again meanwhile – the next reconnect tries again
            openPtys.delete(id);
            return emit('pty:exit', id, { exitCode: null, signal: null, lost: true });
          }
          if (r.reset) emit('pty:reset', id);
          openPtys.set(id, r.total);
          if (r.buffer) emit('pty:data', id, r.buffer);
          if (r.start) emit('pty:ready', id, r.start); // 263: it may have become ready meanwhile
        }),
      );
    }
    await Promise.all(jobs);
  }

  // connected / lost, for the one-line warning – only a change is told, and only after the first connection
  let linkUp = null;
  const setLink = (up) => {
    if (linkUp === up || (linkUp === null && !up)) return;
    linkUp = up;
    emit('conn', up);
  };
  function scheduleConnect(immediate = false) {
    clearTimeout(retryTimer);
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    const delay = immediate ? 0 : retryMs;
    if (!immediate) retryMs = Math.min(15000, Math.round(retryMs * 1.8));
    retryTimer = setTimeout(connect, delay);
  }
  function connect() {
    clearTimeout(retryTimer);
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    ws = desk ? new desk.Socket() : new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${far}ws`);
    ws.binaryType = 'arraybuffer';
    const mine = ws;
    let reached = false;
    let helloSeen = false; // the server's first message on this socket is its hello
    ackCap = false; // until this server says it has them (its first message)
    syncCap = false;
    const opened = async () => {
      retryMs = 1000;
      readsDown = false;
      const stale = lostAt && Date.now() - lostAt > 5000;
      lostAt = 0;
      setLink(true);
      await reattach(); // wait until reattached before flushing writes
      const pendingMsgs = queue;
      queue = [];
      for (const m of pendingMsgs) {
        // Avoid executing stale blind terminal keystrokes typed while disconnected >5s
        if (stale && /"t"\s*:\s*"pty:write"/.test(m)) continue;
        if (ws && ws.readyState === 1) ws.send(m);
      }
      emit('changed'); // catch up on what changed while disconnected
    };
    // 260: through the main computer the socket is of use only once that one says it reached the other
    if (!M) ws.onopen = opened;
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data));
      } catch {
        return;
      }
      if (typeof e.data !== 'string') {
        // binary = from the main computer itself (never from the chosen one): the version of this page's files
        if (m.t !== 'main') return;
        if (ws === mine && !reached) {
          reached = true;
          setPeer({ state: 'ok' });
          opened();
        }
        return shellSeen(m.args?.[0]?.shell);
      }
      if (m.t === 'reply') {
        pending.get(m.req)?.(m.result);
        pending.delete(m.req);
        return;
      }
      if (m.t === 'shell') {
        // 146: an older serve has no ping / confirmed writes (it sends no caps – ackCap stays false from connect())
        if (ws === mine && Array.isArray(m.caps)) ackCap = m.caps.includes('ack');
        // 151: this server pushes every change a page shows – the page polls only as a fallback
        if (ws === mine) syncCap = Array.isArray(m.caps) && m.caps.includes('sync');
        // 146 e2: a hello without caps = the server runs code older than this page – the page says so (app.js)
        if (ws === mine && (Array.isArray(m.caps) || !helloSeen)) M ? setPeer({ state: 'ok', old: !Array.isArray(m.caps) }) : setOldServer(!Array.isArray(m.caps));
        helloSeen = true;
        if (M) return; // its page is not ours
        return shellSeen(m.args?.[0]);
      }
      if (m.t === 'pty:exit') openPtys.delete(m.args?.[0]);
      if (m.t === 'pty:data' && openPtys.has(m.args?.[0])) openPtys.set(m.args[0], openPtys.get(m.args[0]) + String(m.args[1] ?? '').length);
      if (M && !PUSHED.has(m.t)) return; // never one of this page's own channels ("machine", "conn"…)
      emit(m.t, ...(Array.isArray(m.args) ? m.args : []));
    };
    ws.onclose = (e) => {
      const state = M && ws === mine ? { 4401: 'revoked', 4503: 'offline', 4404: 'unknown' }[e?.code] : null;
      if (state) setPeer({ state, error: peer.state === state ? peer.error : null });
      lost(mine, false);
    };
  }
  /** The connection `w` is gone: every request waiting on it hears so, a new one is made. */
  function lost(w, now) {
    if (ws !== w) return; // an older socket closing late – the current one stays
    ws = null;
    if (!lostAt) lostAt = Date.now();
    setLink(false);
    for (const ok of pending.values()) ok({ ok: false, error: 'No connection to the server' });
    pending.clear();
    // the terminals keep running on the server – reattach() picks them up after the reconnect
    scheduleConnect(now);
  }
  /**
   * 146: a socket that looks open but is dead (a phone back from a locked screen, another network): nothing it sends
   * arrives and no reply comes. Dropped at once instead of waiting minutes for the system to notice.
   */
  function kick(w) {
    if (!w || ws !== w) return;
    try {
      w.close();
    } catch {}
    retryMs = 1000;
    lost(w, true);
  }
  /** 146: back on screen / on the network – an open socket must answer a ping within a few seconds. */
  function check() {
    if (!ws || ws.readyState !== 1) {
      retryMs = 1000;
      return scheduleConnect(true);
    }
    if (ackCap) request('ping', [], {}, PING_WAIT_MS); // an older serve never answers it – no ping there
  }
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) check();
  });
  const send = (m) => {
    const s = JSON.stringify(m);
    if (ws && ws.readyState === 1) ws.send(s);
    else queue.push(s);
  };
  const PING_WAIT_MS = 4000;
  const WRITE_WAIT_MS = 10000;
  /**
   * Sends a WebSocket request and resolves with the matching `reply` payload.
   * With `wait` (ms), no answer in time counts as a dead connection (kick → reconnect) – never hangs.
   * @param {WsEvent['t']} t
   * @param {unknown[]} args
   * @param {Record<string, unknown>} [extra]
   * @param {number} [wait]
   * @returns {Promise<any>}
   */
  const request = (t, args, extra = {}, wait = 0) =>
    new Promise((ok) => {
      const req = ++seq;
      const w = ws;
      let timer = null;
      pending.set(req, (r) => (clearTimeout(timer), ok(r)));
      send({ ...extra, t, req, args });
      if (wait > 0)
        timer = setTimeout(() => {
          if (!pending.has(req)) return;
          pending.delete(req);
          ok({ ok: false, timeout: true, error: 'No answer from the server' });
          if (w && w === ws) kick(w);
        }, wait);
    });
  /**
   * 146: a write that must arrive (a message from Messages): only over an open connection – never queued and then
   * dropped as stale – and confirmed by the server, piece by piece.
   */
  /**
   * Writes text to a PTY in chunks so each WebSocket frame stays under the server's 1 MiB limit.
   * @param {string} id
   * @param {string} d
   * @param {boolean} [now] typed in the terminal while its program still starts: not kept until it is ready (263)
   * @returns {void}
   */
  function writePlain(id, d, now = false) {
    const s = String(d ?? '');
    const CHUNK = 65536;
    for (let i = 0; i < s.length; ) {
      let end = Math.min(i + CHUNK, s.length);
      if (end < s.length && /[\uD800-\uDBFF]/.test(s[end - 1])) end--; // never split a surrogate pair
      send({ t: 'pty:write', id, d: s.slice(i, end), ...(now ? { now: true } : {}) });
      i = end;
    }
  }
  /**
   * Confirmed PTY write over an open socket; `key` deduplicates retries on the server.
   * @param {string} id
   * @param {string} d
   * @param {string | null} [key]
   * @param {Record<string, unknown> | null} [msg] the message it belongs to (id, piece i of n, text) – the server's message log
   * @returns {Promise<{ ok: boolean, again?: boolean, done?: boolean, offline?: boolean, timeout?: boolean, unconfirmed?: boolean, duplicate?: boolean, error?: string }>}
   */
  async function writeAck(id, d, key = null, msg = null) {
    const s = String(d ?? '');
    const CHUNK = 65536;
    for (let i = 0; i < s.length || i === 0; ) {
      if (!ws || ws.readyState !== 1) return { ok: false, offline: true, error: 'No connection to the server' };
      if (!ackCap) {
        // an older serve (not restarted since the update): the plain write, as before – it cannot confirm
        writePlain(id, s);
        return { ok: true, unconfirmed: true };
      }
      let end = Math.min(i + CHUNK, s.length);
      if (end < s.length && /[\uD800-\uDBFF]/.test(s[end - 1])) end--;
      const r = await request('pty:write', [], { id, d: s.slice(i, end), ...(typeof key === 'string' && key ? { key: `${key}:${i}` } : {}), ...(msg ? { msg: end < s.length ? { ...msg, more: true } : msg } : {}) }, WRITE_WAIT_MS);
      if (r?.done) return r; // the conversation has the whole message already
      if (!r?.ok) return r || { ok: false, error: 'not sent' };
      if (end >= s.length) break;
      i = end;
    }
    return { ok: true };
  }
  connect();

  /**
   * Copies text to the clipboard, falling back to `execCommand('copy')` on non-HTTPS origins.
   * @param {string} text
   * @returns {Promise<boolean>}
   */
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'clip-helper';
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  const api = (name) => (...args) => call(name, ...args);
  /** Raw bytes to an upload route of the chosen computer. */
  const sendRaw = (route, q, body, type) => (desk ? desk.upload(route, q, body, type) : fetch(`${far}${route}${String(q) ? `?${q}` : ''}`, { method: 'POST', headers: { 'Content-Type': type }, credentials: 'same-origin', body }));
  /** @type {WindowCcsApi} */
  window.ccs = {
    initial: async () => {
      if (!M) {
        const r = await call('initial');
        if (r?.web) r.web.mainLocal = !!r.web.localRequest;
        return r;
      }
      // web.mainLocal: this browser runs on the main computer – for what is always the main one's (its updates, the
      // list of computers); localRequest / local are the chosen computer's answer: never there
      const [r, own] = await Promise.all([call('initial').catch(() => null), desk ? null : post(base, 'initial', []).then(answer).catch(() => null)]);
      const web = r?.web || { host: M.name, offline: true };
      return { ...(r || { cached: true }), select: null, screenshot: false, web: { ...web, mainLocal: !!desk || !!own?.web?.localRequest } };
    },
    // 260: the "was updated – Restart" bar is about the main computer's app only
    snapshot: async () => {
      const r = await call('snapshot');
      return M && r ? { ...r, codeUpdate: null } : r;
    },
    project: api('project'),
    run: api('run'),
    runNow: api('runNow'),
    prReviews: api('prReviews'),
    journalUpdate: api('journalUpdate'),
    journalTimeline: api('journalTimeline'),
    journalTimelineAll: api('journalTimelineAll'),
    journalBackfill: api('journalBackfill'),
    setMainAgent: api('setMainAgent'),
    reviewStart: api('reviewStart'),
    reviewAct: api('reviewAct'),
    setEnabled: api('setEnabled'),
    // task form
    formOptions: api('formOptions'),
    preview: api('preview'),
    saveTask: api('saveTask'),
    newAutomation: api('newAutomation'),
    deleteTask: api('deleteTask'),
    cloneForm: api('cloneForm'),
    cloneSchedule: api('cloneSchedule'),
    // history
    deleteRun: api('deleteRun'),
    acceptNote: api('acceptNote'),
    renameSession: api('renameSession'),
    setUnreadMark: api('setUnreadMark'), // 183
    usage: api('usage'), // 184: tokens and cost
    stats: api('stats'), // 246: Stats – usage and work hygiene (kept for offline per project)
    stopRun: api('stopRun'),
    copyResume: async (dir, runId) => {
      const r = await call('copyResume', dir, runId);
      if (r?.ok) r.copied = await copyText(r.command);
      return r;
    },
    rescan: api('rescan'),
    // projects (no pickFolder: the Add folder dialog searches / browses folders on the server instead – 024)
    listHomeDirs: api('listHomeDirs'),
    searchDirs: api('searchDirs'),
    suggestedProjects: api('suggestedProjects'),
    createFolder: api('createFolder'), // inside $HOME only (server side)
    commandInfo: api('commandInfo'),
    defaultCommand: api('defaultCommand'),
    saveProject: api('saveProject'),
    hideProject: api('hideProject'),
    configLocation: api('configLocation'), // 112 e2
    moveConfig: api('moveConfig'),
    unhideProject: api('unhideProject'),
    pendingInfo: api('pendingInfo'),
    approveProject: api('approveProject'),
    // chat sessions (plain API calls; the page polls chatEvents)
    chatOptions: api('chatOptions'),
    sessionAgents: api('sessionAgents'),
    // the left column (021): live windows of all projects + the Inbox
    active: (o) => call('active', M && o ? { ...o, pushId: undefined, focused: undefined } : o), // 260: this device's push is the main computer's
    inbox: api('inbox'),
    // declared inputs / outputs (028): answer files go as a raw body to upload/answer, outputs come from output/…
    answerInput: api('answerInput'),
    answerUpload: async (runId, rid, name, bytes, text) => {
      const q = new URLSearchParams({ run: runId, req: rid, name: name || 'file', ...(text ? { text } : {}) });
      const r = await sendRaw('upload/answer', q, bytes, 'application/octet-stream');
      let j = null;
      try {
        j = await r.json();
      } catch {}
      if (!r.ok) return { ok: false, error: j?.error || `${r.status} ${r.statusText}` };
      return j?.result ?? { ok: false, error: 'no answer' };
    },
    // files (022 e3): one raw body per file to files/upload (a chat attachment) or files/task (pinned to an
    // automation); XMLHttpRequest – fetch has no upload progress. → { ok, files: [file] } | { ok:false, error }
    uploadFile: (kind, dir, ref, file, onProgress, opts) =>
      new Promise((done) => {
        // kind "term" (036): an image for the text field of a live terminal → files/upload?term=<PTY id>
        // kind "project" (261): into the project's folder `ref`; opts.keepBoth: a taken name gets a number
        const q = window.zbSplit.uploadQuery(kind, dir, ref, file, opts);
        const x = new XMLHttpRequest();
        x.open('POST', `${far}${window.zbSplit.uploadRoute(kind)}?${q}`);
        x.withCredentials = true;
        x.setRequestHeader('Content-Type', 'application/octet-stream');
        if (onProgress) x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
        x.onload = () => {
          let j = null;
          try {
            j = JSON.parse(x.responseText);
          } catch {}
          done(x.status === 200 ? j?.result || { ok: false, error: 'no answer' } : { ok: false, error: j?.error || `${x.status} ${x.statusText}` });
        };
        x.onerror = () => done({ ok: false, error: 'network error' });
        x.send(file);
      }),
    taskFiles: api('taskFiles'),
    deleteTaskFile: api('deleteTaskFile'),
    markOutputSeen: api('markOutputSeen'),
    dismissMissing: api('dismissMissing'),
    paidApiDecide: api('paidApiDecide'),
    outputPreview: async (runId, name) => {
      const url = outputUrl(runId, name);
      const r = await fetch(url, { method: 'HEAD', credentials: 'same-origin' });
      if (!r.ok) return { ok: false, error: `${r.status} ${r.statusText}` };
      const type = r.headers.get('content-type') || '';
      const size = Number(r.headers.get('content-length')) || null;
      if (/^image\//.test(type)) return { ok: true, kind: 'image', src: url, size };
      if (type === 'application/pdf') return { ok: true, kind: 'pdf', href: url, size };
      if (/^text\/|application\/json/.test(type)) {
        const t = await (await fetch(url, { credentials: 'same-origin' })).text();
        return { ok: true, kind: 'text', text: t.slice(0, 200 * 1024), size, href: url };
      }
      return { ok: true, kind: 'file', size, href: `${url}?download=1` };
    },
    outputOpen: async (runId, name, how) => {
      if (how === 'reveal') return call('revealOutput', runId, name); // only for a browser on the server machine
      const url = outputUrl(runId, name);
      clickLink(how === 'save' ? `${url}?download=1` : url, how === 'save');
      return { ok: true };
    },
    // Files · Changes panel (021 e2b): read-only, inside a registered project (src/files.js on the server).
    // revealFile (054): the server's Finder – the page shows it only when initial().web.local (a browser on the
    // server machine); the server refuses it (403) for any other client.
    revealFile: api('revealFile'),
    listDir: api('listDir'),
    listAllFiles: api('listAllFiles'),
    searchFiles: api('searchFiles'), // 261 e3
    readFile: api('readFile'),
    writeFile: api('writeFile'), // 231: the editor's Save (src/files/write.js)
    // 261 e2: tidying (src/files/ops.js); an upload into a folder: uploadFile('project', dir, folder, file, …)
    newFile: api('newFile'),
    newFolder: api('newFolder'),
    moveEntry: api('moveEntry'),
    entryInfo: api('entryInfo'),
    deleteEntry: api('deleteEntry'),
    gitStatus: api('gitStatus'),
    gitDiff: api('gitDiff'),
    fileUrl: (dir, rel, opts) => fileUrl(dir, rel, !!opts?.download),
    openFile: async (dir, rel) => (clickLink(fileUrl(dir, rel), false), { ok: true }), // PDF / image: its own tab
    downloadFile: async (dir, rel) => (clickLink(fileUrl(dir, rel, true), true), { ok: true }),
    // a file an agent linked in Messages – preview data from the API, bytes from GET files/linked (src: the session)
    linkedFile: api('linkedFile'),
    linkedUrl: (src, p, opts) => `${far}files/linked?${new URLSearchParams({ src: JSON.stringify(src), path: p, ...(opts?.download ? { download: '1' } : {}) })}`,
    linkedDownload: async (src, p) => (clickLink(`${far}files/linked?${new URLSearchParams({ src: JSON.stringify(src), path: p, download: '1' })}`, true), { ok: true }),
    copyText,
    chatStart: api('chatStart'),
    chatSend: api('chatSend'),
    chatEvents: api('chatEvents'),
    chatDecide: api('chatDecide'),
    chatStop: api('chatStop'),
    termDecide: api('termDecide'),
    chatEnd: api('chatEnd'),
    // the Assistant (168)
    assistantOpen: api('assistantOpen'),
    assistantDrafts: api('assistantDrafts'),
    assistantChats: api('assistantChats'), // 170
    assistantDraftApprove: api('assistantDraftApprove'),
    assistantDraftEdit: api('assistantDraftEdit'),
    assistantDraftReject: api('assistantDraftReject'),
    // 210: the Assistant's panel – pings, quick replies
    assistantPings: api('assistantPings'),
    assistantPingReply: api('assistantPingReply'),
    assistantPingDismiss: api('assistantPingDismiss'),
    // 228: sessions left alone – the panel's briefing
    assistantStale: api('assistantStale'),
    assistantStaleSnooze: api('assistantStaleSnooze'),
    assistantStaleReply: api('assistantStaleReply'),
    assistantStaleEnd: api('assistantStaleEnd'),
    // the log of messages sent to agents: list, dismiss one, report what never reached the server
    messageLog: api('messageLog'),
    messageLogRemove: api('messageLogRemove'),
    messageReport: api('messageReport'),
    externalSession: api('externalSession'),
    subagentThread: api('subagentThread'),
    externalContinue: api('externalContinue'),
    // built-in terminal – PTYs live on the server; this page attaches to the ones it shows
    ptyOpen: async (dir, kind, ref, size) => {
      const r = await request('pty:open', [dir, kind, ref, size]);
      if (r?.error) r.error = onlyThere(r.error);
      if (r?.ok) openPtys.set(r.id, r.total || 0);
      return r;
    },
    ptyAttach: async (id, size, from) => {
      // 153: offline (a cold start of the phone app) – the session's window opens from what was kept (its Messages,
      // the end of its output); the real attach follows on reconnect (reattach asks for the rest after `total`)
      const key = `a:pty:${id}`;
      if (offCache && !(ws && ws.readyState === 1) && from == null) {
        await offCache.ready;
        const c = offCache.get(key);
        if (c?.ok) {
          openPtys.set(id, c.total || 0);
          return { ...c, cached: true };
        }
      }
      const r = await request('pty:attach', [id, size, from ?? null]);
      if (r?.ok) openPtys.set(id, r.total || 0);
      if (r?.ok && offCache && from == null) {
        const buf = String(r.buffer || '');
        offCache.put(key, { ...r, buffer: buf.length > 65536 ? buf.slice(-65536) : buf });
      }
      return r;
    },
    ptyDetach: (id) => {
      openPtys.delete(id);
      send({ t: 'pty:detach', id });
    },
    // a big paste goes in pieces – one WebSocket message must stay under the server's limit (1 MiB)
    ptyWrite: (id, d, now) => writePlain(id, d, now),
    ptyWriteAck: writeAck, // 146: confirmed by the server – Messages shows "Not sent – Retry" when it is not
    ptyResize: (id, cols, rows) => send({ t: 'pty:resize', id, cols, rows }),
    // 146: a reply that never comes (a dead socket) must not stop the Messages poll for good
    // 153: without the socket the conversation kept on this device answers at once (no 20 s wait)
    ptyMessages: async (id, since, sent) => {
      const up = !!(ws && ws.readyState === 1);
      if (!up) {
        const c = await cachedRead('ptyMessages', [id]);
        if (c) return c;
      }
      const r = await request('pty:messages', [], { id, since, ...(sent ? { sent } : {}) }, 20000);
      if (r?.ok) keepRead('ptyMessages', [id], r);
      else if (r?.timeout || /no connection/i.test(r?.error || '')) return (await cachedRead('ptyMessages', [id])) || r;
      return r;
    },
    ptySubagent: (id, agentId) => request('pty:subagent', [], { id, agentId }),
    // this page shows the terminal now; the Inbox answers a live session (a reply, a question's options)
    ptyWatch: (id) => send({ t: 'pty:watch', id }),
    // only over an open connection: queued, it would go out later although the page said "not sent"
    ptyReply: async (id, text, opts) => (ws?.readyState === 1 ? request('pty:reply', [id, text, opts || null], {}, WRITE_WAIT_MS) : { ok: false, offline: true, error: 'No connection to the server' }),
    ptyAnswer: (id, qid, answers) => request('pty:answer', [id, qid, answers]),
    ptyKill: (id) => send({ t: 'pty:kill', id }),
    onPtyData: on('pty:data'),
    onPtyExit: on('pty:exit'),
    onPtyReset: on('pty:reset'),
    onPtyReady: on('pty:ready'),
    // "All projects" overview
    overview: api('overview'),
    // Learn
    learnState: api('learnState'),
    learnMark: api('learnMark'),
    // Hermes subagent limit
    hermesSubagents: api('hermesSubagents'),
    setHermesSubagents: api('setHermesSubagents'),
    // Settings → Sessions
    sessionSettings: api('sessionSettings'),
    setSessionSettings: api('setSessionSettings'),
    // Settings → Agents
    agents: api('agents'),
    agentsCheck: api('agentsCheck'),
    // the Context screen
    contextStatus: api('contextStatus'),
    // Apply in a project
    contextPlan: api('contextPlan'),
    contextApply: api('contextApply'),
    contextUndo: api('contextUndo'),
    // local diagnostic logs (on the server): Settings → Diagnostics, the page's errors / long tasks (diag.js)
    diagStatus: api('diagStatus'),
    diagReport: api('diagReport'),
    diagExport: api('diagExport'), // { name, text } – the page saves it as a download
    diagOpenFolder: api('diagOpenFolder'),
    // Report a bug (built on the server – the same code as `domek bug`)
    bugReport: api('bugReport'),
    bugReportUrl: api('bugReportUrl'),
    bugSaveDiagnostics: api('bugSaveDiagnostics'), // the .tar.gz is saved on the server machine (its Downloads)
    bugSend: api('bugSend'), // 190: "Send to domek.sh" – the server posts it to bugs.domek.sh
    webPush, // 092
    // dictation (057, src/dictation.js): models / settings over the JSON API; the recording (16 kHz WAV) as a raw body
    dictationStatus: api('dictationStatus'),
    dictationSettings: api('dictationSettings'),
    dictationDownload: api('dictationDownload'),
    dictationCancel: api('dictationCancel'),
    dictationDelete: api('dictationDelete'),
    dictationLive: true, // ?partial=1 – the recording so far, while the user speaks
    dictationTranscribe: async (wav, opts) => {
      try {
        // &lang= – the language the page fixed for this dictation
        const q = new URLSearchParams();
        if (opts?.partial) q.set('partial', '1');
        if (opts?.language) q.set('lang', opts.language);
        const r = await sendRaw('dictation/transcribe', q, wav, 'audio/wav');
        let j = null;
        try {
          j = await r.json();
        } catch {}
        return r.ok ? j?.result || { ok: false, error: 'no answer' } : { ok: false, error: j?.error || `${r.status} ${r.statusText}` };
      } catch (e) {
        return { ok: false, error: e.message || 'network error' };
      }
    },
    // update badge
    updateStatus: api('updateStatus'),
    whatsNew: api('whatsNew'), // 176
    dismissUpdate: api('dismissUpdate'),
    runUpdate: api('runUpdate'),
    restartApp: api('restartApp'),
    stopOldProcesses: api('stopOldProcesses'), // 122
    setUpdateMode: api('setUpdateMode'), // only from a browser on the server machine
    dismissAutoFailure: api('dismissAutoFailure'),
    rendered: async () => {},
    onChanged: on('changed'),
    // 151: changes come pushed right now (connected to a server with the 'sync' cap) – polling is only a fallback
    pushLive: () => !!(ws && ws.readyState === 1 && syncCap),
    onConn: on('conn'), // the server connection came back (true) / was lost (false)
    connected: () => !!(ws && ws.readyState === 1),
    // 153: the last state kept on this device – when it came from the server (0 = nothing kept), and wiping it
    offline: { asOf: () => offCache?.savedAt() || 0, clear: () => offCache?.clear() },
    reconnectNow: () => {
      retryMs = 1000;
      scheduleConnect(true);
    },
    pairingInfo: api('pairingInfo'),
    serveAddresses: api('serveAddresses'), // addresses without a pairing code (Settings → ntfy / Telegram)
    enableTailscaleServe: api('enableTailscaleServe'), // only from a browser on the server machine
    // Settings → Computers (260, src/server/computers.js); add / rename / remove only from a browser on the server machine
    otherInboxes: api('otherInboxes'), // 260 e4: what waits on the other computers
    computers: api('computers'),
    computerStatus: api('computerStatus'),
    computerAdd: api('computerAdd'),
    computerRename: api('computerRename'),
    computerRemove: api('computerRemove'),
    // Settings → Notifications → More channels → ntfy (src/ntfy.js)
    ntfySettings: api('ntfySettings'),
    setNtfySettings: api('setNtfySettings'),
    ntfyTest: api('ntfyTest'),
    // Settings → Notifications → More channels → Telegram (src/telegram.js)
    telegramSettings: api('telegramSettings'),
    setTelegramSettings: api('setTelegramSettings'),
    telegramPair: api('telegramPair'),
    telegramUnpair: api('telegramUnpair'),
    telegramTest: api('telegramTest'),
    gitStage: api('gitStage'),
    gitUnstage: api('gitUnstage'),
    gitRevert: api('gitRevert'),
    // the page's files changed on the server – fn(version); one heard before this call comes right away
    onShell: (fn) => {
      const off = on('shell')(fn);
      if (newShell) setTimeout(() => fn(newShell), 0);
      return off;
    },
    // 146 e2: fn(true) – the server runs older code than this page (no caps in its hello); one heard before comes now
    // 260: the chosen computer – null while the page works on the main one; onMachine(fn): its state changed
    machineState: () => (M ? { id: M.id, name: M.name, ...peer } : null),
    onMachine: on('machine'),
    onOldServer: (fn) => {
      const off = on('oldServer')(fn);
      if (oldServer) setTimeout(() => fn(true), 0);
      return off;
    },
  };
  if (desk) {
    const seen = async (r) => {
      await peerAnswer(r);
      if (r.away) setPeer(r.away.peer);
      return r;
    };
    window.ccs = window.zbFarLink.api({ desk, app, web: window.ccs, split: window.zbSplit, machine: M, seen });
  }
})();
