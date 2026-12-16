// Files / Changes panel backend (src/files.js) and its HTTP side in domek serve: listing with git marks, preview,
// refusals (.., absolute, symlink out, .git, FIFO), git status / diff (staged, unstaged, untracked, rename, a
// project in a subfolder of the repo), no git; API auth and GET /files/raw headers. Temporary CCS_HOME, fake claude.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-files-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
// git without the user's config (signing, hooks, default branch)
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const files = await import('../src/files/files.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');

const repo = path.join(tmp, 'repo');
const proj = path.join(repo, 'app'); // the project is a subfolder of the repo
const plain = path.join(tmp, 'plain'); // no git
const other = path.join(tmp, 'other'); // not registered
for (const d of [proj, plain, other]) fs.mkdirSync(d, { recursive: true });
const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' }).toString();
const w = (rel, data) => {
  fs.mkdirSync(path.dirname(path.join(proj, rel)), { recursive: true });
  fs.writeFileSync(path.join(proj, rel), data);
};
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

g('init', '-q', '-b', 'main');
saveConfig(proj, { schedules: [] });
w('a.txt', 'one\ntwo\n');
w('b.txt', 'bee\n');
w('c.txt', 'sea\n');
w('old.txt', 'old file\n');
w('img.png', PNG);
w('evil.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
w('page.html', '<script>alert(1)</script>');
w('doc.md', '# Title\n');
w('src/main.js', 'export {};\n');
fs.writeFileSync(path.join(repo, 'root.txt'), 'outside the project\n');
g('add', '-A');
g('commit', '-q', '-m', 'init');
// changes
w('a.txt', 'one\nTWO\n'); // unstaged
w('b.txt', 'bee2\n');
g('add', 'app/b.txt'); // staged
fs.rmSync(path.join(proj, 'c.txt')); // deleted (unstaged)
g('mv', 'app/old.txt', 'app/renamed.txt'); // staged rename
w('with space.txt', 'spaced\n');
g('add', 'app/with space.txt'); // staged new
w('new.txt', 'brand new\nfile\n'); // untracked
w('newdir/inner.txt', 'inner\n'); // untracked folder
w('bin.dat', Buffer.from([1, 2, 0, 3, 4]));
w('big.txt', 'x'.repeat(files.MAX_PREVIEW + 5000));
w('.hidden', 'h\n');
w('node_modules/pkg/index.js', '1');
fs.writeFileSync(path.join(repo, 'root.txt'), 'changed outside the project\n');
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'SECRET');
fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(proj, 'link-out'));
fs.symlinkSync('a.txt', path.join(proj, 'link-in'));
fs.symlinkSync('src', path.join(proj, 'link-dir'));
execFileSync('mkfifo', [path.join(proj, 'pipe')]);
fs.writeFileSync(path.join(plain, 'x.txt'), 'x\n');

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

test('cleanRel / resolveIn: .., absolute, NUL, .git, symlink out refused; symlink inside followed', () => {
  assert.equal(files.cleanRel(''), '');
  assert.equal(files.cleanRel('./a//b/'), 'a/b');
  for (const bad of ['../x', 'a/../../x', 'a/..', '/etc/passwd', 'C:\\x', '\\\\host\\x', 'a\0b', 5, {}]) assert.equal(files.cleanRel(bad), null, String(bad));
  assert.match(files.resolveIn(proj, '../root.txt').error, /invalid path/);
  assert.match(files.resolveIn(proj, '/etc/passwd').error, /invalid path/);
  assert.match(files.resolveIn(proj, '.git').error, /\.git/);
  assert.match(files.resolveIn(proj, 'link-out').error, /outside the project/);
  assert.equal(files.resolveIn(proj, 'link-in').real, path.join(proj, 'a.txt'));
  assert.equal(files.resolveIn('relative/dir', 'a.txt').ok, false);
  assert.equal(files.resolveIn(repo, '.GIT/config').ok, false); // case-insensitive (macOS)
});

test('listDir: dirs first, hidden shown, .git skipped, symlinks not followed, git marks', async () => {
  const l = await files.listDir(proj, '');
  assert.equal(l.ok, true);
  assert.equal(l.git, true);
  assert.equal(l.truncated, false);
  const by = Object.fromEntries(l.entries.map((e) => [e.name, e]));
  const names = l.entries.map((e) => e.name);
  // folders (and links to folders inside) first
  const firstFile = names.findIndex((n) => by[n].type !== 'dir' && by[n].target !== 'dir');
  assert.ok(names.slice(firstFile).every((n) => by[n].type !== 'dir'), names.join(','));
  assert.ok(by['.hidden']);
  assert.ok(!names.includes('.git'));
  assert.equal(by.node_modules.type, 'dir');
  assert.equal(by.node_modules.heavy, true);
  assert.equal(by['link-out'].type, 'symlink');
  assert.equal(by['link-out'].outside, true);
  assert.equal(by['link-in'].target, 'file');
  assert.equal(by['link-dir'].target, 'dir');
  assert.equal(by.pipe.type, 'other');
  assert.equal(by['a.txt'].size, 8);
  assert.equal(by['a.txt'].git, 'M');
  assert.equal(by['b.txt'].git, 'M');
  assert.equal(by['renamed.txt'].git, 'R');
  assert.equal(by['with space.txt'].git, 'A');
  assert.equal(by['new.txt'].git, '?');
  assert.equal(by.newdir.git, '?');
  assert.equal(by['img.png'].git, undefined);
  assert.equal(by.src.git, undefined);
  assert.ok(!names.includes('c.txt')); // deleted: not on disk
  const inner = await files.listDir(proj, 'newdir');
  assert.equal(inner.entries[0].path, 'newdir/inner.txt');
  assert.equal(inner.entries[0].git, '?');
  assert.match((await files.listDir(proj, 'a.txt')).error, /not a folder/);
  assert.match((await files.listDir(proj, '..')).error, /invalid/);
  const viaLink = await files.listDir(proj, 'link-dir');
  assert.deepEqual(viaLink.entries.map((e) => e.path), ['link-dir/main.js']);
  // no git
  const p = await files.listDir(plain, '');
  assert.equal(p.git, false);
  assert.equal(p.entries[0].git, undefined);
});

test('listDir: entry limit with a truncated flag', async () => {
  const many = path.join(plain, 'many');
  fs.mkdirSync(many);
  for (let i = 0; i < files.MAX_ENTRIES + 3; i++) fs.writeFileSync(path.join(many, `f${i}`), '');
  const l = await files.listDir(plain, 'many');
  assert.equal(l.entries.length, files.MAX_ENTRIES);
  assert.equal(l.truncated, true);
  assert.equal(l.total, files.MAX_ENTRIES + 3);
});

test('readFile: text, markdown, image/pdf without content, binary, large truncated, refusals', () => {
  const a = files.readFile(proj, 'a.txt');
  assert.equal(a.kind, 'text');
  assert.equal(a.content, 'one\nTWO\n');
  assert.equal(a.truncated, false);
  assert.equal(files.readFile(proj, 'doc.md').kind, 'markdown');
  const img = files.readFile(proj, 'img.png');
  assert.equal(img.kind, 'image');
  assert.equal(img.content, undefined);
  assert.equal(files.readFile(proj, 'evil.svg').kind, 'text'); // SVG is shown as text
  const b = files.readFile(proj, 'bin.dat');
  assert.equal(b.kind, 'binary');
  assert.equal(b.content, undefined);
  const big = files.readFile(proj, 'big.txt');
  assert.equal(big.truncated, true);
  assert.equal(big.content.length, files.MAX_PREVIEW);
  assert.equal(files.readFile(proj, 'link-in').content, 'one\nTWO\n');
  assert.match(files.readFile(proj, 'link-out').error, /outside/);
  assert.match(files.readFile(proj, '../root.txt').error, /invalid/);
  assert.match(files.readFile(proj, 'src').error, /folder/);
  assert.match(files.readFile(proj, 'pipe').error, /not a regular file/); // a FIFO would hang
  assert.match(files.readFile(proj, 'nope.txt').error, /no such file/);
});

test('rawFile: inline only for raster images and PDF', () => {
  const png = files.rawFile(proj, 'img.png');
  assert.equal(png.type, 'image/png');
  assert.equal(png.inline, true);
  assert.equal(files.rawFile(proj, 'img.png', { download: true }).inline, false);
  for (const f of ['evil.svg', 'page.html', 'a.txt', 'bin.dat']) {
    const r = files.rawFile(proj, f);
    assert.equal(r.inline, false, f);
    assert.equal(r.type, 'application/octet-stream', f);
  }
  assert.equal(files.rawFile(proj, 'link-out').ok, false);
  assert.equal(files.disposition('zażółć "x".png', true), `inline; filename="za____ _x_.png"; filename*=UTF-8''za%C5%BC%C3%B3%C5%82%C4%87%20%22x%22.png`);
});

test('gitStatus: branch, staged/unstaged/untracked/rename, only inside the project; no git', async () => {
  const s = await files.gitStatus(proj);
  assert.equal(s.git, true);
  assert.equal(s.branch, 'main');
  assert.equal(s.ahead, 0);
  const by = Object.fromEntries(s.files.map((f) => [f.path, f]));
  assert.equal(by['root.txt'], undefined); // outside the project folder
  assert.equal(by['../root.txt'], undefined);
  assert.deepEqual([by['a.txt'].staged, by['a.txt'].unstaged, by['a.txt'].mark], [false, true, 'M']);
  assert.deepEqual([by['b.txt'].staged, by['b.txt'].unstaged], [true, false]);
  assert.equal(by['c.txt'].mark, 'D');
  assert.equal(by['renamed.txt'].mark, 'R');
  assert.equal(by['renamed.txt'].orig, 'old.txt');
  assert.equal(by['with space.txt'].mark, 'A');
  assert.equal(by['new.txt'].untracked, true);
  assert.equal(by['newdir/'].dir, true);
  assert.deepEqual(await files.gitStatus(plain), { git: false });
  // git status must not have rewritten the index (read-only)
  const idx = path.join(repo, '.git', 'index');
  const before = fs.statSync(idx).mtimeMs;
  await files.gitStatus(proj);
  assert.equal(fs.statSync(idx).mtimeMs, before);
});

test('status cache (021 e2b): listDir shares one git status per TTL, gitStatus stays fresh, clear / TTL 0', async () => {
  files.clearStatusCache();
  const a = files.cachedStatus(proj);
  const b = files.cachedStatus(proj + '/'); // the same real folder → the same promise (one git run)
  assert.equal(a, b);
  await a;
  fs.writeFileSync(path.join(proj, 'cache-probe.txt'), 'x');
  try {
    const cached = await files.cachedStatus(proj);
    assert.ok(!cached.files.some((f) => f.path === 'cache-probe.txt'), 'within the TTL: the cached status');
    assert.ok((await files.gitStatus(proj)).files.some((f) => f.path === 'cache-probe.txt'), 'gitStatus is always fresh');
    assert.ok((await files.cachedStatus(proj, 0)).files.some((f) => f.path === 'cache-probe.txt'), 'TTL over → a new run');
    files.clearStatusCache();
    const l = await files.listDir(proj, '');
    assert.equal(l.entries.find((e) => e.name === 'cache-probe.txt').git, '?');
    assert.deepEqual(await files.cachedStatus(plain), { git: false });
  } finally {
    fs.rmSync(path.join(proj, 'cache-probe.txt'));
    files.clearStatusCache();
  }
});

test('gitDiff context (021 e2b): -U from an integer 0–200, anything else → 3', async () => {
  for (const context of [0, 25, 1e9, -5, '7; rm -rf /', null, 2.5]) {
    const d = await files.gitDiff(proj, 'a.txt', { context });
    assert.equal(d.ok, true, String(context));
    assert.match(d.diff, /^@@ /m);
  }
});

test('gitDiff: unstaged, staged, untracked as a new file, binary, refusals, no git', async () => {
  const a = await files.gitDiff(proj, 'a.txt');
  assert.match(a.diff, /^-two$/m);
  assert.match(a.diff, /^\+TWO$/m);
  assert.equal((await files.gitDiff(proj, 'a.txt', { staged: true })).diff, '');
  const b = await files.gitDiff(proj, 'b.txt', { staged: true });
  assert.match(b.diff, /^\+bee2$/m);
  const sp = await files.gitDiff(proj, 'with space.txt', { staged: true });
  assert.match(sp.diff, /^\+spaced$/m);
  const n = await files.gitDiff(proj, 'new.txt');
  assert.equal(n.untracked, true);
  assert.match(n.diff, /new file mode/);
  assert.match(n.diff, /^\+brand new$/m);
  const inner = await files.gitDiff(proj, 'newdir/inner.txt');
  assert.equal(inner.untracked, true);
  assert.match(inner.diff, /^\+inner$/m);
  assert.equal((await files.gitDiff(proj, 'bin.dat')).binary, true);
  assert.match((await files.gitDiff(proj, 'c.txt')).diff, /^-sea$/m); // deleted: no realpath needed
  // an untracked symlink pointing outside: refused (never read through)
  const lo = await files.gitDiff(proj, 'link-out');
  assert.match(lo.error, /outside/);
  assert.doesNotMatch(JSON.stringify(lo), /SECRET/);
  assert.match((await files.gitDiff(proj, '../root.txt')).error, /invalid/);
  assert.match((await files.gitDiff(proj, ':(glob)*')).diff, /^$/); // literal pathspec: no magic
  assert.match((await files.gitDiff(proj, '.git/config')).error, /\.git/);
  assert.equal((await files.gitDiff(plain, 'x.txt')).git, false);
});

test('limits: a diff over MAX_DIFF is cut (truncated), a download over MAX_DOWNLOAD refused', async () => {
  w('huge.txt', 'line of text number xxxxxxxxxx\n'.repeat(Math.ceil((files.MAX_DIFF * 1.5) / 31)));
  const d = await files.gitDiff(proj, 'huge.txt');
  assert.equal(d.ok, true);
  assert.equal(d.truncated, true);
  assert.ok(Buffer.byteLength(d.diff) <= files.MAX_DIFF);
  fs.rmSync(path.join(proj, 'huge.txt'));
  const sparse = path.join(plain, 'sparse.bin');
  fs.writeFileSync(sparse, '');
  fs.truncateSync(sparse, files.MAX_DOWNLOAD + 1);
  assert.match(files.rawFile(plain, 'sparse.bin').error, /too large/);
});

test('HTTP: token, registered project only, /files/raw headers (nosniff, PNG inline, SVG/HTML attachment)', async () => {
  registerProject(proj, { approve: true });
  saveConfig(plain, { schedules: [] });
  registerProject(plain, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'files-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const AUTH = { Authorization: `Bearer ${TOKEN}` };
    const api = async (name, args, headers = AUTH) => {
      const r = await fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    assert.equal((await api('listDir', [proj, ''], {})).status, 401);
    assert.equal((await api('listDir', [proj, ''], { ...AUTH, Origin: 'http://evil.com' })).status, 403);
    const l = await api('listDir', [proj, '']);
    assert.equal(l.status, 200);
    assert.ok(l.body.result.entries.some((e) => e.name === 'a.txt' && e.git === 'M'));
    assert.equal((await api('readFile', [proj, 'a.txt'])).body.result.content, 'one\nTWO\n');
    assert.match((await api('readFile', [proj, 'link-out'])).body.result.error, /outside/);
    assert.equal((await api('gitStatus', [proj])).body.result.branch, 'main');
    assert.match((await api('gitDiff', [proj, 'b.txt', { staged: true }])).body.result.diff, /\+bee2/);
    assert.deepEqual((await api('gitStatus', [plain])).body.result, { git: false });
    for (const [name, args] of [
      ['listDir', [other, '']],
      ['readFile', [other, 'x']],
      ['gitStatus', [other]],
      ['gitDiff', [other, 'x']],
    ]) assert.deepEqual((await api(name, args)).body.result, { ok: false, error: 'unknown project' }, name);

    const raw = (dir, p, headers = AUTH, extra = '') => fetch(`${base}/files/raw?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(p)}${extra}`, { headers });
    assert.equal((await raw(proj, 'img.png', {})).status, 401);
    const png = await raw(proj, 'img.png');
    assert.equal(png.status, 200);
    assert.equal(png.headers.get('content-type'), 'image/png');
    assert.equal(png.headers.get('x-content-type-options'), 'nosniff');
    assert.match(png.headers.get('content-disposition'), /^inline;/);
    assert.equal(png.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(Buffer.from(await png.arrayBuffer()), PNG);
    assert.match((await raw(proj, 'img.png', AUTH, '&download=1')).headers.get('content-disposition'), /^attachment;/);
    for (const f of ['evil.svg', 'page.html', 'a.txt']) {
      const r = await raw(proj, f);
      assert.equal(r.status, 200, f);
      assert.equal(r.headers.get('content-type'), 'application/octet-stream', f);
      assert.match(r.headers.get('content-disposition'), /^attachment;/, f);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff', f);
      await r.arrayBuffer();
    }
    // a PDF opens in its own tab – inline, without the page CSP (Chrome's viewer), still not frameable
    fs.writeFileSync(path.join(plain, 'doc.pdf'), '%PDF-1.4\n%%EOF\n');
    const pdf = await raw(plain, 'doc.pdf');
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.match(pdf.headers.get('content-disposition'), /^inline;/);
    assert.equal(pdf.headers.get('content-security-policy'), null);
    assert.equal(pdf.headers.get('x-frame-options'), 'DENY');
    await pdf.arrayBuffer();
    const pdfDl = await raw(plain, 'doc.pdf', AUTH, '&download=1');
    assert.match(pdfDl.headers.get('content-disposition'), /^attachment;/);
    assert.ok(pdfDl.headers.get('content-security-policy'), 'a download keeps the CSP');
    await pdfDl.arrayBuffer();
    assert.ok(png.headers.get('content-security-policy'), 'images keep the CSP');
    assert.equal((await raw(proj, 'link-out')).status, 404);
    assert.equal((await raw(proj, '../root.txt')).status, 404);
    assert.equal((await raw(proj, 'pipe')).status, 404);
    assert.equal((await raw(other, 'x')).status, 404);
    assert.equal((await raw(plain, 'sparse.bin')).status, 413);
    // cookie works too (the browser's <img src>)
    const login = await fetch(`${base}/?token=${TOKEN}`);
    const jar = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await raw(proj, 'img.png', { cookie: jar })).status, 200);
  } finally {
    await srv.close();
  }
});
