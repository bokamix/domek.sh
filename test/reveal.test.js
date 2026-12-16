// Reveal / Open in Finder in domek serve – only for a browser on the server machine, only inside the project.
// The real `open` is never run: DOMEK_REVEAL_CMD is a fake script that logs its arguments.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-reveal-')));
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-config');
process.env.HERMES_HOME = path.join(tmp, 'hermes-home');
process.env.CCS_NO_PTY = '1';
process.env.CCS_SKILLS_DIR = path.join(tmp, 'skills');
const log = path.join(tmp, 'reveal.log');
const fake = path.join(tmp, 'fake-open.sh');
fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s|%s\\n' "$1" "$2" >> '${log}'\n`, { mode: 0o755 });
process.env.ZENOBLUE_REVEAL_CMD = fake;

const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
const { isLocalAddress, isLocalRequest } = await import('../src/files/reveal.js');

const proj = path.join(tmp, 'proj');
fs.mkdirSync(path.join(proj, 'sub'), { recursive: true });
fs.mkdirSync(path.join(proj, 'Tool.app'));
fs.writeFileSync(path.join(proj, 'a.txt'), 'a');
fs.mkdirSync(path.join(tmp, 'outside'));
fs.symlinkSync(path.join(tmp, 'outside'), path.join(proj, 'link-out'));
saveConfig(proj, { schedules: [] });
registerProject(proj, { approve: true });
const readLog = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);

test('isLocalAddress: loopback and this machine’s interfaces only', () => {
  assert.equal(isLocalAddress('127.0.0.1'), true);
  assert.equal(isLocalAddress('::1'), true);
  assert.equal(isLocalAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLocalAddress('203.0.113.7'), false); // TEST-NET-3, never an interface
  assert.equal(isLocalAddress(''), false);
  const own = Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal);
  if (own) assert.equal(isLocalAddress(own.address), true);
  // a request: the socket's address decides, a proxy header always means "not local"
  assert.equal(isLocalRequest({ headers: {}, socket: { remoteAddress: '::ffff:127.0.0.1' } }), true);
  assert.equal(isLocalRequest({ headers: {}, socket: { remoteAddress: '100.99.98.97' } }), isLocalAddress('100.99.98.97'));
  assert.equal(isLocalRequest({ headers: {}, socket: { remoteAddress: '203.0.113.7' } }), false);
  assert.equal(isLocalRequest({ headers: { 'x-forwarded-for': '1.2.3.4' }, socket: { remoteAddress: '127.0.0.1' } }), false);
  assert.equal(isLocalRequest({ headers: { 'tailscale-user-login': 'a@b.c' }, socket: { remoteAddress: '127.0.0.1' } }), false);
});

test('HTTP: revealFile – local client OK, proxied/remote 403, outside the project refused; initial().web.local', async () => {
  const hub = new Hub({ mode: 'serve' }).start();
  const TOKEN = 'reveal-token-1234567890';
  const srv = await startServer({ hub, host: '0.0.0.0', port: 0, token: TOKEN });
  try {
    const call = async (host, name, args, extra = {}) => {
      const r = await fetch(`http://${host}:${srv.port}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, ...extra }, body: JSON.stringify(args) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const api = (name, args, extra) => call('127.0.0.1', name, args, extra);

    const init = await api('initial', []);
    assert.equal(init.body.result.web.local, true);
    assert.equal(init.body.result.web.platform, process.platform);
    // a client behind a proxy on this machine (X-Forwarded-For) is not "local"
    assert.equal((await api('initial', [], { 'X-Forwarded-For': '203.0.113.7' })).body.result.web.local, false);

    assert.deepEqual((await api('revealFile', [proj, 'a.txt'])).body.result, { ok: true });
    assert.deepEqual((await api('revealFile', [proj, 'sub'])).body.result, { ok: true });
    assert.deepEqual((await api('revealFile', [proj, ''])).body.result, { ok: true });
    assert.deepEqual((await api('revealFile', [proj, 'Tool.app'])).body.result, { ok: true });
    assert.deepEqual(readLog(), [`reveal|${path.join(proj, 'a.txt')}`, `open|${path.join(proj, 'sub')}`, `open|${proj}`, `reveal|${path.join(proj, 'Tool.app')}`]);

    // outside the project: a symlink out, "..", an absolute path, an unknown project – refused, nothing run
    assert.match((await api('revealFile', [proj, 'link-out'])).body.result.error, /outside/);
    assert.match((await api('revealFile', [proj, '../outside'])).body.result.error, /invalid/);
    assert.match((await api('revealFile', [proj, path.join(tmp, 'outside')])).body.result.error, /invalid/);
    assert.match((await api('revealFile', [path.join(tmp, 'outside'), ''])).body.result.error, /unknown project/);
    assert.match((await api('revealFile', [proj, 'nope.txt'])).body.result.error, /no such/);

    // not this machine (a proxy in between) → 403, nothing run
    const remote = await api('revealFile', [proj, 'a.txt'], { 'X-Forwarded-For': '203.0.113.7' });
    assert.equal(remote.status, 403);
    assert.equal((await api('revealOutput', ['run-x', 'f.txt'], { Forwarded: 'for=203.0.113.7' })).status, 403);
    assert.equal(readLog().length, 4);

    // the same Mac through one of its own interface addresses (LAN / Tailscale IP) is local too
    const own = Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal && i.family === 'IPv4');
    if (own) {
      const r = await call(own.address, 'initial', [], { Origin: `http://${own.address}:${srv.port}` });
      assert.equal(r.status, 200);
      assert.equal(r.body.result.web.local, true);
    }
  } finally {
    await srv.close();
  }
});
