// Google Antigravity (`agy`) live sessions (052 e2): the transcript parser (brain/<id>/.system_generated/logs/
// transcript.jsonl → Messages entries), the conversation id from agy's --log-file, a New session in a PTY of
// `domek serve` with a fake interactive agy (DOMEK_AGY_BIN) and a fake Antigravity home (DOMEK_AGY_HOME),
// Messages, the history entry, Continue (`agy --resume <id>`). Never the real agy / claude; temporary CCS_HOME.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-agy-sess-')));
const agyHome = path.join(tmp, 'agy-home');

// an interactive agy: prints its argv; the first typed line creates a conversation (log line + transcript), every
// line is a turn (user input, a run_command tool call with its result, an answer); "q" quits
const fakeAgy = path.join(tmp, 'fake-agy.mjs');
fs.writeFileSync(
  fakeAgy,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
const log = at('--log-file');
let conv = at('--resume');
let step = 0;
const home = process.env.ZENOBLUE_AGY_HOME;
const tr = () => path.join(home, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');
// agy's prompt history (every message sent, the first one of a conversation without its id)
const hist = path.join(home, 'history.jsonl');
fs.mkdirSync(home, { recursive: true });
fs.appendFileSync(hist, '');
const said = (display, withId) => fs.appendFileSync(hist, JSON.stringify({ display, timestamp: Date.now(), workspace: process.cwd(), ...(withId && conv ? { conversationId: conv } : {}) }) + '\\n');
if (conv && fs.existsSync(tr())) step = fs.readFileSync(tr(), 'utf8').trim().split('\\n').length;
if (log) fs.appendFileSync(log, 'I1204 23:30:59.171046      52 server.go:2986] Starting language server process\\n');
// raw before the banner: a key typed right after it is never cooked by the tty (\\r → \\n) and so never lost
process.stdin.setRawMode?.(true);
process.stdout.write('ARGV ' + JSON.stringify(a) + '\\r\\n');
const put = (o) => fs.appendFileSync(tr(), JSON.stringify({ step_index: step++, created_at: new Date().toISOString(), status: 'DONE', ...o }) + '\\n');
const turn = (text) => {
  said(text, true);
  if (!conv) {
    conv = randomUUID();
    fs.mkdirSync(path.dirname(tr()), { recursive: true });
    if (log) fs.appendFileSync(log, 'I1204 23:31:24.522645     718 server.go:1270] Created conversation ' + conv + ' (backend=BACKEND_TYPE_UNSPECIFIED)\\n');
  }
  // agy 1.5.x wraps what the user typed in system blocks
  put({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\\n' + text + '\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\nThe current local time is: 2026-12-05T10:00:00+01:00.\\n</ADDITIONAL_METADATA>\\n<USER_SETTINGS_CHANGE>\\nThe user switched the model to Gemini X.\\n</USER_SETTINGS_CHANGE>' });
  // "hang": the model is still answering (its step RUNNING) – the turn does not end
  if (text === 'hang') return put({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', model: 'gemini-x' });
  put({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-x', input_tokens: 100, output_tokens: 10, cache_read_tokens: 5, thinking: 'hidden', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('npm test'), WaitMsBeforeAsync: '500' } }] });
  put({ source: 'MODEL', type: 'GENERIC', content: 'all tests pass' });
  put({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-x', input_tokens: 120, output_tokens: 20, content: text === 'ask' ? 'Tests pass. Should I commit the changes?' : 'echo: ' + text });
};
const first = a.find((x) => x.startsWith('--prompt-interactive='));
if (first) turn(first.slice('--prompt-interactive='.length));
let buf = '';
// "perm" – a permission picker like agy 1.5.x draws it (cursor-up + erase redraws); arrows move, Enter picks, Esc cancels
let pick = -1;
const OPTS = ['Yes, run command', "Yes, and always allow in this conversation for\\r\\ncommands that start with 'gh'", 'No, cancel'];
const drawPick = (first) => process.stdout.write((first ? '' : '\\x1b[16A\\x1b[J') + '\\x1b[33;1mCommand\\x1b[m\\r\\n\\x1b[90m──────────\\x1b[m\\r\\n\\n\\x1b[37mReason: Merging a pull request lands\\x1b[m\\r\\n\\x1b[37mwork in the base branch.\\x1b[m\\r\\n\\x1b[37;1mRequesting permission for:\\x1b[m\\r\\n\\x1b[37m   gh pr merge 1 --repo acme/widgets\\x1b[m\\r\\n\\x1b[37m--squash\\x1b[m\\r\\n\\n\\x1b[1mRun this command?\\x1b[m\\r\\n' + OPTS.map((o, i) => (i === pick ? '\\x1b[94m> ' : '  ') + (i + 1) + '. ' + o + '\\x1b[m\\r\\n').join('') + '\\n  \\x1b[94;1m↑/↓\\x1b[90;22m Navigate · tab Amend\\x1b[m\\r\\n\\x1b[90mesc to cancel\\x1b[m   auto · Gemini X\\r');
process.stdin.setRawMode?.(true);
process.stdin.on('data', (b) => {
  if (pick >= 0) {
    const k = String(b);
    if (k === '\\x1b[B') pick = Math.min(OPTS.length - 1, pick + 1);
    else if (k === '\\x1b[A') pick = Math.max(0, pick - 1);
    if (k === '\\x1b[B' || k === '\\x1b[A') return drawPick(false);
    if (k === '\\r' || k === '\\x1b') {
      process.stdout.write('\\x1b[16A\\x1b[J' + (k === '\\r' ? 'PICKED ' + (pick + 1) : 'CANCELLED') + '\\r\\n');
      pick = -1;
    }
    return;
  }
  buf += String(b);
  let i;
  while ((i = buf.search(/[\\r]/)) >= 0) {
    const cmd = buf.slice(0, i).replace(/\\x1b\\[20[01]~/g, '').trim();
    buf = buf.slice(i + 1);
    if (cmd === 'q') process.exit(0);
    // a message agy took (its history has it) but whose conversation its log never named
    if (cmd === 'lost') {
      said(cmd, false);
      continue;
    }
    if (cmd === 'perm') {
      // the model's tool call is in the transcript (DONE, no result) – the permission shows on the screen only
      put({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\\nmerge it\\n</USER_REQUEST>' });
      put({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-x', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('gh pr merge 1 --repo acme/widgets --squash'), toolSummary: '"Merge"' } }] });
      pick = 0;
      drawPick(true);
      buf = '';
      return;
    }
    if (cmd) turn(cmd);
  }
});
`,
);
fs.chmodSync(fakeAgy, 0o755);
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 'fake summary', steps: [], files: [], todo: [] } })));
`,
);
fs.chmodSync(fakeClaude, 0o755);

Object.assign(process.env, {
  CCS_CLAUDE_BIN: fakeClaude,
  ZENOBLUE_AGY_BIN: fakeAgy,
  ZENOBLUE_AGY_HOME: agyHome,
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
  HERMES_HOME: path.join(tmp, 'no-hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
  SHELL: '/bin/sh',
  // a finished turn waits for you at once; agy's transcript looked at often
  ZENOBLUE_INBOX_WAIT_MS: '0',
  ZENOBLUE_INBOX_POLL_MS: '100',
});
delete process.env.CCS_NO_PTY;
delete process.env.CCS_TERMINAL_IDLE_MS;

const live = await import('../src/agents/antigravity-live.js');
const { chatEntries } = await import('../src/sessions/chat.js');
const { loadPty, messagesSource, createTermHost } = await import('../src/sessions/terminal.js');
const { saveConfig } = await import('../src/core/config.js');
const { listRuns, runFile } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');
const appdata = await import('../src/appdata.js');

const keep = setInterval(() => {}, 1000); // agent processes are unref'd – hold the event loop
const servers = [];
after(async () => {
  clearInterval(keep);
  for (const s of servers) await s.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const TOKEN = 'agy-session-token-1234567890abcdef';
const skip = loadPty() ? false : 'node-pty not available';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
// the upper bound of every wait (it ends as soon as the condition holds): on a loaded machine starting a process alone takes > 8 s
const LIMIT = 60_000;
async function until(fn, ms = LIMIT, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(40);
  }
}

const step = (o) => JSON.stringify({ step_index: 0, status: 'DONE', created_at: '2026-12-04T22:24:54Z', ...o });

test('transcript.jsonl → Messages entries: tool calls paired in order, errors, a running tool, tokens, hidden thinking', () => {
  const text = [
    step({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'read the readme' }),
    step({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-3', input_tokens: 10, output_tokens: 2, cache_read_tokens: 1, thinking: 'secret', tool_calls: [{ name: 'read_file', args: { Path: '"/x/README.md"' } }, { name: 'run_command', args: { CommandLine: '"rm -rf x"', toolSummary: '"remove"' } }] }),
    step({ step_index: 2, source: 'MODEL', type: 'GENERIC', content: '# readme' }),
    step({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'ERROR', error: 'denied' }),
    step({ step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'system note' }),
    step({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 5, output_tokens: 3, content: 'It says hello.' }),
    'not json',
    step({ step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'now test' }),
    step({ step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }] }),
    step({ step_index: 8, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'running…' }),
  ].join('\n');
  // a RUNNING result takes its own call: the next result belongs to the next call
  const r2 = chatEntries(
    live.fromAntigravitySteps([
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'go' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'a', args: {} }, { name: 'b', args: {} }] },
      { type: 'GENERIC', source: 'MODEL', status: 'RUNNING', content: '…' },
      { type: 'GENERIC', source: 'MODEL', status: 'ERROR', content: 'b failed' },
    ]).events,
  );
  assert.deepEqual(r2.filter((e) => e.type === 'tool').map((e) => [e.name, e.ok]), [['a', null], ['b', false]]);
  const t = live.fromAntigravitySteps(live.parseSteps(text));
  assert.deepEqual(t.prompts, ['read the readme', 'now test']);
  assert.equal(t.model, 'gemini-3');
  assert.deepEqual(t.tokens, { input: 15, output: 5, cacheRead: 1 });
  assert.equal(t.waiting, false);
  const e = chatEntries(t.events);
  assert.deepEqual(
    e.map((x) => [x.role || x.type, x.text || x.name, x.summary ?? null, x.ok ?? null]),
    [
      ['user', 'read the readme', null, null],
      ['tool', 'read_file', '/x/README.md', true],
      ['tool', 'run_command', 'rm -rf x', false],
      ['assistant', 'It says hello.', null, null],
      ['user', 'now test', null, null],
      ['tool', 'run_command', 'npm test', null], // still running: no result yet
    ],
  );
  assert.ok(!JSON.stringify(e).includes('secret'), 'thinking is never shown');
  assert.ok(!JSON.stringify(e).includes('system note'));
  // a step that waits for the terminal → waiting (Messages: a note "answer in the terminal")
  assert.equal(live.fromAntigravitySteps([{ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'WAITING_FOR_USER', tool_calls: [{ name: 'run_command', args: {} }] }]).waiting, true);
  assert.deepEqual(live.agyToolInput({ CommandLine: '"ls"', WaitMsBeforeAsync: '500', Bad: '{' }), { command: 'ls', WaitMsBeforeAsync: 500, Bad: '{' });
});

// the shape of a real agy 1.5.x USER_INPUT (own texts)
const wrapped = (text, extra = '<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-05T10:00:00+01:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed the model to Gemini 4 Neon (High).\n</USER_SETTINGS_CHANGE>') => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n${extra}`;

test('066: the user text of a USER_INPUT – USER_REQUEST only, system blocks dropped, without USER_REQUEST the rest', () => {
  assert.equal(live.agyUserText(wrapped('Hi, how are you?')), 'Hi, how are you?');
  assert.equal(live.agyUserText(wrapped('line one\n\nline <b>two</b> & <3')), 'line one\n\nline <b>two</b> & <3');
  // no USER_REQUEST: the known blocks (and any other <UPPER_CASE> block) removed, the rest kept
  assert.equal(live.agyUserText('<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>\nplain text <NOT_CLOSED> stays\n<SOME_NEW_BLOCK attr>x</SOME_NEW_BLOCK>'), 'plain text <NOT_CLOSED> stays\n<SOME_NEW_BLOCK attr>x</SOME_NEW_BLOCK>');
  assert.equal(live.agyUserText('<ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>\n<OTHER_THING>\nx\n</OTHER_THING>\nfix it'), 'fix it');
  assert.equal(live.agyUserText('just text'), 'just text');
  // only system blocks / an empty request → nothing of the user's
  assert.equal(live.agyUserText('<USER_SETTINGS_CHANGE>model</USER_SETTINGS_CHANGE>'), '');
  assert.equal(live.agyUserText('<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>'), '');
  // a truncated step: an unclosed USER_REQUEST runs to the end
  assert.equal(live.agyUserText('<USER_REQUEST>\nlong text cut'), 'long text cut');
  assert.equal(live.agyUserText(null), '');
  // the parser: bubbles, prompts, the first prompt (title) – a settings-only input is skipped
  const steps = [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '<USER_SETTINGS_CHANGE>\nThe user changed the model.\n</USER_SETTINGS_CHANGE>' },
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: wrapped('Hello, what is new?') },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'gemini-4-neon-high', content: 'Not much.' },
  ];
  const t = live.fromAntigravitySteps(steps);
  assert.deepEqual(t.prompts, ['Hello, what is new?']);
  assert.deepEqual(chatEntries(t.events).map((e) => [e.role, e.text]), [['user', 'Hello, what is new?'], ['assistant', 'Not much.']]);
  assert.ok(!JSON.stringify(t.events).includes('ADDITIONAL_METADATA'));
  const id = 'abcdabcd-1111-4222-8333-444455556666';
  const p = live.transcriptPathOf(id, agyHome);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  assert.equal(live.antigravityFirstPrompt(id), 'Hello, what is new?');
  // the model as a name (the id stays in the entry)
  assert.equal(t.model, 'gemini-4-neon-high');
  assert.equal(live.agyModelLabel('gemini-4-neon-high'), 'Gemini 4 Neon (High)');
  assert.equal(live.agyModelLabel('claude-sonnet-4-5'), 'Claude Sonnet 4.5');
  assert.equal(live.agyModelLabel('gemini-x'), 'Gemini X');
  assert.equal(live.agyModelLabel(''), '');
  assert.equal(live.agyModelLabel('odd model/id'), 'odd model/id');
});

test('066: the state of a turn from its steps – RUNNING / tool calls / results → working, DONE answer → done, WAITING → waiting', () => {
  const u = { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: wrapped('go') };
  const ans = (o) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', ...o });
  const S = (...steps) => live.agyTurnState(steps);
  assert.deepEqual(S(), { state: 'none', text: '' });
  assert.equal(S(u).state, 'working'); // the model answers next
  assert.equal(S(u, ans({ status: 'RUNNING' })).state, 'working'); // generating
  assert.equal(S(u, ans({ tool_calls: [{ name: 'run_command', args: {} }] })).state, 'working'); // its tools run next
  assert.equal(S(u, ans({ tool_calls: [{ name: 'x', args: {} }] }), { type: 'GENERIC', source: 'MODEL', status: 'DONE', content: 'ok' }).state, 'working');
  assert.equal(S(u, ans({ tool_calls: [{ name: 'x', args: {} }] }), { type: 'GENERIC', source: 'MODEL', status: 'RUNNING' }).state, 'working');
  // a finished answer ends the turn (a system note after it changes nothing); its text is the last model text of the turn
  assert.deepEqual(S(u, ans({ content: 'Done. Should I push?' }), { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', content: 'x' }), { state: 'done', text: 'Done. Should I push?' });
  assert.deepEqual(S(u, ans({ content: 'Checking.', tool_calls: [{ name: 'x', args: {} }] }), { type: 'GENERIC', source: 'MODEL', status: 'DONE' }, ans({ content: '' })), { state: 'done', text: 'Checking.' });
  assert.equal(S(u, ans({ status: 'ERROR', tool_calls: [{ name: 'x', args: {} }] })).state, 'done');
  assert.equal(S(u, ans({ status: 'WAITING_FOR_USER', tool_calls: [{ name: 'x', args: {} }] })).state, 'waiting');
  // the parser carries it
  const t = live.fromAntigravitySteps([u, ans({ content: 'hi' })]);
  assert.equal(t.turn.state, 'done');
  assert.equal(t.waiting, false);
});

test('066: live state of a conversation – a new one counts from nothing, a resumed one from its state at start; stale turns are not working', () => {
  const id = 'feedface-1111-4222-8333-444455556666';
  const p = live.transcriptPathOf(id, agyHome);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const line = (o) => JSON.stringify({ status: 'DONE', ...o }) + '\n';
  fs.writeFileSync(p, line({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: wrapped('first') }) + line({ type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-4-neon-high', content: 'answer one' }));
  // resumed (agyResumeId = its id): the old answer is not a new turn
  const resumed = { agent: 'antigravity', sessionId: id, agyResumeId: id };
  let r = live.antigravityLiveTurn(resumed);
  assert.equal(r.moved, false);
  assert.equal(r.busy, false);
  // new (the id came after the start): the answer already written counts
  const fresh = { agent: 'antigravity', sessionId: id, agyResumeId: null };
  r = live.antigravityLiveTurn(fresh);
  assert.equal(r.moved, true);
  assert.deepEqual(r.turn, { state: 'done', text: 'answer one' });
  const m = live.antigravitySessionMessages(fresh, 0);
  assert.equal(m.working, false);
  assert.equal(m.model, 'Gemini 4 Neon (High)');
  assert.equal(m.modelId, 'gemini-4-neon-high');
  assert.deepEqual(m.entries.map((e) => e.text), ['first', 'answer one']);
  // the next message is being answered → working (Messages and the live state)
  fs.appendFileSync(p, line({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: wrapped('second') }) + line({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'RUNNING' }));
  assert.equal(live.antigravitySessionMessages(resumed, 0).working, true);
  r = live.antigravityLiveTurn(resumed);
  assert.equal(r.moved, true);
  assert.equal(r.busy, true);
  // a turn left "running" long ago (agy stopped mid-turn) with a quiet terminal is not working
  const old = (Date.now() - live.AGY_STALE_MS - 60_000) / 1000;
  fs.utimesSync(p, old, old);
  assert.equal(live.antigravityLiveTurn(resumed).busy, false);
  assert.equal(live.antigravitySessionMessages(resumed, 0).working, false);
});

test('066: Active – a finished agy turn is idle even while its screen redraws; a permission wait asks by itself', async () => {
  const { dir, hub } = await setup();
  const base = { id: 't-agy-1', dir, runId: null, agent: 'antigravity', title: 'agy', startedAt: Date.now() - 60_000, lastAt: Date.now() };
  const st = (x) => appdata.activeView(hub, [{ ...base, ...x }]).active.find((a) => a.pty === base.id).state;
  assert.equal(st({ busy: false }), 'idle', 'fresh PTY output, but the transcript says done');
  assert.equal(st({ busy: true, lastAt: Date.now() - 60_000 }), 'working');
  assert.equal(st({}), 'working', 'no transcript state yet: the PTY output decides (as before)');
  const { waitingState } = await import('../src/notify/inbox-wait.js');
  const at = Date.now() - 1000;
  assert.equal(waitingState({ at, text: live.AGY_WAITING_NOTE, asks: true }, { waitMs: 0 }).asks, true);
  assert.equal(waitingState({ at, text: 'Done.' }, { waitMs: 0 }).asks, false);
});

test('the conversation id: the last "Created conversation" of its own log only (never a presence lock); source "antigravity"', () => {
  const log = path.join(tmp, 'x.agylog');
  assert.equal(live.conversationFromLog(log), null);
  fs.writeFileSync(log, 'I1204 server.go:2986] Starting\n');
  assert.equal(live.conversationFromLog(log), null);
  const a = '11111111-2222-4333-8444-555555555555';
  const b = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  fs.appendFileSync(log, `I1204 server.go:1270] Created conversation ${a} (backend=X)\nI1204 server.go:1270] Created conversation ${b} (backend=X)\n`);
  assert.equal(live.conversationFromLog(log), b);
  // a fresh lock of another agy (its own terminal, a headless run) never binds a PTY whose log names nothing yet
  fs.mkdirSync(path.join(agyHome, 'presence'), { recursive: true });
  fs.writeFileSync(path.join(agyHome, 'presence', `${a}.lock`), '');
  const quiet = path.join(tmp, 'quiet.agylog');
  fs.writeFileSync(quiet, 'I1204 server.go:2986] Starting\n');
  const other = { agent: 'antigravity', logPath: quiet, startedAt: Date.now() - 1000 };
  assert.equal(live.liveAgyConversation(other), null);
  assert.equal(live.antigravitySessionMessages(other, 0).source, 'none');
  fs.rmSync(path.join(agyHome, 'presence'), { recursive: true });
  const info = { agent: 'antigravity', logPath: log, startedAt: Date.now() };
  let found = null;
  info.onConversation = (id) => (found = id);
  assert.equal(live.liveAgyConversation(info), b);
  assert.equal(info.sessionId, b);
  assert.equal(found, b);
  assert.equal(messagesSource({ agent: 'antigravity' }), 'antigravity');
  // before the first message: no conversation yet → a readable reason
  const none = live.antigravitySessionMessages({ agent: 'antigravity', logPath: path.join(tmp, 'none.agylog'), startedAt: Date.now() }, 0);
  assert.equal(none.source, 'none');
  assert.match(none.reason, /first message/);
});

async function setup() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  servers.push(srv);
  return { dir, srv, hub };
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
    return until(() => msgs.find((m) => m.t === 'reply' && m.req === r)?.result, LIMIT, `reply to ${t}`);
  };
  return { call, send: (m) => ws.send(JSON.stringify(m)), text: (id) => out.get(id) || '', exited: (id) => msgs.find((m) => m.t === 'pty:exit' && m.args[0] === id), close: () => ws.close() };
}

test('New session on Antigravity: --log-file, Messages from its transcript, the entry learns the conversation, Continue = agy --resume', { skip }, async () => {
  const { dir, srv, hub } = await setup();
  const p = await page(srv);
  // the New session picker lists it
  assert.ok(appdata.sessionAgentInfo(hub, dir).agents.some((a) => a.id === 'antigravity' && a.found));
  const r = await p.call('pty:open', [dir, 'session', 'antigravity', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.messages, 'antigravity');
  await until(() => p.text(r.id).includes('ARGV'), LIMIT, 'agy started');
  const argv = JSON.parse(p.text(r.id).match(/ARGV (\[.*?\])/)[1]);
  assert.deepEqual(argv, ['--log-file', runFile(dir, r.runId, 'agylog')]);
  const before = await p.call('pty:messages', [], { id: r.id, since: 0 });
  assert.equal(before.source, 'none');
  // Send in Messages = the text typed into its terminal
  p.send({ t: 'pty:write', id: r.id, d: 'fix the readme\r' });
  const m = await until(async () => {
    const x = await p.call('pty:messages', [], { id: r.id, since: 0 });
    return x?.source === 'antigravity' && x.entries.some((e) => e.role === 'assistant') && x;
  }, LIMIT, 'messages');
  assert.deepEqual(
    m.entries.map((e) => [e.role || e.type, e.text || e.summary]),
    [
      ['user', 'fix the readme'],
      ['tool', 'npm test'],
      ['assistant', 'echo: fix the readme'],
    ],
  );
  assert.equal(m.model, 'Gemini X'); // the model as a name
  assert.ok(!JSON.stringify(m.entries).includes('USER_REQUEST'), 'no system blocks in the bubbles');
  // the running entry knows its conversation (poll / Messages) → the live title is its first message
  const sid = m.sessionId;
  await until(() => listRuns(dir).find((x) => x.id === r.runId)?.sessionId === sid, LIMIT, 'entry sessionId');
  const act = appdata.activeView(hub, [{ id: r.id, dir, runId: r.runId, agent: 'antigravity', title: 'New session · 10:00', startedAt: Date.now(), lastAt: Date.now() }]);
  const row = act.active.find((x) => x.pty === r.id);
  assert.equal(row.agent, 'antigravity');
  assert.equal(row.title, 'fix the readme');
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), LIMIT, 'exit');
  const done = await until(() => {
    const x = listRuns(dir).find((y) => y.id === r.runId);
    return x?.status !== 'running' && x?.recap?.state === 'done' && x;
  }, LIMIT, 'closed entry');
  assert.equal(done.status, 'success');
  assert.equal(done.agent, 'antigravity');
  assert.equal(done.sessionId, sid);
  assert.equal(done.prompt, 'fix the readme');
  assert.equal(done.model, 'gemini-x');
  assert.deepEqual(done.tokens, { input: 220, output: 30, cacheRead: 5 });
  assert.ok(!fs.existsSync(runFile(dir, r.runId, 'agylog')), 'the log is removed');
  assert.ok(fs.readFileSync(runFile(dir, r.runId, 'jsonl'), 'utf8').includes('echo: fix the readme'));

  // Continue: agy --resume <conversation>, the same entry, Messages shows the conversation so far
  const c = await p.call('pty:open', [dir, 'continue', r.runId, { cols: 80, rows: 24 }]);
  assert.equal(c.ok, true, c.error);
  assert.equal(c.runId, r.runId);
  assert.equal(c.messages, 'antigravity');
  await until(() => p.text(c.id).includes('ARGV'), LIMIT, 'resumed');
  assert.deepEqual(JSON.parse(p.text(c.id).match(/ARGV (\[.*?\])/)[1]), ['--resume', sid]);
  const cm = await p.call('pty:messages', [], { id: c.id, since: 0 });
  assert.equal(cm.source, 'antigravity');
  assert.ok(cm.entries.some((e) => e.text === 'fix the readme'));
  assert.equal(cm.working, false, 'nothing moved since this terminal started');
  p.send({ t: 'pty:write', id: c.id, d: 'q\r' });
  await until(() => p.exited(c.id), LIMIT, 'exit 2');
  p.close();
});

test('an Antigravity session without a message is dropped; the MCP first prompt goes in --prompt-interactive', { skip }, async (t) => {
  const { dir, srv, hub } = await setup();
  const p = await page(srv);
  const r = await p.call('pty:open', [dir, 'session', 'antigravity', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), LIMIT, 'agy started');
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), LIMIT, 'exit');
  await until(() => !listRuns(dir).some((x) => x.id === r.runId), LIMIT, 'empty session dropped');
  // 040 e3 start_session with agent "antigravity" (the serve's local socket calls termHost.startMcp)
  const host = createTermHost(loadPty(), hub);
  t.after(() => host.killAll()); // a failed assertion must not leave its PTY alive: the file would never end
  const s = host.startMcp({ dir, agent: 'antigravity', prompt: '-plan the trip' });
  assert.equal(s.ok, true, s.error);
  const run = await until(() => listRuns(dir).find((x) => x.id === s.runId && x.sessionId), LIMIT, 'conversation of the MCP session');
  assert.equal(run.via, 'mcp');
  // agy names the conversation in its log before the transcript has the first message: wait for the message itself
  assert.equal(await until(() => live.antigravityFirstPrompt(run.sessionId), LIMIT, 'first message in the transcript'), '-plan the trip');
  host.terms.write(s.id, 'q\r');
  await until(() => !host.list().some((t) => t.id === s.id), LIMIT, 'mcp session ended');
  p.close();
});

test('108: an Antigravity session whose conversation was not found is kept with a note – a message was sent, or agy’s history is unreadable', { skip }, async () => {
  const { dir, srv } = await setup();
  const p = await page(srv);
  // a message agy took (history.jsonl) but its log never named a conversation → kept, with a note
  const r = await p.call('pty:open', [dir, 'session', 'antigravity', { cols: 80, rows: 24 }]);
  assert.equal(r.ok, true, r.error);
  await until(() => p.text(r.id).includes('ARGV'), LIMIT, 'agy started');
  p.send({ t: 'pty:write', id: r.id, d: 'lost\r' });
  await until(() => fs.readFileSync(path.join(agyHome, 'history.jsonl'), 'utf8').includes('"lost"'), LIMIT, 'history line');
  p.send({ t: 'pty:write', id: r.id, d: 'q\r' });
  await until(() => p.exited(r.id), LIMIT, 'exit');
  const kept = await until(() => listRuns(dir).find((x) => x.id === r.runId && x.status !== 'running'), LIMIT, 'closed entry');
  assert.equal(kept.agent, 'antigravity');
  assert.match(kept.recap.summary, /^no transcript – Antigravity's prompt history has a message from this folder while this session was open, but its log named no conversation/);
  // a history in a shape this version does not know (a newer agy) = unknown, not "nothing asked"
  const h2 = path.join(tmp, 'agy-home-other');
  fs.mkdirSync(h2, { recursive: true });
  fs.writeFileSync(path.join(h2, 'history.jsonl'), '{"text":"hi","when":"2026-12-07"}\n');
  assert.equal(live.agyPromptsIn([dir], 0, Date.now(), h2), null);
  fs.writeFileSync(path.join(h2, 'history.jsonl'), '');
  assert.deepEqual(live.agyPromptsIn([dir], 0, Date.now(), h2), []);
  // agy's history cannot be read (removed after the start) → nobody can tell whether it was empty → kept
  const r2 = await p.call('pty:open', [dir, 'session', 'antigravity', { cols: 80, rows: 24 }]);
  assert.equal(r2.ok, true, r2.error);
  await until(() => p.text(r2.id).includes('ARGV'), LIMIT, 'agy started 2');
  fs.rmSync(path.join(agyHome, 'history.jsonl'), { force: true });
  p.send({ t: 'pty:write', id: r2.id, d: 'q\r' });
  await until(() => p.exited(r2.id), LIMIT, 'exit 2');
  const kept2 = await until(() => listRuns(dir).find((x) => x.id === r2.runId && x.status !== 'running'), LIMIT, 'closed entry 2');
  assert.match(kept2.recap.summary, /prompt history could not be read/);
  p.close();
});

test('066: a live Antigravity in Active – working while its answer runs, then waiting for you (in the Inbox: a question or a finished session); clean title', { skip }, async (t) => {
  const { dir, hub } = await setup();
  const host = createTermHost(loadPty(), hub);
  t.after(() => host.killAll()); // a failed assertion must not leave its PTY alive: the file would never end
  const s = host.startMcp({ dir, agent: 'antigravity', prompt: 'hang' });
  assert.equal(s.ok, true, s.error);
  const row = () => host.list().find((t) => t.id === s.id);
  const active = () => appdata.activeView(hub, host.terms.list()).active.find((x) => x.pty === s.id);
  // the model is still answering (RUNNING): working, even with a quiet terminal
  await until(() => row()?.busy === true, LIMIT, 'busy from the transcript');
  assert.equal(active().state, 'working');
  assert.equal(active().title, 'hang', 'the title is the user text, not <USER_REQUEST>…');
  assert.equal(row().waiting, null);
  // an answer that asks → not busy, waiting for you, an Inbox entry with its text
  host.terms.write(s.id, 'ask\r');
  const w = await until(() => row()?.busy === false && row().waiting?.asks === true && row(), LIMIT, 'waiting with a question');
  assert.match(w.waiting.text, /commit/);
  assert.equal(active().state, 'waiting');
  const item = appdata.inboxView(hub, host.terms.list()).items.find((i) => i.source?.pty === s.id);
  assert.equal(item?.type, 'waiting');
  assert.equal(item.source.agent, 'antigravity');
  // an answer that asks nothing → "waiting for you" in Active and a finished session in the Inbox (248)
  host.terms.write(s.id, 'thanks\r');
  await until(() => row()?.waiting && row().waiting.asks === false && /echo: thanks/.test(row().waiting.text), LIMIT, 'a plain answer');
  assert.equal(active().state, 'waiting');
  assert.deepEqual(appdata.inboxView(hub, host.terms.list()).items.filter((i) => i.source?.pty === s.id).map((i) => i.type), ['unseen']);
  host.terms.write(s.id, 'q\r');
  await until(() => !host.list().some((t) => t.id === s.id), LIMIT, 'session ended');
});

test('080: an agy permission picker on its screen → question card (Messages, Inbox, not working); the answer = arrows + Enter, checked against the screen', { skip }, async (t) => {
  const { dir, hub } = await setup();
  const host = createTermHost(loadPty(), hub);
  t.after(() => host.killAll()); // a failed assertion must not leave its PTY alive: the file would never end
  const s = host.startMcp({ dir, agent: 'antigravity', prompt: 'hello' });
  assert.equal(s.ok, true, s.error);
  const row = () => host.list().find((t) => t.id === s.id);
  await until(() => row()?.waiting, LIMIT, 'first turn done');
  host.terms.write(s.id, 'perm\r');
  const q = (await until(() => row()?.question?.agy && row(), LIMIT, 'the picker as a question')).question;
  assert.equal(q.agy.header, 'Command');
  assert.equal(q.agy.title, 'Run this command?');
  assert.equal(q.agy.reason, 'Merging a pull request lands work in the base branch.');
  assert.equal(q.agy.command, 'gh pr merge 1 --repo acme/widgets --squash', 'the exact command of the transcript');
  assert.deepEqual(q.questions[0].choices, ['Yes, run command', "Yes, and always allow in this conversation for commands that start with 'gh'", 'No, cancel']);
  assert.equal(row().busy, false, 'waits for the user, not working');
  assert.equal(appdata.activeView(hub, host.terms.list()).active.find((x) => x.pty === s.id).state, 'waiting');
  const item = appdata.inboxView(hub, host.terms.list()).items.find((i) => i.source?.pty === s.id);
  assert.equal(item?.type, 'question');
  assert.equal(item.question.id, q.id);
  const m = await host.messagesOf(s.id, 0);
  assert.equal(m.question?.id, q.id);
  assert.equal(m.working, false);
  // a reply while it asks would type into its menu
  assert.match(host.terms.reply(s.id, 'hi').error, /Antigravity waits/);
  // a stale card is refused
  assert.match(host.answer(s.id, 'agy-000000000000', [{ pick: 0 }]).error, /no longer open/);
  // option 3 = two arrows down from the highlighted one, then Enter
  assert.equal(host.answer(s.id, q.id, [{ pick: 2 }]).ok, true);
  await until(() => host.terms.tail(s.id).includes('PICKED 3'), LIMIT, 'picked 3');
  assert.equal(host.terms.agyQuestionOf(s.id), null, 'the picker left the screen');
  assert.ok(!row()?.question);
  // the same question again (the answered one left the screen in between) – Cancel = Esc
  host.terms.write(s.id, 'perm\r');
  const q2 = (await until(() => row()?.question?.agy && row(), LIMIT, 'the picker again')).question;
  assert.equal(q2.id, q.id);
  assert.equal(host.answer(s.id, q2.id, [{ pick: 'cancel' }]).ok, true);
  await until(() => host.terms.tail(s.id).includes('CANCELLED'), LIMIT, 'cancelled');
  host.terms.write(s.id, 'q\r');
  await until(() => !host.list().some((t) => t.id === s.id), LIMIT, 'session ended');
});
