// 173: the Inbox's timeline – the journals of every project (+ the Assistant's folder) merged newest first, paged over
// all of them (a total order: a page boundary between two projects' entries with the same `to` drops / repeats none),
// the project filter, the chips, "Now" of all projects (only projects with activity after their newest entry) and the
// Assistant's journal step in the Hub. Fake `claude` only.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-tlall-')));
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(fakeClaude, `#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { title: 'T', summary: 'S', points: [] } })));\n`);
fs.chmodSync(fakeClaude, 0o755);
process.env.CCS_CLAUDE_BIN = fakeClaude;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');

const J = await import('../src/sessions/journal.js');
const { saveConfig } = await import('../src/core/config.js');
const { saveRun, dataDir, dataPath, readLock } = await import('../src/core/store.js');
const { registerProject } = await import('../src/core/registry.js');
const { assistantRaw, assistantDir } = await import('../src/sessions/assistant-env.js');
const data = await import('../src/appdata.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');

const keep = setInterval(() => {}, 1000);
after(() => clearInterval(keep));

const T0 = Date.parse('2026-12-10T12:00:00.000Z');
const at = (h) => new Date(T0 + h * 3600e3).toISOString();
function project(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  saveConfig(dir, { schedules: [] });
  dataDir(dir);
  return dir;
}
function entries(dir, list) {
  fs.mkdirSync(dataPath(dir), { recursive: true });
  fs.writeFileSync(path.join(dataPath(dir), 'journal.jsonl'), list.map(([id, h, title]) => JSON.stringify({ id, at: at(h), from: at(h - 1), to: at(h), title, summary: `${title}.`, points: [], sources: {} })).join('\n') + '\n');
}

const A = project('alpha');
const B = project('beta');
const C = project('gamma');
// beta's b-2 and gamma's g-2 share their `to` (hour 5) – the merge must keep both, in a fixed order
entries(A, [['a-1', 1, 'A1'], ['a-2', 4, 'A2'], ['a-3', 7, 'A3']]);
entries(B, [['b-1', 2, 'B1'], ['b-2', 5, 'B2'], ['b-3', 8, 'B3']]);
entries(C, [['g-1', 3, 'G1'], ['g-2', 5, 'G2'], ['g-3', 6, 'G3']]);
const src = [
  { dir: A, name: 'alpha', lastActivity: null },
  { dir: B, name: 'beta', lastActivity: null },
  { dir: C, name: 'gamma', lastActivity: null },
];
const ORDER = ['B3', 'A3', 'G3', 'B2', 'G2', 'A2', 'G1', 'B1', 'A1'];

test('journalTimelineAll: every project newest first, each entry with its project', () => {
  J._resetJournalThrottle();
  const r = J.journalTimelineAll(src, { limit: 100 });
  assert.equal(r.total, 9);
  assert.deepEqual(r.entries.map((e) => e.title), ORDER);
  assert.equal(r.hasMore, false);
  assert.equal(r.next, null);
  const b3 = r.entries[0];
  assert.equal(b3.dir, B);
  assert.equal(b3.project, 'beta');
  assert.ok(b3.key && b3.detail && b3.groups, 'expanded like the project timeline');
  assert.deepEqual(r.projects.map((p) => [p.name, p.entries]), [['alpha', 3], ['beta', 3], ['gamma', 3]]);
});

test('journalTimelineAll: pages over all projects – every page size, same `to` at the boundary, nothing lost or repeated', () => {
  for (const limit of [1, 2, 3, 4]) {
    const seen = [];
    let before = null;
    for (let i = 0; i < 20; i++) {
      const r = J.journalTimelineAll(src, { limit, before, withNow: false });
      seen.push(...r.entries.map((e) => e.title));
      if (!r.hasMore) break;
      assert.equal(r.entries.length, limit);
      before = r.next;
    }
    assert.deepEqual(seen, ORDER, `limit ${limit}`);
  }
  assert.equal(J.journalTimelineAll(src, { limit: 2, before: J.journalTimelineAll(src, { limit: 2 }).next }).now, null, 'Now only on the first page');
});

test('journalTimelineAll: the project filter (paged too); the chips still list every project', () => {
  const r = J.journalTimelineAll(src, { project: C, limit: 2 });
  assert.deepEqual(r.entries.map((e) => e.title), ['G3', 'G2']);
  assert.equal(r.total, 3);
  const r2 = J.journalTimelineAll(src, { project: C, limit: 2, before: r.next });
  assert.deepEqual(r2.entries.map((e) => e.title), ['G1']);
  assert.equal(r.projects.length, 3);
});

test('journalNowAll: only projects with activity after their newest entry; the sum with each item tagged', () => {
  J._resetJournalThrottle();
  const now = new Date();
  const s = path.join(tmp, 'delta');
  const D = project('delta');
  assert.equal(s, D);
  saveRun(D, { id: '20261211-100000-chat-dddd', kind: 'session', trigger: 'custom', agent: 'claude', mode: 'chat', prompt: 'hi', name: 'Delta chat', startedAt: new Date(now - 20 * 60e3).toISOString(), finishedAt: new Date(now - 10 * 60e3).toISOString(), status: 'success' });
  saveRun(A, { id: '20261211-100000-chat-aaaa', kind: 'session', trigger: 'custom', agent: 'claude', name: 'Alpha chat', startedAt: new Date(now - 20 * 60e3).toISOString(), finishedAt: new Date(now - 10 * 60e3).toISOString(), status: 'success' });
  const recent = new Date(now - 10 * 60e3).toISOString();
  const n = J.journalNowAll(
    [
      { dir: A, name: 'alpha', lastActivity: recent }, // after its newest entry (hour 7 of yesterday) → counted
      { dir: B, name: 'beta', lastActivity: null }, // nothing known → not looked at
      { dir: C, name: 'gamma', lastActivity: recent, enabled: false }, // journal off → not looked at
      { dir: D, name: 'delta', lastActivity: recent }, // no entry yet → its last day
    ],
    { now },
  );
  assert.equal(n.count, 2, JSON.stringify(n.projects));
  assert.equal(n.counts.sessions, 2);
  assert.deepEqual(n.projects.map((p) => p.project).sort(), ['alpha', 'delta']);
  assert.deepEqual(n.detail.sessions.map((x) => x.project).sort(), ['alpha', 'delta']);
  assert.equal(n.detail.sessions.find((x) => x.project === 'delta').dir, D);
  // an entry written after the activity: nothing new there any more
  entries(A, [['a-9', (Date.now() - T0) / 3600e3, 'A9']]);
  J._resetJournalThrottle();
  const n2 = J.journalNowAll([{ dir: A, name: 'alpha', lastActivity: recent }], { now });
  assert.equal(n2.count, 0);
  entries(A, [['a-1', 1, 'A1'], ['a-2', 4, 'A2'], ['a-3', 7, 'A3']]);
});

test('journalTimelineAllFor: registered projects + the Assistant; an unknown filter is refused', () => {
  J._resetJournalThrottle();
  for (const d of [A, B, C]) registerProject(d, { approve: true });
  const hub = new Hub({ mode: 'serve' });
  let r = data.journalTimelineAllFor(hub, { limit: 50 });
  assert.ok(r.ok, r.error);
  assert.ok(!r.projects.some((p) => p.assistant), 'no Assistant folder yet');
  assert.ok(!fs.existsSync(dataPath(assistantRaw())), 'never created by a read');
  // the Assistant's folder with a journal: its entries come in, labelled
  assistantDir();
  entries(assistantRaw(), [['s-1', 9, 'Asked the Assistant']]);
  r = data.journalTimelineAllFor(hub, { limit: 50 });
  assert.equal(r.entries[0].title, 'Asked the Assistant');
  assert.equal(r.entries[0].assistant, true);
  assert.equal(r.entries[0].project, 'Assistant');
  assert.ok(r.projects.some((p) => p.assistant && p.entries === 1));
  assert.equal(data.journalTimelineAllFor(hub, { project: assistantRaw() }).entries.length, 1);
  assert.equal(data.journalTimelineAllFor(hub, { project: '/etc' }).ok, false);
  assert.equal(data.journalTimelineAllFor(hub, { project: B, limit: 5 }).entries.length, 3);
});

test('Hub: the Assistant folder\'s engine (173 e2) takes its lock and ticks its journal; not a project', () => {
  J._resetJournalThrottle();
  const hub = new Hub({ mode: 'serve' });
  hub.timer = 1; // as if started (no intervals in a test)
  dataDir(assistantDir()); // its conversations' runs/ – an idle folder (no runs, no config) takes no lock
  const e = hub.syncAssistant();
  after(() => hub.stop());
  assert.ok(e && e.home, 'an engine for the Assistant folder');
  assert.equal(hub.engines.has(e.projectDir), false, 'not among the projects');
  assert.ok(!hub.dirs().includes(e.projectDir));
  e.tick(new Date());
  assert.equal(readLock(assistantRaw())?.pid, process.pid);
  const r = e.journalStep(new Date(), { force: true });
  assert.ok(r && typeof r.action === 'string', JSON.stringify(r));
  hub.timer = null;
  hub.stop();
  assert.equal(readLock(assistantRaw()), null, 'released on stop');
  // a hub for one folder (domek daemon --dir) leaves it alone
  const one = new Hub({ mode: 'daemon', only: A });
  one.timer = 1;
  assert.equal(one.syncAssistant(), null);
});

test('API: journalTimelineAll over serve', async () => {
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'test-token-tlall-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const api = async (name, ...args) => (await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) })).json().then((j) => j.result ?? j);
  try {
    const r = await api('journalTimelineAll', { limit: 3 });
    assert.ok(r.ok, r.error);
    assert.equal(r.entries.length, 3);
    assert.equal(r.hasMore, true);
    const r2 = await api('journalTimelineAll', { limit: 3, before: r.next });
    assert.ok(r2.ok);
    assert.ok(!r2.entries.some((e) => r.entries.some((x) => x.key === e.key)));
    assert.equal((await api('journalTimelineAll', { project: path.join(tmp, 'unknown') })).ok, false);
  } finally {
    await srv.close();
    await hub.stop();
  }
});
