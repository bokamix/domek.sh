// Hermes subagent limit (src/hermes-config.js): `hermes config get/set delegation.oneshot_max_children` through a fake
// `hermes` (CCS_HERMES_BIN) whose config is a JSON file in a temp folder – never the real hermes or ~/.hermes.
// Also: the API methods (token / Origin), the CLI, and the hint when a run / chat hits "Delegation budget … exhausted".
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-hermes-sub-')));
const cfgFile = path.join(tmp, 'hermes-config.json');
const setLog = path.join(tmp, 'set.log');
const BUDGET = 'Delegation budget for this one-shot run is exhausted (2/2 subagents used; delegation.oneshot_max_children). Do the remaining work yourself in this session — reviewing your own diff and running the tests inline is expected here, not a delegated review.';

// `hermes config get <key>` prints the value (exit 1 + "Config key not set: …" when it is not set, like
// hermes_cli/config.py get_config_value); `hermes config set <key> <value>` stores it. `chat …` behaves like
// `hermes chat --oneshot --format stream-json` (hermes_cli/stream_json.py) with a refused delegate_task.
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
const cfg = ${JSON.stringify(cfgFile)};
let a = process.argv.slice(2);
if (a[0] === 'config') {
  const data = fs.existsSync(cfg) ? JSON.parse(fs.readFileSync(cfg, 'utf8')) : {};
  if (a[1] === 'get') {
    if (!(a[2] in data)) { console.error('Config key not set: ' + a[2]); process.exit(1); }
    console.log(String(data[a[2]]));
    process.exit(0);
  }
  if (a[1] === 'set' && a.length === 4) {
    fs.appendFileSync(${JSON.stringify(setLog)}, JSON.stringify(a) + '\\n');
    data[a[2]] = /^\\d+$/.test(a[3]) ? Number(a[3]) : a[3];
    fs.writeFileSync(cfg, JSON.stringify(data));
    console.log('✓ Set ' + a[2] + ' = ' + a[3]);
    process.exit(0);
  }
  console.error('usage error'); process.exit(2);
}
if (a[0] === '--usage-file') a = a.slice(2);
if (a[0] !== 'chat') { console.error('usage error'); process.exit(2); }
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sid = '20261201_100000_bb12cd';
  const out = (o) => console.log(JSON.stringify({ ...o, timestamp: Date.now() }).replace(/("(?:[^"\\\\]|\\\\.)*")|([,:])/g, (m, s, p) => s || p + ' '));
  out({ type: 'system', subtype: 'init', model: '', session_id: '' });
  if (input.includes('STDERR')) {
    console.error('warning: ' + ${JSON.stringify(BUDGET)});
    out({ type: 'result', session_id: sid, exit_code: 1, text: '', tokens: {}, duration_ms: 5, error: 'agent failed' });
    process.exit(1);
  }
  out({ type: 'tool_use', name: 'delegate_task', tool_call_id: 'd1', input: { tasks: [{ goal: 'a' }, { goal: 'b' }, { goal: 'c' }] } });
  out({ type: 'tool_result', name: 'delegate_task', tool_call_id: 'd1', output: JSON.stringify({ error: ${JSON.stringify(BUDGET)} }), duration_ms: 1, is_error: true });
  if (input.includes('FAIL')) {
    out({ type: 'result', session_id: sid, exit_code: 1, text: '', tokens: {}, duration_ms: 5, error: 'report not written' });
    process.exit(1);
  }
  out({ type: 'result', session_id: sid, exit_code: 0, text: 'did it myself', tokens: {}, duration_ms: 5 });
});
`,
);
fs.chmodSync(fakeHermes, 0o755);

process.env.CCS_HERMES_BIN = fakeHermes;
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-such-claude');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_UPDATE_CHECK = '1';
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');

const hc = await import('../src/agents/hermes-config.js');
const { Engine } = await import('../src/core/engine.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns, readStream } = await import('../src/core/store.js');
const { chatEntries } = await import('../src/sessions/chat.js');
const { runView } = await import('../src/appdata.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'domek.js');
const KEY = 'delegation.oneshot_max_children';
const readCfg = () => (fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {});
const reset = () => fs.rmSync(cfgFile, { force: true });

const TOKEN = 'test-token-hermes-sub-1234567890';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const srv = await startServer({ hub: new Hub({ mode: 'serve' }), host: '127.0.0.1', port: 0, token: TOKEN, appDir: tmp });
const keep = setInterval(() => {}, 1000); // the agent processes are unref'd
after(async () => {
  clearInterval(keep);
  await srv.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const api = async (name, args = [], headers = AUTH) => {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

test('get: not set → Hermes default 2 (default: true); set 5 → get 5; 0 = no limit', async () => {
  reset();
  assert.deepEqual(await hc.getSubagentLimit(), { ok: true, limit: 2, default: true, unlimited: false });
  assert.deepEqual(await hc.setSubagentLimit(5), { ok: true, limit: 5, unlimited: false });
  assert.equal(readCfg()[KEY], 5);
  assert.deepEqual(await hc.getSubagentLimit(), { ok: true, limit: 5, default: false, unlimited: false });
  assert.deepEqual(await hc.setSubagentLimit('0'), { ok: true, limit: 0, unlimited: true });
  assert.deepEqual(await hc.getSubagentLimit(), { ok: true, limit: 0, default: false, unlimited: true });
  // set goes as argv (no shell): exactly config set <key> <n>
  assert.deepEqual(JSON.parse(fs.readFileSync(setLog, 'utf8').trim().split('\n').pop()), ['config', 'set', KEY, '0']);
});

test('set: only whole numbers 0–50 – anything else is refused before hermes is called', async () => {
  reset();
  fs.rmSync(setLog, { force: true });
  for (const bad of [-1, 51, 2.5, '2.5', 'abc', '', '5; rm -rf /', null, undefined, '1e1', ' ']) {
    const r = await hc.setSubagentLimit(bad);
    assert.equal(r.ok, false, String(bad));
    assert.match(r.error, /0–50/);
  }
  assert.equal(fs.existsSync(setLog), false);
  assert.deepEqual(await hc.setSubagentLimit(' 50 '), { ok: true, limit: 50, unlimited: false });
});

test('no hermes binary → readable error (get and set)', async () => {
  const prev = process.env.CCS_HERMES_BIN;
  process.env.CCS_HERMES_BIN = path.join(tmp, 'no-such-hermes');
  try {
    const g = await hc.getSubagentLimit();
    assert.equal(g.ok, false);
    assert.match(g.error, /was not found/);
    const s = await hc.setSubagentLimit(3);
    assert.equal(s.ok, false);
    assert.match(s.error, /was not found/);
  } finally {
    process.env.CCS_HERMES_BIN = prev;
  }
});

test('API: hermesSubagents / setHermesSubagents behind token and Origin like every method', async () => {
  reset();
  for (const m of ['hermesSubagents', 'setHermesSubagents']) {
    assert.equal((await api(m, [7], {})).status, 401, m);
    assert.equal((await api(m, [7], { Authorization: 'Bearer wrong-token-000000000' })).status, 401, m);
    assert.equal((await api(m, [7], { ...AUTH, Origin: 'http://evil.example' })).status, 403, m);
  }
  assert.deepEqual(readCfg(), {}); // nothing was set
  assert.deepEqual((await api('hermesSubagents')).body.result, { ok: true, limit: 2, default: true, unlimited: false });
  assert.deepEqual((await api('setHermesSubagents', [7])).body.result, { ok: true, limit: 7, unlimited: false });
  assert.equal((await api('setHermesSubagents', ['x'])).body.result.ok, false);
  assert.deepEqual((await api('hermesSubagents')).body.result, { ok: true, limit: 7, default: false, unlimited: false });
});

test('CLI: zenobot hermes subagents [N]', () => {
  reset();
  const env = { ...process.env };
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', cwd: tmp });
  let r = run('hermes', 'subagents');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /one-shot run \(tasks, chats\): 2 – Hermes' default/);
  r = run('hermes', 'subagents', '4');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /✓ Hermes subagents per one-shot run: 4/);
  assert.equal(readCfg()[KEY], 4);
  r = run('hermes', 'subagents');
  assert.match(r.stdout, /: 4\n/);
  r = run('hermes', 'subagents', '99');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /0–50/);
  assert.equal(readCfg()[KEY], 4);
  // plain `domek hermes` is a shared Hermes session (needs domek serve); subagents keeps its usage
  r = run('hermes');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no domek\.sh server is running/);
  r = run('hermes', 'subagents', '1', '2');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: domek hermes subagents/);
  assert.match(run('--help').stdout, /domek hermes subagents \[N\]/);
});

const HINT = 'Hermes subagent limit reached (2) – raise it: domek hermes subagents <N>';

test('hint text from the budget message (with and without the counts)', () => {
  assert.equal(hc.budgetHintFor(BUDGET), HINT);
  assert.equal(hc.budgetHintFor('Delegation budget for this one-shot run is exhausted.'), 'Hermes subagent limit reached – raise it: domek hermes subagents <N>');
  assert.equal(hc.budgetHintFor('all fine'), null);
});

function project(prompt) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [{ id: 'h', name: 'H', schedule: 'every 5m', prompt, agent: 'hermes', verify: false }] });
  return dir;
}

test('a Hermes run whose delegate_task hit the budget: hint in the history entry and run view (success)', async () => {
  const dir = project('report');
  const e = new Engine(dir, { mode: 'test' });
  const r = await e.runNow('h').done;
  e.stop();
  assert.equal(r.status, 'success');
  assert.equal(r.hint, HINT);
  assert.equal(r.result, 'did it myself'); // the answer itself is untouched
  assert.equal(listRuns(dir)[0].hint, HINT);
  const v = runView(dir, r.id);
  assert.equal(v.hint, HINT);
  assert.deepEqual(v.transcript.at(-1), { kind: 'error', text: HINT });
});

test('a failed Hermes run: the hint is added to its error too; also when the message is only on stderr', async () => {
  let dir = project('FAIL report');
  let e = new Engine(dir, { mode: 'test' });
  let r = await e.runNow('h').done;
  e.stop();
  assert.equal(r.status, 'error');
  assert.equal(r.error, `report not written · ${HINT}`);
  dir = project('STDERR');
  e = new Engine(dir, { mode: 'test' });
  r = await e.runNow('h').done;
  e.stop();
  assert.equal(r.status, 'error');
  assert.equal(r.hint, HINT);
  assert.match(r.error, /agent failed · Hermes subagent limit reached/);
  // a run without the message has no hint
  assert.equal(hc.budgetHint(readStream(dir, r.id).events.filter((ev) => ev.type !== 'user'), ''), null);
});

test('chat: the refused delegate_task gets one hint note per turn (stream events and a zenobot hint line)', async () => {
  const dir = project('report');
  const e = new Engine(dir, { mode: 'test' });
  const r = await e.runNow('h').done;
  e.stop();
  // the same events a Hermes chat turn has (readStream converts the Hermes stream), twice → two turns
  const turn = [{ type: 'user', ccsPrompt: true, message: { content: [{ type: 'text', text: 'go' }] } }, ...readStream(dir, r.id).events];
  const entries = chatEntries([...turn, ...turn]);
  const notes = entries.filter((x) => x.type === 'note');
  assert.deepEqual(notes, [
    { type: 'note', kind: 'hint', text: HINT },
    { type: 'note', kind: 'hint', text: HINT },
  ]);
  const tool = entries.find((x) => x.type === 'tool');
  assert.equal(tool.ok, false);
  // a hint written by settle (stderr only) is shown once, not doubled by the tool result
  const withLine = chatEntries([turn[0], { type: 'zenobot', subtype: 'hint', text: HINT }, ...turn.slice(1)]);
  assert.equal(withLine.filter((x) => x.type === 'note').length, 1);
});
