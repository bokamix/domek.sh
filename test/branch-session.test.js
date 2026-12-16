// 185: Branch – a new session that starts as a copy of another one's conversation (Claude Code:
// `--resume <parent> --fork-session --session-id <new>`), kept under its parent in the left column. The argv of a
// terminal branch and of a chat branch, what the entry keeps of its parent, the Active rows (parent, canBranch) and the
// tree (desktop/renderer/project-split.js nestBranches / groupByProject). Fake `claude` only, temporary CCS_HOME and
// CLAUDE_CONFIG_DIR, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-branch-')));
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
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv: a }) + '\\n');
  const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
  const sid = at('--session-id') || at('--resume');
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-test' });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'answer to ' + input.split('\\n')[0] }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 }, session_id: sid });
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config'); // never the real ~/.claude
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_NO_PTY = '1';

const chat = await import('../src/sessions/chat.js');
const data = await import('../src/appdata.js');
const session = await import('../src/sessions/session.js');
const { ADAPTERS } = await import('../src/agents/index.js');
const { saveRun, readRun, readStream, listRuns } = await import('../src/core/store.js');
const { saveConfig } = await import('../src/core/config.js');

const keep = setInterval(() => {}, 1000); // the fake claude is unref'd – hold the event loop
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  return dir;
}
const hubOf = (dir) => ({ dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: fake, projectDir: dir }]]) });
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}
/** a Claude Code transcript of this id (claudeTranscriptPath finds it under CLAUDE_CONFIG_DIR/projects/<any>/) */
function transcript(id) {
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${id}.jsonl`), JSON.stringify({ type: 'user', message: { content: 'hi' }, sessionId: id }) + '\n');
}
/** a terminal session entry of the history (kind session) */
function termEntry(dir, extra = {}) {
  const run = { id: session.newSessionId(), kind: 'session', trigger: 'custom', name: 'Custom session: fix the login bug', prompt: 'fix the login bug', cwd: dir, agent: 'claude', command: fake, claudeCommand: fake, sessionId: randomUUID(), startedAt: new Date().toISOString(), finishedAt: null, status: 'running', pid: null, hostPid: process.pid, ...extra };
  saveRun(dir, run, { launch: true });
  return run;
}

test('Claude adapter: --resume <id> --fork-session gets a new --session-id; Hermes and Antigravity have no Branch', () => {
  const parent = randomUUID();
  const r = ADAPTERS.claude.startArgs({ parts: ['claude'], extra: ADAPTERS.claude.branch.args(parent) });
  assert.notEqual(r.sessionId, parent);
  assert.match(r.sessionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(r.argv, ['claude', '--resume', parent, '--fork-session', '--session-id', r.sessionId]);
  // a plain --resume stays as it was (the id is the resumed one, no --session-id)
  assert.deepEqual(ADAPTERS.claude.startArgs({ parts: ['claude'], extra: ['--resume', parent] }), { argv: ['claude', '--resume', parent], sessionId: parent });
  // the user's own --session-id with --fork-session is kept
  const own = randomUUID();
  assert.equal(ADAPTERS.claude.startArgs({ parts: ['claude'], extra: ['--resume', parent, '--fork-session', '--session-id', own] }).sessionId, own);
  assert.equal(ADAPTERS.hermes.branch, null);
  assert.equal(ADAPTERS.antigravity.branch, null);
});

test('terminal Branch: the plan forks the parent under a new id, keeps its parent and the name "<parent> · branch"', () => {
  const dir = project();
  const hub = hubOf(dir);
  const parent = termEntry(dir);
  // no transcript yet – nothing to branch
  assert.throws(() => data.branchSessionPlan(hub, dir, parent.id), /nothing to branch yet/);
  transcript(parent.sessionId);
  const p = data.branchSessionPlan(hub, dir, parent.id);
  assert.equal(p.agent, 'claude');
  assert.notEqual(p.run.sessionId, parent.sessionId);
  const i = p.argv.indexOf('--resume');
  assert.deepEqual(p.argv.slice(i, i + 5), ['--resume', parent.sessionId, '--fork-session', '--session-id', p.run.sessionId]);
  assert.ok(p.argv.includes('--name=fix the login bug · branch'));
  assert.equal(p.run.name, 'fix the login bug · branch');
  assert.equal(p.run.nameLocked, true);
  assert.equal(p.run.parentRunId, parent.id);
  assert.equal(p.run.parentSessionId, parent.sessionId);
  assert.equal(p.title, 'fix the login bug · branch');
  // saved like any session (startSession) – the parent stays as it was
  data.startSession(dir, p, 123);
  const saved = readRun(dir, p.run.id);
  assert.equal(saved.parentRunId, parent.id);
  assert.equal(readRun(dir, parent.id).status, 'running');
  // a branch nobody wrote in yet wakes / continues by forking again (same new id); once it has a transcript – --resume
  const wake = ADAPTERS.claude.wakeArgs({ parts: ['claude'], run: saved });
  assert.deepEqual(wake.slice(-5), ['--resume', parent.sessionId, '--fork-session', '--session-id', saved.sessionId]);
  transcript(saved.sessionId);
  assert.deepEqual(ADAPTERS.claude.wakeArgs({ parts: ['claude'], run: saved }).slice(-2), ['--resume', saved.sessionId]);
  // other agents and a shell: no Branch
  const h = termEntry(dir, { agent: 'hermes', sessionId: '20260101_120000_abcd' });
  assert.throws(() => data.branchSessionPlan(hub, dir, h.id), /cannot branch/);
  const sh = termEntry(dir, { agent: 'shell', sessionId: null });
  assert.throws(() => data.branchSessionPlan(hub, dir, sh.id), /cannot be branched/);
  assert.throws(() => data.branchSessionPlan(hub, dir, '../x'), /cannot be branched/);
});

test('chat Branch: a new chat with the parent\'s settings and messages (no cost copied); its first message forks', async () => {
  const dir = project();
  const s = chat.chatStart(dir, { permissionMode: 'acceptEdits', model: 'sonnet' });
  assert.equal(s.ok, true, s.error);
  // nothing said yet – nothing to branch
  assert.match(data.chatStartFor(hubOf(dir), dir, { branchOf: s.chatId }).error, /nothing to branch yet/);
  assert.equal(chat.chatSend(dir, s.chatId, 'first question').ok, true);
  await until(() => !chat.chatEvents(dir, s.chatId, 0).busy);
  const parent = readRun(dir, s.chatId);
  assert.equal(parent.costUsd, 0.01);

  const b = data.chatStartFor(hubOf(dir), dir, { branchOf: s.chatId });
  assert.equal(b.ok, true, b.error);
  const run = readRun(dir, b.chatId);
  assert.equal(run.parentRunId, s.chatId);
  assert.equal(run.parentSessionId, parent.sessionId);
  assert.equal(run.name, 'first question · branch');
  assert.equal(run.permissionMode, 'acceptEdits');
  assert.equal(run.model, 'sonnet');
  assert.equal(run.chat.forkFrom, parent.sessionId);
  // the history it starts from is in its view; the copy carries no cost / tokens / system events
  const copied = readStream(dir, b.chatId).events;
  assert.ok(copied.some((e) => e.type === 'user' && e.ccsPrompt));
  assert.ok(!copied.some((e) => e.type === 'system'));
  assert.ok(copied.filter((e) => e.type === 'result').every((e) => e.total_cost_usd == null && e.usage == null));
  assert.ok(chat.chatEvents(dir, b.chatId, 0).entries.some((e) => e.role === 'assistant' && /first question/.test(e.text)));

  // listed at once (a plain chat nobody wrote in is not); End before a message of its own drops it
  assert.ok(listRuns(dir).some((r) => r.id === b.chatId));
  const spare = data.chatStartFor(hubOf(dir), dir, { branchOf: s.chatId });
  assert.deepEqual(await chat.chatEnd(dir, spare.chatId), { ok: true, deleted: true });
  assert.equal(readRun(dir, spare.chatId), null);

  fs.writeFileSync(argvLog, '');
  assert.equal(chat.chatSend(dir, b.chatId, 'another idea').ok, true);
  await until(() => !chat.chatEvents(dir, b.chatId, 0).busy);
  const [first] = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv);
  const i = first.indexOf('--resume');
  const after1 = readRun(dir, b.chatId);
  assert.deepEqual(first.slice(i, i + 5), ['--resume', parent.sessionId, '--fork-session', '--session-id', after1.sessionId]);
  assert.notEqual(after1.sessionId, parent.sessionId);
  assert.equal(after1.costUsd, 0.01); // only its own turn
  assert.equal(readRun(dir, s.chatId).sessionId, parent.sessionId); // the parent is untouched
  // the next message resumes the branch itself
  fs.writeFileSync(argvLog, '');
  assert.equal(chat.chatSend(dir, b.chatId, 'go on').ok, true);
  await until(() => !chat.chatEvents(dir, b.chatId, 0).busy);
  const [second] = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv);
  assert.ok(!second.includes('--fork-session'));
  assert.equal(second[second.indexOf('--resume') + 1], after1.sessionId);

  // Active: the branch knows its parent; both can be branched
  const v = data.activeView(hubOf(dir), [], new Date());
  const row = v.active.find((a) => a.runId === b.chatId);
  assert.deepEqual(row.parent, { runId: s.chatId, title: 'first question' });
  assert.equal(row.canBranch, true);
  assert.equal(v.active.find((a) => a.runId === s.chatId).canBranch, true);
  assert.equal(v.active.find((a) => a.runId === s.chatId).parent, undefined);
});

test('Active: a live terminal row carries its parent and canBranch (Claude with a session id; not a shell)', () => {
  const dir = project();
  const parent = termEntry(dir);
  const child = termEntry(dir, { parentRunId: parent.id, parentName: 'fix the login bug', name: 'fix the login bug · branch', nameLocked: true });
  const shell = termEntry(dir, { agent: 'shell', sessionId: null });
  const live = [parent, child, shell].map((r, i) => ({ id: `pty${i}`, dir, runId: r.id, agent: r.agent, title: r.name, startedAt: Date.now() - i * 1000, lastAt: Date.now() - 60_000 }));
  const v = data.activeView(hubOf(dir), live, new Date());
  const row = (r) => v.active.find((a) => a.runId === r.id && a.type === 'term');
  assert.equal(row(parent).canBranch, true);
  assert.deepEqual(row(child).parent, { runId: parent.id, title: 'fix the login bug' });
  assert.equal(row(shell).canBranch, undefined);
});

test('tree: a branch right under its parent (nested, siblings in start order); without its parent – its own place', () => {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/project-split.js', import.meta.url), 'utf8'), ctx);
  const T = ctx.window.zbSideTree;
  const at = (m) => new Date(Date.parse('2026-12-13T12:00:00Z') + m * 60_000).toISOString();
  const S = (runId, m, parent = null, extra = {}) => ({ type: 'term', dir: '/p', runId, pty: `t-${runId}`, title: runId, startedAt: at(m), state: 'idle', ...(parent ? { parent: { runId: parent, title: parent } } : {}), ...extra });
  const order = (g) => [...g.items].map((a) => `${a.runId}${a.branchDepth ? `:${a.branchDepth}` : ''}`);

  // A (oldest) has branches B and C (C newer), B has D; E is newer than all and stands alone
  const list = [S('A', 0), S('B', 5, 'A'), S('C', 10, 'A'), S('D', 12, 'B'), S('E', 20)];
  const g = T.groupByProject(list, {}).byDir.get('/p');
  assert.deepEqual(order(g), ['E', 'A', 'C:1', 'B:1', 'D:2']);
  // a state change moves nothing (164)
  const g2 = T.groupByProject(list.map((a) => (a.runId === 'B' ? { ...a, state: 'working', lastAt: at(30) } : a)), {}).byDir.get('/p');
  assert.deepEqual(order(g2), order(g));
  // the parent closed: its branches keep their own places (start order), no depth (the row says "from: …")
  const g3 = T.groupByProject(list.filter((a) => a.runId !== 'A'), {}).byDir.get('/p');
  assert.deepEqual(order(g3), ['E', 'C', 'B', 'D:1']);
  assert.equal(g3.items.find((a) => a.runId === 'C').parent.title, 'A');
  // a loop of parents (a broken file) still lists every row once
  const loop = T.nestBranches([S('X', 1, 'Y'), S('Y', 0, 'X')]);
  assert.equal(loop.length, 2);
  // deep chains stop indenting at 3
  const deep = T.nestBranches([S('a', 0), S('b', 1, 'a'), S('c', 2, 'b'), S('d', 3, 'c'), S('e', 4, 'd')]);
  assert.deepEqual([...deep].map((a) => a.branchDepth || 0), [0, 1, 2, 3, 3]);
  // no branches – the very same list back
  const plain = [S('p', 0), S('q', 1)];
  assert.equal(T.nestBranches(plain), plain);
});
