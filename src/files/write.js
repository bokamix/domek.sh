// The file editor's save (231): one existing text file of a registered project, written by the user from the app
// (desktop: IPC, web / phone: POST /api/writeFile behind the token and the origin check like every other action).
//
// Rules:
//  - the same path checks as reading (src/files/files.js resolveIn: relative, no "..", realpath inside the project,
//    nothing under .git); not the app's own data folder (.domek/…); only an existing regular file (no new files);
//  - a version from the read is required: the file on disk has another one (an agent changed it) → { conflict: true },
//    nothing is written – the user chooses Overwrite (a save with the new version) / Reload / Show diff;
//  - text only: not a binary file (NUL), not over MAX_EDIT, no NUL in the new text;
//  - the file keeps its line endings (CRLF / LF), its final newline, a UTF-8 BOM and its permissions;
//  - atomic: a temporary file in the same folder, fsync, rename over the file (a symlink inside the project is
//    followed: its target is replaced, the link stays). After an error no temporary file is left.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { MAX_EDIT, isDataPath, openRegular, readHeadFd, resolveIn, versionOf } from './files.js';

const fail = (error, extra = {}) => ({ ok: false, error, ...extra });
const within = (real, root) => real.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** The text from the editor (always "\n") in the file's own form: its EOL, its final newline, its BOM. */
export function toDiskText(text, old) {
  let t = String(text).replace(/\r\n?/g, '\n');
  const oldText = old.toString('utf8');
  if (t && !t.endsWith('\n') && /\n$/.test(oldText)) t += '\n';
  if (oldText.includes('\r\n')) t = t.replace(/\n/g, '\r\n');
  if (t.startsWith('\uFEFF')) t = t.slice(1);
  const buf = Buffer.from(t, 'utf8');
  return old.subarray(0, 3).equals(BOM) ? Buffer.concat([BOM, buf]) : buf;
}

/**
 * Saves `content` into the project file `rel` if it is still the version `opts.base`.
 * → { ok, version, size, mtime } · { ok: false, conflict: true, version, error } · { ok: false, error }
 */
export function writeFile(dir, rel, content, opts = {}) {
  if (typeof content !== 'string') return fail('no text to save');
  if (content.includes('\0')) return fail('the text has a NUL character – not saved (binary content)');
  const base = typeof opts?.base === 'string' ? opts.base : null;
  if (!base) return fail('the file’s version is missing – open the file again');
  const r = resolveIn(dir, rel);
  if (!r.ok) return r;
  if (!r.rel) return fail('is a folder');
  if (!within(r.real, r.root) || isDataPath(r.root, r.real)) return fail('not allowed: the app’s own data folder');
  const o = openRegular(r, { keepFd: true });
  if (!o.ok) return o;
  let old;
  try {
    if (o.st.size > MAX_EDIT) return fail(`file too large to edit (over ${MAX_EDIT / 1024} KB)`);
    old = readHeadFd(o.fd, o.st.size);
  } catch (e) {
    return fail(`cannot read the file: ${e.code || e.message}`);
  } finally {
    try {
      fs.closeSync(o.fd);
    } catch {}
  }
  if (old.includes(0)) return fail('binary file – not edited');
  const now = versionOf(old);
  const out = toDiskText(content, old);
  // the disk already has this very text: a save whose answer was lost on the way (a phone, another computer) is no conflict
  if (out.equals(old)) return { ok: true, version: now, size: o.st.size, mtime: o.st.mtimeMs, same: true };
  if (now !== base) return fail('The file changed on disk since you opened it.', { conflict: true, version: now });
  if (out.length > MAX_EDIT) return fail(`too large to save here (over ${MAX_EDIT / 1024} KB)`);

  const tmp = path.join(path.dirname(r.real), `.${path.basename(r.real)}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.domek-tmp`);
  const mode = o.st.mode & 0o7777;
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), mode | 0o200);
    let at = 0;
    while (at < out.length) at += fs.writeSync(fd, out, at, out.length - at, at);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmp, mode); // the umask may have taken bits away
    try {
      fs.chownSync(tmp, o.st.uid, o.st.gid); // the same owner where allowed (root / same user); otherwise ours
    } catch {}
    // the file must still be the one that was checked (not swapped meanwhile)
    const st = fs.lstatSync(r.real);
    if (!st.isFile() || st.size !== o.st.size || st.mtimeMs !== o.st.mtimeMs || st.ino !== o.st.ino) {
      throw Object.assign(new Error('The file changed on disk since you opened it.'), { conflict: true });
    }
    fs.renameSync(tmp, r.real);
  } catch (e) {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmp);
    } catch {}
    if (e.conflict) return fail(e.message, { conflict: true, version: null });
    return fail(`cannot save the file: ${e.code || e.message}`);
  }
  let mtime = null;
  try {
    mtime = fs.statSync(r.real).mtimeMs;
  } catch {}
  return { ok: true, version: versionOf(out), size: out.length, mtime };
}
