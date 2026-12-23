// the tab bar shows the selected project's tabs (desktop/renderer/tab-scope.js – pure, loaded like viewer.js).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/tab-scope.js', import.meta.url), 'utf8'), ctx);
const J = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
const z = ctx.window.zbTabs;

const A = '/u/me/alpha';
const N = '/u/me/news';
const list = [
  { key: 'all', type: 'all' },
  { key: 'overview', type: 'overview' },
  { key: 'term:1', type: 'term', dir: A, pty: '1', title: 'Shell' },
  { key: `file:${N}:README.md`, type: 'file', dir: N, path: 'README.md' },
  { key: 'term:2', type: 'term', dir: N, pty: '2', title: 'Fix the feed' },
  { key: 'file:out:r1:x.md', type: 'file', dir: '', path: 'x.md', out: { runId: 'r1', name: 'x.md' } },
  { key: `chat:${A}:c1`, type: 'chat', dir: A, id: 'c1' },
  { key: 'inbox', type: 'inbox' },
];
const keys = (ts) => J(ts).map((t) => t.key);

test('project scope: the Overview + the tabs of the selected project only, in the order of the list', () => {
  assert.deepEqual(keys(z.visibleTabs(list, 'overview', A)), ['overview', 'term:1', `chat:${A}:c1`]);
  assert.deepEqual(keys(z.visibleTabs(list, 'term:2', N)), ['overview', `file:${N}:README.md`, 'term:2']);
  // a project without windows: just its Overview
  assert.deepEqual(keys(z.visibleTabs(list, 'overview', '/u/me/empty')), ['overview']);
});

test('All projects: every window, no Overview; the Inbox has its own bar', () => {
  const all = ['all', 'term:1', `file:${N}:README.md`, 'term:2', 'file:out:r1:x.md', `chat:${A}:c1`, 'inbox'];
  assert.deepEqual(keys(z.visibleTabs(list, 'all', A)), all);
  assert.deepEqual(keys(z.visibleTabs(list, 'inbox', N)), ['inbox']); // 182: no tab of the selected project
  assert.deepEqual(keys(z.visibleTabs(list, 'overview', N)), ['overview', `file:${N}:README.md`, 'term:2']); // Inbox tab hidden
  assert.equal(z.allScope({ type: 'all' }), true);
  assert.equal(z.allScope({ type: 'inbox' }), false);
  assert.equal(z.allScope(null), true);
  assert.equal(z.isGlobal({ type: 'all' }), true);
  assert.equal(z.isGlobal({ type: 'inbox' }), true);
  assert.equal(z.isGlobal({ type: 'overview' }), false);
  assert.equal(z.isGlobal(null), false);
});

test('the active tab is always on the bar (a run output without a folder, a tab of an unknown project)', () => {
  assert.deepEqual(keys(z.visibleTabs(list, 'file:out:r1:x.md', A)), ['overview', 'term:1', 'file:out:r1:x.md', `chat:${A}:c1`]);
  assert.deepEqual(keys(z.visibleTabs(list, 'term:2', '/u/me/removed')), ['overview', 'term:2']);
  // an unknown active key: the global bar (nothing is hidden by mistake)
  assert.equal(z.visibleTabs(list, 'nope', A).length, 7);
});

test('short labels: the project name is dropped where the bar shows one project', () => {
  assert.equal(z.shortLabel('news · Fix the feed', N), 'Fix the feed');
  assert.equal(z.shortLabel('news · Fix the feed', `${N}/`), 'Fix the feed');
  assert.equal(z.shortLabel('alpha · Shell', N), 'alpha · Shell');
  assert.equal(z.shortLabel('README.md', N), 'README.md');
  assert.equal(z.shortLabel('news · ', N), 'news · '); // nothing would be left
  assert.equal(z.shortLabel('Overview · news', N), 'Overview · news');
  assert.equal(z.shortLabel('x', ''), 'x');
});

test('closing a tab: the next one on the bar (same project), else the previous, else none', () => {
  const bar = z.visibleTabs(list, 'term:1', A);
  assert.equal(J(z.neighbour(bar, 'term:1')).key, `chat:${A}:c1`);
  assert.equal(J(z.neighbour(bar, `chat:${A}:c1`)).key, 'term:1');
  assert.equal(z.neighbour([{ key: 'x' }], 'x'), null);
  assert.equal(z.neighbour(bar, 'term:2'), null); // not on the bar
});

test('Cmd/Ctrl+1..9 count the tabs of the bar', () => {
  const bar = z.visibleTabs(list, 'term:2', N);
  assert.equal(J(z.nthTab(bar, 1)).key, 'overview');
  assert.equal(J(z.nthTab(bar, 3)).key, 'term:2');
  assert.equal(z.nthTab(bar, 4), null);
});

test('every project remembers its last tab; a closed or moved tab falls back to the Overview', () => {
  const last = {};
  z.remember(last, list[2], A); // term:1 of alpha
  z.remember(last, list[3], N);
  z.remember(last, { key: 'all', type: 'all' }, N); // global tabs are not remembered
  z.remember(last, list[4], A); // a tab of news while alpha is selected (should not happen): ignored
  assert.deepEqual(J(last), { [A]: 'term:1', [N]: `file:${N}:README.md` });
  assert.equal(z.lastTab(list, last, A), 'term:1');
  assert.equal(z.lastTab(list, last, N), `file:${N}:README.md`);
  z.remember(last, list[1], A); // the Overview is remembered too
  assert.equal(last[A], 'overview');
  assert.equal(z.lastTab(list, last, A), 'overview');
  assert.equal(z.lastTab(list, { [A]: 'term:9' }, A), 'overview'); // closed meanwhile
  assert.equal(z.lastTab(list, { [A]: 'term:2' }, A), 'overview'); // not of this project
  assert.equal(z.lastTab(list, {}, A), 'overview');
  assert.equal(z.lastTab(list, null, A), 'overview');
});

// 182: the Inbox is the "home project" (173) – its bar is the Inbox + the Assistant's conversations (folder H)
const H = '/u/me/.domek/assistant';
const homeList = [
  ...list,
  { key: `chat:${H}:a1`, type: 'chat', dir: H, id: 'a1' },
  { key: `chat:${H}:a2`, type: 'chat', dir: H, id: 'a2' },
];
const inboxBar = ['inbox', `chat:${H}:a1`, `chat:${H}:a2`];

test('Inbox scope: the Inbox + the Assistant’s conversations, never the selected project’s tabs', () => {
  assert.deepEqual(keys(z.visibleTabs(homeList, 'inbox', A, H)), inboxBar);
  assert.deepEqual(keys(z.visibleTabs(homeList, 'inbox', N, H)), inboxBar); // whichever project was selected before
  // a conversation of the Assistant active (opened from the sidebar or the Inbox): the same bar
  assert.deepEqual(keys(z.visibleTabs(homeList, `chat:${H}:a2`, A, H)), inboxBar);
  // the Inbox tab opened after a conversation: still first on the bar (like a project's Overview)
  const late = [...homeList.filter((t) => t.key !== 'inbox'), { key: 'inbox', type: 'inbox' }];
  assert.deepEqual(keys(z.visibleTabs(late, `chat:${H}:a1`, N, H)), inboxBar);
  // without the Inbox tab open: just the conversations
  const noInbox = homeList.filter((t) => t.key !== 'inbox');
  assert.deepEqual(keys(z.visibleTabs(noInbox, `chat:${H}:a1`, A, H)), [`chat:${H}:a1`, `chat:${H}:a2`]);
  assert.equal(z.scopeOf({ type: 'inbox' }, H), 'inbox');
  assert.equal(z.scopeOf({ type: 'chat', dir: H }, H), 'inbox');
  assert.equal(z.scopeOf({ type: 'chat', dir: A }, H), 'project');
  assert.equal(z.scopeOf({ type: 'chat', dir: H }, null), 'project'); // the folder not known yet
  assert.equal(z.scopeOf({ type: 'all' }, H), 'all');
  assert.equal(z.isGlobal({ type: 'chat', dir: H }, H), true);
  assert.equal(z.isGlobal({ type: 'chat', dir: A }, H), false);
});

test('Inbox scope: the projects’ tabs stay open behind it and come back with their project', () => {
  // the Assistant's conversations are not on a project's bar, the project's are back
  assert.deepEqual(keys(z.visibleTabs(homeList, 'term:1', A, H)), ['overview', 'term:1', `chat:${A}:c1`]);
  // All projects still shows everything
  assert.equal(z.visibleTabs(homeList, 'all', A, H).length, homeList.length - 1);
  // a project's last tab survives a visit to the Inbox (Inbox tabs are not remembered)
  const last = {};
  z.remember(last, homeList[2], A, H); // term:1
  z.remember(last, { key: 'inbox', type: 'inbox' }, A, H);
  z.remember(last, homeList[8], A, H); // an Assistant's conversation
  assert.deepEqual(J(last), { [A]: 'term:1' });
  assert.equal(z.lastTab(homeList, last, A), 'term:1');
});

test('Inbox scope: closing a conversation and Cmd/Ctrl+1..9 stay on the Inbox’s bar', () => {
  const bar = z.visibleTabs(homeList, `chat:${H}:a2`, A, H);
  assert.equal(J(z.neighbour(bar, `chat:${H}:a2`)).key, `chat:${H}:a1`);
  assert.equal(J(z.neighbour(bar, `chat:${H}:a1`)).key, `chat:${H}:a2`);
  assert.equal(J(z.nthTab(bar, 1)).key, 'inbox');
  assert.equal(J(z.nthTab(bar, 3)).key, `chat:${H}:a2`);
  assert.equal(z.nthTab(bar, 4), null);
  // the only conversation, no Inbox tab: nothing on the bar takes over (app.js then opens the Inbox)
  const one = z.visibleTabs(homeList.filter((t) => t.key !== 'inbox' && t.key !== `chat:${H}:a2`), `chat:${H}:a1`, A, H);
  assert.equal(z.neighbour(one, `chat:${H}:a1`), null);
});

test('229 e2: Option+N goes to the last tab of a project, a closed one falls back to its most recent tab', () => {
  // the last tab while it is open
  assert.equal(z.jumpTab(list, { [A]: `chat:${A}:c1` }, [], A), `chat:${A}:c1`);
  // the Overview remembered stays the Overview
  assert.equal(z.jumpTab(list, { [A]: 'overview' }, ['term:1'], A), 'overview');
  // closed last tab: the most recent other tab of the project (not another project's)
  assert.equal(z.jumpTab(list, { [A]: 'term:9' }, ['term:9', 'term:2', 'term:1', `chat:${A}:c1`], A), 'term:1');
  // not in the recent list: the project's newest tab opened by the user
  assert.equal(z.jumpTab(list, { [A]: 'term:9' }, [], A), `chat:${A}:c1`);
  assert.equal(z.jumpTab([...list.slice(0, 2), { ...list[2] }, { key: `chat:${A}:c2`, type: 'chat', dir: A, id: 'c2', auto: true }], {}, null, A), 'term:1');
  // no tabs of the project: its Overview
  assert.equal(z.jumpTab(list, {}, [], '/u/me/empty'), 'overview');
  // touch: most recent first, no duplicates, capped
  assert.deepEqual(J(z.touch(['a', 'b', 'c'], 'b')), ['b', 'a', 'c']);
  assert.deepEqual(J(z.touch(null, 'a')), ['a']);
  assert.equal(z.touch(Array.from({ length: 300 }, (_, i) => `k${i}`), 'x').length, 200);
});

test('253: Back of a window leads to its project, not to where all projects are', () => {
  const task = { key: `task:${A}:t0`, type: 'task', dir: A, id: 't0' };
  const tabs = [...list, task];
  const tabOf = (k) => tabs.find((t) => t.key === k) || null;
  const known = (d) => d === A || d === N;
  const back = (t) => J(z.backOf(t, tabOf, known));
  const term = { key: 'term:1', type: 'term', dir: A };
  // from the list of projects, All projects, a session of another project or of this one, after a reload
  for (const mobFrom of ['projects', 'all', 'term:2', `chat:${A}:c1`, 'term:gone', undefined]) assert.deepEqual(back({ ...term, mobFrom }), { project: A }, String(mobFrom));
  assert.deepEqual(back({ ...task, mobFrom: 'all' }), { project: A });
  // opened in the Inbox: the Inbox
  assert.equal(back({ ...term, mobFrom: 'inbox' }), 'inbox');
  // a part of another window of the same project: that window
  assert.equal(back({ key: 'f', type: 'file', dir: A, mobFrom: 'term:1' }), 'term:1');
  assert.equal(back({ key: 'r', type: 'run', dir: A, runId: 'r', mobFrom: task.key }), task.key);
  assert.deepEqual(back({ key: 'f', type: 'file', dir: A, mobFrom: 'term:2' }), { project: A });
  assert.deepEqual(back({ key: 'r', type: 'run', dir: A, runId: 'r', mobFrom: 'term:1' }), { project: A });
  // no known project (the Assistant's folder, a file without one): where it was opened from
  assert.equal(back({ key: 'x', type: 'term', dir: '/u/me/asst', mobFrom: 'projects' }), 'projects');
  assert.equal(back({ key: 'x', type: 'file', dir: '', mobFrom: 'term:1' }), 'term:1');
  assert.equal(back({ key: 'x', type: 'term', dir: '/u/me/asst' }), null);
  assert.equal(z.backOf(null, tabOf, known), null);
});

test('the page loads the helper via app.js ESM and serve / the PWA ship it', () => {
  const html = fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8');
  assert.match(html, /<script\s+type="module"\s+src="app\.js"><\/script>/);
  const app = fs.readFileSync(new URL('../desktop/renderer/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes("import './tab-scope.js';"));
  assert.match(fs.readFileSync(new URL('../src/server/serve.js', import.meta.url), 'utf8'), /'\/tab-scope\.js'/);
  assert.match(fs.readFileSync(new URL('../desktop/renderer/pwa/sw.js', import.meta.url), 'utf8'), /'tab-scope\.js'/);
});
