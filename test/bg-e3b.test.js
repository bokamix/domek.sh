// Monitor (D8) and session cron jobs (D9) of Claude Code as background tasks, sub-agent tasks in the pages'
// shape (view, waiting, parentKey), the cards of a history entry that has ended (D15). Synthetic transcripts in the
// shapes Claude Code 2.1.33x writes (checked read-only on real ones); no real claude, hermes or agy is started.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-bge3b-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude'); // never started here
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const { fromClaudeTranscript, monitorOf, cronOf } = await import('../src/sessions/session.js');
const chat = await import('../src/sessions/chat.js');
const sh = await import('../src/sessions/shells.js');
const { claudeSessionBg } = await import('../src/bg/index.js');
const { ADAPTERS } = await import('../src/agents/index.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const T0 = Date.now() - 3600e3;
const at = (s) => new Date(T0 + s * 1000).toISOString();
const jl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

function session() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  const id = randomUUID();
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'));
  const sb = path.join(folder, id, 'subagents');
  fs.mkdirSync(sb, { recursive: true });
  const transcript = path.join(folder, `${id}.jsonl`);
  const tasksDir = path.join(tmp, 'tasks-root', id, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  const base = { cwd: dir, sessionId: id, version: '2.1.332', isSidechain: false, userType: 'external' };
  const add = (lines) => fs.appendFileSync(transcript, jl(lines));
  add([{ ...base, type: 'user', timestamp: at(0), message: { role: 'user', content: 'go' } }]);
  const s = {
    id,
    dir,
    transcript,
    sb,
    tasksDir,
    add,
    calls: (s0, content) => add([{ ...base, type: 'assistant', timestamp: at(s0), message: { role: 'assistant', model: 'claude-opus-5-5', content } }]),
    result: (s0, tool, toolUseResult, text = 'ok') => add([{ ...base, type: 'user', timestamp: at(s0), ...(toolUseResult ? { toolUseResult } : {}), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: [{ type: 'text', text }] }] } }]),
    queue: (s0, n) => add([{ type: 'queue-operation', operation: 'enqueue', timestamp: at(s0), sessionId: id, content: n }, { type: 'queue-operation', operation: 'remove', timestamp: at(s0 + 1), sessionId: id, content: n }]),
    fire: (s0, taskId, prompt) =>
      add([
        { ...base, type: 'system', subtype: 'scheduled_task_fire', content: `Running scheduled task (${at(s0)})`, isMeta: false, timestamp: at(s0), taskId, cron: '*/10 * * * *', prompt },
        { ...base, type: 'user', isMeta: true, timestamp: at(s0), message: { role: 'user', content: prompt } },
      ]),
    parse: () => fromClaudeTranscript(fs.readFileSync(transcript, 'utf8')),
    bg: (live, now = Date.now()) => {
      const t = s.parse();
      return claudeSessionBg(chat.chatEntries(t.events), { transcriptPath: transcript, signals: t.bgSignals, live, now });
    },
  };
  return s;
}
const monCall = (id, description = 'npm test done', command = 'until grep -q done out.log; do sleep 3; done') => ({ type: 'tool_use', id, name: 'Monitor', input: { description, timeout_ms: 600000, command } });
const started = (taskId, persistent = false) => ({ taskId, timeoutMs: persistent ? null : 600000, persistent });
const startedText = (taskId) => `Monitor started (task ${taskId}, expires in 10m unless the source ends first; you get one notice at expiry — re-arm if you still need the watch). You will be notified on each event.`;
const monEvent = (taskId, ev = 'line 1') => `<task-notification>\n<task-id>${taskId}</task-id>\n<summary>Monitor event: "npm test done"</summary>\n<event>${ev}</event>\n</task-notification>`;
const monEnded = (taskId, tool, out) => `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${tool}</tool-use-id>\n<output-file>${out}</output-file>\n<status>completed</status>\n<summary>Monitor "npm test done" stream ended</summary>\n<event>done</event>\n</task-notification>`;
const expired = (taskId) => monEvent(taskId, '[Monitor expired after 10m with no events delivered. Re-arm it if you still need the watch — and widen the filter if silence was unexpected.]');

test('monitorOf / cronOf: toolUseResult first, the answer\'s text otherwise; anything else → null', () => {
  assert.deepEqual(monitorOf({ taskId: 'bp1f9wym5', timeoutMs: 600000, persistent: false }, ''), { taskId: 'bp1f9wym5', timeoutMs: 600000, persistent: false });
  assert.deepEqual(monitorOf(null, startedText('bzgumz4gj')), { taskId: 'bzgumz4gj', timeoutMs: 600000, persistent: false });
  assert.deepEqual(monitorOf({ taskId: 'bx', persistent: true }, ''), { taskId: 'bx', timeoutMs: null, persistent: true });
  assert.equal(monitorOf({ backgroundTaskId: 'b1' }, 'Command running in background with ID: b1.'), null);
  assert.equal(monitorOf({ taskId: '../x', timeoutMs: 1 }, ''), null);
  const c = cronOf({ id: '782e29f2', humanSchedule: 'Every 10 minutes', recurring: true, durable: false, nextFireAt: 1796526140836.3, maxAgeMs: 2592000000 }, '');
  assert.equal(c.taskId, '782e29f2');
  assert.equal(c.schedule, 'Every 10 minutes');
  assert.equal(c.recurring, true);
  assert.equal(c.durable, false);
  assert.equal(c.maxAgeMs, 2592000000);
  const t = cronOf(null, 'Scheduled recurring job 782e29f2 (Every 10 minutes). Next run: Dec 6 4:02am. Session-only (not written to disk, dies when Claude exits).');
  assert.deepEqual([t.taskId, t.schedule, t.recurring, t.durable], ['782e29f2', 'Every 10 minutes', true, false]);
  assert.equal(cronOf(null, 'ok'), null);
});

test('D8 Monitor: start → events (signs of life, no prompts) → "stream ended" = done; its output through the command view', () => {
  const s = session();
  const out = path.join(s.tasksDir, 'bmon00001.output');
  fs.writeFileSync(out, 'line 1\ndone\n');
  s.calls(10, [monCall('toolu_M1')]);
  s.result(11, 'toolu_M1', started('bmon00001'), startedText('bmon00001'));
  s.queue(20, monEvent('bmon00001'));
  s.queue(30, monEvent('bmon00001', 'line 2'));
  let r = s.bg(true, T0 + 60e3); // within its 10 minutes
  let m = r.bg.find((x) => x.kind === 'monitor');
  assert.ok(m, 'a Monitor card');
  assert.equal(m.state, 'running');
  assert.equal(m.endless, false);
  assert.equal(m.view, 'shell:toolu_M1');
  assert.equal(m.description, 'npm test done');
  assert.equal(m.expiresAt, new Date(T0 + 11e3 + 600000).toISOString());
  assert.equal(r.shells.length, 0, 'an older page gets no Monitor among its commands');
  assert.deepEqual(s.parse().prompts, ['go'], 'Monitor events are never prompts');
  // dead session before its limit: stopped (the watch dies with the session)
  assert.equal(s.bg(false, T0 + 60e3).bg.find((x) => x.kind === 'monitor').state, 'stopped');
  s.queue(40, monEnded('bmon00001', 'toolu_M1', out));
  r = s.bg(true);
  m = r.bg.find((x) => x.kind === 'monitor');
  assert.equal(m.state, 'done');
  assert.equal(m.endedAt, at(40));
  // the view of its output (shells.js shellView – the file from the notice, never from the page)
  const t = s.parse();
  const v = sh.shellView(chat.chatEntries(t.events), 'shell:toolu_M1', { signals: t.bgSignals, live: true });
  assert.equal(v.ok, true);
  assert.equal(v.state, 'done');
  assert.match(v.output.text, /done/);
});

test('D8 Monitor: expiry without <status> ends it; no word at all → ends at start + timeoutMs; persistent → endless', () => {
  const s = session();
  s.calls(10, [monCall('toolu_E1'), monCall('toolu_E2'), monCall('toolu_P1', 'watch the log')]);
  s.result(11, 'toolu_E1', started('bexp00001'), startedText('bexp00001'));
  s.result(12, 'toolu_E2', null, startedText('bsil00002')); // an older Claude Code: only the text
  s.result(13, 'toolu_P1', started('bper00003', true), 'Monitor started (task bper00003). You will be notified on each event.');
  s.queue(600, expired('bexp00001'));
  const now = T0 + 300e3; // before the limit of E2
  let by = Object.fromEntries(s.bg(true, now).bg.map((x) => [x.anchor, x]));
  assert.equal(by.toolu_E1.state, 'done', 'the expiry event is its end');
  assert.equal(by.toolu_E1.endedAt, at(600));
  assert.equal(by.toolu_E2.state, 'running', 'within its 10 minutes');
  assert.equal(by.toolu_P1.state, 'running');
  assert.equal(by.toolu_P1.endless, true, 'a persistent Monitor never counts as running in the bar');
  assert.equal(by.toolu_P1.expiresAt, null);
  // an hour later: E2 ended at its limit (start + 10 min) though nothing said so; the persistent one still watches
  by = Object.fromEntries(s.bg(true, T0 + 3600e3).bg.map((x) => [x.anchor, x]));
  assert.equal(by.toolu_E2.state, 'done');
  assert.equal(by.toolu_E2.endedAt, new Date(T0 + 12e3 + 600000).toISOString());
  assert.equal(by.toolu_P1.state, 'running', 'persistent: no "unknown" for its quiet while the session lives');
  // the session ended: the persistent one is stopped
  assert.equal(Object.fromEntries(s.bg(false, T0 + 3600e3).bg.map((x) => [x.anchor, x])).toolu_P1.state, 'stopped');
});

test('D9 cron: CronCreate → scheduled card, fires counted (their prompts are no bubbles), CronDelete → stopped', () => {
  const s = session();
  const prompt = '[tick] check the folder';
  s.calls(10, [{ type: 'tool_use', id: 'toolu_C1', name: 'CronCreate', input: { cron: '*/10 * * * *', recurring: true, prompt } }]);
  s.result(11, 'toolu_C1', { id: '782e29f2', humanSchedule: 'Every 10 minutes', recurring: true, durable: false, nextFireAt: T0 + 600e3, maxAgeMs: 2592000000 }, 'Scheduled recurring job 782e29f2 (Every 10 minutes). Session-only (not written to disk, dies when Claude exits).');
  s.fire(600, '782e29f2', prompt);
  s.add([{ cwd: s.dir, sessionId: s.id, type: 'assistant', timestamp: at(601), message: { role: 'assistant', content: [{ type: 'text', text: 'tick 1 done' }] } }]);
  s.fire(1200, '782e29f2', prompt);
  const t = s.parse();
  assert.deepEqual(t.prompts, ['go'], 'a fire\'s prompt is no prompt of the user');
  const entries = chat.chatEntries(t.events);
  assert.equal(entries.filter((e) => e.role === 'user').length, 1, 'no user bubble for a fire');
  let c = s.bg(true).bg.find((x) => x.kind === 'cron');
  assert.ok(c, 'a cron card');
  assert.equal(c.state, 'scheduled');
  assert.equal(c.endless, true);
  assert.equal(c.schedule, 'Every 10 minutes');
  assert.equal(c.fires, 2);
  assert.equal(c.lastFireAt, at(1200));
  assert.equal(c.view, null);
  assert.equal(c.anchor, 'toolu_C1');
  assert.equal(c.key, `claude:${s.id}:782e29f2`);
  // session-only: the session ended → stopped
  assert.equal(s.bg(false).bg.find((x) => x.kind === 'cron').state, 'stopped');
  // CronDelete ends it (also while the session lives)
  s.calls(1300, [{ type: 'tool_use', id: 'toolu_D1', name: 'CronDelete', input: { id: '782e29f2' } }]);
  s.result(1301, 'toolu_D1', null, 'Cancelled job 782e29f2.');
  c = s.bg(true).bg.find((x) => x.kind === 'cron');
  assert.equal(c.state, 'stopped');
  assert.equal(c.fires, 2);
});

test('D9 cron: a one-shot job is done after its fire; past maxAgeMs → done', () => {
  const s = session();
  s.calls(10, [{ type: 'tool_use', id: 'toolu_O1', name: 'CronCreate', input: { cron: '30 9 * * *', recurring: false, prompt: 'once' } }, { type: 'tool_use', id: 'toolu_O2', name: 'CronCreate', input: { cron: '* * * * *', recurring: true, prompt: 'often' } }]);
  s.result(11, 'toolu_O1', { id: 'aa11bb22', humanSchedule: 'Once at 9:30', recurring: false, durable: false, maxAgeMs: 86400000 });
  s.result(12, 'toolu_O2', { id: 'cc33dd44', humanSchedule: 'Every minute', recurring: true, durable: false, maxAgeMs: 60000 });
  s.fire(100, 'aa11bb22', 'once');
  const by = Object.fromEntries(s.bg(true).bg.map((x) => [x.anchor, x]));
  assert.equal(by.toolu_O1.state, 'done');
  assert.equal(by.toolu_O1.fires, 1);
  assert.equal(by.toolu_O2.state, 'done', 'its maxAgeMs passed');
});

test('sub-agents in the pages\' shape: view = its agentId, waiting (109), parentKey of a nested one', () => {
  const s = session();
  const A = 'a540b59bccef19ab3';
  const B = 'a63b5e2b05732cd21';
  s.calls(10, [{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: { description: 'outer', subagent_type: 'general-purpose', prompt: 'p', run_in_background: true } }]);
  s.result(11, 'toolu_A', { isAsync: true, status: 'async_launched', agentId: A, description: 'outer' });
  const af = path.join(s.sb, `agent-${A}.jsonl`);
  fs.writeFileSync(af, jl([{ cwd: s.dir, sessionId: s.id, isSidechain: true, agentId: A, type: 'user', timestamp: at(11), message: { role: 'user', content: 'task' } }]));
  fs.writeFileSync(path.join(s.sb, `agent-${A}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: 'outer', requestShape: 'background', toolUseId: 'toolu_A' }));
  // its own nested sub-agent, called in its file – the meta names its parent
  fs.appendFileSync(af, jl([{ cwd: s.dir, sessionId: s.id, isSidechain: true, agentId: A, type: 'assistant', timestamp: at(12), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_B', name: 'Agent', input: { description: 'inner', subagent_type: 'Explore', prompt: 'p' } }] } }]));
  fs.writeFileSync(path.join(s.sb, `agent-${B}.jsonl`), jl([{ cwd: s.dir, sessionId: s.id, isSidechain: true, agentId: B, type: 'user', timestamp: at(12), message: { role: 'user', content: 'inner' } }]));
  fs.writeFileSync(path.join(s.sb, `agent-${B}.meta.json`), JSON.stringify({ agentType: 'Explore', description: 'inner', toolUseId: 'toolu_B', parentAgentId: A }));
  const interim = `<task-notification>\n<task-id>${A}</task-id>\n<tool-use-id>toolu_A</tool-use-id>\n<status>completed</status>\n<summary>Agent "outer" finished – waiting on its own background work</summary>\n<note>It still has background work running.</note>\n</task-notification>`;
  s.queue(50, interim);
  const a = s.bg(true).bg.find((x) => x.anchor === 'toolu_A');
  assert.equal(a.kind, 'subagent');
  assert.equal(a.view, A, 'its view opens its thread by agentId');
  assert.equal(a.state, 'waiting');
  assert.equal(a.parentKey, null);
  assert.equal(a.key, `claude:${s.id}:${A}`);
  // the nested one, seen from the outer sub-agent's own entries (its thread)
  const inner = claudeSessionBg(chat.chatEntries(fromClaudeTranscript(fs.readFileSync(af, 'utf8'), { sidechain: true }).events), { transcriptPath: s.transcript, signals: [], live: true }).bg[0];
  assert.equal(inner.view, B);
  assert.equal(inner.parentKey, `claude:${s.id}:${A}`);
});

test('D15: a history entry that has ended gets its cards from the adapter – never live, none for a running one', () => {
  const s = session();
  s.calls(10, [monCall('toolu_H1'), { type: 'tool_use', id: 'toolu_H2', name: 'CronCreate', input: { cron: '*/5 * * * *', recurring: true, prompt: 'tick' } }]);
  s.result(11, 'toolu_H1', started('bhis00001'), startedText('bhis00001'));
  s.result(12, 'toolu_H2', { id: 'ee55ff66', humanSchedule: 'Every 5 minutes', recurring: true, durable: false, maxAgeMs: 2592000000 });
  s.fire(300, 'ee55ff66', 'tick');
  const bg = ADAPTERS.claude.bg.history({ sessionId: s.id, status: 'success' }, []);
  const by = Object.fromEntries(bg.map((x) => [x.kind, x]));
  assert.equal(by.monitor.state, 'done', 'its limit passed an hour ago');
  assert.equal(by.cron.state, 'stopped', 'session-only, the session ended');
  assert.equal(by.cron.fires, 1);
  assert.ok(!bg.some((x) => x.state === 'unknown' || x.state === 'running'));
  // without a transcript: the entry's own stream (no notices) – a finished foreground call is done, never unknown
  const ev = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_F', name: 'Agent', input: { description: 'fg', subagent_type: 'Explore', prompt: 'p' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_F', content: 'done' }] } },
  ];
  const fg = ADAPTERS.claude.bg.history({ sessionId: null, status: 'success' }, ev);
  assert.deepEqual(fg.map((x) => x.state), ['done']);
  // Hermes / Antigravity: a history entry without a session of theirs → none
  assert.deepEqual(ADAPTERS.hermes.bg.history({ sessionId: null }, []), []);
  assert.deepEqual(ADAPTERS.antigravity.bg.history({ sessionId: null }), []);
});

test('4: an Antigravity chat\'s bg reads its conversation\'s signals (chat.js passes none) – no conversation: empty', () => {
  const r = ADAPTERS.antigravity.bg.session([], { sessionId: ['not-a-conversation'], live: false, chat: true });
  assert.deepEqual(r.bg, []);
  assert.equal(typeof ADAPTERS.antigravity.bg.chatView, 'function');
  assert.equal(ADAPTERS.antigravity.bg.chatView(tmp, 'nope', 'shell:x').ok, false);
});
