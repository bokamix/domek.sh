// sessions that look always alive – after terminalIdleMinutes a terminal session kept in the history sleeps (its
// process stops, the entry and the tab stay, no summary), opening it / a message wakes it in the same terminal id
// (--resume, the saved screen + a "resumed" line, the message typed once the agent is up), a restart of serve brings
// sleeping sessions back asleep, End session ends for real, a session asleep for sessionExpireDays ends on its own.
// Fake `claude` only (CCS_CLAUDE_BIN); SHELL=/bin/sh. Skipped without node-pty.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-sleep-')));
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
  process.stdin.setRawMode?.(true);
  if (process.env.FAKE_HUP_CODE) process.on('SIGHUP', () => process.exit(Number(process.env.FAKE_HUP_CODE)));
  if (process.env.FAKE_NO_RESUME && a.includes('--resume')) process.exit(1);
  const sid = a.includes('--session-id') ? a[a.indexOf('--session-id') + 1] : a[a.indexOf('--resume') + 1];
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const line = (o) => JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), ...o });
  const say = (t) => fs.appendFileSync(path.join(d, sid + '.jsonl'), [line({ type: 'user', message: { role: 'user', content: t } }), line({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } })].join('\\n') + '\\n');
  if (!a.includes('--resume')) say('fix the readme');
  process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
  let got = '';
  process.stdin.on('data', (b) => {
    const s = String(b);
    if (s === 'q') process.exit(0);
    got += s;
    if (got.includes('\\r')) {
      process.stdout.write('GOT[' + got.replace(/\\r/g, '') + ']\\r\\n');
      say(got.replace(/\\r/g, ''));
      got = '';
    }
  });
}
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.HERMES_HOME ||= path.join(os.tmpdir(), 'zb-test-no-hermes-' + process.pid);
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.SHELL = '/bin/sh';
process.env.PS1 = '$ ';
delete process.env.CCS_NO_PTY;
delete process.env.CCS_SESSION_EXPIRE_MS;
process.env.CCS_TERMINAL_IDLE_MS = '700';

const { loadPty } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns, runFile } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');

const keep = setInterval(() => {}, 1000);
const servers = [];
after(async () => {
  clearInterval(keep);
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const TOKEN = 'sleep-token-1234567890abcdef';
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 30000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(40);
  }
}
async function server(hub) {
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN, localSocket: false });
  servers.push(srv);
  return srv;
}
async function setup() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  return { dir, hub, srv: await server(hub) };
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
  const call = async (t, args, extra = {}) => {
    const r = ++req;
    ws.send(JSON.stringify({ t, req: r, args, ...extra }));
    return until(() => msgs.find((m) => m.t === 'reply' && m.req === r)?.result, 8000, `reply to ${t}`);
  };
  const send = (m) => ws.send(JSON.stringify(m));
  return { ws, msgs, out, call, send, text: (id) => out.get(id) || '', exited: (id) => msgs.find((m) => m.t === 'pty:exit' && m.args[0] === id) };
}
async function api(srv, name, ...args) {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
  return (await r.json()).result;
}
const entry = (dir, id) => listRuns(dir).find((x) => x.id === id);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const argvOf = (text) => [...text.matchAll(/ARGV (\[.*?\])/g)].map((m) => JSON.parse(m[1]));

test('Claude: idle → asleep (process gone, entry + Active stay, no summary); attach wakes it in the same id with --resume and the saved screen; a reply to a sleeping session is typed once it is up; End = a real end with a summary', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
  const pid1 = entry(dir, r.runId).pid;
  assert.ok(pid1);
  const sid = entry(dir, r.runId).sessionId;

  // idle → asleep: the process is gone, the entry is still "running" (asleep), no pty:exit, no summary
  const asleep = await until(() => entry(dir, r.runId)?.asleep && entry(dir, r.runId), 10000, 'asleep');
  assert.equal(asleep.status, 'running');
  assert.equal(asleep.asleep.pty, r.id);
  assert.equal(asleep.recap, undefined);
  await until(() => !alive(pid1), 8000, 'process stopped');
  assert.equal(p.exited(r.id), undefined, 'no pty:exit for a sleeping session');
  assert.match(fs.readFileSync(runFile(dir, r.runId, 'term'), 'utf8'), /ARGV/);
  const act = await api(srv, 'active');
  const row = act.active.find((a) => a.type === 'term' && a.pty === r.id);
  assert.equal(row?.state, 'sleeping');
  assert.ok(!act.recent.some((a) => a.runId === r.runId), 'not in Recent');
  // the history row still points at the terminal (Open terminal = attach)
  assert.equal((await api(srv, 'run', dir, r.runId)).live, r.id);

  // a new page opens it: the same id, the saved screen, then the resumed claude below a separator
  const p2 = await page(srv);
  const a = await p2.call('pty:attach', [r.id, { cols: 80, rows: 24 }]);
  assert.equal(a.ok, true, a.error);
  assert.equal(a.sleeping, true);
  assert.match(a.buffer, /ARGV/);
  await until(() => argvOf(p2.text(r.id)).length >= 1, 8000, 'resumed');
  assert.match(p2.text(r.id), /resumed · \d\d:\d\d/);
  const argv = argvOf(p2.text(r.id))[0];
  const si = argv.indexOf('--settings');
  assert.ok(si > 0, 'the same permission hook');
  assert.deepEqual([...argv.slice(0, si), ...argv.slice(si + 2)], ['--resume', sid]);
  const woke = entry(dir, r.runId);
  assert.equal(woke.asleep, undefined);
  assert.ok(woke.pid && woke.pid !== pid1);
  assert.equal(woke.resumes, undefined, 'not a Continue');
  assert.equal(listRuns(dir).filter((x) => x.kind === 'session').length, 1);

  // asleep again; a reply (Inbox / MCP send_message) wakes it and is typed once the agent is up
  await until(() => entry(dir, r.runId)?.asleep, 10000, 'asleep again');
  await until(() => !alive(woke.pid), 8000, 'stopped again');
  const rep = await p2.call('pty:reply', [r.id, 'and now the tests']);
  assert.equal(rep.ok, true, rep.error);
  await until(() => p2.text(r.id).includes('GOT[and now the tests]'), 15000, 'the reply reached the woken claude');
  // a page message (Messages: text, then Enter) to the session while it is awake goes straight through
  p2.send({ t: 'pty:write', id: r.id, d: 'hello' });
  p2.send({ t: 'pty:write', id: r.id, d: '\r' });
  await until(() => p2.text(r.id).includes('GOT[hello]'), 8000, 'typed');

  // End session: a real end – pty:exit, the entry summarized, Continue possible
  p2.send({ t: 'pty:kill', id: r.id });
  await until(() => p2.exited(r.id), 10000, 'exit');
  const done = await until(() => entry(dir, r.runId)?.recap?.state === 'done' && entry(dir, r.runId), 15000, 'summary');
  assert.equal(done.status, 'success');
  assert.equal(done.asleep, undefined);
  assert.equal(done.recap.summary, 'fake summary');
  assert.equal(done.endedBy, undefined);
  assert.ok(!(await api(srv, 'active')).active.some((x) => x.pty === r.id));
  p.ws.close();
  p2.ws.close();
});

test('a message from Messages (pty:write) to a sleeping session it is attached to wakes it; End on a sleeping session ends it without starting it', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => entry(dir, r.runId)?.asleep, 10000, 'asleep');
  // a page that reconnects (attach with from) does not wake it – only the tab on screen does (watch)
  const p0 = await page(srv);
  assert.equal((await p0.call('pty:attach', [r.id, null, 0])).ok, true);
  await wait(700);
  assert.equal((await api(srv, 'active')).active.find((a) => a.pty === r.id)?.state, 'sleeping');
  assert.equal(argvOf(p.text(r.id)).length, 1);
  p0.send({ t: 'pty:watch', id: r.id });
  await until(() => argvOf(p.text(r.id)).length === 2, 8000, 'woken by watch');
  await until(() => entry(dir, r.runId)?.asleep, 15000, 'asleep after the watch');
  p0.ws.close();
  await wait(300);
  p.send({ t: 'pty:write', id: r.id, d: 'from the phone' });
  p.send({ t: 'pty:write', id: r.id, d: '\r' });
  await until(() => p.text(r.id).includes('GOT[from the phone]'), 15000, 'the message reached the woken claude');
  assert.equal(argvOf(p.text(r.id)).length, 3);
  // asleep again; End from Active (attach, then kill at once): ended without a third start
  await until(() => entry(dir, r.runId)?.asleep, 10000, 'asleep again');
  // the kill goes right behind the attach (the server takes them in order) – not after a round trip that a busy
  // machine can stretch past the wake delay (WAKE_DELAY_MS), which would start it a third time
  const p2 = await page(srv);
  const att = p2.call('pty:attach', [r.id, { cols: 80, rows: 24 }]);
  p2.send({ t: 'pty:kill', id: r.id });
  assert.equal((await att).ok, true);
  await until(() => p2.exited(r.id), 8000, 'exit');
  await wait(500);
  assert.equal(argvOf(p.text(r.id)).length, 3, 'not started again just to be ended');
  await until(() => entry(dir, r.runId)?.status === 'success', 15000, 'closed');
  p.ws.close();
  p2.ws.close();
});

// 259: the real claude leaves with 129 after End session's SIGHUP, and zsh still reading its rc files (claude not started
// yet) with 1 – neither is an error of the session. A claude that ends by itself while waking still is.
test('End session is a success whatever the exit code (claude 129, a shell still starting it 1); a failed --resume stays an error', { skip }, async (t) => {
  const env = { SHELL: process.env.SHELL, ZDOTDIR: process.env.ZDOTDIR };
  t.after(() => {
    for (const k of ['FAKE_HUP_CODE', 'FAKE_NO_RESUME', 'SHELL', 'ZDOTDIR']) env[k] == null ? delete process.env[k] : (process.env[k] = env[k]);
  });
  process.env.FAKE_HUP_CODE = '129';
  const { dir, srv } = await setup();
  const p = await page(srv);
  const open = async () => {
    const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 80, rows: 24 }]);
    assert.equal(r.ok, true, r.error);
    await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
    return r;
  };
  const closed = (r) => until(() => entry(dir, r.runId)?.status !== 'running' && entry(dir, r.runId), 15000, 'closed');
  const wakes = async (r) => {
    await until(() => entry(dir, r.runId)?.asleep, 10000, 'asleep');
    assert.equal((await p.call('pty:attach', [r.id, { cols: 80, rows: 24 }])).ok, true);
  };

  const a = await open();
  p.send({ t: 'pty:kill', id: a.id });
  const ea = await closed(a);
  assert.deepEqual([ea.status, ea.exitCode, ea.error], ['success', 129, undefined]);

  const b = await open();
  process.env.FAKE_NO_RESUME = '1';
  await wakes(b);
  const eb = await closed(b);
  assert.deepEqual([eb.status, eb.exitCode, eb.error], ['error', 1, 'claude exited with code 1']);
  delete process.env.FAKE_NO_RESUME;

  if (!fs.existsSync('/bin/zsh')) return t.diagnostic('no /bin/zsh – the slow shell start is not checked');
  const c = await open();
  const z = path.join(tmp, 'zdot');
  fs.mkdirSync(z);
  fs.writeFileSync(path.join(z, '.zshrc'), 'print RC-START\nsleep 5\n');
  Object.assign(process.env, { SHELL: '/bin/zsh', ZDOTDIR: z });
  await wakes(c);
  await until(() => p.text(c.id).includes('RC-START'), 8000, 'zsh reads its rc');
  p.send({ t: 'pty:kill', id: c.id });
  const ec = await closed(c);
  assert.equal(argvOf(p.text(c.id)).length, 1, 'claude was not started again');
  assert.deepEqual([ec.status, ec.exitCode, ec.error], ['success', 1, undefined]);
  p.ws.close();
});

test('restart of serve: a live shell comes back asleep with the same id and its screen; opening wakes it (a new shell in the same folder)', { skip }, async () => {
  process.env.CCS_TERMINAL_IDLE_MS = '0'; // the shell stays awake until the server stops
  const { dir, hub, srv } = await setup();
  const p = await page(srv);
  const sh = await p.call('pty:open', [dir, 'session', 'shell', { cols: 80, rows: 24 }]);
  assert.equal(sh.ok, true, sh.error);
  p.send({ t: 'pty:write', id: sh.id, d: 'echo be""fore\r' });
  await until(() => p.text(sh.id).includes('before'), 8000, 'shell output');
  p.ws.close();
  await srv.close();
  process.env.CCS_TERMINAL_IDLE_MS = '700';
  // the stopped server saved it asleep – not "interrupted"
  const e = entry(dir, sh.runId);
  assert.equal(e.status, 'running');
  assert.equal(e.asleep?.pty, sh.id);
  assert.match(fs.readFileSync(runFile(dir, sh.runId, 'term'), 'utf8'), /before/);

  const hub2 = new Hub({ mode: 'serve' }).start();
  const srv2 = await server(hub2);
  hub.stop?.();
  const act = await api(srv2, 'active');
  assert.equal(act.active.find((a) => a.pty === sh.id)?.state, 'sleeping');
  const p2 = await page(srv2);
  const a = await p2.call('pty:attach', [sh.id, { cols: 80, rows: 24 }]);
  assert.equal(a.ok, true, a.error);
  assert.match(a.buffer, /before/);
  await until(() => /resumed · /.test(p2.text(sh.id)), 8000, 'resumed line');
  p2.send({ t: 'pty:write', id: sh.id, d: 'echo af""ter; pwd\r' });
  await until(() => p2.text(sh.id).includes('after') && p2.text(sh.id).includes(dir), 10000, 'a new shell in the same folder');
  assert.equal(entry(dir, sh.runId).asleep, undefined);
  p2.send({ t: 'pty:kill', id: sh.id });
  await until(() => p2.exited(sh.id), 8000, 'exit');
  const closed = await until(() => entry(dir, sh.runId)?.status === 'success' && entry(dir, sh.runId), 8000, 'closed');
  assert.match(fs.readFileSync(runFile(dir, sh.runId, 'term'), 'utf8'), /after/);
  assert.equal(closed.asleep, undefined);
  p2.ws.close();
});

test('asleep for sessionExpireDays: it ends on its own (summary, endedBy idle) and leaves Active', { skip }, async () => {
  process.env.CCS_SESSION_EXPIRE_MS = '1500';
  try {
    const { dir, srv } = await setup();
    const p = await page(srv);
    const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 80, rows: 24 }]);
    assert.equal(r.ok, true, r.error);
    await until(() => entry(dir, r.runId)?.asleep, 10000, 'asleep');
    await until(() => p.exited(r.id), 10000, 'expired');
    const done = await until(() => entry(dir, r.runId)?.recap?.state === 'done' && entry(dir, r.runId), 15000, 'summary');
    assert.equal(done.endedBy, 'idle');
    assert.equal(done.status, 'success');
    assert.ok(!(await api(srv, 'active')).active.some((x) => x.pty === r.id));
    p.ws.close();
  } finally {
    delete process.env.CCS_SESSION_EXPIRE_MS;
  }
});
