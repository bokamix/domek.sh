// sub-agents of a Claude Code session in Messages – cards' state, the read-only thread, the endpoints' checks.
// Synthetic transcripts in the format Claude Code 2.1.x writes (never real ones): <session>.jsonl with Agent tool calls,
// <session>/subagents/agent-<id>.jsonl (isSidechain lines) + agent-<id>.meta.json (toolUseId, requestShape, finished).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-sub-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude'); // never started here
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const { fromClaudeTranscript } = await import('../src/sessions/session.js');
const chat = await import('../src/sessions/chat.js');
const ext = await import('../src/sessions/external.js');
const sub = await import('../src/agents/subagents.js');
const data = await import('../src/appdata.js');
const { saveConfig } = await import('../src/core/config.js');
const { runFile, readJson } = await import('../src/core/store.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const FG = 'a1111111111111111';
const BG = 'a2222222222222222';
const KL = 'a3333333333333333';
const NS = 'a4444444444444444';
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const jl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  return dir;
}

/** A session that started three sub-agents: foreground (done), background (running, with a nested one), background (killed). */
function makeSession(dir, id = randomUUID()) {
  const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', ext.encodeClaudeDir(dir));
  fs.mkdirSync(path.join(folder, id, 'subagents'), { recursive: true });
  const base = { cwd: dir, sessionId: id, version: '2.1.330', gitBranch: 'main', isSidechain: false, userType: 'external' };
  const notice = (tu, agentId, status) => `<task-notification>\n<task-id>${agentId}</task-id>\n<tool-use-id>${tu}</tool-use-id>\n<output-file>/tmp/x/${agentId}.output</output-file>\n<status>${status}</status>\n<summary>Agent "x" ${status}</summary>\n</task-notification>`;
  fs.writeFileSync(
    path.join(folder, `${id}.jsonl`),
    jl([
      { ...base, type: 'user', timestamp: iso(600_000), message: { role: 'user', content: 'split the work' } },
      {
        ...base,
        type: 'assistant',
        timestamp: iso(590_000),
        message: {
          model: 'claude-opus-5-5',
          role: 'assistant',
          content: [
            { type: 'text', text: 'Delegating.' },
            { type: 'tool_use', id: 'toolu_FG', name: 'Agent', input: { description: 'Find the config', subagent_type: 'Explore', prompt: 'Where is the config read?' } },
            { type: 'tool_use', id: 'toolu_BG', name: 'Agent', input: { description: 'Write the docs', subagent_type: 'general-purpose', prompt: 'Write docs', run_in_background: true } },
            { type: 'tool_use', id: 'toolu_KL', name: 'Task', input: { description: 'Old task', subagent_type: 'general-purpose', prompt: 'x', run_in_background: true } },
          ],
        },
      },
      { ...base, type: 'user', timestamp: iso(589_000), toolUseResult: { isAsync: true, status: 'async_launched', agentId: BG }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_BG', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] } },
      { ...base, type: 'user', timestamp: iso(589_000), toolUseResult: { isAsync: true, status: 'async_launched', agentId: KL }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_KL', content: 'Async agent launched successfully.' }] } },
      { ...base, type: 'user', timestamp: iso(500_000), toolUseResult: { status: 'completed', agentId: FG, totalToolUseCount: 3 }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_FG', content: [{ type: 'text', text: 'report delivered' }] }] } },
      { type: 'queue-operation', operation: 'enqueue', timestamp: iso(400_000), sessionId: id, content: notice('toolu_KL', KL, 'killed') },
      { ...base, type: 'user', timestamp: iso(399_000), origin: { kind: 'task-notification' }, message: { role: 'user', content: notice('toolu_KL', KL, 'killed') } },
      { ...base, type: 'assistant', timestamp: iso(398_000), message: { role: 'assistant', content: [{ type: 'text', text: 'Config found; docs on the way.' }] } },
    ]),
  );
  const sb = path.join(folder, id, 'subagents');
  const side = (agentId) => ({ cwd: dir, sessionId: id, isSidechain: true, agentId, version: '2.1.330' });
  const meta = (agentId, m) => fs.writeFileSync(path.join(sb, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'x', isBuiltIn: false, spawnDepth: 1, requestNonInteractive: true, model: 'claude-opus-5-5', ...m }));
  // foreground, finished: 3 tool calls, the last one the hand-back with the report
  fs.writeFileSync(
    path.join(sb, `agent-${FG}.jsonl`),
    jl([
      { ...side(FG), parentUuid: null, type: 'user', timestamp: iso(588_000), message: { role: 'user', content: 'Where is the config read?' } },
      { ...side(FG), type: 'attachment', attachment: { type: 'date', content: 'x' } },
      { ...side(FG), type: 'assistant', timestamp: iso(587_000), message: { role: 'assistant', content: [{ type: 'text', text: 'Searching.' }, { type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'loadConfig' } }] } },
      { ...side(FG), type: 'user', timestamp: iso(586_000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'src/config.js' }] } },
      { ...side(FG), type: 'assistant', timestamp: iso(585_000), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'src/config.js' } }] } },
      { ...side(FG), type: 'user', timestamp: iso(584_000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'code' }] } },
      { ...side(FG), type: 'assistant', timestamp: iso(501_000), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't3', name: 'SubagentHandback', input: { message: 'Config is read in src/config.js.' } }] } },
    ]),
  );
  meta(FG, { agentType: 'Explore', isBuiltIn: true, description: 'Find the config', toolUseId: 'toolu_FG', requestShape: 'foreground', finished: true });
  // background, still working (no notice, no finished): one Bash call and a nested sub-agent
  fs.writeFileSync(
    path.join(sb, `agent-${BG}.jsonl`),
    jl([
      { ...side(BG), parentUuid: null, type: 'user', timestamp: iso(588_000), message: { role: 'user', content: 'Write docs' } },
      { ...side(BG), type: 'assistant', timestamp: iso(60_000), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test' } }] } },
      { ...side(BG), type: 'user', timestamp: iso(59_000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'ok' }] } },
      { ...side(BG), type: 'assistant', timestamp: iso(30_000), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_NS', name: 'Agent', input: { description: 'Check links', subagent_type: 'Explore', prompt: 'check' } }] } },
    ]),
  );
  meta(BG, { agentType: 'general-purpose', description: 'Write the docs', toolUseId: 'toolu_BG', requestShape: 'background' });
  fs.writeFileSync(path.join(sb, `agent-${NS}.jsonl`), jl([{ ...side(NS), parentUuid: null, type: 'user', timestamp: iso(29_000), message: { role: 'user', content: 'check' } }]));
  meta(NS, { agentType: 'Explore', description: 'Check links', toolUseId: 'toolu_NS', requestShape: 'foreground', spawnDepth: 2, parentAgentId: BG });
  // background, killed: a notice, never "finished"; its file has not moved for hours
  fs.writeFileSync(path.join(sb, `agent-${KL}.jsonl`), jl([{ ...side(KL), parentUuid: null, type: 'user', timestamp: iso(588_000), message: { role: 'user', content: 'x' } }, { ...side(KL), type: 'user', timestamp: iso(400_000), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }]));
  meta(KL, { agentType: 'general-purpose', description: 'Old task', toolUseId: 'toolu_KL', requestShape: 'background' });
  const old = new Date(Date.now() - 3 * 3600e3);
  fs.utimesSync(path.join(sb, `agent-${KL}.jsonl`), old, old);
  return { id, folder, sb, transcript: path.join(folder, `${id}.jsonl`) };
}

test('transcript: notices from queue-operation / notification lines, never a prompt bubble; background calls marked', () => {
  const dir = project();
  const s = makeSession(dir);
  const t = fromClaudeTranscript(fs.readFileSync(s.transcript, 'utf8'));
  assert.deepEqual(t.notices, { toolu_KL: 'killed' });
  assert.deepEqual(t.prompts, ['split the work']);
  const entries = chat.chatEntries(t.events);
  assert.equal(entries.filter((e) => e.role === 'user').length, 1);
  const cards = entries.filter((e) => e.agent);
  assert.deepEqual(
    cards.map((e) => [e.agent.id, e.agent.type, e.agent.description, !!e.agent.background, e.ok]),
    [
      ['toolu_FG', 'Explore', 'Find the config', false, true],
      ['toolu_BG', 'general-purpose', 'Write the docs', true, true],
      ['toolu_KL', 'general-purpose', 'Old task', true, true],
    ],
  );
  // a sub-agent's own file: kept only with { sidechain: true }; the hand-back is its last answer
  const f = fs.readFileSync(path.join(s.sb, `agent-${FG}.jsonl`), 'utf8');
  assert.equal(fromClaudeTranscript(f).events.length, 0);
  const th = chat.chatEntries(fromClaudeTranscript(f, { sidechain: true }).events);
  assert.deepEqual(th[0], { role: 'user', text: 'Where is the config read?' });
  assert.deepEqual(th.at(-1), { role: 'assistant', text: 'Config is read in src/config.js.' });
  assert.equal(th.filter((e) => e.type === 'tool').length, 2);
});

test('states: foreground done, background running, killed stopped – and a change while the parent file stays the same', () => {
  const dir = project();
  const s = makeSession(dir);
  const t = fromClaudeTranscript(fs.readFileSync(s.transcript, 'utf8'));
  const entries = chat.chatEntries(t.events);
  const st = sub.subagentStates(entries, { transcriptPath: s.transcript, signals: t.bgSignals,live: true });
  const by = Object.fromEntries(st.map((x) => [x.id, x]));
  assert.equal(by.toolu_FG.state, 'done');
  assert.equal(by.toolu_FG.agentId, FG);
  assert.equal(by.toolu_FG.steps, 3);
  assert.ok(by.toolu_FG.startedAt && by.toolu_FG.endedAt);
  assert.equal(by.toolu_BG.state, 'running');
  assert.equal(by.toolu_BG.background, true);
  assert.equal(by.toolu_BG.steps, 2);
  assert.equal(by.toolu_BG.endedAt, null);
  assert.equal(by.toolu_KL.state, 'stopped'); // killed: a notice, no "finished"
  // without the notice an old, unfinished one is not "running" either
  assert.equal(sub.subagentStates(entries, { transcriptPath: s.transcript, signals: [], live: true }).find((x) => x.id === 'toolu_KL').state, 'stopped');
  // the background one moves on (its own file only) and finishes: the parent's transcript is untouched
  const f = path.join(s.sb, `agent-${BG}.jsonl`);
  fs.appendFileSync(f, jl([{ type: 'assistant', isSidechain: true, agentId: BG, timestamp: iso(0), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'b9', name: 'SubagentHandback', input: { message: 'Docs written.' } }] } }]));
  let bg = sub.subagentStates(entries, { transcriptPath: s.transcript, signals: t.bgSignals,live: true }).find((x) => x.id === 'toolu_BG');
  assert.equal(bg.steps, 3);
  assert.equal(bg.state, 'running');
  const m = path.join(s.sb, `agent-${BG}.meta.json`);
  fs.writeFileSync(m, JSON.stringify({ ...JSON.parse(fs.readFileSync(m, 'utf8')), finished: true }));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(m, later, later); // a new mtime – the meta cache sees the change
  bg = sub.subagentStates(entries, { transcriptPath: s.transcript, signals: t.bgSignals,live: true }).find((x) => x.id === 'toolu_BG');
  assert.equal(bg.state, 'done');
  assert.ok(bg.endedAt);
  // no transcript folder at all (an old chat): the call alone decides
  const bare = sub.subagentStates(entries, { transcriptPath: null, notices: {}, live: false });
  assert.deepEqual(bare.map((x) => [x.state, x.agentId]), [['done', null], ['stopped', null], ['stopped', null]]);
});

test('109: an interim "completed" notice (waiting on its own background work) keeps the card running; the final one ends it', () => {
  const dir = project();
  const s = makeSession(dir);
  const interimNotice = `<task-notification>\n<task-id>${BG}</task-id>\n<tool-use-id>toolu_BG</tool-use-id>\n<output-file>/tmp/x/${BG}.output</output-file>\n<status>completed</status>\n<summary>Agent "Write the docs" is waiting on its own background work</summary>\n<note>This agent stopped with background work of its own still running. It may resume on its own when that work finishes; the same task-id notifies again if it does; the result below may be interim.</note>\n<result>tests are running</result>\n</task-notification>`;
  const finalNotice = `<task-notification>\n<task-id>${BG}</task-id>\n<tool-use-id>toolu_BG</tool-use-id>\n<status>completed</status>\n<summary>Agent "Write the docs" completed</summary>\n<result>Docs written.</result>\n</task-notification>`;
  const base = { cwd: dir, sessionId: s.id, version: '2.1.330', isSidechain: false };
  const add = (n, ms) => fs.appendFileSync(s.transcript, jl([{ type: 'queue-operation', operation: 'enqueue', timestamp: iso(ms), sessionId: s.id, content: n }, { ...base, type: 'user', timestamp: iso(ms), origin: { kind: 'task-notification' }, message: { role: 'user', content: n } }]));
  const states = (live) => {
    const t = fromClaudeTranscript(fs.readFileSync(s.transcript, 'utf8'));
    return sub.subagentStates(chat.chatEntries(t.events), { transcriptPath: s.transcript, signals: t.bgSignals,live }).find((x) => x.id === 'toolu_BG');
  };
  add(interimNotice, 2000);
  assert.equal(sub.isInterimNotice(interimNotice), true);
  assert.equal(sub.isInterimNotice(finalNotice), false);
  let bg = states(true);
  assert.equal(bg.state, 'running');
  assert.equal(bg.waiting, true);
  assert.equal(bg.endedAt, null);
  // the other cards are untouched
  const t0 = fromClaudeTranscript(fs.readFileSync(s.transcript, 'utf8'));
  const all = sub.subagentStates(chat.chatEntries(t0.events), { transcriptPath: s.transcript, signals: t0.bgSignals,live: true });
  assert.deepEqual(all.map((x) => [x.id, x.state]), [['toolu_FG', 'done'], ['toolu_BG', 'running'], ['toolu_KL', 'stopped']]);
  // the thread view of that sub-agent says the same
  const th = sub.subagentThread(s.transcript, BG, { parentEntries: chat.chatEntries(t0.events), signals: t0.bgSignals,live: true });
  assert.equal(th.state, 'running');
  assert.equal(th.waiting, true);
  // the final notice for the same id wins
  add(finalNotice, 1000);
  bg = states(true);
  assert.equal(bg.state, 'done');
  assert.equal(bg.waiting, undefined);
  // and a later interim one again (the last notice wins, read incrementally)
  add(interimNotice, 0);
  assert.equal(states(true).state, 'running');
  // a summary alone is enough to see it
  assert.equal(sub.isInterimNotice('<task-notification><status>completed</status><summary>Agent "x" is waiting on its own background work</summary></task-notification>'), true);
});

test('167: interim notice whose report was delivered (SubagentHandback) → done; a waiting one quiet too long → unknown', () => {
  const dir = project();
  const s = makeSession(dir);
  // the shape Claude Code writes (2.1.x): "has not reported yet" (still waiting) and "report was delivered" (done)
  const interim = (result) => `<task-notification>\n<task-id>${BG}</task-id>\n<output-file>/tmp/x/tasks/${BG}.output</output-file>\n<status>completed</status>\n<summary>Agent "Write the docs" is waiting on its own background work</summary>\n<note>This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.</note>\n<result>${result}</result>\n</task-notification>`;
  const waitingN = interim('This agent has not reported yet: it is waiting on its own background work …');
  const deliveredN = interim(`This agent's report was delivered to you as a message from "${BG}" (its SubagentHandback call). Read it there; it is not …`);
  const quotedN = interim(`Notes: the harness says "This agent's report was delivered to you as a message from "${BG}" (its SubagentHandback call)" later.`);
  const base = { cwd: dir, sessionId: s.id, version: '2.1.330', isSidechain: false };
  const add = (n, ms) => fs.appendFileSync(s.transcript, jl([{ type: 'queue-operation', operation: 'enqueue', timestamp: iso(ms), sessionId: s.id, content: n }, { ...base, type: 'user', timestamp: iso(ms), origin: { kind: 'task-notification' }, message: { role: 'user', content: n } }]));
  const card = (live, now = Date.now()) => {
    const t = fromClaudeTranscript(fs.readFileSync(s.transcript, 'utf8'));
    return sub.subagentStates(chat.chatEntries(t.events), { transcriptPath: s.transcript, signals: t.bgSignals, live, now }).find((x) => x.id === 'toolu_BG');
  };
  const later = Date.now() + 121 * 60_000; // the sub-agent's file quiet for 2 h 1 min (WAIT_STALE_LIVE_MS: 2 h)
  // no notice yet: a quiet running one in a live session is "stopped", as before (not unknown)
  assert.equal(card(true, later).state, 'stopped');
  // interim "has not reported yet", fresh file → waiting (109)
  add(waitingN, 3000);
  assert.equal(sub.isInterimNotice(waitingN), true);
  assert.equal(sub.isDeliveredNotice(waitingN), false);
  let c = card(true);
  assert.deepEqual([c.state, c.waiting], ['running', true]);
  // the same waiting card quiet too long: live → unknown (no spinner), not live → stopped; it moves again → waiting
  assert.equal(card(true, later).state, 'unknown');
  assert.equal(card(true, later).waiting, undefined);
  assert.equal(card(false, later).state, 'stopped');
  assert.equal(card(true).state, 'running');
  // the agent's own text quoting the sentence is no delivery – still waiting
  add(quotedN, 2000);
  assert.equal(sub.isDeliveredNotice(quotedN), false);
  assert.deepEqual([card(true).state, card(true).waiting], ['running', true]);
  // the report delivered (its last notice) → done, also live and long after
  add(deliveredN, 1000);
  assert.equal(sub.isInterimNotice(deliveredN), true);
  assert.equal(sub.isDeliveredNotice(deliveredN), true);
  c = card(true);
  assert.deepEqual([c.state, c.waiting], ['done', undefined]);
  assert.ok(c.endedAt);
  assert.equal(card(true, later).state, 'done');
  // a cut-off result ("…" right after the call) is still a delivery
  assert.equal(sub.isDeliveredNotice(`<task-notification><status>completed</status><summary>Agent "x" is waiting on its own background work</summary><result>This agent’s report was delivered to you as a message from "${BG}" (its SubagentHandback call…`), true);
});

test('external session: cards in the answer, the thread of one sub-agent (also nested), ids checked', () => {
  const dir = project();
  const s = makeSession(dir);
  const v = ext.externalSession(dir, 'claude', s.id);
  assert.equal(v.ok, true);
  assert.equal(v.entries.filter((e) => e.role === 'user').length, 1); // no notification bubble
  assert.deepEqual(v.subagents.map((x) => x.id), ['toolu_FG', 'toolu_BG', 'toolu_KL']);
  // the cards' state comes also when only the last turn is asked for (the page merges by id)
  assert.equal(ext.externalSession(dir, 'claude', s.id, v.next).subagents.length, 3);
  const th = ext.externalSubagent(dir, s.id, FG);
  assert.equal(th.ok, true);
  assert.equal(th.state, 'done');
  assert.equal(th.type, 'Explore');
  assert.equal(th.description, 'Find the config');
  assert.equal(th.entries[0].text, 'Where is the config read?');
  assert.equal(th.entries.at(-1).text, 'Config is read in src/config.js.');
  const bg = ext.externalSubagent(dir, s.id, BG);
  assert.equal(bg.ok, true);
  assert.deepEqual(bg.subagents.map((x) => [x.id, x.agentId, x.type]), [['toolu_NS', NS, 'Explore']]);
  const ns = ext.externalSubagent(dir, s.id, NS);
  assert.equal(ns.ok, true);
  assert.equal(ns.description, 'Check links');
  for (const bad of ['../x', `${FG}/../../x`, '', null, 'zzzzzzzz', `${FG}.jsonl`, 'a'.repeat(60)]) assert.equal(ext.externalSubagent(dir, s.id, bad).ok, false, String(bad));
  assert.equal(ext.externalSubagent(dir, s.id, 'abcdef0123456789').ok, false); // well-formed, but no such file
  // another folder's session is not shown through this folder
  assert.equal(ext.externalSubagent(project(), s.id, FG).ok, false);
  assert.equal(ext.externalSubagent(dir, '../../etc', FG).ok, false);
  assert.equal(data.subagentThreadFor(dir, 'ext', s.id, FG).ok, true);
  assert.equal(data.subagentThreadFor(dir, 'nope', s.id, FG).ok, false);
});

test('live terminal session: sessionMessages carries the states, sessionSubagent the thread', async () => {
  const dir = project();
  const s = makeSession(dir);
  const info = { agent: 'claude', sessionId: s.id };
  const r = chat.sessionMessages(info, 0);
  assert.equal(r.source, 'claude');
  assert.deepEqual(r.subagents.map((x) => x.state), ['done', 'running', 'stopped']);
  const th = chat.sessionSubagent(info, BG);
  assert.equal(th.ok, true);
  assert.equal(th.working, true);
  assert.equal(chat.sessionSubagent(null, BG).ok, false);
  // Hermes has its own sub-agents (state.db, a Promise) – a Claude agent id is none of them
  assert.equal((await chat.sessionSubagent({ agent: 'hermes', sessionId: s.id }, BG)).ok, false);
  assert.equal(chat.sessionSubagent(info, '../../x').ok, false);
});

test('chat session: the chat\'s session id finds its sub-agents', () => {
  const dir = project();
  const s = makeSession(dir);
  const c = chat.chatStart(dir);
  assert.equal(c.ok, true);
  assert.equal(chat.chatSubagent(dir, c.chatId, FG).ok, false); // no session id yet
  const f = runFile(dir, c.chatId, 'json');
  fs.writeFileSync(f, JSON.stringify({ ...readJson(f), sessionId: s.id }));
  const th = chat.chatSubagent(dir, c.chatId, FG);
  assert.equal(th.ok, true);
  assert.equal(th.state, 'done');
  assert.equal(chat.chatSubagent(dir, '../x', FG).ok, false);
  assert.equal(data.subagentThreadFor(dir, 'chat', c.chatId, KL).state, 'stopped');
});
