// Names given by hand (030): a session / run renamed by the user keeps that name for good – the title from the first
// prompt, the summary (recap) and Continue / resume never overwrite it. Entries of domek (runs/<id>.json) get
// name + nameLocked (the automatic name is kept in autoName, so an empty name brings it back); sessions started outside
// domek (external.js) get a map sessionId → name in <project>/.domek/names.json – their own files (Claude's
// transcripts, Hermes' database) are never changed. A leaf module: store / config / runner only.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { dataPath, dataDir, readJson } from './store.js';
import { defaultHermesCommand } from './config.js';
import { commandParts } from './runner.js';
import { commandExists } from './registry.js';
import { validSessionId } from './runmeta.js';
import { cleanAgentEnv } from './agent-env.js';

export const NAME_MAX = 120;
// C0 / DEL / C1 controls and the line / paragraph separators – a name is one line of plain text
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** A name from the user → { ok, name } ('' = back to the automatic name) or { ok:false, error }. */
export function checkName(value) {
  if (value == null) return { ok: true, name: '' };
  if (typeof value !== 'string') return { ok: false, error: 'the name must be text' };
  if (CONTROL_RE.test(value)) return { ok: false, error: 'the name cannot contain control characters (new lines, tabs…)' };
  const name = value.trim();
  if ([...name].length > NAME_MAX) return { ok: false, error: `the name is too long (max ${NAME_MAX} characters)` };
  return { ok: true, name };
}

/** Sets the automatic name of an entry: the name itself, or – when the user named it – only autoName (kept for a reset). */
export function setAutoName(run, name) {
  if (run.nameLocked) run.autoName = name;
  else run.name = name;
}

/** The user's name on an entry (name '' = unlock, back to the automatic name). Changes the object only. */
export function applyName(run, name) {
  run.nameRev = (run.nameRev || 0) + 1; // store.saveRun keeps the newest rename against older copies of the entry
  if (name) {
    if (!run.nameLocked) run.autoName = run.name ?? '';
    run.name = name;
    run.nameLocked = true;
  } else if (run.nameLocked) {
    run.name = run.autoName || run.name;
    delete run.autoName;
    delete run.nameLocked;
  }
  return run;
}

/** The name fields of a newer copy of the entry (renamed while a long close ran) → onto the entry about to be saved. */
export function keepNameOf(run, fresh) {
  if (!fresh) return run;
  for (const k of ['name', 'nameLocked', 'autoName', 'nameRev']) {
    if (fresh[k] === undefined) delete run[k];
    else run[k] = fresh[k];
  }
  return run;
}

// ---------- external sessions: <project>/.domek/names.json ----------

const namesPath = (dir) => path.join(dataPath(dir), 'names.json');

/** sessionId → name of the project's external sessions (a prototype-less map – ids are never object keys of Object). */
export function externalNames(dir) {
  const out = Object.create(null);
  const raw = readJson(namesPath(dir), null);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v && typeof k === 'string') out[k] = v;
  }
  return out;
}

export function externalName(dir, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const n = externalNames(dir);
  return Object.prototype.hasOwnProperty.call(n, sessionId) ? n[sessionId] : null;
}

/** Saves (name) or removes ('' / null) the name of an external session. */
export function setExternalName(dir, sessionId, name) {
  const n = externalNames(dir);
  if (name) n[sessionId] = name;
  else delete n[sessionId];
  dataDir(dir);
  const p = namesPath(dir);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...n }, null, 2));
  fs.renameSync(tmp, p);
}

// ---------- the agents' own names ----------

/** Claude Code: `--name=<name>` for the next start of a session the user named (one argv item – a name may start with "-"). */
export const claudeNameArgs = (run) => (run?.nameLocked && run.name ? [`--name=${run.name}`] : []);

/**
 * Hermes Agent: `hermes sessions rename <id> <title>` for a session domek runs (never one started outside domek –
 * its files are not touched). Best effort, in the background; false when nothing was started.
 */
export function hermesRename(run, sessionId = run?.sessionId) {
  if (!run || run.agent !== 'hermes' || !run.nameLocked || !run.name || !validSessionId(sessionId)) return false;
  try {
    const cmd = run.command || defaultHermesCommand();
    if (!commandExists(cmd)) return false;
    const [bin, ...pre] = commandParts(cmd);
    const child = spawn(bin, [...pre, 'sessions', 'rename', String(sessionId), run.name], { cwd: run.cwd || undefined, stdio: 'ignore', detached: true, env: cleanAgentEnv() });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
