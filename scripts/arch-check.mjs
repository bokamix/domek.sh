#!/usr/bin/env node
// Zero-dependency architectural guard for domek.sh.
//
//   node scripts/arch-check.mjs [--quiet] [--verbose] [--json] [--root <dir>] [--help]
//
// Runs 8 structural and safety checks:
//   1. Syntax check (`node --check`) across bin/, src/, desktop/, scripts/
//   2. Circular import / SCC ratchet in src/ (Tarjan SCC)
//   3. File size ratchet across bin/, src/, desktop/
//   4. Source domain layout cap in src/ root (MAX_SRC_ROOT_FILES)
//   5. window.ccs contract parity (preload.cjs <-> web-api.js <-> types/window-ccs.d.ts)
//   6. desktop/renderer/index.html <script src> integrity
//   7. Electron webPreferences security invariants (main.js, notch-window.js)
//   8. Static hygiene (no stray debugger statements, no merge conflict markers, valid jsconfig.json)
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

/** Default line cap for JS/MJS/CJS/CSS files in bin/, src/, desktop/. */
export const DEFAULT_MAX_LINES = 1200;

/**
 * Frozen size caps for existing large files (current line count + modest headroom).
 * Lower these caps as files are split; new files must stay within DEFAULT_MAX_LINES.
 */
export const LEGACY_SIZE_CAPS = Object.freeze({
  'bin/domek.js': 1750,
  'src/sessions/terminal.js': 1700,
  'src/server/serve.js': 1450,
  'desktop/renderer/dictation.js': 1400,
});

/** Maximum allowed top-level files directly inside src/ (domain modules belong in src/<domain>/). */
export const MAX_SRC_ROOT_FILES = 5;

/**
 * Stubs at paths 0.3.0 wrote into hook / MCP settings of sessions that may outlive an update (224) – they only start
 * the moved module, so they do not count against MAX_SRC_ROOT_FILES; each may have at most MAX_STUB_LINES lines.
 */
export const SRC_ROOT_STUBS = Object.freeze(['src/approve-hook.js', 'src/approve-mcp.js', 'src/defer-hook.js', 'src/io-mcp.js']);
export const MAX_STUB_LINES = 12;

/** Maximum allowed number of strongly connected components (size > 1) in src/. */
export const MAX_SCC_COUNT = 0;

/**
 * Known baseline files currently participating in circular import SCCs in src/.
 * Kept empty now that src/ has zero circular import cycles.
 */
export const KNOWN_CYCLE_FILES = new Set();

/** Documented window.ccs keys intentionally exposed only by Electron (desktop/preload.cjs). */
export const ELECTRON_ONLY_KEYS = new Set([
  'attachData',
  'fileData',
  'linkedData',
  'linkedOpen',
  'linkedReveal',
  'notch',
  'notchData',
  'notify',
  'onAction',
  'onCloseTab',
  'onNotchChanged',
  'onNotchTick',
  'pickAttachments',
  'pickFolder',
  'pickTaskFiles',
  'setBadge',
  'setNotch',
  'setTheme',
  'projectFileData',
  'startDaemon',
  'taskFileData',
  'termFileData',
  'termImageData',
]);

/** Documented window.ccs keys intentionally exposed only by the browser client (desktop/renderer/web-api.js). */
export const WEB_ONLY_KEYS = new Set([
  'connected',
  'copyText',
  'downloadFile',
  'fileUrl',
  'linkedUrl',
  'machineState',
  'offline',
  'onConn',
  'onMachine',
  'onOldServer',
  'pushLive',
  'reconnectNow',
  'uploadFile',
  'webPush',
]);

const SYNTAX_DIRS = ['bin', 'src', 'desktop', 'scripts'];
const SIZE_DIRS = ['bin', 'src', 'desktop'];
const HYGIENE_DIRS = ['bin', 'src', 'desktop', 'scripts', 'types'];
const ELECTRON_WINDOW_FILES = ['desktop/main.js', 'desktop/notch-window.js'];
const SYNTAX_CONCURRENCY = 16;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * Recursively lists files under `dir`, skipping `node_modules`.
 * @param {string} dir
 * @param {(name: string) => boolean} [filter]
 * @param {string[]} [out]
 * @returns {string[]}
 */
function walkFiles(dir, filter = () => true, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, filter, out);
    else if (entry.isFile() && filter(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Counts lines in text (matching `wc -l` for files with trailing newlines).
 * @param {string} text
 * @returns {number}
 */
export function countLines(text) {
  if (!text) return 0;
  const parts = text.split('\n');
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

/**
 * Strips JS comments (`//` and `/* ... *\/`) while preserving string literals and line count.
 * Single/double-quoted scans stop at unescaped newlines so regex literals with quotes cannot bleed across lines.
 * @param {string} src
 * @returns {string}
 */
function stripJsComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
    } else if (c === "'" || c === '"') {
      const q = c;
      out += c;
      i++;
      while (i < src.length && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < src.length) {
          out += src[i] + src[i + 1];
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
    } else if (c === '`') {
      out += c;
      i++;
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          out += src[i] + src[i + 1];
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === '`') {
          i++;
          break;
        }
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * 1. Syntax check via `node --check` in parallel batches.
 * @param {string} root
 * @param {{ concurrency?: number }} [opts]
 */
export async function checkSyntax(root, { concurrency = SYNTAX_CONCURRENCY } = {}) {
  const files = SYNTAX_DIRS.flatMap((d) => walkFiles(path.join(root, d), (n) => /\.(js|mjs|cjs)$/.test(n))).sort();
  const errors = [];
  let cursor = 0;

  async function worker() {
    while (cursor < files.length) {
      const file = files[cursor++];
      const rel = toPosix(path.relative(root, file));
      const res = await new Promise((resolve) => {
        const child = spawn(process.execPath, ['--check', file], { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('error', (err) => resolve({ code: 1, stderr: err.message }));
        child.on('close', (code) => resolve({ code, stderr }));
      });
      if (res.code !== 0) {
        const detail =
          res.stderr
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l && !l.startsWith('Node.js ')) || 'syntax error';
        errors.push(`${rel}: ${detail}`);
      }
    }
  }

  const workers = Math.max(1, Math.min(concurrency, files.length || 1));
  await Promise.all(Array.from({ length: workers }, worker));
  errors.sort();

  return {
    id: 'syntax',
    label: 'Syntax check (node --check)',
    ok: errors.length === 0,
    summary: `${files.length} files checked`,
    errors,
    meta: { filesCount: files.length },
  };
}

/**
 * Builds the static relative import graph under `srcDir` and computes strongly connected components (Tarjan).
 * @param {string} srcDir
 * @param {{ root?: string }} [opts]
 * @returns {{ filesCount: number, sccs: string[][] }}
 */
export function findCycles(srcDir, { root } = {}) {
  const absSrc = path.resolve(srcDir);
  if (!fs.existsSync(absSrc)) return { filesCount: 0, sccs: [] };
  const base = root ? path.resolve(root) : path.basename(absSrc) === 'src' ? path.dirname(absSrc) : absSrc;
  const absFiles = walkFiles(absSrc, (n) => /\.(js|mjs|cjs)$/.test(n)).sort();
  const relFiles = absFiles.map((f) => toPosix(path.relative(base, f)));
  const fileSet = new Set(relFiles);
  const adj = new Map(relFiles.map((f) => [f, new Set()]));

  // Matches static ESM `import ... from './...'`, `export ... from './...'`, and side-effect `import './...'`.
  const importRe = /(?:^|;)\s*(?:import|export)\b[^;]*?\bfrom\s*['"](\.[^'"]+)['"]|(?:^|;)\s*import\s*['"](\.[^'"]+)['"]/gm;

  for (let i = 0; i < absFiles.length; i++) {
    const rel = relFiles[i];
    const src = stripJsComments(fs.readFileSync(absFiles[i], 'utf8'));
    const dir = path.posix.dirname(rel);
    for (const m of src.matchAll(importRe)) {
      const spec = m[1] || m[2];
      if (!spec || !spec.startsWith('.')) continue;
      const norm = path.posix.normalize(path.posix.join(dir, spec));
      const candidates = [norm, `${norm}.js`, `${norm}.mjs`, `${norm}.cjs`, `${norm}/index.js`, `${norm}/index.mjs`];
      const target = candidates.find((c) => fileSet.has(c));
      if (target) adj.get(rel).add(target);
    }
  }

  // Tarjan's strongly connected components algorithm
  let idx = 0;
  const index = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  function strongConnect(v) {
    index.set(v, idx);
    lowlink.set(v, idx);
    idx++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) || []) {
      if (!index.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), index.get(w)));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const comp = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1 || adj.get(comp[0])?.has(comp[0])) {
        sccs.push(comp.sort());
      }
    }
  }

  for (const f of relFiles) {
    if (!index.has(f)) strongConnect(f);
  }

  sccs.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  return { filesCount: relFiles.length, sccs };
}

/**
 * 2. Circular imports / SCC ratchet in src/.
 * @param {string} root
 * @param {{ maxSccCount?: number, knownCycleFiles?: Set<string> }} [opts]
 */
export function checkCycles(root, { maxSccCount = MAX_SCC_COUNT, knownCycleFiles = KNOWN_CYCLE_FILES } = {}) {
  const srcDir = path.join(root, 'src');
  const { filesCount, sccs } = findCycles(srcDir, { root });
  const errors = [];

  if (sccs.length > maxSccCount) {
    errors.push(`Found ${sccs.length} circular import SCC(s) in src/ (ratchet cap: ${maxSccCount})`);
  }

  const allCycleFiles = new Set();
  for (const comp of sccs) {
    const unexpected = [];
    for (const f of comp) {
      allCycleFiles.add(f);
      if (!knownCycleFiles.has(f)) unexpected.push(f);
    }
    if (unexpected.length) {
      errors.push(`New file(s) entered an import cycle: ${unexpected.join(', ')} (SCC of ${comp.length}: ${comp.join(' <-> ')})`);
    }
  }

  return {
    id: 'cycles',
    label: 'Circular imports ratchet (src/ SCC)',
    ok: errors.length === 0,
    summary: `${sccs.length} SCC(s), ${allCycleFiles.size} files in cycles across ${filesCount} src files (cap: ${maxSccCount} SCCs)`,
    errors,
    meta: { filesCount, sccs, cycleFilesCount: allCycleFiles.size },
  };
}

/**
 * 3. File size ratchet across bin/, src/, desktop/.
 * @param {string} root
 * @param {{ maxLines?: number, legacySizeCaps?: Record<string, number> }} [opts]
 */
export function checkFileSizes(root, { maxLines = DEFAULT_MAX_LINES, legacySizeCaps = LEGACY_SIZE_CAPS } = {}) {
  const files = SIZE_DIRS.flatMap((d) => walkFiles(path.join(root, d), (n) => /\.(js|mjs|cjs|css)$/.test(n))).sort();
  const errors = [];
  const legacyReport = [];

  for (const file of files) {
    const rel = toPosix(path.relative(root, file));
    const lines = countLines(fs.readFileSync(file, 'utf8'));
    const hasLegacyCap = Object.prototype.hasOwnProperty.call(legacySizeCaps, rel);
    const cap = hasLegacyCap ? legacySizeCaps[rel] : maxLines;
    if (hasLegacyCap) legacyReport.push({ file: rel, lines, cap });
    if (lines > cap) {
      errors.push(`${rel}: ${lines} lines exceeds limit of ${cap} lines`);
    }
  }

  return {
    id: 'file-size',
    label: 'File size ratchet',
    ok: errors.length === 0,
    summary: `${files.length} files checked (default cap ${maxLines}, ${Object.keys(legacySizeCaps).length} legacy caps)`,
    errors,
    meta: { filesCount: files.length, legacyReport },
  };
}

/**
 * 4. Source domain layout guard: keep src/ root limited to surface entrypoints.
 * @param {string} root
 * @param {{ maxSrcRootFiles?: number }} [opts]
 */
export function checkSrcLayout(root, { maxSrcRootFiles = MAX_SRC_ROOT_FILES } = {}) {
  const srcDir = path.join(root, 'src');
  const rootFiles = [];
  const errors = [];

  if (fs.existsSync(srcDir)) {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(js|mjs|cjs)$/.test(entry.name)) {
        const rel = `src/${entry.name}`;
        if (!SRC_ROOT_STUBS.includes(rel)) {
          rootFiles.push(rel);
          continue;
        }
        const lines = fs.readFileSync(path.join(srcDir, entry.name), 'utf8').trimEnd().split('\n').length;
        if (lines > MAX_STUB_LINES) errors.push(`${rel}: ${lines} lines – a compatibility stub only starts the moved module (max ${MAX_STUB_LINES})`);
      }
    }
    rootFiles.sort();
  }

  if (rootFiles.length > maxSrcRootFiles) {
    errors.push(`Found ${rootFiles.length} top-level files in src/ (cap: ${maxSrcRootFiles}): ${rootFiles.join(', ')}`);
  }

  return {
    id: 'src-layout',
    label: 'Source domain layout (src/ root cap)',
    ok: errors.length === 0,
    summary: `${rootFiles.length} file(s) in src/ root (cap: ${maxSrcRootFiles})`,
    errors,
    meta: { rootFilesCount: rootFiles.length, rootFiles, maxSrcRootFiles },
  };
}

/**
 * Extracts top-level property/method names from `export interface WindowCcsApi { ... }` in a `.d.ts` file.
 * @param {string} dtsText
 * @returns {string[] | null}
 */
function extractWindowCcsInterfaceKeys(dtsText) {
  const match = /\bexport\s+interface\s+WindowCcsApi\s*\{/.exec(dtsText);
  if (!match) return null;

  const start = match.index + match[0].length;
  const cleaned = stripJsComments(dtsText.slice(start));
  let depth = 1;
  let body = '';

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '{') {
      depth++;
      body += ' ';
      continue;
    }
    if (ch === '}') {
      depth--;
      if (depth === 0) break;
      body += ' ';
      continue;
    }
    if (depth === 1) body += ch;
    else if (ch === '\n') body += '\n';
  }

  if (depth !== 0) return null;

  const keys = new Set();
  for (const line of body.split('\n')) {
    const m = /^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\??\s*[:(]/.exec(line);
    if (m) keys.add(m[1]);
  }
  return [...keys].sort();
}

/**
 * Extracts `window.ccs` property keys from `desktop/preload.cjs`, `desktop/renderer/web-api.js`,
 * and `types/window-ccs.d.ts` using isolated VM sandboxes (no network, no live timers).
 * @param {string} root
 * @returns {{ preloadKeys: string[] | null, webApiKeys: string[] | null, dtsKeys: string[] | null, errors: string[] }}
 */
export function extractWindowCcsKeys(root) {
  const errors = [];
  let preloadKeys = null;
  let webApiKeys = null;
  let dtsKeys = null;

  // 1. desktop/preload.cjs
  const preloadPath = path.join(root, 'desktop', 'preload.cjs');
  if (!fs.existsSync(preloadPath)) {
    errors.push('Missing desktop/preload.cjs');
  } else {
    try {
      let exposed = null;
      const code = fs.readFileSync(preloadPath, 'utf8');
      const noop = () => {};
      const sandbox = {
        require: (id) => {
          if (id === 'electron') {
            return {
              contextBridge: {
                exposeInMainWorld: (name, obj) => {
                  if (name === 'ccs' || name === 'ccsApp') exposed = obj; // ccsApp: window.ccs of the main computer (260 e3)
                },
              },
              ipcRenderer: { invoke: noop, send: noop, on: noop, removeListener: noop },
            };
          }
          throw new Error(`Unexpected require("${id}") in desktop/preload.cjs`);
        },
        location: { protocol: 'file:', pathname: '/app/desktop/renderer/index.html' },
        setTimeout: () => 0,
        setInterval: () => 0,
        clearTimeout: noop,
        clearInterval: noop,
        queueMicrotask: noop,
        console,
      };
      vm.runInNewContext(code, sandbox, { filename: 'desktop/preload.cjs', timeout: 2000 });
      if (!exposed || typeof exposed !== 'object') {
        errors.push('desktop/preload.cjs did not expose window.ccs via contextBridge.exposeInMainWorld');
      } else {
        preloadKeys = Object.keys(exposed).sort();
      }
    } catch (err) {
      errors.push(`Failed to evaluate desktop/preload.cjs: ${err.message}`);
    }
  }

  // 2. desktop/renderer/web-api.js
  const webApiPath = path.join(root, 'desktop', 'renderer', 'web-api.js');
  if (!fs.existsSync(webApiPath)) {
    errors.push('Missing desktop/renderer/web-api.js');
  } else {
    try {
      const code = fs.readFileSync(webApiPath, 'utf8');
      const noop = () => {};
      const win = {
        isSecureContext: false,
        addEventListener: noop,
        removeEventListener: noop,
      };
      class FakeWebSocket {
        constructor() {
          this.readyState = 3;
        }
        send() {}
        close() {}
      }
      const sandbox = {
        window: win,
        self: win,
        location: {
          protocol: 'http:',
          host: '127.0.0.1:7788',
          origin: 'http://127.0.0.1:7788',
          pathname: '/',
          hash: '',
          reload: noop,
        },
        navigator: { userAgent: '', platform: '', maxTouchPoints: 0 },
        document: {
          hidden: false,
          querySelector: () => null,
          addEventListener: noop,
          removeEventListener: noop,
          createElement: () => ({ setAttribute: noop, remove: noop, click: noop, select: noop }),
          body: { append: noop },
        },
        WebSocket: FakeWebSocket,
        localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        URLSearchParams,
        AbortController,
        setTimeout: () => 0,
        setInterval: () => 0,
        clearTimeout: noop,
        clearInterval: noop,
        queueMicrotask: noop,
        console,
      };
      vm.runInNewContext(code, sandbox, { filename: 'desktop/renderer/web-api.js', timeout: 2000 });
      if (!win.ccs || typeof win.ccs !== 'object') {
        errors.push('desktop/renderer/web-api.js did not assign window.ccs');
      } else {
        webApiKeys = Object.keys(win.ccs).sort();
      }
    } catch (err) {
      errors.push(`Failed to evaluate desktop/renderer/web-api.js: ${err.message}`);
    }
  }

  // 3. types/window-ccs.d.ts
  const dtsPath = path.join(root, 'types', 'window-ccs.d.ts');
  if (!fs.existsSync(dtsPath)) {
    errors.push('Missing types/window-ccs.d.ts');
  } else {
    const parsed = extractWindowCcsInterfaceKeys(fs.readFileSync(dtsPath, 'utf8'));
    if (!parsed) {
      errors.push('Could not parse export interface WindowCcsApi in types/window-ccs.d.ts');
    } else {
      dtsKeys = parsed;
    }
  }

  return { preloadKeys, webApiKeys, dtsKeys, errors };
}

/**
 * 4. `window.ccs` contract parity across preload.cjs, web-api.js, and types/window-ccs.d.ts.
 * @param {string} root
 * @param {{ electronOnlyKeys?: Set<string>, webOnlyKeys?: Set<string> }} [opts]
 */
export function checkWindowCcsParity(root, { electronOnlyKeys = ELECTRON_ONLY_KEYS, webOnlyKeys = WEB_ONLY_KEYS } = {}) {
  const { preloadKeys, webApiKeys, dtsKeys, errors } = extractWindowCcsKeys(root);
  const allErrors = [...errors];

  let commonCount = 0;
  let electronOnlyCount = 0;
  let webOnlyCount = 0;

  if (preloadKeys && webApiKeys) {
    const pSet = new Set(preloadKeys);
    const wSet = new Set(webApiKeys);

    for (const k of preloadKeys) {
      if (wSet.has(k)) commonCount++;
      else {
        electronOnlyCount++;
        if (!electronOnlyKeys.has(k)) {
          allErrors.push(`preload.cjs key "${k}" is missing from web-api.js (implement it in web-api.js or document it in ELECTRON_ONLY_KEYS)`);
        }
      }
    }

    for (const k of webApiKeys) {
      if (!pSet.has(k)) {
        webOnlyCount++;
        if (!webOnlyKeys.has(k)) {
          allErrors.push(`web-api.js key "${k}" is missing from preload.cjs (implement it in preload.cjs or document it in WEB_ONLY_KEYS)`);
        }
      }
    }

    for (const k of [...electronOnlyKeys].sort()) {
      if (!pSet.has(k)) {
        allErrors.push(`Stale ELECTRON_ONLY_KEYS entry "${k}" (not present in preload.cjs)`);
      } else if (wSet.has(k)) {
        allErrors.push(`Stale ELECTRON_ONLY_KEYS entry "${k}" (now implemented in both preload.cjs and web-api.js)`);
      }
    }

    for (const k of [...webOnlyKeys].sort()) {
      if (!wSet.has(k)) {
        allErrors.push(`Stale WEB_ONLY_KEYS entry "${k}" (not present in web-api.js)`);
      } else if (pSet.has(k)) {
        allErrors.push(`Stale WEB_ONLY_KEYS entry "${k}" (now implemented in both preload.cjs and web-api.js)`);
      }
    }

    if (dtsKeys) {
      const dSet = new Set(dtsKeys);
      const union = new Set([...pSet, ...wSet]);
      for (const k of [...union].sort()) {
        if (!dSet.has(k)) {
          allErrors.push(`window.ccs key "${k}" is missing from WindowCcsApi in types/window-ccs.d.ts`);
        }
      }
      for (const k of dtsKeys) {
        if (!union.has(k)) {
          allErrors.push(`Stale WindowCcsApi key "${k}" in types/window-ccs.d.ts (not in preload.cjs or web-api.js)`);
        }
      }
    }
  }

  return {
    id: 'window-ccs',
    label: 'window.ccs contract parity',
    ok: allErrors.length === 0,
    summary:
      preloadKeys && webApiKeys && dtsKeys
        ? `${commonCount} shared, ${electronOnlyCount} electron-only, ${webOnlyCount} web-only, ${dtsKeys.length} typed`
        : 'extraction failed',
    errors: allErrors,
    meta: {
      preloadCount: preloadKeys?.length ?? 0,
      webApiCount: webApiKeys?.length ?? 0,
      dtsCount: dtsKeys?.length ?? 0,
      commonCount,
      electronOnlyCount,
      webOnlyCount,
    },
  };
}

/**
 * Extracts static relative ESM import/export specifiers from JS source text (comments stripped).
 * @param {string} src
 * @returns {string[]}
 */
function extractRelativeImports(src) {
  const cleaned = stripJsComments(src);
  const re = /(?:^|;)\s*(?:import|export)\b[^;]*?\bfrom\s*['"](\.[^'"]+)['"]|(?:^|;)\s*import\s*['"](\.[^'"]+)['"]/gm;
  const specs = [];
  for (const m of cleaned.matchAll(re)) {
    const spec = m[1] || m[2];
    if (spec && spec.startsWith('.')) specs.push(spec);
  }
  return specs;
}

/**
 * Extracts string entries from `const SHELL = new Set([ ... ])` in `desktop/renderer/pwa/sw.js`.
 * @param {string} swSrc
 * @returns {Set<string> | null}
 */
function extractSwShellSet(swSrc) {
  const cleaned = stripJsComments(swSrc);
  const m = /\bconst\s+SHELL\s*=\s*new\s+Set\s*\(\s*\[([\s\S]*?)\]\s*\)/.exec(cleaned);
  if (!m) return null;
  const set = new Set();
  for (const sm of m[1].matchAll(/['"]([^'"]*)['"]/g)) set.add(sm[1]);
  return set;
}

/**
 * 6. `desktop/renderer/index.html` script (ESM entrypoint), renderer module imports, SW SHELL, and `style.css` integrity.
 * @param {string} root
 */
export function checkIndexHtmlScripts(root) {
  const htmlPath = path.join(root, 'desktop', 'renderer', 'index.html');
  const rendererDir = path.join(root, 'desktop', 'renderer');
  const errors = [];
  const scripts = [];
  const cssImports = [];
  const esmImports = [];

  if (!fs.existsSync(htmlPath)) {
    errors.push('Missing desktop/renderer/index.html');
  } else {
    const html = fs.readFileSync(htmlPath, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const seen = new Set();
    const re = /<script\b([^>]*)>/gi;
    let appScriptFound = false;
    let appScriptIsModule = false;

    for (const m of html.matchAll(re)) {
      const attrs = m[1] || '';
      const srcMatch = /\bsrc\s*=\s*['"]([^'"]+)['"]/i.exec(attrs);
      if (!srcMatch) continue;
      const src = srcMatch[1].trim();
      scripts.push(src);
      if (seen.has(src)) {
        errors.push(`Duplicate <script src="${src}"> in desktop/renderer/index.html`);
        continue;
      }
      seen.add(src);

      const cleanRel = src.split(/[?#]/)[0];
      if (cleanRel === 'app.js' || cleanRel === './app.js') {
        appScriptFound = true;
        if (/\btype\s*=\s*['"]module['"]/i.test(attrs)) appScriptIsModule = true;
      }

      if (/^(?:https?:)?\/\//i.test(src) || src.startsWith('../node_modules/')) continue;
      const target = path.resolve(rendererDir, cleanRel);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        errors.push(`Missing script file "${src}" referenced in desktop/renderer/index.html`);
      }
    }

    if (!appScriptFound) {
      errors.push('Missing <script type="module" src="app.js"> in desktop/renderer/index.html');
    } else if (!appScriptIsModule) {
      errors.push('desktop/renderer/index.html must load app.js with type="module"');
    }

    const linkRe = /<link\b[^>]*>/gi;
    for (const m of html.matchAll(linkRe)) {
      const tag = m[0];
      if (!/\brel\s*=\s*['"]stylesheet['"]/i.test(tag)) continue;
      const hrefMatch = /\bhref\s*=\s*['"]([^'"]+)['"]/i.exec(tag);
      if (!hrefMatch) continue;
      const href = hrefMatch[1].trim();
      if (/^(?:https?:)?\/\//i.test(href) || href.startsWith('../node_modules/')) continue;
      const cleanRel = href.split(/[?#]/)[0];
      const target = path.resolve(rendererDir, cleanRel);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        errors.push(`Missing stylesheet "${href}" referenced in desktop/renderer/index.html`);
      }
    }
  }

  // Verify all static relative ESM imports in desktop/renderer/app.js and desktop/renderer/app/*.js
  const swPath = path.join(rendererDir, 'pwa', 'sw.js');
  const swShell = fs.existsSync(swPath) && fs.statSync(swPath).isFile() ? extractSwShellSet(fs.readFileSync(swPath, 'utf8')) : null;
  const esmFiles = [];
  const mainAppPath = path.join(rendererDir, 'app.js');
  if (fs.existsSync(mainAppPath) && fs.statSync(mainAppPath).isFile()) esmFiles.push(mainAppPath);
  for (const f of walkFiles(path.join(rendererDir, 'app'), (n) => /\.js$/.test(n)).sort()) esmFiles.push(f);

  const missingInSw = new Set();
  for (const file of esmFiles) {
    const relFromRoot = toPosix(path.relative(root, file));
    const specs = extractRelativeImports(fs.readFileSync(file, 'utf8'));
    for (const spec of specs) {
      const target = path.resolve(path.dirname(file), spec);
      const relFromRenderer = toPosix(path.relative(rendererDir, target));
      esmImports.push(relFromRenderer);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        errors.push(`Missing ESM import "${spec}" in ${relFromRoot}`);
        continue;
      }
      if (swShell && !relFromRenderer.startsWith('..') && !swShell.has(relFromRenderer) && !missingInSw.has(relFromRenderer)) {
        missingInSw.add(relFromRenderer);
        errors.push(`ESM import "${relFromRenderer}" (from ${relFromRoot}) is missing from SHELL in desktop/renderer/pwa/sw.js`);
      }
    }
  }

  const stylePath = path.join(rendererDir, 'style.css');
  if (fs.existsSync(stylePath) && fs.statSync(stylePath).isFile()) {
    const css = fs.readFileSync(stylePath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const seenImports = new Set();
    const importRe = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?\s*;/gi;
    for (const m of css.matchAll(importRe)) {
      const href = m[1].trim();
      cssImports.push(href);
      if (seenImports.has(href)) {
        errors.push(`Duplicate CSS @import "${href}" in desktop/renderer/style.css`);
        continue;
      }
      seenImports.add(href);
      if (/^(?:https?:)?\/\//i.test(href)) continue;
      const cleanRel = href.split(/[?#]/)[0];
      const target = path.resolve(rendererDir, cleanRel);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        errors.push(`Missing CSS file "${href}" imported in desktop/renderer/style.css`);
      }
    }
  }

  return {
    id: 'index-scripts',
    label: 'Renderer index.html, ESM imports & style.css integrity',
    ok: errors.length === 0,
    summary: `${scripts.length} <script src> tags, ${esmImports.length} ESM imports, ${cssImports.length} CSS @imports verified`,
    errors,
    meta: { scriptsCount: scripts.length, scripts, esmImportsCount: esmImports.length, esmImports, cssImportsCount: cssImports.length, cssImports },
  };
}

/**
 * 6. Electron webPreferences security invariants in desktop/main.js and desktop/notch-window.js.
 * @param {string} root
 */
export function checkElectronSecurity(root) {
  const errors = [];
  const required = [
    ['contextIsolation: true', /\bcontextIsolation\s*:\s*true\b/],
    ['nodeIntegration: false', /\bnodeIntegration\s*:\s*false\b/],
    ['sandbox: true', /\bsandbox\s*:\s*true\b/],
  ];
  const forbidden = [
    ['nodeIntegration: true', /\bnodeIntegration\s*:\s*true\b/],
    ['contextIsolation: false', /\bcontextIsolation\s*:\s*false\b/],
    ['sandbox: false', /\bsandbox\s*:\s*false\b/],
  ];

  for (const rel of ELECTRON_WINDOW_FILES) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) {
      errors.push(`Missing ${rel}`);
      continue;
    }
    const stripped = stripJsComments(fs.readFileSync(file, 'utf8'));
    for (const [desc, re] of required) {
      if (!re.test(stripped)) {
        errors.push(`${rel}: missing required Electron security invariant "${desc}"`);
      }
    }
    for (const [desc, re] of forbidden) {
      if (re.test(stripped)) {
        errors.push(`${rel}: forbidden Electron security setting "${desc}"`);
      }
    }
  }

  return {
    id: 'electron-security',
    label: 'Electron security invariants',
    ok: errors.length === 0,
    summary: `${ELECTRON_WINDOW_FILES.length} Electron window files verified`,
    errors,
    meta: { files: ELECTRON_WINDOW_FILES },
  };
}

/**
 * 7. Basic static hygiene: no stray `debugger;`, no merge conflict markers, valid `jsconfig.json`.
 * @param {string} root
 */
export function checkStaticHygiene(root) {
  const files = HYGIENE_DIRS.flatMap((d) => walkFiles(path.join(root, d))).sort();
  const errors = [];
  const debuggerRe = /^\s*debugger\b/;
  const conflictRe = /^(?:<{7}|>{7})\s/;
  let scanned = 0;

  for (const file of files) {
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) continue; // skip binary assets
    scanned++;
    const rel = toPosix(path.relative(root, file));
    const isCode = /\.(js|mjs|cjs|ts)$/.test(rel);
    const lines = buf.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (isCode && debuggerRe.test(line)) {
        errors.push(`${rel}:${i + 1}: stray debugger statement`);
      }
      if (conflictRe.test(line)) {
        errors.push(`${rel}:${i + 1}: merge conflict marker`);
      }
    }
  }

  const jsconfigPath = path.join(root, 'jsconfig.json');
  if (!fs.existsSync(jsconfigPath)) {
    errors.push('Missing jsconfig.json');
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(jsconfigPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push('jsconfig.json: top-level value must be a JSON object');
      }
    } catch (err) {
      errors.push(`jsconfig.json: invalid JSON (${err.message})`);
    }
  }

  return {
    id: 'hygiene',
    label: 'Static hygiene & jsconfig.json',
    ok: errors.length === 0,
    summary: `${scanned} text files + jsconfig.json clean`,
    errors,
    meta: { scannedFiles: scanned },
  };
}

/**
 * Runs all 8 architectural checks against `root`.
 * @param {{
 *   root?: string,
 *   maxLines?: number,
 *   legacySizeCaps?: Record<string, number>,
 *   maxSrcRootFiles?: number,
 *   maxSccCount?: number,
 *   knownCycleFiles?: Set<string>,
 *   electronOnlyKeys?: Set<string>,
 *   webOnlyKeys?: Set<string>,
 *   concurrency?: number,
 * }} [opts]
 */
export async function runArchCheck({
  root = REPO_ROOT,
  maxLines = DEFAULT_MAX_LINES,
  legacySizeCaps = LEGACY_SIZE_CAPS,
  maxSrcRootFiles = MAX_SRC_ROOT_FILES,
  maxSccCount = MAX_SCC_COUNT,
  knownCycleFiles = KNOWN_CYCLE_FILES,
  electronOnlyKeys = ELECTRON_ONLY_KEYS,
  webOnlyKeys = WEB_ONLY_KEYS,
  concurrency = SYNTAX_CONCURRENCY,
} = {}) {
  const started = performance.now();
  const absRoot = path.resolve(root);

  const checks = [
    await checkSyntax(absRoot, { concurrency }),
    checkCycles(absRoot, { maxSccCount, knownCycleFiles }),
    checkFileSizes(absRoot, { maxLines, legacySizeCaps }),
    checkSrcLayout(absRoot, { maxSrcRootFiles }),
    checkWindowCcsParity(absRoot, { electronOnlyKeys, webOnlyKeys }),
    checkIndexHtmlScripts(absRoot),
    checkElectronSecurity(absRoot),
    checkStaticHygiene(absRoot),
  ];

  const errorCount = checks.reduce((sum, c) => sum + c.errors.length, 0);
  const durationMs = Math.round(performance.now() - started);

  return {
    ok: errorCount === 0,
    root: absRoot,
    durationMs,
    errorCount,
    checks,
  };
}

function parseArgs(argv) {
  const opts = { quiet: false, verbose: false, json: false, help: false, root: REPO_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--quiet' || a === '-q') opts.quiet = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--root') {
      if (i + 1 >= argv.length) throw new Error('missing value for --root');
      opts.root = path.resolve(argv[++i]);
    } else {
      throw new Error(`unknown option: ${a}`);
    }
  }
  return opts;
}

const HELP_TEXT = `Usage: node scripts/arch-check.mjs [options]

Zero-dependency architectural checks for domek.sh:
  1. Syntax check (node --check) across bin/, src/, desktop/, scripts/
  2. Circular imports / SCC ratchet in src/
  3. File size ratchet across bin/, src/, desktop/
  4. Source domain layout cap in src/ root (MAX_SRC_ROOT_FILES)
  5. window.ccs contract parity (preload.cjs <-> web-api.js <-> types/window-ccs.d.ts)
  6. desktop/renderer/index.html <script src> integrity
  7. Electron webPreferences security invariants (main.js, notch-window.js)
  8. Static hygiene (no debugger statements, no merge conflict markers, valid jsconfig.json)

Options:
  --quiet, -q    Suppress output on success; print only errors on failure
  --verbose, -v  Include extra baseline details (SCC members, legacy size headroom)
  --json         Print machine-readable JSON report
  --root <dir>   Run checks against a custom repository root
  --help, -h     Show this help message`;

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`✗ ${err.message}`);
    return 2;
  }

  if (opts.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  const report = await runArchCheck({ root: opts.root });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  if (!opts.quiet) {
    for (const c of report.checks) {
      const icon = c.ok ? '✓' : '✗';
      const out = c.ok ? console.log : console.error;
      out(`${icon} ${c.label}: ${c.summary}`);
      for (const err of c.errors) {
        console.error(`    - ${err}`);
      }
      if (opts.verbose && c.ok) {
        if (c.id === 'cycles' && c.meta?.sccs?.length) {
          c.meta.sccs.forEach((comp, idx) => {
            console.log(`    SCC #${idx + 1} (${comp.length}): ${comp.join(', ')}`);
          });
        }
        if (c.id === 'file-size' && c.meta?.legacyReport?.length) {
          for (const item of c.meta.legacyReport) {
            console.log(`    legacy cap: ${item.file} (${item.lines}/${item.cap} lines)`);
          }
        }
      }
    }
    if (report.ok) {
      console.log(`✓ arch-check passed (${report.checks.length} checks, ${report.durationMs} ms)`);
    } else {
      console.error(`✗ arch-check failed with ${report.errorCount} error(s) (${report.durationMs} ms)`);
    }
  } else if (!report.ok) {
    for (const c of report.checks) {
      for (const err of c.errors) {
        console.error(`✗ [${c.id}] ${err}`);
      }
    }
  }

  return report.ok ? 0 : 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
