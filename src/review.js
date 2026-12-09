// check domek: on a click, the project's main agent (an agent of src/agents/ with a review part – domek.json
// "mainAgent") looks at how the agents have been working in the project since the previous review and proposes
// improvements: instructions (CLAUDE.md / AGENTS.md), automations, permissions, skills, recurring errors.
//
// The review is a run of the main agent in READ-ONLY mode, listed in the history like any other run (with its cost):
//  - Claude Code: only the Read, Grep and Glob tools exist (--tools), pre-approved, everything else refused
//    (--permission-mode dontAsk), no MCP servers (--strict-mcp-config with no config), the answer as structured JSON
//    (--json-schema). Same flags as the verifier (src/verify.js).
//  - Hermes Agent: has no read-only file toolset (its "file" toolset also writes and patches), so it runs with the
//    "todo" toolset only (-t todo: no terminal, files, web, code execution, delegation; -t also keeps its MCP servers
//    off) and domek.sh puts the instruction files' content into the input itself. The answer is JSON in its last message.
// domek.sh gives the agent a prepared digest of what is new since the previous successful review (the first one: the last
// ~2 weeks, with limits) – sessions and chats with problem signals, automation runs with ⚠/✗ and verifier notes,
// the journal (048), the automations' prompts – plus the paths of the instruction files, and the proposals dismissed
// before (never proposed again).
//
// Apply / Discuss start a normal chat session of the main agent (src/chat.js) – only on a click; Dismiss is remembered.
//
// File <project>/.domek/review.json (runtime data, never committed):
//   { reviews: [ { id, runId, agent, model, startedAt, finishedAt, from, to, state: running|done|failed, error,
//                  costUsd, summary, counts, offered: { ref → {kind, mode, agent, title, sessionId} }, instructions,
//                  proposals: [ { id, category, title, why, evidence: [{ref, kind, mode, agent, title, sessionId}],
//                                 change: { kind, file, diff, scheduleId, name, schedule, prompt, rule, text },
//                                 status: new|applied|discussed|dismissed, chats: { apply, discuss }, actedAt } ] } ],
//     dismissed: [ { id, title, category, why, at } ] }
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dataDir, dataPath, listRuns, readStream, readJson, readRun, runFile, saveRun, runProcessAlive, validRunId } from './store.js';
import { commandParts } from './runner.js';
import { commandExists, defaultCommand } from './registry.js';
import { cleanAgentEnv } from './agent-env.js';
import { listExternal, knownSessionIds, externalSession } from './external.js';
import { activityOf, readJournal } from './journal.js';
import { chatEntries } from './chat.js';
import * as chat from './chat.js';
import { loadConfig, defaultHermesCommand, AGENT_LABELS } from './config.js';
import { adapterOf, isAgentId, reviewAgentIds } from './agents/index.js';

export const REVIEW_FILE = 'review.json';
export const REVIEW_SCHEDULE_ID = 'zeno-review';
export const CATEGORIES = ['instructions', 'automation', 'permissions', 'skill', 'recurring-error', 'other'];
export const CHANGE_KINDS = ['file-edit', 'automation-prompt', 'new-automation', 'allowed-tools', 'other'];
/** The first review looks this far back. */
export const FIRST_DAYS = 14;
/** A review run still "running" after this long is given up (the lock owner's tick also stops it after RUN_TIMEOUT_MIN). */
export const JOB_MAX_MS = 45 * 60 * 1000;
export const RUN_TIMEOUT_MIN = 30;
const LIMITS = { sessions: 25, scan: 60, runs: 20, journal: 12, schedules: 30, keepReviews: 20, dismissed: 100 };
// per-section budgets (characters): the end of the input is never cut by one big cut
const BUDGET = { sessions: 32000, runs: 9000, journal: 4000, schedules: 9000, files: 24000, file: 8000, dismissed: 4000 };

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
const agentName = (a) => AGENT_LABELS[a] || AGENT_LABELS.claude;

// ---------- state ----------

const statePath = (dir) => path.join(dataDir(dir), REVIEW_FILE);
export function readReviewState(dir) {
  const st = readJson(path.join(dataPath(dir), REVIEW_FILE), null); // a read never creates the data folder
  const ok = st && typeof st === 'object' && !Array.isArray(st);
  return { reviews: ok && Array.isArray(st.reviews) ? st.reviews.filter((r) => r && typeof r === 'object') : [], dismissed: ok && Array.isArray(st.dismissed) ? st.dismissed : [] };
}
function saveReviewState(dir, st) {
  if (st.reviews.length > LIMITS.keepReviews) st.reviews = st.reviews.slice(-LIMITS.keepReviews);
  if (st.dismissed.length > LIMITS.dismissed) st.dismissed = st.dismissed.slice(-LIMITS.dismissed);
  const p = statePath(dir);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, p);
}
/** Reads, changes and saves the state (fn returns false = nothing to save). */
function changeState(dir, fn) {
  const st = readReviewState(dir);
  const r = fn(st);
  if (r !== false) saveReviewState(dir, st);
  return r;
}

// ---------- what to look at ----------

// a user message that looks like a correction of the agent (English and Polish; a hint for the model, not a verdict)
// – a short "no / nie / stop / wrong" counts only at the start of the message and not as "no ok" / "nie, dobra";
// – longer phrases count anywhere
const CORRECTION_START_RE = /^[\s"'„(]*(no|nope|nie|stop|wrong|źle|zle|hold on|wait|czekaj)(?![\p{L}])(?![\s,.!–-]*(ok|okay|dobra|spoko|problem|worries|to zleć)(?![\p{L}]))/iu;
const CORRECTION_ANY_RE =
  /(^|[^\p{L}])(not what I|not like that|that's not (it|right|what)|doesn'?t work|didn'?t work|still (not|broken|fails|failing|doesn'?t)|why did you|you forgot|revert (it|that|this)|undo (it|that|this)|nie działa|nie tak|dalej nie|nadal nie|znowu (to samo|nie|błąd)|cofnij|miało być|zapomniałeś|zapomniałaś|nie o to|przecież (mówiłem|pisałem|prosiłem))([^\p{L}]|$)/iu;
const CORRECTION_RE = { test: (t) => CORRECTION_START_RE.test(t) || CORRECTION_ANY_RE.test(t) };
const DENIAL_RE = /permission|denied|not allowed|rejected|refused|blocked|requires approval|odmow/i;

/** Problem signals of one conversation, from its entries (chat.js chatEntries) and the run record. */
export function signalsOf(entries, run = null) {
  const users = entries.filter((e) => e.role === 'user' && e.text?.trim());
  const corrections = users.slice(1).filter((u) => CORRECTION_RE.test(u.text));
  const tools = entries.filter((e) => e.type === 'tool');
  const toolErrors = tools.filter((t) => t.ok === false);
  const denials = toolErrors.filter((t) => DENIAL_RE.test(t.error || '')).map((t) => `${t.name}(${t.summary})`);
  for (const d of run?.permissionDenials || []) denials.push(String(d));
  const loops = [];
  let streak = 0;
  for (let i = 0; i < tools.length; i++) {
    const same = i > 0 && tools[i].name === tools[i - 1].name && tools[i].summary === tools[i - 1].summary;
    streak = same ? streak + 1 : 1;
    const next = tools[i + 1];
    const ends = !next || next.name !== tools[i].name || next.summary !== tools[i].summary;
    if (ends && streak >= 3) loops.push(`${tools[i].name}(${oneLine(tools[i].summary, 80)}) ×${streak}`);
  }
  const failedTurns = entries.filter((e) => e.type === 'result' && !e.ok).map((e) => e.error || 'error');
  const score = corrections.length * 3 + toolErrors.length + denials.length * 2 + loops.length * 3 + failedTurns.length * 2;
  return { users, corrections, toolErrors, denials, loops, failedTurns, score };
}

function signalLine(s) {
  const parts = [];
  if (s.corrections.length) parts.push(`${s.corrections.length} possible correction${s.corrections.length === 1 ? '' : 's'} by the user`);
  if (s.toolErrors.length) parts.push(`${s.toolErrors.length} tool error${s.toolErrors.length === 1 ? '' : 's'}`);
  if (s.denials.length) parts.push(`${s.denials.length} permission denial${s.denials.length === 1 ? '' : 's'}`);
  if (s.loops.length) parts.push(`repeated calls: ${s.loops.slice(0, 3).join(', ')}`);
  if (s.failedTurns.length) parts.push(`${s.failedTurns.length} failed turn${s.failedTurns.length === 1 ? '' : 's'}`);
  return parts.length ? parts.join(' · ') : 'no problem signals';
}

function conversationText(ref, head, entries, s) {
  const lines = [`- [ref=${ref}] ${head}`, `  signals: ${signalLine(s)}`];
  const keep = new Set([...s.users.slice(0, 2), ...s.users.slice(-3), ...s.corrections.slice(0, 4)]);
  for (const u of s.users) if (keep.has(u)) lines.push(`  ${s.corrections.includes(u) ? 'USER (correction?)' : 'USER'}: ${oneLine(u.text, 300)}`);
  for (const a of entries.filter((e) => e.role === 'assistant' && e.text?.trim()).slice(-2)) lines.push(`  AGENT: ${oneLine(a.text, 400)}`);
  for (const t of s.toolErrors.slice(0, 4)) lines.push(`  tool error: ${t.name}(${oneLine(t.summary, 80)}) – ${oneLine(t.error || '', 200)}`);
  for (const d of s.denials.slice(0, 3)) lines.push(`  denied: ${oneLine(d, 160)}`);
  for (const f of s.failedTurns.slice(0, 2)) lines.push(`  turn failed: ${oneLine(f, 200)}`);
  return lines.join('\n');
}

function zenobotEntries(dir, r) {
  let events = readStream(dir, r.id).events;
  // the agent's stored conversation (Claude: its transcript under 30 MB; Hermes: none – its stream has it all)
  if (!events.length && r.sessionId) {
    try {
      events = adapterOf(r).storedEvents(r.sessionId);
    } catch {}
  }
  const entries = chatEntries(events);
  if (!entries.some((e) => e.role === 'user') && r.prompt) entries.unshift({ role: 'user', text: r.prompt });
  return entries;
}

const isProblemRun = (r) =>
  ['error', 'interrupted', 'waiting_input'].includes(r.status) || ['warning', 'error'].includes(r.verify?.state === 'done' ? r.verify.status : null) || (r.permissionDenials || []).length > 0 || (r.guardWarnings || []).length > 0 || (r.missingOutputs || []).length > 0;

/** The project's instruction files that exist (relative paths): CLAUDE.md, AGENTS.md, .claude/ settings, skills, agents… */
export function instructionFiles(dir) {
  const out = [];
  const add = (rel) => {
    try {
      if (fs.statSync(path.join(dir, rel)).isFile()) out.push(rel);
    } catch {}
  };
  for (const f of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/CLAUDE.md', '.claude/settings.json', '.claude/settings.local.json', '.hermes.md', 'HERMES.md']) add(f);
  for (const [sub, file] of [['.claude/skills', 'SKILL.md'], ['.claude/agents', null], ['.claude/commands', null]]) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(dir, sub)).sort();
    } catch {}
    for (const n of names.slice(0, 40)) add(file ? `${sub}/${n}/${file}` : n.endsWith('.md') ? `${sub}/${n}` : '');
  }
  return out.filter(Boolean);
}

/**
 * What the review looks at: everything after `from` up to `now` (problem items first, then capped).
 * → { sessions, runs, runStats, journal, schedules, files, offered, counts }
 */
export function collectReview(dir, { from, now = new Date(), runs = null } = {}) {
  const fromMs = ms(from);
  const nowMs = now.getTime();
  try {
    runs = runs || listRuns(dir);
  } catch {
    runs = [];
  }
  // known before the filter: a review's own Claude session must not come back as a session "started outside"
  const known = knownSessionIds(runs);
  runs = runs.filter((r) => !r.review && r.scheduleId !== REVIEW_SCHEDULE_ID && r.status !== 'missed' && r.status !== 'skipped' && r.status !== 'blocked_config' && r.status !== 'waiting_limit');
  const offered = {};
  const convs = [];
  for (const r of runs) {
    if (r.kind !== 'session' || r.agent === 'shell') continue; // a shell terminal's content never goes to a model
    const at = Math.floor(activityOf(dir, r)); // mtimes have fractions of a ms – the marker has none
    if (at <= fromMs || at > nowMs + 60000) continue;
    convs.push({ at, r });
  }
  convs.sort((a, b) => b.at - a.at);
  const items = [];
  for (const { at, r } of convs.slice(0, LIMITS.scan)) {
    let entries = [];
    try {
      entries = zenobotEntries(dir, r);
    } catch {}
    const s = signalsOf(entries, r);
    const kindLabel = r.mode === 'chat' ? 'chat' : 'terminal';
    const title = oneLine(r.name || r.prompt || 'session', 100);
    items.push({ at, s, ref: r.id, meta: { kind: 'session', mode: r.mode === 'chat' ? 'chat' : null, agent: r.agent || 'claude', title }, head: `${kindLabel} · ${agentName(r.agent)} · "${title}" · ${r.startedAt || '?'}${r.status === 'running' ? ' (still open)' : ''}`, entries });
  }
  let ext = [];
  try {
    ext = listExternal(dir, { known, limit: LIMITS.scan, now: nowMs }).filter((x) => ms(x.lastAt) > fromMs);
  } catch {}
  for (const x of ext) {
    let entries = [];
    try {
      const v = externalSession(dir, x.agent, x.sessionId);
      if (v.ok) entries = v.entries;
    } catch {}
    const title = oneLine(x.title || 'session', 100);
    items.push({ at: ms(x.lastAt), s: signalsOf(entries), ref: `ext-${x.agent}-${x.sessionId}`, meta: { kind: 'external', agent: x.agent, sessionId: x.sessionId, title }, head: `${agentName(x.agent)} session started outside domek.sh · "${title}" · ${x.startedAt || '?'} → ${x.lastAt || '?'}`, entries });
  }
  // the ones with problem signals first (strongest first), then the newest – and only then the cap
  items.sort((a, b) => b.s.score - a.s.score || b.at - a.at);
  const sessions = items.slice(0, LIMITS.sessions).map((it) => {
    offered[it.ref] = it.meta;
    return { ref: it.ref, score: it.s.score, text: conversationText(it.ref, it.head, it.entries, it.s) };
  });

  const autos = runs.filter((r) => r.kind !== 'session' && r.status !== 'running' && Math.floor(activityOf(dir, r)) > fromMs && ms(r.startedAt) <= nowMs + 60000);
  const runStats = new Map();
  for (const r of autos) {
    const k = r.name || r.scheduleId;
    const s = runStats.get(k) || { name: k, total: 0, problems: 0 };
    s.total++;
    if (isProblemRun(r)) s.problems++;
    runStats.set(k, s);
  }
  const problemRuns = autos.filter(isProblemRun).sort((a, b) => ms(b.startedAt) - ms(a.startedAt)).slice(0, LIMITS.runs);
  const runItems = problemRuns.map((r) => {
    const title = oneLine(r.name || r.scheduleId, 80);
    offered[r.id] = { kind: 'run', agent: r.agent || 'claude', title };
    const v = r.verify?.state === 'done' ? r.verify : null;
    const lines = [`- [ref=${r.id}] "${title}" · ${r.status}${v?.status ? ` · verifier: ${v.status}` : ''} · ${r.startedAt || '?'}`];
    if (v?.summary) lines.push(`  verifier: ${oneLine(v.summary, 400)}`);
    if (r.error) lines.push(`  error: ${oneLine(r.error, 300)}`);
    else if (r.result && r.status !== 'success') lines.push(`  result: ${oneLine(r.result, 300)}`);
    if ((r.permissionDenials || []).length) lines.push(`  permission denials: ${r.permissionDenials.slice(0, 5).join(', ')}`);
    if ((r.guardWarnings || []).length) lines.push(`  night guard: ${r.guardWarnings.slice(0, 5).join('; ')}`);
    if ((r.missingOutputs || []).length) lines.push(`  missing outputs: ${r.missingOutputs.join(', ')}`);
    return lines.join('\n');
  });

  let journal = [];
  try {
    journal = readJournal(dir).filter((e) => ms(e.to) > fromMs).slice(-LIMITS.journal);
  } catch {}

  let schedules = [];
  try {
    schedules = (loadConfig(dir).config?.schedules || []).slice(0, LIMITS.schedules);
  } catch {}

  const files = instructionFiles(dir);
  const counts = { sessions: sessions.length, withSignals: sessions.filter((s) => s.score > 0).length, runs: autos.length, problemRuns: problemRuns.length, journal: journal.length };
  return { sessions, runItems, runStats: [...runStats.values()], journal, schedules, files, offered, counts };
}

// ---------- the prompt ----------

export const REVIEW_PROMPT = `You are check domek, the project review of domek.sh. You review how the coding agents (Claude Code, Hermes Agent) have been working in this software project and propose concrete improvements to their setup, so they make fewer mistakes and need fewer corrections.

You work in READ-ONLY mode: you cannot and must not change any file. You only propose; the user decides, and each accepted proposal is carried out later in a separate session.

Below is a digest prepared by domek.sh of what happened since the previous review: conversations with problem signals (user corrections, tool errors, permission denials, repeated calls), automation runs that failed or got a warning from the verifier (with its notes), the project journal and the automations' prompts. Each item has a [ref=…] id.

Look for:
- instructions – missing or wrong knowledge in CLAUDE.md / AGENTS.md (commands, conventions, pitfalls the agent ran into again and again);
- automation – an automation prompt that leads to failures or warnings, or a recurring manual task worth automating;
- permissions – tools or commands the agent kept being denied although they are safe, or should never be allowed;
- skill – a repeated multi-step procedure worth a skill (.claude/skills/<name>/SKILL.md);
- recurring-error – the same error coming back (a test, a build step, an environment problem) with a fix;
- other – anything else that clearly helps.

Rules:
- Base every proposal on the material. "evidence" lists the [ref=…] ids it is based on – only ids from the material; no evidence, no proposal (except a plain improvement of an instruction file you read).
- Read the instruction files before proposing a change to them; do not propose what is already there.
- Never propose again anything from DISMISSED PROPOSALS (also not reworded).
- Quality over quantity: 0–8 proposals, the most useful first. An empty list is a fine answer when nothing stands out.
- change.kind: "file-edit" – a unified diff of one file (change.file = path relative to the project, change.diff); "automation-prompt" – a new prompt for an existing automation (change.scheduleId, change.prompt); "new-automation" – change.name, change.schedule (e.g. "every day at 9:00"), change.prompt; "allowed-tools" – change.rule (e.g. "Bash(npm test:*)") and change.file (.claude/settings.json); "other" – change.text.
- title: at most 12 words. why: 1–4 sentences – what went wrong (or could be better) and how the change helps.
- summary: 1–2 sentences about how the agents have been doing overall.
- Write in the language the user used in the conversations (if unsure, English).`;

export const PROPOSALS_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    proposals: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: CATEGORIES },
          title: { type: 'string' },
          why: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          change: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: CHANGE_KINDS },
              file: { type: 'string' },
              diff: { type: 'string' },
              scheduleId: { type: 'string' },
              name: { type: 'string' },
              schedule: { type: 'string' },
              prompt: { type: 'string' },
              rule: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['kind'],
          },
        },
        required: ['category', 'title', 'why', 'evidence', 'change'],
      },
    },
  },
  required: ['summary', 'proposals'],
};

function section(title, body, budget) {
  return `${title}\n${cut(body || '(none)', budget)}\n`;
}

/** The whole input of a review run (the prompt + the digest). */
export function buildReviewInput(dir, c, { from, to, agent, dismissed = [], instructions = [], first = false } = {}) {
  const parts = [REVIEW_PROMPT, ''];
  const inline = !!adapterOf(agent).review?.inlineFiles; // no file tools in its review
  if (inline) {
    parts.push(
      'You have no file tools in this review. The project\'s instruction files are included below (INSTRUCTION FILES). Answer with ONE JSON object only, nothing before or after it, matching this JSON schema:',
      JSON.stringify(PROPOSALS_SCHEMA),
      '',
    );
  }
  // the user's own review prompts ("lenses") – each one an extra focus of every review
  const extra = (instructions || []).map((t) => String(t || '').trim()).filter(Boolean);
  if (extra.length) parts.push(section('EXTRA INSTRUCTIONS FROM THE USER (follow them):', extra.map((t) => `- ${t}`).join('\n'), 4000));
  parts.push(`Project: ${path.basename(dir)} (${dir})`, first ? `Period: ${from} → ${to} (the first review – only the last ${FIRST_DAYS} days, with limits)` : `Period: ${from} → ${to} (since the previous review)`, '');
  parts.push(section(`DISMISSED PROPOSALS (${dismissed.length}) – never propose these again:`, dismissed.map((d) => `- [${d.category || 'other'}] ${oneLine(d.title, 140)}${d.why ? ` – ${oneLine(d.why, 160)}` : ''}`).join('\n'), BUDGET.dismissed));
  if (inline) {
    let left = BUDGET.files;
    const blocks = [];
    for (const f of c.files) {
      if (left <= 0) {
        blocks.push(`--- ${f} (not included – over the limit)`);
        continue;
      }
      let text = '';
      try {
        text = fs.readFileSync(path.join(dir, f), 'utf8');
      } catch {}
      text = cut(text, Math.min(BUDGET.file, left));
      left -= text.length;
      blocks.push(`--- ${f}\n${text}`);
    }
    parts.push(section(`INSTRUCTION FILES (${c.files.length}):`, blocks.join('\n'), BUDGET.files + 2000));
  } else {
    parts.push(section(`INSTRUCTION FILES (${c.files.length}) – read the ones that matter with your Read tool (paths relative to the project):`, c.files.map((f) => `- ${f}`).join('\n') || '(none – no CLAUDE.md / AGENTS.md yet)', 4000));
  }
  const stats = c.runStats.map((s) => `- "${s.name}": ${s.total} run${s.total === 1 ? '' : 's'}, ${s.problems} with problems`).join('\n');
  parts.push(section(`AUTOMATION RUNS – ${c.counts.runs} in the period:`, stats, 3000));
  parts.push(section(`RUNS WITH PROBLEMS (${c.runItems.length}, newest first):`, c.runItems.join('\n'), BUDGET.runs));
  parts.push(section(`CONVERSATIONS (${c.sessions.length}, the ones with problem signals first):`, c.sessions.map((s) => s.text).join('\n'), BUDGET.sessions));
  parts.push(section(`PROJECT JOURNAL (${c.journal.length}):`, c.journal.map((e) => `- ${e.to}: ${oneLine(e.title, 120)} – ${oneLine(e.summary, 300)}`).join('\n'), BUDGET.journal));
  parts.push(
    section(
      `AUTOMATIONS (${c.schedules.length}) – domek.json:`,
      c.schedules.map((s) => `- id "${s.id || ''}" · "${oneLine(s.name || s.id, 80)}" · ${s.schedule || (s.webhook ? 'webhook' : '?')}${s.enabled === false ? ' · disabled' : ''}${isAgentId(s.agent) && adapterOf(s.agent).tag ? ` · ${adapterOf(s.agent).short}` : ''}${s.permissionMode ? ` · ${s.permissionMode}` : ''}\n  prompt: ${oneLine(s.prompt, 900)}`).join('\n'),
      BUDGET.schedules,
    ),
  );
  return parts.join('\n');
}

// ---------- the run ----------

function newRunId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${REVIEW_SCHEDULE_ID}-${randomUUID().slice(0, 4)}`;
}

/** argv of a review run – read-only (see the top of the file). */
export function reviewArgs(run, usageFile) {
  const [bin, ...pre] = commandParts(run.command);
  return [bin, adapterOf(run).review.args(run, usageFile, pre)];
}

/** Hermes Agent's review argv (adapter src/agents/hermes.js): one shot, only the todo toolset. */
export function hermesReviewArgs(run, usageFile, pre) {
  const args = [...pre, '--usage-file', usageFile, 'chat', '--query-file', '-', '--oneshot', '--format', 'stream-json', '-t', 'todo'];
  if (run.model) args.push('-m', run.model);
  return args;
}

/** Claude Code's review argv (adapter src/agents/claude.js). */
export function claudeReviewArgs(run, usageFile, pre) {
  const args = [
    ...pre,
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--session-id', run.sessionId,
    '--name', '🔍 check domek',
    '--safe-mode',
    '--strict-mcp-config', // no MCP servers – some of them write
    '--permission-mode', 'dontAsk',
    '--tools', 'Read,Grep,Glob', // the only tools that exist in this run
    '--allowedTools', 'Read Grep Glob',
    '--json-schema', JSON.stringify(PROPOSALS_SCHEMA),
  ];
  if (run.model) args.push('--model', run.model);
  return args;
}

/**
 * Starts a review (any process may – it is a click, like a chat). opts: agent ('claude' | 'hermes'), command (the
 * project's Claude Code command), hermesCommand, model, instructions (e2 lenses), now.
 * → { ok, reviewId, runId } | { ok:false, error }
 */
export function startReview(dir, opts = {}) {
  const { agent = 'claude', command = defaultCommand(), model = null, instructions = [], now = new Date(), onDone = null } = opts;
  if (!reviewAgentIds().includes(agent)) return { ok: false, error: `unknown agent "${oneLine(agent, 20)}"` };
  finalizeReview(dir, { now });
  const st0 = readReviewState(dir);
  if (st0.reviews.some((r) => r.state === 'running')) return { ok: false, error: 'a review is already running' };
  // Claude: the project's command; another agent: opts.<agent>Command (hermesCommand – tests) or its default
  const cmd = agent === 'claude' ? command : opts[`${agent}Command`] || adapterOf(agent).defaultCommand();
  if (!commandExists(cmd)) return { ok: false, error: `${agentName(agent)} ("${commandParts(cmd)[0]}") was not found – the review runs on the project's main agent` };
  const prev = st0.reviews.filter((r) => r.state === 'done').at(-1);
  const first = !prev;
  const from = prev?.to || iso(now.getTime() - FIRST_DAYS * 86400e3);
  const to = iso(now.getTime());
  const c = collectReview(dir, { from, now });
  const input = buildReviewInput(dir, c, { from, to, agent, dismissed: st0.dismissed, instructions, first });

  dataDir(dir);
  const run = {
    id: newRunId(),
    scheduleId: REVIEW_SCHEDULE_ID,
    review: true,
    readOnly: true,
    name: 'check domek',
    prompt: `check domek – what to improve, ${first ? `the last ${FIRST_DAYS} days` : `since ${from}`}`,
    schedule: '',
    trigger: 'manual',
    cwd: dir,
    agent,
    command: cmd,
    model: model || null,
    permissionMode: agent === 'claude' ? 'dontAsk' : null,
    timeoutMin: RUN_TIMEOUT_MIN,
    sessionId: agent === 'claude' ? randomUUID() : null,
    startedAt: iso(Date.now()),
    finishedAt: null,
    status: 'running',
    pid: null,
  };
  const review = {
    id: `rv-${run.id.slice(0, 15)}-${run.id.slice(-4)}`,
    runId: run.id,
    agent,
    model: run.model,
    startedAt: run.startedAt,
    finishedAt: null,
    from,
    to,
    first,
    state: 'running',
    error: null,
    costUsd: null,
    summary: '',
    counts: c.counts,
    offered: c.offered,
    instructions: instructions.length ? instructions : undefined,
    proposals: [],
  };
  const [bin, args] = reviewArgs(run, runFile(dir, run.id, 'usage'));
  const out = fs.openSync(runFile(dir, run.id, 'jsonl'), 'a');
  const err = fs.openSync(runFile(dir, run.id, 'err'), 'a');
  if (adapterOf(agent).review.stderrPerLeg) run.errAt = 0;
  let child;
  try {
    child = spawn(bin, args, { cwd: dir, stdio: ['pipe', out, err], detached: true, env: cleanAgentEnv(process.env, { DOMEK_REVIEW: run.id, CC_SCHEDULER_RUN: run.id }) });
  } catch (e) {
    run.status = 'error';
    run.error = `failed to start "${bin}": ${e.message}`;
    run.finishedAt = iso(Date.now());
    saveRun(dir, run, { launch: true });
    Object.assign(review, { state: 'failed', error: run.error, finishedAt: run.finishedAt });
    changeState(dir, (st) => void st.reviews.push(review));
    return { ok: false, error: run.error };
  } finally {
    fs.closeSync(out);
    fs.closeSync(err);
  }
  run.pid = child.pid;
  saveRun(dir, run, { launch: true }); // a new entry – the trusted copy of its launch fields
  changeState(dir, (st) => void st.reviews.push(review));
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  child.unref();
  // the starter settles it at once when it ends; otherwise the next look at the project (reviewView) does
  child.on('exit', () =>
    setImmediate(() => {
      try {
        finalizeReview(dir);
      } catch {}
      onDone?.();
    }),
  );
  return { ok: true, reviewId: review.id, runId: run.id };
}

/** The JSON object in a text answer (Hermes, or Claude without structured output): ``` fences and chatter around it are skipped. */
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

const str = (v, n) => (typeof v === 'string' && v.trim() ? cut(v, n) : undefined);

/** The model's proposals → stored proposals (unknown evidence ids dropped, dismissed titles skipped). */
export function normalizeProposals(raw, review, dismissed = []) {
  const gone = new Set(dismissed.map((d) => oneLine(d.title, 200).toLowerCase()));
  const out = [];
  for (const p of Array.isArray(raw) ? raw : []) {
    if (!p || typeof p !== 'object') continue;
    const title = oneLine(p.title, 140);
    if (!title || gone.has(title.toLowerCase())) continue;
    const ch = p.change && typeof p.change === 'object' ? p.change : {};
    const change = {
      kind: CHANGE_KINDS.includes(ch.kind) ? ch.kind : 'other',
      file: str(ch.file, 300),
      diff: str(ch.diff, 16000),
      scheduleId: str(ch.scheduleId, 100),
      name: str(ch.name, 120),
      schedule: str(ch.schedule, 120),
      prompt: str(ch.prompt, 8000),
      rule: str(ch.rule, 300),
      text: str(ch.text, 4000),
    };
    for (const k of Object.keys(change)) if (change[k] === undefined) delete change[k];
    const evidence = [...new Set((Array.isArray(p.evidence) ? p.evidence : []).map((x) => String(x || '').replace(/^\[?ref=|\]$/g, '').trim()))]
      .filter((ref) => review.offered && Object.prototype.hasOwnProperty.call(review.offered, ref))
      .slice(0, 12)
      .map((ref) => ({ ref, ...review.offered[ref] }));
    out.push({
      id: `${review.id}-${out.length + 1}`,
      category: CATEGORIES.includes(p.category) ? p.category : 'other',
      title,
      why: cut(p.why, 2000),
      evidence,
      change,
      status: 'new',
    });
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * Settles the running review once its run has ended (idempotent – many processes look at the project).
 * → null (nothing running) | 'running' | 'done' | 'failed'
 */
export function finalizeReview(dir, { now = new Date(), runs = null, procAlive = runProcessAlive } = {}) {
  const st = readReviewState(dir);
  const rv = st.reviews.find((r) => r.state === 'running');
  if (!rv) return null;
  let run = runs?.find((r) => r.id === rv.runId) || readRun(dir, rv.runId);
  if (run && run.status === 'running') {
    const { result } = readStream(dir, rv.runId);
    const alive = procAlive(run.pid, run.startedAt);
    if (!result && alive && now.getTime() - ms(run.startedAt) < JOB_MAX_MS) return 'running';
    if (!result && alive) {
      try {
        process.kill(run.pid);
      } catch {}
    }
    // let the history close the run (store.listRuns: result, cost, Hermes usage), then read it again
    try {
      run = listRuns(dir).find((r) => r.id === rv.runId) || run;
    } catch {}
    if (run.status === 'running') {
      if (alive && now.getTime() - ms(run.startedAt) < JOB_MAX_MS) return 'running';
      run.status = 'error';
      run.error = run.error || 'the review did not finish in time';
      run.finishedAt = iso(now.getTime());
      try {
        saveRun(dir, run);
      } catch {}
    }
  }
  const { result } = validRunId(rv.runId) ? readStream(dir, rv.runId) : { result: null };
  const answer = (result?.structured_output && typeof result.structured_output === 'object' ? result.structured_output : null) || parseJsonAnswer(result?.result) || parseJsonAnswer(run?.result);
  return changeState(dir, (st2) => {
    const r = st2.reviews.find((x) => x.id === rv.id);
    if (!r || r.state !== 'running') return false; // settled by another process meanwhile
    r.finishedAt = run?.finishedAt || iso(now.getTime());
    r.costUsd = run?.costUsd ?? null;
    if (answer && Array.isArray(answer.proposals)) {
      r.state = 'done';
      r.summary = cut(answer.summary, 600);
      r.proposals = normalizeProposals(answer.proposals, r, st2.dismissed);
      r.error = null;
    } else {
      r.state = 'failed';
      r.error = oneLine(run?.error || (run?.status === 'success' ? 'the agent did not return proposals as JSON' : 'the review ended without a result'), 300);
    }
    return r.state;
  });
}

// ---------- the view and the actions ----------

const publicReview = (r) =>
  r && { id: r.id, runId: r.runId, agent: r.agent, startedAt: r.startedAt, finishedAt: r.finishedAt, from: r.from, to: r.to, first: !!r.first, state: r.state, error: r.error || null, costUsd: r.costUsd ?? null, summary: r.summary || '', counts: r.counts || null };

/** For the project view: the last review and the proposals (the last review's + earlier ones still open). */
export function reviewView(dir, { runs = null, now = new Date(), procAlive } = {}) {
  try {
    finalizeReview(dir, { runs, now, ...(procAlive ? { procAlive } : {}) });
  } catch {}
  const st = readReviewState(dir);
  const last = st.reviews.at(-1) || null;
  const lastDone = st.reviews.filter((r) => r.state === 'done').at(-1) || null;
  const proposals = [];
  const dismissed = [];
  for (const r of [...st.reviews].reverse()) {
    for (const p of r.proposals || []) {
      const item = { ...p, reviewId: r.id, reviewAt: r.finishedAt || r.startedAt, agent: r.agent };
      if (p.status === 'dismissed') dismissed.push(item);
      else if (r === lastDone || p.status === 'new') proposals.push(item);
    }
  }
  return { running: last?.state === 'running', last: publicReview(last), lastDone: publicReview(lastDone), proposals: proposals.slice(0, 40), dismissed: dismissed.slice(0, 40) };
}

function changeText(ch) {
  const lines = [];
  if (ch.kind === 'file-edit') lines.push(`Edit the file ${ch.file || '(see the diff)'}:`, '```diff', ch.diff || '(no diff given – make the change described above)', '```');
  else if (ch.kind === 'automation-prompt') lines.push(`New prompt for the automation "${ch.scheduleId || '?'}" in domek.json:`, '```', ch.prompt || '', '```');
  else if (ch.kind === 'new-automation') lines.push(`A new automation in domek.json – name: ${ch.name || '?'}, schedule: ${ch.schedule || '?'}, prompt:`, '```', ch.prompt || '', '```');
  else if (ch.kind === 'allowed-tools') lines.push(`Permission rule: ${ch.rule || '?'}${ch.file ? ` (in ${ch.file})` : ''}`);
  if (ch.text) lines.push(ch.text);
  if (ch.kind !== 'file-edit' && ch.diff) lines.push('```diff', ch.diff, '```');
  return lines.join('\n');
}

function evidenceText(p) {
  if (!p.evidence?.length) return '';
  return `Evidence (history of this project in domek.sh): ${p.evidence.map((e) => `${e.kind === 'run' ? 'run' : 'session'} "${e.title || e.ref}" (${e.ref})`).join('; ')}`;
}

/** The first message of an Apply / Discuss session. */
export function proposalPrompt(p, action) {
  const head = [
    // the first line names the session (chat.js takes its title from the first message)
    action === 'apply' ? `Apply suggestion: ${p.title}` : `Discuss suggestion: ${p.title}`,
    action === 'apply' ? 'check domek proposed this change to the project and I accept it – please apply it now.' : 'check domek proposed this change to the project. Let\'s discuss it first – do not change any file yet.',
    '',
    `Proposal (${p.category}): ${p.title}`,
    `Why: ${p.why}`,
    evidenceText(p),
    '',
    changeText(p.change || {}),
    '',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '');
  if (action === 'apply') {
    head.push(
      'Rules:',
      '- Make only this change; keep everything else as it is. If the diff no longer applies, make the equivalent edit by hand.',
      '- An automation goes into the project\'s domek.json – `domek location --path` (run in the project folder) prints where it is, usually in ~/.domek/projects/ (the domek.sh skill knows the format). A NEW automation must be added with "enabled": false – I will turn it on myself.',
      '- A permission rule goes into the project\'s .claude/settings.json (permissions.allow / deny) unless the proposal names another file.',
      '- Finish with 2–3 sentences: what you changed and where.',
    );
  } else {
    head.push('Tell me briefly what you think: does it fit this project, what are the risks, is there a better way? Read the files involved if you need to. Then wait for my decision.');
  }
  return head.join('\n');
}

function findProposal(st, id) {
  for (const r of st.reviews) for (const p of r.proposals || []) if (p.id === id) return { r, p };
  return null;
}

/**
 * Apply / Discuss / Dismiss / Restore one proposal – always on a click.
 * apply, discuss: a new chat session of the main agent (opts.agent) with the proposal; asked again → the same session.
 * → { ok, chatId?, status } | { ok:false, error }
 */
export function reviewAct(dir, proposalId, action, { agent = 'claude', onChange = null } = {}) {
  if (!['apply', 'discuss', 'dismiss', 'restore'].includes(action)) return { ok: false, error: `unknown action "${oneLine(action, 20)}"` };
  const found = findProposal(readReviewState(dir), String(proposalId || ''));
  if (!found) return { ok: false, error: 'no such proposal' };
  const now = iso(Date.now());
  if (action === 'dismiss' || action === 'restore') {
    return changeState(dir, (st) => {
      const f = findProposal(st, found.p.id);
      if (action === 'dismiss') {
        f.p.status = 'dismissed';
        f.p.actedAt = now;
        if (!st.dismissed.some((d) => d.id === f.p.id)) st.dismissed.push({ id: f.p.id, title: f.p.title, category: f.p.category, why: oneLine(f.p.why, 200), at: now });
      } else {
        f.p.status = f.p.chats?.apply ? 'applied' : f.p.chats?.discuss ? 'discussed' : 'new';
        st.dismissed = st.dismissed.filter((d) => d.id !== f.p.id);
      }
      return { ok: true, status: f.p.status };
    });
  }
  // asked again: the session started before (if it still exists)
  const prevChat = found.p.chats?.[action];
  if (prevChat && fs.existsSync(runFile(dir, prevChat, 'json'))) return { ok: true, chatId: prevChat, status: found.p.status, existing: true };
  const started = chat.chatStart(dir, { agent });
  if (!started.ok) return started;
  const sent = chat.chatSend(dir, started.chatId, proposalPrompt(found.p, action), { onChange });
  if (sent && sent.ok === false) return { ok: false, error: sent.error || 'could not start the session' };
  return changeState(dir, (st) => {
    const f = findProposal(st, found.p.id);
    f.p.chats = { ...(f.p.chats || {}), [action]: started.chatId };
    f.p.status = action === 'apply' || f.p.status === 'applied' ? 'applied' : 'discussed';
    f.p.actedAt = now;
    st.dismissed = st.dismissed.filter((d) => d.id !== f.p.id);
    return { ok: true, chatId: started.chatId, status: f.p.status };
  });
}
