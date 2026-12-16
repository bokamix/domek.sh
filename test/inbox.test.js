// Inbox in the app (028 e2): one merged list (approval · input · missing_output · output) with the counter of
// activeView, uploads of answer files, downloads of outputs (headers, refusals), the editor's outputs / inputs and the
// CLI (zenobot inbox / answer). Fake `claude` only (test/fixtures/fake-claude-io.mjs), temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-inbox-')));
const fake = path.join(here, 'fixtures', 'fake-claude-io.mjs');
fs.chmodSync(fake, 0o755);
process.env.CCS_CLAUDE_BIN = fake;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
delete process.env.ZENOBLUE_INPUT_WAIT_MS;

const { saveConfig, loadConfig } = await import('../src/core/config.js');
const io = await import('../src/mcp/io.js');
const { saveRun, listRuns } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer } = await import('../src/server/serve.js');
const data = await import('../src/appdata.js');
const approve = await import('../src/guards/approve.js');

const keep = setInterval(() => {}, 1000); // fake claude is unref'd – hold the event loop
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project(schedules) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'p-')));
  saveConfig(dir, { schedules });
  registerProject(dir, { approve: true });
  return dir;
}
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((ok) => setTimeout(ok, 50));
  }
}
const task = (extra) => ({ id: 't', name: 'T', schedule: 'once 2099-01-01 09:00', verify: false, prompt: 'do it', ...extra });
const TOKEN = 'inbox-test-token-1234567890abcdef';

test('merged Inbox: approval + input (text/choice/file) + missing output + output, one counter; uploads; downloads; CLI', async () => {
  // a: waits for a text answer in its process (long wait), then delivers a markdown + an svg output
  const a = project([task({ outputs: ['report', { name: 'pic', required: false }], prompt: 'CMD: ask topic text - Topic?\nCMD: write out.md # hello\nCMD: submit report out.md\nCMD: write x.svg <svg/>\nCMD: submit pic x.svg', inputWaitMinutes: 5 })]);
  // b: a choice and a file, short wait → waiting_input, continued after both answers (rest of the commands on resume)
  const b = project([task({ id: 'b', name: 'B', outputs: ['summary'], inputs: [{ name: 'size', type: 'choice', options: ['small', 'big'] }], prompt: 'CMD: ask size choice small|big Which size?\nCMD: value summary all good', inputWaitMinutes: 0.03 })]);
  // d: a file, short wait → waiting_input, continued after the upload
  const d = project([task({ id: 'd', name: 'D', outputs: ['table'], prompt: 'CMD: ask data file - Upload the data\nCMD: write t.csv x,y\nCMD: submit table t.csv', inputWaitMinutes: 0.03 })]);
  // c: a required output never delivered → missing_output
  const c = project([task({ id: 'c', name: 'C', outputs: ['report'], prompt: 'nothing to do' })]);
  const hub = new Hub({ mode: 'serve' }).start();
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${srv.port}`;
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const call = async (name, args = []) => {
    const r = await fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(args) });
    return (await r.json()).result;
  };
  const eng = (dir) => hub.engines.get(dir);
  try {
    // an approval of a chat (mode ask) – a chat run record with a pending request
    const chatId = '20261201-090000-chat-aaaa';
    saveRun(a, { id: chatId, kind: 'session', mode: 'chat', agent: 'claude', status: 'running', prompt: 'hi', turn: { pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() }, chat: { open: true }, startedAt: new Date().toISOString(), name: 'Custom session: hi' });
    approve.createRequest(chatId, { tool: 'Bash', input: { command: 'ls' } });

    const ra = eng(a).runNow('t');
    const rb = eng(b).runNow('b');
    const rd = eng(d).runNow('d');
    const rc = eng(c).runNow('c');
    await rc.done;
    await until(async () => (await call('inbox')).items.filter((i) => i.type === 'input').length === 3);
    await until(() => listRuns(b).find((r) => r.id === rb.run.id)?.status === 'waiting_input');
    await until(() => listRuns(d).find((r) => r.id === rd.run.id)?.status === 'waiting_input');
    let box = await call('inbox');
    const types = box.items.map((i) => i.type).sort();
    assert.deepEqual(types, ['approval', 'input', 'input', 'input', 'missing_output']);
    assert.equal(box.count, 5);
    assert.equal(box.newOutputs, 0);
    const byName = (n) => box.items.find((i) => i.name === n);
    assert.deepEqual([byName('size').inputType, byName('size').options], ['choice', ['small', 'big']]);
    assert.equal(byName('data').inputType, 'file');
    assert.equal(byName('topic').dir, a);
    assert.equal(byName('report').type, 'missing_output');
    // the counter of the left column and Active ("waiting for you" for both runs) come from the same list
    const act = await call('active');
    assert.equal(act.inbox, 5);
    assert.equal(act.active.find((x) => x.runId === ra.run.id).state, 'waiting');
    assert.equal(act.active.find((x) => x.runId === rb.run.id).state, 'waiting');

    // a: text answer → the same process goes on → outputs
    assert.equal((await call('answerInput', [ra.run.id, byName('topic').requestId, { text: 'cats' }])).ok, true);
    const fa = await ra.done;
    assert.equal(fa.status, 'success');

    // b: choice (wrong, then right), then a file upload: limits, refusals, then success → continued
    assert.match((await call('answerInput', [rb.run.id, byName('size').requestId, { choice: 'huge' }])).error, /choose one of/);
    assert.deepEqual(await call('answerInput', [rb.run.id, byName('size').requestId, { choice: 'big' }]), { ok: true, continued: true });
    const up = (q, body, headers = auth) => fetch(`${base}/upload/answer?${new URLSearchParams(q)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body });
    const rid = byName('data').requestId;
    assert.equal((await up({ run: rd.run.id, req: rid, name: 'x' }, 'x', {})).status, 401);
    assert.equal((await up({ run: rd.run.id, req: rid, name: 'x' }, 'x', { ...auth, Origin: 'https://evil.example' })).status, 403);
    assert.equal((await up({ run: '../../etc', req: rid, name: 'x' }, 'x')).status, 404);
    assert.equal((await up({ run: rb.run.id, req: 'nope', name: 'x' }, 'x')).status, 400);
    const big = await up({ run: rd.run.id, req: rid, name: 'big.bin' }, Buffer.alloc(25 * 1024 * 1024 + 1));
    assert.equal(big.status, 413);
    const ok = await (await up({ run: rd.run.id, req: rid, name: '../../evil name.csv' }, 'a,b\n1,2\n')).json();
    assert.equal(ok.result.ok, true, JSON.stringify(ok));
    assert.equal(ok.result.continued, true);
    const saved = fs.readdirSync(io.inputsDir(d, rd.run.id));
    assert.deepEqual(saved, ['evil name.csv']);
    assert.equal((await up({ run: rd.run.id, req: rid, name: 'again' }, 'x')).status, 409);
    await until(() => listRuns(b).find((r) => r.id === rb.run.id)?.status === 'success');
    await until(() => listRuns(d).find((r) => r.id === rd.run.id)?.status === 'success');

    // outputs: delivered (io keeps them as new), but – 065 – not in the Inbox; the run window shows declared ✓ / extra / requests
    await until(() => io.inboxItems({ projects: [a, b, d] }).filter((i) => i.type === 'output').length === 4);
    box = await call('inbox');
    assert.equal(box.items.filter((i) => i.type === 'output').length, 0);
    assert.equal(box.count, 2); // approval + missing output
    assert.equal(box.newOutputs, 0);
    const rv = await call('run', [a, ra.run.id]);
    assert.deepEqual(rv.io.outputs.map((o) => [o.name, !!o.output?.delivered]), [['report', true], ['pic', true]]);
    assert.deepEqual(rv.io.requests.map((r) => [r.name, r.state, r.answer?.text]), [['topic', 'answered', 'cats']]);
    const rvb = await call('run', [b, rb.run.id]);
    assert.deepEqual(rvb.io.requests.map((r) => [r.name, r.answer?.choice ?? r.answer?.files?.[0]]), [['size', 'big']]);
    const rvd = await call('run', [d, rd.run.id]);
    assert.deepEqual(rvd.io.requests.map((r) => [r.name, r.answer?.files?.[0]]), [['data', 'evil name.csv']]);
    assert.deepEqual(rvd.io.outputs.map((o) => [o.name, o.output?.delivered]), [['table', true]]);

    // downloads: markdown → text attachment-free preview type, SVG never inline, nosniff, refusals
    let res = await fetch(`${base}/output/${ra.run.id}/report`, { headers: auth });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '# hello');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-disposition'), /^attachment/);
    res = await fetch(`${base}/output/${ra.run.id}/pic`, { headers: auth });
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="x.svg"/);
    assert.equal((await fetch(`${base}/output/${ra.run.id}/pic`)).status, 401);
    assert.equal((await fetch(`${base}/output/${ra.run.id}/nope`, { headers: auth })).status, 404);
    assert.equal((await fetch(`${base}/output/..%2F..%2Fetc/report`, { headers: auth })).status, 404);
    // a file moved out of the allowed folders after submit_output is refused
    fs.rmSync(path.join(a, 'out.md'));
    fs.symlinkSync('/etc/hosts', path.join(a, 'out.md'));
    assert.equal((await fetch(`${base}/output/${ra.run.id}/report`, { headers: auth })).status, 404);
    // a PNG is inline
    const ioA = io.ioDir(ra.run.id);
    fs.writeFileSync(path.join(a, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    assert.equal(io.submitOutput(ra.run.id, { name: 'shot', path: path.join(a, 'shot.png') }).ok, true);
    res = await fetch(`${base}/output/${ra.run.id}/shot`, { headers: auth });
    assert.deepEqual([res.headers.get('content-type'), res.headers.get('content-disposition').split(';')[0]], ['image/png', 'inline']);
    assert.match(res.headers.get('content-security-policy'), /sandbox/);
    // a PDF is inline too, without the page's CSP (assumption: Chrome's viewer does not render under default-src 'none')
    fs.writeFileSync(path.join(a, 'doc.pdf'), '%PDF-1.4\n%%EOF\n');
    assert.equal(io.submitOutput(ra.run.id, { name: 'doc', path: path.join(a, 'doc.pdf') }).ok, true);
    res = await fetch(`${base}/output/${ra.run.id}/doc`, { headers: auth });
    assert.deepEqual([res.headers.get('content-type'), res.headers.get('content-disposition').split(';')[0], res.headers.get('content-security-policy'), res.headers.get('x-content-type-options')], ['application/pdf', 'inline', null, 'nosniff']);
    res = await fetch(`${base}/output/${ra.run.id}/doc?download=1`, { headers: auth });
    assert.deepEqual([res.headers.get('content-type'), res.headers.get('content-disposition').split(';')[0]], ['application/octet-stream', 'attachment']);
    assert.ok(fs.existsSync(ioA));

    // seen / dismiss → gone from the Inbox
    assert.equal((await call('markOutputSeen', [ra.run.id, null])).ok, true);
    assert.equal((await call('dismissMissing', [rc.run.id, 'report'])).ok, true);
    box = await call('inbox');
    assert.deepEqual(box.items.map((i) => i.type).sort(), ['approval']);

    // CLI: zenobot inbox / answer
    const cli = (...args) => spawnSync(process.execPath, [path.join(here, '..', 'bin', 'domek.js'), ...args], { env: { ...process.env }, encoding: 'utf8' });
    let o = cli('inbox');
    assert.equal(o.status, 0, o.stderr);
    assert.doesNotMatch(o.stdout, /new output/); // not in the CLI inbox either
    assert.match(cli('answer', '--help').stdout, /usage: domek answer/);
    assert.match(cli('inbox', '--help').stdout, /usage: domek inbox/);
    const re = eng(c).runNow('c'); // a fresh request written straight into a run's io state
    await re.done;
    const q = io.createRequest(re.run.id, { name: 'pick', question: 'Pick one', type: 'choice', options: ['x', 'y'] });
    o = cli('inbox');
    assert.match(o.stdout, /Pick one {2}\[x \| y\]/);
    o = cli('answer', re.run.id, 'pick', '--choice', 'z');
    assert.equal(o.status, 1);
    assert.match(o.stderr, /choose one of: x, y/);
    o = cli('answer', re.run.id, 'pick', 'y');
    assert.equal(o.status, 0, o.stderr);
    assert.equal(io.readAnswer(re.run.id, q.id).choice, 'y');
    assert.match(cli('answer', re.run.id, 'pick', 'y').stderr, /no open question/);
  } finally {
    await srv.close();
    hub.stop?.();
  }
});

test('editor: outputs / inputs are saved normalized and compact; pinned values kept; TUI-style save leaves them alone', async () => {
  const dir = project([task({ inputs: [{ name: 'city', value: 'Paris' }] })]);
  const hub = new Hub({ mode: 'serve' }).start();
  try {
    const f = data.taskForm(hub, dir, 't');
    assert.deepEqual(f.inputs.map((i) => [i.name, i.value]), [['city', 'Paris']]);
    const base = { name: 'T', schedule: 'once 2099-01-01 09:00', prompt: 'do it' };
    let r = data.saveTask(hub, dir, 't', { ...base, outputs: [{ name: 'Bad Name' }] });
    assert.deepEqual([r.ok, r.field], [false, 'outputs']);
    r = data.saveTask(hub, dir, 't', { ...base, inputs: [{ name: 'go', type: 'choice', options: [] }] });
    assert.deepEqual([r.ok, r.field], [false, 'inputs']);
    r = data.saveTask(hub, dir, 't', {
      ...base,
      outputs: [{ name: ' report ', type: 'file', required: true, description: '' }, { name: 'note', type: 'text', required: false, description: 'short' }],
      inputs: [{ name: 'city', type: 'text', required: true, description: '' }, { name: 'go', type: 'choice', options: ['yes', 'no'], askBeforeStart: true, required: true }],
    });
    assert.equal(r.ok, true, r.error);
    let s = loadConfig(dir).config.schedules[0];
    assert.deepEqual(s.outputs, [{ name: 'report', type: 'file' }, { name: 'note', type: 'text', required: false, description: 'short' }]);
    assert.deepEqual(s.inputs, [{ name: 'city', type: 'text', value: 'Paris' }, { name: 'go', type: 'choice', options: ['yes', 'no'], askBeforeStart: true }]);
    // a save without the fields (TUI / zenobot add) keeps them
    assert.equal(data.saveTask(hub, dir, 't', { ...base, name: 'T2' }).ok, true);
    s = loadConfig(dir).config.schedules[0];
    assert.equal(s.outputs.length, 2);
    // [] removes them
    assert.equal(data.saveTask(hub, dir, 't', { ...base, outputs: [], inputs: [] }).ok, true);
    s = loadConfig(dir).config.schedules[0];
    assert.deepEqual([s.outputs, s.inputs], [undefined, undefined]);
  } finally {
    hub.stop?.();
  }
});
