// The agents domek.sh can drive: is each one installed (path, version), signed in, and how to install /
// sign in with its OFFICIAL tools – shown first, run only in a visible terminal (never silently), or copied by hand.
//
// AGENT_SETUP is the one table of agents: a new agent (052: Google Antigravity, `agy`) adds one entry here.
//
// Every check is cheap and never calls a model: PATH lookups, the agent's own config / credential files, environment
// variables, and `<bin> --version` (only for the Agents screen, with a timeout and a cache).
//
// Sources (checked 2026-12-04):
// - Claude Code install: https://code.claude.com/docs/en/setup – `curl -fsSL https://claude.ai/install.sh | bash`
//   (launcher ~/.local/bin/claude).
// - Claude Code sign-in: https://code.claude.com/docs/en/authentication – `claude auth login` in a shell (or `claude`
//   → first-launch login, /login in a session). Credentials: the macOS Keychain, else / on Linux
//   ~/.claude/.credentials.json ($CLAUDE_CONFIG_DIR moves it, and keys the Keychain item to it); precedence list:
//   CLAUDE_CODE_USE_BEDROCK / _VERTEX / _FOUNDRY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, apiKeyHelper,
//   CLAUDE_CODE_OAUTH_TOKEN, Anthropic profiles (ANTHROPIC_PROFILE, ~/.config/anthropic), /login. Not documented but
//   observed: ~/.claude.json "oauthAccount" (the claude.ai account after /login) and "primaryApiKey" (a Console key).
//   The Keychain item name "Claude Code-credentials": from Hermes' agent/anthropic_credentials.py.
// - Hermes Agent: README of NousResearch/hermes-agent (Quick Install) – install
//   `curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash`; with no provider Hermes itself says
//   "Run: hermes setup" (hermes_cli/main.py _first_run_setup_guard); `hermes model` switches the provider later.
//   "Configured" = the on-disk half of hermes_cli/main.py _has_any_provider_configured: a provider key in the
//   environment or $HERMES_HOME/.env, a provider in auth.json, or a model block with provider / base_url / api_key.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { splitCommand, defaultCommand } from '../core/registry.js';
import { defaultHermesCommand, defaultAntigravityCommand, defaultCodexCommand } from '../core/config.js';
import { codexBilling, codexHome } from '../core/billing.js';
import { cleanAgentEnv } from './agent-env.js';
import { envVar, CMD, experimentalCodex } from '../core/brand.js';
import { agentHealth } from '../guards/preflight.js';

const home = () => os.homedir();
const readText = (f) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return null;
  }
};
const readJsonFile = (f) => {
  const t = readText(f);
  if (t == null) return null;
  try {
    return JSON.parse(t.replace(/^﻿/, ''));
  } catch {
    return null;
  }
};
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

// ---------- Claude Code ----------
const claudeDir = (env) => (nonEmpty(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : path.join(home(), '.claude'));
const CLAUDE_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
/** → { signedIn: true|false, how } – files and the environment only (the Keychain is looked at by claudeKeychain). */
export function claudeSignIn(env = process.env) {
  const e = CLAUDE_ENV.find((k) => nonEmpty(env[k]));
  if (e) return { signedIn: true, how: `${e} is set` };
  if (nonEmpty(env.ANTHROPIC_PROFILE)) return { signedIn: true, how: `Anthropic profile ${env.ANTHROPIC_PROFILE}` };
  const dir = claudeDir(env);
  // the same variables set in the env block of the user's settings.json (Claude Code reads them from there too)
  const userSettings = readJsonFile(path.join(dir, 'settings.json'));
  const se = userSettings?.env && typeof userSettings.env === 'object' ? CLAUDE_ENV.find((k) => nonEmpty(userSettings.env[k])) : null;
  if (se) return { signedIn: true, how: `${se} in ${path.join(dir, 'settings.json')}` };
  const cfg = readJsonFile(nonEmpty(env.CLAUDE_CONFIG_DIR) ? path.join(dir, '.claude.json') : path.join(home(), '.claude.json'));
  if (cfg?.oauthAccount && typeof cfg.oauthAccount === 'object') return { signedIn: true, how: cfg.oauthAccount.emailAddress ? `signed in as ${cfg.oauthAccount.emailAddress}` : 'claude.ai account' };
  if (nonEmpty(cfg?.primaryApiKey)) return { signedIn: true, how: 'API key' };
  if (fs.existsSync(path.join(dir, '.credentials.json'))) return { signedIn: true, how: 'credentials file' };
  if (nonEmpty(userSettings?.apiKeyHelper)) return { signedIn: true, how: 'apiKeyHelper' };
  // Anthropic profiles (`ant auth login`, a Console sign-in without an API key): ~/.config/anthropic/configs/*
  try {
    if (fs.readdirSync(path.join(home(), '.config', 'anthropic', 'configs')).length) return { signedIn: true, how: 'Anthropic profile' };
  } catch {}
  return { signedIn: false, how: 'no claude.ai account or API key found' };
}
/** macOS: does the login Keychain hold Claude Code's item? Only its existence (no -w: the secret is never read). */
function claudeKeychain() {
  // with CLAUDE_CONFIG_DIR the item is keyed to that folder (another name) – then only the files count
  if (process.platform !== 'darwin' || envVar('NO_KEYCHAIN') || nonEmpty(process.env.CLAUDE_CONFIG_DIR)) return Promise.resolve(false); // tests: DOMEK_NO_KEYCHAIN=1
  return new Promise((resolve) => execFile('/usr/bin/security', ['find-generic-password', '-s', 'Claude Code-credentials'], { timeout: 3000 }, (err) => resolve(!err)));
}

// ---------- Hermes Agent ----------
const hermesHome = (env) => (nonEmpty(env.HERMES_HOME) ? env.HERMES_HOME : path.join(home(), '.hermes'));
const HERMES_ENV = ['OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_TOKEN', 'OPENAI_BASE_URL', 'NOUS_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GLM_API_KEY', 'KIMI_API_KEY', 'MINIMAX_API_KEY', 'HF_TOKEN', 'NVIDIA_API_KEY', 'XIAOMI_API_KEY', 'DEEPSEEK_API_KEY'];
/** The keys of `model:` in config.yaml that mean setup ran (a plain `model: name` / only `default:` does not). */
function hermesModelBlock(yaml) {
  const out = {};
  let inModel = false;
  for (const line of String(yaml || '').split('\n')) {
    if (/^model\s*:/.test(line)) {
      inModel = true;
      continue;
    }
    if (inModel && /^\S/.test(line) && !/^#/.test(line)) break;
    const m = inModel && /^\s+(provider|base_url|api_key)\s*:\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
  }
  return out;
}
/** → { signedIn: true|false, how } */
export function hermesSignIn(env = process.env) {
  const e = HERMES_ENV.find((k) => nonEmpty(env[k]));
  if (e) return { signedIn: true, how: `${e} is set` };
  const dir = hermesHome(env);
  for (const line of (readText(path.join(dir, '.env')) || '').split('\n')) {
    const t = line.trim().replace(/^export /, '');
    if (t.startsWith('#') || !t.includes('=')) continue;
    const [k, ...rest] = t.split('=');
    if (HERMES_ENV.includes(k.trim()) && rest.join('=').trim().replace(/^["']|["']$/g, '')) return { signedIn: true, how: `${k.trim()} in ${path.join(dir, '.env')}` };
  }
  const auth = readJsonFile(path.join(dir, 'auth.json'));
  if (auth && typeof auth === 'object') {
    if (nonEmpty(auth.active_provider)) return { signedIn: true, how: `provider ${auth.active_provider}` };
    const some = (o) => o && typeof o === 'object' && Object.entries(o).find(([, v]) => v && (typeof v !== 'object' || Object.keys(v).length));
    const p = some(auth.providers) || some(auth.credential_pool);
    if (p) return { signedIn: true, how: `provider ${p[0]}` };
  }
  const m = hermesModelBlock(readText(path.join(dir, 'config.yaml')));
  if ((m.provider && m.provider !== 'auto') || m.base_url || m.api_key) return { signedIn: true, how: m.provider && m.provider !== 'auto' ? `provider ${m.provider}` : 'custom endpoint' };
  return { signedIn: false, how: 'no provider configured' };
}

// ---------- Google Antigravity (052) ----------
// https://antigravity.google/docs/install: the token lives in the OS keyring (never looked at here); a Gemini API key
// = settings.json modelProvider "gemini" + GEMINI_API_KEY. Cheap signs only: the key in the environment, or
// conversations agy already saved (it ran signed in at least once). Otherwise unknown (null) – counted as ready.
const agyDir = (env) => (envVar('AGY_HOME', env) || path.join(home(), '.gemini', 'antigravity-cli'));
/** → { signedIn: true|null, how } */
export function antigravitySignIn(env = process.env) {
  const dir = agyDir(env);
  const settings = readJsonFile(path.join(dir, 'settings.json'));
  if (settings?.modelProvider === 'gemini' && nonEmpty(env.GEMINI_API_KEY)) return { signedIn: true, how: 'GEMINI_API_KEY is set' };
  try {
    if (fs.readdirSync(path.join(dir, 'brain')).length) return { signedIn: true, how: 'has saved conversations' };
  } catch {}
  return { signedIn: null, how: 'sign-in state unknown – the token is kept in the system keyring' };
}

// ---------- OpenAI Codex CLI (187 e2) ----------
// $CODEX_HOME/auth.json (src/billing.js codexBilling: which fields are there, never their values) – a ChatGPT sign-in
// or an API key; CODEX_API_KEY in the environment. Without auth.json the credentials may sit in the OS keyring
// (config.toml cli_auth_credentials_store = "keyring" | "auto") – then `codex login status` answers (statusArgs below,
// run only for the Agents screen, like --version).
/** → { signedIn: true|false|null, how } */
export function codexSignIn(env = process.env) {
  const b = codexBilling(env);
  if (b) return { signedIn: true, how: b.label };
  const toml = readText(path.join(codexHome(env), 'config.toml')) || '';
  if (/^\s*cli_auth_credentials_store\s*=\s*["'](keyring|auto)["']/m.test(toml)) return { signedIn: null, how: 'sign-in state unknown – the credentials are kept in the system keyring' };
  return { signedIn: false, how: 'not signed in – run codex login' };
}

/**
 * The agents. command(): the CLI domek.sh starts; install / signIn: the official commands (signIn args go after the
 * agent's own binary; hint – read in a terminal, appHint – the app's dialog); bins: where the official installer puts the binary (looked at when it is not on PATH yet).
 */
export const AGENT_SETUP = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    description: "Anthropic's coding agent. Runs automations, live sessions, the verifier and the summaries.",
    command: () => defaultCommand(),
    bins: () => [path.join(home(), '.local', 'bin', 'claude'), path.join(home(), '.claude', 'local', 'claude')],
    install: { command: 'curl -fsSL https://claude.ai/install.sh | bash', docs: 'https://code.claude.com/docs/en/setup', note: 'Official native installer (macOS, Linux, WSL). Puts claude in ~/.local/bin and updates itself.' },
    signIn: { args: ['auth', 'login'], hint: 'Signs in through the browser (a Pro, Max, Team, Enterprise or Console account); no browser here: press c to copy the link. In a session /login does the same.', appHint: 'Opens Claude Code’s sign-in in your browser – use a Pro, Max, Team, Enterprise or Console account.', docs: 'https://code.claude.com/docs/en/authentication' },
    signInState: claudeSignIn,
    keychain: claudeKeychain,
  },
  hermes: {
    id: 'hermes',
    label: 'Hermes Agent',
    description: 'Nous Research’s open agent – any model provider (Nous Portal, OpenRouter, OpenAI, your own endpoint…).',
    command: () => defaultHermesCommand(),
    bins: () => [path.join(home(), '.local', 'bin', 'hermes')],
    install: { command: 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash', docs: 'https://hermes-agent.nousresearch.com/docs/getting-started/installation', note: 'Official installer (macOS, Linux, WSL2). Brings its own Python and tools, puts hermes in ~/.local/bin.' },
    signIn: { args: ['setup'], hint: 'The setup wizard: pick a provider and a model (OAuth or an API key). Later, hermes model switches the provider.', appHint: 'Opens Hermes Agent’s setup: pick the model provider you use and sign in to it (or paste its API key).', docs: 'https://hermes-agent.nousresearch.com/docs/getting-started/quickstart' },
    signInState: hermesSignIn,
  },
  antigravity: {
    id: 'antigravity',
    label: 'Google Antigravity',
    description: 'Google’s Antigravity CLI (agy) – Gemini models. Runs automations and live sessions; the verifier and summaries still run on Claude Code.',
    command: () => defaultAntigravityCommand(),
    bins: () => [path.join(home(), '.local', 'bin', 'agy')],
    install: { command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', docs: 'https://antigravity.google/docs/getting-started?tab=cli', note: 'Official installer (macOS, Linux). Puts agy in ~/.local/bin.' },
    signIn: { args: [], hint: 'Start agy once and pick Google OAuth (or a Google Cloud project), then finish the sign-in in the browser. Quit agy when it is ready (/quit or Ctrl+C twice).', appHint: 'Opens Google Antigravity once: choose to sign in with Google and finish it in your browser, then close the window.', docs: 'https://antigravity.google/docs/install' },
    signInState: antigravitySignIn,
  },
  // https://developers.openai.com/codex/cli (install: npm or Homebrew), /codex/auth (codex login, login status)
  codex: {
    id: 'codex',
    label: 'OpenAI Codex',
    description: 'OpenAI’s Codex CLI – GPT models with a ChatGPT plan or an API key. Runs automations and live sessions; the verifier and summaries still run on Claude Code.',
    command: () => defaultCodexCommand(),
    // npm's global bin (Homebrew's prefix on a Mac, or a user prefix) and the Homebrew cask's
    bins: () => ['/opt/homebrew/bin/codex', '/usr/local/bin/codex', path.join(home(), '.npm-global', 'bin', 'codex'), path.join(home(), '.local', 'bin', 'codex')],
    install: { command: 'npm install -g @openai/codex', docs: 'https://developers.openai.com/codex/cli', note: 'Official npm package (needs Node.js). On a Mac also: brew install --cask codex.' },
    signIn: { args: ['login'], hint: 'Signs in through the browser with your ChatGPT account (Plus, Pro, Business…); or codex login --with-api-key reads an OpenAI API key from stdin. codex login status shows the state.', appHint: 'Opens the Codex sign-in in your browser – use your ChatGPT account (or sign in with an OpenAI API key).', docs: 'https://developers.openai.com/codex/auth' },
    signInState: codexSignIn,
    // when the files do not say (credentials in the keyring): `codex login status` – exit 0 = signed in
    statusArgs: ['login', 'status'],
  },
};
// 189: Codex only with DOMEK_EXPERIMENTAL_CODEX=1 – the same agents as the registry (src/agents/index.js)
if (!experimentalCodex()) delete AGENT_SETUP.codex;
export const AGENT_IDS = () => Object.keys(AGENT_SETUP);
export const agentLabel = (id) => AGENT_SETUP[id]?.label || id;

/**
 * `--agent claude|hermes|antigravity|agy|all` (comma lists too) → { ids, all } or { error }; null when no --agent.
 * all = every agent, and the caller skips those that are not installed.
 */
export function agentsFromFlag(v) {
  if (v === undefined || v === null || v === false) return null;
  if (v === true || !String(v).trim()) return { error: '--agent needs a value: claude, hermes, antigravity or all' };
  const s = String(v).trim().toLowerCase();
  // (the skill and the MCP server: ZENO_AGENTS – not Codex yet)
  if (s === 'all') return { ids: AGENT_IDS().filter((x) => ZENO_AGENTS.includes(x)), all: true };
  const ids = [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean).map((x) => (x === 'agy' ? 'antigravity' : x)))];
  const bad = ids.find((x) => !AGENT_SETUP[x] || !ZENO_AGENTS.includes(x));
  if (bad) return { error: `unknown agent "${bad.slice(0, 20)}" – use claude, hermes, antigravity (agy) or all` };
  return { ids, all: false };
}

/** The command's binary: on PATH → { path, inPath:true }; else at an official install place → { path, inPath:false }. */
export function findBin(command, extra = [], envPath = process.env.PATH || '') {
  const bin = splitCommand(command)[0].replace(/^~(?=\/)/, home());
  const exec = (f) => {
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  };
  if (bin.includes('/')) return exec(bin) ? { path: bin, inPath: true } : null;
  for (const dir of envPath.split(path.delimiter)) if (dir && exec(path.join(dir, bin))) return { path: path.join(dir, bin), inPath: true };
  for (const f of extra) if (path.basename(f) === bin && exec(f)) return { path: f, inPath: false };
  return null;
}

/**
 * An agent found only in its installer's folder (~/.local/bin, not on this process' PATH – an app started from the
 * Dock, a daemon): that folder joins this process' PATH, so sessions and runs started here find it at once.
 */
function adopt(found) {
  if (!found || found.inPath) return false;
  const dir = path.dirname(found.path);
  const parts = (process.env.PATH || '').split(path.delimiter);
  if (!parts.includes(dir)) process.env.PATH = [...parts.filter(Boolean), dir].join(path.delimiter);
  return true;
}

/**
 * Before declaring an agent missing (session start, Continue, chat): its command on PATH, or at its installer's place
 * (that folder then joins PATH). → true when it can be started now.
 */
export function ensureAgentOnPath(id, command) {
  const a = AGENT_SETUP[id];
  const found = findBin(command || a?.command() || id, a ? a.bins() : []);
  if (found) adopt(found);
  return !!found;
}
/** At the start of a long-lived process (daemon, serve, the app): every agent found in its installer's folder joins PATH. */
export function adoptAgentPaths() {
  for (const id of AGENT_IDS()) {
    try {
      ensureAgentOnPath(id, AGENT_SETUP[id].command());
    } catch {}
  }
}

/**
 * Cheap state of one agent (no process started): { id, label, description, command, bin, installed, path, inPath,
 * signedIn, signInHow, state: ready | missing | signed-out, install, signIn }.
 */
export function agentState(id, { env = process.env, adoptPath = true } = {}) {
  const a = AGENT_SETUP[id];
  if (!a) return null;
  const command = a.command();
  const bin = splitCommand(command)[0];
  const found = findBin(command, a.bins());
  const pathAdded = adoptPath ? adopt(found) : false;
  const s = found ? a.signInState(env) : { signedIn: null, how: '' };
  return {
    id,
    label: a.label,
    description: a.description,
    command,
    bin,
    installed: !!found,
    path: found?.path || null,
    inPath: found ? found.inPath || pathAdded : false,
    pathAdded,
    signedIn: s.signedIn,
    signInHow: s.how,
    state: !found ? 'missing' : s.signedIn === false ? 'signed-out' : 'ready',
    install: { ...a.install },
    // hint: for a terminal (the CLI's own keys); appHint: the same in the app's words (181)
    signIn: { command: [bin, ...a.signIn.args].join(' '), hint: a.signIn.hint, appHint: a.signIn.appHint || a.signIn.hint, docs: a.signIn.docs },
  };
}

const versions = new Map(); // path → { mtime, version }
/** `<bin> --version` (first line, ≤ 5 s), cached per binary file and its mtime. */
export function agentVersion(file) {
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return Promise.resolve(null);
  }
  const c = versions.get(file);
  if (c && c.mtime === mtime) return Promise.resolve(c.version);
  return new Promise((resolve) =>
    execFile(file, ['--version'], { timeout: 5000, maxBuffer: 64 * 1024, env: cleanAgentEnv(process.env, { NO_COLOR: '1' }) }, (err, stdout) => {
      const line = String(stdout || '').split('\n').map((l) => l.trim()).find(Boolean) || null;
      const version = err ? null : line ? line.slice(0, 80) : null;
      versions.set(file, { mtime, version });
      resolve(version);
    }),
  );
}
export const forgetVersions = () => versions.clear();

/**
 * `<bin> login status` (Codex) – ≤ 5 s, cached per binary and its mtime for a minute → { ok, text } | null (did not
 * run). Never calls a model; the output's first line is shown as is (it names the sign-in method, not a secret).
 */
const statuses = new Map(); // path → { mtime, at, r }
export function agentLoginStatus(file, args, { timeout = 5000 } = {}) {
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return Promise.resolve(null);
  }
  const c = statuses.get(file);
  if (c && c.mtime === mtime && Date.now() - c.at < 60_000) return Promise.resolve(c.r);
  return new Promise((resolve) =>
    execFile(file, args, { timeout, maxBuffer: 64 * 1024, env: cleanAgentEnv(process.env, { NO_COLOR: '1' }) }, (err, stdout, stderr) => {
      const line = `${stdout || ''}\n${stderr || ''}`.split('\n').map((l) => l.trim()).find(Boolean) || '';
      // a timeout / a missing binary is "did not run" (null), a non-zero exit is "not signed in"
      const r = err && (err.killed || typeof err.code !== 'number') ? null : { ok: !err, text: line.slice(0, 120) };
      statuses.set(file, { mtime, at: Date.now(), r });
      resolve(r);
    }),
  );
}

/** Agents with the domek skill and the domek-control MCP server (skill.js, agent-mcp.js) – Codex not yet. */
export const ZENO_AGENTS = ['claude', 'hermes', 'antigravity'];

/**
 * does the agent have the domek skill and the control MCP server (user-wide)? File reads only – no CLI is
 * started. → { skill: current|outdated|missing, mcp: current|different|disabled|missing, command } (command installs both).
 */
export async function zenoIntegration(id) {
  const { skillStatus } = await import('../guards/skill.js');
  const { agentMcpStatus } = await import('./agent-mcp.js');
  const { currentGlobalEntry } = await import('../mcp/control-mcp.js');
  const binPath = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'bin', 'domek.js');
  const want = { command: process.versions.electron ? null : process.execPath, args: [path.resolve(binPath), 'mcp'] };
  return {
    skill: skillStatus(id),
    mcp: agentMcpStatus(id, want, { claudeEntry: currentGlobalEntry }),
    command: `${CMD} skill install --agent ${id} && ${CMD} mcp install --agent ${id}${id === 'claude' ? ' --global' : ''}`,
  };
}

/** The Agents screen: agentState of every agent + its version (and Claude's Keychain item on macOS) + zeno (070 M0). */
export async function agentsStatus({ env = process.env } = {}) {
  return Promise.all(
    AGENT_IDS().map(async (id) => {
      const st = agentState(id, { env });
      if (!st.installed) return { ...st, version: null };
      const a = AGENT_SETUP[id];
      if (st.signedIn === false && a.keychain && (await a.keychain())) Object.assign(st, { signedIn: true, signInHow: 'macOS Keychain', state: 'ready' });
      // the files do not say (Codex: credentials in the keyring) – the agent's own status command, exit 0 = signed in
      if (st.signedIn === null && a.statusArgs) {
        const r = await agentLoginStatus(st.path, a.statusArgs);
        if (r) Object.assign(st, { signedIn: r.ok, signInHow: r.text || (r.ok ? 'signed in' : 'not signed in'), state: r.ok ? 'ready' : 'signed-out' });
      }
      let zeno = null;
      try {
        // (the domek skill / MCP server for Codex: not yet – ZENO_AGENTS)
        if (ZENO_AGENTS.includes(id)) zeno = await zenoIntegration(id);
      } catch {}
      // the last check before a run (src/preflight.js) found it signed out for unattended runs
      const health = agentHealth()[id] || null;
      return { ...st, version: await agentVersion(st.path), zeno, health };
    }),
  );
}
/** Is any agent ready to work? (first start of the app: the Agents step when none is) */
export const anyAgentReady = (list) => list.some((a) => a.state === 'ready');

/** A readable message for a missing agent, instead of a bare "not found" (keeps that phrase: callers match it). */
export function missingAgentMessage(id, bin) {
  const a = AGENT_SETUP[id];
  const label = a?.label || id;
  const b = bin || (a ? splitCommand(a.command())[0] : id);
  if (!a) return `${label} ("${b}") was not found in PATH`;
  return `${label} ("${b}") was not found in PATH – it is not installed here. Install it: Settings → Agents in the app, or \`domek agents install ${id}\` (runs the official installer: ${a.install.command}). Docs: ${a.install.docs}`;
}

const shq = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);
/**
 * What "Install" / "Sign in" runs in a visible terminal: bash -lc <script>. The page sends only the agent id and the
 * action – the command comes from AGENT_SETUP here. → { kind, cwd, exec: { file, args }, command, title, agent:'shell' }
 */
export function setupPlan(action, id) {
  const a = AGENT_SETUP[id];
  if (!a) throw new Error(`unknown agent "${String(id).slice(0, 20)}"`);
  const bash = fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
  const say = (s) => `printf '%s\\n' ${shq(s)}`;
  if (action === 'install') {
    const cmd = a.install.command;
    const script = [
      say(`Installing ${a.label} with its official installer (${a.install.docs}):`),
      say(`$ ${cmd}`),
      'echo',
      cmd,
      's=$?',
      'echo',
      `if [ $s -eq 0 ]; then ${say(`✓ ${a.label} is installed. Next: Sign in (Settings → Agents). Close this window – domek.sh checks again.`)}; else printf '%s\\n' "✗ The installer stopped (exit $s). Docs: ${a.install.docs}"; fi`,
      'exit $s',
    ].join('\n');
    return { kind: 'agent-install', agentId: id, cwd: home(), exec: { file: bash, args: ['-lc', script] }, command: cmd, title: `Install ${a.label}`, agent: 'shell' };
  }
  if (action === 'login') {
    const st = agentState(id);
    if (!st.installed) throw new Error(missingAgentMessage(id, st.bin));
    const argv = [st.path, ...a.signIn.args];
    const script = [say(`Signing in to ${a.label}: ${a.signIn.hint}`), say(`$ ${[st.bin, ...a.signIn.args].join(' ')}`), 'echo', `exec ${argv.map(shq).join(' ')}`].join('\n');
    return { kind: 'agent-login', agentId: id, cwd: home(), exec: { file: bash, args: ['-lc', script] }, command: [st.bin, ...a.signIn.args].join(' '), title: `Sign in · ${a.label}`, agent: 'shell' };
  }
  if (action === 'connect') {
    // 181: Agents → "Connect domek.sh tools" – the domek skill and MCP server in this agent, with this very domek.sh
    // (its own Node / Electron as Node and bin/domek.js – the `domek` command may not be on PATH yet)
    const domek = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'bin', 'domek.js');
    const run = (args) => `ELECTRON_RUN_AS_NODE=1 ${shq(process.execPath)} ${shq(domek)} ${args}`;
    const cmd = `${CMD} skill install --agent ${id} && ${CMD} mcp install --agent ${id}${id === 'claude' ? ' --global' : ''}`;
    const script = [
      say(`Connecting the ${CMD} tools (skill and MCP server) to ${a.label}:`),
      say(`$ ${cmd}`),
      'echo',
      `${run(`skill install --agent ${id}`)} && ${run(`mcp install --agent ${id}${id === 'claude' ? ' --global' : ''}`)}`,
      's=$?',
      'echo',
      `if [ $s -eq 0 ]; then ${say(`✓ ${a.label} can use the ${CMD} tools now. Close this window – domek.sh checks again.`)}; else printf '%s\\n' "✗ It stopped (exit $s) – see the lines above."; fi`,
      'exit $s',
    ].join('\n');
    return { kind: 'agent-connect', agentId: id, cwd: home(), exec: { file: bash, args: ['-lc', script] }, command: cmd, title: `Connect tools · ${a.label}`, agent: 'shell' };
  }
  throw new Error(`unknown action "${String(action).slice(0, 20)}"`);
}
/** The terminal kinds of an agent's setup (Settings → Agents) – not bound to a project, only on this machine. */
export const SETUP_KINDS = { 'agent-install': 'install', 'agent-login': 'login', 'agent-connect': 'connect' };
