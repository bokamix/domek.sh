#!/usr/bin/env node
// Publish a prepared release in one command – the last step of the release checklist, run by a person.
//
//   node scripts/publish-release.mjs <dir>            show what goes out, ask for the version, then publish
//   node scripts/publish-release.mjs <dir> --dry-run  only the checks and the summary
//
// <dir> is the folder the checklist prepared:
//   <dir>/pub        a clone of the public repo with the release commit ("vX.Y.Z: …") and the local tag vX.Y.Z on it
//   <dir>/archive    domek.sh-X.Y.Z.tar.gz (+ the bridge copy) and SHA256SUMS (scripts/release-archive.mjs)
//   <dir>/notes.md   the release notes (the version's CHANGELOG section)
//
// Publishing = git push of main and the tag, a GitHub release with the archive files (gh), then a live check. It asks
// you to type the version first – nothing is pushed without it. Never --force: a rejected push stops here.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { PUBLIC_REPO } from './export-release.mjs';

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const dir = args.find((a) => !a.startsWith('--'));
const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};
if (!dir) fail('usage: node scripts/publish-release.mjs <dir> [--dry-run]');
const pub = path.resolve(dir, 'pub');
const archive = path.resolve(dir, 'archive');
const notes = path.resolve(dir, 'notes.md');

/** git in the public clone → trimmed stdout (fails loudly when quiet is false). */
function git(argv, { quiet = false } = {}) {
  const r = spawnSync('git', argv, { cwd: pub, encoding: 'utf8' });
  if (r.status !== 0 && !quiet) fail(`git ${argv.join(' ')}: ${(r.stderr || '').trim()}`);
  return r.status === 0 ? r.stdout.trim() : null;
}
const loud = (cmd, argv, cwd = pub) => spawnSync(cmd, argv, { cwd, stdio: 'inherit' }).status === 0;
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ---------- checks – any of them failing = nothing is published ----------
for (const [p, what] of [[pub, 'the public clone (pub)'], [archive, 'the archive folder'], [notes, 'the release notes (notes.md)']]) {
  if (!fs.existsSync(p)) fail(`missing ${what}: ${p}`);
}
const origin = git(['remote', 'get-url', 'origin']);
if (!origin.toLowerCase().includes(PUBLIC_REPO)) fail(`pub's origin is ${origin}, not ${PUBLIC_REPO}`);
if (git(['status', '--porcelain'])) fail('pub has uncommitted changes – the release is one commit');
const subject = git(['log', '-1', '--format=%s']);
const m = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/.exec(subject);
if (!m) fail(`the last commit in pub is not a release commit ("vX.Y.Z: …"): ${subject}`);
const version = m[1];
const tag = `v${version}`;
const head = git(['rev-parse', 'HEAD']);
if (git(['rev-parse', `${tag}^{commit}`], { quiet: true }) !== head) fail(`the local tag ${tag} is missing or not on the release commit`);
if (git(['fetch', '-q', 'origin', 'main'], { quiet: true }) === null) fail('could not fetch origin main');
if (git(['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { quiet: true }) === null) fail('origin/main is not behind the release commit – someone pushed meanwhile; prepare the release again');
if (git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`])) fail(`${tag} is already on ${PUBLIC_REPO}`);

const tarball = path.join(archive, `domek.sh-${version}.tar.gz`);
const sums = path.join(archive, 'SHA256SUMS');
if (!fs.existsSync(tarball) || !fs.existsSync(sums)) fail(`the archive folder needs domek.sh-${version}.tar.gz and SHA256SUMS`);
const assets = fs.readdirSync(archive).filter((f) => !f.startsWith('.')).map((f) => path.join(archive, f));
for (const line of fs.readFileSync(sums, 'utf8').split('\n').filter(Boolean)) {
  const [sum, name] = line.trim().split(/\s+\*?/);
  const file = path.join(archive, name);
  if (!fs.existsSync(file) || sha256(file) !== sum) fail(`SHA256SUMS does not match ${name}`);
}
if (!fs.readFileSync(notes, 'utf8').trim()) fail('notes.md is empty');
if (spawnSync('gh', ['--version'], { encoding: 'utf8' }).status !== 0) fail('the GitHub CLI (gh) is needed for the release');

// ---------- what goes out ----------
const stat = git(['diff', '--stat', 'origin/main', 'HEAD']).split('\n').pop();
const pre = version.includes('-');
console.log(`
  domek.sh ${version}${pre ? ' (pre-release)' : ''} → ${PUBLIC_REPO}
  commit  ${head.slice(0, 7)} ${subject}
  files   ${stat.trim()}
  assets  ${assets.map((a) => path.basename(a)).join(', ')} (sums OK)
  ${pre ? 'A pre-release: installs do not pick it up by themselves.' : 'Installs from the link update to it by themselves within a day.'}
`);
if (dry) {
  console.log('dry run – nothing published');
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const answer = (await rl.question(`Type ${version} to publish it to users (anything else cancels): `)).trim();
rl.close();
if (answer !== version) fail('cancelled – nothing was published');

// ---------- publish ----------
if (!loud('git', ['push', 'origin', 'HEAD:main'])) fail('the push of main was refused – nothing else was done (never --force)');
if (!loud('git', ['push', 'origin', tag])) fail(`main is pushed, the tag ${tag} was refused – push it by hand: git push origin ${tag}`);
const gh = ['release', 'create', tag, '--repo', PUBLIC_REPO, '--title', `domek.sh ${version}`, '--notes-file', notes, ...(pre ? ['--prerelease'] : []), ...assets];
if (!loud('gh', gh, process.cwd())) fail(`main and ${tag} are pushed, the GitHub release failed – run: gh ${gh.join(' ')}`);

// ---------- live check ----------
const url = `https://github.com/${PUBLIC_REPO}/releases/download/${tag}/domek.sh-${version}.tar.gz`;
let ok = false;
try {
  ok = (await fetch(url, { method: 'HEAD', redirect: 'follow' })).ok;
} catch {}
console.log(ok ? `✓ ${tag} is out: ${head.slice(0, 7)} · https://github.com/${PUBLIC_REPO}/releases/tag/${tag}` : `⚠ published, but ${url} does not answer yet – check the release page`);
