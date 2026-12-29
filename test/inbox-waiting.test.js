// Inbox "waits for you" (045): a live Claude / Hermes session that finished its turn while nobody looked shows in the
// Inbox after a delay (short here: DOMEK_INBOX_WAIT_MS), with the end of its answer, a reply that goes to its PTY
// (refused while a permission question is open) and Open; it leaves the Inbox when the session is watched, answered,
// a new turn starts or it ends. Hermes's clarify question is a card at once, answered with its panel's keys.
// Claude's signal = its Stop / UserPromptSubmit / Notification(idle_prompt) hooks (src/approve-hook.js, run here as a
// real process with the documented stdin); Hermes's = its state.db (a fake look here). Fake node-pty, fake `claude`
// path (never run), temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-inbox-wait-')));
const fake = path.join(tmp, 'fake-claude.sh');
fs.writeFileSync(fake, '#!/bin/sh\nexit 0\n');
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'no-hermes');
process.env.ZENOBLUE_INBOX_WAIT_MS = '300';
process.env.ZENOBLUE_INBOX_POLL_MS = '50';

const wait = await import('../src/notify/inbox-wait.js');
const approve = await import('../src/guards/approve.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { createTermHost, createTerminals } = await import('../src/sessions/terminal.js');
const data = await import('../src/appdata.js');
const { messageLogRemove } = await import('../src/sessions/message-track.js');

const hubs = [];
const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  for (const h of hubs) h.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  return dir;
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 30000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
/** A fake node-pty: records every write per PTY. Like the real agents it shows its prompt and turns bracketed paste on (263: that is when kept input goes in). */
function fakePty() {
  const procs = [];
  return {
    procs,
    spawn(file, args) {
      const p = { pid: 900000 + procs.length, file, args, writes: [], exit: null, onData(fn) { setTimeout(() => fn('\x1b[?2004h> '), 20); }, onExit(fn) { p.exit = fn; }, write(d) { p.writes.push(d); }, resize() {}, kill() { p.exit?.({ exitCode: 0, signal: 1 }); } };
      procs.push(p);
      return p;
    },
  };
}
/** Runs the hook command claude would run for this event (the --settings file), with the documented stdin. */
function runHook(settingsFile, ev, stdin) {
  const list = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).hooks[ev];
  const cmd = list[0].hooks[0].command;
  return new Promise((ok) => {
    const p = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (b) => (out += b));
    p.on('close', (code) => ok({ code, out }));
    p.stdin.end(JSON.stringify(stdin));
  });
}

test('answerPreview: the last 1–2 sentences, plain text; waitingState: the delay, watched / replied after the turn ended', () => {
  assert.equal(wait.answerPreview('First one. **Second** one! Third `one`?'), 'Second one! Third one?');
  assert.equal(wait.answerPreview('Only one line without a stop'), 'Only one line without a stop');
  assert.equal(wait.answerPreview('Intro. I fixed serve.test.js in v1.2 today. Merge it?'), 'I fixed serve.test.js in v1.2 today. Merge it?');
  assert.equal(wait.answerPreview('Intro.\n\n```js\ncode()\n```\n\n- Want me to **push** it?'), 'Intro. Want me to push it?');
  const long = wait.answerPreview(`${'word '.repeat(200)}end.`, 80);
  assert.ok(long.length <= 80 && long.startsWith('…') && long.endsWith('end.'), long);
  const at = Date.now() - 1000;
  const turn = { at, text: 'Done. Should I deploy?' };
  // 237: a turn that asks waits at once – quiet (no notification) before the delay and once seen
  assert.deepEqual(wait.waitingState(turn, { now: at + 100, waitMs: 500 }), { since: new Date(at).toISOString(), text: 'Done. Should I deploy?', asks: true, quiet: true }, 'before the delay: quiet');
  assert.deepEqual(wait.waitingState(turn, { now: at + 600, waitMs: 500 }), { since: new Date(at).toISOString(), text: 'Done. Should I deploy?', asks: true });
  // a plain report waits too (a state in Active) – but asks nothing, so it is no Inbox entry; only after the delay, unseen
  assert.equal(wait.waitingState({ at, text: 'Done. The tests pass.' }, { now: at + 600, waitMs: 500 }).asks, false);
  assert.equal(wait.waitingState({ at, text: 'Done. The tests pass.' }, { now: at + 100, waitMs: 500 }), null, 'a report: not before the delay');
  assert.equal(wait.waitingState({ at, text: 'Done. The tests pass.' }, { watchedAt: at + 1, now: at + 600, waitMs: 500 }), null, 'a report: seen');
  assert.equal(wait.waitingState(turn, { watchedAt: at + 1, now: at + 600, waitMs: 500 }).quiet, true, 'seen after it ended: still open, quiet');
  assert.equal(wait.waitingState(turn, { watchedAt: at - 1, now: at + 600, waitMs: 500 }).quiet, undefined, 'seen only before it ended');
  assert.equal(wait.waitingState({ at, text: 'Considering both.', asks: true, question: ' Which one? ' }, { now: at + 600, waitMs: 500 }).question, 'Which one?', 'the model’s question');
  assert.equal(wait.waitingState(turn, { repliedAt: at + 5, now: at + 600, waitMs: 500 }), null, 'answered');
  assert.equal(wait.waitingState(null, { now: at + 600, waitMs: 500 }), null);
  assert.deepEqual(wait.replyWrites('yes please'), ['yes please', '\r']);
  assert.deepEqual(wait.replyWrites('a\nb'), ['\x1b[200~a\rb\x1b[201~', '\r'], 'lines = one bracketed paste');
  assert.deepEqual(wait.replyWrites('   '), []);
});

test('the hook: Stop writes the turn (last_assistant_message, else the transcript), UserPromptSubmit removes it, Notification only idle_prompt; never prints', async () => {
  const key = approve.newTerminalKey();
  const file = approve.writeTerminalHooks(key, { dir: tmp, title: 'T' });
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.hooks.Notification[0].matcher, 'idle_prompt', 'never permission_prompt');
  assert.match(s.hooks.Notification[0].hooks[0].command, /--done$/);

  let r = await runHook(file, 'Stop', { session_id: 's', hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'All set. Shall I open a PR?' });
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
  const t1 = approve.readTurn(key);
  assert.equal(t1.text, 'All set. Shall I open a PR?');
  assert.ok(Date.parse(t1.at) > Date.now() - 10_000);

  r = await runHook(file, 'UserPromptSubmit', { session_id: 's', hook_event_name: 'UserPromptSubmit', prompt: 'yes' });
  assert.equal(r.out, '', 'UserPromptSubmit stdout would go into the prompt');
  assert.equal(approve.readTurn(key), null);

  // an older claude without last_assistant_message: the transcript's last assistant text
  const tr = path.join(tmp, 'tr.jsonl');
  fs.writeFileSync(tr, [{ type: 'user', message: { content: 'hi' } }, { type: 'assistant', message: { content: [{ type: 'text', text: 'From the transcript.' }] } }, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: {} }] } }].map((o) => JSON.stringify(o)).join('\n') + '\n');
  await runHook(file, 'Stop', { session_id: 's', hook_event_name: 'Stop', transcript_path: tr });
  assert.equal(approve.readTurn(key).text, 'From the transcript.');
  // Notification (idle_prompt) keeps the time of the turn that ended; without one it marks it now
  const before = approve.readTurn(key).at;
  await sleep(20);
  await runHook(file, 'Notification', { session_id: 's', hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input', transcript_path: tr });
  assert.equal(approve.readTurn(key).at, before);
  approve.clearTurn(key);
  await runHook(file, 'Notification', { session_id: 's', hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input', transcript_path: tr });
  assert.equal(approve.readTurn(key).text, 'From the transcript.');
  approve.removeApprovals(key);
});

test('Claude in a terminal: Stop → Inbox entry after the delay (not while watched), reply goes to the PTY and the entry leaves; approval blocks the reply; End removes it', async () => {
  const dir = project();
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  const pty = fakePty();
  const host = createTermHost(pty, hub);
  const a = host.open('page-1', () => {}, dir, 'session', 'claude', { cols: 80, rows: 24 });
  assert.equal(a.ok, true, a.error);
  const key = host.terms.info(a.id).approvals;
  assert.ok(key, 'the hooks are given with --settings');
  const settingsFile = path.join(approve.approvalDir(key), 'settings.json');
  assert.ok(pty.procs[0].args.join(' ').includes(settingsFile), 'claude gets --settings');
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.ok(settings.hooks.Stop && settings.hooks.Notification);
  const inbox = () => data.inboxView(hub, host.terms.list());
  const waitingItems = () => inbox().items.filter((i) => i.type === 'waiting');

  // the page shows it while the turn ends → seen, never in the Inbox
  host.watch('page-1', a.id);
  await sleep(5);
  await runHook(settingsFile, 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: 'Seen right away.' });
  host.watch('page-1', a.id);
  await sleep(400);
  assert.equal(waitingItems().length, 0, 'watched after the turn ended');

  // a new turn, then it ends while nobody looks
  await runHook(settingsFile, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'go on' });
  await sleep(5);
  const t0 = Date.now();
  await runHook(settingsFile, 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: 'I fixed the tests. Want me to commit the change?' });
  // 237: a turn that asks is an Inbox entry at once – quiet (no notification) until the delay has passed
  // (checkable only while the 300 ms delay can't have passed yet: the hook process alone took longer under load)
  if (Date.now() - t0 < 250) assert.equal(waitingItems()[0]?.quiet, true, 'quiet before the delay');
  const it = await until(() => waitingItems().find((i) => !i.quiet), 5000, 'waiting item');
  assert.equal(it.dir, dir);
  assert.equal(it.source.pty, a.id);
  assert.equal(it.source.agent, 'claude');
  assert.equal(it.text, 'I fixed the tests. Want me to commit the change?');
  assert.equal(inbox().count >= 1, true, 'counted');
  const act = data.activeView(hub, host.terms.list());
  assert.equal(act.active.find((x) => x.pty === a.id).state, 'waiting');
  assert.ok(act.inbox >= 1);

  // a permission question is open: the reply would answer it – refused
  const req = approve.createRequest(key, { tool: 'Bash', input: { command: 'ls' } });
  const blocked = host.reply(a.id, 'yes');
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /approval/);
  // 214: what was refused did not arrive – it stays in the Inbox until it is sent again or dismissed
  const lost = inbox().items.filter((i) => i.type === 'not_delivered');
  assert.deepEqual(lost.map((i) => i.message.text), ['yes']);
  assert.equal(messageLogRemove(lost[0].message.id).ok, true);
  approve.finishRequest(key, req.id, 'cancelled');

  // the reply: text, then Enter on its own a moment later; the entry leaves at once
  const w0 = pty.procs[0].writes.length;
  const r = host.reply(a.id, 'yes, commit it');
  assert.equal(r.ok, true, r.error);
  assert.equal(waitingItems().length, 0, 'answered');
  await until(() => pty.procs[0].writes.length >= w0 + 2, 2000, 'Enter');
  assert.deepEqual(pty.procs[0].writes.slice(w0), ['yes, commit it', '\r']);
  assert.equal(host.reply(a.id, '   ').ok, false, 'empty');
  assert.equal(host.reply('t-nope', 'x').ok, false);

  // ended again, then opened (watched) → leaves
  await runHook(settingsFile, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'yes, commit it' });
  await sleep(5);
  await runHook(settingsFile, 'Stop', { hook_event_name: 'Stop', last_assistant_message: 'Committed. All tests pass.' });
  // a plain report – "waiting for you" in Active after the delay and in the Inbox (248) – as a finished session, no question
  await until(() => data.activeView(hub, host.terms.list()).active.find((x) => x.pty === a.id)?.state === 'waiting', 5000, 'Active: waiting');
  assert.equal(waitingItems().length, 0, 'a report asks nothing');
  assert.deepEqual(inbox().items.map((i) => [i.type, i.source.pty, i.text]), [['unseen', a.id, 'Committed. All tests pass.']]);
  assert.equal(inbox().count, 1, 'counted');
  host.watch('page-1', a.id);
  assert.equal(inbox().count, 0, 'opened: gone');
  await runHook(settingsFile, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'and push?' });
  await sleep(5);
  await runHook(settingsFile, 'Stop', { hook_event_name: 'Stop', last_assistant_message: 'Committed. Should I push it too?' });
  await until(() => waitingItems().find((i) => !i.quiet), 5000, 'waiting again');
  host.watch('page-1', a.id);
  // 237: seen is not answered – the question stays open (Inbox, Active, ⌘D), only quiet
  assert.equal(waitingItems().length, 1, 'opened: still open');
  assert.equal(waitingItems()[0].quiet, true, 'opened: quiet');
  // watch only from a page attached to it
  await runHook(settingsFile, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'x' });
  await sleep(5);
  await runHook(settingsFile, 'Stop', { hook_event_name: 'Stop', last_assistant_message: 'Done. Which branch should it go to?' });
  await until(() => waitingItems().find((i) => !i.quiet), 5000, 'waiting once more');
  host.watch('page-2', a.id);
  assert.equal(waitingItems().filter((i) => !i.quiet).length, 1, 'a page not attached to it does not count');
  // a new turn started in the terminal (UserPromptSubmit) → leaves
  await runHook(settingsFile, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'typed in the terminal' });
  assert.equal(waitingItems().length, 0, 'new turn');
  await runHook(settingsFile, 'Stop', { hook_event_name: 'Stop', last_assistant_message: 'Please confirm the deploy.' });
  await until(() => waitingItems()[0], 5000, 'waiting before End');
  // End: the PTY exits → gone
  pty.procs[0].kill();
  assert.equal(waitingItems().length, 0, 'ended');
});

test('Hermes in a terminal: clarify question = Inbox card at once, answered with its panel keys; an ended turn waits like Claude', async () => {
  const dir = project();
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  const pty = fakePty();
  let look = { ok: true, source: 'hermes', entries: [{ role: 'user', text: 'plan the trip' }], total: 1, working: true, moved: true, question: null };
  const terms = createTerminals(pty, { idleMs: () => 0, hermesLook: async () => look });
  const { id } = terms.openSession({ kind: 'session', cwd: dir, exec: { file: '/bin/sh', args: [] }, agent: 'hermes', title: 'Hermes trip' }, { meta: { dir, runId: null } });
  const items = () => data.inboxView(hub, terms.list()).items.filter((i) => i.type === 'question' || i.type === 'waiting' || i.type === 'unseen');
  await sleep(150);
  assert.equal(items().length, 0, 'working');

  look = { ...look, question: { id: 'call_1', questions: [{ question: 'Which city?', choices: ['Rome', 'Paris'], multi: false }, { question: 'Anything else?', choices: null, multi: false }] } };
  const q = await until(() => items().find((i) => i.type === 'question'), 3000, 'question card');
  assert.equal(q.source.agent, 'hermes');
  assert.equal(q.source.title, 'Hermes trip');
  assert.equal(q.question.questions[0].question, 'Which city?');
  assert.equal(data.inboxView(hub, terms.list()).count, 1);
  assert.equal(terms.reply(id, 'hi').ok, false, 'a reply would pick an option');
  assert.equal(terms.answer(id, 'call_1', [{ pick: 1 }]).ok, false, 'every question needs an answer');
  assert.equal(terms.answer(id, 'call_other', [{ pick: 1 }, { text: 'x' }]).ok, false, 'another question');
  const p = pty.procs[0];
  const w0 = p.writes.length;
  const ok = terms.answer(id, 'call_1', [{ pick: 1 }, { text: 'window seat' }]);
  assert.equal(ok.ok, true, ok.error);
  await until(() => p.writes.length >= w0 + 3, 2000, 'keys');
  assert.deepEqual(p.writes.slice(w0), ['2', 'window seat', '\r'], 'digit locks choice 2; free text + Enter');
  await sleep(150);
  assert.equal(items().length, 0, 'not shown again while Hermes writes the result');

  // the turn ends: the last message is Hermes's → after the delay, unless watched
  // a plain report ("Anything else?" is only a closer) – waits in Active and as a finished session in the Inbox (248)
  look = { ok: true, source: 'hermes', entries: [{ role: 'user', text: 'plan the trip' }, { type: 'tool', name: 'clarify' }, { role: 'assistant', text: 'Paris it is. I booked the window seat. Anything else?' }], total: 3, working: false, moved: true, question: null };
  await until(() => terms.list().find((t) => t.id === id)?.waiting, 3000, 'turn ended');
  assert.deepEqual(items().map((i) => i.type), ['unseen'], 'a report asks nothing');
  assert.equal(data.activeView(hub, terms.list()).active.find((x) => x.pty === id).state, 'waiting');
  look = { ...look, entries: [...look.entries, { role: 'user', text: 'and the hotel?' }, { role: 'assistant', text: 'Two hotels are free. Which one do you prefer – Lutetia or Ritz?' }], total: 5 };
  const w = await until(() => items().find((i) => i.type === 'waiting'), 3000, 'waiting');
  assert.equal(w.text, 'Two hotels are free. Which one do you prefer – Lutetia or Ritz?');
  terms.watch(id);
  assert.equal(items().length, 1, 'watched: still open (237)');
  assert.equal(items()[0].quiet, true, 'watched: quiet');
  terms.reply(id, 'Lutetia');
  assert.equal(items().length, 0, 'answered');
  // a resumed session that never moved in this terminal does not wait
  look = { ...look, total: 6, moved: false };
  await sleep(500);
  assert.equal(items().length, 0);
  p.kill();
});
