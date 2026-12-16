// "Report a bug" – a report built locally (version, system, agents, recent errors from the diagnostic logs of 055),
// shown to the user to read and edit, then opened as a new GitHub issue (title/body in the URL), sent privately to
// bugs.domek.sh (190, "Send to domek.sh") or copied / saved. Nothing is sent in the background: the browser opens the
// link and sendBugReport posts the report only after the user clicks (or runs `domek bug --send`).
// The same code serves the CLI (`domek bug`), the desktop app (IPC) and domek serve (web / phone).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_NAME, ISSUES_NEW_URL, PROJECT_DIR, HOME_DIR_NAME, LEGACY_HOME_DIR_NAMES, envVar } from '../core/brand.js';
import { redact, readEvents, readSummaries, slowestMethods, logsDir, exportLogs } from './diag.js';
import { resolveHome } from '../core/migrate.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MODES = ['desktop', 'web', 'phone', 'cli'];
/** GitHub accepts long URLs, browsers and proxies not always – the issue link stays under this many characters. */
export const URL_LIMIT = 7000;
export const MAX_ERRORS = 20;
const MSG_LEN = 200;
const ERROR_DAYS = 7;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
// our own folders stay readable (~/.domek/logs/…); every other path under ~ loses its middle (~/…/name)
const KEEP_DIRS = [HOME_DIR_NAME, PROJECT_DIR, ...LEGACY_HOME_DIR_NAMES].map((d) => esc(d)).join('|');
const RE_COLLAPSE = new RegExp(`~/(?!(?:${KEEP_DIRS})(?:/|\\b))((?:[^\\s/:'"()\\[\\]<>,;]+/)+)([^\\s/:'"()\\[\\]<>,;]*)`, 'g');
const RE_QUERY = /([?&#](?:pair|token|t|key|code|sig|signature|auth|session|secret|access_token)=)[^&\s#"'<>]+/gi;
const RE_OTHER_HOME = /(^|[\s"'(=:])\/(?:Users|home)\/[^/\s"'():]+(?=\/|\b)/g;

/**
 * Masks a text for a public issue: secrets (diag.redact – tokens, keys, Authorization …), ?pair= / ?token= values,
 * the app's folder → <app>, $HOME → ~, other /Users/<name> → ~, and ~/a/b/c/file → ~/…/file (no folder names of the user).
 */
export function maskText(s, { home = os.homedir(), appDir = APP_ROOT } = {}) {
  if (s == null) return '';
  let t = redact(String(s));
  t = t.replace(RE_QUERY, '$1***');
  for (const dir of [...new Set([appDir, real(appDir)])].filter((d) => d && d.length > 1)) t = t.replace(new RegExp(`${esc(dir)}(?=/|\\b|$)`, 'g'), '<app>');
  for (const dir of [...new Set([home, real(home)])].filter((d) => d && d.length > 1)) t = t.replace(new RegExp(`${esc(dir)}(?=/|\\b|$)`, 'g'), '~');
  t = t.replace(RE_OTHER_HOME, '$1~');
  t = t.replace(RE_COLLAPSE, '~/…/$2');
  return t;
}

/** "claude 2.1.3 (Claude Code)" → "2.1.3"; nothing that looks like a version → null. */
export function versionNumber(v) {
  const m = /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?/.exec(String(v ?? ''));
  return m ? m[0].slice(0, 40) : null;
}

const fmtTime = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '?';
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
};
// only these context fields reach a report (never project, file, url or ids)
const CTX_KEEP = ['method', 'kind', 'agent', 'code', 'status', 'exitCode', 'signal', 'reason', 'view'];

/** Unique errors (proc/src/message), newest first, with how often they happened: { list, unique, total }. */
export function summarizeErrors(events, { max = MAX_ERRORS, mask = {} } = {}) {
  const groups = new Map();
  for (const e of events || []) {
    if (!e || e.lvl !== 'error') continue;
    const msg = maskText(String(e.msg || '').slice(0, 1000), mask).replace(/\s+/g, ' ').trim().slice(0, MSG_LEN);
    const key = `${e.proc}|${e.src}|${msg}`;
    let g = groups.get(key);
    if (!g) {
      g = { proc: String(e.proc || '?').slice(0, 24), src: String(e.src || '?').slice(0, 40), msg, n: 0, last: e.t, ctx: null };
      groups.set(key, g);
    }
    g.n += 1 + (Number(e.repeat) || 0);
    if (!(g.last >= e.t)) g.last = e.t;
    if (e.ctx && typeof e.ctx === 'object') {
      const c = CTX_KEEP.filter((k) => e.ctx[k] != null && typeof e.ctx[k] !== 'object').map((k) => `${k}=${maskText(String(e.ctx[k]), mask).slice(0, 60)}`);
      if (c.length) g.ctx = c.join(' ');
    }
  }
  const all = [...groups.values()].sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
  return { list: all.slice(0, max), unique: all.length, total: all.reduce((a, g) => a + g.n, 0) };
}

/** Markdown parts of the automatic report: env, errors, slow (errors / slow are '' when there is nothing). */
export function reportParts({ info = {}, events = [], summaries = [], mask = {}, days = ERROR_DAYS } = {}) {
  const a = info.agents || {};
  const agentLine = [
    ['Claude Code', a.claude],
    ['Hermes Agent', a.hermes],
    ['Google Antigravity', a.antigravity],
  ]
    .map(([n, v]) => `${n} ${v === undefined ? '?' : v || '–'}`)
    .join(' · ');
  const counts = info.counts;
  const env = [
    '### Environment',
    `- ${APP_NAME}: ${info.version || '?'} (install: ${info.install || '?'})`,
    `- Mode: ${info.mode || '?'}`,
    `- OS: ${info.osName || info.platform || '?'} ${info.osVersion || ''} (${info.platform || '?'} ${info.arch || '?'})`.replace(/ {2,}/g, ' '),
    `- Node: ${info.node || '?'}${info.electron ? ` · Electron: ${info.electron}` : ''}`,
    `- Agents: ${agentLine}`,
    counts ? `- Last 24 h: ${counts.errors} errors, ${counts.warnings} warnings, ${counts.slow} slow calls` : null,
  ]
    .filter(Boolean)
    .map((l) => maskText(l, mask))
    .join('\n');
  const err = summarizeErrors(events, { mask });
  const errors = err.list.length
    ? [
        `### Recent errors (last ${days} days: ${err.unique} unique, ${err.total} in all${err.unique > err.list.length ? `, newest ${err.list.length} shown` : ''})`,
        ...err.list.map((g) => `- [${g.proc}/${g.src}] ×${g.n} · last ${fmtTime(g.last)} · ${g.msg}${g.ctx ? ` · ${g.ctx}` : ''}`),
      ].join('\n')
    : '';
  const slowRows = slowestMethods(summaries, 5).filter((m) => m.p95 > 0);
  const slow = slowRows.length
    ? ['### Slowest calls (p95)', ...slowRows.map((m) => maskText(`- ${m.proc} ${m.kind}:${m.name} – p50 ${m.p50} ms, p95 ${m.p95} ms, max ${m.max} ms (×${m.n}${m.err ? `, ${m.err} failed` : ''})`, mask))].join('\n')
    : '';
  return { env, errors, slow };
}

/** The issue body: the user's text + the automatic parts. The page (desktop/renderer/diag.js) builds it the same way. */
export function composeBody({ what = '', steps = '', env = '', errors = '', slow = '', includeErrors = true } = {}) {
  const out = ['### What happened', String(what).trim() || '_Describe what you did, what you expected and what happened instead._', ''];
  if (String(steps).trim()) out.push('### Steps to reproduce', String(steps).trim(), '');
  out.push(env);
  if (includeErrors && errors) out.push('', errors);
  if (includeErrors && slow) out.push('', slow);
  out.push('', `<sub>Report prepared by ${APP_NAME} – reviewed by the reporter before sending. Secrets and paths are masked.</sub>`);
  return out.join('\n');
}

/**
 * The two kinds of issue the app opens: a bug report and a feature request. Both are blank issues with the title and
 * body in the link (an issue form – template=… – would ignore body=), told apart by the label.
 */
const KINDS = {
  bug: { label: 'bug', fallback: 'Bug report', file: 'bug-report' },
  feature: { label: 'enhancement', fallback: 'Feature request', file: 'feature-request' },
};
const kindOf = (kind) => KINDS[kind] || KINDS.bug;

/** A title: the user's, else the first line of "What happened" (≤ 80 characters), else "Bug report" / "Feature request". */
export function makeTitle(title, what, kind = 'bug') {
  const t = String(title || '').trim() || String(what || '').trim().split('\n')[0].trim();
  if (!t) return kindOf(kind).fallback;
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
}

/** A feature request's issue body (the app's dialog and `domek feature` build the same text). */
export function composeFeatureBody({ idea = '' } = {}) {
  const text = String(idea).trim() || '_What would you like the app to do, and why would it help?_';
  return ['### The idea', text, '', `<sub>Requested from ${APP_NAME} – reviewed by the requester before sending.</sub>`].join('\n');
}

const enc = encodeURIComponent;
const linkOf = (title, body, kind) => `${ISSUES_NEW_URL}?labels=${kindOf(kind).label}&title=${enc(title)}&body=${enc(body)}`;

/** Drops one line from the bottom of the "Recent errors" list; false when there is none left. */
function dropErrorLine(lines) {
  const start = lines.findIndex((l) => l.startsWith('### Recent errors'));
  if (start < 0) return false;
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith('- ')) end++;
  const last = end - 1;
  if (last <= start) return false;
  if (/^- … \d+ more/.test(lines[last])) {
    const n = Number(/(\d+)/.exec(lines[last])[1]);
    if (last - 1 <= start) {
      lines.splice(start, last - start + 1);
      return true;
    }
    lines.splice(last - 1, 2, `- … ${n + 1} more (left out to fit the link)`);
  } else lines.splice(last, 1, '- … 1 more (left out to fit the link)');
  return true;
}

/**
 * The "new issue" link. Over the limit: errors are dropped from the bottom first, then the body is cut; a note says so
 * (and where the full report was saved, when savedTo is given). → { url, shortened, length }
 */
export function issueUrl(title, body, { limit = URL_LIMIT, savedTo = null, kind = 'bug' } = {}) {
  title = makeTitle(title, '', kind);
  body = String(body ?? '');
  let url = linkOf(title, body, kind);
  if (url.length <= limit) return { url, shortened: false, length: url.length };
  const note = `\n\n_Shortened to fit the link.${savedTo ? ` The full ${kind === 'feature' ? 'text' : 'report'} is saved on the reporter's computer: ${savedTo}` : ''}_`;
  const lines = body.split('\n');
  while (dropErrorLine(lines)) {
    url = linkOf(title, lines.join('\n') + note, kind);
    if (url.length <= limit) return { url, shortened: true, length: url.length };
  }
  // still too long: cut the body (by code points – never half a character), close an open ``` block
  const cps = Array.from(lines.join('\n'));
  const fit = (n) => {
    let b = cps.slice(0, n).join('');
    if ((b.match(/```/g) || []).length % 2) b += '\n```';
    return linkOf(title, `${b}\n…${note}`, kind);
  };
  let lo = 0;
  let hi = cps.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fit(mid).length <= limit) lo = mid;
    else hi = mid - 1;
  }
  url = fit(lo);
  return { url, shortened: true, length: url.length };
}

// ---------- collecting (IO) ----------
function macVersion() {
  try {
    const r = spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8', timeout: 2000 });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

/** Install channel: release | git | npm | npx | archive | dev (src/update.js, no network). */
async function installChannel() {
  try {
    const u = await import('./update.js');
    const kind = u.installKind();
    if (u.releaseMode(u.APP_DIR, kind)) return 'release';
    return kind || 'dev';
  } catch {
    return null;
  }
}

/** Agent versions (numbers only) – agentState finds the binary without starting it, `<bin> --version` is cached. */
async function agentVersions() {
  const out = {};
  try {
    const { agentState, agentVersion, AGENT_IDS } = await import('../agents/agents.js');
    await Promise.all(
      AGENT_IDS().map(async (id) => {
        const st = agentState(id, { adoptPath: false });
        out[id] = st?.installed && st.path ? versionNumber(await agentVersion(st.path)) : null;
      }),
    );
  } catch {}
  return out;
}

/** What the report says about this machine. mode: desktop | web | phone | cli (anything else → web). */
export async function collectInfo({ mode = 'cli', agents = null } = {}) {
  const platform = process.platform;
  let version = null;
  try {
    version = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
  } catch {}
  return {
    version,
    install: await installChannel(),
    mode: MODES.includes(mode) ? mode : 'web',
    platform,
    arch: process.arch,
    osName: { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }[platform] || platform,
    osVersion: platform === 'darwin' ? macVersion() || os.release() : os.release(),
    node: process.versions.node,
    electron: process.versions.electron || null,
    agents: agents || (await agentVersions()),
  };
}

/**
 * Everything the report window needs: { ok, title, parts: { env, errors, slow }, body, errorCount }.
 * opts: mode, what, steps, title, includeErrors (default true), dir (logs), home / appDir (masking), info (tests).
 */
export async function bugReport(opts = {}) {
  try {
    const dir = opts.dir || logsDir();
    const since = new Date(Date.now() - ERROR_DAYS * 86400000);
    const events = readEvents({ dir, since, levels: ['error', 'warn', 'slow'] });
    const day = Date.now() - 86400000;
    const recent = events.filter((e) => new Date(e.t).getTime() >= day);
    const count = (lvl) => recent.filter((e) => e.lvl === lvl).reduce((a, e) => a + 1 + (e.repeat || 0), 0);
    const info = { ...(opts.info || (await collectInfo({ mode: opts.mode, agents: opts.agents }))), counts: { errors: count('error'), warnings: count('warn'), slow: count('slow') } };
    const mask = { home: opts.home || os.homedir(), appDir: opts.appDir || APP_ROOT };
    const parts = reportParts({ info, events, summaries: readSummaries(dir), mask });
    const includeErrors = opts.includeErrors !== false;
    const what = maskText(opts.what || '', mask);
    const steps = maskText(opts.steps || '', mask);
    return {
      ok: true,
      title: makeTitle(maskText(opts.title || '', mask), what),
      parts,
      body: composeBody({ what, steps, ...parts, includeErrors }),
      errorCount: summarizeErrors(events).unique,
      limit: URL_LIMIT,
      repoUrl: ISSUES_NEW_URL.replace(/\/issues\/new$/, ''),
      sendReady: sendReady(), // 199: the dialog shows "Send to domek.sh" only when true
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

const stamp = (d = new Date()) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;

/** The full report as a Markdown file in <data>/reports (0600) → its path. */
export function saveReport(title, body, { dir = path.join(resolveHome(), 'reports'), id = null, kind = 'bug' } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // id: one report window – its file is rewritten while the user edits, never one file per keystroke
  const file = path.join(dir, `${kindOf(kind).file}-${typeof id === 'string' && /^[a-z0-9]{6,16}$/.test(id) ? id : stamp()}.md`);
  fs.writeFileSync(file, `# ${title}\n\n${body}\n`, { mode: 0o600 });
  return file;
}

/**
 * The link to open (the user's possibly edited title and body, masked once more). Too long for a link → the full
 * report is saved locally first and the link says where. → { ok, url, shortened, file, savedTo }
 * kind: 'bug' (default, label bug) or 'feature' (a feature request, label enhancement).
 */
export function bugReportUrl({ title, body, id = null, kind = 'bug', limit = URL_LIMIT, home = os.homedir(), appDir = APP_ROOT, saveDir } = {}) {
  try {
    kind = kind === 'feature' ? 'feature' : 'bug';
    const mask = { home, appDir };
    const t = makeTitle(maskText(title || '', mask), '', kind);
    const b = maskText(String(body ?? ''), mask).slice(0, 200000);
    let r = issueUrl(t, b, { limit, kind });
    // title / body: the masked text that went into the link – the page shows it, so the preview stays exact
    if (!r.shortened) return { ok: true, url: r.url, shortened: false, length: r.length, title: t, body: b };
    let file = null;
    try {
      file = saveReport(t, b, { id, kind, ...(saveDir ? { dir: saveDir } : {}) });
    } catch {}
    r = issueUrl(t, b, { limit, kind, savedTo: file ? maskText(file, mask) : null });
    return { ok: true, url: r.url, shortened: true, length: r.length, title: t, body: b, file, savedTo: file ? maskText(file, { home, appDir: '/' }) : null };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------- 190: Send to domek.sh ----------
export const BUGS_URL = 'https://bugs.domek.sh/report';
/** Where "Send to domek.sh" posts: $DOMEK_BUGS_URL (tests, a local `wrangler dev`) or bugs.domek.sh. */
export const bugsUrl = (env = process.env) => envVar('BUGS_URL', env) || BUGS_URL;
/**
 * 199: the switch for "Send to domek.sh" / `domek bug --send`. On since the bugs.domek.sh Worker went live
 * (2026-12-14); set it to false to hide sending again (e.g. the Worker is down). $DOMEK_BUGS_URL also turns it on.
 */
export const SEND_READY = true;
/** Is "Send to domek.sh" available? Off unless SEND_READY or $DOMEK_BUGS_URL is set. */
export const sendReady = (env = process.env) => SEND_READY || !!envVar('BUGS_URL', env);
export const SEND_NOT_READY = "Sending to the domek.sh team isn't available yet – run domek bug without --send to open a GitHub issue.";
/** The Worker takes at most 64 KB of JSON (site/bugs-worker) – the whole request is measured, not only the text. */
export const SEND_LIMIT = 64 * 1024;
const SEND_TIMEOUT = 15000;

/** Why a send failed, in words for the dialog / terminal (the Worker's own error text is not relied on). */
function sendError(status, host) {
  if (status === 413) return 'The report is too long for the server – shorten it (e.g. leave the errors out) or use Copy report.';
  if (status === 429) return 'Too many reports from this network in the last hour – try again later, or use Open on GitHub.';
  if (status >= 500) return `${host} could not take the report right now (HTTP ${status}) – try again later, or use Open on GitHub.`;
  return `${host} did not accept the report (HTTP ${status}).`;
}

/**
 * Sends one report to bugs.domek.sh – only when the user asked for it (the Send button, `domek bug --send`).
 * What goes out: the title and the text the user saw (masked once more, as for the GitHub link) and the short facts
 * already in the report: version, install channel, OS, architecture, mode. → { ok, id, title, body } | { ok:false, error }
 */
export async function sendBugReport({ title, body, kind = 'bug', mode = 'cli', url = bugsUrl(), info = null, fetchImpl = fetch, timeoutMs = SEND_TIMEOUT, home = os.homedir(), appDir = APP_ROOT } = {}) {
  if (!sendReady()) return { ok: false, notReady: true, error: SEND_NOT_READY }; // 199: Worker not deployed yet
  kind = kind === 'feature' ? 'feature' : 'bug';
  const mask = { home, appDir };
  const t = makeTitle(maskText(title || '', mask), '', kind);
  const b = maskText(String(body ?? ''), mask);
  let host = 'bugs.domek.sh';
  try {
    host = new URL(url).host || host;
  } catch {
    return { ok: false, error: `Invalid server address: ${url}` };
  }
  if (!b.trim()) return { ok: false, error: 'The report is empty.' };
  const i = info || (await collectInfo({ mode, agents: {} }));
  const meta = {
    version: i.version || undefined,
    install: i.install || undefined,
    os: [i.osName, i.osVersion].filter(Boolean).join(' ') || undefined,
    arch: i.arch || undefined,
    mode: MODES.includes(mode) ? mode : 'web',
  };
  const payload = JSON.stringify({ kind, title: t, body: b, meta });
  const size = Buffer.byteLength(payload, 'utf8');
  if (size > SEND_LIMIT) return { ok: false, error: `The report is too long to send (${Math.ceil(size / 1024)} KB, at most ${SEND_LIMIT / 1024} KB) – shorten it or use Copy report.` };
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': `${APP_NAME}/${i.version || '?'}` },
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch (e) {
    const why = e?.name === 'TimeoutError' ? 'no answer in time' : e?.cause?.code || e?.message || 'network error';
    return { ok: false, error: `Could not reach ${host} (${why}) – check the connection, or use Open on GitHub / Copy report.` };
  }
  if (!res.ok) return { ok: false, status: res.status, error: sendError(res.status, host) };
  let id = null;
  try {
    id = (await res.json())?.id;
  } catch {}
  if (id == null || !/^[A-Za-z0-9_-]{1,40}$/.test(String(id))) return { ok: false, error: `${host} answered without a report number – it may not have been stored.` };
  return { ok: true, id: String(id), title: t, body: b };
}

/** "Save full diagnostics…": the logs folder packed (.tar.gz) into outDir (default ~/Downloads, else the data folder). */
export function saveDiagnostics({ outDir } = {}) {
  let dir = outDir;
  if (!dir) {
    const dl = path.join(os.homedir(), 'Downloads');
    dir = fs.existsSync(dl) ? dl : resolveHome();
  }
  const r = exportLogs({ outDir: dir });
  return r.ok ? { ...r, shown: r.file.replace(new RegExp(`^${esc(os.homedir())}(?=/)`), '~') } : r;
}
