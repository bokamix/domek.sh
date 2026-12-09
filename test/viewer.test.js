// pure helpers of the file preview (desktop/renderer/viewer.js) – the syntax tokenizer, the diff parser and
// the markdown tree. The page puts every text into text nodes only; these tests check that the tokens cover the input
// exactly (nothing dropped, nothing added) and that markdown never yields a non-http(s) link.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/renderer/viewer.js'), 'utf8'), ctx);
// results cross the vm realm boundary: plain JSON copies compare with deepEqual
const J = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const v = Object.fromEntries(Object.entries(ctx.window.zbView).map(([k, f]) => [k, typeof f === 'function' ? (...a) => J(f(...a)) : f]));

const HOSTILE = [
  '<img src=x onerror="alert(1)">',
  '<script>alert(`x`)</script>\n<!-- <b> -->',
  '"unterminated string <svg onload=1>',
  "/* never closed <iframe src='javascript:alert(1)'>",
  '`${"<a href=javascript:1>"}`\n\'\\\'',
  '\u0000\u2028&lt;&amp;<>\'"',
];
const LANGS = ['js', 'ts', 'json', 'md', 'py', 'sh', 'css', 'html', null, 'nope'];

test('tokens cover the input exactly, in every language, hostile input included; classes from a fixed set', () => {
  const sample = fs.readFileSync(path.join(root, 'desktop/renderer/viewer.js'), 'utf8');
  for (const lang of LANGS) {
    for (const s of [...HOSTILE, sample, '', '\n\n']) {
      const lines = v.highlight(s, lang);
      assert.equal(lines.map((l) => l.map((t) => t[1]).join('')).join('\n'), s, `${lang}: ${JSON.stringify(s.slice(0, 40))}`);
      for (const l of lines) for (const [c, t] of l) {
        assert.ok(v.CLASSES.includes(c), `class ${c}`);
        assert.equal(typeof t, 'string');
        assert.ok(t.length && !t.includes('\n'));
      }
    }
  }
});

test('highlight: keywords, strings, comments, numbers; a block comment spans lines; big text stays plain', () => {
  const js = v.highlight('const a = "x"; // hi\n/* a\nb */ return 42', 'js');
  const flat = (l) => l.map(([c, t]) => `${c}:${t}`);
  assert.deepEqual(flat(js[0]), ['k:const', ': a = ', 's:"x"', ':; ', 'c:// hi']);
  assert.deepEqual(flat(js[1]), ['c:/* a']);
  assert.deepEqual(flat(js[2]), ['c:b */', ': ', 'k:return', ': ', 'n:42']);
  assert.deepEqual(flat(v.highlight('{"k": true, "s": "v", "n": -1.5}', 'json')[0]), [':{', 'p:"k"', ':: ', 'k:true', ':, ', 'p:"s"', ':: ', 's:"v"', ':, ', 'p:"n"', ':: ', 'n:-1.5', ':}']);
  assert.deepEqual(flat(v.highlight('def f(x):  # c', 'py')[0]), ['k:def', ': f(x):  ', 'c:# c']);
  assert.deepEqual(flat(v.highlight('echo "$HOME" # x', 'sh')[0]), ['k:echo', ': ', 's:"$HOME"', ': ', 'c:# x']);
  assert.deepEqual(flat(v.highlight('<a href="x">t</a>', 'html')[0]), ['t:<a', ': ', 'a:href', ':=', 's:"x"', 't:>', ':t', 't:</a', 't:>']);
  const big = 'const x = 1;\n'.repeat(Math.ceil(v.MAX_HL / 13) + 10);
  const lines = v.highlight(big, 'js');
  assert.equal(lines[0].length, 1);
  assert.equal(lines[0][0][0], '');
});

test('langOf: by extension, dotfiles, unknown → null', () => {
  assert.equal(v.langOf('src/a.mjs'), 'js');
  assert.equal(v.langOf('x.TSX'), 'ts');
  assert.equal(v.langOf('README.md'), 'md');
  assert.equal(v.langOf('.env'), 'sh');
  assert.equal(v.langOf('.env.local'), 'sh');
  assert.equal(v.langOf('Makefile'), null);
  assert.equal(v.langOf('a.bin'), null);
});

test('parseDiff: line numbers, binary, no-newline marker; foldLines folds long unchanged runs', () => {
  const diff = ['diff --git a/f b/f', 'index 1..2 100644', '--- a/f', '+++ b/f', '@@ -10,7 +10,8 @@ fn', ' a', ' b', '-c', '+C', '+D', ' e', ' f', ' g', '\\ No newline at end of file', ''].join('\n');
  const d = v.parseDiff(diff);
  assert.equal(d.head.length, 4);
  assert.equal(d.hunks.length, 1);
  const L = d.hunks[0].lines;
  assert.deepEqual(L.slice(0, 5).map((x) => [x.t, x.old ?? null, x.new ?? null, x.text]), [
    ['ctx', 10, 10, 'a'],
    ['ctx', 11, 11, 'b'],
    ['del', 12, null, 'c'],
    ['add', null, 12, 'C'],
    ['add', null, 13, 'D'],
  ]);
  assert.equal(L.at(-1).t, 'meta');
  assert.equal(v.parseDiff('diff --git a/x b/x\nBinary files a/x and b/x differ\n').binary, true);

  const ctx = (n) => Array.from({ length: n }, (_, i) => ({ t: 'ctx', old: i, new: i, text: `l${i}` }));
  const lines = [...ctx(10), { t: 'add', new: 99, text: '+' }, ...ctx(20), { t: 'del', old: 5, text: '-' }, ...ctx(2)];
  const segs = v.foldLines(lines, 3);
  const shape = segs.map((s) => (s.fold ? `F${s.fold.length}` : `L${s.lines.length}`));
  assert.deepEqual(shape, ['F7', 'L3', 'L1', 'L3', 'F14', 'L3', 'L1', 'L2']);
  assert.equal(segs.reduce((n, s) => n + (s.fold || s.lines).length, 0), lines.length);
});

test('markdown tables (078): alignment, optional outer pipes, \\| in a cell, <br>, code in bold', () => {
  const kinds = (parts) => parts.map((p) => (typeof p === 'string' ? p : p.t));
  const md = 'Costs:\n| Model | Price | Note | Out |\n| :--- | ---: | :---: | --- |\n| **`basal-3.0-mini`** | $1 | a \\| b | x<br>y |\n| *fast* | `2` |\n\nafter';
  const b = v.mdBlocks(md);
  assert.deepEqual(b.map((x) => x.t), ['p', 'table', 'p']);
  const t = b[1];
  assert.deepEqual(t.align, ['left', 'right', 'center', '']);
  assert.deepEqual(t.head.map((c) => c[0]), ['Model', 'Price', 'Note', 'Out']);
  assert.equal(t.rows.length, 2);
  const [bold] = t.rows[0][0];
  assert.equal(bold.t, 'b');
  assert.deepEqual(bold.parts, [{ t: 'code', text: 'basal-3.0-mini' }], 'code inside bold, no literal backticks');
  assert.deepEqual(t.rows[0][2], ['a | b'], 'escaped pipe stays in the cell');
  assert.deepEqual(kinds(t.rows[0][3]), ['x', 'br', 'y']);
  assert.equal(t.rows[1].length, 4, 'short rows padded to the header');
  assert.deepEqual(t.rows[1][3], []);
  // without outer pipes
  const t2 = v.mdBlocks('a | b\n--- | :-:\n1 | 2')[0];
  assert.equal(t2.t, 'table');
  assert.deepEqual(t2.align, ['', 'center']);
  assert.deepEqual(t2.rows, [[['1'], ['2']]]);
  // not tables: a single pipe in a paragraph, mismatched separator, separator without a header pipe
  assert.deepEqual(v.mdBlocks('use a | b here\nnext line').map((x) => x.t), ['p']);
  assert.deepEqual(v.mdBlocks('a | b | c\n| --- | --- |').map((x) => x.t), ['p']);
  assert.deepEqual(v.mdBlocks('title\n---').map((x) => x.t), ['p', 'hr']);
  // other HTML stays text; <br/> and <BR> work in paragraphs too
  assert.deepEqual(kinds(v.mdBlocks('a<br/>b<BR>c <b>x</b>')[0].lines[0]), ['a', 'br', 'b', 'br', 'c <b>x</b>']);
  // strike and task lists
  assert.deepEqual(kinds(v.mdInline('~~old~~ new')), ['s', ' new']);
  assert.equal(v.mdInline('a ~ b ~ c').join(''), 'a ~ b ~ c');
  const ul = v.mdBlocks('- [ ] todo\n- [x] done\n- plain')[0];
  assert.deepEqual(ul.items.map((it) => (it[0].t === 'task' ? it[0].done : null)), [false, true, null]);
  assert.equal(ul.items[0][1], 'todo');
});

test('markdown tree: headings, lists, code, quote; links only http(s); HTML stays text', () => {
  const b = v.mdBlocks('# Title\n\nSome **bold** and `code` <b>x</b> [ok](https://a.b/c) [bad](javascript:alert(1)) [d](data:text/html,1)\n\n- one\n- two\n\n```js\nconst a = "<script>";\n```\n> quoted\n\n---\n1. first');
  assert.deepEqual(b.map((x) => x.t), ['h', 'p', 'ul', 'code', 'quote', 'hr', 'ol']);
  assert.equal(b[0].level, 1);
  assert.equal(b[3].lang, 'js');
  assert.equal(b[3].text, 'const a = "<script>";');
  const parts = b[1].lines[0];
  const links = parts.filter((p) => typeof p === 'object' && p.t === 'a');
  assert.deepEqual(links.map((l) => l.href), ['https://a.b/c']);
  assert.ok(parts.includes('[bad](javascript:alert(1)') && parts.includes('[d](data:text/html,1)'), 'unsafe links stay as written text');
  // chat text that only looks like markdown keeps every character (the chat uses the same renderer)
  const plain = (s) => v.mdBlocks(s).flatMap((b) => b.lines || []).flat().map((p) => (typeof p === 'string' ? p : p.text)).join('');
  for (const s of ['call handlers[name](event)', 'match *.js and *.ts', 'a * b * c', '2*3*4']) assert.equal(plain(s), s);
  assert.deepEqual(v.mdInline('an *em* word').map((p) => p.t || p), ['an ', 'i', ' word']);
  assert.ok(parts.some((p) => typeof p === 'string' && p.includes('<b>x</b>')), 'HTML is plain text');
  // every inline part is a string or a known object; nothing carries raw HTML
  const walk = (x) => (Array.isArray(x) ? x.forEach(walk) : x && typeof x === 'object' ? (x.t === 'a' && assert.match(x.href, /^https?:\/\//), Object.values(x).forEach(walk)) : null);
  walk(b);
  for (const s of HOSTILE) assert.ok(Array.isArray(v.mdBlocks(s)));
});
