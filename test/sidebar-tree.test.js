// the "By project" sessions layout (window.zbSideTree in desktop/renderer/project-split.js – pure, live-reloaded
// by 068) + asset wiring (ux-plus.js default 'project', Classic in Settings).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/project-split.js', import.meta.url), 'utf8'), ctx);
const T = ctx.window.zbSideTree;
const J = (x) => JSON.parse(JSON.stringify(x));

const NOW = Date.parse('2026-12-08T20:00:00Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const S = (id, dir, extra = {}) => ({
  type: 'term',
  pty: id,
  runId: id,
  dir,
  project: dir.split('/').pop(),
  agent: 'claude',
  title: `Session ${id}`,
  state: 'idle',
  startedAt: ago(0.5),
  ...extra,
});

test('groupByProject: nests by dir, elevates waiting/detached to needsYou, sessions by start (newest on top)', () => {
  const active = [
    S('idleOld', '/p/a', { state: 'idle', startedAt: ago(5) }),
    S('work', '/p/a', { state: 'working', startedAt: ago(0.2) }),
    S('wait', '/p/a', { state: 'waiting', startedAt: ago(1) }),
    S('det', '/p/b', { state: 'detached', startedAt: ago(0.5) }),
    S('freshIdle', '/p/b', { state: 'idle', startedAt: ago(0.4) }),
  ];
  const r = T.groupByProject(active, { now: NOW, visibleDirs: ['/p/a', '/p/b'] });
  assert.deepEqual(J(T.needsYou(active, NOW).map((x) => x.runId)), ['wait', 'det'], 'waiting ranks ahead of detached in Needs you');
  const ga = r.byDir.get('/p/a');
  assert.deepEqual(
    J(ga.items.map((x) => x.runId)),
    ['work', 'wait', 'idleOld'],
    '164: by start time, not by state',
  );
  assert.equal(ga.urgent, 1);
  assert.equal(ga.working, 1);
  assert.equal('fresh' in ga || 'staleItems' in ga || 'freshItems' in ga, false, '164: no older-idle split');
  assert.equal(ga.expanded, true);
  assert.equal(r.orphans.length, 0);
});

test('164: a project with only long-idle sessions is open by default; selected / the user fold as before', () => {
  const active = [
    S('newsIdle', '/p/news', { state: 'idle', startedAt: ago(4) }),
    S('shopIdle', '/p/shop', { state: 'idle', startedAt: ago(18) }),
    S('freshChat', '/p/app', { type: 'chat', state: 'open', startedAt: ago(10), lastAt: ago(0.3) }),
  ];
  const r = T.groupByProject(active, {
    now: NOW,
    selected: '/p/shop',
    visibleDirs: ['/p/news', '/p/shop', '/p/app'],
  });
  assert.equal(r.byDir.get('/p/news').expanded, true, 'its age does not fold a project');
  assert.deepEqual(J(T.summaryPill(r.byDir.get('/p/news'))), { cls: 'idle', text: '1 idle', count: 1 });
  assert.equal(r.byDir.get('/p/shop').expanded, true);
  assert.equal(r.byDir.get('/p/app').expanded, true, 'recent lastAt keeps session fresh and expanded');

  const r2 = T.groupByProject(active, {
    now: NOW,
    selected: '/p/shop',
    expandedMap: { '/p/news': true, '/p/shop': false },
    visibleDirs: ['/p/news', '/p/shop', '/p/app'],
  });
  assert.equal(r2.byDir.get('/p/news').expanded, true);
  assert.equal(r2.byDir.get('/p/shop').expanded, false);
});

test('shared folder collision warning: fires for 2+ open AI agents, ignores shells and sleeping (age does not matter, 164)', () => {
  const active = [
    S('a1', '/p/main', { agent: 'claude', state: 'working', startedAt: ago(0.1) }),
    S('a2', '/p/main', { agent: 'hermes', state: 'waiting', startedAt: ago(0.5) }),
    S('b1', '/p/safe', { agent: 'claude', state: 'working', startedAt: ago(0.1) }),
    S('b2', '/p/safe', { agent: 'shell', state: 'idle', startedAt: ago(0.1) }),
    S('c1', '/p/calm', { agent: 'claude', state: 'working', startedAt: ago(0.1) }),
    S('c2', '/p/calm', { agent: 'claude', state: 'idle', startedAt: ago(18) }),
    S('c3', '/p/calm', { agent: 'claude', state: 'sleeping', startedAt: ago(0.2) }),
  ];
  const r = T.groupByProject(active, { now: NOW, visibleDirs: ['/p/main', '/p/safe', '/p/calm'] });
  assert.equal(r.byDir.get('/p/main').sharedWarning, true);
  assert.equal(r.byDir.get('/p/main').activeAgents, 2);
  assert.equal(r.byDir.get('/p/safe').sharedWarning, false);
  assert.equal(r.byDir.get('/p/safe').activeAgents, 1);
  assert.equal(r.byDir.get('/p/calm').sharedWarning, true, 'an 18 h idle agent still has the folder open');
  assert.equal(r.byDir.get('/p/calm').activeAgents, 2);
});

test('groupCatchup (mobile Active & desktop Catch up): Needs you on top, projects grouped with collision warning, stale idle folded', () => {
  const items = [
    { id: 'w1', dir: '/p/cc', project: 'cc', agent: 'claude', type: 'term', state: 'waiting', since: ago(0.5), waitingFor: { kind: 'approval', text: 'Run rm' }, title: 'Fix auth' },
    { id: 'r1', dir: '/p/cc', project: 'cc', agent: 'hermes', type: 'term', state: 'working', since: ago(0.1), title: 'Refactor UI' },
    { id: 'r2', dir: '/p/news', project: 'news', agent: 'claude', type: 'chat', state: 'open', since: ago(0.3), title: 'Digest' },
    { id: 'old1', dir: '/p/tib', project: 'tib', agent: 'claude', type: 'term', state: 'idle', since: ago(18), title: 'Old chat' },
  ];
  const g = T.groupCatchup(items, { now: NOW });
  assert.deepEqual(J(g.needsYou.map((x) => x.id)), ['w1']);
  assert.deepEqual(J(g.projects.map((p) => p.project)), ['cc', 'news'], 'working project ranks before open-only project');
  assert.equal(g.projects[0].sharedWarning, true, 'shared warning counts urgent + working agents in same project');
  assert.equal(g.projects[0].activeAgents, 2);
  assert.equal(g.projects[1].sharedWarning, false);
  assert.deepEqual(J(g.stale.map((x) => x.id)), ['old1'], '18h idle folded into stale section');
});

test('orphans: active sessions outside visibleDirs are never lost', () => {
  const active = [S('hidden', '/p/filtered-out', { state: 'working' })];
  const r = T.groupByProject(active, { now: NOW, visibleDirs: ['/p/shown'] });
  assert.equal(r.byDir.size, 0);
  assert.equal(r.orphans.length, 1);
  assert.equal(r.orphans[0].runId, 'hidden');
});

test('needsYou: only urgent sessions, waiting before detached', () => {
  const active = [
    S('w', '/p/a', { state: 'working' }),
    S('d', '/p/a', { state: 'detached' }),
    S('ask', '/p/b', { state: 'idle', approvals: 1 }),
    S('i', '/p/b', { state: 'idle' }),
  ];
  assert.deepEqual(J(T.needsYou(active, NOW).map((x) => x.runId)), ['ask', 'd']);
});

test('wiring: ships inside project-split.js (no serve restart needed), "By project" is the default, Classic in Settings', () => {
  const html = fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('project-split.js') > 0 && html.indexOf('project-split.js') < html.indexOf('src="app.js"'));
  assert.equal(html.includes('sidebar-tree.js'), false, 'no extra script route that could 404 on a running serve');
  const app = fs.readFileSync(new URL('../desktop/renderer/app.js', import.meta.url), 'utf8');
  assert.match(app, /Sessions layout/);
  assert.match(app, /\[true, 'By project'\]/);
  assert.match(app, /\[false, 'Classic'\]/);
  // only an explicit 'classic' turns it off – a missing pref or the experiment's old `sidebarTree: false` does not
  assert.match(app, /getPref\?\.\('sessionsLayout'\) !== 'classic'/);
  assert.equal(/getPref\?\.\('sidebarTree'\)/.test(app), false, 'the old experiment key is not read');
  const uxCtx = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/ux-plus.js', import.meta.url), 'utf8'), uxCtx);
  assert.equal(uxCtx.window.zbUx.DEFAULT_PREFS.sessionsLayout, 'project');
  assert.equal('sidebarTree' in uxCtx.window.zbUx.DEFAULT_PREFS, false);
});
