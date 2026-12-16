// One engine per session (039 e1, src/session-guard.js): a Claude session id is driven by a live terminal or by the
// chat engine, never both – a chat message is refused while the session is live in a terminal, a terminal on a
// session whose chat is answering is refused, and a second terminal on the same session reuses the open one.
// Fake `claude` path only (never run: a fake node-pty), temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-guard-')));
const fake = path.join(tmp, 'fake-claude.sh');
fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n');
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.HERMES_HOME ||= path.join(os.tmpdir(), 'ccs-test-no-hermes-' + process.pid);

const { liveTerminalFor, busyChatFor, TERMINAL_BUSY, CHAT_BUSY } = await import('../src/sessions/session-guard.js');
const { chatStart, chatSend } = await import('../src/sessions/chat.js');
const { saveRun, readJson, runFile } = await import('../src/core/store.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { createTermHost } = await import('../src/sessions/terminal.js');

const hubs = [];
after(() => {
  for (const h of hubs) h.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// this test process stands in for a live claude / a running claude -p (its pid and real start time)
const ME = { pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() };

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  return dir;
}

test('liveTerminalFor / busyChatFor: only a running, alive entry of the same session id counts', () => {
  const sid = randomUUID();
  const alive = (pid) => pid === 42;
  const runs = [
    { id: 'a', kind: 'session', status: 'running', sessionId: sid, pid: 7, startedAt: 'x' }, // dead pid
    { id: 'b', kind: 'session', status: 'success', sessionId: sid, pid: 42 }, // ended
    { id: 'c', kind: 'session', mode: 'chat', status: 'running', sessionId: sid, pid: 42 }, // a chat, not a terminal
  ];
  assert.equal(liveTerminalFor('/x', sid, { runs, procAlive: alive }), null);
  const live = { id: 'd', kind: 'session', status: 'running', sessionId: sid, pid: 42 };
  assert.equal(liveTerminalFor('/x', sid, { runs: [...runs, live], procAlive: alive }).id, 'd');
  assert.equal(liveTerminalFor('/x', randomUUID(), { runs: [...runs, live], procAlive: alive }), null);
  assert.equal(liveTerminalFor('/x', null, { runs: [live], procAlive: alive }), null);

  assert.equal(busyChatFor('/x', sid, { runs, procAlive: alive }), null); // a chat between messages: no turn
  const busy = { id: 'e', kind: 'session', mode: 'chat', sessionId: sid, turn: { pid: 42, startedAt: 'x' } };
  assert.equal(busyChatFor('/x', sid, { runs: [busy], procAlive: alive }).id, 'e');
  assert.equal(busyChatFor('/x', sid, { runs: [{ ...busy, turn: { pid: 7 } }], procAlive: alive }), null);
  // a chat that continued an external session matches by resumedFrom too
  assert.equal(busyChatFor('/x', sid, { runs: [{ ...busy, sessionId: null, resumedFrom: sid }], procAlive: alive }).id, 'e');
});

test('a chat message is refused while its session is live in a terminal', () => {
  const dir = project();
  const r = chatStart(dir, {});
  assert.equal(r.ok, true, r.error);
  const sid = randomUUID();
  const run = readJson(runFile(dir, r.chatId, 'json'));
  saveRun(dir, { ...run, id: r.chatId, sessionId: sid, chat: { ...(run.chat || {}), resumable: true } });
  saveRun(dir, { id: 'term-1', kind: 'session', trigger: 'custom', agent: 'claude', status: 'running', sessionId: sid, ...ME });
  const s = chatSend(dir, r.chatId, 'hello');
  assert.equal(s.ok, false);
  assert.equal(s.terminal, true);
  assert.equal(s.error, TERMINAL_BUSY);
  // the terminal ended: the chat continues the same session again
  saveRun(dir, { id: 'term-1', kind: 'session', trigger: 'custom', agent: 'claude', status: 'success', sessionId: sid, ...ME });
  assert.equal(liveTerminalFor(dir, sid), null);
});

test('terminal host: the same session again → the open PTY (no second claude); a chat answering → refused', () => {
  const dir = project();
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  const spawned = [];
  const fakePty = {
    spawn(file, args) {
      const p = { pid: 999999, onData() {}, onExit() {}, write() {}, resize() {}, kill() {} };
      spawned.push(args);
      return p;
    },
  };
  const host = createTermHost(fakePty, hub);
  const sid = randomUUID();
  const send = () => {};
  const a = host.open('v1', send, dir, 'session', 'claude', { cols: 80, rows: 24 }, { args: ['--resume', sid] });
  assert.equal(a.ok, true, a.error);
  assert.equal(spawned.length, 1);
  const b = host.open('v2', send, dir, 'session', 'claude', { cols: 80, rows: 24 }, { args: ['--resume', sid] });
  assert.equal(b.ok, true, b.error);
  assert.equal(b.reused, true);
  assert.equal(b.id, a.id);
  assert.equal(spawned.length, 1, 'no second claude on the same session');

  // a chat is writing an answer on another session: a terminal on it is refused
  const sid2 = randomUUID();
  saveRun(dir, { id: 'chat-busy', kind: 'session', mode: 'chat', agent: 'claude', status: 'running', sessionId: sid2, turn: { ...ME } });
  const c = host.open('v1', send, dir, 'session', 'claude', null, { args: ['--resume', sid2] });
  assert.equal(c.ok, false);
  assert.equal(c.error, CHAT_BUSY);
  assert.equal(spawned.length, 1);
  host.terms.killAll?.();
});
