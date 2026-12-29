#!/usr/bin/env node
// Rebuilds the file editor's library (231): desktop/renderer/vendor/codemirror.js + codemirror.LICENSES.txt.
// The built file is kept in the repo, so installing and starting the app never builds anything. Run this only to
// update CodeMirror (change the versions below), then commit both output files.
//
//   node scripts/editor/build.mjs              – installs the pinned packages into a temp folder and bundles
//   node scripts/editor/build.mjs --deps <dir> – uses <dir>/node_modules that already has them (no npm install)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const OUT_DIR = path.join(REPO, 'desktop', 'renderer', 'vendor');

/** Pinned versions – the bundle is reproducible from these. */
export const PACKAGES = {
  '@codemirror/state': '6.7.6',
  '@codemirror/view': '6.44.3',
  '@codemirror/commands': '6.11.2',
  '@codemirror/search': '6.7.3',
  '@codemirror/language': '6.13.1',
  '@codemirror/autocomplete': '6.20.4',
  '@codemirror/lang-markdown': '6.5.3',
  '@codemirror/lang-javascript': '6.2.5',
  '@codemirror/lang-json': '6.0.2',
  '@codemirror/lang-yaml': '6.1.4',
  '@codemirror/lang-html': '6.4.12',
  '@codemirror/lang-css': '6.3.1',
  '@codemirror/lang-python': '6.2.1',
  '@codemirror/legacy-modes': '6.5.5',
  '@codemirror/merge': '6.13.0',
  esbuild: '0.28.2',
};

function depsDir() {
  const i = process.argv.indexOf('--deps');
  if (i > 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domek-editor-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ private: true, dependencies: PACKAGES }, null, 2));
  const r = spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) throw new Error('npm install failed');
  return dir;
}

const deps = depsDir();
const esbuild = await import(pathToFileURL(path.join(deps, 'node_modules', 'esbuild', 'lib', 'main.js')).href);
fs.mkdirSync(OUT_DIR, { recursive: true });
const res = await esbuild.build({
  entryPoints: [path.join(HERE, 'entry.js')],
  bundle: true,
  format: 'esm',
  minify: true,
  target: ['es2020', 'safari15'],
  legalComments: 'none',
  nodePaths: [path.join(deps, 'node_modules')],
  outfile: path.join(OUT_DIR, 'codemirror.js'),
  metafile: true,
  banner: { js: '// CodeMirror 6 (MIT) – built by scripts/editor/build.mjs; licenses: codemirror.LICENSES.txt' },
});

// the licences of every package that ended up in the bundle
const pkgs = new Set();
for (const input of Object.keys(res.metafile.inputs)) {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input.replace(/\\/g, '/'));
  if (m) pkgs.add(m[1]);
}
const parts = [];
for (const name of [...pkgs].sort()) {
  const dir = path.join(deps, 'node_modules', name);
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const lic = fs.readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  parts.push(`${name}@${pj.version} (${pj.license})\n\n${lic ? fs.readFileSync(path.join(dir, lic), 'utf8').trim() : `License: ${pj.license}`}\n`);
}
fs.writeFileSync(path.join(OUT_DIR, 'codemirror.LICENSES.txt'), `Third-party code in codemirror.js\n${'='.repeat(34)}\n\n${parts.join(`\n${'-'.repeat(72)}\n\n`)}`);
const size = fs.statSync(path.join(OUT_DIR, 'codemirror.js')).size;
console.log(`✓ desktop/renderer/vendor/codemirror.js (${Math.round(size / 1024)} KB, ${pkgs.size} packages)`);
