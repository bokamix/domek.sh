// 063 E: "Fix with Claude" on a failed run – the improve prompt carries the errors of recent failed runs (also those
// without a verifier verdict); and the page keeps the row's "⋯", the failed run's next step and the folded Suggestions.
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

const { improveWithClaudePrompt } = await import('../src/guards/skill.js');
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');

test('the improve prompt lists recent failed runs with their errors', () => {
  const s = { id: 'deps', name: 'Update deps' };
  const runs = [
    { startedAt: '2026-12-05T09:00:00Z', status: 'error', error: 'Tests failed after updating react-dom: 4 failing' },
    { startedAt: '2026-12-04T09:00:00Z', status: 'success', verify: { state: 'done', status: 'done', summary: 'confirmed' } },
    { startedAt: '2026-12-03T09:00:00Z', status: 'error', error: 'x'.repeat(2000) },
  ];
  const p = improveWithClaudePrompt(tmp, s, runs);
  assert.match(p, /Recent failed runs:\n- run 2026-12-05T09:00:00Z – ERROR: Tests failed after updating react-dom/);
  assert.match(p, /DONE: confirmed/);
  assert.ok(!p.includes('x'.repeat(501)), 'a long error is cut');
  // nothing failed: no section
  assert.ok(!improveWithClaudePrompt(tmp, s, [runs[1]]).includes('Recent failed runs'));
});

test('the page: the automation row has Run now + ⋯, a failed run offers Run again / Fix with Claude', () => {
  const app = readRendererApp(root);
  assert.match(app, /class: 'btn ghost icon task-more'/);
  assert.ok(!/class: 'btn ghost icon danger del'/.test(app), 'no delete icon on the row');
  // 069 J: in the run's "What now" – Fix with Claude first (from this run), Run again next to it
  assert.match(app, /class: 'btn primary fix-claude'/);
  assert.match(app, /again\('btn run-again'\)/);
  assert.ok(!app.includes('No verification for this run'));
  assert.match(app, /'details',\s*\{ class: 'card review'/);
});
