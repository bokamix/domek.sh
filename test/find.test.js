// 261 e3: which added project a folder belongs to (a link to it opens the Files panel) and the search by name (src/files/find.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-find-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
const { folderPlace, searchFiles, forgetFound, MAX_FOUND } = await import('../src/files/find.js');
const { linkedInfo, extractLinkedPaths } = await import('../src/files/linked-files.js');
const { newFile } = await import('../src/files/ops.js');
const { listDir } = await import('../src/files/files.js');

const mk = (...p) => (fs.mkdirSync(path.join(tmp, ...p), { recursive: true }), path.join(tmp, ...p));
const put = (p, text = 'x\n') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, text), p);
const shop = mk('shop');
const deep = '.claude/worktrees/feature-2/docs/guides/handbook/img';
mk('shop', deep);
mk('shop', '.git', 'hooks');
const inner = mk('shop', 'packages', 'inner');
mk('shop', 'packages', 'inner', 'src');
mk('shop', 'packages', 'other');
const second = mk('second');
mk('second', 'out');
mk('shop-old', 'x');
mk('away', 'sub');
put(path.join(shop, 'a.txt'));
fs.symlinkSync(path.join(tmp, 'away'), path.join(shop, 'leads-out'));
fs.symlinkSync('packages', path.join(shop, 'leads-in'));
const linked = path.join(tmp, 'by-link'); // a project added through a link
fs.symlinkSync(second, linked);
const dirs = [shop, inner, second];

test('folderPlace: the deepest project that holds the folder, hidden ones too, with or without the slash', () => {
  assert.deepEqual(folderPlace(dirs, path.join(shop, deep)), { dir: shop, rel: deep });
  assert.deepEqual(folderPlace(dirs, `${path.join(shop, deep)}/`), { dir: shop, rel: deep });
  assert.deepEqual(folderPlace(dirs, shop), { dir: shop, rel: '' });
  assert.deepEqual(folderPlace(dirs, path.join(second, 'out')), { dir: second, rel: 'out' });
  for (const list of [dirs, [...dirs].reverse()]) {
    assert.deepEqual(folderPlace(list, path.join(inner, 'src')), { dir: inner, rel: 'src' });
    assert.deepEqual(folderPlace(list, inner), { dir: inner, rel: '' });
    assert.deepEqual(folderPlace(list, path.join(shop, 'packages')), { dir: shop, rel: 'packages' });
  }
  assert.deepEqual(folderPlace([linked], path.join(second, 'out')), { dir: linked, rel: 'out' }, 'the real path of a project added through a link');
  assert.deepEqual(folderPlace([linked], path.join(linked, 'out')), { dir: linked, rel: 'out' });
});

test('folderPlace: outside the projects → undefined; in one, but not shown there → null', () => {
  assert.equal(folderPlace(dirs, path.join(tmp, 'away')), undefined);
  assert.equal(folderPlace(dirs, path.join(tmp, 'shop-old', 'x')), undefined, 'a longer name is another folder');
  assert.equal(folderPlace([], shop), undefined);
  for (const p of ['.git', '.git/hooks', 'leads-out', 'leads-out/sub', 'nothing', 'a.txt', '../away']) assert.equal(folderPlace(dirs, `${shop}/${p}`), null, p);
  assert.deepEqual(folderPlace(dirs, path.join(shop, 'leads-in', 'other')), { dir: shop, rel: 'leads-in/other' });
});

test('a link’s check says where the folder is; the rules of linked files are the same as before', () => {
  const ask = (said, p, dir = shop) => linkedInfo(extractLinkedPaths([said]), p, { dir, head: true, projects: dirs });
  assert.deepEqual(ask('', path.join(shop, deep)).at, { dir: shop, rel: deep }); // its own project: no mention needed
  assert.deepEqual(ask(`see ${second}/out/`, path.join(second, 'out')).at, { dir: second, rel: 'out' });
  assert.equal(ask('', path.join(second, 'out')).ok, false, 'another project: named in the session, or no link');
  mk('second', 'api-keys');
  assert.equal(ask(`see ${second}/api-keys/`, path.join(second, 'api-keys')).ok, false, 'the list of sensitive names holds');
  const out = ask(`see ${tmp}/away/`, path.join(tmp, 'away'));
  assert.deepEqual([out.ok, out.kind, 'at' in out], [true, 'folder', false], 'outside: as before, no place');
  assert.equal(ask(`${shop}/leads-out`, path.join(shop, 'leads-out')).ok, false);
  assert.equal(ask(`${shop}/leads-out/sub`, path.join(shop, 'leads-out', 'sub')).at, null);
  assert.equal(linkedInfo(new Set(), path.join(shop, deep), { dir: shop, projects: dirs }).ok, false, 'never its content');
  assert.equal('at' in linkedInfo(new Set(), path.join(shop, 'a.txt'), { dir: shop, head: true, projects: dirs }), false);
});

test('Messages: a folder with a slash, a hidden one, file:// – candidates; the soft ones do not count as named for the server', () => {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/viewer.js', import.meta.url), 'utf8'), ctx);
  const view = ctx.window.zbView;
  const of = (s) => JSON.parse(JSON.stringify(view.mdInline(s))).filter((x) => x.path).map((x) => [x.path, !!x.soft]);
  assert.deepEqual(of(`in ${shop}/${deep}/.`), [[`${shop}/${deep}`, false]]);
  assert.deepEqual(of('`/p/x/` /p/.worktrees/ `/p/.worktrees` [img](/p/img/) [i](file:///p/i%20j/)'), [['/p/x', false], ['/p/.worktrees', true], ['/p/.worktrees', true], ['/p/img', true], ['/p/i j', true]]);
  assert.deepEqual(of('/a/.b-c.d/x.js /a/.foo/bar.txt'), [['/a/.b-c.d/x.js', false], ['/a/.foo/bar.txt', false]]);
  assert.deepEqual(of('[x](/clear/) `/clear/` /a/../b/'), [['/clear', true]]);
  assert.deepEqual([...view.linkedPaths('/p/.worktrees/ [img](/p/img/) `/p/x/`')], ['/p/x']);
  assert.deepEqual([...view.blockPaths('```\nfile:///p/img/ /p/q/\n```')], ['/p/q']);
  assert.equal(view.fileUrlPath('file:///p/img/'), null);
  assert.equal(view.fileUrlPath('file://mac.local/p/img/', view.softPath), '/p/img');
});

const names = (r) => r.items.map((x) => x.path);
test('search: name before path, shallow before deep, folders too; letter case and accents; node_modules and .git left out', async () => {
  const p = mk('look');
  for (const f of ['src/basket.js', 'src/old/basket.test.js', 'basket/readme.md', 'docs/Żółw basket.md', 'node_modules/basket/i.js', 'pkg/node_modules/basket.js', '.git/basket', '.claude/worktrees/w1/src/basket.js']) put(path.join(p, f));
  put(path.join(tmp, 'away', 'basket.out'));
  fs.symlinkSync(path.join(tmp, 'away', 'basket.out'), path.join(p, 'basket-out'));
  fs.symlinkSync('src', path.join(p, 'basket-in'));
  assert.equal((await listDir(p)).search, true);
  const r = await searchFiles(p, 'Basket');
  assert.deepEqual(names(r), ['basket', 'basket-in', 'src/basket.js', 'src/old/basket.test.js', '.claude/worktrees/w1/src/basket.js', 'docs/Żółw basket.md', 'basket/readme.md']);
  assert.deepEqual(r.items.slice(0, 3).map((x) => x.dir), [true, true, false]);
  assert.deepEqual([r.total, r.partial], [7, false]);
  assert.deepEqual(names(await searchFiles(p, 'zolw')), ['docs/Żółw basket.md']);
  assert.deepEqual(names(await searchFiles(p, 'żółw'.normalize('NFD'))), ['docs/Żółw basket.md']);
  assert.deepEqual(names(await searchFiles(p, 'src/bask')), ['src/basket.js', '.claude/worktrees/w1/src/basket.js']);
  assert.deepEqual(names(await searchFiles(p, 'old js')), ['src/old/basket.test.js']);
  assert.deepEqual(names(await searchFiles(p, `${p}/src/old/`)), ['src/old', 'src/old/basket.test.js']);
  assert.deepEqual((await searchFiles(p, '   ')).items, []);
  assert.deepEqual((await searchFiles(p, 'no such')).total, 0);
  assert.equal((await searchFiles(p, null)).ok, false);
  assert.equal((await searchFiles(path.join(tmp, 'gone'), 'x')).ok, false);
  newFile(p, 'basket-new.txt'); // made from the app: found at once
  assert.ok(names(await searchFiles(p, 'basket-new')).length);
});

test('search: a long list and a large project are cut, and it says so; the server goes on meanwhile', async () => {
  const p = mk('large');
  for (let d = 0; d < 30; d++) {
    mk('large', `d${d}`);
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(p, `d${d}`, `item-${i}.txt`), '');
  }
  forgetFound();
  let turns = 0;
  const t = setInterval(() => turns++, 1);
  const r = await searchFiles(p, 'item');
  clearInterval(t);
  assert.deepEqual([r.items.length, r.total, r.partial], [MAX_FOUND, 9000, false]);
  assert.ok(turns > 0);
  const cut = await searchFiles(p, 'item', { max: 1000, ms: 5000 });
  assert.equal(cut.partial, true);
  assert.ok(cut.total < 1000);
  assert.equal((await searchFiles(p, 'item', { max: 1e6, ms: -1 })).partial, true);
});
