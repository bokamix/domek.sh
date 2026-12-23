// 218 / 244 e2: what of the Timeline is live (desktop/renderer/timeline.js) – by the app's Active list (one definition of
// "live") + external sessions flagged live – and the filters: All / Automations / Commits, no second list of sessions
// (no Active / Conversations chips, no session rows under Now). The page script runs in a vm with a tiny stand-in for
// the DOM; no server, no agent.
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
    active: () => st.act,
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
  for (const id of ['s1', 's2', 'r1', 'r2']) assert.equal(m.has({ ref: id }, DIR), true, id);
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

const chips = (root) => root.all('tl-chip').filter((c) => !String(c.attrs.class).includes('tl-pchip')).map((c) => c.text.replace(/\d+$/, ''));
const run = (ref, o = {}) => ({ ref, name: `R ${ref}`, outcome: 'done', at: ago(1), ...o });

test('the filters: All / Automations / Commits – in a project and in the Inbox', async () => {
  const projects = [{ dir: DIR, name: 'a', entries: 1 }, { dir: OTHER, name: 'b', entries: 1 }];
  const { T } = page({ act: { active: [term('s1')] }, projects });
  const root = T.view({ dir: DIR, runs: [] });
  const all = T.globalView();
  await tick();
  assert.deepEqual(J(chips(root)), ['All', 'Automations', 'Commits']);
  assert.deepEqual(J(chips(all)), ['All', 'Automations', 'Commits']);
});

test('Now: conversations are counted, not listed; live runs come before the limit of 4', async () => {
  const detail = { sessions: [sess('a'), sess('b')], runs: ['1', '2', '3', '4', '5', '6'].map((x) => run(x)), commits: [{ hash: 'abc', subject: 'a commit' }] };
  const { T } = page({ act: { active: [term('6', { type: 'run', pty: null }), term('a')] }, now: { count: 9, counts: { sessions: 2, runs: 6, commits: 1 }, detail } });
  const root = T.view({ dir: DIR, runs: [] });
  await tick();
  assert.match(root.text, /2 conversations · 6 runs · 1 commit/);
  assert.equal(root.all('tl-sess').length, 0);
  assert.deepEqual(root.all('tl-run').map((r) => r.all('tl-row-title')[0].text), ['R 6', 'R 1', 'R 2', 'R 3']);
  assert.match(root.text, /\+2 more/);
  assert.match(root.text, /a commit/);
  chipOf(root, 'Commits').attrs.onclick();
  assert.equal(root.all('tl-run').length, 0);
  assert.match(root.text, /a commit/);
});

test('Now with conversations only: the node stays, without a list; an opened entry keeps its conversations, live ones marked', async () => {
  const en = { id: 'e1', to: ago(30), from: ago(31), title: 'Entry', detail: { sessions: [sess('s1'), sess('gone', { live: true })], runs: [], commits: [] } };
  const { st, T } = page({ act: { active: [term('s1')] }, entries: [en], now: { count: 1, counts: { sessions: 1 }, detail: { sessions: [sess('s1')], runs: [], commits: [] } } });
  const p = { dir: DIR, runs: [] };
  const root = T.view(p);
  await tick();
  assert.match(root.text, /Not written up yet/);
  assert.equal(root.all('tl-now')[0].all('tl-detail').length, 0);
  root.all('tl-entry')[0].all('tl-card')[0].attrs.onclick({ target: { closest: () => null } });
  const titles = () => root.all('tl-sess').map((r) => r.all('tl-row-title')[0].text);
  assert.deepEqual(titles(), ['S s1live', 'S gone']);
  const n = st.draws;
  st.act = { active: [term('s1', { lastAt: ago(0) })] };
  T.view(p);
  assert.equal(st.draws, n, 'only its last activity moved – nothing is drawn');
  st.act = { active: [] };
  T.view(p);
  assert.deepEqual(titles(), ['S s1', 'S gone'], 'ended – no badge');
});
