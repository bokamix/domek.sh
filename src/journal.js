// Project journal: every few hours a small model (haiku, like the session summaries) writes a new entry
// about what happened in the project since the previous one – from the conversations (domek sessions and chats,
// Claude Code / Hermes sessions started outside), the automation runs and the git commits. Entries are only added.
//
// Files in the project's data folder (src/migrate.js projectDataPath: ~/.domek/projects/<slug>-<hash>/, or <project>/.domek/ in an old project) – runtime data, never committed:
//   journal.jsonl       – one entry per line: { id, at, from, to, title, summary, points, sources, counts, model, costUsd }
//   journal-state.json  – { lastAttemptAt, lastError, lastCheckedAt, job } (job = the model call in flight)
//   journal.out / .err  – the model's output (read by finalize, like <id>.recap)
//   journal.request     – "Update now" from a process without the project's lock; the lock owner picks it up
//
// Only the process that owns the project's lock (the scheduler: daemon / serve / app) generates – Engine.tick calls
// journalTick. The marker is the `to` of the newest entry: only activity after it is collected. A failure of the model
// writes no entry (the marker stays, the next attempt after the interval covers it all again).
// Shell terminals are listed as a fact only – their content is never sent to a model (as in session.js).
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { dataDir, dataPath, listRuns, readStream, readJson, runFile, runProcessAlive } from './store.js';
import { commandParts } from './runner.js';
import { commandExists, defaultCommand } from './registry.js';
import { transcriptLines } from './transcript.js';
import { cleanAgentEnv } from './agent-env.js';
import { sessionTitleOf, sessionDisplayName } from './session.js';
import { adapterOf } from './agents/index.js';
import { listExternal, knownSessionIds, externalSession } from './external.js';

export const JOURNAL_FILE = 'journal.jsonl';
/** How often the lock owner looks for new content once the interval has passed (it scans transcripts and git). */
export const CHECK_MS = 5 * 60 * 1000;
/** Model calls started by one process at least this far apart (a daemon start must not fire every project at once). */
export const STAGGER_MS = 30 * 1000;
/** A model call still "running" after this long is given up. */
export const JOB_MAX_MS = 15 * 60 * 1000;
/** Work still going on (activity in the last few minutes) waits, so an entry tells its outcome, not its first prompt. */
export const QUIET_MS = 10 * 60 * 1000;
const LIMITS = { sessions: 20, runs: 20, commits: 30, input: 40000 };

const cut = (s, n) => {
  s = String(s ?? '').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
};
const oneLine = (s, n) => cut(String(s || '').replace(/\s+/g, ' '), n);
const ms = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(t) ? t : 0;
};
const iso = (t) => new Date(t).toISOString();

const filePath = (dir, name) => path.join(dataDir(dir), name);
const statePath = (dir) => filePath(dir, 'journal-state.json');
const requestPath = (dir) => filePath(dir, 'journal.request');

function writeJson(p, obj) {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, p);
}
// reads never create the data folder (a project without a file and without history in domek.sh writes nothing)
export const readJournalState = (dir) => readJson(path.join(dataPath(dir), 'journal-state.json'), {}) || {};
const saveState = (dir, st) => writeJson(statePath(dir), st);

/** All entries, oldest first (a broken line is skipped). */
export function readJournal(dir) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(dataPath(dir), JOURNAL_FILE), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e === 'object' && e.to) out.push(e);
    } catch {}
  }
  return out;
}

/** The newest entry without reading the whole file (All projects shows one line per project). */
export function lastJournalEntry(dir) {
  let fd;
  try {
    const p = path.join(dataPath(dir), JOURNAL_FILE);
    const size = fs.statSync(p).size;
    if (!size) return null;
    const n = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(n);
    fd = fs.openSync(p, 'r');
    fs.readSync(fd, buf, 0, n, size - n);
    const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const e = JSON.parse(lines[i]);
        if (e && e.to) return e;
      } catch {}
    }
  } catch {
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

// ---------- what happened since the marker ----------

/** The last moment something happened in a domek run / session (a live terminal's transcript moves too). */
export function activityOf(dir, r) {
  let t = Math.max(ms(r.startedAt), ms(r.finishedAt), ms(r.turn?.startedAt));
  try {
    t = Math.max(t, fs.statSync(runFile(dir, r.id, 'jsonl')).mtimeMs);
  } catch {}
  // the agent's own transcript file (adapter.transcriptFile – Hermes has none of its own)
  if (r.kind === 'session' && r.agent !== 'shell' && r.sessionId) {
    const p = adapterOf(r).transcriptFile(r.sessionId);
    try {
      if (p) t = Math.max(t, fs.statSync(p).mtimeMs);
    } catch {}
  }
  return t;
}

/** "USER: …" / "AGENT: …" lines from the end of a conversation – prompts and answers only, shortened. */
function excerpt(pairs, { prompts = 4, answers = 2 } = {}) {
  const users = pairs.filter((p) => p.role === 'user' && p.text?.trim()).slice(-prompts);
  const agents = pairs.filter((p) => p.role === 'assistant' && p.text?.trim()).slice(-answers);
  const keep = new Set([...users, ...agents]);
  return pairs
    .filter((p) => keep.has(p))
    .map((p) => `  ${p.role === 'user' ? 'USER' : 'AGENT'}: ${oneLine(p.text, p.role === 'user' ? 300 : 500)}`)
    .join('\n');
}

function sessionText(dir, r) {
  // the agent of the entry (was "Claude" for every agent but Hermes – an Antigravity session read as Claude's)
  const agent = r.agent === 'shell' ? 'shell' : adapterOf(r).short;
  const head = `- [${r.mode === 'chat' ? 'chat' : 'terminal'} · ${agent}] "${oneLine(r.name || r.prompt || 'session', 100)}" · ${r.startedAt || '?'}${r.status === 'running' ? ' (still open)' : ''}`;
  if (r.agent === 'shell') return `${head}\n  (a shell terminal – its content is not shared)`;
  const rc = r.recap?.state === 'done' && !r.recap.skipped && !r.recap.failed ? r.recap : null;
  if (rc?.summary) {
    const extra = [...(rc.steps || []).slice(0, 5).map((s) => `  · ${oneLine(s, 160)}`), ...(rc.todo || []).slice(0, 3).map((s) => `  todo: ${oneLine(s, 160)}`)];
    return [`${head}`, `  summary: ${oneLine(rc.summary, 600)}`, ...extra].join('\n');
  }
  let events = readStream(dir, r.id).events;
  if (!events.length && r.sessionId) {
    try {
      events = adapterOf(r).storedEvents(r.sessionId) || [];
    } catch {}
  }
  // the user's messages are marked ccsPrompt (chat streams, fromClaudeTranscript, Hermes live) → kind "prompt"
  const pairs = [];
  for (const l of transcriptLines(events)) {
    if (l.kind === 'prompt') pairs.push({ role: 'user', text: l.text });
    else if (l.kind === 'text') pairs.push({ role: 'assistant', text: l.text });
  }
  if (!pairs.length && r.prompt) pairs.push({ role: 'user', text: r.prompt });
  const ex = excerpt(pairs);
  return ex ? `${head}\n${ex}` : `${head}\n  (no transcript)`;
}

function externalText(dir, x) {
  const head = `- [${adapterOf(x).label} session started outside domek.sh] "${oneLine(x.title || 'session', 100)}" · ${x.startedAt || '?'} → ${x.lastAt || '?'}${x.active ? ' (still active)' : ''}`;
  let ex = '';
  try {
    const s = externalSession(dir, x.agent, x.sessionId);
    if (s.ok) ex = excerpt(s.entries.filter((e) => e.role === 'user' || e.role === 'assistant'));
  } catch {}
  if (!ex && x.summary) ex = `  last answer: ${oneLine(x.summary, 400)}`;
  return ex ? `${head}\n${ex}` : head;
}

function runText(r) {
  const v = r.verify?.state === 'done' ? r.verify : null;
  const what = v?.summary || r.error || r.result || '';
  return `- "${oneLine(r.name || r.scheduleId, 80)}" · ${r.status}${v?.status ? ` (verifier: ${v.status})` : ''} · ${r.startedAt || '?'}${what ? `\n  ${oneLine(what, 400)}` : ''}`;
}

function gitCommits(dir, fromMs, limit) {
  if (!fs.existsSync(path.join(dir, '.git'))) return [];
  const args = ['log', `-n${limit}`, '--no-merges', '--format=%h%x1f%cI%x1f%s'];
  if (fromMs) args.push(`--since=${iso(fromMs + 1000)}`);
  try {
    const out = execFileSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [hash, at, subject] = l.split('\x1f');
        return { hash, at, subject: oneLine(subject, 160) };
      })
      .filter((c) => ms(c.at) > fromMs);
  } catch {
    return [];
  }
}

/**
 * Everything that happened after `from` (ISO, null = the beginning – then only the most recent activity) up to `now`.
 * → { count, sessions, runs, external, commits } (items newest first, capped).
 */
export function collectSince(dir, from, now = new Date()) {
  const fromMs = from ? ms(from) : 0;
  const nowMs = now.getTime();
  let runs = [];
  try {
    runs = listRuns(dir);
  } catch {}
  const sessions = [];
  const autos = [];
  for (const r of runs) {
    if (r.status === 'missed' || r.status === 'skipped' || r.status === 'blocked_config' || r.status === 'waiting_limit') continue; // the scheduler's own notes, not activity
    if (r.kind !== 'session' && r.status === 'running') continue; // a run in progress is told once it has ended
    const at = activityOf(dir, r);
    if (at <= fromMs || at > nowMs + 60000) continue;
    (r.kind === 'session' ? sessions : autos).push({ at, r });
  }
  let external = [];
  try {
    external = listExternal(dir, { known: knownSessionIds(runs), limit: LIMITS.sessions, now: nowMs })
      .map((x) => ({ at: ms(x.lastAt), x }))
      .filter((e) => e.at > fromMs);
  } catch {}
  const byAt = (a, b) => b.at - a.at;
  sessions.sort(byAt);
  autos.sort(byAt);
  external.sort(byAt);
  const commits = gitCommits(dir, fromMs, LIMITS.commits);
  const c = {
    sessions: sessions.slice(0, LIMITS.sessions),
    external: external.slice(0, LIMITS.sessions),
    runs: autos.slice(0, LIMITS.runs),
    commits,
  };
  c.count = c.sessions.length + c.external.length + c.runs.length + c.commits.length;
  const ats = [...c.sessions, ...c.external, ...c.runs].map((x) => x.at).concat(c.commits.map((x) => ms(x.at)));
  c.newest = ats.length ? Math.max(...ats) : 0;
  c.oldest = ats.length ? Math.min(...ats) : 0;
  return c;
}

function buildInput(dir, c, from, to, prev) {
  const parts = [
    `Project: ${path.basename(dir)} (${dir})`,
    from ? `Period: ${from} → ${to}` : `Period: up to ${to} – this is the first journal entry; only the most recent activity is listed`,
    '',
  ];
  if (prev) parts.push('PREVIOUS JOURNAL ENTRY (already written – do not repeat it):', `${prev.title}: ${prev.summary}`, ...(prev.points || []).map((p) => `· ${p}`), '');
  const convs = [...c.sessions.map((s) => ({ at: s.at, text: sessionText(dir, s.r) })), ...c.external.map((e) => ({ at: e.at, text: externalText(dir, e.x) }))].sort((a, b) => b.at - a.at);
  parts.push(`CONVERSATIONS (${convs.length}, newest first):`, convs.length ? convs.map((x) => x.text).join('\n') : '(none)', '');
  parts.push(`AUTOMATION RUNS (${c.runs.length}, newest first):`, c.runs.length ? c.runs.map((x) => runText(x.r)).join('\n') : '(none)', '');
  parts.push(`GIT COMMITS (${c.commits.length}, newest first):`, c.commits.length ? c.commits.map((x) => `- ${x.hash} ${x.at} ${x.subject}`).join('\n') : '(none)');
  return cut(parts.join('\n'), LIMITS.input);
}

/**
 * The title of a linked session (050): the history entry's title when it is still there (src/session.js
 * sessionTitleOf – a rename shows), else the saved one without "Custom session: " (entries written before 050).
 */
export function sourceTitle(x, run = null) {
  if (run && run.kind === 'session') return sessionTitleOf(run);
  if (x?.kind === 'external') return oneLine(x.title || '', 100) || `${adapterOf(x).short} session`;
  return sessionDisplayName(x?.title) || 'Session';
}

/**
 * The sources of an entry for the project view (050): the runs grouped by automation (name ×N, newest first – the
 * failed ones counted), the sessions with readable titles, the commits as they are. runs: history rows by id.
 * → { runs: [{ name, count, failed, ref (newest), refs }], sessions: [{ ref, kind, mode, agent, sessionId, title }], commits }
 */
export function sourceGroups(sources, runs = new Map()) {
  const s = sources && typeof sources === 'object' ? sources : {};
  const groups = new Map();
  for (const x of Array.isArray(s.runs) ? s.runs : []) {
    if (!x?.ref) continue;
    const name = String(x.name || runs.get(x.ref)?.name || 'Run');
    const g = groups.get(name) || { name, count: 0, failed: 0, ref: x.ref, refs: [] };
    g.count++;
    if (x.status === 'error' || x.status === 'interrupted') {
      g.failed++;
      g.failRef = g.failRef || x.ref; // the chip opens the newest failed run
    }
    g.refs.push(x.ref);
    groups.set(name, g);
  }
  const sessions = (Array.isArray(s.sessions) ? s.sessions : []).filter((x) => x?.ref).map((x) => ({ ...x, title: sourceTitle(x, runs.get(x.ref)) }));
  return { runs: [...groups.values()], sessions, commits: Array.isArray(s.commits) ? s.commits : [] };
}

/** What the entry links to: the conversations and runs (as history row ids of the app) and the commits. */
function sourcesOf(c) {
  return {
    sessions: [
      ...c.sessions.map(({ r }) => ({ ref: r.id, kind: 'session', mode: r.mode === 'chat' ? 'chat' : null, agent: r.agent || 'claude', title: oneLine(sessionTitleOf(r), 100) })),
      ...c.external.map(({ x }) => ({ ref: `ext-${x.agent}-${x.sessionId}`, kind: 'external', agent: x.agent, sessionId: x.sessionId, title: oneLine(x.title || '', 100) })),
    ],
    runs: c.runs.map(({ r }) => ({ ref: r.id, name: r.name || r.scheduleId, status: r.status })),
    commits: c.commits.map(({ hash, subject }) => ({ hash, subject })),
  };
}

// ---------- the model call (Claude haiku, detached – like session.js startRecap) ----------

const ENTRY_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    title: { type: 'string' },
    summary: { type: 'string' },
    points: { type: 'array', items: { type: 'string' }, maxItems: 6 },
  },
  required: ['title', 'summary', 'points'],
});

export const JOURNAL_SYSTEM = `You keep the journal of a software project. You get what happened in the project since the previous journal entry: conversations with coding agents (Claude Code, Hermes Agent) – their summaries or shortened excerpts –, runs of scheduled automations and git commits.
Write the next journal entry: what happened in this period.
title: a headline of at most 10 words – the main thing of the period.
summary: 1–3 sentences: what was worked on and what came out of it (results, decisions, problems).
points: 0–6 short items: concrete things done, decided, broken or left open; no item that only repeats the title.
Write about the project, not about the agents ("Added the login form", not "Claude added the login form"). Do not repeat what the previous entry already says and do not invent anything that is not in the material.
Write in the language the user used in the conversations (if unsure, the language of the previous entry).`;

function startJob(dir, st, { from, to, collected, prev, command, model, now }) {
  const out = fs.openSync(filePath(dir, 'journal.out'), 'w');
  const err = fs.openSync(filePath(dir, 'journal.err'), 'w');
  const [bin, ...pre] = commandParts(command);
  const args = [
    ...pre,
    '-p',
    '--output-format', 'json',
    '--no-session-persistence', // the journal's own call never shows up as a session of the folder
    '--safe-mode',
    '--strict-mcp-config',
    '--max-budget-usd', '0.10',
    '--model', model,
    '--system-prompt', JOURNAL_SYSTEM,
    '--tools', '',
    '--json-schema', ENTRY_SCHEMA,
  ];
  let child;
  try {
    child = spawn(bin, args, { cwd: dir, stdio: ['pipe', out, err], detached: true, env: cleanAgentEnv(process.env, { DOMEK_JOURNAL: '1' }) });
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
  st.job = { pid: child.pid, startedAt: iso(Date.now()), at: iso(now), from, to, model, sources: sourcesOf(collected), counts: countsOf(collected) };
  saveState(dir, st);
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(buildInput(dir, collected, from, to, prev));
  child.unref();
}

const countsOf = (c) => ({ sessions: c.sessions.length + c.external.length, runs: c.runs.length, commits: c.commits.length });

/** Reads the model's answer once it is done → 'running' | 'added' | 'failed'. */
function finalizeJob(dir, st, now, procAlive) {
  const job = st.job;
  let text = '';
  try {
    text = fs.readFileSync(filePath(dir, 'journal.out'), 'utf8').trim();
  } catch {}
  let res = null;
  try {
    res = text ? JSON.parse(text.split('\n').filter(Boolean).pop()) : null;
  } catch {}
  const age = now.getTime() - ms(job.startedAt);
  if (!res && procAlive(job.pid, job.startedAt) && age < JOB_MAX_MS) return 'running';
  if (!res && age >= JOB_MAX_MS) {
    try {
      process.kill(job.pid);
    } catch {}
  }
  const so = res?.structured_output;
  st.job = null;
  if (so && typeof so.summary === 'string' && (so.summary.trim() || so.title?.trim())) {
    const entry = {
      id: `j-${job.to.replace(/[-:T.Z]/g, '').slice(0, 14)}`,
      at: iso(now),
      from: job.from,
      to: job.to,
      title: oneLine(so.title || so.summary, 120),
      summary: String(so.summary).trim(),
      points: (Array.isArray(so.points) ? so.points : []).map((p) => oneLine(p, 300)).filter(Boolean).slice(0, 6),
      sources: job.sources,
      counts: job.counts,
      model: job.model,
      costUsd: res?.total_cost_usd ?? null,
    };
    // written already (a crash between the append and the state save, a lock taken over mid-way): never twice
    if (lastJournalEntry(dir)?.to !== job.to) fs.appendFileSync(path.join(dataDir(dir), JOURNAL_FILE), JSON.stringify(entry) + '\n');
    st.lastError = null;
    saveState(dir, st);
    return 'added';
  }
  let err = '';
  try {
    err = fs.readFileSync(filePath(dir, 'journal.err'), 'utf8').trim().split('\n').slice(-2).join(' ');
  } catch {}
  st.lastError = { at: iso(now), message: oneLine(`could not write the entry: ${res?.subtype || res?.result || err || (age >= JOB_MAX_MS ? 'the model did not answer in time' : 'the model exited without a result')}`, 300) };
  saveState(dir, st);
  return 'failed';
}

const lastCheck = new Map(); // dir → ms of the last look for new content (this process)
let lastStart = -Infinity; // ms of the last model call started by this process

/**
 * One step of the journal for the lock owner (Engine.tick). Never throws.
 * opts: now, enabled (the project's "journal" field), intervalMs (0 = off), force ("Update now"), command, model,
 * procAlive (tests). → { action: 'off' | 'running' | 'added' | 'failed' | 'wait' | 'nothing' | 'started' | 'error', … }
 */
export function journalTick(dir, opts = {}) {
  const { now = new Date(), enabled = true, intervalMs = 3 * 3600 * 1000, command = defaultCommand(), model = 'haiku', procAlive = runProcessAlive, log = () => {} } = opts;
  try {
    const t = now.getTime();
    const st = readJournalState(dir);
    if (st.job) {
      const r = finalizeJob(dir, st, now, procAlive);
      if (r !== 'running') log(`journal: ${r === 'added' ? 'new entry' : st.lastError?.message || 'failed'}`);
      return { action: r };
    }
    const req = fs.existsSync(requestPath(dir));
    const force = !!opts.force || req;
    if (req) fs.rmSync(requestPath(dir), { force: true });
    if (!enabled) return { action: 'off' };
    if (!force) {
      if (!intervalMs) return { action: 'off' };
      if (t - ms(st.lastAttemptAt) < intervalMs) return { action: 'wait' };
      if (t - (lastCheck.get(dir) ?? -Infinity) < CHECK_MS) return { action: 'wait' };
      if (t - lastStart < STAGGER_MS && t >= lastStart) return { action: 'wait' };
    }
    lastCheck.set(dir, t);
    const prev = lastJournalEntry(dir);
    const from = prev?.to || null;
    const to = iso(t);
    const c = collectSince(dir, from, now);
    if (!c.count) {
      st.lastCheckedAt = to;
      saveState(dir, st);
      return { action: 'nothing' };
    }
    // still at work: wait until it has been quiet for a while – unless the oldest news is already an interval old
    if (!force && t - c.newest < QUIET_MS && t - c.oldest < intervalMs) return { action: 'wait', quiet: true };
    st.lastAttemptAt = to;
    if (!commandExists(command)) {
      st.lastError = { at: to, message: `no journal: Claude Code ("${commandParts(command)[0]}") was not found – the journal is written by Claude Code` };
      saveState(dir, st);
      return { action: 'failed' };
    }
    startJob(dir, st, { from, to, collected: c, prev, command, model, now });
    lastStart = t;
    log(`journal: writing an entry (${c.count} new item${c.count === 1 ? '' : 's'})`);
    return { action: 'started', count: c.count };
  } catch (e) {
    try {
      const st = readJournalState(dir);
      st.lastAttemptAt = now.toISOString(); // no retry loop every tick
      st.lastError = { at: now.toISOString(), message: oneLine(`journal error: ${e.message}`, 300) };
      saveState(dir, st);
    } catch {}
    log(`journal error: ${e.message}`);
    return { action: 'error', error: e.message };
  }
}

/** "Update now" from a process that does not own the project's lock: the owner picks it up on its next tick. */
export function requestJournal(dir) {
  fs.writeFileSync(requestPath(dir), new Date().toISOString());
}

/** For the project view: newest entry first. */
export function journalView(dir, { enabled = true, limit = 60 } = {}) {
  const st = readJournalState(dir);
  let requested = false;
  try {
    requested = fs.existsSync(path.join(dataPath(dir), 'journal.request')); // a read, never creates the folder
  } catch {}
  return {
    enabled,
    entries: readJournal(dir).reverse().slice(0, limit),
    running: !!st.job || requested,
    lastError: st.lastError || null,
    lastCheckedAt: st.lastCheckedAt || null,
  };
}

/** Tests: forget this process' throttles. */
export function _resetJournalThrottle() {
  lastCheck.clear();
  lastStart = -Infinity;
}
