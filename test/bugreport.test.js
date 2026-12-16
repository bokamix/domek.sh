// "Report a bug" – the report is masked (tokens, keys, $HOME, ?pair= / ?token=), errors are summarised, the
// issue link stays under the limit, `domek bug --print` prints without opening a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-137-')));
for (const k of ['ZENOBLUE_', 'CCS_']) {
  process.env[`${k}HOME`] = path.join(tmp, 'data');
  process.env[`${k}NO_DISCOVERY`] = '1';
}
const br = await import('../src/server/bugreport.js');
const { ISSUES_NEW_URL } = await import('../src/core/brand.js');
const { allowed } = await import('../scripts/export-release.mjs');

const HOME = '/Users/alice';
const APP = '/Users/alice/.domek/app';
const mask = { home: HOME, appDir: APP };
const LOGS = path.join(tmp, 'logs');
fs.mkdirSync(LOGS, { recursive: true });

test('maskText: tokens, keys, Authorization, ?pair= / ?token=, $HOME → ~, app → <app>, folders collapsed', () => {
  const t = br.maskText(
    [
      'GET https://mac.tail.ts.net/?pair=zbp_ABCDEFGHIJKLMNOPQRSTUV and /api?token=s3cr3tvalue123&x=1',
      'Authorization: Bearer abcdefghijklmnop123',
      `key ${['sk', 'ant', 'api03', 'A'.repeat(20)].join('-')} and ${'gh' + 'p_'}0123456789abcdefABCDEF`, // built here: the release scan must not see a key-shaped literal
      'at Engine.tick (/Users/alice/.domek/app/src/engine.js:12:5)',
      'ENOENT: open /Users/alice/Clients/Acme/secret-plan/notes.md',
      'cwd /Users/bob/work/x and data ~/.domek/logs/a.jsonl',
    ].join('\n'),
    mask,
  );
  assert.doesNotMatch(t, /zbp_ABCDEF|s3cr3tvalue123|abcdefghijklmnop123|sk-ant-api03|ghp_0123/);
  assert.match(t, /\?pair=\*\*\*/);
  assert.match(t, /\?token=\*\*\*/);
  assert.match(t, /\(<app>\/src\/engine\.js:12:5\)/);
  assert.doesNotMatch(t, /alice|bob|Acme|Clients|secret-plan/);
  assert.match(t, /~\/…\/notes\.md/);
  assert.match(t, /~\/\.domek\/logs\/a\.jsonl/, 'our own folder stays readable');
});

test('versionNumber keeps only the number', () => {
  assert.equal(br.versionNumber('2.1.3 (Claude Code)'), '2.1.3');
  assert.equal(br.versionNumber('Hermes Agent v0.23.5'), '0.23.5');
  assert.equal(br.versionNumber('agy 1.5.26-beta.1 build abc'), '1.5.26-beta.1');
  assert.equal(br.versionNumber(null), null);
  assert.equal(br.versionNumber('no version'), null);
});

const ev = (o) => ({ t: new Date().toISOString(), lvl: 'error', proc: 'serve', src: 'api', msg: 'x', ...o });

test('summarizeErrors: unique with counts, newest first, at most 20, ctx narrowed', () => {
  const events = [];
  for (let i = 0; i < 30; i++) events.push(ev({ t: new Date(Date.now() - (30 - i) * 60000).toISOString(), msg: `failure number ${i}` }));
  events.push(ev({ msg: 'failure number 29', repeat: 4, ctx: { method: 'sessionList', project: '/Users/alice/secret', file: 'x.js' } }));
  events.push(ev({ lvl: 'warn', msg: 'only a warning' }));
  const s = br.summarizeErrors(events, { mask });
  assert.equal(s.unique, 30);
  assert.equal(s.list.length, br.MAX_ERRORS);
  assert.equal(s.list[0].msg, 'failure number 29');
  assert.equal(s.list[0].n, 6); // 1 + 1 + repeat 4
  assert.equal(s.list[0].ctx, 'method=sessionList');
  assert.ok(!s.list.some((g) => /warning/.test(g.msg)));
});

test('bugReport: environment, masked errors from the logs, the body the user sees', async () => {
  const lines = [
    ev({ msg: 'spawn failed for /Users/alice/Projects/website: token=abcdef123456789', stack: 'Error\n at /Users/alice/x.js' }),
    ev({ msg: 'spawn failed for /Users/alice/Projects/website: token=abcdef123456789', repeat: 2 }),
    ev({ lvl: 'slow', src: 'api', msg: 'sessionList', ms: 900 }),
  ];
  fs.writeFileSync(path.join(LOGS, `2026-12-08.serve.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(LOGS, 'summary.serve.json'), JSON.stringify({ proc: 'serve', methods: { 'api:sessionList': { kind: 'api', name: 'sessionList', n: 40, err: 0, slow: 1, p50: 20, p95: 640, max: 900 } } }));
  const info = { version: '1.2.3', install: 'release', mode: 'desktop', platform: 'darwin', arch: 'arm64', osName: 'macOS', osVersion: '26.1', node: '22.1.0', electron: '33.0.0', agents: { claude: '2.1.3', hermes: null, antigravity: '1.5.26' } };
  const r = await br.bugReport({ dir: LOGS, info, ...mask, what: 'The window went blank in /Users/alice/Projects/website', steps: '1. open\n2. click' });
  assert.equal(r.ok, true);
  assert.match(r.body, /### What happened\nThe window went blank in ~\/…\/website/);
  assert.match(r.body, /### Steps to reproduce\n1\. open\n2\. click/);
  assert.match(r.body, /- domek\.sh: 1\.2\.3 \(install: release\)/);
  assert.match(r.body, /- Mode: desktop/);
  assert.match(r.body, /- OS: macOS 26\.1 \(darwin arm64\)/);
  assert.match(r.body, /Electron: 33\.0\.0/);
  assert.match(r.body, /Claude Code 2\.1\.3 · Hermes Agent – · Google Antigravity 1\.5\.26/);
  assert.match(r.body, /Last 24 h: 4 errors, 0 warnings, 1 slow calls/);
  assert.match(r.body, /### Recent errors \(last 7 days: 1 unique, 4 in all\)/);
  assert.match(r.body, /\[serve\/api\] ×4 .* spawn failed for ~\/…\/website: token=\*\*\*/);
  assert.match(r.body, /### Slowest calls \(p95\)\n- serve api:sessionList – p50 20 ms, p95 640 ms/);
  assert.doesNotMatch(r.body, /alice|abcdef123456789|Projects/);
  assert.equal(r.title, 'The window went blank in ~/…/website');
  assert.equal(r.errorCount, 1);
  const off = await br.bugReport({ dir: LOGS, info, ...mask, includeErrors: false });
  assert.doesNotMatch(off.body, /Recent errors|Slowest calls/);
  assert.match(off.body, /### Environment/);
  assert.ok(r.parts.env && r.parts.errors && r.parts.slow);
});

test('the page builds the body exactly like the server (renderer/diag.js composeBody)', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'renderer', 'diag.js'), 'utf8');
  const fn = /function composeBody\(\{[^]*?\n  \}\n/.exec(src)[0];
  const pageCompose = new Function(`${fn}; return composeBody;`)();
  const parts = { env: '### Environment\n- a', errors: '### Recent errors (x)\n- e', slow: '### Slowest calls (p95)\n- s' };
  for (const o of [{ what: 'w', steps: 's', includeErrors: true }, { what: '', steps: '', includeErrors: false }]) assert.equal(pageCompose({ ...o, ...parts }), br.composeBody({ ...o, ...parts }));
});

test('issueUrl: the GitHub link with title and body; over the limit errors go first, then the text is cut', () => {
  const small = br.issueUrl('Crash', 'hello world');
  assert.equal(small.shortened, false);
  assert.ok(small.url.startsWith(`${ISSUES_NEW_URL}?labels=bug&title=Crash&body=hello%20world`));
  assert.equal(ISSUES_NEW_URL, 'https://github.com/bokamix/domek.sh/issues/new');

  const errs = Array.from({ length: 20 }, (_, i) => `- [serve/api] ×1 · last 2026-12-08 10:00 UTC · zażółć gęślą jaźń błąd numer ${i} ${'x'.repeat(150)}`);
  const body = br.composeBody({ what: 'Coś nie działa – okno się zawiesza', env: '### Environment\n- Zeno Blue: 1.0.0', errors: ['### Recent errors (last 7 days: 20 unique, 20 in all)', ...errs].join('\n') });
  const r = br.issueUrl('Zawieszenie', body, { savedTo: '~/.domek/reports/bug-report-x.md' });
  assert.equal(r.shortened, true);
  assert.ok(r.url.length <= br.URL_LIMIT, `${r.url.length}`);
  const got = decodeURIComponent(new URL(r.url).searchParams.get('body'));
  assert.match(got, /### What happened\nCoś nie działa/);
  assert.match(got, /### Environment/);
  assert.match(got, /- … \d+ more \(left out to fit the link\)/);
  assert.match(got, /error|błąd numer 0/);
  assert.doesNotMatch(got, /błąd numer 19/);
  assert.match(got, /full report is saved on the reporter's computer: ~\/\.domek\/reports\/bug-report-x\.md/);

  // no errors section to drop: the body itself is cut (whole characters only)
  const long = br.issueUrl('Long', 'ż'.repeat(5000), { limit: 3000 });
  assert.equal(long.shortened, true);
  assert.ok(long.url.length <= 3000);
  assert.doesNotThrow(() => decodeURIComponent(long.url));
  assert.match(new URL(long.url).searchParams.get('body'), /^ż+\n…\n\n_Shortened to fit the link\._$/);
});

test('bugReportUrl: masks the edited text again; too long → the full report is saved (one file per window)', () => {
  const saveDir = path.join(tmp, 'reports');
  const ok = br.bugReportUrl({ title: 'Bug at /Users/alice/x/y/z', body: 'see ?token=abcdefghijkl123', ...mask, saveDir });
  assert.equal(ok.shortened, false);
  const u = new URL(ok.url);
  assert.equal(u.searchParams.get('title'), 'Bug at ~/…/z');
  assert.equal(u.searchParams.get('body'), 'see ?token=***');
  assert.ok(!fs.existsSync(saveDir));
  const big = 'line of text\n'.repeat(2000);
  const a = br.bugReportUrl({ title: 'Big', body: big, id: 'abc12345', ...mask, saveDir });
  const b = br.bugReportUrl({ title: 'Big', body: big + 'more', id: 'abc12345', ...mask, saveDir });
  assert.equal(a.shortened, true);
  assert.equal(a.file, b.file);
  assert.equal(path.basename(a.file), 'bug-report-abc12345.md');
  assert.deepEqual(fs.readdirSync(saveDir), ['bug-report-abc12345.md']);
  assert.match(fs.readFileSync(b.file, 'utf8'), /^# Big\n\n[^]*more\n$/);
  assert.equal((fs.statSync(b.file).mode & 0o777).toString(8), '600');
  const bad = br.bugReportUrl({ title: 'Big', body: big, id: '../../etc', ...mask, saveDir });
  assert.match(path.basename(bad.file), /^bug-report-\d{8}-\d{6}\.md$/);
});

test('feature request: label enhancement, its own fallback title, masked text, no logs in the body', () => {
  const body = br.composeFeatureBody({ idea: 'Pause everything in /Users/alice/x/y/z for a day' });
  assert.match(body, /^### The idea\nPause everything/);
  assert.doesNotMatch(body, /Environment|Recent errors/);
  const r = br.bugReportUrl({ title: '', body, kind: 'feature', ...mask });
  assert.equal(r.ok, true);
  const u = new URL(r.url);
  assert.equal(u.origin + u.pathname, ISSUES_NEW_URL);
  assert.equal(u.searchParams.get('labels'), 'enhancement');
  assert.equal(u.searchParams.get('title'), 'Feature request');
  assert.match(u.searchParams.get('body'), /Pause everything in ~\/…\/z for a day/);
  assert.equal(br.makeTitle('', 'First line\nsecond', 'feature'), 'First line');
  // unknown kinds fall back to a bug report
  assert.equal(new URL(br.bugReportUrl({ title: 'x', body: 'y', kind: 'nope', ...mask }).url).searchParams.get('labels'), 'bug');
  // too long → saved as feature-request-<id>.md
  const saveDir = path.join(tmp, 'freq');
  const big = br.bugReportUrl({ title: 'Big', body: 'idea\n'.repeat(3000), kind: 'feature', id: 'fff12345', ...mask, saveDir });
  assert.equal(big.shortened, true);
  assert.equal(path.basename(big.file), 'feature-request-fff12345.md');
});

test('saveDiagnostics packs the logs into the given folder', () => {
  fs.mkdirSync(path.join(tmp, 'data', 'logs'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'logs', '2026-12-08.cli.jsonl'), '{}\n');
  const out = path.join(tmp, 'out');
  fs.mkdirSync(out);
  const r = br.saveDiagnostics({ outDir: out });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.file.startsWith(out) && r.file.endsWith('.tar.gz'));
});

test('the issue templates go out with the release export', () => {
  for (const f of ['.github/ISSUE_TEMPLATE/bug_report.yml', '.github/ISSUE_TEMPLATE/feature_request.yml', '.github/ISSUE_TEMPLATE/config.yml']) {
    assert.ok(allowed(f), f);
    assert.ok(fs.existsSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', f)), f);
  }
  const cfg = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.github/ISSUE_TEMPLATE/config.yml'), 'utf8');
  assert.match(cfg, /blank_issues_enabled:\s*true/, 'the app opens issues/new?body=… – blank issues must stay on');
});

test('zenoblue bug --print: the report and the link, no browser, no file', () => {
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fake = path.join(bin, 'claude');
  fs.writeFileSync(fake, '#!/bin/sh\necho "9.8.7 (Claude Code)"\n', { mode: 0o755 });
  const home = path.join(tmp, 'userhome');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin`, CCS_CLAUDE_BIN: fake, CCS_HOME: path.join(tmp, 'clihome'), CCS_NO_DISCOVERY: '1', CCS_NO_AUTO_DAEMON: '1', ZENOBLUE_HOME: path.join(tmp, 'clihome'), ZENOBLUE_NO_DISCOVERY: '1', ZENOBLUE_NO_AUTO_DAEMON: '1' };
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'domek.js');
  const r = spawnSync(process.execPath, [cli, 'bug', '--print', '--title', 'Blank window', '--what', `crash in ${home}/proj/a.js?token=abcdefgh12345`], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^# Blank window\n/);
  assert.match(r.stdout, /### What happened\ncrash in ~\/…\/a\.js\?token=\*\*\*/);
  assert.match(r.stdout, /- Mode: cli/);
  assert.match(r.stdout, /Claude Code 9\.8\.7/);
  assert.match(r.stdout, /\nhttps:\/\/github\.com\/bokamix\/domek\.sh\/issues\/new\?labels=bug&title=Blank%20window&body=/);
  assert.doesNotMatch(r.stdout, /abcdefgh12345|opening a new issue/);
  assert.ok(!fs.existsSync(path.join(tmp, 'clihome', 'reports')), 'no report file with --print');
  const alias = spawnSync(process.execPath, [cli, 'report', '--help'], { env, encoding: 'utf8', timeout: 60000 });
  assert.match(alias.stdout, /domek bug \[--title/);
});
