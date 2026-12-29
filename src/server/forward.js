// 260 e2: work on another computer through this one. The page always comes from the main computer (this serve) and talks
// only to it; what is under /at/<computer id>/ goes on to that computer with our own access (computers.js) – its page
// is never served here. Rules (the ones shared with the desktop app: peer-link.js):
//  - only the routes of routeOf() and only the methods of machine-split.js THERE: no /auth/*, no list of computers, no
//    second hop. The path and query are built anew, never the caller's address.
//  - the caller is checked first (token + Origin, as for every other call); then we connect.
//  - for the other computer we are a remote device: what it allows only locally stays closed (its 403 is passed on).
//  - its answers count as untrusted: of its headers only the length, a type and a file name of known shapes are used, the
//    protective ones are ours. What could run as a script on our origin goes out as a download of plain bytes.
//  - a 401 from there is not a 401 of ours (the page would sign itself out): 502 + { computer: { state: 'revoked' } }.
import { WebSocketServer } from 'ws';
import { computerTarget } from './computers.js';
import { apiMax, awayOf, CLOSE, CONNECT_MS, dial, dropRemoved, FAR_PING_MS, fileHeaders, FRAME_UP, GONE, HIGH, limiter, LOW, markOf, passOn, problem, routeOf, tooLarge } from './peer-link.js';

export { apiMax, CLOSE, fileHeaders, routeOf };

const PING_MS = 30_000;

export const atPath = (pathname) => {
  const m = /^\/at\/(cmp_[a-f0-9]{1,40})(\/.*)$/.exec(pathname);
  return m ? { id: m[1], rest: m[2] } : null;
};

/**
 * sendJson, headers, originOk – serve's own; auth(req) → { ok, owner }; alive(owner) → is that access still valid;
 * hello() → what our page must know from us, not from the other computer ({ shell }).
 */
export function createForward({ sendJson, headers, originOk, auth, alive, hello, connectMs = CONNECT_MS, farPingMs = FAR_PING_MS }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: FRAME_UP });
  wss.on('error', () => {});
  const open = new Set(); // { id, mark, owner, close(state) } – what is on its way through us now
  const stillIn = (owner) => {
    try {
      return alive(owner);
    } catch {
      return true; // the sessions file unreadable for a moment: it was checked just now, enforce() looks again
    }
  };

  async function request(req, res, at, url) {
    const drop = (code, body) => {
      if (res.headersSent) return res.destroy();
      sendJson(res, code, body);
      req.resume();
    };
    const who = auth(req);
    if (!who.ok) return drop(401, { error: 'token needed' });
    if (!originOk(req)) return drop(403, { error: 'bad origin' });
    const route = routeOf(at.rest);
    if (!route) return drop(404, { error: 'not found' });
    if (req.method !== route.method && !(route.file && req.method === 'HEAD')) return drop(405, { error: `${route.method} only` });
    if (route.api && !/^application\/json\b/i.test(req.headers['content-type'] || '')) return drop(415, { error: 'JSON only' });
    const len = Number(req.headers['content-length']);
    if (route.max && Number.isFinite(len) && len > route.max) return drop(413, { error: tooLarge(route.max) });
    const target = computerTarget(at.id);
    const name = target?.name || null;
    if (!target) return drop(502, problem(at.id, 'unknown', GONE));

    const stop = new AbortController();
    const entry = { id: at.id, mark: markOf(at.id), owner: who.owner, close: () => stop.abort() };
    open.add(entry);
    res.once('close', () => {
      open.delete(entry);
      if (!res.writableFinished) stop.abort(); // the page went away
    });
    const head = {};
    for (const k of ['content-type', 'content-length', 'accept']) if (req.headers[k] != null) head[k] = req.headers[k];
    let body = null;
    let over = false;
    if (route.max) {
      body = limiter(route.max);
      body.once('error', (e) => (over = e.code === 'TOO_LARGE'));
      req.once('error', () => stop.abort());
      req.pipe(body);
    }
    let r;
    try {
      r = await passOn(at.id, route, { name, rest: at.rest, method: req.method, search: url.search, headers: head, body, signal: stop.signal, connectMs });
    } catch (e) {
      if (res.destroyed) return;
      if (over) return drop(413, { error: tooLarge(route.max) });
      if (stop.signal.aborted) return drop(502, problem(at.id, 'unknown', `The connection to “${name}” was closed.`, name));
      const away = awayOf(name, e);
      return drop(502, problem(at.id, away.state, away.error, name));
    }
    const more = r.statusCode === 200 && route.file ? fileHeaders(r.headers) : { 'Content-Type': 'application/json; charset=utf-8' };
    const size = r.headers['content-length'];
    if (/^\d{1,15}$/.test(size || '')) more['Content-Length'] = size;
    const csp = more['Content-Security-Policy'];
    if (csp === null) delete more['Content-Security-Policy'];
    headers(res, more);
    if (csp === null) res.removeHeader('Content-Security-Policy');
    res.writeHead(r.statusCode);
    r.on('error', () => res.destroy());
    r.once('aborted', () => res.destroy()); // cut in the middle: the page must not take half a file for a whole one
    r.pipe(res);
  }

  /** One direction of a WebSocket: from is not read while `to` cannot keep up. */
  function pump(from, to, accept = () => true) {
    from.on('message', (data, binary) => {
      if (to.readyState !== 1 || !accept(binary)) return;
      to.send(data, { binary: false }, () => {
        if (from.isPaused && to.bufferedAmount < LOW) from.resume();
      });
      if (to.bufferedAmount > HIGH) from.pause();
    });
  }
  const say = (ws, obj) => ws.readyState === 1 && ws.send(Buffer.from(JSON.stringify(obj)), { binary: true });

  function upgrade(req, socket, head, at) {
    const deny = (code, text) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (at.rest !== '/ws') return deny(404, 'Not Found');
    if (!originOk(req)) return deny(403, 'Forbidden');
    const who = auth(req);
    if (!who.ok) return deny(401, 'Unauthorized');
    // the other side first: the page's socket opens only when that one is open; otherwise it opens and closes at once
    // with a code the page understands (a refused upgrade tells a page nothing)
    let far = null;
    let ws = null;
    let settled = false;
    const access = markOf(at.id);
    const entry = {
      id: at.id,
      mark: access,
      owner: who.owner,
      close: (state) => {
        if (!open.delete(entry)) return; // the first reason counts
        far?.terminate();
        if (!ws) socket.destroy();
        else if (!state) ws.terminate();
        else {
          ws.close(CLOSE[state] || CLOSE.offline, state);
          setTimeout(() => ws.terminate(), 1000).unref();
        }
      },
    };
    const accept = (fn) => {
      if (settled) return;
      settled = true;
      if (socket.destroyed || !stillIn(who.owner)) return (socket.destroy(), entry.close());
      wss.handleUpgrade(req, socket, head, (w) => {
        ws = w;
        ws.alive = true;
        ws.on('pong', () => (ws.alive = true));
        ws.on('error', () => ws.terminate());
        ws.on('close', () => (far?.terminate(), open.delete(entry)));
        fn();
      });
    };
    const fail = (state) => (settled ? entry.close(state) : accept(() => entry.close(state)));
    open.add(entry);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => (far?.terminate(), open.delete(entry)));
    if (!access) return fail('unknown');
    far = dial(at.id, {
      connectMs,
      pingMs: farPingMs,
      onEnd: fail,
      onOpen: () =>
        accept(() => {
          // binary = from us, text = from the other computer: it cannot pass for the main one (its own binary is dropped)
          say(ws, { t: 'main', args: [hello()] });
          pump(far, ws, (binary) => !binary);
          pump(ws, far, (binary) => !binary);
        }),
    });
    if (!far) fail('unknown');
  }

  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      try {
        ws.ping();
      } catch {}
    }
  }, PING_MS);
  pinger.unref?.();

  return {
    request: (req, res, at, url) => request(req, res, at, url).catch(() => (res.headersSent ? res.destroy() : sendJson(res, 500, { error: 'cannot pass this on' }))),
    upgrade,
    /** Ends what goes through for someone whose access ended here, and to a computer taken off the list / paired anew. */
    enforce(ok) {
      for (const e of [...open]) if (!ok(e.owner)) e.close();
      dropRemoved(open);
    },
    /** Our page's files changed (068): the pages that look at another computer hear it from us. */
    announce() {
      for (const ws of wss.clients) say(ws, { t: 'main', args: [hello()] });
    },
    close() {
      clearInterval(pinger);
      for (const e of [...open]) e.close();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
