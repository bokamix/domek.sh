// the "By project" sessions layout (window.zbSideTree in desktop/renderer/project-split.js – pure, live-reloaded
// by 068) + asset wiring (ux-plus.js default 'project', Classic in Settings).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { readRendererApp } from './_renderer-src.js';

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

test('257: only work or a wait lights a project – done, open, asleep or a bare shell do not', () => {
  const of = (...items) => T.groupByProject(items, { now: NOW, visibleDirs: ['/w/a'] }).byDir.get('/w/a');
  const quiet = of(S('1', '/w/a'), S('2', '/w/a', { state: 'open' }), S('3', '/w/a', { state: 'sleeping' }), S('4', '/w/a', { agent: 'shell' }));
  assert.deepEqual([quiet.urgent, quiet.working], [0, 0]);
  assert.equal(of(S('1', '/w/a', { state: 'working' })).working, 1);
  assert.equal(of(S('1', '/w/a', { state: 'waiting' })).urgent, 1);
  const app = readRendererApp();
  assert.match(app, /const quiet = !urgent && !working;/, 'the square goes by the same numbers as the sign');
  assert.match(app, /projSignal\(\{ bad, sub, urgent, working,/);
});

test('wiring: ships inside project-split.js (no serve restart needed), "By project" is the only layout (240 e2)', () => {
  const html = fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8');
  assert.match(html, /<script\s+type="module"\s+src="app\.js"><\/script>/);
  assert.equal(html.includes('sidebar-tree.js'), false, 'no extra script route that could 404 on a running serve');
  const app = readRendererApp();
  assert.ok(app.includes("import './project-split.js';"), 'app.js imports project-split.js');
  assert.equal(app.includes('sidebar-tree.js'), false, 'no extra script route that could 404 on a running serve');
  // Classic is gone: no switch, no pref read – a stored `sessionsLayout: 'classic'` (or the old `sidebarTree`) changes nothing
  assert.equal(/Sessions layout/.test(app), false);
  assert.equal(/'Classic'/.test(app), false);
  assert.equal(/getPref\?\.\('sessionsLayout'\)/.test(app), false, 'the old layout key is not read');
  assert.equal(/getPref\?\.\('sidebarTree'\)/.test(app), false, 'the old experiment key is not read');
  assert.equal(/isByProject|setSessionsLayout/.test(app), false);
  assert.match(app, /classList\.add\('zb-tree'\)/);
  const uxCtx = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/ux-plus.js', import.meta.url), 'utf8'), uxCtx);
  assert.equal('sessionsLayout' in uxCtx.window.zbUx.DEFAULT_PREFS, false);
  assert.equal('sidebarTree' in uxCtx.window.zbUx.DEFAULT_PREFS, false);
});
