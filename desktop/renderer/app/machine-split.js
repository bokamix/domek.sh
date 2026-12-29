// 260: several computers in one app – which part of window.ccs belongs to which computer. The one list of the split:
// web-api.js sends by it, domek serve forwards by it (src/server/forward.js), the tests fail when a method is on none.
//  - HOME: always the main computer (the one the page comes from) or this device: the list of computers, the app's own
//    updates and logs, connecting a phone, Web Push, Learn
//  - THERE: the computer chosen in the switcher – projects, sessions, terminals, files, its agents and its settings.
//    Only these are ever forwarded; a new method that is not here stays on the main computer.
//  - PAGE: no computer at all (the page itself, or built on the methods above)
// Only the desktop app has them (its page on another computer: far-link.js):
//  - DEVICE: this device's window, whatever computer it works on
//  - WATCH: the main computer's number in the Dock, notch and notifications – fed by main-watch.js, not by a page that
//    shows another computer
//  - HIDDEN: a path or a program of this computer – not there while the page works on another one (a file is picked by the
//    page and sent as bytes: uploadFile; a folder is searched for over there)
// A classic script like tab-scope.js: the page gets window.zbSplit, Node reads it with node:vm.
(function (root) {
  const words = (s) => s.trim().split(/\s+/);
  const HOME = words(`
    otherInboxes computers computerStatus computerAdd computerRename computerRemove
    updateStatus whatsNew dismissUpdate runUpdate restartApp stopOldProcesses setUpdateMode dismissAutoFailure
    pairingInfo enableTailscaleServe serveDevices serveRevoke serveRotateToken
    webpushStatus webpushSubscribe webpushUnsubscribe webpushTest webPush
    diagStatus diagReport diagExport diagOpenFolder bugReport bugReportUrl bugSaveDiagnostics bugSend
    learnState learnMark
  `);
  const THERE = words(`
    initial snapshot project run runNow setEnabled formOptions preview saveTask newAutomation deleteTask taskFiles deleteTaskFile
    cloneForm cloneSchedule pendingInfo approveProject journalUpdate prReviews journalTimeline journalTimelineAll journalBackfill
    setMainAgent reviewStart reviewAct deleteRun acceptNote renameSession stopRun copyResume rescan commandInfo defaultCommand
    saveProject hideProject unhideProject configLocation moveConfig chatOptions sessionAgents active setUnreadMark usage stats
    inbox inboxIO answerInput markOutputSeen dismissMissing paidApiDecide catchup catchupAi
    chatStart chatSend chatEvents chatDecide chatStop chatEnd termDecide externalSession externalContinue subagentThread
    assistantOpen assistantDrafts assistantChats assistantDraftApprove assistantDraftEdit assistantDraftReject
    assistantPings assistantPingReply assistantPingDismiss assistantStale assistantStaleSnooze assistantStaleReply assistantStaleEnd
    messageLog messageLogRemove messageReport overview
    listDir listAllFiles searchFiles readFile writeFile newFile newFolder moveEntry entryInfo deleteEntry gitStatus gitDiff gitStage gitUnstage gitRevert revealFile revealOutput linkedFile
    listHomeDirs searchDirs suggestedProjects createFolder
    agents agentsCheck hermesSubagents setHermesSubagents sessionSettings setSessionSettings
    contextStatus contextPlan contextApply contextUndo
    ntfySettings setNtfySettings ntfyTest telegramSettings setTelegramSettings telegramPair telegramUnpair telegramTest serveAddresses
    dictationStatus dictationSettings dictationDownload dictationCancel dictationDelete
    answerUpload uploadFile outputPreview outputOpen fileUrl openFile downloadFile linkedUrl linkedDownload dictationTranscribe
    fileData linkedData
    ptyOpen ptyAttach ptyDetach ptyWrite ptyWriteAck ptyResize ptyMessages ptySubagent ptyWatch ptyReply ptyAnswer ptyKill
    onPtyData onPtyExit onPtyReady onPtyReset onChanged pushLive onConn connected reconnectNow offline
  `);
  const PAGE = words('copyText rendered onShell onOldServer dictationLive machineState onMachine');
  const DEVICE = words('setTheme onAction onCloseTab notch setNotch onNotchChanged');
  const WATCH = words('setBadge notify notchData onNotchTick');
  const HIDDEN = words('pickFolder linkedOpen linkedReveal termFileData termImageData pickTaskFiles taskFileData pickAttachments attachData projectFileData startDaemon');
  const home = new Set(HOME);
  const there = new Set(THERE);
  // where the bytes of a picked file go: a chat, a terminal, an automation's files, a folder of the project (261)
  const uploadRoute = (kind) => ({ task: 'files/task', project: 'files/project' })[kind] || 'files/upload';
  const uploadQuery = (kind, dir, ref, file, opts) =>
    new URLSearchParams({ dir, [{ task: 'task', term: 'term', project: 'folder' }[kind] || 'chat']: ref, name: file.name || 'file', ...(kind === 'project' && opts?.keepBoth ? { both: '1' } : {}) });
  const v = { uploadRoute, uploadQuery, HOME, THERE, PAGE, DEVICE, WATCH, HIDDEN, isHome: (name) => home.has(name), isThere: (name) => there.has(name) };
  if (typeof module === 'object' && module.exports) module.exports = v;
  root.zbSplit = v;
})(typeof window !== 'undefined' ? window : globalThis);
