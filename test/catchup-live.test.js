// the catch-up of a live terminal in `domek serve` (node-pty; skipped without it). A shell only – no claude:
// its screen shows in catchup with no page attached, the page's WebSocket may not ask pty:catchup, the desktop app's
// path (remote-terms → the local socket → pty:catchup) gets the same data.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-071l-')));
Object.assign(process.env, {
  CCS_CLAUDE_BIN: path.join(tmp, 'no-claude'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  HERMES_HOME: path.join(tmp, 'hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
  SHELL: '/bin/sh',
  PS1: '$ ',
});
delete process.env.CCS_NO_PTY;
delete process.env.CCS_TERMINAL_IDLE_MS;
delete process.env.CCS_SESSION_EXPIRE_MS;

const { loadPty } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
const { createRemoteTerms } = await import('../src/sessions/remote-terms.js');
const c = await import('../src/sessions/catchup.js');

const keep = setInterval(() => {}, 1000);
const servers = [];
after(async () => {
  clearInterval(keep);
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const skip = loadPty() ? false : 'node-pty not available';
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((ok) => setTimeout(ok, 50));
  }
}

test('live shell in zenobot serve: its screen in catchup without a page attached; pty:catchup only on the local socket', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const TOKEN = 'tok-071-live-abcdefghij';
  const hub = new Hub({ mode: 'serve', only: dir });
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  servers.push(srv);
  const ws = await new Promise((ok, no) => {
    const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    w.on('open', () => ok(w));
    w.on('error', no);
  });
  const msgs = [];
  let out = '';
  ws.on('message', (m) => {
    const j = JSON.parse(String(m));
    msgs.push(j);
    if (j.t === 'pty:data') out += j.args[1];
  });
  let req = 0;
  const call = async (t, args) => {
    const r = ++req;
    ws.send(JSON.stringify({ t, req: r, args }));
    return until(() => msgs.find((m) => m.t === 'reply' && m.req === r)?.result, 8000);
  };
  const sh = await call('pty:open', [dir, 'session', 'shell', { cols: 80, rows: 24 }]);
  assert.equal(sh.ok, true, sh.error);
  ws.send(JSON.stringify({ t: 'pty:write', id: sh.id, d: 'echo hello-""071\r' }));
  await until(() => out.includes('hello-071\r\n') || /hello-071\s*\n/.test(out));
  ws.send(JSON.stringify({ t: 'pty:detach', id: sh.id })); // nobody attached: catchup still reads it

  const api = async (name, args) => (await (await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(args) })).json()).result;
  const it = await until(async () => (await api('catchup', [])).items.find((i) => i.pty === sh.id && i.screen?.some((l) => l === 'hello-071')));
  assert.equal(it.agent, 'shell');
  assert.equal(it.ai.state, 'none'); // a shell never goes to a model
  assert.equal((await api('catchupAi', [[sh.id]])).ai[sh.id].state, 'none');

  // a page's WebSocket (token, but not the local socket) may not ask for it
  assert.equal((await call('pty:catchup', [[sh.id]])).ok, false);

  // the desktop app's way: the serve's terminals through the local socket
  const remote = createRemoteTerms();
  try {
    const list = await remote.list();
    assert.ok(list.some((t) => t.id === sh.id));
    const r = await remote.call('pty:catchup', [[sh.id, 'nope']]);
    assert.equal(r.ok, true);
    assert.equal(r.details[0].agent, 'shell');
    assert.ok(r.details[0].screen.includes('hello-071'));
    assert.equal(r.details[1].ok, false);
    // the whole catch-up built from the remote rows, as desktop/main.js does
    const v = await c.catchupView({ hub, liveTerms: list, detail: async (ids) => (await remote.call('pty:catchup', [ids]))?.details || [] });
    assert.ok(v.items.find((i) => i.pty === sh.id)?.screen.includes('hello-071'));
  } finally {
    remote.close();
    ws.close();
  }
});
