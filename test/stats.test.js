// 246: Stats – the pure measures (decision waits, sessions left alone, automation health, agent hours, top entries),
// one project vs all, empty data as null (never a 0 that looks measured), and statsView reading the real files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-stats-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude'); // statsView reads the agents' own files for the working time
process.env.HERMES_HOME = path.join(tmp, 'hermes');
process.env.CCS_AGY_HOME = path.join(tmp, 'agy');
process.env.CODEX_HOME = path.join(tmp, 'codex');
const { median, decisionWaits, abandonedSessions, runHealth, agentHours, topEntries, statsOf, statsView, dayStarts, change, usageTrend, pingsKeptFrom, answerRhythm, csvCell, toCsv, exportRows, exportFile, windowStart, _resetStatsCache } = await import('../src/core/stats.js');
const { runUsage, _resetUsageCache } = await import('../src/core/usage.js');
const { dataPath } = await import('../src/core/store-io.js');
const { assistantRaw } = await import('../src/sessions/assistant-env.js');

const NOW = new Date(2026, 11, 13, 15, 0, 0); // local 15:00
const T = NOW.getTime();
const H = 3600e3;
const ago = (h) => new Date(T - h * H).toISOString();
const sub = { kind: 'subscription', paid: false };
const key = { kind: 'api-key', paid: true };
const rec = (run) => runUsage(run, { readStreams: false });

test('median: odd, even, empty', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
});

test('decisionWaits: since → closedAt, open ones apart, outside the window skipped, nothing → null', () => {
  const pings = [
    { state: 'answered', since: ago(3), closedAt: ago(2.5) }, // 30 min
    { state: 'answered', since: ago(30), createdAt: ago(29), closedAt: ago(4) }, // 26 h (since wins over createdAt)
    { state: 'dismissed', createdAt: ago(10), closedAt: ago(8) }, // 2 h (no since → createdAt)
    { state: 'answered', since: ago(900), closedAt: ago(800) }, // closed 33 days ago – out
    { state: 'open', since: ago(5) },
    { state: 'answered', since: 'bad' }, // nothing to measure
  ];
  const w = decisionWaits(pings, T);
  assert.equal(w.closed, 3);
  assert.equal(w.medianMs, 2 * H);
  assert.equal(w.maxMs, 26 * H);
  assert.equal(w.over1h, 2);
  assert.equal(w.over24h, 1);
  assert.equal(w.open, 1);
  assert.equal(w.longestOpenMs, 5 * H);
  assert.equal(decisionWaits([], T), null);
  const onlyOpen = decisionWaits([{ state: 'open', createdAt: ago(1) }], T);
  assert.equal(onlyOpen.closed, 0);
  assert.equal(onlyOpen.medianMs, null);
  assert.equal(onlyOpen.maxMs, null);
});

test('abandonedSessions: open / snoozed abandoned only, oldest first', () => {
  const a = abandonedSessions([
    { kind: 'abandoned', state: 'open', title: 'B', dir: '/p/b', since: ago(50) },
    { kind: 'abandoned', state: 'snoozed', title: 'A', dir: '/p/a', since: ago(80) },
    { kind: 'abandoned', state: 'closed', title: 'gone', dir: '/p/a', since: ago(90) },
    { kind: 'waiting', state: 'open', title: 'waits', dir: '/p/a', since: ago(30) },
  ]);
  assert.equal(a.count, 2);
  assert.deepEqual(
    a.items.map((x) => [x.title, x.project]),
    [
      ['A', 'a'],
      ['B', 'b'],
    ],
  );
  assert.equal(abandonedSessions(null).count, 0);
});

test('runHealth: done / warning / error of automation runs, missed apart, the most failing automation, no runs → null', () => {
  const run = (o) => rec({ project: '/p/a', agent: 'claude', startedAt: ago(2), finishedAt: ago(1), ...o });
  const records = [
    run({ status: 'success', scheduleId: 'daily', name: 'Daily' }),
    run({ status: 'success', scheduleId: 'daily', name: 'Daily', verify: { state: 'done', status: 'warning', summary: 'hm' } }),
    run({ status: 'error', error: 'boom', scheduleId: 'deploy', name: 'Deploy' }),
    run({ status: 'error', error: 'boom', scheduleId: 'deploy', name: 'Deploy' }),
    run({ status: 'error', error: 'x', scheduleId: 'daily', name: 'Daily' }),
    run({ status: 'missed', scheduleId: 'daily', name: 'Daily' }),
    run({ status: 'success', name: 'old', startedAt: ago(800), finishedAt: ago(800) }), // out of the window
    rec({ project: '/p/a', kind: 'session', status: 'error', startedAt: ago(2), finishedAt: ago(1) }), // a session – not a run
  ];
  const h = runHealth(records, T - 30 * 24 * H);
  assert.equal(h.total, 5);
  assert.deepEqual([h.done, h.warning, h.error, h.missed], [1, 1, 3, 1]);
  assert.equal(h.errorPct, 60);
  assert.equal(h.topFailing.name, 'Deploy');
  assert.equal(h.topFailing.errors, 2);
  assert.equal(runHealth([], 0), null);
  const allMissed = runHealth([run({ status: 'missed' })], 0);
  assert.equal(allMissed.total, 0);
  assert.equal(allMissed.errorPct, null); // no division by zero
});

test('agentHours: working time cut at local midnights over 7 days; open time only as context, unreadable sessions counted apart', () => {
  const today0 = new Date(NOW);
  today0.setHours(0, 0, 0, 0);
  const t0 = today0.getTime();
  const at = (h) => new Date(t0 + h * H).toISOString();
  const ses = (id, o) => rec({ id, project: '/p/a', agent: 'claude', kind: 'session', status: 'success', ...o });
  const records = [
    rec({ id: 'run', project: '/p/a', agent: 'claude', status: 'success', startedAt: at(9), finishedAt: at(10) }), // 1 h run today
    ses('night', { startedAt: at(-2), finishedAt: at(1) }), // open 2 h yesterday + 1 h today
    ses('open', { status: 'running', startedAt: at(8) }), // open for 7 h (it is 15:00)
    ses('unread', { startedAt: at(2), finishedAt: at(3) }),
    ses('old', { startedAt: at(-24 * 10), finishedAt: at(-24 * 9) }),
  ];
  const work = new Map([
    ['night', [[t0 - H / 2, t0 + H / 4]]],
    ['open', [[t0 + 9 * H, t0 + 10 * H]]],
    ['unread', null],
    ['old', [[t0 - 24 * 10 * H, t0 - 24 * 10 * H + H]]],
  ]);
  const v = agentHours(records, T, { work });
  assert.equal(v.days.length, 7);
  assert.deepEqual([v.days.at(-1).autoMs, v.days.at(-1).workMs, v.days.at(-1).openMs], [H, 1.25 * H, 9 * H]);
  assert.deepEqual([v.days.at(-2).autoMs, v.days.at(-2).workMs, v.days.at(-2).openMs], [0, H / 2, 2 * H]);
  assert.deepEqual([v.autoMs, v.workMs, v.openMs, v.open, v.unread], [H, 1.75 * H, 11 * H, 1, 1]);
  assert.equal(agentHours([], T), null);
  assert.equal(agentHours([records[4]], T, { work }), null); // nothing in these 7 days
  assert.equal(agentHours([records[1]], T, { work: new Map([['night', []]]) }).workMs, 0); // open, nothing done – the page says "–"
  assert.equal(dayStarts(T, 7).length, 7);
});

test('topEntries: by cost, then tokens; nothing without either', () => {
  const records = [
    rec({ id: 'a', name: 'cheap', agent: 'claude', billing: key, costUsd: 0.1, startedAt: ago(1), finishedAt: ago(1) }),
    rec({ id: 'b', name: 'dear', agent: 'claude', billing: sub, costUsd: 3, startedAt: ago(1), finishedAt: ago(1) }),
    rec({ id: 'c', name: 'tokens only', agent: 'claude', kind: 'session', tokens: { input: 9000, output: 10 }, startedAt: ago(1), finishedAt: ago(1) }),
    rec({ id: 'd', name: 'nothing', agent: 'claude', kind: 'session', startedAt: ago(1), finishedAt: ago(1) }),
  ];
  assert.deepEqual(
    topEntries(records, 0).map((x) => x.id),
    ['b', 'a', 'c'],
  );
  assert.equal(topEntries(records, 0)[0].billing, 'plan');
});

test('statsOf: one project filters every source; all projects lists them; empty → null measures, not zeros', () => {
  const records = [
    rec({ id: 'r1', project: '/p/a', agent: 'claude', billing: key, costUsd: 1, tokens: { input: 100, output: 10 }, status: 'success', startedAt: ago(2), finishedAt: ago(1) }),
    rec({ id: 'r2', project: '/p/b', agent: 'hermes', costUsd: 0.5, status: 'error', error: 'x', startedAt: ago(2), finishedAt: ago(1) }),
  ];
  const pings = [
    { state: 'answered', dir: '/p/a', since: ago(3), closedAt: ago(2) },
    { state: 'answered', dir: '/p/b', since: ago(10), closedAt: ago(2) },
  ];
  const stale = [{ kind: 'abandoned', state: 'open', dir: '/p/c', title: 'old', since: ago(60) }];
  const all = statsOf({ records, pings, stale, now: NOW });
  assert.equal(all.usage.d30.entries, 2);
  assert.equal(all.waits.closed, 2);
  assert.equal(all.abandoned.count, 1);
  assert.deepEqual(
    all.projects.map((p) => p.label),
    ['a', 'b', 'c'],
  );
  assert.equal(all.projects[1].errorPct, 100);
  assert.equal(all.projects[2].errorPct, null); // c: no runs at all
  const a = statsOf({ records, pings, stale, now: NOW, project: '/p/a' });
  assert.equal(a.usage.d30.entries, 1);
  assert.equal(a.usage.d30.cost.api, 1);
  assert.equal(a.waits.maxMs, H);
  assert.equal(a.abandoned.count, 0);
  assert.equal(a.runs.errorPct, 0);
  assert.equal(a.projects, undefined);
  const empty = statsOf({ now: NOW });
  assert.equal(empty.waits, null);
  assert.equal(empty.runs, null);
  assert.equal(empty.hours, null);
  assert.deepEqual(empty.top, []);
  assert.deepEqual(empty.projects, []);
});

test('statsView: reads history, pings and stale files; nothing there → an empty view, not an error', async () => {
  _resetUsageCache();
  _resetStatsCache();
  const empty = await statsView({ now: new Date(), fresh: true });
  assert.equal(empty.ok, true);
  assert.equal(empty.waits, null);
  const hist = path.join(process.env.CCS_HOME, 'history');
  fs.mkdirSync(hist, { recursive: true });
  const now = new Date();
  const iso = (h) => new Date(now.getTime() - h * H).toISOString();
  fs.writeFileSync(path.join(hist, '20261213-100000-a-0001.json'), JSON.stringify({ project: '/p/a', agent: 'claude', name: 'Daily', scheduleId: 'daily', status: 'success', costUsd: 0.2, billing: key, startedAt: iso(2), finishedAt: iso(1) }));
  const ad = dataPath(assistantRaw());
  fs.mkdirSync(path.join(ad, 'pings'), { recursive: true });
  fs.mkdirSync(path.join(ad, 'stale'), { recursive: true });
  fs.writeFileSync(path.join(ad, 'pings', 'p-0123456789abcdef.json'), JSON.stringify({ id: 'p-0123456789abcdef', state: 'answered', dir: '/p/a', since: iso(3), closedAt: iso(2) }));
  fs.writeFileSync(path.join(ad, 'pings', 'junk.json'), '{');
  fs.writeFileSync(path.join(ad, 'stale', 's-0123456789abcdef.json'), JSON.stringify({ kind: 'abandoned', state: 'open', dir: '/p/a', title: 'left', since: iso(60) }));
  // a session of 3 h in which the agent worked 10 minutes
  const sid = '0a0a0a0a-1111-4111-8111-111111111111';
  const cp = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-p-b');
  fs.mkdirSync(cp, { recursive: true });
  const line = (m, o) => `${JSON.stringify({ timestamp: new Date(now.getTime() - m * 60e3).toISOString(), ...o })}\n`;
  fs.writeFileSync(path.join(cp, `${sid}.jsonl`), line(100, { type: 'user', message: { content: 'go' } }) + line(95, { type: 'assistant', message: { id: 'm', stop_reason: 'tool_use', content: [] } }) + line(90, { type: 'assistant', message: { id: 'n', stop_reason: 'end_turn', content: [] } }));
  fs.writeFileSync(path.join(hist, '20261213-100000-b-0002.json'), JSON.stringify({ project: '/p/b', agent: 'claude', kind: 'session', sessionId: sid, status: 'success', startedAt: iso(3), finishedAt: iso(0) }));
  const [v, same] = await Promise.all([statsView({ now, fresh: true }), statsView({ now })]);
  assert.deepEqual(same, v); // two callers at once share one reading
  assert.equal(v.usage.d30.entries, 2);
  assert.equal(v.hours.workMs, 10 * 60e3);
  assert.equal(v.hours.openMs, 3 * H);
  assert.equal(v.projects.find((x) => x.dir === '/p/b').hoursMs, 10 * 60e3);
  assert.equal((await statsView({ now, project: '/p/a' })).hours.workMs, 0);
  assert.equal(v.runs.done, 1);
  assert.equal(v.waits.closed, 1);
  assert.equal(v.abandoned.count, 1);
  assert.equal(v.top[0].name, 'Daily');
  const p = await statsView({ now, project: '/p/a' });
  assert.equal(p.project, '/p/a');
  assert.equal(p.waits.closed, 1);
  assert.equal((await statsView({ now, project: '/p/other' })).waits, null);
});

// ---------- e3: trend, rhythm, export ----------
const DAY = 24 * H;
const paid = (o) => rec({ project: '/p/a', agent: 'claude', billing: key, status: 'success', costUsd: 1, tokens: { input: 90, output: 10 }, ...o });
const daysAgo = (d, o = {}) => paid({ startedAt: ago(d * 24 + 1), finishedAt: ago(d * 24), ...o });

test('change: percent against the earlier value, null instead of a division by zero', () => {
  assert.equal(change(15, 10), 50);
  assert.equal(change(0, 10), -100);
  assert.equal(change(5, 0), null);
  assert.equal(change(5, undefined), null);
});

test('usageTrend: a row per local day, who pays apart, change against the 30 days before', () => {
  const records = [daysAgo(0), daysAgo(0, { billing: sub, costUsd: 4 }), daysAgo(3), daysAgo(29), daysAgo(31), daysAgo(59), daysAgo(65, { costUsd: 99 })];
  const t = usageTrend(records, T, { earliest: T - 65 * DAY });
  assert.equal(t.days.length, 30);
  assert.deepEqual(t.days.at(-1), { day: '2026-12-13', tokens: 200, cost: { plan: 4, api: 1, unknown: 0 } });
  assert.equal(t.days.at(-4).tokens, 100);
  assert.equal(t.days.at(-2).tokens, 0);
  assert.equal(t.now.tokens, 400);
  assert.equal(t.before.tokens, 200); // the one 65 days ago is in neither
  assert.deepEqual(t.change, { tokens: 100, api: 50, plan: null }); // no plan cost before – no percent
});

test('usageTrend: no comparison without an earlier window, with a partly recorded one, or without its tokens / billing', () => {
  assert.equal(usageTrend([], T), null);
  assert.equal(usageTrend([daysAgo(40)], T), null); // nothing in the last 30 days
  const alone = usageTrend([daysAgo(1)], T, { earliest: T - DAY });
  assert.deepEqual([alone.before, alone.partial, alone.change.tokens], [null, false, null]);
  const part = usageTrend([daysAgo(1), daysAgo(32)], T, { earliest: T - 32 * DAY }); // domek.sh is 32 days old
  assert.deepEqual([part.before, part.partial, part.change.tokens], [null, true, null]);
  const old = usageTrend([daysAgo(1), daysAgo(50, { tokens: null, billing: null })], T, { earliest: T - 60 * DAY });
  assert.equal(old.partial, false);
  assert.deepEqual(old.change, { tokens: null, api: null, plan: null });
});

test('usageTrend: the total is the sum of the bars, the same window as the 30-day tiles; the earlier one is as long', () => {
  const was = process.env.TZ;
  try {
    for (const tz of ['Pacific/Kiritimati', 'America/Los_Angeles', 'UTC', 'Europe/Warsaw']) {
      process.env.TZ = tz;
      const now = new Date(2026, 10, 10, 9, 0, 0); // Los Angeles and Warsaw changed their clocks in these 30 days
      const at = (t) => paid({ startedAt: new Date(t).toISOString(), finishedAt: new Date(t).toISOString() });
      const first = windowStart(now.getTime());
      assert.equal(new Date(first).getHours(), 0, tz);
      const until = new Date(2026, 9, 11, 9, 0, 0).getTime(); // 30 days ago, 9:00
      const records = [
        at(now.getTime()),
        at(first), // the first moment of the first bar
        at(now.getTime() - 29.7 * DAY), // 30 × 24 h would count it – no bar shows it
        paid({ billing: sub, costUsd: 4, startedAt: new Date(first + H).toISOString(), finishedAt: new Date(first + H).toISOString() }),
        paid({ billing: null, costUsd: 0.2, startedAt: new Date(first + H).toISOString(), finishedAt: new Date(first + H).toISOString() }),
        at(until), // the last moment of the earlier period
        at(until + 60e3), // later that day: today has not come that far yet
      ];
      const t = usageTrend(records, now.getTime(), { earliest: first - 40 * DAY });
      const bars = (f) => Math.round(t.days.reduce((s, d) => s + f(d), 0) * 1e6) / 1e6;
      assert.equal(t.now.entries, 4, tz);
      assert.equal(bars((d) => d.tokens), t.now.tokens, tz);
      for (const k of ['api', 'plan', 'unknown']) assert.equal(bars((d) => d.cost[k]), t.now.cost[k], `${tz} ${k}`);
      assert.equal(t.before.entries, 1, tz);
      const u = statsOf({ records, now }).usage.d30;
      assert.equal(u.tokens.input + u.tokens.output, t.now.tokens, tz);
    }
  } finally {
    if (was == null) delete process.env.TZ;
    else process.env.TZ = was;
  }
});

test('usageTrend: no arrow for the cost when work of either period has none; tokens keep theirs', () => {
  const many = (from, n, o) => Array.from({ length: n }, (_, i) => daysAgo(from + i, o));
  const terminal = { kind: 'session', billing: null, costUsd: null, tokens: { input: 900, output: 100 } };
  const priced = { costUsd: 1, tokens: { input: 900, output: 100 } };
  const e = { earliest: T - 60 * DAY };
  // 1 billed run and 9 terminal sessions now, 10 billed runs before: not "billed down 90%"
  const now = usageTrend([daysAgo(1, priced), ...many(2, 9, terminal), ...many(31, 10, priced)], T, e);
  assert.deepEqual([now.change.tokens, now.change.api, now.change.plan, now.costGap], [0, null, null, true]);
  // the other way round: the earlier period lacks it
  const then = usageTrend([...many(1, 10, priced), daysAgo(31, priced), ...many(32, 9, terminal)], T, e);
  assert.deepEqual([then.change.tokens, then.change.api, then.costGap], [0, null, true]);
  // one long session among many runs is most of the work – the number of entries does not hide it
  const long = usageTrend([...many(1, 25, priced), daysAgo(1, { ...terminal, tokens: { input: 90000, output: 0 } }), ...many(31, 25, priced)], T, e);
  assert.deepEqual([long.change.api, long.costGap], [null, true]);
  // neither tokens nor a cost: counted by number
  const blank = usageTrend([...many(1, 5, priced), daysAgo(1, { costUsd: null, tokens: null }), ...many(31, 5, priced)], T, e);
  assert.equal(blank.change.api, null);
  // a tiny gap and a missed run (it did nothing) leave the arrow
  const fine = usageTrend([...many(1, 10, priced), daysAgo(1, { ...terminal, tokens: { input: 50, output: 0 } }), daysAgo(2, { status: 'missed', costUsd: null, tokens: null }), ...many(31, 5, priced)], T, e);
  assert.deepEqual([fine.change.api, fine.costGap], [100, false]);
});

test('usageTrend: the cost of a summary or a verifier is not the cost of the work', () => {
  const many = (from, n, o) => Array.from({ length: n }, (_, i) => daysAgo(from + i, o));
  const priced = { tokens: { input: 900, output: 100 } };
  const session = { ...priced, kind: 'session', billing: null, costUsd: undefined, recap: { state: 'done', costUsd: 0.01 } };
  const codex = { ...priced, agent: 'codex', billing: sub, costUsd: undefined, verify: { state: 'done', status: 'done', costUsd: 0.01 } };
  const e = { earliest: T - 60 * DAY };
  for (const o of [session, codex]) {
    const now = usageTrend([daysAgo(1, priced), ...many(2, 9, o), ...many(31, 10, priced)], T, e);
    assert.deepEqual([now.change, now.costGap, now.now.noCost], [{ tokens: 0, api: null, plan: null }, true, 9]);
    assert.equal(Math.round((now.now.cost.unknown + now.now.cost.plan) * 100), 9); // still in the sums
    const then = usageTrend([...many(1, 10, priced), daysAgo(31, priced), ...many(32, 9, o)], T, e);
    assert.deepEqual([then.change.api, then.costGap], [null, true]);
  }
  // work with its own cost keeps the arrow, with a verifier's cost on top too
  const full = usageTrend([...many(1, 10, { ...priced, verify: { costUsd: 0.5 } }), ...many(31, 10, priced)], T, e);
  assert.deepEqual([full.change.api, full.costGap], [50, false]);
  // the export keeps the amount that is known
  assert.equal(exportRows({ records: [daysAgo(1, session)], now: NOW })[0].cost_billing_unknown_usd, 0.01);
});

test('usageTrend: compared only when the earlier period is recorded from its first day', () => {
  const use = (days) => Array.from({ length: days + 1 }, (_, i) => daysAgo(i)); // the same every day
  const trend = (days) => {
    const records = use(days);
    return statsOf({ records, now: NOW }).trend;
  };
  for (const d of [53, 58]) assert.deepEqual([trend(d).change, trend(d).partial], [{ tokens: null, api: null, plan: null }, true], `${d} days`);
  for (const d of [59, 60, 75]) assert.deepEqual([trend(d).change, trend(d).partial], [{ tokens: 0, api: 0, plan: null }, false], `${d} days`);
});

test('answerRhythm: local hours and days, open and unwatched pings left out, too few → not enough', () => {
  const at = (d, h) => new Date(2026, 11, d, h, 30).toISOString();
  const p = (d, h, o = {}) => ({ state: 'answered', closedBy: 'panel', closedAt: at(d, h), ...o });
  const few = answerRhythm([p(13, 9), p(12, 9), { state: 'open', createdAt: at(13, 8) }], T);
  assert.deepEqual([few.total, few.enough], [2, false]);
  const pings = [p(13, 9), p(12, 9), p(12, 23), p(8, 0), p(1, 9), p(13, 4, { closedBy: 'elsewhere', lastSeenAt: Date.parse(at(12, 20)) }), p(13, 10, { closedBy: 'elsewhere', lastSeenAt: Date.parse(at(13, 10)) - 60e3 }), { state: 'answered', closedAt: ago(31 * 24) }, { state: 'answered', closedAt: 'x' }, null];
  const r = answerRhythm(pings, T);
  assert.equal(r.total, 6);
  assert.equal(r.enough, true);
  assert.deepEqual([r.hours[9], r.hours[23], r.hours[0], r.hours[10], r.hours[4]], [3, 1, 1, 1, 0]);
  assert.deepEqual(r.days.map((d) => d.n), [0, 1, 0, 0, 0, 2, 2]);
  assert.equal(r.from, null);
  assert.equal(answerRhythm([], T), null);
  assert.equal(answerRhythm(null, T), null);
});

test('answerRhythm: with 100 closed pings kept, the days before the oldest are unknown, not zero', () => {
  const pings = Array.from({ length: 100 }, (_, i) => ({ state: 'answered', closedAt: ago(i / 2) })); // the last 50 h
  const keptFrom = pingsKeptFrom(pings);
  assert.equal(keptFrom, Date.parse(ago(49.5)));
  assert.equal(pingsKeptFrom(pings.slice(1)), null);
  const r = answerRhythm(pings, T, { keptFrom });
  assert.equal(r.from, ago(49.5));
  assert.deepEqual(r.days.slice(0, 4).map((d) => d.n), [null, null, null, null]);
  assert.ok(r.days.slice(4).every((d) => d.n > 0));
});

test('rhythm and trend follow the time zone, also over a clock change', () => {
  const was = process.env.TZ;
  try {
    const closedAt = '2026-10-25T23:30:00Z';
    const now = Date.parse('2026-10-26T12:00:00Z');
    for (const [tz, hour, day] of [['Europe/Warsaw', 0, '2026-10-26'], ['America/New_York', 19, '2026-10-25'], ['UTC', 23, '2026-10-25']]) {
      process.env.TZ = tz;
      const r = answerRhythm([{ state: 'answered', closedAt }], now);
      assert.equal(r.hours.indexOf(1), hour, tz);
      assert.equal(r.days.find((d) => d.n).day, day, tz);
      const t = usageTrend([paid({ startedAt: closedAt, finishedAt: closedAt })], now);
      assert.equal(new Set(t.days.map((d) => d.day)).size, 30, tz); // Warsaw: the 25th has 25 hours, still one row
      assert.equal(t.days.find((d) => d.tokens).day, day, tz);
    }
  } finally {
    if (was == null) delete process.env.TZ;
    else process.env.TZ = was;
  }
});

test('csvCell / toCsv: quotes, separators, new lines, formulas, unknown → empty', () => {
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('a\nb'), '"a\nb"');
  assert.equal(csvCell('=1+1'), "'=1+1");
  assert.equal(csvCell('-x'), "'-x");
  assert.equal(csvCell(-1.5), '-1.5');
  assert.equal(csvCell(0), '0');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(NaN), '');
  assert.equal(toCsv([{ a: 'żółć', b: null }], ['a', 'b']), '\ufeffa,b\r\nżółć,\r\n');
});

test('export: a row per project, numbers and names only, unknown stays empty', () => {
  const work = new Map([['s', [[T - 20 * DAY, T - 20 * DAY + 2 * H]]]]);
  const records = [
    paid({ id: 'r', name: 'SECRET-TITLE', project: '/srv/SECRET-PATH/shop', startedAt: ago(3), finishedAt: ago(2) }),
    paid({ id: 'e', project: '/srv/SECRET-PATH/shop', status: 'error', error: 'SECRET-ERROR', costUsd: null, tokens: null, startedAt: ago(5), finishedAt: ago(4.5) }),
    rec({ id: 's', project: '/other/shop', agent: 'claude', kind: 'session', status: 'success', startedAt: ago(20 * 24), finishedAt: ago(20 * 24 - 3) }),
    paid({ id: 'o', project: '/other/shop', startedAt: ago(40 * 24), finishedAt: ago(40 * 24 - 1) }), // before the window
  ];
  const pings = [{ state: 'answered', dir: '/srv/SECRET-PATH/shop', summary: { text: 'SECRET-TEXT' }, since: ago(3), closedAt: ago(2) }];
  const input = { records, pings, stale: [], work, now: NOW };
  const rows = exportRows(input);
  assert.deepEqual(rows, [
    { project: 'shop', tokens_input: 90, tokens_output: 10, tokens_cache_read: 0, cost_billed_usd: 1, cost_plan_equivalent_usd: 0, cost_billing_unknown_usd: 0, decisions: 1, decisions_since: '2026-11-14', automation_runs: 2, automation_errors: 1, agent_hours: 1.5, sessions_without_times: 0 },
    { project: 'shop (2)', tokens_input: null, tokens_output: null, tokens_cache_read: null, cost_billed_usd: null, cost_plan_equivalent_usd: null, cost_billing_unknown_usd: null, decisions: 0, decisions_since: '2026-11-14', automation_runs: 0, automation_errors: 0, agent_hours: 2, sessions_without_times: 0 },
  ]);
  const csv = exportFile(input, 'csv');
  assert.equal(csv.name, 'domek-stats-2026-12-13.csv');
  assert.equal(csv.text.split('\r\n')[2], 'shop (2),,,,,,,0,2026-11-14,0,0,2,0');
  const json = exportFile(input, 'json');
  assert.deepEqual(JSON.parse(json.text).projects, rows);
  for (const f of [csv, json]) assert.ok(!/SECRET|\/srv|\/other/.test(f.text));
  assert.equal(exportRows({ ...input, project: '/other/shop' }).length, 1);
  assert.equal(exportFile({ now: NOW }, 'csv').text.split('\r\n').length, 2); // nothing yet: the header alone
});

test('export: says since when decisions are counted and how many sessions the hours miss – no 0 for what is not known', () => {
  const day = (h) => {
    const d = new Date(T - h * H);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const ses = (id, project) => rec({ id, project, agent: 'claude', kind: 'session', status: 'success', startedAt: ago(5), finishedAt: ago(3) });
  const records = [ses('a1', '/p/a'), ses('a2', '/p/a'), ses('b1', '/p/b')];
  const work = new Map([['a1', [[T - 5 * H, T - 4 * H]]], ['a2', null], ['b1', null]]);
  const pings = Array.from({ length: 100 }, (_, i) => ({ state: 'answered', dir: '/p/a', since: ago(i / 2 + 1), closedAt: ago(i / 2) })); // the newest 100: 50 h
  const input = { records, pings, work, now: NOW };
  const pick = (rows) => rows.map((r) => [r.project, r.decisions, r.decisions_since, r.agent_hours, r.sessions_without_times]);
  assert.deepEqual(pick(exportRows(input)), [
    ['a', 100, day(49.5), 1, 1],
    ['b', null, day(49.5), null, 1], // its decisions may be among those no longer kept
  ]);
  assert.equal(JSON.parse(exportFile(input, 'json').text).decisionsSince, ago(49.5));
  assert.match(exportFile(input, 'csv').text, /^\ufeffproject,[^\r]*,decisions,decisions_since,automation_runs,automation_errors,agent_hours,sessions_without_times\r\n/);
  // all kept: 0 is counted, since the first of the 30 days
  assert.deepEqual(pick(exportRows({ ...input, pings: pings.slice(0, 3) }))[1], ['b', 0, '2026-11-14', null, 1]);
  // no decision on disk at all
  assert.deepEqual(pick(exportRows({ ...input, pings: [] }))[0], ['a', null, null, 1, 1]);
  assert.equal(JSON.parse(exportFile({ ...input, pings: [] }, 'json').text).decisionsSince, null);
});

test('export: the file of one project carries its name, safe as a file name', () => {
  const name = (project) => exportFile({ now: NOW, project }, 'csv').name;
  assert.equal(name(null), 'domek-stats-2026-12-13.csv');
  assert.equal(name('/p/shop-backend'), 'domek-stats-shop-backend-2026-12-13.csv');
  assert.equal(name('/p/My shop: "v2"'), 'domek-stats-My-shop-v2-2026-12-13.csv');
  assert.equal(name('/p/caf\u00e9'), 'domek-stats-caf\u00e9-2026-12-13.csv');
  assert.equal(name('/p/.config'), 'domek-stats-config-2026-12-13.csv');
  assert.equal(name('/p/???'), 'domek-stats-project-2026-12-13.csv');
  assert.equal(name(`/p/${'x'.repeat(59)}\u{20bb7}y`), `domek-stats-${'x'.repeat(59)}-2026-12-13.csv`); // no half of a character
  assert.ok(Buffer.byteLength(name(`/p/${'\u{20bb7}'.repeat(80)}`)) <= 255);
  assert.equal(name(`/p/${'x'.repeat(59)}-y`), `domek-stats-${'x'.repeat(59)}-2026-12-13.csv`);
});

test('statsView: the 30 days before are read too (file age), export through the same call', async () => {
  _resetUsageCache();
  _resetStatsCache();
  const now = new Date();
  const put = (id, d) => {
    const f = path.join(process.env.CCS_HOME, 'history', `${id}.json`);
    const at = new Date(now.getTime() - d * DAY);
    fs.writeFileSync(f, JSON.stringify({ project: '/p/t', agent: 'claude', name: 'x', status: 'success', costUsd: 1, billing: key, tokens: { input: 10, output: 0 }, startedAt: at.toISOString(), finishedAt: at.toISOString() }));
    fs.utimesSync(f, at, at);
  };
  put('t1', 2);
  put('t2', 58);
  // the history starts 58 days ago: the earlier period is not recorded in full
  assert.equal((await statsView({ now, project: '/p/t', fresh: true })).trend.partial, true);
  put('t3', 70); // too old to be read, but it shows that the history reaches back
  const v = await statsView({ now, project: '/p/t', fresh: true });
  assert.equal(v.trend.before.tokens, 10);
  assert.equal(v.trend.change.tokens, 0);
  assert.equal(v.usage.d30.entries, 1); // the other windows do not see it
  const e = await statsView({ now, project: '/p/t', format: 'csv' });
  assert.deepEqual(Object.keys(e), ['ok', 'export']);
  assert.match(e.export.text, /\r\nt,10,0,0,1,0,0,0,\d{4}-\d\d-\d\d,1,0,,0\r\n$/); // a run without a length: hours not known
  assert.match(e.export.name, /^domek-stats-t-\d{4}-\d\d-\d\d\.csv$/);
});
