// The file editor (231): a project's text file opens editable in its tab – CodeMirror 6 (vendor/codemirror.js, built by
// scripts/editor/build.mjs, loaded on the first file tab), Save with ⌘S / Ctrl+S or the button, undo / redo, find.
// The server saves only the version the editor started from (src/files/write.js): a file an agent changed meanwhile
// is never overwritten silently – Overwrite / Reload from disk / Show diff. A file changed on disk while there are no
// local edits comes in by itself (the cursor stays); with local edits a quiet note says so. Too large, binary, not
// UTF-8, opened while offline: the read-only preview of right-panel.js, with one sentence why. A text once typed stays on
// screen whatever happens (offline, a refused save, the file gone) until it is saved or the user gives it up.
// 260: the page works on one computer for its whole life (a switch reloads it), so a save goes where the file came from.
import { ctx } from './ctx.js';
import { $, h, I, IS_MAC, offline, toast } from './helpers.js';

let CM = null;
let loading = null;
/** The library, loaded once (a dynamic import: nothing of it is fetched before the first file tab). */
export function loadCM() {
  if (CM) return Promise.resolve(CM);
  // CodeMirror's defaults (EditContext input in Chrome) – the "frozen editor" of 231 e1 was a measurement artefact:
  // an x86_64 Chrome under Rosetta (started from a translated shell) needs seconds to warm up its JIT; a native
  // Chrome types as fast here as in a <textarea> (test/manual/231-editor-typing.mjs)
  loading ||= import('../vendor/codemirror.js').then(
    (m) => (CM = m),
    (e) => {
      loading = null;
      throw e;
    },
  );
  return loading;
}

/**
 * tab key → { view, host, t, base (the disk version the text started from), saved (the text last saved / loaded),
 * dirty, saving, seq (a save began / ended), lang (Compartment), error (of the last save), disk: null | 'changed' | 'gone', conflict, wrap (Compartment), wrapOn, applying }
 */
export const eds = new Map();
/** Markdown tabs showing the rendered Preview instead of the editor. */
export const mdPreview = new Set();

/** Line wrap: the Wrap button's setting; a phone wraps unless it was turned off there. */
export const wrapPref = () => (ctx.isPhone() ? ctx.ux.getPref?.('codeWrapPhone') !== false : !!ctx.ux.getPref?.('codeWrap'));
export const setWrap = (on) => ctx.ux.setPref?.(ctx.isPhone() ? 'codeWrapPhone' : 'codeWrap', on);
const own = (t) => t.type === 'file' && !t.linked && !t.out;
/** A plain project file whose text the server says can be saved – or one with unsaved edits, whatever became of it. */
export const canEdit = (t, d) => own(t) && !!d?.ok && ((!!d.editable && (d.kind === 'text' || d.kind === 'markdown')) || fileDirty(t.key)) && !!window.ccs.writeFile;
/** Why a project's text file is only shown (null: nothing to say). */
export function readOnlyWhy(t, d) {
  if (!own(t) || (d.kind !== 'text' && d.kind !== 'markdown')) return null;
  if (d.editable == null) {
    const m = window.ccs.machineState?.();
    return m ? `“${m.name}” runs an older domek.sh – read only until you update “${m.name}”.` : 'The server runs an older domek.sh – read only until it is restarted.';
  }
  return d.noEdit || (offline() ? 'Offline – read only until the connection is back.' : null);
}
export const hasEditor = (key) => eds.has(key);
export const fileDirty = (key) => !!eds.get(key)?.dirty;
export const anyFileDirty = () => [...eds.values()].some((e) => e.dirty);
/** The user agreed to lose the edits (a switch of the computer, a restart): no second question for a while. */
let leaving = 0;
export const letEditsGo = (ms) => (leaving = Date.now() + ms);
const asksToStay = () => Date.now() > leaving && anyFileDirty();
/** Runs fn – with unsaved edits only after the user agreed. what: "Restarting" … */
export function unsavedFirst(what, yes, fn) {
  if (!anyFileDirty()) return fn();
  const n = [...eds.values()].filter((e) => e.dirty).length;
  ctx.confirmDlg(`${what} loses the unsaved changes in ${n === 1 ? 'a file' : `${n} files`}.`, yes, () => (letEditsGo(120000), fn()));
}
/** The editor's text of a tab (unsaved edits included) or undefined. */
export const editorText = (key) => eds.get(key)?.view.state.doc.toString();

// ---------- a file renamed, moved or deleted from the app (261 e2, file-manage.js) ----------
let hold = null; // it is happening now: a save waits, so its text goes to the new name
/** fn() – the move or the delete – once the saves of these tabs have ended; saves begun meanwhile wait for it. */
export async function savesWait(keys, fn) {
  for (let e; (e = keys.map((k) => eds.get(k)).find((x) => x?.saving)); ) await e.savingP;
  const p = fn();
  hold = p;
  try {
    return await p;
  } finally {
    if (hold === p) hold = null;
  }
}
/** The tab t goes on under a new path (its old key: `old`) – text, cursor, undo and unsaved edits stay. */
export function carryEditor(old, t) {
  if (mdPreview.delete(old)) mdPreview.add(t.key);
  const e = eds.get(old);
  if (!e) return;
  eds.delete(old);
  eds.set(t.key, e);
  e.t = t;
  e.seq++; // an answer to a read of the old name does not count
  e.view.dispatch({ effects: e.lang.reconfigure(langOf(t.path)) });
}
/** What depends on the file's name: its colours and what a screen reader calls it. */
function langOf(p) {
  const lang = CM.langFor(p);
  return [lang ? lang.ext : [], CM.EditorView.contentAttributes.of({ 'aria-label': `Edit ${p.split('/').pop()}`, autocapitalize: 'off', autocorrect: 'off', spellcheck: lang?.name === 'markdown' ? 'true' : 'false' })];
}

/** Drops a tab's editor (the tab closed): its edits are gone. */
export function dropEditor(key) {
  const e = eds.get(key);
  if (!e) return;
  e.view.destroy();
  eds.delete(key);
  mdPreview.delete(key);
}

function highlightStyle() {
  const t = CM.tags;
  return CM.HighlightStyle.define([
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment, t.meta], class: 'tk-c' },
    { tag: [t.string, t.special(t.string), t.regexp, t.character, t.monospace], class: 'tk-s' },
    { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword, t.modifier, t.self, t.null, t.bool], class: 'tk-k' },
    { tag: [t.number, t.integer, t.float, t.atom, t.unit, t.color], class: 'tk-n' },
    { tag: [t.typeName, t.className, t.namespace, t.tagName, t.angleBracket], class: 'tk-t' },
    { tag: [t.attributeName, t.annotation, t.labelName, t.link, t.url], class: 'tk-a' },
    { tag: [t.propertyName, t.variableName, t.definition(t.propertyName)], class: 'fe-prop' },
    { tag: [t.function(t.variableName), t.function(t.propertyName)], class: 'tk-p' },
    { tag: t.heading, class: 'fe-h' },
    { tag: t.emphasis, class: 'fe-em' },
    { tag: t.strong, class: 'fe-strong' },
    { tag: t.strikethrough, class: 'fe-strike' },
    { tag: [t.processingInstruction, t.contentSeparator, t.quote], class: 'tk-c' },
    { tag: t.invalid, class: 'fe-bad' },
  ]);
}

function create(t, d) {
  const e = { t, base: d.version, saved: d.content || '', dirty: false, saving: false, seq: 0, error: null, disk: null, conflict: false, lang: new CM.Compartment(), wrap: new CM.Compartment(), wrapOn: wrapPref(), applying: false };
  const state = CM.EditorState.create({
    doc: e.saved,
    extensions: [
      CM.lineNumbers(),
      CM.highlightActiveLineGutter(),
      CM.highlightSpecialChars(),
      CM.history(),
      CM.foldGutter(),
      CM.drawSelection(),
      CM.dropCursor(),
      CM.EditorState.allowMultipleSelections.of(true),
      CM.indentOnInput(),
      CM.syntaxHighlighting(highlightStyle()),
      CM.bracketMatching(),
      CM.closeBrackets(),
      CM.rectangularSelection(),
      CM.highlightActiveLine(),
      CM.highlightSelectionMatches(),
      CM.search({ top: true }),
      CM.keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => (save(t.key), true) },
        ...CM.closeBracketsKeymap,
        ...CM.defaultKeymap,
        ...CM.searchKeymap,
        ...CM.historyKeymap,
        ...CM.foldKeymap,
        CM.indentWithTab,
      ]),
      e.wrap.of(e.wrapOn ? CM.EditorView.lineWrapping : []),
      e.lang.of(langOf(t.path)),
      CM.EditorView.updateListener.of((u) => u.docChanged && changed(t.key)),
    ],
  });
  e.host = h('div', { class: 'fe-host' });
  e.view = new CM.EditorView({ state, parent: e.host });
  eds.set(t.key, e);
  return e;
}

/** After an edit: is the text other than the saved one? (the tab's • and the Save button follow) */
function changed(key) {
  const e = eds.get(key);
  if (!e || e.applying) return;
  leaving = 0;
  const doc = e.view.state.doc;
  const dirty = doc.length !== e.saved.length || doc.toString() !== e.saved;
  if (dirty === e.dirty) return;
  e.dirty = dirty;
  paintDirty(e);
  ctx.renderTabbar?.();
}

/** Something to save – or the file is gone and Save makes it again (261 e2). */
const canSave = (e) => (e.dirty || remakes(e)) && !e.saving;
const remakes = (e) => e.disk === 'gone' && ctx.fv.data.get(e.t.key)?.manage === true;
function paintDirty(e) {
  if (ctx.tabs.shown !== e.t.key) return;
  for (const b of document.querySelectorAll('#fview .fe-save')) b.disabled = !canSave(e);
  $('fview').querySelector('.fv-title')?.classList.toggle('fe-dirty', e.dirty);
}

/** Puts the disk's text in the editor (not an edit of the user: not dirty, out of undo's way) keeping the cursor. */
function applyDisk(e, text, version) {
  const cur = e.view.state.doc.toString();
  e.applying = true;
  try {
    if (cur !== text) {
      // only the changed middle is replaced – the cursor and the scroll before (and after) the change stay put
      let a = 0;
      const max = Math.min(cur.length, text.length);
      while (a < max && cur.charCodeAt(a) === text.charCodeAt(a)) a++;
      let b = 0;
      while (b < max - a && cur.charCodeAt(cur.length - 1 - b) === text.charCodeAt(text.length - 1 - b)) b++;
      e.view.dispatch({ changes: { from: a, to: cur.length - b, insert: text.slice(a, text.length - b) }, userEvent: 'domek.disk' });
    }
  } finally {
    e.applying = false;
  }
  e.saved = text;
  e.base = version;
  e.dirty = false;
  e.disk = null;
  e.conflict = false;
}

/** The fv data of the tab got another version from the disk (↻, a return to the tab, the watcher). */
function syncFromData(e, d) {
  if (e.saving || !d?.ok || d.version === e.base) return;
  if (!d.editable) return void (e.dirty && (e.disk = 'changed'));
  if (!e.dirty) applyDisk(e, d.content || '', d.version);
  else e.disk = 'changed';
}

/** A read of the file began now: its answer counts only while no save began or ended since (keepsText). */
export const editSeq = (key) => eds.get(key)?.seq ?? 0;
/** The answer of a read must not take the place of the text in the editor: older than a save, or an error. */
export function keepsText(key, r, seq, tell) {
  const e = eds.get(key);
  if (!e) return false;
  if (e.saving || e.seq !== seq) return true;
  if (r.ok) return false;
  if (/no such file/.test(r.error || '')) e.disk = 'gone';
  else if (tell) toast(r.error || 'cannot read the file', 'err');
  return true;
}

/**
 * The editor of a file tab, or null (not loaded yet → loaded, then `rerender`; offline → the caller's read-only view).
 * The same element every time (fill() moves it), so the text, the cursor and undo survive re-renders.
 */
export function editorNode(t, d, rerender) {
  if (offline() && !eds.has(t.key)) return null;
  if (!CM) {
    loadCM().then(rerender, (err) => toast(`The editor did not load: ${err.message}`, 'err'));
    return null;
  }
  let e = eds.get(t.key);
  if (!e) e = create(t, d);
  else syncFromData(e, d);
  e.t = t;
  const wrap = wrapPref();
  if (wrap !== e.wrapOn) {
    e.wrapOn = wrap;
    e.view.dispatch({ effects: e.wrap.reconfigure(wrap ? CM.EditorView.lineWrapping : []) });
  }
  // one element for the tab's life: only the note and the phone bar beside the editor are swapped, so a re-render
  // (a refresh, the watcher, the app's own updates) never moves the editor – no lost focus, no half-measured view
  const slot = () => h('span', { class: 'fe-slot', hidden: true });
  if (!e.fe) {
    e.note = slot();
    e.bar = slot();
    e.fe = h('div', { class: 'fe' }, e.note, e.host, e.bar);
  }
  const note = noticeBar(e) || slot();
  e.note.replaceWith(note);
  e.note = note;
  const bar = (ctx.isPhone() && phoneBar(e)) || slot();
  e.bar.replaceWith(bar);
  e.bar = bar;
  if (!e.fe.isConnected) requestAnimationFrame(() => e.view.requestMeasure());
  return e.fe;
}

let renderFview = null;
/** right-panel.js hands its renderFview over (no import cycle). */
export const setFviewRenderer = (fn) => (renderFview = fn);
function rerenderTab(e) {
  if (ctx.tabs.shown === e.t.key) renderFview?.(e.t);
}

function noticeBar(e) {
  e.off = offline() && e.dirty;
  if (!e.conflict && !e.disk) {
    const say = e.off ? ['Offline.', 'Your changes stay here – save them when the connection is back.'] : e.error ? [`Not saved: ${e.error}`, 'Your text is still here.'] : null;
    return say && h('div', { class: `fe-note${e.off ? '' : ' conflict'}`, role: e.off ? 'status' : 'alert' }, h('div', { class: 'fe-note-t' }, h('b', {}, say[0]), h('span', { class: 'dim' }, ` ${say[1]}`)));
  }
  const title = e.disk === 'gone' ? 'This file is no longer on disk (moved or deleted).' : e.conflict ? 'Not saved: this file changed on disk since you opened it.' : 'This file changed on disk while you were editing.';
  const sub = e.disk === 'gone' ? (remakes(e) ? 'Your text is still here – you can save it as this file again.' : 'Your text is still here – copy it before closing the tab.') : e.conflict ? 'Maybe an agent edited it. Choose which version to keep.' : 'Saving will ask what to keep.';
  const gone = e.disk === 'gone';
  return h(
    'div',
    { class: `fe-note${e.conflict ? ' conflict' : ''}`, role: e.conflict ? 'alert' : 'status' },
    h('div', { class: 'fe-note-t' }, h('b', {}, title), h('span', { class: 'dim' }, ` ${sub}`)),
    gone
      ? remakes(e) && h('div', { class: 'fe-note-acts' }, h('button', { type: 'button', class: 'btn small', onclick: () => askRemake(e) }, 'Create it again'))
      : h(
          'div',
          { class: 'fe-note-acts' },
          h('button', { type: 'button', class: 'btn ghost small', onclick: () => showDiff(e) }, 'Show diff'),
          h('button', { type: 'button', class: 'btn ghost small', onclick: () => reloadFromDisk(e) }, 'Reload from disk'),
          e.conflict ? h('button', { type: 'button', class: 'btn small danger-bg', onclick: () => overwrite(e) }, 'Overwrite') : null,
        ),
  );
}

function phoneBar(e) {
  const run = (fn) => () => (fn(e.view), e.view.focus());
  return h(
    'div',
    { class: 'fe-phonebar' },
    h('button', { type: 'button', class: 'btn ghost small', 'aria-label': 'Undo', onclick: run(CM.undo) }, 'Undo'),
    h('button', { type: 'button', class: 'btn ghost small', 'aria-label': 'Redo', onclick: run(CM.redo) }, 'Redo'),
    h('button', { type: 'button', class: 'btn ghost small', 'aria-label': 'Find in file', onclick: run(CM.openSearchPanel) }, I('search', 14)),
    h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'btn primary small fe-save', disabled: !canSave(e), onclick: () => save(e.t.key) }, e.saving ? 'Saving…' : 'Save'),
  );
}

/** The header's Save (and Find) of an editable tab – wide screens; the phone has them in its bottom bar. */
export function headBits(t) {
  const e = eds.get(t.key);
  if (!e || ctx.isPhone() || mdPreview.has(t.key)) return null;
  return [
    h('button', { type: 'button', class: 'btn ghost tiny', title: `Find in file (${IS_MAC ? '⌘' : 'Ctrl+'}F)`, 'aria-label': 'Find in file', onclick: () => (CM.openSearchPanel(e.view), e.view.focus()) }, I('search', 13)),
    h('button', { type: 'button', class: 'btn primary tiny fe-save', title: `Save (${IS_MAC ? '⌘' : 'Ctrl+'}S)`, disabled: !canSave(e), onclick: () => save(t.key) }, e.saving ? 'Saving…' : 'Save'),
  ];
}

/** Keeps the tab's preview data in step with a save (size, version, text for Preview / Copy). */
function intoData(e, r, text) {
  const d = ctx.fv.data.get(e.t.key);
  if (d?.ok) ctx.fv.data.set(e.t.key, { ...d, content: text, version: r.version, size: r.size ?? d.size, mtime: r.mtime ?? d.mtime, at: Date.now() });
}

export function save(key, opts) {
  const e = eds.get(key);
  if (!e || e.saving) return;
  if (hold) return void hold.catch(() => {}).then(() => save(e.t.key, opts)); // being moved: then, under its new name
  if (remakes(e) && !offline()) return askRemake(e);
  return (e.savingP = saveNow(key, opts));
}
/** The file is gone: Save makes it again – only after a question, and never over one that came back meanwhile. */
function askRemake(e) {
  const name = e.t.path.split('/').pop();
  ctx.confirmDlg(`“${name}” is no longer on disk. Create it again in ${e.t.path.split('/').slice(0, -1).join('/') || 'the project folder'} with your text?`, 'Create it again', () => eds.get(e.t.key) === e && !e.saving && (e.savingP = saveNow(e.t.key, { remake: true })));
}
async function saveNow(key, { force = null, remake = false } = {}) {
  const e = eds.get(key);
  if (offline()) return toast('Offline – the file can be saved when the connection is back.', 'err');
  if (!e.dirty && !force && !remake) return;
  const text = e.view.state.doc.toString();
  // said here: a server cuts off a request that is far too large, and that would look like a lost connection
  const max = ctx.fv.data.get(key)?.max || 512 * 1024;
  if (new TextEncoder().encode(text).length > max) {
    e.error = `too large to save here (over ${Math.round(max / 1024)} KB)`;
    return rerenderTab(e);
  }
  e.saving = true;
  e.seq++;
  e.error = null;
  paintDirty(e);
  let r;
  try {
    r = remake ? await window.ccs.newFile(e.t.dir, e.t.path, text, { eol: ctx.fv.data.get(key)?.eol }) : await window.ccs.writeFile(e.t.dir, e.t.path, text, { base: force || e.base });
  } catch (err) {
    r = { ok: false, error: err.message };
  }
  e.saving = false;
  e.seq++;
  if (eds.get(key) !== e) return; // closed meanwhile
  if (r?.ok) {
    e.saved = text;
    e.base = r.version;
    e.disk = null;
    e.conflict = false;
    e.dirty = e.view.state.doc.toString() !== text; // typed on while it was saving
    intoData(e, r, text);
    toast(`✓ Saved ${e.t.path.split('/').pop()}`);
    ctx.renderTabbar?.();
  } else if (r?.conflict || r?.taken) {
    e.conflict = true; // taken: the file is there again – the same choice as for one that changed
    e.disk = null;
  } else {
    e.error = r?.error || 'no answer';
    if (/no such file/.test(e.error)) e.disk = 'gone';
    if (remakes(e) && !remake) askRemake(e);
    else toast(`${e.t.path.split('/').pop()} was not saved: ${e.error}`, 'err');
  }
  rerenderTab(e);
}

async function readDisk(e) {
  const r = await window.ccs.readFile(e.t.dir, e.t.path).catch((err) => ({ ok: false, error: err.message }));
  if (!r?.ok) toast(r?.error || 'cannot read the file', 'err');
  else if (!r.editable) toast(r.noEdit || 'This file can no longer be edited here.', 'err');
  return r?.ok && r.editable ? r : null;
}

async function overwrite(e) {
  const r = await readDisk(e); // the version on disk now – saved over only if it is still that one
  if (r) save(e.t.key, { force: r.version });
}

async function reloadFromDisk(e) {
  const go = async () => {
    const r = await readDisk(e);
    if (!r) return;
    applyDisk(e, r.content || '', r.version);
    ctx.fv.data.set(e.t.key, { ...r, at: Date.now() });
    ctx.renderTabbar?.();
    rerenderTab(e);
  };
  if (!e.dirty) return go();
  ctx.confirmDlg('Reload the file from disk? Your unsaved changes in this tab are lost.', 'Discard my changes', go);
}

/** The disk's version against the editor's text – a read-only merge view in a dialog. */
async function showDiff(e) {
  const r = await readDisk(e);
  if (!r) return;
  const host = h('div', { class: 'fe-diff' });
  const mine = e.view.state.doc.toString();
  const same = mine === (r.content || '');
  new CM.EditorView({
    parent: host,
    state: CM.EditorState.create({
      doc: mine,
      extensions: [
        CM.EditorView.editable.of(false),
        CM.EditorState.readOnly.of(true),
        CM.lineNumbers(),
        CM.EditorView.lineWrapping,
        CM.syntaxHighlighting(highlightStyle()),
        CM.langFor(e.t.path)?.ext || [],
        CM.unifiedMergeView({ original: r.content || '', mergeControls: false, gutter: true }),
      ],
    }),
  });
  ctx.openModal(
    ctx.dialogBox(
      `Changes: disk → your text`,
      [h('div', { class: 'dim small fe-diff-legend' }, same ? 'No difference – the disk has the same text.' : 'Red: only on disk (an agent’s change you would overwrite). Green: only in your text.'), host],
      [
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn ghost', onclick: () => (ctx.closeModal(), reloadFromDisk(e)) }, 'Reload from disk'),
        e.conflict ? h('button', { type: 'button', class: 'btn danger-bg', onclick: () => (ctx.closeModal(), overwrite(e)) }, 'Overwrite') : null,
        h('button', { type: 'button', class: 'btn primary', onclick: ctx.closeModal, autofocus: true }, 'Close'),
      ],
      'fe-diff-dlg',
    ),
  );
}

// ---------- the watcher: the shown editor's file changed on disk? (a light look: no content while unchanged) ----------
let watching = false;
async function watch() {
  const t = ctx.curTab?.();
  const e = t && eds.get(t.key);
  if (watching || !e || document.hidden || e.saving || $('fview').classList.contains('hidden')) return;
  if (!!e.off !== (offline() && e.dirty)) rerenderTab(e); // the note "Offline" comes and goes
  if (offline()) return;
  watching = true;
  const seq = e.seq;
  try {
    if (hold) return;
    const r = await window.ccs.readFile(t.dir, t.path, { unless: e.base });
    if (hold || eds.get(t.key) !== e || e.saving || e.seq !== seq) return;
    if (!r?.ok) {
      if (/no such file/.test(r?.error || '') && e.disk !== 'gone') (e.disk = 'gone'), rerenderTab(e);
      return;
    }
    if (r.same) {
      if (e.disk || e.conflict) (e.disk = null), (e.conflict = false), rerenderTab(e);
      return;
    }
    ctx.fv.data.set(t.key, { ...r, at: Date.now() });
    const before = e.disk;
    syncFromData(e, r);
    if (!e.dirty || before !== e.disk) rerenderTab(e);
  } catch {
  } finally {
    watching = false;
  }
}
setInterval(watch, 4000);

// ⌘S / Ctrl+S on a file tab: the editor's Save – never the browser's "Save page" (also when the editor has no focus)
document.addEventListener(
  'keydown',
  (ev) => {
    if (!(IS_MAC ? ev.metaKey : ev.ctrlKey) || ev.altKey || ev.shiftKey || ev.key.toLowerCase() !== 's') return;
    const t = ctx.curTab?.();
    if (!t || (t.type !== 'file' && t.type !== 'diff') || $('fview').classList.contains('hidden') || ctx.modalOpen?.()) return;
    ev.preventDefault();
    if (eds.has(t.key)) save(t.key);
  },
  true,
);
// a reload / closing the browser tab with unsaved edits asks first (the desktop app: main.js will-prevent-unload)
window.addEventListener('beforeunload', (ev) => {
  if (!asksToStay()) return;
  ev.preventDefault();
  ev.returnValue = '';
});

Object.assign(ctx, { fileDirty, anyFileDirty, asksToStay, dropEditor, unsavedFirst });
