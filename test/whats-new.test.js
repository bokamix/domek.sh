// 176: What's new – the CHANGELOG.md parser (src/whats-new.js) on the real file and on edge cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseChangelog, inline, splitPoint, whatsNew, cmpVer } from '../src/core/whats-new.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const textOf = (tokens) => tokens.map((t) => t.v).join('');

test('the real CHANGELOG.md: versions newest first, dates, titled points, 0.0.2 present', () => {
  const text = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  const { versions } = parseChangelog(text);
  const released = versions.filter((v) => !v.unreleased);
  assert.ok(released.length >= 1);
  for (let i = 1; i < released.length; i++) assert.ok(cmpVer(released[i - 1].version, released[i].version) > 0, 'newest first');
  for (const v of released) {
    assert.match(v.date || '', /^\d{4}-\d{2}-\d{2}$/, `${v.version} has a date`);
    for (const s of v.sections) {
      assert.ok(s.items.length > 0);
      assert.ok(['added', 'changed', 'fixed', 'removed', 'deprecated', 'security', 'other', 'notes'].includes(s.kind));
      for (const it of s.items) {
        assert.ok(it.title || it.text.length, 'a point has content');
        if (it.title) assert.doesNotMatch(it.title, /\*\*/);
        for (const t of it.text) if (t.t === 'link') assert.match(t.href, /^https?:\/\//);
      }
    }
  }
  const v002 = released.find((v) => v.version === '0.0.2');
  assert.ok(v002, '0.0.2 is in the changelog');
  assert.equal(v002.date, '2026-12-09');
  const added = v002.sections.find((s) => s.kind === 'added');
  assert.ok(added.items.length >= 5);
  assert.equal(added.items[0].title, 'The first public release of domek.sh');
  assert.equal(textOf(added.items[0].text), 'A home for your AI agents.');
  // a multi-line point is one point; a bold word in the middle stays in the text
  const auto = added.items.find((it) => it.title === 'Scheduled automations for coding agents');
  assert.ok(auto);
  assert.ok(auto.text.some((t) => t.t === 'b' && t.v === 'verifier'));
  assert.ok(auto.text.some((t) => t.t === 'code' && t.v === 'domek.json'));
  // the link references at the bottom are not content
  assert.ok(!JSON.stringify(versions).includes('compare/v0.0.2'));
});

test('edge cases: empty Unreleased, sections, nested and unbulleted points, fences, junk', () => {
  const md = [
    '# Changelog',
    'Intro text that is not a version.',
    '',
    '## [Unreleased]',
    '',
    '## [0.2.0] - 2026-12-20',
    '### Added',
    '- **Shiny thing.** It does `x` and [docs](https://example.com/d) and [local](file:///etc/passwd).',
    '  Continues on the next line.',
    '  - a nested detail',
    '- A point without a bold lead.',
    '',
    '### Fixed',
    '* **Crash on start** – fixed.',
    '### Removed',
    '- **Old flag**',
    '### Weird Section',
    '- something',
    '```',
    '- not a point (inside a fence)',
    '```',
    '## 0.1.0 – 2026-11-01',
    'A paragraph without a bullet.',
    '## [0.1.5] - 2026-11-15',
    '### Changed',
    '- **Faster**: everything.',
    '[Unreleased]: https://github.com/x/y/compare/v0.2.0...HEAD',
    '[0.2.0]: https://github.com/x/y/releases/tag/v0.2.0',
  ].join('\n');
  const { versions } = parseChangelog(md);
  assert.deepEqual(versions.map((v) => v.version), ['Unreleased', '0.2.0', '0.1.0', '0.1.5']);
  assert.equal(versions[0].sections.length, 0);
  const v = versions[1];
  assert.equal(v.date, '2026-12-20');
  assert.deepEqual(v.sections.map((s) => s.kind), ['added', 'fixed', 'removed', 'other']);
  assert.equal(v.sections[3].title, 'Weird Section');
  assert.equal(v.sections[3].items.length, 1, 'a fenced block is skipped');
  const [shiny, plainPt] = v.sections[0].items;
  assert.equal(shiny.title, 'Shiny thing');
  assert.ok(textOf(shiny.text).includes('Continues on the next line.'));
  assert.ok(textOf(shiny.text).includes('· a nested detail'));
  assert.deepEqual(shiny.text.find((t) => t.t === 'link'), { t: 'link', v: 'docs', href: 'https://example.com/d' });
  assert.ok(!shiny.text.some((t) => t.t === 'link' && t.v === 'local'), 'a non-http link stays plain text');
  assert.ok(textOf(shiny.text).includes('local'));
  assert.equal(plainPt.title, null);
  assert.equal(textOf(plainPt.text), 'A point without a bold lead.');
  assert.equal(v.sections[1].items[0].title, 'Crash on start');
  assert.equal(textOf(v.sections[1].items[0].text), 'Fixed.');
  assert.equal(v.sections[2].items[0].title, 'Old flag');
  assert.deepEqual(v.sections[2].items[0].text, []);
  assert.equal(versions[2].date, '2026-11-01');
  assert.equal(versions[2].sections[0].kind, 'notes');
  assert.equal(versions[3].sections[0].items[0].title, 'Faster');

  // junk never throws
  for (const junk of ['', null, undefined, 42, '## ', '###\n- x', '- orphan point', '\u0000**']) assert.doesNotThrow(() => parseChangelog(junk));
  assert.deepEqual(parseChangelog('- orphan point').versions, []);
});

test('inline tokens never carry HTML – it stays text', () => {
  const t = inline('a <img src=x onerror=alert(1)> `<b>` **<i>x</i>** [<s>](javascript:void)');
  for (const x of t) assert.ok(['text', 'code', 'b', 'em', 'link'].includes(x.t));
  assert.ok(!t.some((x) => x.t === 'link'), 'javascript: is no link');
  assert.equal(textOf(t), 'a <img src=x onerror=alert(1)> <b> <i>x</i> <s>');
  assert.deepEqual(splitPoint('no bold'), { title: null, text: [{ t: 'text', v: 'no bold' }] });
  assert.deepEqual(inline('snake_case_name and *em* and 2 * 3'), [{ t: 'text', v: 'snake_case_name and ' }, { t: 'em', v: 'em' }, { t: 'text', v: ' and 2 * 3' }]);
});

test('whatsNew(): released versions sorted, Coming next only in a dev copy, missing file is empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wn-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.1.5' }));
    const md = ['## [Unreleased]', '### Added', '- **Next** thing', '## [0.1.0] - 2026-11-01', '### Fixed', '- **Old** fix', '## [0.1.5] - 2026-11-15', '### Added', '- **New** one', '## [0.0.9] - 2026-10-01'].join('\n');
    fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), md);
    const a = whatsNew({ dir, dev: false });
    assert.equal(a.ok, true);
    assert.equal(a.current, '0.1.5');
    assert.deepEqual(a.versions.map((v) => v.version), ['0.1.5', '0.1.0'], 'sorted, the empty 0.0.9 left out');
    assert.equal(a.next, null);
    const b = whatsNew({ dir, dev: true, runs: '0.1.0' });
    assert.equal(b.current, '0.1.0', 'the version the process runs wins');
    assert.equal(b.next.version, 'Coming next');
    assert.equal(b.next.sections[0].items[0].title, 'Next');
    fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '## [Unreleased]\n\n## [0.1.5] - 2026-11-15\n### Added\n- x\n');
    assert.equal(whatsNew({ dir, dev: true }).next, null, 'an empty Unreleased shows nothing');
    fs.rmSync(path.join(dir, 'CHANGELOG.md'));
    const c = whatsNew({ dir, dev: false });
    assert.deepEqual(c.versions, []);
    assert.equal(c.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cmpVer', () => {
  assert.ok(cmpVer('0.1.0', '0.0.2') > 0);
  assert.ok(cmpVer('0.1.0-beta.1', '0.1.0') < 0);
  assert.equal(cmpVer('1.2.3', '1.2.3'), 0);
  assert.equal(cmpVer('x', '1.0.0'), null);
});
