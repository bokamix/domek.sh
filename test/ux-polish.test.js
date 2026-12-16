// Tests for UX Polish PR: QR generator, ux-plus helpers (fuzzy, drafts, closed tabs, prompt history),
// Markdown tables/tasks/strikethrough, wordDiff, new syntax languages, terminal keys, listAllFiles, git stage/unstage/revert,
// and live UX bug regression guards.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { readRendererApp, readRendererCss } from './_renderer-src.js';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const loadClassic = (rel, extra = {}) => {
  const ctx = { TextEncoder, Uint8Array, Int8Array, ...extra };
  vm.runInNewContext(fs.readFileSync(path.join(root, rel), 'utf8'), ctx);
  return ctx;
};

test('qr.js encodes URLs of varying lengths into valid QR matrices', () => {
  const { zbQr } = loadClassic('desktop/renderer/qr.js');
  const short = zbQr.encode('http://100.64.0.1:7788/?token=abcdef1234567890');
  assert.ok(short.version >= 2 && short.version <= 10);
  assert.equal(short.size, short.version * 4 + 17);
  assert.equal(short.modules.length, short.size);
  // Top-left finder pattern center 3x3 must be dark (1)
  for (let r = 2; r <= 4; r++) for (let c = 2; c <= 4; c++) assert.equal(short.modules[r][c], 1);
  // Version >= 7 long URL
  const longUrl = 'https://macbook-pro-office.tail12345.ts.net/?token=' + 'a'.repeat(110);
  const longQr = zbQr.encode(longUrl);
  assert.ok(longQr.version >= 7);
  assert.equal(longQr.size, longQr.version * 4 + 17);
});

test('ux-plus.js: fuzzy scoring, closed-tab stack, prompt history, persistent drafts', () => {
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const { zbUx } = loadClassic('desktop/renderer/ux-plus.js', { localStorage });

  assert.ok(zbUx.fuzzy('set', 'Settings') > zbUx.fuzzy('set', 'Reset All'));
  assert.equal(zbUx.fuzzy('xyz', 'Settings'), 0);
  assert.ok(zbUx.fuzzy('appjs', 'desktop/renderer/app.js') > 0);

  const closed = zbUx.createClosedStack(3);
  closed.push({ key: 'a', title: 'A' });
  closed.push({ key: 'b', title: 'B' });
  closed.push({ key: 'c', title: 'C' });
  closed.push({ key: 'd', title: 'D' });
  assert.equal(closed.size(), 3);
  assert.equal(closed.pop().key, 'd');
  assert.equal(closed.pop().key, 'c');

  const hist = zbUx.createPromptHistory('t.hist', 5);
  hist.push('first prompt');
  hist.push('second prompt');
  assert.equal(hist.prev('draft'), 'second prompt');
  assert.equal(hist.prev('second prompt'), 'first prompt');
  assert.equal(hist.next(), 'second prompt');
  assert.equal(hist.next(), 'draft');

  const drafts = zbUx.createDraftStore('t.drafts', 10, 60000);
  drafts.set('chat:1', 'hello world');
  assert.equal(drafts.get('chat:1'), 'hello world');
  drafts.del('chat:1');
  assert.equal(drafts.get('chat:1'), '');
});

test('viewer.js: Markdown tables, task lists, strikethrough, wordDiff, extended languages', () => {
  const { zbView } = loadClassic('desktop/renderer/viewer.js');
  const md = [
    '| Name | Status |',
    '| :--- | ---: |',
    '| Alpha | ~~old~~ **ok** |',
    '',
    '- [x] Done item',
    '  - Nested child',
    '- [ ] Open item',
  ].join('\n');
  const blocks = zbView.mdBlocks(md);
  assert.equal(blocks[0].t, 'table');
  assert.deepEqual([...blocks[0].align], ['left', 'right']);
  assert.equal(blocks[0].rows.length, 1);
  assert.ok(blocks[0].rows[0][1].some((p) => p.t === 's' && p.text === 'old'));
  assert.equal(blocks[1].t, 'ul');
  assert.equal(blocks[1].items[0][0].t, 'task');
  assert.equal(blocks[1].items[0][0].done, true);
  assert.equal(blocks[1].items[1].indent, 1);
  assert.equal(blocks[1].items[2][0].t, 'task');
  assert.equal(blocks[1].items[2][0].done, false);

  const wd = zbView.wordDiff('const foo = 1;', 'const bar = 1;');
  assert.deepEqual(JSON.parse(JSON.stringify(wd.a)), [[false, 'const '], [true, 'foo'], [false, ' = 1;']]);
  assert.deepEqual(JSON.parse(JSON.stringify(wd.b)), [[false, 'const '], [true, 'bar'], [false, ' = 1;']]);

  assert.equal(zbView.langOf('main.go'), 'go');
  assert.equal(zbView.langOf('lib.rs'), 'rs');
  assert.equal(zbView.langOf('query.sql'), 'sql');
  assert.equal(zbView.langOf('config.yaml'), 'yaml');
  assert.equal(zbView.langOf('App.swift'), 'swift');
  assert.equal(zbView.langOf('Dockerfile'), 'sh');
});

test('term-kit.js: Shift+Tab, Ctrl shortcuts and sticky ctrlChar helper', () => {
  const { ccsTermKit } = loadClassic('desktop/renderer/term-kit.js');
  assert.equal(ccsTermKit.keySeq('shifttab'), '\x1b[Z');
  assert.equal(ccsTermKit.keySeq('ctrll'), '\x0c');
  assert.equal(ccsTermKit.keySeq('ctrld'), '\x04');
  assert.equal(ccsTermKit.ctrlChar('c'), '\x03');
  assert.equal(ccsTermKit.ctrlChar('L'), '\x0c');
  assert.equal(ccsTermKit.ctrlChar(''), null);
});

test('src/files.js: listAllFiles and gitStage / gitUnstage / gitRevert', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-ux-files-')));
  after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmp });
  fs.mkdirSync(path.join(tmp, 'src'));
  fs.mkdirSync(path.join(tmp, 'node_modules'));
  fs.writeFileSync(path.join(tmp, 'src', 'a.js'), 'const a = 1;\n');
  fs.writeFileSync(path.join(tmp, 'node_modules', 'skip.js'), 'skip');
  execFileSync('git', ['add', 'src/a.js'], { cwd: tmp });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: tmp, stdio: 'ignore' });

  const { listAllFiles, gitStatus, gitStage, gitUnstage, gitRevert } = await import('../src/files/files.js');
  const all = listAllFiles(tmp);
  assert.equal(all.ok, true);
  assert.deepEqual(all.files, ['src/a.js']);

  fs.writeFileSync(path.join(tmp, 'src', 'a.js'), 'const a = 2;\n');
  assert.equal((await gitStage(tmp, 'src/a.js')).ok, true);
  let st = await gitStatus(tmp);
  assert.equal(st.files[0].staged, true);

  assert.equal((await gitUnstage(tmp, 'src/a.js')).ok, true);
  st = await gitStatus(tmp);
  assert.equal(st.files[0].staged, false);
  assert.equal(st.files[0].unstaged, true);

  assert.equal((await gitRevert(tmp, 'src/a.js')).ok, true);
  assert.equal(fs.readFileSync(path.join(tmp, 'src', 'a.js'), 'utf8'), 'const a = 1;\n');
});

test('UX bug regression guards: sw/serve/index ship qr.js & ux-plus.js; offline cold-start, mobile Enter, dictation edit, no pinch-zoom', () => {
  const html = fs.readFileSync(path.join(root, 'desktop/renderer/index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'desktop/renderer/pwa/sw.js'), 'utf8');
  const serve = fs.readFileSync(path.join(root, 'src/server/serve.js'), 'utf8');
  const app = readRendererApp(root);
  const dict = fs.readFileSync(path.join(root, 'desktop/renderer/dictation.js'), 'utf8');
  const css = readRendererCss(root);

  assert.match(html, /<script\s+type="module"\s+src="app\.js"><\/script>/, 'index.html loads app.js as ES module');
  for (const name of ['qr.js', 'ux-plus.js']) {
    assert.ok(app.includes(`import './${name}';`), `app.js imports ${name}`);
    assert.ok(sw.includes(`'${name}'`), `sw.js caches ${name}`);
    assert.ok(serve.includes(`'/${name}'`), `serve.js serves ${name}`);
  }
  assert.match(app, /try\s*\{\s*init = \(await window\.ccs\.initial\(\)\)/, 'offline cold-start wrapped in try/catch');
  assert.match(app, /termInput.*[\s\S]{0,900}!(?:ctx\.)?coarse\(\)/, 'mobile Enter in termInput guarded by !coarse()');
  assert.match(dict, /me\.liveUserEdited = true/, 'live dictation user edit prevents duplicate final insert');
  assert.doesNotMatch(css, /pinch-zoom/, '038 no pinch-zoom rule preserved');
});
