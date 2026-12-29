// 231: saving a project file from the editor (src/files/write.js) and the edit data of readFile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CCS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-fw-home-'));
process.env.CCS_NO_DISCOVERY = '1';
const { readFile, MAX_EDIT } = await import('../src/files/files.js');
const { writeFile } = await import('../src/files/write.js');

function project() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-fw-')));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'const a = 1;\n');
  return dir;
}
const tmpLeft = (dir, sub = '') => fs.readdirSync(path.join(dir, sub)).filter((n) => n.endsWith('.domek-tmp'));
const save = (dir, rel, text) => writeFile(dir, rel, text, { base: readFile(dir, rel).version });

test('readFile: editable text has a version and its EOL; same version → no content', () => {
  const dir = project();
  const r = readFile(dir, 'src/a.js');
  assert.equal(r.editable, true);
  assert.equal(r.eol, 'lf');
  assert.match(r.version, /^[0-9a-f]{24}$/);
  const again = readFile(dir, 'src/a.js', { unless: r.version });
  assert.equal(again.same, true);
  assert.equal(again.content, undefined);
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'changed\n');
  const changed = readFile(dir, 'src/a.js', { unless: r.version });
  assert.equal(changed.same, undefined);
  assert.equal(changed.content, 'changed\n');
});

test('writeFile: saves, returns the new version, keeps permissions, leaves no temporary file', () => {
  const dir = project();
  const f = path.join(dir, 'src', 'a.js');
  fs.chmodSync(f, 0o640);
  const r = save(dir, 'src/a.js', 'const a = 2;\n');
  assert.equal(r.ok, true, r.error);
  assert.equal(fs.readFileSync(f, 'utf8'), 'const a = 2;\n');
  assert.equal(fs.statSync(f).mode & 0o777, 0o640);
  assert.equal(r.version, readFile(dir, 'src/a.js').version);
  assert.deepEqual(tmpLeft(dir, 'src'), []);
});

test('writeFile: an old version → conflict, the disk is not overwritten', () => {
  const dir = project();
  const f = path.join(dir, 'src', 'a.js');
  const v = readFile(dir, 'src/a.js').version;
  fs.writeFileSync(f, 'agent wrote this\n');
  const r = writeFile(dir, 'src/a.js', 'mine\n', { base: v });
  assert.equal(r.ok, false);
  assert.equal(r.conflict, true);
  assert.equal(r.version, readFile(dir, 'src/a.js').version);
  assert.equal(fs.readFileSync(f, 'utf8'), 'agent wrote this\n');
  // Overwrite = a save with the version from the conflict
  assert.equal(writeFile(dir, 'src/a.js', 'mine\n', { base: r.version }).ok, true);
  assert.equal(fs.readFileSync(f, 'utf8'), 'mine\n');
  // the disk already has this very text (the answer of the first save was lost on the way) → saved, not a conflict
  assert.equal(writeFile(dir, 'src/a.js', 'mine\n', { base: v }).ok, true);
  // no version at all → refused
  assert.equal(writeFile(dir, 'src/a.js', 'x', {}).ok, false);
});

test('writeFile: paths outside the project, "..", .git, the data folder and missing files are refused', () => {
  const dir = project();
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-fw-out-')));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'keep\n');
  for (const rel of ['../x.txt', '/etc/hosts', `${outside}/secret.txt`, 'src/../../x', '.git/config', 'nope.txt', 'src']) {
    assert.equal(writeFile(dir, rel, 'x', { base: 'v' }).ok, false, rel);
  }
  fs.mkdirSync(path.join(dir, '.domek'));
  fs.writeFileSync(path.join(dir, '.domek', 'note.txt'), 'data\n');
  assert.equal(readFile(dir, '.domek/note.txt').editable, false);
  assert.equal(save(dir, '.domek/note.txt', 'x\n').ok, false);
  assert.equal(fs.readFileSync(path.join(dir, '.domek', 'note.txt'), 'utf8'), 'data\n');
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'keep\n');
});

test('writeFile: a symlink out of the project is refused; one inside writes its target and stays a link', () => {
  const dir = project();
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-fw-out-')));
  fs.writeFileSync(path.join(outside, 'x.txt'), 'outside\n');
  fs.symlinkSync(path.join(outside, 'x.txt'), path.join(dir, 'out.txt'));
  assert.equal(writeFile(dir, 'out.txt', 'pwned\n', { base: 'anything' }).ok, false);
  assert.equal(fs.readFileSync(path.join(outside, 'x.txt'), 'utf8'), 'outside\n');
  fs.symlinkSync(path.join(dir, 'src', 'a.js'), path.join(dir, 'link.js'));
  assert.equal(save(dir, 'link.js', 'via link\n').ok, true);
  assert.equal(fs.lstatSync(path.join(dir, 'link.js')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.js'), 'utf8'), 'via link\n');
});

test('writeFile: binary files, NUL in the text and too large files are refused', () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.from([1, 2, 0, 3]));
  assert.equal(writeFile(dir, 'b.bin', 'x', { base: 'v' }).ok, false);
  assert.deepEqual([...fs.readFileSync(path.join(dir, 'b.bin'))], [1, 2, 0, 3]);
  assert.equal(save(dir, 'src/a.js', 'a\0b').ok, false);
  fs.writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(MAX_EDIT + 10));
  assert.equal(readFile(dir, 'big.txt').editable, false);
  assert.equal(writeFile(dir, 'big.txt', 'small', { base: 'v' }).ok, false);
  const r = save(dir, 'src/a.js', 'y'.repeat(MAX_EDIT + 1));
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.js'), 'utf8'), 'const a = 1;\n');
  // not UTF-8 → preview only
  fs.writeFileSync(path.join(dir, 'latin.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  assert.equal(readFile(dir, 'latin.txt').editable, false);
});

test('writeFile: CRLF, the final newline and a BOM are kept', () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, 'w.txt'), '\uFEFFone\r\ntwo\r\n');
  const r = readFile(dir, 'w.txt');
  assert.equal(r.eol, 'crlf');
  assert.equal(writeFile(dir, 'w.txt', 'one\nTWO\nthree', { base: r.version }).ok, true);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'w.txt')), Buffer.from('\uFEFFone\r\nTWO\r\nthree\r\n', 'utf8'));
  fs.writeFileSync(path.join(dir, 'n.txt'), 'no newline');
  assert.equal(save(dir, 'n.txt', 'still none').ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'n.txt'), 'utf8'), 'still none');
});

test('writeFile: a failed write leaves no temporary file and the old content', () => {
  if (process.getuid?.() === 0) return; // root writes into read-only folders
  const dir = project();
  const v = readFile(dir, 'src/a.js').version;
  fs.chmodSync(path.join(dir, 'src'), 0o555); // the temporary file cannot be created
  try {
    const r = writeFile(dir, 'src/a.js', 'new\n', { base: v });
    assert.equal(r.ok, false);
    assert.match(r.error, /cannot save/);
  } finally {
    fs.chmodSync(path.join(dir, 'src'), 0o755);
  }
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.js'), 'utf8'), 'const a = 1;\n');
  assert.deepEqual(tmpLeft(dir, 'src'), []);
});
