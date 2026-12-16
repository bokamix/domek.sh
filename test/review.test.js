// check domek (049) with a fake `claude` (CCS_CLAUDE_BIN) and a fake `hermes` (CCS_HERMES_BIN) – no real agent is
// ever started. The fakes log their argv and stdin, so a test sees the read-only flags and exactly what was given.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-review-')));
const log = path.join(tmp, 'argv.log');
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const out = (o) => console.log(JSON.stringify(o));
  const review = a.includes('--tools') && a[a.indexOf('--tools') + 1] === 'Read,Grep,Glob' && !a.includes('--no-session-persistence');
  if (a.includes('--json-schema') && !review) {
    // a chat's summary (session.js)
    out({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { summary: 'chat', steps: [], files: [], todo: [] } });
    return;
  }
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ bin: 'claude', review, argv: a, input }) + '\\n');
  const sid = a.includes('--session-id') ? a[a.indexOf('--session-id') + 1] : null;
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-test', cwd: process.cwd() });
  if (review && input.includes('FAILME')) {
    process.stderr.write('model overloaded\\n');
    process.exit(1);
  }
  if (review) {
    const refs = [...input.matchAll(/\\[ref=([^\\]]+)\\]/g)].map((m) => m[1]).filter((r) => r !== '…');
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reviewed.' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done', total_cost_usd: 0.25, num_turns: 4, session_id: sid, structured_output: {
      summary: 'Mostly fine; tests are run wrong.',
      proposals: [
        { category: 'instructions', title: 'Say how to run tests in CLAUDE.md', why: 'The agent ran npm test in a loop.', evidence: [...refs.slice(0, 2), 'made-up-ref'], change: { kind: 'file-edit', file: 'CLAUDE.md', diff: '--- a/CLAUDE.md\\n+++ b/CLAUDE.md\\n@@\\n+Run tests with npm test -- --runInBand' } },
        { category: 'automation', title: 'Nightly dependency check', why: 'Builds broke twice on outdated deps.', evidence: refs.slice(-1), change: { kind: 'new-automation', name: 'Deps', schedule: 'every day at 3:00', prompt: 'Check deps' } },
        { category: 'weird', title: 'Old dismissed idea', why: 'x', evidence: [], change: { kind: 'other', text: 'x' } },
      ],
    } });
    return;
  }
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'OK', total_cost_usd: 0.01, session_id: sid });
});
`,
);
fs.chmodSync(fakeClaude, 0o755);
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ bin: 'hermes', argv: a, input }) + '\\n');
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init', session_id: 'h-1', model: 'x/y' });
  const text = 'Here you go:\\n\`\`\`json\\n' + JSON.stringify({ summary: 'ok', proposals: [{ category: 'skill', title: 'A deploy skill', why: 'Deploys repeat.', evidence: [], change: { kind: 'other', text: 'write a skill' } }] }) + '\\n\`\`\`';
  out({ type: 'text', text });
  out({ type: 'result', session_id: 'h-1', exit_code: 0, text, tokens: { input: 1, output: 1, total: 2 } });
});
`,
);
fs.chmodSync(fakeHermes, 0o755);

process.env.CCS_CLAUDE_BIN = fakeClaude;
process.env.CCS_HERMES_BIN = fakeHermes;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude'); // no real ~/.claude sessions
process.env.HERMES_HOME = path.join(tmp, 'hermes'); // never the real ~/.hermes

const rv = await import('../src/sessions/review.js');
const { saveConfig, loadConfig, mainAgentOf } = await import('../src/core/config.js');
const { saveRun, dataDir, listRuns, runFile } = await import('../src/core/store.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');

const keep = setInterval(() => {}, 1000); // the fakes are detached (unref) – hold the event loop
after(() => clearInterval(keep));

const logLines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
function project(extra = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [{ id: 'daily', name: 'Daily report', schedule: 'every day at 9:00', prompt: 'Write the DAILYPROMPT report' }], ...extra });
  dataDir(dir);
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Rules\nINSTRUCTIONSMARK\n');
  fs.mkdirSync(path.join(dir, '.claude', 'skills', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'skills', 'deploy', 'SKILL.md'), 'deploy skill');
  return dir;
}
function chatRun(dir, id, lines, min = 60) {
  saveRun(dir, { id, kind: 'session', mode: 'chat', trigger: 'custom', agent: 'claude', name: `chat ${id}`, prompt: 'x', startedAt: ago(min + 5), finishedAt: ago(min), status: 'success', chat: { open: false } });
  fs.writeFileSync(runFile(dir, id, 'jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
const userMsg = (text) => ({ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text }] } });
const toolUse = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const toolErr = (id, text) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: text }] } });
function problemChat(dir, id, min = 60) {
  chatRun(
    dir,
    id,
    [
      userMsg('add the login form'),
      toolUse('a', 'Bash', { command: 'npm test' }),
      toolErr('a', 'tests failed'),
      toolUse('b', 'Bash', { command: 'npm test' }),
      toolErr('b', 'tests failed'),
      toolUse('c', 'Bash', { command: 'npm test' }),
      toolErr('c', 'Permission denied for Bash'),
      userMsg('no, that is wrong – use the other test runner again'),
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Sorry, fixing it.' }] } },
    ],
    min,
  );
}

test('signals: corrections, tool errors, denials, repeated calls', () => {
  const dir = project();
  problemChat(dir, '20261201-100000-chat-aaaa');
  const c = rv.collectReview(dir, { from: ago(24 * 60), now: new Date() });
  assert.equal(c.sessions.length, 1);
  const t = c.sessions[0].text;
  assert.match(t, /\[ref=20261201-100000-chat-aaaa\]/);
  assert.match(t, /1 possible correction/);
  assert.match(t, /3 tool errors/);
  assert.match(t, /1 permission denial/);
  assert.match(t, /Bash\(npm test\) ×3/);
  assert.match(t, /USER \(correction\?\): no, that is wrong/);
  assert.deepEqual(c.files.sort(), ['.claude/skills/deploy/SKILL.md', 'CLAUDE.md']);
});

test('corrections: a short "no / nie" only at the start, never "no ok"; longer phrases anywhere', () => {
  const sig = (...texts) => rv.signalsOf([{ role: 'user', text: 'first prompt' }, ...texts.map((text) => ({ role: 'user', text }))]).corrections.map((u) => u.text);
  assert.deepEqual(sig('nie, użyj drugiego testu', 'No, the other file', 'stop'), ['nie, użyj drugiego testu', 'No, the other file', 'stop']);
  assert.deepEqual(sig('no ok, to zleć', 'nie, dobra', 'czy to nie lepiej zrobić w CLI?', 'run it again please', 'I do not know'), []);
  assert.deepEqual(sig('hm, to nadal nie działa', 'that is not what I asked', 'you forgot the tests'), ['hm, to nadal nie działa', 'that is not what I asked', 'you forgot the tests']);
});

test('a review\'s own Claude session never comes back as a session "started outside"', async () => {
  const dir = project();
  const { encodeClaudeDir } = await import('../src/sessions/external.js');
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', encodeClaudeDir(dir));
  fs.mkdirSync(folder, { recursive: true });
  const line = (o) => JSON.stringify({ cwd: dir, sessionId: 'x', isSidechain: false, timestamp: new Date().toISOString(), ...o });
  const transcript = (prompt) => [line({ type: 'user', message: { role: 'user', content: prompt } }), line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })].join('\n') + '\n';
  const own = '11111111-2222-3333-4444-555555555555';
  const other = '66666666-7777-8888-9999-000000000000';
  fs.writeFileSync(path.join(folder, `${own}.jsonl`), transcript('You are check domek. OWNREVIEWSESSION'));
  fs.writeFileSync(path.join(folder, `${other}.jsonl`), transcript('fix the OUTSIDESESSION bug'));
  saveRun(dir, { id: '20261201-091000-zeno-review-own1', scheduleId: 'zeno-review', review: true, name: 'check domek', trigger: 'manual', agent: 'claude', sessionId: own, startedAt: ago(10), finishedAt: ago(9), status: 'success' });
  const c = rv.collectReview(dir, { from: ago(24 * 60), now: new Date(Date.now() + 60000) });
  const all = c.sessions.map((s) => s.text).join('\n');
  assert.match(all, /OUTSIDESESSION/);
  assert.doesNotMatch(all, /OWNREVIEWSESSION/);
});

test('problem items first, then the cap; a shell terminal is never read; quiet sessions after', () => {
  const dir = project();
  for (let i = 0; i < 30; i++) chatRun(dir, `20261201-1000${String(i).padStart(2, '0')}-chat-q${i}`, [userMsg(`quiet ${i}`)], 10 + i);
  problemChat(dir, '20261101-100000-chat-old1', 600); // older than all the quiet ones
  saveRun(dir, { id: '20261201-090000-term-shel', kind: 'session', agent: 'shell', name: 'shell', startedAt: ago(30), finishedAt: ago(20), status: 'success' });
  fs.writeFileSync(runFile(dir, '20261201-090000-term-shel', 'jsonl'), JSON.stringify(userMsg('SECRETSHELL')) + '\n');
  const c = rv.collectReview(dir, { from: ago(24 * 60), now: new Date() });
  assert.equal(c.sessions.length, 25);
  assert.equal(c.sessions[0].ref, '20261101-100000-chat-old1', 'the one with problem signals comes first despite its age');
  assert.ok(!JSON.stringify(c).includes('SECRETSHELL'));
});

test('automation runs: only ⚠/✗ listed with verifier notes; the review\'s own runs never', () => {
  const dir = project();
  saveRun(dir, { id: '20261201-080000-daily-ok01', scheduleId: 'daily', name: 'Daily report', trigger: 'schedule', startedAt: ago(100), finishedAt: ago(99), status: 'success', result: 'OKRESULT', verify: { state: 'done', status: 'done', summary: 'fine' } });
  saveRun(dir, { id: '20261201-090000-daily-warn', scheduleId: 'daily', name: 'Daily report', trigger: 'schedule', startedAt: ago(50), finishedAt: ago(49), status: 'success', result: 'r', verify: { state: 'done', status: 'warning', summary: 'VERIFIERNOTE half done' } });
  saveRun(dir, { id: '20261201-091000-zeno-review-abcd', scheduleId: 'zeno-review', review: true, name: 'check domek', trigger: 'manual', startedAt: ago(40), finishedAt: ago(39), status: 'error', error: 'OWNREVIEW' });
  const c = rv.collectReview(dir, { from: ago(24 * 60), now: new Date() });
  const input = rv.buildReviewInput(dir, c, { from: ago(24 * 60), to: new Date().toISOString(), agent: 'claude', dismissed: [{ title: 'DISMISSEDTITLE', category: 'skill' }] });
  assert.match(input, /\[ref=20261201-090000-daily-warn\].*verifier: warning/);
  assert.match(input, /VERIFIERNOTE/);
  assert.doesNotMatch(input, /OKRESULT|OWNREVIEW/);
  assert.match(input, /"Daily report": 2 runs, 1 with problems/);
  assert.match(input, /DAILYPROMPT/, 'the automations\' prompts are given');
  assert.match(input, /DISMISSEDTITLE/);
  assert.match(input, /- CLAUDE\.md/);
  assert.doesNotMatch(input, /INSTRUCTIONSMARK/, 'Claude reads the files itself');
  // the dismissed list and the paths come before the bulky history (never cut off at the end)
  assert.ok(input.indexOf('DISMISSEDTITLE') < input.indexOf('CONVERSATIONS'));
});

test('a Claude review: read-only flags, proposals saved, unknown evidence dropped, marker, dismiss passed on', async () => {
  const dir = project();
  problemChat(dir, '20261201-100000-chat-aaaa');
  fs.rmSync(log, { force: true });
  const r = rv.startReview(dir, { agent: 'claude', command: fakeClaude });
  assert.ok(r.ok, r.error);
  assert.match(rv.startReview(dir, { agent: 'claude', command: fakeClaude }).error || 'started twice', /already running/);
  await until(() => rv.readReviewState(dir).reviews[0].state !== 'running');
  const call = logLines().find((l) => l.review);
  const at = (f) => call.argv[call.argv.indexOf(f) + 1];
  assert.equal(at('--tools'), 'Read,Grep,Glob');
  assert.equal(at('--allowedTools'), 'Read Grep Glob');
  assert.equal(at('--permission-mode'), 'dontAsk');
  assert.ok(call.argv.includes('--strict-mcp-config'));
  assert.ok(!call.argv.includes('--mcp-config'), 'no MCP servers');
  assert.ok(call.argv.includes('--json-schema'));
  assert.ok(!call.argv.some((x) => /Bash|Edit|Write/.test(x)), 'no tool that writes or runs commands');
  assert.match(call.input, /READ-ONLY mode/);
  assert.match(call.input, /the first review – only the last 14 days/);

  const st = rv.readReviewState(dir);
  const done = st.reviews[0];
  assert.equal(done.state, 'done');
  assert.equal(done.costUsd, 0.25);
  assert.equal(done.proposals.length, 3);
  const [p1, p2, p3] = done.proposals;
  assert.equal(p1.category, 'instructions');
  assert.deepEqual(p1.evidence.map((e) => e.ref), ['20261201-100000-chat-aaaa'], 'a made-up id is not a link');
  assert.equal(p1.evidence[0].mode, 'chat');
  assert.equal(p1.change.kind, 'file-edit');
  assert.equal(p2.change.kind, 'new-automation');
  assert.equal(p3.category, 'other', 'an unknown category becomes "other"');
  // listed in the history like any other run, with its cost
  const run = listRuns(dir).find((x) => x.id === r.runId);
  assert.equal(run.status, 'success');
  assert.equal(run.costUsd, 0.25);
  assert.equal(run.name, 'check domek');
  // the view
  const v = rv.reviewView(dir);
  assert.equal(v.running, false);
  assert.equal(v.last.costUsd, 0.25);
  assert.equal(v.proposals.length, 3);

  // Dismiss → remembered and passed to the next review; its title is never stored again
  assert.equal(rv.reviewAct(dir, p3.id, 'dismiss').status, 'dismissed');
  assert.equal(rv.reviewView(dir).dismissed.length, 1);
  problemChat(dir, '20261201-110000-chat-bbbb', 1); // something new after the marker
  fs.rmSync(log, { force: true });
  const r2 = rv.startReview(dir, { agent: 'claude', command: fakeClaude });
  assert.ok(r2.ok, r2.error);
  await until(() => rv.readReviewState(dir).reviews[1]?.state === 'done');
  const call2 = logLines().find((l) => l.review);
  assert.match(call2.input, /DISMISSED PROPOSALS \(1\)[\s\S]*Old dismissed idea/);
  assert.match(call2.input, /since the previous review/);
  assert.ok(call2.input.includes('[ref=20261201-110000-chat-bbbb]'));
  assert.ok(!call2.input.includes('[ref=20261201-100000-chat-aaaa]'), 'only what is new since the previous review');
  const st2 = rv.readReviewState(dir);
  assert.ok(!st2.reviews[1].proposals.some((p) => p.title === 'Old dismissed idea'));
  assert.equal(st2.reviews[1].from, done.to);
  // Restore
  assert.equal(rv.reviewAct(dir, p3.id, 'restore').status, 'new');
  assert.equal(rv.readReviewState(dir).dismissed.length, 0);
});

test('a failed model call: the review fails, the marker stays, the next review covers the same period', async () => {
  const dir = project({ schedules: [{ id: 'x', name: 'FAILME', schedule: 'every day at 9:00', prompt: 'p' }] });
  const r = rv.startReview(dir, { agent: 'claude', command: fakeClaude });
  assert.ok(r.ok);
  await until(() => rv.readReviewState(dir).reviews[0].state !== 'running');
  const f = rv.readReviewState(dir).reviews[0];
  assert.equal(f.state, 'failed');
  assert.match(f.error, /model overloaded|without a result/);
  assert.equal(rv.reviewView(dir).last.state, 'failed');
  saveConfig(dir, { schedules: [] });
  const r2 = rv.startReview(dir, { agent: 'claude', command: fakeClaude });
  assert.ok(r2.ok);
  await until(() => rv.readReviewState(dir).reviews[1]?.state !== 'running');
  const st = rv.readReviewState(dir);
  assert.equal(st.reviews[1].first, true, 'no successful review yet – the first-review period again');
  assert.ok(Date.parse(st.reviews[1].from) <= Date.parse(f.to) - 13 * 86400e3);
});

test('a Hermes review: -t todo (no file / terminal tools), files inlined, JSON taken from its answer', async () => {
  const dir = project();
  fs.rmSync(log, { force: true });
  const r = rv.startReview(dir, { agent: 'hermes', hermesCommand: fakeHermes });
  assert.ok(r.ok, r.error);
  await until(() => rv.readReviewState(dir).reviews[0].state !== 'running');
  const call = logLines().find((l) => l.bin === 'hermes');
  const at = (f) => call.argv[call.argv.indexOf(f) + 1];
  assert.equal(at('-t'), 'todo');
  assert.ok(call.argv.includes('--oneshot'));
  assert.ok(!call.argv.includes('--yolo'));
  assert.match(call.input, /INSTRUCTIONSMARK/, 'Hermes gets the instruction files\' content');
  assert.match(call.input, /ONE JSON object/);
  const done = rv.readReviewState(dir).reviews[0];
  assert.equal(done.state, 'done', done.error);
  assert.equal(done.agent, 'hermes');
  assert.equal(done.proposals[0].title, 'A deploy skill');
  // a missing agent: a clear error, no run
  assert.match(rv.startReview(dir, { agent: 'hermes', hermesCommand: path.join(tmp, 'nope') }).error, /Hermes Agent .* not found/);
});

test('mainAgent: project → global → claude', () => {
  assert.equal(mainAgentOf({}), 'claude');
  assert.equal(mainAgentOf({ mainAgent: 'hermes' }), 'hermes');
  assert.equal(mainAgentOf({ mainAgent: 'gpt' }), 'claude');
  fs.mkdirSync(process.env.CCS_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.CCS_HOME, 'config.json'), JSON.stringify({ mainAgent: 'hermes' }));
  try {
    assert.equal(mainAgentOf({}), 'hermes');
    assert.equal(mainAgentOf({ mainAgent: 'claude' }), 'claude');
  } finally {
    fs.rmSync(path.join(process.env.CCS_HOME, 'config.json'));
  }
});

test('API (zenobot serve): setMainAgent, reviewStart, Apply / Discuss open chats, Dismiss', async () => {
  const dir = project();
  problemChat(dir, '20261201-100000-chat-aaaa');
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'test-token-review-123456';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const api = async (name, ...args) => (await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) })).json().then((j) => j.result ?? j);
  try {
    assert.equal((await api('setMainAgent', dir, 'gpt')).ok, false);
    const s = await api('setMainAgent', dir, 'hermes');
    assert.ok(s.ok, s.error);
    assert.equal(loadConfig(dir).config.mainAgent, 'hermes');
    assert.equal((await api('project', dir)).mainAgent.agent, 'hermes');
    assert.ok((await api('setMainAgent', dir, 'default')).ok);
    assert.equal(loadConfig(dir).config.mainAgent, undefined);
    assert.equal((await api('project', dir)).mainAgent.own, false);

    const r = await api('reviewStart', dir);
    assert.ok(r.ok, r.error);
    await until(() => rv.readReviewState(dir).reviews[0]?.state === 'done');
    const view = await api('project', dir);
    assert.equal(view.review.proposals.length, 3);
    assert.ok(view.runs.some((x) => x.id === r.runId && x.costUsd === 0.25), 'the review run is in the history with its cost');
    const [p1, p2, p3] = view.review.proposals;

    fs.rmSync(log, { force: true });
    const a = await api('reviewAct', dir, p2.id, 'apply');
    assert.ok(a.ok, a.error);
    assert.ok(a.chatId);
    const sent = await until(() => logLines().find((l) => !l.review && l.bin === 'claude'));
    assert.match(sent.input, /apply it now/);
    assert.match(sent.input, /Nightly dependency check/);
    assert.match(sent.input, /"enabled": false/);
    const again = await api('reviewAct', dir, p2.id, 'apply');
    assert.equal(again.chatId, a.chatId, 'Apply twice → the same session');

    const d = await api('reviewAct', dir, p1.id, 'discuss');
    assert.ok(d.ok, d.error);
    assert.notEqual(d.chatId, a.chatId);
    const disc = await until(() => logLines().find((l) => !l.review && /discuss it first/.test(l.input)));
    assert.match(disc.input, /do not change any file yet/);
    assert.match(disc.input, /CLAUDE\.md/);

    assert.ok((await api('reviewAct', dir, p3.id, 'dismiss')).ok);
    const v2 = (await api('project', dir)).review;
    assert.deepEqual(v2.proposals.map((p) => p.status).sort(), ['applied', 'discussed']);
    assert.equal(v2.dismissed.length, 1);
    assert.equal((await api('reviewAct', dir, 'nope', 'apply')).ok, false);
    assert.equal((await api('reviewAct', dir, p1.id, 'explode')).ok, false);
    assert.equal((await api('reviewStart', path.join(tmp, 'unknown'))).ok, false);
  } finally {
    await srv.close();
    hub.stop?.();
  }
});
