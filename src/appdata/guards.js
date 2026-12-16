// Shared guards, project/run validation, Assistant home helpers, and shell launch utilities for appdata modules.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listRuns, runFile } from '../core/store.js';
import { adapterOf } from '../agents/index.js';
import * as registry from '../core/registry.js';
import { formatWhen } from '../core/schedule.js';
import { pendingRequests } from '../guards/approve.js';
import { assistantRaw, assistantDir, isAssistantDir } from '../sessions/assistant-env.js';

export { isAssistantDir } from '../sessions/assistant-env.js';

/** The canonical path spelling of the Assistant's folder that Inbox automations' data is keyed by. */
export const homeKey = () => assistantRaw();

/** The project label of everything that comes from the Assistant's folder (the Inbox's automations). */
export const HOME_LABEL = 'Inbox · Assistant';

/**
 * The engine of the Inbox's automations when its runs may be shown (it exists and its domek.json is not waiting for
 * approval – like a project's, nothing of it is trusted then). Returns null otherwise.
 */
export function homeEngine(hub) {
  try {
    const e = hub.syncAssistant?.() || null;
    return e && !e.pending ? e : null;
  } catch {
    return null;
  }
}

// ---------- guards: only registered projects, only real run files ----------

/** Is dir one of the hub's projects (exact canonical path, as listed by snapshot)? */
export const isKnown = (hub, dir) => typeof dir === 'string' && hub.dirs().includes(dir);

// Expected from registry.js: pendingProjects() → [path | { path }], approveProject(dir).
// Both are looked up at call time, so the UI works with or without them.
export const canApprove = () => typeof registry.approveProject === 'function';

export function pendingDirs() {
  try {
    const list = typeof registry.pendingProjects === 'function' ? registry.pendingProjects() : [];
    return (list || []).map((p) => (typeof p === 'string' ? p : p?.path)).filter(Boolean);
  } catch {
    return [];
  }
}

export const snapshotPending = (hub) => [...new Set([...pendingDirs(), ...hub.dirs().filter((d) => hub.engines.get(d)?.pending)])];

export const isPending = (hub, dir) => typeof dir === 'string' && snapshotPending(hub).includes(dir);

/** The engine of a registered project – never creates one (hub.get would start a scheduler for any folder). */
export function engineOf(hub, dir) {
  if (isAssistantDir(dir)) {
    // The Inbox's automations – the Assistant's folder (created on first use), its own engine
    assistantDir();
    const e = hub.engineAt?.(dir);
    if (!e) throw new Error("the Assistant's automations are not available here");
    if (e.checkApproval()) throw new Error("the Assistant's domek.json changed outside domek.sh – approve it in the Inbox first");
    return e;
  }
  if (!isKnown(hub, dir)) throw new Error('unknown project – add the folder first');
  if (isPending(hub, dir)) throw new Error('this project waits for approval – approve it first');
  const e = hub.engines.get(dir);
  if (!e) throw new Error('the project folder does not exist'); // every existing folder has an engine, with a config or not
  return e;
}

const RUN_ID = /^[\w-][\w.-]{0,199}$/;
export const validRunId = (id) => typeof id === 'string' && RUN_ID.test(id);

/**
 * A run by id, or null. The id must look like a file name, and the file named after it (<id>.json) must hold that
 * id – so a value taken from a run file's content never selects (or deletes) another path.
 */
export function findRun(dir, runId) {
  if (!validRunId(runId)) return null;
  try {
    if (JSON.parse(fs.readFileSync(runFile(dir, runId, 'json'), 'utf8'))?.id !== runId) return null;
  } catch {
    return null;
  }
  return listRuns(dir).find((x) => x.id === runId) || null;
}

/** ps etime ("[[dd-]hh:]mm:ss") → ms, or null. */
export function parseEtime(s) {
  const m = String(s || '')
    .trim()
    .match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  return ((((Number(m[1]) || 0) * 24 + (Number(m[2]) || 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000;
}

/**
 * Is run.pid still the process of this run? Pids get reused: the process must have started around the run's start
 * (from 5 min before to 1 min after). Unknown (no ps, bad pid) → false, so nothing unrelated is ever signalled.
 */
export function pidBelongsToRun(run, now = Date.now()) {
  const pid = Number(run?.pid);
  const runStart = Date.parse(run?.startedAt);
  if (!Number.isInteger(pid) || pid <= 1 || !Number.isFinite(runStart)) return false;
  let age;
  try {
    age = parseEtime(execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return false;
  }
  if (age == null) return false;
  const started = now - age;
  return started >= runStart - 5 * 60_000 && started <= runStart + 60_000;
}

// ---------- formatting and cross-project helpers ----------

export const iso = (d) => (d ? new Date(d).toISOString() : null);
export const when = (d, now) => (d ? formatWhen(new Date(d), now) : null);

export const oneLineTitle = (s) => {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
};

/** The agent's adapter reads the first prompt (Claude / Antigravity from their transcript; Hermes none: ''). */
export function liveSessionPrompt(sessionId, agent = 'claude') {
  if (!sessionId) return '';
  return adapterOf(agent).liveFirstPrompt(sessionId) || '';
}

/** Iterates runs of every approved project (and optionally the Assistant's non-session automation runs). */
export function eachProjectRuns(hub, fn, { home = false } = {}) {
  const pend = new Set(snapshotPending(hub));
  for (const dir of hub.dirs()) {
    if (pend.has(dir)) continue; // nothing of a project waiting for approval is trusted yet
    let runs;
    try {
      runs = listRuns(dir);
    } catch {
      continue;
    }
    fn(dir, path.basename(dir), runs, false);
  }
  // When home is true, include the runs of the Inbox's automations – not the Assistant's conversations
  // (they have their own list under the Inbox and their own view).
  const he = home ? homeEngine(hub) : null;
  if (he) {
    try {
      fn(he.projectDir, HOME_LABEL, listRuns(he.projectDir).filter((r) => r.kind !== 'session'), true);
    } catch {}
  }
}

export const chatBusy = (r) => !!(r.turn || r.status === 'running');

// An entry of an agent without a chat part reads as Claude's chat (chat.js chatAgentOf)
export const chatApprovals = (r) => (chatBusy(r) && (adapterOf(r).chat || adapterOf('claude').chat).approvals ? pendingRequests(r.id) : []);

/** The ids of the chat tabs a client has open – from the page, so checked and capped. */
export function openChatIds(opts) {
  const list = opts && typeof opts === 'object' && Array.isArray(opts.openChats) ? opts.openChats : [];
  return new Set(list.slice(0, 200).filter(validRunId));
}

/**
 * The user's shell runs the session as a login + interactive shell, so PATH (and aliases/version managers from
 * .zprofile/.zshrc) are the same as in their terminal, also when the app was started from Finder/Dock.
 * The words are passed as positional arguments ($@), never pasted into the script – prompts contain backticks and
 * "$DOMEK_RETURN_FILE". A non-POSIX $SHELL (fish, nu, …) parses -c differently, so /bin/sh -l runs those.
 */
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash']);
export function shellLaunch(argv, shell = process.env.SHELL || '/bin/zsh') {
  const posix = POSIX_SHELLS.has(path.basename(String(shell || '')));
  const file = posix ? shell : '/bin/sh';
  return { file, args: [...(posix ? ['-l', '-i'] : ['-l']), '-c', 'exec "$@"', 'domek', ...argv.map(String)] };
}
