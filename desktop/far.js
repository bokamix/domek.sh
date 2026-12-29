// 260 e3: the desktop app's window works on another computer. The page asks over IPC ("far:…"), this process connects
// with our access (src/server/computers.js) – with no domek serve running here. The same rules as in serve's forward.js
// (src/server/peer-link.js), and:
//  - the page names the computer in every call; it gets answers, never an address, a header or the secret
//  - a file for the window is a data: URL of a type from our list (an <img>) or plain text; one to keep goes where the
//    user said in the dialog; one to open is a copy in a folder of its own, only a picture or a PDF, with our extension
//  - from the other computer's WebSocket only text goes to the page, as one message of the channel "far:ws"
// No Electron in here: main.js gives the dialog and the opening (tested in test/far-desktop.test.js).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { computerTarget } from '../src/server/computers.js';
import { awayOf, CLOSE, CONNECT_MS, dial, dropRemoved, FAR_PING_MS, fileHeaders, FRAME_DOWN, FRAME_UP, GONE, HIGH, limiter, LOW, markOf, MB, passOn, problem, routeOf, tooLarge } from '../src/server/peer-link.js';

const PREVIEW_MAX = 20 * MB; // the same as ccs:fileData
const TEXT_MAX = 200 * 1024; // the same as ccs:outputPreview
const OPEN_MAX = 200 * MB;
const OPENS = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico' };
const NOT_OPENED = 'this type of file is not opened from here – download it';

/** A file name from another computer as a plain name here: no folders, no hidden file, no invisible or special characters. */
export function safeName(name) {
  const s = String(name ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\p{C}\p{Zl}\p{Zp}:*?"<>|]/gu, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  const ext = path.extname(s).slice(0, 20);
  return (s.length > 120 ? s.slice(0, 120 - ext.length) + ext : s) || 'file';
}

/** Downloaded, not made here: macOS asks before it runs such a file (as for a browser's download). */
function quarantine(file) {
  if (process.platform !== 'darwin') return Promise.resolve();
  const v = `0081;${Math.floor(Date.now() / 1000).toString(16)};domek.sh;`;
  return new Promise((ok) => execFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', v, file], () => ok()));
}

const json = (status, body) => ({ status, body });
const bytesOf = (b) => (b instanceof ArrayBuffer ? Buffer.from(b) : ArrayBuffer.isView(b) ? Buffer.from(b.buffer, b.byteOffset, b.byteLength) : null);
const paramsOf = (o) => new URLSearchParams(Object.entries(o && typeof o === 'object' ? o : {}).filter(([, v]) => typeof v === 'string'));

/**
 * saveDialog(name) → path | null; openPath(file) → '' | an error. key: the window (its webContents id) – detach(key)
 * ends all it has on its way.
 */
export function createFar({ saveDialog, openPath, tmp = os.tmpdir(), connectMs = CONNECT_MS, farPingMs = FAR_PING_MS, checkMs = 2000 }) {
  const open = new Set(); // { id, mark, key, close(state) }
  const socks = new Map(); // `${key}:${n}` → { send, taken, close }
  const temps = new Set();

  /**
   * One call: fn(ask, name) – ask(route opts) → the response. → what fn returned, or { status: 502, body: { error,
   * computer } } as domek serve answers when the computer did not take it.
   */
  async function withFar(key, id, fn) {
    let name = null;
    const stop = new AbortController();
    const entry = { id, key, mark: null, close: () => stop.abort() };
    try {
      const target = typeof id === 'string' ? computerTarget(id) : null;
      if (!target) return json(502, problem(id, 'unknown', GONE));
      name = target.name;
      entry.mark = markOf(id);
      open.add(entry);
      return await fn((route, opts) => passOn(id, route, { ...opts, name, signal: stop.signal, connectMs }), name);
    } catch (e) {
      if (e?.local) return json(200, { result: { ok: false, error: e.message } }); // this computer's own trouble (the disk)
      if (stop.signal.aborted) return json(502, problem(id, 'unknown', `The connection to “${name}” was closed.`, name));
      const away = awayOf(name, e);
      return json(502, problem(id, away.state, away.error, name));
    } finally {
      open.delete(entry);
    }
  }
  async function readAll(r, max) {
    const parts = [];
    let n = 0;
    for await (const c of r) {
      n += c.length;
      if (n > max) throw Object.assign(new Error('too large'), { away: { state: 'offline', error: 'The answer is too large.' } });
      parts.push(c);
    }
    return Buffer.concat(parts);
  }
  const answer = async (r) => ({ status: r.statusCode, text: (await readAll(r, FRAME_DOWN)).toString('utf8') });
  /** An error of domek.sh there ({ error }) as the { ok: false } a page shows. */
  async function said(r) {
    let e = null;
    try {
      e = JSON.parse((await readAll(r, MB)).toString('utf8')).error;
    } catch {}
    return json(200, { result: { ok: false, error: typeof e === 'string' ? e.slice(0, 500) : `error ${r.statusCode}` } });
  }

  /** A method of window.ccs → { status, text } (the text: JSON, read by the page) | { status, body }. */
  async function call(key, id, name, args) {
    const rest = `/api/${name}`;
    const route = typeof name === 'string' ? routeOf(rest) : null;
    if (!route) return json(404, { error: 'not a method of another computer' });
    const body = JSON.stringify(Array.isArray(args) ? args : []);
    if (Buffer.byteLength(body) > route.max) return json(413, { error: tooLarge(route.max) });
    return withFar(key, id, async (ask) => answer(await ask(route, { rest, headers: { 'Content-Type': 'application/json' }, body })));
  }
  /** Raw bytes to one of the upload routes (an attachment, a file of an automation, an answer, a recording). */
  async function upload(key, id, rest, params, bytes, type) {
    const route = typeof rest === 'string' ? routeOf(rest) : null;
    if (!route || route.api || route.method !== 'POST') return json(404, { error: 'not found' });
    const body = bytesOf(bytes);
    if (!body) return json(400, { error: 'expected the file bytes' });
    if (body.length > route.max) return json(413, { error: tooLarge(route.max) });
    return withFar(key, id, async (ask) => answer(await ask(route, { rest, search: paramsOf(params), headers: { 'Content-Type': type === 'audio/wav' ? type : 'application/octet-stream' }, body })));
  }

  const fileRoute = (rest) => {
    const route = typeof rest === 'string' ? routeOf(rest) : null;
    return route?.file ? route : null;
  };
  /** What is there: { type, size } – our type (fileHeaders), never the other computer's word. */
  const facts = (r) => ({ type: fileHeaders(r.headers)['Content-Type'].split(';')[0], size: /^\d{1,15}$/.test(r.headers['content-length'] || '') ? Number(r.headers['content-length']) : null });

  /** For the window: { ok, kind: image | pdf | text | file, type, size, url? (data:), text? }. */
  function preview(key, id, rest, params) {
    const route = fileRoute(rest);
    if (!route) return json(404, { error: 'not found' });
    return withFar(key, id, async (ask) => {
      const r = await ask(route, { rest, search: paramsOf(params) });
      if (r.statusCode !== 200) return said(r);
      const { type, size } = facts(r);
      const out = { ok: true, type, size };
      const done = (more) => (r.destroy(), json(200, { result: { ...out, ...more } }));
      if (type === 'application/pdf') return done({ kind: 'pdf' });
      if (type.startsWith('image/')) {
        if (size > PREVIEW_MAX) return done({ kind: 'image', error: 'file too large for a preview (over 20 MB)' });
        const buf = await readAll(r, PREVIEW_MAX);
        return done({ kind: 'image', size: buf.length, url: `data:${type};base64,${buf.toString('base64')}` });
      }
      if (type !== 'text/plain') return done({ kind: 'file' });
      const parts = [];
      let n = 0;
      for await (const c of r) {
        parts.push(c);
        if ((n += c.length) >= TEXT_MAX) break;
      }
      return done({ kind: 'text', text: Buffer.concat(parts).toString('utf8').slice(0, TEXT_MAX) });
    });
  }

  /** The body into `file` – whole or not at all. */
  async function store(r, file, max) {
    const { size } = facts(r);
    const part = `${file}.${process.pid}.part`;
    let n = 0;
    const count = new Transform({
      transform(c, _e, cb) {
        n += c.length;
        cb(null, c);
      },
    });
    const out = fs.createWriteStream(part, { flags: 'wx' });
    let disk = null;
    out.once('error', (e) => (disk = e));
    try {
      await pipeline(r, limiter(max), count, out);
      if (size != null && n !== size) throw Object.assign(new Error('cut'), { code: 'ECONNRESET' });
      await quarantine(part);
      fs.renameSync(part, file);
    } catch (e) {
      try {
        fs.unlinkSync(part);
      } catch {}
      if (e.code === 'TOO_LARGE') throw Object.assign(new Error('the file is too large'), { local: true });
      if (disk || e.syscall === 'rename') throw Object.assign(new Error(`could not save the file (${e.code || 'error'})`), { local: true });
      throw e;
    }
  }
  /** "Download": asked where first; nothing is opened afterwards. */
  function save(key, id, rest, params, name) {
    const route = fileRoute(rest);
    if (!route) return json(404, { error: 'not found' });
    return withFar(key, id, async (ask) => {
      const search = paramsOf({ ...params, download: '1' });
      // is it there and may we? before the user picks a place for it
      const head = await ask(route, { rest, search });
      if (head.statusCode !== 200) return said(head);
      head.destroy();
      const file = await saveDialog(safeName(name));
      if (!file) return json(200, { result: { ok: false, canceled: true } });
      const r = await ask(route, { rest, search });
      if (r.statusCode !== 200) return said(r);
      await store(r, file, Infinity);
      return json(200, { result: { ok: true, path: file } });
    });
  }
  /** "Open PDF": a copy in a temporary folder, in the system's app – pictures and PDF only, the extension is ours. */
  function openFile(key, id, rest, params, name) {
    const route = fileRoute(rest);
    if (!route) return json(404, { error: 'not found' });
    return withFar(key, id, async (ask) => {
      const r = await ask(route, { rest, search: paramsOf(params) });
      if (r.statusCode !== 200) return said(r);
      const ext = Object.hasOwn(OPENS, facts(r).type) ? OPENS[facts(r).type] : null;
      if (!ext) return (r.destroy(), json(200, { result: { ok: false, error: NOT_OPENED } }));
      let dir;
      try {
        dir = fs.mkdtempSync(path.join(tmp, 'domek-open-'));
      } catch (e) {
        r.destroy();
        throw Object.assign(new Error(`could not make a temporary folder (${e.code || 'error'})`), { local: true });
      }
      temps.add(dir);
      const base = safeName(name);
      const file = path.join(dir, `${path.basename(base, path.extname(base)) || 'file'}.${ext}`);
      await store(r, file, OPEN_MAX);
      const err = await openPath(file);
      return json(200, { result: err ? { ok: false, error: err } : { ok: true } });
    });
  }

  /** The other computer's WebSocket for one page. send(n, 'open' | 'msg' | 'close', value). */
  function wsOpen(key, send, id, n) {
    const at = `${key}:${n}`;
    if (!Number.isInteger(n) || socks.has(at)) return;
    let sock = null;
    let waiting = 0; // characters sent to the page it has not taken yet
    const entry = {
      id,
      key,
      mark: null,
      close(state, code = CLOSE[state] || CLOSE.offline) {
        if (!open.delete(entry)) return; // the first reason counts
        socks.delete(at);
        sock?.terminate();
        if (state) send(n, 'close', code);
      },
    };
    open.add(entry);
    socks.set(at, {
      close: () => entry.close(),
      taken(chars) {
        waiting = Math.max(0, waiting - (Number(chars) || 0));
        if (sock?.isPaused && waiting < LOW) sock.resume();
      },
      send(text) {
        if (typeof text !== 'string' || sock?.readyState !== 1) return;
        if (Buffer.byteLength(text) > FRAME_UP) return entry.close('offline', 1009); // as on serve's WebSocket
        if (sock.bufferedAmount > FRAME_DOWN) return entry.close('offline');
        sock.send(text);
      },
    });
    try {
      entry.mark = typeof id === 'string' ? markOf(id) : null;
      sock = entry.mark ? dial(id, { connectMs, pingMs: farPingMs, onEnd: (state) => entry.close(state), onOpen: () => send(n, 'open') }) : null;
    } catch {}
    if (!sock) return entry.close('unknown');
    sock.on('message', (data, binary) => {
      if (binary || !open.has(entry)) return;
      const text = String(data);
      send(n, 'msg', text);
      if ((waiting += text.length) > HIGH) sock.pause();
    });
  }

  const enforce = () => dropRemoved(open);
  const timer = setInterval(enforce, checkMs); // removed or paired anew by another process (domek serve)
  timer.unref?.();

  const far = {
    call,
    upload,
    preview,
    save,
    openFile,
    wsOpen,
    wsSend: (key, n, text) => socks.get(`${key}:${n}`)?.send(text),
    wsTaken: (key, n, chars) => socks.get(`${key}:${n}`)?.taken(chars),
    wsClose: (key, n) => socks.get(`${key}:${n}`)?.close(),
    enforce,
    /** The page went away (reload, crash, closed). */
    detach(key) {
      for (const e of [...open]) if (e.key === key) e.close();
    },
    close() {
      clearInterval(timer);
      for (const e of [...open]) e.close();
      for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
      temps.clear();
    },
    /** handle / on: main.js's, which check the sender; viewerOf(e) → { key, send(channel, …) }. */
    wire({ handle, on, viewerOf }) {
      for (const name of ['call', 'upload', 'preview', 'save', 'openFile']) handle(`far:${name}`, (e, ...args) => far[name](viewerOf(e).key, ...args));
      on('far:wsOpen', (e, id, n) => {
        const v = viewerOf(e);
        far.wsOpen(v.key, (...m) => v.send('far:ws', ...m), id, n);
      });
      for (const name of ['wsSend', 'wsTaken', 'wsClose']) on(`far:${name}`, (e, ...args) => far[name](viewerOf(e).key, ...args));
    },
  };
  return far;
}
