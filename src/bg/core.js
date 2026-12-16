// @ts-check
// background work of an agent session – one model of a task and one state machine for every harness.
// Pure functions, no files: an adapter (src/bg/claude.js, later Hermes / Antigravity) turns what its harness writes into
// events, `fold` replays them in source order (seq) and `settle` decides what a task without an end is.
// Design: one task model and state machine for every harness, an adapter per harness.
//
// Events (adapter → core), each with seq (position in the source: line number, row id; ties keep input order):
//   { type:'start',   taskId, kind, alias?, seq, at?, title?, description?, command?, background? }
//   { type:'alias',   taskId, alias }                       – another tool_use id that points at the task (SendMessage…)
//   { type:'waiting', taskId, seq, at? }                    – stopped, but waits on background work of its own (Claude 109)
//   { type:'end',     taskId, status:'done'|'error'|'stopped', seq, at?, exitCode?, outputFile?, weak?, by? }
//   { type:'resume',  taskId, alias?, seq, at? }            – works again after an end (Claude SendMessage, D3)
//   { type:'progress',taskId, seq, at? }                    – a sign of life (no state change yet)
// A weak end (a meta file, a tool's own result, a stop request) only ends a task that has no end yet – it never
// overrides a notice of the harness that came before it.

//   { type:'start', …, endless?, scheduled? } – endless: never counts as "running" (cron, a persistent Monitor);
//        scheduled: its state is "scheduled" until it ends (a cron job)
//   { type:'fire',    taskId, seq, at? }                    – a cron job fired (a count, no change of state)
/** @typedef {import('../../types/domain.d.ts').BgTask} BgTask */
/** @typedef {import('../../types/domain.d.ts').BgTaskState} BgTaskState */
/** @typedef {import('../../types/domain.d.ts').BgEvent} BgEvent */
/** @typedef {import('../../types/domain.d.ts').BgSettlePolicy} BgSettlePolicy */

/** @type {BgTaskState[]} */
export const STATES = ['running', 'waiting', 'done', 'error', 'stopped', 'unknown', 'scheduled'];
/** @type {Set<BgTaskState>} */
export const END_STATES = new Set(['done', 'error', 'stopped']);

/**
 * A new task (the fields of 4.1 the adapters fill so far).
 * @param {Extract<BgEvent, { type: 'start' }>} ev
 * @param {string | null} [harness]
 * @returns {BgTask}
 */
export function newTask(ev, harness = null) {
  return {
    key: `${harness || 'bg'}:${ev.taskId}`,
    harness,
    kind: ev.kind || 'task',
    taskId: ev.taskId,
    aliases: [],
    anchor: ev.alias || null,
    parentKey: null,
    title: ev.title || null,
    description: ev.description || '',
    command: ev.command || '',
    background: !!ev.background,
    endless: !!ev.endless,
    state: ev.scheduled ? 'scheduled' : 'running',
    fires: 0,
    lastFireAt: null,
    ended: false,
    startedAt: ev.at || null,
    lastSignalAt: ev.at || null,
    endedAt: null,
    exitCode: null,
    outputFile: null,
    why: 'start',
  };
}

/**
 * One event applied to one task → the same task, changed (null task: only a start makes one).
 * @param {BgTask | null} task
 * @param {BgEvent | null | undefined} ev
 * @param {string | null} [harness]
 * @returns {BgTask | null}
 */
export function reduce(task, ev, harness = null) {
  if (!ev) return task;
  if (!task) {
    if (ev.type !== 'start') return null;
    task = newTask(ev, harness);
    if (ev.alias) task.aliases.push(ev.alias);
    return task;
  }
  const why = `${ev.type}${/** @type {{ status?: string }} */ (ev).status ? `:${/** @type {{ status?: string }} */ (ev).status}` : ''}@${ev.seq ?? '?'}`;
  if (ev.alias && !task.aliases.includes(ev.alias)) task.aliases.push(ev.alias);
  if (ev.at) task.lastSignalAt = ev.at;
  if (/** @type {{ outputFile?: string | null }} */ (ev).outputFile) task.outputFile = /** @type {{ outputFile?: string | null }} */ (ev).outputFile;
  switch (ev.type) {
    case 'start':
      return task; // a second start of the same task: only its alias
    case 'alias':
    case 'progress':
      return task;
    case 'fire':
      task.fires += 1;
      task.lastFireAt = ev.at || task.lastFireAt;
      return task;
    case 'waiting':
      task.state = 'waiting';
      task.ended = false;
      task.endedAt = null;
      task.why = why;
      return task;
    case 'end':
      if (ev.weak && task.ended) return task;
      task.state = END_STATES.has(ev.status) ? ev.status : 'done';
      task.ended = true;
      task.endedAt = ev.at || null;
      task.exitCode = Number.isFinite(ev.exitCode) ? ev.exitCode : ev.weak ? task.exitCode : null;
      task.why = why + (ev.weak ? ':weak' : '');
      return task;
    case 'resume':
      task.state = 'running';
      task.ended = false;
      task.endedAt = null;
      task.exitCode = null;
      task.why = why;
      return task;
    default:
      return task;
  }
}

/**
 * Events → Map taskId → task, replayed in seq order (stable). Events of a task never started are dropped.
 * @param {BgEvent[] | null | undefined} events
 * @param {string | null} [harness]
 * @returns {Map<string, BgTask>}
 */
export function fold(events, harness = null) {
  /** @type {Array<[BgEvent, number]>} */
  const list = (events || []).map((e, i) => /** @type {[BgEvent, number]} */ ([e, i])).sort((a, b) => (a[0].seq ?? 0) - (b[0].seq ?? 0) || a[1] - b[1]);
  const tasks = new Map();
  for (const [ev] of list) {
    if (!ev || ev.taskId == null) continue;
    const t = reduce(tasks.get(ev.taskId) || null, ev, harness);
    if (t) tasks.set(ev.taskId, t);
  }
  return tasks;
}

/**
 * The state of a task with no end (rule 4 of the design, kept at the old cards' parity for e2):
 * running while the session lives (and its last sign of life is younger than liveMs) or something of it moved within
 * staleMs; a waiting one: while the session lives (waitLiveMs) or it moved within staleMs; else stopped.
 * policy: { live, now, movedAt (ms of the last sign of life, null = none), liveMs, waitLiveMs, staleMs, liveWithoutSign }
 * → the task with state running | waiting | stopped (an ended task is returned as it is).
 * @param {BgTask | null} task
 * @param {BgSettlePolicy} [policy]
 * @returns {BgTask | null}
 */
export function settle(task, { live = false, now = Date.now(), movedAt = null, liveMs = Infinity, waitLiveMs = Infinity, staleMs = 10 * 60_000, liveWithoutSign = true, quietLive = 'stopped' } = {}) {
  if (!task || task.ended || task.state === 'scheduled') return task; // a cron job: its adapter decides (no "quiet")
  const moved = Number.isFinite(movedAt) ? now - movedAt : Infinity;
  const quiet = (limit) => movedAt == null || moved < limit;
  const alive = task.state === 'waiting' ? (live && quiet(waitLiveMs)) || moved < staleMs : (live && moved < liveMs) || moved < staleMs || (live && movedAt == null && liveWithoutSign);
  if (!alive) {
    // e3 (rule 4, D6): a live session whose task has been quiet too long – nobody knows (quietLive 'unknown'); a dead one: stopped
    task.state = live && quietLive === 'unknown' ? 'unknown' : 'stopped';
    task.why += ':quiet';
  }
  return task;
}
