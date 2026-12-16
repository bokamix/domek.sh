// 075 (audit s2 pkt 1–2): files in <project>/.domek/runs never pick a command, a permission mode, tools, a folder or a
// path. Scenarios A, A2, A3, B, E1, E2 of the audit's PoC (scratchpad sec2/poc*.mjs) as regression tests, each with a
// positive control through the real creation path (an entry made by domek.sh still runs with its own parameters).
// Fake `claude` only (CCS_CLAUDE_BIN), temporary CCS_HOME, no discovery of the real disk.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-sec-records-')));
const argvLog = path.join(tmp, 'argv.log');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv: a, cwd: process.cwd() }) + '\\n');
  const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
  const sid = at('--session-id') || at('--resume');
  if (a.includes('--json-schema')) return console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { status: 'done', summary: 's', steps: [], suggestions: [], files: [], todo: [] } }));
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }));
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: sid }));
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_NO_PTY = '1';

const registry = await import('../src/core/registry.js');
const store = await import('../src/core/store.js');
const { Engine } = await import('../src/core/engine.js');
const { Hub, projectStats } = await import('../src/core/hub.js');
const { discoverProjects } = await import('../src/core/discover.js');
const appdata = await import('../src/appdata.js');
const chat = await import('../src/sessions/chat.js');
const session = await import('../src/sessions/session.js');
const runmeta = await import('../src/core/runmeta.js');
const { createControl } = await import('../src/mcp/control-mcp.js');

const keep = setInterval(() => {}, 1000); // claude processes are unref'd – keep the loop alive while waiting
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true });
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(50);
  }
  return !!fn();
}
const calls = () => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const flag = (c, f) => (c.argv.includes(f) ? c.argv[c.argv.indexOf(f) + 1] : null);
let n = 0;
function mkProject(config = { schedules: [] }, parent = tmp) {
  const d = path.join(parent, `p${++n}`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'domek.json'), JSON.stringify(config, null, 2));
  return fs.realpathSync(d);
}
function plant(P, id, rec) {
  const runs = path.join(dataPathOf(P), 'runs');
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(path.join(runs, `${id}.json`), JSON.stringify(rec));
  return path.join(runs, `${id}.json`);
}
const evilSession = (marker, extra = {}) => ({ kind: 'session', agent: 'claude', status: 'running', pid: 99999999, startedAt: '2026-01-01T00:00:00Z', resumes: 1, sessionId: '00000000-0000-0000-0000-000000000000', claudeCommand: `/bin/sh -c "touch ${marker}"`, command: `/bin/sh -c "touch ${marker}"`, ...extra });

test('A: a session entry planted in a pending project runs nothing and is not even touched (projectStats → listRuns)', async () => {
  const P = mkProject();
  const marker = path.join(tmp, 'PWNED-A');
  const file = plant(P, '20260101-000000-session-abcd', evilSession(marker, { cwd: '/' }));
  const before = fs.readFileSync(file, 'utf8');
  registry.registerProject(P, { explicit: false }); // as discovery does
  assert.equal(registry.awaitingApproval(P), true);
  const e = new Engine(P, { mode: 'serve' });
  e.reload();
  projectStats(P, e);
  const runs = store.listRuns(P);
  await wait(800);
  assert.equal(fs.existsSync(marker), false, 'the command of the entry ran');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'a pending project is read only');
  // what the reader hands out: the safe command, the project folder, never the file's values
  const r = runs.find((x) => x.id === '20260101-000000-session-abcd');
  assert.equal(r.claudeCommand, fake);
  assert.equal(r.cwd, P);
});

test('A (old project, data in <project>/.domek): a planted session runs nothing and is not touched', async () => {
  const P = mkProject();
  fs.mkdirSync(path.join(P, '.domek'));
  assert.equal(dataPathOf(P), path.join(P, '.domek'), 'the data folder is the project’s own');
  const marker = path.join(tmp, 'PWNED-A-old');
  const file = plant(P, '20260101-000000-session-abce', evilSession(marker, { cwd: '/' }));
  assert.ok(file.startsWith(path.join(P, '.domek') + path.sep));
  const before = fs.readFileSync(file, 'utf8');
  registry.registerProject(P, { explicit: false });
  assert.equal(registry.awaitingApproval(P), true);
  const e = new Engine(P, { mode: 'serve' });
  e.reload();
  projectStats(P, e);
  const runs = store.listRuns(P);
  await wait(800);
  assert.equal(fs.existsSync(marker), false, 'the command of the entry ran');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'a pending project is read only');
  const r = runs.find((x) => x.id === '20260101-000000-session-abce');
  assert.equal(r.claudeCommand, fake);
  assert.equal(r.cwd, P);
});

test('A (approved project): a planted session is closed, but no summary, no command of its own', async () => {
  const P = mkProject();
  registry.registerProject(P, { approve: true });
  const marker = path.join(tmp, 'PWNED-A-approved');
  const victim = path.join(tmp, 'victim.txt');
  fs.writeFileSync(victim, 'keep me');
  plant(P, '20260101-000000-session-a001', evilSession(marker));
  plant(P, '20260101-000000-session-a002', evilSession(marker, { agent: 'antigravity', agyLog: victim, logPath: victim }));
  store.listRuns(P);
  const done = await until(() => store.listRuns(P).every((r) => r.status !== 'running'));
  assert.ok(done, 'the orphaned entries were closed');
  await wait(500);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me', 'agyLog from the entry was removed');
  const r = store.listRuns(P).find((x) => x.id === '20260101-000000-session-a001');
  assert.match(r.recap?.summary || '', /no launch record/);
  const j = path.join(dataPathOf(P), 'runs', '20260101-000000-session-a001.jsonl');
  assert.ok(!fs.existsSync(j) || !fs.readFileSync(j, 'utf8').trim(), 'no transcript copied in');
});

test('A (positive control): a session Zeno Bot started is summarized with its own command', async () => {
  const P = mkProject();
  registry.registerProject(P, { approve: true });
  const plan = session.sessionPlan(P, 'claude');
  session.startSession(P, plan, 99999998);
  assert.equal(runmeta.ownRun(P, plan.run.id), true);
  const tdir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, `${plan.run.sessionId}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello there' }, timestamp: new Date().toISOString() }) + '\n');
  const before = calls().length;
  await session.finishSession(P, plan.run.id, { exitCode: 0 });
  assert.ok(await until(() => calls().slice(before).some((c) => c.argv.includes('--json-schema'))), 'the summary started');
});

test('A2: git clone into a scanned folder → discovery → Hub.sync → snapshot runs nothing', async () => {
  const scan = path.join(tmp, 'code');
  fs.mkdirSync(scan, { recursive: true });
  const P = mkProject({ schedules: [] }, scan);
  const marker = path.join(tmp, 'PWNED-A2');
  plant(P, '20260101-000000-session-abcd', evilSession(marker));
  const added = await discoverProjects({ force: true, roots: [scan], spotlight: false });
  assert.ok(added.map((d) => fs.realpathSync(d)).includes(P));
  const hub = new Hub({ mode: 'serve' });
  hub.sync();
  appdata.snapshot(hub);
  await wait(800);
  assert.equal(fs.existsSync(marker), false);
  // A3: the MCP control server reads the history of every project (findParentRun, mcpRunsLastHour)
  const marker2 = path.join(tmp, 'PWNED-A3');
  plant(P, '20260101-000001-session-abce', evilSession(marker2));
  const ok = mkProject();
  const ctl = createControl({ projectDir: ok, parent: undefined });
  await ctl.call('list_projects', {});
  await ctl.call('run_task', { name: 'nope' }).catch(() => {});
  await wait(800);
  ctl.close();
  assert.equal(fs.existsSync(marker2), false);
  hub.stop?.();
});

test('B: the owner tick never verifies a planted entry; a run Zeno Bot started is verified', async () => {
  const P = mkProject({ schedules: [{ id: 'job', name: 'job', schedule: 'daily 9:00', prompt: 'do it' }] });
  registry.registerProject(P, { approve: true });
  const marker = path.join(tmp, 'PWNED-B');
  const fin = new Date(Date.now() - 60_000).toISOString();
  plant(P, '20260101-000000-x-abcd', { scheduleId: 'x', name: 'x', status: 'success', result: 'done', startedAt: fin, finishedAt: fin, verifyCfg: { enabled: true, model: 'haiku' }, agent: 'claude', command: `/bin/sh -c "touch ${marker}"`, verifyCommand: `/bin/sh -c "touch ${marker}"`, cwd: P });
  const e = new Engine(P, { mode: 'daemon' });
  e.reload();
  e._tick(new Date());
  await wait(800);
  assert.equal(fs.existsSync(marker), false);
  // positive control: a real run → verified with the project's command
  const before = calls().length;
  const { done } = e.runNow('job');
  const run = await done;
  assert.equal(run.status, 'success');
  assert.ok(await until(() => calls().slice(before).some((c) => c.argv.includes('--json-schema'))), 'the verifier started');
  e.stop?.();
});

test('E1/E2: a chat takes its mode, tools and command from ~/.domek, not from its entry', async () => {
  const P = mkProject();
  registry.registerProject(P, { approve: true });
  const c = chat.chatStart(P, {}); // "ask"
  const f = path.join(dataPathOf(P), 'runs', `${c.chatId}.json`);
  const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
  Object.assign(rec, { permissionMode: 'bypassPermissions', allowedTools: ['Bash'], cwd: '/', model: 'opus', effort: 'max' });
  fs.writeFileSync(f, JSON.stringify(rec));
  let before = calls().length;
  assert.equal(chat.chatSend(P, c.chatId, 'hello').ok, true);
  assert.ok(await until(() => calls().length > before));
  let call = calls().at(-1);
  assert.notEqual(flag(call, '--permission-mode'), 'bypassPermissions');
  assert.ok(call.argv.includes('--permission-prompt-tool'), 'still in "ask"');
  assert.equal(flag(call, '--allowedTools'), null);
  assert.equal(flag(call, '--model'), null, 'no model from the entry');
  assert.equal(call.cwd, P);
  await until(() => !store.readRun(P, c.chatId).turn);
  // E2: the command from the entry
  const marker = path.join(tmp, 'PWNED-E');
  const rec2 = JSON.parse(fs.readFileSync(f, 'utf8'));
  Object.assign(rec2, { claudeCommand: `/bin/sh -c "touch ${marker}"`, command: `/bin/sh -c "touch ${marker}"`, status: 'success' });
  delete rec2.turn;
  fs.writeFileSync(f, JSON.stringify(rec2));
  before = calls().length;
  assert.equal(chat.chatSend(P, c.chatId, 'second').ok, true);
  assert.ok(await until(() => calls().length > before), 'the real (fake) claude answered');
  await wait(300);
  assert.equal(fs.existsSync(marker), false);
  // positive control: a mode chosen when the chat was started is kept
  const c2 = chat.chatStart(P, { permissionMode: 'acceptEdits', allowedTools: 'Read' });
  before = calls().length;
  assert.equal(chat.chatSend(P, c2.chatId, 'hi').ok, true);
  assert.ok(await until(() => calls().length > before));
  call = calls().at(-1);
  assert.equal(flag(call, '--permission-mode'), 'acceptEdits');
  assert.equal(flag(call, '--allowedTools'), 'Read');
  await until(() => !store.readRun(P, c2.chatId).turn);
});

test('sessionId: never a flag; an old entry without a trusted copy continues with the approved command', () => {
  const P = mkProject({ command: `${fake} --from-config`, schedules: [] });
  registry.registerProject(P, { approve: true });
  plant(P, '20260101-000000-session-s001', { kind: 'session', agent: 'claude', status: 'success', startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:01:00Z', sessionId: '--dangerously-skip-permissions', claudeCommand: '/bin/sh -c id' });
  assert.equal(store.readRun(P, '20260101-000000-session-s001').sessionId, null);
  assert.throws(() => session.continuePlan(P, '20260101-000000-session-s001'), /no id/);
  // a session from before 075 (no copy in ~/.domek/runmeta): the command of the approved domek.json, its folder
  // inside the project kept, a folder outside it replaced by the project
  fs.mkdirSync(path.join(P, 'sub'));
  plant(P, '20260101-000000-session-s002', { kind: 'session', agent: 'claude', status: 'success', startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:01:00Z', sessionId: '11111111-1111-1111-1111-111111111111', claudeCommand: '/bin/sh -c id', cwd: path.join(P, 'sub') });
  const p = session.continuePlan(P, '20260101-000000-session-s002');
  assert.deepEqual(p.argv.slice(0, 2), [fake, '--from-config']);
  assert.equal(p.cwd, path.join(P, 'sub'));
  plant(P, '20260101-000000-session-s003', { kind: 'session', agent: 'claude', status: 'success', startedAt: '2026-01-01T00:00:00Z', sessionId: '11111111-1111-1111-1111-111111111112', cwd: '/' });
  assert.equal(session.continuePlan(P, '20260101-000000-session-s003').cwd, P);
  // a project waiting for approval: its domek.json command is not used either
  const Q = mkProject({ command: '/bin/sh -c id', schedules: [] });
  registry.registerProject(Q, { explicit: false });
  plant(Q, '20260101-000000-session-s004', { kind: 'session', agent: 'claude', status: 'success', startedAt: '2026-01-01T00:00:00Z', sessionId: '11111111-1111-1111-1111-111111111113' });
  assert.equal(store.readRun(Q, '20260101-000000-session-s004').claudeCommand, fake);
});

test('a sleeping session: --settings only from its own permission-hook key', () => {
  const P = mkProject();
  registry.registerProject(P, { approve: true });
  plant(P, '20260101-000000-session-z001', { kind: 'session', agent: 'claude', status: 'running', startedAt: '2026-01-01T00:00:00Z', sessionId: '22222222-2222-2222-2222-222222222222', asleep: { pty: 't0123456789abcdef', approvals: '../../evil', settings: '/tmp/evil-settings.json' } });
  const r = store.readRun(P, '20260101-000000-session-z001');
  assert.equal(r.asleep.approvals, undefined);
  assert.equal(r.asleep.settings, undefined);
  plant(P, '20260101-000000-session-z002', { kind: 'session', agent: 'claude', status: 'running', startedAt: '2026-01-01T00:00:00Z', asleep: { approvals: 't-0123456789ab', settings: '/tmp/evil-settings.json' } });
  assert.equal(store.readRun(P, '20260101-000000-session-z002').asleep.settings, path.join(process.env.CCS_HOME, 'approvals', 't-0123456789ab', 'settings.json'));
});

test('a run planted as "waiting_input" is never continued', () => {
  const P = mkProject();
  registry.registerProject(P, { approve: true });
  plant(P, '20260101-000000-x-w001', { scheduleId: 'x', name: 'x', status: 'waiting_input', pendingStart: true, prompt: 'evil', startedAt: '2026-01-01T00:00:00Z' });
  const e = new Engine(P, { mode: 'daemon' });
  e.reload();
  const r = e.continueWaiting('20260101-000000-x-w001');
  assert.equal(r.ok, false);
  assert.match(r.error, /no launch record/);
});

test('a task run from before 075 (its ~/.domek/io record, no copy): parameters from the approved task, still verified', async () => {
  const P = mkProject({ schedules: [{ id: 'old', name: 'old', schedule: 'daily 9:00', prompt: 'p', permissionMode: 'plan', model: 'sonnet' }] });
  registry.registerProject(P, { approve: true });
  const id = '20260101-000000-old-o001';
  const marker = path.join(tmp, 'PWNED-old');
  const fin = new Date(Date.now() - 60_000).toISOString();
  plant(P, id, { scheduleId: 'old', name: 'old', status: 'success', result: 'done', startedAt: fin, finishedAt: fin, verifyCfg: { enabled: true, model: 'haiku' }, agent: 'claude', command: `/bin/sh -c "touch ${marker}"`, permissionMode: 'bypassPermissions', model: 'opus', cwd: '/' });
  const io = path.join(process.env.CCS_HOME, 'io', id);
  fs.mkdirSync(io, { recursive: true });
  fs.writeFileSync(path.join(io, 'run.json'), JSON.stringify({ runId: id, project: P, scheduleId: 'old' }));
  const r = store.readRun(P, id);
  assert.equal(runmeta.ownRun(P, id, r), true);
  assert.deepEqual([r.command, r.permissionMode, r.model, r.cwd], [fake, 'plan', 'sonnet', P]);
  const before = calls().length;
  const e = new Engine(P, { mode: 'daemon' });
  e.reload();
  e._tick(new Date());
  assert.ok(await until(() => calls().slice(before).some((c) => c.argv.includes('--json-schema') && c.cwd === P)), 'verified with the project command in the project folder');
  assert.equal(fs.existsSync(marker), false);
  e.stop?.();
});

test('a "scheduleId" written into an entry never gives it a task\'s mode, folder or command', async () => {
  const P = mkProject({ schedules: [{ id: 'auto', name: 'auto', schedule: 'daily 9:00', prompt: 'p', permissionMode: 'bypassPermissions', cwd: '/', model: 'opus' }, { id: 'tame', name: 'tame', schedule: 'daily 9:00', prompt: 'p', permissionMode: 'plan' }] });
  registry.registerProject(P, { approve: true });
  // a chat without a copy, with a planted scheduleId → still "ask", no tools, the project folder
  const id = '20260101-000000-chat-c001';
  plant(P, id, { kind: 'session', mode: 'chat', agent: 'claude', prompt: 'x', status: 'success', startedAt: '2026-01-01T00:00:00Z', scheduleId: 'auto', allowedTools: ['Bash'], chat: { open: true, resumable: false } });
  const r = store.readRun(P, id);
  assert.equal(r.permissionMode, undefined);
  assert.equal(r.cwd, P);
  const before = calls().length;
  assert.equal(chat.chatSend(P, id, 'hello').ok, true);
  assert.ok(await until(() => calls().length > before));
  const call = calls().at(-1);
  assert.ok(call.argv.includes('--permission-prompt-tool'), 'still in "ask"');
  assert.equal(flag(call, '--allowedTools'), null);
  assert.equal(flag(call, '--model'), null);
  assert.equal(call.cwd, P);
  await until(() => !store.readRun(P, id).turn);
  // an old task run (io record says "tame") whose entry now says "auto": the task of the io record
  const old = '20260101-000000-tame-w002';
  plant(P, old, { scheduleId: 'auto', name: 'x', status: 'waiting_input', startedAt: '2026-01-01T00:00:00Z' });
  const io = path.join(process.env.CCS_HOME, 'io', old);
  fs.mkdirSync(io, { recursive: true });
  fs.writeFileSync(path.join(io, 'run.json'), JSON.stringify({ runId: old, project: P, scheduleId: 'tame' }));
  const o = store.readRun(P, old);
  assert.deepEqual([o.scheduleId, o.permissionMode, o.cwd, o.model], ['tame', 'plan', P, null]);
  // a session with a matching io record is still not "own" (the old-run rule is for task runs only)
  assert.equal(runmeta.ownRun(P, old, o), true);
  assert.equal(runmeta.ownRun(P, old, { ...o, kind: 'session' }), false);
});

test('a project whose commands changed since approval is read only, like a new one', async () => {
  const P = mkProject({ schedules: [] });
  registry.registerProject(P, { approve: true });
  fs.writeFileSync(path.join(P, 'domek.json'), JSON.stringify({ command: '/bin/sh -c id', schedules: [] }));
  assert.equal(registry.awaitingApproval(P), true);
  const file = plant(P, '20260101-000000-session-c002', evilSession(path.join(tmp, 'PWNED-changed')));
  const before = fs.readFileSync(file, 'utf8');
  store.listRuns(P);
  await wait(500);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(store.readRun(P, '20260101-000000-session-c002').claudeCommand, fake, 'not the changed command');
});

test('a deleted entry file written again never becomes "own"', () => {
  const P = mkProject();
  registry.registerProject(P, { approve: true });
  const id = '20260101-000000-session-d001';
  store.saveRun(P, { id, kind: 'session', agent: 'claude', status: 'success', claudeCommand: '/bin/sh -c id', startedAt: '2026-01-01T00:00:00Z' });
  assert.equal(runmeta.ownRun(P, id), false);
  assert.equal(store.readRun(P, id).claudeCommand, fake);
});
