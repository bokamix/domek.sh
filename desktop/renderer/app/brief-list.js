// 241: the numbered list of what waits for you – one drawing for every place that shows it: the top of the Inbox
// (inbox-pilot.js) and the Assistant's sheet on a phone (assistant-panel.js). The ⌘D window draws the same items with
// its keys (decisions.js). Items, order and actions: briefing.js / decisions-model.js. Each place makes its own list
// (briefList()) – its rows, the own answer being typed, the Close confirmation and the phone's "More" are its own, so
// two lists on one page never take each other's nodes.
import { fingerOn, h, I, offline } from './helpers.js';
import { listMoves } from './motion.js';
import { ageWords, bf, clipW, endDot, itemActions, offTitle, ownText, rowText } from './briefing.js';
import { createHold, holdOrder, movedKeys } from './decisions-model.js';

const CONFIRM_MS = 4000; // Close session: the second click within this
const PHONE = window.matchMedia('(max-width: 600px)'); // 232 e2: the rows – one main action + More

/** 248: a finger on the screen or the mouse on the list – its rows stay where they are (decisions-model.js createHold). */
export const listHold = () => createHold({ finger: fingerOn });
/** The scrolled box a node is in, or null. */
function scrollerOf(node) {
  for (let n = node.parentElement; n; n = n.parentElement) if (n.scrollTop > 0 && /auto|scroll/.test(getComputedStyle(n).overflowY)) return n;
  return null;
}

/**
 * A list. o.goTo(it) – Go to chat (the place closes itself first); o.changed() – the list wants a redraw (a reply
 * opened, a confirmation timed out); o.detail(it) → { sig, node() } | null – more under the sentence (the Inbox: the
 * approval's command, Always in this session).
 */
export function briefList(o = {}) {
  const st = {
    nodes: new Map(), // item key → { node, sig }
    replyOpen: new Set(),
    texts: new Map(),
    moreOpen: new Set(),
    confirm: null,
    confirmTimer: 0,
    offNode: null,
    shown: /** @type {any[]|null} */ (null), // the items drawn last
  };
  const hold = listHold();
  const el = hold.watch(h('ol', { class: 'bf-list', 'data-flip': 'bf-list' }));
  const redraw = () => o.changed?.();

  function rowNode(it) {
    const old = st.nodes.get(it.key);
    const { text, pending } = rowText(it);
    const s = it.stale;
    const p = it.ping;
    const age = it.since ? ageWords(Date.now() - it.since) : '';
    const det = o.detail?.(it) || null;
    const sig = JSON.stringify([text, pending, age, p?.replies, p?.freeText, p?.id, s?.summary?.reply, s?.summary?.recommendation, s?.canReply, s?.kind, bf.busy.has(it.key), offline(), st.confirm === it.key, st.replyOpen.has(it.key), PHONE.matches, st.moreOpen.has(it.key), det?.sig ?? null, !!it.gone, it.far?.computer]);
    const typing = old?.node.isConnected && document.activeElement?.matches?.('.ap-own-in') && old.node.contains(document.activeElement) && !bf.busy.has(it.key) && !it.gone;
    if (old && (old.sig === sig || typing)) return old.node;
    const node = buildRow(it, text, pending, age, det);
    st.nodes.set(it.key, { node, sig });
    return node;
  }
  function buildRow(it, text, pending, age, det) {
    const s = it.stale;
    const p = it.ping;
    const off = offline(); // 153: readable, not answerable
    const busy = bf.busy.has(it.key) || off || it.gone;
    const link = (label, onclick, x = {}) => h('button', { type: 'button', class: `bf-a${x.cls ? ` ${x.cls}` : ''}`, disabled: x.nav ? !!it.gone : busy, title: !x.nav && off ? offTitle : x.title || null, onclick }, label);
    const acts = [];
    const more = [];
    const own = ownText(it);
    for (const a of itemActions(it)) {
      let node;
      if (a.kind === 'own') node = link(st.replyOpen.has(it.key) ? 'Cancel reply' : 'Reply', () => toggleReply(it), { nav: true, title: a.title });
      else if (a.kind === 'go') node = link(a.label, () => o.goTo(it), { nav: true, title: a.title });
      else if (a.kind === 'close') {
        const sure = st.confirm === it.key;
        node = link(sure ? 'Really close?' : a.label, () => endStale(it, a), { cls: sure ? 'bf-danger' : '', title: sure ? 'Click again to end the session – it cannot be undone' : a.title });
      } else node = link(a.label, () => a.run(), { title: a.title });
      (a.main ? acts : more).push(node);
    }
    // each link with the "·" after it, unbroken: a line wraps between actions, never before a "·"
    const join = (list) => list.map((n, i) => h('span', { class: 'bf-aw' }, n, i < list.length - 1 ? h('span', { class: 'bf-sep', 'aria-hidden': 'true' }, '·') : null));
    const ageTxt = age ? `${s?.kind === 'abandoned' ? 'Idle' : 'Waiting'} ${age}.` : '';
    const line = clipW(text, 260);
    // 232 e2, the phone: the sentence, then ONE row – the main action as a button (the first proposed answer, else
    // Reply) and "More", which unfolds the rest (Go to chat, Close session, Remind me tomorrow, Dismiss) as a list of
    // 44 px rows; "Really close?" keeps the list open until it is clicked again or times out
    let phoneActs = null;
    if (PHONE.matches) {
      const all = [...acts, ...more];
      const [main, ...rest] = all;
      main?.classList.add('bf-main');
      const open = st.moreOpen.has(it.key) || st.confirm === it.key;
      const moreBtn = rest.length ? h('button', { type: 'button', class: 'bf-a bf-more-btn', 'aria-expanded': open ? 'true' : 'false', onclick: () => toggleMore(it) }, I('more', 16), h('span', {}, open ? 'Less' : 'More')) : null;
      for (const n of rest) n.classList.add('bf-row');
      phoneActs = [h('div', { class: 'bf-prow' }, main, moreBtn), open && rest.length ? h('div', { class: 'bf-mlist', role: 'group', 'aria-label': 'More actions' }, ...rest) : null];
    }
    let field = null;
    if (own && st.replyOpen.has(it.key)) {
      const send = () => {
        const t = (st.texts.get(it.key) || '').trim();
        if (t) itemActions(it).find((a) => a.kind === 'own')?.run({ text: t });
      };
      const inp = h('input', { type: 'text', class: 'ap-own-in', placeholder: off ? 'Offline' : 'Your answer…', title: off ? offTitle : null, 'aria-label': `Your answer to ${it.project || 'this session'}`, value: st.texts.get(it.key) || '', disabled: busy, oninput: (e) => st.texts.set(it.key, e.target.value), onkeydown: (e) => (e.key === 'Enter' && !e.isComposing ? (e.preventDefault(), send()) : e.key === 'Escape' ? (e.preventDefault(), toggleReply(it)) : null) });
      field = h('div', { class: 'ap-own' }, inp, h('button', { type: 'button', class: 'btn ghost icon', title: off ? offTitle : 'Send this answer to the session', 'aria-label': 'Send', disabled: busy, onclick: send }, I('arrow-up', 14)));
    }
    return h(
      'li',
      { class: `bf-item${bf.busy.has(it.key) && !off ? ' busy' : ''}${off ? ' off' : ''}${it.gone ? ' row-gone' : ''}`, 'data-key': it.key, ...(p ? { 'data-ping': p.id } : {}) },
      h(
        'div',
        { class: 'bf-body' },
        // "landing-page stoi na pytaniu…" reads on; a summary that is a sentence of its own ("Agent …") gets a dash
        h('p', { class: 'bf-text' }, h('b', {}, it.project || p?.agentName || 'Session'), it.far ? h('span', { class: 'bf-mach' }, it.far.computer) : null, /^\p{Lu}/u.test(line) ? ' – ' : ' ', h('span', { class: 'bf-sum', title: line !== text ? text : null }, endDot(line)), ageTxt ? h('span', { class: 'bf-age' }, ` ${ageTxt}`) : null, pending ? h('span', { class: 'bf-age bf-pend' }, ' Summary on its way.') : null, bf.busy.has(it.key) && !off ? h('span', { class: 'bf-age' }, ' Sending…') : null, it.gone ? h('span', { class: 'bf-age' }, ' No longer on the list.') : null, ...(phoneActs ? [] : [' ', h('span', { class: 'bf-acts' }, join(acts))])),
        det ? det.node() : null,
        ...(phoneActs || [more.length ? h('div', { class: 'bf-more' }, join(more)) : null]),
        field,
      ),
    );
  }
  function toggleReply(it) {
    const on = !st.replyOpen.has(it.key);
    if (on) st.replyOpen.add(it.key);
    else st.replyOpen.delete(it.key);
    redraw();
    if (on) requestAnimationFrame(() => st.nodes.get(it.key)?.node.querySelector('.ap-own-in')?.focus());
  }
  /** 232 e2, the phone: a row's "More" – the rest of its actions as a list under it. */
  function toggleMore(it) {
    const on = !(st.moreOpen.has(it.key) || st.confirm === it.key);
    if (on) st.moreOpen.add(it.key);
    else (st.moreOpen.delete(it.key), st.confirm === it.key && ((st.confirm = null), clearTimeout(st.confirmTimer)));
    redraw();
    if (on) requestAnimationFrame(() => st.nodes.get(it.key)?.node.querySelector('.bf-mlist .bf-a')?.focus({ preventScroll: true }));
  }
  /** Close session – it cannot be undone: the first click asks ("Really close?"), the second within 4 s ends it. */
  function endStale(it, a) {
    if (st.confirm !== it.key) {
      st.confirm = it.key;
      clearTimeout(st.confirmTimer);
      st.confirmTimer = setTimeout(() => ((st.confirm = null), redraw()), CONFIRM_MS);
      const kb = document.activeElement?.matches?.('.bf-a');
      redraw();
      if (kb) st.nodes.get(it.key)?.node.querySelector('.bf-danger')?.focus(); // the row was drawn anew: Enter again confirms
      return;
    }
    clearTimeout(st.confirmTimer);
    st.confirm = null;
    a.run();
  }
  /**
   * Draws the items (the same nodes where nothing changed – a field being typed in stays). → the items drawn that still
   * wait: 248 – while the list is held the rows stay where they are, one that is gone dimmed in its place, and a new one
   * comes once it is let go.
   */
  function render(all) {
    const { items, waits } = holdOrder(st.shown, all, hold.held());
    for (const [from, to] of movedKeys(st.shown, items)) rekey(from, to);
    st.shown = items;
    if (waits) hold.again(redraw);
    else hold.stop();
    const rows = items.map(rowNode);
    // 153: offline – the last rows stay, their actions off; one line says why (the same node while it lasts)
    if (offline()) rows.unshift((st.offNode ||= h('li', { class: 'ap-off', role: 'status' }, I('warning', 13), 'Offline – answer once the connection is back')));
    const same = rows.length === el.children.length && rows.every((x, i) => el.children[i] === x);
    if (!same) {
      const a = document.activeElement;
      const sel = a && el.contains(a) && 'selectionStart' in a ? [a.selectionStart, a.selectionEnd] : null;
      // 248: scrolled down into the list, a row that comes in above does not push the ones on screen away
      const box = scrollerOf(el);
      const top = box ? box.getBoundingClientRect().top : 0;
      const anchor = box && el.getBoundingClientRect().top < top ? [...el.children].find((x) => x.getBoundingClientRect().bottom > top && rows.includes(x)) : null;
      const was = anchor?.getBoundingClientRect().top;
      listMoves(el.closest('#inbox') || el, () => {
        el.replaceChildren(...rows);
        if (anchor) box.scrollTop += anchor.getBoundingClientRect().top - was;
      });
      if (sel && a.isConnected) (a.focus({ preventScroll: true }), a.setSelectionRange?.(...sel));
    }
    for (const k of [...st.nodes.keys()]) if (!items.some((it) => it.key === k)) st.nodes.delete(k);
    return items.filter((it) => !it.gone);
  }
  /** 248: the same row under another key (a ping that is a stale item too now) – the answer being typed goes along. */
  function rekey(from, to) {
    if (st.texts.has(from)) st.texts.set(to, st.texts.get(from));
    for (const set of [st.replyOpen, st.moreOpen]) if (set.has(from)) set.add(to);
    const focus = st.nodes.get(from)?.node.querySelector('.ap-own-in') === document.activeElement && document.activeElement;
    if (focus) {
      const at = [focus.selectionStart, focus.selectionEnd];
      requestAnimationFrame(() => {
        const inp = st.nodes.get(to)?.node.querySelector('.ap-own-in');
        if (inp) (inp.focus({ preventScroll: true }), inp.setSelectionRange(...at));
      });
    }
    st.texts.delete(from);
    st.replyOpen.delete(from);
    st.moreOpen.delete(from);
  }
  function reset() {
    st.nodes.clear();
    st.moreOpen.clear();
    el.replaceChildren();
  }
  PHONE.addEventListener('change', () => (reset(), redraw()));
  return {
    el,
    render,
    /** 248: a node by the list that acts on its first row (Start with …) – the mouse on it holds the list too. */
    watch: hold.watch,
    /** An answer is being typed in a row (the place keeps the list open). */
    typing: (items) => items.some((it) => st.replyOpen.has(it.key) && (st.texts.get(it.key) || '').trim()) || el.contains(document.activeElement),
    /** An item acted on and gone: its own answer and its field go with it. */
    forget(key) {
      st.texts.delete(key);
      st.replyOpen.delete(key);
      st.moreOpen.delete(key);
    },
  };
}
