// `domek mcp` – the control MCP server, over stdio on a child process, with a fake `claude`.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/domek.js', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-mcpctl-')));
const chainOut = path.join(tmp, 'chain');
fs.mkdirSync(chainOut);

// fake claude: echoes the prompt; verification (--json-schema) says done; "mcp add-json/remove" are recorded;
// a prompt with CHAIN starts `domek mcp` itself and calls run_task("chain") – the depth guard end to end
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
if (process.argv[2] === 'mcp') {
  fs.appendFileSync(${JSON.stringify(path.join(tmp, 'claude-mcp.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
  const failOnce = ${JSON.stringify(path.join(tmp, 'add-fail'))};
  if (process.argv[3] === 'add-json' && fs.existsSync(failOnce)) {
    fs.rmSync(failOnce);
    console.error('MCP server domek-control already exists in user config');
    process.exit(1);
  }
  process.exit(0);
}
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', async () => {
  if (process.argv.includes('--json-schema')) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: 'done', summary: 'confirmed', steps: [], suggestions: [] } }));
    return;
  }
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  const depth = process.env.ZENOBLUE_MCP_DEPTH;
  let text = 'echo: ' + input.split('\\n')[0] + ' depth=' + depth;
  if (input.startsWith('CHAIN')) {
    const noenv = input.startsWith('CHAIN-NOENV');
    const env = { ...process.env };
    if (noenv) { delete env.ZENOBLUE_MCP_DEPTH; delete env.CCS_MCP_DEPTH; }
    const srv = spawn(process.execPath, [${JSON.stringify(BIN)}, 'mcp'], { cwd: process.cwd(), env, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    const reply = await new Promise((ok) => {
      srv.stdout.on('data', (d) => {
        buf += d;
        for (const line of buf.split('\\n')) {
          try { const m = JSON.parse(line); if (m.id === 2) ok(m.result.content[0].text + (m.result.isError ? ' [error]' : '')); } catch {}
        }
      });
      srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
      srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_task', arguments: { name: noenv ? 'chain-noenv' : 'chain' } } }) + '\\n');
    });
    srv.stdin.end();
    fs.writeFileSync(path.join(${JSON.stringify(chainOut)}, (noenv ? 'noenv-' : '') + 'depth-' + depth + '.txt'), reply);
    text += ' ' + reply;
  }
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd() }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0.01, num_turns: 1, session_id: sid, permission_denials: [] }));
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
delete process.env.ZENOBLUE_MCP_DEPTH;
delete process.env.CCS_MCP_DEPTH;
delete process.env.ZENOBLUE_MCP_MAX_DEPTH;
delete process.env.CCS_MCP_MAX_DEPTH;

const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { listRuns } = await import('../src/core/store.js');

// a test that failed before close() leaves its server running – it would keep the test file from ending
const children = new Set();
after(() => {
  for (const c of children) c.kill();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project(name, schedules) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  saveConfig(dir, { schedules }, { inProject: true }); // the server runs with its own CCS_HOME
  fs.mkdirSync(path.join(dir, '.domek'), { recursive: true }); // …so the data folder stays in the project (a pre-112 project)
  return dir;
}

/** A `domek mcp …` child with a request/response helper. */
function server(args, { cwd = tmp, env = {} } = {}) {
  const child = spawn(process.execPath, [BIN, 'mcp', ...args], { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  let buf = '';
  let next = 1;
  const waiting = new Map();
  const lines = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      lines.push(line);
      const msg = JSON.parse(line); // anything that is not JSON-RPC on stdout breaks the client
      waiting.get(msg.id)?.(msg);
    }
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const request = (method, params = {}) =>
    new Promise((ok) => {
      const id = next++;
      waiting.set(id, ok);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const tool = async (name, args = {}) => {
    const m = await request('tools/call', { name, arguments: args });
    assert.ok(m.result, `no result: ${JSON.stringify(m)} ${stderr}`);
    const text = m.result.content[0].text;
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {}
    return { isError: !!m.result.isError, text, data };
  };
  const close = () =>
    new Promise((ok) => {
      child.once('exit', ok);
      child.stdin.end();
    });
  return { child, request, tool, close, lines, stderr: () => stderr };
}

async function hold(fn) {
  const keep = setInterval(() => {}, 1000);
  try {
    return await fn();
  } finally {
    clearInterval(keep);
  }
}

const one = project('alpha', [
  { id: 'hello', name: 'Hello', schedule: 'daily 9:00', prompt: 'say hi' },
  { id: 'off', name: 'Off', schedule: 'every 2h', prompt: 'x', enabled: false },
  { id: 'chain', name: 'Chain', schedule: 'daily 3:00', prompt: 'CHAIN start', verify: false },
  { id: 'chain-noenv', name: 'Chain no env', schedule: 'daily 3:00', prompt: 'CHAIN-NOENV start', verify: false },
]);

test('protocol: initialize, tools/list (no "project" argument without --all), list_projects, list_tasks', async () => {
  const s = server(['--project', one]);
  const init = await s.request('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.result.serverInfo.name, 'domek-control');
  const list = await s.request('tools/list');
  const names = list.result.tools.map((t) => t.name);
  assert.deepEqual(names, ['list_projects', 'list_tasks', 'task_status', 'get_result', 'run_task', 'wait_run', 'list_sessions', 'start_session', 'send_message', 'read_messages', 'wait_reply', 'answer', 'search_sessions', 'session_summary', 'project_timeline']);
  for (const t of list.result.tools) assert.equal(t.inputSchema.properties.project, undefined, t.name);
  const projects = await s.tool('list_projects');
  assert.equal(projects.data.length, 1);
  assert.equal(projects.data[0].path, one);
  const tasks = await s.tool('list_tasks');
  assert.deepEqual(tasks.data.tasks.map((t) => [t.name, t.enabled]), [['hello', true], ['off', false], ['chain', true], ['chain-noenv', true]]);
  assert.equal(tasks.data.tasks[0].origin, undefined, '040 e3: tasks are not written by agents any more');
  assert.equal(tasks.data.tasks[0].lastRun, null);
  const missing = await s.tool('task_status', { name: 'nope' });
  assert.ok(missing.isError);
  assert.match(missing.text, /no task "nope"/);
  await s.close();
});

test('the project comes from the working folder without --project', async () => {
  const s = server([], { cwd: one });
  const projects = await s.tool('list_projects');
  assert.equal(projects.data[0].path, one);
  await s.close();
});

test('run_task returns a run_id at once; wait_run returns the result with the verifier verdict; get_result / task_status', async () => {
  const s = server(['--project', one]);
  const started = await s.tool('run_task', { name: 'Hello' });
  assert.equal(started.isError, false, started.text);
  assert.match(started.data.run_id, /hello/);
  assert.equal(started.data.status, 'running');
  const res = await hold(() => s.tool('wait_run', { run_id: started.data.run_id, timeoutSec: 30 }));
  assert.equal(res.data.status, 'success', res.text);
  assert.match(res.data.result, /^echo: say hi depth=1/);
  assert.equal(res.data.costUsd, 0.01);
  assert.equal(res.data.verify.verdict, 'done');
  assert.ok(fs.existsSync(res.data.log));
  const byName = await s.tool('get_result', { name: 'hello' });
  assert.equal(byName.data.run_id, started.data.run_id);
  const st = await s.tool('task_status', { name: 'hello' });
  assert.equal(st.data.lastRun.run_id, started.data.run_id);
  assert.deepEqual(st.data.running, []);
  const never = await s.tool('get_result', { name: 'off' });
  assert.equal(never.data.status, 'never_run');
  const bad = await s.tool('get_result', { run_id: '../../etc/passwd' });
  assert.ok(bad.isError);
  // the run is in the normal history, marked as started over MCP
  const run = listRuns(one).find((r) => r.id === started.data.run_id);
  assert.equal(run.trigger, 'manual');
  assert.equal(run.via, 'mcp');
  assert.equal(run.mcpDepth, 1);
  await s.close();
});

test('wait_run gives {status:"running"} after its timeout', async () => {
  const slow = path.join(tmp, 'slow-claude.mjs');
  fs.writeFileSync(slow, `#!/usr/bin/env node\nprocess.stdin.resume();\nsetTimeout(() => process.exit(0), 4000);\n`);
  fs.chmodSync(slow, 0o755);
  const dir = project('slowp', [{ id: 'slow', name: 'Slow', schedule: 'daily 9:00', prompt: 'x', verify: false }]);
  const s = server(['--project', dir], { env: { CCS_CLAUDE_BIN: slow } });
  const started = await s.tool('run_task', { name: 'slow' });
  const t0 = Date.now();
  const res = await hold(() => s.tool('wait_run', { run_id: started.data.run_id, timeoutSec: 1 }));
  assert.equal(res.data.status, 'running');
  assert.ok(Date.now() - t0 < 3000);
  await s.close();
});

test('depth guard: run_task is refused above the limit; the limit can be raised', async () => {
  const s = server(['--project', one], { env: { ZENOBLUE_MCP_DEPTH: '2' } });
  const before = listRuns(one).length;
  const r = await s.tool('run_task', { name: 'hello' });
  assert.ok(r.isError);
  assert.match(r.text, /Refused.*limit is 2/);
  assert.equal(listRuns(one).length, before);
  // reading still works
  assert.equal((await s.tool('list_tasks')).isError, false);
  await s.close();
  const s2 = server(['--project', one, '--max-depth', '3'], { env: { ZENOBLUE_MCP_DEPTH: '2' } });
  const ok = await s2.tool('run_task', { name: 'off' }); // run now works for a disabled task too, like in the app
  assert.equal(ok.isError, false, ok.text);
  const res = await hold(() => s2.tool('wait_run', { run_id: ok.data.run_id, timeoutSec: 30 }));
  assert.match(res.data.result, /depth=3/);
  await s2.close();
});

test('depth reaches the run and the server it starts: 0 → 1 → 2 run, the next one is refused', async () => {
  const s = server(['--project', one]);
  const started = await s.tool('run_task', { name: 'chain' });
  assert.equal(started.isError, false, started.text);
  const file2 = path.join(chainOut, 'depth-2.txt');
  await hold(async () => {
    // nested fake runs, each with its own MCP server: under load 30 s was not enough
    for (const end = Date.now() + 60000; !fs.existsSync(file2) && Date.now() < end; ) await new Promise((ok) => setTimeout(ok, 100));
  });
  assert.ok(fs.existsSync(file2), 'the depth-2 run did not report');
  assert.match(fs.readFileSync(path.join(chainOut, 'depth-1.txt'), 'utf8'), /"run_id"/);
  assert.match(fs.readFileSync(file2, 'utf8'), /Refused.*\[error\]/);
  await s.close();
});

test('--all: every registered project, "project" argument, ambiguous task names', async () => {
  const beta = project('beta', [{ id: 'hello', name: 'Hello B', schedule: 'daily 9:00', prompt: 'beta hi', verify: false }]);
  const gamma = project('gamma', [{ id: 'only-g', name: 'G', schedule: 'daily 9:00', prompt: 'gamma', verify: false }]);
  registerProject(one, { approve: true });
  registerProject(beta, { approve: true });
  registerProject(gamma, { approve: true });
  const s = server(['--all']);
  const list = await s.request('tools/list');
  assert.ok(list.result.tools.find((t) => t.name === 'run_task').inputSchema.properties.project);
  const projects = await s.tool('list_projects');
  assert.deepEqual(projects.data.map((p) => p.name).sort(), ['alpha', 'beta', 'gamma']);
  const amb = await s.tool('run_task', { name: 'hello' });
  assert.ok(amb.isError);
  assert.match(amb.text, /several projects/);
  const unique = await s.tool('task_status', { name: 'only-g' });
  assert.equal(unique.data.project, gamma);
  const started = await s.tool('run_task', { name: 'hello', project: 'beta' });
  assert.equal(started.data.project, beta);
  const res = await hold(() => s.tool('wait_run', { run_id: started.data.run_id, timeoutSec: 30 }));
  assert.match(res.data.result, /beta hi/);
  const tasks = await s.tool('list_tasks', { project: beta });
  assert.equal(tasks.data.tasks[0].lastRun.status, 'success');
  await s.close();
  // without --all the same server sees only its own project, and the run of beta is not found
  const s1 = server(['--project', one]);
  const nf = await s1.tool('get_result', { run_id: started.data.run_id });
  assert.ok(nf.isError);
  await s1.close();
});

test('mcp install: adds to .mcp.json, keeps other entries, idempotent; invalid JSON is left alone', () => {
  const dir = project('inst', []);
  const file = path.join(dir, '.mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x', args: ['y'] } }, extra: 1 }));
  const run = (args, cwd = dir) => spawnSync(process.execPath, [BIN, 'mcp', 'install', ...args], { cwd, encoding: 'utf8', env: process.env });
  const r1 = run([]);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /added/);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(data.mcpServers.other, { command: 'x', args: ['y'] });
  assert.equal(data.extra, 1);
  assert.deepEqual(data.mcpServers['domek-control'], { type: 'stdio', command: 'domek', args: ['mcp'] });
  const text = fs.readFileSync(file, 'utf8');
  const r2 = run([]);
  assert.match(r2.stdout, /already there/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  const r3 = run(['--all']);
  assert.match(r3.stdout, /updated/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['domek-control'].args, ['mcp', '--all']);
  fs.writeFileSync(file, '{ broken');
  const r4 = run([]);
  assert.equal(r4.status, 1);
  assert.match(r4.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
});

test('mcp install --global: add-json first (absolute paths); remove + add only when the name is taken', () => {
  const log = path.join(tmp, 'claude-mcp.log');
  const env = { ...process.env, HOME: path.join(tmp, 'fakehome') };
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  fs.rmSync(log, { force: true });
  const r = spawnSync(process.execPath, [BIN, 'mcp', 'install', '--global'], { cwd: tmp, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls().length, 1);
  assert.deepEqual(calls()[0].slice(0, 5), ['mcp', 'add-json', '--scope', 'user', 'domek-control']);
  assert.deepEqual(JSON.parse(calls()[0][5]), { type: 'stdio', command: process.execPath, args: [BIN, 'mcp'] });
  // the name is taken: add fails → remove → add again (never remove before an add was tried)
  fs.rmSync(log, { force: true });
  fs.writeFileSync(path.join(tmp, 'add-fail'), '');
  const r2 = spawnSync(process.execPath, [BIN, 'mcp', 'install', '--global'], { cwd: tmp, encoding: 'utf8', env });
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(calls().map((c) => c[1]), ['add-json', 'remove', 'add-json']);
  // an entry under the old name (zenobot-control): the new name is added first, then the old one removed
  fs.rmSync(log, { force: true });
  fs.rmSync(path.join(tmp, 'add-fail'), { force: true });
  fs.mkdirSync(env.HOME, { recursive: true });
  fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ mcpServers: { 'zenobot-control': { type: 'stdio', command: 'x', args: ['mcp'] } } }));
  const r3 = spawnSync(process.execPath, [BIN, 'mcp', 'install', '--global'], { cwd: tmp, encoding: 'utf8', env });
  assert.equal(r3.status, 0, r3.stderr);
  assert.deepEqual(calls().map((c) => c.slice(1, 5)), [['add-json', '--scope', 'user', 'domek-control'], ['remove', '--scope', 'user', 'zenobot-control']]);
  fs.rmSync(path.join(env.HOME, '.claude.json'));
});

test('mcp install in a project: an entry under the old name zenobot-control is replaced by domek-control', () => {
  const proj = fs.mkdtempSync(path.join(tmp, 'legacy-mcp-'));
  saveConfig(proj, { schedules: [] }, { inProject: true });
  const file = path.join(proj, '.mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'zenobot-control': { type: 'stdio', command: 'domek', args: ['mcp'] }, other: { command: 'x' } } }));
  const r = spawnSync(process.execPath, [BIN, 'mcp', 'install'], { cwd: proj, encoding: 'utf8', env: process.env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /updated/);
  const servers = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(servers).sort(), ['domek-control', 'other']);
});

// ---------- 040 e2: the hourly limit, origin ----------

const { runView } = await import('../src/mcp/control-mcp.js');

async function agent(dir, client, args = []) {
  const s = server(['--project', dir, ...args]);
  await s.request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: client } });
  return s;
}

test('mcpRunsPerHour: run_task refused above the limit; runs keep their origin', async () => {
  const home = path.join(tmp, 'home-limit');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ mcpRunsPerHour: 1 }));
  const dir = project('lim', [{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'limit a', verify: false }]);
  const s = server(['--project', dir], { env: { CCS_HOME: home } });
  await s.request('initialize', { clientInfo: { name: 'tester' } });
  const r1 = await s.tool('run_task', { name: 'a' });
  assert.equal(r1.isError, false, r1.text);
  const done = await hold(() => s.tool('wait_run', { run_id: r1.data.run_id, timeoutSec: 30 }));
  assert.equal(done.data.origin.by, 'mcp');
  const r2 = await s.tool('run_task', { name: 'a' });
  assert.ok(r2.isError);
  assert.match(r2.text, /limit is 1 per hour/);
  const run = listRuns(dir).find((r) => r.id === r1.data.run_id);
  assert.deepEqual(run.origin, { by: 'mcp', client: 'tester' });
  assert.equal(run.via, 'mcp');
  await s.close();
});

test('wait_run: timeoutSec 0 checks once; a finished run without a verdict yet is marked', async () => {
  const slow = path.join(tmp, 'slow-claude.mjs');
  const dir = project('slow0', [{ id: 'slow', name: 'Slow', schedule: 'daily 9:00', prompt: 'x', verify: false }]);
  const s = server(['--project', dir], { env: { CCS_CLAUDE_BIN: slow } });
  const started = await s.tool('run_task', { name: 'slow' });
  const t0 = Date.now();
  const res = await hold(() => s.tool('wait_run', { run_id: started.data.run_id, timeoutSec: 0 }));
  assert.equal(res.data.status, 'running');
  assert.ok(Date.now() - t0 < 900, `took ${Date.now() - t0} ms`);
  await hold(() => s.tool('wait_run', { run_id: started.data.run_id, timeoutSec: 30 }));
  await s.close();
  const v = runView(dir, { id: 'x-1', scheduleId: 'slow', status: 'success', result: 'ok', verifyCfg: { enabled: true }, finishedAt: new Date().toISOString() });
  assert.equal(v.verify.state, 'pending');
  assert.match(v.note, /no verifier verdict yet/);
  assert.equal(runView(dir, { id: 'x-2', scheduleId: 'slow', status: 'success', verifyCfg: { enabled: false } }).verify, undefined);
});

test('depth without the env variable (Hermes filters the env of stdio servers): found through the process tree', async () => {
  const s = server(['--project', one]);
  const started = await s.tool('run_task', { name: 'chain-noenv' });
  assert.equal(started.isError, false, started.text);
  const file2 = path.join(chainOut, 'noenv-depth-2.txt');
  await hold(async () => {
    // nested fake runs, each with its own MCP server: under load 30 s was not enough
    for (const end = Date.now() + 60000; !fs.existsSync(file2) && Date.now() < end; ) await new Promise((ok) => setTimeout(ok, 100));
  });
  assert.ok(fs.existsSync(file2), 'the depth-2 run did not report');
  assert.match(fs.readFileSync(file2, 'utf8'), /Refused.*\[error\]/);
  // the nested run records who started it: the run of chain-noenv above it
  const nested = listRuns(one).filter((r) => r.scheduleId === 'chain-noenv' && r.mcpDepth === 2);
  assert.equal(nested.length, 1);
  assert.equal(nested[0].origin.task, 'chain-noenv');
  await s.close();
});
