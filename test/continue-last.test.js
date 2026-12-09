// 039 e3: the phone's "Continue: <the last session>" – which session it picks (window.zbSideTree.continuePick in
// desktop/renderer/project-split.js – pure) + the wiring (a section on top of the left column, phone only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/project-split.js', import.meta.url), 'utf8'), ctx);
const T = ctx.window.zbSideTree;
const NOW = Date.parse('2026-12-09T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const term = (id, extra = {}) => ({ type: 'term', pty: id, runId: id, dir: '/p/a', project: 'a', agent: 'claude', title: id, state: 'idle', startedAt: ago(5), ...extra });
const pick = (a, r) => {
  const p = T.continuePick(a, r);
  return p ? `${p.from}:${p.item.runId || p.item.pty}` : null;
};

test('the newest agent session of Active by its last activity – an asleep one too', () => {
  const active = [term('old', { lastAt: ago(3) }), term('asleep', { state: 'sleeping', lastAt: ago(0.5) }), term('mid', { lastAt: ago(1) })];
  assert.equal(pick(active, []), 'active:asleep');
  // no lastAt – its start counts
  assert.equal(pick([term('x', { startedAt: ago(2) }), term('y', { startedAt: ago(1) })], []), 'active:y');
  // a chat of Active counts as well
  assert.equal(pick([term('t', { lastAt: ago(2) }), { type: 'chat', dir: '/p/a', runId: 'c1', agent: 'claude', state: 'open', lastAt: ago(0.1) }], []), 'active:c1');
});

test('shells and automation runs are no sessions to continue', () => {
  const active = [term('sh', { agent: 'shell', lastAt: ago(0.1) }), { type: 'run', dir: '/p/a', runId: 'r1', state: 'working', startedAt: ago(0) }, term('cl', { lastAt: ago(4) })];
  assert.equal(pick(active, []), 'active:cl');
  assert.equal(pick([term('sh', { agent: 'shell' })], []), null);
});

test('sessions that open elsewhere only when nothing opens here; then Recent; else nothing', () => {
  const elsewhere = { type: 'session', dir: '/p/a', runId: 'e1', agent: 'claude', state: 'elsewhere', startedAt: ago(0.1) };
  assert.equal(pick([elsewhere, term('here', { lastAt: ago(6) })], []), 'active:here');
  assert.equal(pick([elsewhere], []), 'active:e1');
  const recent = [
    { type: 'session', dir: '/p/a', runId: 'r-old', agent: 'claude', finishedAt: ago(9) },
    { type: 'session', dir: '/p/a', runId: 'r-new', agent: 'hermes', finishedAt: ago(2) },
    { type: 'session', dir: '/p/a', runId: 'r-sh', agent: 'shell', finishedAt: ago(1) },
  ];
  assert.equal(pick([], recent), 'recent:r-new');
  assert.equal(pick(null, undefined), null);
});

test('wiring: a hidden section on top of the left column, filled by renderLive on a phone only', () => {
  const html = fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('id="continueSec"') > 0 && html.indexOf('id="continueSec"') < html.indexOf('id="inboxRow"'));
  const app = fs.readFileSync(new URL('../desktop/renderer/app.js', import.meta.url), 'utf8');
  assert.match(app, /isPhone\(\) && !state\.screenshot && T\?\.continuePick/);
  assert.match(app, /function renderContinue\(pick\)/);
  const css = fs.readFileSync(new URL('../desktop/renderer/style.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(min-width: 601px\) \{ #sidebar \.side-continue \{ display: none !important; \} \}/);
});
