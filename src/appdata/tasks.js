// Automation task forms, validation, save, delete, toggle, runNow, and cloning.
import path from 'node:path';
import { setEnabled, upsertSchedule, removeSchedule, loadConfig, PERMISSION_MODES, MODEL_ALIASES, TASK_AGENTS, AGENT_LABELS, normalizeIO, checkPinnedFiles, formInherited, isKnownModel } from '../core/config.js';
import { agentList } from '../agents/index.js';
import { defaultCommand } from '../core/registry.js';
import { cloneSchedule, copyName } from '../core/clone.js';
import { describeSchedule, formatWhen, nextRun, parseSchedule } from '../core/schedule.js';
import { isKnown, isAssistantDir, engineOf } from './guards.js';
import { EXAMPLE_PREFIX, exampleValues } from './examples.js';

/** "Run now" – same as r in the TUI. */
export function runNow(hub, dir, id) {
  try {
    const { run } = engineOf(hub, dir).runNow(id);
    return { ok: true, runId: run.id, sessionId: run.sessionId };
  } catch (e) {
    // a second "Run now" while the first run goes on → the page offers "Open" (the running run)
    return e.code === 'already-running' ? { ok: false, error: e.message, running: true, runId: e.runId } : { ok: false, error: e.message };
  }
}

/** Enable/disable – same as space in the TUI (writes domek.json, then reloads the engine). */
export function toggleEnabled(hub, dir, id, enabled) {
  try {
    const e = engineOf(hub, dir);
    setEnabled(e.projectDir, id, enabled);
    e.reload();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------- task form (same rules as the TUI form) ----------

export const FORM_OPTIONS = {
  agent: TASK_AGENTS,
  agentLabels: AGENT_LABELS,
  // what the page knows of every agent – labels and flags from the registry (the page does not import src/)
  get agents() {
    return agentList();
  },
  // Google Antigravity (agy) – how the form fields map to its flags (see the adapter in runner.js)
  antigravityNotes: {
    how: 'Runs headless (agy -p) – sign in once by running agy in a terminal.',
    model: 'a model slug from `agy models` (empty = Antigravity default)',
    permissionMode: 'auto → --mode auto · acceptEdits → --mode accept-edits · plan → --mode plan · bypassPermissions → --dangerously-skip-permissions · default / dontAsk → agy settings. Runs never ask: what needs approval is skipped',
    effort: 'passed as --effort',
  },
  // OpenAI Codex (codex exec) – a free model name; no sandbox from domek.sh, uses Codex's config.toml
  codexNotes: {
    how: 'Runs headless (codex exec) – sign in once with codex login.',
    model: 'an OpenAI model name as Codex /model lists it (empty = Codex default)',
    placeholder: 'Codex default · e.g. gpt-5-codex',
    permissionMode: 'Codex’s own config.toml decides (sandbox_mode, approval_policy) · bypassPermissions → --dangerously-bypass-approvals-and-sandbox. Runs never ask: what its sandbox blocks is declined',
    effort: 'passed as model_reasoning_effort (max → xhigh)',
  },
  // fields Hermes has no equivalent for – the form shows "n/a for Hermes" (see the adapter in runner.js)
  hermesNotes: {
    model: 'Hermes: a provider model name, e.g. anthropic/claude-sonnet-4.6 (empty = Hermes default)',
    permissionMode: 'n/a for Hermes – it applies its own approval rules (bypassPermissions = --yolo)',
    effort: 'Hermes: passed as --reasoning',
  },
  permissionMode: PERMISSION_MODES,
  model: ['', ...MODEL_ALIASES],
  effort: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
  modeHint: {
    auto: 'Claude judges tool risk itself – recommended for unattended runs',
    acceptEdits: 'file edits without asking; anything else that needs approval is denied',
    dontAsk: 'everything that needs approval is denied',
    plan: 'read and plan only, no changes',
    bypassPermissions: 'WARNING: no restrictions at all',
    // 234: not a Claude Code mode – the entry's readOnly (the form shows it as one more choice here)
    readOnly: 'only reading: files, git history and read-only commands – domek.sh refuses every edit and every command that writes. Claude Code only',
  },
  modeLabels: { readOnly: 'read only' },
  schedulePlaceholder: 'daily 9:00 · weekdays 8:30 · mon,fri 10:00 · every 30m · once 2026-12-01 09:00 · cron',
};

/** Live preview under the "When" field: description + next 3 runs, or the parser error. */
export function previewSchedule(text, now = new Date()) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, empty: true, error: null };
  try {
    const p = parseSchedule(t);
    const next = [];
    let cur = now;
    for (let i = 0; i < 3; i++) {
      const n = nextRun(p, cur);
      if (!n) break;
      next.push(formatWhen(n, now));
      cur = n;
    }
    return { ok: true, label: describeSchedule(p), next };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Values for the form: an existing task (edit) or the defaults of a new one. id "example:<id>" (217) – a new one filled
 * in with an example of the empty Automations card (examples.js); nothing is written until saveTask.
 */
export function taskForm(hub, dir, id) {
  const e = engineOf(hub, dir); // throws for a folder that is not a project
  const example = typeof id === 'string' && id.startsWith(EXAMPLE_PREFIX) ? exampleValues(id.slice(EXAMPLE_PREFIX.length), { home: isAssistantDir(dir) }) : null;
  const s = id && !example ? e.schedules.find((x) => x.id === id) : null;
  if (id && !s && !example) return null;
  // What the task gets when it leaves a field alone (defaults / global config) – the form's placeholders
  const inherited = formInherited(e.lastGood?.config);
  return s
    ? { editId: s.id, name: s.name, schedule: String(s.schedule), prompt: s.prompt, agent: s.agent || 'claude', permissionMode: s.permissionMode, model: s.model || '', effort: s.effort || '', verify: s.verify !== false, check: s.check || '', catchUp: !!s.catchUp, enabled: s.enabled, outputs: s.outputs || [], inputs: s.inputs || [], files: s.files || [], timeoutMin: s.timeoutMin, pauseAfterErrors: s.pauseAfterErrors, inputWaitMinutes: s.inputWaitMinutes, verifyModel: s.verifyModel, cwd: s.cwd || '', webhook: !!s.webhook, readOnly: s.readOnly === true, inherited }
    : { editId: null, name: '', schedule: '', prompt: '', agent: e.lastGood?.config?.defaults?.agent || 'claude', permissionMode: 'auto', model: '', effort: '', verify: true, check: '', catchUp: false, enabled: true, outputs: [], inputs: [], files: [], ...inherited, cwd: '', webhook: false, ...(example || {}), inherited };
}

/**
 * Declared outputs / inputs from the editor → the compact form written to domek.json (defaults left out),
 * or { error }. undefined = the caller does not show them (TUI, domek add): the file keeps what it has. Pinned
 * values / paths of inputs (not in the editor) are kept by name from the current entry.
 */
export function ioFromForm(kind, rows, current = []) {
  if (rows === undefined) return { list: undefined };
  const { list, errs } = normalizeIO(Array.isArray(rows) ? rows.map((r) => (r && typeof r === 'object' ? { ...r, name: String(r.name ?? '').trim() } : r)) : rows, kind);
  if (errs.length) return { error: errs[0] };
  return {
    list: list.map((e) => {
      const old = (current || []).find((c) => c?.name === e.name) || {};
      const o = { name: e.name, type: e.type };
      if (!e.required) o.required = false;
      if (e.description) o.description = e.description;
      if (kind === 'inputs') {
        if (e.type === 'choice') o.options = e.options;
        if (e.askBeforeStart) o.askBeforeStart = true;
        const v = e.value ?? old.value;
        const p = e.path ?? old.path;
        if (typeof v === 'string') o.value = v;
        if (typeof p === 'string' && p) o.path = p;
      }
      return o;
    }),
  };
}

/** Trimmed form values, or { error, field } – the same rules for a save and a clone. */
function checkTaskValues(values, { webhook = false } = {}) {
  const v = { ...values };
  for (const k of Object.keys(v)) if (typeof v[k] === 'string') v[k] = v[k].trim();
  if (!v.name) return { ok: false, field: 'name', error: 'enter a name' };
  // a webhook task may have no schedule at all (started only by HTTP requests)
  if (!(webhook && !v.schedule)) {
    try {
      parseSchedule(v.schedule || '');
    } catch (e) {
      return { ok: false, field: 'schedule', error: `schedule: ${e.message}` };
    }
  }
  if (!v.prompt) return { ok: false, field: 'prompt', error: 'enter a prompt' };
  if (v.agent && !TASK_AGENTS.includes(v.agent)) return { ok: false, field: 'agent', error: `unknown agent "${v.agent}" (allowed: ${TASK_AGENTS.join(', ')})` };
  // Numbers of the app's form ("" = inherit); 0 = no limit / never pause
  const nums = { timeoutMin: ['time limit', 'minutes', false], pauseAfterErrors: ['pause after', 'failures in a row', true], inputWaitMinutes: ['wait for an answer', 'minutes', false] };
  for (const [k, [what, unit, whole]] of Object.entries(nums)) {
    if (v[k] === undefined || v[k] === null || v[k] === '') continue;
    const n = typeof v[k] === 'number' ? v[k] : Number(String(v[k]).replace(',', '.'));
    if (!Number.isFinite(n) || n < 0 || (whole && !Number.isInteger(n))) return { ok: false, field: k, error: `${what}: enter ${whole ? 'a whole number' : 'a number'} of ${unit} ≥ 0 (0 = ${k === 'pauseAfterErrors' ? 'never' : 'no limit'})` };
    v[k] = n;
  }
  if (v.verifyModel && !isKnownModel(v.verifyModel)) return { ok: false, field: 'verifyModel', error: `unknown verifier model "${v.verifyModel}"` };
  return { ok: true, v };
}

/** The fields only the app's form sends – passed on when present (undefined leaves the file alone). */
function formExtras(v, cur = {}) {
  const o = {};
  for (const k of ['timeoutMin', 'pauseAfterErrors', 'inputWaitMinutes', 'verifyModel', 'cwd']) if (v[k] !== undefined) o[k] = v[k];
  if (v.webhook !== undefined) o.webhook = v.webhook === true;
  // 234: the new-automation chat's "only reading" and its undo window (undefined leaves the file alone)
  if (v.readOnly !== undefined) o.readOnly = v.readOnly === true;
  if (v.notBefore !== undefined) o.notBefore = typeof v.notBefore === 'string' && !Number.isNaN(Date.parse(v.notBefore)) ? v.notBefore : null;
  if (typeof o.cwd === 'string' && o.cwd && o.cwd !== (cur.cwd || '') && (path.isAbsolute(o.cwd) || o.cwd.split(/[\\/]/).includes('..'))) return { error: 'folder: a subfolder of the project, e.g. "packages/web"' };
  return o;
}

// ---------- clone ("Duplicate" in the app, D in the TUI, domek clone) ----------

/** Form values of a clone of task `id` (not saved yet) + the projects it can go to. */
export function cloneForm(hub, dir, id) {
  const e = engineOf(hub, dir);
  const s = e.schedules.find((x) => x.id === id);
  if (!s) return null;
  const f = taskForm(hub, dir, id);
  const targets = hub.dirs().map((d) => {
    let command = null;
    let agent = 'claude';
    try {
      const c = loadConfig(d).config || {};
      command = c.command || defaultCommand();
      agent = c.defaults?.agent || 'claude';
    } catch {}
    return { dir: d, name: path.basename(d), command, agent };
  });
  return {
    ...f,
    editId: null,
    cloneOf: s.id,
    webhook: !!s.webhook,
    name: copyName(s.name, e.schedules.map((x) => x.name)),
    enabled: false,
    command: (loadConfig(dir).config || {}).command || defaultCommand(),
    targets,
  };
}

/**
 * Writes a clone of task `id` of `dir` into opts.toDir (default: the same project; must be registered),
 * with opts.values from the form on top. Disabled unless the values say otherwise; no webhook token.
 */
export function cloneTask(hub, dir, id, opts = {}) {
  const toDir = opts?.toDir || dir;
  if (!isKnown(hub, dir) || !isKnown(hub, toDir)) return { ok: false, error: 'unknown project' };
  try {
    const src = engineOf(hub, dir);
    const s = src.schedules.find((x) => x.id === id);
    if (!s) return { ok: false, error: `no task "${id}"` };
    let values = null;
    if (opts.values && typeof opts.values === 'object') {
      const c = checkTaskValues(opts.values, { webhook: !!s.webhook });
      if (!c.ok) return c;
      const v = c.v;
      values = {
        name: v.name,
        schedule: v.schedule,
        prompt: v.prompt,
        ...(v.agent !== undefined ? { agent: v.agent || 'claude' } : {}),
        permissionMode: v.permissionMode || '',
        model: v.model || '',
        effort: v.effort || '',
        check: v.check || '',
        verify: v.verify !== false,
        catchUp: !!v.catchUp,
        enabled: v.enabled === true,
      };
      const extras = formExtras(v, s);
      if (extras.error) return { ok: false, field: 'cwd', error: extras.error };
      Object.assign(values, extras);
    }
    const target = engineOf(hub, toDir); // throws for a target waiting for approval
    // 243: the app's Duplicate sends only a name (and the project) – the rest is copied as it is
    const r = cloneSchedule(src.projectDir, id, { toDir: target.projectDir, values, enable: opts.enable === true, ...(typeof opts.name === 'string' && opts.name.trim() ? { name: opts.name.trim().slice(0, 80) } : {}) });
    // a task with its own command may put the target back to "waiting for approval" – the clone is written anyway
    try {
      target.reload();
    } catch {}
    return { ok: true, ...r, dir: toDir };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Validates and writes the task (upsertSchedule keeps the id and unknown fields when editing). */
export function saveTask(hub, dir, editId, values) {
  // a webhook automation may have no schedule: the form's box, else what the file says
  let webhook = values?.webhook === true;
  if (values?.webhook === undefined && editId) {
    try {
      webhook = !!engineOf(hub, dir).schedules.find((x) => x.id === editId)?.webhook;
    } catch {}
  }
  const c = checkTaskValues(values, { webhook });
  if (!c.ok) return c;
  const v = c.v;
  // The Inbox's automations run on Claude Code only – domek-control (--all) is given to Claude's runs alone
  const home = isAssistantDir(dir);
  if (home && v.agent && v.agent !== 'claude') return { ok: false, field: 'agent', error: 'Inbox automations use Claude Code – they need domek.sh tools' };
  if (home) v.agent = 'claude'; // saved explicitly: a default agent of the file cannot turn it into another
  try {
    const e = engineOf(hub, dir);
    const cur = (editId && e.schedules.find((x) => x.id === editId)) || {};
    const extras = formExtras(v, cur);
    if (extras.error) return { ok: false, field: 'cwd', error: extras.error };
    const outs = ioFromForm('outputs', v.outputs, cur.outputs);
    if (outs.error) return { ok: false, field: 'outputs', error: outs.error };
    const ins = ioFromForm('inputs', v.inputs, cur.inputs);
    if (ins.error) return { ok: false, field: 'inputs', error: ins.error };
    // pinned project paths: only the app's editor sends them; [] removes the field, undefined keeps it
    let files;
    if (v.files !== undefined) {
      if (!Array.isArray(v.files) || v.files.some((p) => typeof p !== 'string')) return { ok: false, field: 'files', error: 'files must be a list of paths relative to the project' };
      files = [...new Set(v.files.map((p) => p.trim()).filter(Boolean))];
      try {
        checkPinnedFiles(e.projectDir, { files });
      } catch (err) {
        return { ok: false, field: 'files', error: err.message };
      }
    }
    const id = upsertSchedule(e.projectDir, editId || null, {
      ...(files !== undefined ? { files } : {}),
      ...(outs.list !== undefined ? { outputs: outs.list } : {}),
      ...(ins.list !== undefined ? { inputs: ins.list } : {}),
      name: v.name,
      schedule: v.schedule,
      prompt: v.prompt,
      ...(v.agent !== undefined ? { agent: v.agent || 'claude' } : {}),
      permissionMode: v.permissionMode || '',
      model: v.model || '',
      effort: v.effort || '',
      check: v.check || '',
      verify: v.verify !== false,
      catchUp: !!v.catchUp,
      // The app's form no longer has "Enabled" when editing – a paused automation stays paused
      ...(v.enabled !== undefined ? { enabled: v.enabled !== false } : editId ? {} : { enabled: true }),
      ...extras,
    });
    e.reload();
    return { ok: true, id };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function deleteTask(hub, dir, id) {
  try {
    const e = engineOf(hub, dir);
    removeSchedule(e.projectDir, id);
    e.reload();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
