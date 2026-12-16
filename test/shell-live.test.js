// the look without a restart – domek serve watches the page's files (a copy of desktop/renderer here): an
// edit → a new shell version → open pages hear "shell" on the WebSocket, index.html and sw.js carry the new version.
// A page that connects later gets the current version at once. Fake `claude`, temporary CCS_HOME.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-shell-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_NO_PTY = '1';
process.env.CCS_NO_UPDATE_CHECK = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
const { watchShell } = await import('../src/sessions/shell-watch.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const renderer = path.join(tmp, 'renderer');
fs.cpSync(path.join(here, '..', 'desktop', 'renderer'), renderer, { recursive: true });

const TOKEN = 'shell-token-1234567890';
const hub = new Hub({ mode: 'serve' }).start();
const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN, localSocket: false, rendererDir: renderer });
after(async () => {
  await srv.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const base = `http://127.0.0.1:${srv.port}`;
const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
const get = async (p) => (await fetch(`${base}${p}`, auth)).text();
const pageVersion = async () => /<meta name="zenobot-shell" content="([0-9a-f]{12})">/.exec(await get('/'))?.[1];
const swVersion = async () => /const CACHE = 'ccs-shell-([0-9a-f]{12})'/.exec(await get('/sw.js'))?.[1];

/** A WebSocket and its "shell" messages; next() waits for the next one (keeps the event loop busy meanwhile). */
async function openWs() {
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}`, Origin: base } });
  const got = [];
  const waiting = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.t !== 'shell') return;
    if (waiting.length) waiting.shift()(m.args[0]);
    else got.push(m.args[0]);
  });
  await new Promise((ok, no) => (ws.once('open', ok), ws.once('error', no)));
  const next = (ms = 10000) =>
    got.length
      ? Promise.resolve(got.shift())
      : new Promise((ok, no) => {
          const keep = setInterval(() => {}, 100);
          const take = (v) => (clearTimeout(t), clearInterval(keep), ok(v));
          const t = setTimeout(() => {
            clearInterval(keep);
            waiting.splice(waiting.indexOf(take), 1); // a later message goes to the next waiter, not to this one
            no(new Error('no shell message'));
          }, ms);
          waiting.push(take);
        });
  return { ws, next };
}

/**
 * Changes a file and waits for the announced version. macOS (FSEvents) may miss a write made right after a watch
 * started, under load – the change is then made again (a real editor saves again too; the page hears the next one).
 */
async function changeAndHear(next, change) {
  for (let i = 0; i < 6; i++) {
    change(i);
    try {
      return await next(i < 5 ? 3000 : 10000);
    } catch {}
  }
  throw new Error('no shell message after 6 changes');
}

test('the page carries its shell version; a WebSocket gets the current one on connect', async () => {
  const v = await pageVersion();
  assert.ok(v);
  assert.equal(await swVersion(), v);
  const { ws, next } = await openWs();
  assert.equal(await next(), v);
  ws.close();
});

test('an edited page file → open pages hear the new version; index.html and sw.js carry it', async () => {
  const v1 = await pageVersion();
  const { ws, next } = await openWs();
  assert.equal(await next(), v1);
  // an editor saves: a new file renamed over the old one
  const css = path.join(renderer, 'style.css');
  const v2 = await changeAndHear(next, (i) => {
    fs.writeFileSync(`${css}.tmp`, `${fs.readFileSync(css, 'utf8')}\n/* 068 test ${i} */\n`);
    fs.renameSync(`${css}.tmp`, css);
  });
  assert.notEqual(v2, v1);
  assert.equal(await pageVersion(), v2);
  assert.equal(await swVersion(), v2);
  assert.match(await get('/style.css'), /068 test/);
  // a file in pwa/ (the service worker itself) counts too
  const sw = path.join(renderer, 'pwa', 'sw.js');
  const v3 = await changeAndHear(next, (i) => fs.appendFileSync(sw, `\n// 068 test ${i}\n`));
  assert.notEqual(v3, v2);
  assert.equal(await swVersion(), v3);
  ws.close();
  // a page that connects later learns the current version right away
  const late = await openWs();
  assert.equal(await late.next(), v3);
  late.ws.close();
});

test('213: a module / style added to app/ and styles/ after start is served at once (200, MIME); unsafe paths are not', async () => {
  const raw = (p) => fetch(`${base}${p}`, auth);
  fs.writeFileSync(path.join(renderer, 'app', 'new-213.js'), 'export const x = 213;\n');
  fs.writeFileSync(path.join(renderer, 'styles', '99-new-213.css'), '.x { color: red; }\n');
  const js = await raw('/app/new-213.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /^text\/javascript/);
  assert.match(await js.text(), /213/);
  const css = await raw('/styles/99-new-213.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  // wrong extension for the folder, sub-folders, dot names, traversal, symlinks, no token
  fs.writeFileSync(path.join(renderer, 'app', 'notes-213.txt'), 'x');
  fs.mkdirSync(path.join(renderer, 'app', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(renderer, 'app', 'sub', 'deep.js'), 'x');
  fs.writeFileSync(path.join(tmp, 'secret-213.js'), 'secret');
  fs.symlinkSync(path.join(tmp, 'secret-213.js'), path.join(renderer, 'app', 'link-213.js'));
  fs.writeFileSync(path.join(renderer, 'app', '.hidden.js'), 'x');
  for (const p of ['/app/notes-213.txt', '/styles/new-213.js', '/app/99-new-213.css', '/app/sub/deep.js', '/app/link-213.js', '/app/.hidden.js', '/app/..%2f..%2fsecret-213.js', '/app/%2e%2e/secret-213.js', '/app/missing-213.js']) {
    const r = await raw(p);
    assert.equal(r.status, 404, p);
    assert.doesNotMatch(await r.text(), /secret/, p);
  }
  assert.equal((await fetch(`${base}/app/new-213.js`)).status, 401);
  // the watcher puts the new file into the shell version too (pages hear "shell" and reload into a working page)
  const { ws, next } = await openWs();
  const v1 = await next();
  const v2 = await changeAndHear(next, (i) => fs.writeFileSync(path.join(renderer, 'app', `added-213-${i}.js`), `export default ${i};\n`));
  assert.notEqual(v2, v1);
  ws.close();
  for (const f of ['new-213.js', 'notes-213.txt', 'link-213.js', '.hidden.js']) fs.rmSync(path.join(renderer, 'app', f));
  fs.rmSync(path.join(renderer, 'styles', '99-new-213.css'));
});

test('watchShell: one call per burst of changes, nothing after close', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'w-'));
  let calls = 0;
  let done;
  const fired = new Promise((ok) => (done = ok));
  const w = watchShell([dir, path.join(dir, 'missing')], () => (calls++, done()), { debounce: 150 });
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  // a burst of writes; repeated (a new burst) only if the watch had not started yet (macOS FSEvents, under load)
  let bursts = 0;
  for (; bursts < 6 && !calls; bursts++) {
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, `f${i}`), `${bursts}:${i}`);
    await Promise.race([fired, sleep(3000)]);
  }
  await sleep(400);
  assert.equal(calls, 1, `bursts: ${bursts}`);
  w.close();
  fs.writeFileSync(path.join(dir, 'after'), 'x');
  await sleep(400);
  assert.equal(calls, 1);
});
