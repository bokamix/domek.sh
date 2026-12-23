// Messages for a live Hermes session – its rows in $HERMES_HOME/state.db (read with the sqlite3 CLI), linked to the
// PTY by Hermes's terminal breadcrumb; the clarify question as a card (keys for its terminal panel).
// A temporary HERMES_HOME with a synthetic state.db and a fake `hermes` (writes its breadcrumb, prints a clarify panel);
// never the real ~/.hermes or a real hermes. The PTY part is skipped without node-pty, the database part without sqlite3.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-hermes-live-')));
const home = path.join(tmp, 'hermes-home');
fs.mkdirSync(path.join(home, 'terminal-sessions'), { recursive: true });
process.env.HERMES_HOME = home;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.SHELL = '/bin/sh';
delete process.env.CCS_NO_PTY;
delete process.env.CCS_SQLITE3_BIN;
delete process.env.ZENOBLUE_SQLITE3_BIN;

const { breadcrumbName, liveHermesSession, hermesEntries, clarifyQuestions, hermesSessionMessages } = await import('../src/agents/hermes-live.js');
const { sessionMessages } = await import('../src/sessions/chat.js');
const { loadPty, messagesSource } = await import('../src/sessions/terminal.js');

let hasSqlite = false;
try {
  execFileSync('sqlite3', ['-version'], { stdio: 'ignore' });
  hasSqlite = true;
} catch {}
const noSqlite = hasSqlite ? false : 'sqlite3 not installed';

const kit = (() => {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/renderer/term-kit.js'), 'utf8'), ctx);
  return ctx.window.ccsTermKit;
})();

const keep = setInterval(() => {}, 1000);
const servers = [];
after(async () => {
  clearInterval(keep);
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// ---- a synthetic state.db (only the columns domek.sh reads, Hermes's names) ----
const SID = 'local-fake0001';
const call = (id, name, args) => JSON.stringify([{ id, call_id: id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]);
const CLARIFY = { questions: [{ question: 'What should I show?', choices: ['Top news from Poland', 'What changed since last time', 'One paragraph summary'] }] };
const ROWS = [
  { role: 'user', content: 'what is new today?' },
  { role: 'assistant', content: '', tool_calls: call('c1', 'terminal', { command: 'ls -la' }), reasoning: 'Actually, consider listing first' },
  { role: 'tool', content: '{"output": "a b"}', tool_call_id: 'c1', tool_name: 'terminal' },
  { role: 'assistant', content: 'Here is **the list**:\n\n- a\n- b', reasoning: 'Thought for 2s' },
  { role: 'user', content: 'a dzisiaj' },
  { role: 'assistant', content: '', tool_calls: call('c2', 'clarify', CLARIFY), reasoning: 'ask' },
];
const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
function makeDb(rows, sid = SID) {
  const db = path.join(home, 'state.db');
  const sql = [
    'PRAGMA journal_mode=WAL;',
    'CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, reasoning TEXT, active INTEGER NOT NULL DEFAULT 1);',
    ...rows.map((r) => `INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp, reasoning, active) VALUES (${q(sid)}, ${q(r.role)}, ${q(r.content)}, ${q(r.tool_call_id)}, ${q(r.tool_calls)}, ${q(r.tool_name)}, ${Date.now() / 1000}, ${q(r.reasoning)}, ${r.active ?? 1});`),
  ].join('\n');
  execFileSync('sqlite3', [db], { input: sql });
}
const crumb = (tty, sid, ts) => fs.writeFileSync(path.join(home, 'terminal-sessions', breadcrumbName(tty)), JSON.stringify({ session_id: sid, cwd: tmp, ts }));

test('breadcrumbName follows hermes_cli/terminal_breadcrumbs.py', () => {
  assert.equal(breadcrumbName('/dev/ttys036'), 'tty-dev-ttys036');
  assert.equal(breadcrumbName('/dev/pts/3'), 'tty-dev-pts-3');
});

test('messagesSource: Hermes reads its own conversation now (043)', () => {
  assert.equal(messagesSource({ agent: 'hermes' }), 'hermes');
  assert.equal(messagesSource({ agent: 'claude', sessionId: 'x' }), 'claude');
  assert.equal(messagesSource({ agent: 'shell' }), null);
});

test('liveHermesSession: a breadcrumb only counts when written after the PTY started; then the lease by pid; then --resume', () => {
  const start = Date.now();
  crumb('/dev/ttys901', 'local-old', start / 1000 - 3600); // the same tty, an hour ago (another session)
  assert.equal(liveHermesSession({ tty: '/dev/ttys901', startedAt: start }, home), null, 'stale breadcrumb ignored');
  crumb('/dev/ttys901', 'local-new', start / 1000 + 0.5);
  assert.deepEqual(liveHermesSession({ tty: '/dev/ttys901', startedAt: start }, home), { id: 'local-new', via: 'breadcrumb' });
  fs.mkdirSync(path.join(home, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(home, 'runtime', 'active_sessions.json'), JSON.stringify({ entries: [{ pid: 4242, session_id: 'local-lease', process_start_time: start / 1000 + 1 }, { pid: 77, session_id: 'local-gone', process_start_time: start / 1000 - 999 }] }));
  assert.deepEqual(liveHermesSession({ tty: null, pid: 4242, startedAt: start }, home), { id: 'local-lease', via: 'lease' });
  assert.equal(liveHermesSession({ pid: 77, startedAt: start }, home), null, 'a lease from before the start is not this PTY');
  assert.deepEqual(liveHermesSession({ pid: 77, startedAt: start, sessionId: 'local-cont' }, home), { id: 'local-cont', via: 'resume' });
  fs.rmSync(path.join(home, 'runtime'), { recursive: true });
});

test('hermesEntries: bubbles and folded tools, no reasoning; an unanswered clarify call is the open question', () => {
  const rows = ROWS.map((r, i) => ({ id: i + 1, ...r }));
  const { entries, question } = hermesEntries(rows);
  assert.deepEqual(entries, [
    { role: 'user', text: 'what is new today?' },
    { type: 'tool', name: 'terminal', summary: 'ls -la', ok: true },
    { role: 'assistant', text: 'Here is **the list**:\n\n- a\n- b' },
    { role: 'user', text: 'a dzisiaj' },
  ]);
  // (the open question is the card, not also a tool line)
  assert.ok(!JSON.stringify(entries).includes('Actually'), 'reasoning never shown');
  assert.deepEqual(question, { id: 'c2', questions: [{ question: 'What should I show?', choices: CLARIFY.questions[0].choices, multi: false }] });
  // answered: the tool row closes it
  const done = hermesEntries([...rows, { id: 9, role: 'tool', content: '{"responses": [{"status": "answered"}], "outcome": "submitted"}', tool_call_id: 'c2', tool_name: 'clarify' }]);
  assert.equal(done.question, null);
  assert.deepEqual(done.entries.at(-1), { type: 'tool', name: 'clarify', summary: 'What should I show?', ok: true });
  // a session closed while Hermes asked, resumed later: that call is older than the PTY – no panel, no card
  const stale = hermesEntries(rows.map((r) => ({ ...r, timestamp: 1000 })), 2000);
  assert.equal(stale.question, null);
  assert.equal(hermesEntries(rows.map((r) => ({ ...r, timestamp: 3000 })), 2000).question.id, 'c2');
  assert.equal(hermesEntries(rows.map((r) => ({ ...r, timestamp: 1765000000.25 }))).question.at, 1765000000250, 'the row’s seconds → ms');
  // Hermes keeps 4 choices at most (MAX_CHOICES) – "Other" is the 5th row
  assert.equal(clarifyQuestions({ question: 'x', choices: ['1', '2', '3', '4', '5', '6'] })[0].choices.length, 4);
  // older single-question shape, choices trimmed, open-ended
  assert.deepEqual(clarifyQuestions({ question: 'Name?' }), [{ question: 'Name?', choices: null, multi: false }]);
  assert.deepEqual(clarifyQuestions('{"questions":[{"question":"Pick","choices":[" a ",""],"multi_select":true}]}'), [{ question: 'Pick', choices: ['a'], multi: true }]);
});

test('clarifyKeys: a digit locks a choice, "Other" = the next digit + text + Enter, multi = toggles + Enter, open = text + Enter', () => {
  const Q = [{ choices: ['a', 'b', 'c'], multi: false }];
  assert.deepEqual([...kit.clarifyKeys(Q, [{ pick: 1 }])], ['2']);
  assert.deepEqual([...kit.clarifyKeys(Q, [{ pick: 'other', text: 'neither\nreally' }])], ['4', 'neither really', '\r']);
  assert.equal(kit.clarifyKeys(Q, [{ pick: 'other', text: '  ' }]), null);
  assert.equal(kit.clarifyKeys(Q, [{}]), null);
  const ten = [{ choices: ['1', '2', '3', '4', '5', '6', '7', '8', '9'], multi: false }];
  assert.deepEqual([...kit.clarifyKeys(ten, [{ pick: 'other', text: 'x' }])], ['0', 'x', '\r'], 'the 10th item is 0');
  const batch = [{ choices: ['x', 'y'], multi: true }, { choices: null }];
  assert.deepEqual([...kit.clarifyKeys(batch, [{ picks: [1, 0] }, { text: 'Bob' }])], ['1', '2', '\r', 'Bob', '\r']);
  assert.deepEqual([...kit.clarifyKeys(batch, [{ picks: [], other: true, text: 'z' }, { text: 'Bob' }])], ['3', '\r', 'z', '\r', 'Bob', '\r']);
});

test('hermesSessionMessages: rows from state.db, "working" only once they move, the open question; no sqlite3 → terminal text', { skip: noSqlite }, async () => {
  makeDb(ROWS.slice(0, 4));
  const start = Date.now();
  crumb('/dev/ttys902', SID, start / 1000);
  const info = { agent: 'hermes', tty: '/dev/ttys902', startedAt: start };
  let r = await sessionMessages(info, 0);
  assert.equal(r.ok, true);
  assert.equal(r.source, 'hermes');
  assert.equal(r.found, true);
  assert.equal(r.entries.length, 3);
  assert.equal(r.working, false, 'nothing moved yet');
  assert.equal(r.question, null);
  assert.equal(r.next, 0);
  // the user writes, Hermes asks
  makeDb(ROWS.slice(4));
  r = await hermesSessionMessages(info, r.next);
  assert.equal(r.from, 0);
  assert.equal(r.total, 4, 'the open clarify call is the card, not an entry');
  assert.equal(r.working, true);
  assert.equal(r.question.id, 'c2');
  assert.ok(Math.abs(r.question.at - Date.now()) < 60_000, 'asked at its row’s time, in ms (248: the Inbox’s order)');
  assert.equal(r.question.questions[0].choices.length, 3);
  // a session id that is not this PTY's → nothing of it is shown
  r = await hermesSessionMessages({ agent: 'hermes', tty: '/dev/ttys903', startedAt: start }, 0);
  assert.equal(r.source, 'text');
  // no sqlite3 → the terminal's text
  process.env.CCS_SQLITE3_BIN = path.join(tmp, 'no-such-sqlite3');
  try {
    r = await hermesSessionMessages({ agent: 'hermes', tty: '/dev/ttys902', startedAt: start }, 0);
    assert.equal(r.source, 'text');
  } finally {
    delete process.env.CCS_SQLITE3_BIN;
  }
});

// ---- the live PTY in `domek serve`: a fake hermes writes its breadcrumb for its own tty, like Hermes does ----
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
const tty = execSync('tty', { stdio: ['inherit', 'pipe', 'ignore'] }).toString().trim();
const name = 'tty-' + tty.replace(/^\\/+/, '').replace(/[^A-Za-z0-9._-]/g, '-');
fs.writeFileSync(path.join(process.env.HERMES_HOME, 'terminal-sessions', name), JSON.stringify({ session_id: ${JSON.stringify(SID)}, cwd: process.cwd(), ts: Date.now() / 1000 }));
process.stdin.setRawMode?.(true); // raw before the banner (keys typed right after it)
process.stdout.write('Hermes Agent needs your input\\r\\n  ❯ 1. Top news from Poland\\r\\n    2. What changed\\r\\n  ↑/↓ to select, Enter to lock\\r\\n');
process.stdin.on('data', (b) => {
  process.stdout.write('KEY ' + JSON.stringify(String(b)) + '\\r\\n');
  if (String(b).includes('q')) process.exit(0);
});
`,
);
fs.chmodSync(fakeHermes, 0o755);
process.env.CCS_HERMES_BIN = fakeHermes;
const skipPty = !loadPty() ? 'node-pty not available' : noSqlite;

test('serve: Messages of a live Hermes PTY = its state.db rows with the clarify question (breadcrumb of the PTY’s tty)', { skip: skipPty }, async () => {
  fs.rmSync(path.join(home, 'state.db'), { force: true });
  fs.rmSync(path.join(home, 'state.db-wal'), { force: true });
  fs.rmSync(path.join(home, 'state.db-shm'), { force: true });
  makeDb(ROWS.slice(0, 5)); // the conversation so far; Hermes asks only after the PTY started (below)
  const { saveConfig } = await import('../src/core/config.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const TOKEN = 'hermes-live-token-1234567890abcdef';
  const hub = new Hub({ mode: 'serve' }).start();
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  servers.push(srv);
  const ws = await new Promise((ok, no) => {
    const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    w.on('open', () => ok(w));
    w.on('error', no);
  });
  const msgs = [];
  let out = '';
  ws.on('message', (m) => {
    const j = JSON.parse(String(m));
    msgs.push(j);
    if (j.t === 'pty:data') out += j.args[1];
  });
  let req = 0;
  const until = async (fn, what, ms = 30000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out: ' + what);
      await new Promise((r) => setTimeout(r, 40));
    }
  };
  const rpc = (t, args, extra = {}) => {
    const r = ++req;
    ws.send(JSON.stringify({ t, req: r, args, ...extra }));
    return until(() => msgs.find((m) => m.t === 'reply' && m.req === r)?.result, 'reply to ' + t);
  };
  const r = await rpc('pty:open', [dir, 'session', 'hermes', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.messages, 'hermes');
  await until(() => out.includes('Enter to lock'), 'the fake panel');
  makeDb(ROWS.slice(5));
  const m = await until(async () => {
    const x = await rpc('pty:messages', [], { id: r.id, since: 0 });
    return x.source === 'hermes' ? x : null;
  }, 'messages from state.db');
  assert.equal(m.found, true);
  assert.equal(m.entries[0].text, 'what is new today?');
  assert.equal(m.question.questions[0].question, 'What should I show?');
  // the card's answer: the digit goes to the PTY (the panel takes it, no Enter)
  ws.send(JSON.stringify({ t: 'pty:write', id: r.id, d: kit.clarifyKeys(m.question.questions, [{ pick: 1 }])[0] }));
  await until(() => out.includes('KEY "2"'), 'the digit reached hermes');
  ws.send(JSON.stringify({ t: 'pty:write', id: r.id, d: 'q' }));
  await until(() => msgs.find((x) => x.t === 'pty:exit' && x.args[0] === r.id), 'exit');
  ws.close();
});
