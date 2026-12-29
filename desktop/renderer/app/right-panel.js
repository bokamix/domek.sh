// Right panel (Files, Changes, Automations), context menu, resizable side columns, and file/diff preview tabs.
import { ctx } from './ctx.js';
import { $, afterAnims, errShort, fill, h, I, inBrowser, IS_MAC, lsGet, lsSet, mark, offline, skel, tilde, toast } from './helpers.js';
import { panelMoves } from './motion.js';
import { isTypeKey, itemLabel, typeaheadIndex, typeBuffer } from './a11y-keys.js';
import { canEdit, editorNode, editorText, editSeq, fileDirty, hasEditor, headBits, keepsText, mdPreview, readOnlyWhy, setFviewRenderer, setWrap, wrapPref } from './file-editor.js';
import { leaveSearch, paintSearch, searching, searchBody, wireSearch } from './file-search.js';
import { addBtn, dragProps, emptyFolder, isLocked, manageItems, rowKey, wireDrop, wireFiles } from './file-manage.js';
import { autoState, autoWhen } from './panel-model.js';
import { fileSign, iconBtn, inFolder, nameNode, tighten, tightenOn } from './panel-rows.js';

// ---------- the right panel: Files · Changes · Automations (021 e2b) ----------
// Always the project of the active tab (state.dir). A wide screen: a column right of the window, toggled with ▥, its
// width dragged on its left edge (remembered). A phone (≤ 600 px): a full-screen view opened from the top bar – a
// layer under the windows, so Back from a file's preview lands on the tree again. A file is changed in its tab (file-editor.js); new, rename, move, delete, upload: file-manage.js.
// Everything from the server goes into text nodes (h(), textContent), never innerHTML.
const RP_TABS = [
  ['files', 'Files', 'file'],
  ['changes', 'Changes', 'branch'],
  ['automations', 'Automations', 'clock'],
];
const RP_MIN = 220;
const RP_MAX = 720;
export const rp = { open: false, phone: false, tab: 'files', dir: null, tree: new Map(), expanded: new Set(), status: null, statusSig: null, timer: 0, sig: null, ver: 0, manage: false, search: false, mark: null, cur: null, head: null, back: null, was: '', treeTop: 0 };
export const rpVisible = () => !$('rpanel').classList.contains('hidden');
// 210 e2: the Assistant's panel on the right takes its share of the window too
// (with it open, the left column counts as well: both right columns + the left one must leave the window some room)
const rpMaxW = () => {
  const apW = ctx.apWidth?.() || 0;
  const side = apW ? $('sidebar')?.getBoundingClientRect().width || 0 : 0;
  return Math.max(RP_MIN, Math.min(RP_MAX, window.innerWidth - 420 - apW - side));
};
/** 210 e2: the Assistant's panel opened / closed – the width fits the room left. */
export const rpReclamp = () => rpSetWidth(lsGet('zb.rpanelW') || 300);
/** 210 e3: the width the Files panel takes when opened (its remembered one, within its limits). */
export const rpWantW = () => Math.min(RP_MAX, Math.max(RP_MIN, Number(lsGet('zb.rpanelW')) || 300));
function rpSetWidth(w, save = false) {
  const px = Math.round(Math.min(rpMaxW(), Math.max(RP_MIN, Number(w) || 300)));
  $('rpanel').style.setProperty('--rp-w', `${px}px`);
  if (save) lsSet('zb.rpanelW', String(px));
}
export function rpInit() {
  rp.open = lsGet('zb.rpanel') === '1' && !ctx.state.screenshot;
  const tab = lsGet('zb.rpanelTab');
  if (RP_TABS.some(([k]) => k === tab)) rp.tab = tab;
  rpSetWidth(lsGet('zb.rpanelW') || 300);
  applyRp();
}
export function applyRp() {
  const show = ctx.isPhone() ? rp.phone : rp.open;
  $('rpanel').classList.toggle('hidden', !show);
  $('rpanel').classList.toggle('rp-phone', ctx.isPhone());
  $('rpanelBtn').classList.toggle('on', rp.open);
  $('filesBtn').classList.toggle('on', rp.phone);
  if (show) (!ctx.isPhone() && rpReclamp(), rpEnsure()); // 210 e2: room next to the Assistant's panel
  else clearTimeout(rp.timer);
}
export function toggleRp(force) {
  const phoneWas = rp.phone;
  if (ctx.isPhone()) (rp.phone = force ?? !rp.phone), (rp.back = null);
  else {
    const was = rp.open;
    rp.open = force ?? !rp.open;
    lsSet('zb.rpanel', rp.open ? '1' : '0');
    // 210 e3: the Assistant's panel open and no room for both – the one opened last stays
    if (rp.open && !was && ctx.apWidth?.() && ctx.apCrowded?.(rpWantW())) {
      ctx.toggleAp(false);
      toast('Assistant panel hidden to make room for Files (⌘J brings it back)', 'info');
    }
  }
  applyRp();
  if (ctx.isPhone() && rp.phone !== phoneWas) panelMoves($('rpanel'), rp.phone); // 252
}
/** ‹ Back of the Files view on a phone: to the session whose link opened it (showFolder), else to what is under it. */
export function closeFiles() {
  const { back } = rp;
  toggleRp(false);
  if (back && ctx.tabOf(back)) ctx.mobGo(back);
}
export function setRpTab(tab) {
  rp.tab = tab;
  lsSet('zb.rpanelTab', tab);
  rpEnsure();
}
/** The panel shows the selected project: a new one → empty tree; loads what the tab needs, polls, renders. */
const rpExpandedByDir = new Map(); // remember expanded folders per project across project switches
export function rpEnsure() {
  if (!rpVisible()) return;
  const dir = ctx.state.dir;
  if (rp.dir !== dir) {
    if (rp.dir) rpExpandedByDir.set(rp.dir, new Set(rp.expanded));
    rp.dir = dir;
    rp.tree = new Map();
    rp.mark = null;
    rp.expanded = rpExpandedByDir.get(dir) ? new Set(rpExpandedByDir.get(dir)) : new Set();
    rp.status = null;
    rp.statusSig = null;
    rp.ver++;
  }
  if (rp.dir && rp.tab === 'files' && !rp.tree.has('')) rpLoad('');
  if (rp.dir && (rp.tab === 'changes' || !rp.status)) rpStatus(); // the Changes count shows on its tab too
  rpPoll();
  renderRpanel();
}
/** Light polling only while the panel is on screen and page is visible: Changes every 4 s, tree every 10 s. */
export function rpPoll() {
  clearTimeout(rp.timer);
  if (!rpVisible() || !rp.dir || rp.tab === 'automations' || document.hidden) return;
  rp.timer = setTimeout(
    async () => {
      if (!rpVisible() || document.hidden) return;
      if (rp.tab === 'changes') await rpStatus();
      else if (rp.tab === 'files') await rpReloadTree();
      rpPoll();
    },
    rp.tab === 'changes' ? 4000 : 10000,
  );
}
async function rpLoad(rel) {
  const dir = rp.dir;
  if (!rp.tree.has(rel)) rp.tree.set(rel, { loading: true });
  let r;
  try {
    r = await window.ccs.listDir(dir, rel);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (dir !== rp.dir) return;
  if (r?.ok && rp.manage !== (r.manage === true)) (rp.manage = r.manage === true), rp.ver++; // 261 e2: this server can create, move, delete
  if (r?.ok && rp.search !== (r.search === true)) (rp.search = r.search === true), rp.ver++; // 261 e3: … and search by name
  const next = r?.ok ? { entries: r.entries.map(({ mtime, ...e }) => e), truncated: r.truncated, total: r.total } : { error: r?.error || 'cannot list the folder' };
  if (JSON.stringify(next) === JSON.stringify(rp.tree.get(rel))) return; // nothing changed: no rebuild
  rp.tree.set(rel, next);
  rp.ver++;
  renderRpanel();
}
const rpReloadTree = () => Promise.all([...rp.tree.keys()].filter((rel) => rel === '' || rp.expanded.has(rel)).map(rpLoad));
async function rpStatus() {
  const dir = rp.dir;
  let s;
  try {
    s = await window.ccs.gitStatus(dir);
  } catch (e) {
    s = { git: true, error: e.message, files: [] };
  }
  if (dir !== rp.dir) return;
  const sig = JSON.stringify(s);
  if (sig === rp.statusSig) return;
  rp.statusSig = sig;
  rp.status = s;
  rp.ver++;
  renderRpanel();
}
export function rpRefresh() {
  rp.tree = new Map([...rp.tree].filter(([rel]) => rel === '' || rp.expanded.has(rel)));
  rpReloadTree();
  rpStatus();
  ctx.refresh();
}
function rpToggleDir(rel) {
  if (rp.expanded.has(rel)) rp.expanded.delete(rel);
  else {
    rp.expanded.add(rel);
    if (!rp.tree.has(rel)) rpLoad(rel);
  }
  rp.ver++;
  renderRpanel();
}
/** Changes → a folder: show it in Files, its parents expanded. */
const rpRevealDir = (rel) => showFolder(rp.dir, rel.replace(/\/$/, ''));
/** A folder can be shown in the panel: its project is on the page's list and not waiting for approval. */
export const canShowFolder = (dir) => !!ctx.state.snap?.projects.some((p) => p.dir === dir && !p.pending);
let showing = 0;
/**
 * 261 e3: a folder of a project in the Files panel – unfolded, in view, marked and with the focus ('' = the project's own
 * folder: the top of the tree). The panel shows the selected project, so another project becomes the selected one, with
 * its last window. On a phone the panel is under the windows: the Overview comes first, ‹ Back leads to the session again.
 */
export async function showFolder(dir, rel) {
  if (!canShowFolder(dir)) return toast('✗ this folder is not in a project added here', 'err');
  const me = ++showing;
  const cur = ctx.curTab();
  const from = !ctx.isPhone() ? null : cur.type === 'overview' ? rp.back : cur.key;
  if (dir !== ctx.state.dir) ctx.selectProject(dir, { jump: true });
  else if (ctx.isPhone() && cur.type !== 'overview') ctx.activateTab('overview');
  leaveSearch();
  rp.tab = 'files';
  lsSet('zb.rpanelTab', 'files');
  toggleRp(true);
  rp.back = from;
  const parts = rel ? rel.split('/') : [];
  const folders = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  for (const f of folders) rp.expanded.add(f);
  rp.mark = rel || null;
  rp.cur = currentFile();
  rp.ver++;
  await Promise.all(['', ...folders].map(rpLoad));
  if (me !== showing || rp.dir !== dir || !rpVisible()) return;
  renderRpanel();
  const body = $('rpBody');
  if (!rel) return void (body.scrollTop = 0);
  const row = body.querySelector(`.ft-row[data-path="${CSS.escape(rel)}"]`);
  if (row) return row.scrollIntoView({ block: 'center' }), row.focus({ preventScroll: true });
  const cut = folders.findIndex((_, i) => rp.tree.get(folders[i - 1] || '')?.truncated);
  toast(cut >= 0 ? `“${rel}” is not in the tree: a folder on the way holds too many files to show them all` : `✗ “${rel}” is not there any more`, cut >= 0 ? 'info' : 'err');
}
/** A click in the panel always shows the file / diff as it is now (an open tab is loaded again). */
export function openFresh(t) {
  t.key = ctx.tabKey(t);
  fv.data.delete(t.key);
  if (ctx.tabs.shown === t.key) return showFview(ctx.tabOf(t.key) || t, { reload: true });
  return ctx.openTab(t);
}
export const openFileTab = (dir, rel) => openFresh({ type: 'file', dir, path: rel, title: rel.split('/').pop() });
export const openDiffTab = (dir, rel, staged) => openFresh({ type: 'diff', dir, path: rel, staged: !!staged, title: rel.split('/').pop() });
export const absPath = (dir, rel) => `${dir.replace(/\/$/, '')}/${rel}`;

// ----- a small menu (right click / ⋯): Reveal in Finder (desktop), Download (web), Copy path -----
let ctxOpener = null; // 063 B: the button / row the menu belongs to – the focus goes back to it
export function closeCtxMenu(refocus = false) {
  // 063 D: the menu plays its exit (.leaving: inert, no clicks, no longer "the open menu") and then goes
  for (const m of document.querySelectorAll('.ctx-menu:not(.leaving)')) {
    m.classList.add('leaving');
    m.inert = true;
    afterAnims(m, () => m.remove());
  }
  const o = ctxOpener;
  ctxOpener = null;
  if (!o) return;
  if (o.getAttribute('aria-expanded') === 'true') o.setAttribute('aria-expanded', 'false');
  // 063 E: a refresh may have re-created the button meanwhile (a running automation re-renders the list) – its twin
  const k = o.dataset?.menuKey;
  const to = o.isConnected ? o : k ? document.querySelector(`[data-menu-key="${CSS.escape(k)}"]`) : null;
  if (refocus && to) to.focus({ preventScroll: true });
}
/** Copies any text (the app's clipboard bridge, else the browser's) and says so in a toast. */
export async function copyText(text, okMsg = '✓ copied') {
  let ok = false;
  try {
    if (window.ccs.copyText) ok = await window.ccs.copyText(text);
    else {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}
  toast(ok ? (okMsg.startsWith('✓') ? okMsg : `✓ ${okMsg}`) : `✗ could not copy – ${text}`, ok ? 'info' : 'err');
  return ok;
}
export async function copyPath(text) {
  let ok = false;
  try {
    if (window.ccs.copyText) ok = await window.ccs.copyText(text);
    else {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}
  toast(ok ? `✓ copied ${tilde(text)}` : `✗ could not copy – ${text}`, ok ? 'info' : 'err');
}
export async function fileAction(fn, ...args) {
  let r;
  try {
    r = await fn(...args);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (r?.ok === false) toast(`✗ ${r.error || 'failed'}`, 'err');
}
/** Reveal / Open in Finder – the desktop app, and the web page when its browser runs on the server machine
 * (initial().web.local); never on a phone or another computer. */
export function canReveal() {
  return !!window.ccs.revealFile && (!ctx.state.web || !!ctx.state.web.local);
}
export function finderMac() {
  return ctx.state.web ? ctx.state.web.platform === 'darwin' : IS_MAC;
}
export function revealLabel(isDir) {
  if (isDir) return finderMac() ? 'Open in Finder' : 'Open folder';
  return finderMac() ? 'Reveal in Finder' : 'Show in folder';
}
/** the ⋯ menu of a linked file's preview tab (the same actions as its buttons). */
export function linkedMenuItems(ls, p) {
  const items = [];
  if (!ctx.state.web && window.ccs.linkedReveal) items.push([revealLabel(false), () => fileAction(window.ccs.linkedReveal, ls, p)]);
  if (window.ccs.linkedDownload) items.push(['Download', () => fileAction(window.ccs.linkedDownload, ls, p)]);
  items.push(['Copy path', () => copyPath(p)]);
  return items;
}
/** manage (261 e2): also rename, move, delete – where the server can (rp.manage / the preview's d.manage). */
export function fileMenuItems(dir, rel, isDir, manage = false) {
  const [first, last] = manage ? manageItems(dir, rel, isDir) : [[], []];
  const items = [];
  if (!isDir) items.push(['Open preview', () => openFileTab(dir, rel)]);
  items.push(...first);
  if (canReveal()) items.push([revealLabel(isDir), () => fileAction(window.ccs.revealFile, dir, rel)]);
  if (!isDir && window.ccs.downloadFile) items.push(['Download', () => fileAction(window.ccs.downloadFile, dir, rel)]);
  items.push(['Copy path', () => copyPath(absPath(dir, rel))]);
  items.push(['Copy relative path', () => copyPath(rel)]);
  items.push(...last);
  return items;
}
/** opts.below: under the button, its right edge on the button's (053: a window head's "⋯"); opts.back: called when
 * Esc closes the menu (the focus goes back, e.g. to the terminal). */
export function ctxMenu(e, items, opts = {}) {
  e.preventDefault();
  e.stopPropagation();
  closeCtxMenu();
  if (!items.length) return;
  // 063 B: ↑↓ Home End walk the items, Tab / Esc close it, the focus goes back to what opened it
  const a = document.activeElement;
  const opener = (e.currentTarget instanceof Element && e.currentTarget) || (a && a !== document.body ? a : null);
  const keys = (ev) => {
    const list = [...m.querySelectorAll('[role=menuitem]')];
    const i = list.indexOf(document.activeElement);
    const to = { ArrowDown: list[(i + 1) % list.length], ArrowUp: list[(i - 1 + list.length) % list.length], Home: list[0], End: list.at(-1) }[ev.key];
    if (to) return ev.preventDefault(), ev.stopPropagation(), to.focus();
    if (ev.key === 'Escape') return ev.preventDefault(), ev.stopPropagation(), closeCtxMenu(!opts.back), opts.back?.();
    if (ev.key === 'Tab') return ev.preventDefault(), ev.stopPropagation(), closeCtxMenu(true);
    // 063 E: a letter typed in the menu is not a shortcut of the page behind it (d would delete the selected automation)
    if (ev.key.length === 1) ev.stopPropagation();
    // 235 (APG Menu Button): typeahead – a letter goes to the next item starting with it
    if (isTypeKey(ev)) {
      const j = typeaheadIndex(list.map(itemLabel), i, typed(ev.key));
      if (j >= 0) ev.preventDefault(), list[j].focus();
    }
  };
  const typed = typeBuffer();
  const m = h(
    'div',
    { class: 'ctx-menu', role: 'menu', 'aria-label': opener?.getAttribute('aria-label') || 'Actions', onkeydown: keys },
    items.map(([label, fn]) => h('button', { role: 'menuitem', tabindex: '-1', onclick: (ev) => (ev.stopPropagation(), closeCtxMenu(true), fn()) }, label)),
  );
  ctxOpener = opener;
  if (opener?.getAttribute('aria-haspopup')) opener.setAttribute('aria-expanded', 'true');
  document.body.append(m);
  const r = e.currentTarget?.getBoundingClientRect?.();
  // opts.above: over the button, from its left edge (a row at the bottom of the left column)
  const x = opts.above && r ? r.left : opts.below && r ? r.right - m.offsetWidth : e.clientX || (r ? r.right : 0);
  const y = opts.above && r ? r.top - 4 - m.offsetHeight : opts.below && r ? r.bottom + 4 : e.clientY || (r ? r.bottom : 0);
  const left = Math.max(8, Math.min(x, window.innerWidth - m.offsetWidth - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - m.offsetHeight - 8));
  m.style.left = `${left}px`;
  m.style.top = `${top}px`;
  // 063 D: it grows from the corner at the button / pointer (pushed up or left by the window edge → that side)
  m.style.transformOrigin = `${opts.below || left < x - 1 ? 'right' : 'left'} ${opts.above || top < y - 1 ? 'bottom' : 'top'}`;
  m.querySelector('button')?.focus();
}
document.addEventListener('pointerdown', (e) => !e.target.closest?.('.ctx-menu') && closeCtxMenu(), true);
window.addEventListener('blur', () => closeCtxMenu());

// ----- Files: the tree -----
/** The file of the window on screen (its preview, editor or diff) when it is in this project; on a phone, where the panel lies
 * under the windows, the file of the window looked at last. */
function currentFile() {
  const t = ctx.isPhone() ? ctx.tabs.mru.map(ctx.tabOf).find((x) => x && x.type !== 'overview') : ctx.curTab();
  return t && t.dir === rp.dir && (t.type === 'diff' || (t.type === 'file' && !t.linked && !t.out)) ? t.path : null;
}
/** One row of the tree stands out: the folder a link led to, until another window comes – else the open file. No rebuild. */
function paintPicked() {
  const cur = currentFile();
  if (cur !== rp.cur) (rp.cur = cur), (rp.mark = null);
  const body = $('rpBody');
  const cls = rp.mark ? 'ft-sel' : 'ft-cur';
  const path = rp.mark || cur;
  const row = path && rp.tab === 'files' && !searching() ? body.querySelector(`.ft-row[data-path="${CSS.escape(path)}"]`) : null;
  for (const el of body.querySelectorAll('.ft-row:is(.ft-sel, .ft-cur)')) if (el !== row) el.classList.remove('ft-sel', 'ft-cur'), el.removeAttribute('aria-selected');
  if (!row) return;
  row.classList.remove('ft-sel', 'ft-cur');
  row.classList.add(cls);
  row.setAttribute('aria-selected', 'true');
}
const GIT_TXT = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', U: 'conflict', '?': 'untracked' };
const gitCls = (m) => (m === '?' ? 'n' : m === 'U' ? 'x' : String(m || '').toLowerCase()); // n = untracked, x = conflict
export const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
function treeNote(depth, text, cls = '') {
  const el = h('div', { class: `ft-row ft-note ${cls}` }, text);
  el.style.setProperty('--d', depth);
  return el;
}
function treeRows(rel, depth, out) {
  const node = rp.tree.get(rel);
  if (!node || node.loading) return out.push(treeNote(depth, 'loading…', 'dim')), out;
  if (node.error) return out.push(treeNote(depth, mark('error', node.error), 'err-text')), out;
  if (!node.entries.length) {
    const el = rp.manage && !isLocked(rel) ? emptyFolder(rp.dir, rel) : treeNote(depth, 'empty', 'dim');
    el.style.setProperty('--d', depth);
    out.push(el);
  }
  for (const e of node.entries) {
    const isDir = e.type === 'dir' || e.target === 'dir';
    const dead = e.type === 'symlink' && (e.outside || e.broken);
    const open = isDir && rp.expanded.has(e.path);
    const cls = ['ft-row', isDir ? 'ft-dir' : 'ft-file', e.name.startsWith('.') ? 'ft-hidden' : '', dead || e.type === 'other' ? 'ft-dead' : '', e.git ? `g-${gitCls(e.git)}` : ''].filter(Boolean).join(' ');
    const act = () => ((rp.mark = null), paintPicked(), dead || e.type === 'other' ? toast(e.outside ? 'the link points outside the project – not followed' : 'nothing to show', 'info') : isDir ? rpToggleDir(e.path) : openFileTab(rp.dir, e.path));
    // a link that leads nowhere has only what is done to the link itself
    const menu = (ev) => ctxMenu(ev, dead ? manageItems(rp.dir, e.path, false).flat() : fileMenuItems(rp.dir, e.path, isDir, rp.manage));
    const noMenu = dead && (!rp.manage || isLocked(e.path));
    const row = h(
      'div',
      {
        class: cls,
        ...(rp.manage ? dragProps(rp.dir, e.path) : {}),
        role: 'treeitem',
        tabindex: '0',
        'aria-expanded': isDir ? String(open) : null,
        'aria-label': `${e.name}${e.git ? `, ${isDir ? 'changed inside' : GIT_TXT[e.git] || e.git}` : ''}`,
        'data-path': e.path,
        title: `${e.path}${e.git ? ` – ${GIT_TXT[e.git] || e.git}${isDir ? ' inside' : ''}` : ''}${e.heavy ? ' – large folder, opens only on a click' : ''}`,
        onclick: act,
        onkeydown: (ev) => {
          if (rp.manage && rowKey(ev, rp.dir, e.path)) return;
          if (ev.key === 'Enter' || ev.key === ' ') return ev.preventDefault(), act();
          if (ev.key === 'ArrowRight' && isDir && !open) return ev.preventDefault(), rpToggleDir(e.path);
          if (ev.key === 'ArrowLeft' && isDir && open) return ev.preventDefault(), rpToggleDir(e.path);
          if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
            ev.preventDefault();
            const all = [...$('rpBody').querySelectorAll('.ft-row[role="treeitem"]')];
            const idx = all.indexOf(ev.currentTarget);
            const next = all[idx + (ev.key === 'ArrowDown' ? 1 : -1)];
            next?.focus();
          }
        },
        oncontextmenu: (ev) => !noMenu && menu(ev),
      },
      isDir ? h('span', { class: `ft-chev${open ? ' open' : ''}`, 'aria-hidden': 'true' }) : fileSign(e.name),
      nameNode(e.name, 'ft-name'),
      e.heavy ? h('span', { class: 'ft-tag' }, 'large') : null,
      e.type === 'symlink' ? h('span', { class: 'ft-tag' }, e.outside ? 'outside' : e.broken ? 'broken link' : 'link') : null,
      e.git ? (isDir ? h('span', { class: 'ft-gdot', title: 'changed inside' }) : h('span', { class: 'ft-git', title: GIT_TXT[e.git] || e.git }, e.git)) : null,
      noMenu ? null : h('button', { class: 'ft-more', title: 'More', 'aria-label': `More for ${e.name}`, 'aria-haspopup': 'menu', onclick: menu, onkeydown: (ev) => ev.stopPropagation() }, I('more')),
    );
    row.style.setProperty('--d', depth);
    out.push(row);
    if (open) treeRows(e.path, depth + 1, out);
  }
  if (node.truncated) out.push(treeNote(depth, `… ${node.total - node.entries.length} more not shown`, 'dim'));
  return out;
}

// ----- Changes: git status -----
async function gitWriteAction(fn, dir, rel, okMsg) {
  if (!fn) return;
  try {
    const r = await fn(dir, rel);
    if (!r?.ok) return toast(`✗ ${r?.error || 'git action failed'}`, 'err');
    if (okMsg) toast(okMsg, 'ok', { ms: 2000 });
    await rpStatus();
    const cur = ctx.curTab();
    if (cur.type === 'diff' && cur.dir === dir && (rel === '.' || cur.path === rel)) showFview(cur, { reload: true });
  } catch (e) {
    toast(`✗ ${e.message}`, 'err');
  }
}
function changeRow(f, group) {
  const name = f.path.replace(/\/$/, '').split('/').pop() + (f.dir ? '/' : '');
  const parent = f.path.replace(/\/$/, '').split('/').slice(0, -1).join('/');
  const m = group === 'staged' ? (f.x === 'M' || f.x === 'T' ? 'M' : f.x === 'C' ? 'A' : f.x) : group === 'untracked' ? '?' : f.conflict ? 'U' : f.y === 'D' ? 'D' : 'M';
  const act = () => (f.dir ? rpRevealDir(f.path) : openDiffTab(rp.dir, f.path, group === 'staged'));
  const rel = f.path.replace(/\/$/, '');
  const staged = group === 'staged';
  const fn = staged ? window.ccs.gitUnstage : window.ccs.gitStage;
  const verb = staged ? 'Unstage' : 'Stage';
  const stageBtn = fn && iconBtn(staged ? 'minus' : 'plus', `${verb} ${name}`, { title: verb, onclick: (e) => (e.stopPropagation(), gitWriteAction(fn, rp.dir, rel, `${verb}d ${name}`)) }, 15);
  const revBtn =
    group === 'changes' && !f.dir && window.ccs.gitRevert
      ? iconBtn('undo', `Discard the changes in ${name}`, { class: 'danger', title: 'Discard changes', onclick: (e) => (e.stopPropagation(), ctx.confirmDlg(`Discard all unstaged changes in ${f.path}?`, 'Discard changes', () => gitWriteAction(window.ccs.gitRevert, rp.dir, rel, `Reverted ${name}`))) }, 15)
      : null;
  return h(
    'div',
    {
      class: `ch-row g-${gitCls(m)}`,
      role: 'button',
      tabindex: '0',
      'data-row-key': `${group}:${f.path}`,
      title: `${f.path}${f.orig ? ` (from ${f.orig})` : ''} – ${GIT_TXT[m] || m}${f.dir ? ' folder – show in Files' : ' – open the diff'}`,
      onclick: act,
      onkeydown: (ev) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), act()),
      oncontextmenu: (ev) => f.y !== 'D' && f.x !== 'D' && ctxMenu(ev, fileMenuItems(rp.dir, rel, !!f.dir)),
    },
    h('span', { class: 'ft-git' }, m),
    nameNode(name, 'ch-name'),
    inFolder(`${f.orig ? `${f.orig} → ` : ''}${parent}`),
    h('span', { class: 'ch-acts', onkeydown: (ev) => ev.stopPropagation() }, revBtn, stageBtn),
  );
}
/** The panel's second row in Changes: the branch, its commits to push and to pull. */
function branchRow(s) {
  const name = s.detached ? `detached ${String(s.oid || '').slice(0, 7)}` : s.branch || '(no branch)';
  return h(
    'div',
    { class: 'ch-branch', title: `${name} · ${s.upstream || 'no upstream'}` },
    I('branch', 15),
    nameNode(name, 'ch-br-name'),
    s.ahead ? h('span', { class: 'ch-ab', title: `${s.ahead} commit(s) not pushed` }, `↑${s.ahead}`) : null,
    s.behind ? h('span', { class: 'ch-ab', title: `${s.behind} commit(s) to pull` }, `↓${s.behind}`) : null,
  );
}
function changesBody() {
  const s = rp.status;
  if (!s) return skel(4, 'rp-skel');
  if (!s.git) return h('div', { class: 'rp-none' }, h('div', {}, 'Not a git repository.'), h('div', { class: 'dim small' }, s.error || 'Changes show for folders under git.'));
  const files = s.files || [];
  const groups = [
    ['staged', 'Staged', files.filter((f) => f.staged)],
    ['changes', 'Changes', files.filter((f) => f.unstaged || f.conflict)],
    ['untracked', 'Untracked', files.filter((f) => f.untracked)],
  ];
  return [
    s.error ? h('div', { class: 'hint warn' }, `${s.error}`) : null,
    s.truncated ? h('div', { class: 'hint warn' }, 'too many changes – the list is cut') : null,
    files.length
      ? groups.map(([k, title, list]) =>
          list.length
            ? h(
                'section',
                { class: `ch-group ch-${k}` },
                h(
                  'div',
                  { class: 'ch-gtitle' },
                  title,
                  h('span', { class: 'ch-n' }, String(list.length)),
                  h('span', { class: 'spacer' }),
                  k === 'staged' && window.ccs.gitUnstage ? h('button', { type: 'button', class: 'rp-link', onclick: () => gitWriteAction(window.ccs.gitUnstage, rp.dir, '.', 'Unstaged all') }, 'Unstage all') : null,
                  k !== 'staged' && window.ccs.gitStage ? h('button', { type: 'button', class: 'rp-link', onclick: () => gitWriteAction(window.ccs.gitStage, rp.dir, '.', 'Staged all') }, 'Stage all') : null,
                ),
                list.map((f) => changeRow(f, k)),
              )
            : null,
        )
      : h('div', { class: 'rp-none dim' }, mark('check', 'No changes – the working tree is clean.')),
    files.length ? h('div', { class: 'rp-foot' }, 'Commit and push in a terminal or a session.') : null,
  ];
}

// ----- Automations: the project's automations with their last runs -----
const autosOf = () => (ctx.state.proj && ctx.state.proj.dir === rp.dir ? ctx.state.proj : null);
const autosSig = () => {
  const p = autosOf();
  return p
    ? JSON.stringify([
        p.schedules.map((s) => [s.id, s.name, s.enabled, s.nextLabel, s.scheduleLabel, s.error, s.runCount, s.state?.status, s.state?.line, s.state?.last?.error, s.state?.last?.note, (s.state?.history || []).map((e) => e.state)]),
        p.runs.filter((r) => r.kind === 'run').map((r) => [r.id, r.status, r.outcome]),
      ])
    : '';
};
function autosBody() {
  const p = autosOf();
  if (!p) return skel(4, 'rp-skel');
  if (!p.schedules.length)
    return h('div', { class: 'rp-none' }, h('div', { class: 'dim' }, 'No automations in this project yet.'), h('button', { class: 'btn ghost small', onclick: () => ctx.newMenu() }, '+ New automation'));
  return p.schedules.map((s) => {
    const runs = p.runs.filter((r) => r.kind === 'run' && r.scheduleId === s.id);
    const live = runs.some((r) => r.status === 'running');
    const st = autoState(s, errShort);
    const sign = { ok: I('check', 11), err: I('close', 11), wait: '?', note: '!' }[st.tone];
    return h(
      'div',
      { class: `rp-auto${s.enabled ? '' : ' off'}${live ? ' glow-working' : ''}`, 'data-task': s.id },
      h('span', { class: `rp-auto-st is-${st.tone}`, role: 'img', 'aria-label': st.label, title: st.label }, sign),
      h(
        'div',
        { class: 'rp-auto-main' },
        h('button', { class: 'rp-auto-name', title: 'Open the automation – its runs', onclick: () => ctx.openTaskView(s.id) }, s.name),
        st.head ? h('div', { class: `rp-auto-say is-${st.tone}`, title: [st.head, st.why].filter(Boolean).join(' – ') }, h('b', {}, st.head), st.why ? ` ${st.why}` : null) : null,
        h('div', { class: 'rp-auto-meta' }, autoWhen(s).map((t) => [h('span', {}, t), ' '])),
        ctx.miniHistory(runs, s),
      ),
      iconBtn('play', `Run now: ${s.name}`, { class: 'run-now', title: 'Run now', disabled: !!s.error, 'data-act': ctx.runKey(p.dir, s.id), onclick: () => ctx.runNow(s) }, 13),
    );
  });
}
/** The panel's second row in Automations: how many there are and how many of them failed the last time. */
function autosCount(p) {
  const failed = p.schedules.filter((s) => autoState(s).failed).length;
  const n = p.schedules.length;
  return h('div', { class: 'rp-sum' }, `${n} automation${n === 1 ? '' : 's'}`, failed ? h('b', {}, `${failed} failed`) : null);
}

/** One low row: the tab that is open has its name, the others are icons – so there is room for one more, also at 220 px. */
function paintHead() {
  const n = rp.status?.git ? (rp.status.files || []).length : 0;
  const add = !!rp.dir && rp.tab === 'files' && rp.manage;
  const sig = JSON.stringify([rp.tab, n, add && rp.dir, ctx.isPhone()]);
  if (sig === rp.head) return; // the tree is read again every few seconds: the focus and an open menu stay
  rp.head = sig;
  const head = $('rpHead');
  const had = head.contains(document.activeElement) ? document.activeElement.dataset.k : null;
  fill(
    head,
    ctx.backBtn('rpanel', ''),
    h(
      'div',
      { class: 'rp-tabs', role: 'tablist', 'aria-label': 'Side panel', 'data-n': String(RP_TABS.length) },
      RP_TABS.map(([k, label, icon]) => {
        const count = k === 'changes' && n ? String(n) : null;
        return h(
          'button',
          { type: 'button', class: rp.tab === k ? 'on' : '', role: 'tab', 'aria-selected': rp.tab === k ? 'true' : 'false', tabindex: rp.tab === k ? '0' : '-1', 'data-rptab': k, 'data-k': k, title: label, 'aria-label': count ? `${label}, ${count} changed` : label, onclick: () => setRpTab(k) },
          I(icon, 16),
          h('span', { class: 'rp-tab-name' }, label),
          count ? h('span', { class: 'rp-count' }, count) : null,
        );
      }),
    ),
    h('span', { class: 'spacer' }),
    add ? addBtn(rp.dir) : null,
    iconBtn('refresh', 'Refresh', { class: 'rp-refresh', 'data-k': 'refresh', onclick: rpRefresh }, 15),
    iconBtn('close', 'Hide the panel', { class: 'rp-x', 'data-k': 'close', onclick: () => toggleRp(false) }),
  );
  if (had) head.querySelector(`[data-k="${had}"]`)?.focus({ preventScroll: true });
}
/** The second row: the search in Files, the branch in Changes, the count in Automations – else the project's name. */
function paintSub() {
  const proj = ctx.state.snap?.projects.find((p) => p.dir === rp.dir);
  const find = rp.tab === 'files' && !!rp.dir && rp.search;
  const autos = rp.tab === 'automations' ? autosOf() : null;
  const row = rp.tab === 'changes' && rp.status?.git ? branchRow(rp.status) : autos?.schedules.length ? autosCount(autos) : h('div', { class: 'rp-path', title: proj?.dir }, proj ? proj.name : 'No project');
  $('rpSub').classList.toggle('hidden', find);
  fill($('rpSub'), find ? null : row);
  paintSearch(find, rp.dir, proj?.name || 'this project');
}

export function renderRpanel() {
  if (!rpVisible()) return;
  if (rp.dir !== ctx.state.dir) return rpEnsure();
  const sig = JSON.stringify([rp.dir, rp.tab, rp.ver, rp.tab === 'automations' ? autosSig() : '', ctx.isPhone(), ctx.selName()]);
  if (sig === rp.sig) return paintPicked();
  rp.sig = sig;
  paintHead();
  paintSub();
  // the tree comes back where it was when the search is left; another search starts at its top
  const now = rp.tab === 'files' && rp.dir ? searching() : '';
  if (now && !rp.was) rp.treeTop = $('rpBody').scrollTop;
  const keepScroll = now === rp.was ? $('rpBody').scrollTop : now ? 0 : rp.treeTop;
  rp.was = now;
  const had = document.activeElement?.closest?.('#rpBody :is([data-path], [data-row-key])');
  const focused = had && (had.dataset.path ? `[data-path="${CSS.escape(had.dataset.path)}"]` : `[data-row-key="${CSS.escape(had.dataset.rowKey)}"]`);
  if (!rp.dir) fill($('rpBody'), h('div', { class: 'rp-none dim' }, 'Select a project.'));
  else if (now) fill($('rpBody'), searchBody());
  else if (rp.tab === 'files') fill($('rpBody'), h('div', { class: 'ftree', role: 'tree', 'aria-label': 'Files' }, treeRows('', 0, [])));
  else if (rp.tab === 'changes') fill($('rpBody'), changesBody());
  else fill($('rpBody'), autosBody());
  paintPicked();
  $('rpBody').scrollTop = keepScroll;
  tighten($('rpanel'));
  if (focused) $('rpBody').querySelector(focused)?.focus({ preventScroll: true });
  if (rp.tab === 'automations') ctx.syncGlow($('rpBody'));
}

// the left column's width – drag its right edge like the right panel's (remembered; off on a phone, a drawer there)
const SIDE_W = 280;
const sideMaxW = () => Math.max(220, Math.min(420, window.innerWidth - 640));
function sideSetWidth(w, save = false) {
  const px = Math.round(Math.min(sideMaxW(), Math.max(220, Number(w) || SIDE_W)));
  document.documentElement.style.setProperty('--side-w', `${px}px`);
  // 063 B: a separator the keyboard moves (←→) – its width for screen readers
  const g = $('sideResize');
  if (g) g.setAttribute('aria-valuenow', String(px)), g.setAttribute('aria-valuemin', '220'), g.setAttribute('aria-valuemax', String(sideMaxW())), g.setAttribute('aria-valuetext', `${px} pixels`);
  if (save) lsSet('zb.sideW', String(px));
}
/** A column / panel edge dragged with the pointer. The drag always ends – released anywhere (window), capture lost
 * (the terminal, a rebuilt DOM, Electron), the window blurred, or a move with no button held – so the body's
 * col-resize class never sticks. While it lasts the terminal does not fit (no PTY resize per mouse move: the
 * program's screen would redraw dozens of times); one fit when it ends. `move(dx)` gets the distance from the start. */
export let layoutDragging = false;
export function dragGrip(grip, cls, { begin, move, done }) {
  let drag = null;
  const end = () => {
    if (!drag) return;
    const { id } = drag;
    drag = null;
    layoutDragging = false;
    document.body.classList.remove(cls);
    try {
      if (grip.hasPointerCapture?.(id)) grip.releasePointerCapture(id);
    } catch {}
    window.removeEventListener('pointerup', end, true);
    window.removeEventListener('pointercancel', end, true);
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('blur', end);
    done();
    requestAnimationFrame(() => ctx.termFitSoon(ctx.getTerm())); // the one PTY resize, after the layout settled
  };
  const onMove = (e) => {
    if (!drag) return;
    if (e.buttons === 0) return end(); // released where no pointerup reached us
    move(e.clientX - drag.x);
  };
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || ctx.isPhone()) return;
    e.preventDefault();
    if (drag) end();
    drag = { x: e.clientX, id: e.pointerId };
    begin();
    layoutDragging = true;
    try {
      grip.setPointerCapture(e.pointerId);
    } catch {}
    document.body.classList.add(cls);
    // window listeners (capture phase): with or without the grip's capture, the moves and the release reach us
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('blur', end);
  });
  grip.addEventListener('lostpointercapture', end);
}
(() => {
  const grip = $('sideResize');
  if (!grip) return;
  sideSetWidth(lsGet('zb.sideW') || SIDE_W);
  window.addEventListener('resize', () => sideSetWidth(lsGet('zb.sideW') || SIDE_W));
  let w0 = 0;
  dragGrip(grip, 'side-dragging', {
    begin: () => (w0 = $('sidebar').getBoundingClientRect().width),
    move: (dx) => sideSetWidth(w0 + dx),
    done: () => sideSetWidth($('sidebar').getBoundingClientRect().width, true),
  });
  grip.addEventListener('dblclick', () => sideSetWidth(SIDE_W, true));
  grip.addEventListener('keydown', (e) => {
    const d = e.key === 'ArrowLeft' ? -24 : e.key === 'ArrowRight' ? 24 : 0;
    if (d) e.preventDefault(), sideSetWidth($('sidebar').getBoundingClientRect().width + d, true);
  });
})();

// width: drag the left edge (pointer capture); remembered per browser
(() => {
  const grip = $('rpResize');
  let w0 = 0;
  dragGrip(grip, 'rp-dragging', {
    begin: () => (w0 = $('rpanel').getBoundingClientRect().width),
    move: (dx) => rpSetWidth(w0 - dx),
    done: () => rpSetWidth($('rpanel').getBoundingClientRect().width, true),
  });
  grip.addEventListener('dblclick', () => rpSetWidth(300, true));
  grip.addEventListener('keydown', (e) => {
    const d = e.key === 'ArrowLeft' ? 24 : e.key === 'ArrowRight' ? -24 : 0;
    if (d) e.preventDefault(), rpSetWidth($('rpanel').getBoundingClientRect().width + d, true);
  });
})();
$('rpanelBtn').addEventListener('click', () => toggleRp());
$('filesBtn').addEventListener('click', () => toggleRp(true));
window.matchMedia('(max-width: 600px)').addEventListener('change', () => applyRp());
window.addEventListener('resize', () => !ctx.isPhone() && rpSetWidth($('rpanel').style.getPropertyValue('--rp-w').replace('px', '')));

// ---------- a file's preview / a diff in a tab (021 e2b) ----------
// Text and code with line numbers (+ colours from viewer.js), markdown rendered like the chat (Source to see the
// text), images inline (web: GET /files/raw, desktop: ccs:fileData), PDF in its own tab / the default app, anything
// binary → Download / Reveal. R (or ↻) loads it again.
export const fv = { data: new Map(), source: new Set() };
export async function showFview(t, { reload = false } = {}) {
  $('fview').classList.remove('hidden');
  const cached = fv.data.get(t.key);
  // Auto-refresh stale file/diff tabs (>3s old) when returning so agent edits appear immediately!
  const stale = cached && Date.now() - (cached.at || 0) > 3000;
  if (!reload && cached && !stale) return renderFview(t);
  if (!cached) fv.data.set(t.key, null);
  renderFview(t, { loading: true });
  const seq = editSeq(t.key);
  const asked = t.path;
  let r;
  try {
    if (t.linked) {
      // a file an agent linked in Messages (src/linked-files.js) – the shape of readFile; image / SVG bytes:
      // GET /files/linked (web) or a data: URL (desktop)
      r = await window.ccs.linkedFile(t.linked, t.path);
      if (r?.ok && (r.kind === 'image' || r.kind === 'svg')) {
        if (window.ccs.linkedUrl) r.src = `${window.ccs.linkedUrl(t.linked, t.path)}&v=${Date.now()}`;
        else {
          const d = await window.ccs.linkedData(t.linked, t.path);
          if (d?.ok) r.src = d.url;
          else r.imgError = d?.error || 'no preview';
        }
      }
    } else if (t.out) {
      // a run's output (022 e3): GET /output/… · ccs:outputPreview → the shape of readFile
      const p = await window.ccs.outputPreview(t.out.runId, t.out.name);
      r = !p?.ok
        ? p
        : {
            ok: true,
            kind: p.kind === 'text' ? (/\.(md|mdx|markdown)$/i.test(t.path) ? 'markdown' : 'text') : p.kind === 'file' ? 'binary' : p.kind,
            content: p.text,
            src: p.src,
            size: p.size,
            imgError: p.kind === 'image' && !p.src ? 'too large for a preview' : null,
          };
    } else r = t.type === 'diff' ? await window.ccs.gitDiff(t.dir, t.path, { staged: !!t.staged, context: 25 /* folded in the view */ }) : await window.ccs.readFile(t.dir, t.path);
    if (r?.ok && t.type === 'file' && r.kind === 'image' && !t.out && !t.linked) {
      if (window.ccs.fileUrl) r.src = `${window.ccs.fileUrl(t.dir, t.path)}&v=${Date.now()}`;
      else {
        const d = await window.ccs.fileData(t.dir, t.path);
        if (d?.ok) r.src = d.url;
        else r.imgError = d?.error || 'no preview';
      }
    }
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  r ||= { ok: false, error: 'no answer' };
  if (t.path !== asked) return; // renamed or moved meanwhile: read again under the new name (file-manage.js followTabs)
  if (!keepsText(t.key, r, seq, reload)) fv.data.set(t.key, { ...r, at: Date.now() });
  if (ctx.tabs.shown === t.key) renderFview(t);
}
/** 215: "Open in default app" – the desktop app only, and only for types that run nothing (the server's word: d.openable). */
const openOutside = (t, d) => (ctx.state.web || !d?.openable || t.type !== 'file' || t.out ? null : t.linked ? window.ccs.linkedOpen && (() => fileAction(window.ccs.linkedOpen, t.linked, t.path)) : () => fileAction(window.ccs.openFile, t.dir, t.path));
function fvActions(t, d) {
  if (t.linked) {
    const L = t.linked;
    const p = t.path;
    return h(
      'div',
      { class: 'fv-acts' },
      d?.kind === 'pdf' && window.ccs.linkedUrl ? h('button', { class: 'btn primary small', onclick: () => window.open(window.ccs.linkedUrl(L, p), '_blank', 'noopener') }, 'Open PDF in a new tab') : null,
      d?.kind === 'pdf' && openOutside(t, d) ? h('button', { class: 'btn primary small', onclick: openOutside(t, d) }, 'Open PDF') : null,
      window.ccs.linkedDownload ? h('button', { class: 'btn ghost small', onclick: () => fileAction(window.ccs.linkedDownload, L, p) }, I('download'), 'Download') : null,
      h('button', { class: 'btn ghost small', onclick: (e) => ctx.copyStr(p, e.currentTarget) }, I('copy', 13), 'Copy path'),
      !ctx.state.web && window.ccs.linkedReveal ? h('button', { class: 'btn ghost small', onclick: () => fileAction(window.ccs.linkedReveal, L, p) }, revealLabel(false)) : null,
    );
  }
  if (t.out) {
    const { runId, name } = t.out;
    const act = (how) => () => fileAction(window.ccs.outputOpen, runId, name, how);
    return h(
      'div',
      { class: 'fv-acts' },
      d?.kind === 'pdf' ? h('button', { class: 'btn primary small', onclick: act('open') }, inBrowser() ? 'Open PDF in a new tab' : 'Open PDF') : null,
      h('button', { class: 'btn ghost small', onclick: act('save') }, I('download'), 'Download'),
      canReveal() ? h('button', { class: 'btn ghost small', onclick: act('reveal') }, revealLabel(false)) : null,
    );
  }
  const dl = window.ccs.downloadFile;
  return h(
    'div',
    { class: 'fv-acts' },
    t.type === 'file' && d?.kind === 'pdf' ? h('button', { class: 'btn primary small', onclick: () => fileAction(window.ccs.openFile, t.dir, t.path) }, inBrowser() ? 'Open PDF in a new tab' : 'Open PDF') : null,
    dl && t.type === 'file' ? h('button', { class: 'btn ghost small', onclick: () => fileAction(dl, t.dir, t.path) }, I('download'), 'Download') : null,
    canReveal() ? h('button', { class: 'btn ghost small', onclick: () => fileAction(window.ccs.revealFile, t.dir, t.path) }, revealLabel(false)) : null,
  );
}
function codeView(text, lang) {
  const lines = window.zbView.highlight(text, lang);
  if (lines.length > 1 && !lines[lines.length - 1].length) lines.pop(); // the file's last newline: no empty line
  const gut = h('pre', { class: 'cv-gut', 'aria-hidden': 'true' }, lines.map((_, i) => i + 1).join('\n'));
  const src = h('pre', { class: 'cv-src' }, h('code', {}, ctx.tokSpans(text, lang, lines)));
  return h('div', { class: `codeview${ctx.ux.getPref?.('codeWrap') ? ' wrap' : ''}` }, gut, src);
}
function fileBody(t, d) {
  const name = t.path.split('/').pop();
  const cut = d.truncated ? h('div', { class: 'hint warn fv-cut' }, `Only the first ${ctx.fmtSize(new TextEncoder().encode(d.content || '').length)} of ${ctx.fmtSize(d.size)} shown.`, fvActions(t, { kind: 'cut' })) : null;
  // 231: a project's text file opens in the editor (file-editor.js); Markdown also has its rendered Preview
  if (canEdit(t, d)) {
    if (d.kind === 'markdown' && mdPreview.has(t.key)) return h('div', { class: 'fv-md' }, ctx.md(editorText(t.key) ?? d.content ?? '', t.dir));
    const ed = editorNode(t, d, () => ctx.tabs.shown === t.key && renderFview(t));
    if (ed) return ed;
  }
  const why = readOnlyWhy(t, d);
  const note = why ? h('div', { class: 'fe-why dim small' }, why) : null;
  if (d.kind === 'text') return [cut, note, codeView(d.content || '', window.zbView.langOf(name))];
  if (d.kind === 'markdown') return [cut, note, fv.source.has(t.key) || (canEdit(t, d) && !offline()) /* the editor is loading */ ? codeView(d.content || '', 'md') : h('div', { class: 'fv-md' }, ctx.md(d.content || '', t.dir))];
  // HTML an agent linked – a static render in a sandboxed frame (no scripts, an opaque origin), or its source
  if (d.kind === 'html')
    return [cut, fv.source.has(t.key) ? codeView(d.content || '', 'html') : h('iframe', { class: 'fv-html', sandbox: '', referrerpolicy: 'no-referrer', title: name, srcdoc: d.content || '' })];
  if (d.kind === 'image' || d.kind === 'svg') {
    if (!d.src) return h('div', { class: 'fv-card' }, h('div', {}, `No preview: ${d.imgError || 'image'}`), fvActions(t, d));
    const imgWrap = h('div', { class: 'fv-img checker' }, h('img', { src: d.src, alt: name, onclick: () => imgWrap.classList.toggle('actual') }));
    return h('div', { class: 'fv-img-shell' }, h('div', { class: 'fv-img-bar dim small' }, 'Click image to toggle Fit / 100%'), imgWrap);
  }
  if (d.kind === 'pdf') {
    const src = t.linked ? window.ccs.linkedUrl?.(t.linked, t.path) || null : !t.out && window.ccs.fileUrl ? window.ccs.fileUrl(t.dir, t.path) : null;
    if (src) return h('div', { class: 'fv-pdf' }, h('div', { class: 'fv-pdf-bar' }, fvActions(t, d)), h('iframe', { src, title: name, class: 'fv-pdf-frame' }));
    return h('div', { class: 'fv-card' }, h('div', { class: 'fv-card-t' }, 'PDF document'), h('div', { class: 'dim small' }, inBrowser() ? 'It opens in a new browser tab (the browser’s own PDF viewer).' : 'It opens in your default PDF app.'), fvActions(t, d));
  }
  return h('div', { class: 'fv-card' }, h('div', { class: 'fv-card-t' }, 'Binary file – no preview'), h('div', { class: 'dim small' }, `${ctx.fmtSize(d.size)}`), fvActions(t, d));
}
function diffTextNode(text, lang, segs = null) {
  if (segs) {
    return segs.map(([changed, chunk]) => (changed ? h('mark', { class: 'df-word' }, chunk) : chunk));
  }
  if (lang) return ctx.tokSpans(text, lang);
  return text;
}
function diffRow(l, lang = null, segs = null) {
  return h('div', { class: `df-row df-${l.t}` }, h('span', { class: 'df-n' }, l.old ?? ''), h('span', { class: 'df-n' }, l.new ?? ''), h('span', { class: 'df-s' }, l.t === 'add' ? '+' : l.t === 'del' ? '−' : ''), h('span', { class: 'df-t' }, diffTextNode(l.text, lang, segs)));
}
function pairDiffLines(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].t === 'del') {
      const dels = [];
      const adds = [];
      while (i < lines.length && lines[i].t === 'del') dels.push(lines[i++]);
      while (i < lines.length && lines[i].t === 'add') adds.push(lines[i++]);
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) {
        const a = dels[k] || null;
        const b = adds[k] || null;
        const wd = a && b ? window.zbView.wordDiff(a.text, b.text) : null;
        out.push({ a, b, wd });
      }
    } else if (lines[i].t === 'add') {
      out.push({ a: null, b: lines[i++], wd: null });
    } else {
      const l = lines[i++];
      out.push({ a: l, b: l, ctx: true });
    }
  }
  return out;
}
function diffBody(t, d) {
  if (d.binary) return h('div', { class: 'fv-card' }, h('div', { class: 'fv-card-t' }, 'Binary file changed'), h('div', { class: 'dim small' }, 'No text diff for binary files.'));
  const p = window.zbView.parseDiff(d.diff);
  if (!p.hunks.length)
    return h('div', { class: 'fv-card' }, h('div', {}, t.staged ? 'Nothing staged in this file any more.' : 'No unstaged changes in this file any more (committed, reverted or staged).'), h('div', { class: 'dim small' }, 'Refresh Changes in the side panel.'));
  const lang = window.zbView.langOf(t.path);
  const sbs = !!ctx.ux.getPref?.('diffSideBySide') && !ctx.isPhone();
  let add = 0;
  let del = 0;
  const rows = [];
  const hunkNodes = [];
  for (const hk of p.hunks) {
    const hkNode = h('div', { class: 'df-hunk' }, hk.header);
    hunkNodes.push(hkNode);
    rows.push(hkNode);
    for (const l of hk.lines) l.t === 'add' ? add++ : l.t === 'del' ? del++ : 0;
    for (const seg of window.zbView.foldLines(hk.lines, 3)) {
      if (seg.lines) {
        if (sbs) {
          for (const pr of pairDiffLines(seg.lines)) {
            rows.push(
              h(
                'div',
                { class: 'df-sbs-row' },
                h('div', { class: `df-cell df-${pr.a ? pr.a.t : 'empty'}` }, h('span', { class: 'df-n' }, pr.a?.old ?? ''), h('span', { class: 'df-t' }, pr.a ? diffTextNode(pr.a.text, lang, pr.wd?.a) : '')),
                h('div', { class: `df-cell df-${pr.b ? pr.b.t : 'empty'}` }, h('span', { class: 'df-n' }, pr.b?.new ?? ''), h('span', { class: 'df-t' }, pr.b ? diffTextNode(pr.b.text, lang, pr.wd?.b) : '')),
              ),
            );
          }
        } else {
          for (const pr of pairDiffLines(seg.lines)) {
            if (pr.ctx) rows.push(diffRow(pr.a, lang));
            else {
              if (pr.a) rows.push(diffRow(pr.a, lang, pr.wd?.a));
              if (pr.b) rows.push(diffRow(pr.b, lang, pr.wd?.b));
            }
          }
        }
      } else {
        const btn = h(
          'button',
          {
            class: 'df-fold',
            onclick: () =>
              btn.replaceWith(
                ...seg.fold.map((l) =>
                  sbs
                    ? h(
                        'div',
                        { class: 'df-sbs-row' },
                        h('div', { class: 'df-cell df-ctx' }, h('span', { class: 'df-n' }, l.old ?? ''), h('span', { class: 'df-t' }, diffTextNode(l.text, lang))),
                        h('div', { class: 'df-cell df-ctx' }, h('span', { class: 'df-n' }, l.new ?? ''), h('span', { class: 'df-t' }, diffTextNode(l.text, lang))),
                      )
                    : diffRow(l, lang),
                ),
              ),
          },
          `${seg.fold.length} unchanged line${seg.fold.length === 1 ? '' : 's'}`,
        );
        rows.push(btn);
      }
    }
  }
  let hunkIdx = -1;
  const navHunk = (delta) => {
    if (!hunkNodes.length) return;
    hunkIdx = (hunkIdx + delta + hunkNodes.length) % hunkNodes.length;
    hunkNodes[hunkIdx].scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  return [
    h(
      'div',
      { class: 'df-sum' },
      d.untracked ? h('span', { class: 'pill small' }, 'new file') : null,
      h('span', { class: 'df-plus' }, `+${add}`),
      h('span', { class: 'df-minus' }, `−${del}`),
      t.staged ? h('span', { class: 'dim' }, 'staged') : h('span', { class: 'dim' }, d.untracked ? 'untracked' : 'unstaged'),
      h('span', { class: 'spacer' }),
      hunkNodes.length > 1
        ? [
            h('button', { type: 'button', class: 'btn ghost tiny', title: 'Previous hunk', onclick: () => navHunk(-1) }, I('arrow-up', 12)),
            h('button', { type: 'button', class: 'btn ghost tiny', title: 'Next hunk', onclick: () => navHunk(1) }, I('arrow-down', 12)),
          ]
        : null,
      !ctx.isPhone()
        ? h(
            'div',
            { class: 'seg fv-mode' },
            h('button', { type: 'button', class: sbs ? '' : 'on', onclick: () => (ctx.ux.setPref?.('diffSideBySide', false), renderFview(t)) }, 'Unified'),
            h('button', { type: 'button', class: sbs ? 'on' : '', onclick: () => (ctx.ux.setPref?.('diffSideBySide', true), renderFview(t)) }, 'Split'),
          )
        : null,
    ),
    d.truncated ? h('div', { class: 'hint warn' }, 'The diff is too long – only its beginning is shown.') : null,
    h('div', { class: `diffview${sbs ? ' sbs' : ''}` }, rows),
  ];
}
export function renderFview(t, { loading = false } = {}) {
  const d = fv.data.get(t.key);
  const isMd = t.type === 'file' && d?.ok && (d.kind === 'markdown' || d.kind === 'html'); // Preview / Source
  const isText = t.type === 'file' && d?.ok && (d.kind === 'text' || d.kind === 'markdown');
  const hasGitChange = t.type === 'file' && !t.out && !t.linked && (rp.status?.files || []).some((f) => f.path === t.path);
  const edit = canEdit(t, d) && (!offline() || hasEditor(t.key)); // 231: the editor (file-editor.js)
  const edMd = edit && d.kind === 'markdown';
  const wrapOn = edit ? wrapPref() : !!ctx.ux.getPref?.('codeWrap');
  // the body first: it creates the file's editor, whose Save the header shows
  const body = !d ? skel(6, 'fv-skel') : !d.ok ? h('div', { class: 'fv-card err-card' }, mark('error', d.error || 'cannot open')) : t.type === 'diff' ? diffBody(t, d) : fileBody(t, d);
  const head = h(
    'div',
    { class: 'd-head fv-head' },
    ctx.backBtn('fview', ''), // only ‹ on a phone – the file name needs the room (Preview / Source and icons beside it)
    h(
      'div',
      { class: `d-title fv-title${fileDirty(t.key) ? ' fe-dirty' : ''}`, title: fileDirty(t.key) ? 'Unsaved changes' : null },
      h('span', { class: 'fv-name' }, t.path.split('/').pop()),
      t.type === 'diff' ? h('span', { class: 'pill small muted' }, t.staged ? 'staged' : 'diff') : null,
      t.out
        ? h('div', { class: 'fv-path dim small' }, `output "${t.out.name}" of a run`)
        : h('div', { class: 'fv-path dim small mono', title: t.linked ? t.path : absPath(t.dir, t.path) }, t.linked ? t.path.replace(/^(.{12}).{8,}(.{40})$/, '$1…$2') : t.path),
    ),
    edMd
      ? h(
          'div',
          { class: 'seg fv-mode' },
          h('button', { class: mdPreview.has(t.key) ? '' : 'on', onclick: () => (mdPreview.delete(t.key), renderFview(t)) }, 'Edit'),
          h('button', { class: mdPreview.has(t.key) ? 'on' : '', onclick: () => (mdPreview.add(t.key), renderFview(t)) }, 'Preview'),
        )
      : isMd
        ? h(
            'div',
            { class: 'seg fv-mode' },
            h('button', { class: fv.source.has(t.key) ? '' : 'on', onclick: () => (fv.source.delete(t.key), renderFview(t)) }, 'Preview'),
            h('button', { class: fv.source.has(t.key) ? 'on' : '', onclick: () => (fv.source.add(t.key), renderFview(t)) }, 'Source'),
          )
        : null,
    isText ? h('button', { type: 'button', class: `btn ghost tiny${wrapOn ? ' on' : ''}`, title: 'Toggle line wrap', onclick: () => (edit ? setWrap(!wrapOn) : ctx.ux.setPref?.('codeWrap', !wrapOn), renderFview(t)) }, 'Wrap') : null,
    isText ? h('button', { type: 'button', class: 'btn ghost tiny', title: 'Copy file contents', onclick: (e) => ctx.copyStr(editorText(t.key) ?? d.content ?? '', e.currentTarget) }, I('copy', 13), 'Copy') : null,
    d?.kind !== 'pdf' && openOutside(t, d) ? h('button', { type: 'button', class: 'btn ghost tiny', title: 'Open this file in your default app', onclick: openOutside(t, d) }, 'Open in default app') : null,
    hasGitChange ? h('button', { type: 'button', class: 'btn ghost tiny', title: 'View git diff', onclick: () => openDiffTab(t.dir, t.path, false) }, 'Diff') : null,
    t.type === 'file' ? null : h('button', { class: 'btn ghost tiny', title: 'Open the file', onclick: () => openFileTab(t.dir, t.path) }, 'File'),
    edit ? headBits(t) : null,
    h('button', { class: `btn ghost tiny fv-reload${loading ? ' busy' : ''}`, title: 'Refresh (r)', 'aria-label': 'Refresh', onclick: () => showFview(t, { reload: true }) }, I('refresh')),
    t.linked
      ? h('button', { class: 'btn ghost tiny', title: 'More', 'aria-label': 'More', 'aria-haspopup': 'menu', onclick: (e) => ctxMenu(e, linkedMenuItems(t.linked, t.path)) }, I('more'))
      : t.out
        ? d?.ok && d.kind !== 'pdf' && d.kind !== 'binary'
          ? fvActions(t, d)
          : null
        : h('button', { class: 'btn ghost tiny', title: 'More', 'aria-label': 'More', 'aria-haspopup': 'menu', onclick: (e) => ctxMenu(e, fileMenuItems(t.dir, t.path, false, t.type === 'file' && d?.manage === true).filter(([l]) => l !== 'Open preview')) }, I('more')),
  );
  const meta =
    d?.ok && t.type === 'file'
      ? h('div', { class: 'fv-meta dim small' }, [ctx.fmtSize(d.size), d.mtime ? `modified ${new Date(d.mtime).toLocaleString()}` : '', d.kind === 'text' ? window.zbView.langOf(t.path) || 'text' : d.kind].filter(Boolean).join(' · '))
      : null;
  const keepScroll = d && fv.shownKey === t.key ? $('fview').scrollTop : 0;
  // 231: the editor already on screen stays where it is (moving it would take its focus) – only the header changes
  const oldBody = body?.classList?.contains('fe') && body.parentElement?.classList.contains('fv-body') && body.parentElement.parentElement === $('fview') ? body.parentElement : null;
  if (oldBody) {
    for (const n of [...$('fview').childNodes]) if (n !== oldBody) n.remove();
    oldBody.before(...[head, meta].filter(Boolean));
  } else fill($('fview'), head, meta, h('div', { class: 'fv-body' }, body));
  fv.shownKey = t.key;
  $('fview').scrollTop = keepScroll;
}
setFviewRenderer(renderFview);
wireFiles({ rp, load: rpLoad, status: rpStatus, render: renderRpanel, openFile: openFileTab, leaveSearch });
wireSearch({ rp, render: renderRpanel, openFile: openFileTab, showFolder });
tightenOn($('rpanel'), $('rpBody'));
// a row keeps the focus when the panel is built anew or a menu closes: its ring is for the keyboard only, and a focus given
// by code shows one after a click too – so the panel remembers what was used last
for (const [type, on] of [['pointerdown', true], ['keydown', false]]) document.addEventListener(type, () => $('rpanel').classList.toggle('by-pointer', on), true);
wireDrop($('rpBody'));
