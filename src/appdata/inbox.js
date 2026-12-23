// Cross-project Active / Recent / Inbox views, unread marks, Assistant home signature, and tonight's agents check.
import fs from 'node:fs';
import path from 'node:path';
import { listRuns } from '../core/store.js';
import { configPath, loadConfig, AGENT_LABELS, chatActiveMinutes } from '../core/config.js';
import { adapterOf, agentOf } from '../agents/index.js';
import * as registry from '../core/registry.js';
import { deferredCall, deferExpired } from '../sessions/runner.js';
import { sessionTitleOf } from '../sessions/session.js';
import * as chat from '../sessions/chat.js';
import { terminalApprovals, describe as describeCall } from '../guards/approve.js';
import { inboxItems } from '../mcp/io.js';
import { itemTarget } from '../notify/inbox-events.js';
import { agentHealth, checkTonight } from '../guards/preflight.js';
import { billingItems } from '../core/billing.js';
import { unreadMarks, setUnreadMark } from '../core/unread-marks.js';
import { HOME_LABEL, homeEngine, snapshotPending, validRunId, oneLineTitle, liveSessionPrompt, eachProjectRuns, chatBusy, chatApprovals, openChatIds } from './guards.js';
import { assistantChatsView, pendingDrafts } from './assistant.js';
import { listOpenOutside } from '../sessions/external.js';
import { externalNames } from '../core/names.js';
import { undeliveredItems } from './messages.js';

/**
 * The title of a live terminal in the Inbox, like in Active: the user's name, else its first prompt
 * (claude), else its own title – never "Custom session · …" when its history entry knows better. Each project's
 * history is read once per call of the returned function's owner (one Inbox view).
 */
function liveTitles() {
  const runs = new Map();
  return (t) => {
    let r = null;
    if (t.runId && t.dir) {
      if (!runs.has(t.dir)) {
        try {
          runs.set(t.dir, new Map(listRuns(t.dir).map((x) => [x.id, x])));
        } catch {
          runs.set(t.dir, new Map());
        }
      }
      r = runs.get(t.dir).get(t.runId) || null;
    }
    if (r?.nameLocked && r.name) return r.name;
    const agent = t.agent || 'claude';
    const title = String(t.title || '');
    if (r && r.kind === 'session' && agent !== 'shell' && !title.endsWith('(continued)')) {
      const p = liveSessionPrompt(r.sessionId, r.agent);
      if (p) return oneLineTitle(p);
    }
    if (r && (!title || /^Custom session\b/.test(title))) return sessionTitleOf(r);
    return title || 'Terminal';
  };
}

/**
 * What a row of the lists knows of branching – parent: { runId, title } (the left column hangs it under its
 * parent; "from: <title>" when the parent is not open) and canBranch (its agent can fork the conversation and there
 * is one). The page shows Branch only where canBranch is true; the server checks again when it is used.
 */
function branchInfo(r) {
  const out = {};
  if (r.parentRunId && validRunId(r.parentRunId)) out.parent = { runId: r.parentRunId, title: r.parentName || '' };
  if (r.kind === 'session' && r.agent !== 'shell' && adapterOf(r).branch && r.sessionId && (r.mode !== 'chat' || r.chat?.resumable)) out.canBranch = true;
  return out;
}

/**
 * "Active" in the app's left column: every live window of every project – chats that live now (working, waiting
 * for you = an approval of mode ask, or "open": shown in a tab of this client (opts.openChats = chat ids) or active
 * in the last chatActiveMinutes), live terminals of this process (liveTerms from the terminal host: working = output
 * in the last few seconds) and task runs in progress; "Recent" = sessions that ended last plus open chats idle for
 * longer (open: true – a message continues them as usual); inbox = how many items wait in the Inbox (inboxView);
 * unseen = its finished sessions nobody has looked at (248: rows of the page's list – in the same answer as the states).
 * A chat has no process between messages, so it is never "idle" like a terminal. External sessions are not scanned
 * here (that is per shown project only); those open in a terminal right now (219) come in a list of their own –
 * external: the left column shows them, but they are not domek's: no tab by itself, no Inbox, notification or notch.
 */
export function activeView(hub, liveTerms = [], now = new Date(), opts = {}) {
  const t = now.getTime();
  const inTabs = openChatIds(opts);
  const freshMs = chatActiveMinutes() * 60_000;
  const active = [];
  const recent = [];
  // the counter comes from the same list as the Inbox window (approvals + inputs + missing outputs)
  const box = inboxView(hub, liveTerms);
  // the host's Inbox events (src/inbox-events.js) are fed from this list – no second inboxView per poll
  if (typeof opts?.onInbox === 'function') opts.onInbox(box.items);
  const inbox = box.count;
  const asking = new Set(box.items.filter((i) => i.type === 'input').map((i) => `${i.dir}\n${i.runId}`));
  const termAsks = new Map();
  // approvals, session questions (Hermes clarify), or unseen answers – waits for you too
  const termWaits = new Set();
  for (const i of box.items) {
    if (i.source?.kind !== 'terminal' || !i.source.pty) continue;
    if (i.type === 'approval') termAsks.set(i.source.pty, (termAsks.get(i.source.pty) || 0) + 1);
    else if (i.type === 'question' || i.type === 'waiting' || i.type === 'unseen') termWaits.add(i.source.pty); // 248: "waiting" here ⇔ in the Inbox
  }
  const dirs = new Set();
  const termRuns = new Set(liveTerms.filter((x) => x.runId).map((x) => `${x.dir}\n${x.runId}`));
  const named = new Map(); // dir\nrunId → the user's name of a history entry (a live terminal shows it too)
  const sessRuns = new Map(); // dir\nrunId → a session entry (a live terminal is titled by its first prompt)
  const runsOf = new Map(); // dir → its history (projects only)
  eachProjectRuns(
    hub,
    (dir, project, runs, home) => {
      if (!home) dirs.add(dir), runsOf.set(dir, runs); // (live terminals: of projects only)
      for (const r of runs) {
        if (r.nameLocked && r.name) named.set(`${dir}\n${r.id}`, r.name);
        if (r.kind === 'session') sessRuns.set(`${dir}\n${r.id}`, r);
        // a session (or run) an agent started over MCP – the row shows who; home = a run of the Inbox's automations
        const base = { dir, project, runId: r.id, agent: r.agent || 'claude', startedAt: r.startedAt || null, named: !!r.nameLocked, ...(r.origin?.by === 'mcp' ? { origin: r.origin } : {}), ...(home ? { home: true } : {}), ...branchInfo(r) };
        if (r.kind === 'session' && r.mode === 'chat' && r.chat?.open) {
          const asks = chatApprovals(r).length;
          const lastMs = chat.chatLastActivity(dir, r);
          const lastAt = lastMs ? new Date(lastMs).toISOString() : null;
          if (asks || chatBusy(r) || inTabs.has(r.id) || t - lastMs < freshMs) {
            active.push({ ...base, type: 'chat', title: sessionTitleOf(r), state: asks ? 'waiting' : chatBusy(r) ? 'working' : 'open', approvals: asks, lastAt });
          } else recent.push({ ...base, type: 'chat', title: sessionTitleOf(r), open: true, finishedAt: null, lastAt });
        } else if (r.kind === 'session') {
          // running with no terminal anywhere (its host was killed) – a row of its own: Take over from its entry
          if (r.status === 'running' && r.detached && !termRuns.has(`${dir}\n${r.id}`)) {
            active.push({ ...base, type: 'session', title: sessionTitleOf(r), state: 'detached', detached: r.detached });
            continue;
          }
          // running, its terminal held by another domek window or process (the desktop app's own terminal, a
          // second serve) – a row that says where it is
          if (r.status === 'running' && r.mode !== 'chat' && !termRuns.has(`${dir}\n${r.id}`)) {
            active.push({ ...base, type: 'session', title: sessionTitleOf(r), state: 'elsewhere' });
            continue;
          }
          if (termRuns.has(`${dir}\n${r.id}`) || r.status === 'running') continue; // live: from liveTerms below
          recent.push({ ...base, type: r.mode === 'chat' ? 'chat' : 'session', title: sessionTitleOf(r), finishedAt: r.finishedAt || r.startedAt || null });
        } else if (r.status === 'running' || r.status === 'waiting_input' || (r.status === 'waiting_approval' && !deferExpired(r))) {
          // waiting for you: a run held in "waiting_input", or a live one whose request_input is still open;
          // a run stopped at a deferred call ("waiting_approval")
          const waiting = r.status === 'waiting_input' || r.status === 'waiting_approval' || asking.has(`${dir}\n${r.id}`);
          active.push({ ...base, type: 'run', title: r.name || 'Run', scheduleId: r.scheduleId ?? null, state: waiting ? 'waiting' : 'working' });
        }
      }
    },
    { home: true },
  );
  // every live terminal carries lastAt (its last output / input) when known – the left column and the
  // automatic tabs measure idleness from it, not from the session's start
  for (const x of liveTerms) {
    if (!dirs.has(x.dir)) continue;
    // busy (Antigravity) – its transcript says whether a turn runs; otherwise output / input within 5 s
    const working = typeof x.busy === 'boolean' ? x.busy : x.lastAt && t - x.lastAt < 5000;
    const asks = termAsks.get(x.id) || 0; // its claude waits for a permission answer
    const sr = x.runId && x.agent !== 'shell' ? sessRuns.get(`${x.dir}\n${x.runId}`) : null;
    const first = sr && !sr.nameLocked && !String(x.title || '').endsWith('(continued)') ? liveSessionPrompt(sr.sessionId, sr.agent) : '';
    const prompted = first ? oneLineTitle(first) : '';
    const origin = x.runId ? sessRuns.get(`${x.dir}\n${x.runId}`)?.origin : null;
    const own = x.runId ? sessRuns.get(`${x.dir}\n${x.runId}`) : null;
    active.push({ ...(asks ? { approvals: asks } : {}), ...(origin?.by === 'mcp' ? { origin } : {}), ...(own && x.agent !== 'shell' ? branchInfo(own) : {}), type: 'term', pty: x.id, dir: x.dir, project: path.basename(x.dir), runId: x.runId || null, agent: x.agent || 'claude', title: (x.runId && named.get(`${x.dir}\n${x.runId}`)) || prompted || x.title || 'Terminal', named: !!(x.runId && named.has(`${x.dir}\n${x.runId}`)), ...(prompted ? { promptTitle: true } : {}), kind: x.kind || null, startedAt: x.startedAt ? new Date(x.startedAt).toISOString() : null, state: asks || termWaits.has(x.id) ? 'waiting' : x.sleeping ? 'sleeping' : working ? 'working' : 'idle', ...(x.waiting?.since ? { waitSince: x.waiting.since } : {}), ...(x.lastAt || x.sleeping ? { lastAt: x.lastAt ? new Date(x.lastAt).toISOString() : null } : {}) });
  }
  active.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  const when = (a) => String(a.finishedAt || a.lastAt || '');
  recent.sort((a, b) => when(b).localeCompare(when(a)));
  // every open chat stays reachable; the ended ones: the last 8, or ("Show more")
  // as many as the page asks for – recentMore = how many ended ones are left out
  const limit = Number.isInteger(opts?.recentLimit) ? Math.max(8, Math.min(500, opts.recentLimit)) : 8;
  let ended = 0;
  const shown = recent.filter((a) => a.open || ended++ < limit);
  const recentMore = Math.max(0, ended - limit);
  // the projects with something in the Inbox – always in the left column's short list
  const inboxDirs = [...new Set(box.items.map((i) => i.dir).filter(Boolean))];
  // the Assistant's conversations – their own list (under the Inbox), not part of active / recent
  let asst = null;
  try {
    asst = assistantChatsView(now, opts, liveTerms);
  } catch {}
  // the sessions marked unread by hand (shared by the desktop app and the phone – src/unread-marks.js)
  let marks = [];
  try {
    marks = unreadMarks(t);
  } catch {}
  let external = [];
  try {
    external = externalRows(runsOf, t);
  } catch {}
  return { now: now.toISOString(), active, external, recent: shown, recentMore, unreadMarks: marks, inbox, inboxDirs, unseen: box.items.filter((i) => i.type === 'unseen'), undelivered: box.undelivered, newOutputs: box.newOutputs, assistantDrafts: box.assistantDrafts, assistant: asst && asst.dir ? { dir: asst.dir, current: asst.current, chats: asst.chats, more: asst.more } : null };
}

/** The rows of sessions open in a terminal outside domek.sh; idle = open, its turn is over. */
function externalRows(runsOf, t) {
  const rows = listOpenOutside(runsOf, t).map((x) => {
    const runId = `ext-${x.agent}-${x.sessionId}`; // the id of its history row
    const name = externalNames(x.dir)?.[x.sessionId];
    return { type: 'ext', dir: x.dir, project: path.basename(x.dir), runId, sessionId: x.sessionId, agent: x.agent, title: name || x.title || 'Session', named: !!name, state: x.working ? 'working' : 'idle', startedAt: x.openedAt, lastAt: x.lastAt };
  });
  return rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Mark as unread / Mark as read (on = false – also when the session is opened). */
export function setUnreadMarkFor(key, on) {
  try {
    return setUnreadMark(key, !!on);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * The Inbox: everything that waits for the user, one list across projects. Every item has a
 * type (approval · input · missing_output · question – a live session asks with options; waiting – a live
 * session finished its turn and its last message asks the user something; unseen – it asks nothing, but nobody has
 * looked for a while (248: every session "waiting" in the left column is here; no notification, no ping: the type is in
 * neither EVENT_KINDS nor PING_KINDS)) and the
 * · not_delivered – a message to an agent that did not get there (src/appdata/messages.js; undelivered: the ids of all of them)
 * shared row fields (new outputs are left out – only what needs the user):
 * dir · project · source (where it comes from) · what (what is needed) · since.
 * liveTerms: the live terminals of this process (and of the serve, in the app) with their waiting / question (src/terminal.js).
 */
export function inboxView(hub, liveTerms = []) {
  const items = [];
  let homeRuns = null;
  eachProjectRuns(
    hub,
    (dir, project, runs, home) => {
      const hm = home ? { home: true } : {}; // an item of the Inbox's automations (the Assistant's folder)
      if (home) homeRuns = runs;
      for (const r of runs) {
        if (r.kind !== 'session' || r.mode !== 'chat' || !r.chat?.open) continue;
        for (const a of chatApprovals(r)) {
          items.push({ type: 'approval', key: `approval:${r.id}:${a.id}`, dir, project, source: { kind: 'chat', runId: r.id, title: sessionTitleOf(r), agent: r.agent || 'claude' }, what: `${a.title || a.tool}`, since: a.at || null, chatId: r.id, requestId: a.id, approval: a });
        }
      }
      // an automation run of Claude stopped at a deferred call (src/run-settings.js) – Approve / Deny resumes it
      for (const r of runs) {
        const call = r.kind !== 'session' && r.status === 'waiting_approval' && !deferExpired(r) ? deferredCall(r) : null;
        if (!call) continue;
        const a = { id: call.hash, tool: call.tool, ...describeCall(call.tool, call.input), at: call.at };
        items.push({ type: 'approval', key: `defer:${r.id}:${call.hash}`, dir, project, ...hm, source: { kind: 'run', runId: r.id, title: r.name || 'Run', agent: 'claude' }, what: `${a.title || a.tool}`, since: call.at, runId: r.id, deferRun: true, automation: r.name || null, requestId: call.hash, approval: a });
      }
    },
    { home: true },
  );
  // questions of a live claude in a terminal (any process: the app's own PTYs or serve's)
  const shown = new Set(hub.dirs().filter((d) => !snapshotPending(hub).includes(d)));
  const titleOf = liveTitles();
  const seenPty = new Set();
  const approving = new Set(); // terminals with an open approval – that is their row
  for (const t of terminalApprovals()) {
    const dir = t.meta.dir;
    if (!shown.has(dir)) continue;
    const title = titleOf({ dir, runId: t.meta.runId, title: t.meta.title, agent: 'claude' });
    const source = { kind: 'terminal', runId: t.meta.runId || null, pty: t.meta.pty || null, title, agent: 'claude' };
    for (const a of t.pending) {
      // AskUserQuestion – a question card (answered through its hook: updatedInput.answers), not an approval
      if (a.kind === 'question') {
        if (!a.questions?.length) continue;
        if (source.pty) seenPty.add(source.pty); // its "waits for your answer" (if any) is this question
        items.push({ type: 'question', key: `question:${t.key}:${a.id}`, dir, project: path.basename(dir), source, what: a.questions.map((q) => q.question).join(' · '), since: a.at || null, termKey: t.key, requestId: a.id, question: { id: a.id, questions: a.questions, since: a.at || null } });
        continue;
      }
      if (source.pty) approving.add(source.pty);
      items.push({ type: 'approval', key: `approval:${t.key}:${a.id}`, dir, project: path.basename(dir), source, what: `${a.title || a.tool}`, since: a.at || null, termKey: t.key, requestId: a.id, approval: a });
    }
  }
  // live sessions that wait for the user – a question with options, a last message that asks (at once), a finished turn
  // nobody has looked at (after ~2 min)
  for (const t of Array.isArray(liveTerms) ? liveTerms : []) {
    const waits = t?.waiting?.asks === true;
    const question = Array.isArray(t?.question?.questions);
    if (!t || !shown.has(t.dir) || seenPty.has(t.id) || (!t.waiting && !question)) continue;
    if (!waits && !question && approving.has(t.id)) continue;
    seenPty.add(t.id);
    const agent = agentOf(t);
    const source = { kind: 'terminal', runId: t.runId || null, pty: t.id, title: titleOf(t), agent };
    const base = { dir: t.dir, project: path.basename(t.dir), source };
    if (question) {
      items.push({ ...base, type: 'question', key: `question:${t.id}:${t.question.id}`, what: t.question.questions.map((q) => q.question).join(' · '), since: t.question.since || new Date(t.lastAt || Date.now()).toISOString(), question: t.question });
    } else if (waits) {
      // 237: quiet = still on screen / fresh – listed (Inbox, ⌘D), but no notification yet (inbox-events.js)
      items.push({ ...base, type: 'waiting', key: `waiting:${t.id}:${t.waiting.since}`, what: 'waits for your answer', since: t.waiting.since, text: t.waiting.text || '', ...(t.waiting.question ? { asked: t.waiting.question } : {}), ...(t.waiting.quiet ? { quiet: true } : {}) });
    } else {
      const it = { ...base, type: 'unseen', key: `unseen:${t.id}:${t.waiting.since}`, what: 'finished – not looked at yet', since: t.waiting.since, text: t.waiting.text || '' };
      items.push({ ...it, target: itemTarget(it) });
    }
  }
  items.sort((a, b) => String(a.since || '').localeCompare(String(b.since || '')));
  // declared inputs / outputs of automation runs (src/io.js): input · missing_output · output – same row fields;
  // dir mapped back to the hub's spelling (io keeps the canonical path), projects waiting for approval left out
  const pend = new Set(snapshotPending(hub));
  const dirs = hub.dirs().filter((d) => !pend.has(d));
  // + the Assistant's folder (the Inbox's automations) – its requests and billing stops, labelled as the Inbox's
  const he = homeEngine(hub);
  const hd = he ? he.projectDir : null;
  const ioDirs = hd ? [...dirs, hd] : dirs;
  const byCanon = new Map(ioDirs.map((d) => [registry.canon(d), d]));
  const homed = (it) => (hd && it.dir === hd ? { ...it, project: HOME_LABEL, home: true } : it);
  // one card per project whose run was stopped for paid API / extra usage (src/billing.js)
  items.push(...billingItems(ioDirs).map(homed));
  for (const it of inboxItems({ projects: ioDirs })) {
    if (it.type === 'output') continue; // new outputs are not something to do – the project / run shows them
    const dir = byCanon.get(it.dir);
    if (dir) items.push(homed({ ...it, dir }));
  }
  // an agent signed out for unattended runs (src/preflight.js) – one card for the agent, not one per automation
  for (const [agent, hs] of Object.entries(agentHealth())) {
    if (!hs?.loggedOut) continue;
    items.push({ type: 'agent', key: `agent:${agent}:logged-out`, dir: null, project: null, source: { kind: 'agent', agent, title: AGENT_LABELS[agent] || agent }, agent, what: 'signed out – its automations do not start', reason: hs.reason || null, since: hs.since || null, checkedAt: hs.checkedAt || null });
  }
  // messages to agents that did not arrive – with their conversation; also of a project waiting for approval
  const lost = undeliveredItems(hub, liveTerms, titleOf);
  items.push(...lost.items);
  // drafts of the Assistant waiting for the user – a number next to the counter (cards: the Assistant's view)
  return { items, ...inboxCounts(items), undelivered: lost.ids, assistantDrafts: pendingDrafts(), homeSig: homeSignature(hub, homeRuns) };
}

/**
 * What the Inbox's Automations card shows, as one short string – its domek.json (mtime, size), its approval,
 * the engine's automations and its latest runs (id, status, verifier). The page fetches the full projectView of the
 * Assistant's folder only when this moves (or once a minute for the next-run times), not on every 2.5 s poll.
 * runs: the folder's non-session runs when already listed (inboxView), else listed here. null = no such folder.
 */
export function homeSignature(hub, runs = null) {
  const e = typeof hub.syncAssistant === 'function' ? hub.syncAssistant() : null;
  if (!e) return null;
  let file = '';
  try {
    const st = fs.statSync(configPath(e.projectDir));
    file = `${st.mtimeMs}:${st.size}`;
  } catch {}
  let list = runs;
  if (!list) {
    try {
      list = listRuns(e.projectDir).filter((r) => r.kind !== 'session');
    } catch {
      list = [];
    }
  }
  const parts = [file, e.pending || '', e.configError || '', e.schedules.map((s) => `${s.id}:${s.enabled ? 1 : 0}`).join(','), list.length, ...list.slice(0, 40).map((r) => `${r.id}:${r.status}:${r.verify?.state || ''}:${r.finishedAt || ''}`)];
  let h = 0;
  for (const ch of parts.join('|')) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0;
  return `${list.length}.${(h >>> 0).toString(36)}`;
}

/**
 * "Check for tonight" (Agents) – Claude's sign-in and the MCP servers of every approved project, asked now with
 * the tasks' own commands. Asked by THIS process (serve / the app), not by the daemon if another process owns the
 * schedules – the daemon asks the same before every run.
 */
export async function agentsCheck(hub) {
  const pend = new Set(snapshotPending(hub));
  const dirs = hub.dirs().filter((d) => !pend.has(d));
  const r = await checkTonight({ dirs, schedulesOf: (d) => hub.engines.get(d)?.schedules || loadConfig(d).schedules });
  return { ok: true, ...r };
}

/** Inbox counter: things that need the user (approval, question, input, missing output, a session that asks or finished unseen, an agent signed out, a message that did not arrive). */
export const INBOX_ACTION = new Set(['approval', 'input', 'missing_output', 'question', 'waiting', 'unseen', 'agent', 'paid_api', 'not_delivered']);

export function inboxCounts(items) {
  const count = items.filter((i) => INBOX_ACTION.has(i.type)).length;
  return { count, newOutputs: items.length - count };
}
