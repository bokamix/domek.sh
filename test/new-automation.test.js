// 234: the new-automation chat (src/automations/new-automation.js) – ideas (structure, cache, daily limit, templates
// without a model, no duplicates), one-click save as "only reading", a description that needs more → no save (card),
// a bad schedule → card with the parser's message and alternatives, Undo of a new entry and of a change, the change
// "make it 8", the undo window (notBefore) and the readOnly argv. Injected model / clock; one test goes through the real
// spawn path with a fake `claude` (test/fixtures/fake-claude-model.mjs). Temporary CCS_HOME, no discovery.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-newauto-')));
const fake = path.join(here, 'fixtures', 'fake-claude-model.mjs');
fs.chmodSync(fake, 0o755);
Object.assign(process.env, {
  CCS_CLAUDE_BIN: fake,
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_NO_PTY: '1',
  HERMES_HOME: path.join(tmp, 'hermes'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
});
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
const PATH = process.env.PATH;
process.env.PATH = `${bin}${path.delimiter}${PATH}`;

const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { loadConfig, configLocation } = await import('../src/core/config.js');
const { claudeRunArgs } = await import('../src/sessions/run-args.js');
const { cheapModelJson } = await import('../src/sessions/assistant-model.js');
const NA = await import('../src/automations/new-automation.js');
const W = await import('../src/automations/words.js');

const git = (dir, ...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
let pn = 0;
function project() {
  const dir = path.join(tmp, `p${++pn}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Shop backend\nOrders and payments API.\n');
  fs.writeFileSync(path.join(dir, 'app.js'), '// TODO: retry payments\n// FIXME: rounding\n');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'second');
  registerProject(dir, { approve: true });
  return fs.realpathSync(dir);
}
const hub = new Hub({ mode: 'list' });
after(() => {
  process.env.PATH = PATH;
  hub.stop?.();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const T0 = new Date(2026, 11, 20, 12, 0, 30).getTime(); // Sun 20 Dec 2026 12:00:30 (local)
const IDEAS = {
  ideas: [
    { name: 'Morning review', schedule: 'weekdays 9:00', what: 'a short summary of yesterday’s commits', prompt: 'Read the commits of yesterday with git log and summarize them.', fact: 'commits_week', access: 'read' },
    { name: 'Nightly tests', schedule: 'daily 2:00', what: 'run npm test and tell me when something breaks', prompt: 'Run npm test.', fact: 'test_script', access: 'commands' },
    { name: 'TODO digest', schedule: 'fri 16:00', what: 'the TODO and FIXME comments added this week', prompt: 'List the TODO comments.', fact: 'todos', access: 'read' },
    { name: 'Broken', schedule: 'sometimes', what: 'x', prompt: 'x', access: 'read' },
  ],
};
let sn = 0;
function setup({ reply = IDEAS, dailyMax } = {}) {
  const dir = project();
  hub.sync();
  const clock = { t: T0 };
  const calls = [];
  const replies = Array.isArray(reply) ? [...reply] : null;
  const na = NA.createNewAutomation({
    dir: path.join(tmp, `store-${++sn}`),
    now: () => clock.t,
    dailyMax,
    gh: false,
    model:
      reply === null
        ? null
        : async (input, o) => {
            calls.push({ input, o });
            const r = replies ? replies.shift() : reply;
            if (r instanceof Error) throw r;
            return r;
          },
  });
  return { dir, na, clock, calls };
}
const raw = (dir) => loadConfig(dir).config;
const entry = (dir, id) => hub.engines.get(dir).schedules.find((s) => s.id === id);

test('words: the schedule in words, the next run, the interval fix, the risky words', () => {
  assert.equal(W.humanWhen(W.tryParse('weekdays 9:00').parsed), 'Every weekday at 9:00');
  assert.equal(W.humanWhen(W.tryParse('every 30m').parsed), 'Every 30 minutes');
  assert.equal(W.humanWhen(W.tryParse('mon 8:00').parsed), 'Mondays at 8:00');
  assert.equal(W.humanWhen(W.tryParse('daily 2:00').parsed), 'Every day at 2:00');
  assert.equal(W.nextLabel(new Date(2026, 11, 21, 9, 0), new Date(T0)), 'tomorrow, Mon 21 Dec at 9:00');
  assert.deepEqual(W.intervalFix('every 45m'), { suggest: 'every 30m', also: 'hourly', why: 'a schedule has to divide the hour evenly, and 45 doesn’t' });
  assert.equal(W.intervalFix('every 30m'), null);
  assert.equal(W.soundsRisky('every weekday at 9 tell me what changed yesterday'), false);
  assert.equal(W.soundsRisky('every night run the tests and fix what breaks'), true);
});

test('ideas: templates at once, the model in the background, then its ideas from the cache – facts counted by code', async () => {
  const { dir, na, calls } = setup();
  const first = await na.ideas(hub, dir);
  assert.equal(first.by, 'templates');
  assert.equal(first.pending, true);
  assert.ok(first.ideas.length >= 1 && first.ideas.length <= 4);
  const done = await na.ideasWait(hub, dir);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].o.model, 'sonnet');
  assert.ok(calls[0].o.budgetUsd > 0 && calls[0].o.budgetUsd <= 0.5);
  assert.match(calls[0].input, /Commits in the last 7 days: 2/);
  assert.equal(done.by, 'model');
  assert.deepEqual(done.ideas.map((i) => i.name), ['Morning review', 'Nightly tests', 'TODO digest']); // "sometimes" did not parse
  assert.equal(done.ideas[0].why, '2 commits last week');
  assert.equal(done.ideas[0].when, 'Every weekday at 9:00');
  assert.equal(done.ideas[1].risky, true);
  assert.equal(done.ideas[2].why, '2 TODO / FIXME comments in the code');
  // cached: no second call within the TTL; "More ideas" asks again
  await na.ideas(hub, dir);
  assert.equal(calls.length, 1);
  const more = await na.ideas(hub, dir, { more: true });
  assert.equal(more.pending, true);
  await na.ideasWait(hub, dir);
  assert.equal(calls.length, 2);
  assert.match(calls[1].input, /Already suggested.*Morning review/);
});

test('ideas: no model, a failing model and the daily limit → template ideas, never empty', async () => {
  const a = setup({ reply: null });
  const r = await a.na.ideas(hub, a.dir);
  assert.equal(r.pending, false);
  assert.ok(r.ideas.length >= 2);
  assert.ok(r.ideas.every((i) => i.name && i.when && i.what));
  const b = setup({ reply: [new Error('offline')] });
  await b.na.ideas(hub, b.dir);
  const w = await b.na.ideasWait(hub, b.dir);
  assert.equal(w.by, 'templates');
  assert.ok(w.ideas.length >= 2);
  assert.equal((await b.na.ideas(hub, b.dir)).pending, false); // not retried at once
  const c = setup({ dailyMax: 0 });
  const l = await c.na.ideas(hub, c.dir);
  assert.equal(l.pending, false);
  assert.equal(c.calls.length, 0);
  assert.ok(l.ideas.length >= 2);
});

test('one click saves an idea as "only reading"; the reply comes from the saved entry; Undo restores the config exactly', async () => {
  const { dir, na } = setup();
  await na.ideas(hub, dir);
  const l = await na.ideasWait(hub, dir);
  const before = configLocation(dir).exists;
  assert.equal(before, false);
  const r = na.save(hub, dir, { token: l.token, key: l.ideas[0].key });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.kind, 'saved');
  const e = raw(dir).schedules[0];
  assert.equal(e.readOnly, true);
  assert.equal(e.permissionMode, undefined); // never more than the default; readOnly forces dontAsk at run time
  assert.equal(e.notBefore, undefined); // the first run is tomorrow – nothing to hold
  assert.match(e.prompt, /Only read: do not edit/);
  assert.equal(r.saved.when, 'Every weekday at 9:00');
  assert.equal(r.saved.readOnly, true);
  assert.equal(r.saved.nextLabel, 'tomorrow, Mon 21 Dec at 9:00');
  // the same idea again → refused (already there) and gone from the list
  assert.equal(na.save(hub, dir, { token: l.token, key: l.ideas[0].key }).ok, false);
  assert.ok(!(await na.ideas(hub, dir)).ideas.some((i) => i.name === 'Morning review'));
  // a risky idea → the card, nothing written
  const card = na.save(hub, dir, { token: l.token, key: l.ideas[1].key });
  assert.equal(card.kind, 'card');
  assert.equal(raw(dir).schedules.length, 1);
  const u = na.undo(hub, dir, { undo: r.saved.undo });
  assert.equal(u.ok, true);
  assert.equal(configLocation(dir).exists, false); // the file did not exist before
  assert.equal(na.undo(hub, dir, { undo: r.saved.undo }).ok, false);
  // the project is not left waiting for approval: ideas and a save work again
  const again = await na.ideas(hub, dir);
  assert.equal(again.ok, true, again.error);
  const r2 = na.save(hub, dir, { token: again.token, key: again.ideas.find((i) => !i.risky).key });
  assert.equal(r2.ok, true, r2.error);
  assert.equal(raw(dir).schedules.length, 1);
});

test('a change of an entry with more than reading: a new prompt waits for the card', async () => {
  const base = { intent: 'new', name: 'Fixer', schedule: 'daily 2:00', what: 'x', prompt: 'Fix the tests.', access: 'edit' };
  const { dir, na } = setup({ reply: [base, { ...base, intent: 'change', prompt: 'Fix the tests and push to main.' }] });
  const c = await na.describe(hub, dir, { text: 'every night fix the tests' });
  const s = na.save(hub, dir, { card: c.card.id });
  assert.equal(s.kind, 'saved', s.error);
  const r = await na.describe(hub, dir, { text: 'also push to main', editId: s.saved.id });
  assert.equal(r.kind, 'card');
  assert.equal(raw(dir).schedules[0].prompt, 'Fix the tests.');
});

test('a card is saved only by its Save; then the entry has normal permissions', async () => {
  const { dir, na } = setup();
  await na.ideas(hub, dir);
  const l = await na.ideasWait(hub, dir);
  const card = na.save(hub, dir, { token: l.token, key: l.ideas[1].key });
  assert.equal(card.card.canSave, true);
  assert.match(card.card.details.can, /edit files and run commands/);
  const r = na.save(hub, dir, { card: card.card.id });
  assert.equal(r.ok, true, r.error);
  const e = raw(dir).schedules[0];
  assert.equal(e.readOnly, undefined);
  assert.equal(e.permissionMode, 'auto');
});

test('describe: a safe sentence is saved; one that needs edits or commands is not (card); the model never sets permissions', async () => {
  const safe = { intent: 'new', name: 'Changes digest', schedule: 'weekdays 9:00', what: 'what changed yesterday', prompt: 'Summarize yesterday’s commits.', access: 'read', question: null, permissionMode: 'bypassPermissions' };
  const { dir, na } = setup({ reply: [safe, { ...safe, name: 'Fixer', prompt: 'Fix the failing tests.', access: 'edit' }, { ...safe, name: 'Sneaky', access: 'read' }] });
  const r = await na.describe(hub, dir, { text: 'every weekday at 9 tell me what changed yesterday' });
  assert.equal(r.kind, 'saved', r.error);
  assert.equal(raw(dir).schedules[0].readOnly, true);
  assert.equal(raw(dir).schedules[0].permissionMode, undefined);
  const c = await na.describe(hub, dir, { text: 'every night fix the failing tests' });
  assert.equal(c.kind, 'card');
  // the model says "read", the user's words say otherwise → still the card
  const c2 = await na.describe(hub, dir, { text: 'every night run npm test and commit the fixes' });
  assert.equal(c2.kind, 'card');
  assert.equal(raw(dir).schedules.length, 1);
});

test('describe: "every 45 min" is not saved – the parser’s reason and alternatives; picking one saves with "changed"', async () => {
  const { dir, na } = setup({ reply: { intent: 'new', name: 'Inbox notes', schedule: 'every 45m', what: 'new notes that need an answer', prompt: 'Look at new notes in inbox/.', access: 'read', question: null } });
  const r = await na.describe(hub, dir, { text: 'every 45 min look at new notes in inbox/ and tell me which need an answer' });
  assert.equal(r.kind, 'card');
  assert.equal(r.card.canSave, false);
  assert.match(r.card.problem, /divide the hour evenly/);
  assert.deepEqual(r.card.alternatives.map((a) => a.schedule), ['every 30m', 'hourly']);
  assert.equal(raw(dir).schedules.length, 0);
  const s = na.save(hub, dir, { card: r.card.id, schedule: 'every 30m' });
  assert.equal(s.kind, 'saved', s.error);
  assert.equal(raw(dir).schedules[0].schedule, 'every 30m');
  assert.deepEqual(s.saved.adjusted, { from: 'every 45m', to: 'Every 30 minutes', why: 'a schedule has to divide the hour evenly, and 45 doesn’t' });
});

test('undo window: an entry due within seconds gets notBefore; the engine skips runs before it', async () => {
  const { dir, na, clock } = setup({ reply: { intent: 'new', name: 'Minute check', schedule: 'every 1m', what: 'x', prompt: 'Look.', access: 'read' } });
  clock.t = new Date(2026, 11, 20, 12, 0, 55).getTime();
  const r = await na.describe(hub, dir, { text: 'every minute look at the folder' });
  assert.equal(r.kind, 'saved', r.error);
  const nb = raw(dir).schedules[0].notBefore;
  assert.equal(Date.parse(nb), clock.t + NA.UNDO_MS);
  assert.equal(r.saved.next, new Date(2026, 11, 20, 12, 2, 0).toISOString()); // 12:01 falls in the window
  const eng = hub.engines.get(dir);
  const s = entry(dir, r.saved.id);
  const state = { sched: { [s.id]: { schedule: String(s.schedule), handled: new Date(clock.t - 1000).toISOString() } } };
  eng.checkOne(s, state, [], new Date(2026, 11, 20, 12, 1, 2)); // 12:01 due, but before notBefore → handled, no run
  assert.equal(state.sched[s.id].handled, new Date(2026, 11, 20, 12, 1, 2).toISOString());
});

test('a change in the same chat: "make it 8" → Changed 9:00 → 8:00, everything else stays; Undo of the change', async () => {
  const base = { intent: 'new', name: 'Morning review', schedule: 'weekdays 9:00', what: 'yesterday’s commits', prompt: 'Summarize yesterday’s commits.', access: 'read' };
  const { dir, na, calls } = setup({ reply: [base, { ...base, intent: 'change', schedule: 'weekdays 8:00' }] });
  const a = await na.describe(hub, dir, { text: 'every weekday at 9 summarize yesterday' });
  const before = JSON.parse(JSON.stringify(raw(dir)));
  const b = await na.describe(hub, dir, { text: 'make it 8 in the morning', editId: a.saved.id });
  assert.match(calls[1].input, /current: .*weekdays 9:00/);
  assert.equal(b.kind, 'changed', b.error);
  assert.deepEqual(b.saved.changes, [{ field: 'when', from: 'Every weekday at 9:00', to: 'Every weekday at 8:00' }]);
  assert.equal(raw(dir).schedules.length, 1);
  assert.equal(raw(dir).schedules[0].readOnly, true);
  assert.equal(raw(dir).schedules[0].prompt, before.schedules[0].prompt);
  na.undo(hub, dir, { undo: b.saved.undo });
  assert.deepEqual(raw(dir), before);
});

test('Undo when the file changed meanwhile: only this entry goes back, the other edit stays', async () => {
  const { dir, na } = setup({ reply: { intent: 'new', name: 'Digest', schedule: 'daily 18:00', what: 'x', prompt: 'Summarize.', access: 'read' } });
  const data = await import('../src/appdata.js');
  data.saveTask(hub, dir, null, { name: 'Mine', schedule: 'daily 7:00', prompt: 'Mine.' });
  const r = await na.describe(hub, dir, { text: 'every day at 18 summarize' });
  data.saveTask(hub, dir, null, { name: 'Later', schedule: 'daily 8:00', prompt: 'Later.' });
  na.undo(hub, dir, { undo: r.saved.undo });
  assert.deepEqual(raw(dir).schedules.map((s) => s.id), ['mine', 'later']);
});

test('readOnly: Claude Code gets only Read / Grep / Glob / Bash, read-only git and dontAsk – whatever permissionMode says', () => {
  const run = { id: 'r1', name: 'x', sessionId: 's', permissionMode: 'auto', readOnly: true, agent: 'claude' };
  const args = claudeRunArgs({ projectDir: tmp, run, resume: false, io: null, pre: [] });
  assert.ok(args.includes('--settings')); // e3: the read-only hook (src/guards/read-only.js) – never without it
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob,Bash');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.match(args[args.indexOf('--allowedTools') + 1], /^Read,Grep,Glob,Bash\(git log:\*\),/);
  const normal = claudeRunArgs({ projectDir: tmp, run: { ...run, readOnly: false }, resume: false, io: null, pre: [] });
  assert.ok(!normal.includes('--tools'));
  assert.equal(normal[normal.indexOf('--permission-mode') + 1], 'auto');
});

test('the real spawn path: claude -p with sonnet, a budget, no tools – the fake claude answers the description', async () => {
  const dir = project();
  hub.sync();
  const log = path.join(tmp, 'model-log.json');
  const reply = path.join(tmp, 'model-reply.txt');
  fs.writeFileSync(reply, 'Here: {"intent":"new","name":"Week notes","schedule":"fri 16:00","what":"a summary of the week","prompt":"Summarize the week.","access":"read","question":null}');
  process.env.FAKE_MODEL_LOG = log;
  process.env.FAKE_MODEL_REPLY = reply;
  try {
    const na = NA.createNewAutomation({ dir: path.join(tmp, 'store-real'), model: cheapModelJson, gh: false });
    const keep = setInterval(() => {}, 1000);
    const r = await na.describe(hub, dir, { text: 'every friday at 4pm summarize my week' }).finally(() => clearInterval(keep));
    assert.equal(r.kind, 'saved', r.error);
    const l = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.equal(l.argv[l.argv.indexOf('--model') + 1], 'sonnet');
    assert.equal(l.argv[l.argv.indexOf('--tools') + 1], '');
    assert.ok(Number(l.argv[l.argv.indexOf('--max-budget-usd') + 1]) > 0);
    assert.match(l.input, /every friday at 4pm/);
    assert.equal(raw(dir).schedules[0].schedule, 'fri 16:00');
  } finally {
    delete process.env.FAKE_MODEL_LOG;
    delete process.env.FAKE_MODEL_REPLY;
  }
});

test('config: readOnly and notBefore are checked', async () => {
  const { normalize } = await import('../src/core/config.js');
  const [a] = normalize({ schedules: [{ name: 'a', schedule: 'daily 9:00', prompt: 'p', readOnly: 'yes' }] });
  assert.match(a.error, /readOnly must be true or false/);
  const [b] = normalize({ schedules: [{ name: 'b', schedule: 'daily 9:00', prompt: 'p', readOnly: true, agent: 'hermes' }] });
  assert.match(b.error, /readOnly works with Claude Code only/);
  const [c] = normalize({ schedules: [{ name: 'c', schedule: 'daily 9:00', prompt: 'p', notBefore: 'soon' }] });
  assert.match(c.error, /notBefore must be a date/);
  const [d] = normalize({ schedules: [{ name: 'd', schedule: 'daily 9:00', prompt: 'p', readOnly: true, notBefore: '2026-12-20T12:00:00.000Z' }] });
  assert.equal(d.error, null);
  // e3: readOnly cannot be enforced over the task's own --settings / --bare
  const [e] = normalize({ schedules: [{ name: 'e', schedule: 'daily 9:00', prompt: 'p', readOnly: true, command: 'claude --settings /x.json' }] });
  assert.match(e.error, /readOnly cannot be enforced/);
});

test('243: an existing automation opened in the chat – the sentence and Details, no Undo; also a schedule not understood', async () => {
  const { dir, na } = setup({ reply: null });
  const data = await import('../src/appdata.js');
  data.saveTask(hub, dir, null, { name: 'Hermes digest', schedule: 'weekdays 9:00', prompt: 'Summarize the commits. Be short.', agent: 'hermes', model: 'opus', timeoutMin: 30 });
  const r = na.call(hub, dir, 'open', { id: 'hermes-digest' });
  const o = await r;
  assert.equal(o.kind, 'current', o.error);
  assert.equal(o.saved.undo, null);
  assert.equal(o.saved.when, 'Every weekday at 9:00');
  assert.match(o.saved.what, /^summarize the commits\./);
  assert.match(o.saved.details.runsOn, /^Hermes Agent · opus/);
  assert.equal(o.saved.details.limit, '30 min per run');
  assert.equal(o.saved.details.prompt, 'Summarize the commits. Be short.');
  assert.equal((await na.call(hub, dir, 'open', { id: 'nope' })).ok, false);
  // a schedule the parser does not understand (written by hand) still opens – "Fix" leads here
  const { updateConfig } = await import('../src/core/config.js');
  updateConfig(dir, (c) => c.schedules.push({ id: 'odd', name: 'Odd', schedule: 'sometimes', prompt: 'x' }));
  hub.engines.get(dir).reload();
  const odd = na.open(hub, dir, { id: 'odd' });
  assert.equal(odd.ok, true, odd.error);
  assert.match(odd.saved.when, /“sometimes” \(not understood\)/);
});

test('243: editing an existing entry by a sentence – the prompt stays byte for byte, permissions stay (also no checks), the time limit', async () => {
  const long = `Step one: read the log.\n\n${'Check every line carefully. '.repeat(150)}\nDone.`; // > 3000 characters, line breaks
  const { dir, na } = setup({
    reply: [
      // the model echoes the prompt with its whitespace collapsed and only changes the time
      { intent: 'change', name: 'Log watch', schedule: 'daily 8:00', prompt: long.replace(/\s+/g, ' '), access: 'commands', what: 'x' },
      { intent: 'change', name: 'Log watch', schedule: 'daily 8:00', prompt: long, access: 'commands', what: 'x', timeoutMin: 120 },
    ],
  });
  const data = await import('../src/appdata.js');
  data.saveTask(hub, dir, null, { name: 'Log watch', schedule: 'daily 9:00', prompt: long, permissionMode: 'bypassPermissions' });
  const a = await na.describe(hub, dir, { text: 'make it 8 in the morning', editId: 'log-watch' });
  assert.equal(a.kind, 'changed', a.error);
  assert.deepEqual(a.saved.changes, [{ field: 'when', from: 'Every day at 9:00', to: 'Every day at 8:00' }]);
  assert.equal(raw(dir).schedules[0].prompt, long);
  assert.equal(raw(dir).schedules[0].permissionMode, 'bypassPermissions');
  const b = await na.describe(hub, dir, { text: 'give it two hours', editId: 'log-watch' });
  assert.equal(b.kind, 'changed', b.error);
  assert.deepEqual(b.saved.changes, [{ field: 'limit', from: '60 min per run', to: '120 min per run' }]);
  assert.equal(raw(dir).schedules[0].timeoutMin, 120);
  assert.equal(raw(dir).schedules[0].prompt, long);
});

test('243: in Edit every sentence is a change (also intent "new"); null fields keep the entry; a long name stays whole; an example gives a card', async () => {
  const long = 'Weekly summary of every repository change'.padEnd(52, '!'); // > 40 characters
  const { dir, na } = setup({ reply: [{ intent: 'new', name: null, schedule: 'mon 8:00', prompt: null, what: null, access: 'read' }] });
  const data = await import('../src/appdata.js');
  data.saveTask(hub, dir, null, { name: long, schedule: 'mon 9:00', prompt: 'Summarize the week. Be short.', permissionMode: 'auto' });
  const id = raw(dir).schedules[0].id;
  const r = await na.call(hub, dir, 'describe', { text: 'make it 8', editId: id, edit: true });
  assert.equal(r.kind, 'changed', r.error);
  assert.equal(raw(dir).schedules.length, 1);
  assert.equal(raw(dir).schedules[0].name, long);
  assert.equal(raw(dir).schedules[0].schedule, 'mon 8:00');
  assert.equal(raw(dir).schedules[0].prompt, 'Summarize the week. Be short.');
  const ex = await na.call(hub, dir, 'example', { id: 'nope' });
  assert.equal(ex.ok, false);
});

test('e3: the Advanced form shows "read only" and keeps it on save; another choice turns it off', async () => {
  const { dir, na } = setup();
  await na.ideas(hub, dir);
  const l = await na.ideasWait(hub, dir);
  const r = na.save(hub, dir, { token: l.token, key: l.ideas[0].key });
  const { taskForm, saveTask, FORM_OPTIONS } = await import('../src/appdata/tasks.js');
  assert.ok(FORM_OPTIONS.modeHint.readOnly && FORM_OPTIONS.modeLabels.readOnly);
  const f = taskForm(hub, dir, r.saved.id);
  assert.equal(f.readOnly, true);
  // what the form sends back unchanged (automation-form.js: permissionMode "" + readOnly true)
  const send = (over) => saveTask(hub, dir, f.editId, { ...f, permissionMode: f.permissionMode || '', ...over });
  assert.equal(send({ readOnly: true }).ok, true);
  assert.equal(raw(dir).schedules[0].readOnly, true);
  assert.equal(send({ readOnly: false, permissionMode: 'auto' }).ok, true);
  assert.equal(raw(dir).schedules[0].readOnly, undefined);
  assert.equal(raw(dir).schedules[0].permissionMode, 'auto');
});
