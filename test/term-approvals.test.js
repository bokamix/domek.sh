// Permission questions of a live claude in a terminal (039 e2): `--settings` with a PermissionRequest hook
// (src/approve-hook.js) → the question shows in Messages (pty:messages) and the Inbox → Approve / Deny / Always through
// the API go back to the hook; no answer → the hook says nothing (the terminal's own question decides); answered in
// the terminal (the tool's result in the transcript) or the hook killed → the card goes away.
// The fake claude reads the --settings file like Claude Code and runs the hook command with the documented stdin.
// Fake `claude` only (CCS_CLAUDE_BIN), temporary CCS_HOME, no discovery. PTY parts skipped without node-pty.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-termappr-')));
const claudeDir = path.join(tmp, 'claude-config');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const a = process.argv.slice(2);
if (a.includes('--json-schema')) {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'fake summary', steps: [], files: [], todo: [] } })));
} else {
  const sid = a[a.indexOf('--session-id') + 1];
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const tr = path.join(d, sid + '.jsonl');
  const line = (o) => JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), ...o }) + '\\n';
  fs.appendFileSync(tr, line({ type: 'user', message: { role: 'user', content: 'clean up' } }));
  const settings = a.includes('--settings') ? JSON.parse(fs.readFileSync(a[a.indexOf('--settings') + 1], 'utf8')) : null;
  process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
  let n = 0;
  const hook = (ev, stdin) => new Promise((ok) => {
    const h = settings.hooks[ev][0].hooks[0];
    const p = spawn('/bin/sh', ['-c', h.command], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (b) => (out += b));
    p.on('close', (code, sig) => ok({ code, sig, out, p }));
    p.stdin.end(JSON.stringify(stdin));
    hook.last = p;
  });
  const ask = async (tool, input) => {
    const id = 'toolu_' + (++n);
    fs.appendFileSync(tr, line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: tool, input }] } }));
    const run = hook('PermissionRequest', { session_id: sid, transcript_path: tr, cwd: process.cwd(), permission_mode: 'default', hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: input, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: tool, ruleContent: input.command }], behavior: 'allow', destination: 'localSettings' }] });
    const r = await run;
    process.stdout.write('HOOK ' + JSON.stringify({ code: r.code, out: r.out }) + ' END\\r\\n');
  };
  let buf = '';
  process.stdin.on('data', (b) => {
    buf += String(b);
    let i;
    while ((i = buf.search(/[\\r\\n]/)) >= 0) {
      const cmd = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!cmd) continue;
      if (cmd === 'q') process.exit(0);
      // 247: the test says when (its card is on the page) – a fixed delay came before a slowly started hook had asked
      if (cmd === 'tui-answer') fs.appendFileSync(tr, line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_' + n, content: 'ok' }] } }));
      if (cmd === 'kill-hook') hook.last.kill('SIGTERM');
      const m = cmd.match(/^(ask|question) (.*)$/);
      if (m && m[1] === 'question') ask('AskUserQuestion', { questions: [{ question: 'Which DB?', header: 'DB', options: [{ label: 'Postgres', description: 'relational' }, { label: 'SQLite', description: 'a file' }], multiSelect: false }] });
      else if (m) ask('Bash', { command: m[2], description: 'test' });
      if (cmd === 'done') hook('Stop', { session_id: sid, hook_event_name: 'Stop' }).then(() => process.stdout.write('STOPPED\\r\\n'));
    }
  });
}
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.HERMES_HOME ||= path.join(os.tmpdir(), 'ccs-test-no-hermes-' + process.pid);
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CCS_APPROVE_TIMEOUT_MS = '5000';
process.env.SHELL = '/bin/sh';
process.env.PS1 = '$ ';
delete process.env.CCS_NO_PTY;
delete process.env.CCS_TERMINAL_IDLE_MS;

const { loadPty } = await import('../src/sessions/terminal.js');
const approve = await import('../src/guards/approve.js');
const { saveConfig } = await import('../src/core/config.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');

const keep = setInterval(() => {}, 1000);
const servers = [];
after(async () => {
  clearInterval(keep);
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const TOKEN = 'termappr-token-1234567890abcdef';
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 30000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}

test('hook output: allow without updatedInput, deny with a message, always = what the button says, this session only', () => {
  assert.deepEqual(approve.hookOutput('allow', { tool: 'Bash', input: { command: 'ls' } }), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  const d = approve.hookOutput('deny', {}).hookSpecificOutput.decision;
  assert.equal(d.behavior, 'deny');
  assert.match(d.message, /denied/);
  // claude's own (broader) suggestions are not used: Bash → the exact command, another tool → the tool
  const sug = [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git push:*' }], behavior: 'allow', destination: 'localSettings' }];
  assert.deepEqual(approve.hookOutput('always', { tool: 'Bash', input: { command: 'git push origin main' }, suggestions: sug }).hookSpecificOutput.decision.updatedPermissions, [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'git push origin main' }], behavior: 'allow', destination: 'session' }]);
  assert.deepEqual(approve.sessionUpdates('Edit', { file_path: '/x' }), [{ type: 'addRules', rules: [{ toolName: 'Edit' }], behavior: 'allow', destination: 'session' }]);
});

test('transcript: answered in the terminal = a call like this one got its result after the question', () => {
  const f = path.join(tmp, 'tr.jsonl');
  const w = (o) => fs.appendFileSync(f, JSON.stringify(o) + '\n');
  w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls', description: 'x' } }] } });
  w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } });
  w({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { description: 'x', command: 'ls' } }] } });
  const before = approve.transcriptCalls(f, 'Bash', { command: 'ls', description: 'x' });
  assert.equal(before.uses.filter((u) => u.same).length, 2, 'key order does not matter');
  assert.equal(approve.answeredSince(before, before), false, 'an earlier identical call does not count');
  w({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: 'ok' }] } });
  assert.equal(approve.answeredSince(before, approve.transcriptCalls(f, 'Bash', { command: 'ls', description: 'x' })), true);
  assert.deepEqual(approve.transcriptCalls(path.join(tmp, 'none.jsonl'), 'Bash', {}).uses, []);
});

/** Runs the hook command of a settings file like Claude Code does: sh -c, stdin JSON → { code, out }. */
function runHookCmd(settingsFile, ev, stdin) {
  const cmd = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).hooks[ev][0].hooks[0].command;
  return new Promise((ok) => {
    const p = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (b) => (out += b));
    p.on('close', (code) => ok({ code, out }));
    p.stdin.end(JSON.stringify(stdin));
  });
}

test('the hook as a process: settings shape, allow / deny / always via the files, timeout = silence, unknown key = silence, the turn ending cancels', async () => {
  const key = approve.newTerminalKey();
  const file = approve.writeTerminalHooks(key, { dir: tmp, title: 'T' });
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.hooks.PermissionRequest[0].matcher, '*');
  assert.equal(s.hooks.PermissionRequest[0].hooks[0].type, 'command');
  assert.ok(s.hooks.PermissionRequest[0].hooks[0].timeout > 5, 'the hook’s own limit comes first');
  assert.match(s.hooks.Stop[0].hooks[0].command, /--done$/);
  assert.match(s.hooks.UserPromptSubmit[0].hooks[0].command, /--done$/);
  const ev = (command) => ({ session_id: 's', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command }, permission_suggestions: [] });
  const answer = async (command, decision) => {
    const p = runHookCmd(file, 'PermissionRequest', ev(command));
    const q = await until(() => approve.pendingRequests(key).find((r) => r.detail === command), 8000, 'request');
    assert.equal(approve.decide(key, q.id, decision).ok, true);
    return p;
  };
  for (const [decision, behavior] of [['allow', 'allow'], ['deny', 'deny'], ['always', 'allow']]) {
    const r = await answer(`echo ${decision}`, decision);
    assert.equal(r.code, 0);
    const out = JSON.parse(r.out);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PermissionRequest');
    assert.equal(out.hookSpecificOutput.decision.behavior, behavior);
    assert.equal('updatedInput' in out.hookSpecificOutput.decision, false);
    if (decision === 'always') assert.equal(out.hookSpecificOutput.decision.updatedPermissions[0].destination, 'session');
  }
  // claude asks again although "always" was given (its own rule did not cover the call): a new card, no silent allow
  const again = runHookCmd(file, 'PermissionRequest', ev('echo always'));
  const q2 = await until(() => approve.pendingRequests(key).find((r) => r.detail === 'echo always'), 8000, 'a new card');
  assert.equal(approve.decide(key, q2.id, 'deny').ok, true);
  assert.equal(JSON.parse((await again).out).hookSpecificOutput.decision.behavior, 'deny');
  // an AskUserQuestion the page cannot answer (no questions) and ExitPlanMode are left to the terminal
  const q = await runHookCmd(file, 'PermissionRequest', { ...ev('x'), tool_name: 'AskUserQuestion', tool_input: { questions: [] } });
  assert.deepEqual([q.code, q.out], [0, '']);
  const plan = await runHookCmd(file, 'PermissionRequest', { ...ev('x'), tool_name: 'ExitPlanMode', tool_input: { plan: 'p' } });
  assert.deepEqual([plan.code, plan.out], [0, '']);
  // timeout (CCS_APPROVE_TIMEOUT_MS = 5 s): silence, exit 0 – the question in the terminal stays
  const t0 = Date.now();
  const to = await runHookCmd(file, 'PermissionRequest', ev('sleep forever'));
  assert.deepEqual([to.code, to.out], [0, '']);
  assert.ok(Date.now() - t0 >= 4500);
  assert.deepEqual(approve.pendingRequests(key), []);
  // Stop / UserPromptSubmit (--done): what still waits is cancelled, the hook goes quiet
  const p = runHookCmd(file, 'PermissionRequest', ev('rm -rf build'));
  await until(() => approve.pendingRequests(key).length, 8000, 'request');
  const done = await runHookCmd(file, 'Stop', { hook_event_name: 'Stop' });
  assert.deepEqual([done.code, done.out], [0, '']);
  const r = await p;
  assert.deepEqual([r.code, r.out], [0, '']);
  assert.deepEqual(approve.pendingRequests(key), []);
  // the terminal has ended (its folder removed): the hook asks nobody, says nothing
  const kept = path.join(tmp, 'kept-settings.json');
  fs.copyFileSync(file, kept);
  approve.removeApprovals(key);
  const gone = await runHookCmd(kept, 'PermissionRequest', ev('y'));
  assert.deepEqual([gone.code, gone.out], [0, '']);
  assert.equal(fs.existsSync(approve.approvalDir(key)), false);
});

// Claude's AskUserQuestion answered from the page – the hook prints allow + updatedInput = its own tool_input
// with `answers` added (docs: hooks "Tools that require user interaction"; Claude Code 2.1.337 refuses an answer that
// changes or adds any other key)
const QUESTIONS = [
  { question: 'Which DB?', header: 'DB', options: [{ label: 'Postgres', description: 'relational' }, { label: 'SQLite', description: 'a file' }], multiSelect: false },
  { question: 'Which extras?', header: 'Extras', options: [{ label: 'Auth' }, { label: 'Cache, Redis' }, { label: 'Docs' }], multiSelect: true },
];
function assertAdmitted(out, input) {
  const d = JSON.parse(out).hookSpecificOutput;
  assert.equal(d.hookEventName, 'PermissionRequest');
  assert.equal(d.decision.behavior, 'allow');
  assert.equal('updatedPermissions' in d.decision, false);
  const { answers, ...rest } = d.decision.updatedInput;
  assert.deepEqual(rest, input, 'claude’s input echoed exactly');
  const texts = new Set(input.questions.map((q) => q.question));
  for (const [k, v] of Object.entries(answers)) {
    assert.ok(texts.has(k), `answer key ${k} is a question text`);
    assert.equal(typeof v, 'string');
  }
  return answers;
}

test('questions: cardQuestions / questionAnswers – labels, multi-select joined with ", ", Other text, missing = null', () => {
  const input = { questions: QUESTIONS, metadata: { source: 'x' } };
  const qs = approve.cardQuestions(input);
  assert.deepEqual(qs[0], { question: 'Which DB?', header: 'DB', choices: ['Postgres', 'SQLite'], descriptions: ['relational', 'a file'], multi: false });
  assert.equal(qs[1].multi, true);
  assert.deepEqual(approve.questionAnswers(input, [{ pick: 1 }, { picks: [2, 0, 9], other: true, text: ' GraphQL\n' }]), { 'Which DB?': 'SQLite', 'Which extras?': 'Auth, Docs, GraphQL' });
  assert.deepEqual(approve.questionAnswers(input, [{ pick: 'other', text: 'Mongo' }, { picks: [1] }]), { 'Which DB?': 'Mongo', 'Which extras?': 'Cache, Redis' });
  assert.equal(approve.questionAnswers(input, [{ pick: 0 }]), null, 'every question needs an answer');
  assert.equal(approve.questionAnswers(input, [{ pick: 'other', text: '  ' }, { picks: [0] }]), null);
  assert.equal(approve.questionAnswers(input, [{ pick: 5 }, { picks: [0] }]), null);
  assert.equal(approve.questionAnswers(input, [{ pick: 0 }, { picks: [], other: false }]), null);
  // the page cannot answer: no questions, answers already there, the same question twice
  assert.equal(approve.cardQuestions({ questions: [] }), null);
  assert.equal(approve.cardQuestions({ questions: QUESTIONS, answers: {} }), null);
  assert.equal(approve.cardQuestions({ questions: [QUESTIONS[0], QUESTIONS[0]] }), null);
  // kind "text" (Claude Code's extended questions): a free answer
  const free = { questions: [{ question: 'Name?', header: 'Name', kind: 'text' }] };
  assert.equal(approve.cardQuestions(free)[0].choices, null);
  assert.deepEqual(approve.questionAnswers(free, [{ text: 'zeno' }]), { 'Name?': 'zeno' });
  assert.deepEqual(approve.hookOutput('answer', { tool: 'AskUserQuestion', input, answers: { 'Which DB?': 'SQLite' } }).hookSpecificOutput.decision, { behavior: 'allow', updatedInput: { ...input, answers: { 'Which DB?': 'SQLite' } } });
});

test('the hook as a process: AskUserQuestion → a question card → answers from the page → allow + updatedInput.answers; wrong kinds refused', async () => {
  const key = approve.newTerminalKey();
  const file = approve.writeTerminalHooks(key, { dir: tmp, title: 'T' });
  // the documented stdin of PermissionRequest (no tool_use_id), tool_input as claude asked it
  const input = { questions: QUESTIONS };
  const ev = { session_id: 's', transcript_path: path.join(tmp, 'none.jsonl'), cwd: tmp, permission_mode: 'default', hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: input };
  const p = runHookCmd(file, 'PermissionRequest', ev);
  const q = await until(() => approve.pendingRequests(key)[0], 8000, 'question request');
  assert.equal(q.kind, 'question');
  assert.equal(q.tool, 'AskUserQuestion');
  assert.deepEqual(q.questions.map((x) => x.question), ['Which DB?', 'Which extras?']);
  // a permission button on a question, an incomplete answer: refused, the hook still waits
  assert.equal(approve.decide(key, q.id, 'allow').ok, false);
  assert.equal(approve.decide(key, q.id, 'always').ok, false);
  assert.match(approve.decide(key, q.id, { answers: [{ pick: 0 }] }).error, /every question/);
  assert.equal(approve.pendingRequests(key).length, 1);
  assert.equal(approve.decide(key, q.id, { answers: [{ pick: 0 }, { picks: [1], other: true, text: 'Search' }] }).ok, true);
  const r = await p;
  assert.equal(r.code, 0);
  const answers = assertAdmitted(r.out, input);
  assert.deepEqual(answers, { 'Which DB?': 'Postgres', 'Which extras?': 'Cache, Redis, Search' });
  assert.equal(approve.decide(key, q.id, { answers: [{ pick: 1 }, { picks: [0] }] }).ok, false, 'answered once');
  // a permission card cannot take answers
  const bash = runHookCmd(file, 'PermissionRequest', { ...ev, tool_name: 'Bash', tool_input: { command: 'ls' } });
  const b = await until(() => approve.pendingRequests(key).find((x) => x.tool === 'Bash'), 8000, 'bash card');
  assert.equal(b.kind, undefined);
  assert.equal(approve.decide(key, b.id, { answers: [{ pick: 0 }] }).ok, false);
  assert.equal(approve.decide(key, b.id, 'deny').ok, true);
  assert.equal(JSON.parse((await bash).out).hookSpecificOutput.decision.behavior, 'deny');
  // the turn ends (Stop) while the question waits → cancelled, silence (the terminal's own menu decides)
  const p2 = runHookCmd(file, 'PermissionRequest', ev);
  await until(() => approve.pendingRequests(key)[0], 8000, 'second question');
  await runHookCmd(file, 'Stop', { hook_event_name: 'Stop' });
  assert.deepEqual([(await p2).out, approve.pendingRequests(key).length], ['', 0]);
  approve.removeApprovals(key);
});

async function setup() {
  delete process.env.CCS_APPROVE_TIMEOUT_MS; // 247: 5 s is for the timeout test above – here an answer always comes, however late
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  servers.push(srv);
  return { dir, srv };
}
async function page(srv) {
  const ws = await new Promise((ok, no) => {
    const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    w.on('open', () => ok(w));
    w.on('error', no);
  });
  const msgs = [];
  const out = new Map();
  ws.on('message', (m) => {
    const j = JSON.parse(String(m));
    msgs.push(j);
    if (j.t === 'pty:data') out.set(j.args[0], (out.get(j.args[0]) || '') + j.args[1]);
  });
  let req = 0;
  const call = async (t, args, extra = {}) => {
    const r = ++req;
    ws.send(JSON.stringify({ t, req: r, args, ...extra }));
    return until(() => msgs.find((m) => m.t === 'reply' && m.req === r)?.result, 8000, `reply to ${t}`);
  };
  return { ws, msgs, call, send: (m) => ws.send(JSON.stringify(m)), text: (id) => out.get(id) || '', exited: (id) => msgs.find((m) => m.t === 'pty:exit' && m.args[0] === id) };
}
async function api(srv, name, ...args) {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
  return (await r.json()).result;
}
const hookResults = (text) => [...text.matchAll(/HOOK (\{.*?\}) END/g)].map((m) => JSON.parse(m[1]));

test('live terminal in zenobot serve: the question shows in Messages and the Inbox, Approve / Deny go back to claude, terminal answer / killed hook hide the card', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 120, rows: 30 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
  const argv = JSON.parse(p.text(r.id).match(/ARGV (\[.*?\])\r/)[1]);
  const si = argv.indexOf('--settings');
  assert.ok(si > 0, 'the hook comes with --settings');
  assert.ok(argv[si + 1].startsWith(path.join(process.env.CCS_HOME, 'approvals', 't-')), 'in Zeno Bot’s folder, never ~/.claude');
  const msgs = () => p.call('pty:messages', [], { id: r.id, since: 0 });
  const decideVia = async (cmd, decision, n) => {
    p.send({ t: 'pty:write', id: r.id, d: `ask ${cmd}\r` });
    const m = await until(async () => {
      const x = await msgs();
      return x?.approvals?.length && x;
    }, 8000, 'approval in Messages');
    assert.equal(m.approvals[0].tool, 'Bash');
    assert.equal(m.approvals[0].detail, cmd);
    const box = await api(srv, 'inbox');
    const it = box.items.find((i) => i.type === 'approval' && i.termKey === m.approvalKey);
    assert.ok(it, 'the Inbox lists it');
    assert.equal(it.source.kind, 'terminal');
    assert.equal(it.source.pty, r.id);
    assert.equal(it.source.runId, r.runId);
    assert.ok(box.count >= 1);
    const act = await api(srv, 'active');
    assert.equal(act.active.find((a) => a.pty === r.id)?.state, 'waiting');
    const d = await api(srv, 'termDecide', m.approvalKey, m.approvals[0].id, decision);
    assert.equal(d.ok, true, d.error);
    await until(() => hookResults(p.text(r.id)).length >= n, 8000, 'hook answered');
    return { res: hookResults(p.text(r.id))[n - 1], key: m.approvalKey, id: m.approvals[0].id };
  };
  const a1 = await decideVia('git push', 'allow', 1);
  assert.equal(JSON.parse(a1.res.out).hookSpecificOutput.decision.behavior, 'allow');
  const a2 = await decideVia('rm -rf /tmp/x', 'deny', 2);
  assert.equal(JSON.parse(a2.res.out).hookSpecificOutput.decision.behavior, 'deny');
  // answered twice / unknown key → refused
  assert.equal((await api(srv, 'termDecide', a2.key, a2.id, 'allow')).ok, false);
  assert.equal((await api(srv, 'termDecide', 't-000000000000', a2.id, 'allow')).ok, false);
  assert.deepEqual((await msgs()).approvals, []);

  // answered in the terminal: the tool's result lands in the transcript → the card goes, the hook says nothing
  p.send({ t: 'pty:write', id: r.id, d: 'ask npm test\r' });
  const tui = await until(async () => (await msgs())?.approvals?.[0], 8000, 'card');
  p.send({ t: 'pty:write', id: r.id, d: 'tui-answer\r' });
  await until(() => hookResults(p.text(r.id)).length >= 3, 10000, 'hook quiet after the terminal answer');
  assert.deepEqual(hookResults(p.text(r.id))[2], { code: 0, out: '' });
  assert.equal(approve.readRequest(a1.key, tui.id).outcome, 'terminal', 'quiet because of that answer, not the timeout');
  assert.deepEqual((await msgs()).approvals, []);

  // the hook killed (claude stopped waiting for it) → the card goes
  p.send({ t: 'pty:write', id: r.id, d: 'ask make\r' });
  await until(async () => (await msgs())?.approvals?.length, 8000, 'card');
  p.send({ t: 'pty:write', id: r.id, d: 'kill-hook\r' });
  await until(() => hookResults(p.text(r.id)).length >= 4, 10000, 'hook killed');
  assert.deepEqual((await msgs()).approvals, []);
  assert.equal((await api(srv, 'inbox')).items.filter((i) => i.type === 'approval').length, 0);

  // the terminal ends: its folder of questions is removed
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), 10000, 'exit');
  await until(() => !fs.existsSync(path.join(process.env.CCS_HOME, 'approvals', a1.key)), 5000, 'cleanup');
  p.ws.close();
});

test('045 e2: Claude’s AskUserQuestion in a live terminal – a question in Messages and the Inbox (not an approval), reply blocked, the answer goes back through the hook', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 120, rows: 30 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
  const msgs = () => p.call('pty:messages', [], { id: r.id, since: 0 });
  p.send({ t: 'pty:write', id: r.id, d: 'question x\r' });
  const m = await until(async () => {
    const x = await msgs();
    return x?.approvals?.length && x;
  }, 8000, 'question in Messages');
  assert.equal(m.approvals[0].kind, 'question');
  assert.deepEqual(m.approvals[0].questions[0].choices, ['Postgres', 'SQLite']);
  const box = await api(srv, 'inbox');
  assert.equal(box.items.filter((i) => i.type === 'approval').length, 0, 'not an approval');
  const it = box.items.find((i) => i.type === 'question' && i.termKey === m.approvalKey);
  assert.ok(it, 'the Inbox lists the question');
  assert.equal(it.source.agent, 'claude');
  assert.equal(it.source.pty, r.id);
  assert.equal(it.requestId, m.approvals[0].id);
  assert.equal(it.question.questions[0].question, 'Which DB?');
  assert.equal(it.source.title, 'clean up', 'titled by its first prompt, like Active (035 e3)');
  assert.ok(box.count >= 1);
  const act = await api(srv, 'active');
  const row = act.active.find((a) => a.pty === r.id);
  assert.equal(row.state, 'waiting');
  assert.equal(row.approvals, undefined, 'a question is not counted as an approval');
  // a reply from the Inbox would type into its menu – refused with its own message
  const rep = await p.call('pty:reply', [r.id, 'hello']);
  assert.equal(rep.ok, false);
  assert.match(rep.error, /asks a question/);
  // a permission button is refused; the answers go to the hook → updatedInput.answers
  assert.equal((await api(srv, 'termDecide', it.termKey, it.requestId, 'allow')).ok, false);
  const d = await api(srv, 'termDecide', it.termKey, it.requestId, { answers: [{ pick: 1 }] });
  assert.equal(d.ok, true, d.error);
  await until(() => hookResults(p.text(r.id)).length >= 1, 8000, 'hook answered');
  const out = JSON.parse(hookResults(p.text(r.id))[0].out).hookSpecificOutput.decision;
  assert.equal(out.behavior, 'allow');
  assert.deepEqual(out.updatedInput.answers, { 'Which DB?': 'SQLite' });
  assert.equal(out.updatedInput.questions[0].question, 'Which DB?');
  assert.deepEqual((await msgs()).approvals, []);
  assert.equal((await api(srv, 'inbox')).items.filter((i) => i.type === 'question').length, 0);
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), 10000, 'exit');
  p.ws.close();
});

test('061: text sent from the Messages field while Claude asks = its "Other" answer – updatedInput.answers carries the text', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 120, rows: 30 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
  p.send({ t: 'pty:write', id: r.id, d: 'question x\r' });
  const m = await until(async () => {
    const x = await p.call('pty:messages', [], { id: r.id, since: 0 });
    return x?.approvals?.length && x;
  }, 8000, 'question in Messages');
  // what the page does on Send (app.js termAnswerFromField → term-kit answerFromText → termDecide)
  const vm = await import('node:vm');
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/term-kit.js', import.meta.url), 'utf8'), ctx);
  const a = ctx.window.ccsTermKit.answerFromText(m.approvals[0].questions, [], 'MariaDB,\nplease');
  assert.equal(a.done, true);
  const d = await api(srv, 'termDecide', m.approvalKey, m.approvals[0].id, { answers: JSON.parse(JSON.stringify(a.answers)) });
  assert.equal(d.ok, true, d.error);
  await until(() => hookResults(p.text(r.id)).length >= 1, 8000, 'hook answered');
  const out = JSON.parse(hookResults(p.text(r.id))[0].out).hookSpecificOutput.decision;
  assert.equal(out.behavior, 'allow');
  assert.deepEqual(out.updatedInput.answers, { 'Which DB?': 'MariaDB, please' });
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), 10000, 'exit');
  p.ws.close();
});

test('terminalApprovals: false → no --settings (questions only in the terminal)',{ skip }, async () => {
  const { dir, srv } = await setup();
  const cfg = path.join(process.env.CCS_HOME, 'config.json');
  const before = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : null;
  fs.writeFileSync(cfg, JSON.stringify({ ...(before ? JSON.parse(before) : {}), terminalApprovals: false }));
  const p = await page(srv);
  try {
    const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 120, rows: 30 }]);
    assert.equal(r.ok, true, r.error);
    await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
    assert.equal(JSON.parse(p.text(r.id).match(/ARGV (\[.*?\])\r/)[1]).includes('--settings'), false);
    p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
    await until(() => p.exited(r.id), 10000, 'exit');
  } finally {
    if (before == null) fs.rmSync(cfg, { force: true });
    else fs.writeFileSync(cfg, before);
  }
  p.ws.close();
});
