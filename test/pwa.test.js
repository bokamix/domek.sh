// domek serve as a PWA (013): manifest, icons and the service worker are public and data-free, the page carries the
// PWA tags, the API still needs the token, and requests through `tailscale serve` (Host = *.ts.net, Origin =
// https://*.ts.net) pass the Origin check while a foreign Origin does not. Fake `claude`, temporary CCS_HOME.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import WebSocket from 'ws';
import { readRendererCss } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-pwa-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CLAUDE_CONFIG_DIR ||= path.join(tmp, 'claude-config'); // never the real ~/.claude (external sessions)
process.env.HERMES_HOME = path.join(tmp, 'hermes-home'); // never the real ~/.hermes
process.env.CCS_NO_PTY = '1';
process.env.CCS_NO_UPDATE_CHECK = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const { Hub } = await import('../src/core/hub.js');
const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { startServer, originOk, CSP, PUBLIC_FILES } = await import('../src/server/serve.js');

const proj = path.join(tmp, 'secret-project-name');
fs.mkdirSync(proj);
saveConfig(proj, { schedules: [{ id: 'a', name: 'Task A', schedule: 'daily 9:00', prompt: 'say a', verify: false }] });
registerProject(proj, { approve: true });

const TOKEN = 'pwa-token-1234567890';
const hub = new Hub({ mode: 'serve' }).start();
const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
after(async () => {
  await srv.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const base = `http://127.0.0.1:${srv.port}`;

/** Raw request with any Host header (fetch does not allow setting Host). */
function raw(method, p, headers = {}, body = null) {
  return new Promise((ok, no) => {
    const req = http.request({ host: '127.0.0.1', port: srv.port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', no);
    if (body) req.write(body);
    req.end();
  });
}

test('manifest and icons: served without the token, right types, CSP, no data; sw.js with the token', async () => {
  const m = await fetch(`${base}/manifest.webmanifest`);
  assert.equal(m.status, 200);
  assert.match(m.headers.get('content-type'), /^application\/manifest\+json/);
  assert.equal(m.headers.get('content-security-policy'), CSP);
  assert.equal(m.headers.get('x-content-type-options'), 'nosniff');
  const text = await m.text();
  const man = JSON.parse(text);
  assert.equal(man.display, 'standalone');
  assert.equal(man.start_url, './'); // no token in the start address
  assert.ok(man.icons.some((i) => i.sizes === '192x192'));
  assert.ok(man.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
  for (const i of man.icons) assert.ok(Object.hasOwn(PUBLIC_FILES, `/${i.src}`), i.src);

  for (const p of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png', '/icons/favicon.png']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get('content-type'), 'image/png', p);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.equal(buf.subarray(1, 4).toString(), 'PNG', p);
  }

  // the service worker script is fetched with cookies: it stays behind the token
  assert.equal((await fetch(`${base}/sw.js`)).status, 401);
  assert.ok(!Object.hasOwn(PUBLIC_FILES, '/sw.js'));
  const sw = await fetch(`${base}/sw.js`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get('content-type'), /^text\/javascript/);
  const code = await sw.text();
  assert.doesNotMatch(code, /__VERSION__/);
  assert.match(code, /const CACHE = 'ccs-shell-[0-9a-f]{12}'/);

  // nothing of the user's data or the token in the public files
  for (const s of [text, code]) {
    assert.ok(!s.includes(TOKEN));
    assert.ok(!s.includes('secret-project-name'));
    assert.ok(!s.includes(os.homedir()));
  }
  // the CSP lets the page load the manifest and the worker
  assert.match(CSP, /manifest-src 'self'/);
  assert.match(CSP, /worker-src 'self'/);
});

test('the app page and the API still need the token; the page carries the PWA tags', async () => {
  const noTok = await fetch(`${base}/`);
  assert.equal(noTok.status, 401);
  const login = await noTok.text();
  assert.match(login, /token needed/);
  assert.match(login, /<link rel="manifest" href="manifest.webmanifest">/); // installable from the login page too
  assert.match(login, /viewport-fit=cover/);
  assert.equal((await fetch(`${base}/app.js`)).status, 401);
  const api = await fetch(`${base}/api/snapshot`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[]' });
  assert.equal(api.status, 401);

  const page = await fetch(`${base}/`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<link rel="manifest" href="manifest.webmanifest">/);
  assert.match(html, /<link rel="apple-touch-icon" href="icons\/apple-touch-icon.png">/);
  assert.match(html, /apple-mobile-web-app-capable/);
  assert.match(html, /name="theme-color"/);
  assert.match(html, /name="viewport"/);
  // the desktop app's file on disk has none of it (Electron loads index.html directly)
  const onDisk = fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(onDisk, /rel="manifest"/);

  // a wrong ?token= still gets the 401 page, the right one a per-device session cookie (30 days)
  assert.equal((await fetch(`${base}/?token=wrong-token-123456`)).status, 401);
  const ok = await fetch(`${base}/?token=${TOKEN}`);
  assert.equal(ok.status, 200);
  const sc = ok.headers.get('set-cookie');
  assert.match(sc, /HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000/);
  assert.ok(!sc.includes(TOKEN), 'master token must not be stored directly in the cookie');
});

test('no zoom on a phone (038): viewport without scaling on every page, no pinch-zoom in CSS, the pinch check', async () => {
  const noScale = (html) => {
    const m = html.match(/<meta name="viewport" content="([^"]*)"/);
    assert.ok(m, 'viewport meta');
    assert.match(m[1], /maximum-scale=1\b/);
    assert.match(m[1], /user-scalable=no/);
    return m[1];
  };
  const login = noScale(await (await fetch(`${base}/`)).text());
  assert.match(login, /viewport-fit=cover/);
  assert.match(login, /interactive-widget=resizes-content/);
  const app = noScale(await (await fetch(`${base}/`, { headers: { Authorization: `Bearer ${TOKEN}` } })).text());
  assert.match(app, /viewport-fit=cover/);
  assert.match(app, /interactive-widget=resizes-content/);
  // the "Signed in" page after ?token= (a redirect page of its own)
  const signedHtml = await (await fetch(`${base}/?token=${TOKEN}`)).text();
  assert.match(signedHtml, /Signed in/);
  noScale(signedHtml);
  noScale(fs.readFileSync(new URL('../desktop/renderer/index.html', import.meta.url), 'utf8'));

  const css = readRendererCss();
  assert.doesNotMatch(css, /pinch-zoom/);
  assert.match(css, /html, body \{ touch-action: pan-x pan-y; \}/);

  const vm = await import('node:vm');
  const ctx = {};
  vm.runInNewContext(fs.readFileSync(new URL('../desktop/renderer/viewport.js', import.meta.url), 'utf8'), ctx);
  const { zoomTouch } = ctx.zbViewport;
  assert.equal(zoomTouch({ touches: 1 }), false); // a scroll or a swipe (017) stays
  assert.equal(zoomTouch({ touches: 1, scale: 1 }), false);
  assert.equal(zoomTouch({ touches: 2 }), true);
  assert.equal(zoomTouch({ touches: 1, scale: 1.4 }), true); // iOS reports the pinch scale on touchmove
  assert.equal(zoomTouch({ touches: 2, inTerminal: true }), false); // the terminal handles its own touches
});

test('through tailscale serve: Host *.ts.net + Origin https://*.ts.net passes, a foreign Origin does not', async () => {
  const host = 'box.tail1234.ts.net'; // tailscale serve keeps the browser's Host (443 → no port)
  assert.equal(originOk({ headers: { host, origin: `https://${host}` } }), true);
  assert.equal(originOk({ headers: { host, origin: 'https://evil.example' } }), false);
  assert.equal(originOk({ headers: { host, origin: `https://other.tail1234.ts.net` } }), false);
  assert.equal(originOk({ headers: { host, origin: `https://${host}:8443` } }), false);

  const body = '[]';
  const common = { host, 'content-type': 'application/json', 'x-forwarded-host': host, 'x-forwarded-proto': 'https', 'x-forwarded-for': '100.101.1.2' };
  const good = await raw('POST', '/api/snapshot', { ...common, origin: `https://${host}`, cookie: `ccs_token_${srv.port}=${TOKEN}` }, body);
  assert.equal(good.status, 200);
  assert.ok(Array.isArray(JSON.parse(good.body).result.projects));
  const evil = await raw('POST', '/api/snapshot', { ...common, origin: 'https://evil.example', cookie: `ccs_token_${srv.port}=${TOKEN}` }, body);
  assert.equal(evil.status, 403);
  const noTok = await raw('POST', '/api/snapshot', { ...common, origin: `https://${host}` }, body);
  assert.equal(noTok.status, 401);

  // the WebSocket the same way
  const wsTry = (origin) =>
    new Promise((ok) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { headers: { host, origin, cookie: `ccs_token_${srv.port}=${TOKEN}` } });
      ws.on('open', () => (ws.close(), ok('open')));
      ws.on('unexpected-response', (_req, res) => ok(res.statusCode));
      ws.on('error', () => ok('error'));
    });
  assert.equal(await wsTry(`https://${host}`), 'open');
  assert.equal(await wsTry('https://evil.example'), 403);
});
