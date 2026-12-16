#!/usr/bin/env node
// Clean-install check of the npm package – nothing is published:
//   1. release export of a ref (scripts/export-release.mjs, scan must be clean) into a temp folder
//   2. `npm pack` there → the file list must contain what the app needs and nothing from the dev repo
//   3. `npm install -g --prefix <temp> <tarball>` (needs the npm registry for ink/react/ws; node-pty is optional –
//      a failed native build must not fail the install)
//   4. from the installed prefix: domek --version, domek serve --help, `domek serve` on a free port (fetch /,
//      /style.css, /sw.js), domek skill install into a temp folder; the short command zb exists
// Everything runs with a temp DOMEK_HOME, no daemon, no discovery and a fake claude (DOMEK_* variables of the calling
// shell – and their older spellings – are dropped first: they would win over the temp ones).
//
//   node scripts/pack-check.mjs [--ref HEAD] [--keep] [--json]
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { exportRelease } from './export-release.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const keep = args.includes('--keep');
const ref = opt('--ref', 'HEAD');

/** Paths that must be in the tarball, and patterns that must not. */
export const MUST = ['package.json', 'bin/domek.js', 'bin/zenoblue.js', 'bin/zenobot.js', 'bin/ccs.js', 'src/server/serve.js', 'src/server/update.js', 'skill/SKILL.md', 'desktop/main.js', 'desktop/package.json', 'desktop/renderer/index.html', 'desktop/renderer/pwa/sw.js', 'install.sh', 'README.md', 'LICENSE'];
export const MUST_NOT = [/(^|\/)node_modules\//, /^test\//, /^topics\//, /^scripts\//, /^marketing\//, /^\.github\//, /(^|\/)\.domek\//, /(^|\/)\.zenoblue\//, /(^|\/)\.zenobot\//, /(^|\/)\.cc-scheduler\//, /^CLAUDE\.md$/, /^ROADMAP\.md$/, /^\.claude\//, /(^|\/)(domek|zenoblue|zenobot|cc-scheduler)\.json$/];

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'domek-pack-')));
const step = (s) => console.log(`▶ ${s}`);
let srv = null; // domek serve of the smoke test – never left running
const die = (s) => {
  console.error(`✗ ${s}`);
  if (srv && srv.exitCode === null) srv.kill('SIGTERM');
  if (!keep) fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
};
const run = (cmd, a, o = {}) => spawnSync(cmd, a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...o });

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function main() {
  // 1. export
  step(`release export of ${ref}`);
  const exp = exportRelease({ ref, out: path.join(tmp, 'export') });
  if (!exp.ok) die(`export scan found ${exp.findings.length} problem(s) – run: node scripts/export-release.mjs --ref ${ref}`);
  console.log(`  ${exp.files.length} files, scan clean`);

  // 2. npm pack
  step('npm pack');
  const packDir = path.join(tmp, 'pack');
  fs.mkdirSync(packDir);
  const p = run('npm', ['pack', '--json', '--pack-destination', packDir], { cwd: exp.out });
  if (p.status !== 0) die(`npm pack failed:\n${p.stderr}`);
  const info = JSON.parse(p.stdout)[0];
  const files = info.files.map((f) => f.path);
  const missing = MUST.filter((m) => !files.includes(m));
  if (missing.length) die(`missing in the package: ${missing.join(', ')}`);
  const extra = files.filter((f) => MUST_NOT.some((re) => re.test(f)));
  if (extra.length) die(`must not be in the package: ${extra.join(', ')}`);
  const tgz = path.join(packDir, info.filename);
  console.log(`  ${info.filename}: ${files.length} files, ${(info.size / 1024).toFixed(0)} KiB packed, ${(info.unpackedSize / 1024).toFixed(0)} KiB unpacked`);

  // 3. clean install
  step('npm install -g --prefix <temp> <tarball>');
  const prefix = path.join(tmp, 'prefix');
  const i = run('npm', ['install', '-g', '--prefix', prefix, tgz, '--no-audit', '--no-fund', '--loglevel=error'], { cwd: tmp });
  if (i.status !== 0) die(`npm install failed:\n${i.stdout}${i.stderr}`);
  const bin = path.join(prefix, 'bin', 'domek');
  if (!fs.existsSync(bin)) die(`no ${bin} after the install`);
  const noAlias = ['zb'].filter((n) => !fs.existsSync(path.join(prefix, 'bin', n)));
  if (noAlias.length) die(`missing command(s) after the install: ${noAlias.join(', ')}`);
  const appDir = fs.realpathSync(path.join(prefix, 'lib', 'node_modules', 'domek.sh'));
  const pty = run(process.execPath, ['-e', 'require("node-pty")'], { cwd: appDir }).status === 0;
  console.log(`  installed in ${prefix} (node-pty: ${pty ? 'built' : 'not available – optional'})`);

  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DOMEK|ZENOBLUE|ZENOBOT|CCS)_/.test(k))),
    DOMEK_HOME: home,
    DOMEK_NO_AUTO_DAEMON: '1',
    DOMEK_NO_DISCOVERY: '1',
    DOMEK_NO_UPDATE_CHECK: '1',
    DOMEK_CLAUDE_BIN: '/usr/bin/false',
    DOMEK_SKILLS_DIR: path.join(tmp, 'skills'),
  };

  // 4. smoke tests from the installed prefix
  step('domek --version / serve --help / skill install');
  const v = run(bin, ['--version'], { env });
  const want = JSON.parse(fs.readFileSync(path.join(exp.out, 'package.json'), 'utf8')).version;
  if (v.status !== 0 || v.stdout.trim() !== want) die(`domek --version: expected ${want}, got "${v.stdout.trim()}" ${v.stderr}`);
  const h = run(bin, ['serve', '--help'], { env });
  if (h.status !== 0 || !/serve/.test(h.stdout)) die(`domek serve --help failed: ${h.stderr}`);
  const sk = run(bin, ['skill', 'install'], { env });
  if (sk.status !== 0 || !fs.existsSync(path.join(tmp, 'skills', 'domek', 'SKILL.md'))) die(`domek skill install failed: ${sk.stdout}${sk.stderr}`);
  console.log(`  version ${want}, help ok, skill installed`);

  step('domek serve (temp home, free port)');
  const port = await freePort();
  srv = spawn(bin, ['serve', '--port', String(port), '--no-token', '--quiet'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  srv.stdout.on('data', (d) => (out += d));
  srv.stderr.on('data', (d) => (out += d));
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let n = 0; n < 60 && !up && srv.exitCode === null; n++) {
      try {
        up = (await fetch(`${base}/`, { signal: AbortSignal.timeout(1000) })).ok;
      } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 250));
    }
    if (!up) die(`domek serve did not answer on ${base}:\n${out}`);
    for (const u of ['/', '/style.css', '/sw.js']) {
      const r = await fetch(base + u);
      const body = await r.text();
      if (!r.ok || !body.length) die(`GET ${u} → ${r.status}`);
    }
    console.log(`  GET / /style.css /sw.js → 200`);
  } finally {
    srv.kill('SIGTERM');
  }

  console.log(`✓ package ok: ${info.filename}, ${(info.size / 1024).toFixed(0)} KiB packed, ${files.length} files – nothing published`);
  if (args.includes('--json')) console.log(JSON.stringify({ filename: info.filename, size: info.size, unpackedSize: info.unpackedSize, files }, null, 2));
  if (keep) console.log(`  kept: ${tmp}`);
  else fs.rmSync(tmp, { recursive: true, force: true });
}

main().catch((e) => die(e.stack || e.message));
