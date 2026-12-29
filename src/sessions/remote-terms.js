// The desktop app as one more viewer of the shared sessions of `domek serve` (036): when a serve hosts them
// (session-host.js), the app's terminals open there and the app attaches to them through the local socket – the same
// PTY as `domek claude` in a terminal and the phone. Without a serve the app keeps its own PTYs (desktop/terminal.js).
// One socket connection per page (viewer key = webContents id), so "this page is attached" means the same as for a
// page of serve. Events go to the page exactly like the local ones: send('pty:data' | 'pty:exit', id, …).
import { connect } from './attach-cli.js';
import { findServer } from './session-host.js';

const WRITE_CHUNK = 65536;

export function createRemoteTerms({ find = findServer, listMaxAgeMs = 1500, writeWaitMs = 10_000 } = {}) {
  const pages = new Map(); // viewer key -> { conn, ids: Set, send }
  let listConn = null;
  let cache = { at: 0, list: [] };

  const available = () => !!find();

  async function pageConn(key, send) {
    let p = pages.get(key);
    if (p && p.conn.ws.readyState <= 1) {
      p.send = send;
      await p.conn.opened;
      return p;
    }
    const conn = connect(find());
    p = { conn, ids: new Set(), send };
    pages.set(key, p);
    const page = p;
    conn.on((m) => {
      if (m.t === 'shell' && Array.isArray(m.caps)) page.ack = m.caps.includes('ack'); // an older serve confirms nothing
      if (!['pty:data', 'pty:exit', 'pty:ready'].includes(m.t)) return;
      const args = Array.isArray(m.args) ? m.args : [];
      if (!page.ids.has(args[0])) return;
      if (m.t === 'pty:exit') page.ids.delete(args[0]);
      try {
        page.send(m.t, ...args);
      } catch {}
      if (m.t === 'pty:exit') cache.at = 0;
    });
    conn.ws.on('error', () => {});
    conn.ws.on('close', () => {
      if (pages.get(key) === page) pages.delete(key);
      // the server went away: the page's terminals of it have ended for this page
      for (const id of page.ids) {
        try {
          page.send('pty:exit', id, { exitCode: null, signal: null, lost: true });
        } catch {}
      }
      page.ids.clear();
    });
    await conn.opened;
    return p;
  }

  async function call(key, send, t, args) {
    try {
      const p = await pageConn(key, send);
      const r = await p.conn.request(t, args);
      if (r?.ok && r.id) p.ids.add(r.id);
      cache.at = 0;
      return r;
    } catch (e) {
      return { ok: false, unreachable: true, error: `domek serve: ${e.message}` };
    }
  }

  /** The live terminals of the serve (for Active / the history's ● live), cached for a moment; [] without a serve. */
  async function list() {
    if (Date.now() - cache.at < listMaxAgeMs) return cache.list;
    if (!available()) {
      cache = { at: Date.now(), list: [] };
      return [];
    }
    try {
      if (!listConn || listConn.ws.readyState > 1) {
        listConn = connect(find());
        listConn.ws.on('error', () => {});
      }
      await listConn.opened;
      const r = await Promise.race([listConn.request('pty:list', []), new Promise((ok) => setTimeout(() => ok(null), 2000))]);
      cache = { at: Date.now(), list: (r?.sessions || []).map((s) => ({ ...s, remote: true })) };
    } catch {
      listConn = null;
      cache = { at: Date.now(), list: [] };
    }
    return cache.list;
  }

  /**
   * ✎ on a session the serve hosts (036 e2): renamed there – the history entry and the live terminal's title, so its
   * head (here, on the phone, in `domek attach`) shows the new name. null = the serve does not host dir + runId.
   */
  async function rename(dir, ref, name) {
    const hosted = (await list()).some((t) => t.dir === dir && t.runId && t.runId === ref);
    if (!hosted) return null;
    try {
      if (!listConn || listConn.ws.readyState > 1) {
        listConn = connect(find());
        listConn.ws.on('error', () => {});
      }
      await listConn.opened;
      const r = await Promise.race([listConn.request('pty:rename', [dir, ref, name]), new Promise((ok) => setTimeout(() => ok(null), 3000))]);
      cache.at = 0;
      return r || null; // no answer (a serve from before pty:rename): renamed here, its terminal title stays
    } catch {
      return null; // the serve went away meanwhile: renamed here
    }
  }

  const owns = (key, id) => !!pages.get(key)?.ids.has(id);
  const fwd = (key, t, extra) => pages.get(key)?.conn.send(t, extra);

  /** an Inbox action on a session of the serve (pty:reply / pty:answer) – no page connection needed. null = no serve. */
  async function callServe(t, args) {
    if (!available()) return null;
    try {
      if (!listConn || listConn.ws.readyState > 1) {
        listConn = connect(find());
        listConn.ws.on('error', () => {});
      }
      await listConn.opened;
      const r = await Promise.race([listConn.request(t, args), new Promise((ok) => setTimeout(() => ok(null), 3000))]);
      cache.at = 0;
      return r || null;
    } catch {
      return null;
    }
  }

  return {
    available,
    list,
    rename,
    owns,
    call: callServe,
    watch: (key, id) => owns(key, id) && fwd(key, 'pty:watch', { id }),
    open: (key, send, dir, kind, ref, size) => call(key, send, 'pty:open', [dir, kind, ref, size || null]),
    attach: (key, send, id, size, from) => call(key, send, 'pty:attach', [id, size || null, Number.isInteger(from) ? from : null]),
    write: (key, id, d, now = false) => owns(key, id) && fwd(key, 'pty:write', { id, d: String(d ?? ''), ...(now ? { now: true } : {}) }),
    /**
     * A write that must arrive (a message from Messages): confirmed by the serve, in pieces under its frame limit, each with
     * the key a Retry repeats – like web-api.js writeAck. No connection / no answer = not sent, never a silent ok.
     */
    async writeAck(key, id, d, mkey = null, msg = null) {
      const p = pages.get(key);
      if (!p?.ids.has(id) || p.conn.ws.readyState !== 1) return { ok: false, offline: true, error: 'No connection to domek serve' };
      const s = String(d ?? '');
      if (!p.ack) {
        p.conn.send('pty:write', { id, d: s });
        return { ok: true, unconfirmed: true };
      }
      for (let i = 0; ; ) {
        let end = Math.min(i + WRITE_CHUNK, s.length);
        if (end < s.length && /[\uD800-\uDBFF]/.test(s[end - 1])) end--; // never split a surrogate pair
        let timer = null;
        const extra = { id, d: s.slice(i, end), ...(mkey ? { key: `${mkey}:${i}` } : {}), ...(msg ? { msg: end < s.length ? { ...msg, more: true } : msg } : {}) };
        const r = await Promise.race([p.conn.request('pty:write', [], extra), new Promise((ok) => (timer = setTimeout(() => ok({ ok: false, timeout: true, error: 'No answer from domek serve' }), writeWaitMs)))]);
        clearTimeout(timer);
        if (!r?.ok || r.done || end >= s.length) return r || { ok: false, error: 'not sent' };
        i = end;
      }
    },
    resize: (key, id, cols, rows) => owns(key, id) && fwd(key, 'pty:resize', { id, cols, rows }),
    detach(key, id) {
      if (!owns(key, id)) return;
      fwd(key, 'pty:detach', { id });
      pages.get(key).ids.delete(id);
    },
    kill: (key, id) => owns(key, id) && fwd(key, 'pty:kill', { id }),
    /**
     * 166: End session on a terminal of the serve this page is not attached to (any more) – its connection to the
     * serve was lost meanwhile (a restart of serve, the Mac asleep), or it ends a row of Active without opening it.
     * The serve ends only a terminal the page is attached to, so it attaches first – with `from` given, so a sleeping
     * session is not woken by it – then the kill goes out. Before this a kill of such a page went nowhere, the page said
     * "ended" and the session was back on the next refresh. → { ok } | { ok: false, gone, error }
     */
    async end(key, send, id) {
      if (!owns(key, id)) {
        const r = await call(key, send, 'pty:attach', [id, null, 0]);
        if (!r?.ok) return { ok: false, gone: !!r?.gone, error: r?.error || 'this terminal has ended' };
      }
      const p = pages.get(key);
      if (!p || p.conn.ws.readyState !== 1) return { ok: false, error: 'no connection to domek serve' };
      p.conn.send('pty:kill', { id });
      return { ok: true };
    },
    async messages(key, id, since, sent = null) {
      const p = pages.get(key);
      if (!p || !p.ids.has(id)) return null;
      return p.conn.request('pty:messages', [], { id, since, ...(sent ? { sent } : {}) });
    },
    /** 215: the kept output of a terminal this page is attached to (attached again with from: 0 – wakes nothing), or null. */
    async output(key, id) {
      const p = pages.get(key);
      if (!p || !p.ids.has(id)) return null;
      const r = await p.conn.request('pty:attach', [id, null, 0]);
      return typeof r?.buffer === 'string' ? r.buffer : null;
    },
    async subagent(key, id, agentId) {
      const p = pages.get(key);
      if (!p || !p.ids.has(id)) return null;
      return p.conn.request('pty:subagent', [], { id, agentId });
    },
    /** The page went away (reload, closed): its connection closes – the server detaches it from every terminal. */
    detachAll(key) {
      const p = pages.get(key);
      if (!p) return;
      pages.delete(key);
      p.ids.clear();
      p.conn.close();
    },
    close() {
      for (const k of [...pages.keys()]) this.detachAll(k);
      listConn?.close();
      listConn = null;
    },
  };
}

/** history rows / a run of a project: live: <id> for entries hosted by a live terminal of the serve. */
export function annotateRemote(view, list, dir = view?.dir) {
  if (!view || !list?.length) return view;
  const live = new Map(list.filter((t) => t.dir === dir && t.runId).map((t) => [t.runId, t.id]));
  if (!live.size) return view;
  if (Array.isArray(view.runs)) return { ...view, runs: view.runs.map((r) => (!r.live && live.has(r.id) ? { ...r, live: live.get(r.id) } : r)) };
  return !view.live && live.has(view.id) ? { ...view, live: live.get(view.id) } : view;
}
