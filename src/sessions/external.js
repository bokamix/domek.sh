// Sessions of the project folder that domek did not start ("external"): Claude Code, Hermes Agent, and Google
// Antigravity conversations of the folder. Per-agent Claude and Hermes readers live in src/external-readers.js
// (imported by the adapters in src/agents/); this module dispatches across all adapters and handles continuation.
import fs from 'node:fs';
import { SESSION_NAME } from '../agents/meta.js';
import {
  UUID_RE,
  HERMES_ID_RE,
  ACTIVE_MS,
  EXTERNAL_LIMIT,
  claudeProjectsRoot,
  encodeClaudeDir,
  hermesHome,
  helperKind,
  runGroupOf,
  sameJobAs,
  knownSessionIds,
  listClaudeExternal,
  listHermesExternal,
  hermesFolders,
  hermesExternalView,
  hermesBgOf,
  claudeExternalView,
  claudeExternalRow,
  externalClaudeSubagentCached,
  externalHermesSubagent,
  hermesImportEvents,
  claudeImportEvents,
  clearReaderCaches,
} from './external-readers.js';
import { chatStart, chatSend } from './chat.js';
import { turnInProgress } from './chat-entries.js';
import { runFile } from '../core/store-io.js';
import { saveRun, readRun, deleteRun } from '../core/store-runs.js';
import { listRuns } from '../core/store.js';
import { externalName } from '../core/names.js';
import { openOutside } from './external-live.js';
import { liveTerminalFor, TERMINAL_BUSY } from './session-guard.js';
import { ADAPTERS, ADAPTER_IDS, agentId } from '../agents/index.js';
import { clearAgyExternalCache } from '../agents/antigravity.js';

export {
  UUID_RE,
  HERMES_ID_RE,
  ACTIVE_MS,
  EXTERNAL_LIMIT,
  claudeProjectsRoot,
  encodeClaudeDir,
  hermesHome,
  helperKind,
  runGroupOf,
  sameJobAs,
  knownSessionIds,
  listClaudeExternal,
  listHermesExternal,
  hermesFolders,
  hermesExternalView,
  hermesBgOf,
  claudeExternalView,
  hermesImportEvents,
  claudeImportEvents,
};

const oneLine = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** The validated transcript of an external session → { ok, agent, sessionId, title, entries, … } or an error. */
export function externalSession(dir, agentIn, id, since = 0, now = Date.now()) {
  const agent = agentId(agentIn);
  const v = ADAPTERS[agent].external.view(dir, id, now);
  if (!v || v.ok === false) return v || { ok: false, error: 'no such session in this folder' };
  const { entries, title, startedAt, lastAt, active, model, subagents = [], shells = [], context = null } = v;
  const bg = Array.isArray(v.bg) ? v.bg : [];
  let next = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].role === 'user') {
      next = i;
      break;
    }
  }
  const from = Math.max(0, Math.min(Number(since) || 0, entries.length));
  const named = externalName(dir, id);
  return { ok: true, external: true, agent, sessionId: id, title: named || title, autoTitle: title, nameLocked: !!named, cwd: dir, startedAt, lastAt, active, working: v.working ?? (active && turnInProgress(entries)), model, context, bg, subagents, shells, from, entries: entries.slice(from), next, total: entries.length };
}

/** One sub-agent of an external Claude Code / Hermes / Antigravity session (read-only). */
export function externalSubagent(dir, id, agentId, now = Date.now()) {
  if (!UUID_RE.test(String(id || '')) && HERMES_ID_RE.test(String(id || ''))) return externalHermesSubagent(dir, String(id), String(agentId ?? ''), now);
  const r = externalSession(dir, 'claude', id, Number.MAX_SAFE_INTEGER, now); // validates – and fills viewCache
  if (!r.ok) return ADAPTERS.antigravity.external.subagent?.(dir, String(id || ''), String(agentId ?? ''), now) || r;
  return externalClaudeSubagentCached(dir, id, agentId, { active: r.active, now });
}

/**
 * "Continue" on an external session: a domek chat that resumes it (`--resume <id>`).
 * → { ok, chatId } · { ok:false, error }
 */
export function externalContinue(dir, agentIn, id, text, opts = {}) {
  const agent = agentId(agentIn);
  const a = ADAPTERS[agent];
  if (typeof id !== 'string' || !a.external.idOk(id)) return { ok: false, error: 'invalid session id' };
  if (!a.external.continueAsChat) return { ok: false, error: `${a.label} sessions cannot be continued as a chat – continue it in a terminal (${a.bin} --resume ${id})` };
  const msg = typeof text === 'string' ? text.trim() : '';
  if (!msg) return { ok: false, error: 'empty message' };
  const runs = listRuns(dir);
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

const placeOf = new Map(); // session id → { dir (null: in none of the projects), row, at }
const PLACE_MS = 10_000;
const ROW_MS = 3000; // a working session writes all the time – its transcript is not read again on every poll

/**
 * The sessions open in a terminal outside domek.sh right now (external-live.js) that belong to these projects –
 * projects: Map dir → its history entries. One without a conversation yet (a fresh or just cleared claude) or that
 * domek.sh has in the project's history (taken over) is not listed. → [{ ...row of listExternal, dir, openedAt }]
 */
export function listOpenOutside(projects, now = Date.now()) {
  const out = [];
  const open = openOutside(now);
  if (!open.length) return out;
  if (placeOf.size > 500) placeOf.clear();
  for (const s of open) {
    if (out.some((x) => x.sessionId === s.sessionId)) continue; // the same conversation in two terminals
    const p = placeOf.get(s.sessionId);
    const dirs = p && (p.dir ? projects.has(p.dir) : now - p.at < PLACE_MS) ? [p.dir].filter(Boolean) : [...projects.keys()];
    let hit = p?.row && projects.has(p.dir) && now - p.at < ROW_MS ? { ...p.row, working: s.busy ?? p.row.working } : null;
    const kept = !!hit;
    for (const dir of kept ? [] : dirs) {
      const row = claudeExternalRow(dir, s.sessionId, now);
      if (row) {
        hit = { ...row, dir, openedAt: new Date(s.startedAt).toISOString() };
        break;
      }
    }
    if (!kept && (hit || dirs.length)) placeOf.set(s.sessionId, { dir: hit?.dir || null, row: hit, at: now });
    if (hit && !knownSessionIds(projects.get(hit.dir)).has(s.sessionId)) out.push(hit);
  }
  return out;
}

/** For tests: forget the caches. */
export function clearExternalCache() {
  placeOf.clear();
  clearReaderCaches();
  clearAgyExternalCache();
}
