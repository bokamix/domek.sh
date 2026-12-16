// "New automation → With Claude" / "Improve with Claude" run as OUR live session – a history entry (kind session,
// fixed name, run.helper) and the shared PTY of domek serve: a second screen (the phone) attaches to it and writes
// from Messages (pty:reply); it is never listed as a session "started outside domek.sh". Fake `claude` only
// (CCS_CLAUDE_BIN); its transcript goes to CLAUDE_CONFIG_DIR. Skipped when node-pty cannot be loaded.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-helper-session-')));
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
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'added an automation', steps: [], files: [], todo: [] } })));
} else {
  // interactive claude of a "With Claude" session: its first message is the /zenobot prompt; proposals first;
  // a reply typed into the PTY ("1") → the entry is "saved" and the return file touched
  const sid = a[a.indexOf('--session-id') + 1];
  const first = a[a.indexOf('--disallowedTools=AskUserQuestion') + 1];
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const file = path.join(d, sid + '.jsonl');
  const line = (o) => JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), ...o }) + '\\n';
  fs.writeFileSync(file, line({ type: 'user', message: { role: 'user', content: first } }) + line({ type: 'assistant', message: { content: [{ type: 'text', text: '1. Daily digest – weekdays 9:00\\n2. Dependency audit – Mondays 8:00' } ] } }));
  process.stdout.write('claude ready\\r\\n');
  process.stdin.on('data', (b) => {
    const t = String(b).trim();
    if (!t) return;
    fs.appendFileSync(file, line({ type: 'user', message: { role: 'user', content: t } }) + line({ type: 'assistant', message: { content: [{ type: 'text', text: 'saved' }] } }));
    fs.writeFileSync(process.env.ZENOBLUE_RETURN_FILE || process.env.CCS_RETURN_FILE, '');
  });
  setTimeout(() => process.exit(0), 20000);
}
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.HERMES_HOME ||= path.join(os.tmpdir(), 'ccs-test-no-hermes-' + process.pid); // never the real ~/.hermes
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.SHELL = '/bin/sh'; // never the user's ~/.zshrc
delete process.env.CCS_NO_PTY;

const { loadPty } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns } = await import('../src/core/store.js');
const { addWithClaudePrompt } = await import('../src/guards/skill.js');
const { helperKind } = await import('../src/sessions/external.js');

const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('the add prompt asks for 2–4 proposals first and is still recognised as a "With Claude" session', () => {
  const p = addWithClaudePrompt('/x/proj');
  assert.match(p, /^\/domek /);
  assert.match(p, /2–4 concrete automations/);
  assert.match(p, /FIRST message/);
  assert.match(p, /duplicate/);
  assert.match(p, /git log/);
  assert.match(p, /reply with a number/);
  assert.match(p, /DOMEK_RETURN_FILE/);
  assert.deepEqual(helperKind(p), { kind: 'add' });
});

test('sessionSpec add / improve: the spec of a live session with a history entry', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { sessionSpec, helperSessionPlan } = await import('../src/appdata.js');
  const dir = fs.mkdtempSync(path.join(tmp, 'spec-'));
  saveConfig(dir, { schedules: [{ id: 'a', name: 'Task A', schedule: 'daily 9:00', prompt: 'p' }] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  try {
    const add = sessionSpec(hub, dir, 'add');
    assert.equal(add.returnFile, true);
    assert.equal(add.agent, 'claude');
    assert.equal(add.run.kind, 'session');
    assert.equal(add.run.helper, 'add');
    assert.equal(add.run.nameLocked, true);
    assert.equal(add.run.name, 'New automation · with Claude');
    assert.equal(add.run.sessionId, add.sessionId);
    assert.equal(add.run.status, 'running');
    assert.equal(add.helper.kind, 'add');
    const imp = helperSessionPlan(hub, dir, 'improve', 'a');
    assert.equal(imp.returnFile, true);
    assert.equal(imp.run.helper, 'improve');
    assert.equal(imp.run.helperTask, 'a');
    assert.equal(imp.run.name, 'Improve “Task A” · with Claude');
    assert.deepEqual(imp.helper, { kind: 'improve', task: 'a' });
    assert.deepEqual(imp.argv.slice(-2), ['--session-id', imp.run.sessionId]);
    assert.throws(() => helperSessionPlan(hub, dir, 'improve', 'zzz'), /no task/);
    assert.throws(() => helperSessionPlan(hub, dir, 'bogus'), /unknown session kind/);
    assert.equal(listRuns(dir).length, 0, 'a plan alone writes no entry');
  } finally {
    hub.stop?.();
  }
});

test('zenobot serve: "With Claude" is a shared live session – the phone attaches and writes, no "outside" entry', { skip: loadPty() ? false : 'node-pty not available' }, async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { startServer } = await import('../src/server/serve.js');
  const { listExternal, knownSessionIds } = await import('../src/sessions/external.js');
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'helper-session-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const connect = () =>
    new Promise((ok, no) => {
      const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      const msgs = [];
      w.on('message', (m) => msgs.push(JSON.parse(String(m))));
      w.on('open', () => ok({ w, msgs }));
      w.on('error', no);
    });
  const reply = async ({ msgs }, req) => {
    const end = Date.now() + 20000;
    for (;;) {
      const r = msgs.find((m) => m.t === 'reply' && m.req === req);
      if (r) return r.result;
      if (Date.now() > end) throw new Error('no reply');
      await new Promise((ok) => setTimeout(ok, 30));
    }
  };
  const until = async (fn, ms = 20000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return v;
      await new Promise((ok) => setTimeout(ok, 80));
    }
  };
  try {
    const mac = await connect();
    mac.w.send(JSON.stringify({ t: 'pty:open', req: 1, args: [dir, 'add', null, { cols: 100, rows: 30 }] }));
    const r = await reply(mac, 1);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.kind, 'add');
    assert.equal(r.messages, 'claude');
    assert.ok(r.runId, 'a history entry');
    const started = listRuns(dir).find((x) => x.id === r.runId);
    assert.equal(started.status, 'running');
    assert.equal(started.helper, 'add');
    assert.equal(started.name, 'New automation · with Claude');
    // its transcript exists – still not an external session ("started outside domek.sh")
    await until(() => fs.existsSync(path.join(claudeDir, 'projects', 'x', `${started.sessionId}.jsonl`)));
    assert.equal(listExternal(dir, { known: knownSessionIds(listRuns(dir)) }).some((x) => x.sessionId === started.sessionId), false);

    // the phone: the same PTY (Continue on the running entry attaches, never a second claude), then writes in Messages
    const phone = await connect();
    phone.w.send(JSON.stringify({ t: 'pty:open', req: 2, args: [dir, 'continue', r.runId, { cols: 40, rows: 20 }] }));
    const p = await reply(phone, 2);
    assert.equal(p.ok, true, p.error);
    assert.equal(p.reused, true);
    assert.equal(p.id, r.id);
    assert.equal(p.kind, 'add');
    phone.w.send(JSON.stringify({ t: 'pty:reply', req: 3, args: [r.id, '1'] }));
    assert.equal((await reply(phone, 3)).ok, true);
    // the fake "saves" → the return file → the PTY closes (returned) and the entry is finished with its fixed name
    assert.ok(await until(() => phone.msgs.some((m) => m.t === 'pty:returned' || (m.t === 'pty:exit' && m.info?.returned))), 'returned');
    const done = await until(() => {
      const x = listRuns(dir).find((y) => y.id === r.runId);
      return x?.recap?.state === 'done' ? x : null;
    }, 30000);
    assert.ok(done, 'the entry was finished');
    assert.equal(done.name, 'New automation · with Claude');
    assert.equal(done.helper, 'add');
    assert.notEqual(done.status, 'running');
    mac.w.close();
    phone.w.close();
  } finally {
    await srv.close();
  }
});
