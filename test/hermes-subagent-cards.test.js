// Hermes sub-agents (delegate_task) in Messages – cards per task, their state, the read-only view of one.
// A temporary HERMES_HOME with a synthetic state.db (Hermes's table and column names, only what domek.sh reads);
// never the real ~/.hermes and never a real hermes. The database parts are skipped without the sqlite3 CLI.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-hermes-sub-')));
const home = path.join(tmp, 'hermes-home');
fs.mkdirSync(path.join(home, 'terminal-sessions'), { recursive: true });
process.env.HERMES_HOME = home;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
delete process.env.CCS_SQLITE3_BIN;
delete process.env.ZENOBOT_SQLITE3_BIN;
delete process.env.ZENOBLUE_SQLITE3_BIN;

const { delegateGoals, delegateAgent, hermesSubagentStates, subagentQueries } = await import('../src/agents/hermes-subagents.js');
const { breadcrumbName, hermesSessionMessages, hermesSubagentThread, hermesEntries } = await import('../src/agents/hermes-live.js');
const { chatEntries } = await import('../src/sessions/chat.js');

let hasSqlite = false;
try {
  execFileSync('sqlite3', ['-version'], { stdio: 'ignore' });
  hasSqlite = true;
} catch {}
const noSqlite = hasSqlite ? false : 'sqlite3 not installed';

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const PARENT = 'local-parent0001';
const NOW = Date.now() / 1000;
const call = (id, args, name = 'delegate_task') => JSON.stringify([{ id, call_id: id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]);
const prompt = (goal) => `CONTEXT:\nwe are in a repo\n\nTASK:\n${goal}`;
const GOALS = ['Research the competitors and write a report', 'Audit the attack surface of the repo', 'Collect known vulnerabilities of the stack'];
const q = (v) => (v == null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

function makeDb({ optional = true, sessions = [], messages = [], resumable = [], delegations = [] }) {
  const db = path.join(home, 'state.db');
  fs.rmSync(db, { force: true });
  fs.rmSync(`${db}-wal`, { force: true });
  fs.rmSync(`${db}-shm`, { force: true });
  const sql = [
    'PRAGMA journal_mode=WAL;',
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, end_reason TEXT, message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0, last_activity_at REAL, cwd TEXT, title TEXT, model TEXT);',
    'CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1);',
    ...(optional
      ? [
          'CREATE TABLE resumable_subagents (subagent_id TEXT PRIMARY KEY, state TEXT NOT NULL, record_json TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL);',
          'CREATE TABLE async_delegations (delegation_id TEXT PRIMARY KEY, origin_session TEXT NOT NULL, parent_session_id TEXT, state TEXT NOT NULL, dispatched_at REAL NOT NULL, completed_at REAL, updated_at REAL NOT NULL, result_json TEXT);',
        ]
      : []),
    ...sessions.map((s) => `INSERT INTO sessions (id, source, parent_session_id, started_at, ended_at, end_reason, tool_call_count, last_activity_at, cwd) VALUES (${q(s.id)}, ${q(s.source || 'subagent')}, ${q(s.parent ?? null)}, ${s.started}, ${q(s.ended ?? null)}, ${q(s.ended ? s.end_reason || 'agent_close' : null)}, ${s.tools ?? 0}, ${q(s.activity ?? null)}, ${q(tmp)});`),
    ...messages.map((m) => `INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp) VALUES (${q(m.sid)}, ${q(m.role)}, ${q(m.content ?? '')}, ${q(m.tool_call_id)}, ${q(m.tool_calls)}, ${q(m.tool_name)}, ${m.ts});`),
    ...resumable.map((r) => `INSERT INTO resumable_subagents VALUES (${q(r.id)}, ${q(r.state || 'completed')}, ${q(JSON.stringify(r.record))}, ${NOW}, ${NOW});`),
    ...delegations.map((d) => `INSERT INTO async_delegations VALUES (${q(d.id)}, 'x', ${q(d.parent)}, ${q(d.state)}, ${NOW}, NULL, ${NOW}, ${q(d.result)});`),
  ].join('\n');
  execFileSync('sqlite3', [db], { input: sql });
}

let ttyN = 0;
/** A "PTY" whose Hermes session is `sid` (the breadcrumb Hermes writes) – no real terminal needed. */
function info(sid) {
  const tty = `/dev/ttysfake${++ttyN}`;
  fs.writeFileSync(path.join(home, 'terminal-sessions', breadcrumbName(tty)), JSON.stringify({ session_id: sid, cwd: tmp, ts: Date.now() / 1000 }));
  return { tty, startedAt: Date.now() - 1000, agent: 'hermes' };
}

/** A background batch of 3: dispatched at once (a long, cut tool row), two sub-agents closed, one still working. */
function backgroundBatch({ optional = true, extraUser = false, age = 120 } = {}) {
  const t0 = NOW - age;
  const last = Math.min(NOW - 5, t0 + 100); // the working one's last move (an old batch: long ago)
  const dispatched = JSON.stringify({ status: 'dispatched', mode: 'background', count: 3, delegation_id: 'deleg_abc', goals: GOALS, note: 'x'.repeat(5000) });
  const kids = [
    { id: '20261206_204303_aaa001', parent: PARENT, started: t0 + 0.4, ended: t0 + 60, tools: 12 },
    { id: '20261206_204303_aaa002', parent: PARENT, started: t0 + 0.6, ended: t0 + 80, tools: 30 },
    { id: '20261206_204304_aaa003', parent: PARENT, started: t0 + 0.8, tools: 7, activity: last },
  ];
  makeDb({
    optional,
    sessions: [{ id: PARENT, source: 'local', started: t0 - 100 }, ...kids],
    messages: [
      { sid: PARENT, role: 'user', content: 'audit the project', ts: t0 - 10 },
      { sid: PARENT, role: 'assistant', content: '', tool_calls: call('call-bg', { tasks: GOALS.map((goal) => ({ goal, context: 'ctx' })) }), ts: t0 },
      { sid: PARENT, role: 'tool', content: dispatched, tool_call_id: 'call-bg', tool_name: 'delegate_task', ts: t0 + 1 },
      { sid: PARENT, role: 'assistant', content: 'Three subagents work in the background – keep chatting.', ts: t0 + 2 },
      ...(extraUser ? [{ sid: PARENT, role: 'user', content: 'and meanwhile?', ts: t0 + 3 }] : []),
      // the sub-agents' own rows, started in another order than their tasks (the goal links them)
      { sid: kids[0].id, role: 'user', content: prompt(GOALS[1]), ts: t0 + 1 },
      { sid: kids[0].id, role: 'assistant', content: 'Reading the code.', tool_calls: call('k1', { command: 'ls' }, 'terminal'), ts: t0 + 2 },
      { sid: kids[0].id, role: 'tool', content: '{"output": "src"}', tool_call_id: 'k1', tool_name: 'terminal', ts: t0 + 3 },
      { sid: kids[0].id, role: 'assistant', content: 'Audit written.', ts: t0 + 59 },
      { sid: kids[1].id, role: 'user', content: prompt(GOALS[0]), ts: t0 + 1 },
      { sid: kids[2].id, role: 'user', content: prompt(GOALS[2]), ts: t0 + 1 },
      { sid: kids[2].id, role: 'assistant', content: '', tool_calls: call('k3', { query: 'cve' }, 'web_search'), ts: last },
    ],
    resumable: optional ? [{ id: 'sa-1-11111111', record: { session_id: kids[0].id, delegation_id: 'deleg_abc', outcome: 'completed' } }] : [],
    delegations: optional ? [{ id: 'deleg_abc', parent: PARENT, state: 'running', result: null }] : [],
  });
  return kids;
}

test('delegateGoals / delegateAgent: one card per task of a batch, the single-goal shape too', () => {
  assert.deepEqual(delegateGoals({ goal: ' one thing ' }), ['one thing']);
  assert.deepEqual(delegateGoals(JSON.stringify({ tasks: [{ goal: 'a' }, { goal: '' }, { goal: 'b' }] })), ['a', 'b']);
  assert.deepEqual(delegateGoals({}), []);
  const a = delegateAgent('c1', { tasks: [{ goal: 'a' }, { goal: 'b' }] });
  assert.equal(a.hermes, true);
  assert.deepEqual(a.tasks.map((t) => [t.id, t.type, t.description]), [['c1#0', 'task 1/2', 'a'], ['c1#1', 'task 2/2', 'b']]);
  const one = delegateAgent('c2', { goal: 'only' });
  assert.equal(one.id, 'c2');
  assert.equal(one.tasks, undefined);
  assert.equal(delegateAgent('c3', {}), null);
  assert.throws(() => subagentQueries("x' OR 1=1 --"), /invalid/);
});

test('chatEntries: a delegate_task call is a sub-agent card (background marked from its tool row)', () => {
  const rows = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: '', tool_calls: call('cA', { tasks: [{ goal: 'x' }, { goal: 'y' }] }) },
    { role: 'tool', content: '{"status": "dispatched", "mode": "background", "count": 2}', tool_call_id: 'cA', tool_name: 'delegate_task' },
    { role: 'assistant', content: '', tool_calls: call('cB', { command: 'ls' }, 'terminal') },
  ];
  const { entries } = hermesEntries(rows);
  const card = entries.find((e) => e.agent);
  assert.equal(card.name, 'delegate_task');
  assert.equal(card.agent.tasks.length, 2);
  assert.equal(card.agent.background, true);
  assert.equal(entries.filter((e) => e.type === 'tool' && !e.agent).length, 1);
  // without server states nothing claims "done" for a background batch: the card's fallback stays running
  assert.equal(card.ok, true);
});

test('a live background batch: cards linked by goal / Hermes record, states, the view of one sub-agent', { skip: noSqlite }, async () => {
  const kids = backgroundBatch();
  const inf = info(PARENT);
  // two callers at once on one terminal (the Inbox poll + a viewer): both get the linked cards
  const [r, r2] = await Promise.all([hermesSessionMessages(inf, 0), hermesSessionMessages(inf, 0)]);
  assert.equal(r2.subagents.length, 3);
  assert.ok(r2.subagents.every((s) => s.agentId));
  assert.equal(r.source, 'hermes');
  assert.equal(r.subagents.length, 3);
  const by = new Map(r.subagents.map((s) => [s.id, s]));
  assert.equal(by.get('call-bg#0').agentId, kids[1].id); // the goal at the end of its prompt
  assert.equal(by.get('call-bg#1').agentId, kids[0].id); // resumable_subagents sa-1 + delegation id
  assert.equal(by.get('call-bg#2').agentId, kids[2].id);
  assert.deepEqual(r.subagents.map((s) => s.state), ['done', 'done', 'running']);
  assert.ok(r.subagents.every((s) => s.background));
  assert.equal(by.get('call-bg#1').steps, 12);
  assert.equal(by.get('call-bg#2').endedAt, null);
  assert.ok(by.get('call-bg#0').startedAt && by.get('call-bg#0').endedAt);
  assert.match(by.get('call-bg#0').description, /competitors/);

  const v = await hermesSubagentThread(inf, kids[0].id);
  assert.equal(v.ok, true, v.error);
  assert.equal(v.id, 'call-bg#1');
  assert.equal(v.state, 'done');
  assert.equal(v.entries[0].role, 'user');
  assert.match(v.entries[0].text, /TASK:\nAudit the attack surface/);
  assert.ok(v.entries.some((e) => e.type === 'tool' && e.name === 'terminal' && e.ok === true));
  assert.equal(v.entries.at(-1).text, 'Audit written.');
  const w = await hermesSubagentThread(inf, kids[2].id);
  assert.equal(w.state, 'running');
  assert.equal(w.working, true);

  // only sub-agents of this PTY's own session – not the session itself, not another one, not garbage
  assert.equal((await hermesSubagentThread(inf, PARENT)).ok, false);
  assert.equal((await hermesSubagentThread(inf, "x' OR 1=1 --")).ok, false);
  assert.equal((await hermesSubagentThread(info('local-other0001'), kids[0].id)).ok, false);
});

test('the batch finishes: Hermes statuses (async_delegations) win – a failed task is an error', { skip: noSqlite }, async () => {
  const kids = backgroundBatch();
  // the third one ends; the delegation reports task 2 as an error
  execFileSync('sqlite3', [path.join(home, 'state.db')], {
    input: `UPDATE sessions SET ended_at = ${NOW}, end_reason = 'agent_close' WHERE id = '${kids[2].id}'; UPDATE async_delegations SET state = 'completed', result_json = '${JSON.stringify({ results: [{ task_index: 0, status: 'completed' }, { task_index: 1, status: 'completed' }, { task_index: 2, status: 'error' }] })}';`,
  });
  const r = await hermesSessionMessages(info(PARENT), 0);
  assert.deepEqual(r.subagents.map((s) => s.state), ['done', 'done', 'error']);
});

test('an older Hermes without the optional tables: still linked (goals), no error; a stale open one is unknown', { skip: noSqlite }, async () => {
  const kids = backgroundBatch({ optional: false, age: 7200 });
  const r = await hermesSessionMessages(info(PARENT), 0);
  assert.equal(r.source, 'hermes');
  assert.deepEqual(r.subagents.map((s) => s.agentId), [kids[1].id, kids[0].id, kids[2].id]);
  // 135 e4 (rule 4, D6): the terminal lives, the sub-agent has been quiet for 2 h – nobody knows (was: stopped)
  assert.deepEqual(r.subagents.map((s) => s.state), ['done', 'done', 'unknown']);
  assert.deepEqual(r.bg.map((t) => t.state), ['done', 'done', 'unknown']);
});

test('foreground calls: a spilled result, a single goal, two calls in one session; unmatched → card without a view', { skip: noSqlite }, async () => {
  const t0 = NOW - 600;
  const spilled = `<persisted-output>\nThis tool result was too large (113,446 characters).\nPreview (first 1500 chars):\n{"results": [{"task_index": 0, "status": "completed", "summary": "ok"}, {"task_index": 1, "status": "interrupted"`;
  makeDb({
    sessions: [
      { id: PARENT, source: 'local', started: t0 - 100 },
      { id: 'sub_fg_0001', parent: PARENT, started: t0 + 1, ended: t0 + 50, tools: 3 },
      { id: 'sub_fg_0002', parent: PARENT, started: t0 + 1.1, ended: t0 + 40, tools: 4 },
      { id: 'sub_fg_0003', parent: PARENT, started: t0 + 201, ended: t0 + 260, tools: 9 },
      // a compression continuation of the parent is no sub-agent
      { id: 'local-cont0001', source: 'local', parent: PARENT, started: t0 + 202 },
    ],
    messages: [
      { sid: PARENT, role: 'user', content: 'go', ts: t0 },
      { sid: PARENT, role: 'assistant', content: '', tool_calls: call('fg1', { tasks: [{ goal: 'first job' }, { goal: 'second job' }] }), ts: t0 + 0.5 },
      { sid: 'sub_fg_0001', role: 'user', content: 'no recognizable prompt', ts: t0 + 1 },
      { sid: 'sub_fg_0002', role: 'user', content: 'neither', ts: t0 + 1.1 },
      { sid: PARENT, role: 'tool', content: spilled, tool_call_id: 'fg1', tool_name: 'delegate_task', ts: t0 + 60 },
      { sid: PARENT, role: 'assistant', content: '', tool_calls: call('fg2', { goal: 'third job' }), ts: t0 + 200 },
      { sid: 'sub_fg_0003', role: 'user', content: prompt('third job'), ts: t0 + 201 },
      { sid: PARENT, role: 'tool', content: '{"results": [{"task_index": 0, "status": "completed"}]}', tool_call_id: 'fg2', tool_name: 'delegate_task', ts: t0 + 261 },
      { sid: PARENT, role: 'assistant', content: '', tool_calls: call('fg3', { tasks: [{ goal: 'x' }, { goal: 'y' }] }), ts: t0 + 300 },
      { sid: PARENT, role: 'tool', content: '{"error": "budget"}', tool_call_id: 'fg3', tool_name: 'delegate_task', ts: t0 + 301 },
      { sid: PARENT, role: 'assistant', content: 'done', ts: t0 + 302 },
    ],
  });
  const r = await hermesSessionMessages(info(PARENT), 0);
  const s = r.subagents.map((x) => [x.id, x.agentId, x.state, x.background]);
  assert.deepEqual(s, [
    ['fg1#0', 'sub_fg_0001', 'done', false], // start order (same count), status from the spilled preview
    ['fg1#1', 'sub_fg_0002', 'stopped', false], // "interrupted"
    ['fg2', 'sub_fg_0003', 'done', false],
    ['fg3#0', null, 'error', false], // nothing started: a failed call
    ['fg3#1', null, 'error', false],
  ]);
});

test('no sub-agents: no queries, an empty list', { skip: noSqlite }, async () => {
  makeDb({ sessions: [{ id: PARENT, source: 'local', started: NOW }], messages: [{ sid: PARENT, role: 'user', content: 'hi', ts: NOW }, { sid: PARENT, role: 'assistant', content: 'hello', ts: NOW }] });
  const r = await hermesSessionMessages(info(PARENT), 0);
  assert.deepEqual(r.subagents, []);
  assert.deepEqual(hermesSubagentStates(chatEntries([]), null), []);
});

let sqliteMod = null;
try {
  sqliteMod = (await import('node:module')).createRequire(import.meta.url)('node:sqlite');
} catch {}
test('a Hermes session from history (external, node:sqlite): the same cards and the view of a sub-agent', { skip: noSqlite || (!sqliteMod && 'node:sqlite not available') }, async () => {
  const { externalSession, externalSubagent } = await import('../src/sessions/external.js');
  const kids = backgroundBatch();
  const r = externalSession(tmp, 'hermes', PARENT, 0);
  assert.equal(r.ok, true, r.error);
  const card = r.entries.find((e) => e.agent);
  assert.equal(card.agent.tasks.length, 3);
  assert.equal(card.agent.background, true);
  assert.deepEqual(r.subagents.map((s) => s.agentId), [kids[1].id, kids[0].id, kids[2].id]);
  assert.deepEqual(r.subagents.map((s) => s.state), ['done', 'done', 'running']);
  const v = externalSubagent(tmp, PARENT, kids[0].id);
  assert.equal(v.ok, true, v.error);
  assert.equal(v.id, 'call-bg#1');
  assert.equal(v.entries.at(-1).text, 'Audit written.');
  assert.equal(externalSubagent(tmp, PARENT, PARENT).ok, false);
  assert.equal(externalSubagent(tmp, PARENT, 'local-other0001').ok, false);
  assert.equal(externalSubagent(path.join(tmp, 'elsewhere'), PARENT, kids[0].id).ok, false);
});
