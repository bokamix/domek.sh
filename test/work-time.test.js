// 246 e2: agent working time – turns from the times in the agents' own conversation files: gaps, questions, a turn
// without an end, sub-agents working at once, a branch / a continued run counted once, files read only where they grew.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-work-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');
process.env.CCS_AGY_HOME = path.join(tmp, 'agy');
process.env.CODEX_HOME = path.join(tmp, 'codex');
const { newTurns, feedTurn, mergeSpans, cutSpans, claudeEvent, agyEvent, codexEvent, hermesEvent, workSpans, _resetWorkCache } = await import('../src/sessions/work-time.js');

const MIN = 60e3;
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0);
const at = (m) => T0 + m * MIN;
const iso = (m) => new Date(at(m)).toISOString();
const minutes = (spans) => mergeSpans(spans).map(([a, b]) => [(a - T0) / MIN, (b - T0) / MIN]);
const turns = (events) => minutes(events.reduce((s, [m, k, id]) => feedTurn(s, { t: at(m), k, id }), newTurns()).segs);

// Claude Code lines
let n = 0;
const you = (m, text = 'do it') => ({ type: 'user', timestamp: iso(m), origin: { kind: 'human' }, message: { role: 'user', content: text } });
const says = (m, stop = 'end_turn', tool = null) => ({ type: 'assistant', timestamp: iso(m), message: { id: `msg_${++n}`, role: 'assistant', stop_reason: stop, content: [tool ? { type: 'tool_use', id: `t${n}`, name: tool, input: {} } : { type: 'text', text: 'ok' }] } });
const result = (m) => ({ type: 'user', timestamp: iso(m), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } });
const claudeTurns = (lines) => minutes(lines.reduce((s, l) => feedTurn(s, claudeEvent(l)), newTurns()).segs);
const file = (id, sub = null) => path.join(tmp, 'claude', 'projects', '-p', ...(sub ? [id, 'subagents', `agent-${sub}.jsonl`] : [`${id}.jsonl`]));
const write = (f, lines) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
};
const uuid = (c) => `${c.repeat(8)}-1111-4111-8111-111111111111`;
const session = (id, o = {}) => ({ id, kind: 'session', agent: 'claude', open: false, start: at(0), end: at(600), at: at(600), sessions: [], ...o });
const SINCE = at(-24 * 60);
const work = (records) => workSpans(records, { since: SINCE, now: at(600) });

test('turns: the time between an answer and the next message is not work, however short', () => {
  assert.deepEqual(turns([[0, 'prompt'], [2, 'work'], [3, 'end'], [8, 'prompt'], [9, 'end']]), [[0, 3], [8, 9]]);
});

test('turns: a gap over 10 min inside a turn is left out, one of exactly 10 min counts', () => {
  assert.deepEqual(turns([[0, 'prompt'], [1, 'work'], [11, 'work'], [22, 'work'], [23, 'end']]), [[0, 11], [22, 23]]);
});

test('turns: a turn without an end counts to its last line; nothing, or a message nobody answered, is no time', () => {
  assert.deepEqual(turns([[0, 'prompt'], [1, 'work'], [4, 'work']]), [[0, 4]]);
  assert.deepEqual(turns([[0, 'prompt'], [5, 'prompt'], [6, 'end']]), [[5, 6]]);
  assert.deepEqual(turns([[0, 'prompt']]), []);
  assert.deepEqual(turns([]), []);
});

test('turns: more lines of the answer (same message) belong to it; a background result starts a new turn', () => {
  assert.deepEqual(turns([[0, 'prompt'], [1, 'end', 'a'], [2, 'end', 'a'], [7, 'soft'], [8, 'work', 'b'], [9, 'end', 'c']]), [[0, 2], [7, 9]]);
});

test('spans: overlapping ones merge, cuts take their part out', () => {
  assert.deepEqual(mergeSpans([[5, 9], [0, 3], [2, 4], [9, 10], [12, 12]]), [[0, 4], [5, 10]]);
  assert.deepEqual(mergeSpans(null), []);
  assert.deepEqual(cutSpans([[0, 10], [20, 30]], [[2, 4], [8, 22]]), [[0, 2], [4, 8], [22, 30]]);
  assert.deepEqual(cutSpans([[0, 10]], [[0, 10]]), []);
});

test('Claude Code: a question to you is not work, an interruption ends the turn, copied and unreadable lines are ignored', () => {
  assert.deepEqual(claudeTurns([you(0), says(1, 'tool_use', 'AskUserQuestion'), result(6), says(7)]), [[0, 1], [6, 7]]);
  assert.deepEqual(claudeTurns([you(0), says(1, 'tool_use', 'Bash'), you(3, '[Request interrupted by user]'), you(8), says(9)]), [[0, 3], [8, 9]]);
  assert.deepEqual(claudeTurns([{ ...you(0), forkedFrom: { sessionId: 'x' } }, { type: 'user', message: null }, { type: 'mode' }, null, { ...says(1), timestamp: 'x' }]), []);
});

test('Antigravity, Codex and Hermes lines give the same turns', () => {
  const of = (toEvent, rows) => minutes(rows.reduce((s, r) => feedTurn(s, toEvent(r)), newTurns()).segs);
  const step = (m, type, tool) => ({ type, created_at: iso(m), ...(tool ? { tool_calls: [{}] } : {}) });
  assert.deepEqual(of(agyEvent, [step(0, 'USER_INPUT'), step(1, 'PLANNER_RESPONSE', 1), step(2, 'GENERIC'), step(3, 'PLANNER_RESPONSE'), step(9, 'USER_INPUT')]), [[0, 3]]);
  const ev = (m, type, p) => ({ timestamp: iso(m), type, payload: p });
  assert.deepEqual(of(codexEvent, [ev(0, 'event_msg', { type: 'task_started' }), ev(2, 'response_item', { type: 'function_call' }), ev(3, 'event_msg', { type: 'task_complete' }), ev(8, 'response_item', { type: 'message', role: 'user' })]), [[0, 3]]);
  const row = (m, role, o = {}) => ({ role, timestamp: at(m) / 1000, calls: 0, asks: 0, ...o });
  assert.deepEqual(of(hermesEvent, [row(0, 'user'), row(1, 'assistant', { calls: 1 }), row(2, 'tool'), row(3, 'assistant', { calls: 1, asks: 1 }), row(8, 'tool'), row(9, 'assistant')]), [[0, 3], [8, 9]]);
});

test('workSpans: background agents go on after the answer, several at once count once; before a /clear counts too', async () => {
  _resetWorkCache();
  const [a, old] = [uuid('a'), uuid('b')];
  write(file(old), [you(-60), says(-55)]);
  write(file(a), [you(0), says(2)]);
  write(file(a, 'one'), [you(1), says(5, 'tool_use', 'Bash'), result(12), says(14)]);
  write(file(a, 'two'), [you(1), says(8)]);
  const w = await work([session('s1', { sessions: [old, a] })]);
  assert.deepEqual(minutes(w.get('s1')), [[-60, -55], [0, 14]]);
});

test('workSpans: a branch’s copied history and a continued automation run count once', async () => {
  _resetWorkCache();
  const [p, b, r] = [uuid('c'), uuid('d'), uuid('e')];
  const history = [you(0), says(4)];
  write(file(p), [...history, you(20), says(22)]);
  write(file(b), [...history, you(30), says(33)]);
  write(file(r), [you(40), says(45), you(60), says(61)]);
  const w = await work([
    session('s2-branch', { sessions: [b] }),
    session('s1', { sessions: [p] }),
    { id: 'run', kind: 'task', agent: 'claude', start: at(39), end: at(46), at: at(46), sessions: [r] },
    session('s3', { sessions: [r] }),
    session('s4', { sessions: [r] }), // the same conversation held by a second entry
  ]);
  assert.deepEqual(minutes(w.get('s1')), [[0, 4], [20, 22]]);
  assert.deepEqual(minutes(w.get('s2-branch')), [[30, 33]]);
  assert.deepEqual(minutes(w.get('s3')), [[60, 61]]);
  assert.deepEqual(w.get('s4'), []);
  assert.equal(w.has('run'), false); // a run has its own hours
});

test('workSpans: a grown file goes on where it stopped (half a line, a long line, Polish letters), a rewritten one starts over', async () => {
  _resetWorkCache();
  const id = uuid('f');
  const rec = [session('s', { open: true, end: null, sessions: [id] })];
  const long = { ...result(2), pad: 'zażółć '.repeat(300_000) }; // over one read piece
  const tail = `${JSON.stringify(says(5))}\n`;
  write(file(id), [you(0), says(1, 'tool_use', 'Bash'), long]);
  fs.appendFileSync(file(id), tail.slice(0, 40));
  assert.deepEqual(minutes((await work(rec)).get('s')), [[0, 2]]);
  fs.appendFileSync(file(id), tail.slice(40));
  assert.deepEqual(minutes((await work(rec)).get('s')), [[0, 5]]);
  write(file(id), [you(7), says(8)]);
  assert.deepEqual(minutes((await work(rec)).get('s')), [[7, 8]]);
});

test('workSpans: never talked → [], unreadable → null (not the open time), an old entry is not looked at', async () => {
  _resetWorkCache();
  const w = await work([
    session('quiet', { sessions: [uuid('9')] }),
    session('noid'),
    session('codex', { agent: 'codex', sessions: [uuid('8')] }),
    session('hermes', { agent: 'hermes', sessions: ['20261220_100000_abcdef'] }), // no state.db
    session('old', { end: SINCE - 1, at: SINCE - 1, sessions: [uuid('a')] }),
  ]);
  assert.deepEqual(w.get('quiet'), []);
  for (const k of ['noid', 'codex', 'hermes']) assert.equal(w.get(k), null, k);
  assert.equal(w.has('old'), false);
  assert.equal((await workSpans([], { since: SINCE })).size, 0);
});

test('workSpans: Hermes times come from state.db, its sub-agents included', async (t) => {
  let sqlite = null;
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite');
  } catch {}
  if (!sqlite) return t.skip('no node:sqlite');
  fs.mkdirSync(process.env.HERMES_HOME, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(process.env.HERMES_HOME, 'state.db'));
  db.exec('CREATE TABLE sessions (id TEXT, parent_session_id TEXT); CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, tool_calls TEXT, timestamp REAL)');
  const id = '20261220_100000_abcdef';
  db.prepare('INSERT INTO sessions VALUES (?, NULL), (?, ?)').run(id, 'child', id);
  const put = db.prepare('INSERT INTO messages (session_id, role, tool_calls, timestamp) VALUES (?, ?, ?, ?)');
  for (const [s, role, calls, m] of [[id, 'user', null, 0], [id, 'assistant', '[{"function":{"name":"delegate_task"}}]', 1], ['child', 'user', null, 1], ['child', 'assistant', null, 4], [id, 'tool', null, 4], [id, 'assistant', '[]', 5], ['other', 'user', null, 6], ['other', 'assistant', null, 9]]) put.run(s, role, calls, at(m) / 1000);
  db.close();
  const w = await work([session('h', { agent: 'hermes', sessions: [id] })]);
  assert.deepEqual(minutes(w.get('h')), [[0, 5]]);
});
