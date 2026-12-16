// sessions get their tab by themselves (window.zbSideTree.autoTabs in desktop/renderer/project-split.js – pure)
// and a live terminal's lastAt in activeView (the 2 h line counts from the last activity, not from the start).
// Fake `claude` never started; temporary CCS_HOME.
import './_agy-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { readRendererApp } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-autotabs-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/project-split.js', import.meta.url), 'utf8'), ctx);
const T = ctx.window.zbSideTree;
const J = (x) => JSON.parse(JSON.stringify(x));

const NOW = Date.parse('2026-12-09T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const term = (id, extra = {}) => ({ type: 'term', pty: id, runId: `r-${id}`, dir: '/p/a', agent: 'claude', title: id, state: 'idle', startedAt: ago(5), ...extra });
const keys = (r) => J(r.add.map((a) => T.tabKeyOf(a)));

test('autoTabs: every live session in Active gets a tab (including idle > 2 h and sleeping — 1:1 with sidebar)', () => {
  const active = [
    term('w', { state: 'working', lastAt: ago(0) }),
    term('n', { state: 'waiting', lastAt: ago(3) }),
    term('i30', { lastAt: ago(0.5) }),
    term('old1', { lastAt: ago(2.5) }),
    term('old2', { lastAt: ago(30) }),
    term('old3', { state: 'sleeping', lastAt: ago(4) }),
  ];
  const r = T.autoTabs(active, { now: NOW });
  assert.deepEqual(keys(r).sort(), ['term:i30', 'term:n', 'term:old1', 'term:old2', 'term:old3', 'term:w']);
  assert.deepEqual(J(r.dismissed), {});
  // every live session with a tab key gets a tab regardless of age or timestamps; automation runs do not
  assert.equal(T.wantsTab(term('x', { startedAt: ago(24), lastAt: ago(0.02) })), true);
  assert.equal(T.wantsTab(term('x', { startedAt: ago(24) })), true);
  assert.equal(T.wantsTab(term('x', { startedAt: null })), true);
  assert.equal(T.wantsTab({ type: 'run', dir: '/p/a', runId: 'run1', state: 'working' }), false);
  assert.equal(T.wantsTab({ type: 'term', pty: null, dir: '/p/a', state: 'idle' }), false);
});

test('autoTabs: already open tabs are not added; kinds: chat / detached session yes, automation run no', () => {
  const active = [
    term('w', { state: 'working' }),
    { type: 'chat', dir: '/p/a', runId: 'c1', state: 'open', lastAt: ago(0.1) },
    { type: 'session', dir: '/p/a', runId: 's1', state: 'detached' },
    { type: 'run', dir: '/p/a', runId: 'run1', state: 'working' },
    term('shell', { agent: 'shell', lastAt: ago(0.2) }),
  ];
  const r = T.autoTabs(active, { now: NOW, open: ['term:w'] });
  assert.deepEqual(keys(r).sort(), ['chat:/p/a:c1', 'run:/p/a:s1', 'term:shell']);
});

test('autoTabs: a tab closed by × stays closed until new activity (edge, not level)', () => {
  // closed while working (186: the entry is { heat, at: closed at, seen } under "<dir>\n<runId>"): stays closed while it works
  const closedAt = NOW - 3600e3;
  let d = T.dismissEntry(term('w', { state: 'working', lastAt: ago(1) }), closedAt);
  assert.deepEqual(J(d), { '/p/a\nr-w': { heat: 'working', at: closedAt, seen: closedAt } });
  let r = T.autoTabs([term('w', { state: 'working', lastAt: ago(0) })], { now: NOW, dismissed: d });
  assert.deepEqual(keys(r), []);
  assert.deepEqual(J(r.dismissed), { '/p/a\nr-w': { heat: 'working', at: closedAt, seen: NOW } });
  // it calms down – still closed (recently used is not new activity)
  r = T.autoTabs([term('w', { lastAt: ago(0.01) })], { now: NOW, dismissed: r.dismissed });
  assert.deepEqual(keys(r), []);
  assert.equal(r.dismissed['/p/a\nr-w'].heat, 'calm');
  // works again → back
  r = T.autoTabs([term('w', { state: 'working', lastAt: ago(0) })], { now: NOW, dismissed: r.dismissed });
  assert.deepEqual(keys(r), ['term:w']);
  assert.deepEqual(J(r.dismissed), {});
  // closed while idle (an entry stored before 186: the heat alone), then it asks you → back
  r = T.autoTabs([term('i', { state: 'waiting' })], { now: NOW, dismissed: { 'term:i': 'calm' } });
  assert.deepEqual(keys(r), ['term:i']);
  // a chat kept "open" by the tab feedback (openChats) and used 5 min ago: closed stays closed
  r = T.autoTabs([{ type: 'chat', dir: '/p/a', runId: 'c1', state: 'open', lastAt: ago(0.08) }], { now: NOW, dismissed: { 'chat:/p/a:c1': 'calm' } });
  assert.deepEqual(keys(r), []);
  assert.deepEqual(Object.keys(r.dismissed), ['/p/a\nc1']);
});

test('autoTabs: tabs open again leave the dismissed map; gone ones without a close time (before 186) too', () => {
  const r = T.autoTabs([term('a', { lastAt: ago(0.1) })], { now: NOW, open: ['term:a'], dismissed: { 'term:a': 'calm', 'term:gone': 'working' } });
  assert.deepEqual(keys(r), []);
  assert.deepEqual(J(r.dismissed), {});
});

test('autoTabs: an automatic tab nobody opened leaves when its session ends (stays while live even if 2 h+ idle)', () => {
  const active = [term('fresh', { lastAt: ago(0.5) }), term('old', { lastAt: ago(3) }), term('mine', { lastAt: ago(3) })];
  const r = T.autoTabs(active, { now: NOW, open: ['term:fresh', 'term:old', 'term:mine', 'term:gone'], auto: ['term:fresh', 'term:old', 'term:gone'] });
  assert.deepEqual(J(r.drop).sort(), ['term:gone'], 'live sessions keep their tab regardless of idle age; ended ones leave');
  assert.deepEqual(keys(r), []);
});

test('activeView: a live idle terminal carries lastAt (its last output), not only a sleeping one', async () => {
  const data = await import('../src/appdata.js');
  const dir = path.join(tmp, 'proj');
  fs.mkdirSync(dir, { recursive: true });
  const hub = { dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: 'claude', projectDir: dir }]]) };
  const now = new Date(NOW);
  const last = NOW - 30 * 60e3;
  const live = [
    { id: 'p-idle', dir, agent: 'claude', title: 'Idle', startedAt: NOW - 24 * 3600e3, lastAt: last },
    { id: 'p-new', dir, agent: 'claude', title: 'New', startedAt: NOW - 1000 },
    { id: 'p-sleep', dir, agent: 'claude', title: 'Asleep', startedAt: NOW - 5 * 3600e3, lastAt: NOW - 4 * 3600e3, sleeping: true },
    { id: 'p-wait', dir, agent: 'claude', title: 'Waits', startedAt: NOW - 3600e3, lastAt: NOW - 120e3, waiting: { since: new Date(NOW - 120e3).toISOString(), text: 'done' } },
  ];
  const v = data.activeView(hub, live, now);
  const by = Object.fromEntries(v.active.map((a) => [a.pty, a]));
  // 186: when its unseen turn ended – a × after it is not undone by the turn showing as waiting later
  assert.equal(by['p-wait'].state, 'waiting');
  assert.equal(by['p-wait'].waitSince, new Date(NOW - 120e3).toISOString());
  assert.equal(by['p-idle'].waitSince, undefined);
  assert.equal(by['p-idle'].state, 'idle');
  assert.equal(by['p-idle'].lastAt, new Date(last).toISOString());
  assert.equal(by['p-new'].lastAt, undefined, 'no lastAt known – none sent');
  assert.equal(by['p-sleep'].lastAt, new Date(NOW - 4 * 3600e3).toISOString());
  // the left column / tabs measure from it: used 30 min ago → not stale, wants a tab, though started a day ago
  assert.equal(T.isStaleIdle(J(by['p-idle']), NOW), false);
  assert.equal(T.wantsTab(J(by['p-idle']), NOW), true);
  assert.equal(T.isStaleIdle(J(by['p-sleep']), NOW), true);
});

test('app.js wiring: auto tabs after a fresh Active list, × remembers, a click forgets', () => {
  const src = readRendererApp();
  assert.match(src, /(?:ctx\.)?state\.act = a;\s*actFresh = true;\s*(?:ctx\.)?syncAutoTabs\(\);/);
  assert.match(src, /(?:ctx\.)?openTab\(tabForActive\(a\), \{ activate: false, auto: true \}\)/);
  assert.match(src, /(?:ctx\.)?dismissTab\(t\);/);
  assert.match(src, /'zb\.tabs\.dismissed'/);
  assert.match(src, /t\.type === 'chat' && t\.id && !t\.auto/, 'an automatic chat tab does not keep its chat open');
  assert.match(src, /delete next\.auto;/, 'looking at a tab makes it the user\'s');
});

test('trackUnread: working → idle off screen marks unread; the tab on screen never; sessions gone from Active are dropped', () => {
  const unread = new Set();
  const prev = new Map();
  const step = (active, opts = {}) => T.trackUnread(unread, prev, { active, ...opts });
  step([term('a', { state: 'working' }), term('b', { state: 'working' }), term('c', { state: 'working' })]);
  assert.deepEqual([...unread], []);
  step([term('a'), term('b', { state: 'waiting' }), term('c')], { activeKey: 'term:c' });
  assert.deepEqual([...unread].sort(), ['term:a', 'term:b']);
  // a ended (gone from Active, no tab) → its mark and its last state go; b still there keeps its mark
  step([term('b', { state: 'waiting' }), term('c')]);
  assert.deepEqual([...unread], ['term:b']);
  assert.deepEqual([...prev.keys()].sort(), ['term:b', 'term:c']);
  // an open tab keeps its mark even when the server no longer lists it
  step([], { tabs: [{ key: 'term:b', type: 'term', state: 'idle' }] });
  assert.deepEqual([...unread], ['term:b']);
  assert.deepEqual([...prev.keys()], ['term:b']);
  // looking at it clears it; closing it as well
  step([], { tabs: [{ key: 'term:b', type: 'term', state: 'idle' }], activeKey: 'term:b' });
  assert.deepEqual([...unread], []);
  step([term('x', { state: 'working' })]);
  step([]);
  assert.equal(unread.size, 0);
  assert.equal(prev.size, 0);
});
