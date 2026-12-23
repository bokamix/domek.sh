// Per-agent read-only readers for external Claude Code and Hermes Agent sessions.
// Extracted from src/external.js so src/agents/claude.js and src/agents/hermes.js do not import src/external.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { UUID_RE, HERMES_ID_RE } from '../agents/meta.js';
import { fromClaudeTranscript, fromHermesSession, titlePrompt } from './transcript-utils.js';
import { chatEntries, turnInProgress } from './chat-entries.js';
import { subagentThread } from '../agents/subagents.js';
import { shellView, SHELL_REF_RE } from './shells.js';
import { claudeSessionBg, hermesSessionBg } from '../bg/index.js';
import { liveProcesses } from '../bg/hermes.js';
import { subagentQueries, OPTIONAL_QUERIES, hermesSubagentStates, sessionRowQuery, rowsQuery, HERMES_SID } from '../agents/hermes-subagents.js';
import { hermesEntries } from '../agents/hermes-live.js';
import { contextView } from '../core/context-window.js';
import { openOutsideFor } from './external-live.js';

export { UUID_RE, HERMES_ID_RE };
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

export function claudeFolders(dir) {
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
    if (ev.type === 'custom-title' && typeof ev.customTitle === 'string' && ev.customTitle.trim()) customTitle = ev.customTitle.trim();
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
    title: oneLine(first, 120),
    prompted: t.prompts.length > 0 || t.systemNotes > 0,
    summary: oneLine(summary || lastAnswer, 300),
    messages: full ? entries.filter((e) => e.role === 'user' || e.role === 'assistant').length : null,
    model: t.model,
    customTitle: customTitle ? oneLine(customTitle, 120) : null,
    headless: /^sdk/.test(entrypoint || ''),
    prompt: String(first || '').slice(0, 600),
    helper: helperKind(text.slice(0, 40000)),
  };
}

/** Recognizes helper sessions opened for "New automation → With Claude" / "Improve with Claude". */
export function helperKind(prompt) {
  const p = String(prompt || '');
  if (!/(DOMEK|ZENOBLUE|ZENOBOT|CCS)_RETURN_FILE/.test(p)) return null;
  if (/I want to add a new scheduled automation/.test(p)) return { kind: 'add' };
  const m = /Improve the automation \\?"(.{1,200}?)\\?" \(id:/.exec(p);
  return m ? { kind: 'improve', name: m[1] } : null;
}

/** Groups runs of one job started from elsewhere by stripping trailing date/number suffixes. */
export function runGroupOf(customTitle, prompt) {
  const t = String(customTitle || '')
    .replace(/[\s·:#_-]*(\d{4}-\d{2}-\d{2}(?:[ T_]?\d{1,2}[:.]?\d{2}(?:[:.]?\d{2})?)?|\d+)\s*$/, '')
    .trim();
  if (t) return t;
  return oneLine(prompt, 80);
}

const jobText = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const jobWords = (s) => new Set(jobText(s).split(' ').filter((w) => w.length > 2));

/** Returns the project automation that an external run duplicates, or null. */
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
      const qw = jobWords(String(s.prompt).slice(0, 600));
      let common = 0;
      for (const w of pw) if (qw.has(w)) common++;
      score = common / Math.max(1, Math.min(pw.size, qw.size));
    }
    if (score >= 0.7 && (!best || score > best.score)) best = { id: s.id, name: s.name || s.id, score };
  }
  return best ? { id: best.id, name: best.name } : null;
}

const metaCache = new Map();
const listCache = new Map();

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
    const row = claudeRow(f, ok, now);
    if (row) out.push(row);
  }
  return out;
}

/** A transcript as a row of the list, or null (a sub-agent's, an empty one, another folder's). */
function claudeRow(f, ok, now) {
  const m = cachedMeta(f);
  if (!m || !(m.title || m.prompted || m.helper) || m.sidechain || !ok.includes(m.cwd)) return null;
  const live = openOutsideFor(f.id, now);
  const headless = !!m.headless && !m.helper && !live;
  const recent = now - f.mtimeMs < ACTIVE_MS;
  return {
    agent: 'claude',
    sessionId: f.id,
    title: m.helper ? helperTitle(m.helper) : m.customTitle || m.title,
    prompt: m.prompt,
    headless,
    group: headless ? runGroupOf(m.customTitle, m.prompt) : null,
    helper: m.helper ? m.helper.kind : null,
    summary: m.summary,
    startedAt: m.startedAt || new Date(f.mtimeMs).toISOString(),
    lastAt: new Date(f.mtimeMs).toISOString(),
    active: recent || !!live,
    // open in a terminal right now, for sure (external-live.js) – then also whether a turn runs in it
    ...(live ? { open: true, working: live.busy ?? recent } : {}),
    messages: m.messages,
    model: m.model,
  };
}

/** One Claude Code session of the folder as a row of the list (whatever its age), or null. */
export function claudeExternalRow(dir, id, now = Date.now()) {
  if (!UUID_RE.test(String(id || ''))) return null;
  for (const folder of claudeFolders(dir)) {
    const file = path.join(folder, `${id}.jsonl`);
    try {
      const st = fs.statSync(file);
      if (st.isFile()) return claudeRow({ id, file, size: st.size, mtimeMs: st.mtimeMs }, variants(dir), now);
    } catch {}
  }
  return null;
}

// ---------- Hermes Agent (state.db) ----------

let sqlite;
function sqliteModule() {
  if (sqlite !== undefined) return sqlite;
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

const hermesCache = new Map();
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
 * 246: the times of a Hermes session's messages (and of its children's – sub-agents, a compressed continuation) since
 * `sinceSec` – [{ session_id, role, timestamp, calls, asks }], never a text; null without a readable state.db.
 */
export function hermesWorkRows(id, sinceSec = 0) {
  if (!HERMES_ID_RE.test(String(id || ''))) return null;
  return withHermesDb((db) =>
    db
      .prepare(
        `SELECT session_id, role, timestamp, COALESCE(tool_calls, '') NOT IN ('', '[]') AS calls, COALESCE(tool_calls, '') LIKE '%"clarify"%' AS asks
         FROM messages WHERE timestamp >= ? AND session_id IN (SELECT id FROM sessions WHERE id = ? OR parent_session_id = ?) ORDER BY timestamp, id`,
      )
      .all(sinceSec, id, id),
  );
}

/** Every folder Hermes worked in (top-level sessions with a message) with its newest activity – [{ dir, lastMs }]. */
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

// ---------- one session: view and subagents ----------

const viewCache = new Map();

/** One Hermes session of the folder for the view → { entries, title, startedAt, lastAt, active, model, subagents } or { ok:false, error }. */
export function hermesExternalView(dir, id, now = Date.now()) {
  const h = hermesSession(dir, id);
  if (!h) return { ok: false, error: 'no such Hermes session in this folder' };
  const t = fromHermesSession({ messages: h.messages });
  const entries = chatEntries(t.events);
  const last = h.s.last_activity_at || h.s.ended_at || h.s.started_at;
  const active = !h.s.ended_at && typeof last === 'number' && now - last * 1000 < ACTIVE_MS;
  const bg = hermesBgOf(entries, String(id), { live: active, now });
  return { entries, title: oneLine(h.s.title || titlePrompt(t.prompts), 120), startedAt: secs(h.s.started_at), lastAt: secs(last), active, model: h.s.model || null, ...bg };
}

/** Background tasks of one Hermes session → { bg, subagents }. */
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

/** One Claude Code session of the folder for the view (same shape as hermesExternalView). */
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
    c = { key, meta, entries: chatEntries(t.events), signals: t.bgSignals, context: t.context };
    if (viewCache.size > 50) viewCache.clear();
    viewCache.set(file, c);
  }
  if (c.meta.sidechain || !variants(dir).includes(c.meta.cwd)) return { ok: false, error: 'no such Claude Code session in this folder' };
  const recent = now - st.mtimeMs < ACTIVE_MS;
  const open = openOutsideFor(id, now);
  const active = recent || !!open; // open in a terminal, however long idle: taking it over warns
  const bg = claudeSessionBg(c.entries, { transcriptPath: file, signals: c.signals, live: active, now });
  return { entries: c.entries, title: c.meta.title, startedAt: c.meta.startedAt, lastAt: new Date(st.mtimeMs).toISOString(), active, ...(open ? { working: open.busy ?? (recent && turnInProgress(c.entries)) } : {}), model: c.meta.model, context: contextView(c.context), ...bg };
}

/** Subagent/shell view of a Claude external session already validated into viewCache. */
export function externalClaudeSubagentCached(dir, id, agentId, { active = false, now = Date.now() } = {}) {
  for (const folder of claudeFolders(dir)) {
    const p = path.join(folder, `${id}.jsonl`);
    const c = viewCache.get(p);
    if (c && SHELL_REF_RE.test(String(agentId || ''))) return shellView(c.entries, agentId, { signals: c.signals, live: active, now });
    if (c) return subagentThread(p, agentId, { parentEntries: c.entries, signals: c.signals, live: active, now });
  }
  return { ok: false, error: 'no such Claude Code session in this folder' };
}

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

/** One sub-agent of an external Hermes session (read-only). */
export function externalHermesSubagent(dir, id, agentId, now = Date.now()) {
  const v = hermesExternalView(dir, id, now);
  if (!v || v.ok === false) return v || { ok: false, error: 'no such session in this folder' };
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
    const card = hermesSubagentStates(parentEntries, hermesSubData(db, parent), { live: v.active, now }).find((s) => s.agentId === agentId);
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

/** Clears cached Claude and Hermes external session listings and views (used by tests and clearExternalCache). */
export function clearReaderCaches() {
  metaCache.clear();
  listCache.clear();
  hermesCache.clear();
  viewCache.clear();
}
