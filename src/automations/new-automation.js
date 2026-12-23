// 234: the new-automation chat (variant A3) – no terminal, no Claude Code session. The panel opens with 3–4 ideas for
// the project; one click (or 1–4) saves an idea, a sentence of your own is turned into an entry by a model, a second
// sentence changes the entry just saved, and Undo puts the config back as it was.
//
// Rules (topics/zadania/234, DECYZJE 2026-12-20):
//  - the model (claude -p, sonnet, no tools, small budget, a daily limit on disk) only returns STRUCTURE: name,
//    schedule, prompt, a one-line "what", the kind of access it needs and the fact it bases an idea on. Everything else
//    is decided here: the schedule goes through the app's own parser, the facts ("14 commits last week") are counted by
//    code, the permission is "only reading" (readOnly – src/sessions/run-args.js) or the card with Save;
//  - an entry that needs more than reading (edits, commands, network – by the model's "access" or the user's own words)
//    and a schedule that does not parse are NEVER saved by themselves – the reply is a card (Save / alternatives);
//  - saving goes through data.saveTask (the same path, location and approval re-pin as the form);
//  - the reply after a save is built from the entry as it was saved (reloaded, normalized), not from the request;
//  - a just-saved entry whose first run would fall inside the undo window gets notBefore (the engine skips runs due
//    before it – persistent, every host); Undo restores the config exactly as it was before (or only that entry when
//    something else changed the file in the meantime);
//  - no model, an error or the daily limit → template ideas (src/appdata/examples.js), never an empty panel.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { cheapModelJson } from '../sessions/assistant-model.js';
import { homeDir, privateDir, commandExists } from '../core/registry.js';
import { redact } from '../notify/ntfy.js';
import { exampleList, exampleValues, repoKind } from '../appdata/examples.js';
import { engineOf, isAssistantDir } from '../appdata/guards.js';
import { saveTask, taskForm, runNow } from '../appdata/tasks.js';
import { loadConfig, saveConfig, updateConfig, configLocation, slugify } from '../core/config.js';
import { nextRun } from '../core/schedule.js';
import { agentLabel } from '../core/usage.js';
import { humanWhen, nextLabel, intervalFix, tryParse, soundsRisky, canWords } from './words.js';

export const MODEL = 'sonnet';
export const IDEAS_BUDGET_USD = 0.3;
export const DESCRIBE_BUDGET_USD = 0.2;
export const DAILY_MAX = 40; // model calls a day (ideas + descriptions, all hosts – counted on disk)
export const IDEAS_TTL_MS = 6 * 3600_000; // the ideas of a project are asked again after this (or on "More ideas")
export const RETRY_MS = 10 * 60_000; // a failed ideas call is not tried again sooner
export const UNDO_MS = 10_000; // the first run never starts before this window ends
const TICK_SLACK_MS = 15_000; // the engine looks every 10 s – a run due this close is held by notBefore
const MAX_IDEAS = 4;

export const READ_ONLY_TAIL =
  'Only read: do not edit, create or delete files, do not commit or push and do not run commands that change anything. Submit the result as the output "summary".';
const SUMMARY_OUT = [{ name: 'summary', type: 'text', description: 'the result, in plain words' }];
const ACCESS = ['read', 'edit', 'commands', 'network'];
// the templates that need more than reading (gh, a test run, writing a report file) – shown with the card
const TEMPLATE_ACCESS = { 'pr-review': 'commands', 'nightly-tests': 'commands', 'dependency-audit': 'commands' };
const TEMPLATE_FACT = { 'pr-review': 'open_prs', 'daily-changes': 'commits_week', 'nightly-tests': 'test_script', 'dependency-audit': 'packages', 'open-todos': 'todos', 'folder-changes': 'files', proofread: 'docs' };
const TEMPLATE_WHAT = {
  'pr-review': 'a review of the open pull requests',
  'daily-changes': 'a short summary of what changed in the repository today',
  'nightly-tests': 'run the tests and explain what broke',
  'dependency-audit': 'look for known vulnerabilities in the packages',
  'folder-changes': 'a summary of the files that changed',
  'open-todos': 'one list of everything still open in the notes, most urgent first',
  proofread: 'proofread the documents changed this week',
  'morning-brief': 'a short brief of all your projects',
  unfinished: 'the sessions that were started and then left',
  'failed-runs': 'why automations failed and what to change',
  'week-review': 'a review of the week across all projects',
};

const SCHEDULE_SYNTAX =
  'Schedule syntax (exactly one of): "daily 9:00", "weekdays 9:00", "weekends 10:00", "mon 8:00", "mon,fri 10:00", "every 30m" (1,2,3,4,5,6,10,12,15,20,30), "every 2h" (1,2,3,4,6,8,12), "hourly", "once 2026-12-24 09:00", or a 5-field cron.';

export const IDEAS_SYSTEM = `You suggest scheduled automations for one project. An automation is a prompt that an AI coding agent runs unattended at set times in the project folder; its result lands in the user's Inbox. You get facts about the project (counted by the app) and its existing automations.
Suggest ${MAX_IDEAS} useful automations that fit THIS project, different from the existing ones and from each other. Prefer ones that only read (files and git history via git log / git show / git diff / git status) and report in a few lines – those can be added with one click.
${SCHEDULE_SYNTAX}
Answer with JSON only: {"ideas":[{"name":"2-3 words, Title case","schedule":"…","what":"what happens, one short sentence, lowercase start, without the time","prompt":"complete instructions for the unattended agent, 2-5 sentences","fact":"the fact it is based on: one of commits_week, open_prs, todos, test_script, packages, readme, plan, docs, none","access":"read | edit | commands | network – what the prompt needs beyond reading"}]}`;

export const DESCRIBE_SYSTEM = `You turn one sentence of a user into a scheduled automation: a prompt that an AI coding agent runs unattended at set times in the project folder; its result lands in the user's Inbox. If "current" is given, the user may be changing that automation ("make it 8 in the morning") – then intent is "change" and you return the whole entry with the change applied and everything else as it was.
${SCHEDULE_SYNTAX} Keep the user's time and interval exactly, even when it is not in the list (the app checks it).
When changing, give null for every field the user did not ask to change (name, schedule, prompt, what) – the app keeps those as they are.
Answer with JSON only: {"intent":"new | change","name":"2-3 words, Title case","schedule":"…","what":"what happens, one short sentence, lowercase start, without the time","prompt":"complete instructions for the unattended agent, 2-5 sentences","access":"read | edit | commands | network – what it needs beyond reading","timeoutMin":null or "minutes – only when the user asks to change the time limit of a run (0 = no limit)","question":null or "one short question when the time or the task is unclear"}`;

const clip = (s, n) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '');
const sha = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
const rid = () => crypto.randomBytes(8).toString('hex');
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** The first sentence of a saved prompt, without our closing line – what the sentence after a save says it does. */
export function promptGist(prompt) {
  const p = String(prompt || '').replace(READ_ONLY_TAIL, '').replace(/\s+/g, ' ').trim();
  const m = /^(.{12,}?[.!?])(\s|$)/.exec(p);
  const s = (m ? m[1] : p).slice(0, 180);
  return s ? s.charAt(0).toLowerCase() + s.slice(1) : '';
}

/** When an entry runs, in words – also for one whose schedule is not understood or that only has a webhook (243). */
function whenOf(entry) {
  if (entry?.parsed) return humanWhen(entry.parsed);
  if (entry?.webhook && !entry.schedule) return 'When its webhook is called';
  return entry?.schedule ? `“${entry.schedule}” (not understood)` : 'No schedule';
}
const limitWords = (m) => (m === 0 ? 'no time limit' : Number.isFinite(m) ? `${m} min per run` : 'the default limit');

// ---------- facts of the project (code, never the model) ----------

function readHead(dir, names, max) {
  for (const n of names) {
    try {
      const p = path.join(dir, n);
      if (fs.statSync(p).isFile()) return { file: n, text: redact(fs.readFileSync(p, 'utf8').slice(0, max)) };
    } catch {}
  }
  return null;
}
function run(cmd, args, cwd, ms = 3000) {
  try {
    return new Promise((ok) => {
      execFile(cmd, args, { cwd, timeout: ms, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }, (err, out) => ok(err ? null : out)).stdin?.end();
    });
  } catch {
    return Promise.resolve(null);
  }
}

/**
 * What the app knows of a project folder – counted here. opts.gh: ask GitHub for open PRs (network, ≤ 4 s).
 * Async (execFile): git / gh never block the server's event loop.
 */
export async function projectFacts(dir, { gh = false } = {}) {
  const f = { name: path.basename(dir) };
  const kind = repoKind(dir, { hasGh: () => gh && commandExists('gh') });
  f.git = !!kind;
  if (kind) {
    const [count, subj, todo] = await Promise.all([
      run('git', ['rev-list', '--count', '--since=7.days', 'HEAD'], dir),
      run('git', ['log', '--since=14.days', '--pretty=%s', '-n', '15'], dir),
      run('git', ['grep', '-I', '-c', '-E', 'TODO|FIXME', '--', '.'], dir),
    ]);
    const n = Number(count);
    if (Number.isFinite(n)) f.commits_week = n;
    if (subj) f.subjects = redact(subj).split('\n').filter(Boolean).map((s) => s.slice(0, 120));
    if (todo !== null) f.todos = todo.split('\n').reduce((a, l) => a + (Number(l.split(':').pop()) || 0), 0);
  }
  if (kind === 'github') {
    const out = await run('gh', ['pr', 'list', '--state', 'open', '--json', 'number', '--limit', '100'], dir, 4000);
    try {
      const l = JSON.parse(out);
      if (Array.isArray(l)) f.open_prs = l.length;
    } catch {}
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    f.scripts = Object.keys(pkg.scripts || {}).slice(0, 20);
    if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) f.test_script = true;
  } catch {}
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    const n = Object.keys(lock.packages || lock.dependencies || {}).filter(Boolean).length;
    if (n) f.packages = n;
  } catch {}
  f.readme = readHead(dir, ['README.md', 'readme.md', 'README.txt', 'README'], 1500);
  f.plan = readHead(dir, ['ROADMAP.md', 'TODO.md', 'topics/TABLICA.md', 'TODO.txt', 'TODO', 'CHANGELOG.md'], 1200);
  try {
    let docs = 0;
    let files = 0;
    for (const d of ['.', 'docs', 'notes']) {
      for (const n of fs.readdirSync(path.join(dir, d))) {
        if (n.startsWith('.')) continue;
        files++;
        if (/\.(md|txt|docx?|odt)$/i.test(n)) docs++;
      }
    }
    f.docs = docs;
    f.files = files;
  } catch {}
  return f;
}

/** The "why" line under an idea – from the facts only; null when the fact is not there. */
export function whyOf(key, f) {
  if (!f) return null;
  if (key === 'commits_week' && Number.isFinite(f.commits_week)) return `${plural(f.commits_week, 'commit')} last week${Number.isFinite(f.open_prs) ? `, ${plural(f.open_prs, 'open PR')}` : ''}`;
  if (key === 'open_prs' && Number.isFinite(f.open_prs)) return plural(f.open_prs, 'open pull request');
  if (key === 'todos' && f.todos) return `${plural(f.todos, 'TODO / FIXME comment')} in the code`;
  if (key === 'test_script' && f.test_script) return 'package.json has a test script';
  if (key === 'packages' && f.packages) return `package-lock.json, ${plural(f.packages, 'package')}`;
  if (key === 'readme' && f.readme) return `from ${f.readme.file}`;
  if (key === 'plan' && f.plan) return `from ${f.plan.file}`;
  if (key === 'docs' && f.docs) return `${plural(f.docs, 'document')} in the folder`;
  if (key === 'files' && f.files) return `${plural(f.files, 'file')} in the folder`;
  return null;
}

function factsText(f, existing) {
  const lines = [`Project folder name: ${f.name}`];
  if (f.git) lines.push(`Git repository. Commits in the last 7 days: ${f.commits_week ?? '?'}.${Number.isFinite(f.open_prs) ? ` Open pull requests: ${f.open_prs}.` : ''}`);
  else lines.push('Not a git repository (a plain folder).');
  if (f.subjects?.length) lines.push(`Recent commit subjects:\n- ${f.subjects.join('\n- ')}`);
  if (f.todos) lines.push(`TODO/FIXME comments in tracked files: ${f.todos}`);
  if (f.scripts?.length) lines.push(`package.json scripts: ${f.scripts.join(', ')}`);
  if (f.packages) lines.push(`Packages in package-lock.json: ${f.packages}`);
  if (f.docs) lines.push(`Documents (.md/.txt) at the top, in docs/ and notes/: ${f.docs}`);
  if (f.readme) lines.push(`${f.readme.file} (start):\n${f.readme.text}`);
  if (f.plan) lines.push(`${f.plan.file} (start):\n${f.plan.text}`);
  lines.push(existing.length ? `Existing automations (do not repeat):\n${existing.map((s) => `- ${s.name} · ${s.schedule} · ${clip(s.prompt, 160)}`).join('\n')}` : 'No automations yet.');
  return lines.join('\n\n');
}

// ---------- the module (a factory: tests inject the model, the clock and the folder) ----------

/**
 * createNewAutomation({ model, now, dir, dailyMax, gh }) → { ideas, ideasWait, save, describe, undo, runNow, call }
 *   model(input, { system, model, budgetUsd, cwd }) → JSON (default: claude -p through cheapModelJson; null: never)
 */
export function createNewAutomation({ model = cheapModelJson, now = () => Date.now(), dir: storeDir = null, dailyMax = DAILY_MAX, gh = true } = {}) {
  const where = () => privateDir(storeDir || path.join(homeDir(), 'new-automation'));
  const lists = new Map(); // token → { dir, ideas } (what 1–4 / a click saves)
  const cards = new Map(); // card id → { dir, values, editId, alternatives, what }
  const undos = new Map(); // undo id → what Undo restores
  const jobs = new Map(); // dir → the running ideas call
  const failed = new Map(); // dir → time of the last failed ideas call

  // ----- the daily limit (on disk: every host and restart counts) -----
  const budgetFile = () => path.join(where(), 'budget.json');
  function takeBudget() {
    let b = {};
    try {
      b = JSON.parse(fs.readFileSync(budgetFile(), 'utf8')) || {};
    } catch {}
    const day = dayOf(now());
    const count = b.day === day ? Number(b.count) || 0 : 0;
    if (count >= dailyMax) return false;
    fs.writeFileSync(budgetFile(), JSON.stringify({ day, count: count + 1 }), { mode: 0o600 });
    return true;
  }

  // ----- the cache of a project's ideas -----
  const cacheFile = (dir) => path.join(where(), `ideas-${sha(dir)}.json`);
  function readCache(dir) {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile(dir), 'utf8'));
      return c && c.dir === dir && Array.isArray(c.ideas) ? c : null;
    } catch {
      return null;
    }
  }
  const writeCache = (dir, c) => fs.writeFileSync(cacheFile(dir), JSON.stringify({ dir, ...c }, null, 2), { mode: 0o600 });

  /** An idea from the model or a template → the full idea (values to save) or null when it is not usable. */
  function ideaOf(x, facts, by) {
    const name = clip(x.name, 40);
    const schedule = clip(x.schedule, 60);
    const p = tryParse(schedule);
    const prompt = typeof x.prompt === 'string' ? x.prompt.trim().slice(0, 3000) : '';
    if (!name || !p.parsed || !prompt) return null;
    const access = ACCESS.includes(x.access) ? x.access : 'commands'; // unknown = not reading only
    const read = access === 'read';
    const values = { name, schedule, prompt: read && !prompt.includes(READ_ONLY_TAIL) ? `${prompt} ${READ_ONLY_TAIL}` : prompt, ...(x.outputs ? { outputs: x.outputs } : read ? { outputs: SUMMARY_OUT } : {}), ...(x.check ? { check: x.check } : {}), readOnly: read };
    return { key: x.key || `${by}-${slugify(name)}`, name, schedule, when: humanWhen(p.parsed), what: clip(x.what, 200) || name, why: whyOf(x.fact, facts), risky: !read, access, values };
  }

  function templateIdeas(dir, home, facts) {
    return exampleList(dir, { home, repo: facts.git ? repoKind(dir, { hasGh: () => false }) || 'git' : null })
      .map((x) => {
        const v = exampleValues(x.id, { home });
        if (!v) return null;
        const access = home ? 'read' : TEMPLATE_ACCESS[x.id] || 'read';
        // a template's prompt already says "do not edit"; the read-only ones get the tail only when it is missing
        return ideaOf({ key: `t-${x.id}`, name: v.name, schedule: v.schedule, prompt: v.prompt, outputs: v.outputs, check: v.check, what: TEMPLATE_WHAT[x.id] || x.label, fact: TEMPLATE_FACT[x.id], access }, facts, 't');
      })
      .filter(Boolean);
  }

  /** Existing automations of the project (names, ids) – ideas that repeat one are left out at read time. */
  function existingOf(hub, dir) {
    const list = engineOf(hub, dir).schedules || [];
    const taken = new Set(list.flatMap((s) => [s.id, slugify(s.name)]));
    return { list, has: (idea) => taken.has(slugify(idea.name)) };
  }

  function startModel(hub, dir, { more = false, exclude = [] } = {}) {
    if (!model || jobs.has(dir) || isAssistantDir(dir)) return false;
    if (!more && now() - (failed.get(dir) || 0) < RETRY_MS) return false;
    if (!takeBudget()) return false;
    const { list } = existingOf(hub, dir);
    const job = (async () => {
      try {
        const facts = await projectFacts(dir, { gh });
        const input = `${factsText(facts, list)}${exclude.length ? `\n\nAlready suggested (suggest different ones): ${exclude.join(', ')}` : ''}`;
        const out = await model(input, { system: IDEAS_SYSTEM, model: MODEL, budgetUsd: IDEAS_BUDGET_USD, cwd: dir });
        const ideas = (Array.isArray(out?.ideas) ? out.ideas : [])
          .slice(0, 8)
          .map((x) => ideaOf(x || {}, facts, 'm'))
          .filter(Boolean);
        if (!ideas.length) throw new Error('the model gave no usable ideas');
        writeCache(dir, { at: now(), by: 'model', ideas });
        failed.delete(dir);
      } catch {
        failed.set(dir, now());
      } finally {
        jobs.delete(dir);
      }
    })();
    jobs.set(dir, job);
    return true;
  }

  const publicIdea = ({ key, name, when, what, why, risky }) => ({ key, name, when, what, why, risky });

  /** The ideas now – the cache or the templates at once; a model call goes on in the background (pending). */
  async function ideas(hub, dir, { more = false } = {}) {
    const home = isAssistantDir(dir);
    const ex = existingOf(hub, dir);
    const cache = readCache(dir);
    const fresh = cache && now() - cache.at < IDEAS_TTL_MS;
    let pending = jobs.has(dir);
    if (!home && (more || !fresh)) pending = startModel(hub, dir, { more, exclude: (cache?.ideas || []).map((i) => i.name) }) || pending;
    const facts = cache && fresh ? null : await projectFacts(dir, { gh: false });
    let list = (fresh ? cache.ideas : templateIdeas(dir, home, facts)).filter((i) => !ex.has(i));
    let by = fresh ? cache.by : 'templates';
    if (!list.length && fresh) {
      list = templateIdeas(dir, home, await projectFacts(dir)).filter((i) => !ex.has(i)); // every idea is added already
      by = 'templates';
    }
    list = list.slice(0, MAX_IDEAS);
    const token = rid();
    lists.set(token, { dir, ideas: list });
    if (lists.size > 50) lists.delete(lists.keys().next().value);
    return { ok: true, token, by, pending, project: home ? 'Inbox' : path.basename(dir), ideas: list.map(publicIdea) };
  }

  /** Waits for the background call (if any) and returns the ideas then. */
  async function ideasWait(hub, dir) {
    await jobs.get(dir);
    return ideas(hub, dir);
  }

  // ----- the card: an entry that is not saved by itself -----
  function cardOf(dir, values, { editId = null, what = '', problem = null, alternatives = [], canSave = true, why = null, agent = 'claude', model: entryModel = null } = {}) {
    const id = rid();
    cards.set(id, { dir, values, editId, what, why, alternatives: alternatives.map((a) => a.schedule) });
    if (cards.size > 50) cards.delete(cards.keys().next().value);
    const p = tryParse(values.schedule);
    return {
      ok: true,
      kind: 'card',
      card: {
        id,
        name: values.name,
        when: p.parsed ? humanWhen(p.parsed) : values.schedule,
        what,
        problem,
        alternatives,
        canSave: canSave && !!p.parsed,
        details: { can: canWords(values.readOnly === true, values.permissionMode || 'auto'), runsOn: `${agentLabel(agent)} · ${values.model || entryModel || 'your default model'}`, checks: values.verify !== false, prompt: values.prompt },
      },
    };
  }

  // ----- save, the sentence, undo -----
  const rawEntry = (config, id) => (config?.schedules || []).find((s) => s && s.id === id) || null;
  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));

  function doSave(hub, dir, values, { editId = null, what = '' } = {}) {
    const e = engineOf(hub, dir);
    const projectDir = e.projectDir;
    const before = loadConfig(projectDir);
    if (before.error) return { ok: false, error: before.error };
    const t = now();
    const p = tryParse(values.schedule);
    if (!p.parsed) return { ok: false, error: `schedule: ${p.error}` };
    // the undo window: a run due before it ends is held (the engine skips it, nothing is "missed")
    const first = nextRun(p.parsed, new Date(t));
    const notBefore = first && first.getTime() - t < UNDO_MS + TICK_SLACK_MS ? new Date(t + UNDO_MS).toISOString() : null;
    let v;
    if (editId) {
      const f = taskForm(hub, dir, editId);
      if (!f) return { ok: false, error: 'the automation is gone' };
      v = { name: values.name || f.name, schedule: values.schedule, prompt: values.prompt || f.prompt, agent: f.agent, permissionMode: f.permissionMode, model: f.model, effort: f.effort, check: f.check, verify: f.verify, catchUp: f.catchUp, notBefore };
      if (values.readOnly !== undefined) v.readOnly = values.readOnly;
      if (values.timeoutMin !== undefined) v.timeoutMin = values.timeoutMin;
    } else {
      const ro = values.readOnly === true;
      v = { name: values.name, schedule: values.schedule, prompt: values.prompt, permissionMode: ro ? '' : 'auto', verify: true, enabled: true, readOnly: ro, ...(notBefore ? { notBefore } : {}) };
      if (ro && !isAssistantDir(dir) && (e.lastGood?.config?.defaults?.agent || 'claude') !== 'claude') v.agent = 'claude'; // readOnly is Claude Code's
      if (values.outputs) v.outputs = values.outputs;
      if (values.check) v.check = values.check;
    }
    // this module never turns on "no permission checks" – not even when a caller asks for it (243: an entry that already
    // has it keeps it when its time or prompt changes – the chat is the only editor in the app now)
    if (v.permissionMode === 'bypassPermissions' && !editId) return { ok: false, error: 'this chat does not save automations without permission checks – write that in domek.json by hand' };
    const r = saveTask(hub, dir, editId, v);
    if (!r.ok) return r;
    const after = engineOf(hub, dir);
    const entry = after.schedules.find((s) => s.id === r.id);
    if (!entry) return { ok: false, error: 'saved, but the entry was not found again' };
    const undo = rid();
    undos.set(undo, { dir, projectDir, id: r.id, existed: before.exists, before: clone(before.config), beforeEntry: editId ? clone(rawEntry(before.config, editId)) : null });
    if (undos.size > 100) undos.delete(undos.keys().next().value);
    const prev = editId ? before.schedules.find((s) => s.id === editId) : null;
    return { ok: true, kind: editId ? 'changed' : 'saved', saved: sentenceOf(entry, { undo, what, prev, asked: values.asked || null }) };
  }

  /** The reply after a save – from the saved, normalized entry (and the one it replaced). */
  function sentenceOf(entry, { undo, what, prev, asked }) {
    const t = new Date(now());
    const hold = entry.notBefore ? new Date(Date.parse(entry.notBefore) - 1000) : t;
    const next = entry.enabled && entry.parsed ? nextRun(entry.parsed, hold > t ? hold : t) : null;
    const when = whenOf(entry);
    // "what" is the saved prompt's first sentence (the model's one-liner only when the prompt has none)
    const out = { undo, id: entry.id, name: entry.name, when, what: promptGist(entry.prompt) || what, readOnly: entry.readOnly, can: canWords(entry.readOnly, entry.permissionMode), enabled: entry.enabled, next: next ? next.toISOString() : null, nextLabel: nextLabel(next, t) };
    if (prev) {
      const changes = [];
      const pw = whenOf(prev);
      if (prev.timeoutMin !== entry.timeoutMin) changes.push({ field: 'limit', from: limitWords(prev.timeoutMin), to: limitWords(entry.timeoutMin) });
      if (pw !== when) changes.push({ field: 'when', from: pw, to: when });
      if (prev.name !== entry.name) changes.push({ field: 'name', from: prev.name, to: entry.name });
      if (prev.prompt !== entry.prompt) changes.push({ field: 'prompt', to: promptGist(entry.prompt) });
      if (prev.readOnly !== entry.readOnly) changes.push({ field: 'access', from: canWords(prev.readOnly, prev.permissionMode), to: out.can });
      out.changes = changes;
    }
    // "saved, but changed": what was asked for and what the saved entry says differ
    if (asked && asked.schedule && humanWhen(tryParse(asked.schedule).parsed) !== when) out.adjusted = { from: asked.schedule, to: when, why: asked.why || null };
    return out;
  }

  /**
   * 243: an existing automation opened in the chat (✎, Edit, Fix) – the same sentence as after a save, without Undo,
   * and what the sentence leaves out (agent, model, permissions, the time limit, the prompt) for "Details".
   */
  function open(hub, dir, { id } = {}) {
    const e = engineOf(hub, dir);
    const entry = e.schedules.find((s) => s.id === id);
    if (!entry) return { ok: false, error: 'the automation is gone' };
    const saved = sentenceOf(entry, { undo: null, what: '', prev: null, asked: null });
    saved.details = {
      can: saved.can,
      runsOn: `${agentLabel(entry.agent || 'claude')} · ${entry.model || 'your default model'}${entry.effort ? ` · effort ${entry.effort}` : ''}`,
      checks: entry.verify !== false,
      limit: limitWords(entry.timeoutMin),
      prompt: String(entry.prompt || '').replace(` ${READ_ONLY_TAIL}`, ''),
      error: entry.error || null,
      file: configLocation(e.projectDir).path, // where to change the rest by hand
    };
    return { ok: true, kind: 'current', saved };
  }

  function undo(hub, dir, { undo: id } = {}) {
    const rec = undos.get(id);
    if (!rec || rec.dir !== dir) return { ok: false, error: 'nothing to undo' };
    const e = engineOf(hub, dir);
    const cur = loadConfig(rec.projectDir);
    if (cur.error) return { ok: false, error: cur.error };
    // the rest of the file as it was? → the whole config goes back exactly; else only this entry
    const others = (c) => JSON.stringify({ ...(c || {}), schedules: (c?.schedules || []).filter((s) => s?.id !== rec.id) });
    if (others(cur.config) === others(rec.before)) {
      if (!rec.existed) {
        const loc = configLocation(rec.projectDir);
        if (loc.where === 'home') fs.rmSync(loc.path, { force: true });
        else saveConfig(rec.projectDir, rec.before);
      } else saveConfig(rec.projectDir, rec.before);
    } else {
      updateConfig(rec.projectDir, (c) => {
        const i = c.schedules.findIndex((s) => s?.id === rec.id);
        if (i < 0) return;
        if (rec.beforeEntry) c.schedules[i] = rec.beforeEntry;
        else c.schedules.splice(i, 1);
      });
    }
    undos.delete(id);
    try {
      e.reload();
    } catch {}
    return { ok: true, kind: 'undone', name: rec.beforeEntry?.name || null, removed: !rec.beforeEntry };
  }

  /** 1–4 / a click on an idea, Save on a card, an alternative schedule on a card. */
  function save(hub, dir, o = {}) {
    if (o.card) {
      const c = cards.get(o.card);
      if (!c || c.dir !== dir) return { ok: false, error: 'this suggestion is gone – describe it again' };
      const values = { ...c.values };
      if (o.schedule) {
        if (!c.alternatives.includes(o.schedule)) return { ok: false, error: 'unknown choice' };
        values.asked = { schedule: c.values.schedule, why: c.why || null };
        values.schedule = o.schedule;
        if (!values.readOnly && !o.confirm) return cardOf(dir, values, { editId: c.editId, what: c.what });
      }
      cards.delete(o.card);
      return doSave(hub, dir, values, { editId: c.editId, what: c.what });
    }
    const l = lists.get(o.token);
    if (!l || l.dir !== dir) return { ok: false, error: 'the ideas changed – pick again' };
    const idea = l.ideas.find((i) => i.key === o.key);
    if (!idea) return { ok: false, error: 'unknown idea' };
    if (existingOf(hub, dir).has(idea)) return { ok: false, error: `“${idea.name}” is already one of your automations` };
    // more than reading → the card first (its Save is the confirmation)
    if (idea.risky) return cardOf(dir, { ...idea.values, readOnly: false, permissionMode: 'auto' }, { what: idea.what });
    return doSave(hub, dir, idea.values, { what: idea.what });
  }

  /** A sentence of the user: a new automation, or a change of the one just saved (editId). */
  async function describe(hub, dir, { text, editId = null, forceChange = false } = {}) {
    const said = clip(text, 1000);
    if (!said) return { ok: false, error: 'write what should happen and when' };
    const e = engineOf(hub, dir);
    const cur = editId ? e.schedules.find((s) => s.id === editId) : null;
    if (editId && !cur) editId = null;
    if (!model || !takeBudget()) return { ok: false, offline: true, error: 'I can’t ask Claude right now (no Claude Code or the daily limit) – pick an idea, try again later, or edit domek.json by hand.' };
    const input = [
      `Now: ${new Date(now()).toString()}`,
      `Project folder name: ${path.basename(e.projectDir)}`,
      cur ? `current: ${JSON.stringify({ name: cur.name, schedule: String(cur.schedule ?? ''), prompt: String(cur.prompt || '').replace(` ${READ_ONLY_TAIL}`, ''), timeoutMin: cur.timeoutMin })}` : null,
      `Existing automations: ${e.schedules.map((s) => s.name).join(', ') || 'none'}`,
      `The user's sentence: ${said}`,
    ]
      .filter(Boolean)
      .join('\n');
    let out;
    try {
      out = await model(input, { system: DESCRIBE_SYSTEM, model: MODEL, budgetUsd: DESCRIBE_BUDGET_USD, cwd: e.projectDir });
    } catch {
      return { ok: false, offline: true, error: 'Claude did not answer – try again, or edit domek.json by hand.' };
    }
    // 243: opened on an entry (Edit) every sentence is a change of it, whatever the model calls it
    const change = !!cur && (out?.intent === 'change' || forceChange);
    let name = clip(out?.name, 40) || (change ? cur.name : '');
    if (change && name === clip(cur.name, 40)) name = cur.name; // a long name is not cut by a change of the time
    const schedule = clip(out?.schedule, 60) || (change ? String(cur.schedule ?? '') : '');
    let prompt = typeof out?.prompt === 'string' && out.prompt.trim() ? out.prompt.trim().slice(0, change ? 20000 : 3000) : change ? cur.prompt : '';
    // 243: a change of the time only – the model's copy of the prompt (spaces, line breaks) does not count as a new
    // prompt; the saved one stays byte for byte
    const bare = (s) => String(s || '').replace(` ${READ_ONLY_TAIL}`, '').replace(/\s+/g, ' ').trim();
    if (change && bare(prompt) === bare(cur.prompt)) prompt = cur.prompt;
    const limit = change && out?.timeoutMin != null && out.timeoutMin !== '' && Number.isFinite(Number(out.timeoutMin)) && Number(out.timeoutMin) >= 0 ? Math.round(Number(out.timeoutMin)) : undefined;
    const what = clip(out?.what, 200);
    const question = clip(out?.question, 200) || null;
    if (!name || !prompt) return { ok: true, kind: 'ask', text: question || 'What should happen, and when? For example “every weekday at 9 summarize yesterday’s commits”.' };
    // more than reading: by the model, or by the user's own words – never saved without the card
    const access = ACCESS.includes(out?.access) ? out.access : 'commands';
    const risky = access !== 'read' || soundsRisky(said);
    const editIdOrNull = change ? cur.id : null;
    const ent = change ? { agent: cur.agent, model: cur.model } : {};
    let values;
    if (change) {
      // the model gets the prompt without our closing line – it comes back on a read-only entry (no false "prompt changed")
      values = { name, schedule, prompt: cur.readOnly && !risky && !prompt.includes(READ_ONLY_TAIL) ? `${prompt} ${READ_ONLY_TAIL}` : prompt };
      if (cur.readOnly && risky) values.readOnly = false; // more than reading now → the card
      if (limit !== undefined && limit !== cur.timeoutMin) values.timeoutMin = limit;
      // the card shows the entry's own permissions (doSave keeps them – it never takes them from here)
      if (values.readOnly === undefined && !cur.readOnly) values.permissionMode = cur.permissionMode;
    } else values = { name, schedule, prompt: risky || prompt.includes(READ_ONLY_TAIL) ? prompt : `${prompt} ${READ_ONLY_TAIL}`, readOnly: !risky, ...(risky ? {} : { outputs: SUMMARY_OUT }) };
    const p = tryParse(schedule);
    if (!p.parsed) {
      const fix = intervalFix(schedule);
      const alternatives = fix ? [fix.suggest, fix.also].filter(Boolean).map((s) => ({ schedule: s, label: humanWhen(tryParse(s).parsed) })) : [];
      return cardOf(dir, { ...values, ...(risky && !change ? { permissionMode: 'auto' } : {}) }, { ...ent, editId: editIdOrNull, what, problem: fix ? `“${schedule}” can’t be saved: ${fix.why}.` : `“${schedule}” can’t be saved: ${p.error}`, alternatives, canSave: false, why: fix?.why || null });
    }
    // a change of an entry with more than reading: a new prompt runs with those permissions → the card first
    const elevates = change ? values.readOnly === false || (!cur.readOnly && values.prompt !== cur.prompt) : risky;
    if (question || elevates) return cardOf(dir, { ...values, ...(elevates && !change ? { permissionMode: 'auto' } : {}) }, { ...ent, editId: editIdOrNull, what, problem: question });
    return doSave(hub, dir, values, { editId: editIdOrNull, what });
  }

  /** 243: an example of the empty Automations card → its card (nothing is saved until its Save). */
  async function example(hub, dir, { id } = {}) {
    const idea = templateIdeas(dir, isAssistantDir(dir), await projectFacts(dir, { gh: false })).find((i) => i.key === `t-${id}`);
    if (!idea) return { ok: false, error: 'this example is not offered here' };
    return cardOf(dir, idea.risky ? { ...idea.values, readOnly: false, permissionMode: 'auto' } : idea.values, { what: idea.what });
  }

  function runNowOp(hub, dir, { id } = {}) {
    return runNow(hub, dir, id);
  }

  /** The one API of the panel: op = ideas | ideasWait | save | describe | undo | runNow. */
  async function call(hub, dir, op, arg = {}) {
    try {
      const a = arg && typeof arg === 'object' ? arg : {};
      if (op === 'ideas') return await ideas(hub, dir, { more: a.more === true });
      if (op === 'ideasWait') return await ideasWait(hub, dir);
      if (op === 'save') return save(hub, dir, a);
      if (op === 'describe') return await describe(hub, dir, { text: a.text, editId: typeof a.editId === 'string' ? a.editId : null, forceChange: a.edit === true });
      if (op === 'example') return await example(hub, dir, { id: typeof a.id === 'string' ? a.id : '' });
      if (op === 'undo') return undo(hub, dir, a);
      if (op === 'runNow') return runNowOp(hub, dir, a);
      if (op === 'open') return open(hub, dir, { id: typeof a.id === 'string' ? a.id : null });
      return { ok: false, error: `unknown operation ${op}` };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  return { ideas, ideasWait, save, describe, undo, open, runNow: runNowOp, call };
}

let shared = null;
/** The app's / domek serve's instance (one per process). */
export function automationChat(hub, dir, op, arg) {
  shared ||= createNewAutomation();
  return shared.call(hub, dir, op, arg);
}
