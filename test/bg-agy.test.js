// the Google Antigravity adapter of the background-work module (src/bg/antigravity.js) on synthetic
// transcripts in the shapes agy 1.5.24 writes (checked on real ones, never read here): a run_command that went to the
// background (task-N, D13) with its end in a SYSTEM_MESSAGE (finished / canceled, exit code after a truncated preview),
// manage_task, invoke_subagent (D14) with the sub-agent's own transcript and its report, a server restart (a weak end).
// A fake Antigravity home (DOMEK_AGY_HOME); no agy, no claude.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-bg-agy-')));
const agyHome = path.join(tmp, 'agy');
process.env.ZENOBLUE_AGY_HOME = agyHome;
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const live = await import('../src/agents/antigravity-live.js');
const { chatEntries } = await import('../src/sessions/chat.js');
const { bgTasks } = await import('../src/bg/index.js');
const bgAgy = await import('../src/bg/antigravity.js');
const { ADAPTERS } = await import('../src/agents/index.js');
const ext = await import('../src/sessions/external.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const T0 = Date.now() - 3 * 3600e3;
const iso = (s) => new Date(T0 + s * 1000).toISOString();
const sys = (sender, content, prio = 'MESSAGE_PRIORITY_HIGH') =>
  `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T12:55:03Z sender=${sender} priority=${prio} content=${content}\n</SYSTEM_MESSAGE>`;
const brain = (id, ...p) => path.join(agyHome, 'brain', id, '.system_generated', ...p);
const args = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, JSON.stringify(v)]));

function write(id, steps, { ageMin = 60 } = {}) {
  const tr = brain(id, 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(tr), { recursive: true });
  fs.writeFileSync(tr, steps.map((s, i) => JSON.stringify({ step_index: i, status: 'DONE', created_at: iso(i), ...s })).join('\n') + '\n');
  const t = (Date.now() - ageMin * 60e3) / 1000;
  fs.utimesSync(tr, t, t);
  return tr;
}
function inFolder(dir, id, ageMin = 60) {
  const metaFile = path.join(agyHome, 'cache', 'conversation_metadata.json');
  fs.mkdirSync(path.dirname(metaFile), { recursive: true });
  let meta = { conversations: {} };
  try {
    meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  } catch {}
  const at = new Date(Date.now() - ageMin * 60e3).toISOString();
  meta.conversations[id] = { summary: { ID: id, Title: 'fix the tests', NumSteps: 9, UpdatedAt: at, WorkspaceURIs: [`file://${encodeURI(dir)}`] }, is_internal: false, last_modified_time: at };
  fs.writeFileSync(metaFile, JSON.stringify(meta));
}
const taskLog = (id, n, text, ageMin = 0) => {
  const f = brain(id, 'tasks', `task-${n}.log`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  const t = (Date.now() - ageMin * 60e3) / 1000;
  fs.utimesSync(f, t, t);
  return f;
};

/**
 * A parent conversation: task-2 (ends: finished, exit 0 after a truncated preview), task-4 (killed → canceled),
 * task-9 (finished, exit 1), a sub-agent (created next to a read_file, reports back), a restart notice, then task-14
 * (no end yet; "still running after 60s").
 */
function parent(sub) {
  const id = randomUUID();
  const run = (cmd) => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-x', tool_calls: [{ name: 'run_command', args: args({ CommandLine: cmd, WaitMsBeforeAsync: '5000', toolSummary: `run ${cmd}` }) }] });
  const bgRunning = (n, cmd) => ({ source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: `Created At: x\nTool is running as a background task with task id: ${id}/task-${n}\nTask Description: ${cmd}\nTask logs are available at: file:///elsewhere/task-${n}.log\nLog output:\nok 1\n` });
  const steps = [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nfix the tests\n</USER_REQUEST>' }, // 0
    run('npm test'), // 1
    bgRunning(2, 'npm test'), // 2
    run('npm run build'), // 3
    bgRunning(4, 'npm run build'), // 4
    { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_task', args: args({ Action: 'status', TaskId: `${id}/task-2` }) }] }, // 5
    { source: 'MODEL', type: 'GENERIC', content: `Task: ${id}/task-2\nStatus: RUNNING\nLog: file:///x\nLog output:\n…` }, // 6
    { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_task', args: args({ Action: 'kill', TaskId: `${id}/task-4` }) }, { name: 'run_command', args: args({ CommandLine: 'npm run lint', WaitMsBeforeAsync: '5000' }) }] }, // 7
    { source: 'MODEL', type: 'GENERIC', content: `Task "${id}/task-4" cancelled.` }, // 8
    bgRunning(9, 'npm run lint'), // 9
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: sys(`${id}/task-4`, `Task id "${id}/task-4" was canceled with result:\nTool execution was canceled`, 'MESSAGE_PRIORITY_LOW') }, // 10
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: sys(`${id}/task-2`, `Task id "${id}/task-2" finished with result:\nThe tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\nDuration: 52s\nCommand exited with code 0.\n\nCommand output:\nok`) }, // 11
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: sys(`${id}/task-9`, `Task id "${id}/task-9" finished with result:\nDuration: 3s\nCommand exited with code 1.\n\nCommand output:\nlint failed`) }, // 12
    { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: args({ Path: '/x/a.js' }) }, { name: 'invoke_subagent', args: args({ Prompt: 'Audit the UX\nRead: a.js', Role: 'UX Auditor', TypeName: 'research' }) }] }, // 13
    { source: 'MODEL', type: 'GENERIC', content: 'Showing lines 1-3 of 3\n1: a' }, // 14
    { source: 'MODEL', type: 'GENERIC', content: `Created At: x\nCreated the following subagent:\n{\n  "conversationId":  "${sub}",\n  "logAbsoluteUri":  "file:///elsewhere/transcript.jsonl"\n}\nThe subagent will send you a message when it has completed its task.` }, // 15
    { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'manage_subagents', args: args({ Action: 'list' }) }] }, // 16
    { source: 'MODEL', type: 'GENERIC', content: `You have 1 active subagent(s):\n[{"role":"UX Auditor","type":"research","conversationId":"${sub}","state":"running","stateDetail":"thinking"}]` }, // 17
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: sys(sub, '# UX report\n1. the button') }, // 18
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: sys('system', '[Notice] All your subagents and background tasks have been stopped due to server restart. If you want…', 'MESSAGE_PRIORITY_LOW') }, // 19
    run('npm run e2e'), // 20
    bgRunning(21, 'npm run e2e'), // 21
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: sys(`${id}/task-21`, 'Background command is still running after 60s: npm run e2e') }, // 22
    { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Waiting for the e2e run.' }, // 23
  ];
  return { id, steps };
}
function subagent(sub, parentId) {
  write(sub, [
    { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: sys(parentId, 'Audit the UX\nRead: a.js') },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: args({ Path: '/x/a.js' }) }] },
    { source: 'MODEL', type: 'GENERIC', content: '1: a' },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'send_message', args: args({ Message: '# UX report\n1. the button' }) }] },
    { source: 'MODEL', type: 'GENERIC', content: `Message sent to "${parentId}".` },
    { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Report sent to the caller.' },
  ]);
}
const byTask = (tasks) => Object.fromEntries(tasks.map((t) => [t.taskId.replace(/^.*\//, ''), t]));

test('agy: task-N commands and invoke_subagent are cards with the end from SYSTEM_MESSAGE (D13, D14)', () => {
  const sub = randomUUID();
  const { id, steps } = parent(sub);
  const t = live.fromAntigravitySteps(steps);
  const entries = chatEntries(t.events);
  // the cards: four commands (no longer "done" at the next planner step) and one sub-agent; other tools stay tool lines
  const shells = entries.filter((e) => e.shell);
  assert.deepEqual(shells.map((e) => e.shell.taskId), ['task-2', 'task-4', 'task-9', 'task-21']);
  assert.equal(shells[0].shell.command, 'npm test');
  const agents = entries.filter((e) => e.agent);
  assert.equal(agents.length, 1);
  assert.deepEqual([agents[0].agent.type, agents[0].agent.description, agents[0].agent.agentId, agents[0].agent.background], ['research', 'UX Auditor', sub, true]);
  assert.ok(entries.some((e) => e.type === 'tool' && e.name === 'read_file' && !e.agent && !e.shell), 'the read_file next to it is a tool line');
  assert.ok(entries.some((e) => e.type === 'tool' && e.name === 'manage_task' && !e.shell));

  taskLog(id, 21, 'e2e: 3 of 9\n', 0); // its log moves now
  const tasks = byTask(bgTasks('antigravity', entries, { signals: t.bgSignals, sessionId: id, live: false }));
  assert.equal(tasks['task-2'].state, 'done');
  assert.equal(tasks['task-2'].exitCode, 0, 'the code after a truncated preview');
  assert.equal(tasks['task-4'].state, 'stopped', 'killed → canceled');
  assert.equal(tasks['task-9'].state, 'error');
  assert.equal(tasks['task-9'].exitCode, 1);
  assert.equal(tasks[sub].state, 'done', 'its report ends it – the restart after it does not flip it');
  assert.equal(tasks[sub].kind, 'subagent');
  assert.equal(tasks['task-21'].state, 'running', 'no end, its log moved just now');
  assert.equal(tasks['task-2'].anchor, shells[0].shell.id, 'the card binds by the tool call id');
  assert.equal(tasks[sub].anchor, agents[0].agent.id);
  assert.equal(tasks['task-2'].key, `antigravity:${id}:${id}/task-2`);

  // a quiet log: a dead session → stopped, a live one → unknown (D6); a missing log in a dead session → stopped
  taskLog(id, 21, 'e2e: 3 of 9\n', 45);
  const quiet = (l) => byTask(bgTasks('antigravity', entries, { signals: t.bgSignals, sessionId: id, live: l }))['task-21'].state;
  assert.equal(quiet(false), 'stopped');
  assert.equal(quiet(true), 'unknown');

  // a restart stops what had no end before it (weak: never over an end that came first)
  const cut = t.bgSignals.filter((s) => !(s.type === 'msg' && (s.sender === sub || s.sender === `${id}/task-2`)));
  const r = byTask(bgTasks('antigravity', entries, { signals: cut, sessionId: id, live: true }));
  assert.equal(r[sub].state, 'stopped');
  assert.equal(r[sub].why.includes('weak'), true);
  assert.equal(r['task-2'].state, 'stopped');
  assert.equal(r['task-4'].state, 'stopped');
  assert.equal(r['task-9'].state, 'error');
});

test('agy: a log path only from the id of this conversation (075)', () => {
  const id = randomUUID();
  assert.equal(bgAgy.agyTaskLog(`${id}/task-3`, id, agyHome), path.join(agyHome, 'brain', id, '.system_generated', 'tasks', 'task-3.log'));
  assert.equal(bgAgy.agyTaskLog(`${randomUUID()}/task-3`, id, agyHome), null, 'a task of another conversation');
  for (const bad of ['../x/task-1', `${id}/task-1/../../x`, `${id}/task-x`, '']) assert.equal(bgAgy.agyTaskLog(bad, id, agyHome), null, bad);
  assert.equal(bgAgy.agyTaskStarted('Tool is running as a background task with task id: ../../etc/task-1'), null);
  assert.equal(bgAgy.agySubagentCreated('Created the following subagent:\n{ "conversationId": "../x" }'), null);
  // a file / a command output that only quotes such texts is no signal (only the head of a result counts)
  const other = randomUUID();
  const quoted = live.fromAntigravitySteps([
    { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: args({ Path: '/x/notes.md' }) }, { name: 'run_command', args: args({ CommandLine: 'cat notes.md' }) }] },
    { step_index: 1, source: 'MODEL', type: 'GENERIC', content: `Created At: x\nShowing lines 1-3 of 3\n1: Created the following subagent:\n2: { "conversationId": "${other}" }\n3: You have 1 active subagent(s):\n[{"conversationId":"${other}","state":"idle"}]` },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', content: `Command exited with code 0.\n\nCommand output:\nCreated the following subagent:\n{ "conversationId": "${other}" }\nTask: ${id}/task-1\nStatus: RUNNING` },
  ]);
  assert.deepEqual(quoted.bgSignals, []);
  assert.equal(chatEntries(quoted.events).some((e) => e.agent || e.shell), false);
  // agy's own error text of a kill that came too late still counts
  const late = live.fromAntigravitySteps([{ step_index: 0, source: 'MODEL', type: 'GENERIC', status: 'ERROR', content: `Encountered error in step execution: cannot kill task "${id}/task-3": task is not running (status: DONE)` }]);
  assert.deepEqual(late.bgSignals.map((s) => [s.type, s.status]), [['status', 'DONE']]);
});

test('agy: an external conversation – bg in the view, the preview of a command and of a sub-agent', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  const sub = randomUUID();
  const { id, steps } = parent(sub);
  write(id, steps, { ageMin: 60 });
  subagent(sub, id);
  inFolder(dir, id, 60);
  taskLog(id, 2, '\u001b[32mok\u001b[0m 1\nok 2\n', 60);

  const v = ext.externalSession(dir, 'antigravity', id);
  assert.equal(v.ok, true);
  const st = Object.fromEntries(v.bg.map((b) => [b.taskId.replace(/^.*\//, ''), b]));
  assert.deepEqual([st['task-2'].state, st['task-4'].state, st['task-9'].state, st[sub].state, st['task-21'].state], ['done', 'stopped', 'error', 'done', 'stopped']);
  assert.equal(st['task-2'].view, `shell:${st['task-2'].anchor}`);
  assert.equal(st[sub].view, sub);
  assert.equal(st['task-2'].harness, 'antigravity');
  assert.ok(!JSON.stringify(v.bg).includes(agyHome), 'no paths to the page');

  // a command: the last lines of its log (built from the id – not the "Task logs are available at" text)
  const sh = ext.externalSubagent(dir, id, st['task-2'].view);
  assert.equal(sh.ok, true);
  assert.equal(sh.kind, 'shell');
  assert.equal(sh.state, 'done');
  assert.equal(sh.exitCode, 0);
  assert.equal(sh.command, 'npm test');
  assert.match(sh.output.text, /ok 1\nok 2/);
  const none = ext.externalSubagent(dir, id, st['task-4'].view);
  assert.equal(none.output, null);
  assert.match(none.outputNote, /gone/);

  // a sub-agent: its own transcript – its task as the prompt, its report as its answer
  const th = ext.externalSubagent(dir, id, sub);
  assert.equal(th.ok, true);
  assert.deepEqual([th.type, th.description, th.state], ['research', 'UX Auditor', 'done']);
  assert.equal(th.entries[0].role, 'user');
  assert.match(th.entries[0].text, /^Audit the UX/);
  assert.ok(th.entries.some((e) => e.role === 'assistant' && /UX report/.test(e.text)), 'its report');
  assert.ok(Array.isArray(th.bg));

  // refused: an id that is not a task of this conversation, a bad ref, another folder
  assert.equal(ext.externalSubagent(dir, id, randomUUID()).ok, false);
  assert.equal(ext.externalSubagent(dir, id, 'shell:nope').ok, false);
  assert.equal(ext.externalSubagent(dir, id, '../x').ok, false);
  const other = fs.mkdtempSync(path.join(tmp, 'q-'));
  assert.equal(ext.externalSubagent(other, id, sub).ok, false);
});

test('agy: a live terminal – the same tasks with live: true, its preview through live.subagentThread', () => {
  const sub = randomUUID();
  const { id, steps } = parent(sub);
  write(id, steps, { ageMin: 1 });
  subagent(sub, id);
  taskLog(id, 21, 'e2e: 5 of 9\n', 0);
  const info = { sessionId: id, agyResumeId: id };
  const m = live.antigravitySessionMessages(info, 0);
  assert.equal(m.ok, true);
  const st = Object.fromEntries(m.bg.map((b) => [b.taskId.replace(/^.*\//, ''), b.state]));
  assert.deepEqual(st, { 'task-2': 'done', 'task-4': 'stopped', 'task-9': 'error', [sub]: 'done', 'task-21': 'running' });
  const card = m.bg.find((b) => b.taskId.endsWith('task-21'));
  const v = ADAPTERS.antigravity.live.subagentThread(info, card.view);
  assert.equal(v.ok, true);
  assert.equal(v.working, true);
  assert.match(v.output.text, /5 of 9/);
  assert.equal(ADAPTERS.antigravity.live.subagentThread(info, sub).entries[0].role, 'user');
  assert.equal(ADAPTERS.antigravity.live.subagentThread(null, sub).ok, false);
});
