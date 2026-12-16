// a pasted image shows as "[Image N]" in the terminal's field (the real path still goes to the PTY), and as an
// "Image N" chip in the bubbles of Messages ("[Image #N]" of Claude Code's transcript linked to its file).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-image-label-'));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude'); // never the real ~/.claude

const { fromClaudeTranscript } = await import('../src/sessions/session.js');
const { chatEntries } = await import('../src/sessions/chat.js');

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/renderer/term-kit.js'), 'utf8'), ctx);
const kit = ctx.window.ccsTermKit;
const plain = (x) => JSON.parse(JSON.stringify(x)); // vm-context objects → plain ones for deepEqual
const P = (s) => `\x1b[200~${s}\x1b[201~`;

test('field: "[Image N]" labels → the real paths; Claude Code gets each path as a paste of its own', () => {
  const a1 = { label: kit.imageLabel(1), token: '/p/.domek/uploads/t1/a.png' };
  const a2 = { label: kit.imageLabel(2), token: "'/my proj/.domek/uploads/t1/b$1.png'" };
  assert.equal(a1.label, '[Image 1]');
  const field = 'look at [Image 1] and [Image 2] please';
  const sent = kit.expandImageLabels(field, [a1, a2]);
  assert.equal(sent, `look at ${a1.token} and ${a2.token} please`); // "$1" in a path is not a replacement pattern
  assert.deepEqual(plain(kit.termWrites(sent, [a1.token, a2.token], true, true)), ['look at ', P(a1.token), ' and ', P(a2.token), ' please']);
  // a label deleted from the field: that image is not sent; text without labels stays as it was
  assert.equal(kit.expandImageLabels('only [Image 2]', [a1, a2]), `only ${a2.token}`);
  assert.equal(kit.expandImageLabels('nothing here', [a1, a2]), 'nothing here');
  // "[Image 1]" is not a part of "[Image 10]"
  const a10 = { label: kit.imageLabel(10), token: '/p/.domek/uploads/t1/j.png' };
  assert.equal(kit.expandImageLabels('[Image 10]', [a1, a10]), a10.token);
  // shell / Hermes: one plain write with the path in it
  assert.deepEqual(plain(kit.termWrites(kit.expandImageLabels('see [Image 1]', [a1]), [a1.token], false, true)), [`see ${a1.token}`]);
});

test('bubble: "[Image #N]", "[Image N]" and upload paths → image parts, the rest text', () => {
  const imgs = [{ n: 1, path: '/p/.domek/uploads/t1/a.png' }];
  assert.deepEqual(plain(kit.imageParts('what is this? [Image #1]', imgs)), [{ text: 'what is this? ' }, { image: true, n: 1, path: '/p/.domek/uploads/t1/a.png' }]);
  assert.deepEqual(plain(kit.imageParts('[Image #2] x')), [{ image: true, n: 2, path: null }, { text: ' x' }]);
  assert.deepEqual(plain(kit.imageParts('see /p/.domek/uploads/t1/a.png.')), [{ text: 'see ' }, { image: true, n: null, path: '/p/.domek/uploads/t1/a.png' }, { text: '.' }]);
  assert.deepEqual(plain(kit.imageParts("x '/my proj/.domek/uploads/t1/it'\\''s.png' y")), [{ text: 'x ' }, { image: true, n: null, path: "/my proj/.domek/uploads/t1/it's.png" }, { text: ' y' }]);
  assert.deepEqual(plain(kit.imageParts('a /p/.domek/uploads/t1/a.png', imgs)), [{ text: 'a ' }, { image: true, n: 1, path: '/p/.domek/uploads/t1/a.png' }]);
  // two images next to each other (044 review): both chips, the space between them kept
  assert.deepEqual(plain(kit.imageParts('compare [Image #3] [Image #4] – ok?')), [{ text: 'compare ' }, { image: true, n: 3, path: null }, { text: ' ' }, { image: true, n: 4, path: null }, { text: ' – ok?' }]);
  assert.deepEqual(plain(kit.imageParts('/p/.domek/uploads/t1/a.png /p/.domek/uploads/t1/b.png')).filter((p) => p.image).map((p) => p.path), ['/p/.domek/uploads/t1/a.png', '/p/.domek/uploads/t1/b.png']);
  // other paths and plain text stay text
  assert.deepEqual(plain(kit.imageParts('see /p/src/a.png and Image 1')), [{ text: 'see /p/src/a.png and Image 1' }]);
});

test('134: non-image files – "[File: name]" expands to real path, bubble parses any uploaded file (including ~/.domek/projects/)', () => {
  const img = { label: kit.imageLabel(1), token: '/p/.domek/uploads/t1/a.png' };
  const pdf = { label: kit.fileLabel('report.pdf'), token: '/Users/u/.domek/projects/my-proj-1234/uploads/t1/report.pdf' };
  const dup = { label: kit.fileLabel('report (2).pdf'), token: "'/Users/u/.domek/projects/my-proj-1234/uploads/t1/report (2).pdf'" };
  assert.equal(pdf.label, '[File: report.pdf]');
  const sent = kit.expandImageLabels('compare [Image 1] with [File: report.pdf] and [File: report (2).pdf]', [img, pdf, dup]);
  assert.equal(sent, `compare ${img.token} with ${pdf.token} and ${dup.token}`);
  // only image tokens get Claude's standalone bracketed paste; file paths stay inline in the prompt
  assert.deepEqual(plain(kit.termWrites(sent, [img.token], true, true)), ['compare ', P(img.token), ` with ${pdf.token} and ${dup.token}`]);

  // bubble parsing: non-image uploaded files (in-project and outside ~/.domek/projects/) + trailing punctuation
  const b1 = plain(kit.imageParts(`check ${pdf.token}, ${dup.token} and /p/.domek/uploads/t1/Makefile!`));
  assert.deepEqual(b1, [
    { text: 'check ' },
    { file: true, name: 'report.pdf', path: '/Users/u/.domek/projects/my-proj-1234/uploads/t1/report.pdf' },
    { text: ', ' },
    { file: true, name: 'report (2).pdf', path: '/Users/u/.domek/projects/my-proj-1234/uploads/t1/report (2).pdf' },
    { text: ' and ' },
    { file: true, name: 'Makefile', path: '/p/.domek/uploads/t1/Makefile' },
    { text: '!' },
  ]);
  // outside-project image path is also recognized as an image
  const outImg = plain(kit.imageParts('look /Users/u/.domek/projects/my-proj-1234/uploads/t1/shot.png.'));
  assert.deepEqual(outImg, [
    { text: 'look ' },
    { image: true, n: null, path: '/Users/u/.domek/projects/my-proj-1234/uploads/t1/shot.png' },
    { text: '.' },
  ]);
  // uploadRelPath maps both in-project and ~/.domek/projects/<slug>/uploads/… to project-relative ".domek/uploads/…"
  assert.equal(kit.uploadRelPath('/p/.domek/uploads/t1/report.pdf', '/p'), '.domek/uploads/t1/report.pdf');
  assert.equal(kit.uploadRelPath('/Users/u/.domek/projects/my-proj-1234/uploads/t1/report.pdf', '/p'), '.domek/uploads/t1/report.pdf');
  assert.equal(kit.uploadRelPath('/tmp/unrelated.pdf', '/p'), null);
});

test('Claude transcript: "[Image: source: …]" notes link "[Image #N]" of the prompt before them to the file', () => {
  const lines = [
    { type: 'user', imagePasteIds: [3, 4], message: { content: [{ type: 'text', text: 'compare [Image #3] with [Image #4]' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] } },
    { type: 'user', isMeta: true, message: { content: [{ type: 'text', text: '[Image: source: /p/.domek/uploads/t1/a.png]' }] } },
    { type: 'user', isMeta: true, message: { content: '[Image: source: /p/.domek/uploads/t1/b.png]' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'They differ.' }] } },
    { type: 'user', message: { content: [{ type: 'text', text: 'and [Image #5]' }] } },
    { type: 'user', isMeta: true, message: { content: [{ type: 'text', text: '[Image: source: /tmp/clip.png]' }] } },
  ];
  const { events, prompts } = fromClaudeTranscript(lines.map((l) => JSON.stringify(l)).join('\n'));
  assert.deepEqual(prompts, ['compare [Image #3] with [Image #4]', 'and [Image #5]']); // the notes are no prompts
  const users = chatEntries(events).filter((e) => e.role === 'user');
  assert.deepEqual(users[0].images, [
    { n: 3, path: '/p/.domek/uploads/t1/a.png' },
    { n: 4, path: '/p/.domek/uploads/t1/b.png' },
  ]);
  assert.deepEqual(users[1].images, [{ n: 5, path: '/tmp/clip.png' }]); // no imagePasteIds: the numbers in the text
  const parts = plain(kit.imageParts(users[0].text, users[0].images));
  assert.deepEqual(parts.filter((p) => p.image).map((p) => p.path), ['/p/.domek/uploads/t1/a.png', '/p/.domek/uploads/t1/b.png']);
  // a prompt without images has no "images"
  const plainT = fromClaudeTranscript(JSON.stringify({ type: 'user', message: { content: 'hi' } }));
  assert.equal(chatEntries(plainT.events)[0].images, undefined);
});
