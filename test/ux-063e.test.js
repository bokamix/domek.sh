// 063 E: the page keeps the row's "⋯", the failed run's next step and the folded Suggestions. (The improve prompt of
// "Fix with Claude" is gone with that session – 243; a failed run's "Change it…" opens the New automation chat.)
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRendererApp } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-ux-063e-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');

test('the page: the automation row has Run now + ⋯, a failed run offers Run again / Fix with Claude', () => {
  const app = readRendererApp(root);
  assert.match(app, /class: 'btn ghost icon task-more'/);
  assert.ok(!/class: 'btn ghost icon danger del'/.test(app), 'no delete icon on the row');
  // 069 J / 243: in the run's "What now" – Change it… first (the chat on this automation), Run again next to it
  assert.match(app, /class: 'btn primary fix-change'/);
  assert.match(app, /again\('btn run-again'\)/);
  assert.ok(!app.includes('No verification for this run'));
  assert.match(app, /'details',\s*\{ class: 'card review'/);
});
