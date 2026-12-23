// 248 e2: every session "waiting" in the left column is a row of the Inbox and the other way round – also a finished turn
// that asks nothing and nobody has looked at (item type 'unseen'). One set of sessions, both places: Active's states
// (activeView), the Inbox (inboxView) and the page's rows (decisions-model.js mergeItems). Such a row sends nothing: no
// event (system notification, Web Push, ntfy, Telegram), no Assistant ping, no small model. Plus: an Antigravity question
// found again after a restart is no new one. Fake node-pty, synthetic turn.json files, no real claude.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-unseen-248-')));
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
process.env.ZENOBLUE_INBOX_WAIT_MS = '60000';
process.env.ZENOBLUE_INBOX_POLL_MS = '50';

const approve = await import('../src/guards/approve.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { createTerminals, createTermHost } = await import('../src/sessions/terminal.js');
const data = await import('../src/appdata.js');
const { createInboxEvents, itemEvent } = await import('../src/notify/inbox-events.js');
const { createPings, pingsPath } = await import('../src/notify/pings.js');
const { decisionWaits, readPings } = await import('../src/core/stats.js');
const { coverage, inboxCount, mergeItems } = await import('../desktop/renderer/app/decisions-model.js');

const hubs = [];
const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  for (const h of hubs) h.stop();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const MIN = 60_000;
const H = 60 * MIN;
const iso = (t) => new Date(t).toISOString();
const REPORT = 'Refactored the parser. All 12 tests pass.';
const QUESTION = 'The branch is ready. Should I merge it?';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
function fakePty() {
  const procs = [];
  return {
    procs,
    spawn(file, args) {
      const p = { pid: 900000 + procs.length, file, args, writes: [], exit: null, data: null, onData(fn) { p.data = fn; }, onExit(fn) { p.exit = fn; }, write(d) { p.writes.push(d); }, resize() {}, kill() { p.exit?.({ exitCode: 0, signal: 1 }); } };
      procs.push(p);
      return p;
    },
  };
}
function setup() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  hubs.push(hub);
  return { dir, hub };
}
/** A host with live sessions: open(name, ended ms ago, text) → its last turn ended then. */
function host() {
  const { dir, hub } = setup();
  const h = createTermHost(fakePty(), hub, { asksModel: false });
  const ids = {};
  const open = (name, ago = null, text = '') => {
    const a = h.open('page-1', () => {}, dir, 'session', 'claude', { cols: 80, rows: 24 });
    assert.equal(a.ok, true, a.error);
    ids[name] = a.id;
    if (ago != null) approve.writeTurn(h.terms.info(a.id).approvals, { at: iso(Date.now() - ago), text });
    return a.id;
  };
  const nameOf = (pty) => Object.keys(ids).find((n) => ids[n] === pty) || pty;
  const box = () => data.inboxView(hub, h.terms.list());
  const active = () => data.activeView(hub, h.terms.list());
  /** "waiting" in the left column, and the sessions in the Inbox – by name. */
  const tree = () => active().active.filter((a) => a.state === 'waiting').map((a) => nameOf(a.pty)).sort();
  const inbox = () => box().items.filter((i) => i.source?.kind === 'terminal').map((i) => nameOf(i.source.pty)).sort();
  const same = (want, msg) => {
    assert.deepEqual(tree(), [...want].sort(), `left column: ${msg}`);
    assert.deepEqual(inbox(), [...want].sort(), `Inbox: ${msg}`);
    assert.equal(box().count, want.length, `count: ${msg}`);
    assert.equal(active().inbox, want.length);
  };
  return { dir, hub, h, ids, open, nameOf, box, active, same };
}

test('"waiting" in the left column ⇔ a row of the Inbox: asks, finished unseen, seen, fresh, approval, closed', () => {
  const x = host();
  x.open('asks', 5 * MIN, QUESTION);
  x.open('finished', 10 * MIN, REPORT);
  x.open('fresh', 1000, REPORT); // under the wait – not "waiting" yet
  x.open('seen', 3 * MIN, REPORT);
  x.h.watch('page-1', x.ids.seen);
  x.open('never'); // no turn yet
  x.open('finished-old', 30 * H, REPORT); // left alone for over a day too (a stale item on the page – below)
  x.open('approves', 7 * MIN, REPORT); // its next turn asks for permission – one row, the approval
  approve.createRequest(x.h.terms.info(x.ids.approves).approvals, { tool: 'Bash', input: { command: 'ls' } });
  x.same(['approves', 'asks', 'finished', 'finished-old'], 'all kinds');
  const byName = Object.fromEntries(x.box().items.map((i) => [x.nameOf(i.source.pty), i]));
  assert.deepEqual(Object.fromEntries(Object.entries(byName).map(([n, i]) => [n, i.type])), { approves: 'approval', asks: 'waiting', finished: 'unseen', 'finished-old': 'unseen' });
  const f = byName.finished;
  assert.ok(Math.abs(Date.parse(f.since) - (Date.now() - 10 * MIN)) < 5000, 'since the end of the turn, not since the wait passed');
  assert.equal(f.text, REPORT);
  assert.deepEqual([f.target.type, f.target.pty, f.target.dir], ['term', x.ids.finished, x.dir], 'where Go to chat leads');
  // the same answer has the rows: what the page draws is what the left column says
  assert.deepEqual(x.active().unseen.map((i) => i.key).sort(), [f.key, byName['finished-old'].key].sort());
  // opened → both places at once
  x.h.watch('page-1', x.ids.finished);
  x.same(['approves', 'asks', 'finished-old'], 'opened');
  // a new turn, then closed
  approve.clearTurn(x.h.terms.info(x.ids['finished-old']).approvals);
  x.same(['approves', 'asks'], 'a new turn runs');
  approve.writeTurn(x.h.terms.info(x.ids['finished-old']).approvals, { at: iso(Date.now() - 2 * MIN), text: REPORT });
  x.same(['approves', 'asks', 'finished-old'], 'it ended unseen');
  x.h.terms.kill(x.ids['finished-old']);
  x.same(['approves', 'asks'], 'closed');
  x.h.killAll();
});

test('the page: one row per session in the order of time, with its ping or stale item, no card besides, one count', () => {
  const x = host();
  x.open('asks', 50 * MIN, QUESTION);
  x.open('finished', 10 * MIN, REPORT);
  x.open('left', 60 * H, REPORT);
  const box = x.box();
  const pings = createPings({ dir: fs.mkdtempSync(path.join(tmp, 'pings-')), host: 't', summarize: null });
  pings.observe(box.items);
  const stale = [{ id: 's-left', kind: 'abandoned', state: 'open', project: 'p', target: { pty: x.ids.left }, since: iso(Date.now() - 60 * H) }];
  const rows = mergeItems(pings.list({ openOnly: true }).pings, stale, undefined, x.active().unseen);
  assert.deepEqual(rows.map((r) => [x.nameOf(r.target.pty), r.key[0]]), [['finished', 'u'], ['asks', 'p'], ['left', 's']]);
  assert.equal(inboxCount({ inbox: box.count, items: rows }), 3, 'the counter = the rows');
  assert.equal(coverage(rows, box.items).covered.size, 3);
  x.h.killAll();
});

test('a finished session sends nothing: no event for any channel, no ping, no summary call, no decision in Stats', async () => {
  const x = host();
  const events = createInboxEvents();
  const sent = [];
  events.subscribe((ev) => sent.push(ev)); // what Web Push, ntfy and Telegram listen to
  let calls = 0;
  const pings = createPings({ host: 't', summarize: async () => (calls++, { summary: 's' }) }); // the real folder (of this CCS_HOME) – what Stats reads
  const look = () => {
    const items = x.box().items;
    events.observe(items);
    pings.observe(items);
    return items;
  };
  look(); // the baseline
  x.open('finished', 10 * MIN, REPORT);
  const items = look();
  assert.deepEqual(items.map((i) => i.type), ['unseen']);
  assert.equal(itemEvent(items[0]), null);
  await pings.idle();
  assert.deepEqual([sent.length, events.since(0, events.boot).events.length, pings.list().pings.length, calls], [0, 0, 0, 0]);
  assert.ok(!fs.existsSync(pingsPath()) || !fs.readdirSync(pingsPath()).length, 'nothing written');
  assert.equal(decisionWaits(readPings(), Date.now()), null, 'Stats: no decision waited');
  // the same way, a session that asks still does
  x.open('asks', 5 * MIN, QUESTION);
  look();
  await pings.idle();
  assert.deepEqual([sent.length, sent[0].type, pings.list().pings.length, calls], [1, 'waiting', 1, 1]);
  x.h.killAll();
});

test('Mark as read: the session stops waiting in both places without being opened; a question stays; a new turn waits again', () => {
  const x = host();
  x.open('finished', 10 * MIN, REPORT);
  x.open('asks', 5 * MIN, QUESTION);
  const key = (n) => {
    const t = x.h.list().find((r) => r.id === x.ids[n]);
    return t.runId ? `${t.dir}\n${t.runId}` : `term:${t.id}`;
  };
  assert.equal(x.h.markRead(key('asks')), false, 'a question waits for an answer, not for a look');
  assert.equal(x.box().items.find((i) => i.type === 'waiting').quiet, undefined, 'and still notifies');
  assert.equal(x.h.markRead('term:nope'), false);
  x.same(['asks', 'finished'], 'nothing changed');
  assert.equal(x.h.markRead(key('finished')), true);
  x.same(['asks'], 'read');
  assert.equal(x.h.markRead(key('finished')), false, 'already');
  x.h.killAll();
});

test('after a restart no old finished session comes back – the left column, the Inbox, the count (239)', () => {
  const { dir, hub } = setup();
  const terms = createTerminals({ spawn() { throw new Error('no process here'); } }, { asksModel: false });
  const add = (n, ago, text) => {
    const key = approve.newTerminalKey();
    fs.mkdirSync(approve.approvalDir(key), { recursive: true });
    approve.writeTurn(key, { at: iso(Date.now() - ago), text });
    terms.adopt({ id: `t000${n}${key.slice(2)}`, buf: '', info: { agent: 'claude', sessionId: null, cwd: dir, approvals: key }, meta: { title: `s${n}`, cwd: dir, kind: 'session', dir, runId: null }, last: Date.now() - ago, startedAt: Date.now() - 80 * H });
  };
  [3 * MIN, H, 20 * H, 70 * H].forEach((ago, i) => add(i, ago, REPORT));
  add(9, 2 * H, QUESTION);
  const v = data.activeView(hub, terms.list());
  assert.deepEqual(v.active.filter((a) => a.state === 'waiting').map((a) => a.title), ['s9']);
  assert.deepEqual(v.unseen, []);
  assert.deepEqual(data.inboxView(hub, terms.list()).items.map((i) => i.source.title), ['s9'], 'only the open question');
  assert.equal(v.inbox, 1);
});

test('an Antigravity question on the screen of a session woken after a restart is the one from before (kept); one asked after you typed is new', async () => {
  const raw = fs.readFileSync(new URL('./fixtures/agy-permission.raw', import.meta.url), 'utf8');
  const { dir } = setup();
  const pty = fakePty();
  const terms = createTerminals(pty, { asksModel: false });
  const id = terms.adopt({ id: 't0001agy', buf: raw, info: { agent: 'antigravity', sessionId: 'c-1', cwd: dir }, meta: { title: 'agy', cwd: dir, kind: 'session', dir, runId: null }, last: Date.now() - H, startedAt: Date.now() - 2 * H, respawn: () => ({ file: '/bin/echo', argv: [], args: [], cwd: dir, env: {}, info: { agent: 'antigravity', sessionId: 'c-1', cwd: dir } }) });
  assert.equal(terms.list()[0].question, null, 'asleep: nothing asked');
  await sleep(5);
  terms.wake(id);
  assert.equal(pty.procs.length, 1);
  const show = () => pty.procs[0].data(`\x1b[2J\x1b[3J\x1b[H${raw}`);
  show();
  const q = await until(() => terms.agyQuestionOf(id), 'the question');
  assert.equal(q.kept, true);
  assert.equal(terms.agyQuestionOf(id).since, q.since);
  // answered on the screen; later the very same question again
  terms.write(id, '\r', 'page-1');
  pty.procs[0].data('\x1b[2J\x1b[3J\x1b[H> ok\r\n');
  assert.equal(terms.agyQuestionOf(id), null);
  show();
  const q2 = terms.agyQuestionOf(id);
  assert.equal(q2.id, q.id);
  assert.equal(q2.kept, undefined, 'asked now');
  terms.killAll();
});
