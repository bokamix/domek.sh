// Cloning a task (src/clone.js): core, the app data layer, the `domek serve` API and `zenobot clone`.
// Fake `claude`, temporary CCS_HOME, no discovery, no auto-daemon – never the real ~/.domek.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectConfigPath as cfgPathOf } from '../src/core/migrate.js'; // the config may be in ~/.domek/projects/
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-clone-')));
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(fake, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'ok'})));\n`);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const { saveConfig, loadConfig, normalize } = await import('../src/core/config.js');
const { registerProject, projectApproval, fileCommandSignature } = await import('../src/core/registry.js');
const { cloneSchedule, copyName } = await import('../src/core/clone.js');
const { ensureHook, getHook } = await import('../src/server/hooks.js');
const { Hub } = await import('../src/core/hub.js');
const data = await import('../src/appdata.js');
const { startServer } = await import('../src/server/serve.js');

const SRC_TASK = {
  id: 'nightly',
  name: 'Nightly report',
  schedule: 'daily 23:00',
  prompt: 'write the report',
  model: 'haiku',
  effort: 'high',
  check: 'report.md exists',
  verify: false,
  catchUp: true,
  timeoutMin: 15,
  cwd: 'sub',
  verifyModel: 'sonnet',
  custom: { keep: ['me'] }, // unknown field – copied as is
};
const src = path.join(tmp, 'src');
const dst = path.join(tmp, 'dst');
const stranger = path.join(tmp, 'stranger');
for (const d of [src, dst, stranger]) fs.mkdirSync(d);
saveConfig(src, {
  defaults: { permissionMode: 'plan' },
  schedules: [SRC_TASK, { id: 'hook', name: 'On push', webhook: true, prompt: 'react to the push' }, { id: 'own', name: 'Own cmd', schedule: 'every 2h', prompt: 'x', command: 'my-claude --x' }],
});
saveConfig(dst, { command: 'other-claude', defaults: { permissionMode: 'bypassPermissions', agent: 'hermes' }, schedules: [] });
saveConfig(stranger, { schedules: [] });
registerProject(src, { approve: true });
registerProject(dst, { approve: true });

const raw = (dir, id) => loadConfig(dir).config.schedules.find((s) => s.id === id);
const without = (o, ...keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const keep = setInterval(() => {}, 1000);
let server = null;
after(async () => {
  clearInterval(keep);
  await server?.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('copyName: "(copy)", then "(copy 2)"; a clone of a clone keeps one suffix', () => {
  assert.equal(copyName('A', []), 'A (copy)');
  assert.equal(copyName('A', ['A (copy)']), 'A (copy 2)');
  assert.equal(copyName('A (copy)', ['A (copy)', 'A (copy 2)']), 'A (copy 3)');
  assert.equal(copyName('A (copy 2)', []), 'A (copy)');
});

test('same project: all fields copied, new id and name, disabled, unique on repeat', () => {
  const r = cloneSchedule(src, 'nightly');
  assert.equal(r.id, 'nightly-report-copy');
  assert.equal(r.name, 'Nightly report (copy)');
  assert.equal(r.enabled, false);
  assert.deepEqual(r.warnings, []);
  const c = raw(src, r.id);
  assert.deepEqual(without(c, 'id', 'name', 'enabled'), without(SRC_TASK, 'id', 'name'));
  assert.equal(c.enabled, false);
  assert.equal(raw(src, 'nightly').name, 'Nightly report'); // source untouched
  const r2 = cloneSchedule(src, 'nightly');
  assert.equal(r2.name, 'Nightly report (copy 2)');
  assert.equal(r2.id, 'nightly-report-copy-2');
  const r3 = cloneSchedule(src, 'nightly', { name: 'Custom', enable: true });
  assert.equal(r3.name, 'Custom');
  assert.equal(raw(src, r3.id).enabled, true);
  const ids = normalize(loadConfig(src).config).map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(normalize(loadConfig(src).config).every((s) => !s.error), 'every entry stays valid');
});

test('webhook: the flag is copied, the token is not; an id with traces of a deleted task is skipped', () => {
  const tok = ensureHook(src, 'hook').token;
  assert.ok(tok);
  const r = cloneSchedule(src, 'hook');
  const c = raw(src, r.id);
  assert.equal(c.webhook, true);
  assert.equal(getHook(src, r.id), null);
  assert.ok(r.warnings.some((w) => /no token/.test(w)));
  // a stale hook entry (e.g. of a deleted task) with the id the clone would get → another id
  ensureHook(src, 'on-push-copy-2');
  const r2 = cloneSchedule(src, 'hook');
  assert.equal(r2.name, 'On push (copy 2)');
  assert.notEqual(r2.id, 'on-push-copy-2');
  assert.equal(getHook(src, r2.id), null);
  // a history entry with that id → also skipped (the clone starts with no history)
  const runs = path.join(dataPathOf(src), 'runs');
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(path.join(runs, '20261130-000000-aaaa.json'), JSON.stringify({ id: '20261130-000000-aaaa', scheduleId: 'on-push-copy-3', name: 'x', status: 'done', startedAt: new Date().toISOString() }));
  const r3 = cloneSchedule(src, 'hook');
  assert.equal(r3.name, 'On push (copy 3)');
  assert.notEqual(r3.id, 'on-push-copy-3');
});

test('another project: inherited values written out, command/agent warning, own command → approval', () => {
  const r = cloneSchedule(src, 'nightly', { toDir: dst });
  assert.equal(r.dir, dst);
  assert.equal(r.name, 'Nightly report (copy)');
  const c = raw(dst, r.id);
  assert.equal(c.permissionMode, 'plan'); // the source's default, not the target's bypassPermissions
  assert.equal(c.agent, 'claude'); // the target defaults to hermes
  assert.equal(c.enabled, false);
  assert.deepEqual(c.custom, { keep: ['me'] });
  assert.equal(loadConfig(dst).config.command, 'other-claude'); // the project command is not touched
  const n = normalize(loadConfig(dst).config).find((s) => s.id === r.id);
  assert.equal(n.permissionMode, 'plan');
  assert.equal(n.agent, 'claude');
  assert.equal(n.error, null);
  assert.ok(r.warnings.some((w) => /other-claude/.test(w)), r.warnings.join('|'));
  const o = cloneSchedule(src, 'own', { toDir: dst });
  assert.equal(raw(dst, o.id).command, 'my-claude --x');
  assert.ok(o.warnings.some((w) => /approval/.test(w)), o.warnings.join('|'));
  assert.ok(r.warnings.some((w) => /default agent is hermes/.test(w)), r.warnings.join('|'));
  // same command, another default agent → still a warning (the copy keeps claude)
  const herm = path.join(tmp, 'herm');
  fs.mkdirSync(herm);
  saveConfig(herm, { defaults: { agent: 'hermes' }, schedules: [] });
  registerProject(herm, { approve: true });
  const h = cloneSchedule(src, 'nightly', { toDir: herm });
  assert.equal(raw(herm, h.id).agent, 'claude');
  assert.ok(h.warnings.some((w) => /agent/.test(w)), h.warnings.join('|'));
  assert.ok(!h.warnings.some((w) => /command/.test(w)), h.warnings.join('|'));
  // a value that cannot be written out: no model in the source, the target's defaults name one
  const mod = path.join(tmp, 'mod');
  fs.mkdirSync(mod);
  saveConfig(mod, { defaults: { model: 'opus' }, schedules: [] });
  registerProject(mod, { approve: true });
  const m = cloneSchedule(src, 'own', { toDir: mod });
  assert.ok(m.warnings.some((w) => /^model: .*"opus"/.test(w)), m.warnings.join('|'));
  // the clone never approves anything: the target waits for approval until the user gives it
  assert.deepEqual(projectApproval(dst, fileCommandSignature(dst)), { approved: false, reason: 'command-changed' });
  registerProject(dst, { approve: true });
});

test('errors: unknown id, unregistered target, broken target file', () => {
  assert.throws(() => cloneSchedule(src, 'nope'), /no task "nope"/);
  assert.throws(() => cloneSchedule(src, 'nightly', { toDir: stranger }), /not a registered project/);
  assert.deepEqual(loadConfig(stranger).config.schedules, []);
  const broken = path.join(tmp, 'broken');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'domek.json'), '{ nope');
  registerProject(broken, { approve: true });
  assert.throws(() => cloneSchedule(src, 'nightly', { toDir: broken }), /invalid JSON/);
});

test('app data: cloneForm (unsaved, disabled, targets) and cloneTask with form values', () => {
  const hub = new Hub({ mode: 'test' });
  hub.sync();
  const f = data.cloneForm(hub, src, 'nightly');
  assert.equal(f.editId, null);
  assert.equal(f.cloneOf, 'nightly');
  assert.equal(f.enabled, false);
  assert.match(f.name, /^Nightly report \(copy \d+\)$/);
  assert.ok(f.targets.some((t) => t.dir === dst && t.command === 'other-claude'));
  assert.equal(data.cloneForm(hub, src, 'nope'), null);
  // the form: validation as for a save
  assert.equal(data.cloneTask(hub, src, 'nightly', { values: { ...f, schedule: 'nonsense' } }).field, 'schedule');
  const r = data.cloneTask(hub, src, 'nightly', { toDir: dst, values: { ...f, name: 'Weekly report', schedule: 'mon 9:00', model: 'sonnet' } });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.dir, dst);
  const c = raw(dst, r.id);
  assert.equal(c.name, 'Weekly report');
  assert.equal(c.schedule, 'mon 9:00');
  assert.equal(c.model, 'sonnet');
  assert.equal(c.enabled, false);
  assert.equal(c.cwd, 'sub'); // a field the form does not show stays
  // a webhook-only task: empty schedule is fine for its clone
  const hf = data.cloneForm(hub, src, 'hook');
  assert.equal(hf.webhook, true);
  const hr = data.cloneTask(hub, src, 'hook', { values: { ...hf, schedule: '' } });
  assert.equal(hr.ok, true, hr.error);
  assert.equal(raw(src, hr.id).webhook, true);
  assert.equal(getHook(src, hr.id), null);
  // unknown projects
  assert.equal(data.cloneTask(hub, src, 'nightly', { toDir: stranger }).error, 'unknown project');
  assert.equal(data.cloneTask(hub, stranger, 'nightly').error, 'unknown project');
  assert.match(data.cloneTask(hub, src, 'nope').error, /no task/);
  hub.stop?.();
});

test('serve API: token, Origin, unknown target refused', async () => {
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'clone-test-token-123456';
  server = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const api = async (name, args, headers = { Authorization: `Bearer ${TOKEN}` }) => {
    const r = await fetch(`http://127.0.0.1:${server.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
    const j = await r.json().catch(() => null);
    return { status: r.status, body: j?.result ?? j };
  };
  assert.equal((await api('cloneSchedule', [src, 'nightly'], {})).status, 401);
  assert.equal((await api('cloneSchedule', [src, 'nightly'], { Authorization: `Bearer ${TOKEN}`, Origin: 'http://evil.com' })).status, 403);
  const n = loadConfig(src).config.schedules.length;
  assert.equal((await api('cloneSchedule', [src, 'nightly', { toDir: stranger }])).body.ok, false);
  assert.equal((await api('cloneSchedule', [stranger, 'nightly'])).body.ok, false);
  assert.equal((await api('cloneSchedule', [src, 'nightly', { toDir: '/etc' }])).body.ok, false);
  assert.equal(loadConfig(src).config.schedules.length, n);
  const f = (await api('cloneForm', [src, 'nightly'])).body;
  assert.equal(f.enabled, false);
  const ok = (await api('cloneSchedule', [src, 'nightly', { toDir: dst, values: { ...f, name: 'Via API' } }])).body;
  assert.equal(ok.ok, true, ok.error);
  assert.equal(raw(dst, ok.id).name, 'Via API');
  assert.equal(raw(dst, ok.id).enabled, false);
  hub.stop?.();
});

test('CLI: zenobot clone (same project, --to, --name, --enable, errors) and --help', () => {
  const env = { ...process.env, NODE_OPTIONS: '' };
  const ccs = (...args) => spawnSync(process.execPath, [path.join(root, 'bin', 'domek.js'), ...args], { env, encoding: 'utf8', cwd: src });
  let r = ccs('clone', 'nightly', '--name', 'From CLI');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cloned "nightly" as "From CLI" \(id from-cli, disabled\)/);
  assert.equal(raw(src, 'from-cli').enabled, false);
  r = ccs('clone', 'nightly', '--to', dst, '--enable', '--dir', src);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /⚠ .*other-claude/);
  assert.ok(r.stdout.includes(cfgPathOf(dst)), r.stdout);
  assert.doesNotMatch(r.stdout, /disabled/);
  r = ccs('clone', 'nightly', '--to', stranger);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not a registered project/);
  r = ccs('clone', 'nope');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no task "nope"/);
  r = ccs('clone');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: domek clone/);
  r = ccs('clone', 'nightly', '--to');
  assert.equal(r.status, 1);
  assert.match(ccs('--help').stdout, /domek clone <id>/);
});
