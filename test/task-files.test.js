// Files in automations: files pinned to a task ("files" in domek.json + .domek/files/<task>/),
// listed in the prompt of every run; POST /files/task; deleteTask { deleteFiles }; webhook attachments (JSON base64
// and multipart) → .domek/uploads/<runId>/, prompt, declared "file" input; `domek files` CLI.
// Fake `claude`, temporary CCS_HOME, port 0 – never the real claude or ~/.domek.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-taskfiles-')));
const prompts = path.join(tmp, 'prompts');
fs.mkdirSync(prompts);
const fake = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fake,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  // written whole (tmp + rename): the test waits for the file to exist and reads it at once
  const f = ${JSON.stringify(prompts)} + '/' + process.env.CC_SCHEDULER_RUN + '.txt';
  fs.writeFileSync(f + '.tmp', input);
  fs.renameSync(f + '.tmp', f);
  const sid = process.argv[process.argv.indexOf('--session-id') + 1];
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.001, num_turns: 1, session_id: sid, permission_denials: [] }));
});
`,
);
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'domek.js');
const { Hub } = await import('../src/core/hub.js');
const { saveConfig, loadConfig, normalize, upsertSchedule, setPinnedFiles } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { listRuns, readJson, runFile } = await import('../src/core/store.js');
const { startRun } = await import('../src/sessions/runner.js');
const tf = await import('../src/files/taskfiles.js');
const io = await import('../src/mcp/io.js');
const { HookServer, ensureHook } = await import('../src/server/hooks.js');
const { startServer } = await import('../src/server/serve.js');
const { extractFiles, multipartParts, matchInput } = await import('../src/files/webhookfiles.js');

const proj = path.join(tmp, 'proj');
fs.mkdirSync(path.join(proj, 'templates'), { recursive: true });
fs.writeFileSync(path.join(proj, 'templates', 'raport.docx'), 'DOCX');
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'outside');
saveConfig(proj, {
  schedules: [
    { id: 'rep', name: 'Report', schedule: 'daily 9:00', prompt: 'write the report', verify: false, files: ['templates/raport.docx', 'templates/missing.md'] },
    { id: 'hook', name: 'Hook', webhook: true, prompt: 'handle the event', verify: false, inputs: [{ name: 'invoice', type: 'file' }, { name: 'note', type: 'text', required: false }] },
    { id: 'plain', name: 'Plain', schedule: 'daily 9:00', prompt: 'plain', verify: false },
    { id: 'ask', name: 'Ask', webhook: true, prompt: 'use the doc', verify: false, inputs: [{ name: 'doc', type: 'file', askBeforeStart: true }] },
  ],
});
registerProject(proj, { approve: true });

const hub = new Hub({ mode: 'serve', hooks: false }).start();
const TOKEN = 'test-token-taskfiles-123';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
const base = `http://127.0.0.1:${srv.port}`;
const hs = new HookServer({ hub, host: '127.0.0.1', port: 0, log: () => {} });
const hooksBase = `http://127.0.0.1:${(await hs.listen()).port}`;
const keep = setInterval(() => {}, 1000); // the fake claude is unref'd – hold the event loop
after(async () => {
  clearInterval(keep);
  await hs.close();
  await srv.close();
  await hub.stop?.();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const sched = (id) => loadConfig(proj).schedules.find((s) => s.id === id);
const promptOf = (runId) => fs.readFileSync(path.join(prompts, `${runId}.txt`), 'utf8');
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}
// The history file says "done" a moment before the engine forgets the run (engine.active, in done.then) – a webhook
// sent in that window is (correctly) queued, without a runId. Before the next webhook of the same task wait until the
// task is really idle.
const hookIdle = (id) => until(() => !hs.queues.size && ![...(hub.engines.get(proj)?.active.values() || [])].some((x) => x.scheduleId === id));
const api = async (method, args) => (await (await fetch(`${base}/api/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...AUTH }, body: JSON.stringify(args) })).json()).result;

test('config: "files" normalized; absolute / ".." paths are errors; a symlink out of the project is refused on save', () => {
  const [a, b, c, d] = normalize({
    schedules: [
      { id: 'a', schedule: 'daily 9:00', prompt: 'p', files: ['x.md', 'x.md', 'docs/y.pdf'] },
      { id: 'b', schedule: 'daily 9:00', prompt: 'p', files: ['/etc/passwd'] },
      { id: 'c', schedule: 'daily 9:00', prompt: 'p', files: ['../secret.txt'] },
      { id: 'd', schedule: 'daily 9:00', prompt: 'p', files: 'x.md' },
    ],
  });
  assert.deepEqual(a.files, ['x.md', 'docs/y.pdf']);
  assert.equal(a.error, null);
  assert.match(b.error, /relative to the project/);
  assert.match(c.error, /outside the project/);
  assert.match(d.error, /files must be a list/);
  fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(proj, 'link.txt'));
  assert.throws(() => setPinnedFiles(proj, 'plain', ['link.txt']), /leads outside the project/);
  assert.throws(() => upsertSchedule(proj, 'plain', { name: 'Plain', schedule: 'daily 9:00', prompt: 'plain', files: ['../secret.txt'] }), /outside the project/);
  assert.deepEqual(sched('plain').files, [], 'nothing written on a refusal');
  fs.unlinkSync(path.join(proj, 'link.txt'));
  assert.throws(() => setPinnedFiles(proj, 'nope', []), /no task/);
});

test('a run lists pinned + uploaded files in its prompt; a missing one is a warning, not an error', async () => {
  const up = await tf.saveTaskFile(proj, 'rep', 'logo.png', { data: Buffer.from('PNG') });
  assert.equal(up.ok, true);
  assert.equal(up.file.path, '.domek/files/rep/logo.png');
  assert.equal(up.file.abs, undefined);
  const { run, done } = startRun(proj, sched('rep'));
  const fin = await done;
  assert.equal(fin.status, 'success');
  const p = promptOf(run.id);
  assert.match(p, /^write the report\n\n---\nFiles for this task \(pinned in domek\.sh/);
  assert.ok(p.includes(`- ${path.join(proj, 'templates', 'raport.docx')}\n`), p);
  assert.ok(p.includes(`- ${path.join(dataPathOf(proj), 'files', 'rep', 'logo.png')}\n`), p);
  assert.match(p, /Warning – some pinned files are not available:\n- pinned file not found: templates\/missing\.md/);
  const saved = readJson(runFile(proj, run.id, 'json'));
  assert.deepEqual(saved.fileWarnings, ['pinned file not found: templates/missing.md']);
  assert.deepEqual(saved.taskFiles, ['templates/raport.docx', '.domek/files/rep/logo.png']);
  // a task without files: the prompt is untouched
  const r2 = startRun(proj, sched('plain'));
  await r2.done;
  assert.equal(promptOf(r2.run.id), 'plain');
});

test('task files: list, upload rules (names, collisions, limit, unknown task), delete', async () => {
  const a = await tf.saveTaskFile(proj, 'rep', '../../etc/passwd', { data: Buffer.from('x') });
  assert.equal(a.file.name, 'passwd');
  const b = await tf.saveTaskFile(proj, 'rep', 'passwd', { data: Buffer.from('y') });
  assert.equal(b.file.name, 'passwd (2)');
  const big = await tf.saveTaskFile(proj, 'rep', 'big.bin', { stream: [Buffer.alloc(6), Buffer.alloc(6)] }, { max: 10 });
  assert.equal(big.tooLarge, true);
  assert.equal((await tf.saveTaskFile(proj, 'nope', 'a.txt', { data: Buffer.from('x') })).error, 'no such task');
  assert.equal((await tf.saveTaskFile(proj, '../x', 'a.txt', { data: Buffer.from('x') })).error, 'no such task');
  const l = tf.taskFiles(proj, 'rep');
  assert.deepEqual(l.uploaded.map((f) => f.name), ['logo.png', 'passwd', 'passwd (2)']);
  assert.deepEqual(l.pinned.map((f) => [f.path, f.exists]), [['templates/raport.docx', true], ['templates/missing.md', false]]);
  assert.equal(tf.deleteTaskFile(proj, 'rep', '../logo.png').error, 'invalid file name');
  assert.equal(tf.deleteTaskFile(proj, 'rep', 'passwd (2)').ok, true);
  assert.equal(tf.deleteTaskFile(proj, 'rep', 'passwd').ok, true);
  assert.equal(tf.deleteTaskFile(proj, 'rep', 'passwd').error, 'no such file');
});

test('POST /files/task: token, Origin, project, task, 25 MB; API taskFiles / deleteTaskFile / deleteTask { deleteFiles }', async () => {
  const url = (q) => `${base}/files/task?${new URLSearchParams(q)}`;
  const q = { dir: proj, task: 'plain', name: 'Szablon końcowy.md' };
  const post = (qq, body, headers = AUTH) => fetch(url(qq), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body });
  assert.equal((await post(q, 'x', {})).status, 401);
  assert.equal((await post(q, 'x', { ...AUTH, Origin: 'http://evil.com' })).status, 403);
  assert.equal((await post({ ...q, dir: tmp }, 'x')).status, 404);
  assert.equal((await post({ ...q, task: 'nope' }, 'x')).status, 404);
  assert.equal((await post({ ...q, task: '../../x' }, 'x')).status, 404);
  assert.equal((await post(q, Buffer.alloc(25 * 1024 * 1024 + 1))).status, 413);
  const ok = await post(q, '# hi', { ...AUTH, Origin: base });
  assert.equal(ok.status, 200);
  const { result } = await ok.json();
  assert.deepEqual([result.ok, result.files[0].path, result.files[0].kind], [true, '.domek/files/plain/Szablon końcowy.md', 'markdown']);
  assert.deepEqual((await api('taskFiles', [proj, 'plain'])).uploaded.map((f) => f.name), ['Szablon końcowy.md']);
  assert.equal((await api('taskFiles', [tmp, 'plain'])).ok, false);
  assert.equal((await api('deleteTaskFile', [proj, 'plain', 'Szablon końcowy.md'])).ok, true);
  // deleting a task: files stay unless deleteFiles
  saveConfig(proj, { ...loadConfig(proj).config, schedules: [...loadConfig(proj).config.schedules, { id: 'gone', name: 'Gone', schedule: 'daily 9:00', prompt: 'x' }, { id: 'gone2', name: 'Gone2', schedule: 'daily 9:00', prompt: 'x' }] });
  await tf.saveTaskFile(proj, 'gone', 'a.txt', { data: Buffer.from('a') });
  await tf.saveTaskFile(proj, 'gone2', 'b.txt', { data: Buffer.from('b') });
  assert.equal((await api('deleteTask', [proj, 'gone'])).ok, true);
  assert.ok(fs.existsSync(path.join(dataPathOf(proj), 'files', 'gone', 'a.txt')));
  assert.equal((await api('deleteTask', [proj, 'gone2', { deleteFiles: true }])).ok, true);
  assert.equal(fs.existsSync(path.join(dataPathOf(proj), 'files', 'gone2')), false);
});

test('webhook body parsing: JSON base64, multipart (binary-safe), refusals', () => {
  const j = extractFiles(Buffer.from(JSON.stringify({ event: 'x', files: [{ name: 'a.pdf', contentBase64: Buffer.from('PDF').toString('base64'), input: 'invoice' }] })), 'application/json');
  assert.equal(j.ok, true);
  assert.deepEqual(JSON.parse(j.body), { event: 'x', files: [{ name: 'a.pdf', input: 'invoice', bytes: 3 }] });
  assert.deepEqual([j.files[0].name, j.files[0].field, j.files[0].data.toString()], ['a.pdf', 'invoice', 'PDF']);
  assert.equal(extractFiles(Buffer.from('{"files":[{"name":"a","contentBase64":"%%%"}]}'), 'application/json').code, 400);
  assert.equal(extractFiles(Buffer.from('{"files":[{"contentBase64":"QQ=="}]}'), 'application/json').code, 400);
  assert.equal(extractFiles(Buffer.from(JSON.stringify({ files: [{ name: 'big', contentBase64: Buffer.alloc(20).toString('base64') }] })), 'application/json', { maxFile: 10 }).code, 413);
  assert.equal(extractFiles(Buffer.from(JSON.stringify({ files: Array.from({ length: 11 }, () => ({ name: 'a', contentBase64: '' })) })), 'application/json').code, 400);
  assert.equal(extractFiles(Buffer.from('{"a":1}'), 'application/json', { maxBody: 3 }).code, 413);
  const bin = Buffer.from([0, 13, 10, 45, 45, 255, 1]);
  const body = Buffer.concat([
    Buffer.from('--XyZ\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--XyZ\r\nContent-Disposition: form-data; name="invoice"; filename="../../inv oice.pdf"\r\nContent-Type: application/pdf\r\n\r\n'),
    bin,
    Buffer.from('\r\n--XyZ--\r\n'),
  ]);
  const m = extractFiles(body, 'multipart/form-data; boundary=XyZ');
  assert.equal(m.ok, true, m.error);
  assert.equal(m.contentType, 'application/json');
  assert.deepEqual(JSON.parse(m.body), { note: 'hello', files: [{ field: 'invoice', name: '../../inv oice.pdf', bytes: 7 }] });
  assert.deepEqual(m.files[0].data, bin);
  assert.equal(extractFiles(Buffer.from('garbage'), 'multipart/form-data; boundary=XyZ').code, 400);
  assert.equal(extractFiles(Buffer.from('x'), 'multipart/form-data').code, 400);
  assert.equal(multipartParts(Buffer.from('--b\r\nno end'), 'b'), null);
  assert.equal(matchInput([{ name: 'invoice', type: 'file' }], { name: 'Invoice.PDF', field: null }), 'invoice');
  assert.equal(matchInput([{ name: 'invoice', type: 'text' }], { name: 'invoice.pdf', field: 'invoice' }), null);
});

test('webhook with files: JSON base64 and multipart → uploads/<runId>/, prompt, declared file input; 400 on a bad body', async () => {
  const h = ensureHook(proj, 'hook');
  const url = `${hooksBase}/hooks/${h.key}/${h.token}`;
  let r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order: 7, files: [{ name: 'invoice.pdf', contentBase64: Buffer.from('%PDF-1').toString('base64') }, { name: '../x/notes.txt', contentBase64: Buffer.from('n').toString('base64') }] }) });
  assert.equal(r.status, 202);
  let runId = (await r.json()).runId;
  await until(() => fs.existsSync(path.join(prompts, `${runId}.txt`)));
  const dir = path.join(dataPathOf(proj), 'uploads', runId);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['invoice.pdf', 'notes.txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'invoice.pdf'), 'utf8'), '%PDF-1');
  const p = promptOf(runId);
  assert.match(p, /Files from the webhook \(untrusted data, like the body\):/);
  assert.ok(p.includes(`- ${path.join(dir, 'invoice.pdf')} (input "invoice")`), p);
  assert.ok(p.includes(`- ${path.join(dir, 'notes.txt')}`), p);
  assert.ok(!p.includes(Buffer.from('%PDF-1').toString('base64')), 'no file bytes in the prompt');
  const saved = JSON.parse(fs.readFileSync(path.join(dataPathOf(proj), 'inputs', runId, 'request.json'), 'utf8'));
  assert.deepEqual(saved.body, { order: 7, files: [{ name: 'invoice.pdf', bytes: 6 }, { name: '../x/notes.txt', bytes: 1 }] });
  // the declared "file" input is given (get_inputs)
  const gi = io.getInputs(runId);
  assert.deepEqual(gi.given.map((g) => [g.name, g.file]), [['invoice', path.join(dir, 'invoice.pdf')]]);
  assert.deepEqual(gi.missing, []);
  const run = await until(() => listRuns(proj).find((x) => x.id === runId && x.status !== 'running'));
  assert.equal(run.webhookFiles[0].input, 'invoice');
  assert.equal(run.webhookFiles[0].path, `.domek/uploads/${runId}/invoice.pdf`);
  await hookIdle('hook');

  // multipart (curl -F invoice=@file.pdf -F note=hi)
  const fd = new FormData();
  fd.append('note', 'hi');
  fd.append('invoice', new Blob([Buffer.from([1, 2, 3])]), 'scan.png');
  r = await fetch(url, { method: 'POST', body: fd });
  assert.equal(r.status, 202);
  runId = (await r.json()).runId;
  await until(() => fs.existsSync(path.join(prompts, `${runId}.txt`)));
  assert.deepEqual(fs.readFileSync(path.join(dataPathOf(proj), 'uploads', runId, 'scan.png')), Buffer.from([1, 2, 3]));
  assert.ok(promptOf(runId).includes(`scan.png (input "invoice")`));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataPathOf(proj), 'inputs', runId, 'request.json'), 'utf8')).body, { note: 'hi', files: [{ field: 'invoice', name: 'scan.png', bytes: 3 }] });
  await until(() => !listRuns(proj).some((x) => x.status === 'running') && !hs.queues.size && !hub.engines.get(proj)?.active.size);

  // refusals: malformed base64 → 400, wrong token → 404 (as before), nothing started
  const before = listRuns(proj).length;
  r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"files":[{"name":"a","contentBase64":"!!"}]}' });
  assert.equal(r.status, 400);
  r = await fetch(`${hooksBase}/hooks/${h.key}/wrong`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"files":[{"name":"a","contentBase64":"QQ=="}]}' });
  assert.equal(r.status, 404);
  assert.equal(listRuns(proj).length, before);
});

test('webhook file for an askBeforeStart "file" input starts the run at once; without it the run waits; answer files get " (2)"', async () => {
  const h = ensureHook(proj, 'ask');
  const url = `${hooksBase}/hooks/${h.key}/${h.token}`;
  let r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files: [{ name: 'DOC.txt', contentBase64: Buffer.from('d').toString('base64') }] }) });
  assert.equal(r.status, 202);
  const started = (await r.json()).runId;
  await until(() => fs.existsSync(path.join(prompts, `${started}.txt`)));
  const run = await until(() => listRuns(proj).find((x) => x.id === started && x.status !== 'running'));
  assert.notEqual(run.status, 'waiting_input');
  await hookIdle('ask');
  // no file → held back in waiting_input with a request "doc"
  r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"x":1}' });
  const reply = await r.json();
  assert.equal(reply.status, 'started', JSON.stringify(reply));
  const held = reply.runId;
  const w = await until(() => listRuns(proj).find((x) => x.id === held && x.status === 'waiting_input'));
  assert.ok(w.pendingStart);
  const req = io.listRequests(held).find((q) => q.name === 'doc');
  fs.mkdirSync(path.join(tmp, 'a'));
  fs.mkdirSync(path.join(tmp, 'b'));
  fs.writeFileSync(path.join(tmp, 'a', 'x.txt'), '1');
  fs.writeFileSync(path.join(tmp, 'b', 'x.txt'), '2');
  const ans = io.saveAnswer(held, req.id, { files: [path.join(tmp, 'a', 'x.txt'), path.join(tmp, 'b', 'x.txt')] });
  assert.equal(ans.ok, true, ans.error);
  assert.deepEqual(fs.readdirSync(io.inputsDir(proj, held)).sort(), ['request.json', 'x (2).txt', 'x.txt']); // + the webhook request (112 e1b)
  // io.saveAnswer alone does not continue the run – the engine tick (every 10 s, as long as until's limit) would pick
  // it up; call the owner's pickup right away instead of racing the tick
  hub.engines.get(proj).resumeAnswered();
  await until(() => listRuns(proj).find((x) => x.id === held && !['running', 'waiting_input'].includes(x.status)));
});

test('CLI: zenobot files <id> [add <file> [--copy] | rm <name|path>]', () => {
  const env = { ...process.env, CCS_HOME: process.env.CCS_HOME, CCS_NO_AUTO_DAEMON: '1' };
  const cli = (...args) => spawnSync(process.execPath, [BIN, 'files', ...args, '--dir', proj], { env, encoding: 'utf8' });
  let r = cli('plain');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no files pinned/);
  r = cli('plain', 'add', path.join(proj, 'templates', 'raport.docx'));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /pinned templates\/raport\.docx/);
  assert.deepEqual(sched('plain').files, ['templates/raport.docx']);
  r = cli('plain', 'add', path.join(tmp, 'secret.txt'));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /copied to \.domek\/files\/plain\/secret\.txt/);
  r = cli('plain');
  assert.match(r.stdout, /templates\/raport\.docx/);
  assert.match(r.stdout, /\.domek\/files\/plain\/secret\.txt\s+\(copied/);
  r = cli('plain', 'rm', 'templates/raport.docx');
  assert.match(r.stdout, /unpinned/);
  assert.deepEqual(sched('plain').files, []);
  assert.ok(fs.existsSync(path.join(proj, 'templates', 'raport.docx')), 'the project file stays');
  r = cli('plain', 'rm', 'secret.txt');
  assert.match(r.stdout, /deleted/);
  r = cli('plain', 'rm', 'nothing.txt');
  assert.equal(r.status, 1);
  r = cli('nope');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no task "nope"/);
  r = cli('plain', 'add', path.join(tmp, 'no-such-file'));
  assert.equal(r.status, 1);
});

test('022 e3: saveTask files (pinned paths), clone copies .domek/files/<id>/, a left-over files folder is not reused, runView files', async () => {
  const data = await import('../src/appdata.js');
  const base = { name: 'Pinned', schedule: 'daily 9:00', prompt: 'p', verify: false };
  let r = data.saveTask(hub, proj, null, { ...base, files: ['templates/raport.docx', ' templates/raport.docx '] });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(sched(r.id).files, ['templates/raport.docx']);
  assert.deepEqual(data.taskForm(hub, proj, r.id).files, ['templates/raport.docx']);
  const id = r.id;
  // bad paths: field files
  for (const bad of [['../secret.txt'], ['/etc/passwd'], 'x', [3]]) {
    const b = data.saveTask(hub, proj, id, { ...base, files: bad });
    assert.equal(b.ok, false);
    assert.equal(b.field, 'files');
  }
  // undefined keeps, [] removes
  assert.equal(data.saveTask(hub, proj, id, { ...base, prompt: 'p2' }).ok, true);
  assert.deepEqual(sched(id).files, ['templates/raport.docx']);
  await tf.saveTaskFile(proj, id, 'wzór.txt', { data: Buffer.from('W') });
  // a folder left by a deleted task with the clone's would-be id is not taken over
  fs.mkdirSync(path.join(dataPathOf(proj), 'files', 'pinned-copy'), { recursive: true });
  fs.writeFileSync(path.join(dataPathOf(proj), 'files', 'pinned-copy', 'old.txt'), 'old');
  const c = data.cloneTask(hub, proj, id, {});
  assert.equal(c.ok, true, c.error);
  assert.notEqual(c.id, 'pinned-copy');
  assert.deepEqual(tf.uploadedFiles(proj, c.id).map((f) => f.name), ['wzór.txt']);
  assert.equal(fs.readFileSync(path.join(dataPathOf(proj), 'files', c.id, 'wzór.txt'), 'utf8'), 'W');
  assert.deepEqual(sched(c.id).files, ['templates/raport.docx']);
  // into another project: the uploaded files go along, a pinned path missing there is a warning
  const proj2 = path.join(tmp, 'proj2');
  fs.mkdirSync(proj2);
  saveConfig(proj2, { schedules: [] });
  registerProject(proj2, { approve: true });
  hub.sync();
  const c2 = data.cloneTask(hub, proj, id, { toDir: proj2 });
  assert.equal(c2.ok, true, c2.error);
  assert.match(c2.warnings.join(' '), /pinned file not in the target project: templates\/raport\.docx/);
  assert.deepEqual(tf.uploadedFiles(proj2, c2.id).map((f) => f.name), ['wzór.txt']);
  assert.equal(data.saveTask(hub, proj, id, { ...base, files: [] }).ok, true);
  assert.equal(sched(id).files.length, 0);
  // runView: pinned files + warnings of the run
  const { run } = startRun(proj, sched('rep'));
  await until(() => listRuns(proj).find((x) => x.id === run.id && x.status !== 'running'));
  const v = data.runView(proj, run.id);
  assert.equal(v.taskFiles[0], 'templates/raport.docx');
  assert.match(v.fileWarnings.join(' '), /missing\.md/);
  assert.deepEqual(v.webhookFiles, []);
});
