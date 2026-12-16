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
import { readRendererApp } from './_renderer-src.js';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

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

const DAY = 24;

test('172: active in 7 days → shown; the rest behind "Show more (N)", in the list order', () => {
  assert.equal(S.ACTIVE_DAYS, 7);
  assert.equal(S.WINDOW_MS, 7 * 86400e3, 'one constant for the line');
  const ps = S.order([P('old1', { lastActivity: ago(10 * DAY) }), P('fresh', { lastActivity: ago(5) }), P('old2', { lastActivity: ago(7 * DAY + 0.1) }), P('edge', { lastActivity: ago(7 * DAY - 0.1) }), P('two-days', { lastActivity: ago(49) })]);
  const r = S.split(ps, { now: NOW });
  assert.deepEqual(names(r), ['edge', 'fresh', 'two-days'], '48 h is no longer the line – 7 days is');
  assert.equal(r.more, 2);
  assert.equal(r.expanded, false);
  const all = S.split(ps, { now: NOW, expanded: true });
  assert.deepEqual(names(all), ['edge', 'fresh', 'old1', 'old2', 'two-days'], 'expanded: every project, alphabetical');
  assert.equal(all.more, 2, '"Show less" still knows how many are extra');
  assert.equal(all.expanded, true);
});

test('172: always shown: selected, live / open session (10 days old), running automation, Inbox, pending, pinned, newly added', () => {
  const ps = [
    P('sel', { lastActivity: ago(500) }),
    P('live', { lastActivity: ago(10 * DAY) }),
    P('running', { active: 1 }),
    P('inbox'),
    P('pending', { pending: true }),
    P('pin'),
    P('added', { addedAt: ago(3 * DAY) }),
    P('oldproblem', { lastProblem: { status: 'warning', startedAt: ago(8 * DAY) }, recent: { warning: 1, error: 0 } }),
    P('oldadded', { addedAt: ago(8 * DAY) }),
    P('nothing'),
  ];
  const o = { now: NOW, selected: '/u/me/sel', live: new Set(['/u/me/live']), inbox: new Set(['/u/me/inbox']), pinned: new Set(['/u/me/pin']) };
  const r = S.split(S.order(ps), o);
  assert.deepEqual(names(r), ['added', 'inbox', 'live', 'pending', 'pin', 'running', 'sel']);
  assert.equal(r.more, 3, 'an old warning, an old folder and an idle project are under Show more');
  assert.equal(S.reason(ps[0], o, NOW), 'selected');
  assert.equal(S.reason(ps[1], o, NOW), 'live');
  assert.equal(S.reason(ps[3], o, NOW), 'inbox');
  assert.equal(S.reason(ps[7], o, NOW), null, 'a warning older than 7 days does not keep the project on top');
});

test('172: a state change or new activity never reorders; only crossing the 7-day line moves a project between the parts', () => {
  const base = [P('Zeta', { lastActivity: ago(1) }), P('alpha', { lastActivity: ago(3 * DAY) }), P('Mid', { lastActivity: ago(6 * DAY) }), P('beta', { lastActivity: ago(9 * DAY) })];
  const before = S.split(S.order(base), { now: NOW });
  assert.deepEqual(names(before), ['alpha', 'Mid', 'Zeta']);
  // beta gets a live session, Mid a fresh turn, Zeta goes quiet (but still inside 7 days): same rows, same order
  const after = [P('Zeta', { lastActivity: ago(5 * DAY) }), P('alpha', { lastActivity: ago(3 * DAY) }), P('Mid', { lastActivity: ago(0.01) }), P('beta', { lastActivity: ago(9 * DAY) })];
  const r = S.split(S.order(after), { now: NOW, live: new Set(['/u/me/beta']), selected: '/u/me/Zeta' });
  assert.deepEqual(names(r), ['alpha', 'beta', 'Mid', 'Zeta'], 'beta joins in its alphabetical place, nobody else moves');
  // a day and a half later Mid (6 days) is past the line and goes under Show more
  const later = S.split(S.order(base), { now: NOW + 1.5 * 86400e3 });
  assert.deepEqual(names(later), ['alpha', 'Zeta']);
  assert.equal(later.more, 2);
});

test('activity seen only in the Active / Recent lists counts too (chat turn, ended session)', () => {
  const ps = [P('a', { lastActivity: ago(300) }), P('b', { lastActivity: ago(300) }), P('c')];
  const seen = S.seenFromActivity({ active: [{ dir: '/u/me/a', lastAt: ago(1) }], recent: [{ dir: '/u/me/b', finishedAt: ago(8 * DAY) }, { dir: '/u/me/c', startedAt: ago(2) }] });
  const r = S.split(ps, { now: NOW, seen });
  assert.deepEqual(names(r), ['a', 'c']);
  // the last run of the snapshot is a fallback for a project without lastActivity
  assert.deepEqual(names(S.split([P('x', { last: { finishedAt: ago(4) } }), P('y')], { now: NOW })), ['x']);
});

test('nothing active → the 3 most recent projects, never an empty list', () => {
  const ps = [P('p1', { lastActivity: ago(400) }), P('p2', { lastActivity: ago(200) }), P('p3'), P('p4', { lastActivity: ago(250) }), P('p5', { lastActivity: ago(300) })];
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

test('172 order: alphabetical by name (case / accents ignored, Polish letters in place), a tie → folder; stable', () => {
  const ps = [
    P('zeta', { lastActivity: ago(1) }),
    P('Łódź'),
    P('old', { lastActivity: ago(200) }),
    P('chat', { lastActivity: ago(1) }),
    P('Alpha'),
    P('lato'),
    P('ćma'),
    P('Cyrk'),
    P('beta'),
    { dir: '/x/beta', name: 'Beta' },
    P('zebra'),
  ];
  const r = S.order(ps);
  // beta / Beta: a tie (base) → by folder, /u/… before /x/…
  const want = ['Alpha', 'beta', 'Beta', 'chat', 'ćma', 'Cyrk', 'lato', 'Łódź', 'old', 'zebra', 'zeta'];
  assert.deepEqual(J(r.map((p) => p.name)), want);
  assert.deepEqual(J(S.order([...ps].reverse()).map((p) => p.dir)), J(r.map((p) => p.dir)), 'the input order does not matter – no jumping rows');
  assert.equal(ps[0].name, 'zeta', 'the input is not sorted in place');
  // the split keeps the order (collapsed, expanded, filtered); the selected one is not moved up
  const cut = S.split(r, { now: NOW, selected: '/u/me/zeta', pinned: new Set(['/u/me/old']) });
  assert.deepEqual(names(cut), ['chat', 'old', 'zeta'], 'neither ★ nor the selection moves a row');
  assert.deepEqual(names(S.split(r, { now: NOW, expanded: true })), want);
  assert.deepEqual(names(S.split(r, { now: NOW, query: 'a' })), ['Alpha', 'beta', 'Beta', 'chat', 'ćma', 'lato', 'zebra', 'zeta']);
});

test('188 order: projects with sessions under them first (alphabetical), then the rest (alphabetical); a state change never moves a row', () => {
  const ps = [P('zeta'), P('Alpha'), P('cc-scheduler'), P('beta'), P('apkadoplanowaniadomu'), P('stream-agent'), P('mid')];
  const withSessions = new Set(['/u/me/stream-agent', '/u/me/cc-scheduler', '/u/me/apkadoplanowaniadomu']);
  const want = ['apkadoplanowaniadomu', 'cc-scheduler', 'stream-agent', 'Alpha', 'beta', 'mid', 'zeta'];
  assert.deepEqual(J(S.order(ps, { withSessions }).map((p) => p.name)), want);
  assert.deepEqual(J(S.order([...ps].reverse(), { withSessions: [...withSessions] }).map((p) => p.name)), want, 'any iterable; the input order does not matter');
  assert.deepEqual(J(S.order(ps).map((p) => p.name)), ['Alpha', 'apkadoplanowaniadomu', 'beta', 'cc-scheduler', 'mid', 'stream-agent', 'zeta'], 'no sessions: plain 172 alphabet');
  // the set is built from the Active rows the tree draws – their state does not enter it, so working / waiting / idle
  // give the same order; only the first session opening (mid) or the last one closing (stream-agent) moves a project
  const dirsOf = (active) => new Set(active.filter((a) => !a.home && a.dir).map((a) => a.dir));
  const act = (st) => [
    { dir: '/u/me/cc-scheduler', state: st },
    { dir: '/u/me/stream-agent', state: 'idle' },
    { dir: '/u/me/apkadoplanowaniadomu', state: 'sleeping' },
    { dir: '/u/me/zeta', home: true, state: 'working' },
  ];
  for (const st of ['working', 'waiting', 'idle']) assert.deepEqual(J(S.order(ps, { withSessions: dirsOf(act(st)) }).map((p) => p.name)), want, `state ${st}`);
  const after = S.order(ps, { withSessions: ['/u/me/cc-scheduler', '/u/me/apkadoplanowaniadomu', '/u/me/mid'] }).map((p) => p.name);
  assert.deepEqual(J(after), ['apkadoplanowaniadomu', 'cc-scheduler', 'mid', 'Alpha', 'beta', 'stream-agent', 'zeta']);
  // 172 stays: the split keeps this order; a project quiet for 7+ days without sessions goes under Show more
  const ps2 = [P('old', { lastActivity: ago(10 * DAY) }), P('fresh', { lastActivity: ago(1) }), P('busy', { lastActivity: ago(20 * DAY) })];
  const o2 = S.order(ps2, { withSessions: ['/u/me/busy'] });
  const cut = S.split(o2, { now: NOW, live: new Set(['/u/me/busy']) });
  assert.deepEqual(names(cut), ['busy', 'fresh']);
  assert.equal(cut.more, 1);
  assert.deepEqual(names(S.split(o2, { now: NOW, live: new Set(['/u/me/busy']), expanded: true })), ['busy', 'fresh', 'old']);
});

test('119 TUI / `zenoblue projects`: sortByActivity – newest first, a tie / none → folder name', async () => {
  const { sortByActivity } = await import('../src/core/hub.js');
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

test('164: sessions under a project keep a fixed order (start time) – state and lastAt never move a row; no older-idle fold', () => {
  const T = ctx.window.zbSideTree;
  const sess = (id, startedH, extra = {}) => ({ type: 'term', pty: id, runId: id, dir: '/u/me/app', project: 'app', agent: 'claude', title: `S ${id}`, state: 'idle', startedAt: ago(startedH), ...extra });
  const ids = (list) => J(T.groupByProject(list, { now: NOW, visibleDirs: ['/u/me/app'] }).byDir.get('/u/me/app').items.map((x) => x.runId));
  const base = [sess('old', 30), sess('mid', 3), sess('new', 0.2), sess('day', 24)];
  const want = ['new', 'mid', 'day', 'old'];
  assert.deepEqual(ids(base), want, 'the newest started on top');
  // every state change and a fresh turn (lastAt) on the old ones: the same order
  const moved = [
    sess('old', 30, { state: 'waiting', lastAt: ago(0.01) }),
    sess('mid', 3, { state: 'sleeping' }),
    sess('new', 0.2, { state: 'idle', lastAt: ago(0.1) }),
    sess('day', 24, { state: 'working', lastAt: ago(0) }),
  ];
  assert.deepEqual(ids(moved), want, 'state / lastAt do not reorder');
  assert.deepEqual(ids([...moved].reverse()), want, 'the input order does not matter');
  // a tie on start → title, then key; `since` (catch-up items) counts as the start too
  const tie = [sess('b', 1, { title: 'Same' }), sess('a', 1, { title: 'Same' }), sess('z', 1, { title: 'Alpha' }), { ...sess('s', 0), startedAt: undefined, since: ago(0.5) }];
  assert.deepEqual(ids(tie), ['s', 'z', 'a', 'b']);
  // no fold: a project of only 30 h idle sessions shows them all and stays open
  const g = T.groupByProject([sess('x', 30), sess('y', 40)], { now: NOW, visibleDirs: ['/u/me/app'] }).byDir.get('/u/me/app');
  assert.equal(g.items.length, 2);
  assert.equal(g.expanded, true);
  assert.equal(g.staleItems, undefined);
  assert.equal(g.freshItems, undefined);
  const app = readRendererApp();
  assert.equal(/older idle'|tree-idle-fold|sideTreeIdleOpen|freshItems|staleItems/.test(app), false, 'the sidebar has no older-idle fold');
});

test('wiring: script before app.js, served by serve and cached by the PWA; the sidebar uses it and remembers Show more', () => {
  const html = fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8');
  assert.match(html, /<script\s+type="module"\s+src="app\.js"><\/script>/);
  assert.match(fs.readFileSync(new URL('../src/server/serve.js', import.meta.url), 'utf8'), /'\/project-split\.js'/);
  assert.match(fs.readFileSync(new URL('../desktop/renderer/pwa/sw.js', import.meta.url), 'utf8'), /'project-split\.js'/);
  const app = readRendererApp();
  assert.ok(app.includes("import './project-split.js';"));
  assert.match(app, /zbProjSplit\.split\(/);
  assert.match(app, /zbProjSplit\.order\(ps, \{ withSessions \}\)/, '172 + 188: the sidebar is sorted – with sessions first, then alphabetically');
  assert.match(app, /const withSessions = new Set\(liveRows\(act\)\.filter\(\(a\) => !a\.home/, '188: the same sessions the tree draws');
  assert.match(app, /groupByProject\(liveRows\(act\)\.filter\(\(a\) => !a\.home/, '219: … Active and the ones open in other terminals');
  assert.match(app, /setPref\?\.\('projShowAll'/, 'the expanded state is a pref (localStorage)');
  assert.match(app, /Show more \(\$\{cut\.more\}\)/);
});

test('data: lastActivity (runs and sessions, not missed runs), addedAt in the snapshot, inboxDirs in Active', async () => {
  const { saveConfig } = await import('../src/core/config.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { saveRun } = await import('../src/core/store.js');
  const { projectStats, Hub } = await import('../src/core/hub.js');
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
