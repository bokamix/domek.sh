// Google Antigravity CLI (`agy`) as a task's agent (052 e1) – a fake `agy` (DOMEK_AGY_BIN) that writes the documented
// headless stream-json (https://antigravity.google/docs/cli/headless/) and a fake `claude` (verifier). Never the real
// agy or claude; temporary DOMEK_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDataPath as dataPathOf, projectOutboxPath } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-agy-')));
const argvLog = path.join(tmp, 'argv.log');

// Behaves like `agy [flags] -p <prompt> --output-format stream-json` (v1.5.24): NDJSON on stdout with "event" as the
// discriminator (init → step_update… → result), exit 0 on success, non-zero when there is no response. Keywords in
// the prompt pick a scenario. Every call is appended to argv.log ({ argv, cwd, stdin, outbox }).
const fakeAgy = path.join(tmp, 'fake-agy.mjs');
fs.writeFileSync(
  fakeAgy,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv, cwd: process.cwd(), stdin, outbox: process.env.ZENOBLUE_OUTBOX || null }) + '\\n');
  if (val('--output-format') !== 'stream-json' || argv[argv.length - 2] !== '-p') { console.error('usage error'); process.exit(2); }
  const prompt = argv[argv.length - 1];
  const conv = val('--conversation') || 'conv-1';
  const out = (o) => console.log(JSON.stringify(o));
  const usage = { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 50, total_tokens: 125 };
  const result = (r) => out({ event: 'result', result: { conversation_id: conv, duration_seconds: 1.5, num_turns: 1, usage, ...r } });
  if (prompt.includes('NOAUTH-STDERR')) { console.error('Error: authentication required – run agy to sign in'); process.exit(1); }
  out({ event: 'init', conversation_id: conv, init: { cwd: process.cwd(), tools: ['list_dir'], permission_mode: argv.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review' } });
  if (prompt.includes('NOAUTH-JSON')) { result({ conversation_id: '', status: 'ERROR', response: '', error: 'authentication required' }); process.exit(1); }
  if (prompt.includes('BADMODEL')) { result({ status: 'ERROR', response: '', error: 'unknown model "x"' }); process.exit(1); }
  if (prompt.includes('HANG')) { setTimeout(() => {}, 60000); return; }
  out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 0, state: 'DONE', step_type: 'user_input' } });
  out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'list_dir', tool_info: { name: 'list_dir', parameters: { path: '.' }, output: 'README.md' } } });
  out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { command: 'rm -rf x' }, error: { type: 'PERMISSION_DENIED', message: 'needs approval' } } } });
  if (prompt.includes('ASK') && !val('--conversation')) {
    fs.writeFileSync(path.join(process.env.ZENOBLUE_OUTBOX, 'needs-input.json'), JSON.stringify({ requests: [{ name: 'city', question: 'Which city?' }] }));
  }
  if (prompt.includes('SOFTDENY')) console.error('Skipped run_command(rm -rf x): needs approval – allow it with command(rm) in permissions.allow');
  const text = 'echo: ' + prompt;
  out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: text.slice(0, 4) } });
  out({ event: 'step_update', step_update: { conversation_id: conv, step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: text.slice(4), duration_seconds: 1.2, usage } });
  result({ status: 'SUCCESS', response: text + '\\n' });
});
`,
);
fs.chmodSync(fakeAgy, 0o755);

const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const ok = input.includes('echo:') && input.includes('list_dir');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: ok ? 'done' : 'error', summary: ok ? 'confirmed by claude' : 'missing', steps: ['looked'], suggestions: [] } }));
});
`,
);
fs.chmodSync(fakeClaude, 0o755);

process.env.ZENOBLUE_CLAUDE_BIN = fakeClaude;
process.env.ZENOBLUE_AGY_BIN = fakeAgy;
process.env.ZENOBLUE_HOME = path.join(tmp, 'home');
process.env.ZENOBLUE_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const { Engine } = await import('../src/core/engine.js');
const { saveConfig, normalize, setMainAgent, TASK_AGENTS, AGENTS, CHAT_AGENTS, reviewAgentFor } = await import('../src/core/config.js');
const { listRuns, readStream, runFile, saveRun, AGY_LOGIN_HINT } = await import('../src/core/store.js');
const { resumeCommand, noSessionReason, antigravityArgs } = await import('../src/sessions/runner.js');
const { transcriptLines } = await import('../src/sessions/transcript.js');
const { sessionPlan } = await import('../src/sessions/session.js');
const io = await import('../src/mcp/io.js');
const ioApi = await import('../src/mcp/io-api.js');
const { FORM_OPTIONS, sessionSpec } = await import('../src/appdata.js');

const keep = setInterval(() => {}, 1000); // the agent process is unref'd – hold the event loop
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project(config) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, config);
  return dir;
}
const task = (extra) => ({ id: 't', name: 'T', agent: 'antigravity', schedule: 'once 2099-01-01 09:00', prompt: 'hello', verify: false, ...extra });
const legs = () => fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const lastLeg = () => legs().at(-1);
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}

test('an Antigravity task: argv (prompt last, flags first), result, tokens, conversation id, transcript, resume, Claude verifier', async () => {
  const dir = project({ schedules: [task({ prompt: '-x "q" $HOME', model: 'gemini-3-pro', effort: 'high', permissionMode: 'acceptEdits', verify: true })] });
  const e = new Engine(dir, { mode: 'test' });
  const { run, done } = e.runNow('t');
  assert.equal(run.agent, 'antigravity');
  assert.equal(run.sessionId, null); // agy names the conversation itself
  const r = await done;
  assert.equal(r.status, 'success');
  assert.equal(r.result, 'echo: -x "q" $HOME\n');
  assert.equal(r.sessionId, 'conv-1');
  assert.equal(r.durationMs, 1500);
  assert.equal(r.numTurns, 1);
  assert.deepEqual(r.tokens, { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 50, total_tokens: 125 });
  assert.equal(r.costUsd, null); // agy reports no cost
  assert.equal(r.verifyCommand, fakeClaude);
  const l = lastLeg();
  // the outbox in ~/.domek/projects/ is outside the project → --add-dir
  const ai = l.argv.indexOf('--add-dir');
  assert.ok(ai > 0 && l.argv[ai + 1].startsWith(projectOutboxPath(dir)), String(l.argv)); // ~/.domek-outbox/…
  assert.deepEqual(l.argv.filter((a, i, all) => a !== '--add-dir' && all[i - 1] !== '--add-dir'), ['--output-format', 'stream-json', '--mode', 'accept-edits', '--model', 'gemini-3-pro', '--effort', 'high', '-p', '-x "q" $HOME']);
  assert.equal(l.stdin, ''); // the prompt is in argv, never on stdin
  assert.equal(l.cwd, dir);
  for (const f of ['--verbose', '--session-id', '--name', '--permission-mode', '--mcp-config', '--allowedTools', '--resume', '--print-timeout']) assert.ok(!l.argv.includes(f), f);
  const saved = listRuns(dir).find((x) => x.id === r.id);
  assert.equal(saved.sessionId, 'conv-1');
  assert.equal(noSessionReason(saved), null);
  assert.equal(resumeCommand(saved), `cd ${dir} && ${fakeAgy} --resume conv-1`);
  // the stream in the Claude shape: tool call + result (also a failed one), the text once (deltas merged), the end
  const lines = transcriptLines(readStream(dir, r.id).events);
  assert.ok(lines.some((x) => x.kind === 'tool' && /list_dir/.test(x.text)));
  assert.ok(lines.some((x) => x.kind === 'toolResult' && x.text === 'README.md'));
  assert.ok(lines.some((x) => x.kind === 'error' && /needs approval/.test(x.text)));
  assert.equal(lines.filter((x) => x.kind === 'text').length, 1);
  assert.ok(lines.some((x) => x.kind === 'text' && x.text.startsWith('echo: -x "q" $HOME')));
  assert.ok(lines.some((x) => x.kind === 'result' && x.text.startsWith('end: success')));
  assert.ok(lines.some((x) => x.kind === 'info' && x.text.endsWith('mode: request-review')));
  // "Open session" in the built-in terminal: agy --resume <conversation id>, no Claude --name, agent kept
  const hub = { dirs: () => [dir], engines: new Map([[dir, e]]), onChange() {}, pending: () => false };
  const spec = sessionSpec(hub, dir, 'resume', r.id);
  assert.deepEqual(spec.argv, [fakeAgy, '--resume', 'conv-1']);
  assert.equal(spec.agent, 'antigravity');
  assert.equal(spec.sessionId, 'conv-1');
  // the verifier ran on (fake) Claude, never agy
  const v = await until(() => listRuns(dir).find((x) => x.id === r.id && x.verify?.state === 'done')?.verify);
  assert.equal(v.status, 'done');
  assert.match(v.summary, /confirmed by claude/);
  assert.equal(legs().filter((x) => x.argv.includes('--json-schema')).length, 0);
  e.stop();
});

test('permission modes map to agy flags; Claude model names are skipped; Antigravity argv builder', () => {
  const a = (permissionMode, extra = {}) => antigravityArgs({ permissionMode, ...extra }, { prompt: 'p' });
  assert.deepEqual(a('auto'), ['--output-format', 'stream-json', '--mode', 'auto', '-p', 'p']);
  assert.deepEqual(a('plan'), ['--output-format', 'stream-json', '--mode', 'plan', '-p', 'p']);
  assert.deepEqual(a('bypassPermissions'), ['--output-format', 'stream-json', '--dangerously-skip-permissions', '-p', 'p']);
  assert.deepEqual(a('default'), ['--output-format', 'stream-json', '-p', 'p']);
  assert.deepEqual(a('dontAsk'), ['--output-format', 'stream-json', '-p', 'p']);
  assert.deepEqual(a('auto', { model: 'sonnet' }), ['--output-format', 'stream-json', '--mode', 'auto', '-p', 'p']);
  assert.deepEqual(a('auto', { model: 'claude-opus-4-5' }), ['--output-format', 'stream-json', '--mode', 'auto', '-p', 'p']);
  assert.deepEqual(antigravityArgs({ permissionMode: 'auto', sessionId: 'c9' }, { prompt: 'p', resume: true, addDirs: ['/o'] }), ['--output-format', 'stream-json', '--conversation', 'c9', '--mode', 'auto', '--add-dir', '/o', '-p', 'p']);
});

test('not signed in: an ERROR envelope or only stderr → error with a sign-in hint', async () => {
  const dir = project({ schedules: [task({ id: 'a', name: 'A', prompt: 'NOAUTH-JSON' }), task({ id: 'b', name: 'B', prompt: 'NOAUTH-STDERR' })] });
  const e = new Engine(dir, { mode: 'test' });
  const a = await e.runNow('a').done;
  assert.equal(a.status, 'error');
  assert.equal(a.exitCode, 1);
  assert.match(a.error, /^authentication required/);
  assert.ok(a.error.includes(AGY_LOGIN_HINT));
  assert.equal(a.hint, AGY_LOGIN_HINT);
  assert.equal(a.sessionId, 'conv-1'); // from init – the empty id of the envelope is never taken
  const b = await e.runNow('b').done;
  assert.equal(b.status, 'error');
  assert.match(b.error, /authentication required/);
  assert.equal(b.hint, AGY_LOGIN_HINT);
  assert.equal(b.sessionId, null);
  assert.match(noSessionReason(b), /Antigravity did not report a conversation id/);
  e.stop();
});

test('an unknown model fails with agy’s message; a soft-denied action leaves a note on a successful run', async () => {
  const dir = project({ schedules: [task({ id: 'm', name: 'M', prompt: 'BADMODEL' }), task({ id: 's', name: 'S', prompt: 'SOFTDENY please' })] });
  const e = new Engine(dir, { mode: 'test' });
  const m = await e.runNow('m').done;
  assert.equal(m.status, 'error');
  assert.equal(m.error, 'unknown model "x"');
  const s = await e.runNow('s').done;
  assert.equal(s.status, 'success');
  assert.match(s.hint, /^Antigravity notes \(stderr\): Skipped run_command/);
  assert.match(s.hint, /permissions\.allow/);
  e.stop();
});

test('timeoutMin stops a hung agy run', async () => {
  // 0.1 min (6 s), not 0.01: the fake agy must start and print its init (the conversation id) before the timeout,
  // which under load took longer than 0.6 s
  const dir = project({ schedules: [task({ id: 'h', name: 'H', prompt: 'HANG', timeoutMin: 0.1 })] });
  const e = new Engine(dir, { mode: 'test' });
  const r = await e.runNow('h').done;
  assert.equal(r.status, 'error');
  assert.match(r.error, /^timed out after 0\.1 min/);
  assert.equal(r.sessionId, 'conv-1'); // from init – the run can still be opened
  e.stop();
});

test('declared input: needs-input.json → waiting_input → answer → --conversation <id> with the answer (Continue)', async () => {
  const sub = 'work';
  const dir = project({ schedules: [task({ prompt: 'ASK me', cwd: sub, inputs: [{ name: 'city' }] })] });
  fs.mkdirSync(path.join(dir, sub));
  const e = new Engine(dir, { mode: 'cli' });
  const hub = { dirs: () => [dir], engines: new Map([[dir, e]]), onChange() {} };
  const w = await e.runNow('t').done;
  assert.equal(w.status, 'waiting_input');
  assert.equal(w.sessionId, 'conv-1');
  const first = lastLeg();
  const outbox = path.join(projectOutboxPath(dir), w.id);
  assert.equal(first.outbox, outbox);
  // the run's folder is a subfolder → the outbox is outside agy's workspace → added with --add-dir
  assert.equal(first.cwd, path.join(dir, sub));
  assert.equal(first.argv[first.argv.indexOf('--add-dir') + 1], outbox);
  assert.ok(first.argv.at(-1).includes(`write ${path.join(outbox, 'needs-input.json')}`));
  const [ask] = io.inboxItems({ projects: [dir] }).filter((i) => i.runId === w.id && i.type === 'input');
  assert.equal(ask.name, 'city');
  assert.deepEqual(ioApi.answerInput(hub, w.id, ask.id, { text: 'Kraków' }), { ok: true, continued: true });
  const fin = await until(() => listRuns(dir).find((r) => r.id === w.id && r.status === 'success' && r.resumes === 1));
  const second = lastLeg();
  assert.equal(second.argv[second.argv.indexOf('--conversation') + 1], 'conv-1');
  assert.match(second.argv.at(-1), /^Input city: Kraków\n\nContinue the task with this input\.$/);
  assert.equal(fin.sessionId, 'conv-1');
  assert.match(fin.result, /^echo: Input city: Kraków/);
  e.stop();
});

test('validation: "antigravity" is a task, session and main agent (free model names); no chat; review on Claude', () => {
  assert.deepEqual(TASK_AGENTS, ['claude', 'hermes', 'antigravity']); // (codex: 187, only with DOMEK_EXPERIMENTAL_CODEX=1 – 189)
  assert.ok(AGENTS.includes('antigravity'));
  assert.ok(!CHAT_AGENTS.includes('antigravity'));
  assert.equal(reviewAgentFor('antigravity'), 'claude');
  assert.equal(reviewAgentFor('hermes'), 'hermes');
  const [ok, bad] = normalize({ schedules: [task({ model: 'gemini-3-pro' }), task({ id: 'c', name: 'C', agent: 'gemini' })] });
  assert.equal(ok.error, null);
  assert.equal(ok.command, fakeAgy);
  assert.equal(ok.claudeCommand, fakeClaude);
  assert.match(bad.error, /unknown agent "gemini" \(allowed: claude, hermes, antigravity\)/);
  const [own] = normalize({ schedules: [task({ command: '/opt/agy --sandbox' })] });
  assert.equal(own.command, '/opt/agy --sandbox');
  assert.deepEqual(FORM_OPTIONS.agent, TASK_AGENTS);
  assert.equal(FORM_OPTIONS.agentLabels.antigravity, 'Google Antigravity');
  const dir = project({ schedules: [] });
  setMainAgent(dir, 'antigravity');
  assert.throws(() => setMainAgent(dir, 'gemini'), /unknown agent/);
  const plan = sessionPlan(dir, 'antigravity');
  assert.equal(plan.agent, 'antigravity');
  assert.deepEqual(plan.argv.slice(0, 3), [fakeAgy, '--log-file', runFile(dir, plan.run.id, 'agylog')]);
  assert.equal(plan.run.sessionId, null);
});

test('stream parsing: a DONE update repeating the whole text, a canceled result, an orphaned run closed from the log', async () => {
  const dir = project({ schedules: [task({})] });
  const id = '20261204-120000-t-ab12';
  const line = (o) => JSON.stringify(o);
  fs.mkdirSync(path.dirname(runFile(dir, id, 'jsonl')), { recursive: true });
  fs.writeFileSync(
    runFile(dir, id, 'jsonl'),
    [
      line({ event: 'init', conversation_id: 'c2', init: { cwd: dir, tools: [], permission_mode: 'request-review' } }),
      line({ event: 'step_update', step_update: { conversation_id: 'c2', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hal' } }),
      line({ event: 'step_update', step_update: { conversation_id: 'c2', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Half done' } }),
      line({ event: 'result', result: { conversation_id: 'c2', status: 'CANCELED', response: 'Half done', duration_seconds: 0.4, num_turns: 1, usage: { total_tokens: 3 } } }),
    ].join('\n') + '\n',
  );
  const { events, result } = readStream(dir, id);
  assert.deepEqual(events.filter((x) => x.type === 'assistant').map((x) => x.message.content[0].text), ['Half done']);
  assert.equal(result.agent, 'antigravity');
  // a run whose starter is gone: listRuns closes it from the log (CANCELED = interrupted, not failed)
  saveRun(dir, { id, scheduleId: 't', name: 'T', agent: 'antigravity', status: 'running', pid: 999999, startedAt: new Date().toISOString(), cwd: dir, command: fakeAgy, permissionMode: 'auto' });
  const r = listRuns(dir).find((x) => x.id === id);
  assert.equal(r.status, 'interrupted');
  assert.equal(r.sessionId, 'c2');
  assert.equal(r.result, 'Half done');
  assert.deepEqual(r.tokens, { total_tokens: 3 });
});
