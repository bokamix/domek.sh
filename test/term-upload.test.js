// an image pasted / picked in the terminal's text field on the phone → POST /files/upload?term=<PTY id> →
// <project>/.domek/uploads/<PTY id>/, the answer carries the absolute path the page puts into the field.
// A live shell session in a real PTY (node-pty; skipped without it). Temporary CCS_HOME, no discovery, no claude.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { projectDataPath as dataPathOf } from '../src/core/migrate.js'; // the data folder may be in ~/.domek/projects/

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-term-upload-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME ||= path.join(tmp, 'no-hermes');
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude'); // never the real one
process.env.SHELL = '/bin/sh';
delete process.env.CCS_NO_PTY;

const { loadPty } = await import('../src/sessions/terminal.js');
const up = await import('../src/files/uploads.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, 1)]);
const keep = setInterval(() => {}, 1000);
after(() => {
  clearInterval(keep);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('sniffImage / validTermId', () => {
  assert.equal(up.sniffImage(PNG), 'png');
  assert.equal(up.sniffImage(Buffer.from('ffd8ffe000104a46', 'hex')), 'jpeg');
  assert.equal(up.sniffImage(Buffer.from('GIF89a......')), 'gif');
  assert.equal(up.sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
  assert.equal(up.sniffImage(Buffer.from('%PDF-1.4 hello')), null);
  assert.equal(up.sniffImage(Buffer.from('<svg xmlns="x"/>')), null);
  assert.equal(up.validTermId('t0123456789abcdef'), true);
  assert.equal(up.validTermId('../t0123456789abcdef'), false);
  assert.equal(up.validTermId('2026-12-04T10-00-00-000'), false);
});

test('saveTermFile: uploads/<term>/, spaces → "_", all file types (images, PDF, text, zip, empty, no-ext), 25 MB', async () => {
  const dir = path.join(tmp, 'unit proj');
  fs.mkdirSync(dir);
  const id = 't00112233445566ff';
  const r = await up.saveTermFile(dir, id, '../../Zrzut ekranu 1.PNG', { data: PNG });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.file.name, 'Zrzut_ekranu_1.PNG');
  assert.equal(r.file.path, `.domek/uploads/${id}/Zrzut_ekranu_1.PNG`);
  assert.equal(r.file.abs, path.join(dataPathOf(dir), 'uploads', id, 'Zrzut_ekranu_1.PNG'));
  assert.equal(r.file.kind, 'image');
  const again = await up.saveTermFile(dir, id, 'Zrzut ekranu 1.PNG', { data: PNG });
  assert.equal(again.file.name, 'Zrzut_ekranu_1 (2).PNG'); // a taken name: the usual " (2)"
  // non-image files (PDF, CSV, ZIP, SVG, no extension, empty) are all accepted
  const pdf = await up.saveTermFile(dir, id, 'my report.pdf', { data: Buffer.from('%PDF-1.4 hello') });
  assert.equal(pdf.ok, true, pdf.error);
  assert.equal(pdf.file.name, 'my_report.pdf');
  assert.equal(pdf.file.kind, 'pdf');
  const bin = await up.saveTermFile(dir, id, 'bundle.zip', { data: Buffer.from('PK\x03\x04dummy') });
  assert.equal(bin.ok, true, bin.error);
  assert.equal(bin.file.kind, 'file');
  const noExt = await up.saveTermFile(dir, id, 'Makefile', { data: Buffer.from('all:\n\techo hi\n') });
  assert.equal(noExt.ok, true, noExt.error);
  assert.equal(noExt.file.name, 'Makefile');
  const empty = await up.saveTermFile(dir, id, 'empty.txt', { data: Buffer.alloc(0) });
  assert.equal(empty.ok, true, empty.error);
  assert.equal(empty.file.size, 0);
  // size & terminal-id guards still hold
  assert.equal((await up.saveTermFile(dir, id, 'big.bin', { data: Buffer.alloc(up.UPLOAD_MAX + 1) })).tooLarge, true);
  assert.equal((await up.saveTermFile(dir, '../x', 'a.txt', { data: Buffer.from('x') })).error, 'no such terminal');
  assert.deepEqual(
    fs.readdirSync(path.join(dataPathOf(dir), 'uploads', id)).sort(),
    ['Makefile', 'Zrzut_ekranu_1 (2).PNG', 'Zrzut_ekranu_1.PNG', 'bundle.zip', 'empty.txt', 'my_report.pdf'],
    'refused files are not left behind',
  );
  // legacy saveTermImage still validates image types when called directly
  assert.match((await up.saveTermImage(dir, id, 'notes.pdf', { data: PNG })).error, /only images/);
  assert.match((await up.saveTermImage(dir, id, 'fake.png', { data: Buffer.from('%PDF-1.4 not an image') })).error, /not an image/);
});

test('POST /files/upload?term=: only a live terminal of that project; the path reaches the PTY', { skip: loadPty() ? false : 'node-pty not available' }, async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const dir = path.join(tmp, 'proj');
  const other = path.join(tmp, 'other');
  for (const d of [dir, other]) {
    fs.mkdirSync(d);
    saveConfig(d, { schedules: [] });
    registerProject(d, { approve: true });
  }
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'term-upload-token-1234567890';
  const AUTH = { Authorization: `Bearer ${TOKEN}` };
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${srv.port}`;
  const ws = await new Promise((ok, no) => {
    const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: AUTH });
    w.on('open', () => ok(w));
    w.on('error', no);
  });
  const msgs = [];
  ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
  const until = async (fn, what) => {
    const end = Date.now() + 8000;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timeout: ${what}`);
      await new Promise((ok) => setTimeout(ok, 30));
    }
  };
  const open = async (req, d) => {
    ws.send(JSON.stringify({ t: 'pty:open', req, args: [d, 'session', 'shell', { cols: 100, rows: 24 }] }));
    const r = await until(() => msgs.find((m) => m.t === 'reply' && m.req === req)?.result, 'pty:open');
    assert.equal(r.ok, true, r.error);
    return r.id;
  };
  const post = (q, body, headers = AUTH) => fetch(`${base}/files/upload?${new URLSearchParams(q)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body });
  try {
    const id = await open(1, dir);
    const otherId = await open(2, other);
    const q = { dir, term: id, name: 'image.png' };
    assert.equal((await post(q, PNG, {})).status, 401);
    assert.equal((await post({ ...q, term: 't0000000000000000' }, PNG)).status, 404, 'unknown session');
    assert.equal((await post({ ...q, term: otherId }, PNG)).status, 404, 'a live session of another project');
    assert.equal((await post({ ...q, term: '../../x' }, PNG)).status, 404);
    assert.equal((await post({ ...q, dir: path.join(tmp, 'nope') }, PNG)).status, 404);
    assert.equal((await post(q, Buffer.alloc(up.UPLOAD_MAX + 1))).status, 413);
    // any file type goes through POST /files/upload?term= (images, PDF, CSV, ZIP, empty…)
    const okPdf = await post({ ...q, name: 'raport Q4.pdf' }, Buffer.from('%PDF-1.4 content'));
    assert.equal(okPdf.status, 200);
    const fPdf = (await okPdf.json()).result.files[0];
    assert.equal(fPdf.name, 'raport_Q4.pdf');
    assert.equal(fPdf.kind, 'pdf');
    assert.equal(fPdf.abs, path.join(dataPathOf(dir), 'uploads', id, 'raport_Q4.pdf'));
    const okZip = await post({ ...q, name: 'archive.zip' }, Buffer.from('PK\x03\x04abc'));
    assert.equal(okZip.status, 200);
    const ok = await post({ ...q, name: '../Moje zdjęcie.png' }, PNG);
    assert.equal(ok.status, 200);
    const f = (await ok.json()).result.files[0];
    assert.equal(f.name, 'Moje_zdjęcie.png');
    assert.equal(f.path, `.domek/uploads/${id}/Moje_zdjęcie.png`);
    assert.equal(f.abs, path.join(dataPathOf(dir), 'uploads', id, 'Moje_zdjęcie.png'));
    assert.deepEqual(fs.readdirSync(path.join(dataPathOf(dir), 'uploads', id)).sort(), ['Moje_zdjęcie.png', 'archive.zip', 'raport_Q4.pdf'], '413 left nothing behind');
    // the page then types the path into the PTY (shell: plain text) – it comes back in the output
    ws.send(JSON.stringify({ t: 'pty:write', id, d: `echo "got ${fPdf.abs}"\r` }));
    await until(() => msgs.filter((m) => m.t === 'pty:data' && m.args?.[0] === id).map((m) => m.args[1]).join('').includes(`got ${fPdf.abs}`), 'echo');
    // an ended session takes no more uploads
    ws.send(JSON.stringify({ t: 'pty:kill', id }));
    await until(() => msgs.some((m) => m.t === 'pty:exit' && m.args?.[0] === id), 'exit');
    assert.equal((await post(q, PNG)).status, 404, 'ended session');
    ws.send(JSON.stringify({ t: 'pty:kill', id: otherId }));
    ws.close();
  } finally {
    await srv.close();
  }
});
