// Global search for folders with domek.json – regardless of where domek was started.
//   1) Spotlight (mdfind) – whole disk, instant (macOS),
//   2) directory walk (home dir by default, depth 5) – catches what Spotlight doesn't index.
// Found folders are added to the registry; folders hidden by the user (x) are ignored.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CONFIG_NAMES } from './brand.js';
import { globalConfig, listProjects, registerProject, registerHistoryProjects, unregisterProject, ignoredProjects, canon } from './registry.js';
import { historyFolders, folderSkipReason, saveHistoryActivity, projectRootOf } from '../sessions/history-folders.js';
import { envVar } from './brand.js';

/** Folder names never walked (also by the folder search, src/dirsearch.js). */
export const SKIP = new Set([
  'node_modules', 'Library', 'Applications', 'Pictures', 'Movies', 'Music', 'dist', 'build', 'out', 'target',
  'vendor', 'Pods', 'DerivedData', 'venv', '__pycache__', 'coverage', 'tmp', 'temp',
]);

/**
 * Runs `mdfind <args>` (macOS Spotlight, no shell) and resolves with the output lines; [] elsewhere, on error
 * or when nothing is found. Killed after timeoutMs; at most maxBytes of output are kept.
 */
export function mdfind(args, { timeoutMs = 8000, maxBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin') return resolve([]);
    let out = '';
    let child;
    try {
      child = spawn('mdfind', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve([]);
    }
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => {
      if (out.length < maxBytes) out += d;
      else child.kill();
    });
    child.on('error', () => {
      clearTimeout(t);
      resolve([]);
    });
    child.on('close', () => {
      clearTimeout(t);
      resolve(out.split('\n').filter(Boolean));
    });
  });
}

const spotlight = (name, timeoutMs = 8000) => mdfind(['-name', name], { timeoutMs }).then((l) => l.filter((p) => path.basename(p) === name));

async function walk(roots, maxDepth, deadline) {
  const found = [];
  const queue = roots.map((r) => [path.resolve(r.replace(/^~(?=\/|$)/, os.homedir())), 0]);
  while (queue.length && Date.now() < deadline) {
    const [dir, depth] = queue.shift();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isFile() && CONFIG_NAMES.includes(e.name)) found.push(path.join(dir, e.name));
      else if (e.isDirectory() && depth < maxDepth && !e.name.startsWith('.') && !SKIP.has(e.name)) {
        queue.push([path.join(dir, e.name), depth + 1]);
      }
    }
  }
  return found;
}

/** Whether the file looks like our config (an object with a "schedules" array). */
function isOurConfig(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    return c && typeof c === 'object' && Array.isArray(c.schedules);
  } catch {
    return false;
  }
}

/**
 * Finds folders with domek.json and adds new ones to the registry. Returns the newly added ones.
 * Options (also in ~/.domek/config.json): scanRoots (default [~]), scanDepth (5), spotlight (true).
 */
export async function discoverProjects(opts = {}) {
  if (envVar('NO_DISCOVERY') && !opts.force) return [];
  const g = globalConfig();
  const roots = opts.roots ?? g.scanRoots ?? [os.homedir()];
  const depth = opts.depth ?? g.scanDepth ?? 5;
  const useSpotlight = opts.spotlight ?? g.spotlight ?? true;
  const deadline = Date.now() + (opts.timeoutMs ?? 15000);
  const [a, b] = await Promise.all([useSpotlight ? Promise.all(CONFIG_NAMES.map((n) => spotlight(n))).then((l) => l.flat()) : [], opts.walk === false ? [] : walk(roots, depth, deadline)]);
  const known = new Set(listProjects());
  const ignored = new Set(ignoredProjects());
  const added = [];
  for (const file of new Set([...a, ...b])) {
    const dir = canon(path.dirname(file));
    if (known.has(dir) || ignored.has(dir) || file.includes(`${path.sep}node_modules${path.sep}`) || file.includes('/.Trash/')) continue;
    if (!isOurConfig(file)) continue;
    if (registerProject(dir, { explicit: false })) added.push(dir);
    known.add(dir);
  }
  // the folders the agents worked in (Claude Code, Hermes, Antigravity) – a project needs no config file.
  // history: true = now (Rescan, domek list), "auto" = at most every HISTORY_EVERY_MS (the hub's minute timer).
  if (opts.history === true || (opts.history === 'auto' && Date.now() - lastHistoryAt >= HISTORY_EVERY_MS)) {
    lastHistoryAt = Date.now();
    try {
      const found = await historyFolders({ ...(opts.historyOpts || {}), deadline: Date.now() + (opts.historyTimeoutMs ?? 10_000) });
      // a subfolder belongs to its project – the nearest registered / hidden one or git root above the cwd
      // (projectRootOf); parents first, so a folder with no git above it groups the history folders below it
      const ok = new Map();
      const owners = new Set([...known, ...ignored]);
      const fresh = [];
      for (const [dir, ms] of [...found].sort((x, y) => x[0].length - y[0].length)) {
        const root = projectRootOf(dir, { known: owners, home: opts.home });
        if (folderSkipReason(root, { home: opts.home })) continue;
        ok.set(root, Math.max(ok.get(root) || 0, ms || 0));
        if (known.has(root) || ignored.has(root)) continue;
        fresh.push(root);
        known.add(root);
        owners.add(root);
      }
      // one write for the whole scan (under the registry's lock, merged into the list as it is then)
      added.push(...registerHistoryProjects(fresh));
      saveHistoryActivity(ok);
    } catch {}
  }
  // a project needs no file – only a folder that is gone (deleted, moved) drops off the list
  for (const dir of listProjects()) {
    if (!isDir(dir)) unregisterProject(dir, { ignore: false, auto: true }); // auto – an older process leaves it
  }
  return added;
}

const HISTORY_EVERY_MS = 5 * 60 * 1000;
let lastHistoryAt = 0;
const isDir = (d) => {
  try {
    return fs.statSync(d).isDirectory();
  } catch (e) {
    return e.code !== 'ENOENT' && e.code !== 'ENOTDIR'; // unreadable (EACCES, a sleeping drive): kept
  }
};
