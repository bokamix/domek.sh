// Keyboard shortcuts, Command Palette (⌘K), Quick Open (⌘P), @file mention autocomplete, and In-view Find (⌘F).
import { ctx } from './ctx.js';
import { $, fill, h, I, inBrowser, IS_MAC, skel, tilde, toast } from './helpers.js';

// ---------- keyboard (like the TUI; off while typing in a field or in the terminal) ----------
export const curTask = () => ctx.state.proj?.schedules.find((s) => s.id === ctx.state.task) || null;
export function needTask() {
  const s = curTask();
  if (!s) toast('select an automation first (click it)', 'info');
  return s;
}
/** Window shortcuts (021): Cmd/Ctrl+1..9 = that tab, Cmd/Ctrl+W = close the tab (a live session's tab only hides – 207 e2). Mac: Cmd only (Ctrl is the terminal's). */
export function tabShortcut(e) {
  if (e.type !== 'keydown' || e.altKey || e.shiftKey || !(IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return false;
  return /^[1-9]$/.test(e.key) || e.key === 'w' || e.key === 'W';
}
export function doTabShortcut(e) {
  if (e.key === 'w' || e.key === 'W') {
    if (!ctx.isPinned(ctx.curTab())) ctx.hideTab(ctx.curTab().key); // 207 e2: hides a live session, never ends it
  } else {
    const t = window.zbTabs.nthTab(ctx.barTabs(), Number(e.key)); // the n-th tab of the bar (046)
    if (t) ctx.activateTab(t.key);
  }
}
/**
 * 229: Option/Alt + 1..9 = the n-th project of the left column (as shown: no All projects, no Inbox, no project still
 * waiting for approval). Matched by e.code – on a Mac Option+digit types ¡ ™ £… (e.key); letters (ą, ę, ł) stay untouched.
 * AltGr (Ctrl+Alt on Windows) is not this shortcut.
 */
export function projShortcut(e) {
  return e.type === 'keydown' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && /^Digit[1-9]$/.test(e.code || '');
}
const projRows = () => [...document.querySelectorAll('#projects .proj[data-dir]')].slice(0, 9);
export function doProjShortcut(e) {
  const row = projRows()[Number(e.code.slice(5)) - 1];
  if (!row) return;
  ctx.setDrawer?.(false);
  ctx.selectProject(row.dataset.dir, { jump: true }); // 229 e2: its last open tab, not its Overview
}
// 229: holding Option alone shows 1–9 on the projects; holding Cmd (Ctrl) alone – on the tabs (desktop app only: a
// browser keeps ⌘1–9 for its own tabs). e2: at once and for as long as the key is held – also after a jump (⌥1, ⌥3, ⌥2
// without letting go) and other keys with it; the left column / the bar re-rendering meanwhile gets them again (the
// observer: the number is always that of the row as shown). The key's release, leaving the window or a dialog hides them.
// Accepted side effect: a flash of the numbers while typing ą / ę with Option.
let hintKind = ''; // '' | 'proj' | 'tab'
let hintObs = null;
function clearKbNums() {
  for (const el of document.querySelectorAll('[data-kb-num]')) el.removeAttribute('data-kb-num');
}
function hideKbHints() {
  if (!hintKind) return;
  hintKind = '';
  hintObs?.disconnect();
  document.body.classList.remove('kb-nums');
  clearKbNums();
}
function paintKbHints() {
  if (!hintKind) return;
  if (ctx.modalOpen() || ctx.isPhone()) return hideKbHints();
  const els =
    hintKind === 'proj'
      ? projRows().map((r) => r.querySelector('.sq'))
      : ctx.barTabs().slice(0, 9).map((t) => document.querySelector(`#tabs .tab[data-key="${CSS.escape(t.key)}"]`)?.firstElementChild); // its icon
  const want = new Map();
  els.forEach((el, i) => el && want.set(el, String(i + 1)));
  for (const el of document.querySelectorAll('[data-kb-num]')) if (!want.has(el)) el.removeAttribute('data-kb-num');
  // only changed attributes: the observer below watches childList, an unchanged attribute is not written again
  for (const [el, n] of want) if (el.getAttribute('data-kb-num') !== n) el.setAttribute('data-kb-num', n);
}
function showKbHints(kind) {
  if (ctx.modalOpen() || ctx.isPhone()) return;
  if (hintKind !== kind) clearKbNums();
  hintKind = kind;
  document.body.classList.add('kb-nums');
  paintKbHints();
  hintObs ||= new MutationObserver(paintKbHints);
  hintObs.disconnect();
  for (const id of ['projects', 'tabs']) {
    const el = document.getElementById(id);
    if (el) hintObs.observe(el, { childList: true, subtree: true });
  }
  const modal = document.getElementById('modal');
  if (modal) hintObs.observe(modal, { attributes: true, attributeFilter: ['class'] }); // a dialog opening hides them
}
/** The modifier of the shown numbers is still held (by the flags of any key event). */
const hintHeld = (e) => (hintKind === 'proj' ? e.altKey : hintKind === 'tab' ? (IS_MAC ? e.metaKey : e.ctrlKey) : false);
window.addEventListener(
  'keydown',
  (e) => {
    // capture: before xterm / the message field / any input – the digit must not reach the program or the field
    if (projShortcut(e)) {
      if (ctx.modalOpen()) return hideKbHints();
      e.preventDefault();
      e.stopPropagation();
      doProjShortcut(e);
      if (hintKind !== 'proj') showKbHints('proj'); // Option held: the numbers stay (or come, when Option was pressed before focus)
      return;
    }
    const tabMod = IS_MAC ? e.key === 'Meta' && !e.ctrlKey : e.key === 'Control' && !e.metaKey;
    const kind = e.key === 'Alt' && !e.metaKey && !e.ctrlKey && !e.shiftKey ? 'proj' : tabMod && !e.altKey && !e.shiftKey && !inBrowser() ? 'tab' : '';
    if (kind) return hintKind === kind ? undefined : showKbHints(kind);
    if (hintKind && !hintHeld(e)) hideKbHints();
  },
  true,
);
window.addEventListener('keyup', (e) => (e.key === 'Alt' || e.key === 'Meta' || e.key === 'Control') && hideKbHints(), true);
window.addEventListener('blur', hideKbHints);
document.addEventListener('visibilitychange', hideKbHints);
/**
 * 063 G (062 P2-11): "?" – every keyboard shortcut of the app, grouped by where it works. Only what the key handlers
 * below (and dictation.js, the row keys of kbRow, the dialogs) really do; ⌘1–9 / ⌘W only in the desktop app (a browser
 * keeps them for its own tabs).
 */
export function shortcutsDlg() {
  const mod = IS_MAC ? '⌘' : 'Ctrl+';
  const web = inBrowser();
  const keys = (...ks) => h('span', { class: 'sc-keys' }, ks.map((k, i) => [i ? h('span', { class: 'sc-or' }, '/') : null, h('kbd', {}, k)]));
  const row = (ks, what, note = null) =>
    h('div', { class: 'sc-row' }, keys(...[ks].flat()), h('span', { class: 'sc-what' }, what, note ? h('span', { class: 'dim small' }, ` – ${note}`) : null));
  const group = (title, rows) => h('section', { class: 'sc-group' }, h('div', { class: 'sc-title' }, title), rows.filter(Boolean));
  const body = h(
    'div',
    { class: 'shortcuts' },
    group('Everywhere', [
      row(`${mod}K`, 'Command palette (jump to projects, sessions, automations, actions)'),
      row(`${mod}P`, 'Quick Open file in current project'),
      row(`${mod},`, 'Settings'),
      ctx.toggleDecisions ? row(IS_MAC ? '⌘D' : 'Alt+D', 'Decisions waiting for you and the Assistant’s chat – all with the keyboard', 'J / K select, 1–9 answer, R reply, G go to chat, Tab the Assistant') : null,
      row(`${mod}J`, 'The same window, the focus in the Assistant’s field', web ? 'phone: the ✨ bubble' : null), // 236
      row(`${mod}F`, 'Find in conversation or terminal'),
      row('?', 'This list'),
      row(`${mod}1–9`, 'Go to the tab with that number', web ? 'desktop app only' : 'hold ' + (IS_MAC ? '⌘' : 'Ctrl') + ' to see the numbers'),
      row(IS_MAC ? '⌥1–9' : 'Alt+1–9', 'Go to the project with that number in the left column – to the tab you had open there last', `the numbers show while you hold ${IS_MAC ? '⌥' : 'Alt'}`),
      row(IS_MAC ? '⌘⇧[ / ⌘⇧]' : 'Alt+[ / Alt+]', 'Previous / next tab'),
      row(`${mod}W`, 'Close the tab', web ? 'desktop app only' : null),
      row(`${mod}⇧T`, 'Reopen last closed tab'),
      row('Esc', 'Close a dialog or menu; from a run, the Inbox or a file back to the Overview'),
      row('n', 'New… (session, automation, folder)'),
      row('t', 'New session'),
      row('a', 'Add a folder'),
      row('f', 'Look for projects again'),
      row(IS_MAC ? '⌘⇧M' : 'Ctrl+Shift+M', 'Dictate into the message field or the terminal'),
      row(ctx.modeKeyLabel(), 'Session window: switch Terminal / Messages'),
    ]),
    group('Project – automations', [
      row(['↑', '↓', 'j', 'k'], 'Select an automation'),
      row('r', 'Run now'),
      row('Space', 'Turn on / off'),
      row('e', 'Edit (in the chat)'),
      row('D', 'Duplicate'),
      row('d', 'Delete'),
      row('h', 'Show the whole history (no filter)'),
      row('c', 'Project settings'),
      row('x', 'Hide the project'),
    ]),
    group('A selected run', [row('o', 'Open its session (continue it)'), row('s', 'Stop it while it runs'), row('x', 'Delete the entry')]),
    group('Messages and chat', [row('Enter', 'Send'), row(['Shift', 'Enter'].join('+'), 'New line'), row('Esc', 'Back from a subagent’s view')]),
    group('Lists and dialogs', [
      row(['↑', '↓', 'Home', 'End'], 'Move between rows (tabs: ← →)'),
      row(['Enter', 'Space'], 'Open the focused row'),
      row(`${mod}Enter`, 'Save an automation / send an answer'),
      row('r', 'Reload a file preview'),
    ]),
  );
  ctx.openModal(ctx.dialogBox('Keyboard shortcuts', body, h('button', { class: 'btn ghost', type: 'button', onclick: () => ctx.closeModal() }, 'Close'), 'shortcuts-dlg'));
}

// ---------- Command Palette (⌘K), Quick Open (⌘P), @file Mention Autocomplete, In-view Find (⌘F) ----------
const allFilesCache = new Map(); // dir -> { at, files }
export async function getProjectFiles(dir) {
  if (!dir || !window.ccs.listAllFiles) return [];
  const hit = allFilesCache.get(dir);
  if (hit && Date.now() - hit.at < 15000) return hit.files;
  try {
    const r = await window.ccs.listAllFiles(dir);
    if (r?.ok && Array.isArray(r.files)) {
      allFilesCache.set(dir, { at: Date.now(), files: r.files });
      return r.files;
    }
  } catch {}
  return hit?.files || [];
}

export function commandPaletteDlg() {
  const state = ctx.state;
  const ux = ctx.ux;
  ctx.learnAuto('palette'); // the palette opened = "Find anything with ⌘K"
  const items = [];
  // Actions
  items.push({ cat: 'Action', icon: 'plus', title: 'New session', sub: ctx.selName() || 'Add folder first', run: () => ctx.sessionDlg() });
  items.push({ cat: 'Action', icon: 'clock', title: 'New automation', sub: ctx.selName() || 'Add folder first', run: () => ctx.newMenu() });
  if (window.zbWhatsNew && window.ccs.whatsNew)
    items.push({ cat: 'Action', icon: 'gift', title: "What's new", sub: 'The release notes of domek.sh', run: () => window.zbWhatsNew.open() }); // 176
  items.push({ cat: 'Action', icon: 'inbox', title: 'Open Inbox', sub: `${ctx.inboxTotal()} waiting`, run: () => ctx.openTab({ type: 'inbox', title: 'Inbox' }) });
  // 236: a wide window – one entry: the ⌘D window holds the decisions and the Assistant's chat (no panel on the right)
  const wide = window.matchMedia('(min-width: 901px)').matches;
  if (window.ccs.assistantPings && window.zbAssistant && !state.screenshot && wide)
    items.push({ cat: 'Action', icon: 'sparkle', title: 'Ask the Assistant', sub: 'The decisions waiting for you and the Assistant’s chat', key: IS_MAC ? '⌘J' : 'Ctrl+J', run: () => ctx.showDecisions({ chat: true }) });
  else if (window.ccs.assistantPings && window.zbAssistant && !state.screenshot)
    items.push({ cat: 'Action', icon: 'sparkle', title: 'Toggle Assistant panel', sub: `${ctx.apShown?.() ? 'Hide' : 'Show'} what waits for you and its chat`, key: IS_MAC ? '⌘J' : 'Ctrl+J', run: () => ctx.toggleAp() }); // 210 e3
  if (window.ccs.assistantPings && window.zbAssistant && !state.screenshot)
    items.push({ cat: 'Action', icon: 'inbox', title: 'Decisions waiting for you', sub: wide ? 'Answer them with the keyboard – the Assistant’s chat under them' : 'Answer them one by one with the keyboard', key: IS_MAC ? '⌘D' : 'Alt+D', run: () => ctx.toggleDecisions() }); // 230
  items.push({ cat: 'Action', icon: 'grid', title: 'All projects overview', sub: 'Next runs & recent activity', run: () => ctx.activateTab('all') });
  if (window.zbUsage && window.ccs.stats) {
    // 246: Stats – all projects; the open project's own view too
    items.push({ cat: 'Action', icon: 'usage', title: 'Stats', sub: 'Tokens, cost and how the work goes – all projects', run: () => window.zbUsage.open() });
    if (state.proj?.dir) items.push({ cat: 'Action', icon: 'usage', title: `Stats of ${state.proj.name}`, sub: 'Tokens, cost and how the work goes in this project', run: () => window.zbUsage.open({ project: state.proj.dir }) });
  }
  items.push({ cat: 'Action', icon: 'folder', title: 'Add project folder…', sub: 'Register or create a folder', run: () => ctx.addFolder() });
  if (state.dir) items.push({ cat: 'Action', icon: 'file', title: 'Quick open file…', sub: ctx.selName(), key: IS_MAC ? '⌘P' : 'Ctrl+P', run: () => quickOpenDlg() });
  if (ctx.closedStack.size())
    items.push({ cat: 'Action', icon: 'refresh', title: 'Reopen closed tab', sub: ctx.closedStack.peek()?.title || '', key: IS_MAC ? '⌘⇧T' : 'Ctrl+Shift+T', run: () => ctx.reopenClosedTab() });
  items.push({ cat: 'Action', icon: 'settings', title: 'Settings', sub: 'Theme, notifications, agents, voice', key: IS_MAC ? '⌘,' : 'Ctrl+,', run: () => ctx.settingsDlg() });
  items.push(...ctx.machineItems()); // 260: Switch to <computer>
  items.push({ cat: 'Action', icon: 'learn', title: 'Learn domek.sh', sub: 'Short lessons with your progress', run: () => ctx.learnDlg() });
  items.push({ cat: 'Action', icon: 'phone', title: 'Connect phone (QR code)', sub: 'Open domek.sh on iPhone / Android', run: () => ctx.connectPhoneDlg() });
  items.push({
    cat: 'Action',
    icon: 'moon',
    title: 'Toggle Light / Dark theme',
    sub: `Currently ${window.zbTheme?.presets?.find((p) => p.id === window.zbTheme.get())?.label || window.zbTheme?.effective?.() || 'dark'}`,
    run: () => (window.zbTheme?.set(window.zbTheme.effective() === 'dark' ? 'light' : 'dark'), ctx.applyAllTermAppearance()),
  });
  items.push({ cat: 'Action', icon: 'keyboard', title: 'Keyboard shortcuts', sub: 'Full cheat sheet', key: '?', run: () => shortcutsDlg() });
  if (window.zbDiag?.bugReportDlg && window.ccs.bugReport)
    items.push({ cat: 'Action', icon: 'bug', title: 'Report a bug', sub: 'Review a report, then open a GitHub issue', run: () => window.zbDiag.bugReportDlg() }); // 137, 190 (199: Send hidden)
  if (window.zbDiag?.featureRequestDlg && window.ccs.bugReportUrl)
    items.push({ cat: 'Action', icon: 'idea', title: 'Request a feature', sub: 'Describe an idea and open it as a GitHub issue', run: () => window.zbDiag.featureRequestDlg() });
  // Projects
  for (const p of state.snap?.projects || []) {
    if (p.pending) continue;
    items.push({ cat: 'Project', icon: 'folder', title: p.name, sub: tilde(p.dir), run: () => ctx.selectProject(p.dir) });
  }
  // Active & Recent sessions
  for (const a of state.act?.active || []) {
    items.push({
      cat: 'Active',
      icon: a.type === 'chat' ? 'chat' : 'terminal',
      title: a.title || 'Session',
      sub: `${a.project || ''} · ${ctx.STATE_TXT[a.state] || a.state}`,
      run: () => (a.type === 'term' ? ctx.attachTerm(a.pty, { dir: a.dir, runId: a.runId, agent: a.agent, title: a.title }) : ctx.openChat(a.dir, a.id)),
    });
  }
  // Current project automations
  for (const s of state.proj?.schedules || []) {
    items.push({
      cat: 'Automation',
      icon: 'clock',
      title: s.name,
      sub: `${state.proj.name} · ${s.scheduleLabel || s.schedule || ''}`,
      run: () => ctx.openTab({ type: 'task', dir: state.proj.dir, id: s.id, title: s.name }),
    });
  }
  // Open tabs
  for (const t of ctx.tabs.list) {
    if (ctx.isPinned(t)) continue;
    items.push({ cat: 'Tab', icon: 'windows', title: ctx.tabLabel(t), sub: t.dir ? t.dir.split('/').pop() : t.type, run: () => ctx.activateTab(t.key) });
  }

  // 250: the colour themes – last, so they only come up when searched for ("theme", "crimson"…)
  for (const p of window.zbTheme?.presets || [])
    items.push({ cat: 'Theme', icon: 'moon', title: `Theme: ${p.label}`, sub: window.zbTheme.get() === p.id ? 'In use now' : '', run: () => (window.zbTheme.set(p.id), ctx.applyAllTermAppearance()) });

  let idx = 0;
  let shown = items;
  const input = h('input', { type: 'search', class: 'cmdk-input', placeholder: 'Jump to project, session, automation, or action…', autocomplete: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'cmdk-list', role: 'listbox' });
  const paint = () => {
    const q = input.value.trim();
    shown = q
      ? items
          .map((it) => ({ it, sc: Math.max(ux.fuzzy(q, it.title), ux.fuzzy(q, `${it.cat} ${it.title} ${it.sub || ''}`) * 0.85) }))
          .filter((x) => x.sc > 0)
          .sort((a, b) => b.sc - a.sc)
          .slice(0, 24)
          .map((x) => x.it)
      : items.slice(0, 24);
    idx = Math.max(0, Math.min(idx, shown.length - 1));
    fill(
      list,
      shown.length
        ? shown.map((it, i) =>
            h(
              'button',
              {
                type: 'button',
                role: 'option',
                'aria-selected': i === idx ? 'true' : 'false',
                class: `cmdk-row${i === idx ? ' on' : ''}`,
                onmouseenter: () => ((idx = i), paintSel()),
                onclick: () => (ctx.closeModal(), it.run()),
              },
              I(it.icon, 15),
              h('span', { class: 'cmdk-main' }, h('span', { class: 'cmdk-title' }, it.title), it.sub ? h('span', { class: 'cmdk-sub dim small' }, it.sub) : null),
              h('span', { class: 'cmdk-cat dim small' }, it.cat),
              it.key ? h('kbd', {}, it.key) : null,
            ),
          )
        : h('div', { class: 'cmdk-empty dim' }, 'No matches'),
    );
  };
  const paintSel = () => {
    [...list.children].forEach((c, i) => {
      c.classList.toggle('on', i === idx);
      c.setAttribute('aria-selected', i === idx ? 'true' : 'false');
    });
    list.children[idx]?.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', () => ((idx = 0), paint()));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') return e.preventDefault(), (idx = Math.min(shown.length - 1, idx + 1)), paintSel();
    if (e.key === 'ArrowUp') return e.preventDefault(), (idx = Math.max(0, idx - 1)), paintSel();
    if (e.key === 'Enter' && shown[idx]) return e.preventDefault(), ctx.closeModal(), shown[idx].run();
  });
  paint();
  ctx.openModal(h('div', { class: 'dialog cmdk-dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command palette' }, h('div', { class: 'cmdk-head' }, I('search', 16), input), list));
  setTimeout(() => input.focus(), 10);
}

export async function quickOpenDlg() {
  const ux = ctx.ux;
  const dir = ctx.state.dir;
  if (!dir) return toast('Select a project first', 'info');
  let files = [];
  let idx = 0;
  let shown = [];
  const input = h('input', { type: 'search', class: 'cmdk-input', placeholder: `Open file in ${ctx.selName()}…`, autocomplete: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'cmdk-list', role: 'listbox' }, skel(4));
  const paintSel = () => {
    [...list.children].forEach((c, i) => c.classList.toggle('on', i === idx));
    list.children[idx]?.scrollIntoView({ block: 'nearest' });
  };
  const paint = () => {
    const q = input.value.trim();
    shown = q
      ? files
          .map((f) => ({ f, sc: Math.max(ux.fuzzy(q, f.split('/').pop()) * 1.3, ux.fuzzy(q, f)) }))
          .filter((x) => x.sc > 0)
          .sort((a, b) => b.sc - a.sc)
          .slice(0, 30)
          .map((x) => x.f)
      : files.slice(0, 30);
    idx = Math.max(0, Math.min(idx, shown.length - 1));
    fill(
      list,
      shown.length
        ? shown.map((f, i) => {
            const name = f.split('/').pop();
            const parent = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
            return h(
              'button',
              { type: 'button', role: 'option', class: `cmdk-row${i === idx ? ' on' : ''}`, onmouseenter: () => ((idx = i), paintSel()), onclick: () => (ctx.closeModal(), ctx.openFileTab(dir, f)) },
              I('file', 14),
              h('span', { class: 'cmdk-main' }, h('span', { class: 'cmdk-title mono' }, name), parent ? h('span', { class: 'cmdk-sub dim small mono' }, parent) : null),
            );
          })
        : h('div', { class: 'cmdk-empty dim' }, 'No matching files'),
    );
  };
  input.addEventListener('input', () => ((idx = 0), paint()));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') return e.preventDefault(), (idx = Math.min(shown.length - 1, idx + 1)), paintSel();
    if (e.key === 'ArrowUp') return e.preventDefault(), (idx = Math.max(0, idx - 1)), paintSel();
    if (e.key === 'Enter' && shown[idx]) return e.preventDefault(), ctx.closeModal(), ctx.openFileTab(dir, shown[idx]);
  });
  ctx.openModal(h('div', { class: 'dialog cmdk-dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Quick Open file' }, h('div', { class: 'cmdk-head' }, I('file', 16), input), list));
  setTimeout(() => input.focus(), 10);
  files = await getProjectFiles(dir);
  if (list.isConnected) paint();
}

// @file mention autocomplete in #chatInput and #termInput
const mentionState = { box: null, input: null, start: 0, items: [], idx: 0 };
export function closeMention() {
  mentionState.box?.remove();
  mentionState.box = null;
  mentionState.input = null;
  mentionState.items = [];
}
function applyMention(file) {
  const el = mentionState.input;
  if (!el) return;
  const end = el.selectionStart ?? el.value.length;
  if (ctx.ux.replaceField) ctx.ux.replaceField(el, mentionState.start, end, `@${file} `);
  else {
    el.value = `${el.value.slice(0, mentionState.start)}@${file} ${el.value.slice(end)}`;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  closeMention();
  el.focus();
}
export async function mentionCheck(el, getDir) {
  const dir = getDir();
  if (!dir) return closeMention();
  const pos = el.selectionStart ?? 0;
  const before = el.value.slice(0, pos);
  const m = /(?:^|\s)@([\w./-]{0,40})$/.exec(before);
  if (!m) return closeMention();
  const q = m[1];
  const start = pos - q.length - 1;
  const files = await getProjectFiles(dir);
  if (document.activeElement !== el) return closeMention();
  const hits = (q ? files.map((f) => ({ f, sc: ctx.ux.fuzzy(q, f) })).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc).map((x) => x.f) : files).slice(0, 8);
  if (!hits.length) return closeMention();
  mentionState.input = el;
  mentionState.start = start;
  mentionState.items = hits;
  mentionState.idx = 0;
  if (!mentionState.box) {
    mentionState.box = h('div', { class: 'mention-pop', role: 'listbox' });
    document.body.append(mentionState.box);
  }
  const r = el.getBoundingClientRect();
  mentionState.box.style.left = `${Math.max(8, Math.min(window.innerWidth - 320, r.left))}px`;
  mentionState.box.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`;
  mentionState.box.style.width = `${Math.min(360, Math.max(240, r.width))}px`;
  fill(
    mentionState.box,
    hits.map((f, i) => h('button', { type: 'button', class: `mention-row${i === 0 ? ' on' : ''}`, onmousedown: (e) => (e.preventDefault(), applyMention(f)) }, I('file', 13), h('span', { class: 'mono' }, f))),
  );
}
export function mentionKey(e, el) {
  if (!mentionState.box || mentionState.input !== el) return false;
  if (e.key === 'Escape') return e.preventDefault(), closeMention(), true;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    mentionState.idx = (mentionState.idx + 1) % mentionState.items.length;
    [...mentionState.box.children].forEach((c, i) => c.classList.toggle('on', i === mentionState.idx));
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    mentionState.idx = (mentionState.idx - 1 + mentionState.items.length) % mentionState.items.length;
    [...mentionState.box.children].forEach((c, i) => c.classList.toggle('on', i === mentionState.idx));
    return true;
  }
  if ((e.key === 'Enter' || e.key === 'Tab') && mentionState.items[mentionState.idx]) {
    e.preventDefault();
    applyMention(mentionState.items[mentionState.idx]);
    return true;
  }
  return false;
}
document.addEventListener('click', (e) => mentionState.box && !mentionState.box.contains(e.target) && e.target !== mentionState.input && closeMention());

// In-conversation & terminal Find bar (⌘F)
export function openFindBar(which) {
  const bar = $(which === 'chat' ? 'chatFind' : 'termFind');
  if (!bar) return;
  bar.classList.remove('hidden');
  let matches = [];
  let idx = 0;
  const input = h('input', { type: 'search', class: 'find-input', placeholder: 'Find…', autocomplete: 'off' });
  const count = h('span', { class: 'dim small find-count' });
  const clearHighlights = () => {
    const scope = which === 'chat' ? $('chatLog') : $('termMsgs');
    scope?.querySelectorAll('.find-hit').forEach((el) => el.classList.remove('find-hit', 'find-cur'));
  };
  const close = () => {
    clearHighlights();
    bar.classList.add('hidden');
    fill(bar);
  };
  const jump = (delta) => {
    const term = ctx.getTerm();
    if (!matches.length) return;
    idx = (idx + delta + matches.length) % matches.length;
    count.textContent = `${idx + 1} / ${matches.length}`;
    if (which === 'term' && term.mode === 'terminal' && term.t) {
      term.t.scrollToLine(Math.max(0, matches[idx] - 3));
      return;
    }
    matches.forEach((m, i) => m.classList.toggle('find-cur', i === idx));
    matches[idx]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };
  const run = () => {
    const term = ctx.getTerm();
    clearHighlights();
    const q = input.value.trim().toLowerCase();
    matches = [];
    idx = 0;
    if (!q) return void (count.textContent = '');
    if (which === 'term' && term.mode === 'terminal' && term.t) {
      const b = term.t.buffer.active;
      for (let i = 0; i < b.length; i++) {
        const line = b.getLine(i)?.translateToString(true) || '';
        if (line.toLowerCase().includes(q)) matches.push(i);
      }
      if (matches.length) {
        idx = matches.length - 1;
        count.textContent = `${idx + 1} / ${matches.length}`;
        term.t.scrollToLine(Math.max(0, matches[idx] - 3));
      } else count.textContent = '0 / 0';
      return;
    }
    const scope = which === 'chat' ? $('chatLog') : $('termMsgs');
    for (const m of scope.querySelectorAll('.msg, .chat-tools, .agent-card')) {
      if ((m.textContent || '').toLowerCase().includes(q)) {
        m.classList.add('find-hit');
        matches.push(m);
      }
    }
    if (matches.length) {
      idx = matches.length - 1;
      count.textContent = `${idx + 1} / ${matches.length}`;
      matches[idx].classList.add('find-cur');
      matches[idx].scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else count.textContent = '0 / 0';
  };
  input.addEventListener('input', run);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return e.preventDefault(), close();
    if (e.key === 'Enter') return e.preventDefault(), jump(e.shiftKey ? -1 : 1);
  });
  fill(
    bar,
    I('search', 14),
    input,
    count,
    h('button', { type: 'button', class: 'btn ghost tiny', title: 'Previous match', onclick: () => jump(-1) }, I('arrow-up', 13)),
    h('button', { type: 'button', class: 'btn ghost tiny', title: 'Next match', onclick: () => jump(1) }, I('arrow-down', 13)),
    h('button', { type: 'button', class: 'x', 'aria-label': 'Close find', onclick: close }, I('close', 13)),
  );
  input.focus();
}

export function stepTab(delta) {
  const list = ctx.barTabs();
  if (list.length < 2) return;
  const i = list.findIndex((t) => t.key === ctx.tabs.active);
  const next = list[(i + delta + list.length) % list.length];
  if (next) ctx.activateTab(next.key);
}

// Electron menu / Tray / OS notification actions
export function runAction(act) {
  if (act === 'settings') ctx.settingsDlg();
  else if (act === 'palette') commandPaletteDlg();
  else if (act === 'report-bug') window.zbDiag?.bugReportDlg(); // Help → Report a Bug…
  else if (act === 'request-feature') window.zbDiag?.featureRequestDlg(); // Help → Request a Feature…
  else if (act === 'quick-open') quickOpenDlg();
  else if (act === 'decisions') ctx.decisionsFromMenu(); // 230: View → Decisions Waiting…
  else if (act === 'inbox') ctx.openTab({ type: 'inbox', title: 'Inbox' });
  else if (act === 'new-session') ctx.sessionDlg();
  else if (act === 'add-folder') ctx.addFolder();
  else if (act === 'reopen-tab') ctx.reopenClosedTab();
  else if (act && typeof act === 'object' && act.focusTag) {
    if (act.focusTag === 'inbox') ctx.openTab({ type: 'inbox', title: 'Inbox' });
    else if (act.focusTag.startsWith('#open/')) ctx.openHashTarget(act.focusTag); // that session / run
    else if (act.focusTag.startsWith('#at/')) ctx.openLink(act.focusTag); // 260: on another computer
    else if (act.focusTag.startsWith('active:')) {
      // 192: a session clicked in the notch – opened the way its row in the left column opens it
      const key = act.focusTag.slice(7);
      const a = (ctx.state.act?.active || []).find((x) => window.zbNotch?.rowKey(x) === key);
      if (a && a.type === 'chat' && window.zbAssistant?.isDir(a.dir)) ctx.openAssistant({ chatId: a.runId }); // its strip, its drafts
      else if (a) ctx.openActive(a);
      else if (ctx.tabOf(key)) ctx.activateTab(key);
    } else if (act.focusTag.startsWith('tab:')) {
      const key = act.focusTag.slice(4);
      if (ctx.tabOf(key)) ctx.activateTab(key);
    }
  }
}
window.ccs.onAction?.(runAction);

// the desktop app: Cmd/Ctrl+W comes from the main process (before-input-event – the window must not close)
window.ccs.onCloseTab?.(() => !ctx.modalOpen() && !ctx.isPinned(ctx.curTab()) && ctx.hideTab(ctx.curTab().key));
document.addEventListener('keydown', (e) => {
  const state = ctx.state;
  const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.altKey) {
    const lk = e.key.toLowerCase();
    if (!e.shiftKey && lk === 'k') return e.preventDefault(), ctx.modalOpen() ? ctx.closeModal() : commandPaletteDlg();
    if (!e.shiftKey && lk === 'p' && !ctx.modalOpen()) return e.preventDefault(), quickOpenDlg();
    if (!e.shiftKey && lk === 'j' && (!ctx.modalOpen() || ctx.decisionsOpen?.())) return e.preventDefault(), ctx.toggleAp(); // 210 e2: the Assistant's panel (236: a wide window – the ⌘D window, ⌘J again closes it)
    if (!e.shiftKey && lk === ',') return e.preventDefault(), ctx.modalOpen() ? ctx.closeModal() : ctx.settingsDlg();
    if (e.shiftKey && lk === 't' && !ctx.modalOpen()) return e.preventDefault(), ctx.reopenClosedTab();
    if (e.shiftKey && (e.key === '[' || e.key === '{') && !ctx.modalOpen()) return e.preventDefault(), stepTab(-1);
    if (e.shiftKey && (e.key === ']' || e.key === '}') && !ctx.modalOpen()) return e.preventDefault(), stepTab(1);
    if (!e.shiftKey && lk === 'f' && !ctx.modalOpen()) {
      if (!$('chat').classList.contains('hidden')) return e.preventDefault(), openFindBar('chat');
      if (!$('term').classList.contains('hidden')) return e.preventDefault(), openFindBar('term');
    }
  }
  // Browser-safe tab cycling (Alt+[ / Alt+]) works everywhere
  if (e.altKey && !e.metaKey && !e.ctrlKey && !ctx.modalOpen()) {
    if (e.key === '[') return e.preventDefault(), stepTab(-1);
    if (e.key === ']') return e.preventDefault(), stepTab(1);
  }
  if (tabShortcut(e) && !ctx.modalOpen()) {
    e.preventDefault();
    return doTabShortcut(e);
  }
  // 210 e3: Esc closes the Assistant's sheet – nothing under it
  if (e.key === 'Escape' && !e.defaultPrevented && ctx.apSheetOpen?.() && !ctx.modalOpen()) return e.preventDefault(), ctx.toggleAp(false);
  // phone (017 e2): Esc closes the top layer like ‹ Back – not in the terminal (Esc is a key for the program there)
  if (e.key === 'Escape' && ctx.isPhone() && !e.defaultPrevented && !e.target.closest?.('#term')) {
    const top = ctx.openLayers().at(-1);
    if (top && top !== 'term') return e.preventDefault(), ctx.closeLayer(top);
  }
  if (ctx.modalOpen()) {
    if (e.key === 'Escape') return e.preventDefault(), ctx.closeModal();
    const typing = e.target.closest?.('input[type=text], textarea, select');
    if (!typing && ctx.handleModalKey(e)) e.preventDefault();
    return;
  }
  const t = e.target;
  if (t.closest?.('#term') || t.closest?.('#chat') || t.closest?.('input, textarea, select, [contenteditable]')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key;
  // 063 E: Space / Enter on a focused button presses that button – not also the shortcut of the selected automation
  if ((k === ' ' || k === 'Enter') && t.closest?.('button, a[href], summary, [role=menuitem]')) return;
  if (k === '?') return e.preventDefault(), shortcutsDlg(); // 063 G: the list of shortcuts, from any window
  let s;
  // another window on screen (run, Inbox): the keys of the Overview's tasks / project do nothing there (021)
  const cur = ctx.curTab();
  const fvTab = cur.type === 'file' || cur.type === 'diff';
  if (fvTab && (k === 'r' || k === 'R')) return e.preventDefault(), ctx.showFview(cur, { reload: true }); // refresh the preview
  if (cur.type !== 'overview' && k !== 'Escape' && !'ntaf'.includes(k) && !(state.run && 'osx'.includes(k)) && !(cur.type === 'task' && 'reD '.includes(k))) return;
  if (k === 'Escape') {
    if (document.body.classList.contains('drawer')) ctx.setDrawer(false);
    else if (document.querySelector('.ctx-menu:not(.leaving)')) ctx.closeCtxMenu();
    else if (cur.type === 'run' || cur.type === 'task' || cur.type === 'context' || cur.type === 'inbox' || fvTab) ctx.closeLayer(cur.type === 'inbox' ? 'inbox' : 'detail');
    else if (state.task) ctx.selectTask(state.task);
  } else if (k === 'n') ctx.newMenu();
  else if (k === 't') ctx.sessionDlg();
  else if (k === 'e' && (s = needTask())) ctx.taskDialog(s.id);
  else if (k === 'd' && (s = needTask())) ctx.deleteTaskDlg(s);
  else if (k === 'D' && (s = needTask())) ctx.taskDialog(s.id, { clone: true });
  else if (k === 'r' && (s = needTask())) ctx.runNow(s);
  else if (k === ' ' && (s = needTask())) ctx.toggle(s);
  else if (k === 'o') {
    if (state.run?.live) ctx.attachTerm(state.run.live);
    else if (state.run?.canContinue) ctx.openTerm('continue', state.run.id);
    else if (ctx.oldChatContinue(state.run)) ctx.openTerm('external', ctx.oldChatContinue(state.run)); // 240 e2
    else if (state.run?.canTakeOver) ctx.takeOver(state.run); // 123
    else if (state.run?.sessionId) ctx.openSession(state.run);
    else toast('select a run with a session first', 'info');
  } else if (k === 'h') {
    if (state.task) ctx.selectTask(state.task); // the task filter off = all history of the project
  } else if (k === 's') {
    if (state.run?.status === 'running') ctx.stopRun(state.run);
    else toast('select a running run first', 'info');
  } else if (k === 'x') {
    // like the TUI: x in the history deletes the entry, x on the dashboard hides the project
    if (state.run) state.run.status === 'running' ? toast('the run is still going – stop it first (s)', 'err') : ctx.deleteRunDlg(state.run);
    else if (state.proj) ctx.hideProjectDlg(state.proj);
  } else if (k === 'c') {
    if (state.proj && !state.proj.missing) ctx.projectDialog({ edit: true, dir: state.proj.dir, command: state.proj.command });
  } else if (k === 'a') ctx.addFolder();
  else if (k === 'f') ctx.rescan();
  else if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'j' || k === 'k') {
    const list = state.proj?.schedules || [];
    if (!list.length) return;
    const i = list.findIndex((x) => x.id === state.task);
    const next = k === 'ArrowDown' || k === 'j' ? Math.min(list.length - 1, i + 1) : i < 0 ? list.length - 1 : Math.max(0, i - 1);
    state.task = list[next].id;
    ctx.refresh();
  } else return;
  e.preventDefault();
});
$('cmdKBtn')?.addEventListener('click', () => commandPaletteDlg());
