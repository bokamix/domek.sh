// renameSession (030): one entry point for the app (IPC / serve api), the CLI and the tests. names.js has the rules.
import { readJson, readRun, runFile, saveRun, listRuns, validRunId } from '../core/store.js';
import { checkName, applyName, setExternalName, externalName, hermesRename } from '../core/names.js';
import { externalSession } from '../sessions/external.js';
import { ADAPTERS, ADAPTER_IDS } from '../agents/index.js';

// the id of an external row in the history (appdata externalSummary): ext-<agent of the registry>-<session id>; built
// when used – the registry is in an import cycle with this module
const extRow = (ref) => {
  const m = /^ext-([a-z]+)-(.+)$/.exec(ref);
  return m && ADAPTER_IDS.includes(m[1]) ? m : null;
};

/**
 * Renames a session / run of the project dir. ref = a history entry id, the id of an external history row
 * ("ext-<agent>-<session id>") or an agent's session id (an entry that has it, else a session started outside domek).
 * name '' = back to the automatic name.
 * → { ok, kind: 'run'|'external', id, name, locked } · { ok:false, error }
 */
export function renameSession(dir, ref, nameIn) {
  const c = checkName(nameIn);
  if (!c.ok) return c;
  if (typeof ref !== 'string' || !ref || ref.length > 200) return { ok: false, error: 'no session given' };
  let agent = null;
  let sid = ref;
  const m = extRow(ref);
  if (m) [, agent, sid] = m;
  // 1. a history entry by its id
  let run = !m && validRunId(ref) ? readRun(dir, ref) : null;
  if (run && run.id !== ref) run = null;
  // 2. an entry that runs this agent session (a chat continuing an external session has it as resumedFrom)
  if (!run) {
    const list = listRuns(dir);
    run = list.find((r) => r.sessionId === sid) || list.find((r) => r.resumedFrom === sid) || null;
    if (run) run = readRun(dir, run.id) || run;
  }
  if (run) {
    applyName(run, c.name);
    saveRun(dir, run);
    hermesRename(run);
    return { ok: true, kind: 'run', id: run.id, name: run.name, locked: !!run.nameLocked };
  }
  // 3. a session started outside domek – it must exist in this folder (no names for typos)
  // every agent whose external ids look like this one (Claude and Antigravity: a UUID; Hermes: its own ids)
  const tries = agent ? [agent] : ADAPTER_IDS.filter((a) => ADAPTERS[a].external.idOk(sid));
  let view = null;
  for (const a of tries) {
    let v;
    try {
      v = externalSession(dir, a, sid);
    } catch {
      v = null;
    }
    if (v?.ok) {
      view = v;
      break;
    }
  }
  if (!view) return { ok: false, error: `no session "${ref.slice(0, 60)}" in this project` };
  setExternalName(dir, sid, c.name);
  const name = externalName(dir, sid);
  return { ok: true, kind: 'external', id: `ext-${view.agent}-${sid}`, sessionId: sid, name: name || view.autoTitle || view.title || '', locked: !!name };
}
