// "New session" → Terminal in domek serve (the browser / phone): an interactive agent session in a real PTY (node-pty),
// kept in the history and summarized when it ends – as in the desktop app. Fake `claude` only (CCS_CLAUDE_BIN);
// its transcript goes to CLAUDE_CONFIG_DIR. Skipped when node-pty cannot be loaded.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-serve-session-')));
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
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'terminal session from the phone', steps: [], files: [], todo: [] } })));
} else {
  // interactive claude: writes its transcript under CLAUDE_CONFIG_DIR and exits
  const sid = a[a.indexOf('--session-id') + 1];
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'x');
  fs.mkdirSync(d, { recursive: true });
  const line = (o) => JSON.stringify({ sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), ...o });
  fs.writeFileSync(path.join(d, sid + '.jsonl'), [line({ type: 'user', message: { role: 'user', content: 'fix the readme' } }), line({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } })].join('\\n') + '\\n');
  process.stdout.write('claude ready\\r\\n');
  setTimeout(() => process.exit(0), 300);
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
// the agent starts through `$SHELL -l -i -c` (appdata.shellLaunch): /bin/sh, so the user's ~/.zshrc never runs here
// (under load it took > 15 s and the session never ended in time)
process.env.SHELL = '/bin/sh';
delete process.env.CCS_NO_PTY;

const { loadPty } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns } = await import('../src/core/store.js');

const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('zenobot serve: New session → Terminal runs in a PTY, lands in the history and gets its summary', { skip: loadPty() ? false : 'node-pty not available' }, async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { startServer } = await import('../src/server/serve.js');
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'serve-session-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  try {
    const ws = await new Promise((ok, no) => {
      const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      w.on('open', () => ok(w));
      w.on('error', no);
    });
    const msgs = [];
    ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
    const reply = async (req) => {
      const end = Date.now() + 20000;
      for (;;) {
        const r = msgs.find((m) => m.t === 'reply' && m.req === req);
        if (r) return r.result;
        if (Date.now() > end) throw new Error('no reply');
        await new Promise((ok) => setTimeout(ok, 30));
      }
    };
    // a project that is not registered: refused, nothing started
    ws.send(JSON.stringify({ t: 'pty:open', req: 1, args: [path.join(tmp, 'nope'), 'session', 'claude', { cols: 80, rows: 24 }] }));
    assert.equal((await reply(1)).ok, false);
    ws.send(JSON.stringify({ t: 'pty:open', req: 2, args: [dir, 'session', 'bash', { cols: 80, rows: 24 }] }));
    assert.match((await reply(2)).error, /unknown agent/);

    ws.send(JSON.stringify({ t: 'pty:open', req: 3, args: [dir, 'session', 'claude', { cols: 80, rows: 24 }] }));
    const r = await reply(3);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.kind, 'session');
    assert.equal(r.messages, 'claude');
    assert.ok(r.runId);
    const started = listRuns(dir).find((x) => x.id === r.runId);
    assert.equal(started.status, 'running');
    assert.equal(started.hostPid, process.pid);
    // the fake exits → the entry is closed from its transcript and summarized
    const end = Date.now() + 30000;
    let done;
    while (Date.now() < end) {
      done = listRuns(dir).find((x) => x.id === r.runId);
      if (done?.recap?.state === 'done') break;
      await new Promise((ok) => setTimeout(ok, 80));
    }
    assert.equal(done?.status, 'success', JSON.stringify(done));
    assert.equal(done.prompt, 'fix the readme');
    assert.equal(done.recap.summary, 'terminal session from the phone');
    assert.ok(msgs.some((m) => m.t === 'pty:exit'));
    ws.close();
  } finally {
    await srv.close();
  }
});
