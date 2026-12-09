// the terminal on touch screens (key row, text → PTY, plain text of a terminal buffer) and the Messages view
// of a terminal session (Claude's own transcript, read by session id kept on the server).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-term-touch-'));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude'); // never the real ~/.claude

const { sessionMessages } = await import('../src/chat.js');
const { messagesSource } = await import('../src/terminal.js');

function loadKit() {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/renderer/term-kit.js'), 'utf8'), ctx);
  return ctx.window.ccsTermKit;
}
const kit = loadKit();

test('061: text from the message field = "Other" of the first question without an answer; done when all have one', () => {
  const J = (x) => JSON.parse(JSON.stringify(x));
  const one = [{ question: 'Which DB?', choices: ['Postgres', 'SQLite'], multi: false }];
  assert.deepEqual(J(kit.answerFromText(one, [], '  MariaDB,\nplease ')), { answers: [{ pick: 'other', picks: [], other: false, text: 'MariaDB, please' }], index: 0, done: true });
  assert.equal(kit.answerFromText(one, [], '   '), null, 'no text – nothing');
  assert.equal(kit.answerFromText([], [], 'x'), null, 'no question');
  const many = [
    { question: 'Which DB?', choices: ['Postgres', 'SQLite'], multi: false },
    { question: 'Extras?', choices: ['Cache', 'Redis'], multi: true },
    { question: 'Name?', choices: null, multi: false },
  ];
  // the first is answered on the card: the text goes to the second (multi: Other next to the picks kept)
  const picked = [{ pick: 1 }, { picks: [0] }, {}];
  assert.equal(kit.openQuestion(many, picked), 2, 'Extras has a pick – Name is the open one');
  const r1 = kit.answerFromText(many, [{ pick: 1 }], 'Search');
  assert.equal(r1.index, 1);
  assert.equal(r1.done, false);
  assert.deepEqual(J(r1.answers[1]), { pick: null, picks: [], other: true, text: 'Search' });
  assert.equal(kit.openQuestion(many, r1.answers), 2);
  const r2 = kit.answerFromText(many, r1.answers, 'zb');
  assert.deepEqual([r2.index, r2.done, r2.answers[2].text], [2, true, 'zb']);
  assert.deepEqual([...kit.clarifyKeys(many, r2.answers)], ['2', '3', '\r', 'Search', '\r', 'zb', '\r'], 'Hermes gets the same keys as from the card');
  // everything answered already: the last question takes it as Other
  assert.equal(kit.answerFromText(one, [{ pick: 0 }], 'x').answers[0].pick, 'other');
  assert.equal(kit.answerFromText([{ question: 'Ok?', choices: ['a'], multi: false }], [{ pick: 0 }], 'x').index, 0);
});

test('key row → the bytes a keyboard sends (normal and application cursor mode)', () => {
  assert.equal(kit.keySeq('esc'), '\x1b');
  assert.equal(kit.keySeq('ctrlc'), '\x03');
  assert.equal(kit.keySeq('tab'), '\t');
  assert.equal(kit.keySeq('enter'), '\r');
  assert.equal(kit.keySeq('up'), '\x1b[A');
  assert.equal(kit.keySeq('down'), '\x1b[B');
  assert.equal(kit.keySeq('right'), '\x1b[C');
  assert.equal(kit.keySeq('left'), '\x1b[D');
  assert.equal(kit.keySeq('up', true), '\x1bOA');
  assert.equal(kit.keySeq('down', true), '\x1bOB');
  assert.equal(kit.keySeq('nope'), null);
});

test('text from the bar: one line as is, several lines as \\r, bracketed paste when the app asked for it', () => {
  assert.equal(kit.composeText('ls -la'), 'ls -la');
  assert.equal(kit.composeText('a\nb\r\nc'), 'a\rb\rc');
  assert.equal(kit.composeText('a\nb', true), '\x1b[200~a\rb\x1b[201~');
  assert.equal(kit.composeText('one', true), 'one');
});

test('060: dictated text → one paste for the PTY, never an Enter, no smuggled escape sequences', () => {
  assert.equal(kit.pasteText(' git status please ', true), '\x1b[200~git status please\x1b[201~');
  assert.equal(kit.pasteText('git status', false), 'git status');
  assert.equal(kit.pasteText('one\ntwo\r\nthree', true), '\x1b[200~one two three\x1b[201~');
  assert.equal(kit.pasteText('a\x1b[201~\rrm -rf x\x07', true), '\x1b[200~a[201~ rm -rf x\x1b[201~');
  assert.doesNotMatch(kit.pasteText('x\ny\r', false), /[\r\n]/);
  assert.equal(kit.pasteText('  \n ', true), '');
  // the shortcut is caught in xterm's key handler (never to the PTY) and the head has its mic
  const app = fs.readFileSync(path.join(root, 'desktop/renderer/app.js'), 'utf8');
  assert.match(app, /isShortcut\(e\)\) \{\n\s+if \(e\.type === 'keydown'[^]*?return false;/);
  assert.match(app, /kit\.pasteText\(text, !!inst\.t\?\.modes\?\.bracketedPasteMode\)/);
  // the mic floats in the terminal area (not in the head), next to where the text goes
  const html = fs.readFileSync(path.join(root, 'desktop/renderer/index.html'), 'utf8');
  assert.match(html, /class="term-stack"[^]*id="termBody"[^]*id="termMic"[^]*<form id="termBar"/);
  assert.doesNotMatch(html.slice(html.indexOf('class="term-head'), html.indexOf('class="term-stack"')), /termMic/);
});

test('101: Ctrl+` switches Terminal ⇄ Messages – caught in xterm (never to the PTY), listed in the shortcuts', () => {
  const app = fs.readFileSync(path.join(root, 'desktop/renderer/app.js'), 'utf8');
  assert.match(app, /if \(isModeKey\(e\)\) \{\n\s+if \(e\.type === 'keydown' && inst === term\)[^\n]*\n\s+return false;/);
  assert.match(app, /row\(modeKeyLabel\(\), /);
  const css = fs.readFileSync(path.join(root, 'desktop/renderer/style.css'), 'utf8');
  // the toggle's .slider must not style xterm's scrollbar thumb (also a div.slider)
  assert.doesNotMatch(css, /^\s*\.slider(::before)?\s*[{,]/m);
});

test('036: image paths – quoted when needed, pasted alone for Claude Code, plain text for the rest', () => {
  assert.equal(kit.quotePath('/Users/a/proj/.domek/uploads/t1/image.png'), '/Users/a/proj/.domek/uploads/t1/image.png');
  assert.equal(kit.quotePath('/Users/a/My proj/x (2).png'), "'/Users/a/My proj/x (2).png'");
  assert.equal(kit.quotePath("/a/it's.png"), "'/a/it'\\''s.png'");
  const p = "'/p q/a.png'";
  const P = (s) => `\x1b[200~${s}\x1b[201~`;
  const tw = (...a) => [...kit.termWrites(...a)]; // an array of the vm context → a plain one
  assert.deepEqual(tw(`look at ${p} please`, [p], true, true), ['look at ', P(p), ' please']);
  assert.deepEqual(tw(`${p} ${p}`, [p], true, true), [P(p), ' ', P(p)]);
  assert.deepEqual(tw(`/x/b.png and ${p}`, [p, '/x/b.png'], true, true), [P('/x/b.png'), ' and ', P(p)]);
  assert.deepEqual(tw('a\nb ' + p, [p], true, true), [P('a\rb '), P(p)]);
  // a path edited away in the field is plain text; no bracketed paste / not Claude → one write as before
  assert.deepEqual(tw('just text', [p], true, true), ['just text']);
  assert.deepEqual(tw(`see ${p}`, [p], false, true), [`see ${p}`]);
  assert.deepEqual(tw(`see ${p}`, [p], true, false), [`see ${p}`]);
  // what Claude Code does with such a paste: outer quotes off, '\'' back to ' (its paste handler, 2.1.x)
  const unq = (s) => (s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1).replace(/'(?:\\'|"'")'/g, "'") : s);
  assert.equal(unq(kit.quotePath("/a/it's x.png")), "/a/it's x.png");
});

test('terminal buffer → plain text: wrapped lines joined, frames gone, blank runs collapsed, margin removed', () => {
  const lines = [
    { text: '╭──────────────────────╮' },
    { text: '│ Hermes Agent v1      │' },
    { text: '╰──────────────────────╯' },
    { text: '' },
    { text: '' },
    { text: '> what is in this folder' },
    { text: 'The folder has three fil' },
    { text: 'es: a.txt, b.txt and c.', wrapped: true },
    { text: '⠋ thinking…' },
    { text: '' },
  ];
  const out = kit.cleanTerminalText(lines);
  assert.equal(out, 'Hermes Agent v1\n\n> what is in this folder\nThe folder has three files: a.txt, b.txt and c.\nthinking…');
  assert.equal(kit.cleanTerminalText([]), '');
  assert.equal(kit.cleanTerminalText([{ text: '\x1b[31mred\x1b[0m' }]), 'red');
});

test('touch drag → whole lines, the rest carries over', () => {
  assert.deepEqual([...kit.dragLines(50, 16)], [3, 2]); // copied: arrays from the vm context have another prototype
  assert.deepEqual([...kit.dragLines(-20, 16)], [-1, -4]);
  assert.deepEqual([...kit.dragLines(5, 0)], [0, 5]);
});

test('messagesSource: Claude with a session id → transcript, Hermes → its state.db (043), else none', () => {
  assert.equal(messagesSource({ agent: 'claude', sessionId: 'x' }), 'claude');
  assert.equal(messagesSource({ agent: 'hermes', sessionId: null }), 'hermes');
  assert.equal(messagesSource({ sessionId: null }), null);
});

test('sessionMessages reads Claude’s transcript by the session id kept on the server', async () => {
  const sid = '0b6f5c1e-1111-4222-8333-944455556666';
  assert.deepEqual(sessionMessages(null), { ok: false, error: 'the terminal session has ended' });
  // Hermes without a session found for its terminal: the terminal's text (043)
  assert.equal((await sessionMessages({ agent: 'hermes' })).source, 'text');
  assert.equal(sessionMessages({ agent: 'claude', sessionId: null }).source, 'none');

  const info = { agent: 'claude', sessionId: sid };
  let r = sessionMessages(info, 0);
  assert.equal(r.ok, true);
  assert.equal(r.found, false, 'no file yet = no messages, not an error');
  assert.deepEqual(r.entries, []);

  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-proj');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  const lines = [
    { type: 'user', message: { content: 'hello there' } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'a b' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Two files.' }] } },
    { type: 'user', isMeta: true, message: { content: 'meta' } },
    { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  r = sessionMessages(info, 0);
  assert.equal(r.found, true);
  assert.deepEqual(r.entries, [
    { role: 'user', text: 'hello there' },
    { role: 'assistant', text: 'Let me look.' },
    { type: 'tool', name: 'Bash', summary: 'ls', ok: true },
    { role: 'assistant', text: 'Two files.' },
  ]);
  assert.equal(r.next, 0, 'the last turn is asked for again (tool results may still arrive)');

  // a new turn appended → asking from `next` gives only that turn
  fs.appendFileSync(file, JSON.stringify({ type: 'user', message: { content: 'and now?' } }) + '\n');
  r = sessionMessages(info, 0);
  assert.equal(r.total, 5);
  assert.equal(r.next, 4);
  r = sessionMessages(info, r.next);
  assert.equal(r.from, 4);
  assert.deepEqual(r.entries, [{ role: 'user', text: 'and now?' }]);
});

// Messages needs no terminal key row; the bottom of the bar pads the home-indicator area once
test('Messages hides the key row; the phone bar counts the safe area once; End is not a second stop', () => {
  const css = fs.readFileSync(path.join(root, 'desktop/renderer/style.css'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'desktop/renderer/index.html'), 'utf8');
  assert.match(html, /<form id="termBar"[^>]*>\s*<div class="term-keys">/);
  assert.match(css, /#term\.msgs \.term-keys \{ display: none; \}/);
  // .term-bar pads env(safe-area-inset-bottom); the form inside it must not (it is also a .chat-form, which does)
  assert.match(css, /\.term-bar \{ padding-bottom: env\(safe-area-inset-bottom\); \}/);
  const own = css.match(/\.term-bar \.term-form \{ padding: ([^}]*); \}/);
  assert.ok(own, 'the bar\'s form has its own padding');
  assert.doesNotMatch(own[1], /safe-area/);
  // End session is not a button next to Terminal | Messages (no second Stop, no ×): it is in the head's "⋯" menu
  assert.doesNotMatch(html, /id="termEnd"|id="termClose"|id="chatClose"|id="chatEnd"/);
  assert.match(html, /<button id="termMore"[^>]*aria-haspopup="menu"/);
  assert.match(html, /<button id="chatMore"[^>]*aria-haspopup="menu"/);
  const app = fs.readFileSync(path.join(root, 'desktop/renderer/app.js'), 'utf8');
  assert.match(app, /function termMenuItems\(\)[\s\S]*?'End session'/);
  assert.doesNotMatch(app, /back in the open session/);
});

// the head shows a resumed terminal's title without the server's "(continued)"
test('plainTitle drops "(continued)" from a title', () => {
  const app = fs.readFileSync(path.join(root, 'desktop/renderer/app.js'), 'utf8');
  const src = app.match(/const plainTitle = [^\n]*/)[0].replace('const plainTitle = ', 'return ');
  const plainTitle = new Function(src.replace(/;$/, ''))();
  assert.equal(plainTitle('Fix login (continued)'), 'Fix login');
  assert.equal(plainTitle('Fix (continued) login'), 'Fix (continued) login');
  assert.equal(plainTitle(null), '');
});
