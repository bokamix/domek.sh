// Live Claude Code terminal Messages and sub-agent thread views.
// Extracted from src/chat.js so src/agents/claude.js does not import src/chat.js.
import fs from 'node:fs';
import path from 'node:path';
import { claudeTranscriptPath, fromClaudeTranscript } from '../sessions/transcript-utils.js';
import { chatEntries, turnInProgress } from '../sessions/chat-entries.js';
import { syncLiveSession, conversationMark } from '../sessions/live-session.js';
import { claudeSessionBg } from '../bg/index.js';
import { shellView, SHELL_REF_RE } from '../sessions/shells.js';
import { subagentThread } from './subagents.js';
import { contextView } from '../core/context-window.js';

/** Claude Code's part of sessionMessages (adapter src/agents/claude.js live.messages). */
export function claudeSessionMessages(info, since = 0) {
  syncLiveSession(info); // /clear, /resume – the conversation its hooks say is current
  if (!info.sessionId) return { ok: true, source: 'none', reason: 'this session has no Claude session id' };
  const c = (info.msgCache ||= { path: null, key: '', entries: [], signals: [], firstKey: info.freshConversation ? '' : null });
  readSegment(info, info.sessionId, c);
  const prev = earlierSegments(info);
  const br = branchSegment(info, info.sessionId, c);
  let all = br ? br.entries : c.path ? c.entries : [];
  if (prev.length) {
    const head = [];
    for (const p of prev) head.push(...p.entries, conversationMark(p.next));
    all = head.concat(all);
  }
  let next = all.length;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].role === 'user') {
      next = i;
      break;
    }
  }
  const from = Math.max(0, Math.min(Number(since) || 0, all.length));
  if (c.firstKey === null) c.firstKey = c.path ? c.key : '';
  const moved = (c.path ? c.key : '') !== c.firstKey;
  const cur = c.path ? c.entries : [];
  let bg = claudeSessionBg(cur, { transcriptPath: c.path, sessionId: info.sessionId, signals: c.signals, live: true });
  if (br && br.mode !== 'own' && br.head.path) {
    const o = claudeSessionBg(br.head.entries, { transcriptPath: br.head.path, sessionId: info.branch.parentSessionId, signals: br.head.signals, live: false });
    bg = { bg: [...o.bg, ...bg.bg], subagents: [...o.subagents, ...bg.subagents], shells: [...o.shells, ...bg.shells] };
  }
  for (const p of prev) {
    const o = claudeSessionBg(p.entries, { transcriptPath: p.path, sessionId: p.id, signals: p.signals, live: false });
    bg = { bg: [...o.bg, ...bg.bg], subagents: [...o.subagents, ...bg.subagents], shells: [...o.shells, ...bg.shells] };
  }
  const conv = (prev.length ? [...prev.map((p) => p.id), info.sessionId].join(',') : info.sessionId) + (br ? `:${br.mode}` : '');
  return { ok: true, source: 'claude', found: !!c.path || prev.length > 0 || !!br?.entries.length, from, entries: all.slice(from), next, total: all.length, working: moved && turnInProgress(cur), conv, context: c.path ? contextView(c.context) : null, ...bg };
}

/**
 * 237: the background work of a live terminal's current conversation (the pages' Task[], live) – the part of
 * claudeSessionMessages the session list needs, on the same cache (info.msgCache). null = no transcript (yet).
 */
export function claudeLiveBg(info) {
  if (!info?.sessionId) return null;
  const c = (info.msgCache ||= { path: null, key: '', entries: [], signals: [], firstKey: info.freshConversation ? '' : null });
  readSegment(info, info.sessionId, c);
  if (!c.path) return null;
  return claudeSessionBg(c.entries, { transcriptPath: c.path, sessionId: info.sessionId, signals: c.signals, live: true }).bg;
}

/** One conversation's transcript into its cache { path, key, entries, signals } (re-read when size / mtime change). */
function readSegment(info, id, c) {
  if (!c.path || !fs.existsSync(c.path)) {
    const hint = info.transcriptHints?.[id];
    c.path = claudeTranscriptPath(id) || (hint && path.basename(hint) === `${id}.jsonl` && fs.existsSync(hint) ? hint : null);
  }
  if (!c.path) return c;
  try {
    const st = fs.statSync(c.path);
    const key = `${st.size}:${st.mtimeMs}`;
    if (key !== c.key) {
      const t = fromClaudeTranscript(fs.readFileSync(c.path, 'utf8'));
      c.entries = chatEntries(t.events);
      c.signals = t.bgSignals;
      c.context = t.context; // 211: the newest answer's input (only the current conversation's is shown)
      c.key = key;
    }
  } catch {
    c.path = null;
  }
  return c;
}

/** The earlier conversations of a terminal (info.sessionIds before the current one) that have a transcript. */
function earlierSegments(info) {
  const ids = Array.isArray(info.sessionIds) ? info.sessionIds.filter((id) => id !== info.sessionId) : [];
  if (!ids.length) return [];
  const cache = (info.segCache ||= {});
  const order = [...ids, info.sessionId];
  const out = [];
  ids.forEach((id) => {
    const c = readSegment(info, id, (cache[id] ||= { path: null, key: '', entries: [], signals: [] }));
    const next = info.sessionSources?.[order[order.indexOf(id) + 1]] || null;
    const br = branchSegment(info, id, c);
    if (br && br.mode !== 'own' && br.entries.length) out.push({ id, path: c.path || br.head.path, entries: br.entries, signals: c.path ? c.signals : br.head.signals, next });
    else if (c.path && c.entries.length) out.push({ id, path: c.path, entries: c.entries, signals: c.signals, next });
  });
  return out;
}

const tsOf = (o) => (typeof o?.timestamp === 'string' ? Date.parse(o.timestamp) : NaN);
const jsonLines = (text) => {
  const out = [];
  for (const l of String(text).split('\n')) {
    if (!l.trim()) continue;
    try {
      out.push({ l, o: JSON.parse(l) });
    } catch {}
  }
  return out;
};
const branchMark = (text) => ({ type: 'mark', kind: 'branch', text });

/**
 * A branch (`--resume <parent> --fork-session --session-id <new>`) – shows the parent's conversation up to the branch
 * until or alongside the branch's own transcript.
 */
export function branchSegment(info, id, c) {
  const b = info?.branch;
  if (!b || id !== b.sessionId || !/^[0-9a-f-]{36}$/i.test(String(b.parentSessionId || ''))) return null;
  const at = Date.parse(b.at || '');
  const h = (info.branchCache ||= { path: null, key: '', entries: [], signals: [], uuids: new Set(), ownKey: '', copy: false });
  if (!h.path || !fs.existsSync(h.path)) h.path = claudeTranscriptPath(b.parentSessionId);
  if (h.path) {
    try {
      const st = fs.statSync(h.path);
      const key = `${st.size}:${st.mtimeMs}`;
      if (key !== h.key) {
        const kept = jsonLines(fs.readFileSync(h.path, 'utf8')).filter(({ o }) => !Number.isFinite(at) || !Number.isFinite(tsOf(o)) || tsOf(o) <= at);
        const t = fromClaudeTranscript(kept.map((x) => x.l).join('\n'));
        h.entries = chatEntries(t.events);
        h.signals = t.bgSignals;
        h.uuids = new Set(kept.map(({ o }) => o?.uuid).filter((u) => typeof u === 'string'));
        h.key = key;
        h.ownKey = '';
      }
    } catch {
      h.path = null;
    }
  }
  const name = String(b.parentName || '').trim() || 'the parent session';
  if (!c.path) return { entries: h.entries.length ? [...h.entries, branchMark(`Branched from ${name} – new messages go here`)] : [], mode: 'head', head: h };
  if (c.key !== h.ownKey) {
    let copy = false;
    try {
      for (const { o } of jsonLines(fs.readFileSync(c.path, 'utf8'))) {
        if ((typeof o?.uuid === 'string' && h.uuids.has(o.uuid)) || (Number.isFinite(at) && tsOf(o) < at)) {
          copy = true;
          break;
        }
      }
    } catch {}
    h.copy = copy;
    h.ownKey = c.key;
  }
  if (h.copy || !h.entries.length) return { entries: c.entries, mode: 'own', head: h };
  return { entries: [...h.entries, branchMark(`Branched from ${name}`), ...c.entries], mode: 'splice', head: h };
}

/** Claude Code's part of sessionSubagent (adapter src/agents/claude.js live.subagentThread). */
export function claudeSessionSubagentThread(info, agentId) {
  if (!info.sessionId) return { ok: false, error: 'no sub-agents for this session' };
  if (!info.msgCache?.path) claudeSessionMessages(info, 0);
  const c = info.msgCache;
  const prev = earlierSegments(info);
  const one = (p, entries, signals, live) => (SHELL_REF_RE.test(String(agentId || '')) ? shellView(entries, agentId, { signals, live }) : subagentThread(p, agentId, { parentEntries: entries, signals, live }));
  const h = info.branch && info.branchCache?.path && info.branchCache.entries.length ? info.branchCache : null;
  if (!c?.path && !prev.length && !h) return { ok: false, error: 'no transcript for this session (yet)' };
  const r = c?.path ? one(c.path, c.entries, c.signals, true) : null;
  if (r?.ok) return r;
  const hr = h ? one(h.path, h.entries, h.signals, false) : null;
  if (hr?.ok) return hr;
  for (const p of prev.reverse()) {
    const o = one(p.path, p.entries, p.signals, false);
    if (o?.ok) return o;
  }
  return r || hr || { ok: false, error: 'no transcript for this session (yet)' };
}
