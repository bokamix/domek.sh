// Files / Changes panel: a look into a project folder (the editor's save: write.js) – directory listing, file preview,
// git status and diff. Used by `domek serve` (JSON API + GET /files/raw) and the desktop app (IPC).
//
// Safety rules (the phone reaches this over the token):
//  - every `rel` is a relative path: no NUL, not absolute, no ".." segment; nothing under .git is read;
//  - for reading it is resolved with realpath and must stay inside the realpath of the project folder
//    (a symlink pointing outside is listed as a symlink, but never followed);
//  - only regular files are opened (a FIFO or a device would hang the server), and only a bounded number of bytes;
//  - git is read-only: no command that changes the repo, GIT_OPTIONAL_LOCKS=0 (status does not rewrite the index),
//    no external diff / textconv programs, literal pathspecs, a timeout and an output cap.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { PROJECT_DIR, PROJECT_DIRS } from '../core/brand.js';
import { outsideRootFor, projectAbsPath, canonicalRel } from '../core/migrate.js';

export const MAX_ENTRIES = 2000;
export const MAX_PREVIEW = 1024 * 1024; // text preview: the first 1 MB
export const MAX_DOWNLOAD = 50 * 1024 * 1024;
export const MAX_DIFF = 2 * 1024 * 1024;
export const MAX_STATUS = 4 * 1024 * 1024;
const SNIFF = 8192; // NUL in the first 8 KB → binary
const GIT_TIMEOUT = 10_000;

const IMAGE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif' };
const MARKDOWN = new Set(['.md', '.markdown', '.mdx']);
/** Shown inline by the browser only for these (raster images, PDF). SVG, HTML and everything else: attachment. */
export const INLINE_TYPES = { ...IMAGE, '.pdf': 'application/pdf' };

const fail = (error) => ({ ok: false, error });

/** Preview kind from the extension: image | pdf | markdown | text (binary is decided by the content). */
export function kindOf(name) {
  const ext = path.extname(name).toLowerCase();
  if (IMAGE[ext]) return 'image';
  if (ext === '.pdf') return 'pdf';
  if (MARKDOWN.has(ext)) return 'markdown';
  return 'text';
}

const inside = (real, root) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const isGitPath = (rel) => rel.split(/[\\/]/).some((s) => s.toLowerCase() === '.git');

/**
 * Lexical check of a project-relative path → normalized "a/b/c" ('' = the project folder) or null.
 * Refused: not a string, NUL, absolute (also "C:\" and "\\host"), any ".." segment.
 */
export function cleanRel(rel) {
  if (rel == null || rel === '' || rel === '.') return '';
  if (typeof rel !== 'string' || rel.length > 4096 || rel.includes('\0')) return null;
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith('\\')) return null;
  const parts = rel.split(/[\\/]+/).filter((s) => s && s !== '.');
  if (parts.some((s) => s === '..')) return null;
  return parts.join('/');
}

function realRoot(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return null;
  }
}

/**
 * Resolves `rel` inside the project for reading: realpath, must stay inside the project's realpath, not under .git.
 * → { ok, root, rel, abs, real } or { ok: false, error }.
 */
export function resolveIn(dir, rel) {
  const root = realRoot(dir);
  if (!root) return fail('no such project folder');
  // an old ".domek/…" name (history from before the rename) → the data folder in use
  const clean = cleanRel(rel) == null ? null : canonicalRel(root, cleanRel(rel));
  if (clean == null) return fail('invalid path');
  if (isGitPath(clean)) return fail('not allowed: .git');
  // ".domek/…" of a project whose data folder is in ~/.domek/projects/ (uploads, outbox, task files)
  // (".domek/outbox/…" of such a project: ~/.domek-outbox/<slug>-<hash>/, see projectOutboxPath)
  const data = clean && (clean === PROJECT_DIR || clean.startsWith(`${PROJECT_DIR}/`)) ? outsideRootFor(root, clean) : null;
  const abs = data ? projectAbsPath(root, clean) : clean ? path.join(root, clean) : root;
  let real;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    return fail('no such file');
  }
  if (data) {
    if (!inside(real, data)) return fail('not allowed: outside the project');
    return { ok: true, root, rel: clean, abs, real };
  }
  if (!inside(real, root)) return fail('not allowed: outside the project');
  if (isGitPath(path.relative(root, real))) return fail('not allowed: .git');
  return { ok: true, root, rel: clean, abs, real };
}

// ---------- listing ----------

/**
 * Entries of a folder inside the project: directories first, then files, by name. Hidden entries are shown,
 * .git is skipped. Symlinks are listed as such (target type only when it stays inside the project).
 * git: A/M/D/R/U/? per file (from `git status`), a directory gets "changed" when something under it changed.
 * manage: this copy can create, move and delete (ops.js, 261 e2) – an older one says nothing and the page hides it.
 * search: the same for the search by name (find.js, 261 e3).
 * → { ok, rel, entries: [{ name, path, type, size?, mtime, git?, heavy?, target?, outside? }], truncated, git, manage, search }
 */
export async function listDir(dir, rel = '') {
  const r = resolveIn(dir, rel);
  if (!r.ok) return r;
  let st;
  try {
    st = fs.statSync(r.real);
  } catch {
    return fail('no such folder');
  }
  if (!st.isDirectory()) return fail('not a folder');
  let dirents;
  try {
    dirents = fs.readdirSync(r.real, { withFileTypes: true });
  } catch (e) {
    return fail(`cannot read the folder: ${e.code || e.message}`);
  }
  dirents = dirents.filter((d) => d.name !== '.git');
  const truncated = dirents.length > MAX_ENTRIES;
  const status = await cachedStatus(dir).catch(() => ({ git: false }));
  const marks = status.git ? markMap(status.files) : null;
  // the listing is of r.real (symlinked folders inside the project): paths are reported under the asked rel
  const entries = [];
  for (const d of dirents) {
    const p = r.rel ? `${r.rel}/${d.name}` : d.name;
    const full = path.join(r.real, d.name);
    let ls;
    try {
      ls = fs.lstatSync(full);
    } catch {
      continue; // removed meanwhile
    }
    const e = { name: d.name, path: p, mtime: ls.mtimeMs };
    if (ls.isSymbolicLink()) {
      e.type = 'symlink';
      try {
        const real = fs.realpathSync.native(full);
        if (inside(real, r.root)) e.target = fs.statSync(real).isDirectory() ? 'dir' : 'file';
        else e.outside = true;
      } catch {
        e.broken = true;
      }
    } else if (ls.isDirectory()) {
      e.type = 'dir';
      if (d.name === 'node_modules') e.heavy = true; // shown, never walked
    } else if (ls.isFile()) {
      e.type = 'file';
      e.size = ls.size;
    } else e.type = 'other';
    if (marks) {
      const m = marks.file.get(p) ?? marks.under(p);
      if (m) e.git = m;
    }
    entries.push(e);
  }
  const rank = (e) => (e.type === 'dir' || e.target === 'dir' ? 0 : 1);
  entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
  return { ok: true, rel: r.rel, entries: entries.slice(0, MAX_ENTRIES), truncated, total: dirents.length, git: !!status.git, manage: true, search: true };
}

/** git status files → lookup: exact path → mark; under(dirPath) → the mark of a change below (or of an untracked parent). */
function markMap(files) {
  const file = new Map();
  const untrackedDirs = [];
  for (const f of files) {
    if (f.dir) {
      const p = f.path.replace(/\/$/, '');
      file.set(p, '?');
      untrackedDirs.push(p);
    } else file.set(f.path, f.mark);
  }
  const all = [...file.keys()];
  return {
    file,
    under(p) {
      if (untrackedDirs.some((d) => p.startsWith(d + '/'))) return '?';
      return all.some((k) => k.startsWith(p + '/')) ? 'changed' : null;
    },
  };
}

// ---------- reading ----------

export function openRegular(r, { keepFd = false } = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(r.real, flags);
  } catch (e) {
    if (e.code === 'EISDIR') return fail('is a folder');
    if (e.code === 'ELOOP') return fail('not allowed: symlink');
    if (e.code === 'ENOENT') return fail('no such file');
    return fail(`cannot read the file: ${e.code || e.message}`);
  }
  let st;
  try {
    st = fs.fstatSync(fd);
  } catch {
    try {
      fs.closeSync(fd);
    } catch {}
    return fail('no such file');
  }
  if (st.isDirectory()) {
    fs.closeSync(fd);
    return fail('is a folder');
  }
  if (!st.isFile()) {
    fs.closeSync(fd);
    return fail('not a regular file');
  }
  if (!keepFd) {
    fs.closeSync(fd);
    return { ok: true, st };
  }
  return { ok: true, st, fd };
}

export function readHeadFd(fd, n) {
  const buf = Buffer.alloc(n);
  let got = 0;
  while (got < n) {
    const k = fs.readSync(fd, buf, got, n - got, got);
    if (!k) break;
    got += k;
  }
  return buf.subarray(0, got);
}

/**
 * Preview of a file: { ok, path, name, size, mtime, kind, ext, content?, truncated }.
 * kind: text | markdown (content = UTF-8, at most MAX_PREVIEW bytes) · image | pdf (no content – fetch it from
 * GET /files/raw or ccs:fileData) · binary (NUL in the first 8 KB, no content).
 * Text also gets { editable, version?, max?, eol?, noEdit? } (231; the writing: write.js). opts.unless = a version the caller
 * has → { …, same: true } without the content while the file is still that version.
 */
export function readFile(dir, rel, opts = null) {
  const r = resolveIn(dir, rel);
  if (!r.ok) return r;
  if (!r.rel) return fail('is a folder');
  const o = openRegular(r, { keepFd: true });
  if (!o.ok) return o;
  try {
    const name = path.basename(r.rel);
    const out = { ok: true, path: r.rel, name, size: o.st.size, mtime: o.st.mtimeMs, ext: path.extname(name).slice(1).toLowerCase(), kind: kindOf(name), openable: opensSafely(r.real), truncated: false, manage: true };
    if (out.kind === 'image' || out.kind === 'pdf') return out;
    let buf;
    try {
      buf = readHeadFd(o.fd, Math.min(o.st.size, MAX_PREVIEW));
    } catch (e) {
      return fail(`cannot read the file: ${e.code || e.message}`);
    }
    if (buf.subarray(0, SNIFF).includes(0)) return { ...out, kind: 'binary' };
    out.truncated = o.st.size > buf.length;
    Object.assign(out, editMeta(buf, out.truncated, r));
    if (typeof opts?.unless === 'string' && out.version === opts.unless) return { ...out, same: true };
    out.content = new TextDecoder('utf-8').decode(buf);
    return out;
  } finally {
    try {
      fs.closeSync(o.fd);
    } catch {}
  }
}

// ---------- editing (231, the writing itself: write.js) ----------

/** Files larger than this are only previewed. */
export const MAX_EDIT = 512 * 1024;
/** A file's version for the editor: a hash of its bytes (a save is refused when the disk has another one). */
export const versionOf = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 24);
/** Not edited from the app: its own data folder (.domek/…: uploads, history, outbox). */
export function isDataPath(root, real) {
  const first = path.relative(root, real).split(path.sep)[0];
  return PROJECT_DIRS.includes(first);
}

function editMeta(buf, truncated, r) {
  const no = (noEdit) => ({ editable: false, noEdit });
  if (truncated || buf.length > MAX_EDIT) return no(`Too large to edit here (over ${MAX_EDIT / 1024} KB) – only a preview.`);
  if (!inside(r.real, r.root) || isDataPath(r.root, r.real)) return no('The app’s own data folder – only a preview.');
  if (buf.includes(0)) return no('Binary content – only a preview.');
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return no('Not UTF-8 text – editing here could damage it, so only a preview.');
  }
  return { editable: true, version: versionOf(buf), max: MAX_EDIT, eol: buf.includes('\r\n') ? 'crlf' : 'lf' };
}

/**
 * A file for download / inline view: { ok, path (real), name, size, type, inline }.
 * Inline only for raster images and PDF; SVG, HTML and the rest are attachments with a non-renderable type.
 */
export function rawFile(dir, rel, { download = false } = {}) {
  const r = resolveIn(dir, rel);
  if (!r.ok) return r;
  if (!r.rel) return fail('is a folder');
  const o = openRegular(r);
  if (!o.ok) return o;
  if (o.st.size > MAX_DOWNLOAD) return fail(`file too large (over ${MAX_DOWNLOAD / 1024 / 1024} MB)`);
  const name = path.basename(r.rel);
  const type = INLINE_TYPES[path.extname(name).toLowerCase()];
  if (type) return { ok: true, path: r.real, name, size: o.st.size, type, inline: !download };
  return { ok: true, path: r.real, name, size: o.st.size, type: 'application/octet-stream', inline: false };
}

/**
 * 215: file types "Open in default app" may hand to the system: documents, data, pictures, sound and video – nothing a
 * default app runs (no scripts, programs, installers, shortcuts, macro documents; not HTML / SVG either: a browser runs
 * their scripts). Everything else is only shown in Finder.
 */
const OPENABLE = new Set('pdf png jpg jpeg gif webp bmp ico avif heic tif tiff txt md markdown log csv tsv json yaml yml toml docx xlsx pptx odt ods odp rtf epub mp3 m4a wav flac ogg mp4 mov m4v webm mkv'.split(' '));
/** p: the real path (a "report.pdf" that is a symlink to a script has the script's name here). */
export const opensSafely = (p) => OPENABLE.has(path.extname(String(p)).slice(1).toLowerCase());

/** Content-Disposition value with an ASCII fallback and the UTF-8 name (RFC 6266 / 5987). */
export function disposition(name, inline) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// ---------- git ----------

const GIT_ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_PAGER: 'cat', GIT_EXTERNAL_DIFF: '' };

/** Runs git (argv, no shell) → { code, out (Buffer, at most `limit`), truncated, err }. Never rejects. */
function git(args, { cwd, limit = MAX_STATUS, okCodes = [0] } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '--literal-pathspecs', '--no-pager', ...args], {
        cwd,
        env: { ...process.env, ...GIT_ENV },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      return resolve({ code: -1, out: Buffer.alloc(0), truncated: false, err: e.message });
    }
    const chunks = [];
    let size = 0;
    let truncated = false;
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), GIT_TIMEOUT);
    child.stdout.on('data', (c) => {
      if (truncated) return;
      if (size + c.length > limit) {
        chunks.push(c.subarray(0, limit - size));
        size = limit;
        truncated = true;
        child.kill('SIGKILL');
        return;
      }
      chunks.push(c);
      size += c.length;
    });
    child.stderr.on('data', (c) => {
      if (err.length < 4000) err += c;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: Buffer.concat(chunks), truncated, err: e.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks);
      if (truncated) return resolve({ code: 0, out, truncated, err });
      if (signal) return resolve({ code: -1, out, truncated, err: `git ${signal === 'SIGKILL' ? 'timed out' : signal}` });
      resolve({ code: okCodes.includes(code) ? 0 : code, out, truncated, err: err.trim() });
    });
  });
}

/** The project's place in its repo: '' at the top, 'sub/dir/' below it; null = not a git repo (or no git). */
async function repoPrefix(root) {
  const r = await git(['rev-parse', '--show-prefix'], { cwd: root, limit: 64 * 1024 });
  if (r.code !== 0) return null;
  return r.out.toString('utf8').replace(/\n$/, '');
}

const MARKS = { A: 'A', D: 'D', R: 'R', C: 'A', M: 'M', T: 'M' };
function markOf(x, y) {
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'A') return 'A';
  if (x === 'R' || x === 'C') return MARKS[x];
  return MARKS[y] || MARKS[x] || 'M';
}

/**
 * Parses `git status --porcelain=v2 --branch -z` (paths relative to the repo top; `prefix` is stripped,
 * entries outside the project dropped).
 */
export function parseStatusV2(text, prefix = '') {
  const res = { branch: null, detached: false, oid: null, upstream: null, ahead: 0, behind: 0, files: [] };
  const recs = text.split('\0');
  const strip = (p) => (prefix ? (p.startsWith(prefix) ? p.slice(prefix.length) : null) : p);
  for (let i = 0; i < recs.length; i++) {
    const line = recs[i];
    if (!line) continue;
    if (line.startsWith('# ')) {
      const [, key, ...rest] = line.split(' ');
      const v = rest.join(' ');
      if (key === 'branch.oid') res.oid = v === '(initial)' ? null : v;
      else if (key === 'branch.head') {
        if (v === '(detached)') res.detached = true;
        else res.branch = v;
      } else if (key === 'branch.upstream') res.upstream = v;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(v);
        if (m) [res.ahead, res.behind] = [+m[1], +m[2]];
      }
      continue;
    }
    const kind = line[0];
    let p;
    let xy = '..';
    let orig;
    if (kind === '1') {
      const f = line.split(' ');
      xy = f[1];
      p = f.slice(8).join(' ');
    } else if (kind === '2') {
      const f = line.split(' ');
      xy = f[1];
      p = f.slice(9).join(' ');
      orig = recs[++i]; // -z: the original path is the next NUL-separated record
    } else if (kind === 'u') {
      const f = line.split(' ');
      xy = f[1];
      p = f.slice(10).join(' ');
    } else if (kind === '?') p = line.slice(2);
    else continue; // "!" ignored
    const rel = strip(p);
    if (rel == null || rel === '') continue;
    const x = xy[0];
    const y = xy[1];
    const e = { path: rel };
    if (kind === '?') {
      Object.assign(e, { x: '?', y: '?', mark: '?', untracked: true, staged: false, unstaged: false });
      if (rel.endsWith('/')) e.dir = true;
    } else if (kind === 'u') Object.assign(e, { x, y, mark: 'U', conflict: true, staged: false, unstaged: true });
    else Object.assign(e, { x, y, mark: markOf(x, y), staged: x !== '.', unstaged: y !== '.' });
    if (orig != null) {
      const o = strip(orig);
      e.orig = o ?? `../${orig}`; // renamed in from outside the project folder
    }
    res.files.push(e);
  }
  return res;
}

/**
 * Git state of the project (read-only): { git: true, branch, detached, upstream, ahead, behind, files, truncated }
 * or { git: false } (not a repo / no git). Files: { path, x, y, mark, staged, unstaged, untracked?, conflict?, dir?, orig? }.
 */
export async function gitStatus(dir) {
  const root = realRoot(dir);
  if (!root) return { git: false, error: 'no such project folder' };
  const prefix = await repoPrefix(root);
  if (prefix == null) return { git: false };
  const r = await git(['status', '--porcelain=v2', '--branch', '-z', '--', '.'], { cwd: root });
  if (r.code !== 0) return { git: true, error: r.err || 'git status failed', files: [] };
  const s = parseStatusV2(r.out.toString('utf8'), prefix);
  if (r.truncated) s.files.pop(); // the last record may be cut
  return { git: true, ...s, truncated: r.truncated };
}

/**
 * git status for the tree's marks (listDir): expanding folders one by one asks for the same status many times in a
 * row – one `git status` per project folder per STATUS_TTL ms (the in-flight promise is shared, so parallel expands
 * wait for one run). Errors and "no project folder" are not kept. gitStatus() itself (Changes) is always fresh.
 */
export const STATUS_TTL = 2000;
const statusCache = new Map(); // real root -> { at, p }
export function cachedStatus(dir, ttl = STATUS_TTL) {
  const root = realRoot(dir);
  if (!root) return gitStatus(dir);
  const now = Date.now();
  for (const [k, v] of statusCache) if (now - v.at > ttl) statusCache.delete(k);
  const hit = statusCache.get(root);
  if (hit && now - hit.at <= ttl) return hit.p;
  const p = gitStatus(root).then((s) => {
    if (s.error) statusCache.delete(root);
    return s;
  });
  p.catch(() => statusCache.delete(root));
  statusCache.set(root, { at: now, p });
  return p;
}
export function clearStatusCache() {
  statusCache.clear();
}

/**
 * Diff of one file (read-only): { ok, path, diff, truncated, untracked?, binary? }.
 * staged: index vs HEAD (`--cached`), otherwise worktree vs index. An untracked file is shown as a whole new file.
 * context: lines around each change (git -U, 0–200, default 3) – the panel asks for more and folds them (021 e2b).
 */
export async function gitDiff(dir, rel, { staged = false, context } = {}) {
  const root = realRoot(dir);
  if (!root) return fail('no such project folder');
  const clean = cleanRel(rel);
  if (clean == null || !clean) return fail('invalid path');
  if (isGitPath(clean)) return fail('not allowed: .git');
  const prefix = await repoPrefix(root);
  if (prefix == null) return { ok: false, git: false, error: 'not a git repository' };
  const ctx = Number.isInteger(context) ? Math.max(0, Math.min(200, context)) : 3;
  const base = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', `-U${ctx}`];
  let r = await git([...base, ...(staged ? ['--cached'] : []), '--', clean], { cwd: root, limit: MAX_DIFF });
  if (r.code !== 0) return fail(r.err || 'git diff failed');
  let untracked = false;
  if (!r.out.length && !staged) {
    // nothing tracked changed: an untracked file? (only a regular file inside the project – realpath checked)
    const st = await git(['status', '--porcelain=v2', '-z', '--untracked-files=all', '--', clean], { cwd: root, limit: 64 * 1024 });
    if (st.out.toString('utf8').startsWith('? ')) {
      const res = resolveIn(dir, clean);
      if (!res.ok) return res;
      const o = openRegular(res);
      if (!o.ok) return o;
      untracked = true;
      // --no-index exits 1 when the files differ
      r = await git([...base, '--no-index', '--', '/dev/null', clean], { cwd: root, limit: MAX_DIFF, okCodes: [0, 1] });
      if (r.code !== 0) return fail(r.err || 'git diff failed');
    }
  }
  const diff = r.out.toString('utf8');
  const out = { ok: true, path: clean, staged: !!staged, diff, truncated: r.truncated };
  if (untracked) out.untracked = true;
  if (/^Binary files .* differ$/m.test(diff)) out.binary = true;
  return out;
}

const SKIP_WALK = new Set(['.git', 'node_modules', ...PROJECT_DIRS, '.next', '.nuxt', 'dist', 'build', 'target', '__pycache__', '.venv', 'venv']);

/** Flat list of project file paths for Quick Open (⌘P) and @file autocomplete (capped for speed). */
export function listAllFiles(dir, { max = 1200, maxDepth = 8 } = {}) {
  const root = realRoot(dir);
  if (!root) return fail('no such project folder');
  const files = [];
  let truncated = false;
  function walk(abs, rel, depth) {
    if (files.length >= max || depth > maxDepth) {
      if (files.length >= max) truncated = true;
      return;
    }
    let ents;
    try {
      ents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    for (const d of ents) {
      if (files.length >= max) {
        truncated = true;
        return;
      }
      if (SKIP_WALK.has(d.name)) continue;
      const nextRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(path.join(abs, d.name), nextRel, depth + 1);
      else if (d.isFile()) files.push(nextRel);
    }
  }
  walk(root, '', 0);
  return { ok: true, files, truncated };
}

/** Stage one file (or all when rel === '.'). */
export async function gitStage(dir, rel) {
  const root = realRoot(dir);
  if (!root) return fail('no such project folder');
  const clean = rel === '.' ? '.' : cleanRel(rel);
  if (clean == null || !clean) return fail('invalid path');
  if (clean !== '.' && isGitPath(clean)) return fail('not allowed: .git');
  const r = await git(['add', '--', clean], { cwd: root });
  if (r.code !== 0) return fail(r.err || 'git add failed');
  clearStatusCache();
  return { ok: true };
}

/** Unstage one file (or all when rel === '.'). */
export async function gitUnstage(dir, rel) {
  const root = realRoot(dir);
  if (!root) return fail('no such project folder');
  const clean = rel === '.' ? '.' : cleanRel(rel);
  if (clean == null || !clean) return fail('invalid path');
  if (clean !== '.' && isGitPath(clean)) return fail('not allowed: .git');
  const r = await git(['restore', '--staged', '--', clean], { cwd: root });
  if (r.code !== 0) {
    // fallback for repos with no commits yet
    const r2 = await git(['rm', '--cached', '--', clean], { cwd: root });
    if (r2.code !== 0) return fail(r.err || r2.err || 'git unstage failed');
  }
  clearStatusCache();
  return { ok: true };
}

/** Discard unstaged working-tree changes for one tracked file (never deletes untracked files). */
export async function gitRevert(dir, rel) {
  const root = realRoot(dir);
  if (!root) return fail('no such project folder');
  const clean = cleanRel(rel);
  if (clean == null || !clean) return fail('invalid path');
  if (isGitPath(clean)) return fail('not allowed: .git');
  const r = await git(['checkout', '--', clean], { cwd: root });
  if (r.code !== 0) return fail(r.err || 'git checkout failed');
  clearStatusCache();
  return { ok: true };
}
