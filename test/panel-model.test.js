// 262: the right panel – names that keep their end, the sign of a file's type, what the search marks, how an automation is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoState, autoWhen, fileBadge, markedPieces, markRanges, splitName } from '../desktop/renderer/app/panel-model.js';
import { searchFiles } from '../src/files/find.js';

test('splitName: a long name keeps its extension and the letters before it; nothing is lost', () => {
  assert.deepEqual(splitName('index.ts'), ['index.ts', '']);
  assert.deepEqual(splitName('discount-rules-for-returning-customers.test.ts'), ['discount-rules-for-returning-custom', 'ers.test.ts']);
  assert.deepEqual(splitName('legacy-voucher-campaign-2025.json'), ['legacy-voucher-campaign-2', '025.json']);
  assert.equal(splitName('a-very-long-backup-of-photos.tar.gz')[1], 'tos.tar.gz');
  assert.equal(splitName('feature/returning-customer-discounts')[1], 'discounts');
  assert.equal(splitName('a_folder_without_any_extension_x')[1].length, 6);
  for (const n of ['.eslintrc.production.json', 'x'.repeat(300), `${'x'.repeat(40)}.ts`, 'Zdjęcia z wakacji nad morzem.jpeg', '👩‍👩‍👧‍👦'.repeat(9), 'My report. Final version 2.docx', '']) assert.equal(splitName(n).join(''), n, n);
});
test('splitName: never cuts inside a character', () => {
  const nfd = 'długa-nazwa-pliku-zażółć.ts'.normalize('NFD');
  assert.doesNotMatch(splitName(nfd)[1], /^\p{M}/u);
  for (let i = 0; i < 9; i++) {
    const [a, b] = splitName(`${'a'.repeat(20)}${'👩‍👧'.repeat(2)}${'b'.repeat(i)}.ts`);
    assert.doesNotMatch(a, /[\ud800-\udbff\u200d]$/);
    assert.doesNotMatch(b, /^[\udc00-\udfff\u200d]/);
  }
  assert.deepEqual(splitName('מסמך-ארוך-מאוד-עם-שם.txt'), ['מסמך-ארוך-מאוד-עם-שם.txt', '']); // right to left: one piece
});

test('fileBadge: known types have their sign, letter case does not matter, the rest is a file', () => {
  const b = (n) => ((x) => `${x.text}|${x.kind}`)(fileBadge(n));
  assert.equal(b('a.ts'), 'TS|ts');
  assert.equal(b('BasketSummary.TSX'), 'TS|ts');
  assert.equal(b('x.mjs'), 'JS|js');
  assert.equal(b('package.json'), '{}|json');
  assert.equal(b('checkout.css'), '#|css');
  assert.equal(b('README.md'), 'MD|md');
  assert.equal(b('hero-banner.png'), '|img');
  for (const n of ['.env.example', '.gitignore', 'Makefile', '.ts', 'constructor', 'a.__proto__', 'x.']) assert.equal(b(n), '|file', n);
});

const marked = (name, q) => {
  const [a, b] = splitName(name);
  const r = markRanges(name, q);
  return [...markedPieces(a, 0, r), ...markedPieces(b, a.length, r)].map(([t, hit]) => (hit ? `[${t}]` : t)).join('');
};
test('markRanges: letter case, accents, several words, a path, a hit over the place where the name is cut', () => {
  assert.equal(marked('applyDiscountToBasket.ts', 'discount'), 'apply[Discount]ToBasket.ts');
  assert.equal(marked('index.ts', 'discount'), 'index.ts');
  assert.equal(marked('Żółw.md', 'zolw'), '[Żółw].md');
  assert.equal(marked('Żółw.md'.normalize('NFD'), 'ZOL'), `[${'Żół'.normalize('NFD')}]w.md`);
  assert.equal(marked('zolw.md', 'żółw'), '[zolw].md');
  assert.equal(marked('basket-of-goods.js', 'goods bas'), '[bas]ket-of-[goods].js');
  assert.equal(marked('basket.js', 'src/bas'), '[bas]ket.js');
  assert.equal(marked('parts', 'src/parts/'), '[parts]');
  assert.equal(marked('banana.js', 'ana nan'), 'b[anan]a.js');
  assert.equal(marked('discount-rules-for-returning-customers.test.ts', 'customers.test'), 'discount-rules-for-returning-[custom][ers.test].ts');
  assert.equal(marked('a.js', ''), 'a.js');
  assert.equal(marked('a.js', '/'), 'a.js');
});
test('what the server finds by a name is marked in it', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-mark-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const n of ['Żółw Łódź.md', 'ÉTÉ.txt', 'straße.css', 'plain.js', 'Ångström.json'].flatMap((x) => [x, `d-${x}`.normalize('NFD')])) fs.writeFileSync(path.join(dir, n), '');
  for (const q of ['zolw', 'łodz', 'ete', 'stra', 'PLAIN', 'angstrom', 'ż']) {
    const r = await searchFiles(dir, q);
    assert.ok(r.items.length, q);
    for (const it of r.items) assert.ok(markRanges(it.name, q).length, `${q} in ${it.name}`);
  }
});

const auto = (status, x = {}, s = {}) => ({ enabled: true, scheduleLabel: 'daily at 09:00', nextLabel: 'tomorrow 09:00', state: { status, ...x }, ...s });
test('autoState: a failed last run is never green and says why', () => {
  const f = autoState(auto('failed', { line: 'Failed 02:00: npm test', last: { error: 'npm test failed: 3 tests' } }));
  assert.deepEqual([f.tone, f.head, f.why, f.failed], ['err', 'Last run failed', 'npm test failed: 3 tests', true]);
  assert.equal(autoState(auto('failing', { last: { reason: 'timeout' } })).why, 'time limit');
  assert.equal(autoState(auto('failed', { last: { error: 'raw' } }), (x) => (x ? 'plain words' : x)).why, 'plain words');
  const p = autoState(auto('paused', { line: 'Paused after 3 failures in a row: boom', last: { error: 'boom' } }, { enabled: false }));
  assert.deepEqual([p.tone, p.head, p.why, p.failed], ['err', 'Paused after 3 failures in a row', 'boom', true]);
  assert.deepEqual([autoState(auto('ok')).tone, autoState(auto('ok')).head, autoState(auto('ok')).failed], ['ok', '', false]);
});
test('autoState: every status of the server has its look; only failures count as failed', () => {
  const tones = { invalid: 'err', paused: 'err', disabled: 'off', waiting: 'wait', running: 'run', 'waiting-limit': 'idle', 'catch-up-pending': 'idle', blocked: 'wait', failing: 'err', failed: 'err', notes: 'note', ok: 'ok', stopped: 'idle', never: 'idle' };
  const src = fs.readFileSync(new URL('../src/core/autostate.js', import.meta.url), 'utf8');
  const said = [...src.matchAll(/\[status, line\] = \[(?:lf\.note \? )?'([\w-]+)'(?: : '([\w-]+)')?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean);
  assert.ok(said.length > 10);
  for (const s of said) assert.ok(tones[s], `${s} is known here`);
  for (const [s, tone] of Object.entries(tones)) {
    const st = autoState(auto(s, { line: 'Something' }));
    assert.equal(st.tone, tone, s);
    assert.ok(st.label, s);
    assert.equal(st.failed, ['paused', 'failing', 'failed'].includes(s), s);
  }
  assert.equal(autoState({ enabled: true, error: 'schedule: what?' }).tone, 'err');
  assert.equal(autoState({ enabled: false }).tone, 'off');
  assert.equal(autoState({ enabled: true }).label, 'Not run yet');
});
test('autoWhen: when, and what comes next', () => {
  assert.deepEqual(autoWhen(auto('ok')), ['daily at 09:00', 'next tomorrow 09:00']);
  assert.deepEqual(autoWhen(auto('disabled', {}, { enabled: false, nextLabel: 'disabled' })), ['daily at 09:00', 'turned off']);
  assert.deepEqual(autoWhen(auto('ok', {}, { nextLabel: 'finished' })), ['daily at 09:00', 'finished']);
  assert.deepEqual(autoWhen(auto('invalid', {}, { error: 'x', nextLabel: 'error' })), ['daily at 09:00']);
});
