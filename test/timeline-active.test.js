// 218: the Timeline's "Active" filter (desktop/renderer/timeline.js) – only what lives now, by the app's Active list
// (one definition of "live") + external sessions flagged live; its counter, the empty state, a session opened long ago,
// live ones first in "Now" before the limit of 4, no redraw while nothing changed. The page script runs in a vm with a
// tiny stand-in for the DOM; no server, no agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const DIR = '/p/a';
const OTHER = '/p/b';
const J = (x) => JSON.parse(JSON.stringify(x));
const tick = () => new Promise((r) => setTimeout(r, 5));
const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();

/** A node of the stand-in DOM: attributes, children, text. */
class El {
  constructor(tag, attrs = {}, kids = []) {
    this.tag = tag;
    this.attrs = attrs || {};
    this.dataset = {};
    this.kids = kids.flat(Infinity).filter((k) => k != null && k !== false);
    this.style = { setProperty() {} };
    this.classList = { add() {}, remove() {}, contains: () => false };
    this.isConnected = false;
  }
  get firstChild() {
    return this.kids[0] || null;
  }
  get text() {
    return this.kids.map((k) => (k instanceof El ? k.text : String(k))).join('');
  }
  all(cls, out = []) {
    for (const k of this.kids)
      if (k instanceof El) {
        if (String(k.attrs.class || '').split(' ').includes(cls)) out.push(k);
        k.all(cls, out);
      }
    return out;
  }
  addEventListener() {}
  querySelector() {
    return null;
  }
}

function page({ act = null, now = null, entries = [], hasMore = false, projects = [] } = {}) {
  const st = { act, draws: 0, asked: [], opened: [] };
  const answer = (o) => {
    st.asked.push(J(o));
    return Promise.resolve(J({ ok: true, entries, hasMore, next: hasMore ? 'x' : null, total: entries.length, now, projects }));
  };
  const window = { ccs: { journalTimeline: (_d, o) => answer(o), journalTimelineAll: answer }, innerHeight: 800 };
  vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/timeline.js', import.meta.url), 'utf8'), { window, requestAnimationFrame: () => {}, console });
  window.zbTimeline.init({
    h: (tag, attrs, ...kids) => new El(tag, attrs, kids),
    I: () => '',
    fullDate: String,
    agentIcon: () => '',
    agentName: () => 'Claude Code',
    swatch: () => '#000',
    isPhone: () => false,
    reduceMotion: () => true,
    busy: () => false,
    openSource: (dir, x) => st.opened.push(['source', dir, x.ref]),
    openActive: (a) => st.opened.push(['active', a.runId || a.pty]),
    active: () => st.act,
    unreadOf: () => false,
    plainTitle: (t) => String(t || ''),
    stateMark: (s) => `<${s}>`,
    withSig: (el) => el,
    patchKids: (root, kids) => (st.draws++, (root.kids = kids.flat(Infinity).filter(Boolean))),
  });
  return { st, T: window.zbTimeline };
}
const chipOf = (root, label) => root.all('tl-chip').find((c) => c.text.startsWith(label));
const term = (id, o = {}) => ({ type: 'term', pty: `pty-${id}`, runId: id, dir: DIR, project: 'a', agent: 'claude', title: `T ${id}`, state: 'idle', startedAt: ago(1), ...o });
const sess = (ref, o = {}) => ({ ref, kind: 'session', agent: 'claude', title: `S ${ref}`, at: ago(1), live: false, ...o });

test('liveModel: the Active list is what counts – idle and sleeping too; a stale flag of domek\'s own session does not', () => {
  const { liveModel } = page().T;
  const act = { active: [term('s1'), term('s2', { state: 'sleeping' }), term('r1', { type: 'run', pty: null, state: 'working' }), term('r2', { type: 'run', pty: null, state: 'waiting' }), term('x', { dir: OTHER })] };
  const m = liveModel({ act, dir: DIR, sources: [{ dir: DIR, x: sess('ended', { live: true }) }, { dir: DIR, x: sess('s1', { live: true }) }] });
  assert.deepEqual(J(m.sessions.map((x) => x.ref)), ['s1', 's2']);
  assert.deepEqual(J(m.runs.map((x) => x.ref)), ['r1', 'r2']);
  assert.equal(m.n, 4);
  assert.equal(m.has(sess('ended', { live: true }), DIR), false);
  assert.equal(m.has(sess('s1'), DIR), true);
  assert.equal(m.has(sess('s1'), OTHER), false, 'the same id in another folder is another session');
  assert.equal(liveModel({ act }).n, 5, 'every project');
  assert.equal(liveModel({ act, dir: OTHER }).n, 1);
});

test('liveModel: external sessions by their live flag, once, whichever list tells of them', () => {
  const { liveModel } = page().T;
  const x = sess('ext-claude-u1', { kind: 'external', sessionId: 'u1', live: true });
  assert.equal(liveModel({ act: { active: [] }, sources: [{ dir: DIR, x }] }).n, 1);
  // the project's own list is fresher than the flag in the journal's answer
  const row = (active) => ({ id: 'ext-claude-u1', kind: 'external', agent: 'claude', sessionId: 'u1', name: 'Outside', active });
  assert.equal(liveModel({ act: { active: [] }, dir: DIR, runs: [row(false)], sources: [{ dir: DIR, x }] }).n, 0);
  assert.equal(liveModel({ act: { active: [] }, dir: DIR, runs: [row(true)], sources: [{ dir: DIR, x }] }).n, 1);
  // in the Active list as well (by its session id or under its ext- key)
  for (const a of [{ sessionId: 'u1' }, { runId: 'ext-claude-u1' }, { runId: 'other', sessionId: 'u1' }]) {
    const m = liveModel({ act: { active: [{ type: 'external', dir: DIR, agent: 'claude', title: 'Outside', state: 'idle', ...a }] }, dir: DIR, runs: [row(true)], sources: [{ dir: DIR, x }] });
    assert.equal(m.n, 1);
    assert.equal(m.has(x, DIR), true);
  }
});

test('Active: an old open session and every live row (no limit of 4), the counter, entries with a live source only', async () => {
  const act = { active: [term('old', { startedAt: ago(24 * 9), title: 'Open for days' }), ...[1, 2, 3, 4, 5].map((i) => term(`s${i}`)), term('run', { type: 'run', pty: null, title: 'Nightly', state: 'waiting' })] };
  const en = (id, sessions) => ({ id, to: ago(30), from: ago(31), title: `Entry ${id}`, detail: { sessions, runs: [], commits: [{ hash: 'abc', subject: 'a commit' }] } });
  const { st, T } = page({ act, entries: [en('with', [sess('s1'), sess('gone')]), en('without', [sess('gone2', { live: true })])], hasMore: true });
  const root = T.view({ dir: DIR, runs: [] });
  await tick();
  assert.equal(chipOf(root, 'Active').text, 'Active7', 'the counter shows under All too');
  chipOf(root, 'Active').attrs.onclick();
  assert.equal(root.all('tl-active-row').length, 7);
  assert.match(root.text, /7 active now/);
  assert.match(root.text, /6 conversations · 1 automation run/);
  assert.match(root.text, /Open for days/);
  assert.match(root.text, /Nightlywaiting for you/);
  assert.match(root.text, /Entry with/);
  assert.doesNotMatch(root.text, /Entry without/);
  assert.equal(root.all('tl-sentinel').length, 0, 'no paging through the whole journal');
  root.all('tl-active-row')[0].attrs.onclick();
  assert.deepEqual(st.opened, [['active', 'old']], 'opened as its row in the left column');
});

test('Active: nothing lives – it says so; a session that ends leaves the list and the counter; no redraw without a change', async () => {
  const { st, T } = page({ act: { active: [term('s1'), term('s2')] }, now: { count: 1, counts: { sessions: 1 }, detail: { sessions: [sess('s1', { live: true })], runs: [], commits: [] } } });
  const p = { dir: DIR, runs: [] };
  const root = T.view(p);
  await tick();
  chipOf(root, 'Active').attrs.onclick();
  const n = st.draws;
  st.act = { active: [term('s1', { lastAt: ago(0) }), term('s2')] };
  T.view(p);
  assert.equal(st.draws, n, 'only its last activity moved – nothing is drawn');
  st.act = { active: [term('s2')] };
  T.view(p);
  assert.equal(root.all('tl-active-row').length, 1);
  assert.equal(chipOf(root, 'Active').text, 'Active1');
  st.act = { active: [] };
  T.view(p);
  assert.equal(root.all('tl-active-row').length, 0);
  assert.equal(chipOf(root, 'Active').text, 'Active0');
  assert.match(root.text, /Nothing is active right now/);
  assert.match(root.text, /No open sessions and no automations running in this project/);
});

test('All / Conversations: Now lists the live ones first, before its limit of 4', async () => {
  const sessions = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => sess(x));
  const { T } = page({ act: { active: [term('f'), term('e')] }, now: { count: 6, counts: { sessions: 6 }, detail: { sessions, runs: [], commits: [] } } });
  const root = T.view({ dir: DIR, runs: [] });
  await tick();
  const titles = () => root.all('tl-sess').map((r) => r.all('tl-row-title')[0].text);
  assert.deepEqual(titles(), ['S elive', 'S flive', 'S a', 'S b']);
  assert.match(root.text, /\+2 more/);
  chipOf(root, 'Conversations').attrs.onclick();
  assert.deepEqual(titles(), ['S elive', 'S flive', 'S a', 'S b']);
});

test('Inbox: every project together with its label; a picked project narrows it', async () => {
  const act = { active: [term('s1'), term('s2', { dir: OTHER, project: 'b' })] };
  const projects = [{ dir: DIR, name: 'a', entries: 1 }, { dir: OTHER, name: 'b', entries: 1 }];
  const { T } = page({ act, projects });
  const root = T.globalView();
  await tick();
  chipOf(root, 'Active').attrs.onclick();
  assert.match(root.text, /2 active now2 conversations in 2 projects/);
  assert.deepEqual(root.all('tl-proj').map((x) => x.text), ['a', 'b']);
  chipOf(root, 'Bb').attrs.onclick();
  await tick();
  assert.equal(root.all('tl-active-row').length, 1);
  assert.equal(chipOf(root, 'Active').text, 'Active1');
});
