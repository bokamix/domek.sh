// the Context screen's API – contextStatus(dir | null) in domek serve (token, Origin, registered projects
// only) and the same method in the desktop app, its preload and the web page's shim. A temporary HOME: never the
// real ~/.claude, ~/.hermes or ~/.gemini.
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRendererApp } from './_renderer-src.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-ctx-api-')));
const HOME = path.join(tmp, 'home');
process.env.HOME = HOME;
process.env.CCS_HOME = path.join(tmp, 'zb');
process.env.CCS_NO_DISCOVERY = '1';
process.env.CCS_NO_AUTO_DAEMON = '1';
process.env.CCS_NO_PTY = '1';
process.env.CCS_CLAUDE_BIN = path.join(tmp, 'no-claude');
for (const k of ['CLAUDE_CONFIG_DIR', 'HERMES_HOME']) delete process.env[k];

const SECRET = 'sekret-ctx-api-42';
const w = (p, t = '') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, t));
w(path.join(HOME, '.claude', 'CLAUDE.md'), '# global rules\n');
w(path.join(HOME, '.claude.json'), JSON.stringify({ mcpServers: { mine: { command: 'foo', env: { KEY: SECRET } } } }));
const proj = path.join(HOME, 'code', 'p');
fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
w(path.join(proj, 'CLAUDE.md'), '# rules\n');
w(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://d.example.com/x', headers: { Authorization: `Bearer ${SECRET}` } } } }));
w(path.join(proj, '.agents', 'mcp_config.json'), '{ broken');
// the same skill in the project (Claude) and in Hermes' global folder: the Hermes cell names its global source
for (const d of [path.join(proj, '.claude', 'skills'), path.join(HOME, '.hermes', 'skills')]) w(path.join(d, 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: d\n---\nx\n');
const other = path.join(tmp, 'not-registered');
fs.mkdirSync(other);

const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
saveConfig(proj, { schedules: [] });
registerProject(proj, { approve: true });
const hub = new Hub({ mode: 'serve' }).start();
const TOKEN = 'ctx-token-1234567890';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const open = await startServer({ hub, host: '127.0.0.1', port: 0, token: TOKEN });
after(async () => {
  await open.close();
  hub.stop?.();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const base = `http://127.0.0.1:${open.port}`;
const api = async (name, args = [], headers = AUTH) => {
  const r = await fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(args) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

test('contextStatus(project): the scan of a registered project, no secret values', async () => {
  const r = await api('contextStatus', [proj]);
  assert.equal(r.status, 200);
  const { ok, context } = r.body.result;
  assert.equal(ok, true);
  assert.equal(context.schema, 1);
  assert.equal(context.scope, 'project');
  assert.equal(context.dir, fs.realpathSync(proj));
  assert.equal(context.instructions.agents.claude.state, 'sees');
  assert.equal(context.instructions.agents.antigravity.state, 'no');
  assert.ok(context.mcp.some((m) => m.name === 'docs' && m.scope === 'project'));
  assert.ok(context.warnings.some((x) => x.code === 'parse-error'));
  assert.ok(!JSON.stringify(r.body).includes(SECRET));
  const deploy = context.skills.find((x) => x.name === 'deploy' && x.scope === 'project');
  assert.equal(deploy.agents.hermes.state, 'sees');
  assert.equal(deploy.agents.hermes.source, '~/.hermes/skills (global)');
  assert.ok(!JSON.stringify(context).includes('undefined'));
});

test('contextStatus(null): the global layer of this HOME', async () => {
  const r = await api('contextStatus', [null]);
  const { ok, context } = r.body.result;
  assert.equal(ok, true);
  assert.equal(context.scope, 'global');
  assert.equal(context.dir, null);
  assert.equal(context.home, HOME);
  assert.ok(context.mcp.some((m) => m.name === 'mine'));
  assert.ok(!JSON.stringify(r.body).includes(SECRET));
  assert.equal((await api('contextStatus', [])).body.result.context.scope, 'global');
});

test('contextStatus: an unregistered folder or a non-string is refused; token and Origin are checked', async () => {
  assert.deepEqual((await api('contextStatus', [other])).body.result, { ok: false, error: 'unknown project' });
  assert.equal((await api('contextStatus', [{ x: 1 }])).body.result.ok, false);
  assert.equal((await api('contextStatus', [proj], {})).status, 401);
  assert.equal((await api('contextStatus', [proj], { ...AUTH, Origin: 'http://evil.com' })).status, 403);
});

test('070 M3: contextPlan → contextApply → contextUndo over HTTP; a registered project only', async () => {
  const claude = fs.readFileSync(path.join(proj, 'CLAUDE.md'), 'utf8');
  const st = (await api('contextStatus', [proj])).body.result;
  assert.equal(st.apply.last, null);
  assert.ok(st.apply.codes.includes('move-claude-to-agents'));
  const pl = (await api('contextPlan', [proj, 'move-claude-to-agents', 'AGENTS.md'])).body.result;
  assert.equal(pl.ok, true);
  assert.equal(pl.plan.blocked, null);
  assert.equal(pl.plan.ops, undefined, 'the steps stay on the server');
  assert.ok(!fs.existsSync(path.join(proj, 'AGENTS.md')), 'a preview writes nothing');
  const r = (await api('contextApply', [proj, 'move-claude-to-agents', 'AGENTS.md', { expect: pl.plan.hash }])).body.result;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readFileSync(path.join(proj, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
  assert.equal((await api('contextStatus', [proj])).body.result.apply.last.id, r.id);
  assert.deepEqual((await api('contextApply', [proj, 'move-claude-to-agents', 'AGENTS.md'])).body.result, { ok: true, state: 'unchanged' });
  const u = (await api('contextUndo', [proj, r.id])).body.result;
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(fs.readFileSync(path.join(proj, 'CLAUDE.md'), 'utf8'), claude);
  assert.ok(!fs.existsSync(path.join(proj, 'AGENTS.md')));
  for (const m of ['contextPlan', 'contextApply', 'contextUndo']) {
    assert.deepEqual((await api(m, [other, 'move-claude-to-agents'])).body.result, { ok: false, error: 'unknown project' });
    assert.deepEqual((await api(m, [])).body.result, { ok: false, error: 'unknown project' }, 'a missing folder is not the global layer (only an explicit null)');
    assert.equal((await api(m, [proj, 'x'], {})).status, 401);
    assert.equal((await api(m, [proj, 'x'], { ...AUTH, Origin: 'http://evil.com' })).status, 403);
  }
});

test('070 M4: the global layer over HTTP – preview from anywhere, Apply / Undo only from this machine', async () => {
  const remote = { ...AUTH, 'X-Forwarded-For': '100.64.0.7' }; // tailscale serve / a proxy: the browser is elsewhere
  const pl = (await api('contextPlan', [null, 'shared-global-instructions'], remote)).body.result;
  assert.equal(pl.ok, true, JSON.stringify(pl));
  assert.equal(pl.plan.needsConfirm, true);
  assert.equal(pl.plan.ops, undefined);
  for (const [m, args] of [['contextApply', [null, 'shared-global-instructions', null, { confirm: true }]], ['contextUndo', [null]]]) {
    const r = await api(m, args, remote);
    assert.equal(r.status, 403, m);
    assert.match(r.body.error, /only on the computer/);
  }
  assert.ok(!fs.existsSync(path.join(HOME, '.agents')), 'nothing written from a remote request');
  assert.equal((await api('initial', [], remote)).body.result.web.localRequest, false);
  assert.equal((await api('initial', [])).body.result.web.localRequest, true);
  const before = fs.readFileSync(path.join(HOME, '.claude', 'CLAUDE.md'), 'utf8');
  const no = (await api('contextApply', [null, 'shared-global-instructions', null, { expect: pl.plan.hash }])).body.result;
  assert.equal(no.needsConfirm, true, 'a global change needs confirm');
  const r = (await api('contextApply', [null, 'shared-global-instructions', null, { expect: pl.plan.hash, confirm: true }])).body.result;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readFileSync(path.join(HOME, '.agents', 'AGENTS.md'), 'utf8'), '# global rules\n');
  assert.equal((await api('contextStatus', [null])).body.result.apply.last.id, r.id);
  const u = (await api('contextUndo', [null, r.id])).body.result;
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(fs.readFileSync(path.join(HOME, '.claude', 'CLAUDE.md'), 'utf8'), before);
  assert.ok(!fs.existsSync(path.join(HOME, '.agents')));
});

test('contextStatus is in all four places (serve, desktop main, preload, web page)', () => {
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  assert.match(read('src/server/serve.js'), /contextStatus: async \(dir\) => \(dir == null \|\| known\(dir\)/);
  assert.match(read('desktop/main.js'), /handle\('ccs:contextStatus', async \(_e, dir\) => \(dir == null \|\| known\(dir\)/);
  assert.match(read('desktop/preload.cjs'), /contextStatus: \(dir\) => ipcRenderer\.invoke\('ccs:contextStatus', dir \?\? null\)/);
  assert.match(read('desktop/renderer/web-api.js'), /contextStatus: api\('contextStatus'\)/);
  for (const m of ['contextPlan', 'contextApply', 'contextUndo']) {
    assert.match(read('src/server/serve.js'), new RegExp(`${m}: async \\(dir, [^)]*\\) => \\(dir === null \\|\\| known\\(dir\\)`));
    assert.match(read('desktop/main.js'), new RegExp(`handle\\('ccs:${m}', async \\(_e, dir, [^)]*\\) => \\(dir === null \\|\\| known\\(dir\\)`));
    assert.match(read('desktop/preload.cjs'), new RegExp(`${m}: \\(dir, [^)]*\\) => ipcRenderer\\.invoke\\('ccs:${m}'`));
    assert.match(read('desktop/renderer/web-api.js'), new RegExp(`${m}: api\\('${m}'\\)`));
  }
});

test('the Context window in app.js: its tab, Back on a phone, the entry points, read only', () => {
  const app = readRendererApp(root);
  assert.match(app, /if \(t\.type === 'context'\) return `context:\$\{t\.dir \|\| 'global'\}`/);
  assert.match(app, /\((?:curTab\(\)|cur)\.type === 'task' \|\| (?:curTab\(\)|cur)\.type === 'context'\) && !\$\('detail'\)/); // openLayers
  assert.match(app, /'file', 'diff', 'context'\]\.includes\(t\.type\)/); // restored after a reload
  assert.match(app, /item\('Agent context'/); // the project menu
  assert.match(app, /(?:ctx\.)?openContext\(null\)\)[\s\S]{0,60}I\('robot', 14\),[\s\S]{0,40}'Global context…'/); // Settings → Agents
  assert.match(app, /coming soon/);
  const block = fs.readFileSync(path.join(root, 'desktop/renderer/app/context-apply.js'), 'utf8');
  assert.ok(block.length > 1000);
  // the only writes are Apply and Undo of a previewed fix (no other save / write / set)
  assert.deepEqual([...new Set(block.match(/ccs\.\w+\(/g))].sort(), ['ccs.contextApply(', 'ccs.contextPlan(', 'ccs.contextStatus(', 'ccs.contextUndo(']);
  assert.match(block, /'Undo last change'/);
});
