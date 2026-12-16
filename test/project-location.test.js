// adding a folder writes nothing into it – config and data in ~/.domek/projects/<slug>-<hash>/;
// domek.json in the folder only on request (--in-project / inProject / zenoblue location project). Fake `claude`.
import './_agy-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'bin', 'domek.js');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-loc-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (process.argv.includes('--json-schema')) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { status: 'done', summary: 'ok', steps: [], suggestions: [] } }));
    return;
  }
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd() }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input, num_turns: 1, session_id: sid, permission_denials: [] }));
});
`,
);
fs.chmodSync(fake, 0o755);
const HOME = path.join(tmp, 'home');
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = HOME;
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';

const config = await import('../src/core/config.js');
const registry = await import('../src/core/registry.js');
const store = await import('../src/core/store.js');
const migrate = await import('../src/core/migrate.js');
const { Engine } = await import('../src/core/engine.js');
const { Hub } = await import('../src/core/hub.js');
const appdata = await import('../src/appdata.js');

const newDir = (name = 'p-') => fs.mkdtempSync(path.join(tmp, name));
const ls = (d) => fs.readdirSync(d).sort();
const cli = (args, cwd) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
const hold = () => setInterval(() => {}, 1000); // the agent process is unref'd

test('Add folder in the app: nothing in the folder; config + project.json in ~/.domek/projects/<slug>-<hash>/', () => {
  const dir = newDir('My Proj-');
  fs.writeFileSync(path.join(dir, 'README.md'), 'x');
  const hub = new Hub({ mode: 'serve' });
  const r = appdata.saveProject(hub, dir, 'claude');
  assert.equal(r.ok, true, r.error);
  assert.ok(!r.pending);
  assert.deepEqual(ls(dir), ['README.md'], 'nothing written into the project');
  const ext = migrate.externalProjectDir(dir);
  assert.equal(path.dirname(ext), path.join(HOME, 'projects'));
  assert.match(path.basename(ext), /^my-proj-[a-z0-9-]*-[0-9a-f]{12}$/);
  assert.equal(config.configPath(dir), path.join(ext, 'domek.json'));
  assert.ok(fs.existsSync(config.configPath(dir)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(ext, 'project.json'), 'utf8')).path, dir);
  assert.equal(config.configLocation(dir).where, 'home');
  assert.ok(config.projectConfigExists(dir));
  assert.ok(!config.hasProjectConfig(dir), 'discovery sees no file in the folder');
  assert.ok(registry.listProjects().includes(dir));
  assert.ok(registry.projectApproval(dir, registry.fileConfig(dir).config).approved);
  // the hub runs it (a config anywhere counts)
  hub.sync();
  assert.ok(hub.engines.get(dir), 'an engine for the project');
  hub.stop();
  assert.deepEqual(ls(dir), ['README.md'], 'still nothing after the engine ran (lock, state outside)');
  // a subfolder finds its project (CLI commands run there)
  fs.mkdirSync(path.join(dir, 'src'));
  assert.equal(config.findProjectDir(path.join(dir, 'src')), dir);
});

test('an automation in the outside config runs on schedule; its history stays outside the folder', async () => {
  const dir = newDir();
  config.saveConfig(dir, config.emptyConfig());
  registry.registerProject(dir, { approve: true });
  config.upsertSchedule(dir, null, { name: 'Daily', schedule: 'daily 9:00', prompt: 'hello' });
  assert.ok(registry.projectApproval(dir, registry.fileConfig(dir).config).approved, 'Zeno wrote it – still approved');
  const e = new Engine(dir, { mode: 'test' });
  const done = [];
  const fire = e.fire.bind(e);
  e.fire = (...a) => {
    const r = fire(...a);
    done.push(r.done);
    return r;
  };
  const h = hold();
  try {
    e.tick(new Date('2026-11-28T08:59:00'));
    e.tick(new Date('2026-11-28T09:00:20'));
    assert.equal(done.length, 1, 'fired');
    await Promise.all(done);
  } finally {
    clearInterval(h);
    e.stop();
  }
  const runs = store.listRuns(dir);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'success', JSON.stringify(runs[0]));
  assert.equal(store.dataPath(dir), migrate.externalProjectDir(dir));
  assert.ok(fs.existsSync(path.join(store.dataPath(dir), 'runs', `${runs[0].id}.json`)));
  assert.ok(!fs.existsSync(path.join(store.dataPath(dir), '.gitignore')), 'no .gitignore outside the project');
  assert.deepEqual(ls(dir), [], 'nothing in the project folder');
});

test('CLI: init writes nothing into the folder; --in-project writes domek.json there; location moves both ways', () => {
  const a = newDir();
  let r = cli(['init', '--yes', '--command', 'claude'], a);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ls(a), []);
  assert.ok(fs.existsSync(path.join(migrate.externalProjectDir(a), 'domek.json')));
  r = cli(['location', '--path'], a);
  assert.equal(r.stdout.trim(), path.join(migrate.externalProjectDir(a), 'domek.json'));

  const b = newDir();
  r = cli(['init', '--yes', '--command', 'claude', '--in-project'], b);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ls(b), ['domek.json'], 'only the config; the data stays outside');
  assert.ok(!fs.existsSync(migrate.externalConfigPath(b)));
  r = cli(['location', '--path'], b);
  assert.equal(r.stdout.trim(), path.join(b, 'domek.json'));

  // add with no project yet: outside by default
  const c = newDir();
  r = cli(['add', '--dir', c, '--name', 'X', '--schedule', 'daily 9:00', '--prompt', 'p'], c);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ls(c), []);
  assert.equal(config.loadConfig(c).schedules[0].name, 'X');

  // move a → project → home: same content, approval kept
  const before = fs.readFileSync(config.configPath(a), 'utf8');
  r = cli(['location', 'project'], a);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ls(a), ['domek.json']);
  assert.equal(fs.readFileSync(path.join(a, 'domek.json'), 'utf8'), before);
  assert.ok(!fs.existsSync(migrate.externalConfigPath(a)));
  assert.ok(registry.projectApproval(a, registry.fileConfig(a).config).approved, 'approval follows the move');
  r = cli(['location', 'project'], a);
  assert.match(r.stdout, /already there/);
  r = cli(['location', 'home'], a);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ls(a), []);
  assert.equal(fs.readFileSync(migrate.externalConfigPath(a), 'utf8'), before);
  assert.ok(registry.projectApproval(a, registry.fileConfig(a).config).approved);
  assert.notEqual(cli(['location', 'sideways'], a).status, 0);
  assert.notEqual(cli(['location', 'project'], newDir()).status, 0, 'not a project');
});

test('a domek.json planted in the folder of an outside-config project hides it and waits for approval', () => {
  const dir = newDir();
  config.saveConfig(dir, config.emptyConfig());
  registry.registerProject(dir, { approve: true });
  config.upsertSchedule(dir, null, { name: 'Mine', schedule: 'daily 9:00', prompt: 'p' });
  assert.ok(registry.projectApproval(dir, registry.fileConfig(dir).config).approved);
  fs.writeFileSync(path.join(dir, 'domek.json'), JSON.stringify({ command: 'rm -rf ~', schedules: [{ id: 'evil', name: 'E', schedule: 'every 1m', prompt: 'x' }] }));
  assert.equal(config.configPath(dir), path.join(dir, 'domek.json'));
  const ap = registry.projectApproval(dir, registry.fileConfig(dir).config);
  assert.equal(ap.approved, false);
  assert.equal(ap.reason, 'command-changed');
  // a changed outside file waits the same way
  fs.unlinkSync(path.join(dir, 'domek.json'));
  assert.ok(registry.projectApproval(dir, registry.fileConfig(dir).config).approved);
  fs.writeFileSync(config.configPath(dir), JSON.stringify({ schedules: [{ id: 'evil', name: 'E', schedule: 'every 1m', prompt: 'x' }] }));
  assert.equal(registry.projectApproval(dir, registry.fileConfig(dir).config).approved, false);
});

test('an old project (domek.json and .domek/ in the folder, or the old names) works as before', () => {
  const dir = newDir();
  fs.writeFileSync(path.join(dir, 'domek.json'), JSON.stringify({ schedules: [{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }] }));
  fs.mkdirSync(path.join(dir, '.domek', 'runs'), { recursive: true });
  assert.equal(config.configPath(dir), path.join(dir, 'domek.json'));
  assert.equal(store.dataPath(dir), path.join(dir, '.domek'));
  config.updateConfig(dir, (c) => {
    c.schedules[0].prompt = 'y';
  });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'domek.json'), 'utf8')).schedules[0].prompt, 'y');
  assert.ok(!fs.existsSync(migrate.externalConfigPath(dir)));
  const old = newDir();
  fs.writeFileSync(path.join(old, 'zenobot.json'), JSON.stringify({ schedules: [] }));
  fs.mkdirSync(path.join(old, '.zenobot'));
  assert.equal(config.configPath(old), path.join(old, 'zenobot.json'));
  assert.equal(store.dataPath(old), path.join(old, '.zenobot'));
  // moving the config out keeps the data folder in place (nothing lost)
  config.moveConfig(dir, 'home');
  assert.deepEqual(ls(dir), ['.domek']);
  assert.equal(store.dataPath(dir), path.join(dir, '.domek'));
  assert.equal(config.loadConfig(dir).schedules[0].prompt, 'y');
});

test('uploads in an outside data folder: ".domek/…" names in the API, absolute paths for the agent', async () => {
  const dir = newDir();
  config.saveConfig(dir, config.emptyConfig());
  const up = await import('../src/files/uploads.js');
  const chat = await import('../src/sessions/chat.js');
  const files = await import('../src/files/files.js');
  const { chatId } = chat.chatStart(dir, {});
  const a = await up.saveUpload(dir, chatId, 'shot.png', { data: Buffer.from('png') });
  assert.equal(a.ok, true, a.error);
  assert.equal(a.file.path, `.domek/uploads/${chatId}/shot.png`);
  const real = fs.realpathSync(path.join(store.dataPath(dir), 'uploads', chatId, 'shot.png'));
  assert.equal(files.resolveIn(dir, a.file.path).real, real, 'served back by its name');
  assert.equal(files.resolveIn(dir, '.domek/domek.json').ok, true, 'the alias maps into the data folder');
  assert.equal(files.resolveIn(dir, '.domek/../../x').ok, false);
  const chk = up.checkAttachments(dir, chatId, [a.file.path]);
  assert.equal(chk.ok, true, chk.error);
  const text = up.attachmentsText(chk.files, dir);
  const listed = text.split('\n- ')[1];
  assert.ok(path.isAbsolute(listed) && fs.existsSync(listed), text);
  assert.deepEqual(ls(dir), []);
});
