// domek.sh desktop – Electron main process. Uses the same modules as the domek TUI (../src), no logic of its own:
// a Hub runs the schedules while the window is open (the per-project lock decides who fires), and the background
// daemon is started exactly like `domek` does, so schedules keep running after the app is closed.
import { app, BrowserWindow, ipcMain, nativeTheme, dialog, clipboard, shell, Menu, Notification, Tray, nativeImage, screen } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hub } from '../src/core/hub.js';
import { turnOffAutoEndOnce } from '../src/core/config.js';
import { ensureDaemon, daemonPid, ensureServe, stopDaemon, stopAutoServe } from '../src/server/daemon.js';
import { watchCode, recordProcess, runningProcesses, codeStale, diskStamp, startStamp } from '../src/server/codestamp.js';
import { startAutoUpdates } from '../src/server/auto-update.js';
import { updateActions } from '../src/server/update-actions.js';
import { whatsNew } from '../src/core/whats-new.js';
import * as data from './data.js';
import { hybridAssistantHost } from '../src/appdata/assistant-live.js';
import * as term from './terminal.js';
import { envVar, APP_NAME, LEGACY_APP_NAMES } from '../src/core/brand.js';
import { createRemoteTerms, annotateRemote } from '../src/sessions/remote-terms.js';
import { createFar } from './far.js';
import { createFarInbox } from '../src/server/far-inbox.js';
import { computersApi, startRenewals } from '../src/server/computers.js';
import * as diag from '../src/server/diag.js';
import { createInboxEvents } from '../src/notify/inbox-events.js';
import { createPings, pingsPath } from '../src/notify/pings.js';
import { createStale, staleRows, endOnHost } from '../src/notify/stale.js';
import { watchShell, shellDirs } from '../src/sessions/shell-watch.js';
import { watchDrafts } from '../src/sessions/assistant-watch.js';
import { startExternalLive } from '../src/sessions/external-live.js';
import { messageLogRemove, messageReport } from '../src/sessions/message-track.js';
import { notchController } from './notch-window.js';
import { asksModelStats } from '../src/notify/asks-model.js';
import { isSmokeMode, initSmokeUserData, attachSmokeTest } from './smoke.js';

const SMOKE = isSmokeMode();

// local diagnostic logs (~/.domek/logs): crashes, IPC errors and timings, memory, the renderer's reports
if (!SMOKE) diag.initDiag({ proc: 'desktop-main', memory: true });
// IPC methods that are slow by nature (other programs, dialogs, the network) – "slow" only past 10 s
const IPC_SLOW_BY_NATURE = /^far:|^ccs:(runUpdate|stopOldProcesses|updateStatus|hermesSubagents|setHermesSubagents|agents|reviewStart|prReviews|journalUpdate|journalTimeline|journalTimelineAll|journalBackfill|pickFolder|diagExport|bugReport|bugSaveDiagnostics|bugSend|outputOpen|startDaemon|rescan|computerStatus|computerAdd|computerRemove)$/;

// when `domek serve` hosts the shared sessions, the app's terminals live there (the same PTY as `domek claude` and
// the phone); without it the app keeps its own PTYs as before
const remote = createRemoteTerms();
/** Where a downloaded file goes: asked in the system's dialog → a path, or null. */
async function askSave(name) {
  if (envVar('APP_SAVE')) return path.join(envVar('APP_SAVE'), name); // scripted tests: no dialog
  const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), name) });
  return (!r.canceled && r.filePath) || null;
}
// 260 e3: the window works on another computer – its calls, files and terminals go through here
const far = createFar({ saveDialog: askSave, openPath: (file) => (SMOKE || envVar('APP_SAVE') ? '' : shell.openPath(file)) });

const { snapshot, projectView, runView, runNow, toggleEnabled } = data;

const here = path.dirname(fileURLToPath(import.meta.url));

// the app was renamed (Zeno Bot, cc-scheduler before it) – Electron keeps its own data (window size, theme) in a
// folder named after the app: move the newest old one once, so nothing is lost.
app.setName(APP_NAME);
if (SMOKE) {
  initSmokeUserData(app);
} else {
  try {
    const userData = path.join(app.getPath('appData'), APP_NAME);
    if (!fs.existsSync(userData)) {
      const old = LEGACY_APP_NAMES.map((n) => path.join(app.getPath('appData'), n)).find((p) => fs.existsSync(p));
      if (old) fs.renameSync(old, userData);
    }
    app.setPath('userData', userData);
  } catch {}
}
const DOMEK_BIN = path.resolve(here, '..', 'bin', 'domek.js'); // the CLI
const SHOT = envVar('APP_SCREENSHOT') || null; // test/demo: render, save a PNG, quit
let select = null;
try {
  select = envVar('APP_SELECT') ? JSON.parse(envVar('APP_SELECT')) : null;
} catch {}

/** A node binary from PATH (the daemon outlives the app, so it should not depend on Electron), or null. */
function findNode() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, 'node');
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return null;
}

/** Same function as `domek`. process.execPath is Electron here: prefer node from PATH, else Electron in node mode. */
function startDaemon({ force = false } = {}) {
  const node = findNode();
  try {
    return node ? ensureDaemon(DOMEK_BIN, { execPath: node, force }) : ensureDaemon(DOMEK_BIN, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, force });
  } catch {
    return null;
  }
}

/** the sessions of the app live in domek serve – start one (127.0.0.1 + token) when none runs yet. */
function startServe() {
  const node = findNode();
  try {
    return node ? ensureServe(DOMEK_BIN, { execPath: node }) : ensureServe(DOMEK_BIN, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  } catch {
    return null;
  }
}

let hub = null;
let win = null;
let tray = null;
let appQuitting = false;
let trayState = { inbox: 0, working: 0 };
let farInbox = null; // 260 e4: what waits on the other computers
let notch = null; // 192: the notch overlay (desktop/notch-window.js), made in app.whenReady

const winStateFile = () => path.join(app.getPath('userData'), 'window-state.json');
function loadWinState() {
  try {
    const s = JSON.parse(fs.readFileSync(winStateFile(), 'utf8'));
    if (!s || typeof s.width !== 'number' || typeof s.height !== 'number') return null;
    const width = Math.max(980, Math.min(3840, Math.round(s.width)));
    const height = Math.max(600, Math.min(2160, Math.round(s.height)));
    const out = { width, height, maximized: !!s.maximized };
    if (typeof s.x === 'number' && typeof s.y === 'number') {
      const visible = screen.getAllDisplays().some((d) => {
        const b = d.workArea;
        return s.x + 80 >= b.x && s.x < b.x + b.width - 80 && s.y >= b.y && s.y < b.y + b.height - 60;
      });
      if (visible) {
        out.x = Math.round(s.x);
        out.y = Math.round(s.y);
      }
    }
    return out;
  } catch {
    return null;
  }
}
function saveWinState() {
  if (!win || win.isDestroyed() || SHOT || SMOKE) return;
  try {
    const maximized = win.isMaximized();
    const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
    fs.writeFileSync(winStateFile(), JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height, maximized }));
  } catch {}
}

const liveNotifs = new Set(); // OS notifications not clicked / closed yet
function showWindow(action) {
  if (!win || win.isDestroyed()) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (action) win.webContents.send('ccs:action', action);
}

function updateTray() {
  if (!tray || tray.isDestroyed()) return;
  const { inbox, working } = trayState;
  const parts = [];
  if (inbox > 0) parts.push(`${inbox} waiting`);
  if (working > 0) parts.push(`${working} working`);
  tray.setToolTip(parts.length ? `${APP_NAME} — ${parts.join(' · ')}` : APP_NAME);
  if (process.platform === 'darwin') {
    tray.setTitle(inbox > 0 ? ` ${inbox}` : '');
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: parts.length ? `${APP_NAME} (${parts.join(', ')})` : `${APP_NAME} — All quiet`, enabled: false },
      { type: 'separator' },
      { label: inbox > 0 ? `Open Inbox (${inbox})` : 'Open Inbox', click: () => showWindow({ focusTag: 'inbox' }) }, // the main computer's (260)
      { label: 'Command Palette…', accelerator: 'CommandOrControl+K', click: () => showWindow('palette') },
      { label: 'New Session…', click: () => showWindow('new-session') },
      { label: 'Settings…', accelerator: 'CommandOrControl+,', click: () => showWindow('settings') },
      // 192: the notch overlay on / off – the same setting as Settings → General → Notch (both follow each other)
      ...(process.platform === 'darwin' && notch?.state().supported
        ? [{ type: 'separator' }, { label: 'Show Notch', type: 'checkbox', checked: !!notch.state().enabled, click: (item) => notch?.setEnabled(item.checked) }]
        : []),
      { type: 'separator' },
      { label: 'Show Window', click: () => showWindow() },
      { label: `Quit ${APP_NAME}`, accelerator: 'CommandOrControl+Q', click: () => ((appQuitting = true), app.quit()) },
    ]),
  );
}

function createTray() {
  if (SHOT || tray || !fs.existsSync(ICON)) return;
  try {
    // the bolder small master of the logo (tray.png 18 px + its Retina @2x copy), the app icon as a fallback
    const img = fs.existsSync(TRAY_ICON) ? nativeImage.createFromPath(TRAY_ICON) : nativeImage.createFromPath(ICON).resize({ width: 18, height: 18 });
    tray = new Tray(img);
    tray.on('click', () => {
      if (process.platform === 'darwin') return;
      showWindow();
    });
    tray.on('double-click', () => showWindow());
    updateTray();
  } catch {}
}

function installMenu() {
  if (SHOT) return;
  const isMac = process.platform === 'darwin';
  const send = (action) => () => showWindow(action);
  const template = [
    ...(isMac
      ? [
          {
            label: app.name || APP_NAME,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { label: 'Settings…', accelerator: 'Command+,', click: send('settings') },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { label: `Quit ${APP_NAME}`, accelerator: 'Command+Q', click: () => ((appQuitting = true), app.quit()) },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Session…', accelerator: 'CommandOrControl+T', click: send('new-session') },
        { label: 'Add Project Folder…', accelerator: 'CommandOrControl+O', click: send('add-folder') },
        { type: 'separator' },
        { label: 'Close Tab', accelerator: 'CommandOrControl+W', click: () => win?.webContents.send('ccs:closeTab') },
        { label: 'Reopen Closed Tab', accelerator: 'CommandOrControl+Shift+T', click: send('reopen-tab') },
        ...(!isMac ? [{ type: 'separator' }, { label: 'Settings…', accelerator: 'Control+,', click: send('settings') }, { role: 'quit' }] : []),
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Command Palette…', accelerator: 'CommandOrControl+K', click: send('palette') },
        { label: 'Quick Open File…', accelerator: 'CommandOrControl+P', click: send('quick-open') },
        { label: 'Open Inbox', accelerator: 'CommandOrControl+Shift+I', click: send('inbox') },
        // 230: the page catches the key itself (also in the terminal); a press reaching both counts once (decisions.js)
        { label: 'Decisions Waiting…', accelerator: isMac ? 'Command+D' : 'Alt+D', click: send('decisions') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
    // Help → Report a Bug… / Request a Feature… (the windows in the page; nothing is sent from here)
    { role: 'help', submenu: [{ label: 'Report a Bug…', click: send('report-bug') }, { label: 'Request a Feature…', click: send('request-feature') }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * "Restart" after an update: the daemon was stopped by the update (it still ran the old code) – wait until it is
 * gone, so the relaunched app starts a fresh one, then start this desktop/ folder again. The path stays the same
 * after an update from an archive (the folder is swapped in place), so `here` points at the new code.
 */
async function relaunch() {
  for (let i = 0; i < 30 && daemonPid(); i++) await new Promise((ok) => setTimeout(ok, 100));
  term.killAll();
  hub?.stop();
  app.relaunch({ args: [here] });
  app.exit(0);
}
/**
 * the code on disk is newer than this app runs – or than the daemon / serve it relies on run (one with a live
 * session waits for the user): the page shows "domek.sh was updated – Restart". Restart stops the old daemon / auto
 * serve (live sessions sleep and wake in the new one – 064) and relaunches the app, which starts fresh ones.
 */
function staleCode() {
  const own = codeStale();
  const others = runningProcesses().filter((r) => r.stale && r.pid !== process.pid && (r.kind === 'daemon' || r.kind === 'serve'));
  if (!own && !others.length) return null;
  const disk = diskStamp();
  return { version: own?.version || disk?.version || null, startedWith: startStamp().version, since: own?.since || null, old: [...(own ? ['app'] : []), ...others.map((r) => r.kind)] };
}
async function restartStale() {
  for (const r of runningProcesses()) {
    if (!r.stale) continue;
    if (r.kind === 'daemon' && r.pid === daemonPid()) stopDaemon();
    if (r.kind === 'serve') stopAutoServe();
  }
  await relaunch();
}
const updates = updateActions({ mode: 'app', restart: relaunch, staleInfo: staleCode, restartStale });

// ---------- the window only ever shows our own renderer ----------
const INDEX = path.join(here, 'renderer', 'index.html');
/** App icon (the domek.sh logo "Peek", desktop/scripts/make-icons.mjs); build/icon.icns is the same picture for a packaged macOS app. */
const ICON = path.join(here, 'build', 'icon.png');
const TRAY_ICON = path.join(here, 'build', 'tray.png');
const isOwnPage = (u) => {
  try {
    const url = new URL(String(u || ''));
    return url.protocol === 'file:' && fileURLToPath(url) === INDEX; // paths, not URL strings (escaping may differ)
  } catch {
    return false;
  }
};

/** IPC only from the top frame of our renderer – never from a page the window was navigated to, nor an iframe. */
function trusted(e) {
  const f = e.senderFrame;
  return !!f && !f.parent && isOwnPage(f.url) && !!win && e.sender === win.webContents;
}

// PTY sessions outlive the page: a reload / navigation / renderer crash only detaches it (the new page attaches
// again – it keeps the open terminal's id in localStorage); they end with the app, "End session" or the idle limit
function killSessionsOf(wcId) {
  if (hub) term.termHost(hub).detach(wcId);
  remote.detachAll(wcId);
  far.detach(wcId);
}

function lockDown(wc) {
  const id = wc.id;
  // links, dropped files, location.href = …: never leave index.html; http(s) links go to the browser
  wc.on('will-navigate', (ev, url) => {
    if (isOwnPage(url)) return;
    ev.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
  });
  wc.on('will-redirect', (ev, url) => {
    if (!isOwnPage(url)) ev.preventDefault();
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  wc.on('will-attach-webview', (ev) => ev.preventDefault());
  // a reload (also of our own page) starts a renderer without the old terminals – detach it from their PTYs
  // (Electron ≥ 25 puts the details on the event; older ones pass url, isInPlace, isMainFrame as arguments)
  wc.on('did-start-navigation', (details, ...legacy) => {
    const isMain = details && 'isMainFrame' in details ? details.isMainFrame : legacy[2];
    const sameDoc = details && 'isSameDocument' in details ? details.isSameDocument : legacy[1];
    if (isMain && !sameDoc) killSessionsOf(id);
  });
  wc.on('render-process-gone', (_e, details) => {
    diag.logEvent('error', 'renderer', `render process gone: ${details?.reason || 'unknown'}`, { ctx: { reason: details?.reason, exitCode: details?.exitCode }, immediate: true }); // 055
    killSessionsOf(id);
  });
  wc.on('unresponsive', () => diag.logWarn('renderer', 'window not responding')); // a long freeze of the page
  wc.on('destroyed', () => killSessionsOf(id));
}

// light / dark. The renderer keeps the choice (Settings → Appearance) and reports it; main.js remembers it in
// userData so the next window opens with the right background. CCS_APP_THEME (screenshots) forces one and wins.
const THEME_BG = { dark: '#0b0c0e', light: '#ffffff' };
const FORCED_THEME = ['dark', 'light'].includes(envVar('APP_THEME')) ? envVar('APP_THEME') : null;
const themeFile = () => path.join(app.getPath('userData'), 'theme.json');
function savedTheme() {
  try {
    const { theme, bg } = JSON.parse(fs.readFileSync(themeFile(), 'utf8'));
    return { theme: ['dark', 'light', 'auto'].includes(theme) ? theme : 'auto', bg: hexBg(bg) };
  } catch {
    return { theme: 'auto', bg: null };
  }
}
/** The background of a colour preset (250) – only a plain #rrggbb; null = the one of light / dark. */
function hexBg(v) {
  return typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : null;
}
function applyTheme({ theme, bg }) {
  nativeTheme.themeSource = FORCED_THEME || (theme === 'dark' || theme === 'light' ? theme : 'system');
  return (!FORCED_THEME && bg) || THEME_BG[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];
}

function createWindow() {
  const bg = applyTheme(savedTheme());
  const saved = SHOT || SMOKE ? null : loadWinState();
  win = new BrowserWindow({
    width: saved?.width || 1440,
    height: saved?.height || 900,
    ...(saved?.x != null && saved?.y != null ? { x: saved.x, y: saved.y } : {}),
    minWidth: 980,
    minHeight: 600,
    title: APP_NAME,
    icon: ICON,
    backgroundColor: bg,
    titleBarStyle: 'hiddenInset',
    show: (!SHOT && !SMOKE) || !!envVar('APP_SHOW'),
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (saved?.maximized) win.maximize();
  let saveTimer = null;
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveWinState, 400);
  };
  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);
  win.on('maximize', scheduleSave);
  win.on('unmaximize', scheduleSave);
  lockDown(win.webContents);
  // Explicit Electron permission handlers: allow audio-only microphone (Whisper dictation) & notifications only for
  // our own renderer file:// page; deny camera, geolocation and everything else by default.
  const ses = win.webContents.session;
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (!isOwnPage(details?.requestingUrl || wc?.getURL())) return callback(false);
    if (permission === 'media') {
      const types = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
      return callback(types.length === 0 || types.every((t) => t === 'audio'));
    }
    callback(permission === 'notifications' || permission === 'clipboard-sanitized-write');
  });
  ses.setPermissionCheckHandler((wc, permission, _requestingOrigin, details) => {
    if (!isOwnPage(details?.requestingUrl || wc?.getURL())) return false;
    if (permission === 'media') return !details?.mediaType || details.mediaType === 'audio';
    return permission === 'notifications' || permission === 'clipboard-sanitized-write';
  });
  // 231: a file with unsaved edits (the page's beforeunload) – ask, instead of a window that silently will not close
  win.webContents.on('will-prevent-unload', (e) => {
    const c = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['Discard changes', 'Cancel'], defaultId: 1, cancelId: 1, message: 'A file has unsaved changes', detail: 'Close anyway? The changes are lost.' });
    if (c === 0) e.preventDefault(); // preventDefault here = unload anyway
    else appQuitting = false; // the quit was called off: the red button hides the window again
  });
  // Cmd/Ctrl+W closes the window's current tab (021), not the app window (the default menu's Close Window)
  win.webContents.on('before-input-event', (e, input) => {
    const mod = process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta;
    if (input.type === 'keyDown' && mod && !input.alt && !input.shift && String(input.key).toLowerCase() === 'w') {
      e.preventDefault();
      win?.webContents.send('ccs:closeTab');
    }
  });
  win.loadFile(INDEX);
  // On macOS, clicking the red close button hides the window to Dock/Tray instead of quitting the app
  win.on('close', (e) => {
    saveWinState();
    if (process.platform === 'darwin' && !appQuitting && !SHOT && !SMOKE) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    term.killAll(); // closing the window ends its Claude sessions
    win = null;
  });
}

function wireIpc() {
  // every channel checks the sender first; an untrusted one gets an error (invoke) or nothing (send)
  // every call timed (p50/p95 per channel in ~/.domek/logs/summary.desktop-main.json, "slow" > 300 ms), errors logged
  const handle = (ch, fn) =>
    ipcMain.handle(ch, (e, ...args) => {
      if (!trusted(e)) throw new Error('not allowed');
      return diag.timed('ipc', ch.replace(/^ccs:/, ''), () => fn(e, ...args), IPC_SLOW_BY_NATURE.test(ch) ? { slowMs: 10_000 } : {});
    });
  const on = (ch, fn) =>
    ipcMain.on(ch, (e, ...args) => {
      if (trusted(e)) fn(e, ...args);
    });
  const known = (dir) => data.isKnown(hub, dir);
  const notKnown = { ok: false, error: 'unknown project' };
  /** Methods that act on a project: refused for folders that are not registered projects. */
  const onProject = (fn) => (e, dir, ...rest) => (known(dir) ? fn(e, dir, ...rest) : notKnown);
  // 168: the chat methods also take the Assistant's folder (a chat outside the projects, src/assistant.js)
  const onChat = (fn) => (e, dir, ...rest) => (known(dir) || data.isAssistantDir(dir) ? fn(e, dir, ...rest) : notKnown);
  // 173 e2: the automations and their runs also take the Assistant's folder (the Inbox's automations) – one spelling
  const onTask = (fn) => (e, dir, ...rest) => (known(dir) ? fn(e, dir, ...rest) : data.isAssistantDir(dir) ? fn(e, data.homeKey(), ...rest) : notKnown);

  handle('ccs:initial', () => ({ select, screenshot: !!SHOT }));
  handle('ccs:setTheme', (_e, mode, presetBg) => {
    const m = ['dark', 'light'].includes(mode) ? mode : 'auto';
    const next = { theme: m, bg: hexBg(presetBg) };
    win?.setBackgroundColor(applyTheme(next));
    const old = savedTheme();
    if (m !== old.theme || next.bg !== old.bg) {
      try {
        fs.writeFileSync(themeFile(), JSON.stringify(next.bg ? next : { theme: m }));
      } catch {}
    }
    return { ok: true, theme: m, dark: nativeTheme.shouldUseDarkColors };
  });
  handle('ccs:snapshot', () => ({ ...snapshot(hub), codeUpdate: updates.codeUpdate() })); // the "was updated" bar
  // "Start in background" in the top bar (035): the user starts the daemon that did not come up with the app
  handle('ccs:startDaemon', async () => {
    const pid = startDaemon({ force: true });
    if (!pid) return { ok: false, error: 'it did not start (CCS_NO_AUTO_DAEMON is set?)' };
    for (let i = 0; i < 30 && !daemonPid(); i++) await new Promise((ok) => setTimeout(ok, 100)); // its pid file
    hub.onChange?.();
    return daemonPid() ? { ok: true, pid: daemonPid() } : { ok: false, error: 'it exited right away – see ~/.domek/daemon.log' };
  });
  // history entries hosted by a live PTY of this app get live: <pty id> (● live, "Open terminal" = attach)
  handle('ccs:project', async (_e, dir) => annotateRemote(term.termHost(hub).annotateProject(projectView(hub, dir)), await remote.list()));
  handle('ccs:run', async (_e, dir, runId) => (known(dir) || data.isAssistantDir(dir) ? ((dir = known(dir) ? dir : data.homeKey()), annotateRemote(term.termHost(hub).annotateRun(dir, runView(dir, runId)), await remote.list(), dir)) : null));
  handle('ccs:runNow', onTask((_e, dir, id) => runNow(hub, dir, id)));
  handle('ccs:setEnabled', onTask((_e, dir, id, enabled) => toggleEnabled(hub, dir, id, !!enabled)));
  // task form
  handle('ccs:formOptions', () => data.FORM_OPTIONS);
  handle('ccs:preview', (_e, text) => data.previewSchedule(text));
  handle('ccs:saveTask', onTask((_e, dir, editId, values) => data.saveTask(hub, dir, editId, values || {})));
  // 234: the new-automation chat (ideas, save, describe, undo, run now) – src/automations/new-automation.js
  handle('ccs:newAutomation', onTask(async (_e, dir, op, arg) => (await import('../src/automations/new-automation.js')).automationChat(hub, dir, op, arg)));
  // opts.deleteFiles: also .domek/files/<id>/ (files pinned to the task – the page asks first)
  handle('ccs:deleteTask', onTask(async (_e, dir, id, opts) => {
    const r = data.deleteTask(hub, dir, id);
    if (r.ok && opts?.deleteFiles === true) (await import('../src/files/taskfiles.js')).removeTaskFiles(dir, id);
    return r;
  }));
  // Duplicate: both the source and the target (opts.toDir) must be registered projects
  handle('ccs:cloneForm', onProject((_e, dir, id) => data.cloneForm(hub, dir, id)));
  handle('ccs:cloneSchedule', onProject((_e, dir, id, opts) => (opts?.toDir == null || known(opts.toDir) ? data.cloneTask(hub, dir, id, opts || {}) : notKnown)));
  // history
  handle('ccs:journalUpdate', onProject((_e, dir) => data.journalUpdateNow(hub, dir)));
  handle('ccs:journalTimeline', onProject((_e, dir, opts) => data.journalTimelineFor(hub, dir, opts))); // 169
  handle('ccs:journalTimelineAll', (_e, opts) => data.journalTimelineAllFor(hub, opts)); // 173: the Inbox's timeline
  handle('ccs:journalBackfill', onProject((_e, dir, opts) => data.journalBackfillFor(hub, dir, opts))); // 169 e2: Build history
  // main agent + check domek
  handle('ccs:setMainAgent', onProject((_e, dir, agent) => data.setMainAgentFor(hub, dir, agent)));
  handle('ccs:prReviews', onProject((_e, dir, opts) => data.prReviewsFor(hub, dir, opts))); // 220
  handle('ccs:reviewStart', onProject((_e, dir) => data.reviewStartFor(hub, dir)));
  handle('ccs:reviewAct', onProject((_e, dir, proposalId, action) => data.reviewActFor(hub, dir, proposalId, action)));
  handle('ccs:deleteRun', onTask((_e, dir, runId) => data.deleteHistoryEntry(dir, runId)));
  handle('ccs:acceptNote', onTask((_e, dir, runId, undo) => data.acceptNote(hub, dir, runId, !!undo))); // 069 J
  // a session hosted by domek serve is renamed there (its live terminal's title too); else here
  handle('ccs:renameSession', onProject(async (_e, dir, ref, name) => (await remote.rename(dir, ref, name)) || term.termHost(hub).renameSession(dir, ref, name)));
  handle('ccs:stopRun', onTask((_e, dir, runId) => term.termHost(hub).stopRun(dir, runId))); // a kept terminal of this app ends here
  handle(
    'ccs:copyResume',
    onTask(async (_e, dir, runId) => {
      const r = data.resumeCommandFor(dir, runId);
      if (r.ok) await clipboard.writeText(r.command); // Electron 44+: Promise-based (await also works on the old sync API)
      return r;
    }),
  );
  handle('ccs:rescan', () => {
    const r = data.rescan(hub);
    hub.onChange?.(); // show "searching…" in the header right away
    return r;
  });
  // projects
  handle('ccs:commandInfo', (_e, cmd) => data.commandInfo(cmd));
  handle('ccs:defaultCommand', () => data.defaultProjectCommand());
  handle('ccs:saveProject', (_e, dir, cmd, opts) => (opts?.edit && !known(dir) ? notKnown : data.saveProject(hub, dir, cmd, opts || {})));
  handle('ccs:hideProject', (_e, dir) => data.hideProject(hub, dir));
  handle('ccs:configLocation', (_e, dir) => data.projectConfigLocation(hub, dir)); // 112 e2
  handle('ccs:moveConfig', (_e, dir, to) => data.moveProjectConfig(hub, dir, to));
  handle('ccs:unhideProject', (_e, dir) => data.unhideProject(hub, dir));
  handle('ccs:pendingInfo', (_e, dir) => data.pendingInfo(hub, dir));
  handle('ccs:approveProject', (_e, dir, sig) => data.approveProject(hub, dir, sig));
  handle('ccs:pickFolder', async () => {
    if (envVar('APP_PICK')) return envVar('APP_PICK'); // scripted screenshots: no native dialog
    const r = await dialog.showOpenDialog(win, { title: 'Add a folder with schedules', properties: ['openDirectory', 'createDirectory'], defaultPath: os.homedir() });
    return r.canceled ? null : r.filePaths[0];
  });
  // built-in terminal (src/terminal.js createTermHost) – a session is driven only by a page attached to it
  // (opened it, or attached again after a reload / from the history); the page is the viewer (its webContents id)
  const host = term.termHost(hub);
  const viewerOf = (e) => {
    const wc = e.sender;
    return { key: wc.id, send: (ch, ...args) => !wc.isDestroyed() && wc.send(ch, ...args) };
  };
  far.wire({ handle, on, viewerOf });
  // with a `domek serve` hosting shared sessions a new terminal opens there (unreachable → here, as before)
  handle('pty:open', async (e, dir, kind, ref, size) => {
    const v = viewerOf(e);
    const sz = size && typeof size === 'object' ? size : null;
    // an agent's installer / sign-in runs in this app's own PTY (this Mac, not a project's shared session)
    if (remote.available() && kind !== 'agent-install' && kind !== 'agent-login' && kind !== 'agent-connect') {
      const r = await remote.open(v.key, v.send, dir, kind, ref, sz);
      // unreachable, or a serve of one project (--dir) that does not know this one → the app's own PTY
      if (r.ok || !(r.unreachable || r.error === 'unknown project')) return r;
    }
    return host.open(v.key, v.send, dir, kind, ref, sz);
  });
  handle('pty:attach', async (e, id, size, from) => {
    const v = viewerOf(e);
    const sz = size && typeof size === 'object' ? size : null;
    const f = Number.isInteger(from) ? from : null;
    if (typeof id === 'string' && !host.terms.has(id) && remote.available()) return remote.attach(v.key, v.send, id, sz, f);
    return host.attach(v.key, v.send, id, sz, f);
  });
  const mine = (e, id) => remote.owns(e.sender.id, id);
  on('pty:write', (e, id, d, now) => (mine(e, id) ? remote.write(e.sender.id, id, d, now) : host.write(e.sender.id, id, d, now)));
  // a message from a send field: confirmed, with its key (a Retry is not typed twice) and logged – here or by the serve
  handle('pty:writeAck', (e, id, d, key, msg) =>
    mine(e, id) || !host.terms.has(id) ? remote.writeAck(e.sender.id, id, d, key, msg) : host.writeMsg(e.sender.id, id, d, { key: key ? `${key}:0` : null, msg }),
  );
  on('pty:resize', (e, id, cols, rows) => (mine(e, id) ? remote.resize(e.sender.id, id, cols, rows) : host.resize(e.sender.id, id, cols, rows)));
  on('pty:detach', (e, id) => (mine(e, id) ? remote.detach(e.sender.id, id) : host.detach(e.sender.id, id)));
  on('pty:kill', (e, id) => {
    if (mine(e, id)) return remote.kill(e.sender.id, id);
    // 166: a terminal of the serve this page is not attached to (any more – its connection was lost): attached, then ended
    if (typeof id === 'string' && !host.terms.has(id) && remote.available()) {
      const v = viewerOf(e);
      return void remote.end(v.key, v.send, id).catch(() => {});
    }
    host.kill(e.sender.id, id);
  });
  handle('pty:messages', (e, id, since, sent) => (mine(e, id) ? remote.messages(e.sender.id, id, since, sent) : host.messages(e.sender.id, id, since, sent)));
  handle('pty:subagent', (e, id, agentId) => (mine(e, id) ? remote.subagent(e.sender.id, id, agentId) : host.subagent(e.sender.id, id, agentId)));
  // the page shows this terminal now; the Inbox's reply / answer to a question (a session of this app or of the serve)
  on('pty:watch', (e, id) => (mine(e, id) ? remote.watch(e.sender.id, id) : host.watch(e.sender.id, id)));
  const inboxCall = async (t, id, a, b) => {
    if (typeof id === 'string' && host.terms.has(id)) return t === 'pty:reply' ? host.reply(id, a, b) : host.answer(id, a, b);
    return (await remote.call(t, [id, a, b])) || (remote.available() ? { ok: false, error: 'domek serve did not answer – try again' } : { ok: false, gone: true, error: 'this session has ended' });
  };
  handle('pty:reply', (_e, id, text, o) => inboxCall('pty:reply', id, text, o));
  // 223: the Assistant's conversation as a live session – in `domek serve` when one runs (shared with the phone), else here
  const asstHost = (v = null) => hybridAssistantHost({ host, remote, viewer: v, reply: (id, text, o) => inboxCall('pty:reply', id, text, o) });
  const asst = (op, dir, id, ...rest) => data.assistantCall(hub, asstHost(), op, dir, id, ...rest);
  // the log of messages sent to agents (src/sessions/message-log.js) – the same files as serve's
  handle('ccs:messageLog', (_e, opts) => data.messageLogView(hub, opts));
  handle('ccs:messageLogRemove', (_e, id) => messageLogRemove(id));
  handle('ccs:messageReport', (_e, items) => messageReport(items, (dir) => known(dir) || data.isAssistantDir(dir)));
  handle('pty:answer', (_e, id, qid, answers) => inboxCall('pty:answer', id, qid, answers));
  handle('ccs:sessionAgents', (_e, dir) => data.sessionAgentInfo(hub, dir));
  // the left column (021): live windows of all projects + the Inbox (approvals waiting for the user)
  // Inbox events → notification channels (src/inbox-events.js): fed by the page's active call, read back by it
  const inboxEvents = createInboxEvents();
  // 210: the Assistant's pings – fed with the same Inbox, answered with the same calls as the Inbox's buttons
  const inboxItems = async () => data.inboxView(hub, [...host.terms.list(), ...(await remote.list())]).items;
  const pings = createPings({
    host: 'app',
    getItem: async (key) => (await inboxItems()).find((i) => i.key === key) || null,
    deps: {
      termDecide: (key, rid, d) => data.termDecideFor(hub, key, rid, d),
      chatDecide: (dir, chatId, rid, d) => (hub.dirs().includes(dir) || data.isAssistantDir(dir) ? data.chatDecideFor(hub, dir, chatId, rid, d) : { ok: false, error: 'unknown project' }),
      ptyAnswer: (id, qid, answers) => inboxCall('pty:answer', id, qid, answers),
      ptyReply: (id, text, o) => inboxCall('pty:reply', id, text, o),
      answerInput: async (runId, rid, a) => (await import('../src/mcp/io-api.js')).answerInput(hub, runId, rid, a),
    },
    onChange: () => hub?.onChange?.(),
  });
  const onInbox = (items) => {
    inboxEvents.observe(items);
    pings.observe(items);
  };
  handle('ccs:assistantPings', (_e, opts) => pings.list(opts));
  handle('ccs:assistantPingReply', (_e, opts) => pings.reply(opts));
  handle('ccs:assistantPingDismiss', (_e, id) => pings.dismiss(id));
  // 228: the sessions left alone – this app's terminals and the serve's (its catch-up data over the local socket)
  const staleDetail = async (ids) => {
    const c = await import('../src/sessions/catchup.js');
    const mineIds = ids.filter((id) => host.terms.has(id));
    const theirs = ids.filter((id) => !host.terms.has(id));
    const r = theirs.length ? await remote.call('pty:catchup', [theirs]) : null;
    return [...(await c.termDetails(host, mineIds)), ...(Array.isArray(r?.details) ? r.details : [])];
  };
  const stale = createStale({
    host: 'app',
    collect: async () => {
      const c = await import('../src/sessions/catchup.js');
      return staleRows(await c.buildCatchup({ hub, liveTerms: [...host.terms.list(), ...(await remote.list())], detail: staleDetail }));
    },
    deps: {
      ptyReply: (id, text, o) => inboxCall('pty:reply', id, text, o),
      // End session: here, or on the serve like pty:kill of a terminal the page is not attached to (166)
      end: async (t) => (host.terms.has(t.pty) || !remote.available() ? endOnHost(host, t) : remote.end('assistant-stale', () => {}, t.pty)),
    },
    onChange: () => hub?.onChange?.(),
  });
  stale.start(); // 228 e2: the panel's briefing shows the items – look every 10 minutes
  handle('ccs:assistantStale', (_e, opts) => stale.list(opts));
  handle('ccs:assistantStaleSnooze', (_e, o) => stale.snooze(o));
  handle('ccs:assistantStaleReply', (_e, o) => stale.reply(o));
  handle('ccs:assistantStaleEnd', (_e, o) => stale.end(o));
  handle('ccs:active', async (e, opts) => {
    const o = opts && typeof opts === 'object' ? opts : {};
    const v = data.activeView(hub, [...host.terms.list(), ...(await remote.list())], new Date(), { ...o, onInbox });
    return { ...v, inboxEvents: inboxEvents.since(o.inboxSince, o.inboxBoot) };
  });
  // 260 e4: from the serve on this computer when one runs (it looks at the other computers already), else asked from here
  farInbox = createFarInbox({
    inboxEvents,
    onChange: () => hub?.onChange?.(),
    adopt: async () => (await remote.call('far:inbox', []))?.list || null,
    own: async () => {
      const box = data.inboxView(hub, [...host.terms.list(), ...(await remote.list())]);
      return { items: box.items, drafts: box.assistantDrafts, stale: (await stale.list({ scan: false })).items };
    },
  });
  handle('ccs:otherInboxes', (_e, o) => farInbox.view(o));
  // 183: the same file as serve's · 248: read also ends "waiting" of a finished turn – here or in the serve that has it
  handle('ccs:setUnreadMark', async (_e, key, on) => {
    const r = data.setUnreadMarkFor(key, on);
    if (!r.ok || on || host.markRead(key)) return r;
    const there = (await remote.list()).some((t) => t.waiting && !t.waiting.asks && (key === `term:${t.id}` || key === `${t.dir}\n${t.runId}`));
    if (there && !(await remote.call('pty:read', [key]))?.ok) return { ok: false, error: 'domek serve did not answer – try again' };
    return r;
  });
  handle('ccs:usage', (_e, opts) => data.usageFor(opts)); // 184: tokens and cost – the same summary as serve's
  handle('ccs:stats', (_e, opts) => data.statsFor(opts)); // 246: Stats – usage and work hygiene (the same as serve's)
  handle('ccs:inbox', async () => data.inboxView(hub, [...host.terms.list(), ...(await remote.list())]));
  // declared inputs / outputs (028, src/io-api.js – the same as domek serve): answers, uploads, seen, outputs
  const ioApi = () => import('../src/mcp/io-api.js');
  handle('ccs:answerInput', async (_e, runId, rid, answer) => (await ioApi()).answerInput(hub, runId, rid, answer));
  handle('ccs:answerUpload', async (_e, runId, rid, name, bytes, text) => (await ioApi()).uploadAnswer(hub, runId, rid, name, bytes ? Buffer.from(bytes) : null, text));
  handle('ccs:markOutputSeen', async (_e, runId, name) => (await ioApi()).markOutputSeen(hub, runId, name));
  handle('ccs:paidApiDecide', async (_e, dir, allow) => (hub.dirs().includes(dir) || data.isAssistantDir(dir) ? (await import('../src/core/billing.js')).decidePaidApi(hub.dirs().includes(dir) ? dir : data.homeKey(), allow === true) : { ok: false, error: 'unknown project' })); // 093 · 174: + the Inbox's automations
  handle('ccs:dismissMissing', async (_e, runId, name) => (await ioApi()).dismissMissing(hub, runId, name));
  // preview: images as data: URLs (the window's CSP allows data: images), text as text, PDF / other files open outside
  handle('ccs:outputPreview', async (_e, runId, name) => {
    const f = (await ioApi()).outputDownload(hub, runId, name);
    if (!f.ok) return f;
    const base = { ok: true, kind: f.kind, name: f.name, size: f.size };
    if (f.kind === 'image' && f.size <= 15 * 1024 * 1024) return { ...base, src: `data:${f.mime};base64,${fs.readFileSync(f.path).toString('base64')}` };
    if (f.kind === 'text') return { ...base, text: fs.readFileSync(f.path, 'utf8').slice(0, 200 * 1024) };
    return base;
  });
  handle('ccs:outputOpen', async (_e, runId, name, how) => {
    const f = (await ioApi()).outputDownload(hub, runId, name);
    if (!f.ok) return f;
    if (how === 'reveal') {
      shell.showItemInFolder(f.path);
      return { ok: true };
    }
    if (how === 'save') {
      const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), f.name) });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      fs.copyFileSync(f.path, r.filePath);
      return { ok: true, path: r.filePath };
    }
    // open with the system app – only kinds that are safe to open (raster images, PDF, plain text)
    if (f.kind === 'file') return { ok: false, error: 'download it instead' };
    const err = await shell.openPath(f.path);
    return err ? { ok: false, error: err } : { ok: true };
  });
  // chat sessions (src/chat.js) – the same as the domek serve API
  handle('ccs:chatOptions', () => data.CHAT_OPTIONS);
  handle('ccs:chatStart', onProject((_e, dir, opts) => data.chatStartFor(hub, dir, opts)));
  handle('ccs:chatSend', onChat((_e, dir, chatId, text) => asst('send', dir, chatId, text) || data.chatSendFor(hub, dir, chatId, text)));
  handle('ccs:chatEvents', onChat((_e, dir, chatId, since) => asst('events', dir, chatId, since) || data.chatEventsFor(dir, chatId, since)));
  handle('ccs:chatDecide', onChat((_e, dir, chatId, requestId, decision) => asst('decide', dir, chatId, requestId, decision) || data.chatDecideFor(hub, dir, chatId, requestId, decision)));
  handle('ccs:termDecide', (_e, key, requestId, decision) => data.termDecideFor(hub, key, requestId, decision));
  handle('ccs:chatStop', onChat((_e, dir, chatId) => asst('stop', dir, chatId) || data.chatStopFor(hub, dir, chatId)));
  handle('ccs:chatEnd', onChat((_e, dir, chatId) => asst('end', dir, chatId) || data.chatEndFor(hub, dir, chatId)));
  // 168: the Assistant – open (→ { dir, chatId } for the chat view), its drafts and Send / Edit / Cancel
  handle('ccs:assistantOpen', (e, opts) => data.assistantOpenFor(hub, opts, asstHost(viewerOf(e))));
  handle('ccs:assistantDrafts', (_e, opts) => data.assistantDraftsFor(opts, { terminal: true }));
  handle('ccs:assistantChats', async (_e, opts) => data.assistantChatsFor(opts, [...host.terms.list(), ...(await remote.list())])); // 170
  handle('ccs:assistantDraftApprove', (_e, id, edits) => data.assistantDraftApproveFor(hub, id, edits));
  handle('ccs:assistantDraftEdit', (_e, id, edits) => data.assistantDraftEditFor(hub, id, edits));
  handle('ccs:assistantDraftReject', (_e, id) => data.assistantDraftRejectFor(hub, id));
  // sessions of the folder started outside domek (src/external.js)
  handle('ccs:externalSession', onProject((_e, dir, agent, id, since) => data.externalSessionFor(dir, agent, id, since)));
  handle('ccs:subagentThread', onChat((_e, dir, kind, ref, agentId) => data.subagentThreadFor(dir, kind, ref, agentId)));
  handle('ccs:externalContinue', onProject((_e, dir, agent, id, text, opts) => data.externalContinueFor(hub, dir, agent, id, text, opts)));
  // "Update available" badge (src/update-actions.js – the same as domek serve)
  handle('ccs:updateStatus', () => updates.updateStatus());
  handle('ccs:whatsNew', () => whatsNew({ runs: startStamp().version })); // 176: CHANGELOG.md of this copy
  handle('ccs:dismissUpdate', (_e, version) => updates.dismissUpdate(version));
  handle('ccs:runUpdate', () => updates.runUpdate());
  handle('ccs:restartApp', () => updates.restartApp());
  handle('ccs:stopOldProcesses', () => updates.stopOldProcesses()); // 122
  handle('ccs:setUpdateMode', (_e, mode) => updates.setUpdateMode(mode));
  handle('ccs:dismissAutoFailure', () => updates.dismissAutoFailure());
  // automatic updates: this app's terminals and runs count as work (the daemon updates only when nothing works)
  if (!SMOKE) startAutoUpdates({ tick: false, activity: () => ({ busy: hub?.busy?.(), sessions: host.terms.list() }) });
  handle('ccs:rendered', async () => {
    if (!SHOT || !win) return;
    await new Promise((ok) => setTimeout(ok, 400));
    const img = await win.webContents.capturePage();
    fs.mkdirSync(path.dirname(SHOT), { recursive: true });
    fs.writeFileSync(SHOT, img.toPNG());
    process.stdout.write(`screenshot: ${SHOT} (${img.getSize().width}x${img.getSize().height})\n`);
    app.quit();
  });
  // Files / Changes panel (src/files.js), inside the project (realpath), as in domek serve.
  // Images/PDF: ccs:fileData (a data: URL, up to 20 MB). Other files are never opened by the app itself:
  // ccs:openFile opens only documents, pictures, media (files.js opensSafely – shell.openPath would run a .command/.app),
  // ccs:revealFile shows any file in Finder/Explorer.
  const files = () => import('../src/files/files.js');
  const NOT_OPENED = 'this type of file is not opened from here – use "Show in folder"';
  handle('ccs:listDir', onProject(async (_e, dir, rel) => (await files()).listDir(dir, rel)));
  handle('ccs:listAllFiles', onProject(async (_e, dir) => (await files()).listAllFiles(dir)));
  handle('ccs:searchFiles', onProject(async (_e, dir, q) => (await import('../src/files/find.js')).searchFiles(dir, q))); // 261 e3
  handle('ccs:readFile', onProject(async (_e, dir, rel, opts) => (await files()).readFile(dir, rel, opts)));
  handle('ccs:writeFile', onProject(async (_e, dir, rel, text, opts) => (await import('../src/files/write.js')).writeFile(dir, rel, text, opts))); // 231
  // 261 e2: new file / folder, rename, move, delete – to the Trash; an upload into a folder
  void import('../src/files/trash.js').then((t) => t.useTrash((p) => shell.trashItem(p)));
  for (const m of ['newFile', 'newFolder', 'moveEntry', 'entryInfo', 'deleteEntry']) handle(`ccs:${m}`, onProject(async (_e, ...a) => (await import('../src/files/ops.js'))[m](...a)));
  handle('ccs:projectFileData', onProject(async (_e, dir, folder, name, bytes, opts) => {
    if (!(bytes instanceof Uint8Array)) return { ok: false, error: 'expected the file bytes' };
    const { file, ...r } = await (await import('../src/files/ops.js')).saveProjectFile(dir, folder, name, { data: bytes }, opts);
    return r.ok ? { ok: true, files: [file] } : r;
  }));
  handle('ccs:gitStatus', onProject(async (_e, dir) => (await files()).gitStatus(dir)));
  handle('ccs:gitDiff', onProject(async (_e, dir, rel, opts) => (await files()).gitDiff(dir, rel, { staged: !!opts?.staged, context: opts?.context })));
  handle('ccs:gitStage', onProject(async (_e, dir, rel) => (await files()).gitStage(dir, rel)));
  handle('ccs:gitUnstage', onProject(async (_e, dir, rel) => (await files()).gitUnstage(dir, rel)));
  handle('ccs:gitRevert', onProject(async (_e, dir, rel) => (await files()).gitRevert(dir, rel)));
  handle('ccs:fileData', onProject(async (_e, dir, rel) => {
    const f = (await files()).rawFile(dir, rel);
    if (!f.ok) return f;
    if (!f.inline) return { ok: false, error: 'only images and PDF have a preview' };
    if (f.size > 20 * 1024 * 1024) return { ok: false, error: 'file too large for a preview (over 20 MB)' };
    return { ok: true, name: f.name, size: f.size, type: f.type, url: `data:${f.type};base64,${fs.readFileSync(f.path).toString('base64')}` };
  }));
  handle('ccs:openFile', onProject(async (_e, dir, rel) => {
    const f = (await files()).rawFile(dir, rel);
    if (!f.ok) return f;
    if (!(await files()).opensSafely(f.path)) return { ok: false, error: NOT_OPENED };
    const err = await shell.openPath(f.path);
    return err ? { ok: false, error: err } : { ok: true };
  }));
  // files an agent linked in Messages (src/linked-files.js) – the same rules as domek serve: a path outside
  // the project only when it was linked in an agent message of that session (chat / external / live terminal)
  const linked = () => import('../src/files/linked-files.js');
  async function linkedSession(e, src, want = null) {
    const L = await linked();
    const ref = L.sessionRef(src);
    if (!ref) return { ok: false, error: 'unknown session' };
    const key = L.sessionKey(ref);
    if (ref.kind === 'chat' || ref.kind === 'ext') {
      if (!known(ref.dir)) return { ok: false, error: 'unknown project' };
      const load = ref.kind === 'chat' ? () => data.chatEventsFor(ref.dir, ref.id, 0) : () => data.externalSessionFor(ref.dir, ref.agent, ref.id, 0);
      return { ok: true, links: await L.sessionLinks(key, load, { want }), dir: ref.dir };
    }
    // a terminal this window is attached to (the app's own PTY or one of the serve's); 215: + what it printed
    const output = () => (remote.owns(e.sender.id, ref.id) ? remote.output(e.sender.id, ref.id) : host.terms.attached(ref.id, e.sender.id) ? L.terminalOutput(host.terms, ref.id) : null);
    const load = () => (remote.owns(e.sender.id, ref.id) ? remote.messages(e.sender.id, ref.id, 0) : host.messages(e.sender.id, ref.id, 0));
    return { ok: true, links: await L.sessionLinks(`${key}\u0001${e.sender.id}`, load, { want, output }), dir: ref.dir && known(ref.dir) ? ref.dir : null };
  }
  handle('ccs:linkedFile', async (e, src, p, opts) => {
    const s = await linkedSession(e, src, p);
    return s.ok ? (await linked()).linkedInfo(s.links, p, { dir: s.dir, head: opts?.head === true, projects: hub.dirs() }) : s;
  });
  handle('ccs:linkedData', async (e, src, p) => {
    const s = await linkedSession(e, src, p);
    if (!s.ok) return s;
    const f = (await linked()).linkedRaw(s.links, p, { dir: s.dir });
    if (!f.ok) return f;
    if (!f.inline) return { ok: false, error: 'only images, SVG and PDF have a preview' };
    if (f.size > 20 * 1024 * 1024) return { ok: false, error: 'file too large for a preview (over 20 MB)' };
    return { ok: true, name: f.name, size: f.size, type: f.type, url: `data:${f.type};base64,${fs.readFileSync(f.path).toString('base64')}` };
  });
  handle('ccs:linkedReveal', async (e, src, p) => {
    const s = await linkedSession(e, src, p);
    if (!s.ok) return s;
    const f = (await linked()).linkedPlace(s.links, p, { dir: s.dir });
    return f.ok ? revealReal(f.real, f.folder) : f;
  });
  // 215: the system's default app – only types that run nothing (files.js opensSafely, checked on the real path)
  handle('ccs:linkedOpen', async (e, src, p) => {
    const s = await linkedSession(e, src, p);
    if (!s.ok) return s;
    const f = (await linked()).linkedRaw(s.links, p, { dir: s.dir });
    if (!f.ok) return f;
    if (!(await files()).opensSafely(f.path)) return { ok: false, error: NOT_OPENED };
    const err = await shell.openPath(f.path);
    return err ? { ok: false, error: err } : { ok: true };
  });
  handle('ccs:linkedSave', async (e, src, p) => {
    const s = await linkedSession(e, src, p);
    if (!s.ok) return s;
    const f = (await linked()).linkedRaw(s.links, p, { dir: s.dir, download: true });
    if (!f.ok) return f;
    const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), f.name) });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.copyFileSync(f.path, r.filePath);
    return { ok: true, path: r.filePath };
  });
  async function revealReal(real, isDir) {
    // a plain folder (the project, a folder of the tree) opens in Finder; a file or a bundle (Foo.app – openPath
    // would launch it) is selected in its folder
    if (isDir && !/.\.[A-Za-z0-9]+$/.test(path.basename(real))) {
      const err = await shell.openPath(real);
      return err ? { ok: false, error: err } : { ok: true };
    }
    shell.showItemInFolder(real);
    return { ok: true };
  }
  handle('ccs:revealFile', onProject(async (_e, dir, rel) => {
    const r = (await files()).resolveIn(dir, rel);
    return r.ok ? revealReal(r.real, !!fs.statSync(r.real, { throwIfNoEntry: false })?.isDirectory()) : r;
  }));
  // "Add folder" search (src/dirsearch.js): only folder names inside $HOME, as in domek serve
  const dirs = () => import('../src/files/dirsearch.js');
  handle('ccs:listHomeDirs', async (_e, p, opts) => (await dirs()).listHomeDirs(p, { prefix: opts?.prefix }));
  handle('ccs:searchDirs', async (_e, query) => (await dirs()).searchDirs(query));
  handle('ccs:suggestedProjects', async () => (await dirs()).suggestedProjects());
  // "New folder…" – the desktop app may create it in any existing folder (absolute path), ~ paths inside $HOME
  handle('ccs:createFolder', async (_e, parent, name, opts) => (await dirs()).createFolder(parent, name, { git: opts?.git === true, anywhere: true }));
  // chat attachments (src/uploads.js) → <data>/uploads/<chat>/ (the project's data folder, src/migrate.js); then ccs:chatSend with
  // { text, attachments: [path…] }. Paths to copy come only from the native dialog here, never from the page;
  // dropped / pasted files come as bytes (ccs:attachData).
  const uploads = () => import('../src/files/uploads.js');
  // files pinned to an automation (src/taskfiles.js) → <data>/files/<task>/
  const taskfiles = () => import('../src/files/taskfiles.js');
  handle('ccs:taskFiles', onTask(async (_e, dir, id) => (await taskfiles()).taskFiles(dir, id)));
  handle('ccs:deleteTaskFile', onTask(async (_e, dir, id, name) => (await taskfiles()).deleteTaskFile(dir, id, name)));
  handle('ccs:pickTaskFiles', onProject(async (_e, dir, id) => {
    const tf = await taskfiles();
    if (!tf.findTask(dir, id)) return { ok: false, error: 'no such task' };
    let picked;
    if (envVar('APP_ATTACH')) picked = envVar('APP_ATTACH').split(path.delimiter).filter(Boolean);
    else {
      const r = await dialog.showOpenDialog(win, { title: 'Pin files to the automation', properties: ['openFile', 'multiSelections'], defaultPath: dir });
      if (r.canceled) return { ok: true, files: [] };
      picked = r.filePaths;
    }
    const out = [];
    const errors = [];
    for (const p of picked) {
      const s = await tf.saveTaskFile(dir, id, path.basename(p), { fromPath: p });
      if (s.ok) out.push(s.file);
      else errors.push(`${path.basename(p)}: ${s.error}`);
    }
    return { ok: !errors.length || !!out.length, files: out, ...(errors.length ? { error: errors.join('; ') } : {}) };
  }));
  handle('ccs:taskFileData', onProject(async (_e, dir, id, name, bytes) => {
    if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    if (!(bytes instanceof Uint8Array)) return { ok: false, error: 'expected the file bytes' };
    const s = await (await taskfiles()).saveTaskFile(dir, id, String(name || ''), { data: bytes });
    return s.ok ? { ok: true, files: [s.file] } : { ok: false, error: s.error };
  }));
  handle('ccs:pickAttachments', onProject(async (_e, dir, chatId) => {
    const up = await uploads();
    if (!up.chatExists(dir, chatId)) return { ok: false, error: 'no such chat' };
    let picked;
    if (envVar('APP_ATTACH')) picked = envVar('APP_ATTACH').split(path.delimiter).filter(Boolean); // scripted tests: no dialog
    else {
      const r = await dialog.showOpenDialog(win, { title: 'Attach files', properties: ['openFile', 'multiSelections'], defaultPath: os.homedir() });
      if (r.canceled) return { ok: true, files: [] };
      picked = r.filePaths;
    }
    if (picked.length > up.UPLOAD_MAX_FILES) return { ok: false, error: `at most ${up.UPLOAD_MAX_FILES} files per message` };
    const out = [];
    const errors = [];
    for (const p of picked) {
      const s = await up.saveUpload(dir, chatId, path.basename(p), { fromPath: p });
      if (s.ok) out.push(s.file);
      else errors.push(`${path.basename(p)}: ${s.error}`);
    }
    return { ok: !errors.length || !!out.length, files: out, ...(errors.length ? { error: errors.join('; ') } : {}) };
  }));
  handle('ccs:attachData', onProject(async (_e, dir, chatId, name, bytes) => {
    if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    if (!(bytes instanceof Uint8Array)) return { ok: false, error: 'expected the file bytes' };
    const s = await (await uploads()).saveUpload(dir, chatId, String(name || ''), { data: bytes });
    return s.ok ? { ok: true, files: [s.file] } : { ok: false, error: s.error };
  }));
  // 036, 134: any file picked / dropped / pasted in a terminal session → <data>/uploads/<PTY id>/ (returns its abs path);
  // a live terminal of this project – the app's own PTY or one hosted by domek serve (the same disk)
  const handleTermFileData = onProject(async (_e, dir, termId, name, bytes) => {
    if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    if (!(bytes instanceof Uint8Array)) return { ok: false, error: 'expected the file bytes' };
    const live = [...host.terms.list(), ...(await remote.list())].some((t) => t.id === termId && t.dir === dir);
    if (!live) return { ok: false, error: 'no such terminal session (it has ended?)' };
    const s = await (await uploads()).saveTermFile(dir, termId, String(name || ''), { data: bytes });
    return s.ok ? { ok: true, files: [s.file] } : { ok: false, error: s.error };
  });
  handle('ccs:termFileData', handleTermFileData);
  handle('ccs:termImageData', handleTermFileData);
  // Hermes subagent limit (src/hermes-config.js – the same as domek serve's api.hermesSubagents)
  handle('ccs:hermesSubagents', async () => (await import('../src/agents/hermes-config.js')).getSubagentLimit());
  handle('ccs:setHermesSubagents', async (_e, n) => (await import('../src/agents/hermes-config.js')).setSubagentLimit(n));
  // Settings → Sessions (the same as domek serve's api.sessionSettings)
  handle('ccs:sessionSettings', async () => (await import('../src/sessions/terminal.js')).sessionSettings());
  // Settings → ntfy – the same ~/.domek/config.json that domek serve reads for every push; the test here has
  // no test button (a button token is the serve's – this process could not answer the tap)
  handle('ccs:ntfySettings', async () => (await import('../src/notify/ntfy.js')).ntfySettings());
  handle('ccs:setNtfySettings', async (_e, patch) => (await import('../src/notify/ntfy.js')).setNtfySettings(patch));
  handle('ccs:ntfyTest', async (_e, patch) => (await import('../src/notify/ntfy.js')).createNtfy().test(patch, { button: false }));
  // Settings → Telegram – the same config; domek serve (started by this app) polls the bot and completes the
  // pairing. The test here has no test button (only the polling serve could answer its tap)
  handle('ccs:telegramSettings', async () => (await import('../src/notify/telegram.js')).telegramSettings());
  handle('ccs:setTelegramSettings', async (_e, patch) => (await import('../src/notify/telegram.js')).setTelegramSettings(patch));
  handle('ccs:telegramPair', async () => (await import('../src/notify/telegram.js')).telegramPair());
  handle('ccs:telegramUnpair', async () => (await import('../src/notify/telegram.js')).telegramUnpair());
  handle('ccs:telegramTest', async () => (await import('../src/notify/telegram.js')).createTelegram().test({ button: false }));
  handle('ccs:setSessionSettings', async (_e, v) => (await import('../src/sessions/terminal.js')).setSessionSettings(v));
  // Settings → Agents – installed / signed in / version of every agent (src/agents.js, as serve's api.agents)
  handle('ccs:agents', async () => ({ ok: true, agents: await (await import('../src/agents/agents.js')).agentsStatus() }));
  // Agents → Check for tonight (as serve's api.agentsCheck)
  handle('ccs:agentsCheck', async () => (await import('../src/appdata.js')).agentsCheck(hub));
  // the Context screen (as serve's api.contextStatus) – null = the global layer, else a registered project
  handle('ccs:contextStatus', async (_e, dir) => (dir == null || known(dir) ? (await import('../src/guards/context-apply.js')).contextStatusApi(dir) : notKnown));
  // Apply in a project (as serve's api.contextPlan / contextApply / contextUndo) – a registered project only;
  // dir === null = the global layer (the desktop app runs on this machine, so it may apply it)
  handle('ccs:contextPlan', async (_e, dir, code, item, opts) => (dir === null || known(dir) ? (await import('../src/guards/context-apply.js')).contextPlan(dir, code, item ?? null, opts) : notKnown));
  handle('ccs:contextApply', async (_e, dir, code, item, opts) => (dir === null || known(dir) ? (await import('../src/guards/context-apply.js')).contextApply(dir, code, item ?? null, opts) : notKnown));
  handle('ccs:contextUndo', async (_e, dir, id) => (dir === null || known(dir) ? (await import('../src/guards/context-apply.js')).contextUndo(dir, id ?? null) : notKnown));
  // Settings → Diagnostics + the page's own errors / long tasks (desktop/renderer/diag.js)
  handle('ccs:diagStatus', () => ({ ...diag.diagStatus(), asksModel: asksModelStats() })); // 237: the small model's calls / cost
  handle('ccs:diagReport', (_e, events) => diag.reportFromPage(events, 'renderer'));
  handle('ccs:diagOpenFolder', async () => {
    const dir = diag.logsDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true, dir };
  });
  // Export: a .tar.gz in Downloads, shown in Finder
  handle('ccs:diagExport', () => {
    const r = diag.exportLogs({ outDir: app.getPath('downloads') });
    if (r.ok) shell.showItemInFolder(r.file);
    return r;
  });
  // Report a bug (src/bugreport.js – the same code as `domek bug` and serve's api); the link opens in the
  // browser (window.open → setWindowOpenHandler → shell.openExternal), "Save full diagnostics…" → Downloads + Finder
  handle('ccs:bugReport', async (_e, o) => (await import('../src/server/bugreport.js')).bugReport({ mode: 'desktop', includeErrors: o?.includeErrors !== false }));
  handle('ccs:bugReportUrl', async (_e, o) => (await import('../src/server/bugreport.js')).bugReportUrl({ title: typeof o?.title === 'string' ? o.title : '', body: typeof o?.body === 'string' ? o.body : '', id: typeof o?.id === 'string' ? o.id : null, kind: o?.kind === 'feature' ? 'feature' : 'bug' }));
  // 190: "Send to domek.sh" – posted from the main process to bugs.domek.sh, only after the click
  handle('ccs:bugSend', async (_e, o) => (await import('../src/server/bugreport.js')).sendBugReport({ title: typeof o?.title === 'string' ? o.title : '', body: typeof o?.body === 'string' ? o.body : '', kind: o?.kind === 'feature' ? 'feature' : 'bug', mode: 'desktop' }));
  handle('ccs:bugSaveDiagnostics', async () => {
    const r = (await import('../src/server/bugreport.js')).saveDiagnostics({ outDir: app.getPath('downloads') });
    if (r.ok) shell.showItemInFolder(r.file);
    return r;
  });
  // dictation – local Whisper (src/dictation.js, the same calls as domek serve's api / POST /dictation/transcribe)
  handle('ccs:dictation', async (_e, name, arg) => {
    const d = await import('../src/server/dictation.js');
    if (!Object.hasOwn(d.api, name)) throw new Error('unknown method');
    return d.api[name](arg);
  });
  // opts.partial (067): live dictation – the recording so far, skipped when the engine is busy
  // opts.language (072): the language the page fixed for this dictation (used with the Auto setting only)
  handle('ccs:dictationTranscribe', async (_e, wav, opts) => (await import('../src/server/dictation.js')).transcribe(wav ? Buffer.from(wav) : null, { partial: !!opts?.partial, language: typeof opts?.language === 'string' ? opts.language : undefined }));
  // Learn – lessons and the progress (src/learn.js, the same as domek serve's api.learnState / api.learnMark)
  handle('ccs:learnState', async () => (await import('../src/core/learn.js')).learnState(hub));
  handle('ccs:learnMark', async (_e, id, action) => (await import('../src/core/learn.js')).learnMark(hub, id, action));
  // "All projects" overview (src/overview.js – the same as domek serve's api.overview)
  handle('ccs:overview', async (_e, opts) => {
    const ov = await import('../src/core/overview.js');
    return ov.overviewView(hub, { ...ov.overviewOptions(opts), openChats: ov.openChatList(opts?.openChats), liveTerms: [...host.terms.list(), ...(await remote.list())] });
  });
  // Native OS notifications, macOS Dock badge & Tray sync
  // 192: the notch overlay – on / off (Settings → General) and its state, pushed by the page when its lists change
  handle('ccs:notch', () => notch?.state() || { supported: false, enabled: false });
  handle('ccs:setNotch', (_e, on) => notch?.setEnabled(!!on) || { supported: false, enabled: false });
  on('ccs:notchData', (_e, d) => notch?.setData(d));
  handle('ccs:setBadge', (_e, inboxCount, workingCount) => {
    const inbox = Math.max(0, Number(inboxCount) || 0);
    const working = Math.max(0, Number(workingCount) || 0);
    trayState = { inbox, working };
    try {
      if (process.platform === 'darwin' && app.dock) app.dock.setBadge(inbox > 0 ? String(inbox) : '');
      else app.setBadgeCount?.(inbox);
    } catch {}
    updateTray();
    return { ok: true };
  });
  handle('ccs:notify', (_e, opts) => {
    if (SMOKE || !Notification.isSupported()) return { ok: false, error: 'not supported' };
    try {
      const n = new Notification({ title: String(opts?.title || APP_NAME), body: String(opts?.body || ''), icon: fs.existsSync(ICON) ? ICON : undefined });
      // held until clicked (the last 50) – a collected Notification loses its click handler (macOS); not dropped on
      // close: the banner moving to the Notification Center may close it while a later click still counts
      liveNotifs.add(n);
      n.on('click', () => (liveNotifs.delete(n), showWindow({ focusTag: String(opts?.tag || 'inbox') })));
      if (liveNotifs.size > 50) liveNotifs.delete(liveNotifs.values().next().value);
      n.show();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e?.message || 'failed' };
    }
  });
  // Phone pairing info (115: `tailscale serve` HTTPS first; http://IP:port only when the running serve listens there)
  const pairingServer = async () => {
    const [{ DEFAULT_PORT }, { servePort }, { findServer }] = await Promise.all([import('../src/server/serve.js'), import('../src/core/config.js'), import('../src/sessions/session-host.js')]);
    const cur = findServer();
    return { port: cur?.port ?? servePort() ?? DEFAULT_PORT, host: cur?.host ?? '127.0.0.1' };
  };
  handle('ccs:pairingInfo', async () => {
    const [{ globalConfig }, ts, srv] = await Promise.all([import('../src/core/registry.js'), import('../src/server/tailscale.js'), pairingServer()]);
    return ts.pairingInfo({ ...srv, token: globalConfig().serveToken || null }); // links carry a single-use ?pair= code
  });
  // 127 (P2-1): the addresses only (Settings → ntfy / Telegram "Use…") – no pairing code is made for them
  handle('ccs:serveAddresses', async () => {
    const [ts, srv] = await Promise.all([import('../src/server/tailscale.js'), pairingServer()]);
    const info = await ts.pairingInfo({ ...srv, token: null, withCode: false });
    return { ok: true, port: info.port, listen: info.listen, urls: info.urls.map((u) => ({ ...u, url: u.url.replace(/[?#].*$/, '') })), tailscale: info.tailscale };
  });
  // "Turn on phone access" – `tailscale serve --bg <port>` (a free HTTPS port, never over another share)
  handle('ccs:enableTailscaleServe', async () => {
    const [ts, srv] = await Promise.all([import('../src/server/tailscale.js'), pairingServer()]);
    return ts.enableTailscaleServe(srv.port);
  });
  // 260: Settings → Computers – the same methods and file as in domek serve (src/server/computers.js)
  // (far.enforce: what is on its way to a computer just removed ends at once)
  for (const [name, fn] of Object.entries(computersApi())) handle(`ccs:${name}`, async (_e, ...args) => {
    const r = await fn(...args);
    far.enforce();
    return r;
  });
}

app.whenReady().then(() => {
  if (SMOKE) {
    hub = new Hub({ mode: 'app' }).start();
    wireIpc();
    createWindow();
    attachSmokeTest({
      app,
      win,
      cleanup: () => {
        term.killAll();
        remote.close();
        hub?.stop();
      },
    });
    return;
  }
  // an agent in ~/.local/bin (official installers) runs even when the app was started without it on PATH
  import('../src/agents/agents.js').then((m) => m.adoptAgentPaths()).catch(() => {});
  // started from source (domek app): the dock shows Electron's icon unless we set ours
  if (process.platform === 'darwin' && app.dock && fs.existsSync(ICON)) app.dock.setIcon(ICON);
  // which code this app runs (status) and whether the disk has newer – the page asks through the snapshot
  recordProcess('app');
  startRenewals(); // 260: access to the other computers is extended also when no domek serve runs here
  watchCode({ onStale: () => hub?.onChange?.() });
  // a daemon started just now keeps a serve running itself (no race for the port); else (one from before, or none
  // – "autoDaemon": false) the app starts it
  const had = daemonPid();
  const started = startDaemon();
  if (!started || started === had) startServe();
  turnOffAutoEndOnce(); // sessions end only by hand
  hub = new Hub({ mode: 'app' }).start();
  let pending = null;
  hub.onChange = () => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      win?.webContents.send('ccs:changed');
    }, 300);
  };
  // 168 e2: a draft of the Assistant (its domek-control is another process) → the page refreshes at once
  watchDrafts(() => hub?.onChange?.());
  watchDrafts(() => hub?.onChange?.(), { dir: pingsPath() }); // 210: pings written by domek serve too
  startExternalLive({ onChange: () => hub?.onChange?.() }); // 219: claude open in other terminals
  wireIpc();
  installMenu();
  createWindow();
  createTray();
  // 192: a click on a session in the notch → this window on top with that session open (the OS notification's path)
  notch = notchController({
    settingsFile: path.join(app.getPath('userData'), 'notch.json'),
    off: !!SHOT,
    // on / off from the tray or Settings → the tray's checkbox and the page's Settings follow
    onChange: (st) => {
      updateTray();
      if (win && !win.isDestroyed()) win.webContents.send('ccs:notchChanged', st);
    },
    onOpen: (key) => {
      showWindow({ focusTag: key.startsWith('#at/') ? key : `active:${key}` }); // #at/…: a session of another computer (260)
      app.focus?.({ steal: true }); // the overlay never takes the focus, so the app must ask for it
    },
  });
  updateTray(); // the tray was made before the notch: now with its "Show Notch" checkbox
  // a hidden page's own timers are throttled by Chromium (down to once a minute) – a terminal's working → idle is not
  // pushed, so while the notch is on the page gets a beat from here; it asks only while hidden (pollInboxHidden –
  // hidden, minimized or covered: the page knows best)
  setInterval(() => {
    if (notch?.state().enabled && win && !win.isDestroyed()) win.webContents.send('ccs:notchTick');
  }, 5000).unref?.();
  // an edited page file (desktop/renderer) → the page reloads itself (or offers Reload) – terminals live on here
  // and are attached again. Not in a scripted screenshot.
  if (!SHOT) watchShell(shellDirs(path.dirname(INDEX)), () => win?.webContents.send('ccs:shell', String(Date.now())));
  if (SHOT) setTimeout(() => app.quit(), 20000); // never hang in a scripted run
  app.on('activate', () => {
    showWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || SHOT || SMOKE) app.quit();
});
app.on('before-quit', () => {
  appQuitting = true;
  saveWinState();
});
// after the window agreed to close (231: unsaved edits may call a quit off – the terminals must still be there then)
app.on('will-quit', () => {
  tray?.destroy();
  notch?.destroy();
  term.killAll();
  remote.close(); // the sessions of domek serve keep running (the phone, domek attach)
  far.close();
  farInbox?.close();
  hub?.stop();
});
