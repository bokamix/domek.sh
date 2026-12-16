// 215: addresses and paths as links – what is recognised (viewer.js), where it is in a terminal (term-kit.js), what
// xterm's linkHandler does (app/term-links.js) and what the server lets through (src/files/linked-files.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { extractLinkedPaths, linkedInfo, linkedPlace, resolveLinked, sessionLinks, terminalOutput, wasPrinted } from '../src/files/linked-files.js';
import { opensSafely } from '../src/files/files.js';
import { createTerminals } from '../src/sessions/terminal.js';

const load = (f) => {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL(`../desktop/renderer/${f}`, import.meta.url), 'utf8'), ctx);
  return ctx.window;
};
const view = load('viewer.js').zbView;
const kit = load('term-kit.js').ccsTermKit;
const plain = (x) => JSON.parse(JSON.stringify(x));
/** text → [what is underlined, what it opens] (+ the same path read on over spaces) */
const links = (t) => plain(view.textLinks(t)).map((l) => [t.slice(l.start, l.end), l.url || l.path, ...(l.alts || []).map((a) => a.path)]);

test('textLinks: full paths keep their beginning – absolute, ~/, Polish letters, line numbers, brackets around', () => {
  assert.deepEqual(links('see /Users/me/proj/a.js:12:5, ok'), [['/Users/me/proj/a.js:12:5', '/Users/me/proj/a.js']]);
  assert.deepEqual(links('~/Desktop/x.pdf.'), [['~/Desktop/x.pdf', '~/Desktop/x.pdf']]);
  assert.deepEqual(links('/Users/me/książki/a.md'), [['/Users/me/książki/a.md', '/Users/me/książki/a.md']]);
  const nfd = '/Users/me/zażółć.txt'.normalize('NFD');
  assert.equal(links(nfd)[0][1], nfd);
  assert.deepEqual(links('Read(/a/b/c.js)'), [['/a/b/c.js', '/a/b/c.js']]);
  assert.deepEqual(links('Update(src/a.js)'), [['src/a.js', 'src/a.js']]);
  assert.deepEqual(links('app/(group)/[id]/page.tsx'), [['app/(group)/[id]/page.tsx', 'app/(group)/[id]/page.tsx']]);
  assert.deepEqual(links('/a/out/Makefile'), [['/a/out/Makefile', '/a/out/Makefile']]);
  assert.deepEqual(links('file://my-mac.local/Users/me/a%20b.txt'), [['file://my-mac.local/Users/me/a%20b.txt', '/Users/me/a b.txt']]);
});

test('textLinks: spaces – quotes, a backslash, or read on to the next extension', () => {
  assert.deepEqual(links('open "/Users/me/My File.pdf" now'), [['/Users/me/My File.pdf', '/Users/me/My File.pdf']]);
  assert.deepEqual(links('/Users/me/My\\ File.pdf'), [['/Users/me/My\\ File.pdf', '/Users/me/My File.pdf']]);
  assert.deepEqual(links('/Users/me/My File.pdf is ready'), [['/Users/me/My', '/Users/me/My', '/Users/me/My File.pdf']]);
});

test('textLinks: what is no path', () => {
  for (const t of ['2026/12/16', '1/2 and 1.5/2.5', '/clear', 'and/or', 'a/../b.js', 'scp host:/etc/passwd.txt', '</div>']) assert.deepEqual(links(t), [], t);
});

test('urlSpans: the sentence’s punctuation and brackets stay out, the address’s own brackets in', () => {
  const urls = (t) => plain(view.urlSpans(t)).map((u) => u.url);
  assert.deepEqual(urls('(https://x.y/c). https://pl.wikipedia.org/wiki/A_(b), "http://127.0.0.1:3000/"'), ['https://x.y/c', 'https://pl.wikipedia.org/wiki/A_(b)', 'http://127.0.0.1:3000/']);
  assert.deepEqual(urls('│ https://a.b/c│ javascript:alert(1) https://'), ['https://a.b/c']);
  assert.deepEqual(links('https://a.b/c/d.js'), [['https://a.b/c/d.js', 'https://a.b/c/d.js']], 'the path of an address is not a file');
});

test('Messages: spaces and a line in a code span, spaces in a link, Polish letters, no extension, code blocks', () => {
  const paths = (t) => plain(view.linkedPaths(t));
  assert.deepEqual(paths('`/a/My File.pdf:12:5` [x](</a/b c.md>) [y](/a/b.js:12) /a/zażółć.txt:3, `/a/out/Makefile` /a/dir/'), ['/a/My File.pdf', '/a/b c.md', '/a/b.js', '/a/zażółć.txt', '/a/out/Makefile', '/a/dir']);
  assert.deepEqual(paths('`/clear` `/bin/cp /a/b.txt` <b>x</b> 2026/12/16'), []);
  const block = 'x\n```sh\ncat /a/b.txt\ncurl https://a.b/c\nnode src/a.js\n```';
  assert.deepEqual(paths(block), [], 'no thumbnails for a code block');
  assert.deepEqual(plain(view.blockPaths(block)), ['/a/b.txt']);
  const code = 'cat /a/b.txt\ncurl https://a.b/c';
  assert.deepEqual(plain(view.codeLinks(code)).map((l) => code.slice(l.start, l.end)), ['/a/b.txt', 'https://a.b/c']);
});

// ---- a fake xterm buffer: rows of characters, wide ones over two cells ----
const WIDE = /[　-鿿]/;
function buffer(rows, cols) {
  const lines = rows.map(({ text, wrapped = false }) => {
    const cells = [];
    for (const ch of text.match(/\P{M}\p{M}*/gu) || []) {
      cells.push([ch, WIDE.test(ch) ? 2 : 1]);
      if (WIDE.test(ch)) cells.push(['', 0]);
    }
    while (cells.length < cols) cells.push(['', 1]);
    return { length: cols, isWrapped: wrapped, getCell: (x) => ({ getChars: () => cells[x][0], getWidth: () => cells[x][1] }) };
  });
  return { getLine: (i) => lines[i] };
}

test('lineAt / cellRange: a wrapped line is one line from any of its rows; ranges count cells, not characters', () => {
  const b = buffer([{ text: 'other' }, { text: 'x https://a' }, { text: '.b/long/pat', wrapped: true }, { text: 'h end', wrapped: true }, { text: 'next' }], 11);
  for (const y of [2, 3, 4]) {
    const l = kit.lineAt(b, y);
    assert.equal(l.text, 'x https://a.b/long/path end');
    const [u] = view.textLinks(l.text);
    assert.equal(u.url, 'https://a.b/long/path');
    assert.deepEqual(plain(kit.cellRange(l, u.start, u.end)), { start: { x: 3, y: 2 }, end: { x: 1, y: 4 } });
  }
  assert.equal(kit.lineAt(b, 5).text, 'next');
  assert.equal(kit.lineAt(b, 9), null);
  // 日本 = 4 cells; a decomposed ż = two characters in one cell
  const w = kit.lineAt(buffer([{ text: `日本 /a/${'ż'.normalize('NFD')}.md` }], 20), 1);
  const [p] = view.textLinks(w.text);
  assert.deepEqual(plain(kit.cellRange(w, p.start, p.end)), { start: { x: 6, y: 1 }, end: { x: 12, y: 1 } });
  // a wide character that did not fit leaves an empty last cell – not a space in the path
  assert.equal(kit.lineAt(buffer([{ text: '/a/b' }, { text: '日.md', wrapped: true }], 5), 2).text, '/a/b日.md');
});

test('linkHandler: http(s) opens without confirm(), file:// goes the way of a path, other schemes open nothing', async () => {
  const opened = [];
  const files = [];
  const toasts = [];
  // the module with its two page imports replaced
  const src = fs.readFileSync(new URL('../desktop/renderer/app/term-links.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const ctx = {
    linkedStat: (_ls, p) => Promise.resolve(p === '/out/a b.txt' ? { ok: true, kind: 'text' } : { ok: false }),
    linkedUsable: (_ls, _p, st) => st.ok,
    openLinkedPath: (ls, p) => files.push([ls.kind, ls.id, p]),
  };
  const box = { Promise, ctx, $: () => null, toast: (t) => toasts.push(t), document: { addEventListener() {} }, confirm: () => assert.fail('confirm() asked'), window: { ccsTermKit: kit, zbView: view, open: (...a) => opened.push(a) } };
  vm.runInNewContext(`${src}\nglobalThis.out = oscLinks;`, box);
  const el = {};
  const handler = box.out({ id: 't1', dir: '/p' }, el);
  assert.equal(handler.allowNonHttpProtocols, true);
  handler.activate(null, 'https://a.b/c');
  assert.deepEqual(plain(opened), [['https://a.b/c', '_blank', 'noopener,noreferrer']], 'the address goes in the call – Electron refuses an empty window');
  await handler.activate(null, 'file://my-mac.local/out/a%20b.txt');
  assert.deepEqual(files, [['pty', 't1', '/out/a b.txt']]);
  await handler.activate(null, 'file:///out/gone.txt');
  await handler.activate(null, 'vscode://file/x');
  await handler.activate(null, 'javascript:alert(1)');
  assert.equal(opened.length, 1);
  assert.equal(files.length, 1);
  assert.equal(toasts.length, 3);
  handler.hover(null, 'https://a.b/c');
  assert.equal(el.title, 'https://a.b/c', 'the real address is shown before the click');
});

test('wasPrinted: the very path, not a piece of a longer one; escapes dropped; OSC 8 file targets', () => {
  assert.equal(wasPrinted('\x1b[32m/a/b.txt\x1b[0m:12 ok', '/a/b.txt'), true);
  assert.equal(wasPrinted('Read(/a/b.txt)', '/a/b.txt'), true);
  assert.equal(wasPrinted('see /a/b.txt.', '/a/b.txt'), true);
  for (const t of ['/a/b.txt.bak', '/x/a/b.txt', '~/a/b.txt', '/a/b.txt/c', '/a/b.txt2', 'nothing', '', null]) assert.equal(wasPrinted(t, '/a/b.txt'), false, String(t));
  assert.equal(wasPrinted('\x1b[2m/a/My\x1b[1CFile.pdf', '/a/My File.pdf'), true, 'a cursor move as a space');
  assert.equal(wasPrinted('\x1b]8;;file://mac.local/a/b%20c.txt\x1b\\here\x1b]8;;\x1b\\', '/a/b c.txt'), true);
  assert.equal(wasPrinted('/a/ż.txt'.normalize('NFD'), '/a/ż.txt'), true);
});

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-links-')));
const file = (n, t = 'x') => (fs.mkdirSync(path.dirname(path.join(tmp, n)), { recursive: true }), fs.writeFileSync(path.join(tmp, n), t), path.join(tmp, n));

test('a terminal session: a path outside the project only when the session printed it; secrets and symlinks never', async () => {
  const printed = file('out/report.txt');
  const silent = file('out/other.txt');
  const key = file('out/api-key.txt');
  const link = path.join(tmp, 'out/link.txt');
  fs.symlinkSync(silent, link);
  let out = `made ${printed}\r\n${key}\r\n${link}\r\n`;
  let loads = 0;
  const ask = async (want, output = () => out) => resolveLinked(await sessionLinks('pty-1', () => (loads++, { entries: [] }), { want, output }), want);
  assert.equal((await ask(printed)).ok, true);
  assert.equal(loads, 0, 'the transcript is not read when the output answers');
  assert.match((await ask(silent)).error, /not linked/);
  assert.match((await ask(key)).error, /sensitive/);
  assert.match((await ask(link)).error, /symlink/);
  // a chat or an external session has no terminal output: its messages alone decide, as before
  assert.equal(resolveLinked(await sessionLinks('chat-1', () => ({ entries: [] }), { want: printed }), printed).ok, false);
  assert.equal(resolveLinked(await sessionLinks('pty-2', () => ({ entries: [] }), { want: printed, output: () => null }), printed).ok, false, 'another terminal did not print it');
  out = '';
  assert.equal((await ask(printed)).ok, true, 'an open file can be refreshed after the line has scrolled away');
});

test('terminalOutput: reads the kept output without waking the session or staying attached', () => {
  const calls = [];
  const terms = { attach: (id, v, _send, o) => (calls.push(['attach', id, o]), id === 't1' ? { buffer: 'hi' } : null), detach: (_v, id) => calls.push(['detach', id]) };
  assert.equal(terminalOutput(terms, 't1'), 'hi');
  assert.equal(terminalOutput(terms, 'gone'), null);
  assert.deepEqual(calls, [['attach', 't1', { from: 0, wake: false }], ['detach', 't1'], ['attach', 'gone', { from: 0, wake: false }], ['detach', 'gone']]);
});

test('terminalOutput on real terminals: a sleeping session stays asleep, no viewer is left, its activity does not move', async () => {
  let spawned = 0;
  const pty = { spawn: () => (spawned++, { pid: 1, onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }) };
  const terms = createTerminals(pty, {});
  const id = 't0123456789abcdef';
  assert.ok(terms.adopt({ id, buf: 'made /a/b.txt\r\n', info: { agent: 'claude' }, meta: { title: 'x', cwd: tmp, dir: tmp }, last: 1000, startedAt: 500, respawn: () => ({ cwd: tmp, argv: ['x'] }) }));
  const state = () => terms.list().map(({ viewers, lastAt, sleeping }) => ({ viewers, lastAt, sleeping }));
  const before = state();
  assert.equal(before.length, 1);
  assert.equal(terminalOutput(terms, id), 'made /a/b.txt\r\n');
  await new Promise((r) => setTimeout(r, 400)); // an ordinary attach would wake it after 250 ms
  assert.deepEqual(state(), before);
  assert.equal(spawned, 0);
  terms.killAll();
});

test('folders: only named by a link’s check and for Finder, never read; code-block paths count as linked', () => {
  const f = file('dir/a.txt');
  const dir = path.dirname(f);
  const set = extractLinkedPaths([`folder ${dir}/ and\n\`\`\`\n${f}\n\`\`\``]);
  assert.equal(linkedInfo(set, dir, { head: true }).kind, 'folder');
  assert.equal(linkedInfo(set, dir).ok, false);
  assert.deepEqual(linkedPlace(set, dir), { ok: true, real: dir, folder: true });
  assert.deepEqual(linkedPlace(set, f), { ok: true, real: f, folder: false });
  assert.equal(linkedPlace(new Set(), dir).ok, false);
});

test('opensSafely: documents, pictures, media – nothing that runs', () => {
  for (const n of ['a.pdf', 'b.PNG', 'c.md', 'd.docx', 'e.mp4', 'f.csv']) assert.equal(opensSafely(n), true, n);
  for (const n of ['a.app', 'a.command', 'a.sh', 'a.js', 'a.py', 'a.pkg', 'a.dmg', 'a.docm', 'a.html', 'a.svg', 'a.webloc', 'a.terminal', 'a.workflow', 'a.jar', 'a.exe', 'a.lnk', 'Makefile', 'report.pdf.command']) assert.equal(opensSafely(n), false, n);
  // the real path decides: a "report.pdf" that is a link to a script
  const script = file('out/run.command');
  const alias = path.join(tmp, 'out/report.pdf');
  fs.symlinkSync(script, alias);
  assert.equal(linkedInfo(null, alias, { dir: path.join(tmp, 'out') }).openable, false);
});
