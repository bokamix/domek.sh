// "All projects" overview: next runs (window, order, disabled left out, same-minute conflict), the shared
// history (filter, pages through equal start times, project field), per-project stats, the ~2 s cache, the serve API
// (401 / 403) and `zenobot overview`. Temporary CCS_HOME, no discovery, no claude is ever started.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-overview-')));
process.env.CCS_CLAUDE_BIN = path.join(here, 'fixtures', 'fake-claude-io.mjs');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');

const { saveConfig } = await import('../src/core/config.js');
const { saveRun } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');
const data = await import('../src/appdata.js');
const { overviewView, overviewOptions, clearOverviewCache, openChatList, groupUpcoming, markConflicts, repeatsInDay } = await import('../src/core/overview.js');
const { parseSchedule } = await import('../src/core/schedule.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function project(name, schedules, opts) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  saveConfig(dir, { schedules });
  registerProject(dir, opts || { approve: true }); // the user approved these tasks
  return fs.realpathSync(dir);
}
const task = (id, schedule, extra) => ({ id, name: id.toUpperCase(), schedule, prompt: 'do it', verify: false, ...extra });

// a fixed local "now": 2026-12-01 08:00 (local time, like the schedules)
const NOW = new Date(2026, 11, 1, 8, 0, 0);
const ago = (h) => new Date(NOW.getTime() - h * 3600e3).toISOString();
const id = (n) => `20261201-0000${String(n).padStart(2, '0')}-run`;

const alpha = project('alpha', [task('a1', 'daily 9:00'), task('a2', 'daily 9:00', { agent: 'hermes' }), task('a3', 'daily 10:00', { enabled: false }), task('a4', 'once 2026-12-05 09:00')]);
const beta = project('beta', [task('b1', 'daily 8:30')]);
const gamma = project('gamma', [task('g1', 'daily 7:00')], { explicit: false }); // found on disk: waits for approval

// alpha: success (cost) · error · waiting for input · missed · warning (30 h) · session (cost) · old success (10 days)
saveRun(alpha, { id: id(1), scheduleId: 'a1', name: 'A1', status: 'success', startedAt: ago(1), finishedAt: ago(0.9), costUsd: 0.5, result: 'ok' });
saveRun(alpha, { id: id(2), scheduleId: 'a1', name: 'A1', status: 'error', startedAt: ago(2), finishedAt: ago(1.9), error: 'boom' });
saveRun(alpha, { id: id(3), scheduleId: 'a2', name: 'A2', status: 'waiting_input', startedAt: ago(3), agent: 'hermes' });
saveRun(alpha, { id: id(4), scheduleId: 'a1', name: 'A1', status: 'missed', startedAt: ago(4), error: 'missed 1 run(s)' });
saveRun(alpha, { id: id(5), scheduleId: 'a1', name: 'A1', status: 'success', startedAt: ago(30), finishedAt: ago(29.9), costUsd: 0.25, verify: { state: 'done', status: 'warning', summary: 'hmm' } });
saveRun(alpha, { id: id(6), kind: 'session', agent: 'claude', name: 'Custom session: fix', status: 'success', startedAt: ago(5), finishedAt: ago(4.5), costUsd: 0.1 });
saveRun(alpha, { id: id(7), scheduleId: 'a1', name: 'A1', status: 'success', startedAt: ago(240), finishedAt: ago(239), costUsd: 9 });
// beta: two runs started at the same moment (a page boundary falls between them) + a session
saveRun(beta, { id: id(8), scheduleId: 'b1', name: 'B1', status: 'success', startedAt: ago(2.5), finishedAt: ago(2.4) });
saveRun(beta, { id: id(9), scheduleId: 'b1', name: 'B1', status: 'success', startedAt: ago(2.5), finishedAt: ago(2.4) });
saveRun(beta, { id: id(10), kind: 'session', agent: 'hermes', name: 'Custom session', status: 'success', startedAt: ago(6), finishedAt: ago(5.5) });
// gamma (pending): never read
saveRun(gamma, { id: id(11), scheduleId: 'g1', name: 'G1', status: 'error', startedAt: ago(1) });

const hub = new Hub({ mode: 'list' });
hub.sync();

test('upcoming: today + tomorrow, ordered, disabled and pending left out, same-minute conflict flagged', () => {
  const ov = overviewView(hub, { now: NOW, fresh: true });
  const rows = ov.upcoming.items.map((u) => `${u.day} ${new Date(u.at).getHours()}:${String(new Date(u.at).getMinutes()).padStart(2, '0')} ${u.project} ${u.scheduleId}`);
  assert.deepEqual(rows, ['today 8:30 beta b1', 'today 9:00 alpha a1', 'today 9:00 alpha a2', 'tomorrow 8:30 beta b1', 'tomorrow 9:00 alpha a1', 'tomorrow 9:00 alpha a2']);
  const a1 = ov.upcoming.items[1];
  // 063 F: a1 (Claude Code) and a2 (Hermes) share the minute but not the agent – no conflict
  assert.equal(a1.conflict, false);
  assert.deepEqual(a1.conflictWith, []);
  assert.equal(a1.repeating, false);
  assert.equal(ov.upcoming.items[2].agent, 'hermes');
  assert.equal(ov.upcoming.items[0].conflict, false);
  assert.equal(a1.dir, alpha);
  assert.equal(a1.enabled, true);
  assert.ok(a1.when && a1.scheduleLabel);
  // one day: today only; four days: also a4 (once, Dec 5th is outside – window ends Dec 5th 00:00)
  assert.equal(overviewView(hub, { now: NOW, days: 1 }).upcoming.items.length, 3);
  const four = overviewView(hub, { now: NOW, days: 4 }).upcoming.items;
  assert.equal(four.length, 12);
  assert.ok(!four.some((u) => u.scheduleId === 'a4'));
  assert.ok(overviewView(hub, { now: NOW, days: 5 }).upcoming.items.some((u) => u.scheduleId === 'a4' && u.day === '2026-12-05'));
  // a global limit keeps the true first N
  const two = overviewView(hub, { now: NOW, upcomingLimit: 2 }).upcoming;
  assert.deepEqual(two.items.map((u) => u.scheduleId), ['b1', 'a1']);
  assert.equal(two.more, true);
  // one group per automation – from every run in the window, not only the first `limit`
  assert.deepEqual(two.groups.map((g) => `${g.scheduleId} ${g.count}`), ['b1 2', 'a1 2', 'a2 2']);
});

test('groupUpcoming (035 e2): one row per automation, first run first, all times, conflicts merged', () => {
  const at = (h) => new Date(2026, 11, 1, h, 0).toISOString();
  const x = (sid, h, extra) => ({ dir: '/p', project: 'p', scheduleId: sid, name: sid, at: at(h), conflict: false, conflictWith: [], ...extra });
  const g = groupUpcoming([x('news', 8), x('seo', 9, { conflict: true, conflictWith: ['news'] }), x('news', 9, { conflict: true, conflictWith: ['seo'] }), x('news', 10), { ...x('news', 11), dir: '/q' }]);
  assert.deepEqual(g.map((r) => `${r.dir} ${r.scheduleId} ${r.count}`), ['/p news 3', '/p seo 1', '/q news 1']);
  assert.equal(g[0].at, at(8));
  assert.equal(g[0].last, at(10));
  assert.deepEqual(g[0].times, [at(8), at(9), at(10)]);
  assert.equal(g[0].conflict, true);
  assert.deepEqual(g[0].conflictWith, ['seo']);
  assert.equal(g[2].conflict, false);
  assert.deepEqual(groupUpcoming([]), []);
  assert.deepEqual(groupUpcoming(undefined), []);
});

test('markConflicts (063 F): same project + same agent + same minute; repeating schedules and other agents never', () => {
  const at = (h, m = 0) => new Date(2026, 11, 1, h, m).toISOString();
  const x = (sid, h, extra) => ({ dir: '/p', agent: 'claude', scheduleId: sid, at: at(h), repeating: false, conflict: false, conflictWith: [], ...extra });
  const items = [
    x('audit', 9),
    x('lint', 9),
    x('docs', 9, { agent: 'hermes' }),
    x('health', 9, { repeating: true }),
    x('other', 9, { dir: '/q' }),
    x('late', 9, { at: at(9, 1) }),
  ];
  markConflicts(items);
  const by = Object.fromEntries(items.map((i) => [i.scheduleId, i]));
  assert.equal(by.audit.conflict, true);
  assert.deepEqual(by.audit.conflictWith, ['lint']);
  assert.equal(by.audit.conflictAt, at(9));
  assert.deepEqual(by.lint.conflictWith, ['audit']);
  for (const id of ['docs', 'health', 'other', 'late']) assert.equal(by[id].conflict, false, id);
  // the time of the first conflicting run survives grouping
  const g = groupUpcoming([x('a', 8), { ...x('a', 9), conflict: true, conflictWith: ['b'], conflictAt: at(9) }]);
  assert.equal(g[0].conflictAt, at(9));
  assert.equal(groupUpcoming([x('a', 8), { ...x('a', 9), conflict: true, conflictWith: ['b'] }])[0].conflictAt, at(9));
});

test('repeatsInDay (063 F): intervals and hourly repeat, fixed times and once do not', () => {
  assert.equal(repeatsInDay(parseSchedule('every 15m')), true);
  assert.equal(repeatsInDay(parseSchedule('hourly')), true);
  assert.equal(repeatsInDay(parseSchedule('every 2h')), true);
  assert.equal(repeatsInDay(parseSchedule('daily 9:00')), false);
  assert.equal(repeatsInDay(parseSchedule('0 9,16 * * *')), false);
  assert.equal(repeatsInDay(parseSchedule('once 2026-12-05 09:00')), false);
  assert.equal(repeatsInDay(null), false);
});

test('history: all projects merged newest first, project field, filter, pages through equal start times', () => {
  const ov = overviewView(hub, { now: NOW, fresh: true, historyLimit: 50 });
  const h = ov.history;
  assert.equal(h.items.length, 10);
  assert.equal(h.more, false);
  assert.ok(!h.items.some((r) => r.dir === gamma), 'pending project not listed');
  assert.deepEqual(h.items.slice(0, 2).map((r) => r.id), [id(1), id(2)]);
  const b = h.items.find((r) => r.id === id(8));
  assert.equal(b.project, 'beta');
  assert.equal(b.dir, beta);
  assert.equal(b.outcome, 'done');
  assert.equal(h.items.find((r) => r.id === id(3)).outcome, 'waiting');
  // filters like the project's history: sessions = kind session, scheduled = everything else
  const sessions = overviewView(hub, { now: NOW, filter: 'sessions' }).history.items;
  assert.deepEqual(sessions.map((r) => r.id), [id(6), id(10)]);
  assert.ok(sessions.every((r) => r.kind === 'session' && r.project));
  const scheduled = overviewView(hub, { now: NOW, filter: 'scheduled' }).history.items;
  assert.equal(scheduled.length, 8);
  assert.ok(scheduled.every((r) => r.kind === 'run'));
  assert.equal(overviewView(hub, { now: NOW, filter: 'nonsense' }).history.filter, 'all');
  // pages of 3: the third row (beta, 2.5 h ago) ties with the fourth → both on the first page
  const p1 = overviewView(hub, { now: NOW, historyLimit: 3 }).history;
  assert.equal(p1.items.length, 4);
  assert.equal(p1.more, true);
  assert.equal(p1.nextBefore, ago(2.5));
  const seen = [...p1.items.map((r) => r.id)];
  let before = p1.nextBefore;
  for (let guard = 0; before && guard < 10; guard++) {
    const p = overviewView(hub, { now: NOW, historyLimit: 3, before }).history;
    seen.push(...p.items.map((r) => r.id));
    before = p.nextBefore;
  }
  assert.equal(seen.length, 10);
  assert.equal(new Set(seen).size, 10);
  // before as a number (ms) works too; garbage is ignored
  assert.equal(overviewView(hub, { now: NOW, before: Date.parse(ago(2.5)) }).history.items[0].id, id(3));
  assert.equal(overviewOptions({ before: 'not a date' }).before, null);
});

test('stats per project: tasks, runs 24 h / 7 days by result, cost of 7 days, last, next; pending project', () => {
  const ov = overviewView(hub, { now: NOW, fresh: true });
  const a = ov.stats.find((s) => s.dir === alpha);
  assert.deepEqual(a.automations, { enabled: 3, total: 4 });
  assert.deepEqual(a.runs24h, { total: 4, success: 1, warning: 0, error: 1, waiting: 1, missed: 1, running: 0, stopped: 0 });
  assert.deepEqual(a.runs7d, { total: 5, success: 1, warning: 1, error: 1, waiting: 1, missed: 1, running: 0, stopped: 0 });
  assert.equal(a.cost7d, 0.85); // 0.5 + 0.25 + the session's 0.1; the 10-day-old run is out
  assert.equal(a.last.id, id(1));
  assert.equal(new Date(a.next).getHours(), 9);
  assert.ok(a.nextLabel);
  const b = ov.stats.find((s) => s.dir === beta);
  assert.equal(b.runs24h.success, 2);
  assert.equal(b.cost7d, 0);
  const g = ov.stats.find((s) => s.dir === gamma);
  assert.equal(g.pending, true);
  assert.equal(g.runs7d.total, 0);
  assert.equal(g.next, null);
  // counters: the same as the app's left column
  const av = data.activeView(hub, [], NOW);
  assert.deepEqual(ov.counts, { active: av.active.length, inbox: av.inbox, newOutputs: av.newOutputs || 0 });
  assert.equal(ov.counts.active, 1); // the run waiting for input
});

test('cache: one read per ~2 s shared by every filter / page; fresh or expired reads again', () => {
  clearOverviewCache(hub);
  const first = overviewView(hub, { now: NOW });
  assert.equal(first.cached, false);
  saveRun(beta, { id: id(12), scheduleId: 'b1', name: 'B1', status: 'error', startedAt: ago(0.5), finishedAt: ago(0.4) });
  const second = overviewView(hub, { now: NOW, filter: 'scheduled' });
  assert.equal(second.cached, true);
  assert.ok(!second.history.items.some((r) => r.id === id(12)));
  assert.equal(overviewView(hub, { now: NOW, cacheMs: 0 }).cached, false);
  const fresh = overviewView(hub, { now: NOW, fresh: true });
  assert.equal(fresh.history.items[0].id, id(12));
  assert.equal(fresh.stats.find((s) => s.dir === beta).runs24h.error, 1);
  // client options are clamped / whitelisted; internal ones (now, liveTerms) never come from a client
  assert.deepEqual(overviewOptions({ days: 99, historyLimit: -5, filter: 'x', now: 1, liveTerms: [1] }), { days: 14, historyLimit: 1, upcomingLimit: 100, filter: 'all', before: null });
});

test('serve API: overview with the token; 401 without it, 403 from a foreign Origin', async () => {
  const TOKEN = 'overview-test-token-1234567890abcdef';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const call = (args, headers = { Authorization: `Bearer ${TOKEN}` }) => fetch(`http://127.0.0.1:${srv.port}/api/overview`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
  try {
    const r = await call([{ days: 1, filter: 'sessions', historyLimit: 1, now: '2000-01-01T00:00:00Z' }]);
    assert.equal(r.status, 200);
    const ov = (await r.json()).result;
    assert.equal(ov.days, 1);
    assert.equal(ov.history.filter, 'sessions');
    assert.equal(ov.history.items.length, 1);
    assert.ok(ov.now > '2026-01-01', 'now is never taken from the client');
    assert.ok(ov.stats.some((s) => s.dir === alpha));
    assert.equal((await call([{}], {})).status, 401);
    assert.equal((await call([{}], { Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.example' })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${srv.port}/api/overview`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 405);
  } finally {
    await srv.close();
  }
});

test('zenobot overview: readable summary and --json', () => {
  const bin = path.join(here, '..', 'bin', 'domek.js');
  const env = { ...process.env, HOME: path.join(tmp, 'fakehome') };
  const txt = spawnSync(process.execPath, [bin, 'overview'], { env, encoding: 'utf8', cwd: tmp });
  assert.equal(txt.status, 0, txt.stderr);
  assert.match(txt.stdout, /Next runs/);
  // 063 F: A1 (Claude Code) and A2 (Hermes) at 9:00 – different agents, no conflict
  assert.match(txt.stdout, /alpha · A1\n/);
  assert.doesNotMatch(txt.stdout, /same time as/);
  assert.match(txt.stdout, /● alpha {2}tasks 3\/4/);
  assert.match(txt.stdout, /⏸ gamma/);
  const js = spawnSync(process.execPath, [bin, 'overview', '--json', '--days', '1', '--filter', 'sessions'], { env, encoding: 'utf8', cwd: tmp });
  assert.equal(js.status, 0, js.stderr);
  const ov = JSON.parse(js.stdout);
  assert.equal(ov.days, 1);
  assert.ok(ov.history.items.length >= 2 && ov.history.items.every((r) => r.kind === 'session'));
  assert.ok(ov.stats.find((s) => s.name === 'alpha'));
  const one = spawnSync(process.execPath, [bin, 'overview', '1', '--json'], { env, encoding: 'utf8', cwd: tmp });
  assert.equal(JSON.parse(one.stdout).history.items.length, 1);
  const help = spawnSync(process.execPath, [bin, 'overview', '--help'], { env, encoding: 'utf8', cwd: tmp });
  assert.match(help.stdout, /usage: domek overview/);
});

test('openChats: a chat open in a tab of the client counts as Active, like its left column (031); junk ignored', () => {
  const chatId = '20261201-000020-chat';
  saveRun(beta, { id: chatId, kind: 'session', mode: 'chat', agent: 'claude', name: 'Old chat', prompt: 'hi', status: 'success', startedAt: ago(5), chat: { open: true } });
  // two days on: the chat is idle for long (its last activity may be the file's real mtime) → Recent unless in a tab
  const later = new Date(Math.max(Date.now(), NOW.getTime()) + 2 * 86400e3);
  const plain = overviewView(hub, { now: later, fresh: true });
  const inTab = overviewView(hub, { now: later, fresh: true, openChats: [chatId, 42, null, 'x'.repeat(300)] });
  assert.equal(inTab.counts.active, plain.counts.active + 1);
  const av = data.activeView(hub, [], later, { openChats: [chatId] });
  assert.equal(inTab.counts.active, av.active.length);
  // the open chats are part of the cache key: another client's list never gets these numbers
  assert.equal(overviewView(hub, { now: later }).counts.active, plain.counts.active);
  assert.deepEqual(openChatList(['b', 'a', 3, null]), ['a', 'b']);
  assert.deepEqual(openChatList('nope'), []);
});
