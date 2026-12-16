// files an agent linked in Messages – the path parser (viewer.js, shared by the page and the server) and the
// server's rules (src/linked-files.js): only paths linked in the session, no '..', no symlinks, the blocklist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { extractLinkedPaths, resolveLinked, linkedInfo, linkedRaw, isSensitive, sessionLinks, sessionRef, expandPath, SVG_CSP } from '../src/files/linked-files.js';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/viewer.js', import.meta.url), 'utf8'), ctx);
const view = ctx.window.zbView;

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-linked-')));
const brain = path.join(tmp, 'brain', 'abc', 'scratch', 'domek-logos');
fs.mkdirSync(brain, { recursive: true });
const png = path.join(brain, 'preview.png');
fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
fs.writeFileSync(path.join(brain, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
fs.writeFileSync(path.join(brain, 'index.html'), '<h1>Hi</h1><script>alert(1)</script>');
fs.writeFileSync(path.join(brain, 'secret-other.png'), 'x');
fs.writeFileSync(path.join(tmp, 'outside.txt'), 'outside');
fs.mkdirSync(path.join(tmp, '.ssh'));
fs.writeFileSync(path.join(tmp, '.ssh', 'id_rsa'), 'PRIVATE');
fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(brain, 'link.txt'));
fs.symlinkSync(path.join(tmp, '.ssh'), path.join(brain, 'keys'));
fs.writeFileSync(path.join(brain, 'with space.png'), 'x');

test('viewer.js filePathOf / linkedPaths: markdown file:// links, URL-encoded, bare paths, ~/, code spans', () => {
  const text = [
    `Logos: [preview.png](file://${png}) and ![svg](file://${brain}/logo.svg)`,
    `- page: [index](file://${brain.replace(/ /g, '%20')}/index.html).`,
    'Encoded: [x](file:///Users/me/My%20Logos/a%20b.png) and <file:///Users/me/q.png>',
    'Bare /Users/me/out/chart.png, then `~/Desktop/plan.md:12` and ~/notes/todo.txt.',
    'A web link https://example.com/a/b.png stays a web link; relative src/app.js is not a file link.',
    '```\n/Users/me/in-code-block.png\n```',
    'Dots: [x](file:///Users/me/../etc/passwd) /Users/me/./x.png',
  ].join('\n');
  const ps = [...view.linkedPaths(text)];
  assert.deepEqual(ps, [png, `${brain}/logo.svg`, `${brain}/index.html`, '/Users/me/My Logos/a b.png', '/Users/me/q.png', '/Users/me/out/chart.png', '~/Desktop/plan.md', '~/notes/todo.txt']);
  // the inline part: a link with the text as written, an image link marked
  const parts = view.mdInline(`see [preview.png](file://${png})`);
  assert.deepEqual({ ...parts[1] }, { t: 'file', text: 'preview.png', path: png });
  assert.equal(view.mdInline('![p](file:///a/b.png)')[0].img, true);
  assert.equal(view.filePathOf('/a/b/'), null);
  assert.equal(view.filePathOf('file:///a/%2e%2e/b.png'), null, 'an encoded .. is refused too');
  assert.equal(view.filePathOf('file:///a/b%ZZ.png'), null);
  assert.equal(view.filePathOf('<file:///a/my file.png>'), '/a/my file.png');
  // http(s) links still work as before
  assert.deepEqual({ ...view.mdInline('[x](https://a.b/c)')[0] }, { t: 'a', text: 'x', href: 'https://a.b/c' });
});

test('extractLinkedPaths: absolute, ~ expanded, only from the given texts', () => {
  const set = extractLinkedPaths([`[a](file://${png})`, 'and ~/x/y.png']);
  assert.ok(set.has(png));
  assert.ok(set.has(path.join(os.homedir(), 'x/y.png')));
  assert.equal(expandPath('/a/../b'), null);
  assert.equal(expandPath('rel/a.png'), null);
});

test('resolveLinked: a linked file is served, anything not linked in the session is refused', () => {
  const links = extractLinkedPaths([`[preview.png](file://${png}) [svg](file://${brain}/logo.svg) [l](file://${brain}/link.txt) [k](file://${brain}/keys/id_rsa) [s](file://${brain.replace(/ /g, '%20')}/with%20space.png)`]);
  assert.equal(resolveLinked(links, png).ok, true);
  assert.equal(resolveLinked(links, `${brain}/with space.png`).ok, true);
  const other = resolveLinked(links, path.join(tmp, 'outside.txt'));
  assert.equal(other.ok, false);
  assert.match(other.error, /not linked/);
  // a prefix / sibling is not a mention
  assert.equal(resolveLinked(links, `${png}.bak`).ok, false);
  // '..' – refused before anything else, even when it would land on a linked file
  assert.match(resolveLinked(links, `${brain}/../domek-logos/preview.png`).error, /invalid path/);
  assert.match(resolveLinked(links, 'relative/preview.png').error, /invalid path/);
  // a linked symlink pointing outside: refused
  assert.match(resolveLinked(links, `${brain}/link.txt`).error, /symlink/);
  // a linked path through a symlinked folder into .ssh: the blocklist on the real path (and the name)
  assert.match(resolveLinked(links, `${brain}/keys/id_rsa`).error, /sensitive/);
  assert.equal(resolveLinked(null, png).ok, false);
});

test('isSensitive: .ssh, .gnupg, .env*, *.pem, *key*', () => {
  for (const p of ['/u/.ssh/config', '/u/.gnupg/x', '/p/.env', '/p/.env.local', '/p/cert.pem', '/p/api-key.txt', '/p/KEYS.json', '/u/.aws/credentials'])
    assert.equal(isSensitive(p), true, p);
  for (const p of ['/u/a/preview.png', '/u/brain/x/index.html', '/u/env/notes.md']) assert.equal(isSensitive(p), false, p);
  // the app's data folder (any of its names), the GitHub CLI's login, and a data folder moved with DOMEK_HOME / CCS_HOME
  for (const p of ['/u/.domek/config.json', '/u/.domek/serve-x/a.png', '/u/.zenoblue/state.json', '/u/.cc-scheduler/x.txt', '/u/.config/gh/hosts.yml', '/u/.config/gh/config.yml'])
    assert.equal(isSensitive(p), true, p);
  for (const p of ['/u/.config/ghostty/config', '/u/gh/notes.md', '/u/domek/notes.md']) assert.equal(isSensitive(p), false, p);
  const prev = process.env.CCS_HOME;
  process.env.CCS_HOME = path.join(tmp, 'datahome');
  try {
    assert.equal(isSensitive(path.join(tmp, 'datahome', 'approvals', 'a.json')), true);
    assert.equal(isSensitive(path.join(tmp, 'datahome')), true);
    assert.equal(isSensitive(path.join(tmp, 'datahome-other', 'a.png')), false);
    assert.equal(isSensitive(png), false);
  } finally {
    if (prev === undefined) delete process.env.CCS_HOME;
    else process.env.CCS_HOME = prev;
  }
  const links = extractLinkedPaths([`[e](file://${tmp}/.env)`]);
  fs.writeFileSync(path.join(tmp, '.env'), 'A=1');
  assert.match(resolveLinked(links, `${tmp}/.env`).error, /sensitive/);
});

test('linkedInfo / linkedRaw: kinds, SVG with the sandbox CSP, HTML only as text or a download', () => {
  const links = extractLinkedPaths([`[p](file://${png}) [s](file://${brain}/logo.svg) [h](file://${brain}/index.html)`]);
  assert.equal(linkedInfo(links, png).kind, 'image');
  const svg = linkedRaw(links, `${brain}/logo.svg`);
  assert.equal(svg.type, 'image/svg+xml');
  assert.equal(svg.csp, SVG_CSP);
  assert.match(SVG_CSP, /sandbox/);
  const hi = linkedInfo(links, `${brain}/index.html`);
  assert.equal(hi.kind, 'html');
  assert.match(hi.content, /<h1>Hi<\/h1>/);
  const hr = linkedRaw(links, `${brain}/index.html`);
  assert.equal(hr.type, 'application/octet-stream');
  assert.equal(hr.inline, false);
  assert.equal(linkedRaw(links, png, { download: true }).inline, false);
  assert.equal(linkedInfo(links, `${brain}/nope.png`).ok, false);
});

test('a project file needs no mention (Files panel rules), but not outside the project', () => {
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(proj, 'out'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'out', 'a.png'), 'x');
  assert.equal(resolveLinked(new Set(), path.join(proj, 'out', 'a.png'), { dir: proj }).inProject, true);
  assert.equal(resolveLinked(new Set(), path.join(tmp, 'outside.txt'), { dir: proj }).ok, false);
});

test('sessionLinks: assistant messages only, cached per session', async () => {
  let loads = 0;
  const entries = [
    { role: 'user', text: `[u](file://${tmp}/outside.txt)` },
    { role: 'assistant', text: `[p](file://${png})` },
    { type: 'tool', name: 'Bash', text: `cat ${tmp}/outside.txt` },
  ];
  const load = () => (loads++, { ok: true, entries });
  const set = await sessionLinks('k1', load);
  assert.ok(set.has(png));
  assert.equal(set.has(path.join(tmp, 'outside.txt')), false, 'a user message is not the agent linking a file');
  await sessionLinks('k1', load);
  assert.equal(loads, 1);
  assert.deepEqual(sessionRef({ kind: 'chat', dir: '/p', id: 'c1' }), { kind: 'chat', dir: '/p', id: 'c1' });
  assert.equal(sessionRef({ kind: 'nope' }), null);
});

test('sessionLinks: a path missing from the cached set is read again (a message that just came in)', async () => {
  const entries = [{ role: 'assistant', text: 'nothing yet' }];
  const load = () => ({ ok: true, entries });
  const first = await sessionLinks('k-fresh', load);
  assert.equal(first.has(png), false);
  entries.push({ role: 'assistant', text: `[p](file://${png})` });
  await new Promise((r) => setTimeout(r, 300)); // older than LINK_FRESH, well inside LINK_TTL
  const again = await sessionLinks('k-fresh', load, { want: png });
  assert.equal(again.has(png), true);
});

test('Antigravity: a PLANNER_RESPONSE with file:// links → assistant entries → allowed paths', async () => {
  const live = await import('../src/agents/antigravity-live.js');
  const { chatEntries } = await import('../src/sessions/chat.js');
  const t = live.fromAntigravitySteps([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'make a logo' },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', content: `Done: [preview.png](file://${png}) and [logo.svg](file://${brain}/logo.svg)` },
  ]);
  const set = await sessionLinks('k-agy', () => ({ ok: true, entries: chatEntries(t.events) }));
  assert.ok(set.has(png));
  assert.ok(set.has(`${brain}/logo.svg`));
  assert.equal(resolveLinked(set, png).ok, true);
});
