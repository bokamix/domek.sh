// Add folder dialog, project settings, hide project, and config approval modal.
import { ctx } from './ctx.js';
import { I, OFFLINE_TEXT, fill, h, humanError, mark, offline, tilde, toast } from './helpers.js';

// ---------- projects ----------
export async function addFolder() {
  const command = await window.ccs.defaultCommand();
  if (window.ccs.searchDirs) return folderDialog(command);
  // an old backend without the folder search: the native dialog (desktop) only
  const dir = await window.ccs.pickFolder?.();
  if (dir) projectDialog({ edit: false, dir, command });
}

/** Characters of the name that match the query tokens (substring first, else in-order characters) – for <mark>. */
function matchMask(name, q) {
  const low = name.toLowerCase();
  const hit = new Array(name.length).fill(false);
  for (const t of q.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = low.indexOf(t);
    if (at >= 0) {
      for (let i = at; i < at + t.length; i++) hit[i] = true;
      continue;
    }
    const tmp = [];
    let j = 0;
    for (let i = 0; i < low.length && j < t.length; i++) if (low[i] === t[j]) (tmp.push(i), j++);
    if (j === t.length) for (const i of tmp) hit[i] = true;
  }
  return hit;
}
/** The name with matching characters in <mark> (text nodes only – folder names are untrusted). */
function markName(name, q) {
  if (!q) return name;
  const hit = matchMask(name, q);
  const out = [];
  let i = 0;
  while (i < name.length) {
    let j = i;
    while (j < name.length && hit[j] === hit[i]) j++;
    out.push(hit[i] ? h('mark', {}, name.slice(i, j)) : name.slice(i, j));
    i = j;
  }
  return out;
}

/**
 * "Add folder" (024): a search field over a list – suggestions on an empty field, fuzzy search of $HOME for text,
 * path mode (breadcrumbs + subfolders) for "~…" or "/…". A click enters a folder, "Add" (or Enter on the
 * highlighted row) adds it, ↑/↓ move, Tab completes. The native "Browse…" stays in the desktop app.
 */
function folderDialog(command) {
  const phone = ctx.isPhone();
  const fp = { seq: 0, shown: null, items: [], sel: -1, home: ctx.state.web?.home || null, cur: null, timer: null, retry: null };
  const q = h('input', { type: 'text', class: 'fp-q', name: 'folder', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', enterkeyhint: 'go', autofocus: !phone, placeholder: 'Search folders, or type ~/ to browse', 'aria-label': 'Search folders', role: 'combobox', 'aria-controls': 'fpList', 'aria-expanded': 'true' });
  const list = h('div', { class: 'fp-list', id: 'fpList', role: 'listbox', tabindex: '-1', autofocus: phone });
  const crumbs = h('div', { class: 'fp-crumbs hidden' });
  const here = h('div', { class: 'fp-here hidden' });
  const err = h('div', { class: 'form-err' });
  const cmd = h('input', { type: 'text', name: 'command', value: command || 'claude', spellcheck: 'false', autocapitalize: 'off' });
  const found = h('div', { class: 'hint' });
  const check = async () => {
    const i = await window.ccs.commandInfo(cmd.value);
    found.className = `hint ${i.found ? 'ok' : 'warn'}`;
    fill(found, i.found ? mark('check', `found "${i.bin}"`) : humanError(`"${i.bin}" not found in PATH`));
  };
  cmd.addEventListener('input', check);
  check();
  const adv = h(
    'details',
    { class: 'fp-adv' },
    h('summary', {}, 'Advanced', h('span', { class: 'dim' }, ' · which program runs Claude Code')),
    h('div', { class: 'field' }, cmd, found, h('div', { class: 'hint' }, 'Leave “claude” unless you use your own wrapper.'), h('div', { class: 'hint' }, 'It must accept Claude Code’s options (-p, --output-format stream-json, --session-id, --resume…), e.g. claude, your own wrapper, "npx @anthropic-ai/claude-code".')),
  );
  // by default nothing is written into the folder (its automations live in ~/.domek)
  const keep = keepInProjectBox();
  // "New folder…" – a small form (parent = the folder being browsed, or ~; name; optional git init)
  const canCreate = typeof window.ccs.createFolder === 'function';
  const nf = { parentEdited: false, busy: false };
  const nfParent = h('input', { type: 'text', class: 'nf-parent mono', name: 'parent', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', 'aria-label': 'Create in folder', oninput: () => (nf.parentEdited = true) });
  const nfName = h('input', { type: 'text', class: 'nf-name', name: 'newFolder', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', enterkeyhint: 'done', placeholder: 'new-project', 'aria-label': 'New folder name', maxlength: '255' });
  const nfGit = h('input', { type: 'checkbox', class: 'nf-git', name: 'gitInit' });
  const nfErr = h('div', { class: 'form-err nf-err' });
  const nfCreate = h('button', { type: 'button', class: 'btn primary nf-create', onclick: () => createFromForm() }, 'Create and add');
  const newBox = h(
    'div',
    { class: 'nf-box hidden', role: 'group', 'aria-label': 'New folder' },
    h('div', { class: 'nf-head' }, h('span', { class: 'nf-title' }, I('plus', 14), 'New folder'), h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'x nf-close', title: 'Close', 'aria-label': 'Close new folder', onclick: () => toggleNew(false) }, I('close'))),
    h('label', { class: 'nf-field' }, h('span', { class: 'nf-lab' }, 'In'), nfParent),
    h('label', { class: 'nf-field' }, h('span', { class: 'nf-lab' }, 'Name'), nfName),
    h('div', { class: 'nf-foot' }, h('label', { class: 'nf-check' }, nfGit, ' git init'), h('span', { class: 'spacer' }), nfCreate),
    nfErr,
  );
  const newBtn = canCreate ? h('button', { type: 'button', class: 'btn fp-new', title: 'Create a new folder and add it', onclick: () => toggleNew(newBox.classList.contains('hidden')) }, I('plus', 14), 'New folder…') : null;
  const dlg = ctx.dialogBox(
    'Add a folder',
    [q, crumbs, list, here, newBox, err, keep.el, adv],
    [window.ccs.pickFolder ? h('button', { class: 'btn', onclick: browse, title: 'Choose a folder in the system dialog' }, 'Browse…') : null, newBtn, h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: ctx.closeModal }, 'Cancel')],
    'folder-dlg',
  );

  const short = (p) => (fp.home && (p === fp.home || p.startsWith(`${fp.home}/`)) ? `~${p.slice(fp.home.length)}` : tilde(p));
  const alive = () => dlg.isConnected;

  // the parent shown in the form follows the browsed folder until the user edits it
  const parentDefault = () => short(fp.cur?.path || fp.home || '~');
  function toggleNew(open) {
    newBox.classList.toggle('hidden', !open);
    newBtn?.classList.toggle('on', open);
    nfErr.textContent = '';
    if (!open) return;
    if (!nf.parentEdited) nfParent.value = parentDefault();
    nfName.focus();
  }
  /** creates `name` in `parent`, then adds it as a project and opens it (add → saveProject). */
  async function createFolder(parent, name, git, errBox) {
    if (nf.busy) return;
    nf.busy = true;
    errBox.textContent = '';
    let r;
    try {
      r = await window.ccs.createFolder(parent, name, { git });
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    nf.busy = false;
    if (!alive()) return;
    if (!r?.ok) return void fill(errBox, mark('error', r?.error || 'could not create the folder'));
    await add(r.path, false, r.gitError ? [`✓ folder created and added: ${short(r.path)} – git init failed: ${r.gitError}`, 'err'] : [`✓ folder created${r.git ? ' (git init)' : ''} and added: ${short(r.path)}`, 'ok']);
  }
  const createFromForm = () => createFolder(nfParent.value.trim() || '~', nfName.value, nfGit.checked, nfErr);
  nfName.addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), createFromForm()));
  nfParent.addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), nfName.focus()));
  /** the "Create ~/x/new" row – shown in path mode when the typed last segment names no existing subfolder. */
  function createRow(parent, name) {
    const n = fp.items.length;
    const target = `${short(parent)}/${name}`.replace(/^~\/\//, '~/');
    const go = () => createFolder(parent, name, nfGit.checked, err);
    const el = h(
      'div',
      { class: 'fp-row fp-create', id: `fpRow${n}`, role: 'option', title: `Create the folder ${target} and add it`, onclick: go, onmousemove: () => fp.sel !== n && select(n, false) },
      h('span', { class: 'fp-create-ic', 'aria-hidden': 'true' }, I('plus', 14)),
      h('span', { class: 'fp-txt' }, h('span', { class: 'fp-name' }, 'Create ', h('b', {}, name)), h('span', { class: 'fp-path' }, target)),
      h('button', { type: 'button', class: 'btn tiny primary fp-add', onclick: (e) => (e.stopPropagation(), go()) }, 'Create'),
    );
    fp.items.push({ el, path: null, create: go });
    return el;
  }

  async function add(p, registered, msg /* [text, kind] instead of the default toast */) {
    err.textContent = '';
    if (registered) {
      // already added: open it (saveProject would rewrite its command)
      ctx.closeModal();
      ctx.state.dir = p;
      ctx.state.sig = null;
      return ctx.refresh();
    }
    const r = await window.ccs.saveProject(p, cmd.value, { edit: false, inProject: keep.input.checked });
    if (!r.ok) return void fill(err, mark('error', r.error));
    ctx.closeModal();
    toast(...(msg || [`✓ folder added: ${short(r.dir)}${keep.input.checked ? ' – automations in its domek.json' : ''}`, 'ok']));
    ctx.state.dir = r.dir;
    ctx.state.sig = null;
    ctx.refresh();
  }
  async function browse() {
    const d = await window.ccs.pickFolder();
    if (d) add(d, false);
  }
  /** Enter a folder: path mode on its subfolders (rendered now – setting .value fires no input event). */
  function enter(p) {
    q.value = `${short(p)}/`;
    if (!phone) q.focus();
    run(true);
  }

  function select(i, scroll = true) {
    fp.sel = fp.items.length ? Math.max(-1, Math.min(i, fp.items.length - 1)) : -1;
    fp.items.forEach((it, k) => it.el.classList.toggle('sel', k === fp.sel));
    const cur = fp.items[fp.sel];
    q.setAttribute('aria-activedescendant', cur ? cur.el.id : '');
    if (cur && scroll) cur.el.scrollIntoView({ block: 'nearest' });
  }

  function row(d, query) {
    const n = fp.items.length;
    const el = h(
      'div',
      { class: `fp-row${d.registered ? ' added' : ''}`, id: `fpRow${n}`, role: 'option', title: d.path, onclick: () => enter(d.path), onmousemove: () => fp.sel !== n && select(n, false) },
      h('span', { class: 'fic fic-dir', 'aria-hidden': 'true' }),
      h(
        'span',
        { class: 'fp-txt' },
        h('span', { class: 'fp-name' }, markName(d.name, query)),
        h('span', { class: 'fp-path' }, short(d.path)),
      ),
      h(
        'span',
        { class: 'fp-tags' },
        d.registered ? h('span', { class: 'fp-tag ok' }, mark('check', 'added')) : null,
        !d.registered && d.hasConfig ? h('span', { class: 'fp-tag cfg' }, 'domek.json') : null,
        !d.registered && d.project ? h('span', { class: 'fp-tag' }, 'project') : null,
      ),
      h('button', { type: 'button', class: `btn tiny fp-add${d.registered ? '' : ' primary'}`, onclick: (e) => (e.stopPropagation(), add(d.path, d.registered)) }, d.registered ? 'Open' : 'Add'),
    );
    fp.items.push({ el, path: d.path, registered: !!d.registered });
    return el;
  }
  const section = (title) => h('div', { class: 'fp-sec' }, title);
  const note = (text, cls = '') => h('div', { class: `fp-note ${cls}` }, text);

  function setCrumbs(r) {
    if (!r) return crumbs.classList.add('hidden');
    const rel = r.path === fp.home ? '' : r.path.slice(fp.home.length + 1);
    const segs = rel ? rel.split('/') : [];
    const parts = [h('button', { type: 'button', class: 'fp-crumb', onclick: () => enter(fp.home) }, '~')];
    segs.forEach((s, i) => {
      const p = `${fp.home}/${segs.slice(0, i + 1).join('/')}`;
      parts.push(h('span', { class: 'fp-sep' }, '/'), h('button', { type: 'button', class: 'fp-crumb', onclick: () => enter(p) }, s));
    });
    fill(crumbs, r.parent ? h('button', { type: 'button', class: 'fp-crumb fp-up', title: 'Up one folder', onclick: () => enter(r.parent) }, '‹') : null, parts);
    crumbs.classList.remove('hidden');
  }
  function setHere(r) {
    fp.cur = r?.path ? { path: r.path, registered: !!r.registered } : null;
    if (!nf.parentEdited) nfParent.value = parentDefault(); // 073
    if (!fp.cur) return here.classList.add('hidden');
    fill(
      here,
      h('span', { class: 'fic fic-dir', 'aria-hidden': 'true' }),
      h('span', { class: 'fp-here-path mono', title: r.path }, short(r.path)),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: `btn${fp.cur.registered ? '' : ' primary'} fp-here-add`, onclick: () => add(fp.cur.path, fp.cur.registered) }, fp.cur.registered ? 'Open (added)' : 'Add this folder'),
    );
    here.classList.remove('hidden');
  }

  /** Puts a result on screen; keeps the highlighted row (by path) and the scroll when the same query comes back. */
  function show(query, kids, keep) {
    const prevPath = keep ? fp.items[fp.sel]?.path : null;
    const top = list.scrollTop;
    fp.items = [];
    fill(list, kids(query));
    fp.shown = query;
    const i = prevPath ? fp.items.findIndex((it) => it.path === prevPath) : -1;
    // a browsed folder ("~/code/") starts with no row highlighted (Enter adds the folder itself); otherwise the first
    select(i >= 0 ? i : fp.items.length && !(/^[~/]/.test(query) && /[/~]$/.test(query)) ? 0 : -1, !keep);
    if (keep) list.scrollTop = top;
    else list.scrollTop = 0;
  }

  async function run(now = false, keep = false) {
    clearTimeout(fp.timer);
    clearTimeout(fp.retry);
    if (!now) return void (fp.timer = setTimeout(() => run(true), 150));
    const query = q.value.trim();
    const seq = ++fp.seq;
    err.textContent = '';
    let r;
    try {
      r = query ? await window.ccs.searchDirs(query) : await window.ccs.suggestedProjects();
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (!alive() || seq !== fp.seq) return; // closed, or a newer query is on its way
    if (r?.home) fp.home = r.home;
    const pathMode = r?.mode === 'path' || /^[~/]/.test(query);
    if (!r?.ok) {
      setCrumbs(null);
      setHere(null);
      show(query, () => note(pathMode ? `${r?.error || 'cannot open this folder'} – only folders inside your home folder (~) can be added.` : r?.error || 'search failed', 'err'), false);
      return;
    }
    if (pathMode) {
      setCrumbs(r);
      // a half-typed last segment (~/co): the list filters the parent – the bar always names the folder it shows
      setHere(r);
      show(query, (qq) => {
        const seg = qq.endsWith('/') || qq === '~' ? '' : qq.replace(/^~(?=[^/])/, '~/').split('/').pop(); // "~sm" = "~/sm"
        // "Create ~/x/new" when the typed name is not an existing subfolder (an exact, case-insensitive match –
        // macOS folders are case-insensitive); the server validates the name again
        const offer = canCreate && seg && !/^[.~]/.test(seg) && seg.trim() === seg && !r.results.some((d) => d.name.toLowerCase() === seg.toLowerCase());
        const rows = r.results.map((d) => row(d, seg));
        if (!rows.length && !offer) return note(seg ? `No folder starting with “${seg}” here.` : 'No subfolders here.', 'dim');
        return offer ? [...rows, createRow(r.path, seg)] : rows;
      }, keep);
    } else {
      setCrumbs(null);
      setHere(null);
      show(query, () => {
        const out = [];
        if (!query) {
          if (r.recent?.length) out.push(section('Recent'), ...r.recent.map((d) => row(d, '')));
          out.push(section('Suggested projects'));
          if (r.suggested?.length) out.push(...r.suggested.map((d) => row(d, '')));
          else out.push(note(r.indexing ? 'Looking for projects in your home folder…' : 'No other projects found in your home folder.', 'dim'));
          out.push(section('Browse'), row({ name: 'Home folder', path: fp.home || '~' }, ''));
        } else if (r.results.length) out.push(...r.results.map((d) => row(d, query)));
        else out.push(note(r.indexing ? 'Still indexing your home folder…' : `No folder matches “${query}”. Type a path (~/…) to browse.`, 'dim'));
        if (r.indexing) out.push(note('indexing…', 'fp-indexing'));
        return out;
      }, keep);
      if (r.indexing) fp.retry = setTimeout(() => alive() && q.value.trim() === query && run(true, true), 1500);
    }
  }

  q.addEventListener('input', () => run());
  q.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!fp.items.length) return;
      const n = fp.items.length;
      return select(fp.sel < 0 ? (e.key === 'ArrowDown' ? 0 : n - 1) : (fp.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
    }
    if (e.key === 'Tab' && !e.shiftKey && fp.items[fp.sel]?.path && fp.shown === q.value.trim()) {
      e.preventDefault();
      return enter(fp.items[fp.sel].path);
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      // only what is on screen for this exact text – never a stale list from a previous query
      if (fp.shown !== q.value.trim()) return;
      const it = fp.items[fp.sel];
      if (it?.create) it.create(); // 073
      else if (it) add(it.path, it.registered);
      else if (fp.cur && /[/~]$/.test(q.value.trim())) add(fp.cur.path, fp.cur.registered);
    }
  });
  ctx.openModal(dlg);
  run(true);
}

const KEEP_IN_PROJECT_LABEL = 'Keep automations in the project folder';
const KEEP_IN_PROJECT_HINT = 'domek.json – can be committed to git';
/** the "Keep automations in the project folder" box of Add a folder (off: nothing is written into the folder). */
function keepInProjectBox() {
  const input = h('input', { type: 'checkbox', class: 'keep-in-project', name: 'inProject' });
  const el = h(
    'label',
    { class: 'keep-box', title: 'Off: the folder stays untouched – its automations are kept in ~/.domek. You can change it later in the project settings (c).' },
    input,
    h('span', { class: 'keep-txt' }, h('span', {}, KEEP_IN_PROJECT_LABEL), h('span', { class: 'dim small' }, ` (${KEEP_IN_PROJECT_HINT})`)),
  );
  return { el, input };
}
/**
 * project settings – where its domek.json is (the project folder or domek.sh's ~/.domek) and the switch
 * that moves it there and back (the content is copied byte for byte, the approval stays).
 */
function configLocationField(dir) {
  const input = h('input', { type: 'checkbox', class: 'keep-in-project', name: 'inProject', disabled: true });
  const where = h('div', { class: 'hint mono keep-where' }, '…');
  const msg = h('div', { class: 'keep-msg' });
  const show = (loc) => {
    input.checked = loc.where === 'project';
    input.disabled = false;
    fill(where, loc.where === 'project' ? 'In the project folder: ' : 'In domek.sh (nothing in the folder): ', tilde(loc.path));
  };
  const load = async () => {
    const r = await window.ccs.configLocation?.(dir).catch((e) => ({ ok: false, error: e.message }));
    if (!r?.ok) return void fill(where, r?.error || 'unknown');
    show(r);
  };
  input.addEventListener('change', async () => {
    const to = input.checked ? 'project' : 'home';
    input.disabled = true;
    fill(msg);
    const r = await window.ccs.moveConfig(dir, to).catch((e) => ({ ok: false, error: e.message }));
    if (!r?.ok) {
      fill(msg, mark('error', r?.error || 'could not move the file'));
      return void load();
    }
    await load();
    if (r.moved) toast(to === 'project' ? `✓ automations moved into ${tilde(r.to)}` : `✓ automations moved to domek.sh – ${tilde(dir)} is untouched`, 'ok');
    if (r.warning) fill(msg, h('div', { class: 'hint warn' }, mark('warning', r.warning)));
    ctx.state.sig = null;
    ctx.refresh();
  });
  load();
  return h(
    'div',
    { class: 'field keep-field' },
    h('div', { class: 'lab' }, 'Automations'),
    h('label', { class: 'keep-box' }, input, h('span', { class: 'keep-txt' }, h('span', {}, KEEP_IN_PROJECT_LABEL), h('span', { class: 'dim small' }, ` (${KEEP_IN_PROJECT_HINT})`))),
    where,
    msg,
  );
}

export function projectDialog({ edit, dir, command }) {
  const cmd = h('input', { type: 'text', name: 'command', value: command || 'claude', spellcheck: 'false', autofocus: true });
  const found = h('div', { class: 'hint' });
  const err = h('div', { class: 'form-err' });
  const check = async () => {
    const i = await window.ccs.commandInfo(cmd.value);
    found.className = `hint ${i.found ? 'ok' : 'warn'}`;
    fill(found, i.found ? mark('check', `found "${i.bin}"`) : humanError(`"${i.bin}" not found in PATH`));
  };
  cmd.addEventListener('input', check);
  check();
  const keep = edit ? null : keepInProjectBox(); // 112 e2
  const save = async () => {
    const r = await window.ccs.saveProject(dir, cmd.value, edit ? { edit } : { edit, inProject: keep.input.checked });
    if (!r.ok) return void fill(err, mark('error', r.error));
    ctx.closeModal();
    toast(`✓ ${edit ? 'command saved' : 'folder added'}: ${tilde(r.dir)}`, 'ok');
    if (!edit) ctx.state.dir = r.dir;
    ctx.state.sig = null;
    ctx.refresh();
    // the folder has its own domek.json with tasks – show them for approval right away
    if (r.pending) approveDlg({ dir: r.dir, name: r.dir.split('/').pop() });
  };
  cmd.addEventListener('keydown', (e) => e.key === 'Enter' && save());
  const folderField = h('div', { class: 'field' }, h('div', { class: 'lab' }, 'Folder'), h('div', { class: 'mono small' }, tilde(dir)));
  ctx.openModal(
    ctx.dialogBox(
      edit ? `Project settings · ${dir.split('/').pop()}` : 'Add a folder with schedules',
      [
        folderField,
        h('div', { class: 'field' }, h('label', {}, 'CLI command'), cmd, found, h('div', { class: 'hint' }, 'Must accept Claude Code flags (-p, --output-format stream-json, --session-id, --resume…), e.g. claude, your own wrapper, "npx @anthropic-ai/claude-code".')),
        edit ? configLocationField(dir) : keep.el,
        err,
      ],
      [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: ctx.closeModal }, 'Cancel'), h('button', { class: 'btn primary', onclick: save }, edit ? 'Save' : 'Add folder')],
      'small',
    ),
  );
}
export function hideProjectDlg(p) {
  ctx.confirmDlg(h('span', {}, 'Remove ', h('b', {}, `"${p.name}"`), ' from domek.sh? Its schedule stops running. Nothing is deleted – domek.json and the history stay on disk; bring it back with “+ Add folder”.'), 'Remove from list', async () => {
    if (offline()) return toast(OFFLINE_TEXT, 'warn');
    const r = await window.ccs.hideProject(p.dir).catch((e) => ({ ok: false, error: e.message }));
    if (!r.ok) return toast(`✗ ${r.error}`, 'err');
    ctx.state.dir = null;
    ctx.state.sig = null;
    // one click back – the same entry (approval kept), for a few minutes
    if (r.undo && window.ccs.unhideProject)
      toast(`Removed "${p.name}" from the list`, 'info', {
        action: {
          label: 'Undo',
          run: async () => {
            const u = await window.ccs.unhideProject(p.dir).catch((e) => ({ ok: false, error: e.message }));
            if (!u?.ok) return toast(`✗ ${u?.error || 'could not undo'}`, 'err');
            ctx.state.dir = u.dir || p.dir;
            ctx.state.sig = null;
            ctx.refresh();
          },
        },
      });
    ctx.refresh();
  });
}

/** A project found by discovery: show what it would run (command + every task) before it is approved. */
export async function approveDlg(p) {
  const info = window.ccs.pendingInfo ? await window.ccs.pendingInfo(p.dir).catch((e) => ({ ok: false, error: e.message })) : { ok: false, error: 'not supported' };
  if (!info.ok) return toast(`✗ ${info.error}`, 'err');
  // every field that decides what runs (per task: mode, command, cwd, webhook, agent, model and any other
  // field), the dangerous ones in red; all values are text nodes (the file may come from anyone)
  const row = (label, value, bad = false) => (value == null || value === '' ? null : h('div', { class: `mono small${bad ? ' approve-bad' : ''}` }, h('span', { class: 'dim' }, `${label}: `), String(value)));
  const tasks = info.schedules.length
    ? info.schedules.map((s) =>
        h(
          'div',
          { class: `field${s.danger?.length ? ' approve-danger' : ''}` },
          h('div', { class: 'lab' }, `${s.name || '(no name)'} · ${s.webhook ? `${s.schedule ? `${s.schedule} + ` : ''}webhook` : s.schedule}${s.enabled ? '' : ' · disabled'}`),
          s.danger?.length ? h('div', { class: 'banner err small' }, `⚠ ${s.danger.join(' · ')}`) : null,
          row('mode', s.permissionMode, s.permissionMode === 'bypassPermissions'),
          s.agent && s.agent !== 'claude' ? row('agent', s.agent) : null,
          row('model', s.model),
          row('command', s.command, true),
          row('cwd', s.cwd, (s.danger || []).some((d) => /outside/.test(d))),
          row('prompt', s.prompt),
          row('check', s.check),
          ...Object.entries(s.other || {}).map(([k, v]) => row(k, v)),
        ),
      )
    : [h('div', { class: 'small dim' }, 'No automations in this file.')];
  // approving is local only (the server answers 403 to a phone / another computer): there the dialog shows how to
  // approve on the server machine instead of a button that cannot work
  const remote = !!ctx.state.web && !ctx.state.web.localRequest;
  const cliLine = `domek projects approve ${shQuote(info.dir || p.dir)}`;
  const errBox = h('div', { class: 'banner err approve-err', role: 'alert', hidden: true });
  const remoteBox = h(
    'div',
    { class: 'field approve-remote', hidden: !remote },
    h('div', { class: 'hint warn' }, 'Approving works only on the computer that runs domek.sh (the app or a browser on it), or in its terminal:'),
    h('div', { class: 'alias-hint-row' }, h('code', { class: 'alias-hint-line mono small' }, cliLine), h('button', { type: 'button', class: 'btn small approve-copy', onclick: () => ctx.copyText(cliLine, 'command copied – run it in a terminal on that computer') }, I('copy', 14), 'Copy')),
  );
  const approveBtn = info.canApprove && !remote ? h('button', { class: 'btn primary', onclick: () => approve() }, 'Approve') : null;
  const showErr = (msg) => {
    errBox.textContent = humanError(`✗ ${msg}`);
    errBox.hidden = false;
    toast(`✗ ${msg}`, 'err');
  };
  const approve = async () => {
    let r;
    try {
      r = await window.ccs.approveProject(p.dir, info.sig);
    } catch (e) {
      r = { ok: false, error: e.message, notHere: /only from a browser on the server machine/.test(e.message || '') };
    }
    if (r?.notHere) {
      // refused: not the server machine – swap the button for the terminal command
      errBox.hidden = true;
      remoteBox.hidden = false;
      approveBtn?.remove();
      toast('Approve on the computer that runs domek.sh', 'warn');
      return;
    }
    if (!r?.ok) {
      showErr(r?.error || 'could not approve');
      if (/changed since/.test(r?.error || '')) ctx.closeModal(), approveDlg(p); // the file changed while it was open: show the new one
      return;
    }
    ctx.closeModal();
    toast(`✓ approved "${p.name}" – its schedule runs now`, 'run');
    ctx.state.sig = null;
    ctx.refresh();
  };
  const why =
    info.reason === 'command-changed'
      ? 'This domek.json changed outside domek.sh since you approved it (edited by hand, by an agent or by git).'
      : info.reason === 'agent-changed'
        ? 'The Claude Code settings of this folder changed since you approved it – hooks, env, helpers or MCP servers in .claude/settings*.json or .mcp.json (edited by hand, by an agent or by git). Claude Code runs them with every automation.'
        : 'This domek.json was not written by domek.sh (found on disk or in a folder you added).';
  // hooks / env / MCP servers Claude Code runs on its own in this folder; changed ones in red
  const ag = info.agent;
  const agentBox =
    ag && (ag.items?.length || ag.removed?.length)
      ? h(
          'div',
          { class: 'field' },
          h('div', { class: 'lab' }, 'Claude Code settings of the folder (run with every automation)'),
          ...ag.items.map((x) => row(`${x.file} › ${x.key}${ag.compared && x.status !== 'same' ? ` [${x.status}]` : ''}`, String(x.value), ag.compared ? x.status !== 'same' : true)),
          ...(ag.removed || []).map((l) => row(`${l} [removed]`, '–', true)),
        )
      : null;
  ctx.openModal(
    ctx.dialogBox(
      `Approve ${p.name}?`,
      [
        h('div', { class: 'small dim' }, `${why} Its automations do not run until you approve it – check the command, the permission mode and every prompt.`),
        h('div', { class: 'field' }, h('div', { class: 'lab' }, 'Folder'), h('div', { class: 'mono small' }, info.dir)),
        h('div', { class: 'field' }, h('div', { class: 'lab' }, 'CLI command'), h('div', { class: `mono small${info.commandOwn ? ' approve-bad' : ''}` }, info.command), info.commandOwn ? h('div', { class: 'hint warn' }, 'not the default command – it runs instead of Claude Code') : null),
        info.defaults ? h('div', { class: 'field' }, h('div', { class: 'lab' }, 'Defaults for every task'), ...Object.entries(info.defaults).map(([k, v]) => row(k, v, k === 'permissionMode' && v === 'bypassPermissions'))) : null,
        info.extra?.length ? h('div', { class: 'small dim' }, `Other settings in the file: ${info.extra.join(', ')}`) : null,
        info.error ? h('div', { class: 'banner err' }, info.error) : null,
        agentBox,
        ...tasks,
        info.canApprove ? remoteBox : null,
        errBox,
      ],
      [h('span', { class: 'spacer' }), h('button', { class: 'btn', onclick: ctx.closeModal }, 'Close'), approveBtn],
    ),
  );
}
/** A folder path for a shell line: as it is when it is plain, else in single quotes. */
function shQuote(s) {
  const t = String(s);
  return /^[\w@%+=:,./~-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`;
}

