// the check before a run (src/preflight.js) with a fake `claude`: `auth status` (signed in / "Not logged in"),
// `mcp list` (Connected / Needs authentication / Failed to connect), the engine's gate (blocked_config, not counted
// toward the auto-pause), the agent-level flag and its Inbox card. Never calls a real claude.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-preflight-')));
const fake = path.join(tmp, 'fake-claude.mjs');
const modeFile = path.join(tmp, 'mode.json');
const callLog = path.join(tmp, 'calls.log');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(callLog)}, a.join(' ') + '\\n');
if (a[0] === 'auth' && a[1] === 'status') {
  if (mode.login === 'out') { console.log(JSON.stringify({ loggedIn: false, authMethod: 'none' })); process.exit(1); }
  if (mode.login === 'text') { console.error('Not logged in · Please run /login'); process.exit(1); }
  if (mode.login === 'old') { console.error("error: unknown command 'auth'"); process.exit(1); }
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
  process.exit(0);
}
if (a[0] === 'mcp' && a[1] === 'list') {
  console.log('Checking MCP server health…\\n');
  for (const [n, st] of Object.entries(mode.mcp || {})) console.log(n + ': npx -y some-server@latest - ' + st);
  process.exit(0);
}
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sid = a[a.indexOf('--session-id') + 1];
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1, session_id: sid }));
});
`,
);
fs.chmodSync(fake, 0o755);
const mode = (m) => fs.writeFileSync(modeFile, JSON.stringify(m));
const calls = () => (fs.existsSync(callLog) ? fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean) : []);
mode({ login: 'in' });
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const pf = await import('../src/guards/preflight.js');
const { Engine } = await import('../src/core/engine.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns } = await import('../src/core/store.js');
const { taskState, failureStreak, runVerdict, NOT_COUNTED } = await import('../src/core/autostate.js');

function project(schedules, mcp = null) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules });
  if (mcp) fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: Object.fromEntries(mcp.map((n) => [n, { command: 'npx', args: ['x'] }])) }));
  return dir;
}

test('parsers: auth status JSON / text, mcp list lines', () => {
  assert.equal(pf.parseAuthStatus({ code: 0, stdout: '{"loggedIn": true}' }), true);
  assert.equal(pf.parseAuthStatus({ code: 1, stdout: '{"loggedIn": false}' }), false);
  assert.equal(pf.parseAuthStatus({ code: 1, stderr: 'Not logged in · Please run /login' }), false);
  assert.equal(pf.parseAuthStatus({ code: 1, stderr: "error: unknown command 'auth'" }), null);
  assert.equal(pf.parseAuthStatus({ code: -1, stdout: '' }), null);
  const m = pf.parseMcpList('Checking MCP server health…\n\nlinear: https://mcp.linear.app/sse (SSE) - ! Needs authentication\ngh: npx gh-mcp - ✔ Connected\ndb: node db.js - ✗ Failed to connect\nnew: node n.js - ⏸ Pending approval\n', ['linear', 'gh', 'db', 'new', 'absent']);
  assert.equal(m.get('linear').status, 'needs-auth');
  assert.equal(m.get('gh').status, 'connected');
  assert.equal(m.get('db').status, 'failed');
  assert.equal(m.get('new').status, 'pending');
  assert.equal(m.has('absent'), false);
});

test('sign-in: "Not logged in" → false, the agent flag set; signed in again → flag cleared; old claude → inconclusive', async () => {
  pf.forgetPreflight();
  mode({ login: 'text' });
  let r = await pf.checkLogin({ force: true });
  assert.equal(r.ok, false);
  assert.match(r.reason, /not signed in/);
  assert.equal(pf.agentHealth().claude?.loggedOut, true);
  mode({ login: 'old' });
  r = await pf.checkLogin({ force: true });
  assert.equal(r.ok, null);
  assert.equal(pf.agentHealth().claude?.loggedOut, true, 'an inconclusive answer does not clear the flag');
  mode({ login: 'in' });
  r = await pf.checkLogin({ force: true });
  assert.equal(r.ok, true);
  assert.equal(pf.agentHealth().claude, undefined);
});

test('MCP: Needs authentication / Failed block with one sentence; no .mcp.json → mcp list never runs', async () => {
  pf.forgetPreflight();
  mode({ login: 'in', mcp: { linear: '! Needs authentication', gh: '✔ Connected', db: '✗ Failed to connect' } });
  const dir = project([], ['linear', 'gh', 'db']);
  const r = await pf.checkMcp({ dir });
  assert.equal(r.ok, false);
  assert.match(r.reason, /^MCP server linear needs authentication, db failed to connect – /);
  mode({ login: 'in', mcp: { linear: '✔ Connected', gh: '✔ Connected', db: '✔ Connected' } });
  assert.equal((await pf.checkMcp({ dir, force: true })).ok, true);
  // a server the list does not mention → inconclusive, not blocked
  mode({ login: 'in', mcp: {} });
  assert.equal((await pf.checkMcp({ dir, force: true })).ok, null);
  fs.rmSync(callLog, { force: true });
  const plain = project([]);
  assert.equal((await pf.checkMcp({ dir: plain })).ok, true);
  assert.deepEqual(calls(), []);
});

test('engine: signed out → blocked_config, no model call, not counted toward the auto-pause, one status line', async () => {
  pf.forgetPreflight();
  mode({ login: 'out' });
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'hi', pauseAfterErrors: 1 }]);
  const e = new Engine(dir, { mode: 'test' });
  e.tick(new Date('2026-11-28T08:55:00')); // first sighting – and the warm-up (due within 10 min)
  await pf.preflight(dir, e.schedules[0]); // the warm-up's answer (the same cached promise)
  fs.rmSync(callLog, { force: true });
  e.tick(new Date('2026-11-28T09:00:20'));
  assert.equal(e.active.size, 0);
  const runs = listRuns(dir);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'blocked_config');
  assert.equal(runs[0].preflight, 'logged-out');
  assert.equal(runs[0].trigger, 'schedule');
  assert.ok(!calls().some((c) => c.includes('-p') || c.includes('--session-id')), 'no model run');
  const v = runVerdict(runs[0]);
  assert.equal(v.state, 'blocked');
  assert.equal(v.delivered, null);
  assert.ok(NOT_COUNTED.has('blocked'));
  assert.deepEqual(failureStreak(runs, 'a'), { count: 0, last: null });
  const st = taskState(e.schedules[0], runs, { now: new Date('2026-11-28T09:01:00') });
  assert.equal(st.status, 'blocked');
  assert.match(st.line, /^Not started .*not signed in/);
  // the next ticks: no auto-pause however many runs are blocked
  e.tick(new Date('2026-11-29T09:00:10'));
  e.tick(new Date('2026-11-30T09:00:10'));
  e.tick(new Date('2026-11-30T09:01:10'));
  assert.equal(e.schedules[0].enabled, true);
  // (entries recorded within the same real second share an id – recordMeta – so the count is not asserted here)
  assert.ok(listRuns(dir).every((r) => r.status === 'blocked_config'));
});

test('engine: MCP needs authentication → blocked_config with the server named; all connected → the run starts', async () => {
  pf.forgetPreflight();
  mode({ login: 'in', mcp: { linear: '! Needs authentication' } });
  const dir = project([{ id: 'b', name: 'B', schedule: 'daily 9:00', prompt: 'hi' }], ['linear']);
  const e = new Engine(dir, { mode: 'test' });
  e.tick(new Date('2026-11-28T08:55:00'));
  await pf.preflight(dir, e.schedules[0]);
  e.tick(new Date('2026-11-28T09:00:20'));
  let runs = listRuns(dir);
  assert.equal(runs[0].status, 'blocked_config');
  assert.equal(runs[0].preflight, 'mcp');
  assert.match(runs[0].error, /linear needs authentication/);
  // fixed: the next check passes and the next day's run starts
  mode({ login: 'in', mcp: { linear: '✔ Connected' } });
  await pf.preflight(dir, e.schedules[0], { force: true });
  const fired = [];
  const fire = e.fire.bind(e);
  e.fire = (...a) => {
    const r = fire(...a);
    fired.push(r);
    return r;
  };
  e.tick(new Date('2026-11-29T09:00:20'));
  assert.equal(fired.length, 1);
  assert.ok(fired[0].run, 'a real run');
  const keep = setInterval(() => {}, 1000);
  try {
    const r = await fired[0].done;
    assert.equal(r.status, 'success');
  } finally {
    clearInterval(keep);
  }
});

test('a cold cache never blocks; manual runs are not gated', async () => {
  pf.forgetPreflight();
  mode({ login: 'out' });
  const dir = project([{ id: 'c', name: 'C', schedule: 'daily 9:00', prompt: 'hi' }]);
  const e = new Engine(dir, { mode: 'test' });
  assert.equal(pf.preflightGate(e, e.schedules[0], 'schedule', new Date()), null, 'nothing checked yet → go on');
  await pf.preflight(dir, e.schedules[0]);
  assert.equal(pf.preflightGate(e, e.schedules[0], 'manual', null), null);
  assert.ok(pf.preflightGate(e, e.schedules[0], 'catch-up', new Date())?.blocked);
});

test('signed out: one Inbox card for the agent (not per automation), gone after signing in; the token var reaches runs', async () => {
  pf.forgetPreflight();
  const { Hub } = await import('../src/core/hub.js');
  const { inboxView, INBOX_ACTION } = await import('../src/appdata.js');
  const { agentsStatus } = await import('../src/agents/agents.js');
  const hub = new Hub({ dirs: [] });
  mode({ login: 'out' });
  await pf.checkLogin({ force: true });
  let box = inboxView(hub);
  const cards = box.items.filter((i) => i.type === 'agent');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].key, 'agent:claude:logged-out');
  assert.ok(INBOX_ACTION.has('agent'));
  assert.ok(box.count >= 1);
  const { itemEvent } = await import('../src/notify/inbox-events.js');
  const ev = itemEvent(cards[0]);
  assert.equal(ev.kind, 'agent');
  assert.match(ev.title, /signed out/);
  const claude = (await agentsStatus()).find((a) => a.id === 'claude');
  assert.equal(claude.health?.loggedOut, true);
  mode({ login: 'in' });
  await pf.checkLogin({ force: true });
  box = inboxView(hub);
  assert.equal(box.items.filter((i) => i.type === 'agent').length, 0);
  const { cleanAgentEnv } = await import('../src/agents/agent-env.js');
  const env = cleanAgentEnv({ CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_CODE_SESSION_ID: 's' });
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 't');
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
});

test('catch-up after a sleep: the engine asks first (one tick), then records blocked_config instead of starting', async () => {
  pf.forgetPreflight();
  process.env.CCS_WAKE_STATE = 'full';
  mode({ login: 'out' });
  const dir = project([{ id: 'k', name: 'K', schedule: 'daily 3:00', prompt: 'hi', catchUp: true }]);
  const e = new Engine(dir, { mode: 'test', log: () => {} });
  e.tick(new Date('2026-11-28T02:00:00'));
  pf.forgetPreflight(); // the warm-up at 02:00 was hours before – cold now, as after a night asleep
  e.tick(new Date('2026-11-28T08:00:00')); // missed 3:00 → catch-up, but the checks come first
  assert.equal(e.active.size, 0);
  assert.equal(listRuns(dir).filter((r) => r.trigger === 'catch-up').length, 0);
  await pf.preflight(dir, e.schedules[0]); // the answer the engine asked for
  e.tick(new Date('2026-11-28T08:00:30'));
  const cu = listRuns(dir).filter((r) => r.trigger === 'catch-up');
  assert.equal(cu.length, 1);
  assert.equal(cu[0].status, 'blocked_config');
  assert.equal(e.active.size, 0);
  delete process.env.CCS_WAKE_STATE;
});

test('the flag is cleared only by the process that set it (or when that one is gone); a line without " - " is not read', async () => {
  const f = path.join(process.env.CCS_HOME, 'agent-health.json');
  fs.writeFileSync(f, JSON.stringify({ claude: { loggedOut: true, since: 'x', checkedAt: new Date().toISOString(), reason: 'r', pid: process.ppid } }));
  pf.forgetPreflight();
  mode({ login: 'in' });
  const r = await pf.checkTonight({ dirs: [] });
  assert.equal(r.agents[0].ok, null, 'signed in here, but the scheduler said otherwise');
  assert.equal(pf.agentHealth().claude?.loggedOut, true);
  fs.writeFileSync(f, JSON.stringify({ claude: { loggedOut: true, since: 'x', checkedAt: 'x', reason: 'r', pid: 999999 } })); // gone
  await pf.checkLogin({ force: true });
  assert.equal(pf.agentHealth().claude, undefined);
  const m = pf.parseMcpList('err: npx some-error-server\nok: x - ✔ Connected', ['err', 'ok']);
  assert.equal(m.get('err').status, 'unknown');
  assert.equal(m.get('ok').status, 'connected');
});

test('checkTonight: sign-in and the MCP servers of every project, asked now', async () => {
  pf.forgetPreflight();
  mode({ login: 'in', mcp: { linear: '✗ Failed to connect' } });
  const a = project([{ id: 'x', name: 'X', schedule: 'daily 9:00', prompt: 'hi' }], ['linear']);
  const b = project([{ id: 'y', name: 'Y', schedule: 'daily 9:00', prompt: 'hi' }]);
  const { loadConfig } = await import('../src/core/config.js');
  const r = await pf.checkTonight({ dirs: [a, b], schedulesOf: (d) => loadConfig(d).schedules });
  assert.deepEqual(r.agents.map((x) => [x.id, x.ok]), [['claude', true]]);
  assert.equal(r.projects.length, 1);
  assert.equal(r.projects[0].ok, false);
  assert.match(r.projects[0].reason, /linear failed to connect/);
});
