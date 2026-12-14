// installs and updates from a release vX.Y.Z (GitHub Releases) with SHA-256 from the release's SHA256SUMS –
// the choice of release (stable / beta / none), the sum check (ok / mismatch / missing), the release archive script,
// `domek update` (archive and git) and install.sh (archive, git clone of the tag, a developer checkout untouched).
// Never the real GitHub: a local HTTP server stands in for the releases API and the assets; HOME is a temp folder.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-release-inst-')));
const home = path.join(tmp, 'home');
fs.mkdirSync(home);
process.env.CCS_HOME = home;
process.env.CCS_NO_DISCOVERY = '1';
process.env.ZENOBLUE_SKILLS_DIR = path.join(tmp, 'skills');
process.env.ZENOBLUE_BIN_DIR = path.join(tmp, 'nobin');
process.env.npm_config_cache = path.join(tmp, '.npm');
for (const p of ['CCS_', 'ZENOBOT_', 'ZENOBLUE_']) for (const k of ['UPDATE_URL', 'NO_UPDATE_CHECK', 'UPDATE_CHANNEL', 'REPO', 'RELEASES_URL', 'HOME']) if (!(p === 'CCS_' && k === 'HOME')) delete process.env[p + k];

const { pickRelease, parseSums, verifySha256, downloadVerified, cmpVersion } = await import('../src/release.js');
const { releaseMode, updateUrl, checkForUpdate, runUpdate } = await import('../src/update.js');
const { makeReleaseArchive, main: archiveMain } = await import('../scripts/release-archive.mjs');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const rel = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: /-/.test(tag), assets: [], ...extra });
const asset = (name, url) => ({ name, browser_download_url: url });

// --- choice of release ---
test('pickRelease: stable = newest non-pre-release, beta = newest of all, drafts / odd tags skipped, none → null', () => {
  const list = [
    rel('v1.2.0', { assets: [asset('zenoblue-1.2.0.tar.gz', 'http://x/a.tgz'), asset('SHA256SUMS', 'http://x/s')] }),
    rel('v1.3.0-beta.1'),
    rel('v9.9.9', { draft: true }),
    rel('nightly'),
    rel('v1.1.0'),
    rel('v1.10.0-rc.1', { prerelease: true }),
  ];
  const s = pickRelease(list, 'stable');
  assert.deepEqual(s, { tag: 'v1.2.0', version: '1.2.0', prerelease: false, archive: { name: 'zenoblue-1.2.0.tar.gz', url: 'http://x/a.tgz' }, sums: { name: 'SHA256SUMS', url: 'http://x/s' } });
  assert.equal(pickRelease(list, 'beta').tag, 'v1.10.0-rc.1'); // semver, not the order of the list
  assert.equal(pickRelease([rel('v1.3.0-beta.1'), rel('v1.3.0')], 'beta').tag, 'v1.3.0'); // a newer stable wins on beta too
  assert.equal(pickRelease([rel('v2.0.0', { prerelease: true })], 'stable'), null); // marked pre-release
  assert.equal(pickRelease(rel('v0.3.0'), 'stable').version, '0.3.0'); // one release object (…/releases/latest)
  for (const none of [[], [rel('v1.0.0', { draft: true })], [rel('latest')], { message: 'Not Found' }, null]) assert.equal(pickRelease(none, 'stable'), null);
  assert.equal(pickRelease([rel('v1.0.0')]).archive, null); // no assets
  assert.ok(cmpVersion('1.0.0', '1.0.0-beta.2') > 0 && cmpVersion('v1.0.0-beta.10', '1.0.0-beta.2') > 0);
});

// --- the sum ---
test('verifySha256: ok returns the sum; a mismatch, a missing line or a missing SHA256SUMS throws', () => {
  const f = path.join(tmp, 'a.tar.gz');
  fs.writeFileSync(f, 'archive bytes');
  const good = sha('archive bytes');
  assert.equal(verifySha256(f, `${good}  a.tar.gz\n${'0'.repeat(64)}  other\n`, 'a.tar.gz'), good);
  assert.equal(parseSums(`${good.toUpperCase()} *./a.tar.gz`).get('a.tar.gz'), good); // binary mode, ./ and upper case
  assert.throws(() => verifySha256(f, `${'1'.repeat(64)}  a.tar.gz\n`, 'a.tar.gz'), /SHA-256 mismatch for a\.tar\.gz .*nothing was installed/);
  assert.throws(() => verifySha256(f, `${good}  b.tar.gz\n`, 'a.tar.gz'), /not listed in SHA256SUMS/);
  assert.throws(() => verifySha256(f, null, 'a.tar.gz'), /no SHA256SUMS/);
});

test('downloadVerified (injected fetch): ok, a release without SHA256SUMS refused, an HTTP error throws', async () => {
  const body = Buffer.from('tarball');
  const files = { 'http://h/a': body, 'http://h/s': Buffer.from(`${sha(body)}  zenoblue-1.0.0.tar.gz\n`) };
  const fetchImpl = async (url) => (files[url] ? new Response(files[url]) : new Response('nope', { status: 404 }));
  const r = { tag: 'v1.0.0', version: '1.0.0', archive: { name: 'zenoblue-1.0.0.tar.gz', url: 'http://h/a' }, sums: { name: 'SHA256SUMS', url: 'http://h/s' } };
  const dest = fs.mkdtempSync(path.join(tmp, 'dl-'));
  assert.equal((await downloadVerified(r, dest, { fetchImpl })).sha256, sha(body));
  await assert.rejects(downloadVerified({ ...r, sums: null }, dest, { fetchImpl }), /no SHA256SUMS asset/);
  await assert.rejects(downloadVerified({ ...r, archive: { ...r.archive, url: 'http://h/missing' } }, dest, { fetchImpl }), /HTTP 404/);
});

// --- a source repo with two releases; the release archive script packs v1.4.0 ---
const src = path.join(tmp, 'src-repo');
const writeApp = (dir, version) => {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'zenoblue', version, type: 'module' }, null, 2) + '\n');
  for (const b of ['zenoblue.js', 'zenobot.js', 'ccs.js']) fs.writeFileSync(path.join(dir, 'bin', b), `#!/usr/bin/env node\nconsole.log('${version}');\n`);
  // a committed lockfile that differs between the versions (198: a rewritten one must not block the checkout)
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'zenoblue', version, lockfileVersion: 3, requires: true, packages: { '': { name: 'zenoblue', version } } }, null, 2) + '\n');
};
// what an older `npm install` (without --no-save) did to the lockfile of an install
const dirtyLock = (dir) => fs.writeFileSync(path.join(dir, 'package-lock.json'), '{ "rewritten": "by npm" }\n');
const lockClean = (dir) => git(dir, 'diff', '--quiet', 'HEAD', '--', 'package-lock.json').status === 0;
writeApp(src, '1.0.0');
git(src, 'init', '-q', '-b', 'main');
git(src, 'add', '-A');
git(src, 'commit', '-q', '-m', 'v1.0.0');
git(src, 'tag', 'v1.0.0');
writeApp(src, '1.4.0');
git(src, 'commit', '-q', '-am', 'v1.4.0');
git(src, 'tag', 'v1.4.0');

const assets = path.join(tmp, 'assets');
let packed;
test('release-archive: export → zenoblue-1.4.0.tar.gz (one top folder) + SHA256SUMS; publishing flags refused', () => {
  packed = makeReleaseArchive({ repo: src, ref: 'v1.4.0', out: assets, terms: [], exceptions: [] });
  assert.equal(packed.ok, true, JSON.stringify(packed.findings));
  assert.equal(path.basename(packed.archive), 'zenoblue-1.4.0.tar.gz');
  const list = spawnSync('tar', ['-tzf', packed.archive], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.ok(list.length >= 4 && list.every((f) => f.startsWith('zenoblue-1.4.0/')), list.join(','));
  assert.equal(list.some((f) => /\/\._/.test(f)), false, 'no macOS ._ files');
  assert.equal(fs.readFileSync(packed.sums, 'utf8'), `${sha(fs.readFileSync(packed.archive))}  zenoblue-1.4.0.tar.gz\n`);
  for (const f of ['--push', '--tag', '--publish']) assert.equal(archiveMain([f]), 2);
  assert.equal(packed.bridge, null, 'a zenoblue package needs no bridge');
});

test('release-archive (142): a domek package also gets the bridge zenoblue-X.Y.Z.tar.gz (package named zenoblue) – Zeno Blue installs pick it, new ones pick domek', async () => {
  const d = path.join(tmp, 'src-domek');
  fs.mkdirSync(path.join(d, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'domek.sh', version: '2.0.0', type: 'module' }, null, 2) + '\n');
  for (const b of ['domek.js', 'zenoblue.js']) fs.writeFileSync(path.join(d, 'bin', b), "#!/usr/bin/env node\nconsole.log('2.0.0');\n");
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'add', '-A');
  git(d, 'commit', '-q', '-m', 'v2.0.0');
  const out = path.join(tmp, 'assets-domek');
  const p = makeReleaseArchive({ repo: d, ref: 'main', out, terms: [], exceptions: [] });
  assert.equal(p.ok, true, JSON.stringify(p.findings));
  assert.equal(path.basename(p.archive), 'domek.sh-2.0.0.tar.gz');
  assert.equal(path.basename(p.bridge), 'zenoblue-2.0.0.tar.gz');
  const sums = fs.readFileSync(p.sums, 'utf8');
  assert.equal(sums, `${sha(fs.readFileSync(p.archive))}  domek.sh-2.0.0.tar.gz\n${sha(fs.readFileSync(p.bridge))}  zenoblue-2.0.0.tar.gz\n`);
  const pkgIn = (archive, top) => JSON.parse(spawnSync('tar', ['-xzOf', archive, `${top}/package.json`], { encoding: 'utf8' }).stdout);
  assert.equal(pkgIn(p.archive, 'domek.sh-2.0.0').name, 'domek.sh');
  const bridged = pkgIn(p.bridge, 'zenoblue-2.0.0');
  assert.deepEqual(bridged, { name: 'zenoblue', version: '2.0.0', type: 'module' }, 'only the name differs');
  // the release as GitHub would list it
  const files = { 'http://h/d': fs.readFileSync(p.archive), 'http://h/z': fs.readFileSync(p.bridge), 'http://h/s': Buffer.from(sums) };
  const release = rel('v2.0.0', { assets: [asset('domek.sh-2.0.0.tar.gz', 'http://h/d'), asset('zenoblue-2.0.0.tar.gz', 'http://h/z'), asset('SHA256SUMS', 'http://h/s')] });
  const fetchImpl = async (url) => new Response(files[url]);
  // the Zeno Blue updater: pickRelease(…, 'zenoblue') and a package.json named zenoblue
  const old = pickRelease([release], 'stable', 'zenoblue');
  assert.equal(old.archive.name, 'zenoblue-2.0.0.tar.gz');
  const dest = fs.mkdtempSync(path.join(tmp, 'dl-'));
  assert.equal((await downloadVerified(old, dest, { fetchImpl })).sha256, sha(files['http://h/z']));
  // the new updater prefers domek-…
  assert.equal(pickRelease([release], 'stable', ['domek.sh', 'domek', 'zenoblue', 'zenobot']).archive.name, 'domek.sh-2.0.0.tar.gz');
});

// --- fake GitHub: /releases (the API list) and /dl/<file> (assets) ---
const state = { releases: null, sums: null, hits: [] };
const server = http.createServer((req, res) => {
  state.hits.push(req.url);
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/releases') {
    if (state.releases === null) return res.writeHead(404).end('{"message":"Not Found"}');
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(state.releases));
  }
  if (u.pathname === '/dl/SHA256SUMS' && state.sums !== null) return res.end(state.sums);
  const f = path.join(assets, path.basename(u.pathname));
  if (u.pathname.startsWith('/dl/') && u.pathname !== '/dl/SHA256SUMS' && fs.existsSync(f)) return res.end(fs.readFileSync(f));
  res.writeHead(404).end('not found');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(() => server.close());
const base = `http://127.0.0.1:${server.address().port}`;
const releasesUrl = `${base}/releases?per_page=30`;
const publish = ({ sums = true, wrongSum = false } = {}) => {
  state.releases = [
    rel('v1.4.0', { assets: [asset('zenoblue-1.4.0.tar.gz', `${base}/dl/zenoblue-1.4.0.tar.gz`), ...(sums ? [asset('SHA256SUMS', `${base}/dl/SHA256SUMS`)] : [])] }),
    rel('v1.0.0'),
    rel('v1.5.0-beta.1'),
  ];
  state.sums = wrongSum ? `${'e'.repeat(64)}  zenoblue-1.4.0.tar.gz\n` : fs.readFileSync(path.join(assets, 'SHA256SUMS'), 'utf8');
};
const archiveApp = (name, version = '1.0.0', info = { source: 'https://codeload.github.com/bokamix/domek.sh/tar.gz/main', release: true }) => {
  const dir = path.join(tmp, name, 'app');
  writeApp(dir, version);
  fs.writeFileSync(path.join(dir, '.zenoblue-install.json'), JSON.stringify(info));
  return dir;
};
const version = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;

test('zenoblue update, archive install from a release: check, download + SHA-256, swap; mismatch / no SHA256SUMS / no release change nothing', async () => {
  process.env.ZENOBLUE_RELEASES_URL = releasesUrl;
  publish();
  const app = archiveApp('upd-ok');
  assert.deepEqual(releaseMode(app), { kind: 'archive', repo: 'bokamix/domek.sh' });
  assert.equal(updateUrl(app), releasesUrl);
  const c = await checkForUpdate({ dir: app, force: true });
  assert.equal(c.latest, '1.4.0');
  assert.equal(c.available, true);
  const logs = [];
  let r = await runUpdate({ dir: app, inherit: false, onLog: (l) => logs.push(l) });
  assert.equal(r.ok, true, `${r.message}\n${logs.join('\n')}`);
  assert.equal(version(app), '1.4.0');
  const info = JSON.parse(fs.readFileSync(path.join(app, '.domek-install.json'), 'utf8')); // written under the new name
  assert.equal(info.release, true);
  assert.equal(info.ref, 'v1.4.0');
  assert.equal(info.sha256, packed.sha256);
  assert.ok(logs.some((l) => l.includes(`SHA-256 verified: ${packed.sha256}`)));
  r = await runUpdate({ dir: app, inherit: false, onLog: () => {} });
  assert.match(r.message, /already up to date \(1\.4\.0\)/);

  publish({ wrongSum: true });
  const bad = archiveApp('upd-bad');
  r = await runUpdate({ dir: bad, inherit: false, onLog: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.message, /SHA-256 mismatch for zenoblue-1\.4\.0\.tar\.gz/);
  assert.equal(version(bad), '1.0.0');

  publish({ sums: false });
  r = await runUpdate({ dir: bad, inherit: false, onLog: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.message, /no SHA256SUMS/);
  assert.equal(version(bad), '1.0.0');

  state.releases = null; // 404: nothing published (or a private repo) → silence / a calm message
  assert.equal(await checkForUpdate({ dir: bad, force: true }), null);
  r = await runUpdate({ dir: bad, inherit: false, onLog: () => {} });
  assert.equal(r.notInstalled, true);
  assert.match(r.message, /no published domek release found/);

  // not a release install: an old archive of a fork, or ZENOBLUE_REPO set → the branch source as before
  assert.equal(releaseMode(archiveApp('fork', '1.0.0', { source: 'https://codeload.github.com/someone/fork/tar.gz/dev', ref: 'dev' })), null);
  process.env.ZENOBLUE_REPO = 'https://github.com/bokamix/domek.sh.git';
  assert.equal(releaseMode(app), null);
  delete process.env.ZENOBLUE_REPO;
});

test('zenoblue update, git: a detached checkout at a release tag moves to the next tag; a branch checkout stays a branch', async () => {
  process.env.ZENOBLUE_RELEASES_URL = releasesUrl;
  publish();
  const app = path.join(tmp, 'git-rel', 'app');
  fs.mkdirSync(path.dirname(app), { recursive: true });
  assert.equal(git(tmp, 'clone', '-q', '--depth', '1', '--branch', 'v1.0.0', `file://${src}`, app).status, 0);
  assert.equal(releaseMode(app)?.kind, 'git');
  const logs = [];
  const r = await runUpdate({ dir: app, inherit: false, onLog: (l) => logs.push(l) });
  assert.equal(r.ok, true, `${r.message}\n${logs.join('\n')}`);
  assert.equal(version(app), '1.4.0');
  assert.equal(git(app, 'describe', '--tags', '--exact-match').stdout.trim(), 'v1.4.0');
  assert.equal(git(app, 'config', '--get', 'zenoblue.release').stdout.trim(), 'true');

  const dev = path.join(tmp, 'git-dev', 'app');
  fs.mkdirSync(path.dirname(dev), { recursive: true });
  assert.equal(git(tmp, 'clone', '-q', `file://${src}`, dev).status, 0); // main – which sits on v1.4.0
  assert.equal(releaseMode(dev), null);
  git(dev, 'config', 'zenoblue.release', 'true');
  assert.equal(releaseMode(dev), null, 'a branch stays a branch even when marked');
});

// --- install.sh ---
const inst = path.join(tmp, 'inst', 'install.sh');
fs.mkdirSync(path.dirname(inst));
fs.copyFileSync(path.join(root, 'install.sh'), inst);
function setup(name, extra = {}) {
  const h = path.join(tmp, `sh-${name}`);
  fs.mkdirSync(h);
  const env = {
    PATH: process.env.PATH,
    HOME: h,
    GIT_CONFIG_NOSYSTEM: '1',
    npm_config_cache: path.join(tmp, '.npm'),
    ZENOBLUE_HOME: path.join(h, '.domek'), // the old variable names still work (142)
    ZENOBLUE_BIN_DIR: path.join(h, 'bin'),
    ZENOBLUE_SKILLS_DIR: path.join(h, 'skills'),
    ZENOBLUE_LAUNCH_AGENTS_DIR: path.join(h, 'LaunchAgents'),
    ZENOBLUE_SYSTEMD_DIR: path.join(h, 'systemd'),
    ZENOBLUE_APPS_DIR: path.join(h, 'Applications'),
    ZENOBLUE_NO_CLAUDE: '1',
    ZENOBLUE_NO_SKILL: '1',
    ZENOBLUE_NO_LAUNCHCTL: '1',
    ZENOBLUE_NO_SYSTEMCTL: '1',
    ZENOBLUE_DESKTOP: '0',
    ZENOBLUE_RELEASES_URL: releasesUrl,
    ...extra,
  };
  return { h, env, app: path.join(h, '.domek', 'app') };
}
const runSh = (env) =>
  new Promise((resolve) => {
    const p = spawn('bash', [inst], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });

test('install.sh is valid bash and documents the release options', () => {
  assert.equal(spawnSync('bash', ['-n', inst]).status, 0);
  if (fs.existsSync('/bin/bash')) assert.equal(spawnSync('/bin/bash', ['-n', inst]).status, 0);
  const text = fs.readFileSync(inst, 'utf8');
  for (const o of ['DOMEK_RELEASES_URL', 'DOMEK_UPDATE_CHANNEL', 'DOMEK_TARBALL_SHA256', 'SHA256SUMS']) assert.ok(text.includes(o), o);
});

test('install.sh, archive path: the release archive with SHA-256 from SHA256SUMS; a mismatch or no release stops it', async () => {
  publish();
  let s = setup('arch');
  fs.mkdirSync(s.app, { recursive: true });
  fs.writeFileSync(path.join(s.app, '.zenoblue-install.json'), '{ "source": "https://codeload.github.com/bokamix/domek.sh/tar.gz/main", "ref": "main" }');
  let r = await runSh(s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /domek\.sh 1\.4\.0 \(v1\.4\.0, SHA-256 verified\)/);
  assert.equal(version(s.app), '1.4.0');
  const info = JSON.parse(fs.readFileSync(path.join(s.app, '.domek-install.json'), 'utf8'));
  assert.equal(fs.existsSync(path.join(s.app, '.zenoblue-install.json')), false, '142: the old name is replaced');
  assert.deepEqual(info, { source: `${base}/dl/zenoblue-1.4.0.tar.gz`, ref: 'v1.4.0', release: true, sha256: packed.sha256 });
  assert.deepEqual(releaseMode(s.app), { kind: 'archive', repo: 'bokamix/domek.sh' }); // domek update follows the releases
  assert.ok(fs.existsSync(path.join(s.env.ZENOBLUE_BIN_DIR, 'zb')));

  publish({ wrongSum: true });
  s = setup('arch-bad');
  fs.mkdirSync(s.app, { recursive: true });
  fs.writeFileSync(path.join(s.app, '.zenoblue-install.json'), '{ "source": "x" }');
  r = await runSh(s.env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SHA-256 mismatch for zenoblue-1\.4\.0\.tar\.gz/);
  assert.equal(fs.existsSync(path.join(s.app, 'package.json')), false, 'nothing installed');

  publish({ sums: false });
  s = setup('arch-nosums');
  fs.mkdirSync(s.app, { recursive: true });
  fs.writeFileSync(path.join(s.app, '.zenoblue-install.json'), '{ "source": "x" }');
  r = await runSh(s.env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /has no SHA256SUMS/);

  state.releases = [];
  r = await runSh(setup('none').env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no stable release of domek\.sh found .*DOMEK_REF=main/);
  state.releases = null; // 404 (private repo / no network answer)
  r = await runSh(setup('404').env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not read the domek\.sh releases/);
});

test('install.sh, git: a fresh clone of the release tag (marked); a developer checkout from another origin keeps its branch', async () => {
  publish();
  const s = setup('git');
  // the public repo URL → the local source repo (no network)
  fs.writeFileSync(path.join(s.h, '.gitconfig'), `[url "file://${src}"]\n\tinsteadOf = https://github.com/bokamix/domek.sh.git\n`);
  let r = await runSh(s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /domek\.sh 1\.4\.0 \(git v1\.4\.0\)/);
  assert.equal(git(s.app, 'describe', '--tags', '--exact-match').stdout.trim(), 'v1.4.0');
  assert.equal(git(s.app, 'config', '--get', 'zenoblue.release').stdout.trim(), 'true');
  assert.equal(releaseMode(s.app)?.kind, 'git');

  // an older git install of the public repo on main → moves to the release tag (detached, marked, no branch "v1.4.0")
  const o = setup('git-old');
  fs.copyFileSync(path.join(s.h, '.gitconfig'), path.join(o.h, '.gitconfig'));
  fs.mkdirSync(path.dirname(o.app), { recursive: true });
  assert.equal(git(tmp, 'clone', '-q', '--branch', 'main', `file://${src}`, o.app).status, 0);
  git(o.app, 'reset', '-q', '--hard', 'v1.0.0');
  git(o.app, 'remote', 'set-url', 'origin', 'https://github.com/bokamix/domek.sh.git');
  r = await runSh(o.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /domek\.sh 1\.4\.0 \(git v1\.4\.0\)/);
  assert.equal(git(o.app, 'symbolic-ref', '-q', 'HEAD').status, 1, 'detached');
  assert.equal(git(o.app, 'config', '--get', 'zenoblue.release').stdout.trim(), 'true');
  assert.equal(git(o.app, 'branch', '--list', 'v1.4.0').stdout.trim(), '');
  assert.equal(releaseMode(o.app)?.kind, 'git');

  // a checkout cloned from somewhere else (a fork / the dev repo) on main: fetched and updated as before, no release
  const d = setup('git-dev');
  fs.mkdirSync(path.dirname(d.app), { recursive: true });
  assert.equal(git(tmp, 'clone', '-q', `file://${src}`, d.app).status, 0);
  state.hits = [];
  r = await runSh(d.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\(git, updated\)/);
  assert.equal(state.hits.length, 0, 'the releases were not even asked');
  assert.equal(git(d.app, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(), 'main');
});

test('198: a lockfile rewritten by npm does not block install.sh / domek update; any other local change stops them with a clear message', async () => {
  publish();
  process.env.ZENOBLUE_RELEASES_URL = releasesUrl;
  const clone = (name, ...args) => {
    const dir = path.join(tmp, name, 'app');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    assert.equal(git(tmp, 'clone', '-q', ...args, `file://${src}`, dir).status, 0);
    return dir;
  };

  // domek update, release checkout (detached tag): lockfile put back, moved to v1.4.0, lockfile still clean after npm
  let app = clone('lock-rel', '--depth', '1', '--branch', 'v1.0.0');
  dirtyLock(app);
  const logs = [];
  let r = await runUpdate({ dir: app, inherit: false, onLog: (l) => logs.push(l) });
  assert.equal(r.ok, true, `${r.message}\n${logs.join('\n')}`);
  assert.equal(version(app), '1.4.0');
  assert.ok(logs.some((l) => /restored package-lock\.json/.test(l)), logs.join('\n'));
  assert.ok(lockClean(app), 'npm install --no-save left the lockfile alone');
  // another local change: not overwritten, a clear message
  app = clone('lock-rel-other', '--depth', '1', '--branch', 'v1.0.0');
  dirtyLock(app);
  fs.appendFileSync(path.join(app, 'bin', 'zenoblue.js'), '// mine\n');
  r = await runUpdate({ dir: app, inherit: false, onLog: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.message, /git checkout v1\.4\.0 failed in .*local changes \(see: git -C/);
  assert.equal(version(app), '1.0.0');
  assert.match(fs.readFileSync(path.join(app, 'bin', 'zenoblue.js'), 'utf8'), /\/\/ mine/, 'the change is kept');

  // domek update, branch checkout (git pull)
  app = clone('lock-pull');
  git(app, 'reset', '-q', '--hard', 'v1.0.0');
  dirtyLock(app);
  r = await runUpdate({ dir: app, inherit: false, onLog: () => {} });
  assert.equal(r.ok, true, r.message);
  assert.equal(version(app), '1.4.0');
  assert.ok(lockClean(app));
  app = clone('lock-pull-other');
  git(app, 'reset', '-q', '--hard', 'v1.0.0');
  fs.appendFileSync(path.join(app, 'bin', 'zenoblue.js'), '// mine\n');
  r = await runUpdate({ dir: app, inherit: false, onLog: () => {} });
  assert.equal(r.ok, false);
  assert.match(r.message, /git pull failed in .*local changes/);

  // install.sh over a git install of the public repo (the release path) and over a developer checkout (the branch path)
  const gitconfig = `[url "file://${src}"]\n\tinsteadOf = https://github.com/bokamix/domek.sh.git\n`;
  const shCase = (name, { publicRepo, other }) => {
    const s = setup(name);
    fs.writeFileSync(path.join(s.h, '.gitconfig'), gitconfig);
    fs.mkdirSync(path.dirname(s.app), { recursive: true });
    assert.equal(git(tmp, 'clone', '-q', '--branch', 'main', `file://${src}`, s.app).status, 0);
    git(s.app, 'reset', '-q', '--hard', 'v1.0.0');
    if (publicRepo) git(s.app, 'remote', 'set-url', 'origin', 'https://github.com/bokamix/domek.sh.git');
    dirtyLock(s.app);
    if (other) fs.appendFileSync(path.join(s.app, 'bin', 'zenoblue.js'), '// mine\n');
    return s;
  };
  for (const publicRepo of [true, false]) {
    let s = shCase(`lock-sh-${publicRepo}`, { publicRepo });
    r = await runSh(s.env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(version(s.app), '1.4.0');
    assert.ok(lockClean(s.app), 'lockfile restored and not rewritten');
    s = shCase(`lock-sh-other-${publicRepo}`, { publicRepo, other: true });
    r = await runSh(s.env);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /git checkout \S+ failed in .*local changes \(see: git -C/);
    assert.doesNotMatch(r.stdout + r.stderr, /would be overwritten/, 'no raw git error on screen');
    assert.equal(version(s.app), '1.0.0');
  }
});

test('install.sh: ZENOBLUE_TARBALL + ZENOBLUE_TARBALL_SHA256 (no release lookup); the beta channel; a bad channel', async () => {
  publish();
  state.hits = [];
  let s = setup('tarball', { ZENOBLUE_TARBALL: packed.archive, ZENOBLUE_TARBALL_SHA256: packed.sha256.toUpperCase() });
  let r = await runSh(s.env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(version(s.app), '1.4.0');
  assert.equal(state.hits.length, 0, 'no release lookup');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.app, '.domek-install.json'), 'utf8')).release, undefined);
  r = await runSh(setup('tarball-bad', { ZENOBLUE_TARBALL: packed.archive, ZENOBLUE_TARBALL_SHA256: 'ab'.repeat(32) }).env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SHA-256 mismatch for zenoblue-1\.4\.0\.tar\.gz/);

  // a release with DOMEK_TARBALL_SHA256 set too: both must match
  s = setup('rel-extra', { ZENOBLUE_TARBALL_SHA256: 'ab'.repeat(32) });
  fs.mkdirSync(s.app, { recursive: true });
  fs.writeFileSync(path.join(s.app, '.zenoblue-install.json'), '{ "source": "x" }');
  r = await runSh(s.env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SHA-256 mismatch .*DOMEK_TARBALL_SHA256/);

  // beta picks v1.5.0-beta.1, which has no archive in this fake list → it says so (proves the choice)
  s = setup('beta', { ZENOBLUE_UPDATE_CHANNEL: 'beta' });
  fs.mkdirSync(s.app, { recursive: true });
  fs.writeFileSync(path.join(s.app, '.zenoblue-install.json'), '{ "source": "x" }');
  r = await runSh(s.env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /release v1\.5\.0-beta\.1 has no domek\.sh-1\.5\.0-beta\.1\.tar\.gz/);
  r = await runSh(setup('chan', { ZENOBLUE_UPDATE_CHANNEL: 'nightly' }).env);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /DOMEK_UPDATE_CHANNEL must be stable or beta/);
});
