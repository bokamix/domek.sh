// Learn – lessons, progress in <DOMEK_HOME>/learn.json (atomic, 0600), done / skip / undo / auto, auto-completion
// from the data (fake facts and a real Hub with a temporary home), the API through domek serve and its four places.
import './_agy-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRendererApp, readRendererCss } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-learn-')));
process.env.ZENOBLUE_HOME = path.join(tmp, 'home');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_PTY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');

const learn = await import('../src/core/learn.js');
const { Hub } = await import('../src/core/hub.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

test('lessons: 10–14, in the four groups, each with a title, a short text and a Show me target or tip', () => {
  const L = learn.LESSONS;
  assert.ok(L.length >= 10 && L.length <= 14, `${L.length} lessons`);
  assert.equal(new Set(L.map((l) => l.id)).size, L.length, 'unique ids');
  const groups = new Set(learn.GROUPS.map((g) => g.id));
  assert.deepEqual([...groups], ['basics', 'automations', 'phone', 'advanced']);
  for (const g of groups) assert.ok(L.some((l) => l.group === g), `group ${g} has lessons`);
  for (const l of L) {
    assert.ok(groups.has(l.group), l.id);
    assert.ok(l.title && l.title.length < 50, l.id);
    const sentences = l.text.split(/(?<=[.!?])\s+/).length;
    assert.ok(sentences >= 2 && sentences <= 4, `${l.id}: ${sentences} sentences`);
    assert.ok(l.show && (l.show.targets.length || l.show.tip), `${l.id} show`);
    assert.doesNotMatch(l.text, /\$\d|zenobot|price|free/i, `${l.id}: no prices / old names`);
  }
  assert.equal(L[0].id, 'welcome', 'the first lesson is the intro (onboarding 110)');
});

test('autoDone: facts → lessons', () => {
  assert.deepEqual([...learn.autoDone({})], []);
  const all = learn.autoDone({ projects: 1, automations: 2, runs: 1, webhooks: 1, paired: 1, notify: true });
  assert.deepEqual([...all].sort(), ['add-project', 'automation', 'notify', 'phone', 'run-result', 'webhook']);
  assert.deepEqual([...learn.autoDone({ projects: 3, automations: 0, runs: 0 })], ['add-project']);
});

test('state + mark: done / skip / undo / auto, stored atomically (0600), undo is not auto-completed again', async () => {
  const file = path.join(tmp, 'p1', 'learn.json');
  const now = new Date('2026-12-07T10:00:00Z');
  let s = learn.learnStateFrom({}, { file, now });
  assert.equal(s.done, 0);
  assert.equal(s.total, learn.LESSONS.length);
  assert.equal(s.next.id, 'welcome');
  assert.equal(s.hintDismissed, false);
  assert.equal(fs.existsSync(file), false, 'nothing written while nothing changed');

  s = learn.learnStateFrom({ projects: 1, automations: 1 }, { file, now });
  assert.equal(s.done, 2);
  const ap = s.lessons.find((l) => l.id === 'add-project');
  assert.equal(ap.state, 'done');
  assert.equal(ap.auto, true);
  assert.equal(ap.at, now.toISOString());
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['learn.json'], 'no temp file left');

  const opts = { file, now };
  s = await learn.learnMark(null, 'welcome', 'done', opts);
  assert.equal(s.lessons[0].state, 'done');
  assert.equal(s.lessons[0].auto, false);
  s = await learn.learnMark(null, 'session', 'skip', opts);
  assert.equal(s.lessons.find((l) => l.id === 'session').state, 'skipped');
  assert.equal(s.skipped, 1);
  assert.equal(s.next.id, 'inbox', 'next = the first open lesson');

  // undo an auto-completed lesson: open, and the facts do not complete it again
  s = await learn.learnMark(null, 'add-project', 'undo', opts);
  assert.equal(s.lessons.find((l) => l.id === 'add-project').state, 'open');
  s = learn.learnStateFrom({ projects: 5 }, opts);
  assert.equal(s.lessons.find((l) => l.id === 'add-project').state, 'open');

  // auto (a signal from the page): only for a lesson the user never touched
  s = await learn.learnMark(null, 'inbox', 'auto', opts);
  assert.equal(s.lessons.find((l) => l.id === 'inbox').auto, true);
  s = await learn.learnMark(null, 'session', 'auto', opts);
  assert.equal(s.lessons.find((l) => l.id === 'session').state, 'skipped', 'a skipped lesson stays skipped');

  s = await learn.learnMark(null, null, 'dismissHint', opts);
  assert.equal(s.hintDismissed, true);
  s = await learn.learnMark(null, null, 'showHint', opts);
  assert.equal(s.hintDismissed, false);

  assert.equal((await learn.learnMark(null, 'nope', 'done', opts)).ok, false);
  assert.equal((await learn.learnMark(null, 'welcome', 'rm -rf', opts)).ok, false);
  // a broken file = no progress, not a crash
  fs.writeFileSync(file, '{oops');
  assert.equal(learn.learnStateFrom({}, opts).done, 0);
});

test('collectFacts from a real Hub: a project with an automation and a webhook automation; a remote device session', async () => {
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj);
  saveConfig(proj, {
    schedules: [
      { id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'say a' },
      { id: 'w', name: 'W', webhook: true, prompt: 'hook' },
    ],
  });
  registerProject(proj, { approve: true });
  const hub = new Hub({ mode: 'serve', only: proj }).start();
  try {
    const { createSession } = await import('../src/server/serve-auth.js');
    createSession({ ua: 'iPhone', remote: true });
    const f = await learn.collectFacts(hub);
    assert.equal(f.projects, 1);
    assert.equal(f.automations, 2);
    assert.equal(f.webhooks, 1);
    assert.equal(f.paired, 1);
    assert.equal(f.notify, false);
    const s = await learn.learnState(hub);
    const st = (id) => s.lessons.find((l) => l.id === id).state;
    assert.equal(st('add-project'), 'done');
    assert.equal(st('automation'), 'done');
    assert.equal(st('webhook'), 'done');
    assert.equal(st('phone'), 'done');
    assert.equal(st('run-result'), 'open');
    assert.ok(fs.existsSync(path.join(process.env.ZENOBLUE_HOME, 'learn.json')), 'stored in the Zeno data folder');

    // through domek serve: the same actions
    const srv = await startServer({ hub, host: '127.0.0.1', port: 0, noToken: true, localSocket: false });
    try {
      const api = async (name, args) => (await (await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) })).json()).result;
      const a = await api('learnState', []);
      assert.equal(a.total, learn.LESSONS.length, JSON.stringify(a).slice(0, 300));
      assert.equal(a.done, 4);
      const b = await api('learnMark', ['welcome', 'done']);
      assert.equal(b.done, 5);
      assert.equal(b.lessons[0].state, 'done');
      const c = await api('learnMark', ['welcome', 'undo']);
      assert.equal(c.done, 4);
      const bad = await api('learnMark', ['welcome', 'explode']);
      assert.equal(bad.ok, false);
    } finally {
      await srv.close?.();
    }
  } finally {
    hub.stop?.();
  }
});

test('learnState / learnMark in all four places, allowed from the phone (not LOCAL_ONLY)', () => {
  const serve = read('src/server/serve.js');
  assert.match(serve, /learnState: async \(\) => \(await import\('\.\.\/core\/learn\.js'\)\)\.learnState\(hub\)/);
  assert.match(serve, /learnMark: async \(id, action\) => /);
  const localOnly = serve.match(/const LOCAL_ONLY = new Set\(\[([^\]]*)\]\)/)[1];
  assert.doesNotMatch(localOnly, /learn/);
  assert.match(read('desktop/main.js'), /handle\('ccs:learnState'/);
  assert.match(read('desktop/main.js'), /handle\('ccs:learnMark'/);
  assert.match(read('desktop/preload.cjs'), /learnState: \(\) => ipcRenderer\.invoke\('ccs:learnState'\)/);
  assert.match(read('desktop/preload.cjs'), /learnMark: \(id, action\) => ipcRenderer\.invoke\('ccs:learnMark', id, action\)/);
  assert.match(read('desktop/renderer/web-api.js'), /learnState: api\('learnState'\)/);
  assert.match(read('desktop/renderer/web-api.js'), /learnMark: api\('learnMark'\)/);
});

// ---------- 130 e2 ----------
test('e2: Review and ⌘K complete themselves from the page; run lessons point at the run row (Sessions, 244) first', () => {
  const by = Object.fromEntries(learn.LESSONS.map((l) => [l.id, l]));
  assert.equal(by.review.auto, 'page');
  assert.equal(by.palette.auto, 'page');
  for (const id of ['run-result', 'verifier']) {
    assert.equal(by[id].show.targets[0], '.sessions .actrow.run', id);
    assert.equal(by[id].show.expand, undefined, `${id}: nothing folded to open any more`);
    assert.ok(by[id].show.targets.includes('#newTask'), `${id}: the old fallback stays`);
    assert.ok(!by[id].show.targets.includes('.task-row'), `${id}: no selector that does not exist`);
  }
  // the phone lesson: the left column's button on a computer, else Settings → Phone & Remote (a phone has no button)
  assert.deepEqual(by.phone.show.targets, ['#phoneBtn']);
  assert.equal(by.phone.show.else.view, 'settings:phone');
});

test('e2: learnStamp follows learn.json; learnMark tells the Hub (every page refreshes); the snapshot carries learnAt', async () => {
  const file = path.join(tmp, 'p-e2', 'learn.json');
  assert.equal(learn.learnStamp(file), 0, 'no file → 0');
  let changes = 0;
  const hub = { onChange: () => changes++, dirs: () => [], engines: new Map() };
  await learn.learnMark(hub, 'palette', 'auto', { file });
  assert.equal(changes, 1, 'a stored change → hub.onChange');
  const st1 = learn.learnStamp(file);
  assert.ok(st1 > 0);
  await learn.learnMark(hub, 'palette', 'auto', { file }); // already done – nothing stored
  assert.equal(changes, 1, 'nothing stored → no change event');
  assert.equal((await learn.learnMark(null, 'review', 'auto', { file })).lessons.find((l) => l.id === 'review').state, 'done', 'no hub is fine');
  const { snapshot } = await import('../src/appdata.js');
  const snap = snapshot({ dirs: () => [], engines: new Map() });
  assert.equal(snap.learnAt, learn.learnStamp(), 'snapshot.learnAt = the stamp of the real progress file');
});

test('e2: the page – hint on Overview too, fast reload on learnAt, Review / ⌘K signals, Voice only when there, theme colours', () => {
  const app = readRendererApp();
  assert.match(app, /patchKids\(main, \[head, banner, prs, sessions, tasks, [^\]]*(?:ctx\.)?learnHint\(\)\]/, 'Next to learn on the Overview');
  assert.match(app, /(?:ctx\.)?learnLoad\(learnAt !== (?:ctx\.)?learnV\.mt\)/, 'a new learnAt forces the reload');
  assert.match(app, /action === 'apply' \|\| action === 'dismiss'\)\) (?:ctx\.)?learnAuto\('review'\)/);
  assert.match(app, /function commandPaletteDlg\(\) \{[\s\S]{0,80}(?:ctx\.)?learnAuto\('palette'\)/);
  assert.match(app, /tab === 'voice' && !window\.zbDictation/);
  const css = readRendererCss();
  const spot = css.match(/\.learn-spot \{[^}]*\}/)[0];
  assert.doesNotMatch(spot, /rgb\(238 168 124/, 'no fixed dark-theme colour in the ring');
  assert.match(spot, /var\(--accent\)/);
  assert.match(css, /\.learn-hint-txt \{[^}]*-webkit-line-clamp: 2/, 'a long title wraps to two lines');
});
