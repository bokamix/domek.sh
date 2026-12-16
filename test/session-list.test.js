// 146: a session never drops out of both lists (Active and Recent) – e.g. a session whose terminal lives in another
// domek window (the desktop app's own terminal) seen from the phone (serve), where it has no live terminal.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-146s-')));
Object.assign(process.env, {
  CCS_CLAUDE_BIN: path.join(tmp, 'no-claude'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_NO_PTY: '1',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  HERMES_HOME: path.join(tmp, 'hermes'),
});
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const data = await import('../src/appdata.js');
const { saveRun } = await import('../src/core/store.js');
const { saveConfig } = await import('../src/core/config.js');

const hubOf = (dir) => ({ dirs: () => [dir], engines: new Map([[dir, { schedules: [], command: 'claude', projectDir: dir }]]) });
const where = (v, id) => (v.active.some((a) => a.runId === id) ? 'active' : v.recent.some((a) => a.runId === id) ? 'recent' : null);

test('a running session with no terminal in this host (its terminal is in another window) is still listed', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  const startedAt = new Date().toISOString();
  // its agent runs (pid alive) and its host – another domek window (hostPid alive, not this process) – holds the terminal
  saveRun(dir, { id: 'sess-other-window', kind: 'session', mode: 'terminal', agent: 'claude', status: 'running', startedAt, title: 'from the Mac app', pid: process.pid, hostPid: process.ppid });
  saveRun(dir, { id: 'sess-ended', kind: 'session', mode: 'terminal', agent: 'claude', status: 'done', startedAt, finishedAt: startedAt, title: 'ended' });
  const hub = hubOf(dir);
  const v = data.activeView(hub, [], new Date());
  assert.equal(where(v, 'sess-ended'), 'recent');
  assert.ok(where(v, 'sess-other-window'), 'the running session is in neither Active nor Recent');
  assert.equal(v.active.find((a) => a.runId === 'sess-other-window').state, 'elsewhere');
  // with its live terminal here it is one row (the terminal's), not two
  const live = [{ id: 'pty-1', dir, runId: 'sess-other-window', agent: 'claude', title: 't', startedAt: Date.now(), lastAt: Date.now() }];
  const v2 = data.activeView(hub, live, new Date());
  assert.equal(v2.active.filter((a) => a.runId === 'sess-other-window').length, 1);
  assert.equal(v2.recent.filter((a) => a.runId === 'sess-other-window').length, 0);
});

test('Recent: the last 8 ended sessions, more on request (Show more) – recentMore says how many are left out', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  for (let i = 0; i < 30; i++) {
    const at = new Date(Date.now() - (i + 1) * 60_000).toISOString();
    saveRun(dir, { id: 'sess-old-' + String(i).padStart(2, '0'), kind: 'session', mode: 'terminal', agent: 'claude', status: 'done', startedAt: at, finishedAt: at, title: 'old ' + i });
  }
  const hub = hubOf(dir);
  const v = data.activeView(hub, [], new Date());
  assert.equal(v.recent.length, 8);
  assert.equal(v.recentMore, 22);
  assert.equal(v.recent[0].runId, 'sess-old-00'); // newest first
  const v2 = data.activeView(hub, [], new Date(), { recentLimit: 28 });
  assert.equal(v2.recent.length, 28);
  assert.equal(v2.recentMore, 2);
  const v3 = data.activeView(hub, [], new Date(), { recentLimit: 100 });
  assert.equal(v3.recent.length, 30);
  assert.equal(v3.recentMore, 0);
  // nonsense from the page: the default
  assert.equal(data.activeView(hub, [], new Date(), { recentLimit: 'all' }).recent.length, 8);
  assert.equal(data.activeView(hub, [], new Date(), { recentLimit: -5 }).recent.length, 8);
});
