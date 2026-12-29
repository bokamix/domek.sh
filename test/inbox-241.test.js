// 241: one place of what waits for you – the Inbox. Its numbered list on top, ⌘D and the Assistant's sheet read one
// model (desktop/renderer/app/decisions-model.js – pure) and draw the rows with one module (brief-list.js). In a real
// page: test/manual/241-inbox.mjs (headless Chrome).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DECISION_TYPES, POINTER_MS, coverage, createHold, finishedText, inboxCount, holdOrder, keyAction, leftAloneCount, mergeItems, moveIndex, movedKeys, newestFirst, ownText, rowAnswers, rowText, selectedIndex, withUnseen } from '../desktop/renderer/app/decisions-model.js';

const src = (p) => fs.readFileSync(new URL(`../desktop/renderer/${p}`, import.meta.url), 'utf8');
const H = 3600_000;
const NOW = Date.now();
const iso = (t) => new Date(t).toISOString();

const pings = [
  { id: 'p1', key: 'approval:t1', state: 'open', project: 'api', target: { type: 'term', pty: 'pty-1' }, since: iso(NOW - 2 * H) },
  { id: 'p2', key: 'question:t2', state: 'open', project: 'web', target: { type: 'term', pty: 'pty-2' }, since: iso(NOW - 30 * H) },
  { id: 'p3', key: 'waiting:t3', state: 'dismissed', project: 'cli', target: { type: 'term', pty: 'pty-3' }, since: iso(NOW - 5 * H) },
];
const stale = [
  { id: 's2', kind: 'waiting', project: 'web', target: { pty: 'pty-2' }, since: iso(NOW - 40 * H) },
  { id: 's9', kind: 'abandoned', project: 'bot', target: { pty: 'pty-9' }, since: iso(NOW - 80 * H) },
];

test('one row per session: a ping and the stale item of its terminal are one item; the newest first (248)', () => {
  const items = mergeItems(pings, stale);
  assert.deepEqual(
    items.map((it) => it.key),
    ['p:p1', 's:s2', 's:s9'],
  );
  assert.equal(items[1].ping.id, 'p2', 'the stale item carries the ping of the same terminal');
  assert.ok(!items.some((it) => it.ping?.id === 'p3'), 'a dismissed ping is no row');
  assert.deepEqual(
    mergeItems(pings, stale, (id) => id === 'p1').map((it) => it.key),
    ['s:s2', 's:s9'],
    'acted on here: hidden until the server agrees',
  );
});

test('248: one order by the moment the item began to wait, the newest on top – no groups', () => {
  const MIN = 60_000;
  const ago = { 'streamer': 9_000, maps: 16_000, importer: 34 * MIN, 'scheduler': 46 * MIN, 'maps-2': 98 * MIN, pricing: 591 * MIN };
  const ps = Object.entries(ago).map(([n, d]) => ({ id: n, state: 'open', project: n, target: { pty: n }, since: iso(NOW - d), createdAt: iso(NOW) }));
  const st = [
    { id: 'left', kind: 'abandoned', project: 'left', target: { pty: 'left' }, since: iso(NOW - 72 * H) },
    { id: 'asks', kind: 'waiting', project: 'asks', target: { pty: 'asks' }, since: iso(NOW - 120 * H) },
  ];
  const want = [...Object.keys(ago), 'left', 'asks']; // a session asking for 5 days is under one left alone for 3
  assert.deepEqual(mergeItems([ps[3], ps[0], ps[5], ps[2], ps[4], ps[1]], [st[1], st[0]]).map((it) => it.project), want);
  assert.deepEqual(mergeItems([...ps].reverse(), st).map((it) => it.project), want);
});

test('248: a session with a ping and a stale item is one row, at the time of its open question', () => {
  // answered in the terminal and asked again: the stale item (looked at every 10 minutes) still tells of the old wait
  const again = { id: 'pn', state: 'open', project: 'web', target: { pty: 'pty-2' }, since: iso(NOW - 5_000) };
  const items = mergeItems([pings[0], again], stale);
  assert.deepEqual(items.map((it) => it.key), ['s:s2', 'p:p1', 's:s9']);
  assert.equal(items[0].since, NOW - 5_000);
  assert.equal(items[0].stale.id, 's2');
});

test('248: the cards under the list – the newest first, one without a time last', () => {
  const c = [{ key: 'a', since: iso(NOW - 2 * H) }, { key: 'n', since: null }, { key: 'b', since: iso(NOW - H) }];
  assert.deepEqual(newestFirst(c).map((i) => i.key), ['b', 'a', 'n']);
  assert.equal(c[0].key, 'a', 'the given list is not changed');
});

test('248: while the list is held (a finger, the mouse) no row moves – a new one waits, one that is gone keeps its place', () => {
  const it = (/** @type {string} */ key) => ({ key });
  const now = [it('new'), it('a'), it('b')];
  const ab = [it('a'), it('b')];
  assert.deepEqual(holdOrder(ab, now, false), { items: now, waits: false });
  assert.deepEqual(holdOrder(ab, now, true), { items: [now[1], now[2]], waits: true });
  const one = holdOrder(ab, [it('b')], true);
  assert.deepEqual(one, { items: [{ key: 'a', gone: true }, it('b')], waits: true }, 'b does not move up under the finger');
  assert.deepEqual(holdOrder(one.items, [it('b')], true).items, one.items, 'still there at the next look');
  assert.deepEqual(holdOrder(one.items, [it('b')], false), { items: [it('b')], waits: false }, 'let go: it goes');
  assert.deepEqual(holdOrder(one.items, ab, true), { items: ab, waits: false }, 'back meanwhile: a row again');
  assert.deepEqual(holdOrder([it('b'), it('a')], ab, true), { items: [it('b'), it('a')], waits: true });
  assert.deepEqual(holdOrder(null, now, true), { items: now, waits: false }, 'nothing drawn yet');
  assert.deepEqual(holdOrder([it('x')], now, true), { items: now, waits: false }, 'nothing of the old rows is left to click');
  assert.deepEqual(holdOrder([it('x')], [], true), { items: [], waits: false });
});

test('248: a held row whose key changes (a ping becomes a stale item, a finished session is left alone) stays as drawn', () => {
  const p = pings[0];
  const drawn = mergeItems([p, { id: 'q', state: 'open', project: 'z', target: { pty: 'z' }, since: iso(NOW - 9 * H) }], []);
  assert.deepEqual(drawn.map((x) => x.key), ['p:p1', 'p:q']);
  const later = mergeItems([p, { id: 'q', state: 'open', project: 'z', target: { pty: 'z' }, since: iso(NOW - 9 * H) }], [{ id: 's1', kind: 'waiting', target: { pty: 'pty-1' }, since: iso(NOW - 25 * H) }]);
  assert.deepEqual(later.map((x) => x.key), ['s:s1', 'p:q']);
  const held = holdOrder(drawn, later, true);
  assert.equal(held.items[0], drawn[0], 'the very row under the finger');
  assert.ok(held.waits && !held.items.some((x) => x.gone));
  assert.deepEqual([...movedKeys(drawn, later)], [['p:p1', 's:s1']], 'let go: what was typed goes to the new key');
  assert.deepEqual([...movedKeys(held.items, held.items)], []);
  // another question of the same session is no such change: Approve must never mean another command
  const other = mergeItems([{ ...p, id: 'p7', key: 'approval:t7' }], []);
  assert.equal(movedKeys([drawn[0]], other).size, 0);
  assert.equal(holdOrder(drawn, [...other, drawn[1]], true).items[0].gone, true);
});

test('248: the hold – a finger, or a mouse really moved on the list in the last 8 s; again() draws once let go', () => {
  let t = 1000;
  let finger = false;
  /** @type {{ fn: () => void, id: number }[]} */
  let timers = [];
  let ids = 0;
  const hold = createHold({ finger: () => finger, now: () => t, later: (fn) => (timers.push({ fn, id: ++ids }), ids), cancel: (id) => (timers = timers.filter((x) => x.id !== id)) });
  /** @type {Record<string, (e: any) => void>} */
  const on = {};
  const node = { addEventListener: (/** @type {string} */ ev, /** @type {any} */ fn) => (on[ev] = fn) };
  assert.equal(hold.watch(node), node);
  const move = (/** @type {number} */ x, o = {}) => on.pointermove({ type: 'pointermove', pointerType: 'mouse', screenX: x, screenY: 5, ...o });
  const tick = () => {
    const l = timers;
    timers = [];
    for (const x of l) x.fn();
  };
  assert.equal(hold.held(), false);
  move(1);
  assert.equal(hold.held(), true);
  t += POINTER_MS;
  assert.equal(hold.held(), false, 'a resting mouse lets go');
  move(1);
  assert.equal(hold.held(), false, 'a row drawn under a resting mouse is no move');
  move(2, { pointerType: 'touch' });
  assert.equal(hold.held(), false, 'touch is the finger’s business');
  move(3);
  let drawn = 0;
  hold.again(() => drawn++);
  hold.again(() => drawn++);
  assert.equal(timers.length, 1, 'one look at a time');
  tick();
  assert.equal(drawn, 0, 'still held');
  on.pointerleave({});
  assert.equal(hold.held(), false);
  tick();
  assert.equal(drawn, 1);
  finger = true;
  hold.again(() => drawn++);
  tick();
  assert.equal(drawn, 1, 'a finger holds too');
  finger = false;
  hold.stop();
  tick();
  assert.equal(drawn, 1, 'stopped');
});

test('248: ⌘D works by key on the rows as drawn – a new one above, a gone one skipped, what a key means', () => {
  const rows = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  assert.equal(selectedIndex([{ key: 'new' }, ...rows], 'b', 1), 2, 'a new row above: the selection stays on its item');
  assert.equal(selectedIndex([rows[0], rows[2]], 'b', 1), 1, 'done: the next one');
  assert.equal(selectedIndex([rows[0]], 'b', 1), 0, 'done and last: the one before');
  const gone = [rows[0], { key: 'b', gone: true }, rows[2]];
  assert.equal(selectedIndex(gone, 'b', 1), 2, 'gone but still drawn (held): the next one');
  assert.equal(selectedIndex([rows[0], { key: 'b', gone: true }], 'b', 1), 0);
  assert.equal(selectedIndex([], 'b', 1), -1);
  assert.equal(selectedIndex(rows, null, 0), 0, 'just opened: the first');
  assert.equal(moveIndex(gone, 0, 'j'), 2);
  assert.equal(moveIndex(gone, 2, 'ArrowUp'), 0);
  assert.equal(moveIndex(gone, 2, 'ArrowDown'), 2, 'the last one: stays');
  assert.deepEqual([moveIndex(gone, 2, 'Home'), moveIndex(gone, 0, 'End'), moveIndex([], 0, 'j'), moveIndex(rows, 0, 'q')], [0, 2, -1, null]);
  const acts = [{ kind: 'answer', n: 1 }, { kind: 'answer', n: 2 }, { kind: 'own' }, { kind: 'go' }, { kind: 'close' }];
  assert.equal(keyAction('2', acts), acts[1]);
  assert.equal(keyAction('Enter', acts), acts[0]);
  assert.equal(keyAction('Enter', acts.slice(2)), acts[3], 'no proposed answer: Go to chat, never Close');
  assert.equal(keyAction('3', acts), undefined, 'a key this item has no action for: nothing');
  assert.equal(keyAction('m', acts), undefined);
  assert.equal(keyAction('q', acts), null, 'not a key of the window');
  assert.equal(keyAction('m', [{ kind: 'read' }])?.kind, 'read');
});

test('248 e2: a finished session nobody has looked at – a row in the same order, one per session, covered, counted once', () => {
  const fin = (/** @type {string} */ n, /** @type {number} */ ago) => ({ type: 'unseen', key: `unseen:pty-${n}:x`, project: `fin-${n}`, source: { pty: `pty-${n}`, title: 'Fix the login' }, target: { type: 'term', pty: `pty-${n}` }, since: iso(NOW - ago), text: 'All 12 tests pass.' });
  const unseen = [fin('5', H), fin('6', 3 * H), fin('9', 79 * H)]; // pty-9 is a session left alone too
  const items = mergeItems(pings, stale, undefined, unseen);
  assert.deepEqual(items.map((it) => it.key), ['u:unseen:pty-5:x', 'p:p1', 'u:unseen:pty-6:x', 's:s2', 's:s9'], 'the newest first, all kinds together');
  const row = items[0];
  assert.equal(row.since, NOW - H);
  assert.deepEqual(rowText(row), { text: 'Finished “Fix the login” – you have not looked yet. It said: All 12 tests pass.', pending: false });
  assert.equal(finishedText({}), 'Finished – you have not looked yet.');
  assert.equal(ownText(row), 'session');
  assert.equal(items[4].unseen.key, 'unseen:pty-9:x', 'the row of the session left alone knows it');
  assert.equal(leftAloneCount(items), 0, 'pty-9 is an Inbox item now – not counted a second time');
  assert.equal(inboxCount({ inbox: 5, items }), 5, 'p1, p2 and three finished – the server counts them');
  const box = [{ key: 'approval:t1', type: 'approval', source: { pty: 'pty-1' } }, ...unseen];
  const { covered } = coverage(mergeItems(pings.map((p) => ({ ...p, freeText: true })), stale, undefined, unseen), box);
  assert.ok(unseen.every((u) => covered.has(u.key)), 'no card besides the row');
  // the Inbox's older answer still has a finished session that is read by now: no card for it, not counted
  const older = [box[0], ...unseen];
  assert.deepEqual(withUnseen(older, unseen, (k) => k === unseen[0].key).map((i) => i.key), [box[0].key, unseen[1].key, unseen[2].key], 'acted on here');
  assert.deepEqual(withUnseen(older, []).map((i) => i.key), [box[0].key], 'gone in the left column’s newer answer');
  // marked as read here: gone before the server says so; a ping of the same session is the row
  assert.ok(!mergeItems([], [], (id) => id === unseen[0].key, unseen).some((it) => it.unseen === unseen[0]));
  assert.deepEqual(mergeItems([{ id: 'p5', state: 'open', target: { pty: 'pty-5' }, since: iso(NOW) }], [], undefined, [unseen[0]]).map((it) => it.key), ['p:p5']);
});

test('248: texts and wiring – no "oldest", the first row is what Start with opens, ⌘D acts on the rows as drawn', () => {
  for (const f of ['app/inbox-pilot.js', 'app/assistant-panel.js']) {
    assert.doesNotMatch(src(f), /Start with the oldest|waited longest/);
    assert.match(src(f), /start\.onclick = \(\) => goTo(Item)?\(items\[0\]\)/);
  }
  const dec = src('app/decisions.js');
  assert.match(dec, /const items = dl\.shown;\n  const to = moveIndex\(items, dl\.idx, k\);/);
  assert.match(dec, /keyAction\(k, itemActions\(it\)\)/);
  assert.match(src('app/brief-list.js'), /listHold = \(\) => createHold\(\{ finger: fingerOn \}\)/);
  assert.match(src('app/data.js'), /setUnseen\(a\.unseen\)/, 'the rows come with the states of the left column');
});

test('coverage: an Inbox item that is a row has no card – by the ping key, else by the terminal / the run', () => {
  const inbox = [
    { key: 'approval:t1', type: 'approval', source: { pty: 'pty-1' } },
    { key: 'question:t2', type: 'question', source: { pty: 'pty-2' } },
    { key: 'waiting:t3', type: 'waiting', source: { pty: 'pty-3' } }, // its ping dismissed – a card
    { key: 'miss:t1', type: 'missing_output', runId: 'r1', source: { pty: 'pty-1' } }, // no decision – a card
  ];
  const rows = mergeItems(pings.map((p) => ({ ...p, replies: [{ id: 'r0', label: 'Yes' }] })), stale);
  const { covered, cardRows } = coverage(rows, inbox);
  assert.deepEqual([...covered].sort(), ['approval:t1', 'question:t2']);
  assert.equal(cardRows.size, 0);
  // an older server: no key on the ping – the terminal says which item it is
  const old = mergeItems(pings.map(({ key, ...p }) => ({ ...p, freeText: true })), []);
  assert.deepEqual([...coverage(old, inbox).covered].sort(), ['approval:t1', 'question:t2']);
  // a stale row whose ping was dismissed: one session – its row, no card
  assert.deepEqual([...coverage(mergeItems([], [{ id: 's3', kind: 'waiting', target: { pty: 'pty-3' }, since: iso(NOW) }]), inbox).covered], ['waiting:t3']);
  // a question the row cannot answer (several questions, no replies, no text): the card stays, the Inbox leaves the row out
  const multi = coverage(mergeItems([{ id: 'p9', key: 'question:t2', state: 'open', replies: [], freeText: false, target: { pty: 'pty-2' } }], []), inbox);
  assert.equal(multi.covered.size, 0);
  assert.deepEqual([...multi.cardRows], ['p:p9']);
  assert.ok(rowAnswers({ replies: [], freeText: true }) && !rowAnswers({ replies: [] }));
  assert.equal(coverage(null, null).covered.size, 0);
  for (const t of ['approval', 'question', 'waiting', 'input']) assert.ok(DECISION_TYPES.has(t), t);
  assert.ok(!DECISION_TYPES.has('missing_output'));
});

test('one count: the Inbox items + drafts + sessions left alone that are no Inbox item', () => {
  const items = mergeItems(pings, stale);
  assert.equal(leftAloneCount(items), 1, 'only the finished session left open (s9) – s2 waits and is the Inbox item of p2');
  assert.equal(inboxCount({ inbox: 4, drafts: 1, items }), 6);
  assert.equal(inboxCount({ inbox: 0 }), 0);
});

test('wiring: the Inbox draws the list on top, no Needs you in the left column, every count through the model', () => {
  const ib = src('app/inbox-pilot.js');
  assert.match(ib, /briefList\(\{ goTo: goToItem, changed: \(\) => renderInboxBrief\(\), detail: rowDetail \}\)/);
  assert.match(ib, /const items = newestFirst\(all\.filter\(\(i\) => !covered\.has\(i\.key\)\)\)/, 'an item that is a row has no card');
  assert.match(ib, /return briefItems\(\)\.filter\(\(it\) => !cardRows\.has\(it\.key\)\)/, 'a row the Inbox leaves to its card');
  assert.match(ib, /box\.replaceChildren\(sl\.top, sl\.hello, sl\.brief, sl\.far, sl\.dyn/, 'the list on top, its own part');
  assert.match(ib, /'Always in this session'/, 'an approval keeps "Always in this session" in its row');
  assert.match(src('app/assistant-panel.js'), /ap\.list = briefList\(/, 'the sheet draws the same rows');
  assert.doesNotMatch(src('app/assistant-panel.js'), /function buildRow\(/, 'no second copy of the rows');
  assert.match(src('app/chat.js'), /inboxTotal = \(\) => inboxTotalOf\(/);
  assert.match(src('app/briefing.js'), /return mergeItems\(bf\.pings, bf\.stale, isHidden, bf\.unseen, bf\.far\)/);
  assert.doesNotMatch(src('index.html'), /id="needsYou"/);
  assert.match(src('index.html'), /id="sideBrief"/, "a phone's Projects tab: Needs you is the Inbox's list");
  assert.match(ib, /export function renderSideBrief\(\)/);
  assert.match(ib, /const brief = !dir && briefSupported\(\) && bf\.loaded \? briefItems\(\) : null;/, "the phone's All projects: the same list");
  assert.doesNotMatch(src('app/sidebar.js'), /needsEl|'side:needs'/);
  assert.match(src('pwa/sw.js'), /'app\/brief-list\.js'/);
});
