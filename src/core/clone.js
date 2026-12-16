// Cloning an automation (one entry of "schedules" in domek.json) – in the same project or into another
// registered one. Used by the desktop/web app (Duplicate), the TUI (D) and `domek clone`.
//
// - every field of the raw entry is copied (unknown ones too), the clone gets a new id and "<name> (copy)",
//   and is DISABLED unless asked otherwise (so the same work does not run twice);
// - the id is also free of traces left by deleted tasks: no history entry and no webhook token in
//   ~/.domek/hooks.json use it – "webhook": true stays, the token is made only on request (domek hook url);
// - into another project: values the source inherits from its "defaults" are written out where the target's
//   defaults differ (the clone behaves like the source); the project-level "command" is not copied – a warning
//   says when the agent / command differs, or when the task's own "command" needs the target to be approved again.
import fs from 'node:fs';
import path from 'node:path';
import { configPath, loadConfig, normalize, updateConfig, applyFormValues, slugify, DEFAULTS, pinnedPathError } from './config.js';
import { taskFilesDir, uploadedFiles } from '../files/taskfiles.js';
import { saveDataSync } from '../files/uploads.js';
import { listProjects, canon, legacyCommandSignature } from './registry.js';
import { listRuns } from './store.js';
import { getHook } from '../server/hooks.js';

const COPY_RE = /\s+\(copy(?: \d+)?\)$/;

/** "<name> (copy)", then "(copy 2)", "(copy 3)" … – the first one not used in `names`. A clone of a clone keeps one suffix. */
export function copyName(name, names) {
  const base = String(name || 'task').replace(COPY_RE, '') || 'task';
  const taken = new Set(names);
  let n = `${base} (copy)`;
  for (let i = 2; taken.has(n); i++) n = `${base} (copy ${i})`;
  return n;
}

const isRegistered = (dir) => listProjects().some((p) => canon(p) === canon(dir));

// values inherited from "defaults" that change what a task does
const INHERITED = ['agent', 'permissionMode', 'model', 'effort', 'verify', 'verifyModel', 'timeoutMin', 'pauseAfterErrors'];
const same = (a, b) => (a ?? null) === (b ?? null) || ((a ?? '') === '' && (b ?? '') === '');

/** The source task, as { raw, entry, config }. Throws when it is missing or the file cannot be read. */
export function sourceTask(srcDir, id) {
  const { config, error } = loadConfig(srcDir);
  if (error) throw new Error(error);
  const norm = normalize(config);
  const i = norm.findIndex((s) => s.id === id);
  if (i < 0) throw new Error(`no task "${id}" in ${configPath(srcDir)}`);
  const raw = config.schedules[i] && typeof config.schedules[i] === 'object' ? config.schedules[i] : {};
  return { raw, entry: norm[i], config };
}

/**
 * Clones task `id` of `srcDir`. Options: toDir (default: the same project; another one must be registered),
 * name (default "<name> (copy)"), enable (default false), values (a task form: name, schedule, prompt, agent,
 * model, permissionMode, effort, check, verify, catchUp, enabled – put on top of the copy).
 * Returns { id, name, dir, enabled, warnings }. Throws on a missing task, an unregistered target or a broken file.
 */
export function cloneSchedule(srcDir, id, { toDir, name, enable = false, values = null } = {}) {
  const from = path.resolve(srcDir);
  const to = path.resolve(toDir || srcDir);
  const cross = canon(from) !== canon(to);
  if (cross && !isRegistered(to)) throw new Error(`${to} is not a registered project (add it first: domek init there, or "a" in the TUI)`);
  const { raw, entry: src, config: srcConfig } = sourceTask(from, id);
  const warnings = [];
  let result = null;

  // a clone with its own command keeps the old rule – the target needs a new approval (no re-pin)
  updateConfig(to, (config, opts) => {
    const before = legacyCommandSignature(config);
    const norm = normalize(config);
    const runIds = new Set(listRuns(to).map((r) => r.scheduleId));
    // also no left-over .domek/files/<id>/ of a deleted task – the clone must not inherit foreign files
    const taken = (x) => norm.some((s) => s.id === x) || runIds.has(x) || !!getHook(to, x) || fs.existsSync(taskFilesDir(to, x));

    const clone = structuredClone(raw);
    delete clone.id;
    delete clone.origin; // written by agents over MCP in 040 e2 (no longer) – a copy made by the user is the user's
    const want = Object.fromEntries(INHERITED.map((k) => [k, src[k]]));
    if (values) {
      applyFormValues(clone, values, config);
      if (values.agent !== undefined) want.agent = values.agent || 'claude';
      for (const k of ['permissionMode', 'model', 'effort']) if (values[k] !== undefined) want[k] = values[k] || (k === 'permissionMode' ? DEFAULTS.permissionMode : null);
      if (values.verify !== undefined) want.verify = values.verify !== false;
      // 069 K: the app's form sends these too
      for (const k of ['verifyModel', 'timeoutMin', 'pauseAfterErrors']) if (values[k] != null && values[k] !== '') want[k] = values[k];
    }
    const nm = (values?.name && String(values.name).trim()) || (typeof name === 'string' && name.trim()) || copyName(src.name, norm.map((s) => s.name));
    clone.name = nm;
    clone.enabled = values?.enabled !== undefined ? values.enabled === true : enable === true;
    let cid = slugify(nm);
    for (let i = 2, b = cid; taken(cid); i++) cid = `${b}-${i}`;
    const out = { id: cid, ...clone };

    // the clone must do what the source (or the form) says, also where the target's defaults differ
    const check = () => normalize({ ...config, schedules: [...config.schedules, out] }).at(-1);
    let got = check();
    for (const k of INHERITED) {
      if (!same(got[k], want[k]) && want[k] != null && want[k] !== '') out[k] = want[k];
    }
    got = check();

    if (cross) {
      const srcAgent = srcConfig.defaults?.agent || 'claude';
      const dstAgent = config.defaults?.agent || 'claude';
      if (dstAgent !== srcAgent) warnings.push(`agent: the target project's default agent is ${dstAgent} (source: ${srcAgent}) – the copy keeps ${got.agent}`);
      if (got.command !== src.command) warnings.push(`command: the target project runs "${got.command}" (source: "${src.command}")`);
      else if ((config.command || null) !== (srcConfig.command || null)) warnings.push(`the target project uses another command setting ("${config.command || 'default'}", source: "${srcConfig.command || 'default'}")`);
    }
    // a value that cannot be written out (e.g. "no model" while the target's defaults name one)
    for (const k of INHERITED) if (!same(got[k], want[k])) warnings.push(`${k}: the copy gets ${JSON.stringify(got[k])} from the target's defaults (source: ${JSON.stringify(want[k])})`);
    config.schedules.push(out);
    if (legacyCommandSignature(config) !== before) opts.repin = false;
    if (opts.repin === false) warnings.push(`the task has its own command "${out.command}" – the target project needs approval again before it runs (domek projects approve ${to})`);
    if (out.webhook === true) warnings.push(`webhook: the clone has no token yet – domek hook url ${cid} (or the app) creates its address`);
    if (got.error) warnings.push(`the clone is invalid: ${got.error}`);
    // pinned project paths are copied as they are – in another project they may not exist
    if (cross) for (const p of got.files || []) if (!fs.existsSync(path.resolve(to, p)) || pinnedPathError(to, p)) warnings.push(`pinned file not in the target project: ${p}`);
    result = { id: cid, name: nm, dir: to, enabled: out.enabled, warnings };
  });
  // files uploaded to the source task (022): .domek/files/<id>/ → .domek/files/<new id>/ of the target
  const files = uploadedFiles(from, id);
  let copied = 0;
  for (const f of files) {
    try {
      const s = saveDataSync(to, taskFilesDir(to, result.id), f.name, fs.readFileSync(path.join(taskFilesDir(from, id), f.name)));
      if (s.ok) copied++;
      else result.warnings.push(`file not copied: ${f.name} – ${s.error}`);
    } catch (e) {
      result.warnings.push(`file not copied: ${f.name} – ${e.code || e.message}`);
    }
  }
  if (copied) result.files = copied;
  return result;
}
