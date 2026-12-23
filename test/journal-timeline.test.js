// 169: the project timeline – who writes the journal (the main agent: Claude / Hermes one-shot / fallback to Claude),
// the paged API with the sources spelled out and "Now". Fake `claude` and `hermes` only (CCS_CLAUDE_BIN / CCS_HERMES_BIN).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { projectDataPath } from '../src/core/migrate.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-timeline-')));
const log = path.join(tmp, 'argv.log');
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ bin: 'claude', argv: a, input }) + '\\n');
  if (!a.includes('--json-schema') || !a.includes('--no-session-persistence')) process.exit(3);
  console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.002, structured_output: { title: 'By Claude', summary: 'claude wrote it', points: ['a'] } }));
});
`,
);
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ bin: 'hermes', argv: a, input }) + '\\n');
  const out = (o) => console.log(JSON.stringify(o));
  const text = input.includes('BADJSON') ? 'I could not decide.' : 'Sure:\\n\`\`\`json\\n' + JSON.stringify({ title: 'By Hermes', summary: 'hermes wrote it', points: ['x', 'y'] }) + '\\n\`\`\`';
  out({ type: 'text', text: text.slice(0, 5) });
  out({ type: 'text', text: text.slice(5) });
  out({ type: 'result', session_id: 'hj-1', exit_code: 0, text });
});
`,
);
fs.chmodSync(fakeClaude, 0o755);
fs.chmodSync(fakeHermes, 0o755);
process.env.CCS_CLAUDE_BIN = fakeClaude;
process.env.CCS_HERMES_BIN = fakeHermes;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const J = await import('../src/sessions/journal.js');
const { saveConfig, journalModel } = await import('../src/core/config.js');
const { saveRun, dataDir } = await import('../src/core/store.js');
const { updateGlobalConfig, registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');

const keep = setInterval(() => {}, 1000); // the fakes are detached (unref) – hold the event loop
after(() => clearInterval(keep));

const logLines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
function project(extra = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [], ...extra });
  dataDir(dir);
  return dir;
}
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
function session(dir, id, text, min = 30) {
  saveRun(dir, { id, kind: 'session', trigger: 'custom', agent: 'claude', name: `session ${id}`, startedAt: ago(min + 5), finishedAt: ago(min), status: 'success', recap: { state: 'done', summary: text, steps: [], files: [], todo: [] } });
}
async function settle(dir, opts = {}) {
  for (let i = 0; i < 200; i++) {
    const r = J.journalTick(dir, opts);
    if (r.action !== 'running') return r.action;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  throw new Error('journal job never finished');
}

test('journalWriter: Claude (haiku, overridable) / Hermes one-shot / everything else falls back to Claude', () => {
  assert.deepEqual(J.journalWriter({ command: 'claude' }), { agent: 'claude', command: 'claude', model: 'haiku', wanted: 'claude', fallback: false });
  assert.equal(J.journalWriter({ model: 'sonnet' }).model, 'sonnet');
  assert.equal(J.journalWriter({ model: 'heiku' }).model, 'haiku', 'a typo → haiku');
  const h = J.journalWriter({ agent: 'hermes' });
  assert.equal(h.agent, 'hermes');
  assert.equal(h.command, fakeHermes);
  assert.equal(h.model, null, 'never haiku for Hermes');
  const ag = J.journalWriter({ agent: 'antigravity', model: 'opus' });
  assert.equal(ag.agent, 'claude');
  assert.equal(ag.fallback, true);
  assert.equal(ag.model, 'opus');
  const gone = J.journalWriter({ agent: 'hermes', hermesCommand: path.join(tmp, 'no-such-hermes') });
  assert.equal(gone.agent, 'claude', 'Hermes not installed → Claude');
  assert.equal(gone.fallback, true);
  // the argv of each writer
  assert.ok(J.journalArgs({ agent: 'hermes', model: 'x/y' }, [], '/u').join(' ').includes('--usage-file /u chat --query-file - --oneshot --format stream-json -t todo -m x/y'));
  assert.ok(J.journalArgs({ agent: 'claude', model: 'haiku' }).includes('--json-schema'));
});

test('journalModel: ~/.domek/config.json "journalModel", default haiku, a typo → haiku', () => {
  assert.equal(journalModel(), 'haiku');
  updateGlobalConfig((c) => void (c.journalModel = 'sonnet'));
  assert.equal(journalModel(), 'sonnet');
  updateGlobalConfig((c) => void (c.journalModel = 'heiku'));
  assert.equal(journalModel(), 'haiku');
  updateGlobalConfig((c) => {
    delete c.journalModel;
    return c;
  });
});

test('a Hermes project: the entry is written by Hermes one-shot (instructions on stdin, JSON from its text), its session is never news', async () => {
  J._resetJournalThrottle();
  fs.rmSync(log, { force: true });
  const dir = project({ mainAgent: 'hermes' });
  session(dir, 's1', 'MARK1 fixed the login');
  assert.equal(J.journalTick(dir, { agent: 'hermes' }).action, 'started');
  assert.equal(await settle(dir, { agent: 'hermes' }), 'added');
  const call = logLines().find((l) => l.bin === 'hermes');
  assert.ok(call, 'hermes was called');
  assert.ok(call.argv.includes('--oneshot'));
  assert.ok(!call.argv.includes('-m'), 'no model given → Hermes default');
  assert.ok(call.input.includes(J.JOURNAL_JSON_NOTE) && call.input.includes('MARK1'));
  const { SUMMARY_SYSTEM, TASKS } = await import('../src/notify/summaries.js');
  assert.ok(call.input.startsWith(SUMMARY_SYSTEM) && call.input.includes(`\n---\n\n${TASKS.journal}\n`), '242: the one prompt of the summaries');
  const e = J.readJournal(dir).at(-1);
  assert.equal(e.title, 'By Hermes');
  assert.deepEqual(e.points, ['x', 'y']);
  assert.equal(e.agent, 'hermes');
  assert.equal(e.costUsd, null);
  assert.deepEqual(J.readJournalState(dir).ownSessions, ['hj-1']);
  // no JSON in the answer → no entry, an error that says why
  J._resetJournalThrottle();
  session(dir, 's2', 'BADJSON later work', -0.2); // after the first entry's marker
  assert.equal(J.journalTick(dir, { agent: 'hermes', force: true }).action, 'started');
  assert.equal(await settle(dir, { agent: 'hermes' }), 'failed');
  assert.match(J.readJournalState(dir).lastError.message, /JSON/);
});

test('an Antigravity project falls back to Claude (haiku) and says so in the entry', async () => {
  J._resetJournalThrottle();
  const dir = project({ mainAgent: 'antigravity' });
  session(dir, 's1', 'MARK2 work');
  assert.equal(J.journalTick(dir, { agent: 'antigravity' }).action, 'started');
  assert.equal(await settle(dir), 'added');
  const e = J.readJournal(dir).at(-1);
  assert.equal(e.agent, 'claude');
  assert.equal(e.model, 'haiku');
  assert.equal(e.fallbackFrom, 'antigravity');
  assert.equal(e.costUsd, 0.002);
});

function writeEntries(dir, n) {
  const base = Date.now() - n * 3600e3;
  const lines = [];
  for (let i = 0; i < n; i++) {
    const to = new Date(base + i * 3600e3).toISOString();
    lines.push({ id: `j-${i}`, at: to, from: i ? new Date(base + (i - 1) * 3600e3).toISOString() : null, to, title: `Entry ${i}`, summary: `s${i}`, points: [], sources: { sessions: i === n - 1 ? [{ ref: '20261211-090000-chat-aaaa', kind: 'session', agent: 'claude', title: 'old title' }, { ref: '20261211-092000-chat-cccc', kind: 'session', title: 'deleted' }] : [], runs: i === n - 1 ? [{ ref: '20261211-091000-n-bbbb', name: 'Nightly', status: 'error' }] : [], commits: [] }, model: 'haiku' });
  }
  // file order is not time order (a backfill may append older entries): the timeline sorts by `to`
  [lines[0], lines[3]] = [lines[3], lines[0]];
  fs.writeFileSync(path.join(projectDataPath(dir), 'journal.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

test('journalTimeline: pages by `to` (before / limit / next), sources spelled out, commits with +/−, Now', () => {
  J._resetJournalThrottle();
  const dir = project();
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeEntries(dir, 25);
  saveRun(dir, { id: '20261211-090000-chat-aaaa', kind: 'session', trigger: 'custom', agent: 'hermes', mode: 'chat', name: 'Renamed chat', prompt: 'fix the login', startedAt: ago(90), finishedAt: ago(80), status: 'success', recap: { state: 'done', summary: 'Fixed the   login\nform', steps: [], files: [], todo: [] } });
  saveRun(dir, { id: '20261211-091000-n-bbbb', scheduleId: 'n', name: 'Nightly', trigger: 'schedule', startedAt: ago(70), finishedAt: ago(69), status: 'error' });

  const p1 = J.journalTimeline(dir, { limit: 10 });
  assert.equal(p1.total, 25);
  assert.deepEqual(p1.entries.map((e) => e.title), Array.from({ length: 10 }, (_, i) => `Entry ${24 - i}`));
  assert.equal(p1.hasMore, true);
  assert.equal(p1.next, p1.entries.at(-1).to);
  const top = p1.entries[0];
  assert.equal(top.agent, 'claude', 'an entry before 169 → claude');
  assert.equal(top.detail.sessions[0].title, 'Renamed chat');
  assert.equal(top.detail.sessions[0].recap, 'Fixed the login form');
  assert.equal(top.detail.sessions[0].mode, 'chat');
  assert.equal(top.detail.sessions[0].agent, 'hermes');
  assert.equal(top.detail.sessions[1].gone, true);
  assert.equal(top.detail.runs[0].status, 'error');
  assert.equal(top.groups.runs[0].failed, 1);
  const p3 = J.journalTimeline(dir, { limit: 10, before: J.journalTimeline(dir, { limit: 10, before: p1.next }).next });
  assert.deepEqual(p3.entries.map((e) => e.title), ['Entry 4', 'Entry 3', 'Entry 2', 'Entry 1', 'Entry 0']);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.next, null);
  assert.equal(p3.now, null, 'Now only on the first page');

  // Now: a commit after the newest entry, with its +/− (and an old entry's commit gets its stats at read time)
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'Add a.txt'], { cwd: dir });
  const hash = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  J._resetJournalThrottle();
  const p = J.journalTimeline(dir, { limit: 2 });
  assert.equal(p.now.counts.commits, 1);
  assert.deepEqual(p.now.detail.commits[0], { hash, subject: 'Add a.txt', files: 1, added: 3, removed: 0 });
  const file = path.join(projectDataPath(dir), 'journal.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  lines.find((l) => l.id === 'j-24').sources.commits = [{ hash, subject: 'Add a.txt' }, { hash: 'deadbee', subject: 'rebased away' }];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const c = J.journalTimeline(dir, { limit: 1 }).entries[0].detail.commits;
  assert.equal(c[0].added, 3);
  assert.equal(c[0].files, 1);
  assert.equal(c[1].added, undefined, 'a commit that is gone has no stats');
});

test('218: Now lists a live session and a run that waits for you first, before its cut to 8 – also over all projects', () => {
  J._resetJournalThrottle();
  const dir = project();
  const s = (id, min, o = {}) => saveRun(dir, { id, kind: 'session', trigger: 'custom', agent: 'claude', name: id, prompt: id, startedAt: ago(min), finishedAt: ago(min), status: 'success', ...o });
  for (let i = 0; i < 10; i++) s(`20261211-0900${10 + i}-s-c${i}`, 10 + i);
  s('20261211-080000-s-live', 50, { finishedAt: null, status: 'running', asleep: { at: ago(50), host: { pid: process.pid } } });
  for (let i = 0; i < 10; i++) saveRun(dir, { id: `20261211-0900${10 + i}-n-r${i}`, scheduleId: 'n', name: `r${i}`, trigger: 'schedule', startedAt: ago(10 + i), finishedAt: ago(10 + i), status: 'success' });
  saveRun(dir, { id: '20261211-080000-n-wait', scheduleId: 'n', name: 'wait', trigger: 'schedule', startedAt: ago(50), finishedAt: null, status: 'waiting_input' });
  const check = (d) => {
    assert.equal(d.sessions.length, 8);
    assert.equal(d.sessions[0].ref, '20261211-080000-s-live');
    assert.equal(d.sessions[1].live, false);
    assert.equal(d.runs.length, 8);
    assert.equal(d.runs[0].name, 'wait');
  };
  check(J.journalNow(dir).detail);
  check(J.journalNowAll([{ dir, name: 'p' }]).detail);
});

test('API: journalTimeline over serve (who writes next = the main agent)', async () => {
  const dir = project({ mainAgent: 'hermes' });
  writeEntries(dir, 3);
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'test-token-timeline-123456';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const api = async (name, ...args) => (await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) })).json().then((j) => j.result ?? j);
  try {
    const r = await api('journalTimeline', dir, { limit: 2 });
    assert.ok(r.ok, r.error);
    assert.equal(r.entries.length, 2);
    assert.equal(r.hasMore, true);
    assert.equal(r.writer.agent, 'hermes');
    assert.ok(r.now && typeof r.now.count === 'number');
    const r2 = await api('journalTimeline', dir, { limit: 2, before: r.next });
    assert.deepEqual(r2.entries.map((e) => e.title), ['Entry 0']);
    assert.equal((await api('journalTimeline', path.join(tmp, 'unknown'))).ok, false);
  } finally {
    await srv.close();
    hub.stop?.();
  }
});
