// Custom sessions (desktop "New session"): history entry, closing after the terminal ends, summary.
// Fake `claude` / `hermes` only (CCS_CLAUDE_BIN, CCS_HERMES_BIN); Claude transcripts come from CLAUDE_CONFIG_DIR.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-session-')));
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (!process.argv.includes('--json-schema')) process.exit(3);
  const ok = input.includes('USER: fix the bug') && input.includes('AGENT: fixed');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.002, structured_output: { summary: ok ? 'fixed the bug in a.js' : 'bad input', steps: ['read a.js', 'edited a.js'], files: ['a.js'], todo: ['add a test'] } }));
});
`,
);
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
if (process.env.FAKE_HERMES_FAIL) process.exit(1);
if (a[0] === 'sessions' && a[1] === 'list') {
  console.log('Title                        Workspace          Last Active   ID');
  console.log('─'.repeat(60));
  if (process.env.FAKE_HERMES_EMPTY) process.exit(0);
  console.log('Fix the bug                  proj               just now      local-new0123456789abcdef');
  console.log('Old thing                    proj               2d ago        20261128_101010_abcdef');
  process.exit(0);
}
if (a[0] === 'sessions' && a[1] === 'export') {
  if (process.env.FAKE_HERMES_EXPORT_FAIL) process.exit(1);
  const id = a[a.indexOf('--session-id') + 1];
  const out = a[a.length - 1];
  const now = Date.now() / 1000;
  const s = id.startsWith('local-new')
    ? { id, started_at: now, model: 'anthropic/claude-sonnet-4.6', estimated_cost_usd: 0.05, input_tokens: 100, output_tokens: 20, messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'fix the bug please' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] },
        { role: 'tool', tool_name: 'read_file', content: 'const a = 1' },
        { role: 'assistant', content: 'fixed it' },
      ] }
    : { id, started_at: now - 2 * 86400, messages: [{ role: 'user', content: 'old' }] };
  fs.writeFileSync(out, JSON.stringify(s) + '\\n');
  process.exit(0);
}
process.exit(2);
`,
);
fs.chmodSync(fakeClaude, 0o755);
fs.chmodSync(fakeHermes, 0o755);
process.env.CCS_CLAUDE_BIN = fakeClaude;
process.env.CCS_HERMES_BIN = fakeHermes;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME ||= path.join(os.tmpdir(), 'ccs-test-no-hermes-' + process.pid); // never the real ~/.hermes

const { sessionPlan, startSession, finishSession, fromClaudeTranscript } = await import('../src/sessions/session.js');
const { listRuns, saveRun } = await import('../src/core/store.js');
const { saveConfig } = await import('../src/core/config.js');
const { projectStats } = await import('../src/core/hub.js');
const { runView } = await import('../src/appdata.js');

function project(config = { schedules: [] }) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, config);
  return dir;
}

function claudeTranscript(sessionId, lines) {
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-some-encoded-cwd');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

async function until(fn, ms = 30000) {
  const keep = setInterval(() => {}, 1000); // the summarizer is detached (unref) – keep the loop alive
  try {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    clearInterval(keep);
  }
}

const CLAUDE_LINES = [
  { type: 'mode', mode: 'normal' },
  { type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-caveat>Caveat</local-command-caveat>' } },
  { type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' } },
  { type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: 'system stuff' }] } },
  { type: 'user', message: { role: 'user', content: 'fix the bug in a.js' } },
  { type: 'assistant', message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'thinking', thinking: '' }, { type: 'tool_use', name: 'Read', input: { file_path: 'a.js' } }], usage: { input_tokens: 10, output_tokens: 5 } } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'const a = 1' }] } },
  { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'subagent noise' }] } },
  { type: 'assistant', message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'fixed' }], usage: { input_tokens: 20, output_tokens: 7 } } },
  { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'thanks, now commit' }] } },
];

test('Claude transcript → events and user prompts (meta, commands, sidechains and request blobs skipped)', () => {
  const t = fromClaudeTranscript(CLAUDE_LINES.map((l) => JSON.stringify(l)).join('\n'));
  assert.deepEqual(t.prompts, ['fix the bug in a.js', 'thanks, now commit']);
  assert.equal(t.model, 'claude-opus-5-5');
  assert.deepEqual(t.tokens, { input: 30, output: 12, cacheRead: 0 }); // 184: cacheRead for the usage sheet
  assert.equal(t.events.length, 5);
});

test('claude session: entry while running, not counted as an automation run, closed with a summary', async () => {
  const dir = project({ schedules: [{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'x' }] });
  const plan = sessionPlan(dir, 'claude');
  assert.equal(plan.agent, 'claude');
  assert.deepEqual(plan.argv, [fakeClaude, '--session-id', plan.run.sessionId]);
  const run = startSession(dir, plan, process.pid);
  let [r] = listRuns(dir);
  assert.equal(r.id, run.id);
  assert.equal(r.kind, 'session');
  assert.equal(r.trigger, 'custom');
  assert.equal(r.status, 'running');
  assert.equal(r.scheduleId, undefined);
  const st = projectStats(dir, { schedules: [], configError: null });
  assert.equal(st.runs, 0);
  assert.equal(st.active, 0);
  assert.equal(st.last, null);

  claudeTranscript(plan.run.sessionId, CLAUDE_LINES);
  const done = await finishSession(dir, run.id, { exitCode: 0 });
  assert.equal(done.status, 'success');
  assert.equal(done.prompt, 'fix the bug in a.js');
  assert.equal(done.name, 'Custom session: fix the bug in a.js');
  assert.equal(done.numTurns, 2);
  assert.equal(done.recap.state, 'checking');
  // a second close (e.g. another process) changes nothing
  assert.equal((await finishSession(dir, run.id, { exitCode: 0 })).recap.state, 'checking');

  r = await until(() => listRuns(dir).find((x) => x.id === run.id && x.recap?.state === 'done'));
  assert.equal(r.recap.summary, 'fixed the bug in a.js');
  assert.deepEqual(r.recap.files, ['a.js']);
  assert.deepEqual(r.recap.todo, ['add a test']);
  assert.equal(r.verify, undefined);
  const v = runView(dir, run.id);
  assert.equal(v.kind, 'session');
  assert.equal(v.summary, 'fixed the bug in a.js');
  assert.equal(v.sessionId, plan.run.sessionId); // resumable like a run
  assert.deepEqual(
    v.transcript.filter((t) => t.kind === 'prompt').map((t) => t.text),
    ['fix the bug in a.js', 'thanks, now commit'],
  );
  assert.ok(v.transcript.some((t) => t.kind === 'tool' && t.text.startsWith('Read(')));
  assert.ok(!fs.readdirSync(path.join(dataPathOf(dir), 'runs')).some((f) => f.endsWith('.recap.json')));
});

test('empty session (no prompt) leaves no entry', async () => {
  const dir = project();
  const plan = sessionPlan(dir, 'claude');
  const run = startSession(dir, plan, process.pid);
  assert.equal(listRuns(dir).length, 1);
  assert.equal(await finishSession(dir, run.id, { exitCode: 0 }), null);
  assert.equal(listRuns(dir).length, 0);
});

test('default agent comes from defaults.agent; unknown agent is rejected', () => {
  const dir = project({ defaults: { agent: 'hermes' }, schedules: [] });
  const plan = sessionPlan(dir);
  assert.equal(plan.agent, 'hermes');
  assert.deepEqual(plan.argv, [fakeHermes]);
  assert.equal(plan.run.sessionId, null);
  assert.throws(() => sessionPlan(dir, 'bash'), /unknown agent/);
});

test('hermes session: id, transcript and cost from `hermes sessions list/export`', async () => {
  const dir = project();
  const plan = sessionPlan(dir, 'hermes');
  const run = startSession(dir, plan, process.pid);
  const done = await finishSession(dir, run.id, { exitCode: 0 });
  assert.equal(done.sessionId, 'local-new0123456789abcdef');
  assert.equal(done.prompt, 'fix the bug please');
  assert.equal(done.costUsd, 0.05);
  assert.deepEqual(done.tokens, { input: 100, output: 20 });
  assert.equal(done.recap.state, 'checking'); // summary by Claude, also for Hermes
  const v = runView(dir, run.id);
  assert.ok(v.transcript.some((t) => t.kind === 'tool' && t.text.startsWith('read_file(')));
  assert.ok(v.transcript.some((t) => t.kind === 'text' && t.text === 'fixed it'));
  await until(() => listRuns(dir).find((x) => x.id === run.id && x.recap?.state === 'done'));

  // Continue (019): hermes --resume <its id> in the same folder, the same entry; closed again from an export by id
  const { continuePlan, continueSession } = await import('../src/sessions/session.js');
  const count = listRuns(dir).length;
  const cp = continuePlan(dir, run.id);
  assert.deepEqual(cp.argv, [fakeHermes, '--resume', 'local-new0123456789abcdef']);
  assert.equal(cp.cwd, dir);
  assert.equal(cp.agent, 'hermes');
  const again = continueSession(dir, cp, process.pid);
  assert.equal(again.id, run.id);
  assert.equal(again.status, 'running');
  assert.equal(again.resumes, 1);
  assert.equal(listRuns(dir).length, count);
  assert.throws(() => continuePlan(dir, run.id), /still open/);
  // the export fails this time → the entry keeps its transcript and prompt, never dropped
  process.env.FAKE_HERMES_EXPORT_FAIL = '1';
  try {
    const closed = await finishSession(dir, run.id, { exitCode: 0 });
    assert.ok(closed, 'a continued entry is never dropped');
    assert.equal(closed.prompt, 'fix the bug please');
    assert.ok(runView(dir, run.id).transcript.some((t) => t.kind === 'text' && t.text === 'fixed it'));
  } finally {
    delete process.env.FAKE_HERMES_EXPORT_FAIL;
  }
  const cp2 = continuePlan(dir, run.id);
  continueSession(dir, cp2, process.pid);
  const done2 = await finishSession(dir, run.id, { exitCode: 0 });
  assert.equal(done2.sessionId, 'local-new0123456789abcdef'); // exported by its id
  assert.equal(done2.resumes, 2);
  assert.equal(listRuns(dir).length, count);
  await until(() => listRuns(dir).find((x) => x.id === run.id && x.recap?.state === 'done'));
});

test('hermes: nothing new listed → empty session dropped; list failing → entry kept, "no transcript"', async () => {
  const dir = project();
  process.env.FAKE_HERMES_EMPTY = '1';
  try {
    const run = startSession(dir, sessionPlan(dir, 'hermes'), process.pid);
    assert.equal(await finishSession(dir, run.id, { exitCode: 0 }), null);
  } finally {
    delete process.env.FAKE_HERMES_EMPTY;
  }
  process.env.FAKE_HERMES_FAIL = '1';
  try {
    const run = startSession(dir, sessionPlan(dir, 'hermes'), process.pid);
    const done = await finishSession(dir, run.id, { exitCode: 0 });
    assert.equal(done.status, 'success');
    assert.equal(done.recap.state, 'done');
    assert.match(done.recap.summary, /no transcript/);
  } finally {
    delete process.env.FAKE_HERMES_FAIL;
  }
});

test('hermes: listed sessions that cannot be exported → entry kept (never dropped on a guess)', async () => {
  const dir = project();
  process.env.FAKE_HERMES_EXPORT_FAIL = '1';
  try {
    const run = startSession(dir, sessionPlan(dir, 'hermes'), process.pid);
    const done = await finishSession(dir, run.id, { exitCode: 0 });
    assert.ok(done);
    assert.equal(done.sessionId, null);
    assert.match(done.recap.summary, /no transcript – .hermes sessions export. failed/);
    assert.equal(listRuns(dir).length, 1);
  } finally {
    delete process.env.FAKE_HERMES_EXPORT_FAIL;
  }
});

test('orphaned session (terminal and hosting app gone) is closed by whoever lists the history', async () => {
  const dir = project();
  const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  const deadPid = Number(dead.stdout.trim());
  const plan = sessionPlan(dir, 'claude');
  const run = { ...startSession(dir, plan, deadPid), hostPid: deadPid };
  saveRun(dir, run);
  claudeTranscript(plan.run.sessionId, CLAUDE_LINES);
  listRuns(dir); // starts closing in the background
  const r = await until(() => listRuns(dir).find((x) => x.id === run.id && x.status !== 'running'));
  assert.equal(r.status, 'interrupted');
  assert.equal(r.prompt, 'fix the bug in a.js');
  await until(() => listRuns(dir).find((x) => x.id === run.id && x.recap?.state === 'done'));
});

test('a shell is named by its start time (035 e2): "Shell · 14:05" in the history and on its tab', async () => {
  const { shellName, shellPlan } = await import('../src/sessions/session.js');
  assert.equal(shellName(new Date(2026, 11, 4, 9, 5)), 'Shell · 09:05');
  const p = shellPlan(tmp);
  assert.match(p.run.name, /^Shell · \d\d:\d\d$/);
  assert.equal(p.title, p.run.name);
});
