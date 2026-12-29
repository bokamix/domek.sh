// 260: what may go to another computer and what may come back – the rules shared by the two that pass things on:
// domek serve for its pages (forward.js) and the desktop app for its window (desktop/far.js).
//  - only the routes of routeOf() and only the methods of machine-split.js THERE; path and query are built anew
//  - a file from there has the type and the headers decided here (fileHeaders), whatever that computer says
//  - a refusal is told by its state: offline · revoked · old (only this method is missing there) · unknown (off the list)
import fs from 'node:fs';
import { Transform } from 'node:stream';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { MAX_EDIT } from '../files/files.js';
import { accessMarks, computerTarget, requestComputer, whyOffline } from './computers.js';

const SPLIT = fileURLToPath(new URL('../../desktop/renderer/app/machine-split.js', import.meta.url));
/** Is this window.ccs method one of the chosen computer? (the list the page uses too) */
export const isForwarded = (() => {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(SPLIT, 'utf8'), ctx, { filename: SPLIT });
  return (name) => ctx.window.zbSplit.isThere(name);
})();

export const MB = 1024 * 1024;
export const CONNECT_MS = 6000;
const ANSWER_MS = 5 * 60_000; // slow by nature: a review, a catch-up, a model download
const FILE_MAX = 25 * MB; // the same as uploads.js / dictation.js there
export const FRAME_UP = MB; // a page's frame, as on our own WebSocket
export const FRAME_DOWN = 64 * MB; // a whole conversation or a terminal's kept output
export const HIGH = 4 * MB; // waiting to be sent on: the other side is not read until it falls under LOW
export const LOW = MB;
export const FAR_PING_MS = 10_000; // a computer that fell asleep closes nothing – its missing answer says it
export const CLOSE = { offline: 4503, revoked: 4401, unknown: 4404 };

/** The largest body of an API call – also for our own (serve.js). A file of the editor (MAX_EDIT) grows up to 6 times as JSON. */
export const apiMax = (name) => (name === 'writeFile' || name === 'newFile' ? 6 * MAX_EDIT + 64 * 1024 : MB);

/** path → { method, max, file } | null. Everything not here is never asked of another computer. */
export function routeOf(rest) {
  const api = /^\/api\/([A-Za-z]{1,60})$/.exec(rest)?.[1];
  if (api) return isForwarded(api) ? { method: 'POST', max: apiMax(api), api } : null;
  if (rest === '/files/raw' || rest === '/files/linked' || /^\/output\/[^/]+\/[^/]+$/.test(rest)) return { method: 'GET', file: true };
  if (['/upload/answer', '/files/upload', '/files/task', '/files/project', '/dictation/transcribe'].includes(rest)) return { method: 'POST', max: FILE_MAX };
  return null;
}

const IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon', 'image/vnd.microsoft.icon']);
const TEXTS = new Set(['text/plain', 'text/csv', 'text/markdown', 'text/x-log', 'application/json']);
const SANDBOX = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const DISPOSITION = /^(?:inline|attachment)(; filename="[^"\\\r\n]{0,400}"(?:; filename\*=UTF-8''[\w%.~!'()*-]{0,1600})?)$/;
/** The headers of a file from another computer – decided here, whatever it says. */
export function fileHeaders(remote) {
  const type = String(remote['content-type'] || '').split(';')[0].trim().toLowerCase();
  const name = DISPOSITION.exec(String(remote['content-disposition'] || ''))?.[1] || '';
  const asked = /^inline\b/i.test(String(remote['content-disposition'] || ''));
  const out = (t, inline, csp = SANDBOX) => ({ 'Content-Type': t, 'Content-Disposition': (inline ? 'inline' : 'attachment') + name, 'Content-Security-Policy': csp, 'Cross-Origin-Resource-Policy': 'same-origin' });
  if (IMAGES.has(type)) return out(type, asked);
  // an SVG only for <img> (no scripts there): opened by itself it is a download, and sandboxed
  if (type === 'image/svg+xml') return out(type, false);
  // no policy: Chrome's PDF viewer does not start under one (as for our own files); a PDF is no document of our origin
  if (type === 'application/pdf') return out(type, asked, null);
  if (TEXTS.has(type)) return out('text/plain; charset=utf-8', asked);
  return out('application/octet-stream', false);
}

/** Lets at most `max` bytes through. */
export const limiter = (max) => {
  let n = 0;
  return new Transform({
    transform(chunk, _e, cb) {
      n += chunk.length;
      if (n > max) cb(Object.assign(new Error('too large'), { code: 'TOO_LARGE' }));
      else cb(null, chunk);
    },
  });
};
export const tooLarge = (max) => `too large (max ${Math.round((max / MB) * 10) / 10} MB)`;

/** The mark of the access a computer has now (null: not on the list) – another one later = removed or paired anew. */
export function markOf(id) {
  try {
    return accessMarks().get(id) || null;
  } catch {
    return null;
  }
}
/** Ends what goes to a computer taken off the list / paired anew. entries: a Set of { id, mark, close(state) }. */
export function dropRemoved(entries) {
  if (!entries.size) return;
  let marks = null;
  try {
    marks = accessMarks();
  } catch {
    return; // the file unreadable for a moment – next round
  }
  for (const e of [...entries]) if ((marks.get(e.id) || null) !== e.mark) e.close('unknown');
}

/** What the page is told when a computer did not take a call. */
export const problem = (id, state, error, name = null) => ({ error, computer: { id, name, state } });
export const GONE = 'This computer is not on the list any more.';

/** Why an answer does not count as one: { state, error } | null. */
function refusal(route, code, name) {
  if (code === 401) return { state: 'revoked', error: `“${name}” no longer lets this computer in. Pair it again: Settings → Computers.` };
  if (code === 502 || code === 503 || code === 504) return { state: 'offline', error: `“${name}” answers, but domek.sh does not run there.` };
  // no such method / route there: only an older domek.sh (the routes are ours, so never the page's mistake)
  if (code === 405 || (route.api && code === 404)) return { state: 'old', error: `“${name}” runs an older domek.sh that cannot do this. Update “${name}”.` };
  if (code !== 200 && (code < 400 || code > 599)) return { state: 'offline', error: `“${name}” gave an answer that is not domek.sh’s.` };
  return null;
}
/**
 * One call over a route of routeOf() → its response (200 or an error of domek.sh there, the body unread). Rejects when
 * the computer did not take it: awayOf(name, e) says why. search: the query – what signs someone in is left out.
 */
export async function passOn(id, route, { name, rest, method = route.method, search = '', headers = {}, body = null, signal, connectMs = CONNECT_MS }) {
  const q = new URLSearchParams(search);
  for (const k of ['token', 'pair']) q.delete(k); // would sign someone in over there instead
  const r = await requestComputer(id, { method, path: rest + (q.size ? `?${q}` : ''), headers, body, timeoutMs: ANSWER_MS, connectMs, signal });
  const away = refusal(route, r.statusCode, name);
  if (!away) return r;
  r.destroy();
  throw Object.assign(new Error(away.error), { away });
}
/** → { state, error } of what passOn() rejected with. */
export const awayOf = (name, e) => e?.away || { state: 'offline', error: whyOffline(name, e) };

/**
 * The WebSocket of another computer → the socket, or null when it is not on the list. onEnd(state) comes once: it did not
 * open, it closed, or it fell asleep (no answer to a ping for pingMs). The caller terminates it.
 */
export function dial(id, { connectMs = CONNECT_MS, pingMs = FAR_PING_MS, onOpen, onEnd }) {
  const target = computerTarget(id);
  if (!target) return null;
  const u = new URL(target.url);
  const to = `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}${u.pathname.replace(/\/$/, '')}/ws`;
  const far = new WebSocket(to, { headers: target.headers, handshakeTimeout: connectMs, maxPayload: FRAME_DOWN, perMessageDeflate: false, followRedirects: false });
  let over = false;
  let heard = true;
  const beat = setInterval(() => {
    if (far.readyState !== 1) return;
    if (far.isPaused) return void (heard = true); // we do not read it now (a slow page) – no answer can come
    if (!heard) return end('offline');
    heard = false;
    far.ping();
  }, pingMs);
  beat.unref?.();
  function end(state) {
    if (over) return;
    over = true;
    clearInterval(beat);
    onEnd(state);
  }
  far.on('unexpected-response', (rq, r) => (rq.destroy(), end(r.statusCode === 401 ? 'revoked' : 'offline')));
  far.on('error', () => end('offline'));
  far.on('close', () => end('offline'));
  for (const ev of ['pong', 'message']) far.on(ev, () => (heard = true));
  far.on('open', () => over || onOpen());
  return far;
}
