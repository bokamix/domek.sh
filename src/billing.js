// "Who pays?" – the billing source of every Claude run and a guard against a surprise bill.
//
// The first line of `claude -p --output-format stream-json --verbose` is system/init with `apiKeySource`; the
// `rate_limit_event` (src/limits.js) carries `isUsingOverage`. Claude Agent SDK 0.3.337 (sdk.d.ts, ApiKeySource):
//   'ANTHROPIC_API_KEY' (environment variable) · 'apiKeyHelper' (the configured helper command) · '/login managed key'
//   (an API key created by /login with an Anthropic Console account) · 'none' (no API key in use – claude.ai OAuth
//   login, a bearer token or a third-party cloud provider). 'user' | 'project' | 'org' | 'temporary' | 'oauth' are
//   legacy members current CLIs never emit – shown literally, never blocked.
// A subscriber has apiKeySource "none" (checked on a subscription account).
//
// The guard: an automation run billed to an API key, or using extra usage (isUsingOverage: true), in a project without
// "allowPaidApi": true in domek.json is stopped as soon as the line shows up (the runner polls its own output file),
// ends as an error with a clear reason that does not count toward the auto-pause (autostate.js 'paid-api'), and the
// Inbox gets one card per project "Allow paid API for <project>?" (Approve sets allowPaidApi, Deny hides the card).
//
// Why a domek.json field (and not domek.sh's own state): the consent is part of what the user approves for the project –
// a top-level field is covered by the approval signature (registry.commandSignature), so an agent that writes it into
// the file itself pauses the project until the user approves it again; Approve writes it through updateConfig, which
// re-pins the approval. Pending cards (what was blocked, Deny) live in ~/.domek/billing.json.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { homeDir, canon } from './registry.js';
import { loadConfig, updateConfig, paidApiAllowed } from './config.js';

export const BILLING_FILE = 'billing.json';
const PAID = {
  ANTHROPIC_API_KEY: 'API key (ANTHROPIC_API_KEY)',
  apiKeyHelper: 'API key (apiKeyHelper)',
  '/login managed key': 'API key (Console login)',
};
const CLOUD = [
  ['CLAUDE_CODE_USE_BEDROCK', 'Amazon Bedrock'],
  ['CLAUDE_CODE_USE_VERTEX', 'Google Vertex AI'],
  ['CLAUDE_CODE_USE_FOUNDRY', 'Microsoft Foundry'],
];
const on = (v) => typeof v === 'string' && v !== '' && v !== '0' && v.toLowerCase() !== 'false';

/**
 * init.apiKeySource (+ the run's environment, only for the label of "none") → { apiKeySource, kind, label, paid } |
 * null when the stream has no apiKeySource. kind: subscription | api-key | cloud | token | unknown.
 */
export function classifySource(src, env = {}) {
  if (typeof src !== 'string' || !src) return null;
  if (PAID[src]) return { apiKeySource: src, kind: 'api-key', label: PAID[src], paid: true };
  if (src === 'none') {
    for (const [k, label] of CLOUD) if (on(env[k])) return { apiKeySource: src, kind: 'cloud', label, paid: false };
    if (on(env.ANTHROPIC_AUTH_TOKEN)) return { apiKeySource: src, kind: 'token', label: 'token (ANTHROPIC_AUTH_TOKEN)', paid: false };
    return { apiKeySource: src, kind: 'subscription', label: 'subscription', paid: false };
  }
  return { apiKeySource: src, kind: 'unknown', label: `apiKeySource “${src.slice(0, 40)}”`, paid: false };
}

/** Codex's home (its auth.json, config.toml, sessions/): $CODEX_HOME, else ~/.codex. */
export const codexHome = (env = process.env) => (env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(os.homedir(), '.codex'));

/**
 * 187: who pays a Codex run – its stream says nothing about it, so: CODEX_API_KEY in the run's environment (docs:
 * codex exec uses it for that run) → API key; else $CODEX_HOME/auth.json (codex-rs login/src/auth/storage.rs
 * AuthDotJson: auth_mode, OPENAI_API_KEY, tokens, bedrock_*): ChatGPT sign-in (tokens / auth_mode chatgpt) → the
 * ChatGPT plan, an API key → billed. Only which fields are present is looked at, never their values. No file (e.g.
 * credentials in the keychain: cli_auth_credentials_store = keyring) or anything else → null (unknown, not guessed).
 * → { apiKeySource, kind: subscription|api-key|cloud, label, paid } | null – the shape of classifySource.
 */
export function codexBilling(env = process.env) {
  const rec = (kind, label, src) => ({ apiKeySource: src, kind, label, paid: kind === 'api-key' });
  if (on(env.CODEX_API_KEY)) return rec('api-key', 'API key (CODEX_API_KEY)', 'CODEX_API_KEY');
  let a;
  try {
    a = JSON.parse(fs.readFileSync(path.join(codexHome(env), 'auth.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!a || typeof a !== 'object') return null;
  const mode = typeof a.auth_mode === 'string' ? a.auth_mode.toLowerCase().replace(/[^a-z]/g, '') : '';
  const hasKey = typeof a.OPENAI_API_KEY === 'string' && a.OPENAI_API_KEY !== '';
  const hasTokens = !!a.tokens && typeof a.tokens === 'object';
  if (mode.startsWith('chatgpt') || (!mode && hasTokens && !hasKey)) return rec('subscription', 'ChatGPT plan', 'chatgpt');
  if (mode === 'apikey' || (!mode && hasKey && !hasTokens)) return rec('api-key', 'API key (codex login)', 'apikey');
  if (mode.includes('bedrock') || (!mode && (a.bedrock_api_key || a.bedrock_access_keys))) return rec('cloud', 'Amazon Bedrock', 'bedrock');
  return null;
}

/** Folds one stream event into a billing record (null start) → the new record (or the same one). */
export function foldEvent(b, ev, env = {}) {
  if (!ev || typeof ev !== 'object') return b;
  // the newest init wins: a continuation (--resume) may start with another environment than the first leg
  if (ev.type === 'system' && ev.subtype === 'init') {
    const c = classifySource(ev.apiKeySource, env);
    if (c) return { ...(b || {}), ...c };
  }
  if (ev.type === 'rate_limit_event' && ev.rate_limit_info?.isUsingOverage === true && !b?.overage) {
    return { ...(b || { apiKeySource: null, kind: 'unknown', label: 'unknown', paid: false }), overage: true };
  }
  return b;
}

/** What the run is shown with: "subscription", "API key (ANTHROPIC_API_KEY)", "extra usage" … */
export const billingLabel = (b) => (!b ? null : b.overage ? (b.kind === 'subscription' || b.kind === 'unknown' ? 'extra usage' : `${b.label} + extra usage`) : b.label);

export { paidApiAllowed };

/** → the reason to stop the run, or null. */
export function violation(b, allowed) {
  if (!b || allowed) return null;
  if (b.paid) return `stopped: this run was billed to an ${b.label} – paid API is not allowed in this project (Inbox → Allow paid API, or "allowPaidApi": true in domek.json)`;
  if (b.overage) return 'stopped: this run started using extra usage (paid credits beyond the plan) – not allowed in this project (Inbox → Allow paid API, or "allowPaidApi": true in domek.json)';
  return null;
}

/**
 * runner.js: watches a Claude run's output file from `offset` (this leg's start) and stops the run the moment it
 * turns out to be paid without consent. onBlock() is called once (the runner stops the process). → { stop() }
 */
export function watchBilling(run, outPath, { offset = 0, projectDir, env = process.env, onBlock, everyMs = 150 } = {}) {
  let allowed = false;
  try {
    allowed = paidApiAllowed(loadConfig(projectDir).config);
  } catch {}
  let pos = offset;
  let rest = '';
  let b = null;
  let done = false;
  const poll = (final = false) => {
    if (done) return;
    let fd;
    try {
      fd = fs.openSync(outPath, 'r');
      const size = fs.fstatSync(fd).size;
      if (size <= pos) return;
      const buf = Buffer.alloc(Math.min(size - pos, 1 << 20));
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      pos += n;
      const lines = (rest + buf.subarray(0, n).toString('utf8')).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (!line.includes('"init"') && !line.includes('rate_limit_event')) continue;
        try {
          b = foldEvent(b, JSON.parse(line), env);
        } catch {}
      }
      const why = violation(b, allowed);
      if (why) {
        done = true;
        clearInterval(timer);
        run.billing = { ...b, blocked: true, reason: why };
        // the last poll (the process has exited): only recorded – no signal to a pid that may be reused already
        if (!final) {
          try {
            onBlock?.(why);
          } catch {}
        }
      }
    } catch {
    } finally {
      if (fd != null) fs.closeSync(fd);
    }
  };
  const timer = setInterval(poll, everyMs);
  timer.unref?.();
  return {
    stop() {
      if (!done) poll(true); // a run that finished between two polls: still recorded as blocked (nothing to stop)
      done = true;
      clearInterval(timer);
    },
  };
}

/**
 * runner.js, when a Claude run finishes: run.billing from the whole stream (keeps "blocked" from the watcher), the
 * stopped run turned into an error with its reason, its Inbox card saved. Never throws.
 */
export function finishBilling(projectDir, run, events, env = process.env) {
  try {
    if (!run || (run.agent && run.agent !== 'claude')) return;
    let b = null;
    for (const ev of events || []) b = foldEvent(b, ev, env);
    // the watcher's record of a stopped leg wins (it is what was blocked); else the whole stream (the newest init)
    if (b || run.billing) run.billing = run.billing?.blocked ? { ...(b || {}), ...run.billing } : { ...(run.billing || {}), ...(b || {}) };
    if (run.billing) run.billing.label = billingLabel(run.billing);
    if (!run.billing?.blocked) return;
    run.status = 'error';
    run.error = run.billing.reason;
    // no verifier: it would be one more claude on the same paid key (and the run's own reason says it all)
    run.verify = { state: 'done', status: 'error', summary: '', auto: true, checkedAt: new Date().toISOString() };
    recordBlock(projectDir, run);
  } catch {}
}

// ---------- the Inbox card: ~/.domek/billing.json { blocks: { <canonical dir>: { … } } } ----------
const billingPath = () => path.join(homeDir(), BILLING_FILE);
function readStore() {
  try {
    const v = JSON.parse(fs.readFileSync(billingPath(), 'utf8'));
    return v && typeof v === 'object' && v.blocks && typeof v.blocks === 'object' ? v : { blocks: {} };
  } catch {
    return { blocks: {} };
  }
}
function writeStore(s) {
  const p = billingPath();
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
}
const blockKind = (b) => (b?.paid ? `key:${b.apiKeySource}` : 'overage');

/** One card per project: the newest block. Denied before for the same kind of payment → stays hidden. */
export function recordBlock(projectDir, run) {
  const s = readStore();
  const k = canon(projectDir);
  const prev = s.blocks[k];
  const kind = blockKind(run.billing);
  s.blocks[k] = {
    runId: run.id,
    scheduleId: run.scheduleId ?? null,
    task: run.name || null,
    kind,
    label: billingLabel(run.billing),
    reason: run.billing.reason,
    at: new Date().toISOString(),
    ...(prev?.denied && prev.kind === kind ? { denied: true, deniedAt: prev.deniedAt } : {}),
  };
  writeStore(s);
}

/**
 * engine.fire (next to the 094 preflight): a scheduled run / catch-up of a Claude task does not start at all while the
 * project's last run was stopped for ANTHROPIC_API_KEY, the key is still in this process's environment (what the run
 * would inherit) and the project has no consent – recorded as "blocked_config" (not counted toward the auto-pause).
 * Other sources (apiKeyHelper, Console login, extra usage) cannot be told before the start: those still start and are
 * stopped right after their init line. Removing the key, Approve or "allowPaidApi" lets the runs start again.
 */
const GATED = new Set(['schedule', 'catch-up']);
export function paidGate(engine, s, trigger, scheduledFor, extra = null) {
  try {
    if (!GATED.has(trigger) || (s.agent && s.agent !== 'claude')) return null;
    const b = readStore().blocks[canon(engine.projectDir)];
    if (b?.kind !== 'key:ANTHROPIC_API_KEY' || !process.env.ANTHROPIC_API_KEY) return null;
    if (paidApiAllowed(loadConfig(engine.projectDir).config)) return null;
    const reason = 'not started: the last run was billed to an API key (ANTHROPIC_API_KEY) and paid API is not allowed in this project (Inbox → Allow paid API, or "allowPaidApi": true in domek.json)';
    engine.recordMeta(s, 'blocked_config', scheduledFor || new Date(), { ...(extra || {}), trigger, error: reason, preflight: 'paid-api' });
    return { run: null, done: Promise.resolve(null), blocked: { kind: 'paid-api', reason } };
  } catch {
    return null;
  }
}

/** Inbox items (appdata.inboxView) for the given project dirs (the hub's spelling). */
export function billingItems(dirs) {
  const s = readStore();
  const items = [];
  for (const dir of dirs || []) {
    const b = s.blocks[canon(dir)];
    if (!b || b.denied) continue;
    let cfg = null;
    try {
      cfg = loadConfig(dir).config;
    } catch {}
    if (paidApiAllowed(cfg)) continue; // allowed in the meantime (by hand / another window)
    const project = path.basename(dir);
    items.push({
      type: 'paid_api',
      key: `paid_api:${canon(dir)}`,
      dir,
      project,
      source: { kind: 'run', runId: b.runId, title: b.task, scheduleId: b.scheduleId, agent: 'claude' },
      automation: b.task,
      scheduleId: b.scheduleId,
      runId: b.runId,
      billing: b.label,
      what: `Allow paid API for ${project}?`,
      question: `Allow paid API for ${project}?`,
      reason: b.reason,
      since: b.at,
    });
  }
  return items;
}

/** Approve (allow = true): "allowPaidApi": true in domek.json, the card goes. Deny: the card is hidden. */
export function decidePaidApi(dir, allow) {
  if (typeof dir !== 'string' || !dir) return { ok: false, error: 'no project' };
  const s = readStore();
  const k = canon(dir);
  try {
    if (allow) {
      updateConfig(dir, (c) => {
        c.allowPaidApi = true;
      });
      delete s.blocks[k];
    } else if (s.blocks[k]) {
      s.blocks[k] = { ...s.blocks[k], denied: true, deniedAt: new Date().toISOString() };
    } else return { ok: true };
    writeStore(s);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
