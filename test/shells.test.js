// background commands (Bash run_in_background) of a Claude Code session in Messages – parsing, cards' state,
// the read-only output view and its checks. Synthetic transcripts in the format Claude Code 2.1.3xx writes (never real
// ones): tool_result "Command running in background with ID: …" + toolUseResult { backgroundTaskId,
// backgroundOutputPath }, <task-notification> with <status> and "exit code N", TaskStop { task_id }.
import './_agy-home.js'; // never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-shell-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude'); // never started here
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const { fromClaudeTranscript } = await import('../src/sessions/session.js');
const chat = await import('../src/sessions/chat.js');
const ext = await import('../src/sessions/external.js');
const sh = await import('../src/sessions/shells.js');
const data = await import('../src/appdata.js');
const { saveConfig } = await import('../src/core/config.js');
const { runFile, readJson } = await import('../src/core/store.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const jl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  return dir;
}

const started = (id, out) =>
  `Command running in background with ID: ${id}. Output is being written to: ${out}. You will be notified when it completes — do not poll that file or sleep while waiting.\nSession cwd remains /x; directory changes made by the backgrounded command do not apply to subsequent commands.`;
const notice = (tu, id, out, status, summary) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>${tu}</tool-use-id>\n${out ? `<output-file>${out}</output-file>\n` : ''}<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;

/**
 * A session with five background commands: OK (completed, exit 0), BAD (failed, exit 1), RUN (no notice, output
 * moving), KIL (stopped by TaskStop), CTB (sent to the background with Ctrl+B – no run_in_background; resumed → "stopped"
 * without an output file), plus a refused one (DEN, is_error) that stays a normal tool line.
 */
function makeSession(dir, id = randomUUID()) {
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', ext.encodeClaudeDir(dir));
  fs.mkdirSync(folder, { recursive: true });
  const tasks = path.join(tmp, 'claude-501', ext.encodeClaudeDir(dir), id, 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  const out = (t) => path.join(tasks, `${t}.output`);
  fs.writeFileSync(out('bok00001'), 'line 1\nline 2\nall good\n');
  fs.writeFileSync(out('bbad0001'), 'Traceback…\nValueError: nope\n');
  // a progress bar with \r and colours – the view shows what a terminal would end up with
  fs.writeFileSync(out('brun0001'), 'starting\n\x1b[32mloading model\x1b[0m\n 10%\r 50%\r 90%\nchunk 1/3\n');
  fs.writeFileSync(out('bkil0001'), '');
  const base = { cwd: dir, sessionId: id, version: '2.1.339', gitBranch: 'main', isSidechain: false, userType: 'external' };
  const bash = (tu, input) => ({ type: 'tool_use', id: tu, name: 'Bash', input });
  const res = (tu, taskId, msAgo, extra = {}) => ({
    ...base,
    type: 'user',
    timestamp: iso(msAgo),
    message: { role: 'user', content: [{ tool_use_id: tu, type: 'tool_result', content: started(taskId, out(taskId)) }] },
    toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: taskId, backgroundOutputPath: out(taskId), ...extra },
  });
  const user = (text, msAgo, more = {}) => ({ ...base, type: 'user', timestamp: iso(msAgo), message: { role: 'user', content: text }, ...more });
  fs.writeFileSync(
    path.join(folder, `${id}.jsonl`),
    jl([
      user('transcribe episode 10', 900_000),
      {
        ...base,
        type: 'assistant',
        timestamp: iso(890_000),
        message: {
          model: 'claude-opus-5-5',
          role: 'assistant',
          content: [
            bash('toolu_OK', { command: 'python3 tools/analyze.py ep-10', description: 'Analyze and transcribe ep-10', run_in_background: true }),
            bash('toolu_BAD', { command: 'python3 tools/montaz.py prep ep-10', description: 'Prepare proxy', run_in_background: true }),
            bash('toolu_RUN', { command: 'npm run build -- --watch', run_in_background: true }),
            bash('toolu_KIL', { command: 'sleep 999', description: 'Wait a long time', run_in_background: true }),
            bash('toolu_CTB', { command: 'make test', description: 'Run the tests' }),
            bash('toolu_DEN', { command: 'rm -rf /', description: 'nope', run_in_background: true }),
          ],
        },
      },
      res('toolu_OK', 'bok00001', 880_000),
      res('toolu_BAD', 'bbad0001', 880_000),
      res('toolu_RUN', 'brun0001', 880_000),
      res('toolu_KIL', 'bkil0001', 880_000),
      // Ctrl+B: no run_in_background, only the result says it went to the background (and no path in toolUseResult)
      { ...base, type: 'user', timestamp: iso(870_000), message: { role: 'user', content: [{ tool_use_id: 'toolu_CTB', type: 'tool_result', content: 'Command running in background with ID: bctb0001.' }] }, toolUseResult: { stdout: '', stderr: '', backgroundTaskId: 'bctb0001', backgroundedByUser: true } },
      { ...base, type: 'user', timestamp: iso(870_000), message: { role: 'user', content: [{ tool_use_id: 'toolu_DEN', type: 'tool_result', content: 'Permission denied', is_error: true }] } },
      { ...base, type: 'assistant', timestamp: iso(860_000), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_STOP', name: 'TaskStop', input: { task_id: 'bkil0001' } }] } },
      { ...base, type: 'user', timestamp: iso(859_000), message: { role: 'user', content: [{ tool_use_id: 'toolu_STOP', type: 'tool_result', content: '{"message":"Successfully stopped task: bkil0001 (sleep 999)","task_id":"bkil0001","task_type":"local_bash"}' }] } },
      { type: 'queue-operation', operation: 'enqueue', timestamp: iso(600_000), sessionId: id, content: notice('toolu_OK', 'bok00001', out('bok00001'), 'completed', 'Background command "Analyze and transcribe ep-10" completed (exit code 0)') },
      user(notice('toolu_OK', 'bok00001', out('bok00001'), 'completed', 'Background command "Analyze and transcribe ep-10" completed (exit code 0)'), 600_000, { origin: { kind: 'task-notification' } }),
      user(notice('toolu_BAD', 'bbad0001', out('bbad0001'), 'failed', 'Background command "Prepare proxy" failed with exit code 1'), 500_000, { origin: { kind: 'task-notification' } }),
      user(notice('toolu_CTB', 'bctb0001', null, 'stopped', "Background shell command didn't finish before the previous session ended"), 400_000),
      { ...base, type: 'assistant', timestamp: iso(390_000), message: { role: 'assistant', content: [{ type: 'text', text: 'Transcription done, prep failed.' }] } },
    ]),
  );
  return { id, file: path.join(folder, `${id}.jsonl`), tasks, out };
}

test('transcript: the background task id, output file and start ride on the tool_result; notices carry exit codes', () => {
  const dir = project();
  const s = makeSession(dir);
  const t = fromClaudeTranscript(fs.readFileSync(s.file, 'utf8'));
  const results = t.events.filter((e) => e.type === 'user' && !e.ccsPrompt).flatMap((e) => e.message.content);
  const ok = results.find((c) => c.tool_use_id === 'toolu_OK');
  assert.equal(ok.ccsBg.taskId, 'bok00001');
  assert.equal(ok.ccsBg.outputPath, s.out('bok00001'));
  assert.ok(ok.ccsBg.at);
  assert.equal(results.find((c) => c.tool_use_id === 'toolu_DEN').ccsBg, undefined);
  assert.equal(t.notices.toolu_OK, 'completed');
  assert.deepEqual({ ...t.noticeInfo.toolu_OK, at: null }, { status: 'completed', at: null, exitCode: 0, outputFile: s.out('bok00001') });
  assert.equal(t.noticeInfo.toolu_BAD.exitCode, 1);
  assert.equal(t.noticeInfo.toolu_CTB.status, 'stopped');
  assert.equal(t.noticeInfo.toolu_CTB.outputFile, undefined);
  // notices are never prompts
  assert.deepEqual(t.prompts, ['transcribe episode 10']);
});

test('chatEntries: a background Bash call carries .shell; a refused one stays a tool line; Ctrl+B counts too', () => {
  const dir = project();
  const s = makeSession(dir);
  const entries = chat.chatEntries(fromClaudeTranscript(fs.readFileSync(s.file, 'utf8')).events);
  const by = Object.fromEntries(entries.filter((e) => e.type === 'tool').map((e) => [e.shell?.id || e.name + ':' + (e.stopTask || e.summary), e]));
  assert.deepEqual(by.toolu_OK.shell, { id: 'toolu_OK', description: 'Analyze and transcribe ep-10', command: 'python3 tools/analyze.py ep-10', taskId: 'bok00001', outputPath: s.out('bok00001'), startedAt: by.toolu_OK.shell.startedAt });
  assert.equal(by.toolu_RUN.shell.description, 'npm run build -- --watch'); // no description: the command
  assert.equal(by.toolu_CTB.shell.taskId, 'bctb0001');
  assert.equal(by.toolu_CTB.shell.outputPath, undefined);
  assert.ok(!entries.some((e) => e.shell?.id === 'toolu_DEN'));
  assert.ok(entries.some((e) => e.name === 'Bash' && e.ok === false && !e.shell));
  assert.ok(entries.some((e) => e.stopTask === 'bkil0001' && e.ok === true));
  // a stream without toolUseResult (a chat's own stream-json): the text of the result is enough
  const stream = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_S', name: 'Bash', input: { command: 'sleep 5', run_in_background: true } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_S', content: started('bstr0001', '/tmp/claude-1/x/0f0f0f0f-0000-4000-8000-000000000000/tasks/bstr0001.output') }] } },
  ];
  const e = chat.chatEntries(stream).find((x) => x.shell);
  assert.equal(e.shell.taskId, 'bstr0001');
  assert.equal(e.shell.outputPath, '/tmp/claude-1/x/0f0f0f0f-0000-4000-8000-000000000000/tasks/bstr0001.output');
  // the entry sent to the page carries no internal fields
  assert.equal(JSON.parse(JSON.stringify(e)).bash, undefined);
});

test('shellStates: notice → done / failed with exit code, TaskStop → stopped, no notice → running while live or the output moves', () => {
  const dir = project();
  const s = makeSession(dir);
  const t = fromClaudeTranscript(fs.readFileSync(s.file, 'utf8'));
  const entries = chat.chatEntries(t.events);
  const st = (o) => Object.fromEntries(sh.shellStates(entries, { signals: t.bgSignals, ...o }).map((x) => [x.id, x]));
  let r = st({ live: true });
  assert.deepEqual(Object.keys(r), ['toolu_OK', 'toolu_BAD', 'toolu_RUN', 'toolu_KIL', 'toolu_CTB']);
  assert.equal(r.toolu_OK.state, 'done');
  assert.equal(r.toolu_OK.exitCode, 0);
  assert.equal(r.toolu_OK.agentId, 'shell:toolu_OK');
  assert.equal(r.toolu_OK.kind, 'shell');
  assert.ok(r.toolu_OK.startedAt && r.toolu_OK.endedAt);
  assert.equal(r.toolu_BAD.state, 'error');
  assert.equal(r.toolu_BAD.exitCode, 1);
  assert.equal(r.toolu_RUN.state, 'running');
  assert.equal(r.toolu_RUN.endedAt, null);
  assert.equal(r.toolu_KIL.state, 'stopped');
  assert.equal(r.toolu_CTB.state, 'stopped');
  // not live: running only while its output file moved lately
  r = st({ live: false });
  assert.equal(r.toolu_RUN.state, 'running');
  const old = (Date.now() - sh.SHELL_STALE_MS - 60_000) / 1000;
  fs.utimesSync(s.out('brun0001'), old, old);
  assert.equal(st({ live: false }).toolu_RUN.state, 'stopped');
  assert.equal(st({ live: true }).toolu_RUN.state, 'running'); // a silent command of a live session keeps running
  // a deleted output file of a dead session: stopped
  fs.rmSync(s.out('brun0001'));
  assert.equal(st({ live: false }).toolu_RUN.state, 'stopped');
  assert.deepEqual(sh.shellStates([], {}), []);
});

test('outputFileOf: only <uuid>/tasks/<taskId>.output, no "..", no links; cleanOutput strips ANSI and \\r progress', () => {
  const u = '0f0f0f0f-0000-4000-8000-000000000000';
  assert.equal(sh.outputFileOf(`/tmp/c/x/${u}/tasks/b1.output`, 'b1'), `/tmp/c/x/${u}/tasks/b1.output`);
  for (const [p, id] of [
    [`/tmp/c/x/${u}/tasks/b1.output`, 'b2'],
    [`/tmp/c/x/${u}/tasks/../tasks/b1.output`, 'b1'],
    [`/tmp/c/x/notauuid/tasks/b1.output`, 'b1'],
    [`/tmp/c/x/${u}/other/b1.output`, 'b1'],
    [`tmp/${u}/tasks/b1.output`, 'b1'],
    [`/etc/passwd`, 'passwd'],
    [`/tmp/c/x/${u}/tasks/b1.output`, '../b1'],
    [null, 'b1'],
  ])
    assert.equal(sh.outputFileOf(p, id), null, String(p));
  assert.equal(sh.cleanOutput('a\x1b[31mred\x1b[0m\n 10%\r 99%\nend\r\n'), 'ared\n 99%\nend\n');
  // a link in place of the output file is never read
  const d = path.join(tmp, 'lnk', u, 'tasks');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'secret');
  fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(d, 'blnk.output'));
  assert.equal(sh.tailOutput(path.join(d, 'blnk.output')), null);
  // the tail: the last lines only, the cut first line dropped
  fs.writeFileSync(path.join(d, 'bbig.output'), Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n') + '\n');
  const t = sh.tailOutput(path.join(d, 'bbig.output'));
  assert.equal(t.truncated, true);
  assert.equal(t.text.split('\n').length, 200);
  assert.equal(t.text.split('\n').at(-1), 'line 4999');
});

test('external session: shells in the answer, the output view by "shell:<tool_use id>", ids checked', () => {
  const dir = project();
  const s = makeSession(dir);
  const v = ext.externalSession(dir, 'claude', s.id);
  assert.equal(v.ok, true);
  assert.deepEqual(v.shells.map((x) => x.id), ['toolu_OK', 'toolu_BAD', 'toolu_RUN', 'toolu_KIL', 'toolu_CTB']);
  assert.equal(ext.externalSession(dir, 'claude', s.id, v.next).shells.length, 5); // also when only the last turn is asked for
  assert.equal(v.entries.filter((e) => e.role === 'user').length, 1); // no notification bubbles
  const ok = data.subagentThreadFor(dir, 'ext', s.id, 'shell:toolu_OK');
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, 'shell');
  assert.equal(ok.command, 'python3 tools/analyze.py ep-10');
  assert.equal(ok.output.text, 'line 1\nline 2\nall good');
  assert.equal(ok.state, 'done');
  const run = ext.externalSubagent(dir, s.id, 'shell:toolu_RUN');
  assert.equal(run.output.text, 'starting\nloading model\n 90%\nchunk 1/3');
  assert.equal(ext.externalSubagent(dir, s.id, 'shell:toolu_KIL').outputNote, 'No output yet – the command may write somewhere else (e.g. "> file.log").');
  assert.equal(ext.externalSubagent(dir, s.id, 'shell:toolu_CTB').outputNote, 'Its output file is not known.');
  for (const bad of ['shell:../x', 'shell:', 'shell:toolu_NOPE', 'shell:toolu_DEN', 'shell:toolu_OK/../x']) assert.equal(ext.externalSubagent(dir, s.id, bad).ok, false, bad);
  assert.equal(ext.externalSubagent(project(), s.id, 'shell:toolu_OK').ok, false); // another folder
});

test('live terminal and chat: shells next to subagents, the output view through the sub-agent call', () => {
  const dir = project();
  const s = makeSession(dir);
  const info = { agent: 'claude', sessionId: s.id };
  const r = chat.sessionMessages(info, 0);
  assert.deepEqual(r.shells.map((x) => x.state), ['done', 'error', 'running', 'stopped', 'stopped']);
  const v = chat.sessionSubagent(info, 'shell:toolu_BAD');
  assert.equal(v.ok, true);
  assert.equal(v.output.text, 'Traceback…\nValueError: nope');
  assert.equal(v.exitCode, 1);
  assert.equal(chat.sessionSubagent(info, 'shell:nope').ok, false);
  // a chat with that session id: the transcript's notices give the chat's own entries their state
  const c = chat.chatStart(dir);
  const f = runFile(dir, c.chatId, 'json');
  fs.writeFileSync(f, JSON.stringify({ ...readJson(f), sessionId: s.id }));
  assert.equal(chat.chatSubagent(dir, c.chatId, 'shell:toolu_OK').ok, false); // not in the chat's own stream
  // the chat's own stream (it may live in the project – 075) never supplies the output file: the transcript does
  const bogus = path.join(tmp, 'x', '0f0f0f0f-0000-4000-8000-00000000dead', 'tasks', 'bok00001.output');
  fs.mkdirSync(path.dirname(bogus), { recursive: true });
  fs.writeFileSync(bogus, 'from the project – never shown\n');
  fs.writeFileSync(
    runFile(dir, c.chatId, 'jsonl'),
    jl([
      { type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: 'go' }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_OK', name: 'Bash', input: { command: 'python3 tools/analyze.py ep-10', run_in_background: true } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_OK', content: started('bok00001', bogus) }] } },
    ]),
  );
  const ce = chat.chatEvents(dir, c.chatId, 0);
  assert.deepEqual(ce.shells.map((x) => [x.id, x.state, x.exitCode]), [['toolu_OK', 'done', 0]]);
  const cv = chat.chatSubagent(dir, c.chatId, 'shell:toolu_OK');
  assert.equal(cv.ok, true);
  assert.equal(cv.output.text, 'line 1\nline 2\nall good');
});

test('135 e3: one `bg` field in the three paths – same tasks, keys with the session id, no paths, views by ref', () => {
  const dir = project();
  const s = makeSession(dir);
  const pty = chat.sessionMessages({ agent: 'claude', sessionId: s.id }, 0);
  const ex = ext.externalSession(dir, 'claude', s.id);
  for (const r of [pty, ex]) {
    assert.ok(Array.isArray(r.bg));
    assert.deepEqual(r.bg.map((t) => t.anchor), ['toolu_OK', 'toolu_BAD', 'toolu_RUN', 'toolu_KIL', 'toolu_CTB']);
    assert.deepEqual(r.bg.map((t) => t.key), ['bok00001', 'bbad0001', 'brun0001', 'bkil0001', 'bctb0001'].map((t) => `claude:${s.id}:${t}`));
    // the older field is the same tasks (a page of an older build)
    assert.deepEqual(r.bg.map((t) => t.state), r.shells.map((x) => x.state));
    for (const t of r.bg) {
      assert.equal(t.kind, 'shell');
      assert.equal(t.harness, 'claude');
      assert.equal(t.view, `shell:${t.anchor}`);
      assert.ok(!JSON.stringify(t).includes(s.tasks), 'no output path goes to the page');
      assert.ok(!('why' in t) && !('outputFile' in t) && !('lastSignalAt' in t));
    }
  }
  // D16: the same session, the same `live` → the same states in the terminal and as an external session
  assert.deepEqual(ex.bg.map((t) => t.state), ['done', 'error', 'running', 'stopped', 'stopped']);
  assert.deepEqual(pty.bg.map((t) => t.state), ex.bg.map((t) => t.state));
  assert.equal(pty.bg.find((t) => t.anchor === 'toolu_BAD').exitCode, 1);
  // the view ref goes back through the same channel
  assert.equal(data.subagentThreadFor(dir, 'ext', s.id, ex.bg[0].view).output.text, 'line 1\nline 2\nall good');
  // a chat: tasks of its own (trusted) entries only, an agent without chat sub-agents: none
  const c = chat.chatStart(dir);
  const f = runFile(dir, c.chatId, 'json');
  fs.writeFileSync(f, JSON.stringify({ ...readJson(f), sessionId: s.id }));
  fs.writeFileSync(
    runFile(dir, c.chatId, 'jsonl'),
    jl([
      { type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: 'go' }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_OK', name: 'Bash', input: { command: 'python3 tools/analyze.py ep-10', run_in_background: true } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_OK', content: started('bok00001', '/tmp/x/0f0f0f0f-0000-4000-8000-00000000dead/tasks/bok00001.output') }] } },
    ]),
  );
  const ce = chat.chatEvents(dir, c.chatId, 0);
  assert.deepEqual(ce.bg.map((t) => [t.key, t.state, t.exitCode]), [[`claude:${s.id}:bok00001`, 'done', 0]]);
});

test('not a background command: a foreground output quoting the sentence, a background call answered without a task id', () => {
  const base = { type: 'user', timestamp: iso(1000) };
  const lines = [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_G', name: 'Bash', input: { command: 'grep -r "Command running" ~/.claude' } }, { type: 'tool_use', id: 'toolu_N', name: 'Bash', input: { command: 'make', run_in_background: true } }] } },
    // a foreground grep printing an old result: toolUseResult has no backgroundTaskId – the text is not believed
    { ...base, message: { role: 'user', content: [{ tool_use_id: 'toolu_G', type: 'tool_result', content: started('bzzz0001', '/tmp/c/x/0f0f0f0f-0000-4000-8000-000000000000/tasks/bzzz0001.output') }] }, toolUseResult: { stdout: 'x', stderr: '' } },
    // a background call that ran in the foreground after all (no task id anywhere)
    { ...base, message: { role: 'user', content: [{ tool_use_id: 'toolu_N', type: 'tool_result', content: 'make: Nothing to be done.' }] }, toolUseResult: { stdout: 'make: Nothing to be done.', stderr: '' } },
  ];
  const entries = chat.chatEntries(fromClaudeTranscript(jl(lines)).events);
  assert.equal(entries.filter((e) => e.shell).length, 0);
  assert.equal(entries.filter((e) => e.type === 'tool').length, 2);
  // the text alone (a stream) – only when it starts the result
  assert.equal(chat.chatEntries([lines[0], { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_G', content: `found: ${started('bzzz0001', '/x')}` }] } }]).filter((e) => e.shell?.id === 'toolu_G').length, 0);
});
