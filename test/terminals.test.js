// Terminals that outlive the page (019): a PTY of `domek serve` keeps running when its WebSocket closes, a page attaches
// again (kept output + live stream), idle PTYs are closed, "Continue" on a closed session runs it again in place
// (--resume / a new shell with the saved output), "Terminal · shell" is a plain login shell without a summary.
// Fake `claude` only (CCS_CLAUDE_BIN); SHELL=/bin/sh so no personal rc files run. Skipped without node-pty.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-terminals-')));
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
  // interactive claude: argv on screen, a transcript under CLAUDE_CONFIG_DIR, then waits for "q" (or a signal)
  const sid = a.includes('--session-id') ? a[a.indexOf('--session-id') + 1] : a[a.indexOf('--resume') + 1];
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const line = (o) => JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), ...o });
  const text = a.includes('--resume') ? 'and now the tests' : 'fix the readme';
  fs.appendFileSync(path.join(d, sid + '.jsonl'), [line({ type: 'user', message: { role: 'user', content: text } }), line({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } })].join('\\n') + '\\n');
  process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
  process.stdin.on('data', (b) => String(b).includes('q') && process.exit(0));
}
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.HERMES_HOME ||= path.join(os.tmpdir(), 'ccs-test-no-hermes-' + process.pid);
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.SHELL = '/bin/sh';
process.env.PS1 = '$ ';
delete process.env.CCS_NO_PTY;
delete process.env.CCS_TERMINAL_IDLE_MS;

const { loadPty, idleMinutes, trimOutput, createTerminals } = await import('../src/sessions/terminal.js');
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

const TOKEN = 'terminals-token-1234567890abcdef';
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

async function setup() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  servers.push(srv);
  return { dir, srv };
}

/** A page: one WebSocket, replies by req, the pty:data text per id. */
async function page(srv, headers = { Authorization: `Bearer ${TOKEN}` }) {
  const ws = await new Promise((ok, no) => {
    const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers });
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

test('idleMinutes: 1–1440, 0 = never, anything else → the default (071: 0 = never); trimOutput keeps the tail from a line start', () => {
  assert.equal(idleMinutes(undefined), 0); // sessions do not stop on their own by default
  assert.equal(idleMinutes(30), 30);
  assert.equal(idleMinutes(0), 0);
  assert.equal(idleMinutes(1440), 1440);
  for (const bad of [-1, 0.5, 1441, 'x', true, {}, NaN]) assert.equal(idleMinutes(bad), 0, String(bad));
  const t = trimOutput('aaaa\nbbbb\ncccc', 7);
  assert.equal(t, 'cccc');
  assert.equal(trimOutput('short', 100), 'short');
});

test('idle counts from the first output: a silent start gets the start grace, then the plain limit applies', async () => {
  // a fake node-pty: no real process, output and exit driven by the test
  const procs = [];
  const fakePty = {
    spawn() {
      const h = { data: [], exit: [] };
      const p = {
        pid: 1,
        killed: null,
        onData: (f) => h.data.push(f),
        onExit: (f) => h.exit.push(f),
        write() {},
        resize() {},
        kill(sig) {
          if (p.killed) return;
          p.killed = { sig, at: Date.now() };
          for (const f of h.exit) f({ exitCode: 0, signal: 1 });
        },
        emit: (d) => h.data.forEach((f) => f(d)),
      };
      procs.push(p);
      return p;
    },
  };
  const t = createTerminals(fakePty, { idleMs: () => 150, startGraceMs: 900 });
  const exits = new Map();
  const open = () => t.openSession({ exec: { file: 'x', args: [] }, cwd: tmp }, { onExit: (e) => exits.set(procs.length, e) });
  // silent: not closed after a few idle limits (a slow start is not idleness) …
  const t0 = Date.now();
  open();
  const silent = procs[0];
  await wait(450);
  assert.equal(silent.killed, null, 'closed before the start grace');
  // … but closed after the start grace, marked as idle
  await until(() => silent.killed, 5000, 'silent closed');
  assert.ok(silent.killed.at - t0 >= 900, `closed after ${silent.killed.at - t0} ms`);
  assert.equal(exits.get(1).idle, true);
  // printed once: from then on the plain limit (150 ms), long before the start grace
  open();
  const talks = procs[1];
  const t1 = Date.now();
  talks.emit('hello\r\n');
  await until(() => talks.killed, 5000, 'idle after output');
  assert.ok(talks.killed.at - t1 >= 150, `closed ${talks.killed.at - t1} ms after the output`);
  assert.equal(exits.get(2).idle, true);
  t.killAll();
  // input it has not answered yet (a slow machine) is not idleness – the start grace (here 60 s, like the real
  // one) again; the plain limit once it printed something after the input
  const t2 = createTerminals(fakePty, { idleMs: () => 150, startGraceMs: 60_000 });
  const { id } = t2.openSession({ exec: { file: 'x', args: [] }, cwd: tmp }, {});
  const slow = procs.at(-1);
  slow.emit('ready\r\n');
  t2.write(id, 'do it\r');
  await wait(600);
  assert.equal(slow.killed, null, 'put to sleep / closed with the input unanswered');
  slow.emit('done\r\n');
  const t3 = Date.now();
  await until(() => slow.killed, 5000, 'idle after the answer'); // the start grace would take 60 s
  assert.ok(slow.killed.at - t3 >= 150, `closed ${slow.killed.at - t3} ms after the answer`);
  t2.killAll();
});

test('197: focus reports and a redraw after a resize of a calm session are not activity (lastAt); real input / output is', async () => {
  const procs = [];
  const fakePty = {
    spawn() {
      const h = { data: [] };
      const p = { pid: 1, writes: [], sizes: [], onData: (f) => h.data.push(f), onExit() {}, write: (d) => p.writes.push(d), resize: (c, r) => p.sizes.push([c, r]), kill() {}, emit: (d) => h.data.forEach((f) => f(d)) };
      procs.push(p);
      return p;
    },
  };
  // "working" = activity < 5 s (fixed) – the test moves the clock on instead of waiting
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  try {
    const t = createTerminals(fakePty, { idleMs: () => 0, redrawMs: 300 });
    const { id } = t.openSession({ exec: { file: 'x', args: [] }, cwd: tmp }, { cols: 100, rows: 30 });
    const p = procs.at(-1);
    const lastAt = () => t.list().find((x) => x.id === id).lastAt;
    p.emit('ready\r\n> ');
    shift += 6000; // calm
    const calm = lastAt();
    // focus reports: passed to the agent, not activity
    t.write(id, '\x1b[I');
    t.write(id, '\x1b[O\x1b[I', 'viewer');
    t.write(id, '\x1b[I\x1b[?1;2c'); // + xterm's answer to DA (seen live)
    t.write(id, '\x1b]11;rgb:1e1e/1e1e/1e1e\x07');
    assert.deepEqual(p.writes, ['\x1b[I', '\x1b[O\x1b[I', '\x1b[I\x1b[?1;2c', '\x1b]11;rgb:1e1e/1e1e/1e1e\x07']);
    assert.equal(lastAt(), calm, 'a focus report counted as activity');
    // …and what the agent prints for it right away is a redraw
    p.emit('\x1b[?25h');
    assert.equal(lastAt(), calm, 'output right after a focus report counted');
    // a resize (attach / tab shown) of a calm session: its redraw is not activity
    shift += 6000;
    t.resize(id, 120, 40, 'viewer');
    assert.deepEqual(p.sizes.at(-1), [120, 40]);
    p.emit('\x1b[2J\x1b[Hredraw\r\n> ');
    shift += 200;
    p.emit('more redraw');
    assert.equal(lastAt(), calm, 'a redraw after a resize counted as activity');
    const fresh = () => Date.now() - lastAt() < 50; // counted just now (a ms may pass between the calls)
    // the window is over: output after it counts
    shift += 400;
    p.emit('a turn started by itself\r\n');
    assert.ok(fresh(), 'output after the redraw window not counted');
    // a working session (output < 5 s ago) keeps counting its output after a resize (a turn that runs)
    shift += 1000;
    t.resize(id, 100, 30, 'viewer');
    p.emit('working 2\r\n');
    assert.ok(fresh(), 'a running turn stopped counting after a resize');
    // calm, resized, then typed in: the window closes, the answer counts
    shift += 6000;
    t.resize(id, 90, 30, 'viewer');
    shift += 50;
    t.write(id, 'go\r', 'viewer');
    assert.ok(fresh(), 'typed text not counted');
    shift += 100;
    p.emit('answer\r\n');
    assert.ok(fresh(), 'the answer to typed input inside the window not counted');
    // focus report mixed with real keys = input
    shift += 6000;
    t.write(id, '\x1b[Ix');
    assert.ok(fresh(), 'focus report + a key not counted');
    shift += 6000;
    t.write(id, '\x1b[1;2R'); // Shift+F3 – a key, though it looks like a cursor position report
    assert.ok(fresh(), 'Shift+F3 not counted');
    t.killAll();

    // a sleeping session: a focus report is dropped – it does not wake it and is not activity
    const t2 = createTerminals(fakePty, { idleMs: () => 0, redrawMs: 300 });
    const old = Date.now() - 60_000;
    let woke = 0;
    t2.adopt({ id: 'tcalm', buf: 'x', total: 1, info: { agent: 'claude', cwd: tmp }, meta: { cwd: tmp }, last: old, respawn: () => (woke++, { exec: { file: 'x', args: [] }, cwd: tmp }) });
    const n = procs.length;
    t2.write('tcalm', '\x1b[I');
    t2.write('tcalm', '\x1b[O');
    const row = t2.list().find((x) => x.id === 'tcalm');
    assert.equal(row.lastAt, old);
    assert.equal(row.sleeping, true, 'woken by a focus report');
    assert.equal(woke, 0);
    assert.equal(procs.length, n);
    t2.killAll();
  } finally {
    Date.now = realNow;
  }
});

test('rename a live terminal (030): Active and a re-attach show the name, "" brings the automatic title back', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'shell', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  const auto = r.title;
  const n = await api(srv, 'renameSession', dir, r.runId, 'My shell');
  assert.equal(n.ok, true, n.error);
  const act = await api(srv, 'active');
  assert.equal(act.active.find((a) => a.type === 'term' && a.pty === r.id).title, 'My shell');
  const p2 = await page(srv);
  assert.equal((await p2.call('pty:attach', [r.id, { cols: 80, rows: 24 }])).title, 'My shell');
  assert.equal((await api(srv, 'renameSession', dir, r.runId, '')).ok, true);
  assert.equal((await api(srv, 'active')).active.find((a) => a.type === 'term' && a.pty === r.id).title, auto);
  p.send({ t: 'pty:write', id: r.id, d: 'exit\r' });
  await until(() => p.exited(r.id), 8000, 'exit');
  p.ws.close();
  p2.ws.close();
});

test('shell: starts in the project folder, survives a closed page, attach replays the output and streams on; End saves the output; Continue restores it', { skip }, async () => {
  const { dir, srv } = await setup();
  const p1 = await page(srv);
  const r = await p1.call('pty:open', [dir, 'session', 'shell', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.messages, null); // no Messages view for a shell
  assert.equal(r.agent, 'shell');
  assert.ok(r.runId);
  const entry = listRuns(dir).find((x) => x.id === r.runId);
  assert.equal(entry.status, 'running');
  assert.equal(entry.agent, 'shell');
  assert.match(entry.name, /^Shell · \d\d:\d\d$/); // several shells read apart
  assert.equal(r.title, entry.name);
  p1.send({ t: 'pty:write', id: r.id, d: 'pwd; echo zq""x1\r' });
  await until(() => p1.text(r.id).includes('zqx1') && p1.text(r.id).includes(dir), 8000, 'pwd + marker');
  // ● live in the history (project and run view)
  const view = await api(srv, 'project', dir);
  assert.equal(view.runs.find((x) => x.id === r.runId).live, r.id);
  assert.equal((await api(srv, 'run', dir, r.runId)).live, r.id);
  assert.equal((await api(srv, 'run', dir, r.runId)).source, 'shell');

  // the page goes away – the PTY must keep running
  p1.ws.close();
  await wait(400);
  assert.equal(listRuns(dir).find((x) => x.id === r.runId).status, 'running');

  const p2 = await page(srv);
  // writing before attach is ignored (only attached pages drive a PTY)
  p2.send({ t: 'pty:write', id: r.id, d: 'echo NOPE\r' });
  const a = await p2.call('pty:attach', [r.id, { cols: 90, rows: 20 }]);
  assert.equal(a.ok, true, a.error);
  assert.match(a.buffer, /zqx1/);
  assert.equal(a.reset, true);
  assert.equal(a.runId, r.runId);
  // from = what the page already has → only the rest
  const p3 = await page(srv);
  const part = await p3.call('pty:attach', [r.id, null, a.total]);
  assert.equal(part.reset, false);
  assert.ok(!part.buffer.includes('zqx1'), 'only what came after `from`'); // (a prompt redraw after the resize may follow)
  p2.send({ t: 'pty:write', id: r.id, d: 'echo ag""ain\r' });
  await until(() => p2.text(r.id).includes('again'), 8000, 'again on p2');
  await until(() => p3.text(r.id).includes('again'), 8000, 'again on p3 (both attached pages get the stream)');
  assert.ok(!p2.text(r.id).includes('NOPE') && !a.buffer.includes('NOPE'));

  // End session (pty:kill) → the entry is closed, no summary, the output saved
  p2.send({ t: 'pty:kill', id: r.id });
  await until(() => p2.exited(r.id), 10000, 'exit');
  const closed = await until(() => {
    const x = listRuns(dir).find((y) => y.id === r.runId);
    return x?.status !== 'running' && x;
  }, 8000, 'entry closed');
  assert.equal(closed.status, 'success');
  assert.equal(closed.recap.skipped, true);
  assert.match(fs.readFileSync(runFile(dir, r.runId, 'term'), 'utf8'), /again/);
  assert.equal((fs.statSync(runFile(dir, r.runId, 'term')).mode & 0o777).toString(8), '600');
  assert.equal((await api(srv, 'run', dir, r.runId)).canContinue, true);
  // an ended PTY cannot be attached
  assert.equal((await p2.call('pty:attach', [r.id])).ok, false);

  // Continue: a new shell, the old output above it, the same entry
  const before = listRuns(dir).length;
  const c = await p2.call('pty:open', [dir, 'continue', r.runId, { cols: 80, rows: 24 }]);
  assert.equal(c.ok, true, c.error);
  assert.equal(c.runId, r.runId);
  assert.match(c.buffer, /again/);
  assert.match(c.buffer, /restored output of the previous shell/);
  assert.equal(listRuns(dir).length, before);
  const again = listRuns(dir).find((x) => x.id === r.runId);
  assert.equal(again.status, 'running');
  assert.equal(again.resumes, 1);
  p2.send({ t: 'pty:kill', id: c.id });
  await until(() => p2.exited(c.id), 10000, 'exit 2');
  p2.ws.close();
  p3.ws.close();
});

test('idle: a PTY without input and output sleeps (064), End closes it and its entry is summarized; Continue resumes the same Claude session without a new entry', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  process.env.CCS_TERMINAL_IDLE_MS = '700';
  let r;
  try {
    r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 80, rows: 24 }]);
  } finally {
    delete process.env.CCS_TERMINAL_IDLE_MS;
  }
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
  // idle = asleep (the entry stays running, test/sleep-sessions.test.js); End session ends it for real
  await until(() => listRuns(dir).find((y) => y.id === r.runId)?.asleep, 10000, 'asleep');
  p.send({ t: 'pty:kill', id: r.id });
  await until(() => p.exited(r.id), 10000, 'exit');
  const done = await until(() => {
    const x = listRuns(dir).find((y) => y.id === r.runId);
    return x?.recap?.state === 'done' && x;
  }, 15000, 'summary');
  assert.equal(done.status, 'success');
  assert.equal(done.asleep, undefined);
  assert.equal(done.recap.summary, 'fake summary');
  const sid = done.sessionId;
  assert.ok(sid);

  // Continue from the history: --resume <the same id>, the same entry, Messages shows the conversation so far
  const count = listRuns(dir).length;
  const c = await p.call('pty:open', [dir, 'continue', r.runId, { cols: 80, rows: 24 }]);
  assert.equal(c.ok, true, c.error);
  assert.equal(c.runId, r.runId);
  assert.equal(c.messages, 'claude');
  await until(() => p.text(c.id).includes('--resume'), 8000, 'resumed argv');
  const argv = JSON.parse(p.text(c.id).match(/ARGV (\[.*?\])/)[1]);
  // + --settings <the permission hook of this terminal> (test/term-approvals.test.js)
  const si = argv.indexOf('--settings');
  assert.ok(si > 0);
  assert.deepEqual([...argv.slice(0, si), ...argv.slice(si + 2)], ['--resume', sid]);
  assert.equal(listRuns(dir).length, count);
  const msgs = await until(async () => {
    const m = await p.call('pty:messages', [], { id: c.id, since: 0 });
    return m?.ok && m.entries?.length >= 2 && m;
  }, 8000, 'messages');
  assert.ok(JSON.stringify(msgs.entries).includes('fix the readme'));
  // a continued entry is not continued twice at once: Continue again = its open terminal (064)
  const again = await p.call('pty:open', [dir, 'continue', r.runId, {}]);
  assert.equal(again.id, c.id);
  assert.equal(again.reused, true);
  p.send({ t: 'pty:write', id: c.id, d: 'q\r' });
  await until(() => p.exited(c.id), 10000, 'exit');
  const closed = await until(() => {
    const x = listRuns(dir).find((y) => y.id === r.runId);
    return x?.status !== 'running' && x?.recap?.state === 'done' && x;
  }, 15000, 'closed again');
  assert.equal(closed.prompt, 'fix the readme');
  assert.equal(closed.numTurns, 2);
  assert.equal(closed.endedBy, undefined);
  assert.equal(listRuns(dir).length, count);
  p.ws.close();
});

test('185 Branch: pty:open "branch" forks a live session under a new id – a new entry with its parent, the parent goes on', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'parent started');
  const parent = await until(() => listRuns(dir).find((y) => y.id === r.runId && y.sessionId), 8000, 'parent entry');
  const b = await p.call('pty:open', [dir, 'branch', r.runId, { cols: 80, rows: 24 }]);
  assert.equal(b.ok, true, b.error);
  assert.notEqual(b.id, r.id);
  assert.notEqual(b.runId, r.runId);
  await until(() => p.text(b.id).includes('ARGV'), 8000, 'branch started');
  const argv = JSON.parse(p.text(b.id).match(/ARGV (\[.*?\])/)[1]);
  const entry = listRuns(dir).find((y) => y.id === b.runId);
  const i = argv.indexOf('--resume');
  assert.deepEqual(argv.slice(i, i + 5), ['--resume', parent.sessionId, '--fork-session', '--session-id', entry.sessionId]);
  assert.notEqual(entry.sessionId, parent.sessionId);
  assert.equal(entry.parentRunId, r.runId);
  assert.equal(entry.status, 'running');
  assert.match(entry.name, / · branch$/);
  // closing the parent leaves the branch running
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), 10000, 'parent exit');
  assert.ok(!p.exited(b.id));
  assert.equal(listRuns(dir).find((y) => y.id === b.runId).status, 'running');
  p.send({ t: 'pty:write', id: b.id, d: 'q\r' });
  await until(() => p.exited(b.id), 10000, 'branch exit');
  p.ws.close();
});

test('attach security: no token → 401, foreign Origin → 403, unknown id → refused, foreign project → refused', { skip }, async () => {
  const { srv } = await setup();
  const status = (headers) =>
    new Promise((ok) => {
      const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers });
      w.on('unexpected-response', (_req, res) => ok(res.statusCode));
      w.on('open', () => (w.close(), ok(101)));
      w.on('error', () => {});
    });
  assert.equal(await status({}), 401);
  assert.equal(await status({ Authorization: `Bearer ${TOKEN}`, Origin: 'http://evil.example' }), 403);
  const p = await page(srv);
  const r = await p.call('pty:attach', ['t0123456789abcdef', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, false);
  assert.equal((await p.call('pty:attach', [{ x: 1 }])).ok, false);
  assert.equal((await p.call('pty:open', [path.join(tmp, 'nope'), 'session', 'shell', {}])).ok, false);
  assert.equal((await p.call('pty:open', [path.join(tmp, 'nope'), 'continue', 'x', {}])).ok, false);
  p.ws.close();
});
