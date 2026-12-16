// Hermes Agent as a task's agent – a fake `hermes` (CCS_HERMES_BIN) and a fake `claude` (verifier), no real calls.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-hermes-')));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Behaves like `hermes chat --query-file - --oneshot --format stream-json` (v0.23.5, hermes_cli/stream_json.py):
// JSONL on stdout, "session_id: …" on stderr, exit code from the result. Records its argv next to itself.
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
let argv = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_HERMES_ARGV || '/dev/null', JSON.stringify({ argv, cwd: process.cwd() }));
let usageFile = null;
if (argv[0] === '--usage-file') { usageFile = argv[1]; argv = argv.slice(2); }
process.on('exit', () => { if (usageFile) fs.writeFileSync(usageFile, JSON.stringify({ estimated_cost_usd: 0.0123, total_tokens: 15 })); });
if (argv[0] !== 'chat' || argv[argv.indexOf('--query-file') + 1] !== '-' || argv[argv.indexOf('--format') + 1] !== 'stream-json') {
  console.error('usage error'); process.exit(2);
}
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const sid = '20261130_090000_ab12cd';
  // Python's json.dumps: ", " and ": " separators
  const out = (o) => console.log(JSON.stringify({ ...o, timestamp: Date.now() }).replace(/("(?:[^"\\\\]|\\\\.)*")|([,:])/g, (m, s, p) => s || p + ' '));
  // the real init has no id yet (empty), the id comes with the result
  out({ type: 'system', subtype: 'init', model: '', session_id: '' });
  if (input.includes('FAIL')) {
    out({ type: 'result', session_id: sid, exit_code: 1, text: '', tokens: { input: 1, output: 0, total: 1 }, duration_ms: 5, error: 'provider error: no credits' });
    console.error('\\nsession_id: ' + sid);
    process.exit(1);
  }
  out({ type: 'tool_use', name: 'terminal', tool_call_id: 't1', input: { command: 'ls' } });
  out({ type: 'tool_result', name: 'terminal', tool_call_id: 't1', output: JSON.stringify({ output: 'README.md', exit_code: 0, error: null }), duration_ms: 3, is_error: false });
  // the deltas lose the line break the result text has
  out({ type: 'text', text: 'echo:' });
  out({ type: 'text', text: input });
  out({ type: 'result', session_id: sid, exit_code: 0, text: 'echo:\\n' + input, tokens: { input: 10, output: 5, total: 15, cache_read: 0, cache_write: 0 }, duration_ms: 42 });
  console.error('\\nsession_id: ' + sid);
});
`,
);
fs.chmodSync(fakeHermes, 0o755);

const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (process.argv.includes('--json-schema')) {
    const ok = input.includes('echo:') && input.includes('terminal(ls)');
    console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: ok ? 'done' : 'error', summary: ok ? 'confirmed' : 'missing', steps: ['ran ls'], suggestions: [] } }));
    return;
  }
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'claude: ' + input, total_cost_usd: 0.01, num_turns: 1, session_id: sid }));
});
`,
);
fs.chmodSync(fakeClaude, 0o755);

process.env.CCS_CLAUDE_BIN = fakeClaude;
process.env.CCS_HERMES_BIN = fakeHermes;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';

const { Engine } = await import('../src/core/engine.js');
const { saveConfig, loadConfig, normalize, upsertSchedule } = await import('../src/core/config.js');
const { listRuns, readStream, runFile } = await import('../src/core/store.js');
const { resumeCommand, noSessionReason, hermesArgs } = await import('../src/sessions/runner.js');
const { transcriptLines } = await import('../src/sessions/transcript.js');

function project(config) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, config);
  return dir;
}

async function verified(dir) {
  let v;
  for (let i = 0; i < 40 && v?.state !== 'done'; i++) {
    await wait(150);
    v = listRuns(dir)[0].verify;
  }
  return v;
}

test('a Hermes task runs through the adapter: history, session id, transcript, resume command, Claude verifier', async () => {
  const argvFile = path.join(tmp, 'argv1.json');
  process.env.FAKE_HERMES_ARGV = argvFile;
  const dir = project({ schedules: [{ id: 'h', name: 'H', schedule: 'every 5m', prompt: 'hi "q" -x', agent: 'hermes', model: 'anthropic/claude-sonnet-4.6', effort: 'high' }] });
  const keep = setInterval(() => {}, 1000); // the agent process is unref'd
  try {
    const e = new Engine(dir, { mode: 'test' });
    const { run, done } = e.runNow('h');
    assert.equal(run.agent, 'hermes');
    assert.equal(run.sessionId, null); // Hermes names its session itself
    const r = await done;
    assert.equal(r.status, 'success');
    assert.equal(r.result, 'echo:\nhi "q" -x');
    assert.equal(r.sessionId, '20261130_090000_ab12cd');
    assert.equal(r.costUsd, 0.0123); // from --usage-file
    assert.deepEqual(r.tokens.total, 15);
    const { argv, cwd } = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
    assert.deepEqual(argv.slice(0, 2), ['--usage-file', runFile(dir, r.id, 'usage')]);
    assert.deepEqual(argv.slice(2), ['chat', '--query-file', '-', '--oneshot', '--format', 'stream-json', '-m', 'anthropic/claude-sonnet-4.6', '--reasoning', 'high']);
    assert.equal(cwd, dir);
    // history on disk
    const saved = listRuns(dir)[0];
    assert.equal(saved.agent, 'hermes');
    assert.equal(saved.sessionId, '20261130_090000_ab12cd');
    // resume = hermes --resume <id> in the project folder
    assert.equal(resumeCommand(saved), `cd ${dir} && ${fakeHermes} --resume 20261130_090000_ab12cd`);
    // transcript in the Claude shape (text deltas merged into one message)
    const lines = transcriptLines(readStream(dir, r.id).events);
    assert.ok(lines.some((l) => l.kind === 'tool' && l.text === 'terminal(ls)'));
    assert.ok(lines.some((l) => l.kind === 'text' && l.text === 'echo:\nhi "q" -x'), 'the result text (with its line break), not the deltas');
    assert.ok(lines.some((l) => l.kind === 'toolResult' && l.text.includes('README.md') && !l.text.includes('exit_code')), 'tool output unwrapped from its JSON string');
    assert.ok(lines.some((l) => l.kind === 'result' && l.text.startsWith('end: success')));
    // the verifier ran on (fake) Claude, not Hermes
    const v = await verified(dir);
    assert.equal(v.status, 'done');
    e.stop();
  } finally {
    clearInterval(keep);
  }
});

test('a failing Hermes run is an error with Hermes’ message', async () => {
  process.env.FAKE_HERMES_ARGV = path.join(tmp, 'argv2.json');
  const dir = project({ schedules: [{ id: 'f', name: 'F', schedule: 'every 5m', prompt: 'FAIL please', agent: 'hermes', verify: false }] });
  const keep = setInterval(() => {}, 1000);
  try {
    const e = new Engine(dir, { mode: 'test' });
    const r = await e.runNow('f').done;
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'provider error: no credits');
    assert.equal(r.exitCode, 1);
    assert.equal(r.sessionId, '20261130_090000_ab12cd');
    e.stop();
  } finally {
    clearInterval(keep);
  }
});

test('no claude → verification of a Hermes run is skipped with a warning', async () => {
  process.env.FAKE_HERMES_ARGV = path.join(tmp, 'argv3.json');
  const dir = project({ command: path.join(tmp, 'no-such-claude'), schedules: [{ id: 'n', name: 'N', schedule: 'every 5m', prompt: 'x', agent: 'hermes' }] });
  const keep = setInterval(() => {}, 1000);
  try {
    const e = new Engine(dir, { mode: 'test' });
    const r = await e.runNow('n').done;
    assert.equal(r.status, 'success');
    const v = listRuns(dir)[0].verify;
    assert.equal(v.state, 'done');
    assert.equal(v.status, 'warning');
    assert.equal(v.skipped, true);
    assert.match(v.summary, /verification skipped: Claude Code \(".*no-such-claude"\) was not found/);
    e.stop();
  } finally {
    clearInterval(keep);
  }
});

test('a Claude task is unchanged next to a Hermes one (defaults.agent, per-task override)', async () => {
  process.env.FAKE_HERMES_ARGV = path.join(tmp, 'argv4.json');
  const dir = project({ defaults: { agent: 'hermes' }, schedules: [{ id: 'c', name: 'C', schedule: 'every 5m', prompt: 'yo', agent: 'claude', verify: false }, { id: 'd', name: 'D', schedule: 'every 5m', prompt: 'x' }] });
  const { schedules } = loadConfig(dir);
  assert.equal(schedules[0].agent, 'claude');
  assert.equal(schedules[0].command, fakeClaude);
  assert.equal(schedules[1].agent, 'hermes'); // from defaults
  assert.equal(schedules[1].command, fakeHermes);
  const keep = setInterval(() => {}, 1000);
  try {
    const e = new Engine(dir, { mode: 'test' });
    const r = await e.runNow('c').done;
    assert.equal(r.status, 'success');
    assert.equal(r.agent, 'claude');
    assert.equal(r.result, 'claude: yo');
    assert.match(r.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(r.verifyCommand, undefined);
    assert.equal(resumeCommand(r), `cd ${dir} && ${fakeClaude} --resume ${r.sessionId}`);
    e.stop();
  } finally {
    clearInterval(keep);
  }
});

test('agent validation and model rules per agent', () => {
  const n = (s, extra = {}) => normalize({ schedules: [{ name: 'x', schedule: 'daily 9:00', prompt: 'p', ...s }], ...extra })[0];
  assert.match(n({ agent: 'gpt' }).error, /unknown agent "gpt" \(allowed: claude, hermes, antigravity\)/); // (codex only with DOMEK_EXPERIMENTAL_CODEX=1 – 189)
  assert.equal(n({ agent: 'hermes', model: 'openrouter/qwen3' }).error, null);
  assert.match(n({ model: 'openrouter/qwen3' }).error, /unknown model/);
  assert.equal(n({}).agent, 'claude');
  assert.match(n({}, { defaults: { agent: 'nope' } }).error, /unknown agent/);
  // a task's own command overrides "hermes"; the top-level command is Claude's and stays for the verifier
  const h = n({ agent: 'hermes', command: 'hermes -p coder' }, { command: 'my-claude' });
  assert.equal(h.command, 'hermes -p coder');
  assert.equal(h.claudeCommand, 'my-claude');
});

test('hermes args: Claude-only model aliases skipped, bypassPermissions → --yolo', () => {
  assert.deepEqual(hermesArgs({ model: 'sonnet', permissionMode: 'auto' }), ['chat', '--query-file', '-', '--oneshot', '--format', 'stream-json']);
  assert.deepEqual(hermesArgs({ permissionMode: 'bypassPermissions', effort: 'low' }).slice(6), ['--reasoning', 'low', '--yolo']);
});

test('resume without a Hermes session id gives a readable reason; upsert writes agent only when not the default', () => {
  assert.match(noSessionReason({ agent: 'hermes', status: 'error', sessionId: null }), /Hermes did not report a session id/);
  assert.match(noSessionReason({ agent: 'hermes', status: 'running', sessionId: null }), /when the run ends/);
  assert.equal(noSessionReason({ agent: 'hermes', sessionId: 'x' }), null);
  const dir = project({ schedules: [] });
  const id = upsertSchedule(dir, null, { name: 'T', schedule: 'daily 9:00', prompt: 'p', agent: 'hermes' });
  assert.equal(loadConfig(dir).config.schedules[0].agent, 'hermes');
  upsertSchedule(dir, id, { name: 'T', schedule: 'daily 9:00', prompt: 'p', agent: 'claude' });
  assert.equal('agent' in loadConfig(dir).config.schedules[0], false);
  // without an "agent" value (old callers) the file value is left alone
  upsertSchedule(dir, id, { name: 'T', schedule: 'daily 9:00', prompt: 'p', agent: 'hermes' });
  upsertSchedule(dir, id, { name: 'T2', schedule: 'daily 9:00', prompt: 'p' });
  assert.equal(loadConfig(dir).config.schedules[0].agent, 'hermes');
});
