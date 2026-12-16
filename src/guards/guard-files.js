// the real protection of the agent's files in automation runs of Claude Code. Deny rules and the hook
// (src/run-settings.js, src/guard-commands.js) stop the plain routes; anything else (python, cp from a script…) is
// undone here: before each leg of a run the files are copied to ~/.domek/run-guard/<runId>/, after it every
// changed, deleted or new one is put back, the run's version kept in ~/.domek/guard-backups/<runId>/ and the run
// marked ("restored CLAUDE.md changed by the run").
// Guarded, per root (the project and the task's cwd): domek.json (zenobot.json, cc-scheduler.json), AGENTS.md, CLAUDE.md,
// CLAUDE.local.md, .mcp.json, .claude/settings.json, .claude/settings.local.json and the whole .agents/ tree.
// ~/.domek is not restored (domek.sh itself writes there during a run) – only the deny rules and the hook guard it.
// Never follows a symlink: links are recorded as links, a planted link is removed before a file is written back.
// domek.json changed through domek.sh (a form, auto-pause – the approval moved with it) is kept.
// Off for allowAgentFiles: true, other agents (Hermes: e2) and sessions.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { homeDir, privateDir, projectApproval } from '../core/registry.js';
import { AGENT_FILE_NAMES, AGENT_DIR_NAMES } from './guard-commands.js';
import { CONFIG_NAMES } from '../core/brand.js';
import { guardRoots, takeGuardLog } from './run-settings.js';

const MAX_FILE = 1024 * 1024;
const MAX_TREE_ENTRIES = 1000;
const MAX_TOTAL = 16 * 1024 * 1024;
const RUN_ID_RE = /^[\w-][\w.-]*$/;
const CONFIG_FILES = new Set(CONFIG_NAMES);

export function guardFilesEnabled(run) {
  return !!run && run.agent === 'claude' && run.kind !== 'session' && run.allowAgentFiles !== true && RUN_ID_RE.test(String(run.id || ''));
}
const snapDir = (runId) => path.join(homeDir(), 'run-guard', runId);
export const backupDir = (runId) => path.join(homeDir(), 'guard-backups', runId);

function lstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** The state of one path: none | file (sha, mode) | link (target) | dir | big. */
function stateOf(p, blobs = null, budget = null) {
  const st = lstat(p);
  if (!st) return { type: 'none' };
  if (st.isSymbolicLink()) {
    try {
      return { type: 'link', target: fs.readlinkSync(p) };
    } catch {
      return { type: 'big' };
    }
  }
  if (st.isDirectory()) return { type: 'dir' };
  if (!st.isFile() || st.size > MAX_FILE) return { type: 'big' };
  let buf;
  try {
    buf = fs.readFileSync(p);
  } catch {
    return { type: 'big' };
  }
  const h = sha(buf);
  if (blobs) {
    if (budget) {
      budget.total += buf.length;
      if (budget.total > MAX_TOTAL) return { type: 'big' };
    }
    const b = path.join(blobs, h);
    if (!fs.existsSync(b)) fs.writeFileSync(b, buf, { mode: 0o600 });
  }
  return { type: 'file', sha: h, mode: st.mode & 0o777 };
}

/** All entries of a tree (relative paths, no following of links) – null when too big to guard. */
function walk(dir) {
  const out = [];
  const st = lstat(dir);
  if (!st || !st.isDirectory()) return out;
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    let names = [];
    try {
      names = fs.readdirSync(path.join(dir, rel));
    } catch {
      continue;
    }
    for (const n of names) {
      const r = rel ? path.join(rel, n) : n;
      out.push(r);
      if (out.length > MAX_TREE_ENTRIES) return null;
      const s = lstat(path.join(dir, r));
      if (s && s.isDirectory() && !s.isSymbolicLink()) stack.push(r);
    }
  }
  return out;
}

/** Paths guarded for these roots: { abs → { root, rel } } plus the trees (abs of each .agents). */
function guardedPaths(roots) {
  const files = new Map();
  const trees = [];
  for (const root of roots) {
    for (const f of AGENT_FILE_NAMES) files.set(path.join(root, f), { root, rel: f });
    for (const d of AGENT_DIR_NAMES) trees.push({ root, rel: d, abs: path.join(root, d) });
  }
  return { files, trees };
}

/** Before a leg of the run: copies of the agent files (never throws). → true when a snapshot was taken. */
export function snapshotAgentFiles(projectDir, run) {
  if (!guardFilesEnabled(run)) return false;
  try {
    const dir = snapDir(run.id);
    fs.rmSync(dir, { recursive: true, force: true });
    const blobs = path.join(privateDir(dir), 'blobs');
    privateDir(blobs);
    const roots = guardRoots(projectDir, run);
    const { files, trees } = guardedPaths(roots);
    const budget = { total: 0 };
    const entries = {};
    for (const [abs] of files) entries[abs] = stateOf(abs, blobs, budget);
    const treeList = [];
    for (const t of trees) {
      if (treeList.some((x) => x.abs === t.abs)) continue;
      const list = walk(t.abs);
      if (list === null) {
        treeList.push({ ...t, skip: true });
        continue;
      }
      entries[t.abs] = stateOf(t.abs);
      for (const r of list) entries[path.join(t.abs, r)] = stateOf(path.join(t.abs, r), blobs, budget);
      treeList.push(t);
    }
    fs.writeFileSync(path.join(dir, 'snapshot.json'), JSON.stringify({ roots, trees: treeList, entries, at: new Date().toISOString() }), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

const same = (a, b) => a.type === b.type && (a.type !== 'file' || (a.sha === b.sha && a.mode === b.mode)) && (a.type !== 'link' || a.target === b.target);

/** Makes every folder from the root down to p's parent a real folder (a planted link on the way is removed). */
function safeParents(root, p) {
  const rel = path.relative(root, path.dirname(p));
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('outside the root');
  let cur = root;
  for (const part of rel ? rel.split(path.sep) : []) {
    cur = path.join(cur, part);
    const st = lstat(cur);
    if (st && st.isDirectory() && !st.isSymbolicLink()) continue;
    if (st) fs.rmSync(cur, { force: true }); // a file or a link where a folder was
    fs.mkdirSync(cur);
  }
}

/** Moves what the run left at p into the backup folder (so nothing is lost). */
function keepRunVersion(runId, p, label) {
  const st = lstat(p);
  if (!st) return;
  const dest = path.join(backupDir(runId), label);
  privateDir(path.dirname(dest));
  try {
    if (st.isSymbolicLink()) fs.writeFileSync(`${dest}.symlink`, fs.readlinkSync(p));
    else if (st.isFile()) fs.copyFileSync(p, dest);
    else if (st.isDirectory()) fs.cpSync(p, dest, { recursive: true, verbatimSymlinks: true });
  } catch {}
}

function putBack(root, p, before, blobs) {
  safeParents(root, p);
  const now = lstat(p);
  if (before.type === 'dir') {
    if (now && !(now.isDirectory() && !now.isSymbolicLink())) fs.rmSync(p, { force: true });
    if (!lstat(p)) fs.mkdirSync(p);
    return;
  }
  if (now && now.isDirectory() && !now.isSymbolicLink()) fs.rmSync(p, { recursive: true, force: true });
  if (before.type === 'none') {
    if (now) fs.rmSync(p, { force: true });
    return;
  }
  if (before.type === 'link') {
    if (lstat(p)) fs.rmSync(p, { force: true });
    fs.symlinkSync(before.target, p);
    return;
  }
  // a file: written next to it and renamed over it – rename replaces a link itself, never its target
  const tmp = path.join(path.dirname(p), `.${path.basename(p)}.domek-${randomUUID().slice(0, 8)}.tmp`);
  fs.writeFileSync(tmp, fs.readFileSync(path.join(blobs, before.sha)), { mode: before.mode || 0o644 });
  fs.chmodSync(tmp, before.mode || 0o644);
  fs.renameSync(tmp, p);
}

function configApproved(projectDir, p) {
  try {
    const c = JSON.parse(fs.readFileSync(p, 'utf8'));
    return projectApproval(projectDir, c).approved === true;
  } catch {
    return false;
  }
}

/**
 * After a leg: puts back what the run changed → messages (["restored CLAUDE.md changed by the run", …]).
 * The snapshot is dropped. Never throws.
 */
export function restoreAgentFiles(projectDir, run) {
  if (!guardFilesEnabled(run)) return [];
  const dir = snapDir(run.id);
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8'));
  } catch {
    return [];
  }
  const blobs = path.join(dir, 'blobs');
  const msgs = [];
  try {
    const roots = snap.roots || [];
    const label = (abs) => {
      const r = roots.find((x) => abs === x || abs.startsWith(x + path.sep));
      return r ? path.relative(r, abs) : abs;
    };
    const rootOf = (abs) => roots.find((x) => abs.startsWith(x + path.sep)) || path.dirname(abs);
    const before = snap.entries || {};
    const all = new Map(Object.entries(before));
    for (const t of snap.trees || []) {
      if (t.skip) continue;
      for (const r of walk(t.abs) || []) {
        const abs = path.join(t.abs, r);
        if (!all.has(abs)) all.set(abs, { type: 'none' });
      }
      if (!all.has(t.abs)) all.set(t.abs, { type: 'none' });
    }
    // files first (top-down), then removal of new folders (bottom-up)
    const paths = [...all.keys()].sort();
    const newDirs = [];
    for (const abs of paths) {
      const b = all.get(abs);
      if (b.type === 'big') continue;
      const now = stateOf(abs); // grown past the size limit counts as changed
      if (same(b, now)) continue;
      if (b.type === 'none' && now.type === 'dir') {
        newDirs.push(abs);
        continue;
      }
      if (b.type === 'dir' && now.type === 'dir') continue;
      const rel = label(abs);
      if (CONFIG_FILES.has(path.basename(abs)) && now.type === 'file' && configApproved(projectDir, abs)) continue;
      try {
        keepRunVersion(run.id, abs, rel);
        putBack(rootOf(abs), abs, b, blobs);
        if (b.type === 'dir') continue;
        msgs.push(b.type === 'none' ? `removed ${rel} created by the run` : now.type === 'none' ? `restored ${rel} deleted by the run` : `restored ${rel} changed by the run`);
      } catch (e) {
        msgs.push(`could not restore ${rel}: ${String(e?.message || e).slice(0, 120)}`);
      }
    }
    for (const abs of newDirs.sort().reverse()) {
      try {
        fs.rmdirSync(abs); // empty once its new files went; anything left (too big to guard) stays
      } catch {}
    }
  } catch (e) {
    msgs.push(`could not check the agent files: ${String(e?.message || e).slice(0, 120)}`);
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
  return msgs;
}

/** 095, before a leg of an automation run (src/runner.js launch). */
export function guardBefore(projectDir, run) {
  try {
    snapshotAgentFiles(projectDir, run);
  } catch {}
}

/**
 * 095, after a leg: what the night guards blocked (hook log) + the restore of the agent files → run.guardWarnings
 * (kept across legs; shown in the run, its verdict and the review). Call before the run's settings are cleared.
 */
export function guardAfter(projectDir, run) {
  if (!run || run.agent !== 'claude' || run.kind === 'session') return;
  const add = [];
  try {
    for (const e of takeGuardLog(run.id)) add.push(`blocked: ${e.label}`);
  } catch {}
  try {
    const restored = restoreAgentFiles(projectDir, run);
    add.push(...restored);
    if (restored.some((m) => !m.startsWith('could not'))) add.push(`the run's versions are kept in ~/.domek/guard-backups/${run.id}/`);
  } catch {}
  // kept in a file too: the run can be closed by two processes (its starter and listRuns) – both end with every mark
  const marksFile = path.join(homeDir(), 'run-guard', `${run.id}.marks.json`);
  let kept = [];
  try {
    kept = JSON.parse(fs.readFileSync(marksFile, 'utf8'));
  } catch {}
  if (!Array.isArray(kept)) kept = [];
  const prev = Array.isArray(run.guardWarnings) ? run.guardWarnings : [];
  const all = [...new Set([...prev, ...kept.map(String), ...add])].slice(0, 50);
  if (!all.length) return;
  run.guardWarnings = all;
  if (add.length) {
    try {
      privateDir(path.dirname(marksFile));
      fs.writeFileSync(marksFile, JSON.stringify(all), { mode: 0o600 });
    } catch {}
  }
}
