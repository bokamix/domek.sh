// "Who pays?" – init.apiKeySource / isUsingOverage on every Claude run, the guard that stops a paid run without
// the project's consent, its Inbox card (Approve → "allowPaidApi": true, Deny → hidden) and the auto-pause exemption
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectConfigPath as cfgPathOf } from '../src/core/migrate.js'; // the config may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-billing-')));
const mode = path.join(tmp, 'fake-mode');
const marker = path.join(tmp, 'kept-going'); // written by the fake only when it was NOT stopped
// the verbatim event of a subscription account (r24-prymitywy.md, test 3)
const REAL = '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1796550000,"rateLimitType":"five_hour","overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":0.13,"resetsAt":1796550000,"status":"allowed"},"seven_day":{"utilization":0.44,"resetsAt":1796796000,"status":"allowed"}}},"uuid":"027fbdd4-fe49-4ba4-9403-a38a9678ef2a","session_id":"94d4be17-ecfc-43c9-b406-e6fda8f32131"}';
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  let m = '';
  try { m = fs.readFileSync(${JSON.stringify(mode)}, 'utf8').trim(); } catch {}
  const init = { type: 'system', subtype: 'init', session_id: sid };
  const src = { sub: 'none', key: 'ANTHROPIC_API_KEY', helper: 'apiKeyHelper', console: '/login managed key', overage: 'none', legacy: 'oauth' }[m];
  if (src) init.apiKeySource = src;
  console.log(JSON.stringify(init));
  if (m === 'sub' || m === 'overage') console.log(${JSON.stringify(REAL)});
  const end = () => {
    console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.01, num_turns: 1, session_id: sid, permission_denials: [] }));
  };
  if (m === 'overage') {
    setTimeout(() => {
      const ev = JSON.parse(${JSON.stringify(REAL)});
      ev.rate_limit_info.isUsingOverage = true;
      ev.rate_limit_info.overageStatus = 'allowed';
      console.log(JSON.stringify(ev));
    }, 200);
  }
  // a paid run would go on working: 2 s later it writes the marker and ends – a stopped one never gets there
  if (m === 'key' || m === 'helper' || m === 'console' || m === 'overage') {
    setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, m); end(); }, 2000);
  } else end();
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.CLAUDE_CODE_USE_BEDROCK;
delete process.env.CLAUDE_CODE_USE_VERTEX;
delete process.env.CLAUDE_CODE_USE_FOUNDRY;

const B = await import('../src/core/billing.js');
const { Engine } = await import('../src/core/engine.js');
const { saveConfig, loadConfig } = await import('../src/core/config.js');
const { listRuns } = await import('../src/core/store.js');
const { runVerdict, failureStreak, NOT_COUNTED, transientClass } = await import('../src/core/autostate.js');
const registry = await import('../src/core/registry.js');
const { runSummary } = await import('../src/appdata.js');

function project(extra = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { ...extra, schedules: [{ id: 'a', name: 'Nightly', schedule: 'daily 9:00', prompt: 'hi', verify: false }] });
  return dir;
}
async function run(dir, m) {
  fs.rmSync(marker, { force: true });
  fs.writeFileSync(mode, m);
  const e = new Engine(dir, { mode: 'test' });
  const keep = setInterval(() => {}, 1000); // the fake claude is detached (unref) – hold the event loop
  try {
    const t0 = Date.now();
    const r = await e.runNow('a').done;
    return { r, ms: Date.now() - t0, kept: fs.existsSync(marker) };
  } finally {
    clearInterval(keep);
  }
}

test('classification: "none" = subscription, the three key sources are paid, legacy values are shown, never blocked', () => {
  assert.deepEqual(B.classifySource('none'), { apiKeySource: 'none', kind: 'subscription', label: 'subscription', paid: false });
  assert.equal(B.classifySource('ANTHROPIC_API_KEY').label, 'API key (ANTHROPIC_API_KEY)');
  assert.equal(B.classifySource('apiKeyHelper').paid, true);
  assert.equal(B.classifySource('/login managed key').paid, true);
  for (const s of ['user', 'project', 'org', 'temporary', 'oauth']) assert.equal(B.classifySource(s).paid, false, s);
  assert.equal(B.classifySource(undefined), null);
  assert.equal(B.classifySource('none', { CLAUDE_CODE_USE_BEDROCK: '1' }).label, 'Amazon Bedrock');
  assert.equal(B.violation(B.classifySource('none'), false), null);
  assert.match(B.violation(B.classifySource('ANTHROPIC_API_KEY'), false), /API key \(ANTHROPIC_API_KEY\)/);
  assert.equal(B.violation(B.classifySource('ANTHROPIC_API_KEY'), true), null);
  assert.equal(B.billingLabel({ ...B.classifySource('none'), overage: true }), 'extra usage');
});

test('a subscriber (apiKeySource "none" + the real r24 event) runs through, labelled "subscription", no card', async () => {
  const dir = project();
  const { r } = await run(dir, 'sub');
  assert.equal(r.status, 'success');
  assert.equal(r.billing.label, 'subscription');
  assert.equal(r.billing.blocked, undefined);
  assert.deepEqual(B.billingItems([dir]), []);
  assert.equal(runSummary(r, new Date()).billing.label, 'subscription');
});

test('init without apiKeySource / a legacy value: not blocked', async () => {
  const dir = project();
  const a = await run(dir, 'nofield');
  assert.equal(a.r.status, 'success');
  assert.equal(a.r.billing, undefined);
  const b = await run(dir, 'legacy');
  assert.equal(b.r.status, 'success');
  assert.equal(b.r.billing.label, 'apiKeySource “oauth”');
});

test('ANTHROPIC_API_KEY without consent: stopped at once, clear reason, not counted, one Inbox card', async () => {
  const dir = project();
  const { r, kept } = await run(dir, 'key');
  assert.equal(kept, false, 'the fake went on after init – the run was not stopped');
  assert.equal(r.status, 'error');
  assert.match(r.error, /^stopped: this run was billed to an API key \(ANTHROPIC_API_KEY\)/);
  assert.equal(r.billing.blocked, true);
  assert.equal(r.verify.auto, true); // no verifier on the same paid key
  assert.equal(transientClass(r), 'paid-api');
  assert.ok(NOT_COUNTED.has('paid-api'));
  assert.equal(runVerdict(r).transient, 'paid-api');
  const runs = listRuns(dir);
  assert.equal(runs.find((x) => x.id === r.id).billing.blocked, true);
  assert.equal(failureStreak(runs, 'a').count, 0);
  // a second block: still one card per project
  await run(dir, 'helper');
  const items = B.billingItems([dir]);
  assert.equal(items.length, 1);
  assert.equal(items[0].type, 'paid_api');
  assert.equal(items[0].question, `Allow paid API for ${path.basename(dir)}?`);
  assert.equal(items[0].billing, 'API key (apiKeyHelper)');
});

test('a stopped continuation keeps what was blocked; the newest init of the stream wins', () => {
  const dir = project();
  const init = (s) => ({ type: 'system', subtype: 'init', apiKeySource: s });
  const r = { id: 'x', name: 'N', agent: 'claude', status: 'interrupted', billing: { ...B.classifySource('ANTHROPIC_API_KEY'), blocked: true, reason: 'stopped: test' } };
  B.finishBilling(dir, r, [init('none'), init('ANTHROPIC_API_KEY')]);
  assert.equal(r.status, 'error');
  assert.equal(r.billing.label, 'API key (ANTHROPIC_API_KEY)');
  assert.equal(B.billingItems([dir])[0].billing, 'API key (ANTHROPIC_API_KEY)');
  const r2 = { id: 'y', agent: 'claude', status: 'success' };
  B.finishBilling(dir, r2, [init('ANTHROPIC_API_KEY'), init('none')]);
  assert.equal(r2.billing.label, 'subscription');
});

test('extra usage mid-run (isUsingOverage: true) is stopped too', async () => {
  const dir = project();
  const { r, kept } = await run(dir, 'overage');
  assert.equal(kept, false);
  assert.equal(r.status, 'error');
  assert.equal(r.billing.label, 'extra usage');
  assert.match(r.error, /extra usage/);
});

test('a scheduled run of a project blocked for ANTHROPIC_API_KEY is not started while the key is still set', async () => {
  const dir = project();
  await run(dir, 'key');
  const e = new Engine(dir, { mode: 'test' });
  const s = e.schedules.find((x) => x.id === 'a');
  const before = process.env.ANTHROPIC_API_KEY;
  try {
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    const held = e.fire(s, 'schedule', new Date());
    assert.equal(held.run, null);
    assert.equal(held.blocked.kind, 'paid-api');
    const rec = listRuns(dir).find((x) => x.status === 'blocked_config');
    assert.match(rec.error, /^not started: the last run was billed to an API key/);
    assert.equal(B.paidGate(e, s, 'manual', new Date()), null); // Run now always starts (and is stopped after init)
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal(B.paidGate(e, s, 'schedule', new Date()), null); // the key is gone – the run may start
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    B.decidePaidApi(dir, true);
    assert.equal(B.paidGate(e, s, 'schedule', new Date()), null); // consent
  } finally {
    if (before == null) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = before;
  }
});

test('with "allowPaidApi": true the paid run goes through and shows who paid', async () => {
  const dir = project({ allowPaidApi: true });
  const { r, kept } = await run(dir, 'key');
  assert.equal(kept, true);
  assert.equal(r.status, 'success');
  assert.equal(r.billing.label, 'API key (ANTHROPIC_API_KEY)');
  assert.deepEqual(B.billingItems([dir]), []);
});

test('Approve writes allowPaidApi through Zeno (the project stays approved); Deny hides the card for good', async () => {
  const dir = project();
  registry.registerProject(dir, { approve: true });
  assert.ok(!registry.awaitingApproval(dir));
  await run(dir, 'key');
  assert.equal(B.billingItems([dir]).length, 1);
  assert.deepEqual(B.decidePaidApi(dir, true), { ok: true });
  assert.equal(loadConfig(dir).config.allowPaidApi, true);
  assert.ok(!registry.awaitingApproval(dir), 'approving paid API must not put the project into "waiting for approval"');
  assert.deepEqual(B.billingItems([dir]), []);
  // an agent writing the field into the file itself: the project needs a new approval
  const dir2 = project();
  registry.registerProject(dir2, { approve: true });
  const raw = JSON.parse(fs.readFileSync(cfgPathOf(dir2), 'utf8'));
  fs.writeFileSync(cfgPathOf(dir2), JSON.stringify({ ...raw, allowPaidApi: true }));
  assert.ok(registry.awaitingApproval(dir2));
  // Deny
  const dir3 = project();
  await run(dir3, 'key');
  assert.deepEqual(B.decidePaidApi(dir3, false), { ok: true });
  assert.deepEqual(B.billingItems([dir3]), []);
  await run(dir3, 'console'); // the same kind of payment would be another key source → a new card
  assert.equal(B.billingItems([dir3]).length, 1);
  B.decidePaidApi(dir3, false);
  await run(dir3, 'console');
  assert.deepEqual(B.billingItems([dir3]), [], 'denied stays denied for the same source');
});
