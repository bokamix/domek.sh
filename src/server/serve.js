// `domek serve` – the desktop UI (desktop/renderer) in a browser: node:http for the page and a JSON API,
// one WebSocket per page for pushes ("something changed") and the built-in terminal (node-pty, optional).
//
// Access: the token is always required, also on 127.0.0.1 – any local process (or a reverse proxy that rewrites
// Host to 127.0.0.1) could otherwise run commands through the API. ?token=… once, then an HttpOnly
// SameSite=Strict cookie (or "Authorization: Bearer …"). Every /api call and the WebSocket check it (constant-time
// compare); POST and the WebSocket also check Origin. Only an explicit --no-token on a loopback address turns it
// off, and then only loopback Host names are accepted (protects against DNS rebinding).
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import * as data from '../appdata.js';
import { globalConfig, updateGlobalConfig, homeDir, canon } from '../core/registry.js';
import { loadPty, ptyUnavailableReason, createTermHost, packageDir, sessionSettings, setSessionSettings } from '../sessions/terminal.js';
import { updateActions } from './update-actions.js';
import { listenLocal } from '../sessions/session-host.js';
import { isLocalRequest, revealPath, revealSupported } from '../files/reveal.js';
import { watchShell, shellDirs } from '../sessions/shell-watch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RENDERER = path.join(ROOT, 'desktop', 'renderer');
const RENDERER_DEFAULT = RENDERER;
export const DEFAULT_PORT = 7788;
const MAX_BODY = 1024 * 1024;
// API methods that are slow by nature (they ask other programs / the network) – "slow" only past 10 s
const SLOW_BY_NATURE = new Set(['runUpdate', 'stopOldProcesses', 'updateStatus', 'hermesSubagents', 'setHermesSubagents', 'agents', 'agentsCheck', 'reviewStart', 'prReviews', 'journalUpdate', 'journalTimeline', 'journalTimelineAll', 'journalBackfill', 'searchDirs', 'suggestedProjects', 'diagExport', 'webpushTest', 'bugReport', 'bugSaveDiagnostics', 'bugSend']);
export const MIN_TOKEN = 16;
const PING_MS = 30_000;
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

// ---------- auth helpers (exported for tests) ----------

/** 127.x, ::1, localhost (also with [brackets]). */
export function isLoopback(host) {
  const h = String(host || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h) || /^::ffff:127\./.test(h);
}

/** Host header → host name without the port ("[::1]:7788" → "::1"). */
export function hostName(hostHeader) {
  const h = String(hostHeader || '').trim();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']') > 0 ? h.indexOf(']') : undefined);
  return h.split(':')[0];
}

import { tokenMatches } from '../guards/secret.js';
import { createInboxEvents } from '../notify/inbox-events.js';
import { asksModelStats } from '../notify/asks-model.js';
import { createPings, pingsPath } from '../notify/pings.js';
import { createStale, staleRows, endOnHost } from '../notify/stale.js';
import { createNtfy, ntfySettings, setNtfySettings } from '../notify/ntfy.js';
import { createTelegram, telegramSettings, setTelegramSettings, telegramPair, telegramUnpair } from '../notify/telegram.js';
import { createWebPush } from '../notify/webpush.js';
import { envVar, APP_NAME, CMD } from '../core/brand.js';
import { addSecret, timing, logError, logWarn, diagStatus, reportFromPage, exportText, logsDir } from './diag.js';
import { createSession, verifySession, listSessions, revokeSession, consumePairCode, rotateServeToken, sessionCookieHeader, activeSessionIds, tokenFingerprint } from './serve-auth.js';
import { ADAPTERS, ADAPTER_IDS } from '../agents/index.js';
import { startLiveWatch, inboxSig } from '../sessions/live-watch.js';
import { startExternalLive } from '../sessions/external-live.js';
import { watchDrafts } from '../sessions/assistant-watch.js';
import { messageLogRemove, messageReport } from '../sessions/message-track.js';
import { whatsNew } from '../core/whats-new.js';
import { startStamp } from './codestamp.js';

/** config.json's serveToken and when it was last rotated (a broken file must not take auth down). */
function safeServeToken() {
  try {
    const c = globalConfig();
    return { token: c.serveToken || null, rotatedAt: c.serveTokenRotatedAt || null };
  } catch {
    return { token: null, rotatedAt: null };
  }
}

/**
 * 127 (P2-4): a project command a remote device may choose – the default one, or the bare binary of an agent of the
 * adapter registry (claude, hermes, agy) with no arguments; anything else only on the computer itself.
 */
export function remoteCommandOk(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return true;
  if (c === data.defaultProjectCommand()) return true;
  return ADAPTER_IDS.some((id) => ADAPTERS[id]?.bin === c);
}

/** 127 (P2-3): the spellings of a folder that saveProject treats as one ("~/p", "p/", "/var/…" vs "/private/var/…"). */
export function dirVariants(dir) {
  const raw = String(dir || '').trim();
  if (!raw) return [];
  const home = raw.replace(/^~(?=\/|$)/, os.homedir());
  const resolved = path.resolve(home);
  return [...new Set([raw, home, resolved, canon(resolved)])];
}

/** How long an open WebSocket may outlive a revoke / rotate done elsewhere (the CLI): checked this often. */
export const ACCESS_CHECK_MS = 10_000;

/**
 * 128 (P2-9): where the page after pairing / ?token= moves on to – only a path on this server. "//evil.example",
 * "/\evil.example" (a browser reads "\" as "/") and control characters would make it another site; leading slashes
 * and backslashes are collapsed to one "/", anything not starting with "/" becomes "/".
 */
/** 128 (P1-2): modes that run an agent with no permission checks (Claude/agy bypassPermissions, Hermes chat "yolo"). */
export const BYPASS_MODES = new Set(['bypassPermissions', 'yolo']);
const bypassRefused = (mode) => `Permission mode "${mode}" can be chosen only on the computer that runs ${APP_NAME} (a guard against a mistaken tap on the phone).`;

export function safeNextPath(p) {
  const s = typeof p === 'string' ? p : '';
  if (!s.startsWith('/') || /[\x00-\x1f\x7f]/.test(s)) return '/';
  return '/' + s.replace(/^[\/\\]+/, '');
}
export { tokenMatches, listSessions, revokeSession, rotateServeToken };

/** The serve token: --token, else "serveToken" in ~/.domek/config.json, generated on the first start. */
export function serveToken(explicit) {
  if (explicit === true || explicit === '') throw new Error('--token needs a value: --token <secret>');
  if (explicit != null && explicit !== false) {
    const t = String(explicit);
    if (t.length < MIN_TOKEN) throw new Error(`--token must be at least ${MIN_TOKEN} characters long`);
    return { token: t, source: 'flag' };
  }
  const saved = globalConfig().serveToken;
  if (saved) return { token: saved, source: 'config' };
  const fresh = crypto.randomBytes(24).toString('base64url');
  updateGlobalConfig((c) => {
    c.serveToken ||= fresh;
  });
  return { token: globalConfig().serveToken || fresh, source: 'generated' };
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[k] = part.slice(i + 1).trim();
    }
  }
  return out;
}

/**
 * Authenticates a request via --no-token (loopback Host only), Authorization: Bearer, or session/token cookie
 * (supporting both `__Host-<cookieName>` over HTTPS and `<cookieName>` over local HTTP).
 * → { ok: true, kind, sessionId?, remote } | { ok: false }
 */
export function authResult(req, { token, cookieName, noToken = false }) {
  if (noToken && isLoopback(hostName(req.headers.host))) return { ok: true, kind: 'no-token', remote: false };
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) {
    const given = auth.slice(7).trim();
    if (tokenMatches(given, token)) return { ok: true, kind: 'bearer', remote: false };
    const s = verifySession(given);
    if (s) return { ok: true, kind: 'session', sessionId: s.id, remote: s.remote };
    return { ok: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  const rawCookie = cookies[`__Host-${cookieName}`] ?? cookies[cookieName];
  if (!rawCookie) return { ok: false };
  const s = verifySession(rawCookie);
  if (s) return { ok: true, kind: 'session', sessionId: s.id, remote: s.remote };
  if (tokenMatches(rawCookie, token)) return { ok: true, kind: 'master-cookie', remote: false };
  return { ok: false };
}

/**
 * Does the request carry the token (cookie or Bearer)? With noToken (--no-token, loopback bind only) a request
 * whose Host header is a loopback name passes without it.
 */
export function checkAuth(req, opts) {
  return authResult(req, opts).ok;
}

/** Origin, when the browser sends one, must be this server (same scheme-less host:port as the Host header). */
export function originOk(req) {
  const o = req.headers.origin;
  if (o == null) return true; // not a browser (curl, scripts) – the token still applies
  try {
    return new URL(o).host === String(req.headers.host || '');
  } catch {
    return false;
  }
}

// ---------- static files ----------

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

// ---------- PWA (install on a phone, e.g. over `tailscale serve`) ----------
// Served only by domek serve – the desktop app (Electron) loads index.html from disk and never sees these files.
/**
 * Public files: the browser fetches the manifest (and the installer the icons) WITHOUT cookies, so they cannot sit
 * behind the token. They are fixed files with no data (name, colours, pictures). The service worker script is
 * fetched with cookies (same origin) and stays behind the token like the rest of the page.
 */
export function publicFiles(renderer = RENDERER) {
  const PWA = path.join(renderer, 'pwa');
  return {
    '/manifest.webmanifest': path.join(PWA, 'manifest.webmanifest'),
    '/icons/icon-192.png': path.join(PWA, 'icons', 'icon-192.png'),
    '/icons/icon-512.png': path.join(PWA, 'icons', 'icon-512.png'),
    '/icons/icon-maskable-512.png': path.join(PWA, 'icons', 'icon-maskable-512.png'),
    '/icons/apple-touch-icon.png': path.join(PWA, 'icons', 'apple-touch-icon.png'),
    '/icons/favicon.png': path.join(PWA, 'icons', 'favicon.png'),
    // a browser that asks for /favicon.ico itself (bookmarks, other tools) gets the logo too (a PNG – all accept it)
    '/favicon.ico': path.join(PWA, 'icons', 'favicon.png'),
  };
}
export const PUBLIC_FILES = publicFiles();
/** <head> additions for the web page and the token page (relative links: works under a proxy sub-path). */
export const PWA_HEAD = [
  // the status bar follows the light / dark theme of the system (icons.js sets both for a forced theme)
  '<meta name="theme-color" content="#0b0c0e" media="(prefers-color-scheme: dark)">',
  '<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">',
  '<meta name="color-scheme" content="dark light">',
  '<link rel="manifest" href="manifest.webmanifest">',
  '<link rel="icon" type="image/png" sizes="64x64" href="icons/favicon.png">',
  '<link rel="icon" type="image/png" sizes="192x192" href="icons/icon-192.png">',
  '<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">',
  '<meta name="mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
  `<meta name="apple-mobile-web-app-title" content="${APP_NAME}">`,
].join('');

/** The page's module folders: URL prefix → [folder under the renderer, the only extension served from it]. */
const PAGE_DIRS = { app: '.js', styles: '.css' };

/** /app/*.js and /styles/*.css as they are on disk now: plain files only (no symlinks, no sub-folders). */
function pageDirFiles(RENDERER) {
  const out = {};
  for (const [dir, ext] of Object.entries(PAGE_DIRS)) {
    const abs = path.join(RENDERER, dir);
    try {
      for (const ent of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (ent.isFile() && ent.name.endsWith(ext)) out[`/${dir}/${ent.name}`] = path.join(abs, ent.name);
      }
    } catch {}
  }
  return out;
}

/**
 * 213: a module or style added to app/ or styles/ after serve started (a merge, an update) – looked up when asked
 * for, so app.js's new import is not a 404 and the page not blank. Same rules as the start-up map: a flat name,
 * the folder's own extension, a plain file (lstat: never a symlink) that really sits in that folder.
 */
export function pageDirFile(RENDERER, urlPath) {
  const m = /^\/(app|styles)\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,120})$/.exec(urlPath);
  if (!m || !m[2].endsWith(PAGE_DIRS[m[1]]) || m[2].includes('..')) return null;
  const dir = path.join(RENDERER, m[1]);
  const file = path.join(dir, m[2]);
  if (path.dirname(file) !== dir) return null;
  try {
    return fs.lstatSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

/** URL path → file. Fixed map (no path from the request ever reaches the file system; 213: pageDirFile is the one checked exception). */
function staticFiles(RENDERER = RENDERER_DEFAULT) {
  const PWA = path.join(RENDERER, 'pwa');
  const pub = publicFiles(RENDERER);
  const map = {
    '/': path.join(RENDERER, 'index.html'),
    '/index.html': path.join(RENDERER, 'index.html'),
    '/app.js': path.join(RENDERER, 'app.js'),
    '/web-api.js': path.join(RENDERER, 'web-api.js'),
    '/offline-store.js': path.join(RENDERER, 'offline-store.js'), // the last state kept on the phone (offline)
    '/diag.js': path.join(RENDERER, 'diag.js'),
    '/term-kit.js': path.join(RENDERER, 'term-kit.js'),
    '/gestures.js': path.join(RENDERER, 'gestures.js'),
    '/viewport.js': path.join(RENDERER, 'viewport.js'),
    '/viewer.js': path.join(RENDERER, 'viewer.js'),
    '/tab-scope.js': path.join(RENDERER, 'tab-scope.js'),
    '/project-split.js': path.join(RENDERER, 'project-split.js'), // the left column's 48 h split
    '/plain-errors.js': path.join(RENDERER, 'plain-errors.js'), // 181: errors in plain words
    '/notch-model.js': path.join(RENDERER, 'notch-model.js'), // 192: the desktop app's notch (pure; unused in a browser)
    '/timeline.js': path.join(RENDERER, 'timeline.js'), // 169: the project's Timeline view
    '/whats-new.js': path.join(RENDERER, 'whats-new.js'), // 176: What's new (CHANGELOG.md)
    '/usage.js': path.join(RENDERER, 'usage.js'), // 184: tokens and cost
    '/assistant.js': path.join(RENDERER, 'assistant.js'), // 168: the Assistant's card, drafts and chat strip
    '/msg-out.js': path.join(RENDERER, 'msg-out.js'), // 146: Messages' outgoing messages
    '/dictation.js': path.join(RENDERER, 'dictation.js'),
    '/dictation-worklet.js': path.join(RENDERER, 'dictation-worklet.js'), // the microphone off the main thread
    '/qr.js': path.join(RENDERER, 'qr.js'),
    '/ux-plus.js': path.join(RENDERER, 'ux-plus.js'),
    '/icons.js': path.join(RENDERER, 'icons.js'),
    '/style.css': path.join(RENDERER, 'style.css'),
    '/sw.js': path.join(PWA, 'sw.js'), // PWA service worker (registered by web-api.js, never in the desktop app)
  };
  Object.assign(map, pageDirFiles(RENDERER));
  // index.html refers to ../node_modules/… (right for Electron); from "/" a browser asks for /node_modules/…
  const xterm = packageDir('@xterm/xterm');
  const fit = packageDir('@xterm/addon-fit');
  if (xterm) {
    map['/node_modules/@xterm/xterm/css/xterm.css'] = path.join(xterm, 'css', 'xterm.css');
    map['/node_modules/@xterm/xterm/lib/xterm.js'] = path.join(xterm, 'lib', 'xterm.js');
  }
  if (fit) map['/node_modules/@xterm/addon-fit/lib/addon-fit.js'] = path.join(fit, 'lib', 'addon-fit.js');
  return { map, pub, xterm: !!(xterm && fit), version: shellHash(map, pub) };
}

/**
 * Service worker cache version = hash of the shell: a changed file (an update, 068: an edit while serve runs) → a
 * new worker, the old cache goes, and open pages learn about it (WebSocket "shell").
 */
function shellHash(map, pub) {
  const hash = crypto.createHash('sha256');
  for (const f of [...new Set([...Object.values(map), ...Object.values(pub)])].sort()) {
    try {
      hash.update(fs.readFileSync(f));
    } catch {}
  }
  return hash.digest('hex').slice(0, 12);
}

/**
 * Page bytes as served: index.html gets the PWA <head> tags and (068) the shell version it was served with – fetched
 * first, so it is never newer than the scripts after it; sw.js gets its cache version.
 */
function transform(urlPath, buf, version) {
  if (urlPath === '/' || urlPath === '/index.html') return Buffer.from(String(buf).replace('</head>', `    ${PWA_HEAD}<meta name="zenobot-shell" content="${version}">\n  </head>`));
  if (urlPath === '/sw.js') return Buffer.from(String(buf).replaceAll('__VERSION__', version));
  return buf;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function tokenPage(bad) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content">
<title>${APP_NAME} – token needed</title>
${PWA_HEAD}
<style>
:root { --bg: #0b0c0e; --box: #17181c; --line: #2f3137; --text: #ececef; --dim: #9b9da6; --code: #1f2025; --accent: #2563eb; --accent-h: #3272f0; --err: #ee6b67; --logo-ring: #2f3137; color-scheme: dark; }
@media (prefers-color-scheme: light) { :root { --bg: #f4f5f7; --box: #ffffff; --line: #d2d5db; --text: #17181c; --dim: #5b5f69; --code: #eceef1; --accent: #2563eb; --accent-h: #1d4ed8; --err: #cc2f2b; --logo-ring: transparent; color-scheme: light; } }
body { margin: 0; min-height: 100vh; min-height: 100dvh; display: flex; align-items: center; justify-content: center; background: var(--bg); color: var(--text); font: 14px/1.55 -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', system-ui, sans-serif; padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); box-sizing: border-box; -webkit-font-smoothing: antialiased; }
.box { width: min(440px, calc(100vw - 32px)); box-sizing: border-box; background: var(--box); border-radius: 14px; padding: 32px 28px 28px; box-shadow: 0 1px 2px rgb(0 0 0 / 0.08), 0 12px 40px rgb(0 0 0 / 0.12); }
.logo { display: block; margin: 0 0 18px; border-radius: 23.4%; box-shadow: 0 0 0 1px var(--logo-ring); }
h1 { font-size: 20px; font-weight: 650; letter-spacing: -0.01em; margin: 0 0 8px; } p { color: var(--dim); margin: 0 0 16px; } code { background: var(--code); padding: 1px 5px; border-radius: 4px; color: var(--text); word-break: break-word; font: 13px ui-monospace, 'SF Mono', Menlo, monospace; }
form { display: flex; gap: 8px; margin-top: 20px; } input { flex: 1; min-width: 0; min-height: 44px; box-sizing: border-box; background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 10px; padding: 8px 12px; font: 16px ui-monospace, 'SF Mono', Menlo, monospace; outline: none; }
input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgb(37 99 235 / 0.22); }
button { min-height: 44px; background: var(--accent); color: #fff; border: 0; border-radius: 10px; padding: 8px 18px; font-size: 16px; font-weight: 600; cursor: pointer; }
button:hover { background: var(--accent-h); }
.err { color: var(--err); }
@media (max-width: 600px) { .box { padding: 24px 18px; } }
</style></head>
<body><div class="box">
<h1><svg class="logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="40" height="40" aria-hidden="true"><defs><linearGradient id="bg-app-t" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1e2127"/><stop offset="1" stop-color="#0f1115"/></linearGradient><radialGradient id="gl-app-t" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#eea87c" stop-opacity=".28"/><stop offset="1" stop-color="#eea87c" stop-opacity="0"/></radialGradient></defs><rect width="64" height="64" rx="14.5" fill="url(#bg-app-t)"/><rect x=".6" y=".6" width="62.8" height="62.8" rx="13.9" fill="none" stroke="#fff" stroke-opacity=".09" stroke-width="1.2"/><ellipse cx="32" cy="42" rx="17" ry="11.5" fill="url(#gl-app-t)"/><path d="M12.5 31.5 L29.6 17 Q32 15 34.4 17 L51.5 31.5" fill="none" stroke="#eeedea" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/><rect x="22.2" y="36.1" width="6.6" height="10.8" rx="3.3" fill="#eea87c"/><rect x="35.2" y="36.1" width="6.6" height="10.8" rx="3.3" fill="#eea87c"/></svg>${APP_NAME} – token needed</h1>
${bad ? '<p class="err">This token is not valid.</p>' : ''}
<p>This server is protected with a token. Open the link that <code>${CMD} serve</code> printed on the server, or paste the token below.
Lost it? Run <code>${CMD} serve --show-token</code> on the server.</p>
<form method="post" action="/auth/login"><input name="token" type="password" placeholder="token" autocomplete="off" autofocus><button type="submit">Open</button></form>
</div></body></html>`;
}

// ---------- server ----------

/**
 * Starts the HTTP + WebSocket server for a running Hub.
 * The token is checked for every request; noToken (--no-token) is accepted only for a loopback host.
 * Resolves to { server, port, url, close() }; close() also ends terminal sessions and stops the Hub.
 */
export function startServer({ hub, host = '127.0.0.1', port = DEFAULT_PORT, token, tokenFromConfig = false, noToken = false, allowInsecureLan = false, appDir, onRestart = null, localSocket = true, termOpts = {}, rendererDir = RENDERER, codeUpdate = null, accessCheckMs = ACCESS_CHECK_MS, liveWatchMs = 1000, liveTerms = null, outsideOpts = {} }) {
  if (noToken && !isLoopback(host)) return Promise.reject(new Error('--no-token is only allowed with a loopback --host (127.0.0.1, ::1, localhost)'));
  if (!noToken && !token) return Promise.reject(new Error('a token is required'));
  // rendererDir: the page's files (tests serve a copy); 068: shellVersion follows edits to them while serve runs
  const { map: files, pub, xterm, version: firstVersion } = staticFiles(rendererDir);
  let shellVersion = firstVersion;
  let cookieName = 'ccs_token';
  let activeToken = token;
  addSecret(token); // 128 (P2-10): a `--token` value is masked in diagnostics like the saved one
  // 127 (P2-13): with `serve --token X` the config's serveToken is not ours – until `serve rotate-token` (any process)
  // marks a rotation (serveTokenRotatedAt): from then on the rotated token wins, so a rotation never leaves X working.
  // A saved token merely created later (the app, `--show-token`) does not replace X.
  const rotatedAtStart = tokenFromConfig ? null : safeServeToken().rotatedAt;
  let followConfig = tokenFromConfig;
  const currentToken = () => {
    const cfg = safeServeToken();
    if (!followConfig && cfg.token && cfg.rotatedAt && cfg.rotatedAt !== rotatedAtStart) followConfig = true;
    if (followConfig && cfg.token) activeToken = cfg.token;
    return activeToken;
  };
  const authOpts = () => ({ token: currentToken(), cookieName, noToken });
  const pty = loadPty();
  // PTYs live on when a page goes away (attach again); 064: idle ones sleep, and survive a restart of serve asleep
  const ptys = pty ? createTermHost(pty, hub, { persist: true, ...termOpts }) : null;

  // Inbox events → notification channels (src/inbox-events.js); fed by every page's active call, read back by it
  const inboxEvents = createInboxEvents();
  let inboxBadge = null; // the Inbox counter (the same number as the page's badge) for app_badge
  let inboxSeen = null; // 151: the Inbox's item keys at the last look – a change is pushed to the pages
  const inboxNow = () => {
    const box = data.inboxView(hub, ptys ? ptys.terms.list() : []);
    inboxBadge = box.count;
    const sig = inboxSig(box.items);
    if (inboxSeen !== null && sig !== inboxSeen) pushChange?.('inbox');
    inboxSeen = sig;
    pings?.observe(box.items); // 210: the Assistant's pings (set below)
    return box;
  };
  const inboxAfter = (r) => (inboxNow(), r);
  let pushChange = null; // set below, once the WebSocket server exists
  let pings = null;
  // ONE poll of its own for every channel that must work with no page open (092 Web Push, 096 ntfy): channels only
  // subscribe(). start() stops a previous timer first, so a second identical call is harmless – keep just this one.
  inboxEvents.start(inboxNow, 4000);
  // ntfy pushes (src/ntfy.js) – settings in ~/.domek/config.json, buttons → POST /ntfy/act/<one-time token>
  const channelOpts = {
    getItem: (key) => inboxNow().items.find((i) => i.key === key) || null,
    deps: {
      termDecide: (key, rid, d) => data.termDecideFor(hub, key, rid, d),
      chatDecide: (dir, chatId, rid, d) => (data.isKnown(hub, dir) || data.isAssistantDir(dir) ? data.chatDecideFor(hub, dir, chatId, rid, d) : { ok: false, error: 'unknown project' }),
      ptyAnswer: (id, qid, answers) => (ptys ? ptys.answer(id, qid, answers) : { ok: false, error: 'terminal not available on this server' }),
      ptyReply: (id, text, o) => (ptys ? ptys.reply(id, text, o) : { ok: false, error: 'terminal not available on this server' }), // 096 e2
      answerInput: async (runId, rid, a) => (await import('../mcp/io-api.js')).answerInput(hub, runId, rid, a),
    },
    onChange: () => hub.onChange?.(),
  };
  pings = createPings({ host: 'serve', getItem: channelOpts.getItem, deps: channelOpts.deps, onChange: () => pushChange?.('assistant') });
  const ntfy = createNtfy(channelOpts);
  inboxEvents.subscribe((ev) => ntfy.onEvent(ev));
  // Telegram (src/telegram.js) – long polling of getUpdates from here (no webhook); idle while no bot token
  const telegram = createTelegram(channelOpts);
  telegram.start();
  inboxEvents.subscribe((ev) => telegram.onEvent(ev));
  // Web Push to installed PWAs (src/webpush.js) – subscribes to the shared poll above
  const webpush = createWebPush({ file: path.join(homeDir(), 'webpush.json'), allowHttp: envVar('WEBPUSH_INSECURE') === '1', onError: (e) => logWarn('webpush', e.message) });
  inboxEvents.subscribe((ev) => (webpush.count() ? webpush.send(ev, { badge: inboxBadge }) : null));
  const known = (dir) => data.isKnown(hub, dir);
  const notKnown = { ok: false, error: 'unknown project' };
  /** who a request / a WebSocket is, for later checks – a device session, or the master token (its fingerprint). */
  const accessOwner = (auth) => (auth?.kind === 'session' && auth.sessionId ? { session: auth.sessionId } : auth?.kind === 'bearer' || auth?.kind === 'master-cookie' ? { token: tokenFingerprint(currentToken()) } : null);
  /**
   * 127 (P1-1, P2-13, P2-2): access taken away anywhere (`serve revoke` / `rotate-token` in the CLI, Settings) ends what
   * is still open here – WebSockets of a revoked session or of an old master token are terminated (their terminals are
   * detached: they keep running for the computer, nobody can type into them from there) and Web Push subscriptions
   * made by such a device are dropped. Runs every accessCheckMs and right after a revoke / rotate in this process.
   */
  function enforceAccess() {
    let ids = null;
    try {
      ids = activeSessionIds();
    } catch {
      return; // the sessions file unreadable for a moment – next round
    }
    const fp = tokenFingerprint(currentToken());
    for (const ws of wss.clients) {
      const o = ws.owner;
      if (!o) continue;
      if ((o.session && !ids.has(o.session)) || (o.token && o.token !== fp)) ws.terminate();
    }
    try {
      webpush.pruneOwners({ sessions: ids, token: fp });
    } catch (e) {
      logWarn('webpush', e.message);
    }
  }
  /** Methods that act on a project: refused for folders that are not registered projects. */
  const onProject = (fn) => (dir, ...rest) => (known(dir) ? fn(dir, ...rest) : notKnown);
  // 168: the chat methods also take the Assistant's folder (a chat outside the projects, src/assistant.js)
  const asstHost = ptys && xterm ? ptys.assistant : null; // 223: no terminal on this server – the Assistant is a chat
  const asst = (op, dir, id, ...rest) => data.assistantCall(hub, ptys?.assistant || null, op, dir, id, ...rest);
  const onChat = (fn) => (dir, ...rest) => (known(dir) || data.isAssistantDir(dir) ? fn(dir, ...rest) : notKnown);
  // 173 e2: the automations and their runs also take the Assistant's folder (the Inbox's automations) – one spelling
  const onTask = (fn) => (dir, ...rest) => (known(dir) ? fn(dir, ...rest) : data.isAssistantDir(dir) ? fn(data.homeKey(), ...rest) : notKnown);
  // what the catch-up is built from – Active's rows and the terminals of this server (read-only)
  const catchupDeps = (opts) => ({
    hub,
    liveTerms: ptys ? ptys.terms.list() : [],
    detail: async (ids) => (ptys ? (await import('../sessions/catchup.js')).termDetails(ptys, ids) : []),
    opts: opts && typeof opts === 'object' ? opts : {},
  });
  // 228: the sessions left alone (waiting > 24 h, finished and idle > 2 days) – summaries, Remind me tomorrow, reply / end on a click
  const stale = createStale({ host: 'serve', collect: async () => staleRows(await (await import('../sessions/catchup.js')).buildCatchup(catchupDeps())), deps: { ptyReply: channelOpts.deps.ptyReply, end: (t) => endOnHost(ptys, t) }, onChange: () => pushChange?.('assistant') });
  stale.start(); // 228 e2: the panel's briefing shows the items – look every 10 minutes
  // "Update available" badge: same POST + Origin + token checks as every other method (they live in the api map).
  // Restart = stop this process (onRestart, from bin/domek.js) – under systemd the page shows the command instead.
  // 120 codeUpdate (bin/domek.js): { staleInfo, restartStale, staleKind } – the code on disk is newer than this serve
  const upd = updateActions({ dir: appDir, mode: 'serve', restart: onRestart, ...(codeUpdate || {}) });
  // the server's Finder – never for another machine; 124 (audit A3/A4/B7): also actions that change host OS
  // state, trust boundaries (approvals), software updates or auth credentials – local machine only.
  // stopOldProcesses (P2-5) and the notification channels' settings (P2-2: a bot token / ntfy server / Telegram
  // pairing outlive a revoked device) are local too; restartApp from a phone: only the 120 restart (handleApi, P2-6)
  const LOCAL_ONLY = new Set(['revealFile', 'revealOutput', 'diagOpenFolder', 'enableTailscaleServe', 'approveProject', 'runUpdate', 'setUpdateMode', 'stopOldProcesses', 'serveDevices', 'serveRevoke', 'serveRotateToken', 'setNtfySettings', 'setTelegramSettings', 'telegramPair', 'telegramUnpair']);
  const GLOBAL_LOCAL_ONLY = new Set(['contextApply', 'contextUndo']); // with dir === null only
  const api = {
    updateStatus: () => upd.updateStatus(),
    whatsNew: () => whatsNew({ dir: appDir || undefined, runs: startStamp().version }), // 176: CHANGELOG.md of this copy
    dismissUpdate: (version) => upd.dismissUpdate(version),
    runUpdate: () => upd.runUpdate(),
    restartApp: () => upd.restartApp(),
    stopOldProcesses: () => upd.stopOldProcesses(), // 122
    setUpdateMode: (mode) => upd.setUpdateMode(mode),
    dismissAutoFailure: () => upd.dismissAutoFailure(),
    hermesSubagents: async () => (await import('../agents/hermes-config.js')).getSubagentLimit(),
    setHermesSubagents: async (n) => (await import('../agents/hermes-config.js')).setSubagentLimit(n),
    // Settings → Sessions (minutes to sleep, days asleep before the end)
    sessionSettings: () => sessionSettings(),
    setSessionSettings: (v) => setSessionSettings(v),
    // Settings → Agents (installed / signed in / version; Install and Sign in run through pty:open)
    agents: async () => ({ ok: true, agents: await (await import('../agents/agents.js')).agentsStatus() }),
    // Agents → Check for tonight (sign-in + the projects' MCP servers, without a model)
    agentsCheck: async () => (await import('../appdata.js')).agentsCheck(hub),
    // the Context screen – what each agent sees (src/context.js, read only); null = the global layer
    contextStatus: async (dir) => (dir == null || known(dir) ? (await import('../guards/context-apply.js')).contextStatusApi(dir) : notKnown),
    // Apply in a project – preview, apply (a copy first), undo the last change; only a registered project.
    // dir === null (strictly) = the global layer; its Apply / Undo only from this machine (handleApi)
    contextPlan: async (dir, code, item, opts) => (dir === null || known(dir) ? (await import('../guards/context-apply.js')).contextPlan(dir, code, item ?? null, opts) : notKnown),
    contextApply: async (dir, code, item, opts) => (dir === null || known(dir) ? (await import('../guards/context-apply.js')).contextApply(dir, code, item ?? null, opts) : notKnown),
    contextUndo: async (dir, id) => (dir === null || known(dir) ? (await import('../guards/context-apply.js')).contextUndo(dir, id ?? null) : notKnown),
    // Settings → Diagnostics and the page's own errors / long tasks (desktop/renderer/diag.js)
    diagStatus: () => ({ ...diagStatus(), asksModel: asksModelStats() }), // 237: the small model's calls / cost
    diagReport: (events) => reportFromPage(events, 'web'),
    diagExport: () => exportText(),
    diagOpenFolder: () => {
      const dir = logsDir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return revealPath(dir); // LOCAL_ONLY: a browser on this machine (054)
    },
    // Report a bug – the report is built here (the same code as `domek bug`), the page only shows / edits it;
    // the link is opened by the browser after a click. A phone may save the logs package too (it lands on this Mac).
    bugReport: async (o) => (await import('./bugreport.js')).bugReport({ mode: o?.mode === 'phone' ? 'phone' : 'web', includeErrors: o?.includeErrors !== false }),
    bugReportUrl: async (o) => (await import('./bugreport.js')).bugReportUrl({ title: typeof o?.title === 'string' ? o.title : '', body: typeof o?.body === 'string' ? o.body : '', id: typeof o?.id === 'string' ? o.id : null, kind: o?.kind === 'feature' ? 'feature' : 'bug' }),
    bugSaveDiagnostics: async () => (await import('./bugreport.js')).saveDiagnostics(),
    // 190: "Send to domek.sh" – posted from here (not from the page), so it works the same from a phone; only on a click
    bugSend: async (o) => (await import('./bugreport.js')).sendBugReport({ title: typeof o?.title === 'string' ? o.title : '', body: typeof o?.body === 'string' ? o.body : '', kind: o?.kind === 'feature' ? 'feature' : 'bug', mode: o?.mode === 'phone' ? 'phone' : 'web' }),
    // dictation – models and settings (src/dictation.js); the recording itself: POST /dictation/transcribe
    dictationStatus: async () => (await import('./dictation.js')).api.dictationStatus(),
    dictationSettings: async (patch) => (await import('./dictation.js')).api.dictationSettings(patch),
    dictationDownload: async (id) => (await import('./dictation.js')).api.dictationDownload(id),
    dictationCancel: async (id) => (await import('./dictation.js')).api.dictationCancel(id),
    dictationDelete: async (id) => (await import('./dictation.js')).api.dictationDelete(id),
    // web.local (054): the browser runs on this machine → Reveal / Open in Finder (platform: the server's, for the label)
    initial: (ctx) => ({
      select: null,
      screenshot: false,
      web: { host: `${hostLabel(host)}:${actualPort}`, pid: process.pid, home: os.homedir(), terminal: !!ptys && xterm, terminalError: ptys ? null : ptyUnavailableReason(), local: !!ctx?.local && revealSupported(), localRequest: !!ctx?.local, platform: process.platform },
    }),
    snapshot: () => ({ ...data.snapshot(hub), codeUpdate: upd.codeUpdate() }), // the "was updated – Restart" bar
    // history entries hosted by a live PTY of this server get live: <pty id> (● live, "Open terminal" = attach)
    project: (dir) => (ptys ? ptys.annotateProject(data.projectView(hub, dir)) : data.projectView(hub, dir)),
    run: (dir, runId) => (known(dir) || data.isAssistantDir(dir) ? ((dir = known(dir) ? dir : data.homeKey()), ptys ? ptys.annotateRun(dir, data.runView(dir, runId)) : data.runView(dir, runId)) : null),
    runNow: onTask((dir, id) => data.runNow(hub, dir, id)),
    setEnabled: onTask((dir, id, enabled) => data.toggleEnabled(hub, dir, id, !!enabled)),
    formOptions: () => data.FORM_OPTIONS,
    preview: (text) => data.previewSchedule(text),
    saveTask: onTask((dir, editId, values) => data.saveTask(hub, dir, editId, values || {})),
    newAutomation: onTask(async (dir, op, arg) => (await import('../automations/new-automation.js')).automationChat(hub, dir, op, arg)), // 234
    // opts.deleteFiles: also .domek/files/<id>/ (files pinned to the task – the page asks first)
    deleteTask: onTask(async (dir, id, opts) => {
      const r = data.deleteTask(hub, dir, id);
      if (r.ok && opts?.deleteFiles === true) (await import('../files/taskfiles.js')).removeTaskFiles(dir, id);
      return r;
    }),
    // files pinned to a task (022 e2, src/taskfiles.js); uploads: POST /files/task
    taskFiles: onTask(async (dir, id) => (await import('../files/taskfiles.js')).taskFiles(dir, id)),
    deleteTaskFile: onTask(async (dir, id, name) => {
      const r = (await import('../files/taskfiles.js')).deleteTaskFile(dir, id, name);
      if (r.ok) hub.onChange?.();
      return r;
    }),
    // Duplicate: both the source and the target (opts.toDir) must be registered projects
    cloneForm: onProject((dir, id) => data.cloneForm(hub, dir, id)),
    cloneSchedule: onProject((dir, id, opts) => (opts?.toDir == null || known(opts.toDir) ? data.cloneTask(hub, dir, id, opts || {}) : notKnown)),
    pendingInfo: (dir) => data.pendingInfo(hub, dir),
    approveProject: (dir, sig) => data.approveProject(hub, dir, sig),
    journalUpdate: onProject((dir) => data.journalUpdateNow(hub, dir)),
    prReviews: onProject((dir, opts) => data.prReviewsFor(hub, dir, opts)), // 220
    journalTimeline: onProject((dir, opts) => data.journalTimelineFor(hub, dir, opts)),
    journalTimelineAll: (opts) => data.journalTimelineAllFor(hub, opts), // 173: the Inbox's timeline (all projects; the filter is checked there)
    journalBackfill: onProject((dir, opts) => data.journalBackfillFor(hub, dir, opts)), // 169 e2: Build history // 169: the Timeline view
    // main agent + check domek
    setMainAgent: onProject((dir, agent) => data.setMainAgentFor(hub, dir, agent)),
    reviewStart: onProject((dir) => data.reviewStartFor(hub, dir)),
    reviewAct: onProject((dir, proposalId, action) => data.reviewActFor(hub, dir, proposalId, action)),
    deleteRun: onTask((dir, runId) => data.deleteHistoryEntry(dir, runId)),
    acceptNote: onTask((dir, runId, undo) => data.acceptNote(hub, dir, runId, !!undo)), // 069 J
    renameSession: (dir, ref, name) => (known(dir) ? (ptys ? ptys.renameSession(dir, ref, name) : data.renameSessionFor(hub, dir, ref, name)) : notKnown),
    stopRun: onTask((dir, runId) => (ptys ? ptys.stopRun(dir, runId) : data.stopRunning(dir, runId))), // a kept terminal ends there
    copyResume: onTask((dir, runId) => data.resumeCommandFor(dir, runId)),
    rescan: () => {
      const r = data.rescan(hub);
      hub.onChange?.();
      return r;
    },
    commandInfo: (cmd) => data.commandInfo(cmd),
    defaultCommand: () => data.defaultProjectCommand(),
    saveProject: (dir, cmd, opts) => (opts?.edit && !known(dir) ? notKnown : data.saveProject(hub, dir, cmd, opts || {})),
    hideProject: (dir) => data.hideProject(hub, dir),
    // where the project's domek.json is (project folder / ~/.domek) and moving it (project settings)
    configLocation: (dir) => data.projectConfigLocation(hub, dir),
    moveConfig: (dir, to) => data.moveProjectConfig(hub, dir, to),
    unhideProject: (dir) => data.unhideProject(hub, dir), // Undo – only a project hidden here minutes ago
    // chat sessions (src/chat.js): claude -p per message, polled by the page (chatEvents ~1 s)
    chatOptions: () => data.CHAT_OPTIONS,
    sessionAgents: onProject((dir) => data.sessionAgentInfo(hub, dir)),
    // the left column (021): live windows of all projects (terminals of this server) + the Inbox (base for 028)
    active: (opts) => {
      const o = opts && typeof opts === 'object' ? opts : {};
      const v = data.activeView(hub, ptys ? ptys.terms.list() : [], new Date(), { ...o, onInbox: inboxEvents.observe });
      inboxBadge = v.inbox ?? inboxBadge;
      if (o.pushId && o.focused) webpush.markActive(o.pushId); // this device shows the Inbox itself – no push now
      return { ...v, inboxEvents: inboxEvents.since(o.inboxSince, o.inboxBoot) };
    },
    // 183: Mark as unread / read (unread.json in the home) · 248: read also ends "waiting" of a finished turn that asks nothing
    setUnreadMark: (key, on) => {
      const r = data.setUnreadMarkFor(key, on);
      if (r.ok && !on && ptys?.markRead(key)) inboxNow();
      return r;
    },
    usage: (opts) => data.usageFor(opts), // 184: tokens and cost (the left column's line and its sheet)
    stats: (opts) => data.statsFor(opts), // 246: Stats – usage and work hygiene, all projects or one
    inbox: () => inboxNow(),
    // Settings → Notifications → More channels → ntfy (the access token is never sent back – only hasToken)
    ntfySettings: () => ({ ...ntfySettings(), ...ntfy.status() }),
    setNtfySettings: (patch) => ({ ...setNtfySettings(patch), ...ntfy.status() }),
    ntfyTest: (patch) => ntfy.test(patch),
    // Settings → Notifications → More channels → Telegram (the bot token is never sent back – only hasToken and the bot's name)
    telegramSettings: () => ({ ...telegramSettings(), ...telegram.status() }),
    setTelegramSettings: async (patch) => {
      const r = await setTelegramSettings(patch);
      telegram.poke();
      return { ...r, ...telegram.status() };
    },
    telegramPair: () => telegramPair(),
    telegramUnpair: () => telegramUnpair(),
    telegramTest: () => telegram.test(),
    // Settings → "Push on this device": the VAPID key, subscribe (PushSubscription.toJSON + the page's address),
    // unsubscribe, a test push to the asking device only
    webpushStatus: (id) => webpush.status(typeof id === 'string' ? id : null),
    // 127 (P2-2): owner (set by handleApi, never by the page) – a remote device's subscription ends with its access
    webpushSubscribe: (sub, base, ua, owner = null) => {
      const r = webpush.subscribe(sub, { base, ua, owner });
      return r;
    },
    webpushUnsubscribe: (id) => {
      const r = webpush.unsubscribe(String(id || ''));
      return r;
    },
    webpushTest: (id) => webpush.test(String(id || ''), { badge: inboxBadge }),
    // “What's going on?” – every active session at a glance (catchup: at once, from data) and 2–3 sentences of a
    // small model per session on request (catchupAi: starts them, returns at once; the page polls catchup / gets 'changed')
    catchup: async (opts) => (await import('../sessions/catchup.js')).catchupView(catchupDeps(opts)),
    catchupAi: async (ids, opts) => {
      const c = await import('../sessions/catchup.js');
      return c.startCatchupAi(await c.buildCatchup(catchupDeps(opts)), ids, { onDone: () => hub.onChange?.() });
    },
    chatStart: onProject((dir, opts) => data.chatStartFor(hub, dir, opts)),
    // 223: asst() – a conversation of the Assistant that is a live terminal session answers through its terminal
    chatSend: onChat((dir, chatId, text) => asst('send', dir, chatId, text) || data.chatSendFor(hub, dir, chatId, text)),
    chatEvents: onChat((dir, chatId, since) => asst('events', dir, chatId, since) || data.chatEventsFor(dir, chatId, since)),
    chatDecide: onChat((dir, chatId, requestId, decision) => asst('decide', dir, chatId, requestId, decision) || data.chatDecideFor(hub, dir, chatId, requestId, decision)),
    chatStop: onChat((dir, chatId) => asst('stop', dir, chatId) || data.chatStopFor(hub, dir, chatId)),
    // 168: the Assistant – open (→ { dir, chatId } for the chat view), its drafts and Send / Edit / Cancel
    assistantOpen: (opts) => data.assistantOpenFor(hub, opts, asstHost),
    assistantDrafts: (opts) => data.assistantDraftsFor(opts, { terminal: !!asstHost }),
    assistantChats: (opts) => data.assistantChatsFor(opts, ptys ? ptys.terms.list() : []), // 170: the conversations of the left column
    assistantDraftApprove: (id, edits) => data.assistantDraftApproveFor(hub, id, edits),
    assistantDraftEdit: (id, edits) => data.assistantDraftEditFor(hub, id, edits),
    assistantDraftReject: (id) => data.assistantDraftRejectFor(hub, id),
    // 210: the panel – pings of Inbox events, a quick reply to the session (a click = consent, no draft)
    assistantPings: (opts) => pings.list(opts),
    assistantPingReply: (opts) => pings.reply(opts),
    assistantPingDismiss: (id) => pings.dismiss(id),
    assistantStale: (opts) => stale.list(opts), // 228: { id, ms? } · { id, text | suggested } · { id }
    assistantStaleSnooze: (o) => stale.snooze(o),
    assistantStaleReply: (o) => stale.reply(o),
    assistantStaleEnd: (o) => stale.end(o),
    // the log of messages sent to agents (src/sessions/message-log.js) – arrived, on their way, not delivered
    // (inboxNow: the Inbox moved – told to the other pages at once, not at the next 4 s look)
    messageLog: (opts) => data.messageLogView(hub, opts),
    messageLogRemove: (id) => inboxAfter(messageLogRemove(id)),
    messageReport: (items) => inboxAfter(messageReport(items, (dir) => known(dir) || data.isAssistantDir(dir))),
    // a permission question of a live terminal's claude (Messages, Inbox)
    termDecide: (key, requestId, decision) => data.termDecideFor(hub, key, requestId, decision),
    chatEnd: onChat((dir, chatId) => asst('end', dir, chatId) || data.chatEndFor(hub, dir, chatId)),
    // sessions of the folder started outside domek (src/external.js): read the transcript, continue as a chat
    externalSession: onProject((dir, agent, id, since) => data.externalSessionFor(dir, agent, id, since)),
    // the read-only view of one sub-agent of a chat / an external session (live terminals: pty:subagent)
    subagentThread: onChat((dir, kind, ref, agentId) => data.subagentThreadFor(dir, kind, ref, agentId)),
    externalContinue: onProject((dir, agent, id, text, opts) => data.externalContinueFor(hub, dir, agent, id, text, opts)),
    // declared inputs / outputs of automation runs (src/io-api.js): Inbox entries, answers, seen outputs
    inboxIO: async () => (await import('../mcp/io-api.js')).inboxIO(hub),
    answerInput: async (runId, requestId, answer) => (await import('../mcp/io-api.js')).answerInput(hub, runId, requestId, answer),
    markOutputSeen: async (runId, name) => (await import('../mcp/io-api.js')).markOutputSeen(hub, runId, name),
    dismissMissing: async (runId, name) => (await import('../mcp/io-api.js')).dismissMissing(hub, runId, name),
    paidApiDecide: onTask(async (dir, allow) => (await import('../core/billing.js')).decidePaidApi(dir, allow === true)), // 093 · 174: + the Inbox's automations
    // Files / Changes panel (src/files.js): read-only, inside the project (realpath); images/PDF/downloads: GET /files/raw
    listDir: onProject(async (dir, rel) => (await import('../files/files.js')).listDir(dir, rel)),
    readFile: onProject(async (dir, rel) => (await import('../files/files.js')).readFile(dir, rel)),
    gitStatus: onProject(async (dir) => (await import('../files/files.js')).gitStatus(dir)),
    gitDiff: onProject(async (dir, rel, opts) => (await import('../files/files.js')).gitDiff(dir, rel, { staged: !!opts?.staged, context: opts?.context })),
    // Reveal / Open in Finder – only for a browser on this machine (LOCAL_ONLY below → 403), realpath inside the project
    revealFile: onProject(async (dir, rel) => {
      const r = (await import('../files/files.js')).resolveIn(dir, rel);
      return r.ok ? revealPath(r.real) : r;
    }),
    revealOutput: async (runId, name) => {
      const f = (await import('../mcp/io-api.js')).outputDownload(hub, runId, name);
      return f.ok ? revealPath(f.path) : f;
    },
    // "Add folder" search (src/dirsearch.js): only folder names inside $HOME (realpath), no files
    listHomeDirs: async (p, opts) => (await import('../files/dirsearch.js')).listHomeDirs(p, { prefix: opts?.prefix }),
    searchDirs: async (query) => (await import('../files/dirsearch.js')).searchDirs(query),
    suggestedProjects: async () => (await import('../files/dirsearch.js')).suggestedProjects(),
    // Learn – lessons and the user's progress (<data>/learn.json, shared with the desktop app; allowed from the phone)
    learnState: async () => (await import('../core/learn.js')).learnState(hub),
    learnMark: async (id, action) => (await import('../core/learn.js')).learnMark(hub, id, action),
    // "New folder…" – one new folder inside $HOME only (no "..", no overwrite, name validated), optional git init
    createFolder: async (parent, name, opts) => (await import('../files/dirsearch.js')).createFolder(parent, name, { git: opts?.git === true }),
    // "All projects" overview (src/overview.js): next runs, shared history, stats; options sanitized there
    overview: async (opts) => {
      const ov = await import('../core/overview.js');
      return ov.overviewView(hub, { ...ov.overviewOptions(opts), openChats: ov.openChatList(opts?.openChats), liveTerms: ptys ? ptys.terms.list() : [] });
    },
    // a file an agent linked in Messages (src/linked-files.js) – its preview; bytes: GET /files/linked
    linkedFile: async (src, p, opts) => {
      const s = await linkedSession(src, p);
      return s.ok ? (await import('../files/linked-files.js')).linkedInfo(s.links, p, { dir: s.dir, head: opts?.head === true }) : s;
    },
    listAllFiles: onProject(async (dir) => (await import('../files/files.js')).listAllFiles(dir)),
    gitStage: onProject(async (dir, rel) => (await import('../files/files.js')).gitStage(dir, rel)),
    gitUnstage: onProject(async (dir, rel) => (await import('../files/files.js')).gitUnstage(dir, rel)),
    gitRevert: onProject(async (dir, rel) => (await import('../files/files.js')).gitRevert(dir, rel)),
    // the `tailscale serve` HTTPS address first; http://IP:port only when this server listens there (src/tailscale.js)
    // the links carry a single-use ?pair= code, never the token; the token itself only for this machine (handleApi)
    // 127 (P2-1): a pairing code only for this machine (ctx.local, from handleApi) – a phone gets the addresses only
    pairingInfo: async (ctx) => (await import('./tailscale.js')).pairingInfo({ port: actualPort, host, token: noToken ? null : currentToken(), allowInsecureLan, withCode: ctx?.local === true }),
    // 127 (P2-1): Settings → ntfy / Telegram "Use…" – the server's addresses without any code (also from a phone)
    serveAddresses: async () => {
      const info = await (await import('./tailscale.js')).pairingInfo({ port: actualPort, host, token: null, allowInsecureLan, withCode: false });
      return { ok: true, port: info.port, listen: info.listen, urls: info.urls.map((u) => ({ ...u, url: u.url.replace(/[?#].*$/, '') })), tailscale: info.tailscale };
    },
    // "Turn on phone access" – `tailscale serve --bg` for this port (LOCAL_ONLY: changes the tailnet config)
    enableTailscaleServe: async () => (await import('./tailscale.js')).enableTailscaleServe(actualPort),
    serveDevices: () => ({ ok: true, devices: listSessions() }),
    serveRevoke: (id) => {
      const r = revokeSession(id);
      if (r.ok) enforceAccess(); // the same check as for a revoke from the CLI, at once
      return r;
    },
    serveRotateToken: () => {
      const r = rotateServeToken();
      activeToken = r.token;
      followConfig = true;
      enforceAccess();
      return { ok: true, revokedSessions: r.revokedSessions };
    },
  };

  /**
   * Answer file from the user's device (028 e2): POST /upload/answer?run=<runId>&req=<requestId>&name=<file name>
   * [&text=…], raw body (≤ 25 MB). Same Origin + token checks as the API; the run and request are checked before the
   * body is read, the size while it streams. → { result } like the API.
   */
  async function handleUpload(req, res, url) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    if (!originOk(req)) return sendJson(res, 403, { error: 'bad origin' });
    if (!checkAuth(req, authOpts())) return sendJson(res, 401, { error: 'token needed' });
    const io = await import('../mcp/io-api.js');
    const runId = url.searchParams.get('run') || '';
    const rid = url.searchParams.get('req') || '';
    const declared = Number(req.headers['content-length']);
    const c = io.checkUpload(hub, runId, rid, Number.isFinite(declared) ? declared : null);
    if (!c.ok) {
      sendJson(res, c.code || 400, { error: c.error });
      return void req.resume(); // drain the body – the answer is already out
    }
    // streamed straight to <data>/inputs/<runId>/ (<data>: the project's data folder, src/migrate.js) (src/uploads.js saveInto – the same code as chat uploads)
    const r = await io.uploadAnswer(hub, runId, rid, url.searchParams.get('name') || 'file', { stream: req }, url.searchParams.get('text'));
    if (!r.ok && (r.code === 413 || r.code === 409)) {
      sendJson(res, r.code, { error: r.error });
      return void req.resume();
    }
    const { code, tooLarge, ...result } = r;
    sendJson(res, 200, { result });
  }

  /**
   * An output's file (028 e2): GET /output/<runId>/<name>[?download=1] – after the token gate. Raster images and PDF
   * inline, everything else (SVG, HTML included) as an attachment; nosniff always.
   */
  async function handleOutput(req, res, url) {
    const [, , runId = '', name = ''] = url.pathname.split('/').map((s) => decodeURIComponent(s));
    const f = (await import('../mcp/io-api.js')).outputDownload(hub, runId, name);
    if (!f.ok) return sendJson(res, 404, { error: f.error });
    let fd;
    let st;
    try {
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
      fd = fs.openSync(f.path, flags);
      st = fs.fstatSync(fd);
      if (!st.isFile()) {
        fs.closeSync(fd);
        return sendJson(res, 404, { error: 'not a regular file' });
      }
    } catch {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      return sendJson(res, 404, { error: 'cannot read the file' });
    }
    const inline = f.inline && !url.searchParams.has('download');
    const disp = `${inline ? 'inline' : 'attachment'}; filename="${f.name.replace(/[^\w.-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(f.name)}`;
    headers(res, { 'Content-Type': inline || f.kind === 'text' ? f.mime : 'application/octet-stream', 'Content-Disposition': disp, 'Content-Length': String(st.size) });
    // Chrome's PDF viewer does not render under the page's CSP; the file is never HTML/SVG inline
    if (f.kind === 'pdf') res.removeHeader('Content-Security-Policy');
    else res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.writeHead(200);
    if (req.method === 'HEAD' || !st.size) {
      fs.closeSync(fd);
      return res.end();
    }
    fs.createReadStream(null, { fd, autoClose: true, end: Math.max(0, st.size - 1) }).on('error', () => res.destroy()).pipe(res);
  }

  function headers(res, extra = {}) {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  }
  const sendJson = (res, code, obj) => {
    headers(res, { 'Content-Type': 'application/json; charset=utf-8' });
    res.writeHead(code);
    res.end(JSON.stringify(obj));
  };

  async function handleApi(req, res, name) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    if (!originOk(req)) return sendJson(res, 403, { error: 'bad origin' });
    const auth = authResult(req, authOpts());
    if (!auth.ok) return sendJson(res, 401, { error: 'token needed' });
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return sendJson(res, 415, { error: 'JSON only' });
    if (!Object.hasOwn(api, name)) return sendJson(res, 404, { error: `unknown method "${name}"` });
    const local = isLocalRequest(req, { remoteSession: auth.remote });
    if (LOCAL_ONLY.has(name) && !local) return sendJson(res, 403, { error: 'only from a browser on the server machine' });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) return sendJson(res, 413, { error: 'request too large' });
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString('utf8'); // whole buffer: a multi-byte character may span chunks
    let args;
    try {
      args = body ? JSON.parse(body) : [];
    } catch {
      return sendJson(res, 400, { error: 'bad JSON' });
    }
    if (!Array.isArray(args)) return sendJson(res, 400, { error: 'arguments must be an array' });
    // Remote privilege boundary: changing a project's executable command or escalating a task to bypassPermissions
    // requires a fresh action on the server machine, not just a remote token/session.
    if (!local && name === 'saveProject') {
      const [dir, cmd, opts] = args;
      const wanted = String(cmd || '').trim();
      if (opts?.edit || (wanted && !remoteCommandOk(wanted))) {
        return sendJson(res, 403, { error: `Changing a project command is only allowed on the computer that runs ${APP_NAME}.` });
      }
      // 127 (P2-3): the folder as saveProject will see it (~, path.resolve, realpath) – "<project>/" is the project too
      if (typeof dir === 'string' && dirVariants(dir).some(known)) {
        return sendJson(res, 403, { error: `Changing a project command is only allowed on the computer that runs ${APP_NAME}.` });
      }
    }
    // 128 (P1-2): one rule for every way to start an agent with no permission checks (a task, a new chat, continuing an
    // external session) – from a phone only a mode already set on the computer. This guards against a mistaken tap,
    // it is not a security boundary: a paired device has full access to the account (terminal, like SSH – docs).
    if (!local && name === 'saveTask') {
      const [dir, editId, values] = args;
      if (values && typeof values === 'object' && BYPASS_MODES.has(values.permissionMode)) {
        const cur = editId && known(dir) ? hub.engines.get(dir)?.schedules?.find((x) => x.id === editId) : null;
        if (!cur || cur.permissionMode !== values.permissionMode) {
          return sendJson(res, 403, { error: bypassRefused(values.permissionMode) });
        }
      }
    }
    if (!local && name === 'cloneSchedule') {
      // a copy with edited values (the clone form) – the same rule: bypass only when the copied task has it already
      const [dir, id, opts] = args;
      const v = opts && typeof opts === 'object' ? opts.values : null;
      if (v && typeof v === 'object' && BYPASS_MODES.has(v.permissionMode)) {
        const cur = known(dir) ? hub.engines.get(dir)?.schedules?.find((x) => x.id === id) : null;
        if (!cur || cur.permissionMode !== v.permissionMode) return sendJson(res, 403, { error: bypassRefused(v.permissionMode) });
      }
    }
    if (!local && (name === 'chatStart' || name === 'externalContinue')) {
      const opts = name === 'chatStart' ? args[1] : args[4];
      if (opts && typeof opts === 'object' && BYPASS_MODES.has(opts.permissionMode)) return sendJson(res, 403, { error: bypassRefused(opts.permissionMode) });
    }
    // a global context change touches every project and runs the agents' CLIs – only from a browser on this
    // machine (or the desktop app / the CLI); a phone over Tailscale may look at the preview, not apply it
    if (GLOBAL_LOCAL_ONLY.has(name) && args[0] === null && !local) return sendJson(res, 403, { error: 'Global changes are made only on the computer that runs domek.sh (the desktop app or a browser there) – here you can preview them.' });
    // Undo of a project change that also touched the agents' shared settings (Hermes, agy, Claude's MCP) – the same
    if (name === 'contextUndo' && typeof args[0] === 'string' && !local && (await import('../guards/context-apply.js')).undoTouchesGlobal(args[0])) return sendJson(res, 403, { error: 'This change also touched the agents\' settings shared by every project – undo it on the computer that runs domek.sh.' });
    // every call timed (p50/p95 per method in ~/.domek/logs/summary.serve.json, "slow" over 300 ms), errors logged
    const t0 = performance.now();
    const slowMs = SLOW_BY_NATURE.has(name) ? 10_000 : undefined;
    let out;
    try {
      // methods that need to know who asks get it from here, never from the page's arguments
      const result =
        name === 'initial' ? await api.initial({ local })
        : name === 'pairingInfo' ? await api.pairingInfo({ local })
        : name === 'webpushSubscribe' ? await api.webpushSubscribe(args[0], args[1], args[2], local ? null : accessOwner(auth))
        : name === 'restartApp' && !local ? upd.restartStaleRemote() // P2-6: a phone may only take the 120 restart
        : await api[name](...args);
      // 124 (audit A1): the master token never leaves this machine – a phone gets the single-use pairing code only
      if (name === 'pairingInfo' && !local && result && typeof result === 'object') delete result.token;
      out = JSON.stringify({ result: result ?? null });
    } catch (e) {
      timing('api', name, performance.now() - t0, { error: true, slowMs });
      logError('api', e, { method: name });
      return sendJson(res, 500, { error: e.message });
    }
    timing('api', name, performance.now() - t0, { bytes: out.length, slowMs });
    headers(res, { 'Content-Type': 'application/json; charset=utf-8' });
    res.writeHead(200);
    res.end(out);
  }

  /**
   * a button of an ntfy push (Approve / Deny / an option) – POST /ntfy/act/<token>. No cookie, no Origin (the
   * ntfy app sends neither): the one-time, 30-minute token of that one request is the whole permission. GET never acts.
   */
  async function handleNtfyAct(req, res, url) {
    req.resume(); // the body is not used
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    const token = url.pathname.slice('/ntfy/act/'.length);
    const r = await ntfy.act(token);
    return sendJson(res, r.ok ? 200 : r.code || 409, r.ok ? { ok: true, message: r.message } : { ok: false, error: r.error });
  }

  function issueSessionPage(req, res, nextPath, { remote }) {
    const sess = createSession({ ua: req.headers['user-agent'], remote });
    // Not a 302: after a link click on another site (chat, webmail) a redirect stays "cross-site" and the
    // browser would not send the SameSite=Strict cookie. A same-origin page that moves on by itself does.
    const next = esc(safeNextPath(nextPath));
    headers(res, {
      'Set-Cookie': sessionCookieHeader(req, { cookieName, value: sess.token }),
      'Content-Type': 'text/html; charset=utf-8',
    });
    res.writeHead(200);
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no"><meta name="theme-color" content="#0b0c0e"><meta name="color-scheme" content="dark light"><meta http-equiv="refresh" content="0; url=${next}"><title>${APP_NAME}</title></head><body style="background:Canvas;color:GrayText;font:14px -apple-system,system-ui,sans-serif;padding:24px">Signed in – <a style="color:#3b82ff" href="${next}">open ${APP_NAME}</a></body></html>`);
  }

  /** POST /auth/login – form login so the token never travels in a URL or lands in browser history / access logs. */
  async function handleLogin(req, res) {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only' });
    if (!originOk(req)) return sendJson(res, 403, { error: 'bad origin' });
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 4096) return sendJson(res, 413, { error: 'request too large' });
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    let given = '';
    if (ct.includes('application/json')) {
      try {
        given = String(JSON.parse(raw)?.token || '');
      } catch {}
    } else {
      given = new URLSearchParams(raw).get('token') || '';
    }
    const isPair = given.startsWith('zbp_') && consumePairCode(given);
    const isMaster = !isPair && tokenMatches(given, currentToken());
    if (!isPair && !isMaster) {
      headers(res, { 'Content-Type': 'text/html; charset=utf-8' });
      res.writeHead(401);
      return res.end(tokenPage(true));
    }
    return issueSessionPage(req, res, '/', { remote: isPair || !isLocalRequest(req) });
  }

  function handle(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://x');
    } catch {
      res.writeHead(400);
      return res.end();
    }
    if (url.pathname === '/auth/login') return void handleLogin(req, res).catch((e) => res.headersSent || sendJson(res, 500, { error: e.message }));
    if (url.pathname.startsWith('/ntfy/act/')) return void handleNtfyAct(req, res, url).catch((e) => res.headersSent || sendJson(res, 500, { error: e.message }));
    if (url.pathname.startsWith('/api/')) return void handleApi(req, res, url.pathname.slice(5)).catch((e) => sendJson(res, 500, { error: e.message }));
    if (url.pathname === '/upload/answer') return void handleUpload(req, res, url).catch((e) => sendJson(res, 500, { error: e.message }));
    if (url.pathname === '/files/upload') return void handleChatUpload(req, res, url).catch((e) => res.headersSent || sendJson(res, 500, { error: e.message }));
    if (url.pathname === '/files/task') return void handleChatUpload(req, res, url, 'task').catch((e) => res.headersSent || sendJson(res, 500, { error: e.message }));
    if (url.pathname === '/dictation/transcribe') return void handleDictation(req, res, url).catch((e) => res.headersSent || sendJson(res, 500, { error: e.message }));
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
    // PWA manifest and icons: no token (fetched without cookies), no data in them
    if (Object.hasOwn(pub, url.pathname)) return sendFile(req, res, url.pathname, pub[url.pathname]);
    // ?pair=<code> (single-use QR pairing code) → per-device session cookie (marked remote), code consumed immediately
    const pair = url.searchParams.get('pair');
    if (pair != null) {
      if (!consumePairCode(pair)) {
        headers(res, { 'Content-Type': 'text/html; charset=utf-8' });
        res.writeHead(401);
        return res.end(tokenPage(true));
      }
      url.searchParams.delete('pair');
      return issueSessionPage(req, res, url.pathname + (url.search || ''), { remote: true });
    }
    // ?token=… → exchanged immediately for a revocable per-device session cookie (never puts master token in cookie)
    const t = url.searchParams.get('token');
    if (t != null) {
      if (!tokenMatches(t, currentToken())) {
        headers(res, { 'Content-Type': 'text/html; charset=utf-8' });
        res.writeHead(401);
        return res.end(tokenPage(true));
      }
      url.searchParams.delete('token');
      return issueSessionPage(req, res, url.pathname + (url.search || ''), { remote: !isLocalRequest(req) });
    }
    if (!checkAuth(req, authOpts())) {
      headers(res, { 'Content-Type': 'text/html; charset=utf-8' });
      res.writeHead(401);
      return res.end(tokenPage(false));
    }
    if (url.pathname.startsWith('/output/')) return void handleOutput(req, res, url).catch((e) => sendJson(res, 500, { error: e.message }));
    if (url.pathname === '/files/raw') return void sendProjectFile(req, res, url).catch(() => res.headersSent || sendJson(res, 500, { error: 'cannot send the file' }));
    if (url.pathname === '/files/linked') return void sendLinkedFile(req, res, url).catch(() => res.headersSent || sendJson(res, 500, { error: 'cannot send the file' }));
    const file = Object.hasOwn(files, url.pathname) ? files[url.pathname] : pageDirFile(rendererDir, url.pathname);
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (!file) {
      headers(res, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.writeHead(404);
      return res.end('not found');
    }
    sendFile(req, res, url.pathname, file);
  }

  /**
   * POST /files/upload?dir=<project>&chat=<chatId>&name=<file name> – one chat attachment, the raw file
   * as the body (no multipart, no new dependency; the name in the query: headers cannot carry UTF-8). The same checks
   * as the JSON API: POST, Origin, token; a registered project and an existing chat. At most 25 MB (Content-Length and
   * the bytes read). → 200 { result: { ok, files: [{ name, path, size, kind, type }] } } · 4xx { error }.
   * Saved to <data>/uploads/<chatId>/<clean name> (<data>: the project's data folder, src/migrate.js) (src/uploads.js); then chatSend(…, { text, attachments }).
   *
   * POST /files/task?dir=<project>&task=<taskId>&name=<file name> (kind "task", 022 e2) – a file pinned to an
   * automation: the same checks and limits, an existing task of the project; saved to .domek/files/<taskId>/
   * (src/taskfiles.js). → 200 { result: { ok, files: [file] } }.
   *
   * POST /files/upload?dir=<project>&term=<PTY id>&name=<file name> (036, 134) – any file for a live terminal of the
   * project (Messages field or dropped/pasted into the terminal), saved to <data>/uploads/<PTY id>/ (src/uploads.js
   * saveTermFile); the file has `abs` – the absolute path referenced for the agent.
   */
  /**
   * POST /dictation/transcribe (057) – a recording from the page's microphone: 16 kHz mono 16-bit WAV as the raw body
   * (at most 25 MB). The same checks as the JSON API (POST, Origin, token); transcribed here with the local Whisper
   * (src/dictation.js). → 200 { result: { ok, text } | { ok:false, error, needEngine?, needModel? } } · 4xx { error }.
   */
  // ?partial=1 (067, live dictation): the recording so far – answered { ok:true, skipped:true } when the engine is busy
  async function handleDictation(req, res, url) {
    const refuse = (code, error) => {
      sendJson(res, code, { error });
      req.resume();
    };
    if (req.method !== 'POST') return refuse(405, 'POST only');
    if (!originOk(req)) return refuse(403, 'bad origin');
    if (!checkAuth(req, authOpts())) return refuse(401, 'token needed');
    const d = await import('./dictation.js');
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > d.WAV_MAX) return refuse(413, 'the recording is too long');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > d.WAV_MAX) return sendJson(res, 413, { error: 'the recording is too long' });
      chunks.push(chunk);
    }
    // &lang= (072): the language the page fixed for this dictation (checked against the list in dictation.js)
    sendJson(res, 200, { result: await d.transcribe(Buffer.concat(chunks), { partial: url.searchParams.get('partial') === '1', language: url.searchParams.get('lang') || undefined }) });
  }

  async function handleChatUpload(req, res, url, kind = 'chat') {
    const refuse = (code, error) => {
      sendJson(res, code, { error });
      req.resume(); // drain the body – the answer is already out
    };
    if (req.method !== 'POST') return refuse(405, 'POST only');
    if (!originOk(req)) return refuse(403, 'bad origin');
    if (!checkAuth(req, authOpts())) return refuse(401, 'token needed');
    const dir = url.searchParams.get('dir');
    if (!known(dir)) return refuse(404, 'unknown project');
    const up = await import('../files/uploads.js');
    if (kind === 'chat' && url.searchParams.has('term')) kind = 'term';
    const tf = kind === 'task' ? await import('../files/taskfiles.js') : null;
    const ref = url.searchParams.get(tf ? 'task' : kind) || '';
    // an image for a live terminal of this project (its PTY id); an ended one is no longer in the list
    const liveTerm = () => !!ptys && up.validTermId(ref) && ptys.terms.meta(ref)?.dir === dir;
    if (tf ? !tf.findTask(dir, ref) : kind === 'term' ? !liveTerm() : !up.chatExists(dir, ref)) return refuse(404, tf ? 'no such task' : kind === 'term' ? 'no such terminal session (it has ended?)' : 'no such chat');
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > up.UPLOAD_MAX) return refuse(413, `file too large (max ${up.UPLOAD_MAX / 1024 / 1024} MB)`);
    const name = url.searchParams.get('name') || '';
    const r = tf ? await tf.saveTaskFile(dir, ref, name, { stream: req }) : kind === 'term' ? await up.saveTermFile(dir, ref, name, { stream: req }) : await up.saveUpload(dir, ref, name, { stream: req });
    if (!r.ok) return refuse(r.tooLarge ? 413 : r.notImage ? 415 : 400, r.error);
    hub.onChange?.();
    sendJson(res, 200, { result: { ok: true, files: [r.file] } });
  }

  /**
   * GET /files/raw?dir=<project>&path=<rel>[&download=1] – a project file (already behind the token: cookie or
   * Bearer). Only for a registered project, realpath inside it (src/files.js). Inline only for raster images and
   * PDF; SVG, HTML and the rest go as application/octet-stream attachments (never rendered on this origin).
   */
  async function sendProjectFile(req, res, url) {
    const dir = url.searchParams.get('dir');
    if (!known(dir)) return sendJson(res, 404, { error: 'unknown project' });
    const { rawFile, disposition } = await import('../files/files.js');
    const f = rawFile(dir, url.searchParams.get('path') || '', { download: url.searchParams.get('download') === '1' });
    if (!f.ok) return sendJson(res, /too large/.test(f.error) ? 413 : 404, { error: f.error });
    return streamRaw(req, res, f, disposition);
  }

  /**
   * GET /files/linked?src=<session JSON>&path=<abs or ~/ path>[&download=1] – a file an agent linked in its
   * Messages (src/linked-files.js): served only when the path was linked in an agent message of that session (or
   * lies in the session's project). Inline: raster images, PDF, SVG (image/svg+xml + a sandbox CSP); the rest – HTML
   * too – as an application/octet-stream attachment.
   */
  async function sendLinkedFile(req, res, url) {
    let src = null;
    try {
      src = JSON.parse(url.searchParams.get('src') || 'null');
    } catch {}
    const L = await import('../files/linked-files.js');
    const s = await linkedSession(src, url.searchParams.get('path'));
    if (!s.ok) return sendJson(res, 404, { error: s.error });
    const f = L.linkedRaw(s.links, url.searchParams.get('path') || '', { dir: s.dir, download: url.searchParams.get('download') === '1' });
    if (!f.ok) return sendJson(res, /too large/.test(f.error) ? 413 : /not allowed/.test(f.error) ? 403 : 404, { error: f.error });
    return streamRaw(req, res, f, (await import('../files/files.js')).disposition);
  }
  /** the session a linked file belongs to → { ok, links, dir } (only registered projects / live terminals). */
  async function linkedSession(src, want = null) {
    const L = await import('../files/linked-files.js');
    const ref = L.sessionRef(src);
    if (!ref) return { ok: false, error: 'unknown session' };
    const key = L.sessionKey(ref);
    if (ref.kind === 'chat' || ref.kind === 'ext') {
      if (!known(ref.dir)) return { ok: false, error: 'unknown project' };
      const load = ref.kind === 'chat' ? () => data.chatEventsFor(ref.dir, ref.id, 0) : () => data.externalSessionFor(ref.dir, ref.agent, ref.id, 0);
      return { ok: true, links: await L.sessionLinks(key, load, { want }), dir: ref.dir };
    }
    // a live terminal of this server (any viewer holding the token may attach to it anyway)
    const info = ptys?.terms.info(ref.id);
    if (!info && !(ref.dir && known(ref.dir))) return { ok: false, error: 'the terminal session has ended' };
    if (!info) return { ok: true, links: await L.sessionLinks(key, () => null, { want, output: () => null }), dir: ref.dir }; // 215: ended, still on screen
    const m = ptys.terms.meta(ref.id) || {};
    const dir = [m.dir, ref.dir, m.cwd].find((d) => typeof d === 'string' && known(d)) || null;
    return { ok: true, links: await L.sessionLinks(key, () => data.sessionMessages(info, 0), { want, output: () => L.terminalOutput(ptys.terms, ref.id) }), dir };
  }

  function streamRaw(req, res, f, disposition) {
    // Open once with O_NOFOLLOW + O_NONBLOCK and fstat the fd (prevents TOCTOU symlink swap and FIFO hangs)
    let fd;
    let st;
    try {
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
      fd = fs.openSync(f.path, flags);
      st = fs.fstatSync(fd);
      if (!st.isFile()) {
        fs.closeSync(fd);
        return sendJson(res, 404, { error: 'not a regular file' });
      }
    } catch {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      return sendJson(res, 404, { error: 'cannot read the file' });
    }
    const size = st.size;
    headers(res, {
      'Content-Type': f.type,
      'Content-Length': String(size),
      'Content-Disposition': disposition(f.name, f.inline),
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    // a PDF opened inline (its own tab – the page never frames it, X-Frame-Options stays DENY): Chrome's PDF viewer
    // does not render under the page's CSP – as GET /output/ (028 e2). Only application/pdf; nothing else changes.
    if (f.inline && f.type === 'application/pdf') res.removeHeader('Content-Security-Policy');
    else if (f.csp) res.setHeader('Content-Security-Policy', f.csp); // SVG – sandboxed, no scripts, no fetches
    res.writeHead(200);
    if (req.method === 'HEAD' || !size) {
      fs.closeSync(fd);
      return res.end();
    }
    const stream = fs.createReadStream(null, { fd, autoClose: true, end: Math.max(0, size - 1) });
    stream.once('error', () => res.destroy());
    stream.pipe(res);
  }

  function sendFile(req, res, urlPath, file) {
    fs.readFile(file, (err, buf) => {
      if (err) {
        res.writeHead(404);
        return res.end();
      }
      headers(res, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
      res.writeHead(200);
      res.end(req.method === 'HEAD' ? undefined : transform(urlPath, buf, shellVersion));
    });
  }

  const server = http.createServer(handle);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });

  server.on('upgrade', (req, socket, head) => {
    const deny = (code, text) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://x').pathname;
    } catch {}
    if (pathname !== '/ws') return deny(404, 'Not Found');
    if (!originOk(req)) return deny(403, 'Forbidden');
    const auth = authResult(req, authOpts());
    if (!auth.ok) return deny(401, 'Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.sessionId = auth.sessionId || null;
      ws.owner = accessOwner(auth); // 127 (P1-1): checked again by enforceAccess while the connection lives
      ws.isLocal = isLocalRequest(req, { remoteSession: auth.remote });
      wss.emit('connection', ws, req);
    });
  });

  // the local socket (036, session-host.js): only this user can open it – no token; `domek claude` / `domek attach`
  function localUpgrade(req, socket, head) {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://x').pathname;
    } catch {}
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.local = true;
      wss.emit('connection', ws, req);
    });
  }
  let local = null;

  const sendWs = (ws, obj) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  };

  const ptyOpenRateMax = Number.isInteger(termOpts.openRateMax) && termOpts.openRateMax > 0 ? termOpts.openRateMax : 10;
  const PTY_OPEN_WINDOW_MS = 60_000;

  wss.on('error', () => {});
  wss.on('connection', (ws) => {
    // this page as a terminal viewer: PTY output goes to it while it is attached (pty:open / pty:attach)
    const view = (t, ...args) => sendWs(ws, { t, args });
    const openHits = [];
    ws.alive = true;
    ws.on('pong', () => (ws.alive = true));
    // a frame over maxPayload, a broken frame, a reset socket… end this connection, never the process
    ws.on('error', () => ws.terminate());
    // the shell version right away – a page that slept (phone) or outlived a restart of serve compares it too
    // 146 caps: this server answers `ping` and confirms a pty:write that carries `req` – a newer page (the renderer is
    // read from disk live) talking to an older serve process falls back instead of waiting for replies that never come
    // 151 caps 'sync': this server pushes `changed` for engine events, terminal states (live watch, ~1 s) and the
    // Inbox's items (its 4 s poll) – such a page polls only as a fallback (12 s; sessions found by discovery wait for it)
    sendWs(ws, { t: 'shell', args: [shellVersion], caps: ['ack', 'sync'] });
    ws.on('message', (raw) => {
      try {
        let m;
        try {
          m = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return;
        const args = Array.isArray(m.args) ? m.args : [];
        const size = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
        if (m.t === 'pty:open') {
          const [dir, kind, ref, sz] = args;
          // 124 (audit B7, B11): agent install / sign-in only from this machine; pty:open rate limit per connection
          const now = Date.now();
          while (openHits.length && now - openHits[0] >= PTY_OPEN_WINDOW_MS) openHits.shift();
          let opened;
          if ((kind === 'agent-install' || kind === 'agent-login' || kind === 'agent-connect') && !ws.local && !ws.isLocal) {
            opened = { ok: false, error: `Agent installation and sign-in are only allowed on the computer that runs ${APP_NAME}.` };
          } else if (!ws.local && openHits.length >= ptyOpenRateMax) {
            opened = { ok: false, error: `too many terminal open requests (limit ${ptyOpenRateMax}/min) – slow down` };
          } else {
            openHits.push(now);
            opened = !ptys ? { ok: false, error: `terminal not available on this server: ${ptyUnavailableReason()}` } : ptys.open(ws, view, dir, kind, ref, size(sz));
          }
          // Take over answers later (the old agent process is stopped first) – a Promise
          Promise.resolve(opened)
            .catch((e) => ({ ok: false, error: e.message }))
            .then((result) => {
              if (!result?.ok) logWarn('pty', `open failed: ${result?.error || 'unknown'}`, { kind: typeof kind === 'string' ? kind : undefined });
              sendWs(ws, { t: 'reply', req: m.req, result });
            });
        } else if (m.t === 'pty:attach') {
          // back to a live PTY (reload, reopened tab, reconnect, "Open terminal" in the history)
          const [id, sz, from] = args;
          const result = !ptys ? { ok: false, gone: true, error: 'terminal not available on this server' } : ptys.attach(ws, view, id, size(sz), Number.isInteger(from) ? from : null);
          sendWs(ws, { t: 'reply', req: m.req, result });
        } else if (m.t === 'pty:start') {
          // `domek claude [args]` in a folder (036): any folder and any arguments – so only through the local socket
          const [opts] = args;
          const result = !ws.local ? { ok: false, error: 'pty:start is only accepted on the local socket' } : !ptys ? { ok: false, error: `terminal not available on this server: ${ptyUnavailableReason()}` } : ptys.start(ws, view, size(opts) || {});
          sendWs(ws, { t: 'reply', req: m.req, result });
        } else if (m.t === 'mcp:start' || m.t === 'mcp:messages') {
          // the domek-control MCP server – a session an agent starts in a project, and its Messages without
          // attaching to it; local socket only (like pty:start)
          const [opts] = args;
          const result = !ws.local
            ? { ok: false, error: `${m.t} is only accepted on the local socket` }
            : !ptys
              ? { ok: false, noPty: true, error: `terminal not available on this server: ${ptyUnavailableReason()}` }
              : m.t === 'mcp:start'
                ? ptys.startMcp(size(opts) || {})
                : ptys.messagesOf(m.id, m.since);
          Promise.resolve(result)
            .catch((e) => ({ ok: false, error: e?.message || 'failed' }))
            .then((r) => {
              if (m.t === 'mcp:start' && r.ok) hub.onChange?.();
              sendWs(ws, { t: 'reply', req: m.req, result: r });
            });
        } else if (m.t === 'pty:catchup') {
          // the catch-up data of this server's terminals for the desktop app (read-only, local socket only)
          const [ids] = args;
          Promise.resolve(!ws.local ? { ok: false, error: 'pty:catchup is only accepted on the local socket' } : import('../sessions/catchup.js').then(async (c) => ({ ok: true, details: ptys ? await c.termDetails(ptys, ids) : [] })))
            .catch((e) => ({ ok: false, error: e?.message || 'failed' }))
            .then((result) => sendWs(ws, { t: 'reply', req: m.req, result }));
        } else if (m.t === 'pty:list') {
          sendWs(ws, { t: 'reply', req: m.req, result: { ok: !!ptys, sessions: ptys ? ptys.list() : [], server: { pid: process.pid, port: actualPort } } });
        } else if (m.t === 'pty:conv') {
          // 223: the desktop app's Assistant panel reads / ends a conversation hosted here without attaching to it
          const [op, id, since] = args;
          const own = ws.local && ptys && typeof id === 'string' && ptys.assistant.rows().some((t) => t.id === id);
          Promise.resolve(!own ? { ok: false, gone: true, error: 'this session has ended' } : op === 'messages' ? ptys.assistant.messages(id, since) : op === 'stop' ? { ok: ptys.assistant.key(id, '\x1b') } : op === 'end' ? (ptys.assistant.end(id), { ok: true }) : { ok: false, error: 'unknown request' })
            .catch((e) => ({ ok: false, error: e?.message || 'failed' }))
            .then((result) => sendWs(ws, { t: 'reply', req: m.req, result }));
        } else if (m.t === 'pty:rename') {
          // ✎ in the desktop app on a session this serve hosts (036 e2): the history entry and the live terminal's
          // title (its head for every viewer, `domek attach`) – the same as the renameSession API call
          const [dir, ref, name] = args;
          const result = typeof dir !== 'string' || !known(dir) ? notKnown : ptys ? ptys.renameSession(dir, ref, name) : data.renameSessionFor(hub, dir, ref, name);
          sendWs(ws, { t: 'reply', req: m.req, result });
        } else if (m.t === 'pty:messages') {
          // only a session this page is attached to; an ended or foreign one answers like a missing one (never left hanging)
          // a Promise for Hermes (043: its state.db is read by a child process)
          Promise.resolve(ptys ? ptys.messages(ws, m.id, m.since, m.sent) : data.sessionMessages(null, m.since))
            .catch((e) => ({ ok: false, error: e?.message || 'messages could not be read' }))
            .then((result) => sendWs(ws, { t: 'reply', req: m.req, result }));
        } else if (m.t === 'pty:subagent') {
          // one sub-agent of a session this page is attached to (read-only) – like pty:messages
          // a Promise for Hermes (047 e2: its sub-agents are in state.db, read by a child process)
          Promise.resolve(ptys ? ptys.subagent(ws, m.id, m.agentId) : { ok: false, error: 'the terminal session has ended' })
            .catch((e) => ({ ok: false, error: e?.message || 'the sub-agent could not be read' }))
            .then((result) => sendWs(ws, { t: 'reply', req: m.req, result }));
        } else if (m.t === 'pty:reply' || m.t === 'pty:answer') {
          // the Inbox answers a live session without attaching to it: a reply (like Send in Messages) or the
          // options picked for its question – a terminal of a registered project only
          const [id, a, b] = args;
          Promise.resolve(!ptys ? { ok: false, gone: true, error: 'terminal not available on this server' } : m.t === 'pty:reply' ? ptys.reply(id, a, size(b)) : ptys.answer(id, a, b))
            .catch((e) => ({ ok: false, error: e?.message || 'not sent' }))
            .then((result) => {
              if (result.ok) hub.onChange?.();
              sendWs(ws, { t: 'reply', req: m.req, result });
            });
        } else if (m.t === 'pty:read') {
          // 248: Mark as read of the desktop app for a session that lives here (remote-terms call)
          const ok = typeof args[0] === 'string' && !!ptys?.markRead(args[0]);
          if (ok) inboxNow();
          sendWs(ws, { t: 'reply', req: m.req, result: { ok: true, read: ok } });
        } else if (m.t === 'ping') {
          // 146: the page checks the connection when it comes back (a phone's socket can look open but be dead)
          sendWs(ws, { t: 'reply', req: m.req, result: { ok: true } });
        } else if (!ptys || typeof m.id !== 'string' || !ptys.attached(ws, m.id)) {
          // 146: a write that asks for a confirmation (a message from Messages) hears that it went nowhere
          if (m.t === 'pty:write' && m.req != null) sendWs(ws, { t: 'reply', req: m.req, result: { ok: false, error: 'this window is not connected to the session – try again' } });
          return;
        } else if (m.t === 'pty:watch') ptys.watch(ws, m.id); // this page shows the terminal now
        else if (m.t === 'pty:write') {
          // 146 e2: the same piece again (Retry after a reply that never came) is confirmed, not typed a second time
          Promise.resolve(ptys.writeMsg(ws, m.id, m.d, { key: m.key, msg: m.msg }))
            .catch((e) => ({ ok: false, error: e?.message || 'not sent' }))
            .then((result) => m.req != null && sendWs(ws, { t: 'reply', req: m.req, result }));
        }
        else if (m.t === 'pty:resize') ptys.resize(ws, m.id, m.cols, m.rows);
        else if (m.t === 'pty:detach') ptys.detach(ws, m.id);
        else if (m.t === 'pty:kill') ptys.kill(ws, m.id);
      } catch (e) {
        logError('ws', e); // was silent
      }
    });
    // the page went away: its terminals keep running (attach again later); they end on their own or when idle
    ws.on('close', () => ptys?.detach(ws));
  });

  // a page that went away without closing (sleep, lost network) is noticed and detached from its terminals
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
  // 127 (P1-1): a revoke / rotate-token from the CLI (another process) reaches open connections within accessCheckMs
  const accessTimer = setInterval(enforceAccess, Math.max(50, Number(accessCheckMs) || ACCESS_CHECK_MS));
  accessTimer.unref?.();

  // hub changes → every page refreshes (debounced like the desktop window). 151: also what no engine event tells –
  // a terminal session's state (live watch below) and the Inbox's items (inboxNow); args: which kinds moved
  let pending = null;
  const pendingKinds = new Set();
  pushChange = (kind) => {
    pendingKinds.add(kind);
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      const kinds = [...pendingKinds];
      pendingKinds.clear();
      for (const c of wss.clients) sendWs(c, { t: 'changed', args: [kinds] });
    }, 300);
  };
  const prevOnChange = hub.onChange;
  hub.onChange = () => {
    try {
      prevOnChange?.();
    } catch {}
    pushChange('hub');
  };
  // 168 e2: a draft of the Assistant (written by its domek-control, another process) → 'changed' at once
  const draftWatch = watchDrafts(() => pushChange('assistant'));
  const pingWatch = watchDrafts(() => pushChange('assistant'), { dir: pingsPath() }); // 210: pings of the app too
  const outside = startExternalLive({ onChange: () => pushChange('external'), ...outsideOpts }); // 219: claude open in other terminals
  const liveWatch = startLiveWatch({ list: liveTerms || (() => (ptys ? ptys.terms.list() : [])), onChange: (kind) => pushChange(kind), everyMs: liveWatchMs, watching: () => wss.clients.size > 0 });

  // the look without a restart – an edited page file → a new shell version → every page hears it (WebSocket)
  // and reloads itself or offers "Reload"; the service worker sees a new sw.js (its cache version) and swaps the cache.
  // Only desktop/renderer: a change in src/ still needs a restart of serve.
  const shellWatch = watchShell(shellDirs(rendererDir), () => {
    // 213: files added to (or gone from) app/ and styles/ count in the map and so in the shell version
    for (const k of Object.keys(files)) if (/^\/(app|styles)\//.test(k)) delete files[k];
    Object.assign(files, pageDirFiles(rendererDir));
    const v = shellHash(files, pub);
    if (v === shellVersion) return;
    shellVersion = v;
    for (const c of wss.clients) sendWs(c, { t: 'shell', args: [v], caps: ['ack', 'sync'] }); // 146: caps as in the hello
  });

  let actualPort = port;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    shellWatch.close();
    clearTimeout(pending);
    clearInterval(pinger);
    clearInterval(accessTimer);
    liveWatch.stop();
    outside.stop();
    draftWatch.close();
    pingWatch.close();
    stale.stop();
    inboxEvents.stop();
    telegram.stop();
    hub.onChange = prevOnChange || (() => {});
    for (const c of wss.clients) c.terminate();
    ptys?.killAll();
    await local?.close?.().catch(() => {});
    wss.close();
    await new Promise((ok) => {
      server.close(() => ok());
      server.closeAllConnections?.();
    });
    hub.stop();
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, async () => {
      server.off('error', reject);
      actualPort = server.address().port;
      cookieName = `ccs_token_${actualPort}`; // cookies ignore ports: two servers on one host must not clash
      // shared sessions for the terminal on this machine (036) – only with node-pty; localSocket: false in tests
      if (ptys && localSocket) {
        try {
          local = await listenLocal({ port: actualPort, host, onUpgrade: localUpgrade });
        } catch (e) {
          local = { sock: null, reason: e.message };
        }
      }
      resolve({ server, port: actualPort, url: `http://${hostLabel(host)}:${actualPort}/`, close, inboxEvents, updates: upd, terminal: !!ptys && xterm, terminals: ptys, local: local ? { sock: local.sock, reason: local.reason || null } : null });
    });
  });
}

const hostLabel = (h) => (h.includes(':') ? `[${h}]` : h);

/** Tailscale IPv4 addresses (100.64.0.0/10) of this machine – for the start-up hint (lives in src/tailscale.js, 115). */
export { tailscaleAddresses } from './tailscale.js';
