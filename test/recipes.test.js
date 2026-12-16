// every recipes/*.json is a valid domek.json – it loads, normalizes without errors or warnings, and uses only
// fields that exist in src/config.js.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-recipes-'));
process.env.CCS_HOME = HOME;
process.env.CCS_NO_DISCOVERY = '1';
const { loadConfig, DEFAULTS } = await import('../src/core/config.js');

const TOP_KEYS = ['$comment', 'command', 'defaults', 'schedules', 'journal', 'mainAgent', 'allowPaidApi'];
const TASK_KEYS = [
  'id', 'name', 'schedule', 'prompt', 'enabled', 'agent', 'permissionMode', 'model', 'effort', 'command', 'timeoutMin',
  'catchUp', 'allowAgentFiles', 'pauseAfterErrors', 'verify', 'check', 'verifyModel', 'cwd', 'webhook', 'outputs',
  'inputs', 'files', 'inputWaitMinutes',
];
const DEFAULT_KEYS = [...Object.keys(DEFAULTS), 'inputWaitMinutes', 'pauseAfterErrors', 'allowAgentFiles'];

const DIR = path.join(ROOT, 'recipes');
const RECIPES = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();

test('recipes: there are the 5 recipes and recipes/README.md lists each of them', () => {
  assert.deepEqual(RECIPES, ['docs-freshness.json', 'issue-triage-webhook.json', 'morning-pr-review.json', 'nightly-tests.json', 'weekly-dependency-audit.json']);
  const readme = fs.readFileSync(path.join(DIR, 'README.md'), 'utf8');
  for (const f of RECIPES) assert.ok(readme.includes(`(${f})`), `recipes/README.md links ${f}`);
});

for (const file of RECIPES) {
  test(`recipes: ${file} is a valid domek.json`, () => {
    const project = fs.mkdtempSync(path.join(HOME, 'proj-'));
    const raw = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
    for (const k of Object.keys(raw)) assert.ok(TOP_KEYS.includes(k), `${file}: unknown top-level field "${k}"`);
    for (const k of Object.keys(raw.defaults || {})) assert.ok(DEFAULT_KEYS.includes(k), `${file}: unknown field "defaults.${k}"`);
    assert.ok(Array.isArray(raw.schedules) && raw.schedules.length > 0, `${file}: has schedules`);
    for (const s of raw.schedules) {
      for (const k of Object.keys(s)) assert.ok(TASK_KEYS.includes(k), `${file}: unknown task field "${k}"`);
      assert.ok(s.id, `${file}: every task has a stable id`);
      assert.ok(s.check, `${file}: every task has a check for the verifier`);
    }
    fs.writeFileSync(path.join(project, 'domek.json'), JSON.stringify(raw, null, 2));
    const r = loadConfig(project);
    assert.equal(r.error, null);
    assert.equal(r.schedules.length, raw.schedules.length);
    for (const e of r.schedules) {
      assert.equal(e.error, null, `${file} / ${e.id}: ${e.error}`);
      assert.equal(e.warning, null, `${file} / ${e.id}: ${e.warning}`);
      assert.ok(e.webhook || e.parsed, `${file} / ${e.id}: has a schedule or is a webhook task`);
      assert.equal(e.permissionMode === 'bypassPermissions', false, `${file}: recipes never use bypassPermissions`);
    }
  });
}
