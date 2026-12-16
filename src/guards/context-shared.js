// Shared pure helpers for project and global context apply (src/context-apply.js, src/context-global.js).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
export const isInside = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
export const lstatOr = (p) => {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
};
export const readText = (p) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};
export const fileHash = (p) => {
  try {
    return sha(fs.readFileSync(p));
  } catch {
    return null;
  }
};
export const listDir = (d) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

/** A folder's content (paths, file bytes, link targets) as one hash – Undo of a copied skill folder checks it. */
export function treeHash(d) {
  const h = crypto.createHash('sha256');
  if (lstatOr(d)?.isFile()) return sha(fs.readFileSync(d)); // a linked file copied (no symlinks possible)
  const walk = (p, r) => {
    for (const n of listDir(p).sort()) {
      const q = path.join(p, n);
      const st = lstatOr(q);
      if (!st) continue;
      const k = path.join(r, n);
      if (st.isSymbolicLink()) h.update(`l\0${k}\0${fs.readlinkSync(q)}\0`);
      else if (st.isDirectory()) {
        h.update(`d\0${k}\0`);
        walk(q, k);
      } else h.update(`f\0${k}\0`).update(fs.readFileSync(q));
    }
  };
  walk(d, '');
  return h.digest('hex').slice(0, 16);
}

export const safeName = (n) => typeof n === 'string' && n !== '' && n !== '.' && n !== '..' && !/[/\\\0]/.test(n);

/** Files of a folder (relative, up to `max`) for the preview of a move. */
export function filesOf(d, max = 40) {
  const out = [];
  const walk = (p, r) => {
    for (const n of listDir(p).sort()) {
      if (out.length >= max) return;
      const q = path.join(p, n);
      const st = lstatOr(q);
      if (st?.isDirectory()) walk(q, path.join(r, n));
      else out.push(path.join(r, n));
    }
  };
  walk(d, '');
  return out;
}

/**
 * A plan: { code, item, title, summary, files: [{ display, kind, diff?, list? }], commands: [string], warnings: [string],
 * blocked: string|null, needsConfirm, choices?, choice?, hash } and, internal only, ops (what apply does).
 */
export function newPlan(code, item, title) {
  return { code, item: item ?? null, title, summary: '', files: [], commands: [], warnings: [], blocked: null, needsConfirm: false, ops: [] };
}

/** Unified-like diff of two texts: lines "+ ", "- ", "  " with 2 lines of context; "…" between hunks. */
export function lineDiff(a, b, ctx = 2) {
  const A = a == null ? [] : String(a).replace(/\n$/, '').split('\n');
  const B = String(b ?? '').replace(/\n$/, '').split('\n');
  if (a == null || a === '') return B.map((l) => `+ ${l}`).join('\n');
  const ops = [];
  if (A.length * B.length > 4_000_000) {
    for (const l of A) ops.push(['-', l]);
    for (const l of B) ops.push(['+', l]);
  } else {
    const n = A.length;
    const m = B.length;
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) ops.push([' ', A[i++]]), j++;
      else if (L[i + 1][j] >= L[i][j + 1]) ops.push(['-', A[i++]]);
      else ops.push(['+', B[j++]]);
    }
    while (i < n) ops.push(['-', A[i++]]);
    while (j < m) ops.push(['+', B[j++]]);
  }
  const keep = ops.map((o, k) => o[0] !== ' ' || ops.slice(Math.max(0, k - ctx), k + ctx + 1).some((x) => x[0] !== ' '));
  const out = [];
  let skipped = false;
  ops.forEach((o, k) => {
    if (keep[k]) {
      if (skipped) out.push('…');
      skipped = false;
      out.push(`${o[0]} ${o[1]}`);
    } else skipped = true;
  });
  if (skipped) out.push('…');
  return out.join('\n');
}

export const secretKeys = (e) => [...Object.keys(e.env && typeof e.env === 'object' ? e.env : {}), ...Object.keys(e.headers && typeof e.headers === 'object' ? e.headers : {})];
export const noQuery = (u) => String(u).replace(/[?#].*$/, (m) => (m ? '?…' : ''));
/** An entry for the preview: env / header VALUES replaced (never shown). */
export const masked = (e) => {
  const o = { ...e };
  for (const k of ['env', 'headers']) if (o[k] && typeof o[k] === 'object') o[k] = Object.fromEntries(Object.keys(o[k]).map((x) => [x, '•••']));
  for (const k of ['url', 'serverUrl', 'httpUrl']) if (typeof o[k] === 'string') o[k] = noQuery(o[k]); // a query may hold a token
  return o;
};
export const describeEntry = (e) => (e.url || e.serverUrl || e.httpUrl ? `http ${noQuery(e.url || e.serverUrl || e.httpUrl)}` : `${e.command || '?'} ${(Array.isArray(e.args) ? e.args : []).join(' ')}`.trim()) + (secretKeys(e).length ? ` · keys: ${secretKeys(e).join(', ')}` : '');
export const stdioPlain = (e) => !!e.command && !e.url && !e.serverUrl && !e.httpUrl && !secretKeys(e).length && (e.args == null || (Array.isArray(e.args) && e.args.every((a) => typeof a === 'string')));

/** Shared helpers object for context-apply.js and context-global.js. */
export const internals = { sha, isInside, lstatOr, readText, fileHash, listDir, treeHash, safeName, filesOf, newPlan, lineDiff, stdioPlain, describeEntry, secretKeys, masked, noQuery };
