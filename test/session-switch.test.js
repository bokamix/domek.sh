// 179: a live claude that goes on in another conversation (/clear, /resume) – its SessionStart hook (src/approve.js
// writeTerminalHooks → approve-hook.js --session) says which one is current; Messages (pty:messages) follows it with a
// "New conversation (/clear)" separator, the earlier conversation stays above; the history entry keeps the chain
// (sessionIds) and its stored transcript has both. A session without the hooks reads its first transcript as before.
// The fake claude reads the --settings file like Claude Code and runs the hook commands with the documented stdin
// (session_id, transcript_path, hook_event_name, source). Fake `claude` only, temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-sessswitch-')));
const claudeDir = path.join(tmp, 'claude-config');
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
const a = process.argv.slice(2);
if (a.includes('--json-schema')) {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'fake summary', steps: [], files: [], todo: [] } })));
} else {
  let sid = a.includes('--session-id') ? a[a.indexOf('--session-id') + 1] : a[a.indexOf('--resume') + 1];
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const tr = () => path.join(d, sid + '.jsonl');
  const line = (o) => JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), ...o }) + '\\n';
  const settings = a.includes('--settings') ? JSON.parse(fs.readFileSync(a[a.indexOf('--settings') + 1], 'utf8')) : null;
  const hook = (ev, stdin) => new Promise((ok) => {
    const h = settings?.hooks?.[ev]?.[0]?.hooks?.[0];
    if (!h) return ok(null);
    const p = spawn('/bin/sh', ['-c', h.command], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (b) => (out += b));
    p.on('close', () => ok(out));
    p.stdin.end(JSON.stringify(stdin));
  });
  const started = (source) => hook('SessionStart', { session_id: sid, transcript_path: tr(), cwd: process.cwd(), hook_event_name: 'SessionStart', source });
  started(a.includes('--resume') ? 'resume' : 'startup').then((out) => process.stdout.write('ARGV ' + JSON.stringify(a) + ' OUT[' + (out || '') + ']\\r\\n'));
  let buf = '';
  process.stdin.on('data', (b) => {
    buf += String(b);
    let i;
    while ((i = buf.search(/[\\r\\n]/)) >= 0) {
      const cmd = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!cmd) continue;
      if (cmd === 'q') process.exit(0);
      const m = cmd.match(/^say (.*)$/);
      if (m) {
        fs.appendFileSync(tr(), line({ type: 'user', message: { role: 'user', content: m[1] } }));
        fs.appendFileSync(tr(), line({ type: 'assistant', message: { content: [{ type: 'text', text: 'answer to ' + m[1] }] } }));
        process.stdout.write('SAID ' + m[1] + '\\r\\n');
      }
      if (cmd === 'clear') {
        sid = randomUUID();
        started('clear').then(() => process.stdout.write('CLEARED ' + sid + '\\r\\n'));
      }
      const rm = cmd.match(/^resume ([0-9a-f-]{36})$/);
      if (rm) {
        sid = rm[1];
        started('resume').then(() => process.stdout.write('RESUMED ' + sid + '\\r\\n'));
      }
    }
  });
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
delete process.env.CCS_NO_PTY;
delete process.env.CCS_TERMINAL_IDLE_MS;

const { loadPty } = await import('../src/sessions/terminal.js');
const approve = await import('../src/guards/approve.js');
const { sessionChain, syncLiveSession } = await import('../src/sessions/live-session.js');
const session = await import('../src/sessions/session.js');
const chat = await import('../src/sessions/chat.js');
const { adapterOf } = await import('../src/agents/index.js');
const { saveConfig } = await import('../src/core/config.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');
const { readRun, saveRun, runFile } = await import('../src/core/store.js');

const keep = setInterval(() => {}, 1000);
const servers = [];
after(async () => {
  clearInterval(keep);
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const TOKEN = 'sessswitch-token-1234567890abcdef';
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 30000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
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
  return { ws, msgs, call, send: (m) => ws.send(JSON.stringify(m)), text: (id) => out.get(id) || '', exited: (id) => msgs.find((m) => m.t === 'pty:exit' && m.args[0] === id) };
}
const said = (r) => (r?.entries || []).filter((e) => e.role === 'user').map((e) => e.text);

const KEY = 't-0123456789ab';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

test('noteTermSession: SessionStart / Stop keep the current conversation and the chain; bad ids and paths are ignored', () => {
  approve.writeTerminalHooks(KEY, { dir: tmp, runId: 'r1' });
  const settings = JSON.parse(fs.readFileSync(path.join(process.env.CCS_HOME, 'approvals', KEY, 'settings.json'), 'utf8'));
  assert.match(settings.hooks.SessionStart[0].hooks[0].command, /--session$/);
  assert.equal(settings.hooks.SessionStart[0].hooks[0].async, true, 'never holds up the first prompt');
  // a sub-agent's event or a /fork background copy never moves the terminal
  assert.equal(approve.noteTermSession(KEY, { session_id: B, agent_id: 'agent-1', hook_event_name: 'Stop' }), null);
  assert.equal(approve.noteTermSession(KEY, { session_id: B, hook_event_name: 'SessionStart', source: 'fork' }), null);
  assert.equal(settings.hooks.SessionStart[0].matcher, undefined, 'every source: startup, resume, clear, compact');
  assert.equal(approve.noteTermSession(KEY, { session_id: 'nope', hook_event_name: 'SessionStart', source: 'startup' }), null);
  let r = approve.noteTermSession(KEY, { session_id: A, transcript_path: `/x/${A}.jsonl`, hook_event_name: 'SessionStart', source: 'startup' });
  assert.equal(r.sessionId, A);
  assert.equal(r.transcript, `/x/${A}.jsonl`);
  assert.deepEqual(r.chain.map((c) => [c.sessionId, c.source]), [[A, 'startup']]);
  // the same conversation again (a Stop) – nothing new
  assert.equal(approve.noteTermSession(KEY, { session_id: A, hook_event_name: 'Stop' }).chain.length, 1);
  // a transcript path that does not name the session is not kept
  r = approve.noteTermSession(KEY, { session_id: B, transcript_path: '/etc/passwd', hook_event_name: 'SessionStart', source: 'clear' });
  assert.equal(r.sessionId, B);
  assert.equal(r.transcript, null);
  assert.deepEqual(r.chain.map((c) => [c.sessionId, c.source]), [[A, 'startup'], [B, 'clear']]);
  // the terminal info follows; the history ids stay in order
  const info = { agent: 'claude', sessionId: A, approvals: KEY };
  assert.equal(syncLiveSession(info), true);
  assert.equal(info.sessionId, B);
  assert.deepEqual(info.sessionIds, [A, B]);
  assert.equal(info.sessionSources[B], 'clear');
  assert.equal(syncLiveSession(info), false);
  // no hooks (no approvals key) – left alone
  const ext = { agent: 'claude', sessionId: A };
  assert.equal(syncLiveSession(ext), false);
  assert.equal(ext.sessionId, A);
  assert.deepEqual(sessionChain([A, B, A, 'x']), [B, A]);
  approve.removeApprovals(KEY);
});

test('history: noteSessionChain keeps every conversation, the stored transcript has both with a separator', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'h-'));
  saveConfig(dir, { schedules: [] });
  const d = path.join(claudeDir, 'projects', 'h');
  fs.mkdirSync(d, { recursive: true });
  const ln = (sid, o) => JSON.stringify({ sessionId: sid, timestamp: new Date().toISOString(), ...o }) + '\n';
  fs.writeFileSync(path.join(d, `${A}.jsonl`), ln(A, { type: 'user', message: { role: 'user', content: 'first job' } }) + ln(A, { type: 'assistant', message: { content: [{ type: 'text', text: 'done 1' }] } }));
  fs.writeFileSync(path.join(d, `${B}.jsonl`), ln(B, { type: 'user', message: { role: 'user', content: 'second job' } }));
  const run = { id: '20261213-120000-abcd', kind: 'session', status: 'running', agent: 'claude', sessionId: A, startedAt: new Date().toISOString() };
  saveRun(dir, run);
  assert.equal(session.noteSessionChain(dir, run.id, [A, B], { [A]: 'startup', [B]: 'clear' }), true);
  assert.equal(session.noteSessionChain(dir, run.id, [A, B], { [A]: 'startup', [B]: 'clear' }), false);
  const r = readRun(dir, run.id);
  assert.equal(r.sessionId, B, 'wake / Continue resume the current one');
  assert.deepEqual(r.sessionIds, [A, B]);
  assert.deepEqual(r.sessionSources, { [B]: 'clear' });
  const { t } = await adapterOf('claude').readTranscript({ dir, run: r });
  assert.deepEqual(t.prompts, ['first job', 'second job']);
  const entries = chat.chatEntries(t.events);
  const mi = entries.findIndex((e) => e.type === 'mark' && e.kind === 'session');
  assert.ok(mi > 0, 'a separator between them');
  assert.equal(entries[mi].text, 'New conversation (/clear)');
  // search / an ended entry read with its chain
  const m = chat.sessionMessages({ agent: 'claude', sessionId: B, sessionIds: [A, B], sessionSources: { [B]: 'clear' } }, 0);
  assert.deepEqual(said(m), ['first job', 'second job']);
  // without the chain: as before – the one transcript
  assert.deepEqual(said(chat.sessionMessages({ agent: 'claude', sessionId: B }, 0)), ['second job']);
  assert.ok(fs.existsSync(runFile(dir, run.id, 'json')));
});

test('live terminal: /clear (SessionStart source=clear + a new transcript) → Messages follows with a separator, the entry keeps both', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 120, rows: 30 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
  assert.match(p.text(r.id), /OUT\[\]/, 'SessionStart prints nothing (its stdout would go into the context)');
  const msgs = () => p.call('pty:messages', [], { id: r.id, since: 0 });
  p.send({ t: 'pty:write', id: r.id, d: 'say before clear\r' });
  await until(async () => said(await msgs()).includes('before clear'), 8000, 'first message');
  const first = readRun(dir, r.runId).sessionId;
  p.send({ t: 'pty:write', id: r.id, d: 'clear\r' });
  const sid2 = (await until(() => p.text(r.id).match(/CLEARED ([0-9a-f-]{36})/), 8000, 'cleared'))[1];
  // right after /clear: the separator at the end, nothing lost
  let m = await until(async () => {
    const x = await msgs();
    return x.entries.some((e) => e.type === 'mark' && e.kind === 'session') && x;
  }, 8000, 'separator');
  assert.equal(m.entries.at(-1).text, 'New conversation (/clear)');
  p.send({ t: 'pty:write', id: r.id, d: 'say after clear\r' });
  m = await until(async () => {
    const x = await msgs();
    return x.entries.at(-1)?.text === 'answer to after clear' && x;
  }, 8000, 'the new conversation in Messages');
  assert.deepEqual(said(m), ['before clear', 'after clear']);
  const mi = m.entries.findIndex((e) => e.type === 'mark' && e.kind === 'session');
  assert.ok(mi > m.entries.findIndex((e) => e.text === 'before clear') && mi < m.entries.findIndex((e) => e.text === 'after clear'));
  assert.equal(m.entries.at(-1).text, 'answer to after clear');
  // the page's next ask (since = next) brings the rest in step
  const part = await p.call('pty:messages', [], { id: r.id, since: m.next });
  assert.equal(part.from, m.next);
  // the history entry follows (the Inbox / Active list polls)
  await api(srv, 'active');
  await until(() => readRun(dir, r.runId)?.sessionId === sid2, 8000, 'entry on the new conversation');
  assert.deepEqual(readRun(dir, r.runId).sessionIds, [first, sid2]);
  // /resume back to the first conversation: it moves to the end, with its own separator; `conv` changes, so the
  // page reads everything again
  p.send({ t: 'pty:write', id: r.id, d: `resume ${first}\r` });
  await until(() => p.text(r.id).includes(`RESUMED ${first}`), 8000, 'resumed');
  p.send({ t: 'pty:write', id: r.id, d: 'say back in first\r' });
  m = await until(async () => {
    const x = await msgs();
    return x.entries.at(-1)?.text === 'answer to back in first' && x;
  }, 8000, 'back in the first conversation');
  assert.deepEqual(said(m), ['after clear', 'before clear', 'back in first']);
  assert.equal(m.entries.find((e) => e.type === 'mark' && e.kind === 'session').text, 'New conversation (/resume)');
  assert.equal(m.conv, `${sid2},${first}`);
  await api(srv, 'active');
  await until(() => readRun(dir, r.runId)?.sessionId === first, 8000, 'entry back on the first conversation');
  // ends: the stored transcript has both
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), 10000, 'exit');
  await until(() => readRun(dir, r.runId)?.status !== 'running', 10000, 'entry closed');
  const stored = fs.readFileSync(runFile(dir, r.runId, 'jsonl'), 'utf8');
  assert.match(stored, /before clear/);
  assert.match(stored, /after clear/);
  assert.match(stored, /"subtype":"session"/);
  p.ws.close();
});

test('no hooks (terminalApprovals: false): Messages reads the first transcript as before', { skip }, async () => {
  const { dir, srv } = await setup();
  const cfg = path.join(process.env.CCS_HOME, 'config.json');
  const before = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : null;
  fs.writeFileSync(cfg, JSON.stringify({ ...(before ? JSON.parse(before) : {}), terminalApprovals: false }));
  const p = await page(srv);
  try {
    const r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 120, rows: 30 }]);
    assert.equal(r.ok, true, r.error);
    await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
    assert.equal(JSON.parse(p.text(r.id).match(/ARGV (\[.*?\]) OUT/)[1]).includes('--settings'), false);
    p.send({ t: 'pty:write', id: r.id, d: 'say hello\r' });
    const m = await until(async () => {
      const x = await p.call('pty:messages', [], { id: r.id, since: 0 });
      return said(x).includes('hello') && x;
    }, 8000, 'message');
    assert.equal(m.source, 'claude');
    assert.equal(m.entries.some((e) => e.type === 'mark' && e.kind === 'session'), false);
    p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
    await until(() => p.exited(r.id), 10000, 'exit');
  } finally {
    if (before == null) fs.rmSync(cfg, { force: true });
    else fs.writeFileSync(cfg, before);
  }
  p.ws.close();
});

test('064 sleep after /clear: it sleeps and wakes in the new conversation (--resume <new id>), Messages still shows both', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  process.env.CCS_TERMINAL_IDLE_MS = '1500'; // read when the process starts
  let r;
  try {
    r = await p.call('pty:open', [dir, 'session', 'claude', { cols: 120, rows: 30 }]);
  } finally {
    delete process.env.CCS_TERMINAL_IDLE_MS;
  }
  assert.equal(r.ok, true, r.error);
  // 247: a question that waits keeps it awake until everything is said – while /clear's hook starts the fake prints
  // nothing (Claude Code shows its spinner), and on a busy machine that alone was longer than the idle limit. Asked
  // before its first output, i.e. still within the grace of a silent start.
  const { approvalKey } = await p.call('pty:messages', [], { id: r.id, since: 0 });
  const hold = approve.createRequest(approvalKey, { tool: 'Bash', input: { command: 'ls' } });
  await until(() => p.text(r.id).includes('ARGV'), 8000, 'fake started');
  p.send({ t: 'pty:write', id: r.id, d: 'say one\r' });
  await until(() => p.text(r.id).includes('SAID one'), 8000, 'one');
  p.send({ t: 'pty:write', id: r.id, d: 'clear\r' });
  const sid2 = (await until(() => p.text(r.id).match(/CLEARED ([0-9a-f-]{36})/), 8000, 'cleared'))[1];
  p.send({ t: 'pty:write', id: r.id, d: 'say two\r' });
  await until(() => p.text(r.id).includes('SAID two'), 8000, 'two');
  assert.ok(!readRun(dir, r.runId).asleep, 'awake so far');
  approve.finishRequest(approvalKey, hold.id, 'cancelled');
  const asleep = await until(() => readRun(dir, r.runId)?.asleep && readRun(dir, r.runId), 15000, 'asleep');
  assert.equal(asleep.sessionId, sid2, 'it sleeps in the conversation it was in');
  assert.equal(asleep.sessionIds.length, 2);
  const p2 = await page(srv);
  const a = await p2.call('pty:attach', [r.id, { cols: 120, rows: 30 }]);
  assert.equal(a.ok, true, a.error);
  const argv = await until(() => {
    const all = [...p2.text(r.id).matchAll(/ARGV (\[.*?\]) OUT/g)];
    return all.length ? JSON.parse(all.at(-1)[1]) : null;
  }, 8000, 'woken');
  assert.equal(argv[argv.indexOf('--resume') + 1], sid2);
  const m = await p2.call('pty:messages', [], { id: r.id, since: 0 });
  assert.deepEqual(said(m), ['one', 'two']);
  assert.ok(m.entries.some((e) => e.type === 'mark' && e.text === 'New conversation (/clear)'));
  p2.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p2.exited(r.id), 10000, 'exit');
  p.ws.close();
  p2.ws.close();
});

async function api(srv, name, ...args) {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) });
  return (await r.json()).result;
}
void randomUUID;
