// OpenAI Codex CLI (`codex`) as a task's agent (187 e1) – a fake `codex` (DOMEK_CODEX_BIN) that writes the documented
// `codex exec --json` JSONL (thread.started → item.* → turn.completed / turn.failed; codex-rs/exec/src/exec_events.rs)
// and a fake `claude` (verifier). Never the real codex or claude; temporary DOMEK_HOME and CODEX_HOME, no discovery.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectOutboxPath } from '../src/core/migrate.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-codex-')));
const argvLog = path.join(tmp, 'argv.log');
const codexHome = path.join(tmp, 'codex-home');
fs.mkdirSync(codexHome);

// Behaves like `codex exec [flags] [resume <id>] -`: the prompt from stdin, JSONL on stdout, progress on stderr.
// Keywords in the prompt pick a scenario; every call is appended to argv.log ({ argv, cwd, stdin, outbox }).
const fakeCodex = path.join(tmp, 'fake-codex.mjs');
fs.writeFileSync(
  fakeCodex,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv, cwd: process.cwd(), stdin, outbox: process.env.ZENOBLUE_OUTBOX || null }) + '\\n');
  if (argv[0] !== 'exec' || !argv.includes('--json') || argv.at(-1) !== '-') { console.error('usage error'); process.exit(2); }
  const ri = argv.indexOf('resume');
  const thread = ri > 0 ? argv[ri + 1] : '0199a213-81c0-7800-8aa1-bbab2a035a53';
  const out = (o) => console.log(JSON.stringify(o));
  const prompt = stdin;
  console.error('OpenAI Codex v0.0.0 (research preview)\\n--------\\nworkdir: ' + process.cwd());
  if (prompt.includes('NOAUTH')) { out({ type: 'thread.started', thread_id: thread }); out({ type: 'turn.started' }); out({ type: 'error', message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' }); out({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } }); process.exit(1); }
  if (prompt.includes('ERRONLY')) { out({ type: 'thread.started', thread_id: thread }); out({ type: 'error', message: 'model "nope" does not exist' }); process.exit(1); }
  if (prompt.includes('HANG')) { out({ type: 'thread.started', thread_id: thread }); setTimeout(() => {}, 60000); return; }
  out({ type: 'thread.started', thread_id: thread });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: '**Thinking**' } });
  out({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', aggregated_output: '', exit_code: null, status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'bash -lc ls', aggregated_output: 'README.md\\n', exit_code: 0, status: 'completed' } });
  out({ type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'bash -lc "curl x"', aggregated_output: '', exit_code: null, status: 'declined' } });
  out({ type: 'item.completed', item: { id: 'item_3', type: 'file_change', changes: [{ path: 'notes.md', kind: 'add' }], status: 'completed' } });
  if (prompt.includes('ASK') && ri < 0) fs.writeFileSync(path.join(process.env.ZENOBLUE_OUTBOX, 'needs-input.json'), JSON.stringify({ requests: [{ name: 'city', question: 'Which city?' }] }));
  out({ type: 'item.completed', item: { id: 'item_4', type: 'agent_message', text: 'echo: ' + prompt } });
  out({ type: 'turn.completed', usage: { input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122, reasoning_output_tokens: 64 } });
});
`,
);
fs.chmodSync(fakeCodex, 0o755);

const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const ok = input.includes('echo:') && input.includes('shell');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: ok ? 'done' : 'error', summary: ok ? 'confirmed by claude' : 'missing', steps: ['looked'], suggestions: [] } }));
});
`,
);
fs.chmodSync(fakeClaude, 0o755);

process.env.ZENOBLUE_CLAUDE_BIN = fakeClaude;
process.env.ZENOBLUE_CODEX_BIN = fakeCodex;
process.env.DOMEK_EXPERIMENTAL_CODEX = '1'; // 189: Codex is hidden without the flag (test/codex-hidden.test.js)
process.env.ZENOBLUE_HOME = path.join(tmp, 'home');
process.env.ZENOBLUE_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.CODEX_HOME = codexHome;
delete process.env.CODEX_API_KEY;
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const { Engine } = await import('../src/core/engine.js');
const { saveConfig, normalize, TASK_AGENTS, AGENTS, CHAT_AGENTS, reviewAgentFor, mainAgentOf } = await import('../src/core/config.js');
const { listRuns, readStream, applyResult, codexTokens, CODEX_LOGIN_HINT, runFile, dataDir } = await import('../src/core/store.js');
const { resumeCommand, noSessionReason, codexArgs } = await import('../src/sessions/runner.js');
const { transcriptLines } = await import('../src/sessions/transcript.js');
const { codexBilling } = await import('../src/core/billing.js');
const { runUsage, billingClass } = await import('../src/core/usage.js');
const { adapterOf, sessionAgentOk, agentList } = await import('../src/agents/index.js');
const { sessionPlan } = await import('../src/sessions/session.js');
const io = await import('../src/mcp/io.js');
const ioApi = await import('../src/mcp/io-api.js');
const { FORM_OPTIONS, sessionSpec, missingRunHint } = await import('../src/appdata.js');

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
const task = (extra) => ({ id: 't', name: 'T', agent: 'codex', schedule: 'once 2099-01-01 09:00', prompt: 'hello', verify: false, ...extra });
const legs = () => fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const lastLeg = () => legs().at(-1);
const auth = (o) => fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify(o));
const THREAD = '0199a213-81c0-7800-8aa1-bbab2a035a53';
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}

test('a Codex task: argv (codex exec --json … -), prompt on stdin, result, tokens, thread id, billing, resume, Claude verifier', async () => {
  auth({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: 'x', access_token: 'y' }, last_refresh: '2026-12-01T00:00:00Z' });
  const dir = project({ schedules: [task({ prompt: '-x "q" $HOME', model: 'gpt-5-codex', effort: 'max', permissionMode: 'acceptEdits', verify: true })] });
  const e = new Engine(dir, { mode: 'test' });
  const { run, done } = e.runNow('t');
  assert.equal(run.agent, 'codex');
  assert.equal(run.sessionId, null); // Codex names its thread itself
  const r = await done;
  assert.equal(r.status, 'success', r.error);
  assert.equal(r.result, 'echo: -x "q" $HOME');
  assert.equal(r.sessionId, THREAD);
  assert.deepEqual(r.tokens, { input: 24763, output: 122, cacheRead: 24448 });
  assert.equal(r.costUsd, null); // Codex reports no cost
  assert.deepEqual(r.permissionDenials, ['shell']); // the declined command
  assert.deepEqual(r.billing, { apiKeySource: 'chatgpt', kind: 'subscription', label: 'ChatGPT plan', paid: false });
  assert.equal(r.hint, undefined); // Codex's stderr progress is not a note
  assert.equal(r.verifyCommand, fakeClaude);
  const l = lastLeg();
  assert.equal(l.stdin.startsWith('-x "q" $HOME'), true); // the prompt on stdin, never in argv
  assert.equal(l.cwd, dir);
  const ai = l.argv.indexOf('--add-dir'); // the outbox in ~/.domek-outbox is outside the project
  assert.ok(ai > 0 && l.argv[ai + 1].startsWith(projectOutboxPath(dir)), String(l.argv));
  assert.deepEqual(l.argv.filter((a, i, all) => a !== '--add-dir' && all[i - 1] !== '--add-dir'), ['exec', '--json', '--skip-git-repo-check', '-m', 'gpt-5-codex', '-c', 'model_reasoning_effort="xhigh"', '-']);
  for (const f of ['--full-auto', '--ask-for-approval', '--approve-for-me', 'resume', '-p', '--resume']) assert.ok(!l.argv.includes(f), f);
  const saved = listRuns(dir).find((x) => x.id === r.id);
  assert.equal(noSessionReason(saved), null);
  assert.equal(resumeCommand(saved), `cd ${dir} && ${fakeCodex} resume ${THREAD}`);
  // "Open session": codex resume <thread id>, agent kept
  const hub = { dirs: () => [dir], engines: new Map([[dir, e]]), onChange() {}, pending: () => false };
  const spec = sessionSpec(hub, dir, 'resume', r.id);
  assert.deepEqual(spec.argv, [fakeCodex, 'resume', THREAD]);
  assert.equal(spec.agent, 'codex');
  // the stream in the Claude shape
  const lines = transcriptLines(readStream(dir, r.id).events);
  assert.ok(lines.some((x) => x.kind === 'tool' && /bash -lc ls/.test(x.text)), JSON.stringify(lines));
  assert.ok(lines.some((x) => x.kind === 'toolResult' && /README\.md/.test(x.text)));
  assert.ok(lines.some((x) => x.kind === 'error' && /declined/.test(x.text)));
  assert.ok(lines.some((x) => x.kind === 'tool' && /notes\.md/.test(x.text)));
  assert.equal(lines.filter((x) => x.kind === 'text').length, 1);
  assert.ok(lines.some((x) => x.kind === 'result' && x.text.startsWith('end: success')));
  // usage: a ChatGPT plan run, tokens only
  const u = runUsage(saved, { readStreams: false });
  assert.equal(u.agent, 'codex');
  assert.equal(u.billing, 'plan');
  assert.equal(u.cost, null);
  assert.deepEqual(u.tokens, { input: 24763, output: 122, cacheRead: 24448 });
  // the verifier ran on (fake) Claude, never codex
  const v = await until(() => listRuns(dir).find((x) => x.id === r.id && x.verify?.state === 'done')?.verify);
  assert.equal(v.status, 'done');
  assert.match(v.summary, /confirmed by claude/);
  assert.equal(legs().length, 1);
  e.stop();
});

test('no sandbox / approval flags (Codex config.toml decides) except bypassPermissions; Claude model names are skipped; effort; resume goes after the flags', () => {
  const a = (permissionMode, extra = {}) => codexArgs({ permissionMode, ...extra });
  const base = ['exec', '--json', '--skip-git-repo-check'];
  // DECYZJE 2026-12-13: domek.sh does not impose a sandbox – no --sandbox / --ask-for-approval for any mode
  for (const m of ['auto', undefined, 'acceptEdits', 'dontAsk', 'plan', 'default']) {
    const argv = a(m);
    assert.deepEqual(argv, [...base, '-'], String(m));
    assert.ok(!argv.some((x) => /^--(sandbox|ask-for-approval|full-auto)$|^-[sa]$/.test(x)), String(m));
  }
  assert.deepEqual(a('bypassPermissions'), [...base, '--dangerously-bypass-approvals-and-sandbox', '-']);
  assert.deepEqual(a('auto', { model: 'sonnet' }), [...base, '-']);
  assert.deepEqual(a('auto', { model: 'claude-opus-4-5' }), [...base, '-']);
  assert.deepEqual(a('plan', { effort: 'low' }), [...base, '-c', 'model_reasoning_effort="low"', '-']);
  assert.deepEqual(codexArgs({ permissionMode: 'auto', sessionId: THREAD }, { resume: true, addDirs: ['/o'] }), [...base, '--add-dir', '/o', 'resume', THREAD, '-']);
  // resume without an id: a fresh start, never a bare `resume` (that would pick a session itself)
  assert.deepEqual(codexArgs({ permissionMode: 'auto' }, { resume: true }), [...base, '-']);
});

test('not signed in: turn.failed with a 401 → error with a sign-in hint; the thread id is kept', async () => {
  const dir = project({ schedules: [task({ prompt: 'NOAUTH' })] });
  const e = new Engine(dir, { mode: 'test' });
  const r = await e.runNow('t').done;
  assert.equal(r.status, 'error');
  assert.match(r.error, /401 Unauthorized/);
  assert.ok(r.error.includes(CODEX_LOGIN_HINT));
  assert.equal(r.hint, CODEX_LOGIN_HINT);
  assert.equal(r.sessionId, THREAD);
  // an error event and exit 1 without turn.failed: the run's error is Codex's message, not its stderr banner
  const dir2 = project({ schedules: [task({ prompt: 'ERRONLY' })] });
  const e2 = new Engine(dir2, { mode: 'test' });
  const r2 = await e2.runNow('t').done;
  assert.equal(r2.status, 'error');
  assert.equal(r2.error, 'model "nope" does not exist');
  assert.equal(r2.hint, undefined);
  e2.stop();
  e.stop();
});

test('codexHome: $CODEX_HOME, else ~/.codex', async () => {
  const { codexHome } = await import('../src/core/billing.js');
  assert.equal(codexHome({}), path.join(os.homedir(), '.codex'));
  assert.equal(codexHome({ CODEX_HOME: '/x/y' }), '/x/y');
});

test('timeoutMin stops a hung codex run; a missing codex says how to install it (not Claude)', async () => {
  const dir = project({ schedules: [task({ prompt: 'HANG', timeoutMin: 0.02 })] });
  const e = new Engine(dir, { mode: 'test' });
  const r = await e.runNow('t').done;
  assert.equal(r.status, 'error');
  assert.match(r.error, /timed out/);
  e.stop();
  // 191: a full path that does not exist – a bare "codex" is looked up on PATH and in Codex's install folders, and
  // `npm test` puts every parent's node_modules/.bin on PATH (a real codex there turned this into "installed at …")
  const gone = path.join(tmp, 'no-such-dir', 'codex');
  const h = missingRunHint({ agent: 'codex', error: `failed to start "${gone}": spawn ${gone} ENOENT` });
  assert.equal(h.agent, 'codex'); // 187 e2: Codex has an AGENT_SETUP entry – Install… in Agents
  assert.match(h.text, /OpenAI Codex/);
  assert.match(h.text, /npm install -g @openai\/codex/);
});

test('declared input: needs-input.json → waiting_input → answer → codex exec … resume <thread id> - with the answer on stdin', async () => {
  const sub = 'work';
  const dir = project({ schedules: [task({ prompt: 'ASK me', cwd: sub, inputs: [{ name: 'city' }] })] });
  fs.mkdirSync(path.join(dir, sub));
  const e = new Engine(dir, { mode: 'cli' });
  const hub = { dirs: () => [dir], engines: new Map([[dir, e]]), onChange() {} };
  const w = await e.runNow('t').done;
  assert.equal(w.status, 'waiting_input', w.error);
  assert.equal(w.sessionId, THREAD);
  const first = lastLeg();
  const outbox = path.join(projectOutboxPath(dir), w.id);
  assert.equal(first.outbox, outbox);
  assert.equal(first.cwd, path.join(dir, sub));
  assert.equal(first.argv[first.argv.indexOf('--add-dir') + 1], outbox);
  const [ask] = io.inboxItems({ projects: [dir] }).filter((i) => i.runId === w.id && i.type === 'input');
  assert.deepEqual(ioApi.answerInput(hub, w.id, ask.id, { text: 'Kraków' }), { ok: true, continued: true });
  const fin = await until(() => listRuns(dir).find((r) => r.id === w.id && r.status === 'success' && r.resumes === 1));
  const second = lastLeg();
  assert.deepEqual(second.argv.slice(-3), ['resume', THREAD, '-']);
  assert.match(second.stdin, /^Input city: Kraków\n\nContinue the task with this input\.$/);
  assert.equal(fin.sessionId, THREAD);
  assert.match(fin.result, /^echo: Input city: Kraków/);
  e.stop();
});

test('validation: "codex" is a task, session and main agent (free model names); no chat; review on Claude', () => {
  assert.ok(TASK_AGENTS.includes('codex'));
  assert.ok(AGENTS.includes('codex')); // 187 e2: live sessions and the main agent
  assert.ok(!CHAT_AGENTS.includes('codex'));
  assert.equal(reviewAgentFor('codex'), 'claude');
  assert.equal(mainAgentOf({ mainAgent: 'codex' }), 'codex');
  const schedules = normalize({ schedules: [task({ model: 'gpt-5-codex' }), task({ id: 'u', model: 'whatever-model' })] });
  for (const s of schedules) assert.equal(s.error, null, s.error);
  assert.equal(schedules[0].command, fakeCodex); // the Codex CLI (DOMEK_CODEX_BIN), not the project's claude
  assert.equal(schedules[0].claudeCommand, fakeClaude); // the verifier
  assert.equal(normalize({ schedules: [task({ agent: 'codexx' })] })[0].error.includes('unknown agent "codexx"'), true);
  assert.ok(FORM_OPTIONS.agent.includes('codex'));
  assert.equal(FORM_OPTIONS.agentLabels.codex, 'OpenAI Codex');
  assert.ok(agentList().some((a) => a.id === 'codex' && a.bin === 'codex' && a.tag === 'codex'));
  assert.equal(sessionAgentOk('codex'), true);
  assert.equal(sessionAgentOk('antigravity'), true);
  const dir = project({ schedules: [] });
  // a live session: plain interactive `codex` – no sandbox / approval flags (its config.toml decides)
  const p = sessionPlan(dir, 'codex');
  assert.equal(p.agent, 'codex');
  assert.deepEqual(p.argv, [fakeCodex]);
  assert.equal(p.run.sessionId, null);
  const a = adapterOf('codex');
  assert.equal(a.run.promptOnStdin, true);
  assert.deepEqual(a.continueArgs({ parts: ['codex'], run: { sessionId: THREAD } }), ['codex', 'resume', THREAD]);
  assert.deepEqual(a.wakeArgs({ parts: ['codex'], run: { sessionId: null } }), ['codex']); // nothing said yet: a fresh start
  assert.deepEqual(a.branch.args(THREAD), ['fork', THREAD]); // 185: `codex fork <id>`
  assert.deepEqual(a.continueArgs({ parts: ['codex'], run: { sessionId: null, parentSessionId: THREAD } }), ['codex', 'fork', THREAD]); // an unwritten branch forks again
  assert.deepEqual(a.live.firstPromptArgs('-plan it'), ['--', '-plan it']); // MCP start_session: `codex -- <prompt>`
});

test('stream parsing: tool items, MCP call, failed turn, top-level error, continue marker; tokens', () => {
  const cx = (o) => JSON.stringify(o);
  const dir = project({ schedules: [] });
  const id = '20261213-090000-t-abcd';
  {
    dataDir(dir);
    const p = runFile(dir, id, 'jsonl');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const lines = [
      { type: 'thread.started', thread_id: 'th-1' },
      { type: 'turn.started' },
      { type: 'item.updated', item: { id: 'i0', type: 'todo_list', items: [{ text: 'a', completed: false }] } },
      { type: 'item.completed', item: { id: 'i1', type: 'mcp_tool_call', server: 'docs', tool: 'search', arguments: { q: 'x' }, result: { content: [{ type: 'text', text: 'found' }] }, status: 'completed' } },
      { type: 'item.completed', item: { id: 'i2', type: 'mcp_tool_call', server: 'docs', tool: 'fetch', arguments: {}, error: { message: 'boom' }, status: 'failed' } },
      { type: 'item.completed', item: { id: 'i3', type: 'command_execution', command: 'false', aggregated_output: 'nope', exit_code: 1, status: 'failed' } },
      { type: 'error', message: 'stream disconnected – retrying' },
      { type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: 'partial' } },
      { type: 'turn.failed', error: { message: 'context window exceeded' } },
    ];
    fs.writeFileSync(p, lines.map(cx).join('\n') + '\n');
    let { events, result } = readStream(dir, id);
    assert.equal(result.subtype, 'error');
    assert.equal(result.error, 'context window exceeded');
    assert.equal(result.session_id, 'th-1');
    assert.equal(result.result, 'partial');
    assert.equal(result.agent, 'codex');
    const uses = events.flatMap((e) => (e.type === 'assistant' ? e.message.content.filter((c) => c.type === 'tool_use') : []));
    assert.deepEqual(uses.map((u) => u.name), ['mcp__docs__search', 'mcp__docs__fetch', 'shell']); // item.updated is not counted
    const results = events.flatMap((e) => (e.type === 'user' ? e.message.content.filter((c) => c.type === 'tool_result') : []));
    assert.deepEqual(results.map((x) => [x.content, x.is_error]), [['found', false], ['boom', true], ['exit code 1\nnope', true]]);
    const run = { status: 'running' };
    applyResult(run, result, 1);
    assert.equal(run.status, 'error');
    assert.equal(run.error, 'context window exceeded');
    assert.equal(run.sessionId, 'th-1');
    // a continuation: a new leg – no result until its turn ends; then its own
    fs.appendFileSync(p, cx({ type: 'user', ccsPrompt: true, zenobotContinue: true, message: { content: [{ type: 'text', text: 'go on' }] } }) + '\n' + cx({ type: 'thread.started', thread_id: 'th-1' }) + '\n' + cx({ type: 'turn.started' }) + '\n');
    ({ result } = readStream(dir, id));
    assert.equal(result, null);
    fs.appendFileSync(p, cx({ type: 'item.completed', item: { id: 'i9', type: 'agent_message', text: 'done now' } }) + '\n' + cx({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } }) + '\n');
    ({ result } = readStream(dir, id));
    assert.equal(result.subtype, 'success');
    assert.equal(result.result, 'done now');
    assert.equal(result.error, null);
    assert.deepEqual(result.usage, { input: 10, output: 3, cacheRead: 4 });
    assert.deepEqual(result.permission_denials, []);
    assert.equal(codexTokens({}), null);
    assert.deepEqual(codexTokens({ input_tokens: 5, cached_input_tokens: 9, output_tokens: 1 }), { input: 5, output: 1, cacheRead: 5 });
  }
});

test('billing: CODEX_API_KEY, auth.json (ChatGPT / API key / none) → plan or API; only presence of fields is read', () => {
  const env = { CODEX_HOME: codexHome };
  auth({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' });
  assert.deepEqual(codexBilling(env), { apiKeySource: 'apikey', kind: 'api-key', label: 'API key (codex login)', paid: true });
  auth({ OPENAI_API_KEY: 'sk-test' }); // an older auth.json without auth_mode
  assert.equal(codexBilling(env).kind, 'api-key');
  auth({ OPENAI_API_KEY: null, tokens: { access_token: 'x' } });
  assert.equal(codexBilling(env).kind, 'subscription');
  auth({ auth_mode: 'ChatGPT', tokens: {} });
  assert.equal(codexBilling(env).label, 'ChatGPT plan');
  auth({ OPENAI_API_KEY: 'sk', tokens: { a: 1 } }); // both, no mode: not guessed
  assert.equal(codexBilling(env), null);
  assert.equal(codexBilling({ ...env, CODEX_API_KEY: 'sk-env' }).label, 'API key (CODEX_API_KEY)');
  fs.rmSync(path.join(codexHome, 'auth.json'));
  assert.equal(codexBilling(env), null); // e.g. credentials in the keychain – unknown
  // the usage buckets
  assert.equal(billingClass({ agent: 'codex', billing: { kind: 'subscription' } }), 'plan');
  assert.equal(billingClass({ agent: 'codex', billing: { kind: 'api-key', paid: true } }), 'api');
  assert.equal(billingClass({ agent: 'codex' }), 'unknown');
});
