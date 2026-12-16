// Migration from the old names to domek.sh – automatic, idempotent, synchronous. Three generations of old names:
// Zeno Blue (.zenoblue, zenoblue.json), Zeno Bot (.zenobot, zenobot.json) and, before it, cc-scheduler (.cc-scheduler,
// cc-scheduler.json); the newest old folder that really exists is the one moved, so the chain
// .cc-scheduler → .zenobot → .zenoblue → .domek works from any state.
//
// Per-user folder: ~/.zenoblue (or ~/.zenobot, ~/.cc-scheduler) → ~/.domek, on the first homeDir() call of a process
// (only when no $DOMEK_HOME / $ZENOBLUE_HOME / $ZENOBOT_HOME / $CCS_HOME is set). The outboxes next to it
// (~/.zenoblue-outbox, 112) move the same way to ~/.domek-outbox. Steps, under a lock (~/.domek.migrating, mkdir = atomic)
// so two processes starting at once (serve + daemon) don't both move it:
//   1. the old background daemon (pid in <old folder>/daemon.pid) is stopped – it would keep writing there;
//   2. rename (on another device: copy into a temp folder next to it, rename that, only then delete the old one);
//   3. the old path becomes a symlink → .domek; other old names that were symlinks to it (~/.zenobot and
//      ~/.cc-scheduler → .zenoblue after the earlier renames) are pointed straight at .domek too. Why a symlink and not a note file: the
//      app installed by install.sh lives in <old folder>/app (PATH links, a launchd plist, a systemd unit and old
//      processes still point there) – with the symlink all of them keep working, and writes of a still-running old
//      process land in the new folder instead of recreating a stale copy. It can be deleted by hand once nothing
//      uses it.
// If the move fails (permissions…), the old folder stays in use – everything is still read from and written to it.
//
// Project folder: zenoblue.json / zenobot.json / cc-scheduler.json → domek.json and .zenoblue/ / .zenobot/ /
// .cc-scheduler/ → .domek/ (and an old zenoblue.json in ~/.domek/projects/<slug>-<hash>/ → domek.json there) – when
// the new version actually uses the project (its engine starts, or it writes there), never on a plain read and never
// in findProjectDir. Skipped (and retried a minute later) while the schedule lock in an old data folder belongs to
// another live process: that is an old-version process, and moving the files under it would make it treat the project
// as removed. Until a project is migrated, the old names are read (projectConfigPath / projectDataPath).
//
// Stored project-relative names of data files (".zenoblue/uploads/…" in history and chats) still resolve: canonicalRel
// maps an old data-folder name to the current one.
//
// Contents need no rewriting: the files keep project paths and ids, never paths of the data folders (checked on a
// layout made by the old version); approvals/<chat>/mcp.json is rewritten before every chat message anyway.
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { envVar, CMD, CONFIG_NAME, LEGACY_CONFIG_NAMES, PROJECT_DIR, PROJECT_DIRS, LEGACY_PROJECT_DIRS, HOME_DIR_NAME, LEGACY_HOME_DIR_NAMES, PROCESS_RE } from './brand.js';

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const lexists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
/** A real directory (not a symlink to one). */
const isRealDir = (p) => {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const commandOf = (pid) => {
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** Messages of this process's migrations (also appended to <home>/migration.log). */
export const migrationNotes = [];
function note(home, msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  migrationNotes.push(line);
  try {
    fs.appendFileSync(path.join(home, 'migration.log'), line + '\n');
  } catch {}
}

// ---- per-user folder ----

export const LOCK_STALE_MS = 2 * 60 * 1000;

/** mkdir lock; a lock older than LOCK_STALE_MS (crashed process) is taken over. */
function takeLock(lock) {
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(lock);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = 0;
      try {
        age = Date.now() - fs.statSync(lock).mtimeMs;
      } catch {
        continue; // released in the meantime
      }
      if (age < LOCK_STALE_MS) return false;
      try {
        fs.rmdirSync(lock);
      } catch {}
    }
  }
  return false;
}

/** Stops the daemon of the old version (it keeps its pid in the old folder). Returns its pid or null. */
function stopLegacyDaemon(legacy, { waitMs = 5000 } = {}) {
  let pid;
  try {
    pid = Number(fs.readFileSync(path.join(legacy, 'daemon.pid'), 'utf8').trim());
  } catch {
    return null;
  }
  if (!alive(pid) || pid === process.pid) return null;
  const cmd = commandOf(pid);
  if (cmd !== null && !PROCESS_RE.test(cmd)) return null; // the pid was reused by something else
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return null;
  }
  for (let t = 0; t < waitMs && alive(pid); t += 100) sleep(100);
  return pid;
}

/** The newest old folder that is a real directory (not a symlink), or null. */
const firstRealDir = (list) => list.find(isRealDir) || null;

/** Points old-name symlinks that led to `from` (e.g. ~/.cc-scheduler → .zenobot) straight at `home`. */
function retargetLinks(home, from, others) {
  for (const p of others) {
    if (p === from) continue;
    let target;
    try {
      target = fs.readlinkSync(p);
    } catch {
      continue; // not a symlink (or missing)
    }
    if (path.resolve(path.dirname(p), target) !== from) continue;
    try {
      fs.unlinkSync(p);
      fs.symlinkSync(path.relative(path.dirname(p), home) || '.', p);
    } catch {}
  }
}

/**
 * Moves the newest old folder of `legacy` (a path or a list, newest first) to `home` if only an old one exists.
 * Returns 'moved' | 'present' | 'nothing' | 'waited'. Throws when the move itself fails (the caller falls back).
 */
export function migrateHome(home, legacy, { lockWaitMs = 30000, daemonWaitMs = 5000, logHome = home } = {}) {
  const list = Array.isArray(legacy) ? legacy : [legacy];
  if (lexists(home)) return 'present';
  if (!firstRealDir(list)) return 'nothing'; // nothing to move, or already symlinks
  const lock = `${home}.migrating`;
  if (!takeLock(lock)) {
    // another process is moving it right now – wait until it is done
    for (let t = 0; t < lockWaitMs && lexists(lock) && !lexists(home); t += 100) sleep(100);
    return 'waited';
  }
  try {
    const from = firstRealDir(list);
    if (lexists(home) || !from) return 'present'; // finished by another process between the checks
    const stopped = stopLegacyDaemon(from, { waitMs: daemonWaitMs });
    try {
      fs.renameSync(from, home);
    } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      const tmp = `${home}.tmp-${process.pid}`;
      fs.cpSync(from, tmp, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      fs.renameSync(tmp, home);
      fs.rmSync(from, { recursive: true, force: true });
    }
    let linked = true;
    try {
      fs.symlinkSync(path.relative(path.dirname(from), home), from); // relative: survives moving the whole home folder
    } catch {
      linked = false;
    }
    retargetLinks(home, from, list);
    note(logHome, `moved ${from} → ${home}${linked ? ` (the old path is now a symlink to it)` : ''}`);
    if (stopped) note(logHome, `stopped the daemon of the old version (pid ${stopped}) before moving – it starts again with ${CMD} (or: ${CMD} daemon --background)`);
    return 'moved';
  } finally {
    try {
      fs.rmdirSync(lock);
    } catch {}
  }
}

const homeTried = new Set();
const realOr = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * The per-user folder: $DOMEK_HOME (or an old $ZENOBLUE_HOME / $ZENOBOT_HOME / $CCS_HOME), else ~/.domek (moved
 * from ~/.zenoblue, ~/.zenobot or ~/.cc-scheduler on first use, the outboxes ~/.zenoblue-outbox → ~/.domek-outbox too). The path is not cached (tests change the environment); only the migration attempt
 * is, per path.
 */
export function resolveHome() {
  const fromEnv = envVar('HOME');
  if (fromEnv) return fromEnv;
  const base = os.homedir();
  const home = path.join(base, HOME_DIR_NAME);
  const legacy = LEGACY_HOME_DIR_NAMES.map((n) => path.join(base, n));
  // safety net: a test run (node --test) never moves a real home folder – only a temporary $HOME of the test itself
  const testRun = !!process.env.NODE_TEST_CONTEXT && !realOr(base).startsWith(realOr(os.tmpdir()) + path.sep);
  if (!homeTried.has(home) && !testRun) {
    homeTried.add(home);
    try {
      migrateHome(home, legacy);
    } catch (e) {
      migrationNotes.push(`could not move ${firstRealDir(legacy)} → ${home}: ${e.message} – the old folder stays in use`);
    }
    // the outboxes next to the home folder (only the Zeno Blue one existed: 112 came after the earlier renames)
    if (lexists(home)) {
      const ob = outboxHome(home);
      const oldOb = legacy.map((l) => outboxHome(l));
      try {
        migrateHome(ob, oldOb, { logHome: home });
      } catch (e) {
        migrationNotes.push(`could not move ${firstRealDir(oldOb)} → ${ob}: ${e.message}`);
      }
    }
  }
  if (!lexists(home)) return firstRealDir(legacy) || home;
  return home;
}

// ---- project folders ----

// adding a folder writes nothing into it. The project's config (automations) and its runtime data live in
// ~/.zenoblue/projects/<slug>-<hash>/ (zenoblue.json, runs/, state.json, lock…), where <hash> is taken from the
// canonical path of the folder. A zenoblue.json in the project folder itself (only on request: `zenoblue init
// --in-project`, `zenoblue location project`; or one from before 112, or one committed to the repo) wins over the
// outside one. Likewise an existing .zenoblue/ (or old .zenobot/ / .cc-scheduler/) in the project stays the data
// folder; nothing is moved automatically. Where things are follows from the disk only – no registry field.

const PROJECTS_SUBDIR = 'projects';
const extCache = new Map(); // `${home}|${dir}` → external folder (only when realpath worked)
const projectSlug = (abs) =>
  path
    .basename(abs)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'project';

/** ~/.zenoblue/projects/<slug>-<hash of the canonical path>/ of a project folder. No side effects. */
export function externalProjectDir(dir) {
  const home = resolveHome();
  const key = `${home}|${dir}`;
  const hit = extCache.get(key);
  if (hit) return hit;
  let abs;
  let real = true;
  try {
    abs = fs.realpathSync.native(path.resolve(dir));
  } catch {
    abs = path.resolve(dir);
    real = false;
  }
  const hash = crypto.createHash('sha256').update(abs).digest('hex').slice(0, 12);
  const p = path.join(home, PROJECTS_SUBDIR, `${projectSlug(abs)}-${hash}`);
  if (real) {
    if (extCache.size > 2000) extCache.clear();
    extCache.set(key, p);
  }
  return p;
}

/**
 * The outside config file of a project (it may not exist): domek.json, or an old zenoblue.json (…) in the same folder
 * while the project is not migrated yet (142: the default place since 112, so the Zeno Blue name is there too).
 */
export function externalConfigPath(dir) {
  const d = externalProjectDir(dir);
  const p = path.join(d, CONFIG_NAME);
  if (fs.existsSync(p)) return p;
  return LEGACY_CONFIG_NAMES.map((n) => path.join(d, n)).find((x) => fs.existsSync(x)) || p;
}

/** Creates the outside folder of a project (0700) with a project.json naming the folder (for people and cleanups). */
export function ensureExternalProjectDir(dir) {
  const d = externalProjectDir(dir);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const meta = path.join(d, 'project.json');
  if (!fs.existsSync(meta)) {
    try {
      fs.writeFileSync(meta, JSON.stringify({ path: path.resolve(dir), createdAt: new Date().toISOString() }, null, 2) + '\n');
    } catch {}
  }
  return d;
}

/** The config file in the project folder itself (zenoblue.json, else an old name), or null. No side effects. */
export function inProjectConfigPath(dir) {
  for (const n of [CONFIG_NAME, ...LEGACY_CONFIG_NAMES]) {
    const p = path.join(dir, n);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** True when the project's config lives in the project folder (zenoblue.json there, under any name). */
export const configInProject = (dir) => inProjectConfigPath(dir) !== null;

/**
 * The project's config file: zenoblue.json (or an old zenobot.json / cc-scheduler.json) in the folder, else the one in
 * ~/.zenoblue/projects/<slug>-<hash>/ (also for a project that has none yet). No side effects.
 */
export function projectConfigPath(dir) {
  return inProjectConfigPath(dir) || externalConfigPath(dir);
}

/** True if the FOLDER has a config file under any name (discovery: what a folder on disk says about itself). */
export const hasProjectConfig = (dir) => configInProject(dir);

/** True if the project has a config anywhere – in the folder or (for an existing folder) in ~/.zenoblue/projects/. */
export const projectConfigExists = (dir) => configInProject(dir) || (fs.existsSync(dir) && fs.existsSync(externalConfigPath(dir)));

/** The project's data folder: .zenoblue/ (or an old .zenobot/ / .cc-scheduler/) already in the project, else the outside one. No side effects. */
export function projectDataPath(dir) {
  const p = path.join(dir, PROJECT_DIR);
  const own = lexists(p) ? p : firstRealDir(LEGACY_PROJECT_DIRS.map((n) => path.join(dir, n)));
  if (!own) return externalProjectDir(dir);
  // a .zenoblue/ that shows up in the project later (a checkout, a copy) never moves the data of a project
  // that already keeps it outside – the outside folder wins once it holds data (more than its config / project.json)
  return externalHasData(dir) ? externalProjectDir(dir) : own;
}

// names that only runtime data creates (a .DS_Store, an editor backup or the config / project.json never count)
const EXT_DATA = new Set(['runs', 'state.json', 'lock', 'uploads', 'inputs', 'files', 'backup', 'journal.jsonl', 'journal-state.json']);
/** True when ~/.zenoblue/projects/<slug>-<hash>/ of a project holds runtime data (not only its config / project.json). */
export function externalHasData(dir) {
  try {
    return fs.readdirSync(externalProjectDir(dir)).some((n) => EXT_DATA.has(n));
  } catch {
    return false;
  }
}

/** True when the data folder is the project's own .zenoblue/ (or an old name) – it then gets a .gitignore. */
export const dataInProject = (dir) => path.resolve(path.dirname(projectDataPath(dir))) === path.resolve(dir);

// the outbox of a project with its data outside the project is NOT in ~/.zenoblue: every automation run of
// Claude has a deny rule Edit/Write(//~/.zenoblue/**) (src/run-settings.js) and Claude Code's deny always wins over
// --add-dir / allow (an allow cannot carve an exception out of a deny; a "!" carve-out is not reliable under "**"). So
// the outboxes go to a sibling folder ~/.zenoblue-outbox/<slug>-<hash>/<run|chat>/…, which the deny rule does not
// cover; the night guard (src/guard-commands.js) still protects that folder and lets a run write only its own outbox.

/** The root of the outside outboxes: <zeno home>-outbox (~/.zenoblue-outbox; next to a test's $ZENOBLUE_HOME). */
export const outboxHome = (home = resolveHome()) => `${path.resolve(home)}-outbox`;

/** The project's outbox folder (runs: <run>/, chats: <chat>/<turn>/): <data>/outbox in the project, else outside. */
export function projectOutboxPath(dir) {
  if (dataInProject(dir)) return path.join(projectDataPath(dir), 'outbox');
  return path.join(outboxHome(), path.basename(externalProjectDir(dir)));
}

const OUTBOX_REL = `${PROJECT_DIR}/outbox`;
const isOutboxRel = (rel) => rel === OUTBOX_REL || rel.startsWith(`${OUTBOX_REL}/`);

// files in the data folder (uploads, outbox, task files…) keep their project-relative name ".zenoblue/<sub>/…" in
// the API, the history and the UI wherever the folder really is – these two map that name to the disk and back.
const realOrNull = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};
const within = (p, d) => p === d || p.startsWith(d.endsWith(path.sep) ? d : d + path.sep);

/** The realpath of the project's data folder when it is OUTSIDE the project (null otherwise, or before it exists). */
export const outsideDataRoot = (dir) => (dataInProject(dir) ? null : realOrNull(projectDataPath(dir)));

/** The realpath of the project's outbox folder when the data is OUTSIDE the project (null otherwise, or before it exists). */
export const outsideOutboxRoot = (dir) => (dataInProject(dir) ? null : realOrNull(projectOutboxPath(dir)));

/** A realpath inside the project or its outside data / outbox folder → the project-relative name ("a/b", ".zenoblue/uploads/…"). */
export function projectRelPath(dir, real) {
  const ob = outsideOutboxRoot(dir);
  if (ob && within(real, ob)) return [OUTBOX_REL, ...path.relative(ob, real).split(path.sep)].filter(Boolean).join('/');
  const data = outsideDataRoot(dir);
  if (data && within(real, data)) return [PROJECT_DIR, ...path.relative(data, real).split(path.sep)].filter(Boolean).join('/');
  return path.relative(realOrNull(dir) || path.resolve(dir), real).split(path.sep).join('/');
}

/**
 * a stored project-relative name of a data file under an old data-folder name (".zenoblue/uploads/…" from before
 * the rename) → the same name under the folder in use: ".domek/…" (outside data, or the project's own .domek/), or the
 * project's own not yet migrated old folder. A name whose old folder really exists in the project is left alone.
 */
export function canonicalRel(dir, rel) {
  if (typeof rel !== 'string') return rel;
  const i = rel.indexOf('/');
  const seg = i < 0 ? rel : rel.slice(0, i);
  if (!PROJECT_DIRS.includes(seg)) return rel;
  // outside data: a data-folder name always meant the outside folder (a stray .zenoblue/ in the project changes nothing)
  if (!dataInProject(dir)) return seg === PROJECT_DIR ? rel : PROJECT_DIR + (i < 0 ? '' : rel.slice(i));
  const target = path.basename(projectDataPath(dir));
  if (seg === target || lexists(path.join(dir, seg))) return rel;
  return target + (i < 0 ? '' : rel.slice(i));
}

/** A clean project-relative name ("a/b", ".domek/…"; an old ".zenoblue/…" too) → the absolute path on disk (not resolved, not checked). */
export function projectAbsPath(dir, rel) {
  rel = canonicalRel(dir, rel);
  if ((rel === PROJECT_DIR || rel.startsWith(`${PROJECT_DIR}/`)) && !dataInProject(dir)) {
    if (isOutboxRel(rel)) return path.join(projectOutboxPath(dir), rel.slice(OUTBOX_REL.length + 1));
    return path.join(projectDataPath(dir), rel.slice(PROJECT_DIR.length + 1));
  }
  return path.join(dir, rel);
}

/** The outside folder a ".zenoblue/…" name lives under (the outbox root or the data folder), realpath; null in-project. */
export function outsideRootFor(dir, rel) {
  if (dataInProject(dir)) return null;
  rel = canonicalRel(dir, rel);
  return isOutboxRel(rel) ? realOrNull(projectOutboxPath(dir)) : outsideDataRoot(dir);
}

/** True when a realpath is inside the project folder or inside its outside data / outbox folder. */
export function insideProjectOrData(dir, real) {
  const root = realOrNull(dir);
  if (root && within(real, root)) return true;
  const data = outsideDataRoot(dir);
  if (data && within(real, data)) return true;
  const ob = outsideOutboxRoot(dir);
  return !!ob && within(real, ob);
}

/** The old data folders of a project (they may not exist), newest first. */
export const legacyDataPaths = (dir) => LEGACY_PROJECT_DIRS.map((n) => path.join(dir, n));

const LEGACY_LOCK_FRESH_MS = 60 * 1000;
/** The schedule lock in an old data folder that belongs to another live process (an old version still running), or null. */
export function busyLegacyLock(dir) {
  for (const d of legacyDataPaths(dir)) {
    const l = busyLock(path.join(d, 'lock'));
    if (l) return l;
  }
  return null;
}
/** A schedule lock file held by another live process with a fresh heartbeat, or null. */
function busyLock(file) {
  const l = readJson(file);
  if (!l || l.pid === process.pid || !alive(l.pid)) return null;
  return Date.now() - Date.parse(l.heartbeat || l.since || 0) < LEGACY_LOCK_FRESH_MS ? l : null;
}
/** True if an old-version process still holds the schedule lock of the project (see busyLegacyLock). */
export const legacyLockBusy = (dir) => busyLegacyLock(dir) !== null;

export const PROJECT_RETRY_MS = 60 * 1000;
const projectTried = new Map(); // dir → true (done) | time of a failed/deferred attempt

/** Renames the old config file and data folder of a project (see the top of the file). Returns true when done. */
export function migrateProject(dir) {
  const last = projectTried.get(dir);
  if (last === true) return true;
  if (last && Date.now() - last < PROJECT_RETRY_MS) return false;
  const cfg = path.join(dir, CONFIG_NAME);
  const oldCfg = fs.existsSync(cfg) ? null : LEGACY_CONFIG_NAMES.map((n) => path.join(dir, n)).find((p) => fs.existsSync(p)) || null;
  const data = path.join(dir, PROJECT_DIR);
  const oldData = lexists(data) ? null : firstRealDir(legacyDataPaths(dir));
  // an old config name in ~/.domek/projects/<slug>-<hash>/ (the Zeno Blue zenoblue.json there)
  const extDir = externalProjectDir(dir);
  const extCfg = path.join(extDir, CONFIG_NAME);
  const oldExtCfg = fs.existsSync(extCfg) ? null : LEGACY_CONFIG_NAMES.map((n) => path.join(extDir, n)).find((p) => fs.existsSync(p)) || null;
  if (!oldCfg && !oldData && !oldExtCfg) {
    projectTried.set(dir, true);
    return true;
  }
  // an old-version process still runs the project: its lock in an old data folder, or (outside data, the folder is
  // shared through the ~/.zenoblue symlink) a fresh lock of another live process in the outside folder
  if (legacyLockBusy(dir) || busyLock(path.join(extDir, 'lock'))) {
    projectTried.set(dir, Date.now());
    return false;
  }
  let ok = true;
  if (oldExtCfg) {
    try {
      fs.renameSync(oldExtCfg, extCfg);
    } catch {
      if (!fs.existsSync(extCfg)) ok = false;
    }
  }
  if (oldData) {
    try {
      fs.renameSync(oldData, data);
    } catch {
      if (!lexists(data)) ok = false; // ENOENT: another process was faster
    }
  }
  if (oldCfg) {
    try {
      fs.renameSync(oldCfg, cfg);
    } catch {
      if (!fs.existsSync(cfg)) ok = false;
    }
  }
  projectTried.set(dir, ok ? true : Date.now());
  return ok;
}

/** Tests only: forget which folders were already tried. */
export function resetMigrationMemo() {
  homeTried.clear();
  projectTried.clear();
}
