// 183: "Mark as unread" – kept in the app's home (unread.json), shared by the desktop app and `domek serve` (every
// `active` answer carries unreadMarks), cleared by opening the session. A temporary CCS_HOME, no claude at all.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { readRendererApp } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-183-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const marks = await import('../src/core/unread-marks.js');
const data = await import('../src/appdata.js');
const { homeDir } = await import('../src/core/registry.js');
const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

const dir = path.join(tmp, 'proj');
const K = `${dir}\nrun-2026-12-13-abc`;

test('mark, read back from the file, clear – the mark survives a new process (it is on disk)', () => {
  assert.deepEqual(marks.unreadMarks(), []);
  const r = marks.setUnreadMark(K, true);
  assert.equal(r.ok, true);
  assert.deepEqual(r.marks, [K]);
  const file = path.join(homeDir(), 'unread.json');
  assert.ok(fs.existsSync(file));
  assert.ok(Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(file, 'utf8')).marks, K));
  assert.deepEqual(marks.unreadMarks(), [K]); // a fresh read of the file
  marks.setUnreadMark('term:t0123abcd', true);
  assert.deepEqual(new Set(marks.unreadMarks()), new Set([K, 'term:t0123abcd']));
  // opening clears (on = false); clearing again is a no-op
  assert.deepEqual(marks.setUnreadMark(K, false).marks, ['term:t0123abcd']);
  assert.equal(marks.setUnreadMark(K, false).ok, true);
  marks.setUnreadMark('term:t0123abcd', false);
  assert.deepEqual(marks.unreadMarks(), []);
});

test('only session keys are accepted; a broken file reads as no marks; old marks expire', () => {
  for (const bad of ['', 'x', 'relative\nrun1', `${dir}\n../etc`, `${dir}\n`, 'term:', 'term:a/b', 42, null, `${dir}\nrun\nx`]) {
    assert.equal(marks.validMarkKey(bad), false, String(bad));
    assert.equal(marks.setUnreadMark(bad, true).ok, false);
  }
  assert.deepEqual(marks.unreadMarks(), []);
  fs.writeFileSync(path.join(homeDir(), 'unread.json'), '{not json');
  assert.deepEqual(marks.unreadMarks(), []);
  const old = Date.parse('2026-01-01T00:00:00Z');
  marks.setUnreadMark(K, true, old);
  assert.deepEqual(marks.unreadMarks(old + 1000), [K]);
  assert.deepEqual(marks.unreadMarks(old + 31 * 24 * 3600_000), []); // 30 days, nobody came back
  marks.setUnreadMark(K, false, old);
});

test('activeView carries unreadMarks (the desktop app and serve read the same file); setUnreadMarkFor', () => {
  const hub = { dirs: () => [], engines: new Map() };
  assert.deepEqual(data.activeView(hub, []).unreadMarks, []);
  assert.equal(data.setUnreadMarkFor(K, true).ok, true);
  assert.deepEqual(data.activeView(hub, []).unreadMarks, [K]);
  assert.equal(data.setUnreadMarkFor('nope', true).ok, false);
  assert.equal(data.setUnreadMarkFor(K, false).ok, true);
  assert.deepEqual(data.activeView(hub, []).unreadMarks, []);
});

test('setUnreadMark is in all four places (serve, desktop main, preload, web page)', () => {
  assert.match(read('src/server/serve.js'), /setUnreadMark: \(key, on\) => \{\s*const r = data\.setUnreadMarkFor\(key, on\);\s*if \(r\.ok && !on && ptys\?\.markRead\(key\)\) inboxNow\(\);/);
  assert.match(read('desktop/main.js'), /handle\('ccs:setUnreadMark', async \(_e, key, on\) => \{\s*const r = data\.setUnreadMarkFor\(key, on\);\s*if \(!r\.ok \|\| on \|\| host\.markRead\(key\)\) return r;/);
  assert.match(read('desktop/preload.cjs'), /setUnreadMark: \(key, on\) => ipcRenderer\.invoke\('ccs:setUnreadMark', key, on\)/);
  assert.match(read('desktop/renderer/web-api.js'), /setUnreadMark: api\('setUnreadMark'\)/);
});

test('markKeyOf: one key for a row and its tab, stable across restarts; nothing to mark → null', () => {
  const ctx = { window: {} };
  vm.runInNewContext(read('desktop/renderer/project-split.js'), ctx);
  const { markKeyOf } = ctx.window.zbSideTree;
  // a live terminal's row and its tab: the history entry, not the pty (a new pty after a restart)
  assert.equal(markKeyOf({ type: 'term', pty: 't1', dir, runId: 'run-a' }), `${dir}\nrun-a`);
  assert.equal(markKeyOf({ type: 'term', pty: 't2', dir, runId: 'run-a' }), `${dir}\nrun-a`);
  // a chat: its row has runId, its tab id
  assert.equal(markKeyOf({ type: 'chat', dir, runId: 'chat-1' }), `${dir}\nchat-1`);
  assert.equal(markKeyOf({ type: 'chat', dir, id: 'chat-1' }), `${dir}\nchat-1`);
  assert.equal(markKeyOf({ type: 'session', dir, runId: 'run-a' }), `${dir}\nrun-a`);
  // a shell without an entry: its pty
  assert.equal(markKeyOf({ type: 'term', pty: 't9', dir, runId: null }), 'term:t9');
  for (const x of [null, {}, { type: 'overview' }, { type: 'file', dir, path: 'a' }, { type: 'run', dir, runId: 'r', scheduleId: 's1' }, { type: 'term' }]) assert.equal(markKeyOf(x), null);
  // every key it gives is one the server takes
  assert.equal(marks.validMarkKey(markKeyOf({ type: 'term', pty: 't0a1b2c3d4e5f6a7b', dir })), true);
  assert.equal(marks.validMarkKey(markKeyOf({ type: 'chat', dir, id: 'chat-1' })), true);
});

test('the renderer: opening a tab clears the mark; menus offer Mark as unread / read', () => {
  const app = readRendererApp();
  assert.match(app, /(?:ctx\.)?unreadTabs\.delete\(next\.key\);\n\s*(?:ctx\.)?setMarkedUnread\(next, false\);/); // activateTab
  assert.match(app, /'Mark as unread'/);
  assert.match(app, /'Mark as read'/);
  assert.match(app, /const mark = \(t\.type === 'term' \|\| t\.type === 'chat'\) && (?:ctx\.)?markUnreadItem\(t\)/); // the tab's menu
  assert.match(app, /(?:ctx\.)?holdToRename\(tg, rowMenu\(a, tg, endOk\), \(\) => sessMenuItems\(a, tg, endOk\)\)/); // left column
});
