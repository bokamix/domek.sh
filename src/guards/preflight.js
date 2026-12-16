// the check before a run – without calling a model. Two things, nothing else in this stage:
//  (a) the agent is signed in – `claude auth status` (JSON {"loggedIn": …}, exit 0 / 1) run the way the run itself would
//      be run: the task's command, the run's cwd, the cleaned agent environment, from the process that owns the
//      schedule (the daemon / serve) – that is where "Not logged in" shows up while a terminal works (CC #77213);
//  (b) the MCP servers of the project's .mcp.json are Connected – `claude mcp list` (text, not a contract: "name: cmd -
//      ✔ Connected" / "! Needs authentication" / "✗ Failed to connect" / "⏸ Pending approval"), only when .mcp.json
//      names servers (the list starts every server for a health check – seconds).
// Only hard evidence blocks: the CLI says "not logged in", or a server line of .mcp.json says something other than
// Connected. A timeout, an unknown answer, an old claude without `auth status`, a server missing from the list → the run
// starts (and the log says why the check was inconclusive).
//
// The checks take seconds and fire() is synchronous, so the engine warms the cache before a run is due (preflightWarm,
// WARM_AHEAD_MS) and the gate (preflightGate) decides from the cache only; a cold cache lets the run start.
// A blocked run is recorded as status "blocked_config" with one sentence – it does not count toward the auto-pause
// (autostate.js NOT_COUNTED). A sign-in failure is also one agent-level flag (agent-health.json in the domek.sh home) that
// the Inbox shows as one card, instead of a failure in every automation.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { defaultCommand, splitCommand, homeDir } from '../core/registry.js';
import { cleanAgentEnv } from '../agents/agent-env.js';

export const TTL_MS = 15 * 60_000; // a result is used this long
export const REFRESH_AFTER_MS = 5 * 60_000; // the warm-up refreshes a result older than this
export const WARM_AHEAD_MS = 10 * 60_000; // a run due within this is warmed up
const AUTH_TIMEOUT_MS = 15_000;
const MCP_TIMEOUT_MS = 45_000;

const cache = new Map(); // key → { at, result } | { p } while running
/** Tests and "Check for tonight": forget every result. */
export const forgetPreflight = () => cache.clear();

const oneLine = (s, n = 160) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const cleanName = (s) => String(s).replace(/[^\w.@/-]+/g, '').slice(0, 60) || '?';

function run(cmd, args, { cwd, timeout }) {
  const [bin, ...pre] = splitCommand(cmd);
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(bin, [...pre, ...args], { cwd, timeout, env: cleanAgentEnv(), maxBuffer: 1 << 20, encoding: 'utf8' }, (err, stdout, stderr) =>
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, error: err && typeof err.code !== 'number' ? err.code || err.message : null, killed: !!err?.killed, stdout: String(stdout || ''), stderr: String(stderr || '') }),
      );
      child.stdin?.end();
    } catch (e) {
      resolve({ code: -1, error: e.message, stdout: '', stderr: '' });
    }
  });
}

// ---------- (a) sign-in ----------
/** `claude auth status` → true (signed in) | false (the CLI says not signed in) | null (no answer worth trusting). */
export function parseAuthStatus({ code, stdout = '', stderr = '' } = {}) {
  const out = String(stdout);
  const i = out.indexOf('{');
  if (i >= 0) {
    try {
      const j = JSON.parse(out.slice(i, out.lastIndexOf('}') + 1));
      if (typeof j.loggedIn === 'boolean') return j.loggedIn;
    } catch {}
  }
  const text = `${out}\n${stderr}`;
  if (/not (?:logged|signed) in|please run \/login|logged out|invalid api key|oauth token (?:has )?expired/i.test(text)) return false;
  if (code === 0 && /\b(?:logged|signed) in\b/i.test(text)) return true;
  return null;
}

/**
 * Is the agent signed in, asked the way a run asks? → { ok: true|false|null, reason }. Claude Code only (Hermes and
 * Antigravity: null – not checked in this stage). Cached per command and cwd.
 */
export async function checkLogin({ agent = 'claude', command = null, cwd = process.cwd(), force = false } = {}) {
  if (agent !== 'claude') return { ok: null, reason: 'not checked for this agent' };
  const cmd = command || defaultCommand();
  return cached(`login\n${cmd}`, force, async () => {
    const r = await run(cmd, ['auth', 'status'], { cwd, timeout: AUTH_TIMEOUT_MS });
    const ok = parseAuthStatus(r);
    const res =
      ok === false
        ? { ok: false, reason: 'Claude Code is not signed in for unattended runs – sign in again (claude auth login) or, on a server, set a token from claude setup-token' }
        : ok
          ? { ok: true, reason: 'signed in' }
          : { ok: null, reason: r.killed ? 'claude auth status did not answer in time' : r.error ? `claude auth status could not run (${r.error})` : `claude auth status gave no clear answer (exit ${r.code})` };
    setAgentHealth('claude', res);
    return res;
  });
}

// ---------- (b) the project's MCP servers ----------
/** Names of the servers in .mcp.json of a folder ([] when there is none or it does not parse). */
export function projectMcpServers(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
    return j?.mcpServers && typeof j.mcpServers === 'object' ? Object.keys(j.mcpServers) : [];
  } catch {
    return [];
  }
}

/** One status word of a `claude mcp list` line: connected | needs-auth | failed | pending | unknown. */
export function mcpStatusWord(text) {
  const t = String(text || '');
  if (/needs? auth/i.test(t)) return 'needs-auth';
  if (/fail|error|disconnected|not connected/i.test(t)) return 'failed';
  if (/pending/i.test(t)) return 'pending';
  if (/connected/i.test(t)) return 'connected';
  return 'unknown';
}

/** `claude mcp list` → Map(name → { status, text }) for the given names (lines "name: … - ✔ Connected"). */
export function parseMcpList(text, names) {
  const out = new Map();
  const lines = String(text || '').split('\n');
  for (const n of names) {
    const line = lines.find((l) => l.startsWith(`${n}: `));
    if (!line) continue;
    // the status follows the last " - "; without it the line is only a command / URL – not read (a package called
    // "…-error-…" must not block a run)
    const k = line.lastIndexOf(' - ');
    const tail = k >= 0 ? line.slice(k + 3) : '';
    out.set(n, { status: k >= 0 ? mcpStatusWord(tail) : 'unknown', text: oneLine(tail.replace(/^[^\p{L}]+/u, ''), 60) });
  }
  return out;
}

const MCP_WHY = { 'needs-auth': 'needs authentication', failed: 'failed to connect', pending: 'waits for approval' };

/** Are the .mcp.json servers of the project Connected? → { ok: true|false|null, reason, servers } */
export async function checkMcp({ dir, cwd = dir, command = null, agent = 'claude', force = false } = {}) {
  if (agent !== 'claude') return { ok: null, reason: 'not checked for this agent', servers: [] };
  const names = projectMcpServers(cwd).concat(cwd !== dir ? projectMcpServers(dir) : []).filter((n, i, a) => a.indexOf(n) === i);
  if (!names.length) return { ok: true, reason: 'no MCP servers in .mcp.json', servers: [] };
  const cmd = command || defaultCommand();
  return cached(`mcp\n${cmd}\n${cwd}\n${names.join(',')}`, force, async () => {
    const r = await run(cmd, ['mcp', 'list'], { cwd, timeout: MCP_TIMEOUT_MS });
    const found = parseMcpList(r.stdout, names);
    const servers = names.map((n) => ({ name: n, ...(found.get(n) || { status: 'unknown', text: '' }) }));
    const bad = servers.filter((s) => MCP_WHY[s.status]);
    if (bad.length) {
      const what = bad.map((s) => `${cleanName(s.name)} ${MCP_WHY[s.status]}`).join(', ');
      const hint = bad.some((s) => s.status === 'pending') ? 'open claude in the project and approve it' : 'open claude in the project and fix it in /mcp';
      return { ok: false, reason: `MCP server ${what} – ${hint}`, servers };
    }
    if (!found.size) return { ok: null, reason: r.killed ? 'claude mcp list did not answer in time' : 'claude mcp list did not list the servers of .mcp.json', servers };
    return { ok: true, reason: 'MCP servers connected', servers };
  });
}

async function cached(key, force, fn) {
  const c = cache.get(key);
  if (c?.p) return c.p;
  if (!force && c && Date.now() - c.at < REFRESH_AFTER_MS) return c.result;
  const p = fn().then(
    (result) => (cache.set(key, { at: Date.now(), result }), result),
    (e) => {
      const result = { ok: null, reason: `check failed: ${e.message}` };
      cache.set(key, { at: Date.now(), result });
      return result;
    },
  );
  cache.set(key, { ...(c || {}), p });
  return p;
}
const fresh = (key) => {
  const c = cache.get(key);
  return c?.result && Date.now() - c.at < TTL_MS ? c.result : null;
};

// ---------- both, for one task ----------
const taskOf = (projectDir, s) => ({
  agent: s.agent || 'claude',
  command: s.command || defaultCommand(),
  cwd: s.cwd ? path.resolve(projectDir, s.cwd) : projectDir,
});

/** Both checks for a task (fresh answers). → { ok: true|false|null, kind: 'logged-out'|'mcp'|null, reason } */
export async function preflight(projectDir, s, { force = false } = {}) {
  const t = taskOf(projectDir, s);
  const login = await checkLogin({ ...t, force });
  if (login.ok === false) return { ok: false, kind: 'logged-out', reason: login.reason };
  const mcp = await checkMcp({ dir: projectDir, ...t, force });
  if (mcp.ok === false) return { ok: false, kind: 'mcp', reason: mcp.reason };
  return { ok: login.ok && mcp.ok ? true : null, kind: null, reason: login.ok ? mcp.reason : login.reason };
}

/** The cached answers of a task (fresh only): { login, mcp, needsMcp } – null where there is none. */
function cachedOf(projectDir, s) {
  const t = taskOf(projectDir, s);
  const login = fresh(`login\n${t.command}`);
  const names = projectMcpServers(t.cwd).concat(t.cwd !== projectDir ? projectMcpServers(projectDir) : []).filter((n, i, a) => a.indexOf(n) === i);
  const mcp = names.length ? fresh(`mcp\n${t.command}\n${t.cwd}\n${names.join(',')}`) : null;
  return { agent: t.agent, login, mcp, needsMcp: names.length > 0 };
}

/** From the cache only: the blocking answer for a task, or null (passed, not checked, or too old). */
export function cachedBlock(projectDir, s) {
  const c = cachedOf(projectDir, s);
  if (c.agent !== 'claude') return null;
  if (c.login?.ok === false) return { kind: 'logged-out', reason: c.login.reason };
  return c.mcp?.ok === false ? { kind: 'mcp', reason: c.mcp.reason } : null;
}

/**
 * A waiting catch-up (engine.pendingCatchUp): after a sleep the answers are cold – ask first and wait for them (up
 * to a minute, then go on with what there is). p: the pendingCatchUp entry (persisted with the state). → ready?
 */
export function preflightReady(engine, s, p) {
  try {
    const c = cachedOf(engine.projectDir, s);
    if (c.agent !== 'claude' || (c.login && (!c.needsMcp || c.mcp))) return true;
    if (p.preflightAsked) return Date.now() - Date.parse(p.preflightAsked) > 60_000;
    p.preflightAsked = new Date().toISOString();
    preflight(engine.projectDir, s).catch(() => {});
    engine.log(`[${s.name}] catch-up: checking the sign-in${c.needsMcp ? ' and the MCP servers' : ''} first`);
    return false;
  } catch {
    return true;
  }
}

// ---------- the engine's two hooks ----------
const GATED = new Set(['schedule', 'catch-up']);

/**
 * Warm-up (every tick, per task): a scheduled run due within WARM_AHEAD_MS (or a waiting catch-up) gets its checks
 * refreshed in the background, so the gate has an answer when it fires. Never throws.
 */
export function preflightWarm(engine, s, st, now = new Date()) {
  try {
    if (!s.enabled || s.error || (s.agent && s.agent !== 'claude')) return;
    const next = engine.nextRunOf(s, now);
    if (!st?.pendingCatchUp && !(next && next - now <= WARM_AHEAD_MS)) return;
    const c = cachedOf(engine.projectDir, s);
    if (c.login && Date.now() - (cache.get(`login\n${taskOf(engine.projectDir, s).command}`)?.at || 0) < REFRESH_AFTER_MS && (!c.needsMcp || c.mcp)) return; // fresh enough – no log every tick
    preflight(engine.projectDir, s).then(
      (r) => r.ok == null && engine.log(`[${s.name}] check before the run inconclusive: ${r.reason}`),
      () => {},
    );
  } catch {}
}

/**
 * The gate at the top of fire(): a scheduled run or a catch-up whose fresh checks failed is not started – recorded as
 * "blocked_config" with the reason. → null (go on) | { run: null, done, blocked } (fire returns it). Manual runs and
 * webhooks are not gated (the user sees their result at once; a webhook caller needs a run).
 */
export function preflightGate(engine, s, trigger, scheduledFor, extra = null) {
  if (!GATED.has(trigger)) return null;
  const b = cachedBlock(engine.projectDir, s);
  if (!b) return null;
  engine.recordMeta(s, 'blocked_config', scheduledFor || new Date(), { ...(extra || {}), trigger, error: b.reason, preflight: b.kind });
  return { run: null, done: Promise.resolve(null), blocked: b };
}

// ---------- the agent-level flag (one status, one Inbox card) ----------
const healthFile = () => path.join(homeDir(), 'agent-health.json');
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
/** { claude: { loggedOut: true, since, checkedAt, reason } } – only agents that need the user are in it. */
export function agentHealth() {
  try {
    const j = JSON.parse(fs.readFileSync(healthFile(), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}
function setAgentHealth(agent, res) {
  if (res.ok == null) return;
  try {
    const all = agentHealth();
    const now = new Date().toISOString();
    const prev = all[agent];
    if (res.ok === false) all[agent] = { loggedOut: true, since: prev?.since || now, checkedAt: now, reason: res.reason, pid: process.pid };
    // signed in: only the process that saw it signed out (or a successor, when that one is gone) clears it – the app
    // may be signed in while the daemon that runs the schedules is not (CC #77213)
    else if (prev && (!prev.pid || prev.pid === process.pid || !alive(prev.pid))) delete all[agent];
    else return;
    const f = healthFile();
    fs.writeFileSync(`${f}.${process.pid}.tmp`, JSON.stringify(all, null, 2) + '\n');
    fs.renameSync(`${f}.${process.pid}.tmp`, f);
  } catch {}
}

/**
 * "Check for tonight" (Agents): the sign-in of every agent and the MCP servers of every project with Claude
 * automations, asked now (no cache). dirs: the projects to look at; schedulesOf(dir) → their tasks.
 * → { at, agents: [{ id, ok, reason }], projects: [{ dir, ok, reason, servers }] }
 */
export async function checkTonight({ dirs = [], schedulesOf = () => [] } = {}) {
  const login = await checkLogin({ agent: 'claude', force: true });
  const projects = [];
  for (const dir of dirs) {
    const tasks = (schedulesOf(dir) || []).filter((s) => s.enabled !== false && (!s.agent || s.agent === 'claude'));
    if (!tasks.length) continue;
    const seen = new Set();
    for (const s of tasks) {
      const t = taskOf(dir, s);
      const key = `${t.command}\n${t.cwd}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!projectMcpServers(t.cwd).length && !projectMcpServers(dir).length) continue;
      const m = await checkMcp({ dir, ...t, force: true });
      projects.push({ dir, project: path.basename(dir), ok: m.ok, reason: m.reason, servers: m.servers });
    }
  }
  // signed in here, but the process that runs the schedules (another pid) said signed out – it asks again before the
  // next run; the answer says so instead of "ready"
  const flag = agentHealth().claude;
  const other = login.ok && flag?.loggedOut && flag.pid !== process.pid ? { pid: flag.pid, checkedAt: flag.checkedAt } : null;
  return { at: new Date().toISOString(), by: process.pid, agents: [{ id: 'claude', ok: other ? null : login.ok, reason: other ? 'signed in here, but the background process that runs the automations said signed out – it asks again before the next run' : login.reason, other }], projects };
}
