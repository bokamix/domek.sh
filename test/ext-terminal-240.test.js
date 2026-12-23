// 240 e3: a session started outside domek.sh – Claude Code goes on only with Continue in Terminal (no message field,
// no externalContinue from the page); Hermes Agent keeps its field. The file editor of 231 is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('extViaTerminal: Claude Code, Antigravity, Codex and unknown agents → terminal; Hermes Agent → its field', () => {
  const src = read('desktop/renderer/app/conversation.js');
  const m = /export const extViaTerminal = \(agent\) => (.+);\n/.exec(src);
  assert.ok(m, 'extViaTerminal is defined');
  const info = { claude: { continueAsChat: true }, hermes: { continueAsChat: true }, antigravity: { continueAsChat: false }, codex: { continueAsChat: false } };
  const ctx = { agentKnown: (a) => a in info, agentInfo: (a) => info[a] || info.claude };
  const fn = new Function('ctx', `return (agent) => ${m[1]};`)(ctx);
  assert.deepEqual(['claude', 'hermes', 'antigravity', 'codex', 'mystery'].map(fn), [true, false, true, true, true]);
});

test('the ext view hides the field and the send path refuses a terminal-only session', () => {
  const chat = read('desktop/renderer/app/chat.js');
  assert.match(chat, /const noChat = !!ext && extViaTerminal\(rawAgent\)/);
  assert.match(chat, /\$\('chatForm'\)\.classList\.toggle\('hidden', noChat\)/);
  assert.match(read('desktop/renderer/app/conversation-files.js'), /if \(C\.ext && extViaTerminal\(C\.ext\.agent\)\) return;/);
});

test('231 file editor removed: no writeFile API, no CodeMirror bundle', () => {
  for (const p of ['desktop/renderer/app/file-editor.js', 'src/files/write.js', 'desktop/renderer/vendor/codemirror.js', 'scripts/editor/build.mjs']) assert.equal(fs.existsSync(path.join(root, p)), false, p);
  for (const p of ['desktop/preload.cjs', 'desktop/renderer/web-api.js', 'src/server/serve.js', 'desktop/main.js']) assert.doesNotMatch(read(p), /writeFile:|ccs:writeFile|codemirror/, p);
});
