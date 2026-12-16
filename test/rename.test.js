// Renames cc-scheduler → Zeno Bot (zenobot) → Zeno Blue (zenoblue) → domek.sh (domek): env fallback over four
// generations, migration of ~/.zenoblue / ~/.zenobot / ~/.cc-scheduler (and ~/.zenoblue-outbox) and of project files
// (every old generation, in the folder and in ~/.domek/projects/), CLI aliases, skill, old stored file names.
// Everything runs in temp folders: HOME is replaced for the child processes, never the real ~/.zenoblue or ~/.zeno.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(root, 'bin', 'domek.js');
const ZBL_ALIAS = path.join(root, 'bin', 'zenoblue.js');
const ZB_ALIAS = path.join(root, 'bin', 'zenobot.js');
const ALIAS = path.join(root, 'bin', 'ccs.js');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'domek-rename-')));
process.env.CCS_HOME = path.join(tmp, 'ccs-home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const { envVar, envPair, PROCESS_RE } = await import('../src/core/brand.js');
const mig = await import('../src/core/migrate.js');

const GEN = {
  zenoblue: { dir: '.zenoblue', cfg: 'zenoblue.json' },
  zenobot: { dir: '.zenobot', cfg: 'zenobot.json' },
  'cc-scheduler': { dir: '.cc-scheduler', cfg: 'cc-scheduler.json' },
};
/** <slug>-<hash> of a project's outside folder (src/migrate.js externalProjectDir), for a layout made by hand. */
const extName = (p) => {
  const abs = fs.realpathSync.native(p);
  const slug = path.basename(abs).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  return `${slug}-${crypto.createHash('sha256').update(abs).digest('hex').slice(0, 12)}`;
};

/**
 * A fake old install in a temp HOME. gen 'zenoblue': ~/.zenoblue (+ ~/.zenobot and ~/.cc-scheduler → .zenoblue, the
 * state after the earlier renames, and ~/.zenoblue-outbox), projects with zenoblue.json / .zenoblue/ and one project p3
 * whose config lives outside (~/.domek/projects/<slug>-<hash>/domek.json, the default since 112);
 * gen 'zenobot': ~/.zenobot (+ ~/.cc-scheduler → .zenobot); gen 'cc-scheduler': only ~/.cc-scheduler.
 * Registry of the projects, a serve token, webhooks, history.
 */
function legacyLayout(name, gen = 'cc-scheduler') {
  const base = path.join(tmp, name);
  const home = path.join(base, 'home');
  const { dir: dirName, cfg: cfgName } = GEN[gen];
  const old = path.join(home, dirName);
  const projects = ['p1', 'p2'].map((p) => path.join(base, p));
  const ext = gen === 'zenoblue' ? path.join(base, 'p3') : null;
  fs.mkdirSync(path.join(old, 'history'), { recursive: true });
  fs.writeFileSync(path.join(old, 'config.json'), JSON.stringify({ serveToken: 'tok-123', command: 'claude' }));
  fs.writeFileSync(path.join(old, 'projects.json'), JSON.stringify({ projects: [...projects, ...(ext ? [ext] : [])].map((p) => ({ path: p, approved: true })) }));
  fs.writeFileSync(path.join(old, 'hooks.json'), JSON.stringify({ hooks: [{ key: 'k1', token: 'secret' }] }));
  fs.writeFileSync(path.join(old, 'history', 'r1.json'), JSON.stringify({ id: 'r1', project: projects[0], status: 'success' }));
  if (gen === 'zenobot') fs.symlinkSync('.zenobot', path.join(home, '.cc-scheduler'));
  if (gen === 'zenoblue') {
    fs.symlinkSync('.zenoblue', path.join(home, '.zenobot'));
    fs.symlinkSync('.zenoblue', path.join(home, '.cc-scheduler'));
    fs.mkdirSync(path.join(home, '.zenoblue-outbox', 'x'), { recursive: true });
    fs.writeFileSync(path.join(home, '.zenoblue-outbox', 'x', 'report.md'), 'out');
  }
  for (const p of projects) {
    fs.mkdirSync(path.join(p, dirName, 'runs'), { recursive: true });
    fs.writeFileSync(path.join(p, dirName, '.gitignore'), '*\n');
    fs.writeFileSync(path.join(p, dirName, 'runs', 'r1.json'), JSON.stringify({ id: 'r1', scheduleId: 'a', name: 'A', status: 'success', startedAt: new Date().toISOString() }));
    fs.writeFileSync(path.join(p, cfgName), JSON.stringify({ command: 'claude', schedules: [{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x', enabled: false }] }));
  }
  let extDir = null;
  if (ext) {
    fs.mkdirSync(ext);
    extDir = path.join(old, 'projects', extName(ext));
    fs.mkdirSync(path.join(extDir, 'runs'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'zenoblue.json'), JSON.stringify({ command: 'claude', schedules: [{ id: 'ext-task', name: 'Outside', schedule: 'daily 9:00', prompt: 'x', enabled: false }] }));
    fs.writeFileSync(path.join(extDir, 'project.json'), JSON.stringify({ path: ext }));
  }
  return { base, home, old, projects, ext, extDir, dirName, cfgName };
}

/** The CLI with a temp HOME and no *_HOME override – the default ~/.domek path and its migration. */
function cli(bin, home, args, extra = {}, cwd = tmp) {
  const env = { ...process.env, HOME: home, ...extra };
  for (const k of ['CCS_HOME', 'ZENOBOT_HOME', 'ZENOBLUE_HOME', 'DOMEK_HOME']) delete env[k];
  return spawnSync(process.execPath, [bin, ...args], { env, cwd, encoding: 'utf8' });
}

test('envVar: DOMEK_* first, then the old ZENOBLUE_*, ZENOBOT_* and CCS_*, empty = unset; envPair sets all four', () => {
  const P = ['DOMEK_', 'ZENOBLUE_', 'ZENOBOT_', 'CCS_'];
  for (const p of P) delete process.env[`${p}X_TEST`];
  process.env.CCS_X_TEST = 'oldest';
  assert.equal(envVar('X_TEST'), 'oldest');
  process.env.ZENOBOT_X_TEST = 'older';
  assert.equal(envVar('X_TEST'), 'older');
  process.env.ZENOBLUE_X_TEST = 'old';
  assert.equal(envVar('X_TEST'), 'old');
  process.env.DOMEK_X_TEST = 'new';
  assert.equal(envVar('X_TEST'), 'new');
  process.env.DOMEK_X_TEST = '';
  assert.equal(envVar('X_TEST'), 'old');
  process.env.ZENOBLUE_X_TEST = '';
  assert.equal(envVar('X_TEST'), 'older');
  for (const p of P) delete process.env[`${p}X_TEST`];
  assert.equal(envVar('X_TEST'), undefined);
  assert.equal(envVar('Y', { ZENOBOT_Y: 'from-arg' }), 'from-arg');
  assert.deepEqual(envPair('RETURN_FILE', '/f'), { DOMEK_RETURN_FILE: '/f', ZENOBLUE_RETURN_FILE: '/f', ZENOBOT_RETURN_FILE: '/f', CCS_RETURN_FILE: '/f' });
});

test('DOMEK_HOME wins over ZENOBLUE_HOME and CCS_HOME; ZENOBLUE_HOME still works alone', () => {
  const home = path.join(tmp, 'dm-home');
  const zblHome = path.join(tmp, 'zbl-home');
  const r = spawnSync(process.execPath, [BIN, 'serve', '--show-token'], { env: { ...process.env, DOMEK_HOME: home, ZENOBLUE_HOME: zblHome }, cwd: tmp, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(home, 'config.json')));
  assert.ok(!fs.existsSync(path.join(zblHome, 'config.json')));
  assert.ok(!fs.existsSync(path.join(process.env.CCS_HOME, 'config.json')));
  const r2 = spawnSync(process.execPath, [BIN, 'serve', '--show-token'], { env: { ...process.env, ZENOBLUE_HOME: zblHome }, cwd: tmp, encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(fs.existsSync(path.join(zblHome, 'config.json')));
});

test('PROCESS_RE: old and new command lines, never the unrelated zeno app nor a folder that is merely called domek', () => {
  assert.ok(PROCESS_RE.test('/usr/bin/node /opt/x/bin/domek.js daemon --background'));
  assert.ok(PROCESS_RE.test('/usr/local/bin/domek serve'));
  assert.ok(PROCESS_RE.test('/usr/local/bin/node /home/u/.domek/app/bin/zenoblue.js serve'));
  assert.ok(PROCESS_RE.test('/usr/bin/node /opt/x/bin/zenoblue.js daemon --background'));
  assert.ok(PROCESS_RE.test('/usr/bin/node /opt/x/bin/zenobot.js daemon --background'));
  assert.ok(PROCESS_RE.test('/usr/local/bin/node /home/u/.cc-scheduler/app/bin/ccs.js daemon'));
  assert.ok(PROCESS_RE.test('/usr/local/bin/node /home/u/.local/bin/zb daemon --background'));
  assert.equal(PROCESS_RE.test('/usr/bin/node /Users/u/code/domek-site/server.js'), false);
  assert.equal(PROCESS_RE.test('/usr/bin/node /Users/u/code/domek.sh/dev.js'), false);
  assert.equal(PROCESS_RE.test('/usr/local/bin/zeno serve'), false);
  assert.equal(PROCESS_RE.test('/usr/bin/zbarimg x'), false);
  assert.equal(PROCESS_RE.test('/Users/u/.zeno/bin/zeno'), false);
  assert.equal(PROCESS_RE.test('/Users/u/.zeno/app/main.js --zeno'), false);
  assert.equal(PROCESS_RE.test('/usr/bin/accsd'), false);
});

test('Zeno Blue install: ~/.zenoblue → ~/.domek and ~/.zenoblue-outbox → ~/.domek-outbox (symlinks left, older links re-pointed); outside config read, renamed on use; second start changes nothing', async () => {
  const L = legacyLayout('home-zbl', 'zenoblue');
  const r1 = cli(ZBL_ALIAS, L.home, ['projects']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stderr, /zenoblue is now domek/);
  assert.match(r1.stderr, /moved .*\.zenoblue → .*\.domek/);
  const home = path.join(L.home, '.domek');
  assert.ok(fs.lstatSync(home).isDirectory());
  assert.equal(fs.readlinkSync(L.old), '.domek', 'old path is a symlink');
  for (const n of ['.zenobot', '.cc-scheduler']) assert.equal(fs.readlinkSync(path.join(L.home, n)), '.domek', `${n} points straight at the new folder`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).serveToken, 'tok-123');
  assert.equal(JSON.parse(fs.readFileSync(path.join(L.old, 'config.json'), 'utf8')).serveToken, 'tok-123', 'old paths still resolve');
  assert.ok(fs.existsSync(path.join(home, 'history', 'r1.json')));
  assert.ok(fs.existsSync(path.join(home, 'hooks.json')));
  // the outboxes next to it
  assert.ok(fs.lstatSync(path.join(L.home, '.domek-outbox')).isDirectory());
  assert.equal(fs.readlinkSync(path.join(L.home, '.zenoblue-outbox')), '.domek-outbox');
  assert.equal(fs.readFileSync(path.join(L.home, '.domek-outbox', 'x', 'report.md'), 'utf8'), 'out');
  for (const p of [...L.projects, L.ext]) assert.match(r1.stdout, new RegExp(path.basename(p)));
  assert.ok(fs.existsSync(path.join(L.projects[0], 'zenoblue.json')), 'a read does not rename project files');
  // the project whose config lives outside: its zenoblue.json there is read (list), not renamed by a read
  const extNow = path.join(home, 'projects', path.basename(L.extDir));
  const l = cli(BIN, L.home, ['list'], {}, L.ext);
  assert.equal(l.status, 0, l.stderr);
  assert.match(l.stdout, /ext-task/);
  assert.ok(fs.existsSync(path.join(extNow, 'zenoblue.json')));
  // a write (here: the zb alias adds a task) renames it to domek.json first, the old task stays
  const zbLink = path.join(L.base, 'zb');
  fs.symlinkSync(ZBL_ALIAS, zbLink);
  const add = cli(zbLink, L.home, ['add', '--name', 'Second', '--schedule', 'daily 10:00', '--prompt', 'y'], {}, L.ext);
  assert.equal(add.status, 0, add.stderr);
  assert.doesNotMatch(add.stderr, /is now domek/, 'zb stays a silent alias');
  assert.ok(!fs.existsSync(path.join(extNow, 'zenoblue.json')));
  const cfg = JSON.parse(fs.readFileSync(path.join(extNow, 'domek.json'), 'utf8'));
  assert.deepEqual(cfg.schedules.map((s) => s.name), ['Outside', 'Second']);
  const tok = cli(BIN, L.home, ['serve', '--show-token']);
  assert.equal(tok.stdout.split('\n')[0], 'tok-123');
  assert.doesNotMatch(tok.stderr, /moved|is now/);
  const r2 = cli(BIN, L.home, ['projects']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stderr, '');
  assert.equal(fs.readFileSync(path.join(home, 'migration.log'), 'utf8').match(/moved/g).length, 2, 'home + outbox, once');
});

test('first start from a Zeno Bot layout: ~/.zenobot → ~/.domek (symlinks left, ~/.cc-scheduler re-pointed), token/registry/history kept', () => {
  const L = legacyLayout('home-zb', 'zenobot');
  const r1 = cli(ZB_ALIAS, L.home, ['projects']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stderr, /zenobot is now domek/);
  assert.equal(r1.stderr.match(/is now domek/g).length, 1, 'one notice through the alias chain');
  assert.match(r1.stderr, /moved .*\.zenobot → .*\.domek/);
  const home = path.join(L.home, '.domek');
  assert.ok(fs.lstatSync(home).isDirectory());
  assert.equal(fs.readlinkSync(L.old), '.domek');
  assert.equal(fs.readlinkSync(path.join(L.home, '.cc-scheduler')), '.domek');
  assert.ok(!fs.existsSync(path.join(L.home, '.zenoblue')), 'no in-between folder');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).serveToken, 'tok-123');
  for (const p of L.projects) assert.match(r1.stdout, new RegExp(path.basename(p)));
  assert.ok(fs.existsSync(path.join(L.projects[0], 'zenobot.json')), 'a read does not rename project files');
});

test('first start from the oldest layout: ~/.cc-scheduler → ~/.domek directly (symlink left), token/registry/history kept', () => {
  const L = legacyLayout('home1');
  const r1 = cli(ALIAS, L.home, ['projects']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stderr, /ccs is now domek/);
  assert.match(r1.stderr, /moved .*\.cc-scheduler → .*\.domek/);
  const home = path.join(L.home, '.domek');
  assert.ok(fs.lstatSync(home).isDirectory());
  assert.equal(fs.readlinkSync(L.old), '.domek');
  assert.ok(!fs.existsSync(path.join(L.home, '.zenobot')) && !fs.existsSync(path.join(L.home, '.zenoblue')), 'no in-between folder');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).serveToken, 'tok-123');
  assert.ok(fs.existsSync(path.join(home, 'history', 'r1.json')));
  assert.ok(fs.existsSync(path.join(home, 'hooks.json')));
  assert.match(fs.readFileSync(path.join(home, 'migration.log'), 'utf8'), /moved/);
  for (const p of L.projects) assert.match(r1.stdout, new RegExp(path.basename(p)));
  assert.ok(fs.existsSync(path.join(L.projects[0], 'cc-scheduler.json')));
  const r2 = cli(BIN, L.home, ['projects']);
  assert.equal(r2.stderr, '');
});

test('two processes starting at once: one moves, the other waits – nothing lost, no nested copy', async () => {
  const L = legacyLayout('home2', 'zenoblue');
  const env = { ...process.env, HOME: L.home };
  delete env.CCS_HOME;
  const run = () =>
    new Promise((ok) => {
      const c = spawn(process.execPath, [BIN, 'serve', '--show-token'], { env, cwd: tmp });
      let out = '';
      let err = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (err += d));
      c.on('close', (code) => ok({ code, out, err }));
    });
  const all = await Promise.all([run(), run(), run()]);
  for (const r of all) {
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.split('\n')[0], 'tok-123');
  }
  const home = path.join(L.home, '.domek');
  assert.ok(fs.lstatSync(L.old).isSymbolicLink());
  assert.ok(!fs.existsSync(path.join(home, '.zenoblue')), 'no nested copy');
  assert.ok(!fs.existsSync(path.join(L.home, '.domek-outbox', '.zenoblue-outbox')), 'no nested outbox');
  assert.ok(!fs.existsSync(`${home}.migrating`), 'lock released');
  assert.equal(fs.readFileSync(path.join(home, 'migration.log'), 'utf8').match(/moved .*\.zenoblue →/g).length, 1);
});

test('migrateHome: a fresh lock of another process is waited for, a stale one is taken over; old daemon stopped first', async () => {
  const L = legacyLayout('home3', 'zenoblue');
  const home = path.join(L.home, '.domek');
  const legacy = ['.zenoblue', '.zenobot', '.cc-scheduler'].map((n) => path.join(L.home, n));
  fs.mkdirSync(`${home}.migrating`);
  assert.equal(mig.migrateHome(home, legacy, { lockWaitMs: 300 }), 'waited');
  assert.ok(fs.lstatSync(L.old).isDirectory() && !fs.lstatSync(L.old).isSymbolicLink(), 'not moved under a foreign lock');
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(`${home}.migrating`, old, old);
  // a stand-in for the old daemon: its command line contains "zenoblue"
  const d = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'zenoblue-daemon-standin'], { detached: true, stdio: 'ignore' });
  d.unref();
  fs.writeFileSync(path.join(L.old, 'daemon.pid'), String(d.pid));
  assert.equal(mig.migrateHome(home, legacy, { daemonWaitMs: 300 }), 'moved');
  await new Promise((ok) => setTimeout(ok, 300));
  assert.throws(() => process.kill(d.pid, 0), 'old daemon stopped');
  assert.match(fs.readFileSync(path.join(home, 'migration.log'), 'utf8'), /stopped the daemon of the old version/);
  assert.equal(mig.migrateHome(home, legacy), 'present');
});

for (const gen of ['zenoblue', 'zenobot', 'cc-scheduler']) {
  test(`project (${gen}): old names are read until the project is used; engine start renames; history kept; idempotent`, async () => {
    const { Engine } = await import('../src/core/engine.js');
    const { loadConfig, configPath, saveConfig, findProjectDir } = await import('../src/core/config.js');
    const { listRuns, dataPath } = await import('../src/core/store.js');
    const { approveProject, projectApproval, fileConfig } = await import('../src/core/registry.js');
    const L = legacyLayout(`proj-${gen}`, gen);
    const [p1, p2] = L.projects;
    approveProject(p1); // a real signature of the file – it must survive the rename
    assert.equal(projectApproval(p1, fileConfig(p1).config).approved, true);
    assert.equal(configPath(p1), path.join(p1, L.cfgName));
    assert.equal(dataPath(p1), path.join(p1, L.dirName));
    assert.equal(loadConfig(p1).schedules[0].id, 'a');
    assert.equal(listRuns(p1)[0].id, 'r1');
    fs.mkdirSync(path.join(p1, 'sub'));
    assert.equal(findProjectDir(path.join(p1, 'sub')), p1);
    assert.ok(fs.existsSync(path.join(p1, L.cfgName)), 'findProjectDir does not migrate');
    const e = new Engine(p1, { mode: 'test' }).start();
    e.stop();
    assert.ok(fs.existsSync(path.join(p1, 'domek.json')));
    assert.ok(!fs.existsSync(path.join(p1, L.cfgName)));
    assert.ok(fs.existsSync(path.join(p1, '.domek', 'runs', 'r1.json')));
    assert.ok(fs.existsSync(path.join(p1, '.domek', '.gitignore')), 'the self-ignoring .gitignore moves along');
    assert.ok(!fs.existsSync(path.join(p1, L.dirName)));
    assert.equal(listRuns(p1)[0].id, 'r1');
    assert.equal(projectApproval(p1, fileConfig(p1).config).approved, true, 'still approved under the new name');
    mig.resetMigrationMemo();
    assert.equal(mig.migrateProject(p1), true, 'idempotent');
    saveConfig(p2, { ...loadConfig(p2).config, command: 'other' });
    assert.equal(JSON.parse(fs.readFileSync(path.join(p2, 'domek.json'), 'utf8')).command, 'other');
    assert.ok(!fs.existsSync(path.join(p2, L.cfgName)));
    assert.ok(fs.existsSync(path.join(p2, '.domek', 'runs')));
  });
}

test('project with several old generations: the newest (zenoblue) wins, the older are left alone', () => {
  const p = path.join(tmp, 'proj-all');
  for (const g of Object.values(GEN)) {
    fs.mkdirSync(path.join(p, g.dir), { recursive: true });
    fs.writeFileSync(path.join(p, g.cfg), JSON.stringify({ schedules: [], command: g.cfg }));
  }
  assert.equal(mig.projectConfigPath(p), path.join(p, 'zenoblue.json'));
  assert.equal(mig.projectDataPath(p), path.join(p, '.zenoblue'));
  assert.equal(mig.migrateProject(p), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(p, 'domek.json'), 'utf8')).command, 'zenoblue.json');
  for (const n of ['zenobot.json', 'cc-scheduler.json', '.zenobot', '.cc-scheduler']) assert.ok(fs.existsSync(path.join(p, n)), n);
});

for (const gen of ['zenoblue', 'zenobot', 'cc-scheduler']) {
  test(`project used by a running old version (live lock in ${GEN[gen].dir}/): not moved, not taken over`, async () => {
    const { acquireLock, readLock, dataPath } = await import('../src/core/store.js');
    const { configPath } = await import('../src/core/config.js');
    const L = legacyLayout(`proj-lock-${gen}`, gen);
    const [p1] = L.projects;
    const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const now = new Date().toISOString();
      fs.writeFileSync(path.join(p1, L.dirName, 'lock'), JSON.stringify({ pid: old.pid, mode: 'daemon', since: now, heartbeat: now }));
      assert.equal(mig.migrateProject(p1), false);
      assert.equal(configPath(p1), path.join(p1, L.cfgName));
      assert.equal(dataPath(p1), path.join(p1, L.dirName));
      assert.equal(acquireLock(p1, 'tui'), false);
      assert.equal(readLock(p1).pid, old.pid);
      // even when .domek/ exists (the old process recreated its folder next to it): the old lock still blocks
      fs.mkdirSync(path.join(p1, '.domek'));
      assert.equal(acquireLock(p1, 'tui'), false);
      assert.equal(readLock(p1).legacy, true);
    } finally {
      old.kill();
    }
  });
}

test('outside config of a running old version (fresh lock of another process next to it): not renamed until it is gone', () => {
  const p = path.join(tmp, 'proj-ext-lock');
  fs.mkdirSync(p);
  const ext = mig.externalProjectDir(p);
  fs.mkdirSync(ext, { recursive: true });
  fs.writeFileSync(path.join(ext, 'zenoblue.json'), JSON.stringify({ schedules: [] }));
  const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(ext, 'lock'), JSON.stringify({ pid: old.pid, mode: 'daemon', since: now, heartbeat: now }));
    assert.equal(mig.migrateProject(p), false);
    assert.equal(mig.projectConfigPath(p), path.join(ext, 'zenoblue.json'), 'the old name is still read');
  } finally {
    old.kill();
  }
  fs.rmSync(path.join(ext, 'lock'));
  mig.resetMigrationMemo();
  assert.equal(mig.migrateProject(p), true);
  assert.equal(mig.projectConfigPath(p), path.join(ext, 'domek.json'));
  assert.ok(!fs.existsSync(path.join(ext, 'zenoblue.json')));
  // the same for a config in the project folder whose data (and lock) is outside
  const q = path.join(tmp, 'proj-ext-lock-in');
  fs.mkdirSync(q);
  fs.writeFileSync(path.join(q, 'zenoblue.json'), JSON.stringify({ schedules: [] }));
  const qx = mig.ensureExternalProjectDir(q);
  const old2 = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(qx, 'lock'), JSON.stringify({ pid: old2.pid, mode: 'daemon', since: now, heartbeat: now }));
    assert.equal(mig.migrateProject(q), false);
    assert.ok(fs.existsSync(path.join(q, 'zenoblue.json')));
  } finally {
    old2.kill();
  }
});

test('stored ".zenoblue/…" names (history, chats from before the rename) still resolve – outside data and the project’s own folder', async () => {
  const { resolveIn } = await import('../src/files/files.js');
  // outside data: ~/.domek/projects/<slug>-<hash>/uploads/…
  const p = path.join(tmp, 'proj-rel-out');
  fs.mkdirSync(p);
  const ext = mig.ensureExternalProjectDir(p);
  fs.mkdirSync(path.join(ext, 'uploads', 't1'), { recursive: true });
  fs.writeFileSync(path.join(ext, 'uploads', 't1', 'a.txt'), 'A');
  assert.equal(mig.canonicalRel(p, '.zenoblue/uploads/t1/a.txt'), '.domek/uploads/t1/a.txt');
  assert.equal(mig.projectAbsPath(p, '.zenoblue/uploads/t1/a.txt'), path.join(ext, 'uploads', 't1', 'a.txt'));
  const r = resolveIn(p, '.zenoblue/uploads/t1/a.txt');
  assert.ok(r.ok, r.error);
  assert.equal(fs.readFileSync(r.real, 'utf8'), 'A');
  // a project whose own .zenoblue/ was renamed to .domek/
  const q = path.join(tmp, 'proj-rel-in');
  fs.mkdirSync(path.join(q, '.domek', 'uploads', 't1'), { recursive: true });
  fs.writeFileSync(path.join(q, '.domek', 'uploads', 't1', 'b.txt'), 'B');
  fs.mkdirSync(path.join(q, '.domek', 'runs'));
  const r2 = resolveIn(q, '.zenoblue/uploads/t1/b.txt');
  assert.ok(r2.ok, r2.error);
  assert.equal(fs.readFileSync(r2.real, 'utf8'), 'B');
  // a project not migrated yet keeps its old folder name; a plain project path is untouched
  const s = path.join(tmp, 'proj-rel-old');
  fs.mkdirSync(path.join(s, '.zenoblue', 'uploads'), { recursive: true });
  assert.equal(mig.canonicalRel(s, '.zenoblue/uploads/x'), '.zenoblue/uploads/x');
  assert.equal(mig.canonicalRel(s, '.domek/uploads/x'), '.zenoblue/uploads/x');
  assert.equal(mig.canonicalRel(s, 'src/.zenoblue/x'), 'src/.zenoblue/x');
  // outside data: a stray .zenoblue/ in the project does not take over the old names
  fs.mkdirSync(path.join(p, '.zenoblue'));
  assert.equal(mig.canonicalRel(p, '.zenoblue/uploads/t1/a.txt'), '.domek/uploads/t1/a.txt');
});

test('aliases: zenoblue / zenobot / ccs print one notice line and work; zb links (to bin/domek.js, bin/zenoblue.js or bin/zenobot.js) are silent; package.json bins', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const [bin, name] of [[ZBL_ALIAS, 'zenoblue'], [ZB_ALIAS, 'zenobot'], [ALIAS, 'ccs']]) {
    const r = spawnSync(process.execPath, [bin, '--version'], { env: process.env, encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stderr.trim().split('\n').length, 1);
    assert.match(r.stderr, new RegExp(`${name} is now domek`));
    assert.equal(r.stdout.trim().includes(pkg.version), true);
  }
  for (const [i, target] of [BIN, ZBL_ALIAS, ZB_ALIAS].entries()) {
    const link = path.join(tmp, `zb${i}`, 'zb');
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(target, link);
    const zb = spawnSync(process.execPath, [link, '--version'], { env: process.env, encoding: 'utf8' });
    assert.equal(zb.status, 0);
    assert.equal(zb.stderr, '', target);
  }
  const z = spawnSync(process.execPath, [BIN, '--version'], { env: process.env, encoding: 'utf8' });
  assert.equal(z.stderr, '');
  assert.equal(pkg.name, 'domek.sh'); // the npm package (the command is domek)
  assert.deepEqual(pkg.bin, { domek: 'bin/domek.js', zb: 'bin/domek.js' }); // the old names only through install.sh, for installs from before the renames
  const help = spawnSync(process.execPath, [BIN, '--help'], { env: process.env, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^domek\.sh – /);
  assert.match(help.stdout, /\n  domek list /);
});

test('skill install: new name domek, the old zenoblue, zenobot and cc-scheduler skills are removed', async () => {
  const { installSkill, skillPath } = await import('../src/guards/skill.js');
  const olds = ['zenoblue', 'zenobot', 'cc-scheduler'].map((n) => path.join(process.env.CCS_SKILLS_DIR, n));
  for (const o of olds) {
    fs.mkdirSync(o, { recursive: true });
    fs.writeFileSync(path.join(o, 'SKILL.md'), 'old');
  }
  installSkill();
  assert.equal(skillPath(), path.join(process.env.CCS_SKILLS_DIR, 'domek', 'SKILL.md'));
  assert.match(fs.readFileSync(skillPath(), 'utf8'), /^---\nname: domek/);
  for (const o of olds) assert.ok(!fs.existsSync(o), o);
});
