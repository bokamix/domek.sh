// 166: End session in the desktop app ends a session of `domek serve` for good – also when the app's connection to the
// serve was lost meanwhile (a restart of serve: its sessions sleep and the next serve adopts them under the same ids).
// Before, the app's kill went nowhere (its page was no longer attached), the page said "ended" and the session was
// back in Active on the next refresh. The app's side is src/remote-terms.js (what desktop/main.js uses).
// Fake `claude` only (CCS_CLAUDE_BIN), temporary CCS_HOME / CLAUDE_CONFIG_DIR. Skipped without node-pty.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-end-')));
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
  if (!a.includes('--resume')) fs.appendFileSync(path.join(d, sid + '.jsonl'), [line({ type: 'user', message: { role: 'user', content: 'hello there' } }), line({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } })].join('\\n') + '\\n');
  process.stdin.setRawMode?.(true);
  process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
  process.stdin.on('data', (b) => String(b) === 'q' && process.exit(0));
}
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.HERMES_HOME = path.join(tmp, 'no-hermes');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.SHELL = '/bin/sh';
process.env.CCS_TERMINAL_IDLE_MS = '0';
delete process.env.CCS_NO_PTY;
const SLOW = 45000;

const { loadPty } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');
const { createRemoteTerms } = await import('../src/sessions/remote-terms.js');
const data = await import('../src/appdata.js');

const keep = setInterval(() => {}, 1000);
const servers = [];
const hubs = [];
const remote = createRemoteTerms({ listMaxAgeMs: 0 });
after(async () => {
  clearInterval(keep);
  remote.close();
  for (const s of servers) await s.close().catch(() => {});
  for (const h of hubs) h.stop?.();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const TOKEN = 'end-session-token-1234567890abcd';
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = SLOW, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}
async function serve(opts = {}) {
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN, ...opts });
  servers.push(srv);
  return { hub, srv };
}
async function stop({ hub, srv }) {
  await srv.close();
  hub.stop?.();
}
/** a page of the desktop app (its webContents): what main.js sends it */
function page(key) {
  const out = [];
  return { key, out, send: (ch, ...a) => out.push([ch, ...a]), text: () => out.filter((x) => x[0] === 'pty:data').map((x) => x[2]).join(''), exits: () => out.filter((x) => x[0] === 'pty:exit') };
}
const argvCount = (s) => (s.match(/ARGV /g) || []).length;

test('End session after the serve restarted (the app lost its connection): ended for good – not woken, not back in Active, not revived by a second serve / a daemon', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const entry = (id) => listRuns(dir).find((x) => x.id === id);
  const appHub = new Hub({ mode: 'app' }).start(); // the desktop app: its Active is built from the serve's list
  hubs.push(appHub);
  const appActive = async () => data.activeView(appHub, await remote.list()).active;

  let s = await serve();
  const p = page(1);
  const r = await remote.open(p.key, p.send, dir, 'session', 'claude', { cols: 80, rows: 24 });
  assert.equal(r.ok, true, r.error);
  await until(() => argvCount(p.text()) === 1, SLOW, 'claude started');

  // the serve restarts: its session sleeps, the next serve adopts it under the same terminal id
  await stop(s);
  s = await serve();
  await until(() => p.exits().some((x) => x[1] === r.id && x[2]?.lost), SLOW, 'the page hears the connection is lost');
  assert.equal(remote.owns(p.key, r.id), false, 'the page is not attached any more');
  assert.ok(entry(r.runId).asleep, 'saved asleep');
  const row = await until(async () => (await appActive()).find((a) => a.pty === r.id), SLOW, 'adopted by the new serve');
  assert.equal(row.state, 'sleeping', 'the app sees it asleep (the serve list carries sleeping)');

  // what the page did before (kill without being attached) changed nothing – the session stayed
  assert.equal(remote.kill(p.key, r.id), false);
  await wait(300);
  assert.equal(entry(r.runId).status, 'running');

  const e = await remote.end(p.key, p.send, r.id);
  assert.equal(e.ok, true, e.error);
  const done = await until(() => entry(r.runId)?.status !== 'running' && entry(r.runId), SLOW, 'ended');
  assert.equal(done.asleep, undefined);
  assert.equal(done.pid, undefined);
  assert.equal(argvCount(p.text()), 1, 'not woken for the End (no --resume)');
  await wait(1500);
  assert.ok(!(await appActive()).some((a) => a.runId === r.runId || a.pty === r.id), 'not back in Active');

  // a second serve on the same home (an old LaunchAgent, a restart) and a daemon's tick leave it ended
  const daemon = new Hub({ mode: 'daemon' }).start();
  hubs.push(daemon);
  const s2 = await serve({ localSocket: false });
  await wait(1500);
  s2.srv.terminals?.adoptSleeping?.();
  await wait(500);
  const still = entry(r.runId);
  assert.notEqual(still.status, 'running');
  assert.equal(still.pid, undefined);
  assert.ok(!(await appActive()).some((a) => a.runId === r.runId));
  assert.ok(!data.activeView(daemon, []).active.some((a) => a.runId === r.runId));
  await stop(s2);
  daemon.stop?.();
  await stop(s);
});

test('End on a row of Active (no window of it): a sleeping session ends without being woken', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const entry = (id) => listRuns(dir).find((x) => x.id === id);
  const s = await serve();
  process.env.CCS_TERMINAL_IDLE_MS = '1000';
  const p = page(11);
  const r = await remote.open(p.key, p.send, dir, 'session', 'claude', { cols: 80, rows: 24 });
  assert.equal(r.ok, true, r.error);
  await until(() => argvCount(p.text()) === 1, SLOW, 'claude started');
  remote.detach(p.key, r.id); // the window closed: the session goes on, then sleeps
  await until(() => entry(r.runId)?.asleep, SLOW, 'asleep');
  process.env.CCS_TERMINAL_IDLE_MS = '0';
  const q = page(12);
  const e = await remote.end(q.key, q.send, r.id);
  assert.equal(e.ok, true, e.error);
  await until(() => entry(r.runId)?.status !== 'running', SLOW, 'ended');
  await wait(800);
  assert.equal(argvCount(q.text()), 0, 'not woken');
  assert.equal(entry(r.runId).pid, undefined);
  const gone = await remote.end(q.key, q.send, r.id);
  assert.equal(gone.ok, false, 'an ended terminal: nothing to end');
  await stop(s);
});
