// "Add folder" search (src/dirsearch.js): listing, flags, refusals outside $HOME, ranking, path mode,
// cache, non-blocking index build, the serve API (401/403). Everything on a temporary HOME – never the real one.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-dirsearch-')));
const HOME = path.join(tmp, 'home');
process.env.HOME = HOME; // the shared instance (serve) uses os.homedir()
process.env.CCS_HOME = path.join(tmp, 'zb');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');

const mk = (rel, files = []) => {
  const d = path.join(HOME, rel);
  fs.mkdirSync(d, { recursive: true });
  for (const f of files) {
    if (f === '.git') fs.mkdirSync(path.join(d, '.git'), { recursive: true });
    else fs.writeFileSync(path.join(d, f), f.endsWith('.json') ? JSON.stringify({ schedules: [] }) : 'x');
  }
  return d;
};
const DAY = 86400;
const setAge = (rel, days) => {
  const t = Date.now() / 1000 - days * DAY;
  fs.utimesSync(path.join(HOME, rel), t, t);
};

mk('code/newsbot', ['.git', 'package.json']);
mk('code/news-archive');
const sched = mk('code/scheduler', ['domek.json', 'CLAUDE.md']);
mk('code/deep/a/b/c/deepproj', ['package.json']); // code=1 deep=2 a=3 b=4 – c and deeper are past the index depth
mk('code/alpha-app', ['package.json']);
mk('docs/alpha-api', ['package.json']);
mk('docs/old-news-notes');
mk('node_modules/newsmod', ['package.json']);
mk('Library/newslib', ['.git']);
mk('.hidden/newshidden', ['.git']);
mk('.config');
for (let i = 0; i < 300; i++) mk(`bulk/d${String(i).padStart(3, '0')}`);
fs.writeFileSync(path.join(HOME, 'file.txt'), 'secret');
const outside = path.join(tmp, 'outside');
fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
fs.mkdirSync(path.join(outside, 'outproj', '.git'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'home2')); // a sibling whose name starts with the home path
fs.symlinkSync(outside, path.join(HOME, 'outlink'));
fs.symlinkSync(path.join(HOME, 'code'), path.join(HOME, 'inlink'));
setAge('code/alpha-app', 100);
setAge('docs/alpha-api', 2);

const { registerProject } = await import('../src/core/registry.js');
registerProject(sched, { approve: true });
const { createDirSearch, searchDirs: sharedSearch } = await import('../src/files/dirsearch.js');
const ds = createDirSearch({ home: HOME, spotlight: false, firstWaitMs: 10000 });

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const names = (l) => l.map((d) => d.name);

test('listHomeDirs: only folders, flags, symlinks inside $HOME, hidden only with a "." prefix', async () => {
  const r = await ds.listHomeDirs('~');
  assert.equal(r.ok, true);
  assert.equal(r.path, HOME);
  assert.equal(r.parent, null);
  const n = names(r.dirs);
  for (const x of ['code', 'docs', 'bulk', 'inlink']) assert.ok(n.includes(x), x);
  for (const x of ['outlink', 'file.txt', '.hidden', '.config']) assert.ok(!n.includes(x), x);
  assert.equal(r.dirs.find((d) => d.name === 'inlink').link, true);

  const c = await ds.listHomeDirs('~/code/');
  assert.equal(c.parent, HOME);
  const by = Object.fromEntries(c.dirs.map((d) => [d.name, d]));
  assert.equal(by.newsbot.project, true);
  assert.equal(by.newsbot.hasConfig, false);
  assert.equal(by.newsbot.registered, false);
  assert.equal(by.scheduler.hasConfig, true);
  assert.equal(by.scheduler.registered, true);
  assert.equal(by['news-archive'].project, false);
  assert.ok(!('content' in by.newsbot) && !('files' in by.newsbot));

  const h = await ds.listHomeDirs('~', { prefix: '.' });
  assert.deepEqual(names(h.dirs).sort(), ['.config', '.hidden']);
  const p = await ds.listHomeDirs(HOME, { prefix: 'co' });
  assert.equal(p.dirs[0].name, 'code');
  // a path into a hidden folder typed explicitly is listed normally
  assert.deepEqual(names((await ds.listHomeDirs('~/.hidden')).dirs), ['newshidden']);
  // relative = relative to $HOME
  assert.equal((await ds.listHomeDirs('code')).path, path.join(HOME, 'code'));
});

test('listHomeDirs: refuses everything outside $HOME (/etc, .., symlink, sibling, ~user, bad input)', async () => {
  for (const bad of ['/etc', '/', '~/..', '~/../outside', '~/outlink', '~/outlink/.git', `${HOME}/../home2`, `${HOME}2`, '../..', '~root', '~/nope', '~/file.txt', 5, { a: 1 }, 'a\0b', 'x'.repeat(5000)]) {
    const r = await ds.listHomeDirs(bad);
    assert.equal(r.ok, false, String(bad).slice(0, 40));
    assert.ok(!r.dirs);
  }
});

test('searchDirs: fuzzy ranking – projects first, name before path, newer first; skipped and deep folders are not indexed', async () => {
  await ds.ready();
  const r = await ds.searchDirs('news');
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'search');
  const n = names(r.results);
  assert.equal(n[0], 'newsbot'); // project + name starts with
  assert.ok(n.indexOf('news-archive') < n.indexOf('old-news-notes')); // starts with before contains
  for (const x of ['newsmod', 'newslib', 'newshidden']) assert.ok(!n.includes(x), x);

  assert.deepEqual(names((await ds.searchDirs('alpha')).results).slice(0, 2), ['alpha-api', 'alpha-app']); // newer first
  assert.deepEqual(names((await ds.searchDirs('deepproj')).results), []);
  assert.ok(names((await ds.searchDirs('b')).results).includes('b')); // depth 4 is indexed
  // path match + name match, several words
  const s = await ds.searchDirs('code sched');
  assert.equal(s.results[0].name, 'scheduler');
  assert.equal(s.results[0].registered, true);
  assert.equal(s.results[0].hasConfig, true);
  // fuzzy subsequence
  assert.equal((await ds.searchDirs('nwsbt')).results[0].name, 'newsbot');
  assert.ok((await ds.searchDirs('news')).results.length <= 30);
  assert.deepEqual((await ds.searchDirs('')).results, []);
  assert.equal((await ds.searchDirs(42)).ok, false);
});

test('the index does not follow symlinks (none outside $HOME, no duplicates through a link inside)', async () => {
  await ds.ready();
  assert.deepEqual((await ds.searchDirs('outproj')).results, []);
  assert.deepEqual((await ds.searchDirs('outlink')).results, []);
  assert.equal((await ds.searchDirs('newsbot')).results.filter((r) => r.name === 'newsbot').length, 1);
});

test('Spotlight supplement: only deep projects inside $HOME (not hidden, node_modules, outside, through a symlink)', async () => {
  const deep = path.join(HOME, 'code/deep/a/b/c/deepproj');
  const files = [
    path.join(deep, 'CLAUDE.md'),
    path.join(HOME, 'node_modules/newsmod/CLAUDE.md'),
    path.join(HOME, '.hidden/newshidden/CLAUDE.md'),
    path.join(outside, 'outproj/CLAUDE.md'),
    path.join(HOME, 'outlink/outproj/CLAUDE.md'),
    path.join(HOME, 'code/deep/a/b/c/CLAUDE.md'), // folder exists but is not a project → not added
  ];
  let asked = null;
  const sp = createDirSearch({ home: HOME, firstWaitMs: 10000, spotlight: async (h) => ((asked = h), files) });
  await sp.ready();
  assert.equal(asked, HOME);
  const r = await sp.searchDirs('deepproj');
  assert.deepEqual(names(r.results), ['deepproj']);
  assert.equal(r.results[0].project, true);
  for (const q of ['outproj', 'newsmod', 'newshidden']) assert.deepEqual((await sp.searchDirs(q)).results, [], q);
  assert.ok(!names((await sp.searchDirs('c')).results).includes('c'));
  assert.ok(names((await sp.suggestedProjects()).suggested).includes('deepproj'));
});

test('searchDirs: "/" and "~" = path mode, "." = hidden folders of $HOME', async () => {
  const a = await ds.searchDirs('~/co');
  assert.equal(a.mode, 'path');
  assert.equal(a.path, HOME);
  assert.equal(a.results[0].name, 'code');
  const b = await ds.searchDirs(`${HOME}/code/`);
  assert.ok(names(b.results).includes('newsbot'));
  const c = await ds.searchDirs('~/code/ne');
  assert.deepEqual(names(c.results).sort(), ['news-archive', 'newsbot']);
  assert.equal((await ds.searchDirs('/etc/')).ok, false);
  assert.equal((await ds.searchDirs('~/../')).ok, false);
  assert.deepEqual(names((await ds.searchDirs('.hid')).results), ['.hidden']);
});

test('cache: the second search does not scan; a stale index is rebuilt in the background, the old one is used meanwhile', async () => {
  const c = createDirSearch({ home: HOME, spotlight: false, firstWaitMs: 10000 });
  await c.searchDirs('news');
  await c.searchDirs('alpha');
  await c.suggestedProjects();
  assert.equal(c.stats().builds, 1);

  const stale = createDirSearch({ home: HOME, spotlight: false, ttlMs: 0, firstWaitMs: 10000 });
  await stale.ready();
  assert.equal(stale.stats().builds, 1);
  const r = await stale.searchDirs('news'); // stale → a new build starts, results come from the old index
  assert.equal(stale.stats().builds, 2);
  assert.equal(r.results[0].name, 'newsbot');
  assert.equal(r.indexing, true);
  await stale.ready();
});

test('index build is async (the event loop keeps running) and limited by size', async () => {
  const c = createDirSearch({ home: HOME, spotlight: false, concurrency: 2 });
  let ticks = 0;
  let h;
  const tick = () => {
    ticks++;
    h = setImmediate(tick);
  };
  h = setImmediate(tick);
  await c.ready();
  clearImmediate(h);
  assert.ok(ticks > 10, `ticks: ${ticks}`);
  assert.ok(c.stats().dirs > 300);
  assert.equal(c.stats().truncated, false);

  const small = createDirSearch({ home: HOME, spotlight: false, maxDirs: 20, concurrency: 4 });
  await small.ready();
  assert.equal(small.stats().truncated, true);
  assert.ok(small.stats().dirs <= 30);
});

test('suggestedProjects: recently used (registered) + home + not-yet-added projects', async () => {
  const r = await ds.suggestedProjects();
  assert.equal(r.ok, true);
  assert.equal(r.home, HOME);
  assert.deepEqual(r.recent.map((p) => p.path), [sched]);
  const s = names(r.suggested);
  assert.ok(s.includes('newsbot') && s.includes('alpha-api'));
  assert.ok(!s.includes('scheduler') && !s.includes('newsmod') && !s.includes('news-archive'));
  assert.ok(r.suggested.length <= 10);
  assert.ok(r.suggested.every((p) => !p.registered));
});

test('API: listHomeDirs / searchDirs / suggestedProjects behind the token and the Origin check', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'test-token-dirsearch-123456';
  const open = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${open.port}`;
  const call = async (name, args, headers) => {
    const r = await fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const AUTH = { Authorization: `Bearer ${TOKEN}` };
  try {
    for (const [m, a] of [['listHomeDirs', ['~']], ['searchDirs', ['news']], ['suggestedProjects', []]]) {
      assert.equal((await call(m, a, {})).status, 401, m);
      assert.equal((await call(m, a, { ...AUTH, Origin: 'http://evil.example' })).status, 403, m);
      const ok = await call(m, a, { ...AUTH, Origin: base });
      assert.equal(ok.status, 200, m);
      assert.equal(ok.body.result.ok, true, m);
    }
    const l = await call('listHomeDirs', ['~/code'], AUTH);
    assert.ok(names(l.body.result.dirs).includes('newsbot'));
    assert.equal((await call('listHomeDirs', ['/etc'], AUTH)).body.result.ok, false);
    assert.equal((await call('searchDirs', ['~/outlink/'], AUTH)).body.result.ok, false);
    assert.equal(typeof sharedSearch, 'function');
  } finally {
    await open.close();
    hub.stop?.();
  }
});

// ---------- 113: fresh folders and "~name" ----------
test('113: a folder made after the index was built shows up at once (two shallow levels read live, same safety rules)', async () => {
  const c = createDirSearch({ home: HOME, spotlight: false, firstWaitMs: 10000 });
  await c.ready();
  const builds = c.stats().builds;
  mk('freshly-made', ['package.json']);
  mk('code/freshly-two');
  mk('.freshly-hidden');
  mk('node_modules/freshly-mod');
  mk('code/deep/a/freshly-deep'); // depth 4: waits for the next index build
  fs.mkdirSync(path.join(outside, 'freshly-out'));
  fs.symlinkSync(path.join(outside, 'freshly-out'), path.join(HOME, 'freshly-link'));
  const r = await c.searchDirs('freshly');
  assert.equal(r.ok, true);
  assert.deepEqual(names(r.results), ['freshly-made', 'freshly-two']);
  assert.equal(r.results[0].path, path.join(HOME, 'freshly-made'));
  assert.equal(r.results[0].project, true); // flags of the live hit are read
  assert.ok(r.results.every((d) => d.path.startsWith(HOME + path.sep)));
  assert.equal(c.stats().builds, builds); // no rebuild needed for that
  // no duplicates once the index has them
  await c.ready();
  const again = await c.createFolder('~', 'freshly-three');
  assert.equal(again.ok, true);
  await c.ready();
  const n = names((await c.searchDirs('freshly')).results);
  assert.equal(n.filter((x) => x === 'freshly-made').length, 1);
  assert.ok(n.includes('freshly-three') && n.includes('freshly-deep'));
  for (const x of ['.freshly-hidden', 'freshly-mod', 'freshly-link', 'freshly-out']) assert.ok(!n.includes(x), x);
});

test('113: opening the dialog (suggestedProjects) rebuilds an index older than openStaleMs in the background', async () => {
  const c = createDirSearch({ home: HOME, spotlight: false, firstWaitMs: 10000, openStaleMs: 0 });
  await c.ready();
  assert.equal(c.stats().builds, 1);
  mk('opened-later', ['.git']);
  const r = await c.suggestedProjects();
  assert.equal(r.indexing, true); // the old index is shown meanwhile, the window asks again
  assert.equal(c.stats().builds, 2);
  await c.ready();
  assert.ok(names((await c.suggestedProjects()).suggested).includes('opened-later'));
  const fresh = createDirSearch({ home: HOME, spotlight: false, firstWaitMs: 10000 }); // default 10 s
  await fresh.ready();
  await fresh.suggestedProjects();
  assert.equal(fresh.stats().builds, 1);
});

test('113: "~sm" works like "~/sm"; nothing outside $HOME through "~name"', async () => {
  const a = await ds.searchDirs('~co');
  const b = await ds.searchDirs('~/co');
  assert.equal(a.mode, 'path');
  assert.deepEqual({ ...a, query: null }, { ...b, query: null });
  assert.equal(a.results[0].name, 'code');
  assert.deepEqual(names((await ds.searchDirs('~code/ne')).results).sort(), ['news-archive', 'newsbot']);
  assert.ok(names((await ds.searchDirs('~code/')).results).includes('newsbot'));
  assert.equal((await ds.searchDirs('~root/')).ok, false); // = ~/root/ – missing, never /var/root
  assert.equal((await ds.searchDirs('~outlink/')).ok, false);
  assert.equal((await ds.searchDirs('~../')).ok, false);
  assert.deepEqual(names((await ds.searchDirs('~.hid')).results), ['.hidden']); // explicit "." prefix only
});

// ---------- 073: "New folder…" ----------
test('createFolder: creates one folder inside $HOME, optional git init, the index sees it', async () => {
  await ds.searchDirs('news'); // an index exists
  const r = await ds.createFolder('~/code', 'brand-new');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.path, path.join(HOME, 'code', 'brand-new'));
  assert.ok(fs.statSync(r.path).isDirectory());
  assert.ok(!fs.existsSync(path.join(r.path, '.git')));
  await ds.ready();
  assert.ok((await ds.searchDirs('brand-new')).results.some((d) => d.path === r.path));
  // ~ itself, absolute path inside $HOME, names with spaces and unicode
  assert.equal((await ds.createFolder('~', 'Nowy projekt ż')).ok, true);
  assert.ok(fs.existsSync(path.join(HOME, 'Nowy projekt ż')));
  assert.equal((await ds.createFolder(path.join(HOME, 'docs'), 'abs')).ok, true);
  const g = await ds.createFolder('~/code', 'with-git', { git: true });
  assert.equal(g.ok, true);
  assert.equal(g.git, true, g.gitError);
  assert.ok(fs.existsSync(path.join(HOME, 'code', 'with-git', '.git')));
});

test('createFolder: refuses outside $HOME, "..", existing folders and files, bad names; never creates parents', async () => {
  for (const [parent, name] of [
    ['/tmp', 'x'],
    [outside, 'x'],
    ['~/outlink', 'x'], // a symlink leading outside
    ['~/..', 'x'],
    [`${HOME}/../home2`, 'x'],
    ['~/does-not-exist', 'x'],
    ['~/file.txt', 'x'],
    ['~root', 'x'],
    [5, 'x'],
  ]) {
    const r = await ds.createFolder(parent, name);
    assert.equal(r.ok, false, `${parent}`);
  }
  assert.ok(!fs.existsSync(path.join(outside, 'x')));
  assert.ok(!fs.existsSync(path.join(tmp, 'x')));
  assert.ok(!fs.existsSync(path.join(HOME, 'does-not-exist')));
  for (const name of ['', '   ', ' lead', 'trail ', '.', '..', '../escape', 'a/b', 'a\\b', 'a\0b', 'a\nb', '.hidden2', '~x', 'x'.repeat(256), 5, null]) {
    const r = await ds.createFolder('~', name);
    assert.equal(r.ok, false, JSON.stringify(name));
    assert.ok(r.error);
  }
  assert.ok(!fs.existsSync(path.join(tmp, 'escape')));
  // never overwrites: an existing folder or file
  const before = fs.readdirSync(path.join(HOME, 'code', 'newsbot')).sort();
  const e = await ds.createFolder('~/code', 'newsbot');
  assert.equal(e.ok, false);
  assert.match(e.error, /already exists/);
  assert.deepEqual(fs.readdirSync(path.join(HOME, 'code', 'newsbot')).sort(), before);
  assert.equal((await ds.createFolder('~', 'file.txt')).ok, false);
  assert.equal(fs.readFileSync(path.join(HOME, 'file.txt'), 'utf8'), 'secret');
});

test('createFolder: the desktop variant (anywhere) accepts an absolute existing parent outside $HOME, same name rules', async () => {
  const r = await ds.createFolder(outside, 'desk', { anywhere: true });
  assert.equal(r.ok, true, r.error);
  assert.ok(fs.statSync(path.join(outside, 'desk')).isDirectory());
  assert.equal((await ds.createFolder(outside, '..', { anywhere: true })).ok, false);
  assert.equal((await ds.createFolder(path.join(outside, 'nope'), 'x', { anywhere: true })).ok, false);
  assert.equal((await ds.createFolder(outside, 'desk', { anywhere: true })).ok, false);
});

test('API: createFolder behind the token, only inside $HOME on the web, in all four places', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'test-token-createfolder-123456';
  const open = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${open.port}`;
  const call = async (args, headers) => {
    const r = await fetch(`${base}/api/createFolder`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const AUTH = { Authorization: `Bearer ${TOKEN}` };
  try {
    assert.equal((await call(['~', 'web-x'], {})).status, 401);
    assert.equal((await call(['~', 'web-x'], { ...AUTH, Origin: 'http://evil.example' })).status, 403);
    assert.ok(!fs.existsSync(path.join(HOME, 'web-x')));
    const ok = await call(['~', 'web-new', { git: true }], AUTH);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.result.ok, true, ok.body.result.error);
    assert.ok(fs.existsSync(path.join(HOME, 'web-new', '.git')));
    // the web never gets "anywhere", even if asked
    const out = await call([outside, 'web-out', { anywhere: true }], AUTH);
    assert.equal(out.body.result.ok, false);
    assert.ok(!fs.existsSync(path.join(outside, 'web-out')));
    assert.equal((await call(['~', '../web-escape'], AUTH)).body.result.ok, false);
    assert.equal((await call(['~/..', 'web-escape'], AUTH)).body.result.ok, false);
    assert.ok(!fs.existsSync(path.join(tmp, 'web-escape')));
    assert.equal((await call(['~', 'web-new'], AUTH)).body.result.ok, false); // exists
  } finally {
    await open.close();
    hub.stop?.();
  }
  const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
  assert.match(read('../desktop/preload.cjs'), /createFolder: \(parent, name, opts\) => ipcRenderer\.invoke\('ccs:createFolder', parent, name, opts\)/);
  assert.match(read('../desktop/main.js'), /handle\('ccs:createFolder'/);
  assert.match(read('../desktop/renderer/web-api.js'), /createFolder: api\('createFolder'\)/);
  assert.match(read('../src/server/serve.js'), /createFolder: async \(parent, name, opts\)/);
});
