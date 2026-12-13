// Sessions of the project folder that domek did not start ("external"): Claude Code sessions run by hand in the folder
// (<CLAUDE_CONFIG_DIR|~/.claude>/projects/<encoded cwd>/<uuid>.jsonl) and Hermes Agent sessions with that cwd
// (<HERMES_HOME|~/.hermes>/state.db, read-only, through node:sqlite when this Node has it), and (108) Google
// Antigravity conversations of the folder (agy's metadata cache + prompt history – src/agents/antigravity.js). Every
// agent's part is its adapter's `external` (src/agents/); the Claude and Hermes readers live here. They are listed in the
// project history next to the runs and chats of domek (appdata.js projectView – only while a page shows the project,
// never in the scheduler loop), opened in the chat view and continued as a domek chat (`--resume <id>`).
//
// Nothing here writes to Claude's or Hermes' files. Every path is built from the registered project folder and a
// validated id (Claude: a UUID; Hermes: [\w.-]), and the session's own cwd must be that folder – an id of a session in
// another folder is refused even when the file or row exists.
//
// Cost: the folder listing is cached for a few seconds, every file's metadata by (path, size, mtime). A file up to
// FULL_MAX is read whole (exact message count); a bigger one only its head and tail (count unknown → null).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fromClaudeTranscript, fromHermesSession, SESSION_NAME, titlePrompt } from './session.js';
import { chatEntries, chatStart, chatSend, turnInProgress } from './chat.js';
import { subagentThread } from './subagents.js';
import { shellView, SHELL_REF_RE } from './shells.js';
import { claudeSessionBg, hermesSessionBg } from './bg/index.js';
import { liveProcesses } from './bg/hermes.js';
import { subagentQueries, OPTIONAL_QUERIES, hermesSubagentStates, sessionRowQuery, rowsQuery, HERMES_SID } from './hermes-subagents.js';
import { hermesEntries } from './hermes-live.js';
import { saveRun, readJson, readRun, runFile, deleteRun, listRuns } from './store.js';
import { externalName } from './names.js';
import { liveTerminalFor, TERMINAL_BUSY } from './session-guard.js';
import { ADAPTERS, ADAPTER_IDS, agentId } from './agents/index.js';
import { clearAgyExternalCache } from './agents/antigravity.js';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HERMES_ID_RE = /^[\w.-]{1,120}$/;
export const ACTIVE_MS = 2 * 60 * 1000;
export const EXTERNAL_LIMIT = 200;
const FULL_MAX = 2 * 1024 * 1024;
const SLICE = 64 * 1024;
const VIEW_MAX = 30 * 1024 * 1024;
const LIST_TTL = 3000;

const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

export const claudeProjectsRoot = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
/** Claude Code's folder name for a cwd: every character other than a letter or digit becomes "-". */
export const encodeClaudeDir = (dir) => String(dir).replace(/[^A-Za-z0-9]/g, '-');
export const hermesHome = () => process.env.HERMES_HOME || path.join(os.homedir(), '.hermes');

/** The folder as given and its real path (macOS: /tmp → /private/tmp) – a session's cwd may be either. */
function variants(dir) {
  const out = [path.resolve(dir)];
  try {
    const r = fs.realpathSync(dir);
    if (!out.includes(r)) out.push(r);
  } catch {}
  return out;
}

function claudeFolders(dir) {
  const root = claudeProjectsRoot();
  const out = [];
  for (const v of variants(dir)) {
    const p = path.join(root, encodeClaudeDir(v));
    if (out.includes(p)) continue;
    try {
      if (fs.statSync(p).isDirectory()) out.push(p);
    } catch {}
  }
  return out;
}

function readText(file, size) {
  if (size <= FULL_MAX) return { text: fs.readFileSync(file, 'utf8'), full: true };
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(SLICE);
    const tail = Buffer.alloc(SLICE);
    fs.readSync(fd, head, 0, SLICE, 0);
    fs.readSync(fd, tail, 0, SLICE, size - SLICE);
    // the cut lines at both edges fail to parse and are skipped
    return { text: `${head.toString('utf8')}\n${tail.toString('utf8')}`, full: false };
  } finally {
    fs.closeSync(fd);
  }
}

/** Metadata of one Claude Code transcript (the parts that can be cached – "active" is decided when listed). */
function claudeMeta(text, full) {
  let cwd = null;
  let sidechain = null;
  let startedAt = null;
  let summary = null;
  let customTitle = null;
  let entrypoint = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'summary' && typeof ev.summary === 'string') summary = ev.summary;
    // 069 L: the name given with --name / /rename (repeated in the file – the last one counts)
    if (ev.type === 'custom-title' && typeof ev.customTitle === 'string' && ev.customTitle.trim()) customTitle = ev.customTitle.trim();
    // 069 L: "sdk-cli" = claude -p (a script, cron, another scheduler); "cli" = an interactive session
    if (entrypoint === null && (ev.type === 'user' || ev.type === 'assistant') && typeof ev.entrypoint === 'string') entrypoint = ev.entrypoint;
    if (cwd === null && typeof ev.cwd === 'string') cwd = ev.cwd;
    if (startedAt === null && typeof ev.timestamp === 'string') startedAt = ev.timestamp;
    if (sidechain === null && (ev.type === 'user' || ev.type === 'assistant')) sidechain = !!ev.isSidechain;
  }
  const t = fromClaudeTranscript(text);
  const entries = chatEntries(t.events);
  const lastAnswer = [...entries].reverse().find((e) => e.role === 'assistant')?.text || '';
  const first = titlePrompt(t.prompts);
  return {
    cwd,
    sidechain: !!sidechain,
    startedAt,
    title: oneLine(first, 120), // system notes ("[Request interrupted by user…]") are never a title
    prompted: t.prompts.length > 0 || t.systemNotes > 0, // a compact summary / an interruption is not a prompt, but content
    summary: oneLine(summary || lastAnswer, 300),
    messages: full ? entries.filter((e) => e.role === 'user' || e.role === 'assistant').length : null,
    model: t.model,
    customTitle: customTitle ? oneLine(customTitle, 120) : null,
    headless: /^sdk/.test(entrypoint || ''),
    prompt: String(first || '').slice(0, 600), // 069 L: compared with the prompts of the automations (a duplicate)
    // the first message may be stored as a /domek command (<command-args>…), not as a prompt – the raw head is read
    helper: helperKind(text.slice(0, 40000)),
  };
}

/**
 * 069 L: a session domek.sh opened itself for "New automation → With Claude" / "Improve with Claude" (sessionSpec in
 * appdata.js; since 081 the app's own ones have a history entry, the TUI / CLI ones still none) – recognised by its first
 * message (skill.js addWithClaudePrompt / improveWithClaudePrompt). { kind: 'add' } / { kind: 'improve', name } / null.
 */
export function helperKind(prompt) {
  const p = String(prompt || '');
  if (!/(DOMEK|ZENOBLUE|ZENOBOT|CCS)_RETURN_FILE/.test(p)) return null;
  if (/I want to add a new scheduled automation/.test(p)) return { kind: 'add' };
  const m = /Improve the automation \\?"(.{1,200}?)\\?" \(id:/.exec(p);
  return m ? { kind: 'improve', name: m[1] } : null;
}

/**
 * 069 L: what groups runs of one job started from elsewhere – the --name without its trailing date / number
 * ("my-repo daily 2026-11-21" → "my-repo daily"), else the start of the prompt.
 */
export function runGroupOf(customTitle, prompt) {
  const t = String(customTitle || '')
    .replace(/[\s·:#_-]*(\d{4}-\d{2}-\d{2}(?:[ T_]?\d{1,2}[:.]?\d{2}(?:[:.]?\d{2})?)?|\d+)\s*$/, '')
    .trim();
  if (t) return t;
  return oneLine(prompt, 80);
}

/** Text compared for "the same job": lower case, words only. */
const jobText = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const jobWords = (s) => new Set(jobText(s).split(' ').filter((w) => w.length > 2));

/**
 * 069 L: the automation of this project a run from elsewhere duplicates – the same prompt (its start, or most of its
 * words), whatever agent each uses. schedules: [{ id, name, prompt }]. → { id, name } | null.
 */
export function sameJobAs(prompt, schedules) {
  const p = jobText(prompt);
  if (p.length < 20) return null;
  const pw = jobWords(prompt);
  let best = null;
  for (const s of schedules || []) {
    const q = jobText(s?.prompt);
    if (q.length < 20) continue;
    const n = Math.min(120, p.length, q.length);
    let score = p.slice(0, n) === q.slice(0, n) ? 1 : 0;
    if (!score) {
      // the prompt is cut at 600 characters – the automation's words are compared over the same length
      const qw = jobWords(String(s.prompt).slice(0, 600));
      let common = 0;
      for (const w of pw) if (qw.has(w)) common++;
      score = common / Math.max(1, Math.min(pw.size, qw.size));
    }
    if (score >= 0.7 && (!best || score > best.score)) best = { id: s.id, name: s.name || s.id, score };
  }
  return best ? { id: best.id, name: best.name } : null;
}

const metaCache = new Map(); // file → { size, mtimeMs, meta }
const listCache = new Map(); // dir → { at, files }

function cachedMeta(f) {
  const c = metaCache.get(f.file);
  if (c && c.size === f.size && c.mtimeMs === f.mtimeMs) return c.meta;
  let meta = null;
  try {
    const { text, full } = readText(f.file, f.size);
    meta = claudeMeta(text, full);
  } catch {}
  if (metaCache.size > 5000) metaCache.clear();
  metaCache.set(f.file, { size: f.size, mtimeMs: f.mtimeMs, meta });
  return meta;
}

function claudeFiles(dir, now) {
  const c = listCache.get(dir);
  if (c && now - c.at < LIST_TTL) return c.files;
  const files = [];
  for (const folder of claudeFolders(dir)) {
    let names = [];
    try {
      names = fs.readdirSync(folder);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const id = n.slice(0, -6);
      if (!UUID_RE.test(id)) continue;
      const file = path.join(folder, n);
      try {
        const st = fs.statSync(file);
        if (st.isFile()) files.push({ id, file, size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  listCache.set(dir, { at: now, files });
  return files;
}

/** Session ids domek already has in the history (runs, chats, terminal sessions; a continued external one too). */
export function knownSessionIds(runs) {
  const s = new Set();
  for (const r of runs || []) {
    if (r?.sessionId) s.add(String(r.sessionId));
    if (r?.resumedFrom) s.add(String(r.resumedFrom));
    // 179: every conversation a terminal session went through (/clear, /resume) is its own, never "external"
    if (Array.isArray(r?.sessionIds)) for (const id of r.sessionIds) if (id) s.add(String(id));
  }
  return s;
}

const helperTitle = (h) => (h.kind === 'add' ? 'New automation with Claude' : `Improve "${h.name}" with Claude`);

/** Claude Code sessions of the folder that domek does not know, newest activity first. */
export function listClaudeExternal(dir, { known = new Set(), limit = EXTERNAL_LIMIT, now = Date.now() } = {}) {
  const ok = variants(dir);
  const out = [];
  for (const f of claudeFiles(dir, now)) {
    if (out.length >= limit) break;
    if (known.has(f.id)) continue;
    const m = cachedMeta(f);
    // no prompt at all (only meta / commands) = an empty session; one with only system notes is listed, untitled
    // (the page titles it by its summary, 035)
    // (069 L: a "With Claude" session whose first message is the /domek command is listed too)
    if (!m || !(m.title || m.prompted || m.helper) || m.sidechain || !ok.includes(m.cwd)) continue;
    const headless = !!m.headless && !m.helper;
    out.push({
      agent: 'claude',
      sessionId: f.id,
      // 069 L: the name it was given (--name, /rename) over its first prompt
      title: m.helper ? helperTitle(m.helper) : m.customTitle || m.title,
      prompt: m.prompt,
      headless,
      group: headless ? runGroupOf(m.customTitle, m.prompt) : null,
      helper: m.helper ? m.helper.kind : null,
      summary: m.summary,
      startedAt: m.startedAt || new Date(f.mtimeMs).toISOString(),
      lastAt: new Date(f.mtimeMs).toISOString(),
      active: now - f.mtimeMs < ACTIVE_MS,
      messages: m.messages,
      model: m.model,
    });
  }
  return out;
}

// ---------- Hermes Agent (state.db) ----------

let sqlite;
function sqliteModule() {
  if (sqlite !== undefined) return sqlite;
  // node:sqlite exists from Node 22.5 and warns that it is experimental – the warning is not for our users
  const emit = process.emitWarning;
  process.emitWarning = (w, ...rest) => (String(w?.message || w).includes('SQLite') ? undefined : emit.call(process, w, ...rest));
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite');
  } catch {
    sqlite = null;
  } finally {
    process.emitWarning = emit;
  }
  return sqlite;
}

function withHermesDb(fn) {
  const file = path.join(hermesHome(), 'state.db');
  if (!fs.existsSync(file)) return null;
  const mod = sqliteModule();
  if (!mod?.DatabaseSync) return null;
  let db;
  try {
    db = new mod.DatabaseSync(file, { readOnly: true });
    return fn(db);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

const hermesCache = new Map(); // dir → { at, rows }
const secs = (v) => (typeof v === 'number' && v > 0 ? new Date(v * 1000).toISOString() : null);

/** Hermes sessions with this cwd (not its sub-agents), newest activity first; [] without state.db or node:sqlite. */
export function listHermesExternal(dir, { known = new Set(), limit = EXTERNAL_LIMIT, now = Date.now() } = {}) {
  let c = hermesCache.get(dir);
  if (!c || now - c.at >= LIST_TTL) {
    const v = variants(dir);
    const rows =
      withHermesDb((db) => {
        const q = db.prepare(
          `SELECT id, source, title, started_at, ended_at, last_activity_at, message_count, model FROM sessions
           WHERE cwd IN (${v.map(() => '?').join(',')}) AND COALESCE(source, '') <> 'subagent' AND parent_session_id IS NULL AND message_count > 0
           ORDER BY COALESCE(last_activity_at, started_at) DESC LIMIT ${EXTERNAL_LIMIT + 50}`,
        );
        const first = db.prepare(`SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id LIMIT 1`);
        return q.all(...v).map((r) => {
          let title = r.title || '';
          if (!title) {
            try {
              title = first.get(r.id)?.content || '';
            } catch {}
          }
          return { ...r, title: oneLine(title, 120) };
        });
      }) || [];
    c = { at: now, rows };
    hermesCache.set(dir, c);
  }
  const out = [];
  for (const r of c.rows) {
    if (out.length >= limit) break;
    if (!HERMES_ID_RE.test(String(r.id)) || known.has(String(r.id))) continue;
    const last = r.last_activity_at || r.ended_at || r.started_at;
    out.push({
      agent: 'hermes',
      sessionId: String(r.id),
      title: r.title || '(untitled Hermes session)',
      summary: '',
      startedAt: secs(r.started_at),
      lastAt: secs(last),
      active: !r.ended_at && typeof last === 'number' && now - last * 1000 < ACTIVE_MS,
      messages: r.message_count ?? null,
      model: r.model || null,
      hermesSource: r.source || null,
      // 069 L: a Hermes cron job runs on its own – grouped like claude -p
      headless: r.source === 'cron',
      group: r.source === 'cron' ? r.title || 'Hermes cron' : null,
    });
  }
  return out;
}

function hermesSession(dir, id) {
  if (!HERMES_ID_RE.test(String(id || ''))) return null;
  const v = variants(dir);
  return withHermesDb((db) => {
    const s = db.prepare(`SELECT id, cwd, title, started_at, ended_at, last_activity_at, message_count, model, source, parent_session_id FROM sessions WHERE id = ?`).get(id);
    if (!s || !v.includes(s.cwd) || s.source === 'subagent') return null;
    const messages = db
      .prepare(`SELECT role, content, tool_calls, tool_call_id, tool_name, active FROM messages WHERE session_id = ? ORDER BY id`)
      .all(id)
      .map((m) => {
        let calls = [];
        try {
          calls = m.tool_calls ? JSON.parse(m.tool_calls) : [];
        } catch {}
        return { role: m.role, content: m.content, tool_calls: Array.isArray(calls) ? calls : [], tool_call_id: m.tool_call_id, active: m.active };
      });
    return { s, messages };
  });
}

/**
 * every folder Hermes worked in (top-level sessions with a message) with its newest activity – [{ dir, lastMs }];
 * [] without state.db or node:sqlite. One GROUP BY query (project discovery, src/history-folders.js).
 */
export function hermesFolders() {
  return (
    withHermesDb((db) =>
      db
        .prepare(
          `SELECT cwd, MAX(COALESCE(last_activity_at, ended_at, started_at)) AS last FROM sessions
           WHERE cwd IS NOT NULL AND cwd <> '' AND COALESCE(source, '') <> 'subagent' AND parent_session_id IS NULL AND message_count > 0
           GROUP BY cwd LIMIT 5000`,
        )
        .all()
        .filter((r) => typeof r.cwd === 'string')
        .map((r) => ({ dir: r.cwd, lastMs: typeof r.last === 'number' && r.last > 0 ? r.last * 1000 : 0 })),
    ) || []
  );
}

// ---------- one session: view and continuation ----------

const viewCache = new Map(); // file → { key, entries, meta }

/** one Hermes session of the folder for the view → { entries, title, startedAt, lastAt, active, model, subagents } or { ok:false, error }. */
export function hermesExternalView(dir, id, now = Date.now()) {
  const h = hermesSession(dir, id);
  if (!h) return { ok: false, error: 'no such Hermes session in this folder' };
  const t = fromHermesSession({ messages: h.messages });
  const entries = chatEntries(t.events);
  const last = h.s.last_activity_at || h.s.ended_at || h.s.started_at;
  const active = !h.s.ended_at && typeof last === 'number' && now - last * 1000 < ACTIVE_MS;
  // 047 e2 / 135 e4: its background work – delegate_task sub-agents and background processes (src/bg/hermes.js)
  const bg = hermesBgOf(entries, String(id), { live: active, now });
  return { entries, title: oneLine(h.s.title || titlePrompt(t.prompts), 120), startedAt: secs(h.s.started_at), lastAt: secs(last), active, model: h.s.model || null, ...bg };
}

/**
 * the background tasks of one Hermes session → { bg, subagents } (the rows read with node:sqlite; none without
 * a card among its entries). Also a chat domek.sh started (src/agents/hermes.js bg.session): sid may be a list – every
 * --resume of a one-shot chat writes its turn under a new session id, so the rows of all of them are read together
 * (message ids are unique across sessions: the order stays). The last id names the tasks' keys.
 */
export function hermesBgOf(entries, sid, { live = false, now = Date.now(), db = null } = {}) {
  const sids = [...new Set([].concat(sid ?? []).map(String))].filter((s) => HERMES_SID.test(s)).slice(-50);
  if (!sids.length || !(entries || []).some((e) => e?.agent?.hermes || e?.shell)) return { bg: [], subagents: [] };
  const read = (d) => {
    const parts = sids.map((s) => hermesSubData(d, s)).filter(Boolean);
    if (!parts.length) return null;
    const out = {};
    for (const p of parts) for (const [k, rows] of Object.entries(p)) (out[k] ||= []).push(...rows);
    return out;
  };
  const data = db ? read(db) : withHermesDb(read);
  return hermesSessionBg(entries, { data, live, now, sessionId: sids.at(-1), alive: liveProcesses(hermesHome()) });
}

/** one Claude Code session of the folder for the view (same shape as hermesExternalView). */
export function claudeExternalView(dir, id, now = Date.now()) {
  if (!UUID_RE.test(String(id || ''))) return { ok: false, error: 'invalid session id' };
  let file = null;
  let st = null;
  for (const folder of claudeFolders(dir)) {
    const p = path.join(folder, `${id}.jsonl`);
    try {
      const s = fs.statSync(p);
      if (s.isFile()) {
        file = p;
        st = s;
        break;
      }
    } catch {}
  }
  if (!file) return { ok: false, error: 'no such Claude Code session in this folder' };
  if (st.size > VIEW_MAX) return { ok: false, error: 'this session is too big to show here' };
  const key = `${st.size}:${st.mtimeMs}`;
  let c = viewCache.get(file);
  if (!c || c.key !== key) {
    const text = fs.readFileSync(file, 'utf8');
    const meta = claudeMeta(text, true);
    const t = fromClaudeTranscript(text);
    c = { key, meta, entries: chatEntries(t.events), signals: t.bgSignals };
    if (viewCache.size > 50) viewCache.clear();
    viewCache.set(file, c);
  }
  if (c.meta.sidechain || !variants(dir).includes(c.meta.cwd)) return { ok: false, error: 'no such Claude Code session in this folder' };
  const active = now - st.mtimeMs < ACTIVE_MS;
  // the state of every sub-agent card (the page merges them by id – also those of turns before `next`)
  // background tasks (sub-agents 047, commands 133) – the same builder as the chat and a live terminal (D16)
  const bg = claudeSessionBg(c.entries, { transcriptPath: file, signals: c.signals, live: active, now });
  return { entries: c.entries, title: c.meta.title, startedAt: c.meta.startedAt, lastAt: new Date(st.mtimeMs).toISOString(), active, model: c.meta.model, ...bg };
}

/** The validated transcript of an external session → { ok, agent, sessionId, title, entries, … } or an error. */
export function externalSession(dir, agentIn, id, since = 0, now = Date.now()) {
  const agent = agentId(agentIn);
  const v = ADAPTERS[agent].external.view(dir, id, now);
  if (!v || v.ok === false) return v || { ok: false, error: 'no such session in this folder' };
  const { entries, title, startedAt, lastAt, active, model, subagents = [], shells = [] } = v;
  // the page draws cards only from `bg` (an adapter without background tasks yet: none)
  const bg = Array.isArray(v.bg) ? v.bg : [];
  let next = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].role === 'user') {
      next = i;
      break;
    }
  }
  const from = Math.max(0, Math.min(Number(since) || 0, entries.length));
  // a name the user gave this session (names.js) wins over its first prompt / Hermes title
  const named = externalName(dir, id);
  return { ok: true, external: true, agent, sessionId: id, title: named || title, autoTitle: title, nameLocked: !!named, cwd: dir, startedAt, lastAt, active, working: active && turnInProgress(entries), model, bg, subagents, shells, from, entries: entries.slice(from), next, total: entries.length };
}

/**
 * one sub-agent of an external Claude Code session (read-only). The session is checked like externalSession
 * (id, folder, cwd); the sub-agent's file is found next to its transcript (src/subagents.js).
 */
export function externalSubagent(dir, id, agentId, now = Date.now()) {
  if (!UUID_RE.test(String(id || '')) && HERMES_ID_RE.test(String(id || ''))) return externalHermesSubagent(dir, String(id), String(agentId ?? ''), now);
  const r = externalSession(dir, 'claude', id, Number.MAX_SAFE_INTEGER, now); // validates – and fills viewCache
  // not Claude's – an Antigravity conversation of this folder (its ids are UUIDs too): its task / sub-agent
  if (!r.ok) return ADAPTERS.antigravity.external.subagent?.(dir, String(id || ''), String(agentId ?? ''), now) || r;
  for (const folder of claudeFolders(dir)) {
    const p = path.join(folder, `${id}.jsonl`);
    const c = viewCache.get(p);
    if (c && SHELL_REF_RE.test(String(agentId || ''))) return shellView(c.entries, agentId, { signals: c.signals, live: r.active, now }); // 133
    if (c) return subagentThread(p, agentId, { parentEntries: c.entries, signals: c.signals, live: r.active, now });
  }
  return { ok: false, error: 'no such Claude Code session in this folder' };
}

/** the rows subagentQueries asks for, read with node:sqlite (optional tables of a newer Hermes → []), or null. */
function hermesSubData(db, sid) {
  let qs;
  try {
    qs = subagentQueries(sid);
  } catch {
    return null;
  }
  const data = {};
  for (const [name, q] of Object.entries(qs)) {
    try {
      data[name] = db.prepare(q).all();
    } catch {
      if (!OPTIONAL_QUERIES.has(name)) return null;
      data[name] = [];
    }
  }
  return data;
}

/**
 * one sub-agent of an external Hermes session (read-only): the session is checked like externalSession, the
 * sub-agent must descend from it (parent_session_id chain in state.db) – its prompt, messages, tools and own cards.
 */
function externalHermesSubagent(dir, id, agentId, now) {
  const r = externalSession(dir, 'hermes', id, Number.MAX_SAFE_INTEGER, now); // validates the session and its folder
  if (!r.ok) return r;
  if (!HERMES_SID.test(agentId) || agentId === id) return { ok: false, error: 'invalid sub-agent id' };
  const out = withHermesDb((db) => {
    let parent = null;
    let cur = agentId;
    for (let d = 0; d < 4 && cur; d++) {
      const row = db.prepare(sessionRowQuery(cur)).get();
      if (!row || row.source !== 'subagent' || !HERMES_SID.test(String(row.parent_session_id || ''))) break;
      if (d === 0) parent = String(row.parent_session_id);
      cur = row.parent_session_id === id ? null : String(row.parent_session_id);
    }
    if (cur !== null || !parent) return { ok: false, error: 'no such sub-agent in this session' };
    const parentEntries = hermesEntries(db.prepare(rowsQuery(parent)).all()).entries;
    const card = hermesSubagentStates(parentEntries, hermesSubData(db, parent), { live: r.active, now }).find((s) => s.agentId === agentId);
    const entries = hermesEntries(db.prepare(rowsQuery(agentId)).all()).entries;
    const running = card?.state === 'running';
    const bg = hermesBgOf(entries, agentId, { live: running, now, db });
    return { ok: true, agentId, id: card?.id || null, type: card?.type || 'task', description: card?.description || '', state: card?.state || 'stopped', background: !!card?.background, startedAt: card?.startedAt || null, endedAt: card?.endedAt || null, steps: card?.steps ?? null, entries, working: running, ...bg };
  });
  return out || { ok: false, error: 'Hermes’s state.db could not be read here' };
}

/** Raw events of an external session for the chat file (stream-json shape, as chat.js writes them). */
export function hermesImportEvents(dir, id) {
  const h = hermesSession(dir, id);
  return h ? fromHermesSession({ messages: h.messages }).events : [];
}
export function claudeImportEvents(dir, id) {
  for (const folder of claudeFolders(dir)) {
    const p = path.join(folder, `${id}.jsonl`);
    try {
      return fromClaudeTranscript(fs.readFileSync(p, 'utf8')).events;
    } catch {}
  }
  return [];
}

/**
 * "Continue" on an external session: a domek chat that resumes it (`--resume <id>`). The chat file starts with a copy of
 * the session so far (the chat view, the history transcript and the summary read it), then the message is sent.
 * A chat that already continues this session (double click, two pages) gets the message instead.
 * → { ok, chatId } · { ok:false, error }
 */
export function externalContinue(dir, agentIn, id, text, opts = {}) {
  const agent = agentId(agentIn);
  const a = ADAPTERS[agent];
  // before anything else: a missing id must never match a chat (resumedFrom undefined, sessionId null)
  if (typeof id !== 'string' || !a.external.idOk(id)) return { ok: false, error: 'invalid session id' };
  // an agent with no chat mode (Antigravity) is continued in a terminal, not here
  if (!a.external.continueAsChat) return { ok: false, error: `${a.label} sessions cannot be continued as a chat – continue it in a terminal (${a.bin} --resume ${id})` };
  const msg = typeof text === 'string' ? text.trim() : '';
  if (!msg) return { ok: false, error: 'empty message' };
  const runs = listRuns(dir);
  // one engine per session – never a chat --resume next to a live terminal on the same id
  if (liveTerminalFor(dir, id, { runs })) return { ok: false, error: TERMINAL_BUSY, terminal: true };
  const existing = runs.find((r) => r.kind === 'session' && r.mode === 'chat' && (r.sessionId === id || r.resumedFrom === id));
  if (existing) {
    const r = chatSend(dir, existing.id, msg, { onChange: opts?.onChange || null });
    return r.ok ? { ok: true, chatId: existing.id } : r;
  }
  const view = externalSession(dir, agent, id);
  if (!view.ok) return view;
  const o = opts && typeof opts === 'object' ? opts : {};
  if (o.permissionMode != null && typeof o.permissionMode !== 'string') return { ok: false, error: 'invalid permission mode' };
  const start = chatStart(dir, { agent, permissionMode: o.permissionMode || null, model: null });
  if (!start.ok) return start;
  const chatId = start.chatId;
  const run = readRun(dir, chatId);
  Object.assign(run, {
    sessionId: id,
    resumedFrom: id,
    external: true,
    prompt: view.autoTitle || msg,
    // the user's name of the external session goes with it onto the chat (locked); else the automatic one
    ...(view.nameLocked ? { name: view.title, nameLocked: true, autoName: `${SESSION_NAME}: ${oneLine(view.autoTitle || msg, 60)}` } : { name: `${SESSION_NAME}: ${oneLine(view.autoTitle || msg, 60)}` }),
    startedAt: view.startedAt || run.startedAt,
    chat: { ...run.chat, resumable: true },
  });
  saveRun(dir, run);
  const lines = a.external.importEvents(dir, id).map((ev) => JSON.stringify({ ...ev, imported: true }));
  fs.writeFileSync(runFile(dir, chatId, 'jsonl'), lines.length ? lines.join('\n') + '\n' : '');
  const r = chatSend(dir, chatId, msg, { onChange: o.onChange || null });
  if (!r.ok) {
    deleteRun(dir, chatId);
    return r;
  }
  return { ok: true, chatId };
}

/** Every agent's external sessions of the folder (the adapters' external.list), newest activity first (limit in total). */
export function listExternal(dir, { known = new Set(), limit = EXTERNAL_LIMIT, now = Date.now() } = {}) {
  const all = [];
  for (const id of ADAPTER_IDS) {
    try {
      all.push(...ADAPTERS[id].external.list(dir, { known, limit, now }));
    } catch {}
  }
  all.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''));
  return all.slice(0, limit);
}

/** For tests: forget the caches. */
export function clearExternalCache() {
  metaCache.clear();
  listCache.clear();
  hermesCache.clear();
  viewCache.clear();
  clearAgyExternalCache();
}
