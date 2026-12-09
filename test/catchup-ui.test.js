// the Catch up button and panel are wired (the page itself is checked in a browser – see the task's report).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../desktop/renderer/${p}`, import.meta.url), 'utf8');
const app = read('app.js');
const html = read('index.html');
const scope = read('tab-scope.js');

test('071 e2: Catch up in the Active header and its own window; a phone layer with Back and the swipe; restored after a reload', () => {
  assert.match(html, /<div class="side-title">Active[^\n]*id="catchupBtn"[^\n]*<\/div>/);
  assert.match(html, /<section id="catchup" class="hidden"><\/section>/);
  assert.match(app, /\$\('catchupBtn'\)\?\.addEventListener\('click', openCatchup\)/);
  assert.match(app, /window\.ccs\.onChanged\(cuChanged\)/); // reloaded on a change, not polled fast
  assert.match(app, /else if \(t\.type === 'catchup'\) showCatchup\(\)/);
  assert.match(app, /t\.type === 'catchup'\) hideCatchup\(\)/);
  // on a phone it is the Active tab's screen (the tab bar), not a layer – a swipe on it opens the drawer
  assert.doesNotMatch(app, /L\.push\('catchup'\)/);
  assert.match(app, /onPage: !top && !!target\.closest\?\.\('#main, #allp, #inbox, #catchup'\)/);
  assert.match(app, /else if \(root === 'active'\) openCatchup\(\)/);
  assert.match(app, /'inbox', 'catchup', 'file', 'diff'/);
  assert.match(scope, /t\.type === 'catchup'/);
});

test('071 e2: the model is asked once per session state per opening, a failure is not retried by itself', () => {
  const ask = app.slice(app.indexOf('async function cuAskAi'), app.indexOf('function cuAnswer'));
  assert.match(ask, /cuV\.asked\.has\(`\$\{i\.id\}:\$\{a\.sig\}`\)/);
  assert.match(ask, /a\.state === 'stale' && i\.state === 'working' && cuV\.askedId\.has\(i\.id\)/);
  assert.match(ask, /window\.ccs\.catchupAi\(ids, cuOpts\(\)\)/);
  const show = app.slice(app.indexOf('function showCatchup'), app.indexOf('function hideCatchup'));
  assert.match(show, /cuV\.asked\.clear\(\)/);
});
