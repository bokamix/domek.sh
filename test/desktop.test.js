// Desktop app data layer (desktop/data.js) with a fake `claude` – no Electron, no real calls.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-desktop-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'echo: ' + input }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo: ' + input, total_cost_usd: 0.01, num_turns: 1, session_id: sid, permission_denials: [] }));
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
// the tests switch the old CCS_* names; a ZENOBLUE_* value (CI, a dev shell) would win over them in envVar()
for (const k of ['HOME', 'NO_DISCOVERY', 'NO_UPDATE_CHECK', 'NO_AUTO_DAEMON', 'UPDATE_URL']) delete process.env[`ZENOBLUE_${k}`];
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config'); // never the real ~/.claude (external sessions)
process.env.HERMES_HOME = path.join(tmp, 'hermes-home'); // never the real ~/.hermes
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills'); // sessionSpec installs the skill – never into ~/.claude

const { Hub } = await import('../src/core/hub.js');
const { saveConfig, loadConfig, CONFIG_NAME } = await import('../src/core/config.js');
const { saveRun, deleteRun } = await import('../src/core/store.js');
const { registerProject } = await import('../src/core/registry.js');
const { snapshot, projectView, runView, runNow, toggleEnabled, previewSchedule, taskForm, saveTask, deleteTask, deleteHistoryEntry, stopRunning, saveProject, hideProject, sessionSpec, shellLaunch, commandInfo } = await import('../desktop/data.js');
const { resumeCommandFor, rescan, parseEtime, pidBelongsToRun, pendingInfo, approveProject } = await import('../desktop/data.js');
const { execFileSync } = await import('node:child_process');
const { resumeCommand } = await import('../src/sessions/runner.js');
const { upsertSchedule } = await import('../src/core/config.js');
const { listProjects } = await import('../src/core/registry.js');

const good = path.join(tmp, 'good');
const bad = path.join(tmp, 'bad');
fs.mkdirSync(good);
fs.mkdirSync(bad);
saveConfig(good, {
  schedules: [
    { id: 'a', name: 'Task A', schedule: 'daily 9:00', prompt: 'say a', model: 'sonnet' },
    { id: 'b', name: 'Task B', schedule: 'every 2h', prompt: 'say b', enabled: false },
  ],
});
fs.writeFileSync(path.join(bad, CONFIG_NAME), '{ "schedules": [ , ] }');
const t0 = new Date(Date.now() - 3600e3).toISOString();
saveRun(good, { id: 'r1', scheduleId: 'a', name: 'Task A', prompt: 'say a', startedAt: t0, finishedAt: t0, status: 'success', result: 'ok', costUsd: 0.02, verify: { state: 'done', status: 'warning', summary: 'half done', steps: ['s1'], suggestions: ['be precise'] } });
saveRun(good, { id: 'r0', scheduleId: 'a', name: 'Task A', prompt: 'say a', startedAt: new Date(Date.now() - 7200e3).toISOString(), finishedAt: t0, status: 'error', error: 'boom', permissionDenials: ['Write'] });
registerProject(good, { approve: true });
registerProject(bad, { approve: true });

const hub = new Hub({ mode: 'test' });
hub.sync();
after(() => {
  hub.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('snapshot lists projects with verdict counts and a config error', () => {
  const s = snapshot(hub);
  assert.equal(s.projects.length, 2);
  const g = s.projects.find((p) => p.name === 'good');
  assert.equal(g.warning, 1);
  assert.equal(g.error, 1);
  assert.equal(g.enabled, 1);
  assert.ok(g.next && g.nextLabel);
  const b = s.projects.find((p) => p.name === 'bad');
  assert.match(b.configError, /invalid JSON/);
  assert.equal(s.discovery.disabled, true);
  JSON.parse(JSON.stringify(s)); // plain JSON for IPC
});

test('projectView and runView expose tasks, history and verification', () => {
  const dir = hub.dirs().find((d) => d.endsWith('good'));
  const p = projectView(hub, dir);
  assert.deepEqual(p.schedules.map((s) => [s.id, s.enabled, s.nextLabel === 'disabled']), [['a', true, false], ['b', false, true]]);
  assert.equal(p.schedules[0].last.outcome, 'warning');
  assert.equal(p.schedules[0].runCount, 2);
  assert.deepEqual(p.runs.map((r) => r.id), ['r1', 'r0']);
  assert.equal(p.runs[0].summary, 'half done');
  const r = runView(dir, 'r0');
  assert.equal(r.outcome, 'error');
  assert.deepEqual(r.permissionDenials, ['Write']);
  assert.equal(runView(dir, 'r1').verify.suggestions[0], 'be precise');
  assert.equal(runView(dir, 'nope'), null);
});

test('toggleEnabled writes domek.json like the TUI; runNow starts a run', async () => {
  const dir = hub.dirs().find((d) => d.endsWith('good'));
  assert.deepEqual(toggleEnabled(hub, dir, 'b', true), { ok: true });
  assert.equal(loadConfig(dir).config.schedules[1].enabled, true);
  assert.equal(projectView(hub, dir).schedules[1].enabled, true);
  assert.equal(runNow(hub, dir, 'missing').ok, false);
  const keep = setInterval(() => {}, 1000); // the claude process is detached (unref)
  const r = runNow(hub, dir, 'a');
  assert.equal(r.ok, true);
  for (let i = 0; i < 50 && runView(dir, r.runId)?.status !== 'success'; i++) await new Promise((ok) => setTimeout(ok, 100));
  clearInterval(keep);
  assert.equal(runView(dir, r.runId).result, 'echo: say a');
});

test('previewSchedule: next runs or the parser error', () => {
  const p = previewSchedule('daily 9:00', new Date('2026-01-05T08:00:00'));
  assert.equal(p.ok, true);
  assert.equal(p.next.length, 3);
  assert.ok(p.label);
  const bad = previewSchedule('sometimes maybe');
  assert.equal(bad.ok, false);
  assert.ok(bad.error);
  assert.equal(previewSchedule('  ').empty, true);
});

test('saveTask: validation, new task, edit keeps the id and unknown fields, delete', () => {
  const dir = hub.dirs().find((d) => d.endsWith('good'));
  assert.deepEqual(taskForm(hub, dir, null).verify, true);
  assert.equal(saveTask(hub, dir, null, { name: ' ', schedule: 'daily 9:00', prompt: 'x' }).field, 'name');
  const bad = saveTask(hub, dir, null, { name: 'N', schedule: 'nonsense', prompt: 'x' });
  assert.equal(bad.field, 'schedule');
  assert.match(bad.error, /^schedule: /);
  assert.equal(saveTask(hub, dir, null, { name: 'N', schedule: 'daily 9:00', prompt: '' }).field, 'prompt');

  const r = saveTask(hub, dir, null, { name: 'Nightly Report', schedule: 'daily 23:00', prompt: ' write it ', permissionMode: 'plan', model: 'haiku', effort: '', check: '', verify: false, catchUp: true, enabled: true });
  assert.deepEqual(r, { ok: true, id: 'nightly-report' });
  let raw = loadConfig(dir).config.schedules.find((s) => s.id === 'nightly-report');
  assert.deepEqual(raw, { id: 'nightly-report', name: 'Nightly Report', schedule: 'daily 23:00', prompt: 'write it', enabled: true, verify: false, catchUp: true, model: 'haiku', permissionMode: 'plan' });
  assert.ok(projectView(hub, dir).schedules.some((s) => s.id === 'nightly-report'));

  // edit: rename keeps the id, an unknown field survives, catchUp/verify can be switched off again
  const cfg = loadConfig(dir).config;
  cfg.schedules.find((s) => s.id === 'nightly-report').custom = 42;
  saveConfig(dir, cfg);
  const f = taskForm(hub, dir, 'nightly-report');
  assert.equal(f.catchUp, true);
  assert.equal(f.verify, false);
  assert.equal(saveTask(hub, dir, f.editId, { ...f, name: 'Renamed', catchUp: false, verify: true, enabled: false }).id, 'nightly-report');
  raw = loadConfig(dir).config.schedules.find((s) => s.id === 'nightly-report');
  assert.equal(raw.name, 'Renamed');
  assert.equal(raw.custom, 42);
  assert.equal(raw.enabled, false);
  assert.equal('catchUp' in raw, false);
  assert.equal('verify' in raw, false);

  assert.deepEqual(deleteTask(hub, dir, 'nightly-report'), { ok: true });
  assert.equal(loadConfig(dir).config.schedules.some((s) => s.id === 'nightly-report'), false);
  assert.equal(taskForm(hub, dir, 'nightly-report'), null);
});

test('069 K: saveTask – time limit, pause after, verifier model, folder, webhook; edits keep "enabled"', () => {
  const dir = hub.dirs().find((d) => d.endsWith('good'));
  const base = { name: 'Limits', schedule: 'daily 6:00', prompt: 'p' };
  const nf = taskForm(hub, dir, null);
  assert.equal(nf.timeoutMin, 60);
  assert.equal(nf.inherited.timeoutMin, 60);
  // values equal to the inherited ones are not written; 0 is a real value
  assert.equal(saveTask(hub, dir, null, { ...base, timeoutMin: '60', pauseAfterErrors: 0, verifyModel: 'haiku', cwd: '', webhook: false }).ok, true);
  let raw = loadConfig(dir).config.schedules.find((s) => s.id === 'limits');
  assert.equal('timeoutMin' in raw, false);
  assert.equal(raw.pauseAfterErrors, 0);
  assert.equal('verifyModel' in raw, false);
  assert.equal(raw.enabled, true);
  // edit: numbers, folder, webhook; no "enabled" in the values → a paused automation stays paused
  saveConfig(dir, { ...loadConfig(dir).config, schedules: loadConfig(dir).config.schedules.map((s) => (s.id === 'limits' ? { ...s, enabled: false } : s)) });
  assert.equal(saveTask(hub, dir, 'limits', { ...base, timeoutMin: 0, pauseAfterErrors: '3', verifyModel: 'sonnet', cwd: 'sub', webhook: true }).ok, true);
  raw = loadConfig(dir).config.schedules.find((s) => s.id === 'limits');
  assert.deepEqual([raw.enabled, raw.timeoutMin, raw.pauseAfterErrors, raw.verifyModel, raw.cwd, raw.webhook], [false, 0, 3, 'sonnet', 'sub', true]);
  const f = taskForm(hub, dir, 'limits');
  assert.deepEqual([f.timeoutMin, f.pauseAfterErrors, f.cwd, f.webhook, f.enabled], [0, 3, 'sub', true, false]);
  // a webhook automation needs no schedule; values left out keep the file's
  assert.equal(saveTask(hub, dir, 'limits', { ...base, schedule: '' }).ok, true);
  raw = loadConfig(dir).config.schedules.find((s) => s.id === 'limits');
  assert.deepEqual([raw.schedule, raw.timeoutMin, raw.webhook, raw.cwd], ['', 0, true, 'sub']);
  // validation
  assert.equal(saveTask(hub, dir, 'limits', { ...base, timeoutMin: '-1' }).field, 'timeoutMin');
  assert.equal(saveTask(hub, dir, 'limits', { ...base, pauseAfterErrors: '1.5' }).field, 'pauseAfterErrors');
  assert.equal(saveTask(hub, dir, 'limits', { ...base, verifyModel: 'gpt' }).field, 'verifyModel');
  assert.equal(saveTask(hub, dir, 'limits', { ...base, cwd: '../out' }).field, 'cwd');
  assert.equal(saveTask(hub, dir, 'limits', { ...base, schedule: '', webhook: false }).field, 'schedule');
  // back to the inherited limit: the field goes away
  assert.equal(saveTask(hub, dir, 'limits', { ...base, timeoutMin: '', webhook: false, cwd: '' }).ok, true);
  raw = loadConfig(dir).config.schedules.find((s) => s.id === 'limits');
  assert.deepEqual(['timeoutMin' in raw, 'webhook' in raw, 'cwd' in raw], [false, false, false]);
  deleteTask(hub, dir, 'limits');
});

test('upsertSchedule without catchUp (the TUI form) leaves the file value alone', () => {
  const dir = path.join(tmp, 'tui-compat');
  fs.mkdirSync(dir);
  saveConfig(dir, { schedules: [{ id: 'x', name: 'X', schedule: 'daily 9:00', prompt: 'p', catchUp: true }] });
  assert.equal(upsertSchedule(dir, 'x', { name: 'X2', schedule: 'daily 10:00', prompt: 'p', verify: true }), 'x');
  assert.equal(loadConfig(dir).config.schedules[0].catchUp, true);
});

test('history: delete an entry, stop only a running run', () => {
  const dir = hub.dirs().find((d) => d.endsWith('good'));
  saveRun(dir, { id: 'r-old', scheduleId: 'a', name: 'Task A', prompt: 'p', startedAt: t0, finishedAt: t0, status: 'success', result: 'ok' });
  assert.equal(stopRunning(dir, 'r-old').ok, false);
  assert.deepEqual(deleteHistoryEntry(dir, 'r-old'), { ok: true });
  assert.equal(runView(dir, 'r-old'), null);
  assert.equal(deleteHistoryEntry(dir, 'r-old').ok, false);
});

test('history: stop (s) sends SIGTERM to a running run', async () => {
  const { spawn } = await import('node:child_process');
  const dir = hub.dirs().find((d) => d.endsWith('good'));
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  const exited = new Promise((ok) => child.on('exit', (code, signal) => ok(signal)));
  const keep = setInterval(() => {}, 100); // the child is detached – keep the event loop alive
  try {
    saveRun(dir, { id: 'r-run', scheduleId: 'a', name: 'Task A', prompt: 'p', startedAt: new Date().toISOString(), status: 'running', pid: child.pid });
    assert.equal(deleteHistoryEntry(dir, 'r-run').ok, false, 'a running entry is not deleted');
    assert.deepEqual(stopRunning(dir, 'r-run'), { ok: true });
    assert.equal(await exited, 'SIGTERM');
  } finally {
    clearInterval(keep);
    try {
      process.kill(child.pid);
    } catch {}
    deleteRun(dir, 'r-run');
  }
});

test('projects: add a folder, change its command, hide it', () => {
  const dir = path.join(tmp, 'added');
  fs.mkdirSync(dir);
  assert.equal(saveProject(hub, path.join(tmp, 'nope'), 'claude').ok, false);
  const r = saveProject(hub, dir, 'my-claude --x');
  assert.equal(r.ok, true);
  assert.ok(listProjects().includes(r.dir));
  assert.equal(loadConfig(dir).config.command, 'my-claude --x');
  assert.ok(snapshot(hub).projects.some((p) => p.dir === r.dir));
  assert.equal(saveProject(hub, dir, fake, { edit: true }).ok, true);
  assert.equal(projectView(hub, r.dir).command, fake);
  assert.equal(commandInfo(fake).found, true);
  assert.equal(commandInfo('surely-not-a-command-xyz').found, false);
  assert.deepEqual(hideProject(hub, r.dir), { ok: true, undo: true }); // undo – the page offers "Undo"
  assert.equal(listProjects().includes(r.dir), false);
  assert.equal(snapshot(hub).projects.some((p) => p.dir === r.dir), false);
});

test('sessionSpec builds the same argv as the TUI; shellLaunch quotes it for a login shell', () => {
  const dir = hub.dirs().find((d) => d.endsWith('good'));
  saveRun(dir, { id: 'r-s', scheduleId: 'a', name: 'Task A', prompt: 'p', startedAt: t0, finishedAt: t0, status: 'success', cwd: dir, command: `${fake} --flag`, sessionId: 'sess-123' }, { launch: true }); // created by domek.sh (075)
  const res = sessionSpec(hub, dir, 'resume', 'r-s');
  assert.deepEqual(res.argv, [fake, '--flag', '--resume', 'sess-123']);
  assert.equal(res.cwd, dir);
  assert.equal(res.returnFile, false);
  assert.throws(() => sessionSpec(hub, dir, 'resume', 'r1'), /no session/);

  const add = sessionSpec(hub, dir, 'add');
  assert.equal(add.argv[0], fake);
  assert.equal(add.argv[1], '--disallowedTools=AskUserQuestion');
  assert.match(add.argv[2], /^\/domek .*DOMEK_RETURN_FILE/s);
  assert.equal(add.returnFile, true);
  // the session id is given up front (Messages view reads its transcript), kept on the spec – not only in argv
  assert.deepEqual(add.argv.slice(3), ['--session-id', add.sessionId]);
  assert.match(add.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(res.sessionId, 'sess-123');
  assert.equal(res.agent, 'claude');
  assert.ok(fs.existsSync(path.join(tmp, 'skills', 'domek', 'SKILL.md')), 'skill installed into CCS_SKILLS_DIR');

  const imp = sessionSpec(hub, dir, 'improve', 'a');
  assert.match(imp.argv[2], /Improve the automation "Task A" \(id: a\)/);
  assert.match(imp.argv[2], /half done/);
  assert.throws(() => sessionSpec(hub, dir, 'improve', 'zzz'));

  // "copy command" – the same text as the TUI menu / zenobot resume
  const cp = resumeCommandFor(dir, 'r-s');
  assert.equal(cp.ok, true);
  assert.equal(cp.command, resumeCommand({ cwd: dir, command: `${fake} --flag`, sessionId: 'sess-123' }));
  assert.match(cp.command, /^cd .* && .* --resume sess-123$/);
  assert.equal(resumeCommandFor(dir, 'r1').ok, false);

  // argv goes positionally ($@) – never pasted into the shell script
  const hostile = ['it\'s `x` $HOME', '$(touch INJ)', '"; echo pwned; "', 'a b'];
  const { file, args } = shellLaunch(['claude', ...hostile], '/bin/zsh');
  assert.equal(file, '/bin/zsh');
  assert.deepEqual(args, ['-l', '-i', '-c', 'exec "$@"', 'domek', 'claude', ...hostile]);
  // fish & co. parse -c differently → /bin/sh -l
  assert.deepEqual(shellLaunch(['claude'], '/opt/homebrew/bin/fish').file, '/bin/sh');
  assert.deepEqual(shellLaunch(['claude'], '/opt/homebrew/bin/fish').args, ['-l', '-c', 'exec "$@"', 'domek', 'claude']);
  // really run it (sh, no -l/-i so no profile files): the program gets exactly these words
  const sh = shellLaunch([process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...hostile], '/bin/sh');
  const out = execFileSync(sh.file, sh.args.filter((a) => a !== '-l' && a !== '-i'), { cwd: tmp, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), hostile);
  assert.equal(fs.existsSync(path.join(tmp, 'INJ')), false);
});

test('guards: unknown folders, run ids, pid reuse', () => {
  const other = path.join(tmp, 'not-registered');
  fs.mkdirSync(other, { recursive: true });
  saveConfig(other, { schedules: [{ id: 'x', name: 'X', schedule: 'daily 9:00', prompt: 'p' }] });
  assert.equal(runNow(hub, other, 'x').ok, false);
  assert.equal(toggleEnabled(hub, other, 'x', false).ok, false);
  assert.throws(() => taskForm(hub, other, 'x'), /unknown project/);
  assert.equal(saveTask(hub, other, null, { name: 'n', schedule: 'daily 9:00', prompt: 'p' }).ok, false);
  assert.equal(deleteTask(hub, other, 'x').ok, false);
  assert.equal(saveProject(hub, other, 'evil', { edit: true }).ok, false);
  assert.throws(() => sessionSpec(hub, other, 'add'), /unknown project/);
  assert.equal(hub.engines.has(other), false, 'no engine was created');
  assert.equal(loadConfig(other).config.command, undefined);

  assert.equal(parseEtime('05:07'), 307000);
  assert.equal(parseEtime('1-02:03:04'), ((26 * 60 + 3) * 60 + 4) * 1000);
  assert.equal(parseEtime('junk'), null);
  // this test process started before "now + 10 min" – a run claiming its pid is not ours to kill
  assert.equal(pidBelongsToRun({ pid: process.pid, startedAt: new Date(Date.now() + 600000).toISOString() }), false);
  assert.equal(pidBelongsToRun({ pid: process.pid, startedAt: new Date().toISOString() }, Date.now()), true);
  assert.equal(pidBelongsToRun({ pid: 1, startedAt: new Date().toISOString() }), false);
  assert.equal(pidBelongsToRun({ pid: -1, startedAt: new Date().toISOString() }), false);
  const dir = hub.dirs().find((d) => d.endsWith('good'));
  saveRun(dir, { id: 'r-reused', scheduleId: 'a', name: 'Task A', prompt: 'p', startedAt: new Date(Date.now() + 600000).toISOString(), status: 'running', pid: process.pid });
  // store (004) already treats a pid that started at another time as not this run's; appdata (005) double-checks
  assert.match(stopRunning(dir, 'r-reused').error, /does not belong|not running/);
  deleteRun(dir, 'r-reused');

  // approval of discovered projects: nothing pending here
  assert.equal(pendingInfo(hub, dir).ok, false);
  assert.equal(approveProject(hub, dir).ok, false);
  assert.equal(typeof snapshot(hub).canApprove, 'boolean');
});

test('rescan: f – off with CCS_NO_DISCOVERY, otherwise a full discover() once', () => {
  const calls = [];
  const stub = { discovering: false, discover: (full) => calls.push(full) };
  assert.equal(rescan(stub).ok, false); // CCS_NO_DISCOVERY=1 in this test file
  assert.deepEqual(calls, []);
  delete process.env.CCS_NO_DISCOVERY;
  try {
    assert.deepEqual(rescan(stub), { ok: true });
    assert.deepEqual(calls, [true]);
    stub.discovering = true;
    assert.deepEqual(rescan(stub), { ok: true, already: true });
    assert.deepEqual(calls, [true]);
  } finally {
    process.env.CCS_NO_DISCOVERY = '1';
  }
});
