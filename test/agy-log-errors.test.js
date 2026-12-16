// 209: a model error of Antigravity (HTTP 429 "Individual quota reached…") is only in agy's CLI log – it shows in
// Messages (a failed result, by time between the steps), ends the turn (not "working") and goes into the history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-agy-err-')));
const home = path.join(tmp, 'agy-home');
process.env.ZENOBLUE_AGY_HOME = home; // never the real ~/.gemini
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const live = await import('../src/agents/antigravity-live.js');
const { chatEntries } = await import('../src/sessions/chat-entries.js');

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'agy-quota.agylog');
const CONV = '11111111-2222-4333-8444-555555555555';
// the log's times are local (glog, no zone) – the steps' UTC times are made from the same local clock
const local = (h, m, s = 0) => new Date(2026, 11, 14, h, m, s).toISOString();
const REF = new Date(2026, 11, 15, 9, 0).getTime(); // the log's mtime: gives the year

const writeTranscript = (steps) => {
  const dir = path.join(home, 'brain', CONV, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), steps.map((s, i) => JSON.stringify({ step_index: i, status: 'DONE', ...s })).join('\n') + '\n');
};
const STEPS = [
  { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: local(17, 20), content: '<USER_REQUEST>\nfix the tests\n</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: local(17, 21), content: 'Looking.', tool_calls: [{ name: 'list_dir', args: { DirectoryPath: '"/x"' } }] },
  { type: 'GENERIC', source: 'MODEL', created_at: local(17, 22), content: 'a b c' },
];
const logCopy = (name, text) => {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, text);
  fs.utimesSync(f, REF / 1000, REF / 1000);
  return f;
};

test('parser: only "agent executor error:" lines, duplicates of other processes in the same seconds dropped, local time', () => {
  const errs = live.agyLogErrors(fs.readFileSync(FIXTURE, 'utf8'), { refMs: REF });
  assert.equal(errs.length, 1);
  const e = errs[0];
  assert.equal(e.atMs, new Date(2026, 11, 14, 17, 26, 53, 676).getTime());
  assert.equal(e.kind, 'ResourceExhausted');
  assert.equal(e.code, 429);
  assert.equal(e.resetsIn, '2h14m39s');
  assert.equal(e.message, 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h14m39s.');
  assert.match(e.text, /^Antigravity error \(HTTP 429\): Individual quota reached\. .*Resets in 2h14m39s \(around 19:41\)\.$/);
  // a log written early in January: a December line is of the year before
  const jan = live.agyLogErrors('E1231 23:59:00.000001 1 errorreport.go:287] agent executor error: boom', { refMs: new Date(2027, 0, 1, 1).getTime() });
  assert.equal(new Date(jan[0].atMs).getFullYear(), 2026);
  assert.equal(jan[0].text, 'Antigravity error: boom');
  // the same error a minute later is a new one
  const two = live.agyLogErrors('E1214 10:00:00.0 1 errorreport.go:1] agent executor error: x\nE1214 10:01:00.0 1 errorreport.go:1] agent executor error: x', { refMs: REF });
  assert.equal(two.length, 2);
});

test('fromAntigravitySteps: the error is a failed result after the last step and the turn ends with it', () => {
  const errors = live.agyLogErrors(fs.readFileSync(FIXTURE, 'utf8'), { refMs: REF });
  const t = live.fromAntigravitySteps(STEPS, { errors });
  assert.equal(t.turn.state, 'error');
  assert.match(t.turn.text, /Individual quota reached/);
  const entries = chatEntries(t.events);
  const last = entries.at(-1);
  assert.equal(last.type, 'result');
  assert.equal(last.ok, false);
  assert.match(last.error, /^Antigravity error \(HTTP 429\): Individual quota reached/);
  assert.equal(entries.filter((x) => x.type === 'result').length, 1);
  // between the steps by time: a later step (the user went on after the reset) comes after it, the turn is its own
  const more = [...STEPS, { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: local(20, 0), content: '<USER_REQUEST>\nagain\n</USER_REQUEST>' }];
  const t2 = live.fromAntigravitySteps(more, { errors });
  const e2 = chatEntries(t2.events);
  const ri = e2.findIndex((x) => x.type === 'result');
  assert.ok(ri > 0 && e2[ri + 1]?.role === 'user' && e2[ri + 1].text === 'again');
  assert.equal(t2.turn.state, 'working');
  // an error of an earlier conversation in the same log (before this one's first step) is not shown
  const old = live.fromAntigravitySteps(STEPS.map((s) => ({ ...s, created_at: local(18, 0) })), { errors });
  assert.ok(!old.events.some((e) => e.type === 'result'));
  assert.equal(old.turn.state, 'working');
});

test('live Messages: the error from the log shows, working is false; the live turn ends with "error"; history reads it too', () => {
  writeTranscript(STEPS);
  const text = fs.readFileSync(FIXTURE, 'utf8');
  const head = text.split('\n').filter((l) => !l.startsWith('E')).join('\n');
  const log = logCopy('s.agylog', head);
  const info = { agent: 'antigravity', logPath: log, startedAt: Date.now() };
  const before = live.antigravityLiveTurn(info);
  assert.equal(before.turn.state, 'working');
  assert.equal(before.moved, false);
  const m0 = live.antigravitySessionMessages(info, 0);
  assert.ok(!m0.entries.some((e) => e.type === 'result'));
  // agy hits its quota: only the log changes
  fs.writeFileSync(log, text);
  fs.utimesSync(log, REF / 1000, REF / 1000 + 1);
  const r = live.antigravityLiveTurn(info);
  assert.equal(r.turn.state, 'error');
  assert.equal(r.moved, true); // a new error moves it (terminal.js: the turn ended → Inbox)
  assert.equal(r.busy, false);
  const m = live.antigravitySessionMessages(info, 0);
  assert.equal(m.working, false);
  const err = m.entries.at(-1);
  assert.equal(err.type, 'result');
  assert.equal(err.ok, false);
  assert.match(err.error, /Individual quota reached.*Resets in 2h14m39s/);
  // the history when the session ends (the adapter reads the log before removing it)
  const h = live.readAntigravityConversation(CONV, home, { logFile: log });
  assert.ok(chatEntries(h.events).some((e) => e.type === 'result' && !e.ok && /quota/.test(e.error)));
  assert.equal(h.turn.state, 'error');
  // without a log: as before
  assert.ok(!live.readAntigravityConversation(CONV, home).events.some((e) => e.type === 'result'));
});
