import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
// the desktop page's agent helpers (desktop/renderer/app.js) run on the server's list (FORM_OPTIONS.agents) –
// names, the agent a chat runs on, and `x in AGENT_FULL` (the terminal head) for every agent of the registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-renderer-agents-'));
process.env.ZENOBLUE_HOME = tmp;
process.env.CCS_NO_DISCOVERY = '1';
const data = await import('../src/appdata.js');
const { ADAPTER_IDS, ADAPTERS } = await import('../src/agents/index.js');

test('the page names every agent from the API and keeps an Antigravity view on Antigravity', async () => {
  const src = fs.readFileSync(new URL('../desktop/renderer/app.js', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf("// every agent's names"), src.indexOf('const AGY_MODE_FLAGS'));
  const full = src.split('\n').find((l) => l.startsWith('const AGENT_FULL = '));
  assert.ok(block.length > 100 && full, 'the helpers are where the test looks for them');
  const opts = JSON.parse(JSON.stringify(data.FORM_OPTIONS)); // as the IPC / HTTP API sends it
  const ctx = { window: { ccs: { formOptions: async () => opts } }, Proxy };
  const raw = await vm.runInNewContext(
    `let formOpts = null;\n${block}\n${full}\n(async () => { await loadAgentInfo(); return {
      names: ${JSON.stringify(ADAPTER_IDS)}.map((id) => [AGENT_NAMES[id], AGENT_FULL[id], id in AGENT_FULL, runAgent(id)[2]]),
      chat: ${JSON.stringify(ADAPTER_IDS)}.map(chatAgent),
      unknown: [AGENT_FULL.nope, 'nope' in AGENT_FULL, agentOrShell('nope'), agentOrShell('shell'), 'shell' in AGENT_FULL],
    }; })()`,
    ctx,
  );
  const out = JSON.parse(JSON.stringify(raw, (k, v) => (v === undefined ? null : v))); // (out of the vm realm)
  assert.deepEqual(out.names, ADAPTER_IDS.map((id) => [ADAPTERS[id].label, ADAPTERS[id].label, true, ADAPTERS[id].bin]));
  assert.deepEqual(out.chat, ADAPTER_IDS.map((id) => (ADAPTERS[id].chat ? id : 'claude')));
  assert.deepEqual(out.unknown, [null, false, 'claude', 'shell', true]);
  fs.rmSync(tmp, { recursive: true, force: true });
});
