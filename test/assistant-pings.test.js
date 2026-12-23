// 210 e1: the Assistant's panel backend – pings of Inbox events (src/notify/pings.js), their summaries (a fake small
// model), quick replies and the reset of the panel's conversation (no memory – removed, DECYZJE 2026-12-15)
// (src/sessions/assistant-reset.js); plus the whole path through domek serve (a terminal approval and question →
// pings → a quick reply decides them). Fake `claude` only (CCS_CLAUDE_BIN), temporary CCS_HOME, no discovery.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-pings-')));
const fake = path.join(tmp, 'fake-claude.mjs');
const modelLog = path.join(tmp, 'model.log');
// the "small model": logs its stdin, answers one JSON object (a summary + replies, or points)
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(modelLog)}, JSON.stringify(input) + '\\n');
  const result = JSON.stringify({ summary: 'MODEL: the agent wants a decision.', replies: ['Yes, go ahead', 'No, stop', 'Yes, go ahead', 'Wait', 'Extra'], points: ['p from model'] });
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }));
});
`,
  { mode: 0o755 },
);
Object.assign(process.env, {
  CCS_CLAUDE_BIN: fake,
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
  HERMES_HOME: path.join(tmp, 'no-hermes'),
  CCS_HOME: path.join(tmp, 'home'),
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
});

const P = await import('../src/notify/pings.js');
const R = await import('../src/sessions/assistant-reset.js');
const A = await import('../src/sessions/assistant.js');
const { readRun, runFile } = await import('../src/core/store.js');
const { assistantRaw } = await import('../src/sessions/assistant-env.js');
const data = await import('../src/appdata.js');

const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 20000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}

// ---------- Inbox items of every kind (the shapes of appdata.inboxView) ----------
const approval = {
  type: 'approval',
  key: 'approval:t-0123456789ab:r1',
  dir: '/p/alpha',
  project: 'alpha',
  source: { kind: 'terminal', pty: 'pty1', title: 'Deploy', agent: 'claude' },
  what: 'Bash',
  termKey: 't-0123456789ab',
  requestId: 'r1',
  approval: { tool: 'Bash', title: 'Bash', detail: 'TOKEN=abc ./deploy.sh --prod' },
};
const question = {
  type: 'question',
  key: 'question:pty2:q1',
  dir: '/p/beta',
  project: 'beta',
  source: { kind: 'terminal', pty: 'pty2', title: 'Refactor', agent: 'claude' },
  what: 'Which env?',
  question: { id: 'q1', questions: [{ question: 'Which env?', choices: ['staging', 'prod'] }] },
};
const waiting = {
  type: 'waiting',
  key: 'waiting:pty3:2026-12-14T10:00:00.000Z',
  dir: '/p/gamma',
  project: 'gamma',
  source: { kind: 'terminal', pty: 'pty3', title: 'Docs', agent: 'hermes' },
  what: 'waits for your answer',
  since: '2026-12-14T10:00:00.000Z',
  text: 'I updated the README. Should I also publish the docs site?',
};
const input = {
  type: 'input',
  key: 'input:run1:req1',
  dir: '/p/delta',
  project: 'delta',
  runId: 'run1',
  requestId: 'req1',
  inputType: 'choice',
  options: ['A', 'B', 'C'],
  what: 'Pick a variant',
  automation: 'Nightly',
};
const others = [
  { type: 'agent', key: 'agent:claude:logged-out', what: 'signed out' },
  { type: 'paid_api', key: 'paid:/p/x', dir: '/p/x', what: 'Allow paid API?' },
  { type: 'missing_output', key: 'missing:run2:report', dir: '/p/x', what: 'report.md' },
  { type: 'output', key: 'output:run2:x', dir: '/p/x', what: 'x' },
];

let n = 0;
const freshDir = () => path.join(tmp, `pings-${++n}`);
function fakeDeps() {
  const calls = [];
  const rec =
    (name) =>
    async (...a) => {
      calls.push([name, ...a]);
      return { ok: true };
    };
  return {
    calls,
    deps: {
      termDecide: rec('termDecide'),
      chatDecide: rec('chatDecide'),
      ptyAnswer: rec('ptyAnswer'),
      ptyReply: rec('ptyReply'),
      answerInput: rec('answerInput'),
    },
  };
}

test('a ping for every kind that needs the user (065), none for signed out / paid API / outputs; quick replies', async () => {
  const p = P.createPings({ dir: freshDir(), summarize: null });
  const out = p.observe([approval, question, waiting, input, ...others]);
  assert.equal(out.created.length, 4);
  await p.idle();
  const { pings, open } = p.list();
  assert.equal(open, 4);
  const by = Object.fromEntries(pings.map((x) => [x.kind, x]));
  assert.deepEqual(Object.keys(by).sort(), ['approval', 'input', 'question', 'waiting']);
  assert.deepEqual(
    by.approval.replies.map((r) => r.label),
    ['Approve', 'Deny'],
  );
  assert.deepEqual(
    by.question.replies.map((r) => r.label),
    ['staging', 'prod'],
  );
  assert.deepEqual(
    by.input.replies.map((r) => r.label),
    ['A', 'B', 'C'],
  );
  assert.deepEqual(by.waiting.replies, []); // no model → no proposals, free text allowed
  assert.equal(by.waiting.freeText, true);
  assert.equal(by.approval.freeText, false);
  // the fallback summary: the question / the command without its secret / the end of the message
  assert.match(by.approval.summary.text, /deploy\.sh --prod/);
  assert.ok(!JSON.stringify(pings).includes('abc'), 'a secret never reaches a ping');
  assert.equal(by.approval.summary.by, 'fallback');
  assert.equal(by.approval.summary.state, 'done');
  assert.match(by.waiting.summary.text, /publish the docs site\?/);
  assert.equal(by.waiting.agentName, 'Hermes');
  assert.equal(by.waiting.session, 'Docs');
  assert.equal(by.approval.target.type, 'term');
  assert.ok(
    pings.every((x) => x.replies.every((r) => !('act' in r))),
    'acts stay on the server',
  );
  // 241: the Inbox item's key goes with it – the Inbox shows that item as the ping's row, not as a card too
  assert.equal(by.approval.key, approval.key);
});

test('no duplicates: the same item polled again, or seen by a second host, is one ping', async () => {
  const dir = freshDir();
  let calls = 0;
  const summarize = async () => {
    calls++;
    return { summary: 'S', replies: [] };
  };
  const a = P.createPings({ dir, host: 'serve', summarize });
  const b = P.createPings({ dir, host: 'app', summarize });
  a.observe([approval]);
  a.observe([approval]);
  b.observe([approval]);
  await a.idle();
  await b.idle();
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 1);
  assert.equal(calls, 1, 'the summary is asked once, by the host that wrote the ping');
  assert.equal(a.list().pings[0].summary.text, 'S');
});

test('a ping closes when its item leaves the Inbox, reopens when it comes back; dismissed stays dismissed; another host does not close what it never saw', async () => {
  const dir = freshDir();
  const a = P.createPings({ dir, host: 'app', summarize: null });
  const s = P.createPings({ dir, host: 'serve', summarize: null });
  a.observe([approval, question]);
  // serve never saw these (not its terminals) – its empty Inbox closes nothing
  assert.deepEqual(s.observe([]).closed, []);
  assert.equal(a.list().open, 2);
  // answered in the terminal: gone from the app's Inbox → answered elsewhere
  const r = a.observe([question]);
  assert.deepEqual(r.closed, [P.pingIdOf(approval.key)]);
  const closed = a.get(P.pingIdOf(approval.key));
  assert.equal(closed.state, 'answered');
  assert.equal(closed.closedBy, 'elsewhere');
  // a terminal missing from one poll and back: the same ping again, open
  assert.deepEqual(a.observe([approval, question]).reopened, [P.pingIdOf(approval.key)]);
  assert.equal(a.list().open, 2);
  // dismissed: never reopened
  assert.equal(a.dismiss(P.pingIdOf(question.key)).ok, true);
  a.observe([approval]);
  a.observe([approval, question]);
  assert.equal(a.get(P.pingIdOf(question.key)).state, 'dismissed');
  assert.equal(a.list({ openOnly: true }).pings.length, 1);
});

test('248: the same item back – its time stays when it only went missing, moves when it was asked again after closing', () => {
  const dir = freshDir();
  let t = Date.parse('2026-12-14T10:00:00Z');
  const at = (ms) => new Date(ms).toISOString();
  const a = P.createPings({ dir, host: 'app', summarize: null, now: () => t });
  const it = { ...approval, since: at(t - 3600_000) };
  a.observe([it]);
  t += 60_000;
  a.observe([]);
  t += 60_000;
  assert.equal(a.observe([it]).reopened.length, 1);
  assert.equal(a.get(P.pingIdOf(it.key)).since, it.since);
  a.observe([]);
  t += 60_000;
  assert.equal(a.observe([{ ...it, since: at(t) }]).reopened.length, 1);
  assert.equal(a.get(P.pingIdOf(it.key)).since, at(t), 'the new wait, not the one before');
  // e2: the same question back with its session after a restart of serve (kept) – as old as it was
  const q = { ...it, type: 'question', key: 'question:pty-1:agy-1', since: at(t - 5 * 3600_000), question: { id: 'agy-1', questions: [{ question: 'Run it?', choices: ['Yes', 'No'] }] } };
  a.observe([q]);
  t += 60_000;
  a.observe([]);
  t += 10 * 60_000;
  assert.equal(a.observe([{ ...q, since: at(t), question: { ...q.question, kept: true } }]).reopened.length, 1);
  assert.equal(a.get(P.pingIdOf(q.key)).since, q.since, 'not the newest on the list');
});

test('a ping nobody has seen for a while is closed by any host (the host that made it stopped)', async () => {
  const dir = freshDir();
  let t = Date.parse('2026-12-14T10:00:00Z');
  const a = P.createPings({ dir, host: 'app', summarize: null, now: () => t });
  a.observe([waiting]);
  const s = P.createPings({ dir, host: 'serve', summarize: null, now: () => t });
  t += 60_000;
  assert.deepEqual(s.observe([]).closed, []);
  t += P.STALE_MS;
  assert.deepEqual(s.observe([]).closed, [P.pingIdOf(waiting.key)]);
});

test('quick replies go to the session with the Inbox calls; an answered ping cannot be answered twice', async () => {
  const { calls, deps } = fakeDeps();
  const items = new Map([approval, question, waiting, input].map((i) => [i.key, i]));
  const p = P.createPings({ dir: freshDir(), summarize: null, deps, getItem: async (k) => items.get(k) || null });
  p.observe([...items.values()]);
  const id = (it) => P.pingIdOf(it.key);
  const ra = await p.reply({ pingId: id(approval), choice: 'r0' });
  assert.equal(ra.ok, true, ra.error);
  assert.equal(ra.ping.state, 'answered');
  assert.equal(ra.ping.closedBy, 'panel');
  assert.equal(ra.ping.answer, 'Approve');
  assert.deepEqual(calls.shift(), ['termDecide', 't-0123456789ab', 'r1', 'allow']);
  assert.equal((await p.reply({ pingId: id(approval), choice: 'r1' })).code, 409);
  assert.equal(calls.length, 0);
  // a question's option (by index) → the PTY's answer
  assert.equal((await p.reply({ pingId: id(question), choice: 1 })).ok, true);
  assert.deepEqual(calls.shift(), ['ptyAnswer', 'pty2', 'q1', [{ pick: 1 }]]);
  // own text to a session that waits for an answer → the PTY
  assert.equal((await p.reply({ pingId: id(waiting), text: 'Yes, publish it' })).ok, true);
  assert.deepEqual(calls.shift(), ['ptyReply', 'pty3', 'Yes, publish it']);
  // an automation's request → answerInput
  assert.equal((await p.reply({ pingId: id(input), choice: 'r2' })).ok, true);
  assert.deepEqual(calls.shift(), ['answerInput', 'run1', 'req1', { choice: 'C' }]);
  // an unknown reply, an unknown ping
  assert.equal((await p.reply({ pingId: 'p-0000000000000000', choice: 'r0' })).ok, false);
});

test('a reply to a request that is no longer waiting closes the ping and sends nothing', async () => {
  const { calls, deps } = fakeDeps();
  const p = P.createPings({ dir: freshDir(), summarize: null, deps, getItem: async () => null });
  p.observe([approval]);
  const r = await p.reply({ pingId: P.pingIdOf(approval.key), choice: 'r0' });
  assert.equal(r.ok, false);
  assert.equal(r.gone, true);
  assert.equal(calls.length, 0);
  assert.equal(p.get(P.pingIdOf(approval.key)).state, 'answered');
});

test('a deferred automation call (defer:) gets Approve / Deny through chatDecide', async () => {
  const { calls, deps } = fakeDeps();
  const it = {
    type: 'approval',
    key: 'defer:run9:h1',
    dir: '/p/x',
    project: 'x',
    source: { kind: 'run', runId: 'run9', title: 'Nightly' },
    what: 'Bash',
    runId: 'run9',
    deferRun: true,
    requestId: 'h1',
    approval: { tool: 'Bash' },
  };
  const p = P.createPings({ dir: freshDir(), summarize: null, deps, getItem: async () => it });
  p.observe([it]);
  assert.equal((await p.reply({ pingId: P.pingIdOf(it.key), choice: 'r1' })).ok, true);
  assert.deepEqual(calls[0], ['chatDecide', '/p/x', 'run9', 'defer:h1', 'deny']);
});

test('the summary by the small model (fake claude): stored once, up to 3 different replies for a waiting session; a failure keeps the fallback', async () => {
  fs.rmSync(modelLog, { force: true });
  const dir = freshDir();
  const p = P.createPings({ dir }); // the default summarize: claude -p (here the fake)
  p.observe([waiting, approval]);
  await p.idle();
  const w = p.get(P.pingIdOf(waiting.key));
  assert.equal(w.summary.by, 'model');
  assert.equal(w.summary.text, 'MODEL: the agent wants a decision.');
  assert.deepEqual(
    w.replies.map((r) => r.label),
    ['Yes, go ahead', 'No, stop', 'Wait'],
  );
  assert.ok(w.replies.every((r) => r.suggested));
  const a = p.get(P.pingIdOf(approval.key));
  assert.deepEqual(
    a.replies.map((r) => r.label),
    ['Approve', 'Deny'],
    'an approval keeps its own buttons',
  );
  const log = fs.readFileSync(modelLog, 'utf8');
  assert.match(log, /publish the docs site/);
  assert.ok(!log.includes('TOKEN=abc'), 'secrets are redacted before the model');
  // polled again: no second call
  p.observe([waiting, approval]);
  await p.idle();
  assert.equal(fs.readFileSync(modelLog, 'utf8').trim().split('\n').length, 2);
  // a failing model → the fallback, done
  const q = P.createPings({ dir: freshDir(), summarize: async () => Promise.reject(new Error('no model')) });
  q.observe([question]);
  await q.idle();
  const qq = q.get(P.pingIdOf(question.key));
  assert.equal(qq.summary.by, 'fallback');
  assert.equal(qq.summary.state, 'done');
  assert.equal(qq.summary.text, 'Which env?');
});

// ---------- the reset of the panel's conversation ----------

function addTurns(chatId, count) {
  const f = runFile(assistantRaw(), chatId, 'jsonl');
  let s = '';
  for (let i = 0; i < count; i++) {
    s += `${JSON.stringify({ type: 'user', ccsPrompt: true, message: { role: 'user', content: [{ type: 'text', text: `question ${i}` }] } })}\n`;
    s += `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `answer ${i}` }] } })}\n`;
  }
  fs.appendFileSync(f, s);
}
const at = (s) => new Date(s); // local time

test('reset: none on the day the conversation started, before 4:00 of the next day, or without messages', () => {
  const r = A.newAssistantChat();
  assert.equal(R.resetDue(at('2026-12-14T10:00:00')).reason, null); // adopted now
  assert.equal(R.resetDue(at('2026-12-14T23:00:00')).reason, null); // no message yet
  addTurns(r.chatId, 3);
  assert.equal(R.resetDue(at('2026-12-14T23:00:00')).reason, null);
  assert.equal(R.resetDue(at('2026-12-15T03:59:00')).reason, null);
  assert.equal(R.resetDue(at('2026-12-15T04:01:00')).reason, 'daily');
  assert.equal(R.lastBoundary(at('2026-12-15T03:00:00')).getDate(), 14);
});

test('reset after the date: the old conversation ended (kept in history), a new current one', async () => {
  const old = A.newAssistantChat().chatId;
  R.resetDue(at('2026-12-14T10:00:00'));
  addTurns(old, 2);
  const r = R.maybeResetAssistant({ now: at('2026-12-15T09:00:00') });
  assert.equal(r.reset, 'daily');
  assert.equal(r.oldChatId, old);
  assert.notEqual(r.chatId, old);
  assert.equal(r.extraction, undefined, 'nothing is carried over to the new conversation');
  assert.equal(A.currentAssistantChat(), r.chatId);
  const was = readRun(assistantRaw(), old);
  assert.ok(was, 'the old conversation stays in the history');
  assert.equal(was.chat.open, false);
  assert.doesNotMatch(fs.readFileSync(path.join(assistantRaw(), 'CLAUDE.md'), 'utf8'), /question|answer 0|remember/i, 'no memory in its instructions');
  // the new one is not reset again the same day
  assert.equal(R.maybeResetAssistant({ now: at('2026-12-15T09:05:00') }).reset, null);
});

test('reset after the limit of exchanges (same day); the default open does it, a picked conversation is adopted, not reset', async () => {
  const hub = { onChange() {} };
  // the real clock from here on (assistantOpenFor has no other): a conversation of its own – the one the tests above
  // left counts from 2026-12-15, so past the next 4:00 it was due for the daily reset
  A.newAssistantChat();
  const o = data.assistantOpenFor(hub);
  assert.equal(o.ok, true);
  addTurns(o.chatId, R.RESET_EXCHANGES - 1);
  assert.equal(R.resetDue(new Date()).reason, null);
  addTurns(o.chatId, 1);
  // a conversation picked in the left column (by id) is opened as it is
  assert.equal(data.assistantOpenFor(hub, { chatId: o.chatId }).chatId, o.chatId);
  const n = data.assistantOpenFor(hub);
  assert.equal(n.ok, true);
  assert.equal(n.reset, 'limit');
  assert.equal(n.previousChatId, o.chatId);
  assert.notEqual(n.chatId, o.chatId);
  assert.equal(data.assistantOpenFor(hub).chatId, n.chatId);
  // an OPEN long conversation picked from the left column counts from then: not cut at its next default open
  const long = A.newAssistantChat().chatId;
  addTurns(long, R.RESET_EXCHANGES + 5);
  data.assistantOpenFor(hub, { chatId: long });
  const again = data.assistantOpenFor(hub);
  assert.equal(again.chatId, long, 'adopted, not reset');
  assert.equal(again.reset, undefined);
  addTurns(long, R.RESET_EXCHANGES);
  assert.equal(R.resetDue(new Date()).reason, 'limit', '40 new messages since it was picked');
});

test('from the real Inbox: a session whose last message asks pings, a plain "done" does not (065)', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'inbox-')));
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' });
  const since = new Date(Date.now() - 600_000).toISOString();
  const terms = [
    { id: 'ptyAsk', dir, agent: 'claude', title: 'Asks', waiting: { since, text: 'Should I deploy now?', asks: true } },
    { id: 'ptyDone', dir, agent: 'claude', title: 'Done', waiting: { since, text: 'Done, the tests pass.', asks: false } },
  ];
  const items = data.inboxView(hub, terms).items;
  const p = P.createPings({ dir: freshDir(), summarize: null });
  p.observe(items);
  const { pings } = p.list();
  assert.equal(pings.length, 1);
  assert.equal(pings[0].kind, 'waiting');
  assert.equal(pings[0].session, 'Asks');
  assert.match(pings[0].summary.text, /Should I deploy now\?/);
});

// ---------- the whole path through domek serve ----------

test('domek serve: a terminal approval and question → pings (assistantPings) → quick replies decide them; no memory API', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { startServer } = await import('../src/server/serve.js');
  const ap = await import('../src/guards/approve.js');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'proj-')));
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'pings-test-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN, localSocket: false });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const call = async (name, args = []) =>
      (
        await (
          await fetch(`${base}/api/${name}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
            body: JSON.stringify(args),
          })
        ).json()
      ).result;
    const key = 't-00000000bbbb';
    ap.writeTerminalHooks(key, { dir, title: 'Deploy' });
    const req = ap.createRequest(key, { tool: 'Bash', input: { command: './deploy.sh --prod' } });
    const q = ap.createRequest(key, {
      tool: 'AskUserQuestion',
      input: { questions: [{ question: 'Which env?', options: [{ label: 'staging' }, { label: 'prod' }] }] },
      extra: { kind: 'question' },
    });
    await call('inbox'); // the server's own poll does the same every 4 s
    const list = await until(
      async () => {
        const l = await call('assistantPings');
        return l.open === 2 && l.pings.every((x) => x.summary.state === 'done') ? l : null;
      },
      20000,
      'two pings with summaries',
    );
    const pa = list.pings.find((x) => x.kind === 'approval');
    const pq = list.pings.find((x) => x.kind === 'question');
    assert.equal(pa.project, path.basename(dir));
    assert.equal(pa.summary.by, 'model');
    assert.deepEqual(
      pq.replies.map((r) => r.label),
      ['staging', 'prod'],
    );
    const r1 = await call('assistantPingReply', [{ pingId: pa.id, choice: 'r0' }]);
    assert.equal(r1.ok, true, r1.error);
    assert.equal(ap.readDecision(key, req.id).decision, 'allow');
    const r2 = await call('assistantPingReply', [{ pingId: pq.id, choice: 'r1' }]);
    assert.equal(r2.ok, true, r2.error);
    assert.ok(ap.readDecision(key, q.id), 'the question was answered');
    assert.equal((await call('assistantPings', [{ openOnly: true }])).open, 0);
    assert.equal((await call('assistantPingDismiss', ['p-0000000000000000'])).ok, false);
  } finally {
    await srv.close();
    hub.stop?.();
  }
});
