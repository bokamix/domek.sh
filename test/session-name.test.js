// A name given by hand (030): rename of a chat / terminal session / run / external session, the name survives the
// first prompt, the summary and Continue, '' brings the automatic name back, validation, --name for Claude Code,
// `hermes sessions rename` for zenobot's Hermes chats, the serve API (401/403) and `zenobot rename`.
// Fake `claude` / `hermes` only, temporary CCS_HOME / CLAUDE_CONFIG_DIR / HERMES_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-name-')));
const argvLog = path.join(tmp, 'argv.log');
const hermesLog = path.join(tmp, 'hermes.log');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (a.includes('--json-schema')) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { summary: 'a summary', steps: [], files: [], todo: [] } }));
    return;
  }
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv: a, input }) + '\\n');
  const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
  const sid = at('--session-id') || at('--resume');
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-test' });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok: ' + input }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.01, duration_ms: 5, num_turns: 1, session_id: sid });
});
`,
);
fs.chmodSync(fake, 0o755);
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(fakeHermes, `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(hermesLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
fs.chmodSync(fakeHermes, 0o755);

process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HERMES_BIN = fakeHermes;
process.env.ZENOBLUE_HERMES_BIN = fakeHermes;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const names = await import('../src/core/names.js');
const { renameSession } = await import('../src/files/rename.js');
const chat = await import('../src/sessions/chat.js');
const ext = await import('../src/sessions/external.js');
const session = await import('../src/sessions/session.js');
const data = await import('../src/appdata.js');
const { listRuns, saveRun, readJson, runFile } = await import('../src/core/store.js');
const { saveConfig } = await import('../src/core/config.js');

const keep = setInterval(() => {}, 1000); // fake claude is unref'd – hold the event loop
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  return dir;
}
const hubOf = (dir) => ({ dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: 'claude', projectDir: dir }]]) });
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}
const calls = () => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const run = (dir, id) => readJson(runFile(dir, id, 'json'));
const writeClaudeTranscript = (dir, sid, prompt) => {
  const f = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', ext.encodeClaudeDir(dir));
  fs.mkdirSync(f, { recursive: true });
  const base = { cwd: dir, sessionId: sid, version: '2.0.0' };
  const t = '2026-11-30T10:00:00.000Z';
  const lines = [
    { ...base, type: 'user', timestamp: t, message: { role: 'user', content: prompt } },
    { ...base, type: 'assistant', timestamp: t, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  ];
  const p = path.join(f, `${sid}.jsonl`);
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const old = (Date.now() - 3600e3) / 1000;
  fs.utimesSync(p, old, old);
  return p;
};

test('checkName: 1–120 characters, no control characters, "" = reset', () => {
  assert.deepEqual(names.checkName('  Security audit  '), { ok: true, name: 'Security audit' });
  assert.deepEqual(names.checkName(''), { ok: true, name: '' });
  assert.deepEqual(names.checkName('   '), { ok: true, name: '' });
  assert.equal(names.checkName('x'.repeat(120)).ok, true);
  assert.equal(names.checkName('x'.repeat(121)).ok, false);
  assert.equal(names.checkName('ąę'.repeat(60)).ok, true); // characters, not bytes
  assert.equal(names.checkName('a\nb').ok, false);
  assert.equal(names.checkName('a\tb').ok, false);
  assert.equal(names.checkName('a\u0007b').ok, false);
  assert.equal(names.checkName('a\u2028b').ok, false);
  assert.equal(names.checkName(42).ok, false);
  const dir = project();
  assert.equal(renameSession(dir, 'nope', 'x'.repeat(121)).ok, false);
});

test('chat: the name stays over the first prompt, goes to claude as --name, survives End (recap); "" brings the automatic one back', async () => {
  const dir = project();
  const hub = hubOf(dir);
  const { chatId } = chat.chatStart(dir, {});
  const r = renameSession(dir, chatId, 'Security audit');
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([r.kind, r.name, r.locked], ['run', 'Security audit', true]);
  assert.equal(chat.chatSend(dir, chatId, 'check the packages, please').ok, true);
  await until(() => !chat.chatEvents(dir, chatId, 0).busy);
  let e = run(dir, chatId);
  assert.equal(e.name, 'Security audit');
  assert.equal(e.nameLocked, true);
  assert.equal(e.autoName, 'Custom session: check the packages, please');
  assert.ok(calls().at(-1).argv.includes('--name=Security audit'), JSON.stringify(calls().at(-1).argv));
  // the second message (--resume) names the session again
  assert.equal(chat.chatSend(dir, chatId, 'more').ok, true);
  await until(() => !chat.chatEvents(dir, chatId, 0).busy);
  const last = calls().at(-1).argv;
  assert.ok(last.includes('--resume') && last.includes('--name=Security audit'));
  // shown as is everywhere: chat info, history row, Active
  assert.equal(chat.chatEvents(dir, chatId, 0).name, 'Security audit');
  assert.equal(chat.chatEvents(dir, chatId, 0).nameLocked, true);
  assert.equal(data.runView(dir, chatId).name, 'Security audit');
  assert.equal(data.runView(dir, chatId).nameLocked, true);
  assert.equal(data.activeView(hub).active.find((a) => a.runId === chatId).title, 'Security audit');
  // End → summary: the name stays
  await data.chatEndFor(hub, dir, chatId);
  await until(() => (listRuns(dir), run(dir, chatId).recap?.state === 'done')); // listRuns finalizes the recap
  listRuns(dir);
  e = run(dir, chatId);
  assert.equal(e.name, 'Security audit');
  assert.equal(data.activeView(hub).recent.find((a) => a.runId === chatId).title, 'Security audit');
  // reset
  const back = renameSession(dir, chatId, '');
  assert.deepEqual([back.ok, back.locked, back.name], [true, false, 'Custom session: check the packages, please']);
  e = run(dir, chatId);
  assert.equal(e.nameLocked, undefined);
  assert.equal(e.autoName, undefined);
  assert.equal(data.activeView(hub).recent.find((a) => a.runId === chatId).title, 'check the packages, please');
  // without a lock no --name
  const n = calls().length;
  assert.equal(chat.chatSend(dir, chatId, 'again').ok, true);
  await until(() => calls().length > n && !chat.chatEvents(dir, chatId, 0).busy);
  assert.ok(!calls().at(-1).argv.some((a) => a.startsWith('--name')));
});

test('terminal session: renamed while open, the end (transcript → first prompt) keeps it; Continue gets --name and the name as title', async () => {
  const dir = project();
  const plan = session.sessionPlan(dir, 'claude');
  const entry = session.startSession(dir, plan, null);
  assert.equal(renameSession(dir, entry.id, "it's $(rm -rf) `x`").ok, true);
  writeClaudeTranscript(dir, entry.sessionId, 'refactor the parser');
  // claudeTranscriptPath looks under CLAUDE_CONFIG_DIR/projects
  const done = await session.finishSession(dir, entry.id, { exitCode: 0 });
  assert.ok(done, 'finished');
  let e = run(dir, entry.id);
  assert.equal(e.name, "it's $(rm -rf) `x`");
  assert.equal(e.autoName, 'Custom session: refactor the parser');
  assert.equal(e.prompt, 'refactor the parser');
  const c = session.continuePlan(dir, entry.id);
  assert.equal(c.title, "it's $(rm -rf) `x`");
  assert.ok(c.argv.includes("--name=it's $(rm -rf) `x`"));
  assert.deepEqual(c.argv.slice(-2), ['--resume', entry.sessionId]);
  // the shell launcher passes it as one argument (never parsed by the shell)
  const launch = data.shellLaunch(c.argv, '/bin/zsh');
  assert.equal(launch.args[launch.args.indexOf('exec "$@"') + 1], 'domek');
  assert.ok(launch.args.includes("--name=it's $(rm -rf) `x`"));
  // a continued session is closed again: the name stays
  session.continueSession(dir, c, null);
  const again = await session.finishSession(dir, entry.id, { exitCode: 0 });
  assert.ok(again);
  e = run(dir, entry.id);
  assert.equal(e.name, "it's $(rm -rf) `x`");
  // the session id finds it too
  assert.equal(renameSession(dir, entry.sessionId, 'By session id').id, entry.id);
  assert.equal(run(dir, entry.id).name, 'By session id');
});

test('a run of a task: renamed, resume argv gets --name, "" restores the task name', () => {
  const dir = project();
  const sid = randomUUID();
  saveRun(dir, { id: 'r-20261130-1', scheduleId: 'daily', name: 'Daily report', status: 'success', startedAt: new Date().toISOString(), sessionId: sid, command: 'claude', agent: 'claude' });
  assert.equal(renameSession(dir, 'r-20261130-1', 'Report 30.11').name, 'Report 30.11');
  const hub = hubOf(dir);
  const spec = data.sessionSpec(hub, dir, 'resume', 'r-20261130-1');
  assert.deepEqual(spec.argv.slice(-3), ['--resume', sid, '--name=Report 30.11']);
  assert.equal(spec.title, 'Report 30.11');
  assert.equal(data.projectView(hub, dir).runs.find((r) => r.id === 'r-20261130-1').name, 'Report 30.11');
  assert.equal(renameSession(dir, 'r-20261130-1', '').name, 'Daily report');
  assert.ok(!data.sessionSpec(hub, dir, 'resume', 'r-20261130-1').argv.some((a) => a.startsWith('--name')));
});

test('a task run renamed while it runs: the runner / verifier saving their older copy at the end keeps the name', () => {
  const dir = project();
  saveRun(dir, { id: 'r-live-1', scheduleId: 'daily', name: 'Daily report', status: 'running', startedAt: new Date().toISOString() });
  const held = run(dir, 'r-live-1'); // what runner.js keeps in memory until the process exits
  assert.equal(renameSession(dir, 'r-live-1', 'Renamed while running').ok, true);
  Object.assign(held, { status: 'success', result: 'done' });
  saveRun(dir, held); // runner's finish
  let e = run(dir, 'r-live-1');
  assert.deepEqual([e.status, e.name, e.nameLocked], ['success', 'Renamed while running', true]);
  saveRun(dir, { ...held, verify: { state: 'done' } }); // the verifier, with the same old copy
  e = run(dir, 'r-live-1');
  assert.equal(e.name, 'Renamed while running');
  assert.equal(e.verify.state, 'done');
  // a reset is not undone either
  const held2 = run(dir, 'r-live-1');
  assert.equal(renameSession(dir, 'r-live-1', '').name, 'Daily report');
  saveRun(dir, { ...held2, costUsd: 1 });
  e = run(dir, 'r-live-1');
  assert.deepEqual([e.name, e.nameLocked, e.costUsd], ['Daily report', undefined, 1]);
});

test('external session: name in .domek/names.json (its transcript untouched), shown in the history; continuing it as a chat carries the name', async () => {
  const dir = project();
  const hub = hubOf(dir);
  const sid = randomUUID();
  const p = writeClaudeTranscript(dir, sid, 'Zrób mi test bezpieczeństwa apki (sprawdź pakiety)');
  const before = fs.readFileSync(p, 'utf8');
  ext.clearExternalCache();
  assert.equal(data.projectView(hub, dir).runs.find((r) => r.sessionId === sid).name, 'Zrób mi test bezpieczeństwa apki (sprawdź pakiety)');
  // unknown session ids are refused (no names for typos), also __proto__
  assert.equal(renameSession(dir, randomUUID(), 'x').ok, false);
  assert.equal(renameSession(dir, '__proto__', 'x').ok, false);
  const r = renameSession(dir, `ext-claude-${sid}`, 'Audyt');
  assert.deepEqual([r.ok, r.kind, r.name, r.locked], [true, 'external', 'Audyt', true]);
  assert.equal(fs.readFileSync(p, 'utf8'), before);
  assert.equal(names.externalName(dir, sid), 'Audyt');
  ext.clearExternalCache();
  const row = data.projectView(hub, dir).runs.find((x) => x.sessionId === sid);
  assert.deepEqual([row.name, row.nameLocked], ['Audyt', true]);
  assert.equal(ext.externalSession(dir, 'claude', sid).title, 'Audyt');
  // reset by the bare session id, then name it again
  assert.equal(renameSession(dir, sid, '').name, 'Zrób mi test bezpieczeństwa apki (sprawdź pakiety)');
  assert.equal(names.externalName(dir, sid), null);
  renameSession(dir, sid, 'Audyt pakietów');
  // continue as a chat: the chat entry has the name (locked) and claude gets --name
  const c = data.externalContinueFor(hub, dir, 'claude', sid, 'go on', {});
  assert.equal(c.ok, true, c.error);
  await until(() => !chat.chatEvents(dir, c.chatId, 0).busy);
  const e = run(dir, c.chatId);
  assert.deepEqual([e.name, e.nameLocked], ['Audyt pakietów', true]);
  const last = calls().at(-1).argv;
  assert.ok(last.includes('--name=Audyt pakietów') && last.includes('--resume'));
  // from now on the chat is renamed (the session id finds the chat)
  assert.equal(renameSession(dir, sid, 'Inna').id, c.chatId);
});

test('Hermes chat of zenobot: rename runs `hermes sessions rename <id> <name>`; a reset sends nothing', async () => {
  const dir = project();
  saveRun(dir, { id: 'chat-h1', kind: 'session', mode: 'chat', agent: 'hermes', command: fakeHermes, name: 'Custom session: hi', prompt: 'hi', sessionId: '20261130_120000_ab', chat: { open: false, resumable: true }, status: 'success', startedAt: new Date().toISOString() });
  assert.equal(renameSession(dir, 'chat-h1', 'Hermes notes').ok, true);
  await until(() => fs.existsSync(hermesLog) && fs.readFileSync(hermesLog, 'utf8').includes('Hermes notes'));
  const line = fs.readFileSync(hermesLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.deepEqual(line, ['sessions', 'rename', '20261130_120000_ab', 'Hermes notes']);
  // reset: nothing sent to Hermes
  const n = fs.readFileSync(hermesLog, 'utf8').split('\n').length;
  assert.equal(renameSession(dir, 'chat-h1', '').ok, true);
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(fs.readFileSync(hermesLog, 'utf8').split('\n').length, n);
});

test('serve API renameSession: token (401), Origin (403), unknown project refused, rename works', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const { registerProject } = await import('../src/core/registry.js');
  const dir = project();
  registerProject(dir, { approve: true });
  const { chatId } = chat.chatStart(dir, {});
  const hub = new Hub({ mode: 'serve', only: dir });
  const TOKEN = 'rename-test-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  try {
    const u = `http://127.0.0.1:${srv.port}/api/renameSession`;
    const post = (headers, args) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
    assert.equal((await post({}, [dir, chatId, 'x'])).status, 401);
    assert.equal((await post({ Authorization: `Bearer ${TOKEN}`, Origin: 'http://evil.example' }, [dir, chatId, 'x'])).status, 403);
    assert.equal(run(dir, chatId).name, 'Custom session');
    const bad = await (await post({ Authorization: `Bearer ${TOKEN}` }, ['/not/a/project', chatId, 'x'])).json();
    assert.equal(bad.result.ok, false);
    const ok = await (await post({ Authorization: `Bearer ${TOKEN}` }, [dir, chatId, 'Via API'])).json();
    assert.equal(ok.result.ok, true, ok.result.error);
    assert.equal(run(dir, chatId).name, 'Via API');
    const inv = await (await post({ Authorization: `Bearer ${TOKEN}` }, [dir, chatId, 'a\nb'])).json();
    assert.equal(inv.result.ok, false);
  } finally {
    await srv.close?.();
  }
});

test('CLI: zenobot rename <id> "<name>" [--dir], "" resets, --help, errors', () => {
  const dir = project();
  saveRun(dir, { id: 'r-cli-1', scheduleId: 'x', name: 'Task X', status: 'success', startedAt: new Date().toISOString() });
  const zb = (...args) => spawnSync(process.execPath, [path.join(root, 'bin', 'domek.js'), ...args], { env: process.env, encoding: 'utf8' });
  let r = zb('rename', 'r-cli-1', 'From CLI', '--dir', dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /From CLI/);
  assert.equal(run(dir, 'r-cli-1').name, 'From CLI');
  r = zb('rename', 'r-cli-1', '', '--dir', dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(run(dir, 'r-cli-1').name, 'Task X');
  r = zb('rename', 'r-cli-1', '--dir', dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: domek rename/);
  r = zb('rename', '--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /usage: domek rename/);
  r = zb('rename', 'nothing-here', 'x', '--dir', dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no session/);
  assert.match(zb('help').stdout, /domek rename/);
});
