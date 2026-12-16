// Unit and integration tests for scripts/arch-check.mjs (architectural guardrails).
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  DEFAULT_MAX_LINES,
  MAX_SRC_ROOT_FILES,
  REPO_ROOT,
  checkCycles,
  checkElectronSecurity,
  checkFileSizes,
  checkIndexHtmlScripts,
  checkSrcLayout,
  checkStaticHygiene,
  checkSyntax,
  checkWindowCcsParity,
  extractWindowCcsKeys,
  findCycles,
  runArchCheck,
} from '../scripts/arch-check.mjs';

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'arch-check.mjs');
const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'domek-arch-check-')));

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

let seq = 0;
function makeFixture(overrides = {}) {
  const dir = path.join(tmpRoot, `case-${++seq}`);
  const defaults = {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module' }, null, 2) + '\n',
    'jsconfig.json': JSON.stringify({ compilerOptions: { allowJs: true, checkJs: false } }, null, 2) + '\n',
    'bin/domek.js': 'export const cli = true;\n',
    'src/a.js': "import { b } from './b.js';\nexport const a = b + 1;\n",
    'src/b.js': 'export const b = 1;\n',
    'scripts/helper.mjs': 'export const ok = true;\n',
    'desktop/main.js': [
      'const win = {',
      '  webPreferences: {',
      '    contextIsolation: true,',
      '    nodeIntegration: false,',
      '    sandbox: true,',
      '  },',
      '};',
      'export default win;',
      '',
    ].join('\n'),
    'desktop/notch-window.js': [
      'const notch = {',
      '  webPreferences: {',
      '    contextIsolation: true,',
      '    nodeIntegration: false,',
      '    sandbox: true,',
      '  },',
      '};',
      'export default notch;',
      '',
    ].join('\n'),
    'desktop/preload.cjs': [
      "const { contextBridge, ipcRenderer } = require('electron');",
      "contextBridge.exposeInMainWorld('ccs', {",
      "  snapshot: () => ipcRenderer.invoke('ccs:snapshot'),",
      "  pickFolder: () => ipcRenderer.invoke('ccs:pickFolder'),",
      '});',
      '',
    ].join('\n'),
    'desktop/renderer/web-api.js': [
      '(() => {',
      '  function copyText() { return Promise.resolve(true); }',
      '  window.ccs = {',
      '    snapshot: async () => ({}),',
      '    copyText,',
      '  };',
      '})();',
      '',
    ].join('\n'),
    'types/window-ccs.d.ts': [
      'export interface WindowCcsApi {',
      '  snapshot(): Promise<Record<string, unknown>>;',
      '  pickFolder?(): Promise<string | null>;',
      '  copyText?(text: string): Promise<boolean>;',
      '}',
      '',
    ].join('\n'),
    'desktop/renderer/index.html': [
      '<!doctype html>',
      '<html>',
      '  <head>',
      '    <link rel="stylesheet" href="style.css" />',
      '  </head>',
      '  <body>',
      '    <script src="../node_modules/@xterm/xterm/lib/xterm.js"></script>',
      '    <script type="module" src="app.js"></script>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
    'desktop/renderer/style.css': "@import url('./styles/01-base.css');\n",
    'desktop/renderer/styles/01-base.css': 'body { margin: 0; }\n',
    'desktop/renderer/app.js': "import './web-api.js';\nimport './app/ctx.js';\nwindow.appReady = true;\n",
    'desktop/renderer/app/ctx.js': 'export const ctx = {};\n',
    'desktop/renderer/pwa/sw.js': "const SHELL = new Set(['', 'index.html', 'app.js', 'web-api.js', 'app/ctx.js']);\n",
  };

  const files = { ...defaults, ...overrides };
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

const FIXTURE_OPTS = {
  maxLines: DEFAULT_MAX_LINES,
  legacySizeCaps: {},
  maxSccCount: 0,
  knownCycleFiles: new Set(),
  electronOnlyKeys: new Set(['pickFolder']),
  webOnlyKeys: new Set(['copyText']),
};

describe('scripts/arch-check.mjs', () => {
  test('passes on the real repository with 0 errors across all 8 checks', async () => {
    const report = await runArchCheck({ root: REPO_ROOT });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok), null, 2));
    assert.equal(report.errorCount, 0);
    assert.equal(report.checks.length, 8);
    assert.deepEqual(
      report.checks.map((c) => c.id),
      ['syntax', 'cycles', 'file-size', 'src-layout', 'window-ccs', 'index-scripts', 'electron-security', 'hygiene'],
    );
  });

  test('passes on a clean synthetic fixture', async () => {
    const dir = makeFixture();
    const report = await runArchCheck({ root: dir, ...FIXTURE_OPTS });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok), null, 2));
    assert.equal(report.errorCount, 0);
  });

  test('detects syntax errors via node --check', async () => {
    const dir = makeFixture({
      'src/broken.js': 'export function nope( { return 1; }\n',
    });
    const res = await checkSyntax(dir);
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /src\/broken\.js/);
  });

  test('detects a new circular import cycle in src/ and passes when cycles shrink', () => {
    const dir = makeFixture({
      'src/a.js': "import { b } from './b.js';\nexport const a = b;\n",
      'src/b.js': "import { a } from './a.js';\nexport const b = a;\n",
    });

    const found = findCycles(path.join(dir, 'src'));
    assert.deepEqual(found.sccs, [['src/a.js', 'src/b.js']]);

    // Fails when files are not in knownCycleFiles (even if maxSccCount allows 1)
    const failNew = checkCycles(dir, { maxSccCount: 1, knownCycleFiles: new Set() });
    assert.equal(failNew.ok, false);
    assert.match(failNew.errors[0], /src\/a\.js.*src\/b\.js/);

    // Fails when SCC count exceeds cap
    const failCap = checkCycles(dir, { maxSccCount: 0, knownCycleFiles: new Set(['src/a.js', 'src/b.js']) });
    assert.equal(failCap.ok, false);
    assert.match(failCap.errors[0], /exceeds|ratchet cap/i);

    // Passes when cycles are eliminated below the ratchet cap
    const cleanDir = makeFixture();
    const passShrunk = checkCycles(cleanDir, { maxSccCount: 2, knownCycleFiles: new Set(['src/a.js', 'src/b.js']) });
    assert.equal(passShrunk.ok, true);
  });

  test('detects files exceeding DEFAULT_MAX_LINES and legacy caps', () => {
    const oversized = Array.from({ length: DEFAULT_MAX_LINES + 5 }, (_, i) => `const x${i} = ${i};`).join('\n') + '\n';
    const dir = makeFixture({
      'src/too-big.js': oversized,
    });

    const res = checkFileSizes(dir, { maxLines: DEFAULT_MAX_LINES, legacySizeCaps: {} });
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /src\/too-big\.js.*1205 lines.*1200/);

    // Allowed if covered by a legacy cap
    const allowed = checkFileSizes(dir, { maxLines: DEFAULT_MAX_LINES, legacySizeCaps: { 'src/too-big.js': 1250 } });
    assert.equal(allowed.ok, true);
  });

  test('detects too many top-level files in src/ root (MAX_SRC_ROOT_FILES)', () => {
    const okDir = makeFixture({
      'src/core/x.js': 'export const x = 1;\n',
      'src/core/y.js': 'export const y = 2;\n',
    });
    const okRes = checkSrcLayout(okDir);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.meta.rootFilesCount, 2);

    const extra = {};
    for (let i = 0; i < MAX_SRC_ROOT_FILES + 1; i++) {
      extra[`src/flat-${i}.js`] = `export const f${i} = ${i};\n`;
    }
    const flatDir = makeFixture(extra);
    const failRes = checkSrcLayout(flatDir);
    assert.equal(failRes.ok, false);
    assert.equal(failRes.errors.length, 1);
    assert.match(failRes.errors[0], /top-level files in src\/ \(cap: 5\)/);

    // 224: the named 0.3.0 stubs do not count – as long as they stay stubs
    const stub = checkSrcLayout(makeFixture({ 'src/io-mcp.js': 'export {};\n' }));
    assert.deepEqual([stub.ok, stub.meta.rootFilesCount], [true, okRes.meta.rootFilesCount]);
    const grown = checkSrcLayout(makeFixture({ 'src/io-mcp.js': 'export {};\n'.repeat(40) }));
    assert.match(grown.errors[0], /src\/io-mcp\.js: 40 lines/);
  });

  test('detects window.ccs drift between preload.cjs, web-api.js, and types/window-ccs.d.ts', () => {
    // 1. Undocumented method added only to preload.cjs and missing from types
    const dir1 = makeFixture({
      'desktop/preload.cjs': [
        "const { contextBridge, ipcRenderer } = require('electron');",
        "contextBridge.exposeInMainWorld('ccs', {",
        "  snapshot: () => ipcRenderer.invoke('ccs:snapshot'),",
        "  pickFolder: () => ipcRenderer.invoke('ccs:pickFolder'),",
        "  secretOnlyDesktop: () => ipcRenderer.invoke('ccs:secretOnlyDesktop'),",
        '});',
        '',
      ].join('\n'),
    });
    const keys1 = extractWindowCcsKeys(dir1);
    assert.deepEqual(keys1.errors, []);
    assert.ok(keys1.preloadKeys.includes('secretOnlyDesktop'));
    assert.ok(keys1.webApiKeys.includes('copyText')); // shorthand property preserved

    const res1 = checkWindowCcsParity(dir1, {
      electronOnlyKeys: new Set(['pickFolder']),
      webOnlyKeys: new Set(['copyText']),
    });
    assert.equal(res1.ok, false);
    assert.ok(res1.errors.some((e) => e.includes('secretOnlyDesktop') && e.includes('web-api.js')));
    assert.ok(res1.errors.some((e) => e.includes('secretOnlyDesktop') && e.includes('WindowCcsApi')));

    // 2. Stale key left in WindowCcsApi (.d.ts) and missing key from web-api.js
    const dir2 = makeFixture({
      'types/window-ccs.d.ts': [
        'export interface WindowCcsApi {',
        '  snapshot(): Promise<Record<string, unknown>>;',
        '  pickFolder?(): Promise<string | null>;',
        '  copyText?(text: string): Promise<boolean>;',
        '  deadMethod?(): Promise<void>;',
        '}',
        '',
      ].join('\n'),
    });
    const res2 = checkWindowCcsParity(dir2, {
      electronOnlyKeys: new Set(['pickFolder']),
      webOnlyKeys: new Set(['copyText']),
    });
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some((e) => e.includes('deadMethod')));
  });

  test('detects missing or duplicate <script src> and non-module app.js in desktop/renderer/index.html', () => {
    const dir = makeFixture({
      'desktop/renderer/index.html': [
        '<!doctype html>',
        '<html><body>',
        '  <!-- <script src="commented-out.js"></script> -->',
        '  <script src="web-api.js"></script>',
        '  <script src="web-api.js"></script>',
        '  <script src="does-not-exist.js"></script>',
        '  <script src="app.js"></script>',
        '</body></html>',
        '',
      ].join('\n'),
    });
    const res = checkIndexHtmlScripts(dir);
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 3);
    assert.ok(res.errors.some((e) => e.includes('Duplicate') && e.includes('web-api.js')));
    assert.ok(res.errors.some((e) => e.includes('Missing') && e.includes('does-not-exist.js')));
    assert.ok(res.errors.some((e) => e.includes('type="module"') && e.includes('app.js')));
  });

  test('detects missing ESM imports and imports omitted from sw.js SHELL', () => {
    const dir = makeFixture({
      'desktop/renderer/app.js': "import './web-api.js';\nimport './app/ctx.js';\nimport './app/missing.js';\n",
      'desktop/renderer/pwa/sw.js': "const SHELL = new Set(['', 'index.html', 'app.js', 'web-api.js']);\n",
    });
    const res = checkIndexHtmlScripts(dir);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('Missing ESM import') && e.includes('./app/missing.js')));
    assert.ok(res.errors.some((e) => e.includes('app/ctx.js') && e.includes('sw.js')));
  });

  test('detects missing or duplicate CSS @import in desktop/renderer/style.css', () => {
    const dir = makeFixture({
      'desktop/renderer/style.css': [
        "/* @import url('./styles/commented-out.css'); */",
        "@import url('./styles/01-base.css');",
        "@import url('./styles/01-base.css');",
        "@import url('./styles/missing.css');",
        '',
      ].join('\n'),
    });
    const res = checkIndexHtmlScripts(dir);
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 2);
    assert.ok(res.errors.some((e) => e.includes('Duplicate') && e.includes('01-base.css')));
    assert.ok(res.errors.some((e) => e.includes('Missing') && e.includes('missing.css')));
  });

  test('detects weakened Electron webPreferences security invariants', () => {
    const dir = makeFixture({
      'desktop/main.js': [
        'const win = {',
        '  webPreferences: {',
        '    contextIsolation: true,',
        '    nodeIntegration: false,',
        '    sandbox: false,',
        '  },',
        '};',
        '',
      ].join('\n'),
    });
    const res = checkElectronSecurity(dir);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('desktop/main.js') && e.includes('sandbox: false')));
    assert.ok(res.errors.some((e) => e.includes('desktop/main.js') && e.includes('sandbox: true')));
  });

  test('detects stray debugger statements, merge conflict markers, and invalid jsconfig.json', () => {
    const dir = makeFixture({
      'src/a.js': 'export const a = 1;\n  debugger;\n',
      'src/b.js': '<<<<<<< HEAD\nexport const b = 1;\n>>>>>>> other\n',
      'jsconfig.json': '{ invalid json',
    });
    const res = checkStaticHygiene(dir);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('src/a.js:2') && e.includes('debugger')));
    assert.ok(res.errors.some((e) => e.includes('src/b.js:1') && e.includes('merge conflict')));
    assert.ok(res.errors.some((e) => e.includes('src/b.js:3') && e.includes('merge conflict')));
    assert.ok(res.errors.some((e) => e.includes('jsconfig.json')));
  });

  test('CLI supports --json, --help, and returns exit code 1 on failure and 2 on unknown flag', () => {
    const okJson = spawnSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8' });
    assert.equal(okJson.status, 0, okJson.stderr);
    const parsed = JSON.parse(okJson.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 8);

    const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node scripts\/arch-check\.mjs/);

    const badFlag = spawnSync(process.execPath, [SCRIPT, '--does-not-exist'], { encoding: 'utf8' });
    assert.equal(badFlag.status, 2);

    const brokenDir = makeFixture({ 'src/a.js': 'debugger;\n' });
    const failRun = spawnSync(process.execPath, [SCRIPT, '--root', brokenDir, '--quiet'], { encoding: 'utf8' });
    assert.equal(failRun.status, 1);
    assert.match(failRun.stderr, /debugger/);
  });
});
