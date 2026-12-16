// 189: OpenAI Codex (187) stays out of release 0.2.0 – without DOMEK_EXPERIMENTAL_CODEX=1 (or ZENOBLUE_/ZENOBOT_/CCS_)
// it is nowhere a user sees it: not in the registry, the agent lists, the form or error messages, and a task with
// agent "codex" is an unknown agent. With the flag: test/codex.test.js. Temporary home, no discovery, no real agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-codex-hidden-')));
for (const p of ['DOMEK_', 'ZENOBLUE_', 'ZENOBOT_', 'CCS_']) delete process.env[`${p}EXPERIMENTAL_CODEX`];
process.env.ZENOBLUE_HOME = path.join(tmp, 'home');
process.env.ZENOBLUE_NO_DISCOVERY = '1';
process.env.ZENOBLUE_CLAUDE_BIN = '/bin/true';

const { ADAPTERS, ADAPTER_IDS, agentList, idList, agentId, isAgentId } = await import('../src/agents/index.js');
const { normalize, TASK_AGENTS } = await import('../src/core/config.js');
const { FORM_OPTIONS } = await import('../src/appdata.js');
const { experimentalCodex } = await import('../src/core/brand.js');

test('without the flag Codex is not an agent: registry, lists, form', () => {
  assert.equal(experimentalCodex(), false);
  assert.deepEqual([...ADAPTER_IDS], ['claude', 'hermes', 'antigravity']);
  assert.ok(!('codex' in ADAPTERS));
  assert.ok(!agentList().some((a) => a.id === 'codex'));
  assert.equal(idList(), 'claude, hermes, antigravity');
  assert.equal(isAgentId('codex'), false);
  assert.equal(agentId('codex'), 'claude'); // an unknown agent reads as Claude's
  assert.deepEqual(TASK_AGENTS, ['claude', 'hermes', 'antigravity']);
  assert.ok(!FORM_OPTIONS.agent.includes('codex'));
  assert.ok(!FORM_OPTIONS.agents.some((a) => a.id === 'codex'));
});

test('without the flag a task with agent "codex" is an unknown agent', () => {
  const [s] = normalize({ schedules: [{ name: 'x', schedule: 'daily 9:00', prompt: 'p', agent: 'codex' }] });
  assert.match(s.error, /unknown agent "codex" \(allowed: claude, hermes, antigravity\)/);
});

test('the flag is read under every prefix, only "1" turns it on', () => {
  for (const p of ['DOMEK_', 'ZENOBLUE_', 'ZENOBOT_', 'CCS_']) assert.equal(experimentalCodex({ [`${p}EXPERIMENTAL_CODEX`]: '1' }), true, p);
  assert.equal(experimentalCodex({ DOMEK_EXPERIMENTAL_CODEX: '0' }), false);
  assert.equal(experimentalCodex({}), false);
});
