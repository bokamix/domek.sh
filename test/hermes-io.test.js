// Declared outputs / inputs for Hermes Agent (028 e3): no per-run MCP – the outbox convention ($DOMEK_OUTBOX/<name>.*
// and needs-input.json), waiting_input, continuation with `hermes … --resume <latest id>` (Hermes names a NEW session
// on every resume), missing outputs. Fake `hermes` with the real stream format (018), fake `claude` verifier only,
// temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDataPath as dataPathOf, projectOutboxPath } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-hio-')));
const argvLog = path.join(tmp, 'argv.log');
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
// The fake hermes runs the "S<leg>: " lines of the start prompt (leg 0 = the start, 1 = first --resume, …):
//   out <file> <text>   writes $DOMEK_OUTBOX/<file>
//   ask <name> <question…>   writes $DOMEK_OUTBOX/needs-input.json ({ requests: [...] })
//   nosid               the result carries no session_id (the id is only on stderr)
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
let a = process.argv.slice(2);
const all = [...a];
let usage = null;
if (a[0] === '--usage-file') { usage = a[1]; a = a.slice(2); }
const ok = a[0] === 'chat' && a[a.indexOf('--query-file') + 1] === '-' && a.includes('--oneshot') && a[a.indexOf('--format') + 1] === 'stream-json';
if (!ok) { console.error('usage error'); process.exit(2); }
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const runId = process.env.ZENOBLUE_RUN_ID;
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv: all, input, runId, outbox: process.env.ZENOBLUE_OUTBOX || null }) + '\\n');
  const resume = a.includes('--resume') ? a[a.indexOf('--resume') + 1] : null;
  // like the real one: every --resume continues the talk under a NEW id
  const sid = resume ? resume + 'r' : 'local-h1';
  const planFile = path.join(${JSON.stringify(tmp)}, 'plan-' + runId + '.txt');
  if (!resume) fs.writeFileSync(planFile, input);
  const plan = fs.readFileSync(planFile, 'utf8');
  const leg = (fs.readFileSync(${JSON.stringify(argvLog)}, 'utf8').split('\\n').filter((l) => l && JSON.parse(l).runId === runId).length) - 1;
  const cmds = plan.split('\\n').filter((l) => l.startsWith('S' + leg + ': ')).map((l) => l.slice(String(leg).length + 3).split(' '));
  console.error('Session: ' + sid + '\\n');
  const out = (o) => console.log(JSON.stringify({ ...o, timestamp: Date.now() }).replace(/("(?:[^"\\\\]|\\\\.)*")|([,:])/g, (m, s, p) => s || p + ' '));
  out({ type: 'system', subtype: 'init', model: '', session_id: '' });
  let resultSid = sid;
  for (const [cmd, x, ...rest] of cmds) {
    if (cmd === 'out') fs.writeFileSync(path.join(process.env.ZENOBLUE_OUTBOX, x), rest.join(' '));
    if (cmd === 'ask') fs.writeFileSync(path.join(process.env.ZENOBLUE_OUTBOX, 'needs-input.json'), JSON.stringify({ requests: [{ name: x, question: rest.join(' '), type: 'text' }] }));
    if (cmd === 'nosid') resultSid = '';
    out({ type: 'tool_use', name: 'terminal', tool_call_id: 'c' + leg, input: { command: cmd } });
    out({ type: 'tool_result', name: 'terminal', tool_call_id: 'c' + leg, output: JSON.stringify({ output: 'ok', exit_code: 0, error: null }), duration_ms: 1, is_error: false });
  }
  const text = 'leg ' + leg + ': ' + input.split('\\n')[0];
  out({ type: 'text', text });
  if (usage) fs.writeFileSync(usage, JSON.stringify({ estimated_cost_usd: 0.005 }));
  out({ type: 'result', session_id: resultSid, exit_code: 0, text, tokens: { input: 3, output: 2, total: 5 }, duration_ms: 40 });
  console.error('\\nsession_id: ' + sid);
});
`,
);
fs.chmodSync(fakeHermes, 0o755);
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: 'done', summary: 'confirmed', steps: ['x'], suggestions: [] } }));
});
`,
);
fs.chmodSync(fakeClaude, 0o755);
process.env.CCS_CLAUDE_BIN = fakeClaude;
process.env.CCS_HERMES_BIN = fakeHermes;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const { saveConfig } = await import('../src/core/config.js');
const io = await import('../src/mcp/io.js');
const { Engine } = await import('../src/core/engine.js');
const { listRuns, readStream } = await import('../src/core/store.js');
const ioApi = await import('../src/mcp/io-api.js');

const keep = setInterval(() => {}, 1000); // the agent process is unref'd – hold the event loop
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project(schedules) {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules });
  return dir;
}
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}
const legsOf = (runId) =>
  (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((l) => l.runId === runId);
const resumeOf = (l) => (l.argv.includes('--resume') ? l.argv[l.argv.indexOf('--resume') + 1] : null);
const task = (extra) => ({ id: 't', name: 'T', agent: 'hermes', schedule: 'once 2099-01-01 09:00', prompt: 'do it', ...extra });
const hubOf = (...engines) => ({ dirs: () => engines.map((e) => e.projectDir), engines: new Map(engines.map((e) => [e.projectDir, e])), onChange() {} });

test('Hermes: the prompt note describes the outbox convention; an outbox file becomes the output; no MCP flags', async () => {
  const dir = project([task({ verify: false, outputs: ['report', { name: 'summary', type: 'text', required: false }], prompt: 'do it\nS0: out report.md hello' })]);
  const e = new Engine(dir, { mode: 'cli' });
  const fin = await e.runNow('t').done;
  assert.equal(fin.status, 'success');
  assert.equal(fin.sessionId, 'local-h1');
  const [l] = legsOf(fin.id);
  assert.ok(!l.argv.includes('--mcp-config'));
  assert.ok(!l.argv.includes('--allowedTools'));
  const outbox = path.join(projectOutboxPath(dir), fin.id); // ~/.domek-outbox/… for data outside the project
  assert.equal(l.outbox, outbox);
  assert.ok(l.input.includes(`Save each file output as ${outbox}/<name>.<ext>`));
  assert.ok(l.input.includes(`write ${path.join(outbox, 'needs-input.json')} as {"requests": [{"name"`));
  assert.ok(!/submit_output/.test(l.input));
  assert.deepEqual(fin.outputs.map((o) => [o.name, o.type, o.path]), [['report', 'file', path.join(outbox, 'report.md')]]);
  assert.equal(fin.missingOutputs, undefined);
  assert.equal(fin.verify, undefined);
  const items = io.inboxItems({ projects: [dir] }).filter((i) => i.runId === fin.id);
  assert.deepEqual(items.map((i) => [i.type, i.name]), [['output', 'report']]);
});

test('Hermes: a required output that is missing → warning, with and without the verifier', async () => {
  const dir = project([task({ verify: false, outputs: ['report'] }), task({ id: 'v', name: 'V', outputs: ['report'], prompt: 'do it\nS0: out other.txt x' })]);
  const e = new Engine(dir, { mode: 'cli' });
  const miss = await e.runNow('t').done;
  assert.equal(miss.status, 'success');
  assert.deepEqual(miss.missingOutputs, ['report']);
  assert.deepEqual([miss.verify.status, miss.verify.summary], ['warning', 'missing output: report']);
  const v = await e.runNow('v').done;
  assert.deepEqual(v.missingOutputs, ['report']);
  assert.match(v.outputs.find((o) => o.name === 'other').warning, /not a declared output/);
  const checked = await until(() => listRuns(dir).find((r) => r.id === v.id && r.verify?.state === 'done'));
  assert.equal(checked.verify.status, 'warning');
  assert.match(checked.verify.summary, /^missing output: report\. confirmed/);
  const types = io.inboxItems({ projects: [dir] }).filter((i) => i.runId === miss.id).map((i) => i.type);
  assert.ok(types.includes('missing_output'));
});

test('Hermes: needs-input.json → waiting_input → answer → --resume <latest id> with the answer; two rounds, then success', async () => {
  const dir = project([
    task({
      verify: false,
      outputs: ['report'],
      inputs: [{ name: 'city' }, { name: 'data', type: 'file', required: false }],
      prompt: 'do it\nS0: ask city Which city?\nS1: ask data Send the data file\nS2: out report.txt done',
    }),
  ]);
  fs.writeFileSync(path.join(dir, 'data.csv'), 'a,b\n1,2\n');
  const e = new Engine(dir, { mode: 'cli' });
  const hub = hubOf(e);
  const w = await e.runNow('t').done;
  assert.equal(w.status, 'waiting_input');
  assert.deepEqual(w.waitingFor, ['city']);
  assert.equal(w.sessionId, 'local-h1');
  assert.equal(w.verify, undefined);
  const outbox = path.join(projectOutboxPath(dir), w.id);
  assert.equal(fs.existsSync(path.join(outbox, 'needs-input.json')), false); // archived – never read twice
  assert.ok(fs.readdirSync(outbox).some((f) => /^needs-input\.\d+\.done\.json$/.test(f)));
  const [ask1] = io.inboxItems({ projects: [dir] }).filter((i) => i.runId === w.id && i.type === 'input');
  assert.deepEqual([ask1.name, ask1.question, ask1.runStatus], ['city', 'Which city?', 'waiting_input']);
  // the answer starts the continuation right away (the Hermes process has long exited)
  assert.deepEqual(ioApi.answerInput(hub, w.id, ask1.id, { text: 'Kraków' }), { ok: true, continued: true });
  const w2 = await until(() => listRuns(dir).find((r) => r.id === w.id && r.status === 'waiting_input' && r.resumes === 1));
  assert.deepEqual(w2.waitingFor, ['data']);
  assert.equal(w2.sessionId, 'local-h1r'); // the id Hermes gave on the first resume
  let legs = legsOf(w.id);
  assert.equal(legs.length, 2);
  assert.equal(resumeOf(legs[1]), 'local-h1');
  assert.match(legs[1].input, /^Input city: Kraków\n\nContinue the task with this input\.$/);
  // round 2: a file answer – the copy in .domek/inputs/<runId>/ is named in the message
  const [ask2] = io.inboxItems({ projects: [dir] }).filter((i) => i.runId === w.id && i.type === 'input');
  assert.equal(ask2.name, 'data');
  assert.equal(ioApi.answerInput(hub, w.id, ask2.id, { filePath: 'data.csv' }).continued, true);
  const fin = await until(() => listRuns(dir).find((r) => r.id === w.id && r.resumes === 2 && r.status !== 'running'));
  assert.equal(fin.status, 'success');
  legs = legsOf(w.id);
  assert.equal(legs.length, 3);
  assert.equal(resumeOf(legs[2]), 'local-h1r'); // the second continuation resumes the id of the first one
  const copy = path.join(dataPathOf(dir), 'inputs', w.id, 'data.csv');
  assert.ok(legs[2].input.startsWith(`Input data: file ${copy}`));
  assert.equal(fs.readFileSync(copy, 'utf8'), 'a,b\n1,2\n');
  assert.equal(fin.sessionId, 'local-h1rr');
  assert.deepEqual(fin.outputs.map((o) => o.name), ['report']);
  assert.equal(fin.missingOutputs, undefined);
  assert.equal(fin.waitingFor, undefined);
  assert.ok(Math.abs(fin.costUsd - 0.015) < 1e-9); // three legs
  assert.equal(fin.result, `leg 2: Input data: file ${copy}`);
  assert.equal(io.inboxItems({ projects: [dir] }).filter((i) => i.runId === w.id && i.type === 'input').length, 0);
  // one history entry, the transcript has both continuations
  assert.equal(listRuns(dir).length, 1);
  assert.equal(readStream(dir, w.id).events.filter((x) => x.zenobotContinue).length, 2);
});

test('Hermes: the session id of a continuation comes from stderr when the result carries none', async () => {
  const dir = project([task({ verify: false, prompt: 'do it\nS0: ask q Go?\nS1: nosid' })]);
  const e = new Engine(dir, { mode: 'cli' });
  const w = await e.runNow('t').done;
  assert.equal(w.status, 'waiting_input');
  const [ask] = io.undelivered(w.id);
  assert.equal(ioApi.answerInput(hubOf(e), w.id, ask.id, { text: 'yes' }).continued, true);
  const fin = await until(() => listRuns(dir).find((r) => r.id === w.id && r.resumes === 1 && r.status !== 'running'));
  assert.equal(fin.status, 'success');
  assert.equal(fin.sessionId, 'local-h1r'); // "session_id: local-h1r" of this leg, not the first leg's "local-h1"
  assert.ok(fin.errAt > 0);
});

test('Hermes needs-input.json: a bare list and a single request are read too; junk is ignored', async () => {
  const dir = project([]);
  const mk = (id, body) => {
    const run = { id, cwd: dir, agent: 'hermes' };
    const prep = io.prepareRunIO(dir, run, { id: 't', name: 'T', outputs: [], inputs: [] });
    fs.writeFileSync(path.join(prep.outbox, 'needs-input.json'), typeof body === 'string' ? body : JSON.stringify(body));
    const r = { ...run, status: 'success', startedAt: new Date().toISOString() };
    io.settleIO(dir, r);
    return [r.status, io.undelivered(id).map((q) => q.question).sort()];
  };
  assert.deepEqual(mk('20261201-000001-t-c001', [{ question: 'A?' }, 7, { name: 'b' }]), ['waiting_input', ['A?', 'Provide input "b"']]);
  assert.deepEqual(mk('20261201-000001-t-c002', { question: 'One?' }), ['waiting_input', ['One?']]);
  assert.deepEqual(mk('20261201-000001-t-c003', 'not json'), ['success', []]);
  assert.deepEqual(mk('20261201-000001-t-c004', { requests: [] }), ['success', []]);
});
