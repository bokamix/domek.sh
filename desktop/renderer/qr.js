// Zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, ECC-L, versions 1–10, up to 271 UTF-8 bytes).
// Builds SVG DOM nodes (no innerHTML, 100% CSP-safe). Exposed as window.zbQr (and module.exports for tests).
// also the pure helpers of phone pairing (the install marker of the QR link, which Home Screen guide fits a device).
'use strict';

(function (root) {
  // GF(256) tables (primitive polynomial 0x11d)
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = x;
    EXP[i + 255] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

  // Version 1..10 (ECC-L): [totalCodewords, ecPerBlock, blocksG1, dataG1, blocksG2, dataG2, alignmentCenters]
  const VERSIONS = [
    null,
    [26, 7, 1, 19, 0, 0, []],
    [44, 10, 1, 34, 0, 0, [6, 18]],
    [70, 15, 1, 55, 0, 0, [6, 22]],
    [100, 20, 1, 80, 0, 0, [6, 26]],
    [134, 26, 1, 108, 0, 0, [6, 30]],
    [172, 18, 2, 68, 0, 0, [6, 34]],
    [196, 20, 2, 78, 0, 0, [6, 22, 38]],
    [242, 24, 2, 97, 0, 0, [6, 24, 42]],
    [292, 30, 2, 116, 0, 0, [6, 26, 46]],
    [346, 18, 2, 68, 2, 69, [6, 28, 50]],
  ];

  function rsGen(deg) {
    let p = [1];
    for (let i = 0; i < deg; i++) {
      const next = new Array(p.length + 1).fill(0);
      for (let j = 0; j < p.length; j++) {
        next[j] ^= p[j];
        next[j + 1] ^= mul(p[j], EXP[i]);
      }
      p = next;
    }
    return p;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGen(ecLen);
    const out = new Uint8Array(data.length + ecLen);
    out.set(data);
    for (let i = 0; i < data.length; i++) {
      const coef = out[i];
      if (!coef) continue;
      for (let j = 0; j < gen.length; j++) out[i + j] ^= mul(gen[j], coef);
    }
    return out.slice(data.length);
  }

  function encode(text) {
    const bytes = new TextEncoder().encode(String(text || ''));
    let ver = 0;
    for (let v = 1; v < VERSIONS.length; v++) {
      const [, , b1, d1, b2, d2] = VERSIONS[v];
      const cap = b1 * d1 + b2 * d2;
      const countBits = v <= 9 ? 8 : 16;
      const needed = Math.ceil((4 + countBits + bytes.length * 8) / 8);
      if (needed <= cap) {
        ver = v;
        break;
      }
    }
    if (!ver) throw new Error('QR payload too long');

    const [, ecLen, b1, d1, b2, d2, align] = VERSIONS[ver];
    const dataCap = b1 * d1 + b2 * d2;
    const bits = [];
    const push = (val, n) => {
      for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    push(0b0100, 4); // Byte mode
    push(bytes.length, ver <= 9 ? 8 : 16);
    for (const b of bytes) push(b, 8);
    for (let i = 0; i < 4 && bits.length < dataCap * 8; i++) bits.push(0);
    while (bits.length % 8) bits.push(0);
    const data = new Uint8Array(dataCap);
    for (let i = 0; i < bits.length / 8; i++) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j];
      data[i] = v;
    }
    for (let i = bits.length / 8, k = 0; i < dataCap; i++, k++) data[i] = k % 2 === 0 ? 0xec : 0x11;

    // Split into RS blocks & interleave
    const dBlocks = [];
    const eBlocks = [];
    let off = 0;
    for (let i = 0; i < b1; i++) {
      const blk = data.slice(off, off + d1);
      off += d1;
      dBlocks.push(blk);
      eBlocks.push(rsEncode(blk, ecLen));
    }
    for (let i = 0; i < b2; i++) {
      const blk = data.slice(off, off + d2);
      off += d2;
      dBlocks.push(blk);
      eBlocks.push(rsEncode(blk, ecLen));
    }
    const stream = [];
    const maxD = Math.max(d1, d2);
    for (let i = 0; i < maxD; i++) for (const blk of dBlocks) if (i < blk.length) stream.push(blk[i]);
    for (let i = 0; i < ecLen; i++) for (const blk of eBlocks) stream.push(blk[i]);

    const size = ver * 4 + 17;
    const mod = Array.from({ length: size }, () => new Int8Array(size)); // 0=unset, 1=dark, -1=light
    const fn = Array.from({ length: size }, () => new Uint8Array(size)); // 1=function module
    const setFn = (r, c, dark) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      mod[r][c] = dark ? 1 : -1;
      fn[r][c] = 1;
    };

    // Finder patterns + separators
    const finder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const on = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setFn(r0 + dr, c0 + dc, on);
        }
      }
    };
    finder(0, 0);
    finder(0, size - 7);
    finder(size - 7, 0);

    // Alignment patterns
    for (const r of align) {
      for (const c of align) {
        if (fn[r][c]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
      }
    }

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      if (!fn[6][i]) setFn(6, i, i % 2 === 0);
      if (!fn[i][6]) setFn(i, 6, i % 2 === 0);
    }

    // Reserve format areas + dark module (bottom-left holds 7 format bits; (size-8, 8) is always dark)
    for (let i = 0; i < 9; i++) {
      if (!fn[8][i]) setFn(8, i, false);
      if (!fn[i][8]) setFn(i, 8, false);
    }
    for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, false);
    for (let i = 0; i < 7; i++) setFn(size - 1 - i, 8, false);
    setFn(size - 8, 8, true);

    // Version info (v >= 7)
    if (ver >= 7) {
      let rem = ver;
      for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
      const vbits = (ver << 12) | rem;
      for (let i = 0; i < 18; i++) {
        const dark = ((vbits >> i) & 1) === 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        setFn(a, b, dark);
        setFn(b, a, dark);
      }
    }

    // Place data bits
    let bi = 0;
    const totalBits = stream.length * 8;
    for (let col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col--;
      const up = ((size - 1 - col) >> 1) % 2 === 0;
      for (let k = 0; k < size; k++) {
        const r = up ? size - 1 - k : k;
        for (let dc = 0; dc < 2; dc++) {
          const c = col - dc;
          if (fn[r][c]) continue;
          const bit = bi < totalBits ? (stream[bi >> 3] >> (7 - (bi & 7))) & 1 : 0;
          bi++;
          mod[r][c] = bit ? 1 : -1;
        }
      }
    }

    // Pick best mask (0..7)
    const MASKS = [
      (r, c) => (r + c) % 2 === 0,
      (r) => r % 2 === 0,
      (_, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
      (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
      (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
    ];

    function formatBits(mask) {
      // ECC-L = 01
      const d = (0b01 << 3) | mask;
      let rem = d;
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
      return ((d << 10) | rem) ^ 0x5412;
    }

    function applyMask(mask) {
      const g = mod.map((row) => Int8Array.from(row));
      const f = MASKS[mask];
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!fn[r][c] && f(r, c)) g[r][c] = -g[r][c];
        }
      }
      const fb = formatBits(mask);
      for (let i = 0; i < 15; i++) {
        const dark = ((fb >> i) & 1) === 1 ? 1 : -1;
        // g[row][col]. Copy 1 around the top-left finder: bits 0-7 down column 8 (skipping
        // the timing module at row 6), bits 8-14 leftwards along row 8 (skipping column 6).
        if (i < 6) g[i][8] = dark;
        else if (i === 6) g[7][8] = dark;
        else if (i === 7) g[8][8] = dark;
        else if (i === 8) g[8][7] = dark;
        else g[8][14 - i] = dark;
        // Copy 2: bits 0-7 along row 8 under the top-right finder, bits 8-14 down column 8 by the bottom-left one.
        if (i < 8) g[8][size - 1 - i] = dark;
        else g[size - 15 + i][8] = dark;
      }
      return g;
    }

    function penalty(g) {
      let p = 0;
      for (let r = 0; r < size; r++) {
        let runR = 1;
        let runC = 1;
        for (let i = 1; i < size; i++) {
          if (g[r][i] === g[r][i - 1]) runR++;
          else {
            if (runR >= 5) p += runR - 2;
            runR = 1;
          }
          if (g[i][r] === g[i - 1][r]) runC++;
          else {
            if (runC >= 5) p += runC - 2;
            runC = 1;
          }
        }
        if (runR >= 5) p += runR - 2;
        if (runC >= 5) p += runC - 2;
      }
      for (let r = 0; r < size - 1; r++) {
        for (let c = 0; c < size - 1; c++) {
          const v = g[r][c];
          if (v === g[r][c + 1] && v === g[r + 1][c] && v === g[r + 1][c + 1]) p += 3;
        }
      }
      return p;
    }

    let best = null;
    let bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      const g = applyMask(m);
      const sc = penalty(g);
      if (sc < bestScore) {
        bestScore = sc;
        best = g;
      }
    }
    return { version: ver, size, modules: best };
  }

  /** Renders a crisp, CSP-safe SVG element for `text`. */
  function svg(text, px = 192) {
    const { size, modules } = encode(text);
    const pad = 3;
    const vb = size + pad * 2;
    const NS = 'http://www.w3.org/2000/svg';
    const el = document.createElementNS(NS, 'svg');
    el.setAttribute('viewBox', `0 0 ${vb} ${vb}`);
    el.setAttribute('width', String(px));
    el.setAttribute('height', String(px));
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', 'QR code');
    el.setAttribute('class', 'qr-svg');
    const bg = document.createElementNS(NS, 'rect');
    bg.setAttribute('width', String(vb));
    bg.setAttribute('height', String(vb));
    bg.setAttribute('rx', '1.5');
    bg.setAttribute('fill', '#ffffff');
    el.append(bg);
    let d = '';
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (modules[r][c] === 1) d += `M${c + pad} ${r + pad}h1v1h-1z`;
      }
    }
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', '#111418');
    el.append(path);
    return el;
  }

  // ---------- 099: phone pairing – the QR link and the "add to Home Screen" guide ----------
  /** The pairing link with the install marker (install=1): the phone shows how to add the app to its Home Screen. */
  function pairLink(url) {
    const s = String(url || '');
    const m = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(s);
    const qs = (m[2] || '').slice(1).split('&').filter((p) => p && !/^install(=|$)/.test(p));
    qs.push('install=1');
    return `${m[1]}?${qs.join('&')}${m[3] || ''}`;
  }
  /** Does this query string ask for the install guide? ("?install=1" from pairLink) */
  const wantsInstall = (search) => /(?:^\?|&)install=1(?:&|$)/.test(String(search || ''));
  /** The same query string without the install marker ("" when nothing is left). */
  function dropInstall(search) {
    const qs = String(search || '').replace(/^\?/, '').split('&').filter((p) => p && !/^install(=|$)/.test(p));
    return qs.length ? `?${qs.join('&')}` : '';
  }
  /**
   * Which "add to Home Screen" guide fits this device: { os: 'ios'|'android'|'desktop'|'other', browser, standalone }.
   * iPadOS 13+ says "Macintosh" – a Mac with a touch screen is an iPad. Browsers on iOS: CriOS (Chrome), FxiOS
   * (Firefox), EdgiOS (Edge); Safari has none of those. On Android: Chrome (no Samsung / Edge / Opera / Firefox / webview).
   */
  function detectDevice({ ua = '', maxTouchPoints = 0, standalone = false } = {}) {
    const u = String(ua);
    const ipad = /Macintosh/.test(u) && maxTouchPoints > 1;
    if (/iPhone|iPad|iPod/.test(u) || ipad) {
      const browser = /CriOS/.test(u) ? 'chrome' : /FxiOS/.test(u) ? 'firefox' : /EdgiOS/.test(u) ? 'edge' : /OPiOS|OPT\//.test(u) ? 'opera' : /Safari\//.test(u) ? 'safari' : 'other';
      return { os: 'ios', browser, standalone: !!standalone };
    }
    if (/Android/.test(u)) {
      const browser = /; wv\)/.test(u) ? 'webview' : /SamsungBrowser/.test(u) ? 'samsung' : /Firefox\//.test(u) ? 'firefox' : /EdgA\//.test(u) ? 'edge' : /OPR\/|Opera/.test(u) ? 'opera' : /Chrome\//.test(u) ? 'chrome' : 'other';
      return { os: 'android', browser, standalone: !!standalone };
    }
    if (/Mobile|Tablet/.test(u)) return { os: 'other', browser: 'other', standalone: !!standalone };
    return { os: 'desktop', browser: 'other', standalone: !!standalone };
  }

  const api = { encode, svg, pairLink, wantsInstall, dropInstall, detectDevice };
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.zbQr = api;
})(typeof window !== 'undefined' ? window : globalThis);
