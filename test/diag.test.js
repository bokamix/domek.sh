// local diagnostic logs (src/diag.js) – masking, dedup, slow events, aggregates, rotation, crash hook, CLI.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-diag-'));
process.env.CCS_HOME = HOME;
process.env.CCS_NO_DISCOVERY = '1';
delete process.env.ZENOBLUE_HOME;
delete process.env.ZENOBLUE_DEBUG;
delete process.env.CCS_DEBUG;
const diag = await import('../src/server/diag.js');
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'domek.js');
const LOGS = path.join(HOME, 'logs');

const allEvents = () => diag.readEvents({ dir: LOGS });
const cleanLogs = () => {
  diag.stopDiag();
  fs.rmSync(LOGS, { recursive: true, force: true });
};

test('redact masks tokens, keys, Authorization, cookies and webhook tokens', () => {
  const s = diag.redact('Authorization: Bearer abcdef123456 token=s3cr3tvalue&x=1 {"apiKey":"zzz999"} sk-ant-api03-AbCdEf123456 ccs_token_7788=deadbeef /hooks/daily/Xy12Ab34Cd56Ef78Gh ghp_abcdefghijklmnopqrstuvwxyz12 ' + 'a'.repeat(10) + 'f0'.repeat(20));
  for (const leak of ['abcdef123456', 's3cr3tvalue', 'zzz999', 'AbCdEf123456', 'deadbeef', 'Xy12Ab34Cd56Ef78Gh', 'ghp_abc', 'f0f0f0f0f0f0']) assert.ok(!s.includes(leak), `${leak} leaked: ${s}`);
  assert.match(s, /Authorization: \*\*\*/);
  assert.match(diag.redact('curl -H "x: Bearer abcdef123456"'), /Bearer \*\*\*/);
  assert.match(s, /\/hooks\/daily\/\*\*\*/);
  // ordinary text, run ids and session UUIDs stay readable
  const keep = 'run 20261201-090000-term-shel session 3f2a1b4c-1111-2222-3333-444455556666 failed: ENOENT';
  assert.equal(diag.redact(keep), keep);
  // an ntfy access token, bare (not after token=) – in an error message or a pasted config line
  const nt = diag.redact('ntfy publish failed for tk_abcdefghijklmnopqrstuvwxyz123 on https://ntfy.example/topic');
  assert.ok(!nt.includes('tk_abc'), nt);
  assert.match(nt, /failed for \*\*\* on https:\/\/ntfy\.example\/topic/);
  assert.equal(diag.redact('desk_lamp tk_short'), 'desk_lamp tk_short');
});

test('context is a whitelist: no prompts, messages or bodies', () => {
  const c = diag.cleanCtx({ method: 'snapshot', prompt: 'SECRET PROMPT', text: 'hello', body: 'x', project: '/p', url: 'http://h/x?token=abc', ms: 12.345 });
  assert.deepEqual(c, { method: 'snapshot', project: '/p', url: 'http://h/x' });
});

test('nothing is written before initDiag', () => {
  diag.stopDiag();
  diag.logEvent('error', 'test', 'before init');
  diag.flushDiag();
  assert.ok(!fs.existsSync(path.join(LOGS)) || allEvents().length === 0);
});

test('errors are buffered, deduplicated and written as JSONL with version and platform', () => {
  cleanLogs();
  diag.initDiag({ proc: 'test', home: HOME });
  diag.logError('api', new Error('boom token=abc123secret'), { method: 'snapshot', prompt: 'never' });
  for (let i = 0; i < 5; i++) diag.logError('api', new Error('boom token=abc123secret'), { method: 'snapshot' });
  assert.equal(allEvents().length, 0, 'buffered, not written on every call');
  diag.flushDiag();
  const ev = allEvents();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].lvl, 'error');
  assert.equal(ev[0].proc, 'test');
  assert.equal(ev[0].src, 'api');
  assert.match(ev[0].msg, /boom token=\*\*\*/);
  assert.ok(ev[0].stack);
  assert.ok(!JSON.stringify(ev).includes('abc123secret'));
  assert.ok(!JSON.stringify(ev).includes('never'));
  assert.equal(ev[0].ctx.method, 'snapshot');
  assert.ok(ev[0].v && ev[0].os);
  // the window ends → one line with the number of repeats
  for (const d of diag._state.dedup.values()) d.at -= 61_000;
  diag.flushDiag();
  const ev2 = allEvents();
  assert.equal(ev2.length, 2);
  assert.equal(ev2[1].repeat, 5);
  assert.ok(fs.readdirSync(LOGS).some((n) => /^\d{4}-\d\d-\d\d\.test\.jsonl$/.test(n)));
});

test('rate limit: a loop of distinct errors does not fill the disk', () => {
  cleanLogs();
  diag.initDiag({ proc: 'test', home: HOME });
  for (let i = 0; i < 500; i++) diag.logError('loop', new Error(`err ${i}`));
  diag.flushDiag();
  assert.ok(allEvents().length <= 120);
});

test('timings: slow events over the limit, p50/p95 in the summary file', () => {
  cleanLogs();
  diag.initDiag({ proc: 'test', home: HOME });
  for (let i = 1; i <= 100; i++) diag.timing('api', 'snapshot', i);
  diag.timing('api', 'snapshot', 900, { bytes: 12345 });
  diag.timing('api', 'chatWait', 5000, { slowMs: Infinity });
  diag.flushDiag();
  const slow = allEvents().filter((e) => e.lvl === 'slow');
  assert.equal(slow.length, 1);
  assert.equal(slow[0].msg, 'snapshot');
  assert.equal(slow[0].ms, 900);
  assert.equal(slow[0].ctx.bytes, 12345);
  diag.writeSummary();
  const sum = JSON.parse(fs.readFileSync(path.join(LOGS, 'summary.test.json'), 'utf8'));
  const m = sum.methods['api:snapshot'];
  assert.equal(m.n, 101);
  assert.ok(m.p50 >= 49 && m.p50 <= 52, `p50 ${m.p50}`);
  assert.ok(m.p95 >= 94 && m.p95 <= 97, `p95 ${m.p95}`);
  assert.equal(m.max, 900);
  assert.equal(m.slow, 1);
  const st = diag.diagStatus({ dir: LOGS });
  assert.equal(st.ok, true);
  assert.equal(st.slow24h, 1);
  assert.equal(st.slowest[0].name, 'chatWait');
});

test('timed() measures async calls and logs a rejection', async () => {
  cleanLogs();
  diag.initDiag({ proc: 'test', home: HOME });
  assert.equal(await diag.timed('ipc', 'ok', async () => 7), 7);
  await assert.rejects(diag.timed('ipc', 'bad', async () => { throw new Error('nope'); }), /nope/);
  diag.flushDiag();
  const err = allEvents().find((e) => e.lvl === 'error');
  assert.equal(err.ctx.method, 'bad');
  assert.equal(diag.statsSnapshot()['ipc:bad'].err, 1);
});

test('rotation: size limit starts a new part; pruning keeps the folder under the total and drops old days', () => {
  cleanLogs();
  diag.initDiag({ proc: 'test', home: HOME, limits: { maxFile: 2000, maxTotal: 6000 } });
  for (let i = 0; i < 40; i++) {
    diag.logEvent('warn', 'rot', `message number ${i} ${'x'.repeat(150)}`);
    if (i % 5 === 4) diag.flushDiag();
  }
  diag.flushDiag();
  const files = fs.readdirSync(LOGS).filter((n) => n.endsWith('.jsonl'));
  assert.ok(files.length >= 2, files.join());
  assert.ok(files.some((n) => /\.test\.\d+\.jsonl$/.test(n)));
  const total = files.reduce((a, n) => a + fs.statSync(path.join(LOGS, n)).size, 0);
  assert.ok(total <= 6000 + 2500, `total ${total}`);
  // a file older than 14 days goes
  const old = path.join(LOGS, '2020-01-01.daemon.jsonl');
  fs.writeFileSync(old, '{}\n');
  const t = new Date('2020-01-02');
  fs.utimesSync(old, t, t);
  diag.pruneLogs(LOGS);
  assert.ok(!fs.existsSync(old));
});

test('reports from the page: capped, masked, longtasks into the aggregates', () => {
  cleanLogs();
  diag.initDiag({ proc: 'serve', home: HOME });
  const many = Array.from({ length: 80 }, (_, i) => ({ lvl: 'error', src: 'window', msg: `TypeError ${i} at ?token=abcdef0123`, stack: 'x' }));
  assert.equal(diag.reportFromPage(many, 'web').n, 50);
  diag.reportFromPage([{ src: 'longtask', ms: 450, ctx: { view: 'project' } }, { src: 'evil', lvl: 'info', msg: 'x', ctx: { prompt: 'P' } }], 'web');
  diag.flushDiag();
  const ev = allEvents();
  assert.ok(ev.every((e) => e.proc === 'web'));
  assert.ok(!JSON.stringify(ev).includes('abcdef0123'));
  assert.ok(ev.some((e) => e.lvl === 'slow' && e.src === 'render' && e.msg === 'longtask'));
  assert.ok(!JSON.stringify(ev).includes('"P"'));
  assert.equal(diag.statsSnapshot()['render:longtask'].n, 1);
});

test('a crash is logged and the process still exits with an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-diag-crash-'));
  const script = path.join(dir, 'crash.mjs');
  const mod = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server', 'diag.js');
  fs.writeFileSync(script, `import { initDiag } from ${JSON.stringify(mod)};\ninitDiag({ proc: 'crash' });\nsetTimeout(() => Promise.reject(new Error('async boom')), 5);\n`);
  const r = spawnSync(process.execPath, [script], { env: { ...process.env, CCS_HOME: dir }, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  const ev = diag.readEvents({ dir: path.join(dir, 'logs') });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].src, 'unhandledRejection');
  assert.equal(ev[0].msg, 'async boom');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('zenobot logs: errors, --slow, --json, --since, export', () => {
  cleanLogs();
  diag.initDiag({ proc: 'serve', home: HOME });
  diag.logError('api', new Error('cli visible error'), { method: 'project' });
  diag.timing('api', 'snapshot', 750);
  diag.flushDiag();
  diag.writeSummary();
  diag.stopDiag();
  const env = { ...process.env, CCS_HOME: HOME, CCS_NO_AUTO_DAEMON: '1', CCS_NO_DISCOVERY: '1' };
  const run = (...args) => spawnSync(process.execPath, [BIN, 'logs', ...args], { env, encoding: 'utf8', cwd: HOME });
  const plain = run();
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /cli visible error/);
  assert.doesNotMatch(plain.stdout, /slow/);
  const slow = run('--slow');
  assert.match(slow.stdout, /snapshot/);
  assert.match(slow.stdout, /750/);
  const json = run('--json', '--all');
  const lines = json.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((e) => e.msg === 'cli visible error'));
  const future = run('--since', '2999-01-01');
  assert.doesNotMatch(future.stdout, /cli visible error/);
  const ex = run('export', '--out', path.join(HOME, 'out.tar.gz'));
  assert.equal(ex.status, 0, ex.stderr);
  assert.ok(fs.statSync(path.join(HOME, 'out.tar.gz')).size > 0);
  const list = spawnSync('tar', ['-tzf', path.join(HOME, 'out.tar.gz')], { encoding: 'utf8' });
  assert.match(list.stdout, /logs\/.*\.serve\.jsonl/);
  const p = run('path');
  assert.equal(p.stdout.trim(), LOGS);
});
