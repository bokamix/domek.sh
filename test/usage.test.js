// 184: tokens and cost – the usage summary (src/usage.js): token shapes, who pays, time windows, the split by
// project / agent, "no data" never counted as 0, and the history read through its per-file cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-usage-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
const { normalizeTokens, billingClass, runUsage, aggregate, summarize, usageView, startOfDay, _resetUsageCache } = await import('../src/core/usage.js');
const { applyResult } = await import('../src/core/store.js');

const NOW = new Date(2026, 11, 13, 15, 0, 0); // local 15:00
const ago = (h) => new Date(NOW.getTime() - h * 3600e3).toISOString();
const sub = { apiKeySource: 'none', kind: 'subscription', label: 'subscription', paid: false };
const key = { apiKeySource: 'ANTHROPIC_API_KEY', kind: 'api-key', label: 'API key (ANTHROPIC_API_KEY)', paid: true };

test('normalizeTokens: every agent shape → { input (cache included), output, cacheRead }', () => {
  assert.deepEqual(normalizeTokens({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 }), { input: 100, output: 5, cacheRead: 80 });
  assert.deepEqual(normalizeTokens({ input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 50, total_tokens: 125 }), { input: 100, output: 25, cacheRead: 50 });
  assert.deepEqual(normalizeTokens({ input: 10, output: 5, total: 15, cache_read: 2 }), { input: 10, output: 5, cacheRead: 2 });
  assert.deepEqual(normalizeTokens({ input: 7, output: 1 }), { input: 7, output: 1, cacheRead: null });
  assert.equal(normalizeTokens({ total_tokens: 3 }), null);
  assert.equal(normalizeTokens({ input: 0, output: 0 }), null);
  assert.equal(normalizeTokens(null), null);
});

test('billingClass: subscription = plan, key / extra usage / cloud / Hermes = api, no record = unknown', () => {
  assert.equal(billingClass({ agent: 'claude', billing: sub }), 'plan');
  assert.equal(billingClass({ billing: key }), 'api');
  assert.equal(billingClass({ billing: { ...sub, overage: true } }), 'api');
  assert.equal(billingClass({ billing: { kind: 'cloud', label: 'Amazon Bedrock' } }), 'api');
  assert.equal(billingClass({ agent: 'claude' }), 'unknown');
  assert.equal(billingClass({ agent: 'hermes' }), 'api');
  assert.equal(billingClass({ agent: 'antigravity' }), 'unknown');
});

test('applyResult keeps Claude tokens from result.usage', () => {
  const run = { id: 'r1', agent: 'claude' };
  applyResult(run, { type: 'result', subtype: 'success', total_cost_usd: 0.5, usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 90, cache_creation_input_tokens: 7 } }, 0);
  assert.deepEqual(run.tokens, { input: 100, output: 4, cacheRead: 90 });
  assert.equal(run.costUsd, 0.5);
});

test('runUsage: helper costs added, shells skipped, open sessions marked', () => {
  const r = runUsage({ agent: 'claude', billing: sub, costUsd: 1, verify: { costUsd: 0.25 }, recap: { costUsd: 0.25 }, startedAt: ago(1), finishedAt: ago(1), tokens: { input: 5, output: 1 } }, { readStreams: false });
  assert.equal(r.cost, 1.5);
  assert.equal(r.billing, 'plan');
  assert.equal(r.ownCost, true);
  // only its summary cost something: in the sums, and still an entry without cost data
  const recap = runUsage({ agent: 'claude', kind: 'session', recap: { state: 'done', costUsd: 0.01 }, startedAt: ago(1), finishedAt: ago(1), tokens: { input: 5, output: 1 } }, { readStreams: false });
  assert.deepEqual([recap.cost, recap.ownCost], [0.01, false]);
  const g = aggregate([r, recap], 0);
  assert.deepEqual([g.noCost, g.cost], [1, { plan: 1.5, api: 0, unknown: 0.01 }]);
  assert.equal(runUsage({ agent: 'shell', kind: 'session', startedAt: ago(1) }), null);
  const live = runUsage({ agent: 'claude', kind: 'session', status: 'running', startedAt: ago(1) }, { readStreams: false });
  assert.equal(live.open, true);
  assert.equal(live.cost, null);
});

function records() {
  return [
    // today: a subscription automation, an API-key automation, a Hermes chat, a Claude terminal session (tokens only)
    runUsage({ project: '/p/alpha', agent: 'claude', billing: sub, costUsd: 2, tokens: { input: 1000, output: 100, cacheRead: 900 }, startedAt: ago(2), finishedAt: ago(2) }, { readStreams: false }),
    runUsage({ project: '/p/alpha', agent: 'claude', billing: key, costUsd: 0.5, tokens: { input: 100, output: 10, cacheRead: 0 }, startedAt: ago(3), finishedAt: ago(3) }, { readStreams: false }),
    runUsage({ project: '/p/beta', agent: 'hermes', kind: 'session', mode: 'chat', costUsd: 0.1, tokens: { input: 50, output: 5 }, startedAt: ago(4), finishedAt: ago(4) }, { readStreams: false }),
    runUsage({ project: '/p/beta', agent: 'claude', kind: 'session', tokens: { input: 400, output: 40, cacheRead: 300 }, startedAt: ago(5), finishedAt: ago(5) }, { readStreams: false }),
    // today, still open – not "no data", counted when it ends
    runUsage({ project: '/p/beta', agent: 'claude', kind: 'session', status: 'running', startedAt: ago(1) }, { readStreams: false }),
    // 3 days ago: an old Claude run without a billing record and without tokens
    runUsage({ project: '/p/alpha', agent: 'claude', costUsd: 1, startedAt: ago(72), finishedAt: ago(72) }, { readStreams: false }),
    // 20 days ago: Antigravity, tokens only
    runUsage({ project: '/p/gamma', agent: 'antigravity', tokens: { input_tokens: 10, output_tokens: 2 }, startedAt: ago(480), finishedAt: ago(480) }, { readStreams: false }),
    // 40 days ago – in no window
    runUsage({ project: '/p/gamma', agent: 'claude', billing: key, costUsd: 99, startedAt: ago(960), finishedAt: ago(960) }, { readStreams: false }),
  ];
}

test('summarize: today / 7 days / 30 days, cost buckets never mixed, no data counted apart', () => {
  const s = summarize(records(), NOW);
  assert.equal(s.today.entries, 4);
  assert.equal(s.today.open, 1);
  assert.deepEqual(s.today.cost, { plan: 2, api: 0.6, unknown: 0 });
  assert.deepEqual(s.today.tokens, { input: 1550, output: 155, cacheRead: 1200 });
  assert.equal(s.today.noCost, 1); // the Claude terminal session
  assert.equal(s.today.noTokens, 0);
  assert.equal(s.d7.entries, 5);
  assert.deepEqual(s.d7.cost, { plan: 2, api: 0.6, unknown: 1 });
  assert.equal(s.d7.noTokens, 1);
  assert.equal(s.d30.entries, 6);
  assert.equal(s.d30.noCost, 2);
  assert.ok(!s.d30.byProject.some((g) => g.cost.api >= 99), 'older than 30 days is left out');
});

test('summarize: the split by project and by agent', () => {
  const s = summarize(records(), NOW);
  const proj = Object.fromEntries(s.d30.byProject.map((g) => [g.label, g]));
  assert.deepEqual(Object.keys(proj), ['alpha', 'beta', 'gamma']); // biggest cost first
  assert.deepEqual(proj.alpha.cost, { plan: 2, api: 0.5, unknown: 1 });
  assert.equal(proj.beta.entries, 2);
  assert.deepEqual(proj.gamma.tokens, { input: 10, output: 2, cacheRead: 0 });
  const ag = Object.fromEntries(s.d30.byAgent.map((g) => [g.key, g]));
  assert.equal(ag.claude.label, 'Claude Code');
  assert.equal(ag.claude.entries, 4);
  assert.deepEqual(ag.hermes.cost, { plan: 0, api: 0.1, unknown: 0 });
  assert.equal(ag.antigravity.noCost, 1);
});

test('today starts at the local midnight', () => {
  const late = new Date(2026, 11, 13, 0, 30);
  const recs = [runUsage({ project: '/p/a', agent: 'claude', billing: sub, costUsd: 1, startedAt: new Date(2026, 11, 12, 23, 50).toISOString(), finishedAt: new Date(2026, 11, 12, 23, 50).toISOString() }, { readStreams: false })];
  assert.equal(aggregate(recs, startOfDay(late)).entries, 0);
  assert.equal(summarize(recs, late).d7.entries, 1);
  // 7 and 30 days are whole local days, today included (246 e3b)
  const at = (d, h) => runUsage({ project: '/p/a', agent: 'claude', costUsd: 1, startedAt: new Date(2026, 11, 13 - d, h).toISOString(), finishedAt: new Date(2026, 11, 13 - d, h).toISOString() }, { readStreams: false });
  const s = summarize([at(6, 0), at(7, 23), at(29, 0), at(30, 23)], late);
  assert.deepEqual([s.d7.entries, s.d30.entries], [1, 3]);
});

test('usageView: reads ~/.domek/history, memoised, a changed file read again, old stream tokens filled once', () => {
  _resetUsageCache();
  const hist = path.join(process.env.CCS_HOME, 'history');
  fs.mkdirSync(hist, { recursive: true });
  const proj = path.join(tmp, 'proj');
  const runs = path.join(proj, '.domek', 'runs');
  fs.mkdirSync(runs, { recursive: true });
  const now = new Date();
  // a minute ago, but still today when the test runs right after midnight
  const at = new Date(Math.max(now.getTime() - 60_000, new Date(now).setHours(0, 0, 0, 0))).toISOString();
  // an older Claude run: no tokens in the entry, its stream has them
  fs.writeFileSync(path.join(runs, 'old1.jsonl'), JSON.stringify({ type: 'system', subtype: 'init' }) + '\n' + JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.3, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 9 } }) + '\n');
  fs.writeFileSync(path.join(hist, 'old1.json'), JSON.stringify({ project: proj, agent: 'claude', billing: sub, costUsd: 0.3, status: 'success', startedAt: at, finishedAt: at }));
  // a file untouched for 40 days is not read at all
  const stale = path.join(hist, 'stale.json');
  fs.writeFileSync(stale, '{ not json');
  const old = (Date.now() - 40 * 86400e3) / 1000;
  fs.utimesSync(stale, old, old);
  const v = usageView({ now });
  assert.equal(v.ok, true);
  assert.equal(v.today.entries, 1);
  assert.deepEqual(v.today.tokens, { input: 10, output: 2, cacheRead: 9 });
  assert.deepEqual(v.today.cost, { plan: 0.3, api: 0, unknown: 0 });
  assert.equal(v.today.byProject[0].label, 'proj');
  // memoised: a new entry shows after the memo expires (or with fresh)
  fs.writeFileSync(path.join(hist, 'new1.json'), JSON.stringify({ project: proj, agent: 'hermes', costUsd: 0.2, tokens: { input: 5, output: 5 }, status: 'success', startedAt: at, finishedAt: at }));
  assert.equal(usageView({ now }).today.entries, 1);
  const f = usageView({ now, fresh: true });
  assert.equal(f.today.entries, 2);
  assert.deepEqual(f.today.cost, { plan: 0.3, api: 0.2, unknown: 0 });
  // a deleted entry leaves the summary
  fs.unlinkSync(path.join(hist, 'new1.json'));
  assert.equal(usageView({ now, fresh: true }).today.entries, 1);
});

test('usageView: no history yet → zeros, not an error', () => {
  _resetUsageCache();
  const prev = process.env.CCS_HOME;
  process.env.CCS_HOME = path.join(tmp, 'empty-home');
  try {
    const v = usageView({ now: new Date() });
    assert.equal(v.ok, true);
    assert.equal(v.today.entries, 0);
    assert.deepEqual(v.d30.byProject, []);
  } finally {
    process.env.CCS_HOME = prev;
  }
});
