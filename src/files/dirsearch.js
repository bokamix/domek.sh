// Folder search for "Add folder": browse, path completion and fuzzy search of folders in $HOME.
// Safety:
//  - only folders inside the home folder: every path is resolved with realpath and must stay inside the realpath
//    of $HOME (symlinks that lead outside are neither listed nor probed);
//  - only folder names and a few flags (is it a project, does it have domek.json) – no files, no file contents;
//  - hidden folders only when the typed name starts with "." (the index never contains them);
//  - async fs only (no shell, mdfind via spawn with arguments), a time and size limit on the index build,
//    the index is cached in memory and rebuilt lazily in the background when older than ttlMs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_NAMES, envVar } from '../core/brand.js';
import { SKIP, mdfind } from '../core/discover.js';
import { canon, globalConfig, listProjects, ignoredProjects } from '../core/registry.js';
import { listGlobalRuns } from '../core/store.js';

/** Files/folders that mark a folder as a probable project. */
export const MARKERS = ['.git', 'package.json', 'CLAUDE.md', ...CONFIG_NAMES];
/** Folder names the index never enters (hidden folders – starting with "." – are skipped too, e.g. .Trash). */
export const SEARCH_SKIP = new Set([...SKIP, '.Trash']);
export const MAX_INPUT = 4096;
export const MAX_LIST = 500;
export const TOP = 30;
export const TOP_SUGGESTED = 10;

const lower = (s) => s.toLowerCase();
const hiddenName = (n) => n.startsWith('.');

function flagsOf(names) {
  const s = new Set(names);
  return { project: MARKERS.some((m) => s.has(m)), hasConfig: CONFIG_NAMES.some((n) => s.has(n)) };
}

/** Characters of `needle` appear in `hay` in order (simple fuzzy match). */
export function subsequence(hay, needle) {
  let i = 0;
  for (let j = 0; j < hay.length && i < needle.length; j++) if (hay[j] === needle[i]) i++;
  return i === needle.length;
}

/** Score of one folder for the query tokens (lowercase); -1 = no match. Exported for tests. */
export function scoreEntry(entry, tokens, rel, now = Date.now()) {
  const name = lower(entry.name);
  const r = lower(rel);
  let total = 0;
  for (const t of tokens) {
    let s;
    if (name === t) s = 100;
    else if (name.startsWith(t)) s = 70;
    else if (name.includes(t)) s = 50;
    else if (subsequence(name, t)) s = 25;
    else if (r.includes(t)) s = 15;
    else if (subsequence(r, t)) s = 5;
    else return -1;
    total += s;
  }
  if (entry.project) total += 40;
  if (entry.hasConfig) total += 10;
  // recency only breaks ties inside a match class (max +8)
  const days = entry.mtime ? (now - entry.mtime) / 86400000 : Infinity;
  total += days < 1 ? 8 : days < 7 ? 6 : days < 30 ? 4 : days < 180 ? 2 : 0;
  total -= Math.min(entry.depth || 0, 6);
  return total;
}

async function namesOf(dir) {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

async function mtimeOf(dir) {
  try {
    return (await fs.promises.stat(dir)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * One folder search bound to a home folder. Options: home (default os.homedir()), maxDepth (4), maxDirs (20000),
 * timeMs (10 s – index build limit), ttlMs (5 min), spotlight (default: on unless *_NO_DISCOVERY or
 * "spotlight": false in the global config), concurrency (8), firstWaitMs (1.5 s – how long a call waits for the
 * very first index; later calls never wait, they use the old index while a new one is built).
 */
export function createDirSearch(opts = {}) {
  const home = opts.home ?? os.homedir();
  const maxDepth = opts.maxDepth ?? 4;
  const maxDirs = opts.maxDirs ?? 20000;
  const timeMs = opts.timeMs ?? 10000;
  const ttlMs = opts.ttlMs ?? 5 * 60 * 1000;
  const concurrency = opts.concurrency ?? 8;
  const firstWaitMs = opts.firstWaitMs ?? 1500;
  const shallowMax = opts.shallowMax ?? 300;
  const openStaleMs = opts.openStaleMs ?? 10000;
  const useSpotlight = () => opts.spotlight ?? (!envVar('NO_DISCOVERY') && globalConfig().spotlight !== false);

  let H = null;
  const homeReal = () => (H ??= canon(home));
  const inHome = (real) => real === homeReal() || real.startsWith(homeReal() + path.sep);

  let index = null; // { at, dirs: [{ name, path, depth, project, hasConfig, mtime }], truncated, ms }
  let building = null;
  let builds = 0;

  /** Validates user input and resolves it to a real folder inside $HOME. */
  async function resolveInput(input) {
    if (input == null) input = '';
    if (typeof input !== 'string' || input.includes('\0') || input.length > MAX_INPUT) return { ok: false, error: 'invalid path' };
    let p = input.trim();
    if (p === '~' || p === '') p = homeReal();
    else if (p.startsWith('~/')) p = path.join(homeReal(), p.slice(2));
    else if (p.startsWith('~')) return { ok: false, error: 'only ~ and ~/ are supported' };
    else if (!path.isAbsolute(p)) p = path.join(homeReal(), p);
    // one message for "missing", "outside $HOME" and "a file" – the answer never tells whether a file exists
    const refused = { ok: false, error: 'not a folder inside the home folder' };
    let real;
    try {
      real = await fs.promises.realpath(path.resolve(p));
      if (!inHome(real) || !(await fs.promises.stat(real)).isDirectory()) return refused;
    } catch {
      return refused;
    }
    return { ok: true, real };
  }

  const registeredSet = () => new Set(listProjects().map(canon));

  /**
   * Subfolders of `p` (inside $HOME). opts.prefix filters by name (starts with first, then contains); hidden
   * subfolders only when the prefix starts with ".".
   */
  async function listHomeDirs(p, o = {}) {
    const r = await resolveInput(p);
    if (!r.ok) return r;
    const prefix = typeof o?.prefix === 'string' ? lower(o.prefix.slice(0, 255)) : '';
    const hidden = hiddenName(prefix);
    let entries;
    try {
      entries = await fs.promises.readdir(r.real, { withFileTypes: true });
    } catch (e) {
      return { ok: false, error: e.code === 'EACCES' || e.code === 'EPERM' ? 'no access to this folder' : 'cannot read this folder' };
    }
    const picked = [];
    for (const e of entries) {
      if (hiddenName(e.name) && !hidden) continue;
      if (prefix && !lower(e.name).includes(prefix)) continue;
      if (e.isDirectory() || e.isSymbolicLink()) picked.push(e);
    }
    const starts = (n) => (prefix && lower(n).startsWith(prefix) ? 0 : 1);
    picked.sort((a, b) => starts(a.name) - starts(b.name) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
    const reg = registeredSet();
    const dirs = [];
    let truncated = false;
    for (const e of picked) {
      if (dirs.length >= MAX_LIST) {
        truncated = true;
        break;
      }
      const full = path.join(r.real, e.name);
      let real = full;
      if (e.isSymbolicLink()) {
        try {
          real = await fs.promises.realpath(full);
          if (!inHome(real) || !(await fs.promises.stat(real)).isDirectory()) continue; // never probe outside $HOME
        } catch {
          continue;
        }
      }
      dirs.push({ name: e.name, path: full, real, link: e.isSymbolicLink() });
    }
    const out = await Promise.all(
      dirs.map(async (d) => {
        const [names, mtime] = await Promise.all([namesOf(d.real), mtimeOf(d.real)]);
        return { name: d.name, path: d.path, ...(d.link ? { link: true } : {}), ...flagsOf(names), registered: reg.has(d.real), mtime };
      }),
    );
    const H0 = homeReal();
    return { ok: true, path: r.real, parent: r.real === H0 ? null : path.dirname(r.real), home: H0, registered: reg.has(r.real), dirs: out, truncated };
  }

  /** Walks $HOME breadth-first (async, `concurrency` folders at a time), without symlinks, hidden and skipped folders. */
  async function walk(deadline) {
    const H0 = homeReal();
    const dirs = [];
    let level = [[H0, 0]];
    let truncated = false;
    while (level.length) {
      const next = [];
      for (let i = 0; i < level.length; i += concurrency) {
        if (Date.now() > deadline || dirs.length >= maxDirs) {
          truncated = true;
          return { dirs, truncated };
        }
        await Promise.all(
          level.slice(i, i + concurrency).map(async ([dir, depth]) => {
            let entries;
            try {
              entries = await fs.promises.readdir(dir, { withFileTypes: true });
            } catch {
              return;
            }
            if (depth > 0) {
              dirs.push({ name: path.basename(dir), path: dir, depth, ...flagsOf(entries.map((e) => e.name)), mtime: await mtimeOf(dir) });
            }
            if (depth >= maxDepth) return;
            for (const e of entries) {
              if (e.isDirectory() && !hiddenName(e.name) && !SEARCH_SKIP.has(e.name)) next.push([path.join(dir, e.name), depth + 1]);
            }
          }),
        );
      }
      level = next;
    }
    return { dirs, truncated };
  }

  /** Spotlight: project folders deeper than the walk (CLAUDE.md / domek.json; .git folders are not indexed). */
  async function spotlightProjects() {
    if (!useSpotlight()) return [];
    const H0 = homeReal();
    const q = ['CLAUDE.md', ...CONFIG_NAMES].map((n) => `kMDItemFSName == '${n}'`).join(' || ');
    // opts.spotlight may be a function returning file paths (tests) instead of running mdfind
    const lines = typeof opts.spotlight === 'function' ? await opts.spotlight(H0) : await mdfind(['-onlyin', H0, q], { timeoutMs: Math.min(timeMs, 8000) });
    const dirs = new Set();
    for (const f of lines) {
      const d = path.dirname(f);
      if (!d.startsWith(H0 + path.sep)) continue;
      const segs = path.relative(H0, d).split(path.sep);
      if (segs.some((s) => hiddenName(s) || SEARCH_SKIP.has(s))) continue;
      dirs.add(d);
      if (dirs.size >= 2000) break;
    }
    return [...dirs];
  }

  async function build() {
    builds++;
    const t0 = Date.now();
    const deadline = t0 + timeMs;
    const [w, extra] = await Promise.all([walk(deadline), spotlightProjects().catch(() => [])]);
    const seen = new Set(w.dirs.map((d) => d.path));
    const H0 = homeReal();
    const add = extra.filter((d) => !seen.has(d));
    for (let i = 0; i < add.length && Date.now() < deadline + 2000; i += concurrency) {
      const part = await Promise.all(
        add.slice(i, i + concurrency).map(async (d) => {
          try {
            const real = await fs.promises.realpath(d);
            if (!inHome(real) || seen.has(real)) return null;
            const names = await namesOf(real);
            return { name: path.basename(real), path: real, depth: path.relative(H0, real).split(path.sep).length, ...flagsOf(names), mtime: await mtimeOf(real) };
          } catch {
            return null;
          }
        }),
      );
      for (const e of part) if (e && e.project && !seen.has(e.path)) (seen.add(e.path), w.dirs.push(e));
    }
    return { at: Date.now(), dirs: w.dirs, truncated: w.truncated, ms: Date.now() - t0 };
  }

  /** Starts a (deduplicated) build when there is no index or it is stale; returns the current one (may be null). */
  function refresh() {
    if ((!index || Date.now() - index.at >= ttlMs) && !building) {
      building = build()
        .then((ix) => (index = ix))
        .catch(() => index)
        .finally(() => (building = null));
    }
    return index;
  }

  /**
   * folders of $HOME and of its subfolders (depth 1 and 2), read from disk on every query (same rules as the
   * walk: no symlinks, hidden or skipped folders), that match `tokens` and are not in `seen` (the index). Flags and
   * mtime are read only for the matches. Cheap: at most `shallowMax` folders are listed.
   */
  async function liveShallow(tokens, seen) {
    const H0 = homeReal();
    const subdirs = async (dir) => {
      try {
        return (await fs.promises.readdir(dir, { withFileTypes: true }))
          .filter((e) => e.isDirectory() && !hiddenName(e.name) && !SEARCH_SKIP.has(e.name))
          .map((e) => path.join(dir, e.name));
      } catch {
        return [];
      }
    };
    const level1 = (await subdirs(H0)).slice(0, shallowMax);
    const all = [...level1.map((p) => [p, 1])];
    for (let i = 0; i < level1.length; i += concurrency) {
      const parts = await Promise.all(level1.slice(i, i + concurrency).map(subdirs));
      for (const part of parts) for (const p of part) all.push([p, 2]);
    }
    const hits = all
      .filter(([p, depth]) => !seen.has(p) && scoreEntry({ name: path.basename(p), depth }, tokens, path.relative(H0, p)) >= 0)
      .slice(0, TOP * 2);
    return Promise.all(
      hits.map(async ([p, depth]) => {
        const [names, mtime] = await Promise.all([namesOf(p), mtimeOf(p)]);
        return { name: path.basename(p), path: p, depth, ...flagsOf(names), mtime };
      }),
    );
  }

  /** The index, waiting for the very first build at most `firstWaitMs`. */
  async function currentIndex(waitMs = firstWaitMs) {
    refresh();
    if (!index && building && waitMs > 0) {
      let t;
      await Promise.race([building, new Promise((ok) => (t = setTimeout(ok, waitMs)))]);
      clearTimeout(t);
    }
    return index;
  }

  /**
   * Fuzzy search. A query starting with "/" or "~" = path mode (subfolders of that folder, filtered by the last
   * segment); starting with "." = hidden folders of $HOME. Otherwise the top results from the index.
   */
  async function searchDirs(query, o = {}) {
    if (query == null) query = '';
    if (typeof query !== 'string' || query.includes('\0') || query.length > MAX_INPUT) return { ok: false, error: 'invalid query' };
    let q = query.trim();
    if (/^~[^/]/.test(q)) q = `~/${q.slice(1)}`; // "~sm" = "~/sm" (other users' homes are never browsed)
    if (q.startsWith('/') || q.startsWith('~') || q.startsWith('.')) {
      let dir;
      let prefix;
      if (q.startsWith('.')) [dir, prefix] = ['~', q];
      else if (q === '~' || q.endsWith('/')) [dir, prefix] = [q, ''];
      else [dir, prefix] = [path.posix.dirname(q), path.posix.basename(q)];
      const l = await listHomeDirs(dir, { prefix });
      if (!l.ok) return { ...l, mode: 'path', results: [] };
      return { ok: true, mode: 'path', query: q, path: l.path, parent: l.parent, home: l.home, results: l.dirs.slice(0, o.all ? MAX_LIST : 100), truncated: l.truncated };
    }
    const ix = await currentIndex(o.waitMs);
    const H0 = homeReal();
    if (!q) return { ok: true, mode: 'search', query: q, home: H0, results: [], indexing: !index || !!building };
    const tokens = lower(q).split(/\s+/).filter(Boolean).slice(0, 8);
    const now = Date.now();
    const scored = [];
    const seen = new Set();
    for (const e of ix?.dirs || []) {
      seen.add(e.path);
      const s = scoreEntry(e, tokens, path.relative(H0, e.path), now);
      if (s >= 0) scored.push([s, e]);
    }
    // folders made after the index was built (e.g. in Finder) – the two shallow levels are read live
    for (const e of await liveShallow(tokens, seen)) {
      const s = scoreEntry(e, tokens, path.relative(H0, e.path), now);
      if (s >= 0) scored.push([s, e]);
    }
    const indexing = !index || !!building;
    scored.sort((a, b) => b[0] - a[0] || (b[1].mtime || 0) - (a[1].mtime || 0) || a[1].path.localeCompare(b[1].path));
    const reg = registeredSet();
    const results = scored.slice(0, TOP).map(([score, e]) => ({ name: e.name, path: e.path, project: e.project, hasConfig: e.hasConfig, registered: reg.has(e.path), mtime: e.mtime, score }));
    return { ok: true, mode: 'search', query: q, home: H0, results, indexing, truncated: !!ix?.truncated };
  }

  /** Start of the dialog: recently used projects, the home folder, suggested projects not added yet. */
  async function suggestedProjects(o = {}) {
    const H0 = homeReal();
    const reg = listProjects();
    const regSet = new Set(reg.map(canon));
    const lastUsed = new Map();
    for (const r of listGlobalRuns()) {
      const p = r.project && canon(r.project);
      if (p && regSet.has(p) && !lastUsed.has(p)) lastUsed.set(p, r.startedAt || null);
    }
    const order = [...lastUsed.keys(), ...reg.map(canon).reverse().filter((p) => !lastUsed.has(p))];
    const recent = [];
    for (const p of [...new Set(order)]) {
      if (recent.length >= TOP_SUGGESTED) break;
      if (!fs.existsSync(p)) continue;
      recent.push({ name: path.basename(p) || p, path: p, registered: true, hasConfig: true, project: true, lastUsed: lastUsed.get(p) || null });
    }
    // the dialog opens with this call – an index older than openStaleMs is rebuilt in the background (the old
    // one is shown meanwhile, `indexing` makes the window ask again), so folders made since then show up
    if (index && !building && Date.now() - index.at >= openStaleMs) index.at = 0;
    const ix = await currentIndex(o.waitMs);
    const ignored = new Set(ignoredProjects());
    const suggested = (ix?.dirs || [])
      .filter((e) => e.project && !regSet.has(e.path) && !ignored.has(e.path))
      .sort((a, b) => Number(b.hasConfig) - Number(a.hasConfig) || (b.mtime || 0) - (a.mtime || 0))
      .slice(0, TOP_SUGGESTED)
      .map((e) => ({ name: e.name, path: e.path, project: true, hasConfig: e.hasConfig, registered: false, mtime: e.mtime }));
    return { ok: true, home: H0, recent, suggested, indexing: !index || !!building };
  }

  /**
   * creates one new folder `name` inside `parent` (an existing folder inside $HOME – or anywhere with
   * o.anywhere, the desktop app). Never overwrites (mkdir without recursive: an existing folder or file = error),
   * never creates missing parents, the name is one plain path segment (checkFolderName). o.git → `git init` in it
   * (its failure does not undo the folder: { ok: true, gitError }).
   */
  async function createFolder(parent, name, o = {}) {
    const bad = checkFolderName(name);
    if (bad) return { ok: false, error: bad };
    let real;
    if (o.anywhere && typeof parent === 'string' && path.isAbsolute(parent) && !parent.includes('\0')) {
      try {
        real = await fs.promises.realpath(parent);
        if (!(await fs.promises.stat(real)).isDirectory()) return { ok: false, error: 'the parent is not a folder' };
      } catch {
        return { ok: false, error: 'the parent folder does not exist' };
      }
    } else {
      const r = await resolveInput(parent);
      if (!r.ok) return r;
      real = r.real;
    }
    const full = path.join(real, name);
    if (path.dirname(full) !== real) return { ok: false, error: 'invalid folder name' }; // belt and braces
    try {
      await fs.promises.mkdir(full);
    } catch (e) {
      if (e.code === 'EEXIST') return { ok: false, error: `“${name}” already exists here` };
      if (e.code === 'EACCES' || e.code === 'EPERM') return { ok: false, error: 'no permission to create a folder here' };
      return { ok: false, error: e.message };
    }
    if (index) index.at = 0; // stale: the next search rebuilds it in the background (the old one is used meanwhile)
    const out = { ok: true, path: full, parent: real, name };
    if (o.git) {
      const g = await gitInit(full);
      if (g) out.gitError = g;
      else out.git = true;
    }
    return out;
  }

  return {
    listHomeDirs,
    searchDirs,
    suggestedProjects,
    createFolder,
    /** Resolves when the current build (if any) is done. */
    ready: () => (refresh(), building || Promise.resolve(index)).then(() => index),
    stats: () => ({ builds, building: !!building, dirs: index?.dirs.length ?? 0, at: index?.at ?? null, truncated: !!index?.truncated, ms: index?.ms ?? null }),
  };
}

let def = null;
/** The shared instance (domek serve, the desktop app) – bound to the home folder of this process. */
export const dirSearch = () => (def ??= createDirSearch());
export const listHomeDirs = (p, o) => dirSearch().listHomeDirs(p, o);
export const searchDirs = (q) => dirSearch().searchDirs(q);
export const createFolder = (parent, name, o) => dirSearch().createFolder(parent, name, o);

/** why a new folder name is refused (null = fine): one plain segment, no "/", "..", control characters, ".x". */
export function checkFolderName(name) {
  if (typeof name !== 'string') return 'invalid folder name';
  if (!name.trim()) return 'type a folder name';
  if (name !== name.trim()) return 'the name cannot start or end with a space';
  if (Buffer.byteLength(name) > 255) return 'the name is too long';
  if (name === '.' || name === '..') return 'invalid folder name';
  if (/[/\\\0]/.test(name)) return 'the name cannot contain / or \\';
  if (/[\x00-\x1f\x7f]/.test(name)) return 'the name cannot contain control characters';
  if (name.startsWith('.')) return 'hidden folders (starting with ".") cannot be created here';
  if (name.startsWith('~')) return 'the name cannot start with ~';
  return null;
}

/** `git init` in a fresh folder (no shell, time limit); returns an error message or null. */
function gitInit(dir) {
  return new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) =>
      execFile('git', ['init', '-q'], { cwd: dir, timeout: 15000 }, (e, _out, err) => resolve(e ? String(err || e.message).trim().slice(0, 300) || 'git init failed' : null)),
    );
  });
}
export const suggestedProjects = () => dirSearch().suggestedProjects();
