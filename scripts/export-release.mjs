#!/usr/bin/env node
// Release export: copies the tracked files of a git ref (default: main) that are on the allowlist into a folder and
// scans the result for secrets, home-folder paths, e-mail addresses and private names. Any finding aborts (exit 1).
//
//   node scripts/export-release.mjs                 dry run: export to a new temp folder, print the files + scan
//   node scripts/export-release.mjs --out <dir>     export into <dir> (must not exist or be empty)
//   node scripts/export-release.mjs --ref HEAD      another ref (CI: HEAD)
//   node scripts/export-release.mjs --repo <dir>    another git repo (tests)
//   --quiet  no file list   --json  machine-readable report
//
// Publishing (push to the public repo, tags, npm publish) is deliberately NOT part of this script: --push / --tag /
// --publish are refused. Private terms to look for are never written here (this file is exported too): they come from
// the environment at run time (OS user name, home folder, git e-mail, origin repo) and from scripts/release-terms.txt
// in the dev repo, which is not on the allowlist.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PUBLIC_REPO = 'bokamix/domek.sh';
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

/** What goes out: whole folders (prefix with /) and single files. Everything else stays in the dev repo. */
export const ALLOW = [
  'bin/',
  'src/',
  'desktop/',
  'skill/',
  'docs/',
  'recipes/',
  'types/',
  'test/',
  'scripts/',
  '.github/',
  'package.json',
  'package-lock.json',
  'jsconfig.json',
  'biome.json',
  '.editorconfig',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  'install.sh',
  '.gitignore',
  'SECURITY.md',
  'CONTRIBUTING.md',
];
/** Never out, even inside an allowed folder. */
const DENY = [
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.domek(\/|$)/,
  /(^|\/)\.zenoblue(\/|$)/,
  /(^|\/)\.zenobot(\/|$)/,
  /(^|\/)\.cc-scheduler(\/|$)/,
  /(^|\/)(domek|zenoblue|zenobot|cc-scheduler)\.json$/,
  /#/, // editor leftovers (serve.js.#)
  /(^|\/)\.DS_Store$/,
  /^scripts\/release-terms\.txt$/,
  /^docs\/migrating-from-cc-scheduler\.md$/, // the renames concern only installs from before the public release
  /^test\/manual\//, // hand-run browser checks for development, not part of the test suite
  /(^|\/)\.env(\.|$)/,
];

export function allowed(file) {
  if (DENY.some((re) => re.test(file))) return false;
  return ALLOW.some((a) => (a.endsWith('/') ? file.startsWith(a) : file === a));
}

// --- scan rules ---
const SECRETS = [
  ['anthropic-key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai-key', /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['github-pat', /\bgithub_pat_[A-Za-z0-9_]{30,}/],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['google-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['telegram-token', /\b\d{8,10}:AA[0-9A-Za-z_-]{33}\b/],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['assigned-secret', /(?:api[_-]?key|secret|token|password|passwd)\b["']?\s*[:=]\s*["']([A-Za-z0-9_\-/+=]{32,})["']/i],
];
/** Placeholder user names that may appear in /Users/<name> examples. */
const GENERIC_USERS = new Set(['you', 'me', 'x', 'u', 'user', 'username', 'name', 'test', 'tester', 'example', 'alice', 'bob', 'jane', 'john', 'someone', 'shared', 'runner']);
const SYSTEM_USERS = /^(ubuntu|debian|node|root|pi|ec2-user|deploy|app|admin|linuxbrew|runner|vagrant|docker|\.\.\.|…)$/i;
/** The keyword rule is a heuristic: obvious test values ('test-token-…', 'fake-…') are not secrets. */
const PLACEHOLDER = /test|fake|dummy|example|placeholder|token|xxxx/i;
// not after a backslash: '\n@AGENTS.md' in a string literal is a newline + an import, not an address
const EMAIL = /(?<![\\\w.%+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g;
/** E-mail domains that are fine in public code (examples, git remotes, bot addresses). */
const OK_EMAIL = [/^example\.(com|org|net)$/i, /(^|\.)test$/i, /(^|\.)invalid$/i, /(^|\.)localhost$/i, /^github\.com$/i, /^gitlab\.com$/i, /^bitbucket\.org$/i];

/** Private terms from the environment and scripts/release-terms.txt (one per line, # comments). Lowercased. */
export function privateTerms({ repo = REPO_ROOT, env = process.env } = {}) {
  const terms = new Set();
  const add = (t) => {
    t = String(t || '').trim().toLowerCase();
    if (t.length >= 4) terms.add(t);
  };
  try {
    for (const line of fs.readFileSync(path.join(repo, 'scripts', 'release-terms.txt'), 'utf8').split('\n')) {
      if (!line.trim().startsWith('#')) add(line);
    }
  } catch {}
  for (const t of String(env.DOMEK_RELEASE_TERMS || env.ZENOBLUE_RELEASE_TERMS || env.ZENOBOT_RELEASE_TERMS || '').split(',')) add(t);
  // CI machines have generic user names ("runner") that also appear as ordinary words in the code
  // generic or short account names (root, ubuntu, node…) would hit ordinary words – only a distinctive one counts
  if (!env.CI) {
    try {
      const u = os.userInfo().username;
      if (u.length >= 6 && !GENERIC_USERS.has(u.toLowerCase()) && !SYSTEM_USERS.test(u)) add(u);
    } catch {}
    if (/^\/(Users|home)\/[^/]+$/.test(os.homedir()) && !SYSTEM_USERS.test(path.basename(os.homedir()))) add(os.homedir());
  }
  const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).stdout?.trim() || '';
  const email = git('config', 'user.email');
  if (email) add(email);
  const m = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(git('remote', 'get-url', 'origin'));
  if (m && m[1].toLowerCase() !== PUBLIC_REPO) {
    add(m[1]);
    add(m[1].split('/')[1]);
  }
  return [...terms];
}

/** Per-file exceptions: [{ path, rule, match?, reason }] in scripts/release-allow.json (exported – no private text). */
export function loadExceptions(repo = REPO_ROOT) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(repo, 'scripts', 'release-allow.json'), 'utf8'));
    return Array.isArray(list) ? list.filter((e) => e && e.path && e.rule && e.reason) : [];
  } catch {
    return [];
  }
}

function listFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, base, out);
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out.sort();
}

/**
 * Scans every text file under dir. Returns { findings, exceptionsUsed } – a finding is { file, line, rule, match }.
 * Matches are shown shortened so the report itself does not repeat a secret.
 */
export function scanTree(dir, { terms = [], exceptions = [] } = {}) {
  const findings = [];
  const used = new Set();
  const short = (s) => (s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-2)}` : s);
  for (const file of listFiles(dir)) {
    const buf = fs.readFileSync(path.join(dir, file));
    if (buf.includes(0)) continue; // binary (icons)
    const lines = buf.toString('utf8').split('\n');
    lines.forEach((text, i) => {
      const hit = (rule, match, secret = false) => {
        const ex = exceptions.find((e) => e.path === file && e.rule === rule && (!e.match || match.includes(e.match)));
        if (ex) return used.add(ex);
        findings.push({ file, line: i + 1, rule, match: secret ? short(match) : match.slice(0, 80) });
      };
      for (const [rule, re] of SECRETS) {
        const m = re.exec(text);
        // the keyword rule: only the value decides whether it is a placeholder (the key itself says "token")
        if (m && !(rule === 'assigned-secret' && PLACEHOLDER.test(m[1]))) hit(rule, m[0], true);
      }
      for (const m of text.matchAll(/\/(?:Users|home)\/([A-Za-z0-9._-]+)/g)) {
        const name = m[1].toLowerCase().replace(/\.+$/, ''); // "/Users/w..." – truncated in a screen capture
        if (name.length > 1 && !GENERIC_USERS.has(name) && !SYSTEM_USERS.test(name)) hit('home-path', m[0]);
      }
      for (const m of text.matchAll(EMAIL)) {
        if (OK_EMAIL.some((re) => re.test(m[1]))) continue;
        if (/^git@/i.test(m[0])) continue; // git@github.com:owner/repo
        hit('email', m[0]);
      }
      const low = text.toLowerCase();
      for (const t of terms) if (low.includes(t)) hit('private-term', `${t.slice(0, 3)}… (private term)`);
    });
  }
  return { findings, exceptionsUsed: [...used] };
}

const git = (repo, args, opts = {}) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });

/**
 * Exports `ref` of `repo` into `out` (created; must be empty) and scans it.
 * @returns {{ out, ref, commit, files: string[], bytes: number, findings, exceptionsUsed, ok: boolean }}
 */
export function exportRelease({ repo = REPO_ROOT, ref = 'main', out, terms, exceptions } = {}) {
  const commit = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]).stdout.trim();
  if (!commit) throw new Error(`unknown git ref "${ref}" in ${repo}`);
  const tracked = git(repo, ['ls-tree', '-r', '--name-only', '-z', commit]).stdout.split('\0').filter(Boolean);
  const files = tracked.filter(allowed);
  if (!files.includes('package.json')) throw new Error(`${ref} has no package.json`);
  out = out ? path.resolve(out) : fs.mkdtempSync(path.join(os.tmpdir(), 'domek-release-'));
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`${out} is not empty`);
  fs.mkdirSync(out, { recursive: true });
  const tar = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'domek-archive-')), 'src.tar');
  try {
    const a = git(repo, ['archive', '--format=tar', '-o', tar, commit, '--', ...files]);
    if (a.status !== 0) throw new Error(`git archive failed: ${a.stderr}`);
    const x = spawnSync('tar', ['-xf', tar, '-C', out], { encoding: 'utf8' });
    if (x.status !== 0) throw new Error(`tar failed: ${x.stderr}`);
  } finally {
    fs.rmSync(path.dirname(tar), { recursive: true, force: true });
  }
  const written = listFiles(out);
  const bytes = written.reduce((s, f) => s + fs.statSync(path.join(out, f)).size, 0);
  const scan = scanTree(out, { terms: terms ?? privateTerms({ repo }), exceptions: exceptions ?? loadExceptions(repo) });
  return { out, ref, commit, files: written, bytes, ...scan, ok: scan.findings.length === 0 };
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--out', '--ref', '--repo'].includes(a)) o[a.slice(2)] = argv[++i];
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--json') o.json = true;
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
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 9).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    return 0;
  }
  if (o.refused) {
    console.error(`✗ ${o.refused}: publishing is not part of this script (nothing is pushed, tagged or published) – export only`);
    return 2;
  }
  let r;
  try {
    r = exportRelease({ repo: o.repo ? path.resolve(o.repo) : REPO_ROOT, ref: o.ref || 'main', out: o.out });
  } catch (e) {
    console.error(`✗ ${e.message}`);
    return 2;
  }
  if (o.json) console.log(JSON.stringify({ ...r, exceptionsUsed: r.exceptionsUsed.map((e) => ({ path: e.path, rule: e.rule, reason: e.reason })) }, null, 2));
  else {
    if (!o.quiet) for (const f of r.files) console.log(`  ${f}`);
    console.log(`${r.files.length} files, ${(r.bytes / 1024).toFixed(0)} KiB from ${r.ref} (${r.commit.slice(0, 10)}) → ${r.out}`);
    for (const e of r.exceptionsUsed) console.log(`  exception: ${e.path} [${e.rule}] – ${e.reason}`);
    if (r.ok) console.log(`✓ scan clean${r.exceptionsUsed.length ? ` (${r.exceptionsUsed.length} documented exceptions)` : ''} – dry run, nothing published`);
    else {
      for (const f of r.findings) console.error(`  ✗ ${f.file}:${f.line} [${f.rule}] ${f.match}`);
      console.error(`✗ export ABORTED: ${r.findings.length} finding(s) – fix the source or add a documented exception to scripts/release-allow.json`);
    }
  }
  return r.ok ? 0 : 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main();
