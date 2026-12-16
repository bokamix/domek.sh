// Files in chat sessions: attachments the user uploads, and the files a turn gives back.
//
// (<data>: the project's data folder – ~/.domek/projects/<slug>-<hash>/ or <project>/.domek/, src/migrate.js;
//  <outbox>: projectOutboxPath – ~/.domek-outbox/<slug>-<hash>/ or <data>/outbox/; both named ".domek/…" in the API)
// In:  <data>/uploads/<chatId>/<clean name>   – saveUpload (domek serve: POST /files/upload, raw body;
//      desktop: native file dialog or dropped bytes). chatSend adds "Attached files:" with the project-relative paths
//      to the message (the agent reads them with its own Read / read_file).
// Out: <outbox>/<chatId>/<turn>/          – $DOMEK_OUTBOX of that turn (the path is also in the
//      message), plus the files the turn wrote with Write/Edit/MultiEdit/NotebookEdit (Claude) or write_file/patch
//      (Hermes) – turnFiles(). Shown under the answer; downloaded / previewed through GET /files/raw.
//
// Safety: names are cleaned (no path separators, "..", control characters; bounded length), files are created with
// O_EXCL (never over an existing one), everything is resolved with realpath and must stay inside the project;
// the chat must exist. saveInto is the single upload implementation: the Inbox answer upload of 028 (io-api.js
// uploadAnswer, POST /upload/answer), files pinned to a task (src/taskfiles.js) and webhook attachments use it too.
import fs from 'node:fs';
import path from 'node:path';
import { INLINE_TYPES } from './files.js';
import { projectDataPath, projectOutboxPath, projectRelPath, projectAbsPath, insideProjectOrData, dataInProject, canonicalRel } from '../core/migrate.js';
import { PROJECT_DIR } from '../core/brand.js';
import { privateDir } from '../core/registry.js';
import { readJson, runFile, validRunId } from '../core/store-io.js';

export const UPLOAD_MAX = 25 * 1024 * 1024; // per file
export const UPLOAD_MAX_FILES = 10; // per message
export const TURN_FILES_MAX = 50;
const NAME_MAX = 120; // bytes

const TEXT = new Set(['.txt', '.log', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.xml', '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh', '.zsh', '.bash', '.sql', '.ini', '.env', '.conf', '.ipynb']);
const MARKDOWN = new Set(['.md', '.markdown', '.mdx']);
const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.ico': 'image/x-icon', '.avif': 'image/avif', '.heic': 'image/heic', '.heif': 'image/heif', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.zip': 'application/zip', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
};

/**
 * Tile kind from the extension: image | pdf | markdown | text | file. "image" = shown inline by GET /files/raw
 * (raster types of files.js INLINE_TYPES) – SVG, HEIC and the rest are plain files (downloads, no thumbnail).
 */
export function fileKind(name) {
  const ext = path.extname(String(name)).toLowerCase();
  if (INLINE_TYPES[ext] && ext !== '.pdf') return 'image';
  if (ext === '.pdf') return 'pdf';
  if (MARKDOWN.has(ext)) return 'markdown';
  if (TEXT.has(ext)) return 'text';
  return 'file';
}
export const mimeOf = (name) => MIME[path.extname(String(name)).toLowerCase()] || 'application/octet-stream';

/** Cut a string to at most n UTF-8 bytes without splitting a character. */
function cutBytes(s, n) {
  let out = '';
  let size = 0;
  for (const ch of s) {
    size += Buffer.byteLength(ch);
    if (size > n) break;
    out += ch;
  }
  return out;
}

/**
 * A safe file name from what the user sent: the last path segment only, no control characters, no leading dots
 * (no hidden files, no ".."), no characters that are special in paths, at most NAME_MAX bytes (extension kept).
 */
export function cleanName(name) {
  let s = typeof name === 'string' ? name : '';
  s = s.normalize('NFC').split(/[\\/]/).pop() || '';
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\x00-\x1f\x7f]/g, '').replace(/[<>:"|?*]/g, '_').trim();
  s = s.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!s) return 'file';
  if (Buffer.byteLength(s) > NAME_MAX) {
    let ext = path.extname(s);
    if (Buffer.byteLength(ext) > 20) ext = '';
    s = cutBytes(s.slice(0, s.length - ext.length), NAME_MAX - Buffer.byteLength(ext)).trim() + ext;
  }
  return s || 'file';
}

function realRoot(dir) {
  try {
    return typeof dir === 'string' && path.isAbsolute(dir) ? fs.realpathSync.native(dir) : null;
  } catch {
    return null;
  }
}
const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const relOf = (root, real) => path.relative(root, real).split(path.sep).join('/');

/** Is this a chat session of the project? (uploads go only to an existing chat) */
export function chatExists(dir, chatId) {
  if (!validRunId(chatId)) return false;
  const run = readJson(runFile(dir, chatId, 'json'));
  return !!(run && run.kind === 'session' && run.mode === 'chat');
}

export const uploadsDir = (dir, chatId) => path.join(projectDataPath(dir), 'uploads', chatId);
export const chatOutboxDir = (dir, chatId, turn) => path.join(projectOutboxPath(dir), chatId, String(turn));

/** Creates `folder` (inside the project's data) and checks that its realpath stays inside the project. */
function targetFolder(dir, folder) {
  const root = realRoot(dir);
  if (!root) return { ok: false, error: 'no such project folder' };
  const d = privateDir(folder);
  const real = fs.realpathSync.native(d);
  // or inside the project's data folder in ~/.domek/projects/
  if (!insideProjectOrData(dir, real) || real === root) return { ok: false, error: 'not allowed: the upload folder is outside the project' };
  return { ok: true, root, dir: real };
}

/**
 * Opens a new file (O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW) named after `name`; a taken name gets " (2)", " (3)"… →
 * { fd, file, name }. With `root` (124: the realpath of the target folder – the project's data may live in
 * ~/.domek/projects/) the opened file must still resolve inside it (a folder swapped for a symlink meanwhile).
 */
export function reserve(folder, name, root = null) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length) || 'file';
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0);
  for (let i = 1; i < 1000; i++) {
    const n = i === 1 ? name : `${stem} (${i})${ext}`;
    const file = path.join(folder, n);
    try {
      const fd = fs.openSync(file, flags, 0o600);
      if (root) {
        let real = null;
        try {
          real = fs.realpathSync.native(file);
        } catch {}
        if (!real || !inside(real, root)) {
          try {
            fs.closeSync(fd);
          } catch {}
          try {
            fs.unlinkSync(file);
          } catch {}
          throw new Error('not allowed: upload path escaped the upload folder');
        }
      }
      return { fd, file, name: n };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  throw new Error('too many files with this name');
}

const describe = (dir, file, size) => {
  const name = path.basename(file);
  return { name, path: projectRelPath(dir, fs.realpathSync.native(file)), size, kind: fileKind(name), type: mimeOf(name) };
};

/**
 * Saves one attachment of a chat. Source: { data: Buffer|Uint8Array } | { fromPath } (a local file – desktop dialog
 * only) | { stream } (an http request; size counted while reading). → { ok, file: { name, path, size, kind, type } }
 * | { ok: false, error, tooLarge? }. Nothing is left behind on a failure.
 */
export async function saveUpload(dir, chatId, name, src = {}, opts = {}) {
  if (!realRoot(dir)) return { ok: false, error: 'no such project folder' };
  if (!chatExists(dir, chatId)) return { ok: false, error: 'no such chat' };
  const r = await saveInto(dir, uploadsDir(dir, chatId), name, src, opts);
  if (r.ok) delete r.file.abs;
  return r;
}

/** Image types an agent can take as a picture (Claude Code: PNG, JPEG, GIF, WebP) – by extension. */
export const TERM_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/** The image type of a file's first bytes (magic numbers) → 'png' | 'jpeg' | 'gif' | 'webp' | null. */
export function sniffImage(buf) {
  if (!buf || buf.length < 4) return null;
  const at = (i, s) => buf.length >= i + s.length && buf.toString('latin1', i, i + s.length) === s;
  if (at(0, '\x89PNG')) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'gif';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'webp';
  return null;
}

/** A terminal session id of src/terminal.js (t + 16 hex) – also the name of its uploads folder. */
export const validTermId = (id) => typeof id === 'string' && /^t[0-9a-f]{16}$/.test(id);

/**
 * Any file for a live terminal session (036, 134): picked / dropped / pasted in the session, saved to
 * <data>/uploads/<termId>/ (saveInto: clean name, O_EXCL, 25 MB, inside the project/data); whitespace in the name
 * becomes "_" (a path typed into a terminal). All file types are accepted (PDF, text, code, archives, images,
 * empty files too – matching chat attachments). The caller checks that the session is live and belongs to `dir`.
 * → { ok, file: { name, path, size, kind, type, abs } } | { ok: false, error, tooLarge? }
 */
export async function saveTermFile(dir, termId, name, src = {}, opts = {}) {
  if (!realRoot(dir)) return { ok: false, error: 'no such project folder' };
  if (!validTermId(termId)) return { ok: false, error: 'no such terminal' };
  const n = cleanName(name).replace(/\s+/g, '_');
  return saveInto(dir, uploadsDir(dir, termId), n, src, { allowEmpty: true, ...opts });
}

/**
 * An image for a live terminal session (036): kept for callers that specifically want image-only validation
 * (PNG / JPEG / GIF / WebP by extension and magic bytes). Terminal uploads now use saveTermFile (134).
 */
export async function saveTermImage(dir, termId, name, src = {}, opts = {}) {
  if (!realRoot(dir)) return { ok: false, error: 'no such project folder' };
  if (!validTermId(termId)) return { ok: false, error: 'no such terminal' };
  const n = cleanName(name).replace(/\s+/g, '_');
  if (!TERM_IMAGE_EXT.has(path.extname(n).toLowerCase())) return { ok: false, error: 'only images (PNG, JPEG, GIF, WebP) can go to the terminal', notImage: true };
  const r = await saveInto(dir, uploadsDir(dir, termId), n, src, { ...opts, allowEmpty: false });
  if (!r.ok) return r;
  let head = Buffer.alloc(0);
  try {
    const fd = fs.openSync(r.file.abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    head = Buffer.alloc(16);
    head = head.subarray(0, fs.readSync(fd, head, 0, 16, 0));
    fs.closeSync(fd);
  } catch {}
  if (!sniffImage(head)) {
    try {
      fs.unlinkSync(r.file.abs);
    } catch {}
    return { ok: false, error: 'not an image (PNG, JPEG, GIF or WebP)', notImage: true };
  }
  return r;
}

/**
 * The one upload implementation (chat attachments, Inbox answers, files pinned to a task, webhook attachments):
 * `folder` (absolute, created 0700, realpath must stay inside project `dir`) gets a new file named cleanName(name),
 * O_EXCL with a " (2)" suffix on collisions, at most `max` bytes (streamed sources are counted while read).
 * Source as saveUpload. → { ok, file: { name, path, size, kind, type, abs } } | { ok: false, error, tooLarge?, empty? }
 */
export async function saveInto(dir, folder, name, src = {}, { max = UPLOAD_MAX, allowEmpty = true } = {}) {
  const t = targetFolder(dir, folder);
  if (!t.ok) return t;
  const tooLarge = { ok: false, error: `file too large (max ${max / 1024 / 1024} MB)`, tooLarge: true };
  if (src.fromPath) {
    let st;
    try {
      st = fs.statSync(src.fromPath);
    } catch {
      return { ok: false, error: 'no such file' };
    }
    if (!st.isFile()) return { ok: false, error: 'not a file' };
    if (st.size > max) return tooLarge;
  }
  if (src.data && src.data.length > max) return tooLarge;
  const r = reserve(t.dir, cleanName(name || (src.fromPath ? path.basename(src.fromPath) : '')), t.dir);
  let size = 0;
  try {
    if (src.data) {
      fs.writeSync(r.fd, Buffer.isBuffer(src.data) ? src.data : Buffer.from(src.data));
      size = src.data.length;
    } else if (src.fromPath) {
      fs.closeSync(r.fd);
      r.fd = null;
      fs.copyFileSync(src.fromPath, r.file);
      size = fs.statSync(r.file).size;
    } else if (src.stream) {
      for await (const chunk of src.stream) {
        size += chunk.length;
        if (size > max) throw Object.assign(new Error('too large'), { tooLarge: true });
        fs.writeSync(r.fd, chunk);
      }
    } else throw new Error('nothing to save');
    if (r.fd != null) fs.closeSync(r.fd);
    r.fd = null;
    if (size > max) throw Object.assign(new Error('too large'), { tooLarge: true });
    if (!size && !allowEmpty) throw Object.assign(new Error('empty file'), { empty: true });
    return { ok: true, file: { ...describe(dir, r.file, size), abs: r.file } };
  } catch (e) {
    try {
      if (r.fd != null) fs.closeSync(r.fd);
    } catch {}
    try {
      fs.unlinkSync(r.file);
    } catch {}
    if (e.empty) return { ok: false, error: 'empty file', empty: true };
    return e.tooLarge ? tooLarge : { ok: false, error: `cannot save the file: ${e.code || e.message}` };
  }
}

/** saveInto for bytes already in memory, synchronously (src/runner.js startRun: webhook attachments). Same result. */
export function saveDataSync(dir, folder, name, data, { max = UPLOAD_MAX } = {}) {
  const t = targetFolder(dir, folder);
  if (!t.ok) return t;
  if (data.length > max) return { ok: false, error: `file too large (max ${max / 1024 / 1024} MB)`, tooLarge: true };
  const r = reserve(t.dir, cleanName(name), t.dir);
  try {
    fs.writeSync(r.fd, Buffer.isBuffer(data) ? data : Buffer.from(data));
    fs.closeSync(r.fd);
  } catch (e) {
    try {
      fs.closeSync(r.fd);
    } catch {}
    try {
      fs.unlinkSync(r.file);
    } catch {}
    return { ok: false, error: `cannot save the file: ${e.code || e.message}` };
  }
  return { ok: true, file: { ...describe(dir, r.file, data.length), abs: r.file } };
}

/**
 * Synchronous copy of a local file into `folder` with the same naming rules (cleanName, O_EXCL, " (2)" suffix) –
 * for callers that cannot await (io.saveAnswer). The folder must exist. → absolute path of the copy.
 */
export function copyInto(folder, src, name = path.basename(src)) {
  const r = reserve(folder, cleanName(name));
  fs.closeSync(r.fd);
  try {
    fs.copyFileSync(src, r.file);
  } catch (e) {
    try {
      fs.unlinkSync(r.file);
    } catch {}
    throw e;
  }
  return r.file;
}

/**
 * Attachments named by the page → checked server-side: project-relative paths (or { path }) of files in this chat's
 * uploads folder (realpath), regular files, at most UPLOAD_MAX_FILES. → { ok, files } | { ok: false, error }.
 */
export function checkAttachments(dir, chatId, list) {
  if (list == null) return { ok: true, files: [] };
  if (!Array.isArray(list)) return { ok: false, error: 'attachments: expected a list' };
  if (list.length > UPLOAD_MAX_FILES) return { ok: false, error: `at most ${UPLOAD_MAX_FILES} files per message` };
  const root = realRoot(dir);
  if (!root) return { ok: false, error: 'no such project folder' };
  let up;
  try {
    up = fs.realpathSync.native(uploadsDir(dir, chatId));
  } catch {
    return list.length ? { ok: false, error: 'no such attachment' } : { ok: true, files: [] };
  }
  const files = [];
  for (const x of list) {
    const rel = typeof x === 'string' ? x : x?.path;
    if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel)) return { ok: false, error: 'invalid attachment path' };
    let real;
    try {
      real = fs.realpathSync.native(projectAbsPath(root, rel.split(/[\\/]+/).join('/')));
    } catch {
      return { ok: false, error: `no such attachment: ${path.basename(rel)}` };
    }
    if (!inside(real, up) || real === up) return { ok: false, error: 'attachments must be files uploaded to this chat' };
    const st = fs.statSync(real);
    if (!st.isFile()) return { ok: false, error: 'not a file' };
    if (!files.some((f) => f.path === projectRelPath(dir, real))) files.push(describe(dir, real, st.size));
  }
  return { ok: true, files };
}

/**
 * The text added to the message for the agent. With dir (112): a file in a data folder outside the project is given
 * by its absolute path – the agent must find it on disk, not under "<project>/.domek/".
 */
export const attachmentsText = (files, dir = null) =>
  files.length ? `Attached files (paths relative to the project folder):\n${files.map((f) => `- ${dir && canonicalRel(dir, f.path).startsWith(`${PROJECT_DIR}/`) && !dataInProject(dir) ? projectAbsPath(dir, f.path) : f.path}`).join('\n')}` : '';
/** One line per turn: where files for the user go (the path changes every turn – so it is in the message, not the system prompt). */
export const outboxText = (outbox) => `[domek.sh] Files you create for the user (reports, images, exports): save them in ${outbox} – they are shown under your answer.`;

const EDIT_TOOLS = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path', write_file: 'path', patch: 'path' };

/**
 * Files of one turn: everything in its outbox (source "outbox") + files written by Write/Edit/MultiEdit/NotebookEdit
 * (Claude) or write_file/patch (Hermes) whose call did not fail (source "edited"). Only regular files whose realpath
 * is inside the project; .git and the project's .domek/ data are left out (except the outbox and uploads).
 * events: readStream events of the turn (Hermes already in Claude's shape). → [{ path, name, size, kind, source }]
 */
export function turnFiles(dir, { events = [], outbox = null, cwd = null } = {}) {
  const root = realRoot(dir);
  if (!root) return [];
  const out = [];
  const seen = new Set();
  let data = null;
  try {
    data = fs.realpathSync.native(projectDataPath(dir));
  } catch {}
  let ob = null;
  try {
    ob = fs.realpathSync.native(projectOutboxPath(dir));
  } catch {}
  const allowed = (real) => {
    if (ob && !inside(ob, root) && inside(real, ob)) return true; // the outside outbox (~/.domek-outbox/…)
    if (data && !inside(data, root) && inside(real, data)) {
      // the data folder in ~/.domek/projects/ – only the outbox and uploads
      const sub = relOf(data, real).split('/')[0];
      return sub === 'outbox' || sub === 'uploads';
    }
    if (!inside(real, root) || real === root) return false;
    const rel = relOf(root, real);
    if (rel.split('/').some((s) => s.toLowerCase() === '.git')) return false;
    if (data && inside(real, data)) {
      const sub = relOf(data, real).split('/')[0];
      if (sub !== 'outbox' && sub !== 'uploads') return false;
    }
    return true;
  };
  const add = (abs, source) => {
    if (out.length >= TURN_FILES_MAX) return;
    let real;
    let st;
    try {
      real = fs.realpathSync.native(abs);
      st = fs.statSync(real);
    } catch {
      return;
    }
    if (!st.isFile() || !allowed(real) || seen.has(real)) return;
    seen.add(real);
    const name = path.basename(real);
    out.push({ path: projectRelPath(dir, real), name, size: st.size, kind: fileKind(name), source });
  };
  if (outbox) {
    const walk = (d, depth) => {
      let names = [];
      try {
        names = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const e of names) {
        const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (e.isFile()) add(p, 'outbox');
      }
    };
    walk(outbox, 0);
  }
  // tool calls of the turn whose result is an error (a denied or failed Write) changed nothing
  const failed = new Set();
  for (const ev of events) {
    if (ev?.type !== 'user' || !Array.isArray(ev.message?.content)) continue;
    for (const c of ev.message.content) if (c?.type === 'tool_result' && c.is_error && c.tool_use_id) failed.add(c.tool_use_id);
  }
  const base = cwd || dir;
  for (const ev of events) {
    if (ev?.type !== 'assistant' || !Array.isArray(ev.message?.content)) continue;
    for (const c of ev.message.content) {
      const key = c?.type === 'tool_use' && EDIT_TOOLS[c.name];
      if (!key || (c.id && failed.has(c.id))) continue;
      const p = c.input?.[key] ?? (c.name === 'NotebookEdit' ? c.input?.file_path : null);
      if (typeof p !== 'string' || !p || p.includes('\0')) continue;
      add(path.isAbsolute(p) ? p : path.resolve(base, p), 'edited');
    }
  }
  return out;
}

/** Removes the turn's outbox when the agent left nothing there (and the chat's outbox folder when it is empty). */
export function dropEmptyOutbox(outbox) {
  if (!outbox) return;
  for (const d of [outbox, path.dirname(outbox)]) {
    try {
      if (fs.readdirSync(d).length) return;
      fs.rmdirSync(d);
    } catch {
      return;
    }
  }
}
