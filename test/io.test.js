// Declared outputs / inputs + human in the loop (028): config normalization, the run's MCP server "domek"
// (src/io-mcp.js: submit_output / request_input / get_inputs), waiting_input, missing outputs, askBeforeStart,
// continuation with --resume, inboxItems and the domek serve API – with a fake claude that starts the MCP server
// from --mcp-config itself. Fake `claude` only (CCS_CLAUDE_BIN), temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { projectDataPath as dataPathOf, projectOutboxPath } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-io-')));
const argvLog = path.join(tmp, 'argv.log');
const fake = path.join(tmp, 'fake-claude.mjs');
// The fake claude: the verifier answers "done"; a run executes the "CMD:" lines of its prompt – write <file> <text>,
// submit <name> <path>, value <name> <text>, ask <name> <question> – through the MCP server of --mcp-config.
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', async () => {
  const out = (o) => console.log(JSON.stringify(o));
  if (a.includes('--json-schema')) {
    out({ type: 'result', subtype: 'success', total_cost_usd: 0.001, structured_output: { status: 'done', summary: 'confirmed', steps: ['x'], suggestions: [] } });
    return;
  }
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv: a, input, cwd: process.cwd(), env: { outbox: process.env.ZENOBLUE_OUTBOX || null, runId: process.env.ZENOBLUE_RUN_ID || null, mcpTimeout: process.env.MCP_TOOL_TIMEOUT || null } }) + '\\n');
  const sid = at('--session-id') || at('--resume');
  out({ type: 'system', subtype: 'init', session_id: sid });
  const cmds = input.split('\\n').filter((l) => l.startsWith('CMD: ')).map((l) => l.slice(5).split(' '));
  let last = 'echo';
  if (cmds.length && at('--mcp-config') && !a.includes('--resume')) {
    const cfg = JSON.parse(fs.readFileSync(at('--mcp-config'), 'utf8'));
    const s = cfg.mcpServers.domek;
    const srv = spawn(s.command, s.args, { env: { ...process.env, ...s.env }, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    let nextId = 1;
    const waiting = new Map();
    srv.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); }
    });
    const rpc = (method, params) => new Promise((ok) => { const id = nextId++; waiting.set(id, ok); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n'); });
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
    const tool = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result.content[0].text;
    for (const [cmd, x, ...rest] of cmds) {
      if (cmd === 'write') { fs.writeFileSync(path.resolve(x), rest.join(' ')); continue; }
      if (cmd === 'submit') last = await tool('submit_output', { name: x, path: rest[0] });
      if (cmd === 'value') last = await tool('submit_output', { name: x, value: rest.join(' ') });
      if (cmd === 'ask') last = await tool('request_input', { name: x, question: rest.join(' ') });
      out({ type: 'assistant', message: { content: [{ type: 'text', text: last }] } });
    }
    srv.stdin.end();
  } else if (a.includes('--resume')) last = 'resumed: ' + input.split('\\n')[0];
  out({ type: 'result', subtype: 'success', is_error: false, result: last, total_cost_usd: 0.01, num_turns: 1, session_id: sid, permission_denials: [] });
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.ZENOBLUE_INPUT_WAIT_MS = '1500';

const { normalize, saveConfig, loadConfig } = await import('../src/core/config.js');
const io = await import('../src/mcp/io.js');
const { serveIO } = await import('../src/mcp/io-mcp.js');
const { Engine } = await import('../src/core/engine.js');
const { listRuns, readStream } = await import('../src/core/store.js');
const ioApi = await import('../src/mcp/io-api.js');

const keep = setInterval(() => {}, 1000); // fake claude is unref'd – hold the event loop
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
const argvLines = () => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const linesFor = (runId) => argvLines().filter((l) => l.env.runId === runId);
const task = (extra) => ({ id: 't', name: 'T', schedule: 'once 2099-01-01 09:00', prompt: 'do it', ...extra });
/** A fake hub for io-api (only what it uses). */
const hubOf = (...engines) => ({ dirs: () => engines.map((e) => e.projectDir), engines: new Map(engines.map((e) => [e.projectDir, e])), onChange() {} });

test('config: outputs / inputs / inputWaitMinutes are normalized and validated', () => {
  const [ok] = normalize({
    schedules: [task({ outputs: ['report', { name: 'summary', type: 'text', required: false, description: 'short' }], inputs: [{ name: 'go', type: 'choice', options: ['yes', 'no'], askBeforeStart: true }], inputWaitMinutes: 3 })],
  });
  assert.equal(ok.error, null);
  assert.deepEqual(ok.outputs, [
    { name: 'report', type: 'file', required: true, description: '' },
    { name: 'summary', type: 'text', required: false, description: 'short' },
  ]);
  assert.deepEqual(ok.inputs, [{ name: 'go', type: 'choice', required: true, description: '', options: ['yes', 'no'], askBeforeStart: true }]);
  assert.equal(ok.inputWaitMinutes, 3);
  const [d] = normalize({ defaults: { inputWaitMinutes: 7 }, schedules: [task()] });
  assert.deepEqual([d.outputs, d.inputs, d.inputWaitMinutes, d.error], [[], [], 7, null]);
  assert.equal(normalize({ schedules: [task()] })[0].inputWaitMinutes, 10);
  const bad = (x) => normalize({ schedules: [task(x)] })[0].error;
  assert.match(bad({ outputs: [{ name: 'Bad Name' }] }), /invalid name/);
  assert.match(bad({ outputs: ['a', 'a'] }), /duplicate name "a"/);
  assert.match(bad({ outputs: [{ name: 'a', type: 'pdf' }] }), /unknown type "pdf"/);
  assert.match(bad({ inputs: [{ name: 'c', type: 'choice' }] }), /needs "options"/);
  assert.match(bad({ inputs: 'x' }), /inputs must be a list/);
  assert.match(bad({ inputWaitMinutes: -1 }), /inputWaitMinutes/);
  assert.match(bad({ inputs: [{ name: 'c', askBeforeStart: 'yes' }] }), /askBeforeStart must be true or false/);
});

/** The MCP server of a run on in-memory streams. */
function mcp(runId) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = [];
  let buf = '';
  output.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      replies.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const done = serveIO({ runId, input, output, version: 't', pollMs: 30 });
  let n = 0;
  const rpc = async (method, params) => {
    const id = ++n;
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return until(() => replies.find((r) => r.id === id));
  };
  const tool = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  return { rpc, tool, close: () => input.end(), done };
}

/** A run's io state without starting an agent. */
function fakeRun(dir, schedule, id) {
  const [s] = normalize({ schedules: [schedule] });
  const run = { id, cwd: dir, agent: 'claude' };
  return io.prepareRunIO(dir, run, s);
}

test('MCP server: initialize, tools/list, submit_output path checks, get_inputs, request_input answered / timeout', async () => {
  const dir = project([]);
  const outside = fs.mkdtempSync(path.join(tmp, 'outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'notes.md'), 'given');
  const runId = '20261201-000000-t-aaaa';
  const prep = fakeRun(dir, task({ outputs: ['report', { name: 'data', type: 'json' }], inputs: [{ name: 'notes', type: 'file', path: 'notes.md' }, { name: 'who' }] }), runId);
  assert.equal(prep.env.ZENOBLUE_RUN_ID, runId);
  assert.equal(prep.outbox, path.join(projectOutboxPath(dir), runId)); // ~/.domek-outbox/<slug>-<hash>/<run>
  assert.ok(!prep.outbox.startsWith(process.env.CCS_HOME + path.sep), 'outside the zeno home (deny rule)');
  const m = mcp(runId);
  const init = await m.rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.result.serverInfo.name, 'domek');
  const list = await m.rpc('tools/list', {});
  assert.deepEqual(list.result.tools.map((t) => t.name), ['submit_output', 'request_input', 'get_inputs']);
  // a file in the project → ok; in the outbox → ok; outside / symlink to outside / .domek data → refused
  fs.writeFileSync(path.join(dir, 'report.md'), '# report');
  let r = await m.tool('submit_output', { name: 'report', path: 'report.md' });
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /Output "report" saved\.$/);
  fs.writeFileSync(path.join(prep.outbox, 'extra.csv'), 'a,b');
  r = await m.tool('submit_output', { name: 'extra', path: path.join(prep.outbox, 'extra.csv') });
  assert.match(r.content[0].text, /not a declared output/); // a warning, not an error
  assert.equal(r.isError, undefined);
  r = await m.tool('submit_output', { name: 'report', path: path.join(outside, 'secret.txt') });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not allowed/);
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'));
  r = await m.tool('submit_output', { name: 'report', path: 'link.txt' });
  assert.equal(r.isError, true);
  r = await m.tool('submit_output', { name: 'report', path: path.join(dataPathOf(dir), 'state.json') });
  assert.equal(r.isError, true);
  r = await m.tool('submit_output', { name: '../x', value: 'v' });
  assert.equal(r.isError, true);
  r = await m.tool('submit_output', { name: 'data', value: 'not json' });
  assert.match(r.content[0].text, /valid JSON/);
  r = await m.tool('submit_output', { name: 'data', value: '{"a":1}' });
  assert.equal(r.isError, undefined);
  assert.deepEqual(io.listOutputs(runId).map((o) => o.name).sort(), ['data', 'extra', 'report']);
  // get_inputs: the pinned file
  const gi = JSON.parse((await m.tool('get_inputs', {})).content[0].text);
  assert.deepEqual(gi.given.map((g) => [g.name, g.source]), [['notes', 'pinned']]);
  assert.deepEqual(gi.missing, ['who']);
  // request_input answered in time
  const p = m.tool('request_input', { name: 'who', question: 'Who reviews?' });
  const req = await until(() => io.listRequests(runId).find((q) => q.name === 'who'));
  assert.equal(req.question, 'Who reviews?');
  assert.equal(io.saveAnswer(runId, req.id, { text: 'Ala' }).ok, true);
  assert.equal(io.saveAnswer(runId, req.id, { text: 'again' }).ok, false); // the first answer wins
  r = await p;
  assert.equal(r.content[0].text, 'Input who: Ala');
  assert.equal(io.readRequest(runId, req.id).delivered, true);
  // no answer within the wait → "no answer yet", the request stays open (Inbox)
  r = await m.tool('request_input', { question: 'Budget?', type: 'choice', options: ['low', 'high'] });
  assert.match(r.content[0].text, /^No answer yet – end your turn/);
  const open = io.undelivered(runId);
  assert.equal(open.length, 1);
  assert.equal(open[0].type, 'choice');
  assert.equal(io.saveAnswer(runId, open[0].id, { choice: 'mid' }).ok, false); // not an option
  m.close();
  await m.done;
  // outputFile: only from the allowed folders (re-checked)
  assert.equal(io.outputFile(runId, 'report').ok, true);
  assert.equal(io.outputFile(runId, '../../x').ok, false);
  fs.rmSync(path.join(dir, 'report.md'));
  assert.equal(io.outputFile(runId, 'report').ok, false);
});

test('a run gets --mcp-config, the allowed tools and env; the prompt note only with declarations', async () => {
  const dir = project([task(), task({ id: 'd', name: 'D', outputs: ['report'], inputs: [{ name: 'tone', value: 'dry' }] })]);
  const e = new Engine(dir, { mode: 'cli' });
  const plain = await e.runNow('t').done;
  const decl = await e.runNow('d').done;
  const [lp] = linesFor(plain.id);
  const [ld] = linesFor(decl.id);
  const cfg = lp.argv[lp.argv.indexOf('--mcp-config') + 1];
  assert.ok(cfg.startsWith(path.join(process.env.CCS_HOME, 'io', plain.id)));
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).mcpServers.domek.args.at(-1), plain.id);
  assert.equal(lp.argv[lp.argv.indexOf('--allowedTools') + 1], 'mcp__domek__submit_output,mcp__domek__request_input,mcp__domek__get_inputs');
  assert.ok(lp.argv[lp.argv.indexOf('--allowedTools') + 2].startsWith('--'));
  assert.ok(!lp.argv.includes('--strict-mcp-config'));
  assert.equal(lp.env.outbox, path.join(projectOutboxPath(dir), plain.id));
  assert.equal(Number(lp.env.mcpTimeout), 1500 + 60000);
  assert.equal(lp.input, 'do it'); // no declarations – no note
  assert.match(ld.input, /^do it\n\n---\ndomek\.sh \(the scheduler running this task\) declared/);
  assert.match(ld.input, /- report \(file, required\)/);
  assert.match(ld.input, /- tone \(text, required\) \[given – see get_inputs\]/);
  assert.match(ld.input, /submit_output\(name, path \| value\)/);
  // the required output was not delivered and verification is on: verdict "done" from the verifier → warning
  assert.deepEqual(decl.missingOutputs, ['report']);
  const v = await until(() => listRuns(dir).find((r) => r.id === decl.id && r.verify?.state === 'done'));
  assert.equal(v.verify.status, 'warning');
  assert.match(v.verify.summary, /^missing output: report\. confirmed/);
});

test('missing / delivered outputs without a verifier; an outbox file counts as an output', async () => {
  const dir = project([
    task({ verify: false, outputs: ['report'], prompt: 'nothing' }),
    task({ id: 'ok', name: 'OK', verify: false, outputs: ['report', 'notes'], prompt: 'CMD: write report.md hello\nCMD: submit report report.md' }),
  ]);
  const e = new Engine(dir, { mode: 'cli' });
  const miss = await e.runNow('t').done;
  assert.equal(miss.status, 'success');
  assert.deepEqual(miss.missingOutputs, ['report']);
  assert.deepEqual([miss.verify.status, miss.verify.summary], ['warning', 'missing output: report']);
  // notes: written to the outbox by name (the convention without MCP)
  const { done, run } = e.runNow('ok');
  fs.writeFileSync(path.join(projectOutboxPath(dir), run.id, 'notes.txt'), 'n');
  const ok = await done;
  assert.equal(ok.missingOutputs, undefined);
  assert.equal(ok.verify, undefined);
  assert.deepEqual(ok.outputs.map((o) => o.name).sort(), ['notes', 'report']);
  assert.equal(ok.outputs.find((o) => o.name === 'report').path, fs.realpathSync(path.join(dir, 'report.md')));
});

test('request_input timeout → waiting_input → answer → --resume with the answer → success, one history entry', async () => {
  const dir = project([task({ verify: false, outputs: ['report'], prompt: 'CMD: ask who Who signs?\nCMD: write report.md r\nCMD: submit report report.md' })]);
  const e = new Engine(dir, { mode: 'cli' });
  const w = await e.runNow('t').done;
  assert.equal(w.status, 'waiting_input');
  assert.deepEqual(w.waitingFor, ['who']);
  assert.equal(w.verify, undefined); // not verified while it waits
  const items = io.inboxItems({ projects: [dir] }).filter((i) => i.runId === w.id);
  const ask = items.find((i) => i.type === 'input');
  assert.equal(ask.question, 'Who signs?');
  assert.equal(ask.automation, 'T');
  assert.equal(ask.runStatus, 'waiting_input');
  const hub = hubOf(e);
  assert.equal(ioApi.answerInput(hub, w.id, '../x', { text: 'a' }).ok, false);
  assert.equal(ioApi.answerInput(hub, '../etc', ask.id, { text: 'a' }).error, 'invalid run id');
  assert.equal(ioApi.answerInput(hubOf(), w.id, ask.id, { text: 'a' }).error, 'no such run'); // not a project of this hub
  const res = ioApi.answerInput(hub, w.id, ask.id, { text: 'Ola' });
  assert.deepEqual(res, { ok: true, continued: true });
  const fin = await until(() => listRuns(dir).find((r) => r.id === w.id && r.status !== 'running' && r.status !== 'waiting_input'));
  assert.equal(fin.status, 'success');
  assert.equal(fin.result, 'resumed: Input who: Ola');
  assert.equal(fin.resumes, 1);
  assert.ok(fin.firstStartedAt);
  assert.ok(Math.abs(fin.costUsd - 0.02) < 1e-9); // both legs
  assert.equal(listRuns(dir).length, 1);
  const legs = linesFor(w.id);
  assert.equal(legs.length, 2);
  assert.equal(legs[1].argv[legs[1].argv.indexOf('--resume') + 1], w.sessionId);
  assert.ok(legs[1].argv.includes('--mcp-config'));
  assert.ok(!legs[1].argv.includes('--session-id'));
  assert.match(legs[1].input, /^Input who: Ola\n\nContinue the task/);
  // the transcript shows the answer as a prompt; the earlier result is not this leg's
  const { events } = readStream(dir, w.id);
  assert.ok(events.some((x) => x.zenobotContinue));
  assert.equal(io.inboxItems({ projects: [dir] }).filter((i) => i.type === 'input').length, 0);
  // a second answer / continuation is refused
  assert.equal(ioApi.answerInput(hub, w.id, ask.id, { text: 'x' }).ok, false);
});

test('askBeforeStart: no agent until the required input is answered; then it starts with the answer', async () => {
  const dir = project([task({ verify: false, inputs: [{ name: 'go', type: 'choice', options: ['yes', 'no'], askBeforeStart: true, description: 'Publish today?' }, { name: 'pinned', askBeforeStart: true, value: 'v' }] })]);
  const e = new Engine(dir, { mode: 'cli' });
  const w = await e.runNow('t').done;
  assert.equal(w.status, 'waiting_input');
  assert.equal(w.pendingStart, true);
  assert.deepEqual(w.waitingFor, ['go']); // the pinned one is given
  assert.equal(linesFor(w.id).length, 0);
  // the next scheduled run is skipped while this one is held
  e.isOwner = true;
  const [item] = io.inboxItems({ projects: [dir] }).filter((i) => i.runId === w.id);
  assert.deepEqual([item.type, item.question, item.inputType, item.options], ['input', 'Publish today?', 'choice', ['yes', 'no']]);
  assert.equal(ioApi.answerInput(hubOf(e), w.id, item.id, { choice: 'maybe' }).ok, false);
  assert.equal(ioApi.answerInput(hubOf(e), w.id, item.id, { choice: 'yes' }).continued, true);
  const fin = await until(() => listRuns(dir).find((r) => r.id === w.id && r.status === 'success'));
  assert.equal(fin.pendingStart, undefined);
  const [l] = linesFor(w.id);
  assert.ok(l.argv.includes('--session-id'));
  assert.match(l.input, /Inputs from the user \(domek\.sh Inbox\):\nInput go: yes$/);
});

test('askBeforeStart, then request_input inside the started run: two rounds; the owner picks up an answer written elsewhere', async () => {
  const dir = project([task({ verify: false, prompt: 'CMD: ask who Who?', inputs: [{ name: 'go', askBeforeStart: true }] })]);
  const e = new Engine(dir, { mode: 'cli' });
  const w = await e.runNow('t').done;
  assert.equal(w.status, 'waiting_input');
  const [first] = io.undelivered(w.id);
  assert.equal(ioApi.answerInput(hubOf(e), w.id, first.id, { text: 'go on' }).continued, true);
  // the started agent asks again and gets no answer in time → waiting again
  const w2 = await until(() => listRuns(dir).find((r) => r.id === w.id && r.status === 'waiting_input' && !r.pendingStart));
  assert.deepEqual(w2.waitingFor, ['who']);
  const [second] = io.undelivered(w.id);
  assert.equal(io.saveAnswer(w.id, second.id, { text: 'Ela' }).ok, true); // e.g. written by another process
  e.resumeAnswered();
  const fin = await until(() => listRuns(dir).find((r) => r.id === w.id && r.status === 'success'));
  assert.equal(fin.result, 'resumed: Input who: Ela');
  assert.equal(fin.ioRounds, 2);
  assert.equal(linesFor(w.id).length, 2);
});

test('a scheduled run is skipped while an earlier one waits for askBeforeStart', async () => {
  const dir = project([{ id: 'a', name: 'A', schedule: 'daily 9:00', prompt: 'p', verify: false, inputs: [{ name: 'x', askBeforeStart: true }] }]);
  const e = new Engine(dir, { mode: 'test' });
  e.tick(new Date('2026-11-28T08:59:00'));
  e.tick(new Date('2026-11-28T09:00:20'));
  await until(() => listRuns(dir).find((r) => r.status === 'waiting_input'));
  e.tick(new Date('2026-11-29T09:00:20'));
  const runs = listRuns(dir);
  assert.ok(runs.some((r) => r.status === 'skipped' && /waiting for input/.test(r.error)));
  assert.equal(runs.filter((r) => r.status === 'waiting_input').length, 1);
  e.stop();
});

test('inboxItems: outputs until seen, missing outputs; markOutputSeen validation', async () => {
  const dir = project([task({ verify: false, outputs: ['report', 'sum'], prompt: 'CMD: value sum all good' })]);
  const e = new Engine(dir, { mode: 'cli' });
  const r = await e.runNow('t').done;
  const mine = () => io.inboxItems({ projects: [dir] }).filter((i) => i.runId === r.id);
  assert.deepEqual(mine().map((i) => [i.type, i.name]).sort(), [['missing_output', 'report'], ['output', 'sum']]);
  assert.equal(mine().find((i) => i.type === 'output').value, 'all good');
  const hub = hubOf(e);
  assert.equal(ioApi.markOutputSeen(hub, r.id, '../x').ok, false);
  assert.equal(ioApi.markOutputSeen(hub, r.id, 'nope').ok, false);
  assert.equal(ioApi.markOutputSeen(hubOf(), r.id, 'sum').ok, false);
  assert.deepEqual(ioApi.markOutputSeen(hub, r.id, 'sum'), { ok: true });
  assert.deepEqual(mine().map((i) => i.type), ['missing_output']);
  assert.equal(io.inboxItems({ projects: [] }).filter((i) => i.runId === r.id).length, 0); // unregistered project
});

test('full cycle through the domek serve API: request_input waits → answer → the same process goes on; 401/403/bad id', async () => {
  process.env.ZENOBLUE_INPUT_WAIT_MS = '20000';
  const { Hub } = await import('../src/core/hub.js');
  const { registerProject } = await import('../src/core/registry.js');
  const { startServer } = await import('../src/server/serve.js');
  const dir = project([task({ verify: false, outputs: ['report'], prompt: 'CMD: ask topic Topic?\nCMD: write out.md done\nCMD: submit report out.md' })]);
  registerProject(dir, { approve: true });
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'io-test-token-1234567890abcdef';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const raw = (name, args, headers = { Authorization: `Bearer ${TOKEN}` }) =>
      fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
    const call = async (name, args) => (await (await raw(name, args)).json()).result;
    const engine = hub.engines.get(dir) || [...hub.engines.values()][0];
    const { run, done } = engine.runNow('t');
    const item = await until(async () => (await call('inboxIO', [])).items.find((i) => i.runId === run.id && i.type === 'input'));
    assert.equal(item.question, 'Topic?');
    assert.equal(item.runStatus, 'running');
    assert.equal((await raw('answerInput', [run.id, item.id, { text: 'x' }], {})).status, 401);
    assert.equal((await raw('answerInput', [run.id, item.id, { text: 'x' }], { Authorization: `Bearer ${TOKEN}`, Origin: 'https://evil.example' })).status, 403);
    assert.equal((await call('answerInput', [run.id, 'nope', { text: 'x' }])).error, 'invalid request id');
    assert.equal((await call('answerInput', ['../../etc', item.id, { text: 'x' }])).error, 'invalid run id');
    assert.equal((await call('answerInput', [run.id, item.id, { filePath: '/etc/hosts' }])).error, 'the file must be inside the project folder');
    assert.deepEqual(await call('answerInput', [run.id, item.id, { text: 'cats' }]), { ok: true, continued: false, live: true });
    const fin = await done;
    assert.equal(fin.status, 'success');
    assert.equal(fin.result, 'Output "report" saved.');
    assert.equal(fin.missingOutputs, undefined);
    const ev = readStream(dir, run.id).events.filter((x) => x.type === 'assistant').map((x) => x.message.content[0].text);
    assert.equal(ev[0], 'Input topic: cats');
    const items = (await call('inboxIO', [])).items.filter((i) => i.runId === run.id);
    assert.deepEqual(items.map((i) => [i.type, i.name, i.file]), [['output', 'report', 'out.md']]);
    assert.deepEqual(await call('markOutputSeen', [run.id, 'report']), { ok: true });
    assert.equal((await call('inboxIO', [])).items.filter((i) => i.runId === run.id).length, 0);
  } finally {
    process.env.ZENOBLUE_INPUT_WAIT_MS = '1500';
    await srv.close();
    hub.stop?.();
  }
});

test('deleting a run removes its io state, outbox and answer files; Hermes needs-input.json becomes a request', async () => {
  const { deleteRun, saveRun } = await import('../src/core/store.js');
  const dir = project([]);
  const runId = '20261201-000001-t-bbbb';
  const prep = fakeRun(dir, task({ agent: 'hermes', inputs: [{ name: 'q' }] }), runId);
  const note = io.ioInstructions(dir, normalize({ schedules: [task({ inputs: [{ name: 'q' }] })] })[0], prep.outbox, { mcp: false });
  assert.match(note, /needs-input\.json/);
  fs.writeFileSync(path.join(prep.outbox, 'needs-input.json'), JSON.stringify([{ name: 'q', question: 'Which city?' }]));
  const run = { id: runId, status: 'success', cwd: dir, agent: 'hermes', startedAt: new Date().toISOString() };
  io.settleIO(dir, run);
  assert.equal(run.status, 'waiting_input');
  assert.equal(io.undelivered(runId)[0].question, 'Which city?');
  saveRun(dir, run);
  deleteRun(dir, runId);
  assert.equal(fs.existsSync(io.ioDir(runId)), false);
  assert.equal(fs.existsSync(prep.outbox), false);
  assert.equal(loadConfig(dir).error, null);
});
