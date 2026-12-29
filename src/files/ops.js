// Tidying a registered project's files from the app (261 e2): new file, new folder, rename / move, delete, upload into a
// folder. Desktop: IPC; web / phone: POST /api/<method> and POST /files/project, behind the token and the origin check.
//
// Rules:
//  - a path is relative, without ".."; its parent folder is resolved (realpath) and must be a folder inside the project.
//    The entry itself is never followed: an action on a symlink is an action on the link, not on what it points to;
//  - nothing under .git or the app's data folders (.domek/… and its old names), at any depth; not the project folder
//    itself, nor a folder that is – or holds – another project added to domek.sh;
//  - nothing is ever replaced: every way to put something at a new name fails when the name is taken, also when it was
//    taken a moment ago (placeNew). A taken name → { taken: true }, the user decides;
//  - deleting goes to the system's Trash (trash.js). For good only when the page asks so (opts.permanent), after a
//    question that says it; a Trash that refuses is an answer ({ noTrash: true }), never a reason to delete for good.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROJECT_DIRS } from '../core/brand.js';
import { outboxHome, resolveHome } from '../core/migrate.js';
import { listProjects } from '../core/registry.js';
import { MAX_EDIT, cleanRel, clearStatusCache, resolveIn, versionOf } from './files.js';
import { forgetFound } from './find.js';
import { hasTrash, trashPath } from './trash.js';
import { UPLOAD_MAX } from './uploads.js';

const fail = (error, extra = {}) => ({ ok: false, error, ...extra });
/** The tree's git marks and the search (find.js) look at the disk again. */
const changed = () => (clearStatusCache(), forgetFound());
const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};
const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) || null;
const sameFile = (a, b) => !!a && !!b && a.ino === b.ino && a.dev === b.dev;
const idOf = (st) => `${st.dev}:${st.ino}`;
const taken = (name) => fail(`“${name}” already exists here`, { taken: true });

/** What the system said, in the user's words. */
function said(e, what) {
  const why = {
    EACCES: 'no permission to change this folder',
    EPERM: 'the system does not allow it (permissions)',
    EROFS: 'this disk is read-only',
    ENOSPC: 'the disk is full',
    ENAMETOOLONG: 'the name is too long',
    ENOENT: 'it is no longer there',
    EXDEV: 'the folder is on another disk',
    EBUSY: 'it is in use',
  }[e.code];
  return fail(`cannot ${what}: ${why || e.code || e.message}`);
}

/** Why a new name is refused (null = fine). Names starting with "." are fine (.env, .gitignore). */
export function badName(name) {
  if (typeof name !== 'string' || !name.trim()) return 'type a name';
  if (name !== name.trim()) return 'the name cannot start or end with a space';
  if (name === '.' || name === '..') return 'this name is not allowed';
  if (/[/\\]/.test(name)) return 'the name cannot contain / or \\';
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name)) return 'the name cannot contain control characters';
  if (Buffer.byteLength(name) > 255) return 'the name is too long';
  return null;
}

/** .git and the app's data folders at any depth – also spelled ".GIT" (macOS and Windows open the same folder). */
function forbidden(rel) {
  for (const s of rel.split(/[\\/]/)) {
    const n = s.normalize('NFC').toLowerCase();
    if (n === '.git') return 'not allowed: .git';
    if (PROJECT_DIRS.includes(n)) return 'not allowed: the app’s own data folder';
  }
  return null;
}
const appFolders = () => [resolveHome(), outboxHome()].map((d) => real(d)).filter(Boolean);

/**
 * `rel` → { ok, root, rel, name, parent (real), abs }: the entry's own place – its parent folder resolved, the last
 * segment as it is (there or not).
 */
function placeOf(dir, rel) {
  // a "\" in a name (possible on macOS and Linux) would be read as a folder: another file than the one shown
  if (typeof rel === 'string' && rel.includes('\\')) return fail('names with \\ cannot be changed here');
  const clean = cleanRel(rel);
  if (clean == null) return fail('invalid path');
  if (!clean) return fail('not allowed: the project folder itself');
  const no = forbidden(clean);
  if (no) return fail(no);
  const at = clean.lastIndexOf('/');
  const name = clean.slice(at + 1);
  const p = resolveIn(dir, at < 0 ? '' : clean.slice(0, at));
  if (!p.ok) return p.error === 'no such file' ? fail('the folder is no longer there', { noFolder: true }) : p;
  // the parent may be a link inside the project: where it leads counts too
  const back = inside(p.real, p.root) ? forbidden(path.relative(p.root, p.real)) : 'not allowed: outside the project';
  if (back) return fail(back);
  if (!fs.statSync(p.real, { throwIfNoEntry: false })?.isDirectory()) return fail('not a folder', { noFolder: true });
  if (appFolders().some((d) => inside(p.real, d))) return fail('not allowed: the app’s own data folder');
  return { ok: true, root: p.root, rel: clean, name, parent: p.real, abs: path.join(p.real, name) };
}
/** An entry that is there: placeOf + st (lstat). */
function entryOf(dir, rel) {
  const p = placeOf(dir, rel);
  if (!p.ok) return p;
  const st = lstat(p.abs);
  return st ? { ...p, st } : fail('no such file');
}
/** Why this folder stays where it is (null: nothing against it): it is or holds a project, or the app's data. */
function held(e) {
  if (!e.st.isDirectory()) return null;
  const at = real(e.abs);
  if (!at) return null;
  for (const d of listProjects()) {
    const p = real(d);
    if (p === at) return `“${e.name}” is a project in domek.sh – remove it from the app first`;
    if (p && inside(p, at)) return `“${e.name}” holds the project “${path.basename(p)}” of domek.sh – remove it from the app first`;
  }
  return appFolders().some((d) => inside(d, at)) ? 'not allowed: the app’s own data is in this folder' : null;
}

/** File systems without hard links (exFAT, some network disks). */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK']);
/**
 * Puts what is at `from` (its lstat: st) at the new name `to` – never over anything: each branch claims the name with a
 * call that fails when it is taken (rename() would silently replace a file or an empty folder). Throws; EEXIST = taken.
 */
function placeNew(from, to, st) {
  if (st.isDirectory()) {
    fs.mkdirSync(to); // the name is ours, and empty: rename() replaces only that – something put in meanwhile stops it
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      try {
        fs.rmdirSync(to);
      } catch {}
      throw e.code === 'ENOTEMPTY' ? Object.assign(e, { code: 'EEXIST' }) : e;
    }
  }
  if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
  else {
    try {
      fs.linkSync(from, to);
    } catch (e) {
      if (!NO_LINKS.has(e.code)) throw e;
      fs.closeSync(fs.openSync(to, 'wx'));
      try {
        return fs.renameSync(from, to);
      } catch (e2) {
        fs.unlinkSync(to);
        throw e2;
      }
    }
  }
  try {
    // an agent wrote the file anew between the two steps: its version stays, ours goes back
    if (!sameFile(lstat(from), st)) throw new Error('it changed on disk just now – try again');
    fs.unlinkSync(from);
  } catch (e) {
    fs.unlinkSync(to);
    throw e;
  }
}

/**
 * A new file – empty, or with the text of an editor whose file went away (opts.eol: 'crlf').
 * → { ok, path, version, size, mtime } | { ok: false, taken?, noFolder?, error }
 */
export function newFile(dir, rel, text = '', opts = {}) {
  if (typeof text !== 'string') return fail('no text to save');
  if (text.includes('\0')) return fail('the text has a NUL character – not saved (binary content)');
  const p = placeOf(dir, rel);
  if (!p.ok) return p;
  const bad = badName(p.name);
  if (bad) return fail(bad);
  const buf = Buffer.from(opts?.eol === 'crlf' ? text.replace(/\r?\n/g, '\r\n') : text, 'utf8');
  if (buf.length > MAX_EDIT) return fail(`too large to save here (over ${MAX_EDIT / 1024} KB)`);
  let fd = null;
  let st;
  try {
    fd = fs.openSync(p.abs, 'wx'); // O_EXCL: fails on anything that has the name, a broken link too
    for (let at = 0; at < buf.length; ) at += fs.writeSync(fd, buf, at, buf.length - at, at);
    st = fs.fstatSync(fd);
    fs.closeSync(fd);
  } catch (e) {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {}
      try {
        fs.unlinkSync(p.abs);
      } catch {}
    }
    return e.code === 'EEXIST' ? taken(p.name) : said(e, 'create the file');
  }
  changed();
  return { ok: true, path: p.rel, version: versionOf(buf), size: buf.length, mtime: st.mtimeMs };
}

/** A new, empty folder. → { ok, path } | { ok: false, taken?, error } */
export function newFolder(dir, rel) {
  const p = placeOf(dir, rel);
  if (!p.ok) return p;
  const bad = badName(p.name);
  if (bad) return fail(bad);
  try {
    fs.mkdirSync(p.abs);
  } catch (e) {
    return e.code === 'EEXIST' ? taken(p.name) : said(e, 'create the folder');
  }
  changed();
  return { ok: true, path: p.rel };
}

/** Renames / moves within the project: `to` is the whole new path. → { ok, path, dir } | { ok: false, taken?, error } */
export function moveEntry(dir, from, to) {
  const a = entryOf(dir, from);
  if (!a.ok) return a;
  const b = placeOf(dir, to);
  if (!b.ok) return b;
  const bad = b.name === a.name ? null : badName(b.name);
  if (bad) return fail(bad);
  const isDir = a.st.isDirectory();
  const done = { ok: true, path: b.rel, dir: isDir };
  if (a.abs === b.abs) return done;
  if (isDir && inside(b.parent, real(a.abs) || a.abs)) return fail('a folder cannot be moved into itself');
  const no = held(a);
  if (no) return fail(no);
  try {
    // "readme" → "README" on a disk that does not tell them apart: the new name is this very entry, not another one
    const same = a.parent === b.parent && sameFile(lstat(b.abs), a.st) && !fs.readdirSync(b.parent).includes(b.name);
    if (same) fs.renameSync(a.abs, b.abs);
    else placeNew(a.abs, b.abs, a.st);
  } catch (e) {
    return e.code === 'EEXIST' ? taken(b.name) : said(e, a.parent === b.parent ? 'rename it' : 'move it');
  }
  changed();
  return done;
}

const COUNT_MAX = 10_000;
/** What is inside a folder (links are counted, not followed), up to COUNT_MAX. */
function inFolder(top) {
  const out = { count: 0, more: false, git: false };
  const dirs = [top];
  while (dirs.length) {
    const d = dirs.pop();
    let list = [];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {}
    for (const e of list) {
      if (e.name === '.git') out.git = true;
      if (++out.count >= COUNT_MAX) return { ...out, more: true };
      if (e.isDirectory()) dirs.push(path.join(d, e.name));
    }
  }
  return out;
}
/**
 * What the question before a delete says: { ok, name, kind: file | dir | link, id, trash (is there a Trash on this
 * computer), count?, more?, git? (a folder: what is in it) }. id goes back to deleteEntry.
 */
export function entryInfo(dir, rel) {
  const e = entryOf(dir, rel);
  if (!e.ok) return e;
  const no = held(e);
  if (no) return fail(no);
  const kind = e.st.isDirectory() ? 'dir' : e.st.isSymbolicLink() ? 'link' : 'file';
  return { ok: true, name: e.name, kind, id: idOf(e.st), trash: hasTrash(), ...(kind === 'dir' ? inFolder(e.abs) : {}) };
}

/**
 * Deletes what the user was asked about (opts.id, from entryInfo): to the Trash, or for good with opts.permanent ===
 * true. → { ok, permanent } | { ok: false, noTrash? (not deleted: ask again, for good), changed?, error }
 */
export async function deleteEntry(dir, rel, opts = {}) {
  const e = entryOf(dir, rel);
  if (!e.ok) return e;
  const no = held(e);
  if (no) return fail(no);
  if (opts?.id !== idOf(e.st)) return fail(`“${e.name}” changed on disk meanwhile – look at it again`, { changed: true });
  const permanent = opts.permanent === true;
  if (!permanent) {
    if (!hasTrash()) return fail('this computer has no Trash', { noTrash: true });
    const r = await trashPath(e.abs);
    changed();
    if (sameFile(lstat(e.abs), e.st)) return fail(`it could not go to the Trash (${r.error || 'no reason given'})`, { noTrash: true });
    return { ok: true, permanent };
  }
  try {
    if (e.st.isDirectory()) await fs.promises.rm(e.abs, { recursive: true }); // links inside are removed, not followed
    else fs.unlinkSync(e.abs);
  } catch (err) {
    return said(err, 'delete it');
  } finally {
    changed();
  }
  return { ok: true, permanent };
}

/**
 * One file into a folder of the project ('' = the project folder). src: { data } | { stream } (an http request, counted
 * while read). Written beside under a temporary name and put in place whole, never over another file: a taken name →
 * { taken: true }, with opts.keepBoth → "name (2).ext". → { ok, file: { name, path, size } }
 */
export async function saveProjectFile(dir, folder, name, src, opts = {}) {
  const bad = badName(name);
  if (bad) return fail(bad);
  const p = placeOf(dir, folder ? `${folder}/${name}` : name);
  if (!p.ok) return p;
  if (!opts.keepBoth && lstat(p.abs)) return taken(name);
  const tooLarge = fail(`file too large (max ${UPLOAD_MAX / 1024 / 1024} MB)`, { tooLarge: true });
  const tmp = path.join(p.parent, `.${crypto.randomBytes(6).toString('hex')}.domek-tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx');
    let size = 0;
    for await (const chunk of src.stream || [Buffer.from(src.data)]) {
      size += chunk.length;
      if (size > UPLOAD_MAX) return tooLarge;
      for (let at = 0; at < chunk.length; ) at += fs.writeSync(fd, chunk, at, chunk.length - at);
    }
    const st = fs.fstatSync(fd);
    fs.closeSync(fd);
    fd = null;
    const ext = path.extname(name);
    for (let i = 1; i < 1000; i++) {
      const n = i === 1 ? name : `${name.slice(0, name.length - ext.length)} (${i})${ext}`;
      try {
        placeNew(tmp, path.join(p.parent, n), st);
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (!opts.keepBoth) return taken(name);
        continue;
      }
      changed();
      return { ok: true, file: { name: n, path: folder ? `${cleanRel(folder)}/${n}` : n, size } };
    }
    return taken(name);
  } catch (e) {
    return said(e, 'save the file');
  } finally {
    if (fd != null) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
  }
}
