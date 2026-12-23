// 169 e2: Build history – journal entries for the past days (only days with activity, newest first, never told
// twice), its cost limit, stopping it, the marker = the entry with the latest `to`, Hermes' shorter input.
// Fake `claude` / `hermes` only (CCS_CLAUDE_BIN / CCS_HERMES_BIN).
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-backfill-')));
const log = path.join(tmp, 'argv.log');
const costFile = path.join(tmp, 'cost');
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
  const cost = fs.existsSync(${JSON.stringify(costFile)}) ? Number(fs.readFileSync(${JSON.stringify(costFile)}, 'utf8')) : 0.002;
  const period = (input.match(/Period: (.*)/) || [])[1] || '';
  console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: cost, structured_output: { title: 'Day ' + period.slice(0, 10), summary: 'what happened ' + period, points: [] } }));
});
`,
);
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ bin: 'hermes', argv: process.argv.slice(2), input }) + '\\n');
  const text = JSON.stringify({ title: 'By Hermes', summary: 'hermes wrote it', points: [] });
  console.log(JSON.stringify({ type: 'result', session_id: 'hb-' + Date.now(), exit_code: 0, text }));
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
const { saveConfig } = await import('../src/core/config.js');
const { saveRun, dataDir } = await import('../src/core/store.js');
const { projectTimeline } = await import('../src/sessions/history-search.js');

const keep = setInterval(() => {}, 1000); // the fakes are detached (unref) – hold the event loop
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const DAY = 86400e3;
const logLines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const noon = (daysAgo) => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  return d.getTime() - daysAgo * DAY;
};
const iso = (t) => new Date(t).toISOString();
let n = 0;
function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  dataDir(dir);
  return dir;
}
function session(dir, t, title) {
  const id = `20260101-000000-s${String(++n).padStart(4, '0')}`;
  saveRun(dir, { id, kind: 'session', trigger: 'custom', agent: 'claude', name: title, startedAt: iso(t - 600e3), finishedAt: iso(t), status: 'success', recap: { state: 'done', summary: `${title} – ${'x'.repeat(50)}`, steps: [], files: [], todo: [] } });
  return id;
}
function commit(dir, t, subject) {
  if (!fs.existsSync(path.join(dir, '.git'))) spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, `f${++n}.txt`), subject);
  spawnSync('git', ['add', '-A'], { cwd: dir });
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: iso(t), GIT_COMMITTER_DATE: iso(t) };
  spawnSync('git', ['commit', '-qm', subject], { cwd: dir, env });
}
/** Ticks until Build history is no longer running (each job waited for). */
async function runBackfill(dir, opts = {}) {
  for (let i = 0; i < 2000; i++) {
    const r = J.journalTick(dir, { intervalMs: 0, ...opts });
    const st = J.readJournalState(dir);
    if (!st.job && st.backfill?.state !== 'running' && !fs.existsSync(path.join(dataDir(dir), 'journal.backfill'))) return st.backfill;
    if (r.action === 'running') await new Promise((ok) => setTimeout(ok, 20));
  }
  throw new Error('Build history never finished');
}
const ranges = (dir) => J.readJournal(dir).map((e) => [Date.parse(e.from), Date.parse(e.to)]);
function assertNoOverlap(dir) {
  const r = ranges(dir);
  // an entry with from = null (the journal's first) is "up to its `to`" – checked against its own `to` only
  for (let i = 1; i < r.length; i++) assert.ok((Number.isNaN(r[i][0]) ? r[i][1] : r[i][0]) >= r[i - 1][1], `entries ${i - 1} and ${i} overlap`);
}

test('planBackfill: only days with activity in the window, newest first, from/to inside the day', () => {
  J._resetJournalThrottle();
  const dir = project();
  session(dir, noon(1), 'yesterday work');
  session(dir, noon(1) + 3600e3, 'yesterday more');
  commit(dir, noon(3), 'three days ago');
  session(dir, noon(40), 'too old');
  const plan = J.planBackfill(dir);
  assert.equal(plan.length, 2);
  assert.equal(plan[0].count, 2);
  assert.equal(plan[1].count, 1);
  assert.ok(Date.parse(plan[0].to) > Date.parse(plan[1].to), 'newest first');
  for (const d of plan) {
    assert.equal(new Date(d.from).getDate(), new Date(d.to).getDate(), 'one day');
    assert.ok(Date.parse(d.from) < Date.parse(d.to));
  }
  assert.equal(J.planBackfill(dir, { days: 2 }).length, 1, 'days limits the window');
});

test('Build history: one entry per day, no overlaps, no doubles on a second run, marker = the latest `to`', async () => {
  J._resetJournalThrottle();
  const dir = project();
  // the journal already has one entry (the first one: from = null) that told a session of today
  const t0 = Date.now() - 600e3;
  const told = session(dir, t0 - 600e3, 'told already');
  const first = { id: 'j-first', at: iso(t0), from: null, to: iso(t0), title: 'First', summary: 'first entry', points: [], sources: { sessions: [{ ref: told, kind: 'session' }], runs: [], commits: [] } };
  fs.writeFileSync(path.join(dataDir(dir), 'journal.jsonl'), JSON.stringify(first) + '\n');
  session(dir, noon(2), 'two days ago');
  commit(dir, noon(2) + 600e3, 'two days ago commit');
  session(dir, noon(5), 'five days ago');
  fs.rmSync(log, { force: true });
  J.requestBackfill(dir);
  assert.equal(J.journalView(dir).backfill.state, 'queued');
  const bf = await runBackfill(dir);
  assert.equal(bf.state, 'done');
  assert.equal(bf.total, 2);
  assert.equal(bf.done, 2);
  const j = J.readJournal(dir);
  assert.equal(j.length, 3);
  assert.equal(j[2].id, 'j-first', 'sorted by `to`, the first entry stays the newest');
  assert.ok(j[0].backfill && j[1].backfill);
  assert.ok(j.slice(0, 2).every((e) => !JSON.stringify(e.sources).includes(told)), 'what an entry told is not told again');
  assert.deepEqual(j[1].sources.commits.map((c) => c.subject), ['two days ago commit']);
  assertNoOverlap(dir);
  assert.equal(J.lastJournalEntry(dir).id, 'j-first', 'the marker is the latest `to`, not the last line');
  assert.equal(logLines().length, 2);
  // a second run: nothing left
  J.requestBackfill(dir);
  const again = await runBackfill(dir);
  assert.equal(again.total, 0);
  assert.equal(J.readJournal(dir).length, 3);
  assert.equal(logLines().length, 2);
  // the regular entry goes on from the marker – only what is newer than the first entry
  session(dir, Date.now() - 60e3, 'just now');
  assert.equal(J.journalTick(dir, { force: true }).action, 'started');
  const job = J.readJournalState(dir).job;
  assert.equal(job.from, first.to);
  assert.equal(job.sources.sessions.length, 1);
  // the timeline and the Assistant's tool read the same, by `to`
  for (let i = 0; i < 200 && J.journalTick(dir).action === 'running'; i++) await new Promise((ok) => setTimeout(ok, 20));
  const tl = J.journalTimeline(dir, { limit: 2, withNow: false });
  assert.equal(tl.total, 4);
  assert.equal(tl.entries[1].id, 'j-first');
  assert.equal(tl.backfill.state, 'done');
  const pt = projectTimeline(dir, { limit: 2 });
  assert.deepEqual(pt.entries.map((e) => e.to), tl.entries.map((e) => e.to));
  assert.equal(pt.more, 2);
  assert.equal(J.readJournal(dir).at(-1).to, J.lastJournalEntry(dir).to);
});

test('Build history: the cost limit (sum of --max-budget-usd) stops it; a stop request ends it', async () => {
  J._resetJournalThrottle();
  const dir = project();
  for (const d of [1, 2, 3, 4, 5, 6]) session(dir, noon(d), `day ${d}`);
  fs.rmSync(log, { force: true });
  fs.writeFileSync(costFile, '0.08');
  try {
    J.requestBackfill(dir, { budgetUsd: 0.3 });
    const bf = await runBackfill(dir);
    // 0.08 + 0.08 + 0.08 = 0.24; one more cap (0.10) would go over 0.30
    assert.equal(bf.state, 'budget');
    assert.equal(bf.calls, 3);
    assert.equal(bf.done, 3);
    assert.ok(bf.spentUsd <= 0.3);
    assert.equal(logLines().length, 3);
    assert.ok(logLines().every((l) => l.argv.join(' ').includes('--max-budget-usd 0.10')));
  } finally {
    fs.rmSync(costFile, { force: true });
  }
  // the next run goes on with the older days (the newer ones are written) – stopped after its first call
  const { summaryUsage } = await import('../src/notify/summaries.js');
  const used = () => summaryUsage().reduce((a, d) => ({ calls: a.calls + (d.kinds.journal?.calls || 0), usd: a.usd + (d.kinds.journal?.usd || 0) }), { calls: 0, usd: 0 });
  const before = used();
  J.requestBackfill(dir);
  assert.equal(J.journalTick(dir, { intervalMs: 0 }).action, 'started');
  assert.equal(J.readJournalState(dir).backfill.current != null, true);
  J.requestBackfill(dir, { action: 'stop' });
  assert.equal(J.journalTick(dir, { intervalMs: 0 }).action, 'stopped');
  const st = J.readJournalState(dir);
  assert.equal(st.backfill.state, 'stopped');
  assert.equal(st.job, null, 'the call in flight is dropped');
  assert.equal(used().calls, before.calls + 1, '242: the stopped call is in the summaries ledger');
  assert.ok(Math.abs(used().usd - before.usd - 0.1) < 1e-9, 'with its whole cap');
  assert.equal(st.lastError ?? null, null, 'a stop is no error');
  assert.equal(J.journalTick(dir, { intervalMs: 0 }).action !== 'started', true, 'nothing more starts');
  assert.equal(J.readJournal(dir).length, 3);
  assertNoOverlap(dir);
});

test('Build history: failures skip the day, two in a row stop it; a journal that is off does not start', async () => {
  J._resetJournalThrottle();
  const dir = project();
  for (const d of [1, 2, 3]) session(dir, noon(d), `day ${d}`);
  J.requestBackfill(dir);
  const bf = await runBackfill(dir, { command: path.join(tmp, 'no-such-claude') });
  assert.equal(bf.state, 'failed');
  assert.equal(J.readJournal(dir).length, 0);
  J.requestBackfill(dir);
  assert.equal(J.journalTick(dir, { enabled: false }).action, 'off');
});

test('Hermes as the writer: its input is cut shorter (no cost flag of its own)', async () => {
  J._resetJournalThrottle();
  const dir = project();
  for (let i = 0; i < 20; i++) session(dir, noon(1) + i * 60e3, `long ${i} ${'y'.repeat(1500)}`);
  fs.rmSync(log, { force: true });
  J.requestBackfill(dir);
  const bf = await runBackfill(dir, { agent: 'hermes' });
  assert.equal(bf.done, 1);
  const h = logLines().find((l) => l.bin === 'hermes');
  assert.ok(h, 'Hermes wrote it');
  const body = h.input.split('\n---\n\n')[1];
  assert.ok(body.length <= J.HERMES_INPUT_MAX + 1, `input cut to ${J.HERMES_INPUT_MAX} (${body.length})`);
  assert.equal(J.readJournal(dir)[0].agent, 'hermes');
});

test('API: journalBackfill over serve – start (the lock owner runs it), progress in journalTimeline, stop', async () => {
  J._resetJournalThrottle();
  const { registerProject } = await import('../src/core/registry.js');
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const dir = project();
  for (const d of [1, 2]) session(dir, noon(d), `api day ${d}`);
  fs.writeFileSync(path.join(dataDir(dir), 'journal-state.json'), JSON.stringify({ lastAttemptAt: new Date().toISOString() })); // no regular entry meanwhile
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'test-token-backfill-123456';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const api = async (name, ...args) => (await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) })).json().then((j) => j.result ?? j);
  try {
    const r = await api('journalBackfill', dir, { action: 'start' });
    assert.ok(r.ok, r.error);
    assert.ok(['started', 'queued', 'running'].includes(r.action), r.action);
    assert.ok(r.backfill && ['running', 'queued'].includes(r.backfill.state));
    let t;
    for (let i = 0; i < 300; i++) {
      t = await api('journalTimeline', dir, { limit: 5 });
      if (t.backfill?.state === 'done') break;
      hub.engines?.get?.(dir)?.journalStep?.();
      await new Promise((ok) => setTimeout(ok, 50));
    }
    assert.equal(t.backfill.state, 'done');
    assert.equal(t.total, 2);
    assert.equal(t.running, false);
    const s = await api('journalBackfill', dir, { action: 'stop' });
    assert.ok(s.ok, s.error);
    assert.equal((await api('journalBackfill', path.join(tmp, 'unknown'))).ok, false);
  } finally {
    await srv.close();
    hub.stop?.();
  }
});
