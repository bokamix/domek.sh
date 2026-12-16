// session titles without "Custom session" / "Untitled session" (history, Active, a live terminal's first
// prompt), the left column's ⚠ / ✗ of the last 7 days with the newest problem, and the verifier's input that says
// how much of a long transcript it does not see. Temporary CCS_HOME / CLAUDE_CONFIG_DIR, no `claude` is started.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-ux-e3-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-cfg');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const { sessionDisplayName, sessionTitleOf, newSessionTitle } = await import('../src/sessions/session.js');
const { runSummary, liveSessionPrompt } = await import('../src/appdata.js');
const { projectStats } = await import('../src/core/hub.js');
const { saveRun, runFile } = await import('../src/core/store.js');
const { saveConfig } = await import('../src/core/config.js');
const { buildVerifyInput } = await import('../src/sessions/verify.js');

const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();

test('session titles: no "Custom session" prefix, no system note, prompt > summary > agent · time', () => {
  assert.equal(sessionDisplayName('Custom session'), '');
  assert.equal(sessionDisplayName('Custom session: o tym co dalej'), 'o tym co dalej');
  assert.equal(sessionDisplayName('Custom session: [Request interrupted by user for tool use]'), '');
  assert.equal(sessionDisplayName('My own'), 'My own');
  assert.match(newSessionTitle(new Date(2026, 11, 4, 9, 5)), /^New session · 09:05$/);
  assert.equal(sessionTitleOf({ name: 'Custom session', nameLocked: false, prompt: 'Elo, sprawdź testy' }), 'Elo, sprawdź testy');
  assert.equal(sessionTitleOf({ name: 'Custom session', nameLocked: true }), 'Custom session'); // a name typed by hand stays
  assert.equal(sessionTitleOf({ name: 'Custom session', prompt: '[Request interrupted by user]', recap: { state: 'done', summary: 'Wrote a digest. Saved nothing.' } }), 'Wrote a digest.');
  const t = sessionTitleOf({ name: 'Custom session', agent: 'hermes', startedAt: new Date(2026, 11, 4, 14, 32).toISOString() });
  assert.equal(t, 'Hermes · 14:32');
  assert.doesNotMatch(sessionTitleOf({ name: 'Custom session' }), /Custom|Untitled/);
});

test('a live Claude terminal is titled by its first real prompt (read from the transcript), in runSummary too', () => {
  const sid = randomUUID();
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-x');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  assert.equal(liveSessionPrompt(sid), ''); // no transcript yet
  const line = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  fs.writeFileSync(file, [line('[Request interrupted by user]'), line('Napraw testy w src/'), line('a potem commit')].join('\n') + '\n');
  assert.equal(liveSessionPrompt(sid), 'Napraw testy w src/');
  const r = runSummary({ id: 's1', kind: 'session', name: 'Custom session', prompt: '', status: 'running', agent: 'claude', sessionId: sid, startedAt: ago(0.1) }, new Date());
  assert.equal(r.title, 'Napraw testy w src/');
  const ended = runSummary({ id: 's2', kind: 'session', name: 'Custom session: Elo', status: 'success', agent: 'claude', startedAt: ago(1) }, new Date());
  assert.equal(ended.title, 'Elo');
  assert.equal(runSummary({ id: 'r1', kind: 'run', name: 'News', status: 'success' }, new Date()).title, undefined); // runs keep their name
});

test('projectStats: ⚠ / ✗ of the last 7 days and the newest problem (old warnings do not stay forever)', () => {
  const dir = path.join(tmp, 'news');
  fs.mkdirSync(dir);
  saveConfig(dir, { schedules: [] });
  const run = (id, h, status, summary) => saveRun(dir, { id, kind: 'run', name: 'News', status: 'success', startedAt: ago(h), finishedAt: ago(h - 0.1), verify: { state: 'done', status, summary } });
  run('old-warn', 24 * 10, 'warning', 'old one');
  run('new-warn', 24, 'warning', 'a required section is missing');
  run('new-ok', 2, 'done', 'fine');
  const st = projectStats(dir, { schedules: [], isOwner: true, pending: null, configError: null, error: null, command: 'claude' });
  assert.equal(st.warning, 2); // the whole history, as before (TUI, CLI)
  assert.deepEqual(st.recent, { warning: 1, error: 0 });
  assert.equal(st.lastProblem.status, 'warning');
  assert.equal(st.lastProblem.summary, 'a required section is missing');
});

test('the verifier is told how much of a long transcript it does not see', () => {
  const dir = path.join(tmp, 'long');
  fs.mkdirSync(dir);
  saveConfig(dir, { schedules: [] });
  const run = { id: 'long-1', kind: 'run', name: 'Long', prompt: 'do it', cwd: dir, status: 'success', startedAt: ago(1), finishedAt: ago(0.9), result: 'done' };
  saveRun(dir, run);
  const ev = [];
  for (let i = 0; i < 80; i++) ev.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `echo ${i}` } }] } }));
  fs.writeFileSync(runFile(dir, run.id, 'jsonl'), ev.join('\n') + '\n');
  const input = buildVerifyInput(dir, run, null);
  assert.match(input, /the first \d+ of \d+ steps are not shown here – the agent made 80 tool calls in all/);
  const short = { ...run, id: 'short-1' };
  saveRun(dir, short);
  fs.writeFileSync(runFile(dir, short.id, 'jsonl'), ev.slice(0, 3).join('\n') + '\n');
  assert.doesNotMatch(buildVerifyInput(dir, short, null), /not shown here/);
});
