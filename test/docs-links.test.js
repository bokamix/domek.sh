// README.md, docs/ and recipes/ – every relative link points at a file that exists, and every #anchor at a
// heading of that file (GitHub's slug rule).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const mdIn = (dir) =>
  fs.existsSync(path.join(ROOT, dir))
    ? fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.md')).map((f) => path.join(dir, f))
    : [];
const FILES = ['README.md', ...mdIn('docs'), ...mdIn('recipes')];

const slug = (t) =>
  t
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');

function anchorsOf(file) {
  const seen = new Map();
  const out = new Set();
  let fence = false;
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    if (fence) continue;
    const m = /^#{1,6}\s+(.*)$/.exec(l);
    if (!m) continue;
    const s = slug(m[1]);
    const n = seen.get(s) || 0;
    seen.set(s, n + 1);
    out.add(n ? `${s}-${n}` : s);
  }
  return out;
}

function linksOf(text) {
  const out = [];
  let fence = false;
  for (const l of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    if (fence) continue;
    const noCode = l.replace(/`[^`]*`/g, '');
    for (const m of noCode.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) out.push(m[1]);
    for (const m of noCode.matchAll(/\b(?:src|href)="([^"]+)"/g)) out.push(m[1]);
  }
  return out;
}

test('docs: the README, docs/ and recipes/ exist and the README stays short', () => {
  assert.ok(mdIn('docs').length >= 5, 'docs/ has the moved documentation');
  const lines = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').split('\n').length;
  assert.ok(lines <= 220, `README.md has ${lines} lines – keep it short, details go to docs/`);
});

test('docs: every relative link and anchor resolves', () => {
  const bad = [];
  let checked = 0;
  for (const rel of FILES) {
    const file = path.join(ROOT, rel);
    for (const link of linksOf(fs.readFileSync(file, 'utf8'))) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue; // https:, mailto:
      checked++;
      const [p, anchor] = link.split('#');
      const target = p ? path.resolve(path.dirname(file), decodeURIComponent(p)) : file;
      if (!fs.existsSync(target)) {
        bad.push(`${rel}: ${link} – no such file`);
        continue;
      }
      if (anchor && target.endsWith('.md') && !anchorsOf(target).has(anchor)) bad.push(`${rel}: ${link} – no heading #${anchor}`);
    }
  }
  assert.ok(checked > 20, `only ${checked} links found`);
  assert.deepEqual(bad, []);
});
