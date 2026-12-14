// New-version check (once a day, quietly) and the update itself (git pull, a fresh archive, or npm for an npm
// install), shared by the CLI, the TUI, the desktop app and the web UI.
//   ~/.domek/update-check.json – { checkedAt, latest, source, dismissed }
// Off with "updateCheck": false in ~/.domek/config.json or DOMEK_NO_UPDATE_CHECK=1; "updateChannel": "beta" follows
// the npm beta dist-tag (for release installs: pre-releases too). 129: an install made by install.sh follows the releases
// vX.Y.Z of the public repo (src/release.js – the archive is checked against the release's SHA256SUMS), a developer
// checkout on a branch keeps `git pull`; DOMEK_RELEASES_URL replaces the GitHub releases list. DOMEK_UPDATE_URL (URL or a local file: a package.json or npm dist-tags) replaces the source
// the latest version is read from (tests); DOMEK_NPM_BIN replaces npm.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { homeDir, globalConfig } from './registry.js';
import { installSkill, skillsDir } from './skill.js';
import { envVar, REPO, CMD, NPM_NAME, LEGACY_NPM_NAMES, LEGACY_SKILL_NAMES, INSTALL_FILE, LEGACY_INSTALL_FILES, SYSTEMD_UNIT, LEGACY_SYSTEMD_UNITS } from './brand.js';
import { cmpVersion, pickRelease, fetchBytes, downloadVerified } from './release.js';

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const INSTALL_CMD = `curl -fsSL https://domek.sh | bash`;
const DEFAULT_REPO = REPO;
/** install.sh metadata next to the code: .zenoblue-install.json, or an old .zenobot-install.json / .ccs-install.json. */
const installInfo = (dir) => {
  for (const f of [INSTALL_FILE, ...LEGACY_INSTALL_FILES]) {
    const j = readJson(path.join(dir, f));
    if (j) return j;
  }
  return null;
};
const DAY = 24 * 60 * 60 * 1000;

const cacheFile = () => path.join(homeDir(), 'update-check.json');
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
const readCache = () => {
  const c = readJson(cacheFile());
  return c && typeof c === 'object' ? c : {};
};
function writeCache(obj) {
  const p = cacheFile();
  const tmp = `${p}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
    fs.renameSync(tmp, p);
  } catch {}
}

/** The installed version (package.json of the app folder). */
export function currentVersion(dir = APP_DIR) {
  return readJson(path.join(dir, 'package.json'))?.version || null;
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
export const isVersion = (v) => typeof v === 'string' && SEMVER.test(v.trim());

/** Semver comparison: >0 when a is newer than b, <0 when older, 0 when equal (a pre-release is older than its release). */
export const compareVersions = cmpVersion;

/** "owner/repo" from a GitHub git URL (https or ssh), else null. */
function githubRepo(url) {
  const m = /^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url || '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * How this copy was installed: 'git' (a checkout), 'archive' (install.sh without git: .zenoblue-install.json),
 * 'npm' (npm i -g zenoblue, or install.sh's npm path: <prefix>/lib/node_modules/zenoblue), 'npx' (a throwaway npx
 * cache – nothing to update), or null (a plain copy).
 */
export function installKind(dir = APP_DIR) {
  if (fs.existsSync(path.join(dir, '.git'))) return 'git';
  if (installInfo(dir)?.source) return 'archive';
  const parts = path.resolve(dir).split(path.sep);
  if (parts.includes('_npx')) return 'npx';
  if (parts[parts.length - 2] === 'node_modules') return 'npm';
  return null;
}

/** The npm prefix that holds an npm install: <prefix>/lib/node_modules/zenoblue (Unix) or <prefix>/node_modules/zenoblue (Windows). */
export function npmPrefix(dir = APP_DIR) {
  const up = path.dirname(path.dirname(path.resolve(dir)));
  return path.basename(up) === 'lib' ? path.dirname(up) : up;
}

const gitOut = (dir, args) => {
  try {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return r.status === 0 ? r.stdout.trim() : '';
  } catch {
    return '';
  }
};

const gitOk = (dir, args) => {
  try {
    return spawnSync('git', args, { cwd: dir, stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
};

/** the lockfiles `npm install` (without --no-save) may have rewritten in a git checkout (198). */
const LOCKFILES = ['package-lock.json', 'desktop/package-lock.json'];

/**
 * Puts back package-lock.json and desktop/package-lock.json as committed when they are tracked and changed (an earlier
 * npm install rewrote them), so git does not refuse the checkout / pull. Nothing else is touched: other local changes
 * still stop the update. @returns {string[]} the files restored
 */
export function restoreLockfiles(dir) {
  const done = [];
  for (const f of LOCKFILES) {
    if (!gitOk(dir, ['ls-files', '--error-unmatch', '--', f])) continue;
    if (gitOk(dir, ['diff', '--quiet', 'HEAD', '--', f])) continue;
    if (gitOk(dir, ['checkout', '-q', 'HEAD', '--', f])) done.push(f);
  }
  return done;
}

/**
 * does this copy follow the releases (vX.Y.Z of the public repo, SHA-256 checked) instead of a branch?
 *  - archive install (install.sh without git): "release": true in .zenoblue-install.json
 *  - git checkout with a detached HEAD, marked by install.sh (`git config zenoblue.release true`) or exactly at a
 *    vX.Y.Z tag
 *  - never with $DOMEK_REPO set, with a branch checked out (a developer clone: git pull as before) or for npm / npx
 * @returns {null | { kind: 'git' | 'archive', repo: string }}
 */
export function releaseMode(dir = APP_DIR, kind = installKind(dir)) {
  if (envVar('REPO')) return null;
  if (kind === 'archive') {
    const inst = installInfo(dir);
    return inst?.release === true ? { kind, repo: (typeof inst.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(inst.repo) && inst.repo) || DEFAULT_REPO } : null;
  }
  if (kind !== 'git') return null;
  // a branch checked out = a developer clone (also when it sits on a tag, or was once installed from a release)
  if (gitOut(dir, ['symbolic-ref', '-q', 'HEAD'])) return null;
  const marked = gitOut(dir, ['config', '--get', '--bool', 'zenoblue.release']) === 'true';
  if (!marked && !/^v\d+\.\d+\.\d+/.test(gitOut(dir, ['describe', '--tags', '--exact-match', '--match', 'v[0-9]*', 'HEAD']))) return null;
  return { kind, repo: githubRepo(gitOut(dir, ['config', '--get', 'remote.origin.url'])) || DEFAULT_REPO };
}

/** The GitHub releases list of a repo – $DOMEK_RELEASES_URL (URL or local file; tests, mirrors) replaces it. */
export const releasesUrl = (repo = DEFAULT_REPO) => envVar('RELEASES_URL') || `https://api.github.com/repos/${repo}/releases?per_page=30`;

/** Update channel: "stable" (npm dist-tag latest / the newest release) or "beta" (the newest of beta / pre-releases and stable) – "updateChannel" in ~/.domek/config.json. */
export function updateChannel() {
  const c = envVar('UPDATE_CHANNEL') || globalConfig().updateChannel;
  return c === 'beta' ? 'beta' : 'stable';
}

const NPM_REGISTRY = 'https://registry.npmjs.org';

/**
 * Where the latest version is read from: $DOMEK_UPDATE_URL (a package.json or an npm dist-tags document); for an npm
 * install the registry's dist-tags of the package ($DOMEK_NPM_REGISTRY or registry.npmjs.org – 404 while the package
 * is not published = silence); otherwise raw.githubusercontent.com of the repo the app was installed from
 * ($DOMEK_REPO or the archive in .zenoblue-install.json, when it is on GitHub), else the public repo.
 */
export function updateUrl(dir = APP_DIR) {
  if (envVar('UPDATE_URL')) return envVar('UPDATE_URL');
  const kind = installKind(dir);
  if (kind === 'npm') return `${(envVar('NPM_REGISTRY') || NPM_REGISTRY).replace(/\/+$/, '')}/-/package/${NPM_NAME}/dist-tags`;
  const rel = releaseMode(dir, kind);
  if (rel) return releasesUrl(rel.repo);
  let repo = githubRepo(envVar('REPO'));
  let ref = null;
  const inst = installInfo(dir);
  if (inst) {
    const m = /^https:\/\/codeload\.github\.com\/([\w.-]+)\/([\w.-]+)\/tar\.gz\/(.+)$/.exec(inst.source || '');
    if (m && !repo) {
      repo = `${m[1]}/${m[2]}`;
      ref = m[3];
    }
    if (!ref && typeof inst.ref === 'string' && inst.ref) ref = inst.ref;
  }
  return `https://raw.githubusercontent.com/${repo || DEFAULT_REPO}/${ref || 'main'}/package.json`;
}

/**
 * Is the background check on? force (domek update --check) always checks. DOMEK_NO_DISCOVERY without DOMEK_UPDATE_URL
 * (tests, or a user who wants no background scanning) turns the background check off too.
 */
export function updateCheckEnabled({ force = false } = {}) {
  if (force) return true;
  if (envVar('NO_DISCOVERY') && !envVar('UPDATE_URL')) return false;
  const off = envVar('NO_UPDATE_CHECK');
  if (off && off !== '0') return false;
  return globalConfig().updateCheck !== false;
}

/**
 * The latest version at `source` (http(s) URL, file:// URL or a path): the "version" of a package.json, or – from an
 * npm dist-tags document { latest, beta } – latest (channel "stable") or the newer of beta and latest ("beta").
 * null on any error (404 of an unpublished package included).
 */
async function fetchLatest(source, timeoutMs, channel = 'stable') {
  try {
    let text;
    if (/^https?:\/\//i.test(source)) {
      // GitHub's API refuses requests without a User-Agent
      const res = await fetch(source, { signal: AbortSignal.timeout(timeoutMs), headers: { 'cache-control': 'no-cache', 'user-agent': CMD, accept: 'application/vnd.github+json, application/json' } });
      if (!res.ok) return null;
      text = await res.text();
    } else {
      const file = /^file:\/\//i.test(source) ? fileURLToPath(source) : source;
      text = await fs.promises.readFile(file, 'utf8');
    }
    const json = JSON.parse(text);
    // a GitHub releases list (or one release) – the newest vX.Y.Z of the channel
    if (Array.isArray(json) || (json && typeof json === 'object' && 'tag_name' in json)) return pickRelease(json, channel, [NPM_NAME, ...LEGACY_NPM_NAMES])?.version || null;
    const clean = (v) => (isVersion(v) ? v.trim().replace(/^v/, '') : null);
    if (json && typeof json === 'object' && 'version' in json) return clean(json.version);
    const latest = clean(json?.latest);
    const beta = channel === 'beta' ? clean(json?.beta) : null;
    if (beta && (!latest || compareVersions(beta, latest) > 0)) return beta;
    return latest;
  } catch {
    return null;
  }
}

/**
 * Checks for a newer version – at most once a day (cached), never throws, null when off or the check failed.
 * force: check now, skipping the cache and the user's "off" setting.
 * @returns {Promise<null | { current: string, latest: string, available: boolean, dismissed: boolean }>}
 */
export async function checkForUpdate({ force = false, dir = APP_DIR, timeoutMs = 3000, now = Date.now() } = {}) {
  try {
    if (!updateCheckEnabled({ force })) return null;
    if (installKind(dir) === 'npx') return null;
    const current = currentVersion(dir);
    if (!current) return null;
    const channel = updateChannel();
    // the channel is part of the cache key: switching to beta asks again
    const source = channel === 'stable' ? updateUrl(dir) : `${updateUrl(dir)}#${channel}`;
    const cache = readCache();
    let latest = cache.latest;
    const fresh = !force && cache.source === source && typeof cache.checkedAt === 'number' && now - cache.checkedAt >= 0 && now - cache.checkedAt < DAY && isVersion(latest);
    if (!fresh) {
      latest = await fetchLatest(updateUrl(dir), timeoutMs, channel);
      if (!latest) return null;
      writeCache({ ...readCache(), checkedAt: now, latest, source });
    }
    const available = compareVersions(latest, current) > 0;
    return { current, latest, available, dismissed: available && readCache().dismissed === latest };
  } catch {
    return null;
  }
}

/** The update-check.json document (the check cache, dismissed, the automatic update's outcome) – never throws. */
export const readUpdateState = () => readCache();
/** Merges keys into update-check.json (undefined removes a key). */
export function patchUpdateState(patch) {
  const next = { ...readCache(), ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  writeCache(next);
}

/** Hides the notice for this version (it comes back when a newer one appears). */
export function dismissUpdate(version) {
  writeCache({ ...readCache(), dismissed: version });
}

/** The command that restarts the systemd service install.sh --server set up, or null when there is none. */
export function serviceRestartCommand() {
  const user = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
  for (const unit of [SYSTEMD_UNIT, ...LEGACY_SYSTEMD_UNITS]) {
    const name = unit.replace(/\.service$/, '');
    if (fs.existsSync(path.join('/etc/systemd/system', unit))) return `systemctl restart ${name}`;
    if (fs.existsSync(path.join(user, unit))) return `systemctl --user restart ${name}`;
  }
  return null;
}

/**
 * Install without git (install.sh wrote .zenoblue-install.json): download the archive again and swap the app folder,
 * keeping node_modules (npm install brings it up to date; a node-pty built once stays built).
 */
async function updateFromArchive(dir, source, log, stdio, info = null) {
  const tmp = fs.mkdtempSync(path.join(path.dirname(dir), '.ccs-update-'));
  try {
    const file = path.join(tmp, 'app.tar.gz');
    if (!info) log(`downloading ${source} …`);
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
      const res = await fetch(source);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${source}`);
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    } else {
      fs.copyFileSync(source, file);
    }
    const fresh = path.join(tmp, 'app');
    fs.mkdirSync(fresh);
    if (stdio('tar', ['-xzf', file, '-C', fresh, '--strip-components=1']) !== 0) throw new Error(`could not unpack ${source}`);
    const pkg = readJson(path.join(fresh, 'package.json'));
    if (![NPM_NAME, ...LEGACY_NPM_NAMES, 'cc-scheduler'].includes(pkg?.name)) throw new Error(`${source} is not a domek.sh archive`);
    fs.writeFileSync(path.join(fresh, INSTALL_FILE), JSON.stringify(info || installInfo(dir) || { source }, null, 2) + '\n');
    if (fs.existsSync(path.join(dir, 'node_modules'))) fs.renameSync(path.join(dir, 'node_modules'), path.join(fresh, 'node_modules'));
    // the desktop app's dependencies too (brought up to date below)
    const deskModules = path.join(dir, 'desktop', 'node_modules');
    if (fs.existsSync(deskModules) && fs.existsSync(path.join(fresh, 'desktop'))) fs.renameSync(deskModules, path.join(fresh, 'desktop', 'node_modules'));
    fs.renameSync(dir, path.join(tmp, 'old'));
    fs.renameSync(fresh, dir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Updates the app (git pull, or a fresh archive for installs without git), its dependencies and the skill.
 * Never exits the process. onLog gets the progress lines; inherit: false captures the output of git/npm/tar and
 * passes it to onLog too (for a UI without a terminal).
 * @returns {Promise<{ ok: boolean, message: string, version?: string, notInstalled?: boolean }>}
 */
export async function runUpdate({ onLog = (l) => console.log(l), inherit = true, dir = APP_DIR } = {}) {
  // npm and its scripts must run on this node (install.sh may have downloaded one that is not in PATH)
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}` };
  const exec = (cmd, args, cwd = dir) => {
    const r = spawnSync(cmd, args, { cwd, env, stdio: inherit ? 'inherit' : 'pipe', encoding: 'utf8' });
    if (!inherit) {
      const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
      if (out) onLog(out);
    }
    return r.status;
  };
  try {
    const kind = installKind(dir);
    if (kind === 'npx') return { ok: false, notInstalled: true, message: `running through npx – start the newest version with: npx ${NPM_NAME}@latest` };
    if (kind === 'npm') return await updateFromNpm({ dir, exec, onLog });
    const rel = releaseMode(dir, kind);
    if (rel) {
      const r = await updateFromRelease({ dir, rel, exec, onLog });
      if (r) return r;
    } else if (kind === 'git') {
      for (const f of restoreLockfiles(dir)) onLog(`restored ${f} (rewritten by npm)`);
      if (exec('git', ['pull', '--ff-only', '-q']) !== 0) return { ok: false, message: `✗ git pull failed in ${dir} – local changes or a diverged branch (see: git -C "${dir}" status); commit or drop them, then update again, or reinstall with:\n  ${INSTALL_CMD}` };
    } else {
      const source = installInfo(dir)?.source;
      if (!source) return { ok: false, notInstalled: true, message: `${dir} is not a git checkout – reinstall with:\n  ${INSTALL_CMD}` };
      try {
        await updateFromArchive(dir, source, onLog, (c, a) => exec(c, a, path.dirname(dir)));
      } catch (e) {
        return { ok: false, message: `✗ update failed: ${e.message} – reinstall with:\n  ${INSTALL_CMD}` };
      }
    }
    // --no-save: the lockfile stays as checked out, so the next git pull / checkout is not refused (198)
    if (exec('npm', ['install', '--no-save', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error']) !== 0) return { ok: false, message: '✗ npm install failed' };
    // desktop app installed → bring its dependencies (Electron) up to date as well, or `zenoblue app` keeps the old one
    const desk = path.join(dir, 'desktop');
    if (fs.existsSync(path.join(desk, 'node_modules')) && fs.existsSync(path.join(desk, 'package.json'))) {
      onLog('updating the desktop app dependencies …');
      if (exec('npm', ['install', '--no-save', '--no-audit', '--no-fund', '--loglevel=error'], desk) !== 0) {
        onLog(`⚠ desktop app: npm install failed – try: cd "${desk}" && npm install (the domek command is updated)`);
      }
    }
    installSkill();
    try {
      for (const c of ensureCommandLinks({ dir })) onLog(c.error ? `⚠ command ${c.path}: ${c.error}` : `command: ${c.path} → ${c.target}`);
    } catch (e) {
      onLog(`⚠ commands: ${e.message}`);
    }
    const version = currentVersion(dir);
    let message = `✓ updated to ${version} – restart domek to use it`;
    // installed with --server: the systemd service still runs the old code
    const service = serviceRestartCommand();
    if (service) message += `\n  service: ${service}`;
    return { ok: true, message, version };
  } catch (e) {
    return { ok: false, message: `✗ update failed: ${e.message}` };
  }
}

/**
 * the newest release of the channel (releasesUrl). Archive install: download zenoblue-X.Y.Z.tar.gz and
 * SHA256SUMS, check the sum (a mismatch or a missing SHA256SUMS stops before anything is changed), swap the folder.
 * Git checkout: fetch the tag and check it out (detached; git's own hashes guard the content).
 * @returns {Promise<null | object>} null = the code is in place, go on (npm install …); else the final result
 */
async function updateFromRelease({ dir, rel, exec, onLog }) {
  const source = releasesUrl(rel.repo);
  let release = null;
  try {
    release = pickRelease(JSON.parse((await fetchBytes(source, { timeoutMs: 15000, headers: { accept: 'application/vnd.github+json' } })).toString('utf8')), updateChannel(), [NPM_NAME, ...LEGACY_NPM_NAMES]);
  } catch {}
  if (!release) return { ok: false, notInstalled: true, message: `no published ${CMD} release found (${source}) – nothing to update` };
  const current = currentVersion(dir);
  if (current && compareVersions(release.version, current) <= 0) return { ok: true, message: `✓ already up to date (${current})`, version: current };
  if (rel.kind === 'git') {
    onLog(`fetching ${release.tag} …`);
    if (exec('git', ['fetch', '-q', '--depth', '1', 'origin', `+refs/tags/${release.tag}:refs/tags/${release.tag}`]) !== 0) return { ok: false, message: `✗ could not fetch ${release.tag} from origin – reinstall with:\n  ${INSTALL_CMD}` };
    for (const f of restoreLockfiles(dir)) onLog(`restored ${f} (rewritten by npm)`);
    if (exec('git', ['checkout', '-q', '--detach', release.tag]) !== 0) return { ok: false, message: `✗ git checkout ${release.tag} failed in ${dir}: it has local changes (see: git -C "${dir}" status); commit or drop them, then update again, or reinstall with:\n  ${INSTALL_CMD}` };
    exec('git', ['config', '--local', 'zenoblue.release', 'true']);
    return null;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zenoblue-release-'));
  try {
    onLog(`downloading ${release.archive?.name || release.tag} (${release.tag}) …`);
    const { file, sha256 } = await downloadVerified(release, tmp);
    onLog(`SHA-256 verified: ${sha256}`);
    const info = { ...(installInfo(dir) || {}), source: release.archive.url, ref: release.tag, release: true, sha256 };
    await updateFromArchive(dir, file, onLog, (c, a) => exec(c, a, path.dirname(dir)), info);
  } catch (e) {
    return { ok: false, message: `✗ update failed: ${e.message} – reinstall with:\n  ${INSTALL_CMD}` };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return null;
}

/**
 * npm install (npm i -g zenoblue, or install.sh's npm path): the version comes from the same source as the check
 * (dist-tags of the channel); nothing published / no answer → a calm message and npm is not called. Otherwise
 * `npm install -g --prefix <the prefix holding this copy> zenoblue@<version>` – npm brings the dependencies itself.
 * $DOMEK_NPM_BIN replaces npm (tests).
 */
async function updateFromNpm({ dir, exec, onLog }) {
  const current = currentVersion(dir);
  const source = updateUrl(dir);
  const latest = await fetchLatest(source, 10000, updateChannel());
  if (!latest) return { ok: false, notInstalled: true, message: `no published ${CMD} version found (${source}) – nothing to update` };
  if (current && compareVersions(latest, current) <= 0) return { ok: true, message: `✓ already up to date (${current})`, version: current };
  const prefix = npmPrefix(dir);
  onLog(`installing ${NPM_NAME}@${latest} (npm, prefix ${prefix}) …`);
  const args = ['install', '-g', '--prefix', prefix, `${NPM_NAME}@${latest}`, '--no-audit', '--no-fund', '--loglevel=error'];
  // not inside dir: npm replaces that folder
  if (exec(envVar('NPM_BIN') || 'npm', args, os.tmpdir()) !== 0) return { ok: false, message: `✗ npm install -g ${NPM_NAME}@${latest} failed – try it yourself: npm install -g --prefix "${prefix}" ${NPM_NAME}@${latest}` };
  installSkill();
  const version = currentVersion(dir) || latest;
  let message = `✓ updated to ${version} – restart domek to use it`;
  const service = serviceRestartCommand();
  if (service) message += `\n  service: ${service}`;
  return { ok: true, message, version };
}

/**
 * a Zeno Blue install updated by its own (old) updater – through the bridge archive zenoblue-X.Y.Z.tar.gz – got
 * the new code but only the old command names (zenoblue, zb) and the old skill folder. On the first start of the new
 * code (once per data folder, marked by a file) the domek command is added next to them and a legacy skill is replaced
 * by the domek one. Only for installs made by install.sh (an archive, or a checkout that follows the releases); never
 * with $DOMEK_NO_DISCOVERY (tests). Never throws.
 * @returns {{ path: string, target: string, error?: string }[]} the commands written
 */
export function ensureCommandLinksOnce({ dir = APP_DIR, binDirs } = {}) {
  try {
    if (envVar('NO_DISCOVERY')) return [];
    const flag = path.join(homeDir(), '.commands-142');
    if (fs.existsSync(flag)) return [];
    fs.mkdirSync(path.dirname(flag), { recursive: true });
    fs.writeFileSync(flag, `${new Date().toISOString()}\n`);
    const kind = installKind(dir);
    if (kind !== 'archive' && !releaseMode(dir, kind)) return [];
    const changes = ensureCommandLinks(binDirs ? { dir, binDirs } : { dir });
    // (a test run never touches the real ~/.claude/skills – only a skills folder it set itself)
    const testRun = !!process.env.NODE_TEST_CONTEXT && !envVar('SKILLS_DIR');
    if (!testRun && LEGACY_SKILL_NAMES.some((n) => fs.existsSync(path.join(skillsDir(), n)))) installSkill();
    return changes;
  } catch {
    return [];
  }
}

/** Command names install.sh puts in its BIN_DIR → the script in <app>/bin they start (old names: the notice shim). */
export const COMMANDS = { domek: 'domek.js', zb: 'domek.js', zenoblue: 'zenoblue.js', zenobot: 'zenobot.js', ccs: 'ccs.js', 'cc-scheduler': 'ccs.js' };
const LEGACY_LINK_NAMES = ['zenoblue', 'zenobot', 'ccs', 'cc-scheduler'];

const realpath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/**
 * What sits at <binDir>/<name>: none, npm (an `npm link` symlink into node_modules), link / wrapper (ours: a symlink
 * or install.sh's `#!/bin/sh exec node script` wrapper starting a script in appBin), stale (a dangling symlink to a
 * bin/{zenobot,ccs,cc-scheduler}.js of an older install), foreign (anything else – never touched).
 */
function commandKind(file, appBin) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { kind: 'none' };
  }
  if (st.isSymbolicLink()) {
    const raw = fs.readlinkSync(file);
    if (raw.split(/[\\/]/).includes('node_modules')) return { kind: 'npm' };
    const real = realpath(file);
    if (real) return path.dirname(real) === appBin ? { kind: 'link', real } : { kind: 'foreign' };
    return /(^|[\\/])bin[\\/](domek|zenoblue|zenobot|ccs|cc-scheduler)\.js$/.test(raw) ? { kind: 'stale' } : { kind: 'foreign' };
  }
  if (st.isFile() && st.size < 4096) {
    const m = /^#!\/bin\/sh\nexec "([^"]+)" "([^"]+)" "\$@"\n?$/.exec(fs.readFileSync(file, 'utf8'));
    const real = m && realpath(m[2]);
    if (real && path.dirname(real) === appBin) return { kind: 'wrapper', node: m[1], real };
  }
  return { kind: 'foreign' };
}

/** Folders that may hold the commands: $ZENOBLUE_BIN_DIR only, or PATH + install.sh's defaults. */
export function candidateBinDirs() {
  const only = envVar('BIN_DIR');
  if (only) return [only];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter((d) => path.isAbsolute(d));
  return [...new Set([...dirs, path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin'])];
}

/**
 * After an update (the rename to Zeno Blue added zenoblue / zb): in every folder where install.sh put at least one of
 * our commands, make sure zenoblue and zb start bin/zenoblue.js and ccs / cc-scheduler the bin/ccs.js shim. Only a
 * missing name, our own link/wrapper or a dangling old link is (re)written – never a foreign file; a folder with
 * `npm link` symlinks is left to npm. Wrappers (install.sh with a downloaded node) get wrappers, links get links.
 * @returns {{ path: string, target: string, error?: string }[]} what was written (or failed)
 */
export function ensureCommandLinks({ dir = APP_DIR, binDirs = candidateBinDirs() } = {}) {
  const appBin = realpath(path.join(dir, 'bin'));
  if (!appBin) return [];
  const changes = [];
  const seen = new Set();
  for (const bd of binDirs) {
    const key = realpath(bd);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const kinds = Object.fromEntries(Object.keys(COMMANDS).map((n) => [n, commandKind(path.join(bd, n), appBin)]));
    const all = Object.values(kinds);
    if (all.some((k) => k.kind === 'npm')) continue;
    const ours = all.filter((k) => k.kind === 'link' || k.kind === 'wrapper');
    if (!ours.length) continue;
    const wrapper = ours.find((k) => k.kind === 'wrapper');
    // the old command names only where one of them is already there (an install from before the renames) – a new
    // install keeps just domek and zb, like install.sh
    const hasOld = LEGACY_LINK_NAMES.some((n) => kinds[n].kind !== 'none');
    for (const [name, script] of Object.entries(COMMANDS)) {
      const k = kinds[name];
      if (!hasOld && LEGACY_LINK_NAMES.includes(name)) continue;
      const target = path.join(dir, 'bin', script);
      if (k.kind === 'foreign') continue;
      if ((k.kind === 'link' || k.kind === 'wrapper') && k.real === realpath(target)) continue;
      const file = path.join(bd, name);
      const tmp = path.join(bd, `.${name}.domek-tmp`);
      try {
        fs.rmSync(tmp, { force: true });
        if (wrapper) fs.writeFileSync(tmp, `#!/bin/sh\nexec "${wrapper.node}" "${target}" "$@"\n`, { mode: 0o755 });
        else fs.symlinkSync(target, tmp);
        fs.renameSync(tmp, file);
        changes.push({ path: file, target });
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        changes.push({ path: file, target, error: e.message });
      }
    }
  }
  return changes;
}
