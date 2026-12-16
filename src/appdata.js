// Plain-JSON snapshots and actions for the app UI (desktop window and `domek serve` in a browser), built from the
// same modules as the TUI (no Electron here, so it can be tested with node --test). Dates are ISO strings, labels
// are preformatted like in the TUI.
//
// Facade re-exporting the modular domain slices under `src/appdata/`.

export {
  isAssistantDir,
  homeKey,
  HOME_LABEL,
  isKnown,
  canApprove,
  snapshotPending,
  engineOf,
  validRunId,
  findRun,
  parseEtime,
  pidBelongsToRun,
  liveSessionPrompt,
  shellLaunch,
} from './appdata/guards.js';

export {
  runSource,
  runSummary,
  missingRunHint,
  runView,
  deleteHistoryEntry,
  acceptNote,
  renameSessionFor,
  resumeCommandFor,
  stopRunning,
  focusRunText,
} from './appdata/runs.js';

export {
  journalUpdateNow,
  journalBackfillFor,
  journalTimelineFor,
  timelineSources,
  journalTimelineAllFor,
  setMainAgentFor,
  reviewStartFor,
  reviewActFor,
} from './appdata/review.js';

export {
  usageFor,
  snapshot,
  pendingInfo,
  approveProject,
  projectView,
  rescan,
  commandInfo,
  defaultProjectCommand,
  saveProject,
  projectConfigLocation,
  moveProjectConfig,
  hideProject,
  unhideProject,
} from './appdata/projects.js';

export {
  runNow,
  toggleEnabled,
  FORM_OPTIONS,
  previewSchedule,
  taskForm,
  ioFromForm,
  cloneForm,
  cloneTask,
  saveTask,
  deleteTask,
} from './appdata/tasks.js';

export {
  sessionSpec,
  helperSessionPlan,
  customSessionPlan,
  externalSessionPlan,
  branchSessionPlan,
  continueSessionPlan,
  sessionAgentInfo,
  sessionMessages,
  sessionSubagent,
  subagentThreadFor,
  chatStartFor,
  chatSendFor,
  chatEventsFor,
  runDecideFor,
  chatDecideFor,
  termDecideFor,
  chatStopFor,
  chatEndFor,
  externalSessionFor,
  externalContinueFor,
  CHAT_OPTIONS,
  sleepingEntries,
} from './appdata/sessions.js';

export {
  startSession,
  finishSession,
  continueSession,
  wakePlan,
  sleepSession,
  wakeSession,
  sleepExpired,
  takeOverPlan,
  stopOrphan,
  registerPtyHost,
  hostState,
} from './sessions/session.js';

export {
  assistantOpenFor,
  assistantDraftsFor,
  assistantDraftApproveFor,
  assistantDraftEditFor,
  assistantDraftRejectFor,
  ASSISTANT_SHOW,
  assistantChatsView,
  assistantChatsFor,
} from './appdata/assistant.js';
export { assistantCall } from './appdata/assistant-live.js';

export {
  activeView,
  setUnreadMarkFor,
  inboxView,
  homeSignature,
  agentsCheck,
  INBOX_ACTION,
  inboxCounts,
} from './appdata/inbox.js';

export { messageLogView } from './appdata/messages.js';
export { prReviewsFor } from './sessions/pr-review.js';
