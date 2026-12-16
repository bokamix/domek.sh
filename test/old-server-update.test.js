// 224: an update swaps the files under a domek serve 0.3.0 that still runs. Its code cannot be changed any more, so
// these files must work with it: the page's "was updated" screen comes from a path 0.3.0 serves and restarts it through
// the 0.3.0 API; the hook / MCP scripts still start at the paths 0.3.0 wrote into live sessions' settings.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { REPO_ROOT } from './_renderer-src.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-old-server-')));
process.env.CCS_HOME = path.join(tmp, 'home');
process.env.CCS_NO_DISCOVERY = '1';
const approve = await import('../src/guards/approve.js');
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const RENDERER = path.join(REPO_ROOT, 'desktop', 'renderer');
/** The scripts domek serve 0.3.0 answers for (staticFiles() of the tag v0.3.0) – everything else is a 404. Never edit. */
const SERVED_BY_030 = [
  ...['app', 'web-api', 'offline-store', 'diag', 'term-kit', 'gestures', 'viewport', 'viewer', 'tab-scope', 'project-split', 'plain-errors', 'notch-model'],
  ...['timeline', 'whats-new', 'usage', 'assistant', 'msg-out', 'dictation', 'dictation-worklet', 'qr', 'ux-plus', 'icons', 'sw'],
].map((n) => `${n}.js`);
const guardSrc = fs.readFileSync(path.join(RENDERER, 'icons.js'), 'utf8');

test('the screen of a page that cannot start comes from a plain script 0.3.0 serves, before app.js', () => {
  const html = fs.readFileSync(path.join(RENDERER, 'index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const tags = [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => ({ module: /type="module"/.test(m[1]), src: /src="([^"]+)"/.exec(m[1])?.[1] }));
  const guard = tags.find((t) => !t.module && t.src && fs.existsSync(path.join(RENDERER, t.src)) && fs.readFileSync(path.join(RENDERER, t.src), 'utf8').includes("'boot-fail'"));
  assert.ok(guard, 'index.html loads the script with the screen');
  assert.ok(SERVED_BY_030.includes(guard.src), `${guard.src} is not served by 0.3.0`);
  assert.ok(tags.indexOf(guard) < tags.findIndex((t) => t.module), 'before app.js');
  assert.doesNotMatch(guardSrc, /^\s*(import|export)\b/m, 'a plain script');
  // how it tells an old server: a file that exists now and that 0.3.0 does not serve
  const probe = /const PROBE = '([^']+)'/.exec(guardSrc)[1];
  assert.ok(fs.existsSync(path.join(RENDERER, probe)), `${probe} must exist – otherwise every server looks old`);
  assert.ok(!SERVED_BY_030.includes(probe));
});

// ---------- the screen, on a small stand-in for the DOM; its clock runs 100 × faster ----------
const SPEED = 100;
function page({ protocol = 'http:', online = true, server }) {
  const all = [];
  const listeners = {};
  const node = (tag) => {
    const n = { tag, style: {}, attrs: {}, dataset: {}, children: [], textContent: '', setAttribute: (k, v) => (n.attrs[k] = v), removeAttribute() {}, append: (...c) => n.children.push(...c), focus() {} };
    all.push(n);
    return n;
  };
  const p = { reloads: 0, calls: [] };
  const t0 = Date.now();
  const timers = new Set();
  const ctx = {
    document: { title: 'domek.sh', body: node('body'), documentElement: node('html'), createElement: node, createElementNS: (_n, t) => node(t), querySelectorAll: () => [], addEventListener() {} },
    navigator: { onLine: online },
    location: { protocol, reload: () => p.reloads++ },
    localStorage: { getItem: () => null },
    addEventListener: (ev, fn) => (listeners[ev] = fn),
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms / SPEED);
      timers.add(t);
      return t;
    },
    clearTimeout: (t) => clearTimeout(t),
    AbortController,
    Date: { now: () => t0 + (Date.now() - t0) * SPEED },
    fetch: async (url, opts) => {
      const name = url.split('?')[0];
      p.calls.push(name);
      const r = await server(name, opts);
      if (!r) throw new TypeError('Failed to fetch');
      return { status: r.status ?? 200, json: async () => ({ result: r.result }) };
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(guardSrc, ctx);
  const find = (tag) => all.filter((n) => n.tag === tag && n.style.display !== 'none').at(-1);
  return Object.assign(p, {
    fail: () => listeners.error({ target: { tagName: 'SCRIPT', type: 'module' } }),
    title: () => find('h1')?.textContent,
    text: () => all.find((n) => n.tag === 'p')?.textContent,
    command: () => find('code')?.textContent,
    button: () => find('button'),
    close: () => timers.forEach(clearTimeout),
  });
}
async function until(fn, what) {
  for (const end = Date.now() + 8000; ; ) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((ok) => setTimeout(ok, 10));
  }
}
/** A 0.3.0 server: app/*.js is 404; restart() answers restartApp; up: false = gone, 'new' = the new version. */
const oldServer = (restart, codeUpdate = () => null, updated = null) => {
  const s = { up: true };
  s.answer = (name) => {
    if (!s.up) return null;
    if (name === 'app/ctx.js') return { status: s.up === 'new' ? 200 : 404 };
    if (name === 'api/restartApp') return { result: restart() };
    if (name === 'api/snapshot') return { result: { codeUpdate: codeUpdate() } };
    if (name === 'api/updateStatus') return { result: { result: updated } };
    return { status: 404 };
  };
  return s;
};

test('old server: Restart keeps asking until the server has noticed the new code, then the page comes back', async () => {
  let asked = 0;
  const srv = oldServer(() => (++asked < 4 ? { ok: false, error: 'nothing to restart – update first' } : { ok: true, kind: 'respawn' }));
  const p = page({ server: srv.answer });
  p.fail();
  const btn = await until(() => p.button(), 'the screen');
  assert.equal(p.title(), 'domek.sh was updated');
  assert.equal(btn.textContent, 'Restart');
  btn.onclick();
  await until(() => /up to 2 minutes/.test(p.text()), 'the wait is explained');
  assert.equal(p.button().disabled, true);
  await until(() => asked === 4 && /opens by itself/.test(p.text()), 'restarted');
  srv.up = false;
  await new Promise((ok) => setTimeout(ok, 60));
  assert.equal(p.reloads, 0, 'no reload while no server answers');
  srv.up = 'new';
  await until(() => p.reloads, 'back');
  p.close();
});

test('old server started by hand: Restart stops it → the command to start it; it restarted on its own → the page comes back without a click', async () => {
  const srv = oldServer(() => ({ ok: true, kind: 'exit' }));
  const p = page({ server: srv.answer });
  p.fail();
  (await until(() => p.button(), 'the screen')).onclick();
  await until(() => p.command() === 'domek serve', 'the command');
  assert.match(p.text(), /has stopped/);
  assert.equal(p.button(), undefined);
  p.close();

  const own = oldServer(() => assert.fail('not asked'));
  const q = page({ server: own.answer });
  q.fail();
  await until(() => q.button(), 'the screen');
  own.up = 'new';
  await until(() => q.reloads, 'back');
  q.close();
});

test('old server, a phone: not allowed → one sentence what to do on the computer; a restart it may ask for goes on', async () => {
  const local = { ok: false, local: true, error: 'restart it on the computer that runs domek.sh' };
  const p = page({ server: oldServer(() => local, () => ({ restart: { kind: 'exit' } })).answer });
  p.fail();
  (await until(() => p.button(), 'the screen')).onclick();
  await until(() => /on the computer/.test(p.text()), 'the sentence');
  assert.equal(p.command(), 'domek serve');
  p.close();

  // the update was made by this very server: only the computer may restart it – said at once, no waiting
  const own = page({ server: oldServer(() => local, () => null, { ok: true }).answer });
  own.fail();
  (await until(() => own.button(), 'the screen')).onclick();
  await until(() => /on the computer/.test(own.text()), 'the sentence');
  assert.equal(own.calls.filter((c) => c === 'api/restartApp').length, 1);
  own.close();

  // never noticed: gives up after the two checks' time, not before
  const never = page({ server: oldServer(() => local).answer });
  never.fail();
  (await until(() => never.button(), 'the screen')).onclick();
  await until(() => /up to 2 minutes/.test(never.text()), 'waits first');
  await until(() => /on the computer/.test(never.text()), 'the sentence');
  never.close();

  let asked = 0;
  const auto = page({ server: oldServer(() => (++asked < 3 ? local : { ok: true, kind: 'respawn' }), () => (asked < 2 ? null : { restart: { kind: 'respawn' } })).answer });
  auto.fail();
  (await until(() => auto.button(), 'the screen')).onclick();
  await until(() => asked === 3 && /opens by itself/.test(auto.text()), 'restarted');
  auto.close();

  const unit = page({ server: oldServer(() => ({ ok: false, command: 'systemctl --user restart domek' })).answer });
  unit.fail();
  (await until(() => unit.button(), 'the screen')).onclick();
  await until(() => unit.command() === 'systemctl --user restart domek', 'the service command');
  unit.close();
});

test('213 unchanged: a new server, the desktop app and offline offer Reload and never reload by themselves', async () => {
  for (const [o, title] of [
    [{ server: () => ({ status: 200 }) }, 'domek.sh was updated'],
    [{ protocol: 'file:', server: () => assert.fail('no request from file://') }, 'domek.sh was updated'],
    [{ online: false, server: () => assert.fail('no request offline') }, 'You are offline'],
  ]) {
    const p = page(o);
    p.fail();
    const btn = await until(() => p.button(), 'the screen');
    assert.equal(p.title(), title);
    assert.equal(btn.textContent, 'Reload');
    await new Promise((ok) => setTimeout(ok, 80));
    assert.equal(p.reloads, 0);
    btn.onclick();
    await until(() => p.reloads === 1, 'Reload');
    p.close();
  }
});

// ---------- the scripts 0.3.0 wrote into settings files ----------
/** node src/<name> args… with stdin, as Claude Code starts it. */
function start(name, args, stdin) {
  const c = spawn(process.execPath, [path.join(REPO_ROOT, 'src', name), ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CCS_APPROVE_TIMEOUT_MS: '15000' } });
  let out = '';
  let err = '';
  c.stdout.on('data', (d) => (out += d));
  c.stderr.on('data', (d) => (err += d));
  c.stdin.end(stdin);
  return new Promise((ok) => c.on('close', (code) => ok({ code, out, err })));
}

test('src/approve-hook.js: Stop writes the turn, PermissionRequest waits for the page and prints its decision', async () => {
  const key = approve.newTerminalKey();
  approve.writeTerminalHooks(key, { dir: tmp, title: 'T' });
  const done = await start('approve-hook.js', ['--term', key, '--done'], JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: 'All done.' }));
  assert.deepEqual(done, { code: 0, out: '', err: '' });
  assert.equal(approve.readTurn(key).text, 'All done.');
  const asking = start('approve-hook.js', ['--term', key], JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } }));
  const q = await until(() => approve.pendingRequests(key)[0], 'the request');
  approve.decide(key, q.id, 'allow');
  assert.equal(JSON.parse((await asking).out).hookSpecificOutput.decision.behavior, 'allow');
});

test('src/defer-hook.js: the night guard of a run still refuses', async () => {
  const r = await start('defer-hook.js', ['--run', 'r-224', '--root', tmp], JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf ~' }, cwd: tmp }));
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).hookSpecificOutput.permissionDecision, 'deny');
});

test('src/approve-mcp.js and src/io-mcp.js: the MCP servers answer tools/list', async () => {
  const rpc = (id, method, params = {}) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
  const stdin = rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }) + rpc(2, 'tools/list');
  for (const [name, args, tool] of [
    ['approve-mcp.js', ['--chat', 'c-224'], 'approve'],
    ['io-mcp.js', ['--run', 'r-224'], 'submit_output'],
  ]) {
    const r = await start(name, args, stdin);
    const list = r.out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .find((m) => m.id === 2);
    assert.ok(list?.result.tools.some((t) => t.name === tool), `${name}: ${r.err}`);
  }
});
