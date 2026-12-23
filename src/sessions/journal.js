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
import { dataDir, dataPath, listRuns, readStream, readJson, runFile, runProcessAlive } from '../core/store.js';
import { commandParts } from './runner.js';
import { commandExists, defaultCommand } from '../core/registry.js';
import { transcriptLines } from './transcript.js';
import { cleanAgentEnv } from '../agents/agent-env.js';
import { sessionTitleOf, sessionDisplayName } from './session.js';
import { adapterOf } from '../agents/index.js';
import { listExternal, knownSessionIds, externalSession } from './external.js';
import { openOutsideFor, openOutsideVersion } from './external-live.js';
import { isKnownModel, defaultHermesCommand } from '../core/config.js';
import { runOutcome } from '../core/autostate.js';
import { PROFILES, SUMMARY_SYSTEM, TASKS, normalizeSummary, redactInput, recordCost, takeCall } from '../notify/summaries.js';

// ---------- 169: who writes the entries – the project's main agent ----------
// Claude Code: `claude -p --json-schema`, a cheap model (journalModel, default haiku). Hermes Agent: its one-shot mode
// (the same argv as its check domek: `hermes chat --query-file - --oneshot --format stream-json -t todo`) – no system
// prompt or schema flags there, so both go on stdin and the answer's JSON is read from its text. Any other agent
// (Antigravity – no one-shot mode without tools) and a Hermes that is not installed → Claude Code.
export const JOURNAL_AGENTS = ['claude', 'hermes'];
export const journalAgentFor = (main) => (JOURNAL_AGENTS.includes(main) ? main : 'claude');
export const JOURNAL_MODEL_DEFAULT = PROFILES.journal.model; // haiku

/**
 * Who writes the next entry. opts: agent (the project's main agent), command (its Claude Code command), hermesCommand,
 * model (Claude's – an unknown name falls back to haiku), hermesModel (Hermes' own default when not set).
 * → { agent, command, model, wanted, fallback }
 */
export function journalWriter(opts = {}) {
  const wanted = opts.agent || 'claude';
  if (journalAgentFor(wanted) === 'hermes') {
    const cmd = opts.hermesCommand || defaultHermesCommand();
    if (commandExists(cmd)) return { agent: 'hermes', command: cmd, model: opts.hermesModel || null, wanted, fallback: false };
  }
  const model = opts.model && isKnownModel(opts.model) && opts.model !== 'default' ? opts.model : JOURNAL_MODEL_DEFAULT;
  return { agent: 'claude', command: opts.command || defaultCommand(), model, wanted, fallback: wanted !== 'claude' };
}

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

/**
 * All entries, oldest first – by `to`, not by the line order: Build history (169 e2) appends entries about older days
 * after the newer ones. A broken line is skipped.
 */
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
  return out.sort((a, b) => ms(a.to) - ms(b.to)); // stable: entries with the same `to` keep their order
}

const lastCache = new Map(); // journal path → { size, mtime, entry }
/**
 * The newest entry – the one with the latest `to` (the marker of the next entry), wherever its line is. All projects
 * shows one per project every few seconds: the result is kept until the file changes (size / mtime).
 */
export function lastJournalEntry(dir) {
  const p = path.join(dataPath(dir), JOURNAL_FILE);
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    lastCache.delete(p);
    return null;
  }
  const hit = lastCache.get(p);
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.entry;
  const entry = readJournal(dir).at(-1) || null;
  lastCache.set(p, { size: st.size, mtime: st.mtimeMs, entry });
  if (lastCache.size > 500) lastCache.clear();
  return entry;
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

/** " 3 files changed, 10 insertions(+), 2 deletions(-)" → { files, added, removed } */
function shortstat(s) {
  const n = (re) => Number((String(s || '').match(re) || [])[1] || 0);
  return { files: n(/(\d+) files? changed/), added: n(/(\d+) insertions?\(\+\)/), removed: n(/(\d+) deletions?\(-\)/) };
}
/** `git log --shortstat` records (each starts with \x1e) → [{ hash, at, subject, files, added, removed }] */
function parseLog(out) {
  const res = [];
  for (const rec of String(out || '').split('\x1e')) {
    const lines = rec.split('\n').filter((l) => l.trim());
    if (!lines.length) continue;
    const [hash, at, subject] = lines[0].split('\x1f');
    if (!hash) continue;
    res.push({ hash: hash.trim(), at: at || null, subject: oneLine(subject || '', 160), ...shortstat(lines.slice(1).join(' ')) });
  }
  return res;
}
function gitCommits(dir, fromMs, limit, untilMs = Infinity) {
  if (!fs.existsSync(path.join(dir, '.git'))) return [];
  const args = ['log', `-n${limit}`, '--no-merges', '--shortstat', '--format=%x1e%h%x1f%cI%x1f%s'];
  if (fromMs) args.push(`--since=${iso(fromMs + 1000)}`);
  if (Number.isFinite(untilMs)) args.push(`--until=${iso(untilMs + 1000)}`); // whole seconds in git: the filter below is exact
  try {
    const out = execFileSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return parseLog(out).filter((c) => ms(c.at) > fromMs && ms(c.at) <= untilMs);
  } catch {
    return [];
  }
}
const statCache = new Map(); // dir|hash → { files, added, removed } (a commit never changes)
/** +/− of commits saved before 169 (no stats in the entry): one `git log --no-walk` for a whole page. */
function commitStats(dir, hashes) {
  const want = [...new Set(hashes)].filter((h) => /^[0-9a-f]{4,40}$/i.test(h) && !statCache.has(`${dir}|${h}`));
  if (want.length && fs.existsSync(path.join(dir, '.git'))) {
    const run = (list) => execFileSync('git', ['log', '--no-walk=unsorted', '--shortstat', '--format=%x1e%h%x1f%cI%x1f%s', ...list], { cwd: dir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    let got = [];
    try {
      got = parseLog(run(want));
    } catch {
      // one hash gone (a rebase): the rest one by one, at most a page's worth
      for (const h of want.slice(0, 60)) {
        try {
          got.push(...parseLog(run([h])));
        } catch {
          statCache.set(`${dir}|${h}`, null);
        }
      }
    }
    for (const c of got) for (const h of want) if (h.startsWith(c.hash) || c.hash.startsWith(h)) statCache.set(`${dir}|${h}`, { files: c.files, added: c.added, removed: c.removed });
    if (statCache.size > 5000) statCache.clear();
  }
  return (h) => statCache.get(`${dir}|${h}`) || null;
}

/**
 * Everything that happened after `from` (ISO, null = the beginning – then only the most recent activity) up to `now`.
 * opts (Build history): until (ISO – the window ends there, inclusive), exclude (a Set of source keys already told by an
 * entry: refKey), scan (how many external sessions / commits to look through – an old day is behind the newest ones).
 * → { count, sessions, runs, external, commits } (items newest first, capped).
 */
export function collectSince(dir, from, now = new Date(), { until = null, exclude = null, scan = null, all = false } = {}) {
  const cap = (n) => (all ? Infinity : n); // all: every item (planning Build history), else capped for the model
  const fromMs = from ? ms(from) : 0;
  const nowMs = now.getTime();
  const untilMs = until ? ms(until) : nowMs + 60000;
  const skip = (key) => !!exclude && exclude.has(key);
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
    if (at <= fromMs || at > untilMs || skip(r.id)) continue;
    (r.kind === 'session' ? sessions : autos).push({ at, r });
  }
  let external = [];
  try {
    // the journal's own Hermes calls leave a session in the folder – never news about the project
    const known = knownSessionIds(runs);
    for (const id of readJournalState(dir).ownSessions || []) known.add(String(id));
    external = listExternal(dir, { known, limit: scan || LIMITS.sessions, now: nowMs })
      .map((x) => ({ at: ms(x.lastAt), x }))
      .filter((e) => e.at > fromMs && e.at <= untilMs && !skip(`ext-${e.x.agent}-${e.x.sessionId}`));
  } catch {}
  const byAt = (a, b) => b.at - a.at;
  sessions.sort(byAt);
  autos.sort(byAt);
  external.sort(byAt);
  const commits = gitCommits(dir, fromMs, scan || LIMITS.commits, until ? untilMs : Infinity)
    .filter((x) => !skip(commitKey(x.hash)))
    .slice(0, cap(LIMITS.commits));
  const c = {
    sessions: sessions.slice(0, cap(LIMITS.sessions)),
    external: external.slice(0, cap(LIMITS.sessions)),
    runs: autos.slice(0, cap(LIMITS.runs)),
    commits,
  };
  c.count = c.sessions.length + c.external.length + c.runs.length + c.commits.length;
  const ats = [...c.sessions, ...c.external, ...c.runs].map((x) => x.at).concat(c.commits.map((x) => ms(x.at)));
  c.newest = ats.length ? Math.max(...ats) : 0;
  c.oldest = ats.length ? Math.min(...ats) : 0;
  return c;
}

/** A commit's key in an entry's sources: its first 7 characters (git's short hash grows with the repository). */
const commitKey = (h) => `c:${String(h || '').slice(0, 7)}`;
/** Every source an entry already tells (run / session ids, external `ext-…` refs, commit keys). */
export function toldSources(entries) {
  const out = new Set();
  for (const e of entries) {
    const s = e?.sources || {};
    for (const x of [...(Array.isArray(s.sessions) ? s.sessions : []), ...(Array.isArray(s.runs) ? s.runs : [])]) if (x?.ref) out.add(String(x.ref));
    for (const c of Array.isArray(s.commits) ? s.commits : []) if (c?.hash) out.add(commitKey(c.hash));
  }
  return out;
}

/**
 * Hermes Agent has no cost cap of its own (no --max-budget-usd in its one-shot mode): its input is cut shorter than
 * Claude's – fewer tokens in, and every call of Build history counts as a whole --max-budget-usd of the limit.
 */
export const HERMES_INPUT_MAX = 16000;

function buildInput(dir, c, from, to, prev, max = LIMITS.input) {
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
  return cut(parts.join('\n'), max);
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
    commits: c.commits.map(({ hash, subject, files, added, removed }) => ({ hash, subject, files, added, removed })),
  };
}

// ---------- the model call (Claude haiku, detached – like session.js startRecap) ----------
// 242 e2: the prompt (SUMMARY_SYSTEM + TASKS.journal), the redaction, the result (normalizeSummary) and the ledger are the
// one generator's (src/notify/summaries.js). Only the call stays here: a detached process with its answer in a file, read
// by a later tick – it outlives the app, so it cannot wait in that module's in-process slots.

const ENTRY_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    title: { type: 'string' },
    summary: { type: 'string' },
    points: { type: 'array', items: { type: 'string' }, maxItems: 6 },
  },
  required: ['title', 'summary', 'points'],
});

/** Hermes has no system-prompt / schema flags in one-shot mode: the instructions and the answer's shape go first on stdin. */
export const JOURNAL_JSON_NOTE = 'Answer with ONE JSON object and nothing else: {"title": "…", "summary": "…", "points": ["…"]}. Use no tools.';

/** The cost cap of one Claude call (--max-budget-usd); Build history's limit is a sum of these. */
export const CALL_BUDGET_USD = PROFILES.journal.budgetUsd; // 0.10

/** argv of the journal's model call (without the binary) for a writer (journalWriter). */
export function journalArgs(writer, pre = [], usageFile = null) {
  if (writer.agent === 'hermes') {
    const args = [...pre, ...(usageFile ? ['--usage-file', usageFile] : []), 'chat', '--query-file', '-', '--oneshot', '--format', 'stream-json', '-t', 'todo'];
    if (writer.model) args.push('-m', writer.model);
    return args;
  }
  return [
    ...pre,
    '-p',
    '--output-format', 'json',
    '--no-session-persistence', // the journal's own call never shows up as a session of the folder
    '--safe-mode',
    '--strict-mcp-config',
    '--max-budget-usd', CALL_BUDGET_USD.toFixed(2),
    '--model', writer.model || JOURNAL_MODEL_DEFAULT,
    '--system-prompt', SUMMARY_SYSTEM,
    '--tools', '',
    '--json-schema', ENTRY_SCHEMA,
  ];
}

function startJob(dir, st, { from, to, collected, prev, writer, now, backfill = false }) {
  const out = fs.openSync(filePath(dir, 'journal.out'), 'w');
  const err = fs.openSync(filePath(dir, 'journal.err'), 'w');
  const [bin, ...pre] = commandParts(writer.command);
  const args = journalArgs(writer, pre, writer.agent === 'hermes' ? filePath(dir, 'journal.usage') : null);
  // 242: counted before the call, as every summary – a failed or stopped one too; its cost follows (finalizeJob)
  try {
    takeCall('journal', now.getTime());
  } catch {}
  let child;
  try {
    child = spawn(bin, args, { cwd: dir, stdio: ['pipe', out, err], detached: true, env: cleanAgentEnv(process.env, { DOMEK_JOURNAL: '1' }) });
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
  st.job = { pid: child.pid, startedAt: iso(Date.now()), at: iso(now), from, to, agent: writer.agent, model: writer.model || null, fallback: writer.fallback ? writer.wanted : undefined, sources: sourcesOf(collected), counts: countsOf(collected), ...(backfill ? { backfill: true } : {}) };
  saveState(dir, st);
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  // 242: secrets out of every line, as in the other summaries (src/notify/summaries.js – the one generator's redaction)
  const max = (writer.agent === 'hermes' ? HERMES_INPUT_MAX : LIMITS.input) - TASKS.journal.length - 1; // the TASK line counts too
  const input = `${TASKS.journal}\n${redactInput(buildInput(dir, collected, from, to, prev, max))}`;
  child.stdin.end(writer.agent === 'hermes' ? `${SUMMARY_SYSTEM}\n\n${JOURNAL_JSON_NOTE}\n\n---\n\n${input}` : input);
  child.unref();
}

/** The JSON object in a text answer (bare, in a ```json fence, or between the first { and the last }). */
export function parseJsonAnswer(text) {
  text = String(text || '').trim();
  if (!text) return null;
  const tries = [text];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) tries.push(fence[1]);
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) {
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
}

/**
 * The model's output file → { done, entry: { title, summary, points } | null, costUsd, sessionId }.
 * Claude: one JSON line with structured_output. Hermes: stream-json – text deltas and a final { type: 'result', text }.
 */
export function readAnswer(text) {
  let result = null;
  let said = '';
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'text') said += String(ev.text ?? '');
    else if (ev.type === 'result') result = ev;
  }
  if (!result) return { done: false, entry: null };
  const so = result.structured_output && typeof result.structured_output === 'object' ? result.structured_output : parseJsonAnswer(typeof result.text === 'string' ? result.text : '') || parseJsonAnswer(typeof result.result === 'string' ? result.result : '') || parseJsonAnswer(said);
  return { done: true, entry: so, costUsd: result.total_cost_usd ?? null, sessionId: result.session_id || null, result };
}

/** The call's cost in the summaries' daily ledger, on the day it started: what the agent said, else its whole cap. */
const costInLedger = (job, costUsd = null) => recordCost('journal', Number.isFinite(costUsd) ? costUsd : CALL_BUDGET_USD, ms(job.at) || ms(job.startedAt));

const SUMMARY_MAX = 4000; // an entry is kept for good: its summary is not cut to a card's length

const countsOf = (c) => ({ sessions: c.sessions.length + c.external.length, runs: c.runs.length, commits: c.commits.length });

/** Reads the model's answer once it is done → 'running' | 'added' | 'failed'. */
function finalizeJob(dir, st, now, procAlive) {
  const job = st.job;
  let text = '';
  try {
    text = fs.readFileSync(filePath(dir, 'journal.out'), 'utf8').trim();
  } catch {}
  const ans = readAnswer(text);
  const res = ans.done ? ans.result : null;
  const age = now.getTime() - ms(job.startedAt);
  if (!res && procAlive(job.pid, job.startedAt) && age < JOB_MAX_MS) return 'running';
  if (!res && age >= JOB_MAX_MS) {
    try {
      process.kill(job.pid);
    } catch {}
  }
  const so = normalizeSummary(ans.entry, { summaryMax: SUMMARY_MAX });
  // Hermes has no schema: an answer in the shared prompt's other fields (did / stopped) is a summary too
  const summary = so ? so.summary || [so.did, so.stopped].filter(Boolean).join(' ') : '';
  st.job = null;
  costInLedger(job, ans.costUsd);
  // Build history: the call counts against its limit – its cost when the agent says it, else its whole cap
  const bf = job.backfill && st.backfill ? st.backfill : null;
  if (bf) {
    bf.calls = (bf.calls || 0) + 1;
    bf.spentUsd = Math.round(((bf.spentUsd || 0) + (Number.isFinite(ans.costUsd) ? ans.costUsd : CALL_BUDGET_USD)) * 1e6) / 1e6;
    bf.current = null;
  }
  // the journal's own Hermes session is remembered – collectSince never reports it as a conversation of the folder
  if (ans.sessionId && job.agent === 'hermes') st.ownSessions = [...(st.ownSessions || []), String(ans.sessionId)].slice(-200);
  if (summary || so?.title) {
    const entry = {
      id: `j-${job.to.replace(/[-:T.Z]/g, '').slice(0, 14)}`,
      at: iso(now),
      from: job.from,
      to: job.to,
      title: so.title || oneLine(summary, 120),
      summary,
      points: so.points || [],
      sources: job.sources,
      counts: job.counts,
      agent: job.agent || 'claude', // 169: who wrote it (entries before it: Claude)
      model: job.model,
      ...(job.fallback ? { fallbackFrom: job.fallback } : {}),
      ...(job.backfill ? { backfill: true } : {}), // written later by Build history
      costUsd: ans.costUsd ?? null,
    };
    // written already (a crash between the append and the state save, a lock taken over mid-way): never twice
    if (!readJournal(dir).some((e) => e.to === job.to)) fs.appendFileSync(path.join(dataDir(dir), JOURNAL_FILE), JSON.stringify(entry) + '\n');
    if (bf) {
      bf.done = (bf.done || 0) + 1;
      bf.failedInRow = 0;
    } else st.lastError = null;
    saveState(dir, st);
    return 'added';
  }
  let err = '';
  try {
    err = fs.readFileSync(filePath(dir, 'journal.err'), 'utf8').trim().split('\n').slice(-2).join(' ');
  } catch {}
  const why = res ? (ans.entry ? 'the answer had no summary' : res.subtype && res.subtype !== 'success' ? res.subtype : job.agent === 'hermes' ? 'the agent did not answer with the entry as JSON' : res.result || 'no entry in the answer') : null;
  const message = oneLine(`could not write the entry: ${why || err || (age >= JOB_MAX_MS ? 'the model did not answer in time' : 'the model exited without a result')}`, 300);
  if (bf) {
    // a failed day is skipped (not retried); two in a row stop Build history
    bf.failed = (bf.failed || 0) + 1;
    bf.failedInRow = (bf.failedInRow || 0) + 1;
    bf.lastError = { at: iso(now), message };
    if (bf.failedInRow >= 2 && bf.state === 'running') endBackfill(bf, 'failed', now);
  } else st.lastError = { at: iso(now), message };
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
  const { now = new Date(), enabled = true, intervalMs = 3 * 3600 * 1000, command = defaultCommand(), model = JOURNAL_MODEL_DEFAULT, procAlive = runProcessAlive, log = () => {} } = opts;
  try {
    const t = now.getTime();
    const st = readJournalState(dir);
    const breq = takeBackfillRequest(dir);
    if (breq) {
      const r = backfillRequest(dir, st, breq, { now, enabled, log });
      if (r) return r;
    }
    if (st.job) {
      const bf = !!st.job.backfill;
      const r = finalizeJob(dir, st, now, procAlive);
      if (r !== 'running') log(`journal: ${bf ? 'Build history – ' : ''}${r === 'added' ? 'new entry' : (bf ? st.backfill?.lastError?.message : st.lastError?.message) || 'failed'}`);
      return { action: r };
    }
    const writerOf = () => journalWriter({ agent: opts.agent, command, model, hermesCommand: opts.hermesCommand, hermesModel: opts.hermesModel });
    if (st.backfill?.state === 'running') {
      // "Update now" meanwhile: kept as a request – written once Build history is done
      if (opts.force && !fs.existsSync(requestPath(dir))) requestJournal(dir);
      const r = backfillStep(dir, st, { now, enabled, writer: writerOf(), log });
      return opts.force ? { ...r, action: 'after-backfill' } : r;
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
    const writer = writerOf();
    if (!commandExists(writer.command)) {
      st.lastError = { at: to, message: `no journal: Claude Code ("${commandParts(writer.command)[0]}") was not found – the journal is written by ${writer.fallback ? `Claude Code when ${adapterOf(writer.wanted).label} cannot` : 'Claude Code'}` };
      saveState(dir, st);
      return { action: 'failed' };
    }
    startJob(dir, st, { from, to, collected: c, prev, writer, now });
    lastStart = t;
    log(`journal: ${writer.agent === 'hermes' ? 'Hermes Agent' : 'Claude Code'} is writing an entry (${c.count} new item${c.count === 1 ? '' : 's'})`);
    return { action: 'started', count: c.count, agent: writer.agent };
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

// ---------- 169 e2: Build history – entries for the past days, written one after another ----------
// The journal starts when the app first sees the project: Build history writes the days before it (at most
// BACKFILL_DAYS back, only days with activity – conversations, runs, commits), one model call per day, newest day first.
// Only what lies before the journal's oldest entry is written, and nothing an entry already tells (its sources) is told
// again – an entry about a past day never overlaps another one. Started and stopped through journal.backfill (the
// lock owner picks it up, like "Update now"); the progress lives in journal-state.json `backfill`.
// The cost limit: each call counts its cost when the agent reports it, else its whole --max-budget-usd (Hermes: always);
// no call starts unless one more whole cap still fits under the limit – the sum never goes over it.
export const BACKFILL_DAYS = 30;
export const BACKFILL_BUDGET_USD = 1;
const SCAN = 1000; // external sessions / commits looked through for a past day
const backfillPath = (dir) => filePath(dir, 'journal.backfill');
const DAY = 86400e3;
const dayStart = (t) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** Start (opts: days, budgetUsd) or stop Build history: { action: 'start' | 'stop' } for the lock owner's next tick. */
export function requestBackfill(dir, { action = 'start', days, budgetUsd } = {}) {
  const req = { action: action === 'stop' ? 'stop' : 'start', at: new Date().toISOString() };
  if (req.action === 'start') {
    const d = Math.floor(Number(days));
    const b = Number(budgetUsd);
    req.days = Number.isFinite(d) && d > 0 ? Math.min(d, BACKFILL_DAYS) : BACKFILL_DAYS;
    req.budgetUsd = Number.isFinite(b) && b > 0 ? Math.min(b, 20) : BACKFILL_BUDGET_USD;
  }
  writeJson(backfillPath(dir), req);
}
function takeBackfillRequest(dir) {
  const p = path.join(dataPath(dir), 'journal.backfill'); // a read, never creates the folder
  if (!fs.existsSync(p)) return null;
  const req = readJson(p, null);
  fs.rmSync(p, { force: true });
  return req && typeof req === 'object' ? req : { action: 'start' };
}

/**
 * The days Build history would write: before the journal's oldest entry (or up to now when it is empty), at most `days`
 * back, only days with something not told yet. → [{ from, to, count }] newest first (from: a second before the day's
 * first item, to: its last item – the entry's range is the day's real activity).
 */
export function planBackfill(dir, { now = new Date(), days = BACKFILL_DAYS } = {}) {
  const nowMs = now.getTime();
  const entries = readJournal(dir);
  const lower = dayStart(nowMs) - (Math.max(1, days) - 1) * DAY - 1;
  const oldest = entries.length ? Math.min(...entries.map((e) => ms(e.from) || ms(e.to))) : nowMs + 1;
  const upper = oldest - 1;
  if (upper <= lower) return [];
  const c = collectSince(dir, iso(lower), now, { until: iso(upper), exclude: toldSources(entries), scan: SCAN, all: true });
  const ats = [...c.sessions, ...c.external, ...c.runs].map((x) => x.at).concat(c.commits.map((x) => ms(x.at)));
  const byDay = new Map();
  for (const t of ats) {
    if (!(t > lower && t <= upper)) continue;
    const k = dayStart(t);
    const d = byDay.get(k) || { first: t, last: t, count: 0 };
    d.first = Math.min(d.first, t);
    d.last = Math.max(d.last, t);
    d.count++;
    byDay.set(k, d);
  }
  return [...byDay.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([k, d]) => ({ from: iso(Math.max(d.first - 1000, k - 1)), to: iso(d.last), count: d.count }));
}

function endBackfill(bf, state, now) {
  bf.state = state;
  bf.queue = [];
  bf.current = null;
  bf.finishedAt = iso(now);
}

/** A start / stop request picked up. → a tick result to return, or null to go on with the tick. */
function backfillRequest(dir, st, req, { now, enabled, log }) {
  const bf = st.backfill;
  if (req.action === 'stop') {
    if (bf?.state !== 'running') return null;
    if (st.job?.backfill) {
      try {
        process.kill(st.job.pid); // the entries already written stay
      } catch {}
      costInLedger(st.job); // what it used is unknown: its cap
      st.job = null;
    }
    endBackfill(bf, 'stopped', now);
    saveState(dir, st);
    log('journal: Build history stopped');
    return { action: 'stopped' };
  }
  if (bf?.state === 'running') return null; // already at it
  if (!enabled) return { action: 'off' };
  const days = Number.isFinite(req.days) && req.days > 0 ? Math.min(req.days, BACKFILL_DAYS) : BACKFILL_DAYS;
  const queue = planBackfill(dir, { now, days });
  st.backfill = { state: 'running', startedAt: iso(now), days, budgetUsd: Number.isFinite(req.budgetUsd) && req.budgetUsd > 0 ? req.budgetUsd : BACKFILL_BUDGET_USD, total: queue.length, queue, done: 0, skipped: 0, failed: 0, calls: 0, spentUsd: 0, current: null };
  if (!queue.length) endBackfill(st.backfill, 'done', now);
  saveState(dir, st);
  log(`journal: Build history – ${queue.length} day${queue.length === 1 ? '' : 's'} to write`);
  return null;
}

/** The next day of Build history (no model call in flight). → a tick result. */
function backfillStep(dir, st, { now, enabled, writer, log }) {
  const bf = st.backfill;
  if (!enabled) {
    endBackfill(bf, 'stopped', now);
    saveState(dir, st);
    return { action: 'off' };
  }
  const entries = readJournal(dir);
  const told = toldSources(entries);
  const taken = new Set(entries.map((e) => e.to));
  while (bf.queue.length) {
    if ((bf.spentUsd || 0) + CALL_BUDGET_USD > bf.budgetUsd + 1e-9) {
      endBackfill(bf, 'budget', now);
      saveState(dir, st);
      log(`journal: Build history stopped at its cost limit ($${bf.budgetUsd})`);
      return { action: 'backfill', state: 'budget' };
    }
    const day = bf.queue.shift();
    // written meanwhile (another run of Build history, a lock taken over): skipped, never told twice
    const c = taken.has(day.to) ? { count: 0 } : collectSince(dir, day.from, now, { until: day.to, exclude: told, scan: SCAN });
    if (!c.count) {
      bf.skipped = (bf.skipped || 0) + 1;
      continue;
    }
    if (!commandExists(writer.command)) {
      bf.lastError = { at: iso(now), message: `Claude Code ("${commandParts(writer.command)[0]}") was not found` };
      endBackfill(bf, 'failed', now);
      saveState(dir, st);
      return { action: 'failed' };
    }
    const prev = entries.filter((e) => ms(e.to) <= ms(day.from)).at(-1) || null;
    bf.current = { from: day.from, to: day.to };
    startJob(dir, st, { from: day.from, to: day.to, collected: c, prev, writer, now, backfill: true });
    lastStart = now.getTime();
    log(`journal: Build history – ${writer.agent === 'hermes' ? 'Hermes Agent' : 'Claude Code'} is writing ${day.from.slice(0, 10)} (${c.count} item${c.count === 1 ? '' : 's'})`);
    return { action: 'started', backfill: true, count: c.count, agent: writer.agent };
  }
  endBackfill(bf, 'done', now);
  saveState(dir, st);
  log('journal: Build history done');
  return { action: 'backfill', state: 'done' };
}

/** Build history's progress for the views (null = never run). */
function backfillView(dir, st) {
  let requested = false;
  try {
    requested = fs.existsSync(path.join(dataPath(dir), 'journal.backfill'));
  } catch {}
  const bf = st.backfill;
  if (!bf && !requested) return null;
  const b = bf || {};
  return {
    state: requested && b.state !== 'running' ? 'queued' : b.state,
    requested,
    total: b.total || 0,
    done: b.done || 0,
    skipped: b.skipped || 0,
    failed: b.failed || 0,
    calls: b.calls || 0,
    spentUsd: b.spentUsd || 0,
    budgetUsd: b.budgetUsd ?? BACKFILL_BUDGET_USD,
    days: b.days ?? BACKFILL_DAYS,
    current: b.current || null,
    startedAt: b.startedAt || null,
    finishedAt: b.finishedAt || null,
    lastError: b.lastError || null,
  };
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
    running: (!!st.job && !st.job.backfill) || requested, // Build history's calls show as its own progress
    lastError: st.lastError || null,
    lastCheckedAt: st.lastCheckedAt || null,
    backfill: backfillView(dir, st),
  };
}

/**
 * The entries newest first (by `to`), one page: the one paging of the journal – journalTimeline (the app) and
 * project_timeline (168, the Assistant's MCP tool) both read through it. opts: before (an entry's `to`: only older
 * ones), since (ms: only entries whose `to` is at or after it), limit. → { page, total (after `since`), hasMore, more }
 */
export function journalPage(dir, { before = null, since = 0, limit = 20 } = {}) {
  const all = readJournal(dir)
    .reverse()
    .filter((e) => !since || ms(e.to) >= since);
  const start = before ? all.findIndex((e) => ms(e.to) < ms(before)) : 0;
  const page = start < 0 ? [] : all.slice(start, start + limit);
  const rest = start < 0 ? 0 : Math.max(0, all.length - start - page.length);
  return { page, total: all.length, hasMore: rest > 0, more: rest };
}

// ---------- 169: the timeline – entries page by page, their sources spelled out, and what is not written up yet ----------

const recapLine = (r) => {
  const rc = r?.recap;
  return rc?.state === 'done' && !rc.skipped && !rc.failed && rc.summary ? oneLine(rc.summary, 180) : null;
};
const runAt = (r) => r?.finishedAt || r?.startedAt || null;

/** A source session spelled out: title (renames show), one line of its recap, when, still open. */
function sessionDetail(x, run) {
  return {
    ref: x.ref,
    kind: x.kind || 'session',
    mode: run?.mode === 'chat' ? 'chat' : x.mode || null,
    agent: run?.agent || x.agent || 'claude',
    sessionId: x.sessionId || null,
    title: sourceTitle(x, run),
    recap: recapLine(run),
    at: run ? run.startedAt || null : x.at || null,
    live: run ? run.status === 'running' : !!x.live || !!openOutsideFor(x.sessionId), // 219: also an old entry's, still open in a terminal
    gone: x.kind !== 'external' && !run, // its history entry was deleted – nothing to open
  };
}
function runDetail(x, run) {
  return { ref: x.ref, name: String(x.name || run?.name || 'Run'), status: run?.status || x.status || null, at: runAt(run), verify: run?.verify?.status || null, outcome: run ? runOutcome(run) : null, gone: !run }; // 180: the one run state
}

/**
 * An entry for the timeline: the stored entry + `agent` (entries before 169: claude), `groups` (as the project view's
 * card: sourceGroups) and `detail` – every source spelled out: { sessions: [{ ref, kind, mode, agent, sessionId,
 * title, recap, at, live, gone }], runs: [{ ref, name, status, at, verify, gone }], commits: [{ hash, subject, files,
 * added, removed }] }.
 */
function expandEntry(e, byId, stat) {
  const s = e.sources && typeof e.sources === 'object' ? e.sources : {};
  return {
    ...e,
    agent: e.agent || 'claude',
    groups: sourceGroups(s, byId),
    detail: {
      sessions: (Array.isArray(s.sessions) ? s.sessions : []).filter((x) => x?.ref).map((x) => sessionDetail(x, byId.get(x.ref))),
      runs: (Array.isArray(s.runs) ? s.runs : []).filter((x) => x?.ref).map((x) => runDetail(x, byId.get(x.ref))),
      commits: (Array.isArray(s.commits) ? s.commits : []).filter((c) => c?.hash).map((c) => ({ hash: c.hash, subject: c.subject || '', ...(c.added != null ? { files: c.files ?? null, added: c.added, removed: c.removed ?? 0 } : stat(c.hash) || {}) })),
    },
  };
}

const NOW_ITEMS = 8; // how many of each kind "Now" lists
/** 218: the live sessions and the runs that wait for the user first (each part keeps its order) – before the cut. */
const isLiveItem = (x) => !!x.live || x.status === 'waiting_input' || x.status === 'waiting_approval';
const liveFirst = (list) => [...list.filter(isLiveItem), ...list.filter((x) => !isLiveItem(x))];
const NOW_TTL = 60 * 1000;
const nowCache = new Map(); // dir → { at, marker, value }
/**
 * What happened since the newest entry and is not written up yet: counts and the newest items (as `detail`).
 * Scans transcripts, external sessions and git – cached a minute per project; never in the 2-second snapshot.
 */
export function journalNow(dir, { now = new Date(), runs = null } = {}) {
  const marker = lastJournalEntry(dir)?.to || null;
  const hit = nowCache.get(dir);
  if (hit && hit.marker === marker && hit.open === openOutsideVersion() && now.getTime() - hit.at < NOW_TTL && now.getTime() >= hit.at) return hit.value;
  const c = collectSince(dir, marker, now);
  const src = sourcesOf(c);
  const byId = new Map((runs || listRunsSafe(dir)).map((r) => [r.id, r]));
  const extAt = new Map(c.external.map(({ x }) => [`ext-${x.agent}-${x.sessionId}`, { at: x.lastAt || x.startedAt || null, live: !!x.active }]));
  const value = {
    since: marker,
    count: c.count,
    counts: countsOf(c),
    newest: c.newest ? iso(c.newest) : null,
    detail: {
      sessions: liveFirst(src.sessions.map((x) => sessionDetail({ ...x, ...(extAt.get(x.ref) || {}) }, byId.get(x.ref)))).slice(0, NOW_ITEMS),
      runs: liveFirst(src.runs.map((x) => runDetail(x, byId.get(x.ref)))).slice(0, NOW_ITEMS),
      commits: src.commits.slice(0, 8),
    },
    groups: sourceGroups(src, byId),
  };
  nowCache.set(dir, { at: now.getTime(), marker, open: openOutsideVersion(), value });
  return value;
}
function listRunsSafe(dir) {
  try {
    return listRuns(dir);
  } catch {
    return [];
  }
}

/**
 * The project's timeline, page by page – for the app (serve / IPC: journalTimeline) and any other module (168: the
 * Assistant's project_timeline tool). Reads only; never starts a model.
 * opts: before (an entry's `to` – the page holds the entries older than it; the cursor of the previous page's `next`),
 * limit (1–100, default 20), now, withNow (default: on the first page only), writer (journalWriter's answer, to say
 * who writes the next entry), enabled.
 * → { enabled, running, lastError, lastCheckedAt, total, entries (newest first, expandEntry), hasMore, next,
 *     now: journalNow | null, writer: { agent, model, fallback } | null }
 */
export function journalTimeline(dir, opts = {}) {
  const { before = null, now = new Date(), enabled = true } = opts;
  const limit = Math.max(1, Math.min(100, Math.floor(Number(opts.limit) || 20)));
  const { page, total, hasMore } = journalPage(dir, { before, limit });
  const runs = listRunsSafe(dir);
  const byId = new Map(runs.map((r) => [r.id, r]));
  const stat = commitStats(dir, page.flatMap((e) => (Array.isArray(e.sources?.commits) ? e.sources.commits : []).filter((c) => c?.hash && c.added == null).map((c) => c.hash)));
  const st = readJournalState(dir);
  let requested = false;
  try {
    requested = fs.existsSync(path.join(dataPath(dir), 'journal.request'));
  } catch {}
  let nowState = null;
  if (enabled && (opts.withNow ?? !before)) {
    try {
      nowState = journalNow(dir, { now, runs });
    } catch {}
  }
  const w = opts.writer;
  return {
    enabled,
    running: (!!st.job && !st.job.backfill) || requested, // Build history's calls show as its own progress
    job: st.job ? { agent: st.job.agent || 'claude', startedAt: st.job.startedAt } : null,
    lastError: st.lastError || null,
    lastCheckedAt: st.lastCheckedAt || null,
    total,
    backfill: backfillView(dir, st),
    entries: page.map((e) => expandEntry(e, byId, stat)),
    hasMore,
    next: hasMore ? page.at(-1).to : null,
    now: nowState,
    writer: w ? { agent: w.agent, model: w.model || null, fallback: !!w.fallback, wanted: w.wanted || w.agent } : null,
  };
}

// ---------- 173: the timeline of every project at once (the Inbox) ----------
// The journals of all registered projects + the Assistant's folder, merged newest first. Order: `to` (newest first),
// then the folder, then the entry's id – a total order, so a page boundary between two projects' entries with the same
// `to` never drops or repeats one. The cursor (`next` / `before`) is that key as one string.

const journalCache = new Map(); // journal path → { size, mtime, entries } (oldest first; never handed out to mutate)
function readJournalCached(dir) {
  const p = path.join(dataPath(dir), JOURNAL_FILE);
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    journalCache.delete(p);
    return [];
  }
  const hit = journalCache.get(p);
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.entries;
  const entries = readJournal(dir);
  if (journalCache.size > 500) journalCache.clear();
  journalCache.set(p, { size: st.size, mtime: st.mtimeMs, entries });
  return entries;
}

const allKey = (e, dir) => [ms(e.to), dir, String(e.id ?? '')];
/** newest first; the same `to` → by folder, then id */
function cmpAll(a, b) {
  if (a[0] !== b[0]) return b[0] - a[0];
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0;
}
export const cursorOf = (k) => `${k[0]}\n${k[1]}\n${k[2]}`;
function parseCursor(s) {
  if (typeof s !== 'string' || !s) return null;
  const [t, dir, id = ''] = s.split('\n');
  const n = Number(t);
  if (!Number.isFinite(n) || dir == null) {
    // a bare `to` (as the one-project cursor) – everything older than it
    const m = ms(s);
    return m ? [m, '', ''] : null;
  }
  return [n, dir, id];
}

/**
 * One page of the merged journals. sources: [{ dir, name, assistant? }]. opts: before (a cursor), since (ms), limit.
 * → { page: [{ e, src, key }], total, hasMore, more, counts: Map dir → entries }
 */
export function journalPageAll(sources, { before = null, since = 0, limit = 20 } = {}) {
  const all = [];
  const counts = new Map();
  for (const src of sources) {
    let n = 0;
    for (const e of readJournalCached(src.dir)) {
      if (since && ms(e.to) < since) continue;
      all.push({ e, src, key: allKey(e, src.dir) });
      n++;
    }
    counts.set(src.dir, n);
  }
  all.sort((a, b) => cmpAll(a.key, b.key));
  const cur = parseCursor(before);
  const start = cur ? all.findIndex((x) => cmpAll(x.key, cur) > 0) : 0;
  const page = start < 0 ? [] : all.slice(start, start + limit);
  const rest = start < 0 ? 0 : Math.max(0, all.length - start - page.length);
  return { page, total: all.length, hasMore: rest > 0, more: rest, counts };
}

const NOW_ALL_TTL = 2 * 60 * 1000;
export const NOW_ALL_FLOOR_MS = 24 * 3600 * 1000; // a project with no entry yet: only its last day counts as news
const nowAllCache = new Map(); // signature → { at, value }
/**
 * "Now" of all projects together: what is not written up yet. Cheap: a project is looked at only when its newest
 * activity (src.lastActivity – the snapshot's, already computed; undefined = unknown → looked at) is after its newest
 * entry; a project with no entry yet counts only its last day (NOW_ALL_FLOOR_MS), not its whole history. journalNow
 * per project keeps its own minute; the sum is kept NOW_ALL_TTL.
 */
export function journalNowAll(sources, { now = new Date() } = {}) {
  const t = now.getTime();
  const want = [];
  for (const s of sources) {
    if (s.enabled === false) continue;
    const marker = lastJournalEntry(s.dir)?.to || null;
    if (s.lastActivity === null) continue; // no activity known at all
    const la = s.lastActivity === undefined ? Infinity : ms(s.lastActivity);
    if (marker ? la <= ms(marker) : la < t - NOW_ALL_FLOOR_MS) continue;
    want.push({ s, marker });
  }
  const sig = JSON.stringify([openOutsideVersion(), want.map(({ s, marker }) => [s.dir, marker, s.lastActivity ?? null])]);
  const hit = nowAllCache.get(sig);
  if (hit && t - hit.at < NOW_ALL_TTL && t >= hit.at) return hit.value;
  const counts = { sessions: 0, runs: 0, commits: 0 };
  const detail = { sessions: [], runs: [], commits: [] };
  const projects = [];
  let count = 0;
  let newest = 0;
  for (const { s, marker } of want) {
    let n;
    try {
      n = marker ? journalNow(s.dir, { now }) : journalNowFrom(s.dir, iso(t - NOW_ALL_FLOOR_MS), now);
    } catch {
      continue;
    }
    if (!n?.count) continue;
    count += n.count;
    for (const k in counts) counts[k] += n.counts?.[k] || 0;
    const tag = { dir: s.dir, project: s.name, ...(s.assistant ? { assistant: true } : {}) };
    for (const k of ['sessions', 'runs', 'commits']) detail[k].push(...(n.detail?.[k] || []).map((x) => ({ ...x, ...tag })));
    projects.push({ ...tag, count: n.count });
    newest = Math.max(newest, ms(n.newest));
  }
  const byAt = (a, b) => ms(b.at) - ms(a.at);
  const value = {
    count,
    counts,
    newest: newest ? iso(newest) : null,
    projects: projects.sort((a, b) => b.count - a.count),
    detail: { sessions: liveFirst(detail.sessions.sort(byAt)).slice(0, NOW_ITEMS), runs: liveFirst(detail.runs.sort(byAt)).slice(0, NOW_ITEMS), commits: detail.commits.slice(0, 8) },
  };
  if (nowAllCache.size > 50) nowAllCache.clear();
  nowAllCache.set(sig, { at: t, value });
  return value;
}
/** journalNow with a floor in place of the (missing) newest entry – a project that has no journal yet. */
function journalNowFrom(dir, from, now) {
  const c = collectSince(dir, from, now);
  const src = sourcesOf(c);
  const byId = new Map(listRunsSafe(dir).map((r) => [r.id, r]));
  const extAt = new Map(c.external.map(({ x }) => [`ext-${x.agent}-${x.sessionId}`, { at: x.lastAt || x.startedAt || null, live: !!x.active }]));
  return {
    count: c.count,
    counts: countsOf(c),
    newest: c.newest ? iso(c.newest) : null,
    detail: {
      sessions: liveFirst(src.sessions.map((x) => sessionDetail({ ...x, ...(extAt.get(x.ref) || {}) }, byId.get(x.ref)))).slice(0, NOW_ITEMS),
      runs: liveFirst(src.runs.map((x) => runDetail(x, byId.get(x.ref)))).slice(0, NOW_ITEMS),
      commits: src.commits.slice(0, 8),
    },
  };
}

/**
 * The timeline of all projects (the Inbox, 173). sources: [{ dir, name, assistant?, enabled?, lastActivity? }] – the
 * caller's list (registered projects + the Assistant's folder); opts.project: one of their folders only. Reads only.
 * opts: before (the cursor of the previous page's `next`), limit (1–100, default 20), project, now, withNow.
 * → { total, entries (newest first: expandEntry + dir, project, assistant, key), hasMore, next, now: journalNowAll | null,
 *     projects: [{ dir, name, assistant, entries }] (those with entries – the filter chips) }
 */
export function journalTimelineAll(sources, opts = {}) {
  const { before = null, now = new Date(), project = null } = opts;
  const limit = Math.max(1, Math.min(100, Math.floor(Number(opts.limit) || 20)));
  const list = project ? sources.filter((s) => s.dir === project) : sources;
  const { page, total, hasMore, counts } = journalPageAll(list, { before, limit });
  // runs and commit stats only for the folders on this page
  const per = new Map();
  for (const { src, e } of page) {
    let x = per.get(src.dir);
    if (!x) per.set(src.dir, (x = { hashes: [] }));
    for (const c of Array.isArray(e.sources?.commits) ? e.sources.commits : []) if (c?.hash && c.added == null) x.hashes.push(c.hash);
  }
  for (const [dir, x] of per) {
    x.byId = new Map(listRunsSafe(dir).map((r) => [r.id, r]));
    x.stat = commitStats(dir, x.hashes);
  }
  const entries = page.map(({ e, src, key }) => {
    const x = per.get(src.dir);
    return { ...expandEntry(e, x.byId, x.stat), dir: src.dir, project: src.name, ...(src.assistant ? { assistant: true } : {}), key: cursorOf(key) };
  });
  let nowState = null;
  if (opts.withNow ?? !before) {
    try {
      nowState = journalNowAll(list, { now });
    } catch {}
  }
  // the chips: every source with entries (the whole list, also while one project is picked)
  const all = project ? journalPageAll(sources, { limit: 0 }).counts : counts;
  return {
    total,
    entries,
    hasMore,
    next: hasMore ? cursorOf(page.at(-1).key) : null,
    now: nowState,
    projects: sources.filter((s) => all.get(s.dir) > 0).map((s) => ({ dir: s.dir, name: s.name, assistant: !!s.assistant, entries: all.get(s.dir) })),
  };
}

/** Tests: forget this process' throttles. */
export function _resetJournalThrottle() {
  lastCheck.clear();
  lastStart = -Infinity;
  nowCache.clear();
  nowAllCache.clear();
  journalCache.clear();
}
