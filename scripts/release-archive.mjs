#!/usr/bin/env node
// Release assets (129): exports a git ref (scripts/export-release.mjs – allowlist + scan, any finding aborts) and packs
// it as domek.sh-<version>.tar.gz (one top-level folder domek.sh-<version>/) plus SHA256SUMS. install.sh and
// `domek update` download these assets from the GitHub release vX.Y.Z and check the sum. 142: a bridge copy
// zenoblue-<version>.tar.gz (package.json named "zenoblue") goes along, so Zeno Blue installs can update too.
//
//   node scripts/release-archive.mjs                 export main → a new temp folder with the two files
//   node scripts/release-archive.mjs --out <dir>     write them into <dir> (created; must be empty)
//   node scripts/release-archive.mjs --ref <ref>     another ref (default: main)
//   node scripts/release-archive.mjs --repo <dir>    another git repo (tests)
//
// Nothing is pushed, tagged or published (--push / --tag / --publish are refused): attach the files to the release by
// hand – the script prints the steps.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exportRelease, REPO_ROOT, PUBLIC_REPO } from './export-release.mjs';

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** the archive name (and package name) the Zeno Blue-era updater looks for. */
export const BRIDGE_NAME = 'zenoblue';

/**
 * @returns {{ ok: boolean, version?: string, tag?: string, archive?: string, bridge?: string|null, sums?: string, sha256?: string, commit?: string, findings?: object[] }}
 */
export function makeReleaseArchive({ repo = REPO_ROOT, ref = 'main', out, terms, exceptions } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zenoblue-release-pack-'));
  try {
    const r = exportRelease({ repo, ref, out: path.join(work, 'export'), terms, exceptions });
    if (!r.ok) return { ok: false, findings: r.findings, commit: r.commit };
    const pkg = JSON.parse(fs.readFileSync(path.join(r.out, 'package.json'), 'utf8'));
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pkg.version || '')) throw new Error(`package.json of ${ref} has no X.Y.Z version (${pkg.version})`);
    const name = `${pkg.name}-${pkg.version}`;
    out = out ? path.resolve(out) : fs.mkdtempSync(path.join(os.tmpdir(), 'zenoblue-release-'));
    if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`${out} is not empty`);
    fs.mkdirSync(out, { recursive: true });
    fs.renameSync(r.out, path.join(work, name));
    // COPYFILE_DISABLE: no macOS ._ files in the archive; sorted names and no owner → the same tree packs the same way
    const pack = (dir) => {
      const archive = path.join(out, `${dir}.tar.gz`);
      const files = spawnSync('find', [dir, '-type', 'f'], { cwd: work, encoding: 'utf8' }).stdout.split('\n').filter(Boolean).sort();
      const t = spawnSync('tar', ['-czf', archive, ...files], { cwd: work, encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } });
      if (t.status !== 0) throw new Error(`tar failed: ${t.stderr}`);
      return { archive, files: files.length, sum: sha256(archive) };
    };
    const main = pack(name);
    const lines = [`${main.sum}  ${path.basename(main.archive)}`];
    // installs of the Zeno Blue era look for zenoblue-X.Y.Z.tar.gz and accept only a package.json named "zenoblue"
    // (src/update.js before the rename) – a bridge copy of the same tree under that name lets them update to domek;
    // the new code then prefers domek.sh-X.Y.Z.tar.gz (src/release.js pickRelease)
    let bridge = null;
    if (pkg.name !== BRIDGE_NAME) {
      const bname = `${BRIDGE_NAME}-${pkg.version}`;
      fs.renameSync(path.join(work, name), path.join(work, bname));
      const pj = path.join(work, bname, 'package.json');
      fs.writeFileSync(pj, fs.readFileSync(pj, 'utf8').replace(/("name"\s*:\s*)"[^"]*"/, `$1"${BRIDGE_NAME}"`));
      const b = pack(bname);
      bridge = b.archive;
      lines.push(`${b.sum}  ${path.basename(b.archive)}`);
    }
    const sums = path.join(out, 'SHA256SUMS');
    fs.writeFileSync(sums, lines.join('\n') + '\n');
    return { ok: true, version: pkg.version, tag: `v${pkg.version}`, archive: main.archive, bridge, sums, sha256: main.sum, commit: r.commit, files: main.files };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--out', '--ref', '--repo'].includes(a)) o[a.slice(2)] = argv[++i];
    else if (['--push', '--tag', '--publish'].includes(a)) o.refused = a;
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

export function main(argv = process.argv.slice(2)) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    console.error(`✗ ${e.message}`);
    return 2;
  }
  if (o.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 12).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    return 0;
  }
  if (o.refused) {
    console.error(`✗ ${o.refused}: publishing is not part of this script (nothing is pushed, tagged or published) – it only makes the files`);
    return 2;
  }
  let r;
  try {
    r = makeReleaseArchive({ repo: o.repo ? path.resolve(o.repo) : REPO_ROOT, ref: o.ref || 'main', out: o.out });
  } catch (e) {
    console.error(`✗ ${e.message}`);
    return 2;
  }
  if (!r.ok) {
    for (const f of r.findings) console.error(`  ✗ ${f.file}:${f.line} [${f.rule}] ${f.match}`);
    console.error(`✗ ABORTED: the export scan found ${r.findings.length} problem(s) – nothing was packed (see scripts/export-release.mjs)`);
    return 1;
  }
  console.log(`✓ ${r.tag}: ${r.files} files from ${o.ref || 'main'} (${r.commit.slice(0, 10)})`);
  console.log(`  ${r.archive}`);
  if (r.bridge) console.log(`  ${r.bridge}   (bridge for Zeno Blue installs – attach it too)`);
  console.log(`  ${r.sums}   ${r.sha256}`);
  console.log('');
  console.log('Publishing is manual – nothing was pushed, tagged or published. Steps:');
  console.log(`  1. the public repo ${PUBLIC_REPO} gets the same tree (scripts/export-release.mjs --out …), committed`);
  console.log(`  2. tag it ${r.tag} and push the tag`);
  console.log(`  3. create the GitHub release ${r.tag} (a beta/rc version: mark it as a pre-release) and attach all files:`);
  console.log(`     gh release create ${r.tag} --repo ${PUBLIC_REPO}${r.version.includes('-') ? ' --prerelease' : ''} "${r.archive}"${r.bridge ? ` "${r.bridge}"` : ''} "${r.sums}"`);
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main();
