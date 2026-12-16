// "Connect phone" – the pairing addresses come from `tailscale serve` (HTTPS) and never offer a dead
// http://IP:port while the server listens on 127.0.0.1. The real tailscale CLI is never run: CCS_TAILSCALE_BIN points
// at a fake that answers `status --json` / `serve status --json` from files next to it and records `serve --bg`.
import './_agy-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-tailscale-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');

const binDir = path.join(tmp, 'bin');
fs.mkdirSync(binDir);
const FAKE = path.join(binDir, 'tailscale');
// the fake: state in status.json / serve.json next to it; mode file: "" | "needs-enable" (prints the admin URL, waits)
fs.writeFileSync(
  FAKE,
  `#!${process.execPath}
const fs = require('fs'), path = require('path');
const d = __dirname, a = process.argv.slice(2);
const rd = (f, def) => { try { return fs.readFileSync(path.join(d, f), 'utf8'); } catch { return def; } };
fs.appendFileSync(path.join(d, 'calls.log'), a.join(' ') + '\\n');
if (a[0] === 'status') { const s = rd('status.json', null); if (!s) { console.error('failed to connect to local tailscaled'); process.exit(1); } process.stdout.write(s); process.exit(0); }
if (a[0] === 'serve' && a[1] === 'status') { process.stdout.write(rd('serve.json', '{}')); process.exit(0); }
if (a[0] === 'serve' && a[1] === '--bg') {
  if (rd('mode', '') === 'needs-enable') { console.log('Serve is not enabled on your tailnet.\\nTo enable, visit:\\n\\n         https://login.tailscale.com/f/serve?node=abc123\\n'); setInterval(() => {}, 1000); return; }
  const https = (a.find((x) => x.startsWith('--https=')) || '--https=443').slice(8), port = a[a.length - 1];
  const cfg = JSON.parse(rd('serve.json', '{}'));
  cfg.TCP = { ...(cfg.TCP || {}), [https]: { HTTPS: true } };
  cfg.Web = { ...(cfg.Web || {}), ['box.tail1234.ts.net:' + https]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:' + port } } } };
  fs.writeFileSync(path.join(d, 'serve.json'), JSON.stringify(cfg));
  console.log('Available within your tailnet: https://box.tail1234.ts.net/');
  process.exit(0);
}
process.exit(2);
`,
  { mode: 0o755 },
);
const RUNNING = { BackendState: 'Running', Self: { DNSName: 'box.tail1234.ts.net.', TailscaleIPs: ['100.101.102.103'] } };
const put = (f, v) => (v == null ? fs.rmSync(path.join(binDir, f), { force: true }) : fs.writeFileSync(path.join(binDir, f), typeof v === 'string' ? v : JSON.stringify(v)));
const calls = () => (fs.existsSync(path.join(binDir, 'calls.log')) ? fs.readFileSync(path.join(binDir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean) : []);
const reset = ({ status = RUNNING, serve = {}, mode = '' } = {}) => {
  put('status.json', status);
  put('serve.json', serve);
  put('mode', mode);
  put('calls.log', null);
  ts.forgetTailscaleStatus();
};
process.env.CCS_TAILSCALE_BIN = FAKE;

const ts = await import('../src/server/tailscale.js');
const PORT = 2137;
const serveOf = (port, hp = 'box.tail1234.ts.net:443') => ({ TCP: { [hp.split(':')[1]]: { HTTPS: true } }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } });

test('tailscaleBin: the override decides – "none" or a missing path = no Tailscale; else PATH, then the app', () => {
  assert.equal(ts.tailscaleBin({ CCS_TAILSCALE_BIN: 'none', PATH: binDir }), null);
  assert.equal(ts.tailscaleBin({ ZENOBLUE_TAILSCALE_BIN: path.join(tmp, 'nope') }), null);
  assert.equal(ts.tailscaleBin({ ZENOBLUE_TAILSCALE_BIN: FAKE }), FAKE);
  assert.equal(ts.tailscaleBin({ PATH: `${path.join(tmp, 'empty')}${path.delimiter}${binDir}` }), FAKE);
});

test('serveUrlsFor / freeHttpsPort: our handler only, a non-443 port kept, foreground configs read, 443 of another app kept free', () => {
  assert.deepEqual(ts.serveUrlsFor(serveOf(PORT), PORT), ['https://box.tail1234.ts.net/']);
  assert.deepEqual(ts.serveUrlsFor(serveOf(PORT, 'box.tail1234.ts.net:8443'), PORT), ['https://box.tail1234.ts.net:8443/']);
  assert.deepEqual(ts.serveUrlsFor(serveOf(8080), PORT), []);
  assert.deepEqual(ts.serveUrlsFor({}, PORT), []);
  assert.deepEqual(ts.serveUrlsFor({ Foreground: { s1: serveOf(PORT) } }, PORT), ['https://box.tail1234.ts.net/']);
  assert.deepEqual(ts.serveUrlsFor({ Web: { 'b.ts.net:443': { Handlers: { '/': { Proxy: 'http://192.168.1.5:2137' } } } } }, PORT), [], 'not this machine');
  assert.equal(ts.freeHttpsPort({}), 443);
  const both = { TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } } };
  assert.equal(ts.freeHttpsPort(both), 10000);
  assert.deepEqual(ts.serveArgs(PORT), ['serve', '--bg', '2137']);
  assert.equal(ts.serveCmd(PORT, 8443), 'tailscale serve --bg --https=8443 2137');
});

test('pairingInfo on loopback with tailscale serve: the HTTPS address first, no dead http://IP:port', async () => {
  reset({ serve: serveOf(PORT) });
  const info = await ts.pairingInfo({ port: PORT, host: '127.0.0.1', token: 'tok en' });
  assert.equal(info.ok, true);
  assert.equal(info.listen, 'loopback');
  // a single-use pairing code in the links, never the token
  assert.match(info.urls[0].url, /^https:\/\/box\.tail1234\.ts\.net\/\?pair=zbp_[\w-]+$/);
  assert.equal(info.urls[0].url, `https://box.tail1234.ts.net/?pair=${info.pairCode}`);
  assert.ok(info.urls.every((u) => !u.url.includes('tok')));
  assert.equal(info.urls[0].kind, 'https');
  assert.deepEqual(info.urls.map((u) => u.kind), ['https', 'local']);
  assert.equal(info.tailscale.serving, true);
  assert.equal(info.tailscale.dnsName, 'box.tail1234.ts.net');
});

test('pairingInfo on loopback, Tailscale running, no serve: only localhost + the command on a free port', async () => {
  reset({ serve: serveOf(8080) }); // :443 is another local app – must not be replaced
  const info = await ts.pairingInfo({ port: PORT, host: '127.0.0.1', token: 't' });
  assert.deepEqual(info.urls.map((u) => u.kind), ['local']);
  assert.equal(info.tailscale.running, true);
  assert.equal(info.tailscale.serving, false);
  assert.equal(info.tailscaleCmd, 'tailscale serve --bg --https=8443 2137');
});

test('pairingInfo: Tailscale stopped / not installed → states, no network addresses', async () => {
  reset({ status: { BackendState: 'NeedsLogin', Self: {} } });
  let info = await ts.pairingInfo({ port: PORT, host: '127.0.0.1' });
  assert.equal(info.tailscale.installed, true);
  assert.equal(info.tailscale.running, false);
  assert.equal(info.tailscale.state, 'NeedsLogin');
  assert.ok(!calls().some((c) => c.startsWith('serve')), 'serve status not asked when not running');
  reset({ status: null }); // tailscaled not reachable
  info = await ts.pairingInfo({ port: PORT, host: '127.0.0.1' });
  assert.equal(info.tailscale.running, false);
  assert.match(info.tailscale.error, /tailscaled/);
  info = await ts.pairingInfo({ port: PORT, host: '127.0.0.1', env: { CCS_TAILSCALE_BIN: 'none' } });
  assert.equal(info.tailscale.installed, false);
  assert.deepEqual(info.urls.map((u) => u.kind), ['local']);
});

test('pairingInfo on 0.0.0.0 keeps the network addresses (Wi-Fi HTTP only with allowInsecureLan); on one IP only that one', async () => {
  reset({ serve: {} });
  const own = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && (a.family === 'IPv4' || a.family === 4) && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address));
  // 124 (audit A1): plain-HTTP Wi-Fi addresses are opt-in
  const plain = await ts.pairingInfo({ port: PORT, host: '0.0.0.0' });
  assert.equal(plain.listen, 'network');
  assert.ok(!plain.urls.some((u) => u.kind === 'lan'));
  const all = await ts.pairingInfo({ port: PORT, host: '0.0.0.0', allowInsecureLan: true });
  assert.equal(all.listen, 'network');
  if (own) assert.ok(all.urls.some((u) => u.url.startsWith(`http://${own.address}:${PORT}/`)));
  if (own) {
    const one = await ts.pairingInfo({ port: PORT, host: own.address, allowInsecureLan: true });
    assert.deepEqual(one.urls.filter((u) => u.kind !== 'local').map((u) => u.url), [`http://${own.address}:${PORT}/`]);
  }
});

test('enableTailscaleServe: 443 free → `serve --bg <port>`; 443 taken → --https=8443; then the address', async () => {
  reset({ serve: {} });
  let r = await ts.enableTailscaleServe(PORT);
  assert.deepEqual(r, { ok: true, url: 'https://box.tail1234.ts.net/' });
  assert.ok(calls().includes('serve --bg 2137'));
  // already on → nothing run again
  put('calls.log', null);
  r = await ts.enableTailscaleServe(PORT);
  assert.equal(r.ok, true);
  assert.ok(!calls().some((c) => c.startsWith('serve --bg')));

  reset({ serve: serveOf(8080) });
  r = await ts.enableTailscaleServe(PORT);
  assert.deepEqual(r, { ok: true, url: 'https://box.tail1234.ts.net:8443/' });
  assert.ok(calls().includes('serve --bg --https=8443 2137'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(binDir, 'serve.json'), 'utf8')).Web['box.tail1234.ts.net:443'].Handlers['/'].Proxy, 'http://127.0.0.1:8080', 'the other share stays');
});

test('enableTailscaleServe: Serve off on the tailnet → the admin address, the waiting CLI stopped', async () => {
  reset({ serve: {}, mode: 'needs-enable' });
  const t0 = Date.now();
  const r = await ts.enableTailscaleServe(PORT, { timeout: 15000 });
  assert.equal(r.ok, false);
  assert.equal(r.enableUrl, 'https://login.tailscale.com/f/serve?node=abc123');
  assert.equal(r.cmd, 'tailscale serve --bg 2137');
  assert.ok(Date.now() - t0 < 10000, 'did not wait for the timeout');
  reset({ status: { BackendState: 'Stopped' } });
  assert.match((await ts.enableTailscaleServe(PORT)).error, /not connected/);
  assert.match((await ts.enableTailscaleServe(PORT, { env: { CCS_TAILSCALE_BIN: 'none' } })).error, /not installed/);
});

test('HTTP: pairingInfo through zenoblue serve on 127.0.0.1; enableTailscaleServe only from this machine', async () => {
  const { Hub } = await import('../src/core/hub.js');
  const { startServer } = await import('../src/server/serve.js');
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'tailscale-token-1234567890';
  const srv = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN, localSocket: false });
  try {
    reset({ serve: serveOf(srv.port) });
    const api = async (name, extra = {}) => {
      const r = await fetch(`http://127.0.0.1:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...extra }, body: '[]' });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const info = (await api('pairingInfo')).body.result;
    assert.equal(info.urls[0].url, `https://box.tail1234.ts.net/?pair=${info.pairCode}`);
    assert.ok(info.urls.every((u) => !u.url.includes(TOKEN)), '124: the token never goes into a link');
    assert.equal(info.token, TOKEN, 'this machine (no proxy headers) still gets the token for "Copy token"');
    // through a proxy (tailscale serve → a phone): no token in the answer
    const remote = (await api('pairingInfo', { 'X-Forwarded-For': '100.64.0.9' })).body.result;
    assert.equal('token' in remote, false);
    assert.equal(remote.pairCode, null, '127: a phone makes no pairing codes');
    assert.equal(remote.urls[0].url, 'https://box.tail1234.ts.net/');
    // serveAddresses – the same addresses, no code, from anywhere
    const addr = (await api('serveAddresses', { 'X-Forwarded-For': '100.64.0.9' })).body.result;
    assert.deepEqual(addr.urls.map((u) => u.url), ['https://box.tail1234.ts.net/', `http://127.0.0.1:${srv.port}/`]);
    assert.deepEqual(info.urls.map((u) => u.kind), ['https', 'local']);
    // through tailscale serve (a proxy header) → 403, nothing run
    put('calls.log', null);
    assert.equal((await api('enableTailscaleServe', { 'X-Forwarded-For': '100.64.0.9' })).status, 403);
    assert.ok(!calls().some((c) => c.startsWith('serve --bg')));
    assert.deepEqual((await api('enableTailscaleServe')).body.result, { ok: true, url: 'https://box.tail1234.ts.net/' });
  } finally {
    await srv.close();
    hub.stop?.();
  }
});
