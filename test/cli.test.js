// CLI: flag parsing, exit codes, project approval, launchd/uninstall in isolation, the verifier's tools.
// Fake `claude`, temporary CCS_HOME, no discovery, no auto-daemon, never the real launchd.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectConfigPath as cfgPathOf } from '../src/core/migrate.js'; // the config may be in ~/.domek/projects/

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'bin', 'domek.js');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-cli-')));
const argsOut = path.join(tmp, 'args.json');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify({ argv: process.argv.slice(2), input }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', structured_output: { status: 'done', summary: 's', steps: [], suggestions: [] } }));
});
`,
);
fs.chmodSync(fake, 0o755);
const env = {
  ...process.env,
  CCS_CLAUDE_BIN: fake,
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_NO_LAUNCHCTL: '1',
  CCS_LAUNCH_AGENTS_DIR: path.join(tmp, 'LaunchAgents'),
};
process.env.CCS_HOME = env.CCS_HOME;
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_NO_DISCOVERY = '1';
const ccs = (args, cwd = tmp) => spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: 'utf8' });
const newDir = () => fs.mkdtempSync(path.join(tmp, 'p-'));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid, ms = 10000) {
  for (const end = Date.now() + ms; alive(pid) && Date.now() < end; ) await new Promise((ok) => setTimeout(ok, 50));
}

test('add: values starting with "--" and containing "=" are kept as text', () => {
  const dir = newDir();
  const r = ccs(['add', '--dir', dir, '--name', 'Report', '--schedule', 'daily 9:00', '--prompt', '--verbose please', '--model=claude-x=y'], dir);
  assert.notEqual(r.status, 0, 'unknown model rejected');
  const ok = ccs(['add', '--dir', dir, '--name=a=b', '--schedule', 'daily 9:00', '--prompt', '--verbose please'], dir);
  assert.equal(ok.status, 0, ok.stderr);
  const cfg = JSON.parse(fs.readFileSync(cfgPathOf(dir), 'utf8'));
  assert.equal(cfg.schedules[0].name, 'a=b');
  assert.equal(cfg.schedules[0].prompt, '--verbose please');
});

test('errors exit with code 1', () => {
  const dir = newDir();
  assert.equal(ccs(['add', '--dir', dir, '--name', 'x', '--schedule', 'garbage', '--prompt', 'p']).status, 1);
  assert.equal(ccs(['add', '--dir', dir, '--name', 'x', '--schedule', 'every 45m', '--prompt', 'p']).status, 1);
  assert.equal(ccs(['add', '--dir', dir, '--name', '--schedule']).status, 1);
  assert.equal(ccs(['add', '--dir', dir, '--name', 'x', '--schedule', 'daily 9:00', '--prompt', 'p', '--effort', 'huge']).status, 1);
  ccs(['add', '--dir', dir, '--name', 'x', '--schedule', 'daily 9:00', '--prompt', 'p']);
  assert.equal(ccs(['run', 'nosuch', '--dir', dir]).status, 1);
  assert.equal(ccs(['resume', 'nosuch', '--dir', dir]).status, 1);
  assert.equal(ccs(['nosuchcommand']).status, 1);
  assert.equal(ccs(['list', '--dir', dir]).status, 0);
  const bad = newDir();
  fs.writeFileSync(path.join(bad, 'domek.json'), JSON.stringify({ schedules: [{ id: 'a', name: 'A', schedule: 'every 45m', prompt: 'x' }] }));
  assert.equal(ccs(['list', '--dir', bad]).status, 1, 'an invalid task fails `zenobot list` (the skill validates with it)');
  fs.writeFileSync(path.join(bad, 'domek.json'), '{oops');
  assert.equal(ccs(['list', '--dir', bad]).status, 1);
});

test('projects approve: a discovered (pending) project becomes approved', async () => {
  const { registerProject, projectApproval, fileCommandSignature } = await import('../src/core/registry.js');
  const dir = newDir();
  fs.writeFileSync(path.join(dir, 'domek.json'), JSON.stringify({ command: 'my-cli', schedules: [{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }] }));
  registerProject(dir, { explicit: false });
  assert.equal(projectApproval(dir, fileCommandSignature(dir)).approved, false);
  const list = ccs(['projects']);
  assert.match(list.stdout, /⏸/);
  const r = ccs(['projects', 'approve', dir]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /command: my-cli/);
  assert.equal(projectApproval(dir, fileCommandSignature(dir)).approved, true);
  assert.equal(ccs(['projects', 'approve', path.join(tmp, 'nope')]).status, 1);
});

test('launchd install/uninstall (isolated: no launchctl, temp LaunchAgents) – KeepAlive only after a crash, uninstall stops the daemon', async () => {
  // the agent of the Zeno Blue era is replaced by the new label
  fs.mkdirSync(env.CCS_LAUNCH_AGENTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.CCS_LAUNCH_AGENTS_DIR, 'com.zenoblue.daemon.plist'), '<plist/>');
  const r = ccs(['launchd', 'install']);
  assert.match(r.stdout, /removed the old launchd agent \(com\.zenoblue\.daemon\)/);
  assert.equal(fs.existsSync(path.join(env.CCS_LAUNCH_AGENTS_DIR, 'com.zenoblue.daemon.plist')), false);
  assert.equal(r.status, 0, r.stderr);
  const plist = path.join(env.CCS_LAUNCH_AGENTS_DIR, 'sh.domek.daemon.plist');
  const xml = fs.readFileSync(plist, 'utf8');
  assert.match(xml, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
  // a stand-in daemon registered in the pid file
  const d = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'ccs-daemon-standin'], { detached: true, stdio: 'ignore' });
  d.unref();
  fs.writeFileSync(path.join(env.CCS_HOME, 'daemon.pid'), String(d.pid));
  const u = ccs(['launchd', 'uninstall']);
  assert.equal(u.status, 0, u.stderr);
  assert.match(u.stdout, /daemon stopped/);
  assert.equal(fs.existsSync(plist), false);
  await gone(d.pid); // SIGTERM was sent – wait (bounded) until it is reaped, not a fixed 300 ms
  assert.throws(() => process.kill(d.pid, 0));
});

test('daemon pid file pointing at an unrelated process is ignored', async () => {
  const { daemonPid, stopDaemon } = await import('../src/server/daemon.js');
  const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  other.unref();
  fs.writeFileSync(path.join(env.CCS_HOME, 'daemon.pid'), String(other.pid));
  assert.equal(daemonPid(), null);
  assert.equal(stopDaemon(), false);
  process.kill(other.pid, 'SIGTERM');
});

test('install.sh --uninstall in isolation: removes app, command, skill, plist; stops only a zenobot daemon', async () => {
  assert.equal(spawnSync('bash', ['-n', path.join(root, 'install.sh')]).status, 0);
  const iso = fs.mkdtempSync(path.join(tmp, 'uninst-'));
  const appDir = path.join(iso, 'app');
  const binDir = path.join(iso, 'bin');
  const home = path.join(iso, 'home');
  const agents = path.join(iso, 'LaunchAgents');
  const skills = path.join(iso, 'skills');
  const units = path.join(iso, 'systemd');
  for (const d of [appDir, binDir, home, agents, path.join(skills, 'cc-scheduler'), units, path.join(home, 'node', 'bin')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'zenobot'), '');
  fs.writeFileSync(path.join(agents, 'com.zenoblue.daemon.plist'), '<plist/>');
  fs.writeFileSync(path.join(units, 'cc-scheduler.service'), '[Unit]');
  fs.writeFileSync(path.join(home, 'projects.json'), '{}');
  const d = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'ccs-daemon-standin'], { detached: true, stdio: 'ignore' });
  d.unref();
  fs.writeFileSync(path.join(home, 'daemon.pid'), String(d.pid));
  const r = spawnSync('bash', [path.join(root, 'install.sh'), '--uninstall'], {
    encoding: 'utf8',
    env: { ...process.env, CCS_DIR: appDir, CCS_BIN_DIR: binDir, CCS_HOME: home, CCS_LAUNCH_AGENTS_DIR: agents, CCS_APPS_DIR: path.join(iso, 'Applications'), CCS_SKILLS_DIR: skills, CCS_NO_LAUNCHCTL: '1', CCS_SYSTEMD_DIR: units, CCS_NO_SYSTEMCTL: '1' },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(fs.existsSync(appDir), false);
  assert.equal(fs.existsSync(path.join(binDir, 'zenobot')), false);
  assert.equal(fs.existsSync(path.join(skills, 'cc-scheduler')), false);
  assert.equal(fs.existsSync(path.join(agents, 'com.zenoblue.daemon.plist')), false);
  assert.equal(fs.existsSync(path.join(units, 'cc-scheduler.service')), false, 'systemd unit removed');
  assert.equal(fs.existsSync(path.join(home, 'node')), false, 'downloaded node removed');
  assert.equal(fs.existsSync(path.join(home, 'projects.json')), true, 'user data kept');
  await gone(d.pid); // SIGTERM was sent – wait (bounded) until it is reaped, not a fixed 300 ms
  assert.throws(() => process.kill(d.pid, 0));
  // install.sh no longer talks about a private repo
  const text = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  assert.doesNotMatch(text, /private|gh api|task\//);
});

test('history: a success run without a result field (and a run without a name) does not crash', async () => {
  const { saveRun } = await import('../src/core/store.js');
  const dir = newDir();
  const t = new Date().toISOString();
  saveRun(dir, { id: 'h1', scheduleId: 'a', name: 'NoResult', status: 'success', cwd: dir, startedAt: t, finishedAt: t });
  saveRun(dir, { id: 'h2', scheduleId: 'b', status: 'error', cwd: dir, startedAt: t, finishedAt: t });
  const r = ccs(['history'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /TypeError/);
  assert.match(r.stdout, /success\s+.*NoResult\s+h1/);
  assert.match(r.stdout, /error\s+.*h2/);
});

test('the verifier gets no shell (no Bash) and receives git facts in its input', async () => {
  const { startVerify } = await import('../src/sessions/verify.js');
  const { saveRun, listRuns } = await import('../src/core/store.js');
  const dir = newDir();
  spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'report.md'), 'x');
  const run = { id: 'v1', scheduleId: 'a', name: 'A', prompt: 'write report.md', status: 'success', result: 'done', cwd: dir, startedAt: new Date(Date.now() - 60000).toISOString(), finishedAt: new Date().toISOString(), command: fake };
  saveRun(dir, run, { launch: true }); // created by domek.sh (075: only such entries are verified)
  try {
    fs.unlinkSync(argsOut);
  } catch {}
  startVerify(dir, run);
  const keep = setInterval(() => {}, 1000);
  for (let i = 0; i < 100 && !fs.existsSync(argsOut); i++) await new Promise((ok) => setTimeout(ok, 100));
  clearInterval(keep);
  const { argv, input } = JSON.parse(fs.readFileSync(argsOut, 'utf8'));
  assert.equal(argv[argv.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(argv[argv.indexOf('--allowedTools') + 1], 'Read Grep Glob');
  assert.match(input, /GIT STATE/);
  assert.match(input, /\?\? report\.md/);
  void listRuns;
});
