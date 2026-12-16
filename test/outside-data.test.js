// a project with its data in ~/.domek/projects/<slug>-<hash>/ – the run can still write its outbox
// (~/.domek-outbox/…, not under the deny rule of ~/.domek/**), and only its own; --add-dir only on the run's
// folders; the data folder never jumps into a later .domek/ in the project; moveConfig home clears every old name.
// The fake claude applies no permission rules, so these tests check the generated settings / argv / guard answers.
import './_agy-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-out-')));
const HOME = path.join(tmp, 'home');
process.env.CCS_HOME = HOME;
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');

const config = await import('../src/core/config.js');
const migrate = await import('../src/core/migrate.js');
const store = await import('../src/core/store.js');
const io = await import('../src/mcp/io.js');
const runner = await import('../src/sessions/runner.js');
const rs = await import('../src/guards/run-settings.js');
const guard = await import('../src/guards/guard-commands.js');
const hook = await import('../src/guards/defer-hook.js');
const files = await import('../src/files/files.js');
const { homeDir } = await import('../src/core/registry.js');

const newDir = (name = 'p-') => fs.mkdtempSync(path.join(tmp, name));
const ZH = () => homeDir();

/** Claude Code's absolute rule (//abs, gitignore-like) → does it cover the path? (only the shapes Zeno writes) */
function ruleCovers(rule, p) {
  const m = /^(?:Edit|Write)\(\/\/(.*)\)$/.exec(rule);
  assert.ok(m, rule);
  const pat = '/' + m[1];
  if (pat.endsWith('/**')) {
    const base = pat.slice(0, -3);
    return p === base || p.startsWith(base + '/');
  }
  return p === pat;
}

function externalProject() {
  const dir = newDir();
  config.saveConfig(dir, config.emptyConfig());
  store.dataDir(dir);
  return dir;
}
const mkRun = (dir, id) => ({ id, agent: 'claude', cwd: dir, sessionId: '11111111-2222-3333-4444-555555555555', name: 'T', permissionMode: 'auto', scheduleId: 'sch1' });

test('outbox of an outside-data project: outside ~/.domek, not under any deny rule, --add-dir, hook knows it', () => {
  const dir = externalProject();
  assert.equal(migrate.dataInProject(dir), false);
  const id = '20261207-100000-t-aaaa';
  const run = mkRun(dir, id);
  const outbox = io.outboxDir(dir, id);
  assert.equal(path.dirname(path.dirname(outbox)), `${path.resolve(HOME)}-outbox`);
  assert.ok(!outbox.startsWith(path.resolve(HOME) + path.sep), 'not inside the zeno home');
  fs.mkdirSync(outbox, { recursive: true });
  // webhook request → inputs/<run>/request.json (a folder for --add-dir)
  const w = runner.writeInput(dir, id, { body: Buffer.from('{"a":1}'), headers: { 'content-type': 'application/json' } });
  assert.equal(w.file, path.join(store.dataPath(dir), 'inputs', id, 'request.json'));

  const settings = rs.runSettings(run, { projectDir: dir, execPath: process.execPath });
  const deny = settings.permissions.deny;
  assert.ok(deny.some((r) => ruleCovers(r, path.join(ZH(), 'approvals', 'x'))), 'the zeno home stays denied');
  assert.ok(deny.some((r) => ruleCovers(r, migrate.externalConfigPath(dir))), 'the outside config stays denied');
  for (const p of [outbox, path.join(outbox, 'report.md'), path.join(outbox, 'needs-input.json')]) {
    assert.ok(!deny.some((r) => ruleCovers(r, p)), `deny must not cover ${p}`);
  }
  const cmd = settings.hooks.PreToolUse[0].hooks[0].command;
  assert.ok(cmd.includes(`--outbox ${outbox}`) || cmd.includes(`--outbox '${outbox}'`), cmd);

  const args = runner.claudeRunArgs({ projectDir: dir, run, resume: false, io: { outbox, mcpConfig: path.join(tmp, 'mcp.json') }, pre: [] });
  const addDirs = args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]] : []));
  assert.ok(addDirs.includes(outbox), addDirs.join(' '));
  assert.ok(addDirs.includes(path.join(store.dataPath(dir), 'inputs', id)), 'the run’s own inputs folder');
  assert.ok(!addDirs.includes(path.join(store.dataPath(dir), 'inputs')), 'never the whole inputs/');
  assert.ok(!addDirs.includes(store.dataPath(dir)), 'never the whole data folder');
  const written = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
  assert.deepEqual(written.permissions.deny, deny);

  // the outbox keeps its ".domek/outbox/…" name in the API
  fs.writeFileSync(path.join(outbox, 'report.md'), 'r');
  const real = fs.realpathSync(path.join(outbox, 'report.md'));
  assert.equal(migrate.projectRelPath(dir, real), `.domek/outbox/${id}/report.md`);
  assert.equal(files.resolveIn(dir, `.domek/outbox/${id}/report.md`).real, real);
  assert.ok(migrate.insideProjectOrData(dir, real));
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing in the project folder');
});

test('night guard: the run writes its own outbox only; the rest of both homes stays blocked', async () => {
  const dir = externalProject();
  const id = '20261207-100000-t-bbbb';
  const own = io.outboxDir(dir, id);
  const other = io.outboxDir(dir, '20261207-100000-t-cccc');
  fs.mkdirSync(own, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  const ctx = { cwd: dir, roots: [dir], zenoHome: ZH(), ownOutbox: own };
  const write = (p) => guard.guardToolCall('Write', { file_path: p, content: 'x' }, ctx);
  assert.equal(write(path.join(own, 'report.md')), null);
  assert.equal(write(path.join(own, 'needs-input.json')), null);
  assert.ok(write(migrate.externalConfigPath(dir)), 'outside config blocked');
  assert.ok(write(path.join(store.dataPath(dir), 'runs', 'x.json')), 'history blocked');
  assert.ok(write(path.join(other, 'x.md')), 'another run’s outbox blocked');
  assert.ok(write(path.join(own, '..', 'x.md')), '.. out of the own outbox blocked');
  fs.symlinkSync(ZH(), path.join(own, 'esc'));
  assert.ok(write(path.join(own, 'esc', 'approvals.json')), 'symlink escape blocked');
  // without ownOutbox (another run, a chat) the whole outbox root is protected
  assert.ok(guard.guardToolCall('Write', { file_path: path.join(own, 'r.md') }, { ...ctx, ownOutbox: null }));
  // an "own outbox" inside the zeno home is never an exception
  assert.ok(guard.guardToolCall('Write', { file_path: path.join(ZH(), 'x', 'r.md') }, { ...ctx, ownOutbox: path.join(ZH(), 'x') }));
  // Bash
  assert.equal(guard.checkCommand(`cp /etc/hosts ${path.join(own, 'y.txt')}`, ctx), null);
  assert.ok(guard.checkCommand(`rm -rf ${migrate.outboxHome(ZH())}`, ctx), 'rm of the outbox root');
  assert.ok(guard.checkCommand(`rm -rf ${path.dirname(own)}`, ctx), 'rm of a parent');
  assert.ok(guard.checkCommand(`cp /etc/hosts ${path.join(other, 'y.txt')}`, ctx), 'another run’s outbox');
  // the hook reads --outbox from its own command line
  const out = [];
  const ev = { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(own, 'a.md'), content: 'x' }, cwd: dir };
  await hook.runHook(['--run', id, '--root', dir, '--outbox', own], { stdin: async () => JSON.stringify(ev), write: async (s) => out.push(s) });
  assert.ok(!out.join('').includes('night guard'), out.join(''));
  out.length = 0;
  await hook.runHook(['--run', id, '--root', dir], { stdin: async () => JSON.stringify(ev), write: async (s) => out.push(s) });
  assert.match(out.join(''), /night guard/);
});

test('114: ".." after a symlink and hard links do not get past the night guard (Write and Bash, project and outbox)', () => {
  const dir = externalProject();
  const id = '20261207-110000-t-dddd';
  const own = io.outboxDir(dir, id);
  fs.mkdirSync(own, { recursive: true });
  const data = store.dataPath(dir);
  const runs = path.join(data, 'runs');
  fs.mkdirSync(runs, { recursive: true });
  const state = path.join(data, 'state.json');
  fs.writeFileSync(state, '{}');
  const ctx = { cwd: dir, roots: [dir], zenoHome: ZH(), ownOutbox: own };
  const write = (p, c = ctx) => guard.guardToolCall('Write', { file_path: p, content: 'x' }, c);
  const cmd = (s, c = ctx) => guard.checkCommand(s, c);
  // lk → <data>/runs: lk/../state.json is <data>/state.json for the kernel
  for (const where of [own, dir]) {
    const lk = path.join(where, 'lk');
    fs.symlinkSync(runs, lk);
    const via = `${lk}/../state.json`;
    assert.ok(write(via), `Write ${via}`);
    assert.ok(write('lk/../state.json', { ...ctx, cwd: where }), 'Write, relative to cwd');
    assert.ok(cmd(`echo x > ${via}`), 'redirect');
    assert.ok(cmd(`echo x > lk/../state.json`, { ...ctx, cwd: where }), 'redirect relative to cwd');
    assert.ok(cmd(`cp /etc/hosts ${via}`), 'cp');
    assert.ok(cmd(`cd ${where} && cp /etc/hosts lk/../state.json`), 'cp after cd');
    assert.ok(cmd(`cd ${lk}/.. && touch state.json`), 'cd through the link');
    assert.ok(cmd(`tee ${via}`), 'tee');
    // a dangling link into the data folder is followed too
    const dl = path.join(where, 'dl');
    fs.symlinkSync(path.join(data, 'new.json'), dl);
    assert.ok(write(dl), 'dangling link');
    // a link to a folder of the data made on the same line: a symlink to a protected path is blocked …
    assert.ok(cmd(`ln -s ${runs} ${where}/l2 && echo x > ${where}/l2/../state.json`), 'ln -s to protected');
    // … and ".." after a folder that does not exist yet cannot be checked: blocked
    assert.ok(cmd(`mkdir -p ${where}/nx && echo x > ${where}/nx/../ok.txt`), '.. after a missing folder');
    fs.rmSync(lk);
    fs.rmSync(dl);
  }
  // hard links: ln / link / cp -l from a protected file, and writing to a file that has another name
  assert.ok(cmd(`ln ${state} ${own}/h`), 'ln (hard) from a protected file');
  assert.ok(cmd(`ln -f ${state} ${dir}/h`), 'ln -f');
  assert.ok(cmd(`link ${state} ${own}/h`), 'link');
  assert.ok(cmd(`cp -l ${state} ${own}/h`), 'cp -l');
  fs.linkSync(state, path.join(own, 'h'));
  assert.ok(write(path.join(own, 'h')), 'Write to a hard-linked file');
  assert.ok(guard.guardToolCall('Edit', { file_path: path.join(own, 'h'), old_string: 'a', new_string: 'b' }, ctx), 'Edit');
  assert.ok(cmd(`echo x > ${own}/h`), 'redirect to a hard-linked file');
  assert.ok(cmd(`echo x >> h`, { ...ctx, cwd: own }), 'append');
  assert.ok(cmd(`cp /etc/hosts ${own}/h`), 'cp over a hard-linked file');
  assert.equal(cmd(`rm ${own}/h`), null, 'removing the extra name is fine');
  fs.rmSync(path.join(own, 'h'));
  // unchanged: the own outbox stays writable, plain links inside it too, rm -rf of it is fine
  fs.mkdirSync(path.join(own, 'sub'));
  assert.equal(write(path.join(own, 'sub', '..', 'r.md')), null, '.. without a symlink');
  assert.equal(write('r.md', { ...ctx, cwd: own }), null);
  assert.equal(cmd(`echo x > ${own}/sub/../r.md`), null);
  fs.writeFileSync(path.join(own, 'a.txt'), 'a');
  assert.equal(cmd(`ln ${own}/a.txt ${own}/b.txt`), null, 'hard link inside the own outbox');
  assert.equal(cmd(`ln -s a.txt ${own}/c.txt`), null, 'symlink inside the own outbox');
  assert.equal(cmd(`rm -rf ${own}`), null, 'rm -rf of the own outbox');
  assert.equal(write(path.join(dir, 'src', 'x.js')), null, 'a project file');
});

test('in-project data: the outbox stays in <project>/.domek/outbox, no --outbox, no extra --add-dir', () => {
  const dir = newDir();
  fs.writeFileSync(path.join(dir, 'domek.json'), JSON.stringify({ schedules: [] }));
  fs.mkdirSync(path.join(dir, '.domek'));
  const id = '20261207-100000-t-dddd';
  assert.equal(io.outboxDir(dir, id), path.join(dir, '.domek', 'outbox', id));
  const settings = rs.runSettings(mkRun(dir, id), { projectDir: dir, execPath: process.execPath });
  assert.ok(!settings.hooks.PreToolUse[0].hooks[0].command.includes('--outbox'));
  assert.deepEqual(runner.outsideDataDirs(dir, mkRun(dir, id), { outbox: io.outboxDir(dir, id) }), []);
  const w = runner.writeInput(dir, id, { body: Buffer.from('x'), headers: {} });
  assert.equal(w.file, path.join(dir, '.domek', 'inputs', `${id}.json`));
});

test('Antigravity: --add-dir on the outbox and the run’s own folders in the outside data folder', () => {
  const dir = externalProject();
  const id = '20261207-100000-t-eeee';
  const outbox = io.outboxDir(dir, id);
  fs.mkdirSync(outbox, { recursive: true });
  runner.writeInput(dir, id, { body: Buffer.from('x'), headers: {} });
  const up = path.join(store.dataPath(dir), 'uploads', id);
  fs.mkdirSync(up, { recursive: true });
  const run = { ...mkRun(dir, id), agent: 'antigravity' };
  const args = runner.antigravityRunArgs({ projectDir: dir, run, resume: false, io: { outbox }, prompt: 'p', pre: [] });
  const addDirs = args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]] : []));
  assert.ok(addDirs.includes(outbox));
  assert.ok(addDirs.includes(up));
  assert.ok(addDirs.includes(path.join(store.dataPath(dir), 'inputs', id)));
  assert.ok(!addDirs.includes(path.join(store.dataPath(dir), 'inputs')));
  assert.equal(new Set(addDirs).size, addDirs.length, 'no duplicates');
});

test('a .domek/ that shows up later in an outside-data project does not move its data', () => {
  const dir = externalProject();
  const ext = migrate.externalProjectDir(dir);
  fs.mkdirSync(path.join(ext, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(ext, 'state.json'), '{}');
  fs.mkdirSync(path.join(dir, '.domek', 'runs'), { recursive: true }); // e.g. a checkout brings it
  assert.equal(store.dataPath(dir), ext);
  assert.equal(migrate.dataInProject(dir), false);
  // the other way: an old project with its data in the folder keeps it after `location home` (outside: config only)
  const old = newDir();
  fs.writeFileSync(path.join(old, 'domek.json'), JSON.stringify({ schedules: [] }));
  fs.mkdirSync(path.join(old, '.domek', 'runs'), { recursive: true });
  config.moveConfig(old, 'home');
  assert.deepEqual(fs.readdirSync(migrate.externalProjectDir(old)).sort(), ['domek.json', 'project.json']);
  assert.equal(store.dataPath(old), path.join(old, '.domek'));
  // Finder / editor junk next to the outside config is not data
  fs.writeFileSync(path.join(migrate.externalProjectDir(old), '.DS_Store'), 'x');
  fs.writeFileSync(path.join(migrate.externalProjectDir(old), 'domek.json~'), 'x');
  assert.equal(store.dataPath(old), path.join(old, '.domek'));
});

test('a run without a webhook gets --add-dir on its inputs/<run>/ from the start (answer files of request_input)', () => {
  const dir = externalProject();
  const id = '20261207-100000-t-ffff';
  const run = mkRun(dir, id);
  const prep = io.prepareRunIO(dir, run, { id: 'sch1', name: 'T', inputs: [{ name: 'doc', type: 'file' }] });
  assert.ok(fs.existsSync(io.inputsDir(dir, id)));
  const args = runner.claudeRunArgs({ projectDir: dir, run, resume: false, io: prep, pre: [] });
  const addDirs = args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]] : []));
  assert.ok(addDirs.includes(io.inputsDir(dir, id)), addDirs.join(' '));
  assert.ok(addDirs.some((d) => fs.realpathSync(d) === fs.realpathSync(prep.outbox)), 'and its outbox');
});

test('location home removes the old config names too and warns when git tracks the file', () => {
  const dir = newDir();
  fs.writeFileSync(path.join(dir, 'domek.json'), JSON.stringify({ schedules: [{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'new' }] }));
  fs.writeFileSync(path.join(dir, 'zenobot.json'), JSON.stringify({ schedules: [{ id: 'b', name: 'B', schedule: 'daily 9:00', prompt: 'old' }] }));
  fs.writeFileSync(path.join(dir, 'cc-scheduler.json'), JSON.stringify({ schedules: [] }));
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  const hasGit = git('init', '-q').status === 0;
  if (hasGit) git('add', 'domek.json');
  const r = config.moveConfig(dir, 'home');
  assert.equal(r.moved, true);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n !== '.git'), [], 'no config name left in the folder');
  assert.equal(r.removed.length, 3);
  assert.equal(config.loadConfig(dir).schedules[0].prompt, 'new', 'domek.json won');
  assert.equal(config.configLocation(dir).where, 'home');
  if (hasGit) {
    assert.deepEqual(r.tracked, [path.join(dir, 'domek.json')]);
    assert.match(r.warning, /tracked by git/);
  }
  // not tracked → no warning
  const b = newDir();
  fs.writeFileSync(path.join(b, 'domek.json'), JSON.stringify({ schedules: [] }));
  const r2 = config.moveConfig(b, 'home');
  assert.deepEqual(r2.tracked, []);
  assert.equal(r2.warning, undefined);
});
