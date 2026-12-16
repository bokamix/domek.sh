// the Claude Code adapter of the background-work module (src/bg/claude.js) on synthetic transcripts in the
// shapes Claude Code 2.1.33x writes (checked on real ones, never read here): resume by SendMessage (D3), a block with
// several <task-id> (D5), two notices in one line (D4), an output file named only in the result's text (D7), a nested
// command whose notice lands in both files. No real claude is started.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-bg135-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude'); // never started here
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const { fromClaudeTranscript } = await import('../src/sessions/session.js');
const chat = await import('../src/sessions/chat.js');
const sub = await import('../src/agents/subagents.js');
const sh = await import('../src/sessions/shells.js');
const { bgTasks } = await import('../src/bg/index.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const A1 = 'a540b59bccef19ab3';
const A2 = 'a63b5e2b05732cd21';
const T0 = Date.now() - 3600e3;
const at = (s) => new Date(T0 + s * 1000).toISOString();
const jl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const notice = ({ ids, tool = null, status = 'completed', summary = 'Agent "x" finished', out = null }) =>
  `<task-notification>\n${ids.map((i) => `<task-id>${i}</task-id>\n`).join('')}${tool ? `<tool-use-id>${tool}</tool-use-id>\n` : ''}${out ? `<output-file>${out}</output-file>\n` : ''}<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;

function session() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  const id = randomUUID();
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'));
  const sb = path.join(folder, id, 'subagents');
  fs.mkdirSync(sb, { recursive: true });
  const transcript = path.join(folder, `${id}.jsonl`);
  const base = { cwd: dir, sessionId: id, version: '2.1.332', isSidechain: false, userType: 'external' };
  const add = (lines, file = transcript) => fs.appendFileSync(file, jl(lines));
  const setTime = (f, s) => fs.utimesSync(f, new Date(T0 + s * 1000), new Date(T0 + s * 1000));
  add([{ ...base, type: 'user', timestamp: at(0), message: { role: 'user', content: 'go' } }]);
  const s = {
    id,
    dir,
    transcript,
    sb,
    base,
    add,
    setTime,
    /** tool_use calls of the main session */
    calls: (s0, content) => add([{ ...base, type: 'assistant', timestamp: at(s0), message: { role: 'assistant', model: 'claude-opus-5-5', content } }]),
    result: (s0, tool, toolUseResult, text = 'ok') => add([{ ...base, type: 'user', timestamp: at(s0), toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: [{ type: 'text', text }] }] } }]),
    /** a notice as Claude Code writes it: queue enqueue + a "user" line (an idle session) */
    notify: (s0, n, file = transcript) => add([{ type: 'queue-operation', operation: 'enqueue', timestamp: at(s0), sessionId: id, content: n }, { ...base, type: 'user', timestamp: at(s0), origin: { kind: 'task-notification' }, message: { role: 'user', content: n } }], file),
    agent: (agentId, s0, meta = {}) => {
      const f = path.join(sb, `agent-${agentId}.jsonl`);
      add([{ cwd: dir, sessionId: id, isSidechain: true, agentId, type: 'user', timestamp: at(s0), message: { role: 'user', content: 'task' } }], f);
      s.meta(agentId, s0, meta);
      setTime(f, s0);
      return f;
    },
    meta: (agentId, s0, m) => {
      const f = path.join(sb, `agent-${agentId}.meta.json`);
      fs.writeFileSync(f, JSON.stringify({ agentType: 'general-purpose', description: 'x', requestShape: 'background', ...m }));
      setTime(f, s0);
    },
    parse: () => fromClaudeTranscript(fs.readFileSync(transcript, 'utf8')),
    cards: (live = true) => {
      const t = s.parse();
      return Object.fromEntries(sub.subagentStates(chat.chatEntries(t.events), { transcriptPath: transcript, signals: t.bgSignals, live }).map((c) => [c.id, c]));
    },
  };
  return s;
}
const agentCall = (id, description = 'x') => ({ type: 'tool_use', id, name: 'Agent', input: { description, subagent_type: 'general-purpose', prompt: 'p', run_in_background: true } });
const launched = (agentId) => ({ isAsync: true, status: 'async_launched', agentId, description: 'x' });

test('D3: SendMessage resumes a finished sub-agent – running until its next notice (with the SendMessage tool-use-id)', () => {
  const s = session();
  s.calls(1, [agentCall('toolu_A')]);
  s.result(2, 'toolu_A', launched(A1), 'Async agent launched successfully.');
  const f = s.agent(A1, 3, { toolUseId: 'toolu_A' });
  s.notify(100, notice({ ids: [A1], tool: 'toolu_A' }));
  s.meta(A1, 100, { toolUseId: 'toolu_A', finished: true });
  assert.equal(s.cards().toolu_A.state, 'done');
  // a message that only gets queued (it was still running) resumes nothing
  s.calls(150, [{ type: 'tool_use', id: 'toolu_Q', name: 'SendMessage', input: { to: A1, message: 'm' } }]);
  s.result(151, 'toolu_Q', { success: true, message: `Message queued for delivery to ${A1} at its next tool round.` });
  assert.equal(s.cards().toolu_A.state, 'done');
  s.calls(200, [{ type: 'tool_use', id: 'toolu_SM', name: 'SendMessage', input: { to: A1, message: 'rebase' } }]);
  s.result(201, 'toolu_SM', { success: true, message: 'Resuming agent a540b59', resumedAgentId: A1, revivedAgentId: A1 });
  // Claude Code rewrites the meta at the resume without "finished" …
  s.meta(A1, 201, { toolUseId: 'toolu_A' });
  fs.utimesSync(f, new Date(), new Date()); // it works again: its file moves
  let c = s.cards(true).toolu_A;
  assert.equal(c.state, 'running');
  assert.equal(c.endedAt, null);
  assert.equal(s.cards(false).toolu_A.state, 'running', 'also from history: its file moves');
  // … and an older meta still saying "finished" (written before the resume) does not pull it back
  s.meta(A1, 100, { toolUseId: 'toolu_A', finished: true });
  assert.equal(s.cards(true).toolu_A.state, 'running');
  const t = s.parse();
  const task = bgTasks('claude', chat.chatEntries(t.events), { transcriptPath: s.transcript, signals: t.bgSignals, live: true }).find((x) => x.agentId === A1);
  assert.deepEqual(task.aliases, ['toolu_A', 'toolu_SM']);
  assert.equal(task.kind, 'subagent');
  assert.match(task.why, /^resume@/);
  // its next end carries the SendMessage's tool-use-id
  s.notify(300, notice({ ids: [A1], tool: 'toolu_SM', status: 'failed', summary: 'Agent "x" failed' }));
  s.meta(A1, 300, { toolUseId: 'toolu_A' });
  c = s.cards(true).toolu_A;
  assert.equal(c.state, 'error');
  // the same with only the tool-use-id (no task-id): bound through the resume's alias
  const s2 = session();
  s2.calls(1, [agentCall('toolu_A')]);
  s2.result(2, 'toolu_A', launched(A1));
  fs.utimesSync(s2.agent(A1, 3, { toolUseId: 'toolu_A' }), new Date(), new Date());
  s2.notify(100, notice({ ids: [A1], tool: 'toolu_A' }));
  s2.result(201, 'toolu_SM', { success: true, resumedAgentId: A1 });
  assert.equal(s2.cards().toolu_A.state, 'running');
  s2.notify(300, notice({ ids: [], tool: 'toolu_SM' }));
  assert.equal(s2.cards().toolu_A.state, 'done');
});

test('D5: one block naming two task ids ("2 background agents didn\'t finish…") stops both, even in a live session', () => {
  const s = session();
  s.calls(1, [agentCall('toolu_1', '070'), agentCall('toolu_2', '069')]);
  s.result(2, 'toolu_1', launched(A1));
  s.result(2, 'toolu_2', launched(A2));
  const f1 = s.agent(A1, 3, { toolUseId: 'toolu_1' });
  const f2 = s.agent(A2, 3, { toolUseId: 'toolu_2' });
  // their files moved a moment ago: without the notice both would be running
  fs.utimesSync(f1, new Date(), new Date());
  fs.utimesSync(f2, new Date(), new Date());
  assert.equal(s.cards().toolu_2.state, 'running');
  s.notify(500, notice({ ids: [A1, A2], status: 'stopped', summary: `2 background agents didn't finish before the previous session ended: "070" (${A1}), "069" (${A2}).` }));
  const c = s.cards(true);
  assert.equal(c.toolu_1.state, 'stopped');
  assert.equal(c.toolu_2.state, 'stopped');
  const t = s.parse();
  assert.equal(t.taskNotices[A2].status, 'stopped');
  assert.equal(t.noticeInfo.toolu_2.status, 'stopped', 'each task id bound back to its own tool_use, never to one of the other');
  assert.equal(t.bgSignals.filter((x) => x.type === 'notice').length, 1, 'enqueue + its "user" line = one signal');
});

test('D4: two notices in one line – a command and a sub-agent – both end', () => {
  const s = session();
  const out = path.join(tmp, 'claude-501', 'x', s.id, 'tasks', 'bk1.output');
  s.calls(1, [agentCall('toolu_A'), { type: 'tool_use', id: 'toolu_B', name: 'Bash', input: { command: 'npm test', run_in_background: true } }]);
  s.result(2, 'toolu_A', launched(A1));
  s.result(2, 'toolu_B', { stdout: '', backgroundTaskId: 'bk1', backgroundOutputPath: out }, `Command running in background with ID: bk1. Output is being written to: ${out}`);
  s.agent(A1, 3, { toolUseId: 'toolu_A' });
  s.notify(100, notice({ ids: ['bk1'], tool: 'toolu_B', status: 'failed', summary: 'Background command "npm test" failed with exit code 3', out }) + '\n' + notice({ ids: [A1], tool: 'toolu_A' }));
  const t = s.parse();
  const entries = chat.chatEntries(t.events);
  assert.equal(s.cards(true).toolu_A.state, 'done');
  const b = sh.shellStates(entries, { signals: t.bgSignals, live: true })[0];
  assert.equal(b.state, 'error');
  assert.equal(b.exitCode, 3);
});

test('D7: an older session names the output file only in the result text – or not at all (then the tasks folder of another)', () => {
  const s = session();
  const tasks = path.join(tmp, 'claude-501', 'x', randomUUID(), 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  s.calls(1, [
    { type: 'tool_use', id: 'toolu_T', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } },
    { type: 'tool_use', id: 'toolu_N', name: 'Bash', input: { command: 'npm run worker', run_in_background: true } },
    { type: 'tool_use', id: 'toolu_G', name: 'Bash', input: { command: 'npm run gone', run_in_background: true } },
  ]);
  // Claude Code 2.1.33x: backgroundTaskId, no backgroundOutputPath – the path is in the text
  s.result(2, 'toolu_T', { stdout: '', stderr: '', backgroundTaskId: 'bt1' }, `Command running in background with ID: bt1. Output is being written to: ${tasks}/bt1.output.`);
  // no path anywhere (Ctrl+B in an even older one)
  s.result(2, 'toolu_N', { stdout: '', stderr: '', backgroundTaskId: 'bn1' }, 'Command running in background with ID: bn1.');
  s.result(2, 'toolu_G', { stdout: '', stderr: '', backgroundTaskId: 'bg1' }, 'Command running in background with ID: bg1.');
  fs.writeFileSync(path.join(tasks, 'bt1.output'), 'listening on 5173\n');
  fs.writeFileSync(path.join(tasks, 'bn1.output'), 'worker up\n');
  const t = s.parse();
  const entries = chat.chatEntries(t.events);
  assert.equal(entries.find((e) => e.shell?.id === 'toolu_T').shell.outputPath, `${tasks}/bt1.output`);
  const v = (ref) => sh.shellView(entries, ref, { signals: t.bgSignals, live: true });
  assert.equal(v('shell:toolu_T').output.text, 'listening on 5173');
  assert.equal(v('shell:toolu_N').output.text, 'worker up', 'found in the tasks folder of the same process');
  assert.equal(v('shell:toolu_G').outputNote, 'Its output file is not known.', 'never a guess that does not exist');
  // a text naming another task id is not this command's file
  const s2 = session();
  s2.calls(1, [{ type: 'tool_use', id: 'toolu_X', name: 'Bash', input: { command: 'x', run_in_background: true } }]);
  s2.result(2, 'toolu_X', { backgroundTaskId: 'bx1' }, `Command running in background with ID: other. Output is being written to: ${tasks}/other.output`);
  const e2 = chat.chatEntries(s2.parse().events).find((e) => e.shell);
  assert.equal(e2.shell.taskId, 'bx1');
  assert.equal(e2.shell.outputPath, undefined);
});

test('nested: a sub-agent\'s background command – its notice in the sub-agent\'s file and in the main session\'s queue', () => {
  const s = session();
  s.calls(1, [agentCall('toolu_A')]);
  s.result(2, 'toolu_A', launched(A1));
  const f = s.agent(A1, 3, { toolUseId: 'toolu_A' });
  const sb = { cwd: s.dir, sessionId: s.id, isSidechain: true, agentId: A1 };
  s.add([{ ...sb, type: 'assistant', timestamp: at(4), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_NB', name: 'Bash', input: { command: 'make', run_in_background: true } }] } }], f);
  s.add([{ ...sb, type: 'user', timestamp: at(5), toolUseResult: { backgroundTaskId: 'bnest' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_NB', content: 'Command running in background with ID: bnest.' }] } }], f);
  fs.utimesSync(f, new Date(), new Date()); // the sub-agent is working: its command would be running
  const thread = (now = Date.now()) => {
    const t = s.parse();
    return sub.subagentThread(s.transcript, A1, { parentEntries: chat.chatEntries(t.events), signals: t.bgSignals, live: true, now });
  };
  assert.equal(thread(T0 + 60e3).shells[0].state, 'running', 'a minute after its start');
  // 135 e3 D6: an hour without a sign of it (no output file) while the sub-agent works – nobody knows
  assert.equal(thread().shells[0].state, 'unknown');
  assert.equal(thread().bg.find((x) => x.kind === 'shell').view, null, 'a sub-agent’s command has no output view');
  // the end reaches only the main session's queue (by task id)
  s.notify(50, notice({ ids: ['bnest'], status: 'completed', summary: 'Background command "make" completed (exit code 0)' }));
  assert.equal(thread().shells[0].state, 'done');
  assert.equal(thread().shells[0].exitCode, 0);
  // … and also the sub-agent's own file (a later "killed" there wins)
  s.notify(60, notice({ ids: ['bnest'], tool: 'toolu_NB', status: 'killed', summary: 'Background command "make" was stopped' }), f);
  assert.equal(thread().shells[0].state, 'stopped');
});

// the rules of 109 / 136 on the path every caller takes now (signals), not only through the older maps
const interimN = (tool) => notice({ ids: [A1], tool, summary: 'Agent "x" is waiting on its own background work' }).replace('</summary>', '</summary>\n<note>This agent stopped with background work of its own still running.</note>');

test('136 on signals: interim (tool-use-id) → waiting; "finished" with the task id only → done; meta written later ends it too', () => {
  const s = session();
  s.calls(1, [agentCall('toolu_A')]);
  s.result(2, 'toolu_A', launched(A1));
  s.agent(A1, 3, { toolUseId: 'toolu_A' });
  s.notify(100, interimN('toolu_A'));
  assert.equal(s.cards(true).toolu_A.state, 'running');
  assert.equal(s.cards(true).toolu_A.waiting, true);
  assert.equal(s.cards(false).toolu_A.state, 'stopped', 'not live, its file quiet for an hour');
  // meta "finished" written right with the interim notice (within 5 s) does not end it …
  s.meta(A1, 102, { toolUseId: 'toolu_A', finished: true });
  assert.equal(s.cards(true).toolu_A.waiting, true);
  // … written clearly after it (and its file has not grown since) does – live or not
  s.meta(A1, 200, { toolUseId: 'toolu_A', finished: true });
  assert.equal(s.cards(true).toolu_A.state, 'done');
  assert.equal(s.cards(false).toolu_A.state, 'done');
  // the final notice with only its task id (queue lines alone) – done, also without the meta
  s.meta(A1, 3, { toolUseId: 'toolu_A' });
  s.add([{ type: 'queue-operation', operation: 'enqueue', timestamp: at(300), sessionId: s.id, content: notice({ ids: [A1] }) }]);
  for (const live of [true, false]) assert.equal(s.cards(live).toolu_A.state, 'done', `live ${live}`);
  // a stop request by the user in the meta does not override a notice
  s.meta(A1, 400, { toolUseId: 'toolu_A', stoppedByUser: true });
  assert.equal(s.cards(true).toolu_A.state, 'done');
});

test('133 on signals: TaskStop → stopped, exit code of the notice, no notice → running while live, an interim-looking notice is an end', () => {
  const s = session();
  const out = (id) => path.join(tmp, 'claude-501', 'x', s.id, 'tasks', `${id}.output`);
  const bash = (id) => ({ type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: { command: `run ${id}`, run_in_background: true } });
  s.calls(1, [bash('s1'), bash('s2'), bash('s3'), bash('s4')]);
  for (const id of ['s1', 's2', 's3', 's4']) s.result(2, `toolu_${id}`, { backgroundTaskId: id, backgroundOutputPath: out(id) }, `Command running in background with ID: ${id}. Output is being written to: ${out(id)}`);
  s.calls(10, [{ type: 'tool_use', id: 'toolu_stop', name: 'TaskStop', input: { task_id: 's1' } }]);
  s.result(11, 'toolu_stop', { message: 'stopped', task_type: 'local_bash' });
  s.notify(20, notice({ ids: ['s2'], tool: 'toolu_s2', status: 'failed', summary: 'Background command "run s2" failed with exit code 2', out: out('s2') }));
  s.notify(30, notice({ ids: ['s4'], tool: 'toolu_s4', summary: 'Background command "run s4" is waiting on its own background work' }));
  const t = s.parse();
  const st = (live) => Object.fromEntries(sh.shellStates(chat.chatEntries(t.events), { signals: t.bgSignals, live }).map((x) => [x.id, x]));
  const live = st(true);
  assert.equal(live.toolu_s1.state, 'stopped');
  assert.equal(live.toolu_s2.state, 'error');
  assert.equal(live.toolu_s2.exitCode, 2);
  // 135 e3 D6: started an hour ago, no output file and no notice – a live session no longer means "running"
  assert.equal(live.toolu_s3.state, 'unknown');
  const fresh = Object.fromEntries(sh.shellStates(chat.chatEntries(t.events), { signals: t.bgSignals, live: true, now: T0 + 5 * 60e3 }).map((x) => [x.id, x]));
  assert.equal(fresh.toolu_s3.state, 'running', 'five minutes after its start');
  assert.equal(live.toolu_s4.state, 'done', 'a command never waits (as before 135)');
  assert.equal(st(false).toolu_s3.state, 'stopped', 'not live and no output file moving');
  // a later "killed" notice after the TaskStop: stopped, with its time
  s.notify(40, notice({ ids: ['s1'], tool: 'toolu_s1', status: 'killed', summary: 'Background command "run s1" was stopped' }));
  const t2 = s.parse();
  const s1 = sh.shellStates(chat.chatEntries(t2.events), { signals: t2.bgSignals, live: true }).find((x) => x.id === 'toolu_s1');
  assert.equal(s1.state, 'stopped');
  assert.equal(s1.endedAt, at(40));
});
