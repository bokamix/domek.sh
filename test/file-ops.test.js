// 261 e2: new file / folder, rename, move, delete and upload into a project's folder (src/files/ops.js, trash.js).
// The Trash is a stand-in program (DOMEK_TRASH_CMD) – nothing reaches the user's real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-ops-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
const trash = path.join(tmp, 'trash');
fs.mkdirSync(trash);
const cmd = path.join(tmp, 'to-trash.sh');
fs.writeFileSync(cmd, `#!/bin/sh\nexec mv -- "$1" ${JSON.stringify(trash)}/\n`, { mode: 0o755 });
process.env.DOMEK_TRASH_CMD = cmd;
const O = await import('../src/files/ops.js');
const { hasTrash, useTrash } = await import('../src/files/trash.js');
const { listDir, readFile, MAX_EDIT } = await import('../src/files/files.js');
const { UPLOAD_MAX } = await import('../src/files/uploads.js');
const { registerProject } = await import('../src/core/registry.js');

let n = 0;
/** src/a.js, src/deep/b.txt, docs/, outside of it ../out-N/secret.txt; the links in → src, out → the outside folder. */
function project() {
  const dir = path.join(tmp, `p${++n}`);
  const out = path.join(tmp, `out-${n}`);
  for (const d of [path.join(dir, 'src', 'deep'), path.join(dir, 'docs'), path.join(dir, '.git'), path.join(dir, '.domek'), out]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'a\n');
  fs.writeFileSync(path.join(dir, 'src', 'deep', 'b.txt'), 'b\n');
  fs.writeFileSync(path.join(dir, '.git', 'config'), 'git\n');
  fs.writeFileSync(path.join(dir, '.domek', 'data'), 'data\n');
  fs.writeFileSync(path.join(out, 'secret.txt'), 'secret\n');
  fs.symlinkSync('src', path.join(dir, 'in'));
  fs.symlinkSync(out, path.join(dir, 'out'));
  return { dir, out, at: (...p) => path.join(dir, ...p), read: (...p) => fs.readFileSync(path.join(dir, ...p), 'utf8') };
}
const there = (p) => !!fs.lstatSync(p, { throwIfNoEntry: false });
const del = async (dir, rel, opts = {}) => O.deleteEntry(dir, rel, { id: O.entryInfo(dir, rel).id, ...opts });
const up = (dir, folder, name, text, opts) => O.saveProjectFile(dir, folder, name, { stream: Readable.from([Buffer.from(text)]) }, opts);
/** fn runs with the first fs[name] in a project doing `before(...args)` first – something another program did a moment earlier. */
function racing(name, before, fn) {
  const was = fs[name];
  fs[name] = (...a) => {
    if (!String(a[0]).startsWith(path.join(tmp, 'p'))) return was(...a);
    fs[name] = was;
    before(...a);
    return was(...a);
  };
  try {
    return fn();
  } finally {
    fs[name] = was;
  }
}
const dataLeft = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.domek-tmp'));

test('new file and new folder: in the project, in a subfolder, through a link inside; the server says it can', async () => {
  const p = project();
  assert.equal((await listDir(p.dir, '')).manage, true);
  assert.equal(readFile(p.dir, 'src/a.js').manage, true);
  assert.equal(O.newFolder(p.dir, 'src/new').ok, true);
  const r = O.newFile(p.dir, 'src/new/.env');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.version, readFile(p.dir, 'src/new/.env').version); // the editor saves on from it
  assert.equal(O.newFile(p.dir, 'żółw 1.md', 'one\ntwo\n', { eol: 'crlf' }).path, 'żółw 1.md');
  assert.equal(p.read('żółw 1.md'), 'one\r\ntwo\r\n');
  assert.equal(O.newFile(p.dir, 'in/c.txt').ok, true);
  assert.ok(there(p.at('src', 'c.txt')));
});

test('paths that every action refuses', async () => {
  const p = project();
  const no = ['', '.', '..', '../x', 'src/../../x', path.join(p.out, 'x'), '/etc/x', 'C:\\x', 'a\\b', 'x\0', '.git', '.GIT/x', '.git/config', 'src/.git', '.domek', '.domek/data', '.Domek/x', '.zenobot/x', 'src/.domek/x', 'out/secret.txt', 'out/new', null, 5, {}];
  for (const rel of no) {
    const say = JSON.stringify(rel);
    assert.equal(O.newFile(p.dir, rel).ok, false, say);
    assert.equal(O.newFolder(p.dir, rel).ok, false, say);
    assert.equal(O.entryInfo(p.dir, rel).ok, false, say);
    assert.equal((await O.deleteEntry(p.dir, rel, { permanent: true })).ok, false, say);
    assert.equal(O.moveEntry(p.dir, rel, 'moved').ok, false, say);
    assert.equal(O.moveEntry(p.dir, 'src', rel).ok, false, say);
    if (typeof rel === 'string' && rel && rel !== '.') assert.equal((await up(p.dir, rel, 'f.txt', 'x')).ok, false, say);
  }
  for (const name of ['a/b', '..', '', ' x', '.git', '.domek', 'a\\b', 'a\nb', 'x'.repeat(300), undefined]) assert.equal((await up(p.dir, 'src', name, 'x')).ok, false, String(name));
  assert.equal(O.newFile('/no/such/project', 'x').ok, false);
  assert.equal(O.newFile(p.dir, 'nowhere/x').noFolder, true);
  assert.equal(O.newFile(p.dir, 'src/a.js/x').ok, false);
  // nothing happened, inside or outside
  assert.deepEqual(fs.readdirSync(p.dir).sort(), ['.domek', '.git', 'docs', 'in', 'out', 'src']);
  assert.deepEqual(fs.readdirSync(p.out), ['secret.txt']);
  assert.deepEqual(fs.readdirSync(p.at('.git')), ['config']);
  assert.deepEqual(fs.readdirSync(p.at('src')).sort(), ['a.js', 'deep']);
});

test('a taken name is never replaced: file, folder, a broken link', async () => {
  const p = project();
  fs.symlinkSync('/nowhere', p.at('broken'));
  for (const rel of ['src/a.js', 'docs', 'broken', 'out']) {
    assert.equal(O.newFile(p.dir, rel, 'mine').taken, true, rel);
    assert.equal(O.newFolder(p.dir, rel).taken, true, rel);
    assert.equal(O.moveEntry(p.dir, 'src/deep/b.txt', rel).taken, true, rel);
    assert.equal(O.moveEntry(p.dir, 'in', rel).taken, true, rel);
  }
  assert.equal(O.moveEntry(p.dir, 'src', 'docs').taken, true); // an empty folder too
  assert.equal(O.moveEntry(p.dir, 'src', 'broken').taken, true);
  assert.equal(p.read('src', 'a.js'), 'a\n');
  assert.equal(p.read('src', 'deep', 'b.txt'), 'b\n');
  assert.equal((await up(p.dir, 'src', 'a.js', 'mine')).taken, true);
  assert.equal(p.read('src', 'a.js'), 'a\n');
});

test('a name taken between the look and the action: still nothing replaced', async () => {
  const p = project();
  const agent = (f) => fs.writeFileSync(f, 'agent\n', { flag: 'wx' });
  let r = racing('openSync', (f) => agent(f), () => O.newFile(p.dir, 'one.txt', 'mine'));
  assert.equal(r.taken, true);
  assert.equal(p.read('one.txt'), 'agent\n');
  r = racing('linkSync', (_a, to) => agent(to), () => O.moveEntry(p.dir, 'src/a.js', 'two.js'));
  assert.equal(r.taken, true);
  assert.equal(p.read('two.js'), 'agent\n');
  assert.equal(p.read('src', 'a.js'), 'a\n');
  r = racing('mkdirSync', (to) => agent(to), () => O.moveEntry(p.dir, 'src', 'three'));
  assert.equal(r.taken, true);
  // the claimed folder was filled before the move
  r = racing('renameSync', (_a, to) => agent(path.join(to, 'x')), () => O.moveEntry(p.dir, 'src', 'four'));
  assert.equal(r.taken, true);
  assert.equal(p.read('four', 'x'), 'agent\n');
  assert.equal(p.read('src', 'a.js'), 'a\n');
  // the file was written anew while it moved: the new version stays where it was
  const link = fs.linkSync;
  fs.linkSync = (a, b) => (link(a, b), fs.writeFileSync(`${a}.new`, 'newer\n'), fs.renameSync(`${a}.new`, a));
  r = O.moveEntry(p.dir, 'src/a.js', 'five.js');
  fs.linkSync = link;
  assert.equal(r.ok, false);
  assert.equal(p.read('src', 'a.js'), 'newer\n');
  assert.equal(there(p.at('five.js')), false);
  // an upload whose name was taken while it came in
  const slow = Readable.from((async function* () {
    yield Buffer.from('mine');
    agent(p.at('up.txt'));
  })());
  assert.equal((await O.saveProjectFile(p.dir, '', 'up.txt', { stream: slow })).taken, true);
  assert.equal(p.read('up.txt'), 'agent\n');
  assert.deepEqual(dataLeft(p.dir), []);
});

test('rename and move: a file keeps its content and permissions, a folder goes whole; links go as links', () => {
  const p = project();
  fs.chmodSync(p.at('src', 'a.js'), 0o750);
  assert.deepEqual(O.moveEntry(p.dir, 'src/a.js', 'docs/z.js'), { ok: true, path: 'docs/z.js', dir: false });
  assert.equal(p.read('docs', 'z.js'), 'a\n');
  assert.equal(fs.statSync(p.at('docs', 'z.js')).mode & 0o777, 0o750);
  assert.equal(there(p.at('src', 'a.js')), false);
  assert.deepEqual(O.moveEntry(p.dir, 'src', 'docs/lib'), { ok: true, path: 'docs/lib', dir: true });
  assert.equal(p.read('docs', 'lib', 'deep', 'b.txt'), 'b\n');
  assert.equal(O.moveEntry(p.dir, 'docs/lib', 'docs/lib').ok, true); // the same place
  // a link that leads outside: the link itself is renamed, what it points to is not touched
  assert.equal(O.moveEntry(p.dir, 'out', 'docs/elsewhere').ok, true);
  assert.equal(fs.readlinkSync(p.at('docs', 'elsewhere')), p.out);
  assert.equal(there(p.at('out')), false);
  assert.equal(fs.readFileSync(path.join(p.out, 'secret.txt'), 'utf8'), 'secret\n');
  assert.equal(O.moveEntry(p.dir, 'docs/nope', 'x').ok, false);
});

test('a folder does not go into itself, also through a link; the letter case of a name can change', () => {
  const p = project();
  for (const to of ['src/x', 'src/deep/x', 'in/x', 'in/deep/x']) assert.match(O.moveEntry(p.dir, 'src', to).error, /into itself/, to);
  assert.equal(p.read('src', 'deep', 'b.txt'), 'b\n');
  assert.equal(O.moveEntry(p.dir, 'src/a.js', 'src/A.js').ok, true);
  assert.equal(O.moveEntry(p.dir, 'docs', 'Docs').ok, true);
  assert.ok(fs.readdirSync(p.at('src')).includes('A.js'));
  assert.deepEqual(fs.readdirSync(p.dir).filter((x) => /docs/i.test(x)), ['Docs']);
  // a second name of the same file is another entry, not a change of the letter case
  fs.linkSync(p.at('src', 'A.js'), p.at('src', 'twin.js'));
  assert.equal(O.moveEntry(p.dir, 'src/A.js', 'src/twin.js').taken, true);
  assert.ok(there(p.at('src', 'A.js')));
});

test('a disk without hard links: the same promises', () => {
  const p = project();
  const none = () => {
    throw Object.assign(new Error('no'), { code: 'ENOTSUP' });
  };
  assert.equal(racing('linkSync', none, () => O.moveEntry(p.dir, 'src/a.js', 'src/n.js')).ok, true);
  assert.equal(p.read('src', 'n.js'), 'a\n');
  assert.equal(racing('linkSync', none, () => O.moveEntry(p.dir, 'src/n.js', 'src/deep/b.txt')).taken, true);
  assert.equal(p.read('src', 'deep', 'b.txt'), 'b\n');
});

test('the project folder, and one that is or holds another project, stays', async () => {
  const p = project();
  registerProject(p.dir, { approve: true });
  const inner = p.at('src', 'deep');
  registerProject(inner, { approve: true });
  for (const rel of ['src', 'src/deep']) {
    assert.match(O.moveEntry(p.dir, rel, 'elsewhere').error, /project/, rel);
    assert.match(O.entryInfo(p.dir, rel).error, /project/, rel);
    assert.match((await O.deleteEntry(p.dir, rel, { id: 'x', permanent: true })).error, /project/, rel);
  }
  assert.equal((await del(p.dir, 'src/a.js')).ok, true); // what is in it is free
  assert.ok(there(inner));
});

test('delete: what it holds is counted, it goes to the Trash; a link goes alone', async () => {
  const p = project();
  fs.mkdirSync(p.at('src', 'deep', '.git'));
  const i = O.entryInfo(p.dir, 'src');
  assert.deepEqual({ kind: i.kind, count: i.count, more: i.more, git: i.git, trash: i.trash }, { kind: 'dir', count: 4, more: false, git: true, trash: true });
  assert.deepEqual(await O.deleteEntry(p.dir, 'src', { id: i.id }), { ok: true, permanent: false });
  assert.equal(there(p.at('src')), false);
  assert.equal(fs.readFileSync(path.join(trash, 'src', 'a.js'), 'utf8'), 'a\n');
  assert.equal(O.entryInfo(p.dir, 'out').kind, 'link');
  assert.equal((await del(p.dir, 'out')).ok, true);
  assert.ok(fs.lstatSync(path.join(trash, 'out')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(p.out, 'secret.txt'), 'utf8'), 'secret\n');
});

test('delete: another file under the name than the one asked about stays', async () => {
  const p = project();
  const { id } = O.entryInfo(p.dir, 'src/a.js');
  fs.writeFileSync(p.at('src', 'n'), 'agent\n');
  fs.renameSync(p.at('src', 'n'), p.at('src', 'a.js'));
  for (const permanent of [false, true]) assert.equal((await O.deleteEntry(p.dir, 'src/a.js', { id, permanent })).changed, true);
  assert.equal((await O.deleteEntry(p.dir, 'src/a.js')).ok, false);
  assert.equal(p.read('src', 'a.js'), 'agent\n');
});

test('no Trash, or one that refuses: nothing is deleted until the page asks for good; links are not followed', async () => {
  const p = project();
  fs.symlinkSync(p.out, p.at('src', 'away'));
  const refuse = path.join(tmp, 'refuse.sh');
  fs.writeFileSync(refuse, '#!/bin/sh\necho "no Trash on this disk" >&2\nexit 1\n', { mode: 0o755 });
  try {
    process.env.DOMEK_TRASH_CMD = refuse;
    const r = await del(p.dir, 'src');
    assert.equal(r.noTrash, true);
    assert.match(r.error, /no Trash on this disk/);
    process.env.DOMEK_TRASH_CMD = 'none';
    assert.equal(O.entryInfo(p.dir, 'src').trash, false);
    assert.equal((await del(p.dir, 'src')).noTrash, true);
    assert.equal((await del(p.dir, 'src', { permanent: 'yes' })).noTrash, true);
    assert.equal(p.read('src', 'a.js'), 'a\n');
    assert.deepEqual(await del(p.dir, 'src', { permanent: true }), { ok: true, permanent: true });
    assert.equal(there(p.at('src')), false);
    assert.equal((await del(p.dir, 'out', { permanent: true })).ok, true);
    assert.equal(fs.readFileSync(path.join(p.out, 'secret.txt'), 'utf8'), 'secret\n');
    // in a test without the stand-in there is no Trash at all: never the user's
    delete process.env.DOMEK_TRASH_CMD;
    assert.equal(hasTrash(), false);
    // the desktop app's own
    const asked = [];
    useTrash(async (f) => (asked.push(f), fs.rmSync(f)));
    fs.writeFileSync(p.at('d.txt'), 'd');
    assert.equal((await del(p.dir, 'd.txt')).ok, true);
    assert.deepEqual(asked, [p.at('d.txt')]);
  } finally {
    useTrash(null);
    process.env.DOMEK_TRASH_CMD = cmd;
  }
});

test('no permission: said, and everything stays', { skip: process.getuid?.() === 0 }, async () => {
  const p = project();
  fs.chmodSync(p.at('src'), 0o555);
  try {
    assert.match(O.newFile(p.dir, 'src/x').error, /permission/);
    assert.match(O.newFolder(p.dir, 'src/x').error, /permission/);
    assert.match(O.moveEntry(p.dir, 'src/a.js', 'src/b.js').error, /permission/);
    assert.equal(O.moveEntry(p.dir, 'src/a.js', 'docs/a.js').ok, false);
    assert.match((await up(p.dir, 'src', 'x', 'x')).error, /permission/);
    assert.match((await del(p.dir, 'src/a.js', { permanent: true })).error, /permission/);
    assert.equal((await del(p.dir, 'src/a.js')).noTrash, true);
  } finally {
    fs.chmodSync(p.at('src'), 0o755);
  }
  assert.deepEqual(fs.readdirSync(p.at('src')).sort(), ['a.js', 'deep']);
  assert.deepEqual(fs.readdirSync(p.at('docs')), []); // the copy at the new name went back
});

test('upload: into a folder, the name kept, "keep both", empty, too large, cut in the middle', async () => {
  const p = project();
  assert.deepEqual(await up(p.dir, 'src/deep', '.env', 'KEY=1'), { ok: true, file: { name: '.env', path: 'src/deep/.env', size: 5 } });
  assert.equal(fs.statSync(p.at('src', 'deep', '.env')).mode & 0o600, 0o600);
  assert.equal((await up(p.dir, 'src', 'a.js', 'mine', { keepBoth: true })).file.path, 'src/a (2).js');
  assert.equal((await up(p.dir, 'src', 'a.js', 'mine', { keepBoth: true })).file.path, 'src/a (3).js');
  assert.equal(p.read('src', 'a.js'), 'a\n');
  assert.equal((await O.saveProjectFile(p.dir, '', 'empty', { data: Buffer.alloc(0) })).file.size, 0);
  const big = Readable.from((function* () {
    for (let i = 0; i < 27; i++) yield Buffer.alloc(1024 * 1024);
  })());
  assert.ok(UPLOAD_MAX < 27 * 1024 * 1024);
  assert.equal((await O.saveProjectFile(p.dir, '', 'big', { stream: big })).tooLarge, true);
  const cut = Readable.from((function* () {
    yield Buffer.from('half');
    throw new Error('aborted');
  })());
  assert.equal((await O.saveProjectFile(p.dir, '', 'cut', { stream: cut })).ok, false);
  assert.equal((await up(p.dir, 'gone', 'x', 'x')).noFolder, true);
  assert.deepEqual(fs.readdirSync(p.dir).filter((f) => /big|cut/.test(f)), []);
  assert.deepEqual(dataLeft(p.dir), []);
  assert.equal(O.newFile(p.dir, 'long', 'x'.repeat(MAX_EDIT + 1)).ok, false);
});
