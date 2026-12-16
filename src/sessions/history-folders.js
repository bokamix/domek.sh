// the folders the agents worked in – a project needs no config file. Project discovery (src/discover.js) adds
// every folder with history of Claude Code (~/.claude/projects/<encoded cwd>/<id>.jsonl – the cwd is read from the
// transcript, never decoded from the folder name), Hermes Agent (state.db) or Google Antigravity (its metadata cache +
// prompt history), also from before domek.sh. The newest moment per folder is kept in <home>/history-activity.json:
// the left column's 48 h split (105) counts sessions run outside domek.sh without reading any transcript per refresh.
//
// Read-only on the agents' files; runs from discovery only (at start, every few minutes, Rescan) with a deadline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeProjectsRoot, hermesFolders } from './external.js';
import { agyFolders, agyHome } from '../agents/antigravity-live.js';
import { homeDir, canon, withFileLock } from '../core/registry.js';
import { resolveHome, outboxHome } from '../core/migrate.js';

const HEAD = 256 * 1024;
const FILES_TRIED = 3;
/** Temporary places – an agent run there is never a project (a temp root that holds the home itself is not counted). */
export const TEMP_ROOTS = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders'];

const cwdCache = new Map(); // ~/.claude/projects/<x> → cwd (a folder of Claude's is one cwd)

/** The first "cwd" in the head of a Claude Code transcript, or null. */
async function cwdOf(file) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const buf = Buffer.alloc(HEAD);
    const { bytesRead } = await fh.read(buf, 0, HEAD, 0);
    for (const line of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
      if (!line.includes('"cwd"')) continue;
      try {
        const ev = JSON.parse(line);
        if (ev && typeof ev.cwd === 'string' && path.isAbsolute(ev.cwd)) return ev.cwd;
      } catch {}
    }
  } catch {
  } finally {
    await fh?.close().catch(() => {});
  }
  return null;
}

/** Claude Code: [{ dir, lastMs }] – one per ~/.claude/projects/<x> with a transcript naming its cwd. */
export async function claudeFolders(root = claudeProjectsRoot(), deadline = Date.now() + 10_000) {
  let entries;
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (Date.now() > deadline) break;
    if (!e.isDirectory()) continue;
    const folder = path.join(root, e.name);
    let files;
    try {
      files = (await fs.promises.readdir(folder)).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    const stats = [];
    for (const f of files) {
      try {
        const st = await fs.promises.stat(path.join(folder, f));
        if (st.isFile() && st.size > 0) stats.push({ file: path.join(folder, f), ms: st.mtimeMs });
      } catch {}
    }
    if (!stats.length) continue;
    stats.sort((a, b) => b.ms - a.ms);
    let cwd = cwdCache.get(folder) || null;
    for (const s of cwd ? [] : stats.slice(0, FILES_TRIED)) if ((cwd = await cwdOf(s.file))) break;
    if (!cwd) continue;
    cwdCache.set(folder, cwd);
    out.push({ dir: cwd, lastMs: stats[0].ms });
  }
  return out;
}

/**
 * Every folder of every agent's history, canonical → newest activity (ms). Options (for tests): claudeRoot, agyHome,
 * hermes (false = skip), deadline.
 */
export async function historyFolders(opts = {}) {
  const deadline = opts.deadline ?? Date.now() + 10_000;
  const all = [];
  try {
    all.push(...(await claudeFolders(opts.claudeRoot ?? claudeProjectsRoot(), deadline)));
  } catch {}
  if (opts.hermes !== false) {
    try {
      all.push(...hermesFolders());
    } catch {}
  }
  try {
    all.push(...agyFolders(opts.agyHome ?? agyHome()));
  } catch {}
  const m = new Map();
  for (const { dir, lastMs } of all) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) continue;
    const d = canon(dir);
    m.set(d, Math.max(m.get(d) || 0, lastMs || 0));
  }
  return m;
}

const inside = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * Why a folder from the history is not a project (null = it is one): outside the home folder, temporary, hidden or
 * inside a hidden folder (~/.claude, a .claude/worktrees/ checkout, ~/.domek…), node_modules, domek.sh's own
 * folders, or gone. dir must be canonical. opts: home (default os.homedir()), tempRoots.
 */
export function folderSkipReason(dir, opts = {}) {
  const home = canon(opts.home ?? os.homedir());
  if (!inside(dir, home)) return 'outside-home';
  for (const t of opts.tempRoots ?? [...TEMP_ROOTS, os.tmpdir(), canon(os.tmpdir())]) {
    if (inside(dir, t) && !inside(home, t)) return 'temp';
  }
  const parts = path.relative(home, dir).split(path.sep).filter(Boolean);
  if (parts.some((s) => s.startsWith('.'))) return 'hidden';
  if (parts.includes('node_modules')) return 'node_modules';
  // ~/Library (app data, iCloud Drive's Mobile Documents…) and ~/Downloads – a git repository there still counts
  if ((parts[0] === 'Library' || parts[0] === 'Downloads') && !fs.existsSync(path.join(dir, '.git'))) return parts[0] === 'Library' ? 'library' : 'downloads';
  for (const own of [resolveHome(), outboxHome()]) if (inside(dir, canon(own))) return 'zeno';
  try {
    if (!fs.statSync(dir).isDirectory()) return 'missing';
  } catch {
    return 'missing';
  }
  return null;
}

/**
 * the project a folder from the history belongs to – a subfolder is not a project of its own. Walking up from
 * the cwd towards the home folder: the nearest folder in `known` (registered or hidden projects) or with a .git (a .git
 * FILE = a worktree / submodule – its own root); the cwd itself when neither is on the way. The home folder is never
 * picked for a folder below it (it is on the list as itself, not as the parent of everything). dir must be canonical.
 */
export function projectRootOf(dir, { known = new Set(), home = os.homedir() } = {}) {
  const h = canon(home);
  let cur = dir;
  for (let i = 0; i < 64; i++) {
    if (cur === h && cur !== dir) break;
    if (known.has(cur) || fs.existsSync(path.join(cur, '.git'))) return cur;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return dir;
}

// ---------- the newest activity per folder (<home>/history-activity.json) ----------

const MAX_KEPT = 5000;
const activityFile = () => path.join(homeDir(), 'history-activity.json');
let memo = null; // { file, key, map, checkedAt }

/**
 * The saved times: a Map; no file yet → empty. 122: a failed read (EACCES, EMFILE, a damaged file…) → null with
 * { broken: true } for a file that reads but does not parse – the callers keep what they had instead of an empty map.
 */
function readActivity() {
  let text;
  try {
    text = fs.readFileSync(activityFile(), 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? new Map() : null;
  }
  try {
    const d = JSON.parse(text);
    return new Map(Object.entries(d?.dirs && typeof d.dirs === 'object' ? d.dirs : {}).filter(([, v]) => Number.isFinite(v)));
  } catch {
    return BROKEN;
  }
}
const BROKEN = Object.freeze(new Map());

/** Merges a scan's folders into the file (a scan cut short by its deadline never drops what an earlier one saw). */
export function saveHistoryActivity(found) {
  const file = activityFile();
  // several processes scan the history – the merge is done under a lock, so one never drops another's times
  withFileLock(file, () => {
    let m = readActivity();
    if (!m) return; // unreadable now – writing only this scan's folders would drop the others (the next scan saves)
    if (m === BROKEN) m = new Map(); // a damaged file is replaced
    for (const [d, ms] of found) if (ms > (m.get(d) || 0)) m.set(d, ms);
    const entries = [...m].sort((a, b) => b[1] - a[1]).slice(0, MAX_KEPT);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), dirs: Object.fromEntries(entries) }) + '\n');
    fs.renameSync(tmp, file);
  });
  memo = null;
}

/** The newest agent activity in the folder seen by the last history scan (ms, 0 = none) – cheap, cached for 3 s. */
export function historyLastMs(dir, now = Date.now()) {
  const file = activityFile();
  if (!memo || memo.file !== file || now - memo.checkedAt > 3000) {
    let key = '-';
    let failed = false;
    try {
      const st = fs.statSync(file);
      key = `${st.mtimeMs}:${st.size}`;
    } catch (e) {
      failed = e.code !== 'ENOENT';
    }
    const same = memo && memo.file === file;
    if (!same || memo.key !== key) {
      let map = failed ? null : key === '-' ? new Map() : readActivity();
      if (map === BROKEN && same) map = null; // a damaged file: the last good times stay until a scan writes it again
      // a read that failed keeps the last map (an empty one would drop projects from the short list for a while);
      // its key is not remembered, so the next check reads again
      if (map) memo = { file, key, map, checkedAt: now };
      else memo = { file, key: same ? memo.key : null, map: same ? memo.map : new Map(), checkedAt: now };
    } else memo.checkedAt = now;
  }
  return memo.map.get(dir) || 0;
}
