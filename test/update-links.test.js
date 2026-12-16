// zenoblue update: the zenoblue / zb / zenobot / ccs / cc-scheduler commands next to an older install's ones (temporary folders only).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zenobot-links-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills'); // never the real ~/.claude/skills
for (const p of ['DOMEK_', 'ZENOBLUE_', 'ZENOBOT_']) delete process.env[`${p}SKILLS_DIR`];
const { ensureCommandLinks } = await import('../src/server/update.js');

let n = 0;
function setup() {
  const base = path.join(tmp, `case${++n}`);
  const app = path.join(base, 'app');
  const bin = path.join(base, 'bin');
  fs.mkdirSync(path.join(app, 'bin'), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(app, 'bin', 'domek.js'), '#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(app, 'bin', 'zenoblue.js'), '#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(app, 'bin', 'zenobot.js'), '#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(app, 'bin', 'ccs.js'), '#!/usr/bin/env node\n');
  return { base, app, bin };
}
const real = (p) => fs.realpathSync(p);

test('old install (only ccs → bin/ccs.js): adds domek, zb → domek.js, zenoblue → zenoblue.js, zenobot → zenobot.js and cc-scheduler → ccs.js; second run does nothing', () => {
  const { app, bin } = setup();
  fs.symlinkSync(path.join(app, 'bin', 'ccs.js'), path.join(bin, 'ccs'));
  const changes = ensureCommandLinks({ dir: app, binDirs: [bin] });
  assert.deepEqual(changes.map((c) => path.basename(c.path)).sort(), ['cc-scheduler', 'domek', 'zb', 'zenoblue', 'zenobot']);
  assert.ok(changes.every((c) => !c.error));
  assert.equal(real(path.join(bin, 'zenoblue')), real(path.join(app, 'bin', 'zenoblue.js')));
  assert.equal(real(path.join(bin, 'zenobot')), real(path.join(app, 'bin', 'zenobot.js')));
  assert.equal(real(path.join(bin, 'zb')), real(path.join(app, 'bin', 'domek.js')));
  assert.equal(real(path.join(bin, 'ccs')), real(path.join(app, 'bin', 'ccs.js')));
  assert.equal(real(path.join(bin, 'cc-scheduler')), real(path.join(app, 'bin', 'ccs.js')));
  assert.equal(fs.readdirSync(bin).filter((f) => f.startsWith('.')).length, 0, 'no temp files left');
  assert.deepEqual(ensureCommandLinks({ dir: app, binDirs: [bin] }), []);
});

test('a new install (only domek → bin/domek.js): adds zb, never the old command names', () => {
  const { app, bin } = setup();
  fs.writeFileSync(path.join(app, 'bin', 'domek.js'), '#!/usr/bin/env node\n');
  fs.symlinkSync(path.join(app, 'bin', 'domek.js'), path.join(bin, 'domek'));
  const changes = ensureCommandLinks({ dir: app, binDirs: [bin] });
  assert.deepEqual(changes.map((c) => path.basename(c.path)), ['zb']);
  assert.deepEqual(fs.readdirSync(bin).sort(), ['domek', 'zb']);
});

test('our link to the wrong script is fixed; a foreign file is never touched', () => {
  const { app, bin } = setup();
  fs.symlinkSync(path.join(app, 'bin', 'ccs.js'), path.join(bin, 'zenobot')); // ours, wrong target
  fs.writeFileSync(path.join(bin, 'zb'), '#!/bin/sh\necho someone else\n'); // foreign
  const other = path.join(tmp, `other${n}.js`);
  fs.writeFileSync(other, '');
  fs.symlinkSync(other, path.join(bin, 'cc-scheduler')); // foreign symlink
  const changes = ensureCommandLinks({ dir: app, binDirs: [bin] });
  assert.deepEqual(changes.map((c) => path.basename(c.path)).sort(), ['ccs', 'domek', 'zenoblue', 'zenobot']);
  assert.equal(real(path.join(bin, 'zenobot')), real(path.join(app, 'bin', 'zenobot.js')));
  assert.equal(fs.readFileSync(path.join(bin, 'zb'), 'utf8'), '#!/bin/sh\necho someone else\n');
  assert.equal(real(path.join(bin, 'cc-scheduler')), real(other));
});

test('install.sh wrappers (downloaded node) get wrappers with the same node', () => {
  const { app, bin } = setup();
  const node = '/opt/zb-node/bin/node';
  fs.writeFileSync(path.join(bin, 'ccs'), `#!/bin/sh\nexec "${node}" "${path.join(app, 'bin', 'ccs.js')}" "$@"\n`, { mode: 0o755 });
  const changes = ensureCommandLinks({ dir: app, binDirs: [bin] });
  assert.deepEqual(changes.map((c) => path.basename(c.path)).sort(), ['cc-scheduler', 'domek', 'zb', 'zenoblue', 'zenobot']);
  const zb = path.join(bin, 'zb');
  assert.equal(fs.lstatSync(zb).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(zb, 'utf8'), `#!/bin/sh\nexec "${node}" "${path.join(app, 'bin', 'domek.js')}" "$@"\n`);
  assert.ok(fs.statSync(zb).mode & 0o100, 'executable');
});

test('a dangling link of the old install is replaced; a folder without our commands is left alone', () => {
  const { base, app, bin } = setup();
  fs.symlinkSync(path.join(app, 'bin', 'zenobot.js'), path.join(bin, 'zenobot'));
  fs.symlinkSync(path.join(base, 'gone', 'app', 'bin', 'ccs.js'), path.join(bin, 'ccs'));
  const empty = path.join(base, 'empty');
  fs.mkdirSync(empty);
  const changes = ensureCommandLinks({ dir: app, binDirs: [bin, empty] });
  assert.deepEqual(changes.map((c) => path.basename(c.path)).sort(), ['cc-scheduler', 'ccs', 'domek', 'zb', 'zenoblue']);
  assert.equal(real(path.join(bin, 'ccs')), real(path.join(app, 'bin', 'ccs.js')));
  assert.deepEqual(fs.readdirSync(empty), []);
});

test('Zeno Bot install (zenobot, zb → bin/zenobot.js): zb moves to domek.js, zenoblue is added, zenobot stays the alias', () => {
  const { app, bin } = setup();
  for (const n of ['zenobot', 'zb']) fs.symlinkSync(path.join(app, 'bin', 'zenobot.js'), path.join(bin, n));
  const changes = ensureCommandLinks({ dir: app, binDirs: [bin] });
  assert.deepEqual(changes.map((c) => path.basename(c.path)).sort(), ['cc-scheduler', 'ccs', 'domek', 'zb', 'zenoblue']);
  assert.equal(real(path.join(bin, 'zb')), real(path.join(app, 'bin', 'domek.js')));
  assert.equal(real(path.join(bin, 'zenobot')), real(path.join(app, 'bin', 'zenobot.js')));
});

test('npm link folder (symlinks into node_modules) is skipped', () => {
  const { base, app, bin } = setup();
  const pkg = path.join(base, 'lib', 'node_modules', 'zenobot');
  fs.mkdirSync(path.dirname(pkg), { recursive: true });
  fs.symlinkSync(app, pkg);
  fs.symlinkSync(path.join('..', 'lib', 'node_modules', 'zenobot', 'bin', 'zenobot.js'), path.join(bin, 'zenobot'));
  fs.symlinkSync(path.join(app, 'bin', 'ccs.js'), path.join(bin, 'ccs')); // even with one of ours next to it
  assert.deepEqual(ensureCommandLinks({ dir: app, binDirs: [bin] }), []);
  assert.equal(fs.existsSync(path.join(bin, 'zb')), false);
});

test('142: ensureCommandLinksOnce – after a bridged update (old zenoblue / zb links only) adds domek once, archive installs only, off with NO_DISCOVERY', async () => {
  const { ensureCommandLinksOnce } = await import('../src/server/update.js');
  const { app, bin } = setup();
  fs.writeFileSync(path.join(app, '.zenoblue-install.json'), JSON.stringify({ source: 'https://x/zenoblue-2.0.0.tar.gz', release: true }));
  for (const c of ['zenoblue', 'zb']) fs.symlinkSync(path.join(app, 'bin', 'zenoblue.js'), path.join(bin, c));
  assert.deepEqual(ensureCommandLinksOnce({ dir: app, binDirs: [bin] }), [], 'NO_DISCOVERY: nothing');
  const saved = process.env.CCS_NO_DISCOVERY;
  delete process.env.CCS_NO_DISCOVERY;
  fs.mkdirSync(path.join(process.env.CCS_SKILLS_DIR, 'zenoblue'), { recursive: true }); // the old skill
  try {
    const changes = ensureCommandLinksOnce({ dir: app, binDirs: [bin] });
    assert.ok(fs.existsSync(path.join(process.env.CCS_SKILLS_DIR, 'domek', 'SKILL.md')), 'skill renamed');
    assert.equal(fs.existsSync(path.join(process.env.CCS_SKILLS_DIR, 'zenoblue')), false);
    assert.ok(changes.some((c) => path.basename(c.path) === 'domek'), JSON.stringify(changes));
    assert.equal(real(path.join(bin, 'domek')), real(path.join(app, 'bin', 'domek.js')));
    assert.equal(real(path.join(bin, 'zb')), real(path.join(app, 'bin', 'domek.js')));
    fs.rmSync(path.join(bin, 'domek'));
    assert.deepEqual(ensureCommandLinksOnce({ dir: app, binDirs: [bin] }), [], 'only once');
    assert.equal(fs.existsSync(path.join(bin, 'domek')), false);
  } finally {
    process.env.CCS_NO_DISCOVERY = saved;
  }
});
