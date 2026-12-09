// the QR from "Connect phone" must scan – the 15 format bits (ECC level + mask) sit in the spec positions.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const ctx = { TextEncoder, Uint8Array, Int8Array };
vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/renderer/qr.js'), 'utf8'), ctx);
const { zbQr } = ctx;

const bit = (g, r, c) => (g[r][c] === 1 ? 1 : 0);

// Format bits read back as (row, col) per ISO/IEC 18004: copy 1 around the top-left finder, copy 2 split
// between the top-right (bits 0-7) and bottom-left (bits 8-14) finders.
function readFormat(g, size) {
  let a = 0;
  let b = 0;
  for (let i = 0; i < 15; i++) {
    let r1, c1;
    if (i < 6) [r1, c1] = [i, 8];
    else if (i === 6) [r1, c1] = [7, 8];
    else if (i === 7) [r1, c1] = [8, 8];
    else if (i === 8) [r1, c1] = [8, 7];
    else [r1, c1] = [8, 14 - i];
    const [r2, c2] = i < 8 ? [8, size - 1 - i] : [size - 15 + i, 8];
    a |= bit(g, r1, c1) << i;
    b |= bit(g, r2, c2) << i;
  }
  return [a, b];
}

function bchRemainder(v) {
  for (let i = 14; i >= 10; i--) if ((v >> i) & 1) v ^= 0x537 << (i - 10);
  return v;
}

const texts = [
  'a',
  'https://example.com/?t=abc',
  'https://my-mac.tailnet-1234.ts.net:7799/?token=' + 'x'.repeat(40) + '&install=1',
  'https://192.168.1.20:7799/?token=' + 'y'.repeat(120) + '&install=1',
  'z'.repeat(250),
];

test('format bits: both copies equal, ECC-L, valid BCH (v1..v7+)', () => {
  const versions = new Set();
  for (const t of texts) {
    const { version, size, modules } = zbQr.encode(t);
    versions.add(version);
    const [a, b] = readFormat(modules, size);
    assert.equal(a, b, `copies differ for v${version}`);
    const raw = a ^ 0x5412;
    assert.equal(raw >> 13, 0b01, `ECC level not L for v${version}`);
    assert.equal(bchRemainder(raw), 0, `bad BCH for v${version}`);
    // dark module stays dark
    assert.equal(modules[size - 8][8], 1);
  }
  assert.ok([...versions].some((v) => v >= 7), `need a v7+ case, got ${[...versions]}`);
  assert.ok([...versions].some((v) => v <= 2), 'need a small version');
});

test('timing patterns intact in row 6 and column 6', () => {
  for (const t of texts) {
    const { size, modules } = zbQr.encode(t);
    for (let i = 8; i < size - 8; i++) {
      const want = i % 2 === 0 ? 1 : -1;
      assert.equal(modules[6][i], want, `row 6 col ${i}`);
      assert.equal(modules[i][6], want, `col 6 row ${i}`);
    }
    // the modules the format bits skip belong to the timing/finder patterns
    assert.equal(modules[6][8], 1);
    assert.equal(modules[8][6], 1);
  }
});
