// 260 e2: the switcher of computers – at the top of the left column, in the phone's top bar and in ⌘K – and what the
// page says when the chosen one does not answer. Which computer it is and whose memory: machine.js; the calls: web-api.js.
// Shown only when another computer was added (Settings → Computers). The same in the desktop app (e3).
import { ctx } from './ctx.js';
import { farOf, farOn, farWords } from './far-inbox.js';
import { anyFileDirty, letEditsGo } from './file-editor.js';
import { $, fill, h, I, toast } from './helpers.js';
import { notKept, saveReloadView } from './phone-gestures.js';

const M = window.zbMachine;
const on = !!window.ccs.computers;
let list = []; // the other computers
let main = 'Main computer'; // its name
const state = new Map(); // id → 'online' | 'offline' | 'revoked' – as last heard
const asked = new Map(); // id → its question on the way

const WORD = { online: 'Online', offline: 'Offline', revoked: 'Access ended' };
/** The chosen computer: what the page itself hears from it comes first. */
const stateOf = (id) => {
  const s = id === M.id ? window.ccs.machineState?.()?.state : null;
  if (s === 'ok') return 'online';
  if (s === 'offline' || s === 'revoked') return s;
  const seen = farOf(id)?.state; // e4: looked at all the time
  return seen === 'old' ? 'online' : seen || state.get(id) || null;
};
const dot = (id) => h('span', { class: 'mach-dot', 'data-state': id ? stateOf(id) || '' : 'online', 'aria-hidden': 'true' });

/** Asks how each is; paint(id) after every answer. */
function ask(paint) {
  for (const c of list) {
    if (!asked.has(c.id))
      asked.set(
        c.id,
        window.ccs
          .computerStatus(c.id)
          .then((r) => r?.ok && state.set(c.id, r.state), () => {})
          .finally(() => asked.delete(c.id)),
      );
    asked.get(c.id).then(() => paint(c.id));
  }
}

/**
 * A link that says which computer it is about (#at/<id>/open/…, #at/<id>/inbox; without an id: the main one) – there, on
 * the way the switcher goes (text not sent: asked first). An id that is not on the list opens nothing.
 */
export async function openLink(href) {
  const l = M.parseLink(href);
  if (!l) return toast('This link does not lead anywhere', 'warn');
  if (l.id === M.id) return ctx.runAction(M.actionOf(l.hash));
  if (!l.id) return M.go(null, l.hash);
  let c = list.find((x) => x.id === l.id);
  if (!c) {
    const r = on ? await window.ccs.computers().catch(() => null) : { ok: true, computers: [] };
    if (!r?.ok) return toast('Could not read the list of computers – try again', 'err');
    machinesChanged(r);
    c = r.computers.find((x) => x.id === l.id);
  }
  if (!c) return toast('This is about a computer that is not on the list any more', 'warn');
  return M.go({ id: c.id, name: c.name }, '', M.actionOf(l.hash));
}
const go = (c, hash) => M.go(c && { id: c.id, name: c.name }, hash);
function openMenu(e) {
  const subs = new Map();
  const item = (c) => {
    const cur = (c?.id || null) === M.id;
    const sub = h('span', { class: 'mi-sub' });
    const d = dot(c?.id);
    const badge = h('span', { class: 'badge warn mach-n' });
    const paint = () => {
      const s = c ? stateOf(c.id) : null;
      d.dataset.state = c ? s || '' : 'online';
      sub.textContent = [c ? WORD[s] || 'Checking…' : 'Main computer', cur ? 'you are here' : '', farOf(c?.id)?.had ? farWords(c.id) : ''].filter(Boolean).join(' · ');
      const n = farOf(c?.id)?.count || 0;
      badge.textContent = n > 99 ? '99+' : String(n);
      badge.setAttribute('aria-label', `${n} waiting for you`);
      badge.classList.toggle('hidden', !n);
      row.classList.toggle('off', s === 'offline' || s === 'revoked');
    };
    const row = h('span', { class: 'mi mi-ic mach-item' }, d, h('span', { class: 'mach-txt' }, h('span', { class: 'mi-title' }, c ? c.name : main), sub), badge, cur ? I('check', 15) : null);
    paint();
    if (c) subs.set(c.id, paint);
    return [row, () => (cur ? null : go(c))];
  };
  ctx.ctxMenu(e, [item(null), ...list.map(item), [h('span', { class: 'mi mi-ic mach-item mach-manage' }, I('settings', 14), h('span', {}, 'Manage computers…')), () => (ctx.setDrawer(false), ctx.settingsDlg('computers'))]], { below: true });
  ask((id) => (subs.get(id)?.(), paint()));
}
const button = (cls, id) =>
  h(
    'button',
    { type: 'button', class: `mach-btn ${cls}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': `Computer: ${M.name || main}${M.id && stateOf(id) !== 'online' && WORD[stateOf(id)] ? `, ${WORD[stateOf(id)]}` : ''}. Switch computer`, title: 'Switch computer', onclick: openMenu },
    dot(id),
    h('span', { class: 'mach-name' }, M.name || main),
    I('chevron-down', 13),
  );

let sig = '';
function paint() {
  const shown = on && (list.length > 0 || !!M.id);
  const next = JSON.stringify([shown, M.id, M.name, main, stateOf(M.id)]);
  if (next !== sig) {
    sig = next;
    // the open menu's opener stays the same node (its focus comes back to it)
    for (const [box, cls, show] of [[$('machineSec'), 'mach-side', shown], [$('machineChip'), 'mach-chip', shown && !!M.id]]) {
      const had = box.contains(document.activeElement);
      box.classList.toggle('hidden', !show);
      fill(box, show ? button(cls, M.id) : null);
      if (had) box.querySelector('button')?.focus({ preventScroll: true });
    }
  }
  paintBar();
}

/**
 * The bar's place: a line of the layout over the windows – it covers nothing; on a phone, where an open session is the
 * whole screen, a line under that session's head. The card of an empty page: over it, in the middle.
 */
function placeBar() {
  const bar = $('machineBar');
  if (!bar) return;
  const full = narrow.matches ? ['term', 'chat'].map($).find((el) => el && !el.classList.contains('hidden')) : null;
  // a run on a phone is the whole screen too, and it is drawn anew all the time: the line is under it, at the bottom
  const run = narrow.matches && !full && !bar.classList.contains('empty') && !$('detail').classList.contains('hidden');
  document.body.classList.toggle('mach-low', run);
  const before = run || bar.classList.contains('empty') ? null : full ? full.querySelector('.conv-head')?.nextElementSibling : $('panes');
  const box = before?.parentElement || document.body;
  if (bar.parentElement !== box || (before && bar.nextElementSibling !== before)) box.insertBefore(bar, before || null);
}
const narrow = window.matchMedia('(max-width: 600px)');

/** The chosen computer is away / let us go / is older: said by its name, with the way back to the main one. */
let hidden = ''; // the kind the user closed – another one shows again
function paintBar() {
  const s = window.ccs.machineState?.();
  let bar = $('machineBar');
  const bad = !!s && ['offline', 'revoked', 'unknown'].includes(s.state);
  if (s) document.body.style.setProperty('--machine', JSON.stringify(bad ? `${M.name} · ${(WORD[s.state] || 'removed').toLowerCase()}` : M.name));
  const kind = bad ? s.state : s?.old ? 'old' : '';
  if (!bad && hidden !== 'old') hidden = '';
  if (!kind || hidden === kind) return void (bar?.remove(), document.body.classList.remove('mach-low'));
  const empty = bad && !ctx.state.snap; // nothing of it kept on this device: a card in the middle, not a blank page
  const key = JSON.stringify([kind, empty, main, M.name]);
  if (bar?.dataset.kind === key) return placeBar();
  if (!bar) bar = h('div', { id: 'machineBar', role: 'status' });
  bar.className = `mach-bar ${bad ? 'bad' : 'old'}${empty ? ' empty' : ''}`;
  bar.dataset.kind = key;
  if (!bar.isConnected) document.body.append(bar);
  placeBar();
  const text = {
    offline: [`“${M.name}” is offline`, empty ? 'Is it awake, connected to Tailscale and running domek.sh?' : 'You see what was last loaded.'],
    revoked: [`Access to “${M.name}” ended`, `Pair it again on ${main}: Settings → Computers.`],
    unknown: [`“${M.name}” is not on the list any more`, ''],
    old: [`“${M.name}” runs an older domek.sh`, `Some things do not work until you update “${M.name}”.`],
  }[kind];
  fill(
    bar,
    h('div', { class: 'mach-bar-text' }, h('strong', {}, text[0]), text[1] ? h('span', {}, text[1]) : null),
    h(
      'div',
      { class: 'mach-bar-acts' },
      kind === 'offline' ? h('button', { type: 'button', class: 'btn ghost small mach-again', onclick: () => (window.ccs.reconnectNow(), ctx.refresh()) }, 'Try again') : null,
      bad ? h('button', { type: 'button', class: 'btn primary small mach-home', onclick: () => go(null) }, `Back to ${main}`) : null,
      empty ? null : h('button', { type: 'button', class: 'btn ghost small mach-hide', onclick: () => ((hidden = kind), paintBar()) }, 'Hide'),
    ),
  );
}

/** The list as just read (Settings → Computers reads it too). */
export function machinesChanged(r) {
  if (!on || !r?.ok || !r.self) return; // no self: a serve started before 260 e2 – it cannot pass calls on yet
  list = r.computers;
  main = r.self.name || main;
  if (M.sync(list)) (farOn(list.length > 0), paint());
}
export async function loadMachines() {
  if (on) machinesChanged(await window.ccs.computers().catch(() => null));
}

/** ⌘K: one entry per other computer. */
export function machineItems() {
  if (!on) return [];
  return [...(M.id ? [null] : []), ...list.filter((c) => c.id !== M.id)].map((c) => ({ cat: 'Computer', icon: 'monitor', title: `Switch to ${c ? c.name : main}`, sub: [c ? WORD[stateOf(c.id)] || 'Another computer' : 'Main computer', farWords(c?.id)].filter(Boolean).join(' · '), run: () => go(c) }));
}

const LOST = { dictation: 'the dictation that is running', sending: 'a message on its way', attachments: 'the attached files', field: 'the text you typed', file: 'the unsaved changes in a file' };
export function initMachines() {
  if (!on) return;
  M.onLeave(async () => {
    const why = notKept();
    if (why) await new Promise((ok) => ctx.confirmDlg(`Switching to another computer reloads the page. You would lose ${LOST[why] || 'what you typed'}.`, 'Switch anyway', () => ok())); // Cancel: it just stays
    letEditsGo(5000); // asked already: the reload must not be stopped by a second question (the choice is made)
    saveReloadView('switch');
    return true;
  });
  M.stays = anyFileDirty; // removed from the list while a file has unsaved edits: the page stays, so the text can be copied
  // in an open session on a phone nothing of the left column is on screen: its head says the name (18-machines.css)
  if (M.id) document.body.classList.add('far');
  const gone = M.gone();
  if (gone) toast(`${gone} was removed – back on the main computer`, 'info');
  if (M.id) {
    narrow.addEventListener('change', placeBar);
    const moved = new MutationObserver(placeBar); // a session opened / left on a phone
    for (const id of ['term', 'chat', 'detail']) moved.observe($(id), { attributes: true, attributeFilter: ['class'] });
  }
  window.ccs.onMachine?.((s) => {
    paint();
    // it was away when the page started, so the page knows nothing about it (its terminal, its home folder): start again
    if (s.state === 'ok' && ctx.state.web?.offline && !notKept()) location.reload();
  });
  window.ccs.onChanged(() => paintBar()); // the first data came: the card becomes a line
  paint();
  loadMachines().then(() => ask(paint));
  document.addEventListener('visibilitychange', () => !document.hidden && loadMachines());
}
