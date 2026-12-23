// 237: an agent that asks in its text ("…Zlecić to jako nowe zadanie (…)?") – the session showed "done" and nothing in
// the Inbox: a question was a "waiting" state only after ~2 min AND while nobody looked, so a user who had the terminal
// on screen (and answered after 2:08) never saw it as a decision. Now: a turn that asks is open at once and until it is
// answered (quiet – no notification – while fresh / seen). e1b: a small model (haiku) behind the heuristic for Claude
// Code – injected here, or a fake `claude` printing the `claude -p` JSON envelope. Never a real claude.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-asks-237-')));
const fake = path.join(tmp, 'fake-claude.sh');
// the fake claude: a `claude -p --output-format json` envelope whose result says it asks (cost for Diagnostics)
fs.writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\necho \'{"type":"result","is_error":false,"result":"{\\"asks\\": true, \\"kind\\": \\"decision\\", \\"question\\": \\"Which variant – A or B?\\"}","total_cost_usd":0.0012}\'\n');
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'no-hermes');
process.env.ZENOBLUE_INBOX_WAIT_MS = '60000'; // the real delay is 2 min: everything here happens "inside" it
process.env.ZENOBLUE_INBOX_POLL_MS = '50';

const { asksUser } = await import('../src/mcp/asks.js');
const approve = await import('../src/guards/approve.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject, updateGlobalConfig } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { createTermHost } = await import('../src/sessions/terminal.js');
const data = await import('../src/appdata.js');
const { createInboxEvents } = await import('../src/notify/inbox-events.js');
const { termsSig } = await import('../src/sessions/live-watch.js');
const am = await import('../src/notify/asks-model.js');

const hubs = [];
const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  for (const h of hubs) h.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// the end of the message from the user's report (task 237)
const QUESTION = 'Proponowana poprawka: sesja z żywym podagentem zostaje „working”. To osobna poprawka.\n\nZlecić to jako nowe zadanie (zacząć od sprawdzenia na prawdziwych plikach hooków, co się dzieje przy `Stop` z podagentem w tle)?';
// asks, but not in a way the heuristic sees (no "?", no request phrase)
const HIDDEN = 'Mam dwa warianty naprawy.\n\n- A: poprawka w hooku\n- B: poprawka w hoście\n\nOd Twojego wyboru zależy, który zrobię.';

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  return dir;
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 5000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
function fakePty() {
  const procs = [];
  return {
    procs,
    spawn(file, args) {
      const p = { pid: 910000 + procs.length, file, args, writes: [], exit: null, onData() {}, onExit(fn) { p.exit = fn; }, write(d) { p.writes.push(d); }, resize() {}, kill() { p.exit?.({ exitCode: 0, signal: 1 }); } };
      procs.push(p);
      return p;
    },
  };
}
function runHook(settingsFile, ev, stdin) {
  const cmd = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).hooks[ev][0].hooks[0].command;
  return new Promise((ok) => {
    const p = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'inherit'] });
    p.on('close', (code) => ok(code));
    p.stdin.end(JSON.stringify(stdin));
  });
}
function openClaude(opts = {}) {
  const dir = project();
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  const pty = fakePty();
  const host = createTermHost(pty, hub, opts);
  const a = host.open('page-1', () => {}, dir, 'session', 'claude', { cols: 80, rows: 24 });
  assert.equal(a.ok, true, a.error);
  const key = host.terms.info(a.id).approvals;
  const settingsFile = path.join(approve.approvalDir(key), 'settings.json');
  return { dir, hub, host, id: a.id, key, settingsFile, pty };
}

test('the heuristic reads the reported message as a question (the text was never the problem)', () => {
  assert.equal(asksUser(QUESTION), true);
  assert.equal(asksUser(HIDDEN), false, 'the case for the model');
});

test('reproduction: Claude ends its turn with a question while the terminal is on screen, within the 2 min → open at once (Active, Inbox), quiet; no notification; reply closes it', async () => {
  const t = openClaude({ asksModel: false });
  const inbox = () => data.inboxView(t.hub, t.host.terms.list());
  const state = () => data.activeView(t.hub, t.host.terms.list()).active.find((x) => x.pty === t.id)?.state;
  const events = createInboxEvents();
  events.observe(inbox().items); // baseline

  t.host.watch('page-1', t.id); // the user looks at the terminal
  await runHook(t.settingsFile, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'czy to działa?' });
  await runHook(t.settingsFile, 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: QUESTION });
  t.host.watch('page-1', t.id); // and still does
  assert.equal(approve.readTurn(t.key).text, QUESTION, 'the Stop hook delivered the text');

  // before 237: waiting === null here (fresh + watched) → Active "done", nothing in the Inbox
  const w = t.host.terms.list().find((x) => x.id === t.id).waiting;
  assert.ok(w, 'the terminal waits');
  assert.equal(w.asks, true);
  assert.equal(w.quiet, true);
  assert.equal(state(), 'waiting', 'Active: waiting for you, not done');
  const items = inbox().items.filter((i) => i.type === 'waiting');
  assert.equal(items.length, 1, 'an Inbox entry (⌘D reads the same list)');
  assert.equal(items[0].quiet, true);
  assert.match(items[0].text, /Zlecić to jako nowe zadanie/);
  assert.ok(inbox().count >= 1, 'counted');
  assert.deepEqual(events.observe(inbox().items), [], 'no notification while it is on screen / fresh');

  // the user answers in the terminal → closed
  await runHook(t.settingsFile, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'tak' });
  assert.equal(inbox().items.filter((i) => i.type === 'waiting').length, 0);
  assert.notEqual(state(), 'waiting');

  // asks again, then a background agent's result starts a turn WITHOUT a prompt (only its tool calls – PreToolUse):
  // the old question is not open while the agent works; its next Stop decides again
  await runHook(t.settingsFile, 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: QUESTION });
  assert.equal(inbox().items.filter((i) => i.type === 'waiting').length, 1);
  await sleep(5);
  await runHook(t.settingsFile, 'PreToolUse', { session_id: 's', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: t.dir });
  assert.equal(inbox().items.filter((i) => i.type === 'waiting').length, 0, 'a turn runs – no open question');
  assert.notEqual(state(), 'waiting');
  await runHook(t.settingsFile, 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: 'Podagent skończył. Wszystkie testy przechodzą.' });
  assert.equal(inbox().items.filter((i) => i.type === 'waiting').length, 0, 'its report asks nothing');
  t.pty.procs[0].kill();
});

test('inbox-events: a quiet item notifies only once it is not quiet any more (unseen past the wait)', () => {
  const ev = createInboxEvents();
  ev.observe([]);
  const item = { type: 'waiting', key: 'waiting:t1:2026', dir: '/x', source: { kind: 'terminal', pty: 't1' }, text: 'Merge?' };
  assert.equal(ev.observe([{ ...item, quiet: true }]).length, 0);
  assert.equal(ev.observe([item]).length, 1, 'now it notifies');
  assert.equal(ev.observe([item]).length, 0, 'once');
});

test('termsSig moves when the model turns a turn into a question (same since)', () => {
  const base = { id: 't1', dir: '/x', busy: false };
  const a = termsSig([{ ...base, waiting: { since: 's', asks: false } }]);
  const b = termsSig([{ ...base, waiting: { since: 's', asks: true } }]);
  const c = termsSig([{ ...base, waiting: { since: 's', asks: true, quiet: true } }]);
  assert.notEqual(a, b);
  assert.notEqual(b, c);
});

test('asks-model: one call per text (cache by hash, on disk), parallel limit, a failure counts as "no" and is not retried, stats', async () => {
  const file = path.join(tmp, 'am-1.json');
  const calls = [];
  let release;
  const gate = new Promise((ok) => (release = ok));
  const m = am.createAsksModel({
    file,
    enabled: () => true,
    maxParallel: 2,
    classify: async (text) => {
      calls.push(text);
      await gate;
      if (text.includes('broken')) throw Object.assign(new Error('no JSON'), { costUsd: 0.0005 });
      return { asks: text.includes('warianty'), question: 'A czy B?', costUsd: 0.001 };
    },
  });
  assert.equal(m.lookup(''), null, 'empty: never asked');
  assert.equal(m.lookup(HIDDEN), null, 'unknown yet');
  assert.equal(m.lookup(HIDDEN), null);
  assert.equal(m.lookup('broken text'), null);
  assert.equal(m.lookup('third text'), null, 'no free slot');
  await sleep(10);
  assert.equal(calls.length, 2, 'the same text once; at most 2 at a time');
  release();
  await until(() => m.pending() === 0, 2000, 'answers');
  assert.deepEqual(m.lookup(HIDDEN), { asks: true, question: 'A czy B?' });
  assert.deepEqual(m.lookup('broken text'), { asks: false, question: '' }, 'failure = no');
  assert.equal(calls.length, 2, 'cached – no new call');
  // another process (a new host) reads the file – no call
  const m2 = am.createAsksModel({ file, enabled: () => true, classify: async () => assert.fail('must not be called') });
  assert.deepEqual(m2.lookup(HIDDEN), { asks: true, question: 'A czy B?' });
  const disk = fs.readFileSync(file, 'utf8');
  assert.ok(!disk.includes('warianty'), 'no message text on disk');
  const st = am.asksModelStats({ file });
  assert.equal(st.today.calls, 2);
  assert.equal(st.today.errors, 1);
  assert.equal(st.today.costUsd, 0.0015);
  assert.equal(st.total.calls, 2);
  // off: no call at all
  const off = am.createAsksModel({ file: path.join(tmp, 'am-off.json'), enabled: () => false, classify: async () => assert.fail('off') });
  assert.equal(off.lookup('anything new'), null);
  assert.equal(off.pending(), 0);
});

test('asksModelEnabled: config "asksModel": false, DOMEK_NO_ASKS_MODEL=1, off under node --test unless DOMEK_ASKS_MODEL=1', () => {
  assert.equal(am.asksModelEnabled({ NODE_TEST_CONTEXT: 'child' }), false, 'a test never reaches claude by accident');
  assert.equal(am.asksModelEnabled({ NODE_TEST_CONTEXT: 'child', DOMEK_ASKS_MODEL: '1' }), true);
  assert.equal(am.asksModelEnabled({}), true, 'on by default');
  assert.equal(am.asksModelEnabled({ DOMEK_NO_ASKS_MODEL: '1' }), false);
  assert.equal(am.asksModelEnabled({ ZENOBLUE_ASKS_MODEL: '0' }), false);
  updateGlobalConfig((c) => {
    c.asksModel = false;
  });
  assert.equal(am.asksModelEnabled({}), false, 'Settings: off');
  updateGlobalConfig((c) => {
    delete c.asksModel;
  });
  assert.equal(am.asksModelEnabled({}), true);
});

test('classifyWithModel: `claude -p` (fake) envelope → asks, question, cost', async () => {
  const r = await am.classifyWithModel(HIDDEN);
  assert.deepEqual(r, { asks: true, question: 'Which variant – A or B?', costUsd: 0.0012 });
});

test('a Claude terminal: the heuristic says no, the model says it asks → Inbox entry with its question; the same text never asked twice, a heuristic question never asked', async () => {
  const calls = [];
  // 239: the model answers only once the test has looked – the host's own poll (every 50 ms here) may start the call
  // while the Stop hook's process is still closing, and an answer already in made "the heuristic alone" flaky
  let open;
  const gate = new Promise((ok) => (open = ok));
  const asksModel = am.createAsksModel({
    file: path.join(tmp, 'am-term.json'),
    enabled: () => true,
    classify: async (text) => {
      calls.push(text);
      await gate;
      return { asks: true, question: 'Który wariant – A czy B?', costUsd: 0.001 };
    },
  });
  const t = openClaude({ asksModel });
  const waiting = () => data.inboxView(t.hub, t.host.terms.list()).items.filter((i) => i.type === 'waiting');
  await runHook(t.settingsFile, 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: HIDDEN });
  assert.equal(waiting().length, 0, 'the heuristic alone: nothing');
  open();
  const it = await until(() => waiting()[0], 3000, 'the model’s answer');
  assert.equal(it.asked, 'Który wariant – A czy B?');
  assert.equal(it.quiet, true, 'fresh');
  for (let i = 0; i < 5; i++) t.host.terms.list();
  assert.equal(calls.length, 1, 'one call per turn');
  // a turn the heuristic already reads as a question never goes to the model
  await runHook(t.settingsFile, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'A' });
  await runHook(t.settingsFile, 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: QUESTION });
  t.host.terms.list();
  assert.equal(calls.length, 1);
  // a reply: answered – no model call for it any more
  await runHook(t.settingsFile, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'B' });
  await runHook(t.settingsFile, 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: 'Gotowe. Testy przechodzą.' });
  await until(() => (t.host.terms.list(), asksModel.pending() === 0 && calls.length === 2), 2000, 'the report classified once');
  t.host.terms.list();
  assert.equal(calls.length, 2);
  t.pty.procs[0].kill();
});
