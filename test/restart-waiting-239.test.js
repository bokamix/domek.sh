// 239: after a restart of the app / serve every session showed "waiting for you". The sessions a host adopts (asleep,
// from the host before it) keep their turn.json, but what was seen / answered lived in the old process's memory
// (watchedAt / repliedAt = 0) – so every old turn read as "unseen, unanswered", and 237's questions (heuristic or the
// small model, which also classified every old turn at once) waited with no age limit.
// Now: a turn that ended before the adoption is not waiting, except a question younger than a day (quiet: no
// notification); the small model is not asked about turns older than a day nor about more than BOOT_CALLS old turns.
// Fake node-pty, synthetic turn.json files, no real claude.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-restart-239-')));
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
process.env.ZENOBLUE_INBOX_WAIT_MS = '0'; // an unseen turn waits at once – the strictest case for old turns

const approve = await import('../src/guards/approve.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { createTerminals, createTermHost } = await import('../src/sessions/terminal.js');
const data = await import('../src/appdata.js');
const { createInboxEvents } = await import('../src/notify/inbox-events.js');
const { waitingState, ASK_MAX_AGE_DEFAULT_MS } = await import('../src/notify/inbox-wait.js');
const am = await import('../src/notify/asks-model.js');

const hubs = [];
const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  for (const h of hubs) h.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const QUESTION = 'Mam gotową poprawkę w hooku.\n\nZlecić to jako nowe zadanie?';
const REPORT = 'Gotowe. Wszystkie testy przechodzą, zmiany są na gałęzi.';
const HIDDEN = (n) => `Mam dwa warianty naprawy (${n}).\n\n- A: poprawka w hooku\n- B: poprawka w hoście\n\nOd Twojego wyboru zależy, który zrobię.`;
const H = 3600_000;
const iso = (ms) => new Date(ms).toISOString();
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const fakePty = () => ({ spawn() { throw new Error('no process in this test'); } });

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  return dir;
}

/** a restart: a new host adopts sessions asleep whose turn.json files the old host's claude wrote */
function restart(turns, opts = {}) {
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  const dir = project();
  const terms = createTerminals(fakePty(), { asksModel: false, ...opts });
  const ids = {};
  for (const [name, turn] of Object.entries(turns)) {
    const key = approve.newTerminalKey();
    fs.mkdirSync(approve.approvalDir(key), { recursive: true });
    if (turn) approve.writeTurn(key, { at: iso(turn.at), text: turn.text });
    const id = `t${String(Object.keys(ids).length + 1).padStart(4, '0')}${key.slice(2)}`;
    assert.equal(terms.adopt({ id, buf: '', info: { agent: 'claude', sessionId: null, cwd: dir, approvals: key }, meta: { title: name, cwd: dir, kind: 'session', dir, runId: null }, last: turn?.at || Date.now(), startedAt: Date.now() - 3 * 24 * H }), id);
    ids[name] = { id, key };
  }
  const inbox = () => data.inboxView(hub, terms.list());
  const active = () => data.activeView(hub, terms.list()).active;
  return { hub, dir, terms, ids, inbox, active, stateOf: (name) => active().find((x) => x.pty === ids[name].id)?.state };
}

test('reproduction: after a restart old turns are not "waiting for you" – Active, Inbox, the counter; only a fresh question, quiet', () => {
  const now = Date.now();
  const r = restart({
    report1h: { at: now - H, text: REPORT },
    report10s: { at: now - 10_000, text: REPORT },
    report3d: { at: now - 3 * 24 * H, text: REPORT },
    question2h: { at: now - 2 * H, text: QUESTION },
    question3d: { at: now - 3 * 24 * H, text: QUESTION },
    none: null,
  });
  const events = createInboxEvents();
  const rows = r.terms.list();
  const waiting = rows.filter((x) => x.waiting);
  assert.deepEqual(waiting.map((x) => x.title), ['question2h'], 'only the fresh unanswered question waits');
  assert.equal(waiting[0].waiting.quiet, true, 'quietly – it was notified before the restart');
  assert.equal(waiting[0].waiting.asks, true);
  // Active (the dots on the left): no "waiting" but the question
  const states = Object.fromEntries(Object.keys(r.ids).map((n) => [n, r.stateOf(n)]));
  assert.equal(states.question2h, 'waiting');
  for (const n of ['report1h', 'report10s', 'report3d', 'question3d', 'none']) assert.notEqual(states[n], 'waiting', `${n}: not waiting (${states[n]})`);
  // Inbox and its counter
  const box = r.inbox();
  const items = box.items.filter((i) => i.type === 'waiting');
  assert.equal(items.length, 1);
  assert.equal(items[0].quiet, true);
  assert.equal(box.count, 1, 'the counter counts just that question');
  assert.deepEqual(events.observe(box.items), [], 'no notification after the restart');
});

test('a turn that ends after the restart waits as before (unseen past the wait), and the old question closes on a reply', async () => {
  const now = Date.now();
  const r = restart({ report1h: { at: now - H, text: REPORT }, question2h: { at: now - 2 * H, text: QUESTION } });
  assert.equal(r.terms.list().filter((x) => x.waiting).length, 1);
  await sleep(5);
  approve.writeTurn(r.ids.report1h.key, { at: new Date().toISOString(), text: REPORT });
  const w = r.terms.list().find((x) => x.id === r.ids.report1h.id).waiting;
  assert.ok(w, 'a new turn nobody saw: waiting');
  assert.equal(w.quiet, undefined);
  assert.equal(r.stateOf('report1h'), 'waiting');
  // the old question answered (a new prompt removes turn.json, as UserPromptSubmit does)
  approve.clearTurn(r.ids.question2h.key);
  assert.equal(r.terms.list().find((x) => x.id === r.ids.question2h.id).waiting, null);
});

test('the small model after a restart: no call for turns older than a day, at most BOOT_CALLS for older-than-boot turns; cached answers still count', async () => {
  const file = path.join(tmp, 'am-239.json');
  const calls = [];
  const asksModel = am.createAsksModel({
    file,
    enabled: () => true,
    classify: async (text) => {
      calls.push(text);
      return { asks: true, question: 'A czy B?', costUsd: 0.001 };
    },
  });
  // an answer the host before the restart got already (on disk)
  const known = HIDDEN('known');
  const pre = JSON.parse(JSON.stringify({ v: 1, entries: { [am.hashOf(known)]: { asks: true, question: 'Znany?', at: Date.now() } }, stats: {} }));
  fs.writeFileSync(file, JSON.stringify(pre));
  const now = Date.now();
  const turns = { known: { at: now - H, text: known } };
  for (let i = 0; i < 6; i++) turns[`h${i}`] = { at: now - (i + 1) * 60_000, text: HIDDEN(i) };
  for (let i = 0; i < 3; i++) turns[`old${i}`] = { at: now - 2 * 24 * H, text: HIDDEN(`old${i}`) };
  const r = restart(turns, { asksModel });
  for (let k = 0; k < 20; k++) {
    r.terms.list();
    await sleep(10);
  }
  assert.equal(asksModel.pending(), 0);
  assert.ok(calls.length <= am.BOOT_CALLS, `at most ${am.BOOT_CALLS} calls after a restart (got ${calls.length})`);
  assert.ok(calls.every((t) => !/old\d/.test(t)), 'never a turn older than a day');
  assert.deepEqual(calls.map((t) => t.match(/\((\w+)\)/)[1]).sort(), ['0', '1', '2'], 'the newest ones');
  assert.ok(!calls.includes(known), 'a cached text is not asked again');
  const w = r.terms.list().filter((x) => x.waiting);
  assert.ok(w.some((x) => x.title === 'known' && x.waiting.question === 'Znany?' && x.waiting.quiet), 'the cached answer: a quiet question');
  assert.ok(w.every((x) => x.waiting.quiet && !/^old/.test(x.title)), 'all quiet, none older than a day');
  assert.equal(w.length, 1 + calls.length);
});

function runHook(settingsFile, ev, stdin) {
  const cmd = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).hooks[ev][0].hooks[0].command;
  return new Promise((ok) => {
    const p = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'inherit'] });
    p.on('close', (code) => ok(code));
    p.stdin.end(JSON.stringify(stdin));
  });
}
function spawningPty() {
  const procs = [];
  return {
    procs,
    spawn(file, args) {
      const p = { pid: 930000 + procs.length, file, args, writes: [], exit: null, onData() {}, onExit(fn) { p.exit = fn; }, write(d) { p.writes.push(d); }, resize() {}, kill() { p.exit?.({ exitCode: 0, signal: 1 }); } };
      procs.push(p);
      return p;
    },
  };
}

test('the real path: serve (persist) stops with its sessions asleep, the next serve adopts them – old turns do not wait', async () => {
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  const dir = project();
  const host1 = createTermHost(spawningPty(), hub, { persist: true, asksModel: false });
  const open = (text) => {
    const a = host1.open('page-1', () => {}, dir, 'session', 'claude', { cols: 80, rows: 24 });
    assert.equal(a.ok, true, a.error);
    const key = host1.terms.info(a.id).approvals;
    return { id: a.id, key, settings: path.join(approve.approvalDir(key), 'settings.json'), text };
  };
  const s = [open(QUESTION), open(REPORT), open(REPORT)];
  for (const x of s) {
    await runHook(x.settings, 'UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'go' });
    await runHook(x.settings, 'Stop', { session_id: 's', hook_event_name: 'Stop', last_assistant_message: x.text });
  }
  // the old host: the user saw all of them (the page showed each terminal) – nothing but the question waits
  for (const x of s) host1.watch('page-1', x.id);
  assert.deepEqual(host1.terms.list().filter((t) => t.waiting).map((t) => t.id), [s[0].id]);
  host1.killAll(); // serve stops: the sessions sleep
  await sleep(20);

  const host2 = createTermHost(spawningPty(), hub, { persist: true, asksModel: false });
  const rows = host2.terms.list();
  for (const x of s) assert.ok(rows.find((t) => t.id === x.id && t.sleeping), 'adopted asleep, the same id');
  for (const x of s) assert.ok(approve.readTurn(host2.terms.info(x.id).approvals), 'with its turn.json');
  const waiting = rows.filter((t) => t.waiting);
  assert.deepEqual(waiting.map((t) => t.id), [s[0].id], 'only the open question waits after the restart');
  assert.equal(waiting[0].waiting.quiet, true);
  const active = data.activeView(hub, rows).active;
  assert.deepEqual(active.filter((a) => a.state === 'waiting').map((a) => a.pty), [s[0].id], 'Active: one "waiting"');
  assert.equal(data.inboxView(hub, rows).count, 1, 'the counter');
  host2.killAll();
});

test('waitingState: bootAt and the age limit', () => {
  const now = Date.now();
  const boot = now - 60_000;
  const q = (at) => ({ at, text: QUESTION });
  assert.equal(waitingState({ at: now - H, text: REPORT }, { now, waitMs: 0, bootAt: boot }), null, 'old report');
  assert.equal(waitingState(q(now - H), { now, waitMs: 0, bootAt: boot }).quiet, true, 'fresh old question: quiet');
  assert.equal(waitingState(q(now - ASK_MAX_AGE_DEFAULT_MS - 1), { now, waitMs: 0, bootAt: boot }), null, 'older than a day');
  assert.equal(waitingState(q(now - ASK_MAX_AGE_DEFAULT_MS - 1), { now, waitMs: 0 }).quiet, undefined, 'no adoption: unchanged (237)');
  assert.equal(waitingState({ at: now - 1000, text: REPORT }, { now, waitMs: 0, bootAt: boot }).asks, false, 'after the boot: as before');
});
