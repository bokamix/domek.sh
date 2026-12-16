// 221: the phone's ‹ 2/5 › in the head of a session – the previous / next session of the same project (the Assistant's
// conversations: of the Inbox), the number opens their list. The rows and their order are the left column's
// (zbSideTree.hopRows). Hidden on a wide screen and with one session only.
import { ctx } from './ctx.js';
import { $, I, fill, h, kbRow, offline, stateMark, toast } from './helpers.js';

const T = window.zbSideTree;
const keyOf = (a) => ctx.tabKey(ctx.tabForActive(a));

/** { rows, i } of the window on screen: the sessions next to it and its own place; null = no switcher. */
function place() {
  if (!ctx.isPhone()) return null;
  const t = ctx.curTab();
  if (!['term', 'chat', 'run'].includes(t.type)) return null;
  const rows = T.hopRows(ctx.state.act, t.dir, { home: ctx.homeDir(), flat: !ctx.isByProject() });
  const i = T.hopIndex(rows, t, keyOf);
  return i < 0 || rows.length < 2 ? null : { rows, i };
}

function build(host) {
  // the buttons stay the same nodes (quick taps land on them while the numbers change)
  fill(
    host,
    h('button', { type: 'button', class: 'hop-btn', 'aria-label': 'Previous session', title: 'Previous session', onclick: () => hop(-1) }, h('span', { class: 'chev', 'aria-hidden': 'true' })),
    h('button', { type: 'button', class: 'hop-n', 'aria-haspopup': 'dialog', onclick: listDlg }, h('span', { class: 'hop-txt' })),
    h('button', { type: 'button', class: 'hop-btn hop-next', 'aria-label': 'Next session', title: 'Next session', onclick: () => hop(1) }, h('span', { class: 'chev', 'aria-hidden': 'true' })),
  );
  host.setAttribute('role', 'group');
  host.setAttribute('aria-label', 'Sessions of this project');
}
function paintHost(host, p) {
  host.classList.toggle('hidden', !p);
  host.closest('.conv-head')?.classList.toggle('has-hop', !!p);
  if (!p) return;
  if (!host.firstChild) build(host);
  const waits = p.rows.some((a, k) => k !== p.i && T.asksYou(a));
  const text = `${p.i + 1}/${p.rows.length}`;
  const n = host.querySelector('.hop-n');
  const label = `Session ${p.i + 1} of ${p.rows.length}${waits ? ', another one is waiting for you' : ''} – show the list`;
  if (n.getAttribute('aria-label') === label) return;
  n.setAttribute('aria-label', label);
  n.title = label;
  n.classList.toggle('waits', waits);
  n.firstChild.textContent = text;
}
/** Every switcher on the page (and the open list) follows the Active list and the window on screen. */
export function paintHop() {
  const p = place();
  for (const host of document.querySelectorAll('.sess-hop')) paintHost(host, p);
  const body = $('modal').querySelector('.hop-dlg .dlg-body');
  if (!body || !ctx.modalOpen()) return;
  if (!p) return ctx.closeModal(); // nothing left to choose from
  if (listSig(p) !== body.zbSig) fillList(body, p);
}
/** The switcher for a head that is rebuilt (a session / run shown as its entry). */
export function hopEl() {
  const el = h('div', { class: 'sess-hop hidden' });
  paintHost(el, place());
  return el;
}
window.matchMedia('(max-width: 600px)').addEventListener?.('change', () => paintHop());

function hop(delta) {
  const p = place(); // always from the window on screen – quick taps add up
  const a = p && T.hopStep(p.rows, p.i, delta);
  if (a) jump(a, p);
}

let asstTimer = 0;
function jump(a, p) {
  const from = ctx.curTab();
  const to = ctx.tabForActive(a);
  const key = ctx.tabKey(to);
  if (key === from.key) return;
  const back = T.hopOrigin(ctx.tabOf, from, key, new Set(p.rows.map(keyOf)));
  if (a.assistant) to.title = 'Assistant';
  const t = ctx.openTab(to, { activate: false });
  t.mobFrom = back || undefined;
  t.mobRoot = from.mobRoot || ctx.mob.root;
  ctx.mob.quiet = true; // its way back is set above – mobTrack must not point it at the session left
  try {
    ctx.activateTab(t.key);
  } finally {
    ctx.mob.quiet = false;
  }
  cleanView(t, a);
  // the Assistant's current conversation follows the one you stay on, not each one hopped over
  clearTimeout(asstTimer);
  if (a.assistant && window.ccs.assistantOpen) asstTimer = setTimeout(() => settleAssistant(t), 600);
}
async function settleAssistant(t) {
  if (ctx.curTab().key !== t.key || offline()) return;
  try {
    const r = await window.zbAssistant.open({ chatId: t.type === 'term' ? t.runId : t.id });
    if (r?.ok && r.pty && r.pty !== t.pty && ctx.curTab().key === t.key) {
      // 223: it had no terminal (its host was gone) – it has one now
      ctx.detachTab(t.key, { record: false });
      ctx.openTab({ type: 'term', pty: r.pty, dir: r.dir, runId: r.chatId, agent: r.agent, title: 'Assistant' });
    }
    ctx.refresh();
  } catch {}
}
/** The view is shared by all sessions: nothing of the previous one stays while this one's messages are on their way. */
function cleanView(t, a) {
  // no entrance either: it fades in over the screen behind
  $('term').classList.remove('win-enter');
  $('chat').classList.remove('win-enter');
  const title = ctx.plainTitle(a.title);
  if (t.type === 'term') {
    const inst = ctx.term;
    if (inst.id !== t.pty) return;
    if (!inst.head) ctx.convTitle($('termTitle'), ctx.agentOrShell(a.agent), title);
    if (inst.msgs === 'text' && inst.mode === 'messages') return; // drawn at once from its own screen
    const log = $('termMsgs');
    $('term').classList.remove('working', 'asking');
    log.classList.remove('as-text');
    fill(log, ctx.chatSkeleton());
    if (inst.mode === 'messages' && inst.mEntries?.length) ctx.renderTermMsgs();
  } else if (t.type === 'chat' && !t.chat?.info) {
    ctx.renderChat();
    if (!a.assistant) ctx.convTitle($('chatTitle'), ctx.agentOrShell(a.agent), title);
    ctx.convState($('chatState'), '');
  }
}

// ---------- the list behind the number ----------
const listSig = (p) => JSON.stringify([p.i, p.rows.map((a) => [keyOf(a), a.title, a.state, a.agent, ctx.unreadOf(a)])]);
function fillList(body, p) {
  body.zbSig = listSig(p);
  fill(
    body,
    p.rows.map((a, i) =>
      h(
        'div',
        { class: `win-row hop-row${i === p.i ? ' on' : ''}`, ...kbRow(`hop:${keyOf(a)}`), 'aria-current': i === p.i ? 'true' : null, onclick: () => pick(keyOf(a)) },
        a.assistant ? h('span', { class: 'agent-ic agent-asst' }, I('sparkle', 13)) : ctx.agentIcon(a.agent),
        h('span', { class: 'win-lbl' }, h('span', { class: 'hop-title' }, ctx.plainTitle(a.title)), h('span', { class: 'hop-agent' }, a.assistant ? 'Assistant' : ctx.AGENT_FULL[a.agent] || a.agent || '')),
        stateMark(a.state, { unread: ctx.unreadOf(a) }),
      ),
    ),
  );
}
function listDlg() {
  const p = place();
  if (!p) return;
  const t = ctx.curTab();
  const name = t.dir === ctx.homeDir() ? 'Inbox' : ctx.projOf(t.dir)?.name || p.rows[p.i].project || 'Sessions';
  const dlg = ctx.dialogBox(`${name} · ${p.rows.length} sessions`, null, null, 'small windows-dlg hop-dlg');
  fillList(dlg.querySelector('.dlg-body'), p);
  ctx.openModal(dlg);
}
function pick(key) {
  ctx.closeModal();
  const p = place();
  const a = p?.rows.find((x) => keyOf(x) === key);
  if (a) return jump(a, p);
  toast('That session has just ended', 'info');
}
