// a terminal session whose host (domek serve) died while its agent kept running is "detached – no terminal"
// (marked, never stopped automatically); Take over stops that process – only when it is provably the entry's own
// (pid + start time) – and resumes the session (--resume <id>) in a new PTY in the same entry. An asleep entry nobody
// hosts any more is taken over by adopting it; Stop on a session with no process of its own ends the entry.
// Fake `claude` only (CCS_CLAUDE_BIN), temporary CCS_HOME / CLAUDE_CONFIG_DIR. Skipped without node-pty.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-takeover-')));
const claudeDir = path.join(tmp, 'claude-config');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const a = process.argv.slice(2);
if (a.includes('--json-schema')) {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'fake summary', steps: [], files: [], todo: [] } })));
} else {
  const sid = a.includes('--session-id') ? a[a.indexOf('--session-id') + 1] : a[a.indexOf('--resume') + 1];
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const line = (o) => JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), ...o });
  if (!a.includes('--resume')) fs.appendFileSync(path.join(d, sid + '.jsonl'), [line({ type: 'user', message: { role: 'user', content: 'build the orchestrator' } }), line({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } })].join('\\n') + '\\n');
  if (!process.stdin.isTTY) setInterval(() => {}, 1000); // the orphan: no terminal, it just keeps running
  else {
    process.stdin.setRawMode?.(true);
    process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
    process.stdin.on('data', (b) => String(b) === 'q' && process.exit(0));
  }
}
`,
);
fs.chmodSync(fake, 0o755);
// the launcher = the "serve" that hosted it: starts the agent in its own process group and exits (a dead hostPid)
const launcher = path.join(tmp, 'launcher.mjs');
fs.writeFileSync(
  launcher,
  `import { spawn } from 'node:child_process';
const c = spawn(process.argv[2], process.argv.slice(3), { detached: true, stdio: 'ignore', env: process.env });
c.unref();
console.log(JSON.stringify({ pid: c.pid, host: process.pid }));
`,
);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.HERMES_HOME ||= path.join(os.tmpdir(), 'zb-test-no-hermes-' + process.pid);
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
delete process.env.CCS_NO_PTY;
process.env.CCS_TERMINAL_IDLE_MS = '0';
// the agent starts through `$SHELL -l -i -c` (appdata.shellLaunch): /bin/sh, so the user's ~/.zshrc never runs here
// (132: with it, a resume under a loaded `npm test` took over 8 s)
process.env.SHELL = '/bin/sh';
// how long a process start may take (shell + node under a loaded `npm test`: seconds) – a limit, not a delay
const SLOW = 45000;

const { loadPty } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns, saveRun } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');
const { sessionPlan, startSession, stopOrphan } = await import('../src/sessions/session.js');

const keep = setInterval(() => {}, 1000);
const servers = [];
const spawned = [];
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
after(async () => {
  clearInterval(keep);
  for (const pid of spawned) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const TOKEN = 'takeover-token-1234567890abcdef';
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 15000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(40);
  }
}
async function setup() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN, localSocket: false });
  servers.push(srv);
  return { dir, srv };
}
async function page(srv) {
  const ws = await new Promise((ok, no) => {
    const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    w.on('open', () => ok(w));
    w.on('error', no);
  });
  const msgs = [];
  const out = new Map();
  ws.on('message', (m) => {
    const j = JSON.parse(String(m));
    msgs.push(j);
    if (j.t === 'pty:data') out.set(j.args[0], (out.get(j.args[0]) || '') + j.args[1]);
  });
  let req = 0;
  const call = async (t, args) => {
    const r = ++req;
    ws.send(JSON.stringify({ t, req: r, args }));
    return until(() => msgs.find((m) => m.t === 'reply' && m.req === r)?.result, SLOW, `reply to ${t}`);
  };
  return { ws, call, text: (id) => out.get(id) || '' };
}
async function api(srv, name, ...args) {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
  return (await r.json()).result;
}
const entry = (dir, id) => listRuns(dir).find((x) => x.id === id);
const argvOf = (text) => [...text.matchAll(/ARGV (\[.*?\])/g)].map((m) => JSON.parse(m[1]));

/** A Claude session entry with something said in it (its transcript) but no process. */
function said(dir) {
  const plan = sessionPlan(dir, 'claude');
  const sid = plan.run.sessionId;
  const d = path.join(claudeDir, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, sid + '.jsonl'), JSON.stringify({ sessionId: sid, type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hello' } }) + '\n');
  return startSession(dir, plan, null);
}

/** A Claude session entry whose agent runs on without its (dead) host – what a killed serve leaves behind. */
function orphan(dir) {
  const plan = sessionPlan(dir, 'claude');
  const sid = plan.run.sessionId;
  const { pid, host } = JSON.parse(execFileSync(process.execPath, [launcher, fake, '--session-id', sid], { cwd: dir, encoding: 'utf8', env: process.env }));
  spawned.push(pid);
  const t = path.join(claudeDir, 'projects', 'x', sid + '.jsonl');
  execFileSync('/bin/sh', ['-c', 'i=0; while [ $i -lt 120 ]; do [ -f "$0" ] && exit 0; sleep 0.25; i=$((i+1)); done; exit 1', t]); // its transcript is written (up to 30 s)
  const run = startSession(dir, plan, pid);
  run.hostPid = host; // the launcher has exited: the host is dead
  saveRun(dir, run);
  return { run, sid, pid };
}

test('detached: a live agent with a dead host is marked (not stopped); Take over stops it and resumes --resume <id> in a new PTY, the same entry', { skip }, async () => {
  const { dir, srv } = await setup();
  const { run, sid, pid } = orphan(dir);
  assert.ok(alive(pid));
  const view = await until(async () => {
    const v = await api(srv, 'run', dir, run.id);
    return v?.detached && v;
  }, SLOW, 'detached');
  assert.equal(view.status, 'running');
  assert.equal(view.detached, 'process');
  assert.equal(view.canTakeOver, true);
  assert.equal(view.live, undefined);
  const act = await api(srv, 'active');
  const row = act.active.find((a) => a.runId === run.id);
  assert.equal(row?.type, 'session');
  assert.equal(row?.state, 'detached');
  assert.ok(alive(pid), 'never stopped automatically');

  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'takeover', run.id, { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.runId, run.id);
  await until(() => !alive(pid), SLOW, 'the orphan stopped');
  await until(() => argvOf(p.text(r.id)).length, SLOW, 'resumed');
  const argv = argvOf(p.text(r.id))[0];
  const i = argv.indexOf('--resume');
  assert.ok(i >= 0 && argv[i + 1] === sid, `--resume ${sid} in ${JSON.stringify(argv)}`);
  const now = entry(dir, run.id);
  assert.equal(now.status, 'running');
  assert.equal(now.hostPid, process.pid);
  assert.ok(now.pid && now.pid !== pid);
  assert.equal(now.detached, undefined);
  assert.equal(listRuns(dir).filter((x) => x.kind === 'session').length, 1, 'no second entry');
  assert.equal((await api(srv, 'run', dir, run.id)).live, r.id);
  p.ws.close();
});

test('Take over never signals a process that cannot be proven to be the entry\'s own (pid reused / another claude)', { skip }, async () => {
  const other = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
  other.unref();
  spawned.push(other.pid);
  await wait(200);
  // the entry is older than that process (a pid reused, or a claude the user resumed by hand later)
  const older = await stopOrphan({ pid: other.pid, startedAt: new Date(Date.now() - 10 * 60_000).toISOString() }, { termMs: 300, killMs: 300 });
  assert.equal(older.ok, false);
  assert.match(older.error, /cannot be confirmed/);
  // an unknown identity (no start time to compare) is never signalled either
  const unknown = await stopOrphan({ pid: other.pid, startedAt: 'not a date' }, { termMs: 300, killMs: 300 });
  assert.equal(unknown.ok, false);
  assert.ok(alive(other.pid), 'the unrelated process lives');
  process.kill(other.pid, 'SIGKILL');
  await until(() => !alive(other.pid), 5000, 'gone');
  assert.deepEqual(await stopOrphan({ pid: other.pid, startedAt: new Date().toISOString() }), { ok: true }, 'a dead pid: nothing to stop');
  assert.deepEqual(await stopOrphan({}), { ok: true });
});

test('Stop on a session asleep in this serve = End session there: no new process, ended once, gone from Active', { skip }, async () => {
  const { dir, srv } = await setup();
  const run = said(dir);
  const pty = 't' + randomBytes(8).toString('hex');
  saveRun(dir, { ...run, asleep: { pty, at: new Date().toISOString(), host: { pid: 999999, host: 'gone' } } });
  // adopted by this serve (what a restart does): Take over of an asleep one adopts it – then it is put back to sleep
  srv.terminals.adoptSleeping();
  await until(async () => (await api(srv, 'active')).active.some((a) => a.pty === pty && a.state === 'sleeping'), SLOW,'adopted asleep');
  assert.equal((await api(srv, 'run', dir, run.id)).detached, null, 'hosted again – not detached');
  const s = await api(srv, 'stopRun', dir, run.id);
  assert.equal(s.ok, true, s.error);
  const done = await until(async () => {
    const v = await api(srv, 'run', dir, run.id);
    return v && v.status !== 'running' && v;
  }, SLOW, 'ended');
  assert.notEqual(done.status, 'interrupted', 'ended by its host, not closed behind it');
  assert.ok(!(await api(srv, 'active')).active.some((a) => a.pty === pty));
  assert.equal(entry(dir, run.id).pid, undefined, 'nothing was started');
});

test('asleep with its host gone: detached "asleep"; Take over adopts it and wakes it with --resume', { skip }, async () => {
  const { dir, srv } = await setup();
  const run = said(dir); // what a killed serve leaves of a sleeping session: no process, its host gone
  const sid = run.sessionId;
  const cur = run;
  const pty = 't' + randomBytes(8).toString('hex');
  const asleep = { ...cur, asleep: { pty, at: new Date().toISOString(), host: { pid: 999999, host: 'gone' } } };
  delete asleep.pid;
  saveRun(dir, asleep);
  const v = await api(srv, 'run', dir, run.id);
  assert.equal(v.status, 'running');
  assert.equal(v.detached, 'asleep');
  assert.equal(v.canTakeOver, true);
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'takeover', run.id, { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.id, pty, 'the same terminal id');
  await until(() => argvOf(p.text(r.id)).length, SLOW, 'woken');
  const argv = argvOf(p.text(r.id))[0];
  assert.equal(argv[argv.indexOf('--resume') + 1], sid);
  assert.equal(entry(dir, run.id).asleep, undefined);
  p.ws.close();
});

test('no process of its own: Stop ends the entry (interrupted, Continue) – also when its host lives but has no terminal of it', { skip }, async () => {
  const { dir, srv } = await setup();
  // host = this serve (alive), no pid, no PTY here → closed by the next listing, Continue at once
  const a = said(dir);
  const ended = await until(async () => {
    const v = await api(srv, 'run', dir, a.id);
    return v && v.status !== 'running' && v;
  }, SLOW, 'closed');
  assert.equal(ended.status, 'interrupted');
  assert.equal(ended.canContinue, true);
  // host = another live process (not a domek.sh we can look into), no pid → stays; Stop ends it, nothing signalled
  const other = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
  other.unref();
  spawned.push(other.pid);
  const b = said(dir);
  b.hostPid = other.pid;
  saveRun(dir, b);
  assert.equal((await api(srv, 'run', dir, b.id)).status, 'running');
  const s = await api(srv, 'stopRun', dir, b.id);
  assert.equal(s.ok, true, s.error);
  const done = await until(async () => {
    const v = await api(srv, 'run', dir, b.id);
    return v && v.status !== 'running' && v;
  }, SLOW, 'stopped');
  assert.equal(done.status, 'interrupted');
  assert.ok(alive(other.pid), 'nothing signalled');
  process.kill(other.pid, 'SIGKILL');
});
