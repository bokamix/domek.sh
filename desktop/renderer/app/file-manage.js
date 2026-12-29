// 261 e2: tidying a project's files in the Files panel – new file / folder, rename, move (a menu, or a drag in the tree),
// delete, upload into a folder. The server does it and decides (src/files/ops.js): nothing is ever replaced, a taken name
// comes back as an answer and is asked about here. The actions show only where the server says it has them
// (listDir / readFile → manage: true): a computer with an older domek.sh shows its files as before.
// An open tab goes along with its file, unsaved text included; deleting a file with unsaved changes says so.
// 260: the page works on one computer for its whole life, so all of it happens where the files shown are.
import { ctx } from './ctx.js';
import { $, fill, h, I, mark, offline, toast } from './helpers.js';
import { carryEditor, dropEditor, fileDirty, savesWait } from './file-editor.js';
import { iconBtn, nameNode } from './panel-rows.js';

/** right-panel.js gives its part (no import cycle): { rp, load(rel) → Promise, status(), render(), openFile(dir, rel), leaveSearch() }. */
let panel = null;
export const wireFiles = (p) => (panel = p);

const UPLOAD_MAX = 25 * 1024 * 1024; // the server's (src/files/uploads.js)
const nameOf = (rel) => rel.split('/').pop();
const parentOf = (rel) => rel.split('/').slice(0, -1).join('/');
const joined = (folder, name) => (folder ? `${folder}/${name}` : name);
const under = (rel, top) => rel === top || rel.startsWith(`${top}/`);
const whole = (rel) => rel || 'the project folder';
/** The app's data and git: shown, never changed from here (the server refuses it too). */
export const isLocked = (rel) => rel.split('/').some((s) => /^\.(git|domek|zenoblue|zenobot|cc-scheduler)$/i.test(s));
const canUpload = () => !!(window.ccs.uploadFile || window.ccs.projectFileData);

/** A method of window.ccs → always an answer. */
async function call(name, ...args) {
  if (offline()) return { ok: false, error: 'Offline – try again when the connection is back.' };
  try {
    return (await window.ccs[name](...args)) || { ok: false, error: 'no answer' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** The folders of the tree that changed are read again; `show`: the row to go to. */
async function refreshTree(dir, folders, show = null) {
  const { rp } = panel;
  if (rp.dir !== dir) return;
  if (show) {
    panel.leaveSearch();
    const parts = parentOf(show).split('/').filter(Boolean);
    parts.forEach((_, i) => rp.expanded.add(parts.slice(0, i + 1).join('/')));
    rp.ver++;
  }
  const want = new Set([...folders, ...(show ? [...rp.expanded].filter((d) => under(show, d)) : [])]);
  await Promise.all([...want].filter((d) => !d || rp.expanded.has(d) || rp.tree.has(d)).map(panel.load));
  panel.status();
  panel.render();
  if (show && !ctx.modalOpen?.()) row(show)?.focus();
}
const row = (rel) => $('rpBody').querySelector(`.ft-row[data-path="${CSS.escape(rel)}"]`);

// ---------- names ----------
/** A small dialog with one name. submit(name) → an error to show, or nothing: done. */
function askName({ title, label, value = '', yes, submit }) {
  const input = h('input', { type: 'text', class: 'fm-name', value, autofocus: true, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', enterkeyhint: 'done', maxlength: '255', 'aria-label': 'Name' });
  const err = h('div', { class: 'form-err fm-err', role: 'alert' });
  let busy = false;
  const go = async () => {
    if (busy) return;
    const name = input.value.trim();
    // said here: "a/b" would be read as a folder
    const bad = !name ? 'Type a name.' : /[/\\]/.test(name) ? 'The name cannot contain / or \\.' : null;
    if (bad) return void (fill(err, mark('error', bad)), input.focus());
    ok.disabled = busy = true;
    const no = await submit(name);
    ok.disabled = busy = false;
    if (!box.isConnected) return;
    if (no) return void (fill(err, mark('error', no)), input.focus(), input.select());
  };
  const ok = h('button', { type: 'button', class: 'btn primary fm-ok', onclick: go }, yes);
  input.addEventListener('keydown', (e) => e.key === 'Enter' && !e.isComposing && (e.preventDefault(), go()));
  input.addEventListener('input', () => fill(err));
  const box = ctx.dialogBox(title, [h('label', { class: 'fm-field' }, h('span', { class: 'dim small' }, label), input), err], [h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn', onclick: ctx.closeModal }, 'Cancel'), ok], 'small fm-dlg');
  ctx.openModal(box);
  // the name without its extension is selected: typing renames "report.md" to "x.md"
  const dot = value.lastIndexOf('.');
  requestAnimationFrame(() => input.setSelectionRange(0, dot > 0 ? dot : value.length));
}
export function newDlg(dir, folder, what) {
  const file = what === 'file';
  askName({
    title: file ? 'New file' : 'New folder',
    label: `In ${whole(folder)}`,
    yes: 'Create',
    submit: async (name) => {
      const rel = joined(folder, name);
      const r = await call(file ? 'newFile' : 'newFolder', dir, rel);
      if (!r.ok) return r.taken ? `“${name}” already exists here. Choose another name.` : r.error;
      ctx.closeModal();
      await refreshTree(dir, [folder], rel);
      if (file) panel.openFile(dir, rel); // a new folder is said by its row, which has the focus
    },
  });
}

// ---------- rename · move ----------
const plainTab = (t, dir) => t.dir === dir && ((t.type === 'file' && !t.linked && !t.out) || t.type === 'diff');
/** The tabs of `from` and of everything in it: [{ t, path: the new one, key }]. */
const tabsUnder = (dir, from, to) =>
  ctx.tabs.list
    .filter((t) => plainTab(t, dir) && under(t.path, from))
    .map((t) => ((path) => ({ t, path, key: ctx.tabKey({ ...t, path }) }))(to + t.path.slice(from.length)));
/** The open tabs follow the file: the same tab object under its new path – editor, cursor and unsaved text stay. */
function followTabs(list) {
  const { tabs, fv } = ctx;
  for (const { t, path, key } of list) {
    const old = t.key;
    Object.assign(t, { path, title: nameOf(path), key });
    if (fv.data.has(old)) (fv.data.set(key, fv.data.get(old) && { ...fv.data.get(old), at: 0 }), fv.data.delete(old));
    for (const s of [fv.source, ctx.unreadTabs]) if (s.delete(old)) s.add(key);
    if (fv.shownKey === old) fv.shownKey = key;
    if (tabs.active === old) tabs.active = key;
    if (tabs.shown === old) tabs.shown = key;
    for (const d of Object.keys(tabs.last)) if (tabs.last[d] === old) tabs.last[d] = key;
    tabs.mru = tabs.mru.map((k) => (k === old ? key : k));
    carryEditor(old, t);
    if (tabs.shown === key) ctx.showFview(t, { reload: true }); // another extension: other colours, or a preview
  }
  if (!list.length) return;
  ctx.saveTabs();
  ctx.renderTabbar();
}
/** → an error, or null: moved. back: this is the Undo. */
async function move(dir, from, to, { back = false } = {}) {
  const list = tabsUnder(dir, from, to);
  // a tab left at the new name (its file went away): its text must not be mistaken for the moved file's
  const stale = list.map((x) => ctx.tabs.list.find((t) => t.key === x.key)).filter((t) => t && !list.some((x) => x.t === t));
  const typed = stale.find((t) => fileDirty(t.key));
  if (typed) return `“${nameOf(typed.path)}” is open in a tab with unsaved changes. Save or close it first.`;
  const r = await savesWait(list.map((x) => x.t.key), () => call('moveEntry', dir, from, to));
  if (!r.ok) return r.taken ? `“${nameOf(to)}” already exists in ${whole(parentOf(to))}.` : r.error;
  for (const t of stale) ctx.detachTab(t.key, { record: false });
  followTabs(list.filter((x) => ctx.tabs.list.includes(x.t)));
  const { rp } = panel;
  if (rp.dir === dir && r.dir) {
    for (const d of [...rp.expanded]) if (under(d, from)) (rp.expanded.delete(d), rp.expanded.add(to + d.slice(from.length)));
    for (const d of [...rp.tree.keys()]) if (d && under(d, from)) rp.tree.delete(d);
  }
  await refreshTree(dir, [parentOf(from), parentOf(to), ...[...rp.expanded].filter((d) => under(d, to))], to);
  const renamed = parentOf(from) === parentOf(to);
  const undo = back ? {} : { action: { label: 'Undo', run: async () => ((no) => no && toast(`✗ ${no}`, 'err'))(await move(dir, to, from, { back: true })) } };
  toast(back ? `✓ “${nameOf(to)}” is back` : renamed ? `✓ Renamed to “${nameOf(to)}”` : `✓ “${nameOf(to)}” moved to ${whole(parentOf(to))}`, 'info', undo);
  return null;
}
export function renameDlg(dir, rel) {
  askName({
    title: 'Rename',
    label: rel,
    value: nameOf(rel),
    yes: 'Rename',
    submit: async (name) => {
      if (name === nameOf(rel)) return void ctx.closeModal();
      const no = await move(dir, rel, joined(parentOf(rel), name));
      if (no) return no;
      ctx.closeModal();
      row(joined(parentOf(rel), name))?.focus();
    },
  });
}
/** "Move to…": the project's folders, one level at a time. */
export function moveDlg(dir, rel, isDir) {
  const list = h('div', { class: 'fm-list' });
  const where = h('div', { class: 'fm-where small', 'aria-live': 'polite' });
  const err = h('div', { class: 'form-err fm-err', role: 'alert' });
  let at = parentOf(rel);
  let busy = false;
  const go = async () => {
    if (busy) return;
    busy = ok.disabled = true;
    const no = await move(dir, rel, joined(at, nameOf(rel)));
    busy = false;
    if (!box.isConnected) return;
    if (!no) return void (ctx.closeModal(), row(joined(at, nameOf(rel)))?.focus());
    ok.disabled = false;
    fill(err, mark('error', no));
  };
  const ok = h('button', { type: 'button', class: 'btn primary fm-ok', onclick: go }, 'Move here');
  const line = (label, to, ic) => h('button', { type: 'button', class: 'fm-row', onclick: () => open(to, true) }, ic, h('span', { class: 'fm-row-t' }, label), h('span', { class: 'ft-chev', 'aria-hidden': 'true' }));
  async function open(folder, focus = false) {
    at = folder;
    fill(err);
    fill(where, h('span', { class: 'dim' }, 'To: '), h('b', {}, whole(folder)));
    ok.disabled = folder === parentOf(rel);
    fill(list, h('div', { class: 'dim small fm-none' }, 'loading…'));
    const r = await call('listDir', dir, folder);
    if (at !== folder || !box.isConnected) return;
    const dirs = r.ok ? r.entries.filter((e) => (e.type === 'dir' || e.target === 'dir') && !isLocked(e.path) && !(isDir && e.path === rel)) : [];
    fill(
      list,
      folder ? line('Up one folder', parentOf(folder), I('arrow-up', 14)) : null,
      r.ok ? null : h('div', { class: 'form-err fm-none' }, r.error),
      dirs.map((e) => line(e.name, e.path, h('span', { class: 'fic fic-dir', 'aria-hidden': 'true' }))),
      r.ok && !dirs.length ? h('div', { class: 'dim small fm-none' }, 'No folders in here.') : null,
    );
    if (focus) (list.querySelector('.fm-row') || ok).focus();
  }
  const box = ctx.dialogBox(`Move “${nameOf(rel)}”`, [where, list, err], [h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn', onclick: ctx.closeModal }, 'Cancel'), ok], 'small fm-dlg fm-move');
  ctx.openModal(box);
  open(at, true);
}

// ---------- delete ----------
export async function deleteDlg(dir, rel) {
  const i = await call('entryInfo', dir, rel);
  if (!i.ok) return toast(`✗ ${i.error}`, 'err');
  ask(!i.trash, null);
  function ask(permanent, why) {
    const n = i.count || 0;
    const things = !n ? '' : ` and ${i.more ? `everything (${n}+ things)` : n === 1 ? 'the 1 thing' : `all ${n} things`} in it`;
    const what = i.kind === 'dir' ? `the folder “${i.name}”${things || ' (it is empty)'}` : i.kind === 'link' ? `the link “${i.name}”` : `“${i.name}”`;
    const typed = tabsUnder(dir, rel, rel).filter((x) => x.t.type === 'file' && fileDirty(x.t.key));
    const on = window.ccs.machineState?.()?.name;
    ctx.confirmDlg(
      [
        h('div', {}, permanent ? `Delete ${what} for good?` : `Move ${what} to the Trash${on ? ` of “${on}”` : ''}?`),
        permanent ? h('div', { class: 'fm-more fm-warn' }, why ? `${why[0].toUpperCase()}${why.slice(1)}. ` : `${on ? `“${on}”` : 'This computer'} has no Trash. `, h('b', {}, 'This cannot be undone.')) : null,
        i.kind === 'link' ? h('div', { class: 'fm-more dim' }, 'What the link points to stays.') : null,
        i.git ? h('div', { class: 'fm-more' }, 'It holds a git repository – its history goes too.') : null,
        typed.length ? h('div', { class: 'fm-more fm-warn' }, `Unsaved changes in ${typed.map((x) => `“${nameOf(x.t.path)}”`).join(', ')} are lost.`) : null,
      ],
      permanent ? 'Delete for good' : 'Move to Trash',
      async () => {
        const tabs = tabsUnder(dir, rel, rel).filter((x) => x.t.type === 'file').map((x) => x.t.key);
        const r = await savesWait(tabs, () => call('deleteEntry', dir, rel, { id: i.id, permanent }));
        if (r.noTrash && !permanent) return ask(true, r.error);
        if (!r.ok) return void (toast(`✗ “${i.name}” was not deleted: ${r.error}`, 'err'), refreshTree(dir, [parentOf(rel)]));
        for (const k of tabs) (dropEditor(k), ctx.detachTab(k, { record: false }));
        const { rp } = panel;
        const rows = [...$('rpBody').querySelectorAll('.ft-row[data-path]')].map((e) => e.dataset.path);
        const next = rows.slice(rows.indexOf(rel) + 1).find((p) => !under(p, rel)) || rows[rows.indexOf(rel) - 1];
        if (rp.dir === dir) for (const m of [rp.expanded, rp.tree]) for (const d of [...m.keys()]) if (d && under(d, rel)) m.delete(d);
        await refreshTree(dir, [parentOf(rel)]);
        if (next && !ctx.modalOpen()) row(next)?.focus({ preventScroll: true });
        toast(permanent ? `✓ “${i.name}” deleted` : `✓ “${i.name}” is in the Trash`);
      },
    );
  }
}

// ---------- upload ----------
const up = { list: [], now: null, done: 0, total: 0, running: false };
function paintUp() {
  let el = $('rpUp');
  if (!el) $('rpBody').before((el = h('div', { id: 'rpUp', class: 'rp-up hidden', role: 'status' })));
  el.classList.toggle('hidden', !up.now);
  if (!up.now) return;
  const pct = Math.round(up.now.p * 100);
  if (el._of !== up.now) {
    el._of = up.now;
    fill(el, h('div', { class: 'rp-up-t' }, I('upload', 14), nameNode(up.now.file.name, 'rp-up-n'), h('span', { class: 'rp-up-of' }, up.total > 1 ? `${up.done + 1} of ${up.total} · ` : '', h('span', { class: 'rp-up-p', 'aria-hidden': 'true' }))), h('div', { class: 'rp-up-bar' }, h('i')));
  }
  el.querySelector('.rp-up-p').textContent = `${pct}%`;
  el.querySelector('.rp-up-bar i').style.width = `${pct}%`;
}
async function sendOne(x, keepBoth) {
  if (x.file.size > UPLOAD_MAX) return { ok: false, error: `too large (max ${UPLOAD_MAX / 1024 / 1024} MB)` };
  if (offline()) return { ok: false, error: 'offline' };
  const on = (p) => ((x.p = p), paintUp());
  try {
    if (window.ccs.uploadFile) return await window.ccs.uploadFile('project', x.dir, x.folder, x.file, on, { keepBoth });
    const bytes = new Uint8Array(await x.file.arrayBuffer());
    on(0.5);
    return await window.ccs.projectFileData(x.dir, x.folder, x.file.name, bytes, { keepBoth });
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
/** Files into a folder of the project, one after another. */
export async function uploadFiles(dir, folder, files, { keepBoth = false } = {}) {
  up.list.push(...files.map((file) => ({ dir, folder, file, p: 0, keepBoth })));
  up.total += files.length;
  if (up.running) return;
  up.running = true;
  const ok = [];
  const failed = [];
  const taken = [];
  for (let x = up.list.shift(); x; x = up.list.shift()) {
    up.now = x;
    paintUp();
    const r = await sendOne(x, x.keepBoth);
    (r?.ok ? ok : r?.taken ? taken : failed).push({ ...x, name: r?.files?.[0]?.name || x.file.name, error: r?.error || 'no answer' });
    up.done++;
  }
  Object.assign(up, { now: null, done: 0, total: 0, running: false });
  paintUp();
  const last = ok.at(-1);
  if (last) {
    toast(`✓ Uploaded ${ok.length === 1 ? `“${last.name}”` : `${ok.length} files`} to ${whole(last.folder)}`);
    await refreshTree(last.dir, new Set(ok.filter((x) => x.dir === last.dir).map((x) => x.folder)), joined(last.folder, last.name));
  }
  for (const x of failed.slice(0, 3)) toast(`✗ “${x.file.name}” was not uploaded: ${x.error}`, 'err');
  if (failed.length > 3) toast(`✗ ${failed.length - 3} more files were not uploaded`, 'err');
  if (taken.length) askTaken(taken);
}
/** Nothing was replaced: the taken names are asked about once, for all of them. */
function askTaken(taken) {
  const many = taken.length > 1;
  const names = taken.slice(0, 5).map((x) => `“${x.file.name}”`).join(', ');
  const again = () => {
    ctx.closeModal();
    for (const x of taken) uploadFiles(x.dir, x.folder, [x.file], { keepBoth: true }); // the first starts, the rest join it
  };
  ctx.openModal(
    ctx.dialogBox(
      many ? `${taken.length} files already exist` : 'This file already exists',
      h('div', { class: 'confirm-text' }, h('div', {}, `${names}${taken.length > 5 ? ` and ${taken.length - 5} more` : ''} – already in ${whole(taken[0].folder)}.`), h('div', { class: 'fm-more dim' }, 'Keep both adds the new one with a number in its name. Nothing is replaced.')),
      [h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn', onclick: ctx.closeModal }, many ? 'Skip them' : 'Skip it'), h('button', { type: 'button', class: 'btn primary fm-both', onclick: again }, 'Keep both')],
      'small',
    ),
  );
}
export function pickUpload(dir, folder) {
  document.querySelector('.fm-pick')?.remove();
  const input = h('input', { type: 'file', multiple: true, class: 'fm-pick hidden', tabindex: '-1', 'aria-hidden': 'true' });
  input.addEventListener('change', () => {
    const files = [...input.files];
    input.remove();
    if (files.length) uploadFiles(dir, folder, files);
  });
  document.body.append(input); // iOS opens the picker only for an input in the page
  input.click();
}

// ---------- menus, buttons, keys ----------
const newItems = (dir, folder) => [
  ['New file…', () => newDlg(dir, folder, 'file')],
  ['New folder…', () => newDlg(dir, folder, 'dir')],
  ...(canUpload() ? [['Upload files…', () => pickUpload(dir, folder)]] : []),
];
/** The items of a row's ⋯ menu: [before the others, after them]. */
export function manageItems(dir, rel, isDir) {
  if (isLocked(rel)) return [[], []];
  return [
    [...(isDir ? newItems(dir, rel) : []), ['Rename…', () => renameDlg(dir, rel)], ['Move to…', () => moveDlg(dir, rel, isDir)]],
    [[h('span', { class: 'mi danger' }, h('span', { class: 'mi-title' }, 'Delete…')), () => deleteDlg(dir, rel)]],
  ];
}
/** "+" of the panel: in the project folder. */
export const addBtn = (dir) =>
  iconBtn('plus', 'New file, new folder, upload', { class: 'rp-add', 'aria-haspopup': 'menu', 'data-menu-key': 'rp-add', 'data-k': 'add', onclick: (e) => ctx.ctxMenu(e, newItems(dir, ''), { below: true }) }, 17);
/** What an empty folder shows. */
export function emptyFolder(dir, folder) {
  const btn = (label, fn) => h('button', { type: 'button', class: folder ? 'rp-link' : 'btn ghost tiny', onclick: fn }, label);
  return h(
    'div',
    { class: `ft-empty${folder ? '' : ' ft-empty-top'}`, 'data-folder': folder },
    h('span', { class: folder ? 'ft-none' : 'dim small' }, folder ? 'Empty' : 'This folder is empty.'),
    newItems(dir, folder)
      .slice(0, folder ? 2 : 3)
      .map(([label, fn]) => btn(label.replace('…', ''), fn)),
  );
}
/** F2 renames, Delete (⌘⌫ on a Mac) deletes the row → true: it was one of them. */
export function rowKey(e, dir, rel) {
  if (isLocked(rel)) return false;
  const del = e.key === 'Delete' || (e.key === 'Backspace' && (e.metaKey || e.ctrlKey));
  if (e.key !== 'F2' && !del) return false;
  e.preventDefault();
  e.stopPropagation();
  del ? deleteDlg(dir, rel) : renameDlg(dir, rel);
  return true;
}

// ---------- drag: a row onto a folder (move), files from this device onto a folder (upload) ----------
const DRAG = 'application/x-domek-path';
let dragged = null; // { dir, rel } while a row of this tree is dragged
export const dragProps = (dir, rel) =>
  ctx.isPhone() || ctx.coarse() || isLocked(rel)
    ? {}
    : {
        draggable: 'true',
        ondragstart: (e) => {
          dragged = { dir, rel };
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData(DRAG, rel); // its own type: a terminal or a text field takes nothing from it
        },
        ondragend: () => ((dragged = null), markDrop(null)),
      };
/** The folder under the pointer: a folder's row, else the folder of the file's row, else the project folder. */
function folderAt(e) {
  const r = e.target.closest?.('.ft-row[data-path]');
  if (!r) return e.target.closest?.('.ft-empty')?.dataset.folder || '';
  return r.classList.contains('ft-dir') ? r.dataset.path : parentOf(r.dataset.path);
}
function markDrop(folder) {
  const body = $('rpBody');
  for (const x of body.querySelectorAll('.ft-drop')) x.classList.remove('ft-drop');
  body.classList.toggle('ft-drop', folder === '');
  if (folder) row(folder)?.classList.add('ft-drop');
}
/** → { folder } where a drop would go now, or null. */
function target(e) {
  const { rp } = panel;
  if (!rp.manage || rp.tab !== 'files' || !rp.dir) return null;
  const files = !dragged && canUpload() && [...(e.dataTransfer?.types || [])].includes('Files');
  if (!files && dragged?.dir !== rp.dir) return null;
  const folder = folderAt(e);
  if (isLocked(folder)) return null;
  if (dragged && (parentOf(dragged.rel) === folder || under(folder, dragged.rel))) return null; // where it is · into itself
  return { folder };
}
export function wireDrop(body) {
  const over = (e) => {
    const t = target(e);
    markDrop(t ? t.folder : null);
    if (!t) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = dragged ? 'move' : 'copy';
  };
  body.addEventListener('dragenter', over);
  body.addEventListener('dragover', over);
  body.addEventListener('dragleave', (e) => !body.contains(e.relatedTarget) && markDrop(null));
  body.addEventListener('drop', async (e) => {
    const t = target(e);
    markDrop(null);
    if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); // never opened by the browser instead
    if (!t) return;
    e.preventDefault();
    const { dir } = panel.rp;
    if (dragged) {
      const { rel } = dragged;
      dragged = null;
      const no = await move(dir, rel, joined(t.folder, nameOf(rel)));
      return void (no && toast(`✗ Not moved: ${no}`, 'err'));
    }
    const items = [...e.dataTransfer.items].filter((i) => i.kind === 'file');
    const folders = items.filter((i) => i.webkitGetAsEntry?.()?.isDirectory).length;
    const files = items.filter((i) => !i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile()).filter(Boolean);
    if (folders) toast('✗ Folders cannot be uploaded – drop the files in them.', 'err');
    if (files.length) uploadFiles(dir, t.folder, files);
  });
}
