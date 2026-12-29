// files an agent linked in its Messages (`[preview.png](file:///…/preview.png)`, an absolute or ~/ path) – a
// preview in the app and on the phone, also for files outside the project (e.g. Antigravity's brain/<id>/scratch/).
// Used by `domek serve` (POST /api/linkedFile + GET /files/linked) and the desktop app (IPC), the same code.
//
// Safety rules (the phone reaches this over the token):
//  - a path outside the project is served ONLY when it was linked, word for word, in an agent message of the given
//    session (the caller passes that session's assistant texts; paths are collected with the renderer's own
//    markdown parser – viewer.js linkedPaths – so the server accepts exactly what the page shows as a link);
//    paths inside the project folder follow the Files panel's rules (files.js resolveIn) and need no mention;
//  - 215: a live terminal shows more than the agent's messages (a tool's output, ls, a compiler) – there the path may
//    also have been printed by the session itself: looked up in the PTY's kept output here on the server (wasPrinted),
//    never taken from the page;
//  - lexical match first (no '.' / '..' segment, ~ expanded), realpath only to open: the last component must not be
//    a symlink, and the blocklist below is checked on every segment of the asked AND the real path;
//  - only regular files (O_NOFOLLOW + O_NONBLOCK, fstat), at most MAX_DOWNLOAD bytes, text previews at most
//    MAX_PREVIEW bytes;
//  - SVG and HTML are never rendered on the app's origin: SVG goes as image/svg+xml with a sandbox CSP (the page
//    shows it only in <img>), HTML only as text (the page renders it in an <iframe sandbox srcdoc> without
//    allow-scripts / allow-same-origin) or as a download.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { MAX_DOWNLOAD, MAX_PREVIEW, INLINE_TYPES, kindOf, resolveIn, openRegular, readHeadFd, opensSafely } from './files.js';
import { folderPlace } from './find.js';
import { envVar, HOME_DIR_NAME, LEGACY_HOME_DIR_NAMES } from '../core/brand.js';

// viewer.js is a classic browser script (window.zbView) – loaded here the way the tests load it
const VIEWER = fileURLToPath(new URL('../../desktop/renderer/viewer.js', import.meta.url));
const view = (() => {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(VIEWER, 'utf8'), ctx, { filename: VIEWER });
  return ctx.window.zbView;
})();

const fail = (error) => ({ ok: false, error });

/** The one blocklist: folder names (any segment) and file-name patterns that are never served from a link. */
export const SENSITIVE_DIRS = ['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.password-store', 'keychains'];
export const SENSITIVE_NAMES = [/^\.env/i, /\.pem$/i, /key/i, /^id_(rsa|dsa|ecdsa|ed25519)/i, /secret/i, /token/i, /credential/i, /^\.netrc$/i, /^\.npmrc$/i, /^\.pgpass$/i, /^serve-sessions/i, /\.(p12|pfx|keychain-db)$/i];

// the app's own data folder (approvals, config, tokens, sessions) under any of its names, and the GitHub CLI's login
const DATA_DIRS = [HOME_DIR_NAME, ...LEGACY_HOME_DIR_NAMES];
const SENSITIVE_PAIRS = [['.config', 'gh']];

/** True when p is the folder dir or lies inside it. */
const within = (p, dir) => !!dir && (p === dir || p.startsWith(dir.replace(/[\\/]+$/, '') + path.sep));

/** True when a path touches the blocklist (any folder segment, or the file's name). */
export function isSensitive(p) {
  const segs = String(p || '').split(/[\\/]+/).filter(Boolean);
  const lower = segs.map((s) => s.toLowerCase());
  if (lower.some((s) => SENSITIVE_DIRS.includes(s) || DATA_DIRS.includes(s))) return true;
  if (SENSITIVE_PAIRS.some(([a, b]) => lower.some((s, k) => s === a && lower[k + 1] === b))) return true;
  // a data folder moved elsewhere with DOMEK_HOME / CCS_HOME
  const custom = envVar('HOME');
  if (custom && path.isAbsolute(custom)) {
    const s = path.normalize(String(p));
    let real = null;
    try {
      real = fs.realpathSync.native(custom);
    } catch {}
    if (within(s, path.normalize(custom)) || within(s, real)) return true;
  }
  const name = segs[segs.length - 1] || '';
  return SENSITIVE_NAMES.some((re) => re.test(name));
}

const home = () => process.env.HOME || os.homedir();
/** '/…' or '~/…' → absolute ('~' = the home folder); null when not a plain absolute path. */
export function expandPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0') || p.length > 4096) return null;
  let s = p.startsWith('~/') ? path.join(home(), p.slice(2)) : p;
  if (!path.isAbsolute(s)) return null;
  if (s.split(/[\\/]+/).some((seg) => seg === '.' || seg === '..')) return null;
  return path.normalize(s);
}

/** Every local file path linked in these texts (markdown links, file:// URLs, bare paths), as absolute paths. */
export function extractLinkedPaths(texts) {
  const out = new Set();
  for (const t of Array.isArray(texts) ? texts : [texts]) {
    if (typeof t !== 'string' || !t) continue;
    for (const p of [...view.linkedPaths(t), ...view.blockPaths(t)]) {
      const abs = expandPath(p);
      if (abs) out.add(abs);
    }
  }
  return out;
}

/** The assistant texts of session entries (src/chat.js chatEntries shape) – only the agent's own words count. */
export const assistantTexts = (entries) => (Array.isArray(entries) ? entries.filter((e) => e && e.role === 'assistant' && typeof e.text === 'string').map((e) => e.text) : []);

// a short cache of a session's linked paths: thumbnails + the page's ~1 s poll must not re-read a transcript each time
const cache = new Map(); // key → { at, set, said (the messages – terminals only) }
export const LINK_TTL = 4000;
/**
 * The linked paths of a session: `load()` → its entries (or { entries }), cached for LINK_TTL ms under `key`.
 * want: the path asked for – a cached set without it is read again (a message that just came in), unless the cache
 * is fresher than LINK_FRESH ms.
 */
export const LINK_FRESH = 250;
export async function sessionLinks(key, load, { want = null, ttl = LINK_TTL, output = null } = {}) {
  const w = typeof want === 'string' ? expandPath(want.trim()) : null;
  if (!output || !w) return messageLinks(key, load, { want, ttl });
  // 215: a terminal – printed by the session, or written in a message in a form the parser takes for no link
  const ok = () => new Set([...(cache.get(key)?.set || []), w]);
  const c = cache.get(key);
  if (printed.get(key)?.has(w) || (c?.set.has(w) && Date.now() - c.at < ttl)) return ok();
  const text = await Promise.resolve().then(output).catch(() => null);
  if (!wasPrinted(text, want.trim())) {
    const set = await messageLinks(key, load, { want, ttl, keep: true });
    if (set.has(w) || !(cache.get(key)?.said || []).some((t) => wasPrinted(t, want.trim()))) return set;
  }
  // kept: the file stays open (Refresh, Download) after the line has left the kept output
  if (printed.size > 200) printed.clear();
  if (!printed.has(key)) printed.set(key, new Set());
  if (printed.get(key).size < 500) printed.get(key).add(w);
  return ok();
}
const printed = new Map(); // key → Set of paths found in the terminal's output

/**
 * The kept output of a terminal of this process (src/sessions/terminal.js has no other way to read it): a viewer for
 * one synchronous moment – no data reaches it, wake: false leaves a sleeping session asleep. null = no such terminal.
 */
export function terminalOutput(terms, id) {
  const me = Symbol('linked-files');
  try {
    return terms.attach(id, me, () => {}, { from: 0, wake: false })?.buffer ?? null;
  } finally {
    terms.detach(me, id);
  }
}

const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const IN_PATH = /[\p{L}\p{N}\p{M}_/\-]/u;
/**
 * True when a terminal's raw output holds this very path: as text – whole, not as a piece of a longer path – or as the
 * target of a file:// hyperlink (OSC 8). Escape sequences are dropped, a cursor move to the right reads as spaces.
 */
export function wasPrinted(output, want) {
  if (typeof output !== 'string' || !output || !want) return false;
  const norm = (s) => s.normalize('NFC');
  for (const m of output.matchAll(/\x1b\]8;[^;\x07\x1b]*;(file:[^\x07\x1b]+)/g)) if (view.fileUrlPath(m[1]) === want) return true;
  const text = norm(
    output
      .replace(OSC, '')
      .replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(Math.min(Number(n) || 1, 500)))
      .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|[()][0-9A-Za-z]|[=>78cDEHM])/g, '')
      .replace(/\\ /g, ' '),
  );
  const w = norm(want);
  for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + 1)) {
    const before = text[i - 1] || ' ';
    const after = text.slice(i + w.length, i + w.length + 2);
    if (!IN_PATH.test(before) && !/[.~]/.test(before) && (!IN_PATH.test(after[0] || ' ') || /^\/(?![^\s])/.test(after)) && !/^\.[\p{L}\p{N}]/u.test(after)) return true;
  }
  return false;
}

async function messageLinks(key, load, { want, ttl, keep = false }) {
  const c = cache.get(key);
  const w = typeof want === 'string' ? expandPath(want.trim()) : null;
  if (c && Date.now() - c.at < ttl && (!w || c.set.has(w) || Date.now() - c.at < LINK_FRESH)) return c.set;
  let r;
  try {
    r = await load();
  } catch {
    r = null;
  }
  const entries = Array.isArray(r) ? r : r?.ok !== false ? r?.entries : null;
  const said = assistantTexts(entries || []);
  const set = extractLinkedPaths(said);
  if (cache.size > 200) cache.clear();
  cache.set(key, { at: Date.now(), set, said: keep ? said : null });
  return set;
}
export const clearLinkCache = () => (cache.clear(), printed.clear());

const RASTER = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif']);
const HTML = new Set(['.html', '.htm', '.xhtml']);
/** Preview kind of a linked file: image | svg | pdf | html | markdown | text (binary is decided by the content). */
export function linkedKind(name) {
  const ext = path.extname(name).toLowerCase();
  if (RASTER.has(ext)) return 'image';
  if (ext === '.svg') return 'svg';
  if (HTML.has(ext)) return 'html';
  return kindOf(name);
}

/**
 * Resolves a linked path for reading: { ok, abs (as asked, expanded), real, inProject } or { ok: false, error }.
 * links: the session's linked paths (sessionLinks / extractLinkedPaths); dir: the session's project folder (optional).
 */
export function resolveLinked(links, reqPath, { dir = null } = {}) {
  const abs = expandPath(typeof reqPath === 'string' ? reqPath.trim() : '');
  if (!abs) return fail('invalid path');
  if (isSensitive(abs)) return fail('not allowed: a sensitive file');
  // a path inside the project: the Files panel's rules (realpath inside the project, nothing under .git)
  if (dir) {
    let root = null;
    try {
      root = fs.realpathSync.native(dir);
    } catch {}
    const rel = root && (abs === root || abs.startsWith(root + path.sep)) ? path.relative(root, abs) : dir && (abs === dir || abs.startsWith(dir.replace(/\/+$/, '') + path.sep)) ? path.relative(dir, abs) : null;
    if (rel) {
      const r = resolveIn(dir, rel);
      if (r.ok && !isSensitive(r.real)) return { ok: true, abs, real: r.real, inProject: true };
    }
  }
  if (!links || !links.has(abs)) return fail('not allowed: this file was not linked in this session');
  let lst;
  try {
    lst = fs.lstatSync(abs);
  } catch {
    return fail('no such file');
  }
  if (lst.isSymbolicLink()) return fail('not allowed: symlink');
  let real;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    return fail('no such file');
  }
  if (isSensitive(real)) return fail('not allowed: a sensitive file');
  return { ok: true, abs, real, inProject: false };
}

/**
 * Preview of a linked file (the shape of files.js readFile): { ok, path (as asked), name, size, mtime, kind, ext,
 * content?, truncated }. kind image | svg | pdf: no content (fetch it from GET /files/linked or the IPC data URL);
 * html | markdown | text: UTF-8 content (at most MAX_PREVIEW bytes); binary: none. opts.head: never any content.
 * opts.projects (261 e3): the added projects – a folder in one of them also says where: at: { dir, rel } | null (find.js).
 */
export function linkedInfo(links, reqPath, opts = {}) {
  const r = resolveLinked(links, reqPath, opts);
  if (!r.ok) return r;
  const o = openRegular({ real: r.real }, { keepFd: true });
  // 215: the check of a link – a folder is shown in Finder by the desktop app (never listed or served); 261 e3: one of an
  // added project opens in the Files panel, which has its own rules (`at`)
  if (!o.ok && opts.head && o.error === 'is a folder') {
    const at = opts.projects ? folderPlace(opts.projects, r.abs) : undefined;
    return { ok: true, path: r.abs, name: path.basename(r.abs), kind: 'folder', ...(at === undefined ? {} : { at }) };
  }
  if (!o.ok) return o;
  try {
    const name = path.basename(r.abs);
    const out = { ok: true, path: r.abs, name, size: o.st.size, mtime: o.st.mtimeMs, ext: path.extname(name).slice(1).toLowerCase(), kind: linkedKind(name), openable: opensSafely(r.real), truncated: false };
    if (o.st.size > MAX_DOWNLOAD) out.tooLarge = true;
    if (opts.head || out.kind === 'image' || out.kind === 'svg' || out.kind === 'pdf') return out; // head: no content (a link's check)
    let buf;
    try {
      buf = readHeadFd(o.fd, Math.min(o.st.size, MAX_PREVIEW));
    } catch (e) {
      return fail(`cannot read the file: ${e.code || e.message}`);
    }
    if (buf.subarray(0, 8192).includes(0)) return { ...out, kind: 'binary' };
    out.content = new TextDecoder('utf-8').decode(buf);
    out.truncated = o.st.size > buf.length;
    return out;
  } finally {
    try {
      fs.closeSync(o.fd);
    } catch {}
  }
}

/** 215: a linked file or folder for Finder (desktop app): { ok, real, folder }. Same rules, no size limit. */
export function linkedPlace(links, reqPath, opts = {}) {
  const r = resolveLinked(links, reqPath, opts);
  if (!r.ok) return r;
  const o = openRegular({ real: r.real });
  const folder = !o.ok && o.error === 'is a folder';
  return o.ok || folder ? { ok: true, real: r.real, folder } : o;
}

/** SVG served on its own: no scripts, no fetches, styles only inline (it is also only ever put into <img>). */
export const SVG_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'";

/**
 * A linked file for download / inline view: { ok, path (real), name, size, type, inline, csp? }.
 * Inline: raster images, PDF and SVG (image/svg+xml + SVG_CSP); everything else (HTML too) an attachment.
 */
export function linkedRaw(links, reqPath, { download = false, ...opts } = {}) {
  const r = resolveLinked(links, reqPath, opts);
  if (!r.ok) return r;
  const o = openRegular({ real: r.real });
  if (!o.ok) return o;
  if (o.st.size > MAX_DOWNLOAD) return fail(`file too large (over ${MAX_DOWNLOAD / 1024 / 1024} MB)`);
  const name = path.basename(r.abs);
  const ext = path.extname(name).toLowerCase();
  if (ext === '.svg') return { ok: true, path: r.real, name, size: o.st.size, type: 'image/svg+xml', inline: !download, csp: SVG_CSP };
  const type = INLINE_TYPES[ext];
  if (type) return { ok: true, path: r.real, name, size: o.st.size, type, inline: !download };
  return { ok: true, path: r.real, name, size: o.st.size, type: 'application/octet-stream', inline: false };
}

/** The session a request names: { kind: 'chat', dir, id } | { kind: 'ext', dir, agent, id } | { kind: 'pty', id }. */
export function sessionRef(src) {
  if (!src || typeof src !== 'object') return null;
  const str = (v) => (typeof v === 'string' && v && v.length < 512 ? v : null);
  if (src.kind === 'chat' && str(src.dir) && str(src.id)) return { kind: 'chat', dir: src.dir, id: src.id };
  if (src.kind === 'ext' && str(src.dir) && str(src.agent) && str(src.id)) return { kind: 'ext', dir: src.dir, agent: src.agent, id: src.id };
  if (src.kind === 'pty' && str(src.id)) return { kind: 'pty', id: src.id, dir: str(src.dir) };
  return null;
}
export const sessionKey = (s) => [s.kind, s.dir || '', s.agent || '', s.id].join('\u0001');
