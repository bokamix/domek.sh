#!/usr/bin/env node
// Version bump for a release – files only: no git commit, no tag, no publish.
//   node scripts/bump-version.mjs <patch|minor|major|beta|X.Y.Z[-pre]>           dry run: prints what would change
//   node scripts/bump-version.mjs minor --write [--date 2026-12-20] [--dir <repo>]   writes the files
// Changes: version in package.json, desktop/package.json and both package-lock.json files; in CHANGELOG.md the
// "## [Unreleased]" entries become "## [X.Y.Z] - <date>" (a fresh empty Unreleased stays on top) and the compare
// links at the bottom are updated. beta: 0.2.0 → 0.3.0-beta.1, 0.3.0-beta.1 → 0.3.0-beta.2.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const REPO_URL = 'https://github.com/bokamix/domek.sh';

export function nextVersion(current, kind) {
  const m = SEMVER.exec(current);
  if (!m) throw new Error(`current version "${current}" is not semver`);
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const pre = m[4];
  if (SEMVER.test(kind)) return kind;
  switch (kind) {
    case 'major':
      return pre && min === 0 && pat === 0 ? `${maj}.0.0` : `${maj + 1}.0.0`;
    case 'minor':
      return pre && pat === 0 ? `${maj}.${min}.0` : `${maj}.${min + 1}.0`;
    case 'patch':
      return pre ? `${maj}.${min}.${pat}` : `${maj}.${min}.${pat + 1}`;
    case 'beta': {
      const b = /^beta\.(\d+)$/.exec(pre || '');
      return b ? `${maj}.${min}.${pat}-beta.${Number(b[1]) + 1}` : `${maj}.${min + 1}.0-beta.1`;
    }
    default:
      throw new Error(`unknown bump "${kind}" (patch, minor, major, beta or X.Y.Z)`);
  }
}

/** CHANGELOG.md text with the Unreleased entries released as `version` on `date`. Throws when there is nothing to release. */
export function releaseChangelog(text, version, date, previous) {
  const head = /^## \[Unreleased\][^\n]*\n/m.exec(text);
  if (!head) throw new Error('CHANGELOG.md has no "## [Unreleased]" section');
  const start = head.index + head[0].length;
  const nextIdx = text.slice(start).search(/^## \[/m);
  const end = nextIdx < 0 ? text.length : start + nextIdx;
  const body = text.slice(start, end).replace(/^\[[^\]]+\]: .*$/gm, '').trim();
  if (!body) throw new Error('the Unreleased section of CHANGELOG.md is empty – write the release notes first');
  // the first release (no earlier version in the file) has nothing to compare with: link its release page
  const link = /^## \[\d/m.test(text) ? `${REPO_URL}/compare/v${previous}...v${version}` : `${REPO_URL}/releases/tag/v${version}`;
  let out = `${text.slice(0, head.index)}## [Unreleased]\n\n## [${version}] - ${date}\n\n${body}\n\n${text.slice(end).replace(/^\n+/, '')}`;
  // compare links
  out = out.replace(/^\[Unreleased\]: .*$/m, `[Unreleased]: ${REPO_URL}/compare/v${version}...HEAD\n[${version}]: ${link}`);
  if (!/^\[Unreleased\]: /m.test(out)) out = `${out.trimEnd()}\n\n[Unreleased]: ${REPO_URL}/compare/v${version}...HEAD\n[${version}]: ${link}\n`;
  return out;
}

function setJsonVersion(file, version, lock = false) {
  if (!fs.existsSync(file)) return null;
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  json.version = version;
  if (lock && json.packages?.['']) json.packages[''].version = version;
  return JSON.stringify(json, null, 2) + '\n';
}

export function plan({ dir = ROOT, kind, date = new Date().toISOString().slice(0, 10) }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const current = pkg.version;
  const version = nextVersion(current, kind);
  const files = {};
  for (const rel of ['package.json', 'desktop/package.json']) {
    const t = setJsonVersion(path.join(dir, rel), version);
    if (t) files[rel] = t;
  }
  for (const rel of ['package-lock.json', 'desktop/package-lock.json']) {
    const t = setJsonVersion(path.join(dir, rel), version, true);
    if (t) files[rel] = t;
  }
  const cl = path.join(dir, 'CHANGELOG.md');
  files['CHANGELOG.md'] = releaseChangelog(fs.readFileSync(cl, 'utf8'), version, date, current);
  return { current, version, date, files };
}

function main(argv) {
  const kind = argv.find((a) => !a.startsWith('--') && !['--date', '--dir'].includes(argv[argv.indexOf(a) - 1]));
  const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  if (!kind || argv.includes('--help')) {
    console.log('usage: node scripts/bump-version.mjs <patch|minor|major|beta|X.Y.Z> [--write] [--date YYYY-MM-DD] [--dir <repo>]');
    return kind ? 0 : 2;
  }
  const dir = path.resolve(opt('--dir') || ROOT);
  let p;
  try {
    p = plan({ dir, kind, date: opt('--date') });
  } catch (e) {
    console.error(`✗ ${e.message}`);
    return 1;
  }
  console.log(`${p.current} → ${p.version} (${p.date})`);
  for (const f of Object.keys(p.files)) console.log(`  ${argv.includes('--write') ? 'write' : 'would write'} ${f}`);
  if (argv.includes('--write')) for (const [f, t] of Object.entries(p.files)) fs.writeFileSync(path.join(dir, f), t);
  else console.log('dry run – add --write to change the files (nothing is committed, tagged or published)');
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
