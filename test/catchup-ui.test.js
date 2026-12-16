// 194: the "What's going on" (Catch up) panel is gone from the app – the Inbox covers it. The CLI `domek catchup`
// and serve's catchup / catchupAi API stay (test/catchup.test.js, test/catchup-live.test.js).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readRendererApp, readRendererCss } from './_renderer-src.js';

const read = (p) => fs.readFileSync(new URL(`../desktop/${p}`, import.meta.url), 'utf8');
const app = readRendererApp();
const html = read('renderer/index.html');
const css = readRendererCss();
const scope = read('renderer/tab-scope.js');
const gestures = read('renderer/gestures.js');

test('194: no Catch up panel, button, ⌘K item or phone Active tab', () => {
  assert.doesNotMatch(html, /id="catchup"|catchupBtn|treeCatchupBtn|data-mob="active"|mobActiveBadge/);
  assert.doesNotMatch(app, /openCatchup|showCatchup|hideCatchup|renderCatchup|CU_TITLE|cuV\b|'catchup'\)|type: 'catchup'/);
  assert.doesNotMatch(app, /What's going on|Catch up —/);
  assert.doesNotMatch(app, /root === 'active'/);
  assert.doesNotMatch(css, /#catchup|\.cu-btn|\.cu-card|tree-cu-btn/);
  assert.doesNotMatch(scope, /catchup/);
  assert.doesNotMatch(gestures, /catchup/);
});

test('194: a saved catchup tab from before the update is dropped on restore, not opened', () => {
  const restore = app.slice(app.indexOf('const saved = loadTabs();'));
  const allowed = restore.match(/\[([^\]]*)\]\.includes\(t\.type\)/);
  assert.ok(allowed, 'the restore whitelist');
  assert.doesNotMatch(allowed[1], /catchup/);
  assert.match(allowed[1], /'inbox'/);
});

test('194: the "N active" bar of All projects goes to the Inbox (or a new session when nothing is active)', () => {
  assert.match(app, /class: 'all-bar', type: 'button', title: c\.active \? 'Open the Inbox[^']*' : 'Start a new session', onclick: \(\) => \(c\.active \? (?:ctx\.)?openTab\(\{ type: 'inbox', title: 'Inbox' \}\) : (?:ctx\.)?sessionDlg\(\)\)/);
});
