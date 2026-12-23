// "Learn" – short lessons about the app with the user's progress. The progress is one file in the per-user folder
// (<domek data folder>/learn.json, 0600, written atomically) – shared by the desktop app and a paired phone (serve).
// A lesson is done when the user marks it, or by itself when the data shows they really did it (autoDone below);
// a few signals only the page sees (an Inbox answer, dictation, a session started) come as learnMark(id, 'auto').
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './registry.js';

export const GROUPS = [
  { id: 'basics', title: 'Basics' },
  { id: 'automations', title: 'Automations' },
  { id: 'phone', title: 'Phone' },
  { id: 'advanced', title: 'Advanced' },
];

/**
 * The lessons, in order. show: where "Show me" goes – view ('all' | 'overview' | 'inbox' | 'settings:<tab>' | 'panel'),
 * targets (CSS selectors, the first visible one is highlighted), expand (a folded <details> opened first when it holds
 * the first target), else (the same again when none is drawn), tip (shown when nothing could be pointed at).
 * auto: the fact (see collectFacts) that completes the lesson by itself; 'page' = reported by the page; null = manual.
 */
export const LESSONS = [
  {
    id: 'welcome',
    group: 'basics',
    title: 'Meet domek.sh',
    text: 'domek.sh is a home for your coding agents – Claude Code, Hermes Agent and Google Antigravity. They work in your project folders; domek.sh keeps their sessions, automations and questions in one place, on this computer and on your phone.',
    show: { view: 'all', targets: ['#tabbar .tab.pin', '.all-head'], tip: 'All projects is the start screen: what runs next, every project and the recent activity.' },
    auto: 'page',
  },
  {
    id: 'add-project',
    group: 'basics',
    title: 'Add a project folder',
    text: 'A project is any folder you work in – a repo, a notes folder, a website. Folders where agents already worked show up by themselves; add others with Add folder. Nothing is written into the folder unless you ask for it.',
    show: { view: 'drawer', targets: ['#addFolder'], tip: 'Add folder is at the top of the Projects list in the left column.' },
    auto: 'project',
  },
  {
    id: 'session',
    group: 'basics',
    title: 'Start a live session',
    text: 'A session is Claude Code, Hermes or a shell running in your project. Switch between the real terminal and the clean Messages view. The same session is open on every screen – close the window and it keeps going.',
    show: { view: 'overview', targets: ['#tabNew', '.side-none .linkish'], tip: 'Pick a project first, then press t (or + in the tab bar) for a new session.' },
    auto: 'page',
  },
  {
    id: 'inbox',
    group: 'basics',
    title: 'Answer in the Inbox',
    text: 'When an agent needs you – a permission to approve, a question, a file – it waits in one Inbox for all projects. Approve, deny or answer there; the agent goes on right away. Plain "done" reports do not land there.',
    show: { view: 'drawer', targets: ['#inboxRow .side-row', '#inboxRow'], tip: 'The Inbox is at the top of the left column.' },
    auto: 'page',
  },
  {
    id: 'automation',
    group: 'automations',
    title: 'Create an automation',
    text: 'An automation is a prompt an agent runs on its own at set times: "weekdays 9:00", "every 30m", "daily 7:00" or cron. Write it yourself or describe it to Claude. It runs in the background, also with the window closed.',
    show: { view: 'overview', targets: ['#newTask'], tip: 'Open a project – New automation is on its Overview (or press n).' },
    auto: 'automation',
  },
  {
    id: 'run-result',
    group: 'automations',
    title: 'Run it and read the result',
    text: 'Run now starts an automation without waiting for its time. Each run lands in the history with the answer, the files it changed and a verdict. Open a run to read it or continue the conversation with the agent.',
    show: { view: 'overview', targets: ['.sessions .actrow.run', '.automations .task', '#newTask'], tip: 'Open a project with an automation – Run now is on its row.' },
    auto: 'run',
  },
  {
    id: 'verifier',
    group: 'automations',
    title: 'Let the verifier check the work',
    text: 'After a run a small read-only agent checks the files and git changes instead of trusting the main agent. Its verdict – done, warning or error – and suggested fixes appear on the run. You can turn it off per automation.',
    show: { view: 'overview', targets: ['.sessions .actrow.run', '.automations .task', '#newTask'], tip: 'The verdict is on every run of an automation; the switch is in the automation editor.' },
    auto: null,
  },
  {
    id: 'webhook',
    group: 'automations',
    title: 'Start it from outside (webhooks)',
    text: 'An automation can also start on an HTTP request – from CI, a form or another service. Requests get a token, a queue and protection: their body is passed to the agent as untrusted data, not as instructions.',
    show: { view: 'overview', targets: ['#newTask'], tip: 'Turn on "Webhook" in an automation’s editor to get its address and token.' },
    auto: 'webhook',
  },
  {
    id: 'phone',
    group: 'phone',
    title: 'Connect your phone',
    text: 'Scan a QR code and domek.sh opens on your phone, signed in – add it to the Home Screen as an app. Follow sessions, answer the Inbox and start automations from anywhere. A paired phone has full access, like SSH.',
    show: { view: 'drawer', targets: ['#phoneBtn'], tip: 'Settings → Phone & Remote on the computer that runs domek.sh.', else: { view: 'settings:phone', targets: ['.set-nav-btn[data-stab="phone"]'] } },
    auto: 'paired',
  },
  {
    id: 'notify',
    group: 'phone',
    title: 'Get notified',
    text: 'Choose how a waiting question reaches you: Web Push to the Home Screen app and notifications on the computer work out of the box; ntfy or Telegram are there if you prefer them. Notifications carry Approve / Deny buttons where possible, so short answers do not even need the app.',
    show: { view: 'settings:notifications', targets: ['.set-nav-btn[data-stab="notifications"]'], tip: 'Settings → Notifications.' },
    auto: 'notify',
  },
  {
    id: 'dictation',
    group: 'phone',
    title: 'Talk instead of typing',
    text: 'Dictate prompts and answers with the microphone button. Speech is turned into text on this computer (Whisper, offline) – in chat, Messages and the terminal, also from the phone.',
    show: { view: 'settings:voice', targets: ['.set-nav-btn[data-stab="voice"]'], tip: 'The microphone button is next to the message field; Settings → Voice downloads the speech model once.' },
    auto: 'page',
  },
  {
    id: 'review',
    group: 'advanced',
    title: 'Improve your agents with check domek',
    text: 'Check domek looks at what went wrong in a project since the last time and proposes concrete fixes – CLAUDE.md, prompts, permissions, skills. Each proposal has Apply, Discuss and Dismiss; nothing changes without you.',
    show: { view: 'overview', targets: ['.rv-start'], tip: 'Open a project – Check domek is on its Overview, under Recently.' },
    auto: 'page', // the first Apply / Dismiss of a proposal
  },
  {
    id: 'agents-mcp',
    group: 'advanced',
    title: 'Let agents drive agents',
    text: 'With `domek mcp` an agent can list projects, start automations, open sessions for other agents, write to them and wait for the result. Limits keep it safe: depth, starts per hour, no approvals by default.',
    show: { view: null, targets: [], tip: 'Run `domek mcp --help` in a terminal to add it to Claude Code.' },
    auto: null,
  },
  {
    id: 'palette',
    group: 'advanced',
    title: 'Find anything with ⌘K',
    text: 'The command palette jumps to any project, session or run and runs actions by name. Most actions also have a one-key shortcut – n new automation, t new session, a add folder.',
    show: { view: 'drawer', targets: ['#cmdKBtn'], tip: 'Press ⌘K (Ctrl+K) anywhere.' },
    auto: 'page', // the palette opened
  },
];

const IDS = new Set(LESSONS.map((l) => l.id));
export const ACTIONS = new Set(['done', 'skip', 'undo', 'auto', 'dismissHint', 'showHint']);

export const learnFile = () => path.join(homeDir(), 'learn.json');

/** The stored progress: { lessons: { id: { state: 'done'|'skipped'|'open', at, auto? } }, hintDismissedAt }. */
export function readProgress(file = learnFile()) {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  const out = { lessons: {}, hintDismissedAt: null };
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, v] of Object.entries(raw.lessons || {})) {
    if (!IDS.has(id) || !v || typeof v !== 'object' || !['done', 'skipped', 'open'].includes(v.state)) continue;
    out.lessons[id] = { state: v.state, at: typeof v.at === 'string' ? v.at : null, ...(v.auto === true ? { auto: true } : {}) };
  }
  if (typeof raw.hintDismissedAt === 'string') out.hintDismissedAt = raw.hintDismissedAt;
  return out;
}

function writeProgress(p, file = learnFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, ...p }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};

/**
 * What the data on this machine says about the user (all cheap reads): projects, automations, finished runs,
 * webhook automations, a paired phone, notifications. hub: the running Hub (its engines hold the loaded configs).
 */
export async function collectFacts(hub) {
  const f = { projects: 0, automations: 0, runs: 0, webhooks: 0, paired: 0, notify: false };
  try {
    const data = await import('../appdata.js');
    const snap = data.snapshot(hub);
    for (const p of snap.projects || []) {
      if (p.pending) continue;
      f.projects++;
      f.automations += p.schedules || 0;
      f.runs += (p.done || 0) + (p.warning || 0) + (p.error || 0);
    }
    for (const dir of hub.dirs()) for (const s of hub.engines.get(dir)?.lastGood?.config?.schedules || []) if (s?.webhook === true) f.webhooks++;
  } catch {}
  try {
    const { listSessions } = await import('../server/serve-auth.js');
    f.paired = listSessions().filter((s) => s.remote).length;
  } catch {}
  try {
    const { ntfyConfig } = await import('../notify/ntfy.js');
    const { telegramConfig } = await import('../notify/telegram.js');
    const wp = readJson(path.join(homeDir(), 'webpush.json'));
    f.notify = !!(ntfyConfig().enabled || telegramConfig().paired || (Array.isArray(wp?.subs) && wp.subs.length));
  } catch {}
  return f;
}

/** The lessons the facts complete by themselves (pure – tests feed it fake facts). */
export function autoDone(facts = {}) {
  const done = new Set();
  if (facts.projects > 0) done.add('add-project');
  if (facts.automations > 0) done.add('automation');
  if (facts.runs > 0) done.add('run-result');
  if (facts.webhooks > 0) done.add('webhook');
  if (facts.paired > 0) done.add('phone');
  if (facts.notify) done.add('notify');
  return done;
}

/**
 * The state for the page: every lesson with its state, the counters and the next lesson to suggest. An auto-completed
 * lesson is stored the first time it is seen (with its date) – a lesson the user undid ('open') is not completed again.
 */
export function learnStateFrom(facts, { file = learnFile(), now = new Date() } = {}) {
  const prog = readProgress(file);
  let changed = false;
  for (const id of autoDone(facts)) {
    if (prog.lessons[id]) continue;
    prog.lessons[id] = { state: 'done', at: now.toISOString(), auto: true };
    changed = true;
  }
  if (changed) writeProgress(prog, file);
  const lessons = LESSONS.map((l) => {
    const p = prog.lessons[l.id];
    const state = p?.state === 'done' || p?.state === 'skipped' ? p.state : 'open';
    return { id: l.id, group: l.group, title: l.title, text: l.text, show: l.show, autoable: !!l.auto, state, at: state === 'open' ? null : p?.at || null, auto: state === 'done' && !!p?.auto };
  });
  const done = lessons.filter((l) => l.state === 'done').length;
  const next = lessons.find((l) => l.state === 'open') || null;
  return { ok: true, groups: GROUPS, lessons, done, skipped: lessons.filter((l) => l.state === 'skipped').length, total: lessons.length, next: next ? { id: next.id, title: next.title } : null, hintDismissed: !!prog.hintDismissedAt };
}

export async function learnState(hub, opts = {}) {
  return learnStateFrom(hub ? await collectFacts(hub) : {}, opts);
}

/**
 * done / skip / undo a lesson; 'auto' = done only if the user never touched it (a signal from the page);
 * dismissHint / showHint = the "Next to learn" line in Overview (id ignored).
 */
export async function learnMark(hub, id, action, opts = {}) {
  const { file = learnFile(), now = new Date() } = opts;
  if (!ACTIONS.has(action)) return { ok: false, error: 'action: done, skip, undo, auto, dismissHint or showHint' };
  const prog = readProgress(file);
  if (action === 'dismissHint' || action === 'showHint') {
    prog.hintDismissedAt = action === 'dismissHint' ? now.toISOString() : null;
  } else {
    if (typeof id !== 'string' || !IDS.has(id)) return { ok: false, error: 'unknown lesson' };
    const cur = prog.lessons[id];
    if (action === 'auto') {
      if (!cur) prog.lessons[id] = { state: 'done', at: now.toISOString(), auto: true };
      else return learnState(hub, opts); // already done / skipped / undone by the user – nothing to store
    } else if (action === 'undo') prog.lessons[id] = { state: 'open', at: now.toISOString() };
    else prog.lessons[id] = { state: action === 'done' ? 'done' : 'skipped', at: now.toISOString() };
  }
  writeProgress(prog, file);
  try {
    hub?.onChange?.(); // every open page (the phone too, over the WebSocket) refreshes – its snapshot has a new learnAt
  } catch {}
  return learnState(hub, opts);
}

/** When the progress last changed (learn.json's mtime in ms; 0 = none) – in the snapshot, so a page on another device
 * reloads its Learn state within one refresh instead of waiting for the 30 s cache. */
export function learnStamp(file = learnFile()) {
  try {
    return Math.round(fs.statSync(file).mtimeMs);
  } catch {
    return 0;
  }
}
