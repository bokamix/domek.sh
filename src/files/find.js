// 261 e3: finding things in the Files panel – which added project a folder belongs to (a folder's path in a terminal or
// in Messages opens the panel there) and the search by name. Used by `domek serve` and the desktop app, the same code.
// The rules are those of reading (files.js resolveIn): realpath inside the project, nothing under .git, no symlink out.
import fs from 'node:fs';
import path from 'node:path';
import { resolveIn } from './files.js';

const fail = (error) => ({ ok: false, error });
const realOf = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};
/** The part of `p` below the folder `top` ('' = the folder itself), or null: not inside. */
function below(p, top) {
  const t = top?.replace(/\/+$/, '');
  return !t ? null : p === t ? '' : p.startsWith(`${t}/`) ? p.slice(t.length + 1) : null;
}

/**
 * Where an absolute path to a folder is in the added projects: { dir (as in `dirs`), rel ('' = the project's folder) } –
 * of the deepest project that holds it. null: inside a project, but not shown in its Files (.git, a link that leads out,
 * not a folder) · undefined: in no project. `dirs`: the added projects.
 */
export function folderPlace(dirs, abs) {
  const p = String(abs).replace(/(?<=[^/])\/+$/, '');
  let best = null;
  for (const dir of dirs || []) {
    for (const top of new Set([dir, realOf(dir)])) {
      const rel = below(p, top);
      if (rel != null && (!best || rel.length < best.rel.length)) best = { dir, rel };
    }
  }
  if (!best) return undefined;
  const r = resolveIn(best.dir, best.rel);
  return r.ok && fs.statSync(r.real, { throwIfNoEntry: false })?.isDirectory() ? best : null;
}

// ---------- search by name ----------
export const MAX_FOUND = 200; // results sent
export const MAX_WALK = 150_000; // files and folders looked at
const WALK_MS = 6000;
const KEEP_MS = 5000; // typing asks for the next letter: the same list is searched again
const AT_ONCE = 16;
const STEP = 4000; // names compared before the server's other work gets its turn
const breath = () => new Promise((ok) => setImmediate(ok));
const SKIP = new Set(['node_modules', '.git']);

/** Every file and folder of the project, the shallow ones first: { list: [{ p, t: 'd' | 'f' | 'l' }], partial }. Links are not followed. */
async function walk(root, { max = MAX_WALK, ms = WALK_MS } = {}) {
  const list = [];
  const stop = Date.now() + ms;
  let level = [''];
  while (level.length) {
    const next = [];
    for (let i = 0; i < level.length; i += AT_ONCE) {
      if (Date.now() > stop) return { list, partial: true };
      const some = level.slice(i, i + AT_ONCE);
      const read = await Promise.all(some.map((rel) => fs.promises.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [])));
      for (let k = 0; k < some.length; k++) {
        for (const d of read[k]) {
          if (SKIP.has(d.name.toLowerCase())) continue;
          const t = d.isDirectory() ? 'd' : d.isFile() ? 'f' : d.isSymbolicLink() ? 'l' : null;
          if (!t) continue;
          if (list.length >= max) return { list, partial: true };
          const p = some[k] ? `${some[k]}/${d.name}` : d.name;
          list.push({ p, t });
          if (t === 'd') next.push(p);
          if (list.length % STEP === 0) await breath();
        }
      }
    }
    level = next;
  }
  return { list, partial: false };
}
const kept = new Map(); // real root → the walk (a promise), dropped KEEP_MS after it ended
function listOf(root, opts) {
  if (opts) return walk(root, opts);
  let w = kept.get(root);
  if (!w) {
    w = walk(root);
    kept.set(root, w);
    w.finally(() => setTimeout(() => kept.get(root) === w && kept.delete(root), KEEP_MS).unref());
  }
  return w;
}
/** After a change made from the app: the next search looks at the disk again. */
export const forgetFound = () => kept.clear();

/** Letter case and accents do not matter ("zolw" finds "Żółw"; macOS writes names decomposed). */
const fold = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : s.normalize('NFD').replace(/\p{M}/gu, '').replace(/[łŁ]/g, 'l')).toLowerCase();

/**
 * Files and folders of the project whose name or path holds every word of `query`: { ok, items: [{ path, name, dir }],
 * total, partial }. Best first: the name itself, its beginning, a part of it, then the path; shallow before deep. At most
 * MAX_FOUND items (total: how many there are); partial: the project is too large, only a part of it was looked at.
 */
export async function searchFiles(dir, query, opts = null) {
  const top = resolveIn(dir, '');
  if (!top.ok) return top;
  if (typeof query !== 'string' || query.length > 500) return fail('invalid search');
  let q = query.trim();
  for (const t of [dir, top.root]) q = below(q, t) ?? q; // a whole path pasted
  q = fold(q.replace(/^(\.?\/)+/, ''));
  const words = q.split(/\s+/).filter(Boolean);
  if (!words.length) return { ok: true, items: [], total: 0, partial: false };
  const { list, partial } = await listOf(top.root, opts);
  const max = opts?.found || MAX_FOUND;
  const ranks = [[], [], [], [], []];
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    if (i && i % STEP === 0) await breath();
    const e = list[i];
    const p = fold(e.p);
    const whole = e.t === 'd' ? `${p}/` : p;
    if (!words.every((w) => whole.includes(w))) continue;
    const name = p.slice(p.lastIndexOf('/') + 1);
    const r = name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : words.every((w) => name.includes(w)) ? 3 : 4;
    if (e.t === 'l' && !(e.at ??= linkKind(dir, e.p))) continue;
    total++;
    if (ranks[r].length < max) ranks[r].push(e); // the list goes from shallow to deep
  }
  const depth = (e) => e.p.split('/').length;
  const items = ranks
    .flatMap((l) => l.sort((a, b) => depth(a) - depth(b) || a.p.localeCompare(b.p, undefined, { sensitivity: 'base', numeric: true })))
    .slice(0, max)
    .map((e) => ({ path: e.p, name: e.p.slice(e.p.lastIndexOf('/') + 1), dir: (e.at || e.t) === 'd' }));
  return { ok: true, items, total, partial };
}
/** What a link leads to: 'd' | 'f', or '' – nowhere, or out of the project: not shown. */
function linkKind(dir, rel) {
  const r = resolveIn(dir, rel);
  const st = r.ok && fs.statSync(r.real, { throwIfNoEntry: false });
  return !st ? '' : st.isDirectory() ? 'd' : st.isFile() ? 'f' : '';
}
