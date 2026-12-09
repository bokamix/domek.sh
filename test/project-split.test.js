// the left column shows the projects active in the last 48 h, the rest under "Show more (N)"
// (desktop/renderer/project-split.js – pure, loaded like tab-scope.js) + the data it needs (lastActivity, addedAt,
// inboxDirs). Fake `claude` never started here; temporary CCS_HOME.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { projectDataPath as dataPathOf } from '../src/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-projsplit-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/project-split.js', import.meta.url), 'utf8'), ctx);
const S = ctx.window.zbProjSplit;
const J = (x) => JSON.parse(JSON.stringify(x));

const NOW = Date.parse('2026-12-06T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const P = (name, extra = {}) => ({ dir: `/u/me/${name}`, name, active: 0, ...extra });
const names = (r) => J(r.list.map((p) => p.name));

test('active in 48 h → shown; the rest behind "Show more (N)" in the same order', () => {
  const ps = [P('old1', { lastActivity: ago(100) }), P('fresh', { lastActivity: ago(5) }), P('old2', { lastActivity: ago(49) }), P('edge', { lastActivity: ago(47.9) })];
  const r = S.split(ps, { now: NOW });
  assert.deepEqual(names(r), ['fresh', 'edge']);
  assert.equal(r.more, 2);
  assert.equal(r.expanded, false);
  const all = S.split(ps, { now: NOW, expanded: true });
  assert.deepEqual(names(all), ['old1', 'fresh', 'old2', 'edge'], 'expanded: every project, the list order kept');
  assert.equal(all.more, 2, '"Show less" still knows how many are extra');
  assert.equal(all.expanded, true);
});

test('always shown: selected, live session, running automation, Inbox, pending, pinned, newly added, fresh problem', () => {
  const ps = [
    P('sel', { lastActivity: ago(500) }),
    P('live', { lastActivity: ago(500) }),
    P('running', { active: 1 }),
    P('inbox'),
    P('pending', { pending: true }),
    P('pin'),
    P('added', { addedAt: ago(3) }),
    P('problem', { lastProblem: { status: 'error', startedAt: ago(10) } }),
    P('oldproblem', { lastProblem: { status: 'warning', startedAt: ago(72) }, recent: { warning: 1, error: 0 } }),
    P('oldadded', { addedAt: ago(200) }),
    P('nothing'),
  ];
  const o = { now: NOW, selected: '/u/me/sel', live: new Set(['/u/me/live']), inbox: new Set(['/u/me/inbox']), pinned: new Set(['/u/me/pin']) };
  const r = S.split(ps, o);
  assert.deepEqual(names(r), ['sel', 'live', 'running', 'inbox', 'pending', 'pin', 'added', 'problem']);
  assert.equal(r.more, 3, 'an old warning, an old folder and an idle project are under Show more');
  assert.equal(S.reason(ps[0], o, NOW), 'selected');
  assert.equal(S.reason(ps[8], o, NOW), null, 'a warning older than 48 h does not keep the project on top');
});

test('activity seen only in the Active / Recent lists counts too (chat turn, ended session)', () => {
  const ps = [P('a', { lastActivity: ago(300) }), P('b', { lastActivity: ago(300) }), P('c')];
  const seen = S.seenFromActivity({ active: [{ dir: '/u/me/a', lastAt: ago(1) }], recent: [{ dir: '/u/me/b', finishedAt: ago(60) }, { dir: '/u/me/c', startedAt: ago(2) }] });
  const r = S.split(ps, { now: NOW, seen });
  assert.deepEqual(names(r), ['a', 'c']);
  // the last run of the snapshot is a fallback for a project without lastActivity
  assert.deepEqual(names(S.split([P('x', { last: { finishedAt: ago(4) } }), P('y')], { now: NOW })), ['x']);
});

test('nothing active → the 3 most recent projects, never an empty list', () => {
  const ps = [P('p1', { lastActivity: ago(400) }), P('p2', { lastActivity: ago(100) }), P('p3'), P('p4', { lastActivity: ago(200) }), P('p5', { lastActivity: ago(300) })];
  const r = S.split(ps, { now: NOW });
  assert.deepEqual(names(r), ['p2', 'p4', 'p5'], 'the 3 newest, in list order');
  assert.equal(r.more, 2);
  assert.deepEqual(names(S.split([P('only')], { now: NOW })), ['only']);
  assert.equal(S.split([P('only')], { now: NOW }).more, 0, 'no "Show more" when nothing is hidden');
  assert.equal(S.split([P('a'), P('b')], { now: NOW, expanded: true }).expanded, false, 'expanded means nothing with nothing hidden');
});

test('a filter text searches every project (name and path), the split ignored', () => {
  const ps = [P('alpha', { lastActivity: ago(1) }), P('news-feed', { lastActivity: ago(500) }), P('beta', { dir: '/work/feeds/beta' })];
  const r = S.split(ps, { now: NOW, query: '  FEED ' });
  assert.deepEqual(names(r), ['news-feed', 'beta']);
  assert.equal(r.more, 0);
  assert.equal(r.filtered, true);
  assert.deepEqual(names(S.split(ps, { now: NOW, query: 'zzz' })), []);
});

test('119 order: ★ first (by activity too), then the newest activity first, a tie / none → by name; stable', () => {
  const ps = [
    P('zeta'),
    P('old', { lastActivity: ago(200) }),
    P('chat', { lastActivity: ago(1) }),
    P('alpha'),
    P('run', { last: { startedAt: ago(5), finishedAt: ago(3) } }),
    P('pinOld', { lastActivity: ago(500) }),
    P('pinNew', { lastActivity: ago(10) }),
    P('same2', { lastActivity: ago(50) }),
    P('Same1', { lastActivity: ago(50) }),
    P('ext'),
  ];
  const o = { pinned: new Set(['/u/me/pinOld', '/u/me/pinNew']), seen: new Map([['/u/me/ext', NOW - 2 * 3600e3]]) };
  const r = S.order(ps, o);
  assert.deepEqual(J(r.map((p) => p.name)), ['pinNew', 'pinOld', 'chat', 'ext', 'run', 'Same1', 'same2', 'old', 'alpha', 'zeta']);
  assert.deepEqual(J(S.order([...ps].reverse(), o).map((p) => p.dir)), J(r.map((p) => p.dir)), 'the input order does not matter – no jumping rows');
  assert.equal(ps[0].name, 'zeta', 'the input is not sorted in place');
  // the split keeps the order (collapsed, expanded, filtered); the selected one is not moved up
  const cut = S.split(r, { now: NOW, selected: '/u/me/zeta', pinned: o.pinned, seen: o.seen });
  assert.deepEqual(names(cut), ['pinNew', 'pinOld', 'chat', 'ext', 'run', 'zeta']);
  assert.deepEqual(names(S.split(r, { now: NOW, pinned: o.pinned, seen: o.seen, expanded: true })), J(r.map((p) => p.name)));
  assert.deepEqual(names(S.split(r, { now: NOW, query: 'a' })), ['chat', 'Same1', 'same2', 'alpha', 'zeta']);
});

test('119 TUI / `zenoblue projects`: sortByActivity – newest first, a tie / none → folder name', async () => {
  const { sortByActivity } = await import('../src/hub.js');
  const st = [
    { dir: '/a/zeta' },
    { dir: '/a/old', lastActivity: ago(100) },
    { dir: '/a/new', lastActivity: ago(1) },
    { dir: '/a/Alpha' },
    { dir: '/a/run', lastActivity: null, last: { startedAt: ago(2) } },
  ];
  assert.deepEqual(sortByActivity(st).map((x) => x.dir), ['/a/new', '/a/run', '/a/old', '/a/Alpha', '/a/zeta']);
  const tui = fs.readFileSync(new URL('../src/tui.js', import.meta.url), 'utf8');
  assert.match(tui, /sortByActivity\(hub\.dirs\(\)/, 'the dashboard is sorted');
  assert.match(fs.readFileSync(new URL('../bin/domek.js', import.meta.url), 'utf8'), /sortByActivity\(dirs\.map/, '`zenoblue projects` is sorted');
});

test('wiring: script before app.js, served by serve and cached by the PWA; the sidebar uses it and remembers Show more', () => {
  const html = fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('project-split.js') > 0 && html.indexOf('project-split.js') < html.indexOf('src="app.js"'));
  assert.match(fs.readFileSync(new URL('../src/serve.js', import.meta.url), 'utf8'), /'\/project-split\.js'/);
  assert.match(fs.readFileSync(new URL('../desktop/renderer/pwa/sw.js', import.meta.url), 'utf8'), /'project-split\.js'/);
  const app = fs.readFileSync(new URL('../desktop/renderer/app.js', import.meta.url), 'utf8');
  assert.match(app, /zbProjSplit\.split\(/);
  assert.match(app, /zbProjSplit\.order\(ps/, '119: the sidebar is sorted by activity');
  assert.match(app, /setPref\?\.\('projShowAll'/, 'the expanded state is a pref (localStorage)');
  assert.match(app, /Show more \(\$\{cut\.more\}\)/);
});

test('data: lastActivity (runs and sessions, not missed runs), addedAt in the snapshot, inboxDirs in Active', async () => {
  const { saveConfig } = await import('../src/config.js');
  const { registerProject } = await import('../src/registry.js');
  const { saveRun } = await import('../src/store.js');
  const { projectStats, Hub } = await import('../src/hub.js');
  const { snapshot, activeView } = await import('../src/appdata.js');
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [{ id: 's', name: 'S', schedule: 'daily 9:00', prompt: 'x' }] });
  registerProject(dir, { approve: true });
  assert.equal(projectStats(dir, null).lastActivity, null, 'no engine: only the history scan (116) – none here');
  const quiet = { mode: 'test', log: () => {} };
  const hub = new Hub({ mode: 'list', ...quiet });
  hub.sync();
  const e = hub.engines.get(dir);
  assert.ok(e, 'the engine of the project');
  assert.equal(projectStats(dir, e).lastActivity, null, 'no history yet');
  saveRun(dir, { id: '20261201-100001-s-r', kind: 'scheduled', status: 'success', name: 'S', startedAt: '2026-12-01T09:00:00.000Z', finishedAt: '2026-12-01T09:01:00.000Z' });
  saveRun(dir, { id: '20261203-100002-x-s', kind: 'session', mode: 'chat', prompt: 'hi', status: 'success', startedAt: '2026-12-03T10:00:00.000Z', finishedAt: '2026-12-04T08:00:00.000Z' });
  saveRun(dir, { id: '20261205-100003-s-r', kind: 'scheduled', status: 'missed', name: 'S', startedAt: '2026-12-05T09:00:00.000Z' });
  assert.equal(projectStats(dir, e).lastActivity, '2026-12-04T08:00:00.000Z', 'an ended session counts, a missed run does not');
  // an open chat: no end, its turn cleared – the log's last write is its last message
  const runsDir = path.join(dataPathOf(dir), 'runs');
  saveRun(dir, { id: '20261204-100004-y-s', kind: 'session', mode: 'chat', prompt: 'hi', status: 'success', startedAt: '2026-12-04T09:00:00.000Z', chat: { open: true } });
  const log = path.join(runsDir, '20261204-100004-y-s.jsonl');
  fs.writeFileSync(log, '{}\n');
  fs.utimesSync(log, new Date('2026-12-05T10:00:00Z'), new Date('2026-12-05T10:00:00Z'));
  assert.equal(projectStats(dir, e).lastActivity, '2026-12-05T10:00:00.000Z', 'an open chat: its last message');
  const snap = snapshot(hub);
  const p = snap.projects.find((x) => x.dir === dir);
  assert.equal(p.lastActivity, '2026-12-05T10:00:00.000Z');
  assert.ok(Date.now() - Date.parse(p.addedAt) < 60_000, 'addedAt from projects.json');
  const act = activeView(hub, []);
  assert.ok(Array.isArray(act.inboxDirs));
  assert.deepEqual(act.inboxDirs, []);
  hub.stop();
});
