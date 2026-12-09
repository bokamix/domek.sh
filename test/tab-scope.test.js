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

test('All projects: every window, no Overview; the Inbox joins the selected project’s bar', () => {
  const all = ['all', 'term:1', `file:${N}:README.md`, 'term:2', 'file:out:r1:x.md', `chat:${A}:c1`, 'inbox'];
  assert.deepEqual(keys(z.visibleTabs(list, 'all', A)), all);
  assert.deepEqual(keys(z.visibleTabs(list, 'inbox', N)), ['overview', `file:${N}:README.md`, 'term:2', 'inbox']);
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

test('the page loads the helper before app.js and serve / the PWA ship it', () => {
  const html = fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('tab-scope.js') > 0 && html.indexOf('tab-scope.js') < html.indexOf('app.js'));
  assert.match(fs.readFileSync(new URL('../src/serve.js', import.meta.url), 'utf8'), /'\/tab-scope\.js'/);
  assert.match(fs.readFileSync(new URL('../desktop/renderer/pwa/sw.js', import.meta.url), 'utf8'), /'tab-scope\.js'/);
});
