// processes zenobot starts do not inherit the parent Claude Code session's variables (CLAUDECODE,
// CLAUDE_CODE_*…) – with them claude takes itself for a child session and writes no transcript.
// Fake `claude` only (CCS_CLAUDE_BIN).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-agent-env-')));
const envLog = path.join(tmp, 'env.log');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
const pick = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|ANTHROPIC|CC_SCHEDULER)/.test(k)));
fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ verify: process.argv.includes('--json-schema'), env: pick }) + '\\n');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (process.argv.includes('--json-schema')) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { status: 'done', summary: 'ok', steps: [], suggestions: [] } }));
    return;
  }
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd() }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'echo', num_turns: 1, session_id: sid, permission_denials: [] }));
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
// what the parent Claude Code session would leave in zenobot's environment
const PARENT = {
  CLAUDECODE: '1',
  CLAUDE_CODE_CHILD_SESSION: '1',
  CLAUDE_CODE_SESSION_ID: 'a314ad1f-parent',
  CLAUDE_CODE_ENTRYPOINT: 'cli',
  CLAUDE_PID: '12345',
  CLAUDE_EFFORT: 'high',
};
Object.assign(process.env, PARENT, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/test' });

const { cleanAgentEnv, parentSessionVar } = await import('../src/agents/agent-env.js');
const { Engine } = await import('../src/core/engine.js');
const { saveConfig } = await import('../src/core/config.js');
const { createTerminals, loadPty } = await import('../src/sessions/terminal.js');

const keep = setInterval(() => {}, 1000); // claude is unref'd: keep the event loop alive while waiting for it
after(() => clearInterval(keep));

const assertClean = (env, what) => {
  for (const k of Object.keys(PARENT)) assert.equal(env[k], undefined, `${what}: ${k} leaked`);
  assert.ok(!Object.keys(env).some((k) => k.startsWith('CLAUDE_CODE_')), `${what}: a CLAUDE_CODE_* variable leaked`);
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1/test', `${what}: ANTHROPIC_BASE_URL dropped`);
  assert.equal(env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR, `${what}: CLAUDE_CONFIG_DIR dropped`);
};

test('cleanAgentEnv drops the parent session variables, keeps the rest, adds extra after cleaning', () => {
  const env = cleanAgentEnv({ ...PARENT, CLAUDE_CODE_MESSAGING_TOKEN: 's', PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/c', MCP_TOOL_TIMEOUT: '9' }, { X: '1' });
  assert.deepEqual(env, { PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: '/c', MCP_TOOL_TIMEOUT: '9', X: '1' });
  assert.equal(parentSessionVar('CLAUDE_CONFIG_DIR'), false);
  assert.equal(parentSessionVar('CLAUDE_CODE_SESSION_ID'), true);
  // the process environment itself is not touched
  assert.equal(process.env.CLAUDECODE, '1');
});

test('a run and its verifier start claude without the parent session variables', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [{ id: 'e', name: 'E', schedule: 'every 5m', prompt: 'hi' }] });
  const e = new Engine(dir, { mode: 'test' });
  const r = await e.runNow('e').done;
  assert.ok(r, 'the run finished');
  // the verifier starts after `done`: wait for its line in the log
  const read = () => fs.readFileSync(envLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  for (let i = 0; i < 100 && !read().some((l) => l.verify); i++) await new Promise((res) => setTimeout(res, 100));
  e.stop();
  const lines = read();
  assert.ok(lines.some((l) => !l.verify), 'the run started claude');
  assert.ok(lines.some((l) => l.verify), 'the verifier started claude');
  for (const l of lines) {
    assertClean(l.env, l.verify ? 'verifier' : 'run');
    if (!l.verify) assert.ok(l.env.CC_SCHEDULER_RUN, 'zenobot’s own variable is still set');
  }
});

test('a terminal (PTY) gets a clean environment with TERM set', () => {
  let seen = null;
  const fakePty = {
    spawn(file, args, opts) {
      seen = opts.env;
      return { pid: 1, onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
    },
  };
  const t = createTerminals(fakePty, { idleMs: () => 60_000 });
  t.openSession({ exec: { file: 'x', args: [] }, cwd: tmp });
  t.killAll();
  assert.ok(seen, 'pty.spawn called');
  assertClean(seen, 'terminal');
  assert.equal(seen.TERM, 'xterm-256color');
});

test('a real PTY session (as zenobot serve starts claude) – the fake claude sees no CLAUDE_CODE_CHILD_SESSION / CLAUDE_CODE_SESSION_ID', { skip: loadPty() ? false : 'node-pty not available' }, async () => {
  process.env.SHELL = '/bin/sh'; // no personal rc files in the login shell that launches the command
  const out = path.join(tmp, 'pty-env.json');
  const script = path.join(tmp, 'pty-claude.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));\n`);
  const t = createTerminals(loadPty(), { idleMs: () => 60_000 });
  t.openSession({ argv: [process.execPath, script, '--session-id', 'x'], cwd: tmp, agent: 'claude' });
  for (let i = 0; i < 100 && !fs.existsSync(out); i++) await new Promise((res) => setTimeout(res, 100));
  t.killAll();
  assert.ok(fs.existsSync(out), 'the process in the PTY ran');
  const env = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(env.CLAUDE_CODE_CHILD_SESSION, undefined);
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
  assertClean(env, 'real PTY');
});
