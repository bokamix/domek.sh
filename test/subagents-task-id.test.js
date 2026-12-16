// a sub-agent's final notice may carry only its <task-id> (= agentId) – after an interim one with the tool-use-id
// ("…is waiting on its own background work"), as queue-operation lines alone. Synthetic transcripts in the shape
// Claude Code 2.1.3xx writes (checked on a real one, never read here); no real claude is started.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-sub134-')));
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

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const AG = 'aad94eacdea420921';
const T0 = Date.now() - 3600e3; // an hour ago: nothing here is "moving" any more
const at = (s) => new Date(T0 + s * 1000).toISOString();
const jl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

const interim = (withTool = true) =>
  `<task-notification>\n<task-id>${AG}</task-id>\n${withTool ? '<tool-use-id>toolu_W</tool-use-id>\n' : ''}<output-file>/private/tmp/claude-501/x/tasks/${AG}.output</output-file>\n<status>completed</status>\n<summary>Agent "Write the tests" is waiting on its own background work</summary>\n<note>This agent stopped with background work of its own still running. It may resume on its own when that work finishes; the same task-id notifies again if it does; the result below may be interim.</note>\n<result>tests running</result>\n</task-notification>`;
const finished = `<task-notification>\n<task-id>${AG}</task-id>\n<output-file>/private/tmp/claude-501/x/tasks/${AG}.output</output-file>\n<status>completed</status>\n<summary>Agent "Write the tests" finished</summary>\n<note>A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so this may not be its last.</note>\n</task-notification>`;

/** A session that started one background sub-agent (W) and one background command (bkq1); returns helpers. */
function makeSession({ meta = true } = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  const id = randomUUID();
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'));
  const sb = path.join(folder, id, 'subagents');
  fs.mkdirSync(sb, { recursive: true });
  const transcript = path.join(folder, `${id}.jsonl`);
  const base = { cwd: dir, sessionId: id, version: '2.1.330', isSidechain: false, userType: 'external' };
  const out = `/private/tmp/claude-501/x/${id}/tasks/bkq1.output`;
  fs.writeFileSync(
    transcript,
    jl([
      { ...base, type: 'user', timestamp: at(0), message: { role: 'user', content: 'write the tests' } },
      {
        ...base,
        type: 'assistant',
        timestamp: at(1),
        message: {
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [
            { type: 'tool_use', id: 'toolu_W', name: 'Agent', input: { description: 'Write the tests', subagent_type: 'general-purpose', prompt: 'go', run_in_background: true } },
            { type: 'tool_use', id: 'toolu_B', name: 'Bash', input: { command: 'npm test', description: 'tests', run_in_background: true } },
          ],
        },
      },
      { ...base, type: 'user', timestamp: at(2), toolUseResult: { isAsync: true, status: 'async_launched', agentId: AG, description: 'Write the tests' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_W', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] } },
      { ...base, type: 'user', timestamp: at(2), toolUseResult: { stdout: '', stderr: '', backgroundTaskId: 'bkq1', backgroundOutputPath: out }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_B', content: `Command running in background with ID: bkq1. Output is being written to: ${out}` }] } },
    ]),
  );
  const agentFile = path.join(sb, `agent-${AG}.jsonl`);
  fs.writeFileSync(agentFile, jl([{ cwd: dir, sessionId: id, isSidechain: true, agentId: AG, type: 'user', timestamp: at(3), message: { role: 'user', content: 'go' } }]));
  const metaFile = path.join(sb, `agent-${AG}.meta.json`);
  const setTime = (f, s) => fs.utimesSync(f, new Date(T0 + s * 1000), new Date(T0 + s * 1000));
  const writeMeta = (m, s) => {
    fs.writeFileSync(metaFile, JSON.stringify({ agentType: 'general-purpose', description: 'Write the tests', toolUseId: 'toolu_W', requestShape: 'background', ...m }));
    setTime(metaFile, s);
  };
  if (meta) writeMeta({}, 3);
  setTime(agentFile, 3);
  // the shapes Claude Code writes: a notice with the tool-use-id comes as queue "enqueue" + a "user" line (origin
  // task-notification); the id-less final one only as queue "enqueue" … "remove" (and an attachment we do not read)
  const enqueue = (n, s, op = 'enqueue') => fs.appendFileSync(transcript, jl([{ type: 'queue-operation', operation: op, timestamp: at(s), sessionId: id, content: n }]));
  const userLine = (n, s) => fs.appendFileSync(transcript, jl([{ ...base, type: 'user', timestamp: at(s), origin: { kind: 'task-notification' }, message: { role: 'user', content: n } }]));
  const attachment = (n, s) => fs.appendFileSync(transcript, jl([{ ...base, type: 'attachment', timestamp: at(s), attachment: { type: 'queued_command', prompt: n, commandMode: 'task-notification' } }]));
  const parse = () => fromClaudeTranscript(fs.readFileSync(transcript, 'utf8'));
  const card = (live = false, full = true) => {
    const t = parse();
    // full: the caller passes the transcript's signals; else they are read from the file (subagents.js noticeFile)
    const o = full ? { signals: t.bgSignals } : {};
    return sub.subagentStates(chat.chatEntries(t.events), { transcriptPath: transcript, live, ...o }).find((x) => x.id === 'toolu_W');
  };
  const shell = () => {
    const t = parse();
    return sh.shellStates(chat.chatEntries(t.events), { signals: t.bgSignals }).find((x) => x.id === 'toolu_B');
  };
  return { transcript, agentFile, metaFile, writeMeta, setTime, enqueue, userLine, attachment, parse, card, shell };
}

test('134: interim notice with the tool-use-id, then "finished" with the task-id only → done (also without any meta)', () => {
  const s = makeSession({ meta: false });
  s.enqueue(interim(), 100);
  s.userLine(interim(), 100);
  assert.equal(s.card(true).state, 'running');
  assert.equal(s.card(true).waiting, true);
  assert.equal(s.card(false).state, 'stopped'); // not live and its file quiet for an hour (109)
  // the final one, as Claude Code writes it: enqueue, an attachment, remove later – never a "user" line
  s.enqueue(finished, 200);
  s.attachment(finished, 200);
  s.enqueue(finished, 202, 'remove');
  const t = s.parse();
  assert.equal(t.taskNotices[AG].status, 'completed');
  assert.equal(t.taskNotices[AG].interim, undefined);
  assert.equal(t.noticeInfo.toolu_W.interim, undefined, 'bound back to the tool_use through the async_launched agentId');
  assert.deepEqual(t.prompts, ['write the tests']);
  for (const live of [true, false]) {
    const c = s.card(live);
    assert.equal(c.state, 'done', `live ${live}`);
    assert.equal(c.waiting, undefined);
    assert.equal(c.agentId, AG, 'the agentId of the async_launched result, with no meta');
  }
  // callers passing no signals: the notices are read from the file
  assert.equal(s.card(true, false).state, 'done');
  // the thread view says the same
  const th = sub.subagentThread(s.transcript, AG, { parentEntries: chat.chatEntries(t.events), signals: t.bgSignals, live: true });
  assert.equal(th.ok, true);
  assert.equal(th.state, 'done');
  assert.equal(th.waiting, false);
});

test('134: the last notice wins – resumed and waiting again (task-id only) → running; a late "remove" never wins', () => {
  const s = makeSession();
  s.enqueue(interim(), 100);
  s.userLine(interim(), 100);
  s.enqueue(finished, 200);
  assert.equal(s.card(true).state, 'done');
  // resumed, stopped again with its own background work still running – this time without the tool-use-id
  s.enqueue(interim(false), 300);
  assert.equal(s.card(true).state, 'running');
  assert.equal(s.card(true).waiting, true);
  // a queue "remove" of that interim notice after a newer final one: the final one stays
  s.enqueue(finished, 400);
  s.enqueue(interim(false), 401, 'remove');
  assert.equal(s.card(true).state, 'done');
  assert.equal(s.card(true, false).state, 'done');
});

test('134: a delivery repeating an older notice after a newer one was enqueued never wins; one line with two notices', () => {
  const s = makeSession();
  // enqueued interim, enqueued final (mid-turn), then the interim delivered as a "user" line, the final as an attachment + remove
  s.enqueue(interim(), 100);
  s.enqueue(finished, 200);
  s.userLine(interim(), 201);
  s.attachment(finished, 202);
  s.enqueue(finished, 203, 'remove');
  assert.equal(s.card(true).state, 'done');
  // a "user" line with no enqueue before it counts (older transcripts, a notice typed nowhere else)
  s.userLine(interim(false), 300);
  assert.equal(s.card(true).state, 'running');
  // one line carrying two notices: the later one in it wins
  s.userLine(`${interim(false)}\n${finished}`, 400);
  assert.equal(s.card(true).state, 'done');
  s.userLine(`${finished}\n${interim(false)}`, 500);
  assert.equal(s.card(true).state, 'running');
});

test('134: meta.finished written after an interim notice ends the card; not if the meta is older or the file grew since', () => {
  const s = makeSession();
  s.enqueue(interim(), 100);
  s.userLine(interim(), 100);
  // meta without "finished": still waiting while the parent lives (109)
  assert.equal(s.card(true).state, 'running');
  // "finished" set at the interim stop itself (not after it): not trusted, still waiting
  s.writeMeta({ finished: true }, 100);
  assert.equal(s.card(true).state, 'running');
  // "finished" written clearly later, the agent's last line right with it → done, even with no final notice
  s.setTime(s.agentFile, 251);
  s.writeMeta({ finished: true }, 250);
  const c = s.card(true);
  assert.equal(c.state, 'done');
  assert.equal(c.waiting, undefined);
  // but its file grew well after that meta (resumed): running again while the parent lives
  fs.appendFileSync(s.agentFile, jl([{ isSidechain: true, agentId: AG, type: 'assistant', timestamp: at(300), message: { role: 'assistant', content: [{ type: 'text', text: 'again' }] } }]));
  s.setTime(s.agentFile, 300);
  assert.equal(s.card(true).state, 'running');
});

test('134/133: a background command whose notice carries only the task id is bound to its card', () => {
  const s = makeSession();
  assert.equal(s.shell().state, 'stopped'); // no notice, not live, no output file
  s.enqueue(`<task-notification>\n<task-id>bkq1</task-id>\n<status>failed</status>\n<summary>Background command "tests" failed with exit code 2</summary>\n</task-notification>`, 150);
  const c = s.shell();
  assert.equal(c.state, 'error');
  assert.equal(c.exitCode, 2);
  assert.equal(c.endedAt, at(150));
  // a later notice with the tool-use-id wins over it, and the other way round
  s.enqueue(`<task-notification>\n<task-id>bkq1</task-id>\n<tool-use-id>toolu_B</tool-use-id>\n<status>killed</status>\n<summary>Background command "tests" was stopped</summary>\n</task-notification>`, 160);
  assert.equal(s.shell().state, 'stopped');
  // the parser's two maps, when it could not bind them (no launch line seen): the later one wins
  const tool = { status: 'completed', at: at(10) };
  const task = { status: 'failed', at: at(20) };
  assert.equal(sub.lastNotice(tool, task), task);
  assert.equal(sub.lastNotice({ ...tool, at: at(30) }, task).status, 'completed');
  assert.equal(sub.lastNotice(null, task), task);
  assert.equal(sub.lastNotice(tool, null), tool);
});
