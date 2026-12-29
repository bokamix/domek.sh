// 192: the notch overlay's window (desktop app, macOS; off by default – Settings → General → Notch, or "Show Notch" in
// the menu bar icon's menu). A borderless, transparent, always-on-top panel over the menu bar on every Space (full
// screen too), never in the Dock or the app switcher, never taking the focus. Its state comes from the main window's
// page (ccs:notchData – the same Active list and unread marks as the app's own lists, pushed when they change),
// nothing is read here. Look and behaviour follow JedeNotch (~/JedeNotch): geometry in desktop/notch-geometry.js, the
// page in desktop/renderer/notch.html.
import { BrowserWindow, ipcMain, screen } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { overlayBounds, pickDisplay, withoutHidden } from './notch-geometry.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const HTML = path.join(here, 'renderer', 'notch.html');
/** The mouse left: collapse after this (JedeNotch: 0.2 s – a resize under the mouse can fire leave → enter). */
const COLLAPSE_MS = 200;
/** The page's grow / shrink animation (JedeNotch: 0.22 s); the window shrinks only after it. */
export const ANIM_MS = 220;
const EMPTY = { counts: { working: 0, waiting: 0, unread: 0 }, quiet: true, rows: [], more: 0 };

const isNotchPage = (u) => {
  try {
    const url = new URL(String(u || ''));
    return url.protocol === 'file:' && fileURLToPath(url) === HTML;
  } catch {
    return false;
  }
};

const str = (s, n = 200) => String(s ?? '').slice(0, n);
const num = (n) => Math.max(0, Math.min(9999, Math.floor(Number(n) || 0)));
/** The page's state, checked (it comes over IPC): counts, up to 12 rows of plain strings. */
export function cleanData(d) {
  if (!d || typeof d !== 'object') return EMPTY;
  const c = d.counts || {};
  const counts = { working: num(c.working), waiting: num(c.waiting), unread: num(c.unread) };
  const rows = (Array.isArray(d.rows) ? d.rows : []).slice(0, 12).map((r) => ({
    key: str(r?.key, 8000), // a link with a path in it (260)
    group: ['waiting', 'working', 'unread', 'done'].includes(r?.group) ? r.group : 'done',
    state: str(r?.state, 20),
    unread: !!r?.unread,
    label: str(r?.label, 40),
    project: str(r?.project, 120),
    title: str(r?.title, 200),
    agent: str(r?.agent, 40),
    agentLabel: str(r?.agentLabel, 40),
  }));
  return { counts, quiet: counts.working + counts.waiting + counts.unread === 0, rows, more: num(d.more) };
}

/**
 * @param {{ settingsFile: string, onOpen: (key: string) => void, onChange?: (st) => void, off?: boolean }} o
 *   onChange: on / off changed here (the tray and the Settings page follow); off: never make the window (screenshots)
 */
export function notchController({ settingsFile, onOpen, onChange = () => {}, off = false }) {
  const supported = process.platform === 'darwin' && !off;
  let enabled = false;
  try {
    enabled = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).enabled === true;
  } catch {}
  let w = null;
  let ready = false;
  let raw = EMPTY;
  const hidden = new Map();
  let expanded = false;
  let big = false; // the window is still at its expanded size (the page is animating the shrink)
  let collapseTimer = null;
  let shrinkTimer = null;

  const alive = () => !!w && !w.isDestroyed();
  function layout() {
    if (!alive()) return;
    const d = pickDisplay(screen.getAllDisplays(), screen.getPrimaryDisplay());
    if (!d) return;
    const data = withoutHidden(raw, hidden);
    const g = overlayBounds(d, { expanded, rows: data.rows.length, more: data.more });
    if (ready) w.webContents.send('notch:state', { data, layout: { expanded, notched: g.notched, notchW: g.notchW, menuBarH: g.menuBarH, boxW: g.width, boxH: g.height, radius: g.radius } });
    // collapsing: the page shrinks the shape first (top glued), the window follows when it is done
    if (!expanded && big) {
      if (!shrinkTimer) shrinkTimer = setTimeout(() => ((shrinkTimer = null), (big = false), layout()), ANIM_MS + 30);
      return;
    }
    clearTimeout(shrinkTimer);
    shrinkTimer = null;
    big = expanded;
    w.setBounds({ x: g.x, y: g.y, width: g.width, height: g.height });
    if (!w.isVisible() && ready) {
      w.showInactive();
      w.setBounds({ x: g.x, y: g.y, width: g.width, height: g.height }); // again once shown – never pushed under the menu bar
    }
  }
  function create() {
    if (alive() || !supported) return;
    ready = false;
    expanded = false;
    big = false;
    w = new BrowserWindow({
      width: 300,
      height: 32,
      show: false,
      frame: false,
      // a frameless Electron window on macOS is still NSWindowStyleMaskTitled unless roundedCorners is off – and a
      // titled window gets pushed below the menu bar (constrainFrameRect). Off = truly borderless, free to sit on it.
      roundedCorners: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false, // never takes the focus (an NSPanel that does not activate the app)
      type: 'panel',
      acceptFirstMouse: true, // the first click on a row counts (the window is never key)
      enableLargerThanScreen: true, // may sit over the menu bar
      alwaysOnTop: true,
      title: 'domek.sh notch',
      webPreferences: {
        preload: path.join(here, 'notch-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    // over the menu bar (JedeNotch: mainMenu + 2), on every Space and over full-screen apps; the app keeps its Dock icon
    w.setAlwaysOnTop(true, 'main-menu', 2);
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('did-finish-load', () => {
      ready = true;
      layout();
    });
    w.on('closed', () => {
      w = null;
      ready = false;
    });
    w.loadFile(HTML);
  }
  function destroyWin() {
    clearTimeout(collapseTimer);
    clearTimeout(shrinkTimer);
    shrinkTimer = null;
    if (alive()) w.destroy();
    w = null;
    ready = false;
  }
  function collapse() {
    clearTimeout(collapseTimer);
    if (!expanded) return;
    expanded = false;
    layout();
  }

  const trusted = (e) => alive() && e.sender === w.webContents && !!e.senderFrame && !e.senderFrame.parent && isNotchPage(e.senderFrame.url);
  ipcMain.on('notch:hover', (e, inside) => {
    if (!trusted(e)) return;
    clearTimeout(collapseTimer);
    if (inside) {
      if (!expanded) (expanded = true), layout();
    } else collapseTimer = setTimeout(collapse, COLLAPSE_MS);
  });
  ipcMain.on('notch:open', (e, key) => {
    if (!trusted(e)) return;
    collapse();
    if (key) onOpen(String(key));
  });
  // the ✕ in the header
  ipcMain.on('notch:collapse', (e) => trusted(e) && collapse());
  // the eye-slash on a row: hidden until its state changes
  ipcMain.on('notch:dismiss', (e, key) => {
    if (!trusted(e) || !key) return;
    const r = raw.rows.find((x) => x.key === String(key));
    if (!r) return;
    hidden.set(r.key, r.group);
    if (!withoutHidden(raw, hidden).rows.length) collapse();
    else layout();
  });
  for (const ev of ['display-metrics-changed', 'display-added', 'display-removed']) screen.on(ev, () => layout());

  if (enabled && supported) create();
  const state = () => ({ supported, enabled: supported && enabled });
  return {
    state,
    setEnabled(on) {
      const was = enabled;
      enabled = !!on;
      try {
        fs.writeFileSync(settingsFile, JSON.stringify({ enabled }));
      } catch {}
      if (enabled && supported) create();
      else destroyWin();
      if (was !== enabled) onChange(state());
      return state();
    },
    setData(d) {
      raw = cleanData(d);
      layout();
    },
    destroy: destroyWin,
  };
}
