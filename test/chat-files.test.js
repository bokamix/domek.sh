// Files in chat sessions (src/uploads.js + src/chat.js): attachments uploaded to a chat, the per-turn
// outbox, files written by Write/Edit (Claude) and write_file/patch (Hermes) shown under the answer, POST /files/upload
// and GET /files/raw for them. Fake `claude` / `hermes` only, temporary CCS_HOME, no discovery.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDataPath as dataPathOf, projectOutboxPath, projectAbsPath } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-chatfiles-')));
const argvLog = path.join(tmp, 'argv.log');
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (a.includes('--json-schema')) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', structured_output: { summary: 's', steps: [], files: [], todo: [] } }));
    return;
  }
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ agent: 'claude', argv: a, input, outbox: process.env.ZENOBLUE_OUTBOX || null }) + '\\n');
  const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
  const sid = at('--session-id') || at('--resume');
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-test' });
  if (input.startsWith('FILES ')) {
    const spec = JSON.parse(input.slice(6).split('\\n\\n')[0]);
    if (spec.outbox && process.env.ZENOBLUE_OUTBOX) {
      fs.writeFileSync(process.env.ZENOBLUE_OUTBOX + '/report.md', '# report');
      fs.mkdirSync(process.env.ZENOBLUE_OUTBOX + '/img');
      fs.writeFileSync(process.env.ZENOBLUE_OUTBOX + '/img/chart.png', 'png');
    }
    let n = 0;
    for (const w of spec.write || []) {
      if (w.content != null) fs.writeFileSync(w.real || w.path, w.content);
      const id = 'w' + n++;
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: w.tool || 'Write', input: { [w.key || 'file_path']: w.path } }] } });
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !!w.fail, content: w.fail ? 'denied' : 'ok' }] } });
    }
  }
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done', total_cost_usd: 0.01, duration_ms: 10, num_turns: 1, session_id: sid });
});
`,
);
fs.chmodSync(fakeClaude, 0o755);
// Hermes: hermes [--usage-file F] chat --query-file - --oneshot --format stream-json [--resume ID]
const fakeHermes = path.join(tmp, 'fake-hermes.mjs');
fs.writeFileSync(
  fakeHermes,
  `#!/usr/bin/env node
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ agent: 'hermes', argv: process.argv.slice(2), input, outbox: process.env.ZENOBLUE_OUTBOX || null }) + '\\n');
  const out = (o) => console.log(JSON.stringify(o));
  out({ type: 'system', subtype: 'init', model: '', session_id: '' });
  if (input.startsWith('HFILES ')) {
    const spec = JSON.parse(input.slice(7).split('\\n\\n')[0]);
    fs.writeFileSync(process.env.ZENOBLUE_OUTBOX + '/notes.txt', 'n');
    for (const w of spec) {
      fs.writeFileSync(w.real, 'x');
      out({ type: 'tool_use', name: w.tool, tool_call_id: w.id, input: { path: w.path } });
      out({ type: 'tool_result', name: w.tool, tool_call_id: w.id, output: JSON.stringify({ ok: true }), is_error: false });
    }
  }
  out({ type: 'text', text: 'written' });
  out({ type: 'result', session_id: 'sess_hf', exit_code: 0, text: 'written', tokens: {}, duration_ms: 5 });
});
`,
);
fs.chmodSync(fakeHermes, 0o755);
process.env.CCS_CLAUDE_BIN = fakeClaude;
process.env.CCS_HERMES_BIN = fakeHermes;
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const chat = await import('../src/sessions/chat.js');
const up = await import('../src/files/uploads.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { deleteRun } = await import('../src/core/store.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');

const proj = path.join(tmp, 'proj');
fs.mkdirSync(proj);
saveConfig(proj, { schedules: [] });
registerProject(proj, { approve: true });
const proj2 = path.join(tmp, 'proj2'); // files of a turn, served back through /files/raw
fs.mkdirSync(proj2);
saveConfig(proj2, { schedules: [] });
registerProject(proj2, { approve: true });
const hub = new Hub({ mode: 'serve' }).start();
const TOKEN = 'test-token-chatfiles-123';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
const base = `http://127.0.0.1:${srv.port}`;
const keep = setInterval(() => {}, 1000); // the fake agents are unref'd – hold the event loop
after(async () => {
  clearInterval(keep);
  await srv.close();
  hub.stop?.();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function project() {
  const dir = fs.mkdtempSync(path.join(tmp, 'p-'));
  saveConfig(dir, { schedules: [] });
  return dir;
}
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((ok) => setTimeout(ok, 40));
  }
}
const idle = (dir, id) => until(() => {
  const e = chat.chatEvents(dir, id, 0);
  return !e.busy && e;
});
const lastCall = () => fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);

test('cleanName: last segment only, no control characters / leading dots / separators, bounded length', () => {
  assert.equal(up.cleanName('../x'), 'x');
  assert.equal(up.cleanName('a/b'), 'b');
  assert.equal(up.cleanName('a\\b.txt'), 'b.txt');
  assert.equal(up.cleanName('..'), 'file');
  assert.equal(up.cleanName('.env'), 'env');
  assert.equal(up.cleanName('ev\0il\n.png'), 'evil.png');
  assert.equal(up.cleanName(''), 'file');
  assert.equal(up.cleanName(null), 'file');
  assert.equal(up.cleanName('a:b|c?.txt'), 'a_b_c_.txt');
  const long = up.cleanName('ż'.repeat(300) + '.pdf');
  assert.ok(Buffer.byteLength(long) <= 120);
  assert.ok(long.endsWith('.pdf'));
  assert.equal(up.fileKind('a.PNG'), 'image');
  assert.equal(up.fileKind('a.pdf'), 'pdf');
  assert.equal(up.fileKind('a.md'), 'markdown');
  assert.equal(up.fileKind('a.csv'), 'text');
  assert.equal(up.fileKind('a.zip'), 'file');
  assert.equal(up.fileKind('a.svg'), 'file', 'image = shown inline by /files/raw (never SVG)');
  assert.equal(up.fileKind('a.heic'), 'file');
});

test('chatEntries: attachments on the user entry, one files entry per turn (the last one)', () => {
  const f = (p) => ({ path: p, name: p, size: 1, kind: 'text', source: 'edited' });
  const user = (t) => ({ type: 'user', ccsPrompt: true, attachments: [{ name: 'a.png', path: 'u/a.png', size: 2, kind: 'image', extra: 'x' }], message: { content: [{ type: 'text', text: t }] } });
  const out = chat.chatEntries([user('one'), { type: 'zenobot', subtype: 'files', files: [f('a')] }, { type: 'zenobot', subtype: 'files', files: [f('b')] }, user('two'), { type: 'zenobot', subtype: 'files', files: [f('c'), { path: 3 }] }]);
  assert.deepEqual(out[0].attachments, [{ name: 'a.png', path: 'u/a.png', size: 2, kind: 'image' }]);
  assert.deepEqual(out.filter((x) => x.type === 'files').map((x) => x.files.map((y) => y.path)), [['b'], ['c']]);
});

test('saveUpload: into uploads/<chat>/, collisions get a suffix, limit, malicious names, only an existing chat', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, {});
  const a = await up.saveUpload(dir, chatId, '../../etc/passwd', { data: Buffer.from('x') });
  assert.equal(a.ok, true);
  assert.equal(a.file.path, `.domek/uploads/${chatId}/passwd`);
  assert.deepEqual({ name: a.file.name, size: a.file.size, kind: a.file.kind }, { name: 'passwd', size: 1, kind: 'file' });
  const b = await up.saveUpload(dir, chatId, 'passwd', { data: Buffer.from('yy') });
  assert.equal(b.file.name, 'passwd (2)');
  assert.equal(fs.readFileSync(projectAbsPath(dir, a.file.path), 'utf8'), 'x', 'never over an existing file');
  const big = await up.saveUpload(dir, chatId, 'big.bin', { data: Buffer.alloc(11) }, { max: 10 });
  assert.equal(big.ok, false);
  assert.equal(big.tooLarge, true);
  assert.ok(!fs.existsSync(path.join(dataPathOf(dir), 'uploads', chatId, 'big.bin')), 'nothing left behind');
  const s = await up.saveUpload(dir, chatId, 'big.bin', { stream: [Buffer.alloc(6), Buffer.alloc(6)] }, { max: 10 });
  assert.equal(s.tooLarge, true);
  assert.deepEqual(fs.readdirSync(path.join(dataPathOf(dir), 'uploads', chatId)).sort(), ['passwd', 'passwd (2)']);
  assert.equal((await up.saveUpload(dir, '20990101-000000-chat-zzzz', 'a.txt', { data: Buffer.from('x') })).error, 'no such chat');
  assert.equal((await up.saveUpload(dir, '../x', 'a.txt', { data: Buffer.from('x') })).error, 'no such chat');
  const src = path.join(tmp, 'photo.jpg');
  fs.writeFileSync(src, 'jpg');
  const c = await up.saveUpload(dir, chatId, '', { fromPath: src });
  assert.deepEqual({ name: c.file.name, kind: c.file.kind, type: c.file.type }, { name: 'photo.jpg', kind: 'image', type: 'image/jpeg' });
});

test('chatSend with attachments: "Attached files:" + the outbox line on stdin, metadata on the user entry', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, {});
  const p1 = (await up.saveUpload(dir, chatId, 'shot.png', { data: Buffer.from('png') })).file.path;
  const p2 = (await up.saveUpload(dir, chatId, 'spec.pdf', { data: Buffer.from('pdf') })).file.path;
  // checked server-side: other chats' files, paths outside, too many
  const other = chat.chatStart(dir, {}).chatId;
  const p3 = (await up.saveUpload(dir, other, 'x.txt', { data: Buffer.from('x') })).file.path;
  assert.match(chat.chatSend(dir, chatId, 'look', { attachments: [p3] }).error, /uploaded to this chat/);
  assert.match(chat.chatSend(dir, chatId, 'look', { attachments: ['domek.json'] }).error, /uploaded to this chat|no such attachment/);
  assert.match(chat.chatSend(dir, chatId, 'look', { attachments: [`.domek/uploads/${chatId}/../${other}/x.txt`] }).error, /uploaded to this chat/);
  assert.match(chat.chatSend(dir, chatId, 'look', { attachments: ['/etc/passwd'] }).error, /invalid attachment/);
  assert.match(chat.chatSend(dir, chatId, 'look', { attachments: Array(11).fill(p1) }).error, /at most 10/);
  assert.match(chat.chatSend(dir, chatId, '  ').error, /empty message/);

  // the { text, attachments } form – what the existing chatSend IPC / API pass through
  assert.equal(chat.chatSend(dir, chatId, { text: 'what is on these?', attachments: [p1, { path: p2 }] }).ok, true);
  const e = await idle(dir, chatId);
  const call = lastCall();
  const outbox = path.join(projectOutboxPath(dir), chatId, '1');
  const real = (p) => fs.realpathSync.native(p);
  assert.equal(call.input, `what is on these?\n\nAttached files (paths relative to the project folder):\n- ${real(projectAbsPath(dir, p1))}\n- ${real(projectAbsPath(dir, p2))}\n\n${up.outboxText(outbox)}`); // absolute when the data is outside
  assert.equal(call.outbox, outbox, '$ZENOBLUE_OUTBOX of the turn');
  assert.ok(!call.argv.includes('--append-system-prompt'));
  assert.ok(!fs.existsSync(outbox), 'an empty outbox is removed after the turn');
  assert.deepEqual(e.entries[0], {
    role: 'user',
    text: 'what is on these?',
    attachments: [
      { name: 'shot.png', path: p1, size: 3, kind: 'image' },
      { name: 'spec.pdf', path: p2, size: 3, kind: 'pdf' },
    ],
  });
  assert.ok(!e.entries.some((x) => x.type === 'files'), 'nothing written – no files entry');

  // attachments alone (a photo from the phone) are a message; the second turn has outbox 2
  assert.equal(chat.chatSend(dir, chatId, '', { attachments: [p1] }).ok, true);
  await idle(dir, chatId);
  const c2 = lastCall();
  assert.match(c2.input, /^Attached files/);
  assert.equal(c2.outbox, path.join(projectOutboxPath(dir), chatId, '2'));
});

test('files of a turn: outbox + Write/Edit/NotebookEdit inside the project; outside, failed and .git left out', async () => {
  const dir = proj2;
  const outside = path.join(tmp, 'outside.txt');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.symlinkSync(outside, path.join(dir, 'link.txt'));
  const { chatId } = chat.chatStart(dir, { permissionMode: 'acceptEdits' });
  const spec = {
    outbox: true,
    write: [
      { path: path.join(dir, 'src', 'a.js'), content: 'a' },
      { path: 'notes.md', real: path.join(dir, 'notes.md'), content: 'n', tool: 'Edit' }, // relative → cwd
      { path: path.join(dir, 'nb.ipynb'), content: '{}', tool: 'NotebookEdit', key: 'notebook_path' },
      { path: outside, content: 'o' }, // outside the project
      { path: path.join(dir, 'link.txt'), tool: 'Edit' }, // symlink pointing outside
      { path: path.join(dir, 'denied.txt'), content: 'd', fail: true }, // failed call
      { path: path.join(dir, '.git', 'config'), content: 'g' },
      { path: path.join(dir, 'gone.txt') }, // never created
      { path: path.join(dir, 'src', 'a.js'), tool: 'MultiEdit' }, // twice → once
    ],
  };
  assert.equal(chat.chatSend(dir, chatId, `FILES ${JSON.stringify(spec)}`).ok, true);
  const e = await idle(dir, chatId);
  const kinds = e.entries.map((x) => x.role || x.type);
  assert.deepEqual(kinds, ['user', 'tool', 'tool', 'tool', 'tool', 'tool', 'tool', 'tool', 'tool', 'tool', 'assistant', 'result', 'files']);
  const ob = `.domek/outbox/${chatId}/1`;
  assert.deepEqual(e.entries.at(-1), {
    type: 'files',
    files: [
      { path: `${ob}/img/chart.png`, name: 'chart.png', size: 3, kind: 'image', source: 'outbox' },
      { path: `${ob}/report.md`, name: 'report.md', size: 8, kind: 'markdown', source: 'outbox' },
      { path: 'src/a.js', name: 'a.js', size: 1, kind: 'text', source: 'edited' },
      { path: 'notes.md', name: 'notes.md', size: 1, kind: 'markdown', source: 'edited' },
      { path: 'nb.ipynb', name: 'nb.ipynb', size: 2, kind: 'text', source: 'edited' },
    ],
  });
  assert.equal(e.next, e.total, 'the turn is closed');
  // settled again (another process, an old zenobot) – never a second files note
  chat.settleTurn(dir, chatId);
  assert.equal(chat.chatEvents(dir, chatId, 0).entries.filter((x) => x.type === 'files').length, 1);

  // GET /files/raw serves the outbox file and an upload of a registered project (behind the token)
  const raw = (rel, h = AUTH) => fetch(`${base}/files/raw?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(rel)}`, { headers: h });
  const r = await raw(`${ob}/img/chart.png`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(await r.text(), 'png');
  const md = await raw(`${ob}/report.md`);
  assert.equal(md.status, 200);
  assert.equal(md.headers.get('content-type'), 'application/octet-stream');
  assert.match(md.headers.get('content-disposition'), /^attachment; filename="report.md"/);
  assert.equal(await md.text(), '# report');
  assert.equal((await raw(`${ob}/report.md`, {})).status, 401);
  assert.equal((await raw(`.domek/outbox/${chatId}/../../../outside.txt`)).status, 404);
  assert.equal((await raw('link.txt')).status, 404, 'a symlink out of the project is never followed');
  // deleting the chat removes its uploads and outbox
  await up.saveUpload(dir, chatId, 'a.txt', { data: Buffer.from('a') });
  deleteRun(dir, chatId);
  assert.ok(!fs.existsSync(path.join(dataPathOf(dir), 'uploads', chatId)));
  assert.ok(!fs.existsSync(path.join(projectOutboxPath(dir), chatId)));
});

test('Hermes: write_file / patch (relative to the project) and the outbox; a path outside is left out', async () => {
  const dir = project();
  const { chatId } = chat.chatStart(dir, { agent: 'hermes' });
  const spec = [
    { tool: 'write_file', id: 'c1', path: 'out/plan.md', real: path.join(dir, 'plan.md') }, // missing dir → not created by us
    { tool: 'write_file', id: 'c2', path: 'plan.md', real: path.join(dir, 'plan.md') },
    { tool: 'patch', id: 'c3', path: path.join(dir, 'app.py'), real: path.join(dir, 'app.py') },
    { tool: 'write_file', id: 'c4', path: path.join(tmp, 'h-outside.txt'), real: path.join(tmp, 'h-outside.txt') },
    { tool: 'read_file', id: 'c5', path: 'plan.md', real: path.join(dir, 'plan.md') },
  ];
  assert.equal(chat.chatSend(dir, chatId, `HFILES ${JSON.stringify(spec)}`).ok, true);
  const e = await idle(dir, chatId);
  const call = lastCall();
  assert.equal(call.agent, 'hermes');
  assert.equal(call.outbox, path.join(projectOutboxPath(dir), chatId, '1'));
  assert.ok(call.input.endsWith(up.outboxText(call.outbox)), 'Hermes gets the outbox path in the message');
  const files = e.entries.find((x) => x.type === 'files');
  assert.deepEqual(
    files.files.map((f) => [f.path, f.source]),
    [
      [`.domek/outbox/${chatId}/1/notes.txt`, 'outbox'],
      ['plan.md', 'edited'],
      ['app.py', 'edited'],
    ],
  );
});

test('POST /files/upload: token, Origin, project, chat, 25 MB limit; the result goes to chatSend', async () => {
  const { chatId } = chat.chatStart(proj, {});
  const url = (q) => `${base}/files/upload?${new URLSearchParams(q)}`;
  const q = { dir: proj, chat: chatId, name: '../Raport końcowy.pdf' };
  const post = (qq, body, headers = AUTH) => fetch(url(qq), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body });
  assert.equal((await post(q, 'x', {})).status, 401);
  assert.equal((await post(q, 'x', { ...AUTH, Origin: 'http://evil.com' })).status, 403);
  assert.equal((await fetch(url(q), { headers: AUTH })).status, 405);
  assert.equal((await post({ ...q, dir: tmp }, 'x')).status, 404);
  assert.equal((await post({ ...q, chat: '../../x' }, 'x')).status, 404);
  const big = await post(q, Buffer.alloc(up.UPLOAD_MAX + 1));
  assert.equal(big.status, 413);
  const ok = await post(q, Buffer.from('%PDF-1'), { ...AUTH, Origin: base });
  assert.equal(ok.status, 200);
  const { result } = await ok.json();
  assert.equal(result.ok, true);
  const f = result.files[0];
  assert.deepEqual({ name: f.name, path: f.path, size: f.size, kind: f.kind }, { name: 'Raport końcowy.pdf', path: `.domek/uploads/${chatId}/Raport końcowy.pdf`, size: 6, kind: 'pdf' });
  assert.deepEqual(fs.readdirSync(path.join(dataPathOf(proj), 'uploads', chatId)), ['Raport końcowy.pdf'], 'the 413 left nothing behind');
  // the page then sends the message through the existing JSON API
  const send = await fetch(`${base}/api/chatSend`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...AUTH }, body: JSON.stringify([proj, chatId, { text: 'read it', attachments: [f.path] }]) });
  assert.deepEqual((await send.json()).result, { ok: true });
  await idle(proj, chatId);
  assert.match(lastCall().input, new RegExp(`^read it\\n\\nAttached files \\(paths relative to the project folder\\):\\n- /.*/uploads/${chatId}/Raport końcowy\\.pdf\\n`));
  // and the upload is served back (inline: PDF)
  const r = await fetch(`${base}/files/raw?dir=${encodeURIComponent(proj)}&path=${encodeURIComponent(f.path)}`, { headers: AUTH });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});
