// Reading the history across projects for domek-control (168): search_sessions, session_summary, project_timeline.
// Read only – nothing here starts a model (a missing summary is never started: a shortened transcript is given instead).
//
// Sources per project: domek.sh's own history (runs/<id>.jsonl – chats, terminal sessions, automation runs; a live
// terminal whose .jsonl is not written yet is read from the agent's own transcript) and the sessions started outside
// domek.sh in that folder (src/external.js – Claude Code, Hermes, Antigravity).
import fs from 'node:fs';
import path from 'node:path';
import { listRuns, readRun, readStream, runFile, validRunId } from '../core/store.js';
import { chatEntries, sessionMessages } from './chat.js';
import { sessionTitleOf } from './session.js';
import { listExternal, externalSession, knownSessionIds } from './external.js';
import { journalPage } from './journal.js';
import { plainEntries } from '../mcp/session-mcp.js';
import { ADAPTER_IDS } from '../agents/index.js';

export const SEARCH_LIMIT_DEFAULT = 10;
export const SEARCH_LIMIT_MAX = 30;
export const SEARCH_DAYS_DEFAULT = 30;
export const SEARCH_TIME_MS = 8000; // the whole search; what was not read by then is reported as truncated
export const STREAM_MAX_BYTES = 8 * 1024 * 1024; // a bigger runs/<id>.jsonl is searched by its title / prompt / summary only
export const SUMMARY_MAX = 8000; // the transcript part of session_summary (newest messages kept)
const SNIPPET = 90; // characters on each side of a hit

const ms = (v) => {
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? t : 0;
};
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** The last moment of a history entry. */
const lastOf = (r) => Math.max(ms(r.startedAt), ms(r.finishedAt), ms(r.turn?.startedAt));
const kindOf = (r) => (r.kind === 'session' ? (r.mode === 'chat' ? 'chat' : 'session') : 'run');
const titleOf = (r) => (r.kind === 'session' ? sessionTitleOf(r) : r.name || r.scheduleId || 'Run');
const isListed = (r) => r && r.status !== 'missed' && r.status !== 'skipped' && r.agent !== 'shell';

/** The messages of a domek history entry as plain lines (session-mcp plainEntries). Never throws. */
export async function runEntries(dir, run) {
  try {
    let size = 0;
    try {
      size = fs.statSync(runFile(dir, run.id, 'jsonl')).size;
    } catch {}
    let entries = [];
    if (size && size <= STREAM_MAX_BYTES) entries = chatEntries(readStream(dir, run.id).events);
    // a live terminal session: its .jsonl is written when it ends – the agent's own transcript until then
    if (!entries.length && run.kind === 'session' && run.mode !== 'chat' && run.sessionId) {
      // 179: every conversation of the terminal (/clear, /resume) – the chain the entry keeps
      const r = await sessionMessages({ agent: run.agent || 'claude', sessionId: run.sessionId, sessionIds: run.sessionIds || null, sessionSources: run.sessionSources || null, cwd: run.cwd || dir }, 0);
      if (r?.ok && Array.isArray(r.entries)) entries = r.entries;
    }
    // an automation run's prompt is not in its stream (claude -p does not echo it)
    if (run.kind !== 'session' && run.prompt && !entries.some((e) => e.role === 'user')) entries = [{ role: 'user', text: String(run.prompt) }, ...entries];
    return plainEntries(entries);
  } catch {
    return [];
  }
}

function externalEntries(dir, agent, id) {
  try {
    const v = externalSession(dir, agent, id, 0);
    return v?.ok ? { view: v, lines: plainEntries(v.entries || []) } : null;
  } catch {
    return null;
  }
}

/** "what we look for" → lower-case words; a hit needs all of them. */
const termsOf = (q) => [...new Set(String(q || '').toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 12);

/** The best line of a document (whole phrase first, then the first word) and a snippet around it, or null. */
function match(texts, terms, phrase) {
  const all = texts.join('\n').toLowerCase();
  if (!terms.every((t) => all.includes(t))) return null;
  const find = (needle) => {
    for (const t of texts) {
      const k = t.toLowerCase().indexOf(needle);
      if (k >= 0) return { t, k, n: needle.length };
    }
    return null;
  };
  const hit = (phrase && find(phrase)) || terms.map(find).find(Boolean);
  if (!hit) return { snippet: '', hits: 0 };
  const a = Math.max(0, hit.k - SNIPPET);
  const b = Math.min(hit.t.length, hit.k + hit.n + SNIPPET);
  const snippet = `${a > 0 ? '…' : ''}${oneLine(hit.t.slice(a, b))}${b < hit.t.length ? '…' : ''}`;
  let hits = 0;
  for (const t of terms) hits += all.split(t).length - 1;
  return { snippet, hits };
}

/**
 * Full-text search over the history of the given project folders. → { results: [{ session_id, project, source, agent,
 * kind, title, at, snippet }], searched, truncated? }. source: "domek" (its history entry – read it with
 * session_summary) | "external" (started outside domek.sh).
 */
export async function searchSessions(dirs, { query, days = SEARCH_DAYS_DEFAULT, limit = SEARCH_LIMIT_DEFAULT, now = Date.now(), timeMs = SEARCH_TIME_MS } = {}) {
  const terms = termsOf(query);
  if (!terms.length) return { error: 'Pass "query" (words to look for).' };
  const phrase = oneLine(query).toLowerCase();
  const d = Number(days);
  const since = Number.isFinite(d) && d > 0 ? now - d * 86400e3 : 0;
  const max = Math.min(Math.max(Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : SEARCH_LIMIT_DEFAULT, 1), SEARCH_LIMIT_MAX);
  const deadline = Date.now() + timeMs;
  const results = [];
  let searched = 0;
  let truncated = false;
  // candidates of all projects first, newest first – the time budget goes to what is most likely wanted
  const cands = [];
  for (const dir of dirs) {
    let runs = [];
    try {
      runs = listRuns(dir);
    } catch {}
    for (const r of runs) if (isListed(r) && lastOf(r) >= since) cands.push({ dir, run: r, at: lastOf(r) });
    try {
      for (const x of listExternal(dir, { known: knownSessionIds(runs), now })) if (ms(x.lastAt) >= since) cands.push({ dir, ext: x, at: ms(x.lastAt) });
    } catch {}
  }
  cands.sort((a, b) => b.at - a.at);
  for (const c of cands) {
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }
    searched++;
    let row, texts;
    if (c.run) {
      const r = c.run;
      const recap = r.recap?.state === 'done' && !r.recap.skipped && !r.recap.failed ? r.recap.summary || '' : '';
      texts = [titleOf(r), r.prompt || '', recap, r.kind !== 'session' ? r.result || r.error || '' : '', ...(await runEntries(c.dir, r)).map((l) => l.text)].filter(Boolean);
      row = { session_id: r.id, project: c.dir, source: 'domek', agent: r.agent || 'claude', kind: kindOf(r), title: titleOf(r), at: new Date(c.at).toISOString() };
    } else {
      const x = c.ext;
      const e = externalEntries(c.dir, x.agent, x.sessionId);
      texts = [x.title || '', x.prompt || '', x.summary || '', ...(e ? e.lines.map((l) => l.text) : [])].filter(Boolean);
      row = { session_id: x.sessionId, project: c.dir, source: 'external', agent: x.agent, kind: 'session', title: x.title || x.prompt || '', at: x.lastAt || null, ...(x.active ? { active: true } : {}) };
    }
    const m = match(texts, terms, phrase);
    if (!m) continue;
    results.push({ ...row, snippet: m.snippet, _hits: m.hits });
  }
  // newest first; on the same day the one with more hits
  const out = results.slice(0, 500).sort((a, b) => ms(b.at) - ms(a.at) || b._hits - a._hits).slice(0, max).map(({ _hits, ...x }) => x);
  return { query: oneLine(query), ...(since ? { days: d } : {}), results: out, found: results.length, searched, ...(truncated ? { truncated: true, note: `stopped after ${Math.round(timeMs / 1000)} s – narrow it with "project" or "days"` } : {}) };
}

/** The newest messages that fit in max characters, in order; how many were left out. */
function tail(lines, max = SUMMARY_MAX) {
  const out = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const n = lines[i].text.length + 20;
    if (out.length && size + n > max) break;
    out.unshift({ role: lines[i].role, text: lines[i].text.length > max ? `${lines[i].text.slice(0, max)}…` : lines[i].text, ...(lines[i].from ? { from: lines[i].from } : {}) });
    size += n;
  }
  return { messages: out, ...(lines.length > out.length ? { omitted: `${lines.length - out.length} older message(s)` } : {}) };
}

/**
 * One session (or run) of the history: its summary (recap) when it has one, else its newest messages. id: a domek
 * history id or an external session id (search_sessions / list_sessions). → the view, or { error }.
 */
export async function sessionSummary(dirs, id) {
  if (typeof id !== 'string' || !id) return { error: 'Pass "session_id".' };
  if (validRunId(id)) {
    for (const dir of dirs) {
      let run = null;
      try {
        run = readRun(dir, id);
      } catch {}
      if (!run) continue;
      const base = { session_id: id, project: dir, source: 'domek', agent: run.agent || 'claude', kind: kindOf(run), title: titleOf(run), startedAt: run.startedAt || null, finishedAt: run.finishedAt || null, status: run.status || null };
      if (run.kind !== 'session' && (run.result || run.error)) base.result = String(run.result || run.error).slice(0, 2000);
      const rc = run.recap;
      if (rc?.state === 'done' && !rc.skipped && !rc.failed && rc.summary) {
        return { ...base, from: 'summary', summary: rc.summary, ...(rc.steps?.length ? { steps: rc.steps } : {}), ...(rc.files?.length ? { files: rc.files } : {}), ...(rc.todo?.length ? { todo: rc.todo } : {}) };
      }
      // a shell session's content is never sent to a model, nor read back here (session.js)
      if (run.agent === 'shell') return { ...base, from: 'none', note: 'a shell session – its content is not summarized or shown' };
      return { ...base, from: 'transcript', ...tail(await runEntries(dir, run)) };
    }
  }
  for (const dir of dirs) {
    for (const agent of ADAPTER_IDS) {
      const e = externalEntries(dir, agent, id);
      if (!e) continue;
      return { session_id: id, project: dir, source: 'external', agent, kind: 'session', title: e.view.title || '', startedAt: e.view.startedAt || null, lastAt: e.view.lastAt || null, ...(e.view.active ? { active: true } : {}), from: 'transcript', ...tail(e.lines) };
    }
  }
  return { error: `no session "${id}"${dirs.length > 1 ? '' : ' in this project'}` };
}

export const TIMELINE_LIMIT_DEFAULT = 10;
export const TIMELINE_LIMIT_MAX = 50;

/** The project's journal (048 / 169): newest first. since: an ISO date / time or a number of days. */
export function projectTimeline(dir, { since = null, limit = TIMELINE_LIMIT_DEFAULT, now = Date.now() } = {}) {
  const max = Math.min(Math.max(Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : TIMELINE_LIMIT_DEFAULT, 1), TIMELINE_LIMIT_MAX);
  let from = 0;
  if (since != null && since !== '') {
    const n = Number(since);
    from = Number.isFinite(n) ? now - n * 86400e3 : ms(since);
    if (!from) return { error: '"since" must be a date (2026-12-01, ISO time) or a number of days' };
  }
  // the same paging as the app's Timeline (src/journal.js journalPage – newest by `to`, Build history's entries included)
  const { page, total, more } = journalPage(dir, { since: from, limit: max });
  const entries = page.map((e) => ({ from: e.from || null, to: e.to, ...(e.title ? { title: String(e.title) } : {}), summary: String(e.summary || ''), ...(Array.isArray(e.points) && e.points.length ? { points: e.points.map(String) } : {}), ...(e.backfill ? { written_later: true } : {}) }));
  return { project: dir, name: path.basename(dir), entries, ...(more ? { more } : {}), ...(!total ? { note: 'no journal entries yet (the journal is written in the background while the project is active)' } : {}) };
}
