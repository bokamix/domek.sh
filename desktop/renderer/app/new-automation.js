// 234 (variant A3): New automation = a chat panel, no terminal. It opens with 3–4 ideas for the project (1–4 or a click
// adds one as "only reading"), a field for a sentence of your own, and after a save one sentence built from the saved
// entry with Run now · Change · Undo. A second sentence changes that entry; more than reading is never saved without
// the card's Save. The server side: src/automations/new-automation.js (window.ccs.newAutomation(dir, op, arg)).
import { ctx } from './ctx.js';
import { h, I, toast } from './helpers.js';

const api = (dir, op, arg = {}) => window.ccs.newAutomation(dir, op, arg);
const lc = (s) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : '');
const lcWhen = (s) => (/^(Every|Once|Weekends)\b/.test(s || '') ? lc(s) : s || ''); // "Mondays at 8:00" keeps its capital
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
const dot = (s) => (s && !/[.!?]$/.test(s) ? `${s}.` : s || '');

let S = null; // the open panel's state

/**
 * Opens the panel for a project (or the Inbox). 243: with editId it is the editor of that automation – the chat opens
 * with its sentence (and Details), and a sentence like “make it 8 in the morning” changes it; no ideas are asked for.
 */
export function newAutomation(dir = ctx.state.dir, { editId = null, example = null } = {}) {
  const np = ctx.projOf(dir);
  if (!np || np.missing) return ctx.addFolder();
  S = { dir, name: np.home ? 'Inbox' : np.name, edit: editId, token: null, ideas: [], pending: false, loading: true, active: 0, log: [], last: null, card: null, busy: false, more: [] };
  const panel = h('div', { class: `dialog na-panel${editId ? ' na-edit' : ''}`, 'aria-label': `${editId ? 'Edit automation' : 'New automation'} · ${S.name}` });
  S.el = panel;
  panel.addEventListener('keydown', onKey);
  panel.setAttribute('tabindex', '-1');
  ctx.openModal(panel);
  render();
  if (editId) return void openEntry(editId);
  if (example) {
    // an example of the empty Automations card: its card at once (Save ↵ adds it), the ideas behind it
    S.busy = true;
    render();
    api(dir, 'example', { id: example })
      .catch((e) => ({ ok: false, error: e.message }))
      .then((r) => S?.el === panel && after(r, null));
  }
  // openModal gives the focus to the first field after a frame – the ideas keep it (1–4, ↑↓, typing goes to the field)
  requestAnimationFrame(() => requestAnimationFrame(() => S?.el === panel && !S.log.length && panel.focus({ preventScroll: true })));
  loadIdeas();
}

/** 243: the automation being edited – its sentence from the saved entry; it is the "last" one (Change acts on it). */
async function openEntry(id) {
  const st = S;
  const r = await api(st.dir, 'open', { id }).catch((e) => ({ ok: false, error: e.message }));
  if (S !== st) return;
  st.loading = false;
  if (!r.ok) st.log.push({ err: r.error });
  else {
    st.log.push({ current: r.saved });
    st.last = r.saved;
  }
  render();
}

async function loadIdeas({ more = false } = {}) {
  const st = S;
  st.loading = !st.ideas.length;
  const r = await api(st.dir, 'ideas', { more }).catch((e) => ({ ok: false, error: e.message }));
  if (S !== st) return;
  st.loading = false;
  if (r.ok) Object.assign(st, { token: r.token, ideas: r.ideas, pending: r.pending, active: 0, updated: false });
  render();
  if (!r.pending) return;
  const w = await api(st.dir, 'ideasWait').catch(() => null);
  if (S !== st || !w?.ok) return;
  // the better ideas arrived: replace the list only while nothing was picked from it
  const changed = w.ideas.map((x) => x.key).join('|') !== st.ideas.map((x) => x.key).join('|');
  Object.assign(st, { token: w.token, ideas: w.ideas, pending: false });
  // a key pressed for the old list must not add an idea of the new one the user has not seen: picks are ignored for
  // SWAP_GUARD_MS after the swap, and the list says "Updated"
  if (changed) Object.assign(st, { swappedAt: Date.now(), updated: true, active: 0 });
  if (!st.busy) render();
}

const SWAP_GUARD_MS = 800;
const justSwapped = () => S?.swappedAt && Date.now() - S.swappedAt < SWAP_GUARD_MS;

// ---------- actions ----------

async function addIdea(i) {
  const idea = S?.ideas[i];
  if (!idea || S.busy || justSwapped()) return;
  S.busy = true;
  render();
  const r = await api(S.dir, 'save', { token: S.token, key: idea.key }).catch((e) => ({ ok: false, error: e.message }));
  await after(r, null);
}

async function send(text) {
  const t = text.trim();
  if (!t || S.busy) return;
  // Enter with an empty field on the card = Save
  S.log.push({ me: t });
  S.busy = true;
  render();
  const r = await api(S.dir, 'describe', { text: t, editId: S.last?.id || null, edit: !!S.edit && S.last?.id === S.edit }).catch((e) => ({ ok: false, error: e.message }));
  await after(r, t);
}

async function saveCard(o = {}) {
  if (!S.card || S.busy) return;
  S.busy = true;
  render();
  const r = await api(S.dir, 'save', { card: S.card.id, ...o }).catch((e) => ({ ok: false, error: e.message }));
  await after(r, null);
}

async function undo() {
  if (!S.last || S.busy) return;
  S.busy = true;
  const r = await api(S.dir, 'undo', { undo: S.last.undo }).catch((e) => ({ ok: false, error: e.message }));
  S.busy = false;
  if (!r.ok) S.log.push({ err: r.error });
  else {
    S.log.push({ undone: r });
    // a change undone → the entry from before is the current one again (its own undo is gone)
    S.last = r.removed ? null : { ...S.last, undo: null };
  }
  await changed();
}

async function runNow() {
  const s = S?.last;
  if (!s || S.busy) return;
  const r = await api(S.dir, 'runNow', { id: s.id }).catch((e) => ({ ok: false, error: e.message }));
  S.log.push(r.ok ? { started: s } : { err: r.error });
  render();
  if (r.ok) toast(`▶ ${s.name} started`, 'ok');
}

/** A reply of the server → the log; saved entries become the "last" one (Change / Undo act on it). */
async function after(r, text) {
  S.busy = false;
  S.card = null;
  if (!r?.ok) S.log.push({ err: r?.error || 'something went wrong', offline: !!r?.offline, text });
  else if (r.kind === 'saved' || r.kind === 'changed') {
    S.log.push({ [r.kind]: r.saved });
    S.last = r.saved;
  } else if (r.kind === 'card') {
    S.card = r.card;
    S.log.push({ card: r.card });
  } else if (r.kind === 'ask') S.log.push({ ask: r.text });
  await changed();
}

async function changed() {
  render();
  ctx.state.sig = null;
  await ctx.refresh?.();
  if (ctx.projOf(S?.dir)?.home) ctx.inboxPoll?.();
  if (!S || S.edit) return; // editing: no ideas (they would cost a model call)
  // the ideas without the ones added now
  const r = await api(S.dir, 'ideas').catch(() => null);
  if (S && r?.ok) Object.assign(S, { token: r.token, ideas: r.ideas });
  render();
}

// ---------- keys ----------

function onKey(e) {
  if (!S) return;
  const typing = e.target.closest?.('textarea, input');
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key === 'Enter') return e.preventDefault(), runNow();
  if (mod && (e.key === 'z' || e.key === 'Z') && !e.shiftKey && !(typing && e.target.value)) {
    if (S.last?.undo) return e.preventDefault(), undo();
    return;
  }
  if (typing) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!e.target.value.trim() && S.card?.canSave) return saveCard();
      const t = e.target.value;
      e.target.value = '';
      return send(t);
    }
    return;
  }
  if (e.altKey || mod) return;
  const showing = !S.log.length && S.ideas.length;
  if (/^[1-9]$/.test(e.key) && Number(e.key) <= S.ideas.length && showing) return e.preventDefault(), addIdea(Number(e.key) - 1);
  if (showing && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    S.active = (S.active + (e.key === 'ArrowDown' ? 1 : S.ideas.length - 1)) % S.ideas.length;
    return render({ keepFocus: true });
  }
  if (e.key === 'Enter' && e.target.closest?.('button, a')) return; // a focused link / button presses itself
  if (e.key === 'Enter' && S.card?.canSave) return e.preventDefault(), saveCard();
  if (e.key === 'Enter' && showing) return e.preventDefault(), addIdea(S.active);
  // anything else typed goes into the field (type to describe)
  if (e.key.length === 1 && e.key !== ' ') S.el.querySelector('.na-input')?.focus();
}

// ---------- view ----------

const link = (label, fn, cls = '') => h('button', { type: 'button', class: `na-lnk ${cls}`, onclick: fn }, label);
const sep = () => h('span', { class: 'na-sep', 'aria-hidden': 'true' }, '·');
const code = (s) => h('code', {}, s);

function ideaRow(x, i) {
  const on = i === S.active;
  return h(
    'li',
    { class: `na-idea${on ? ' on' : ''}` },
    h(
      'button',
      { type: 'button', class: 'na-idea-btn', 'data-key': x.key, onclick: () => addIdea(i), onmouseenter: () => ((S.active = i), S.el.querySelectorAll('.na-idea').forEach((li, j) => li.classList.toggle('on', j === i))) },
      h('span', { class: 'na-n' }, String(i + 1)),
      h(
        'span',
        { class: 'na-idea-txt' },
        h('b', {}, x.name),
        ` – ${lcWhen(x.when)}, ${dot(x.what)}`,
        h('span', { class: 'na-add' }, x.risky ? ' Review ↵' : ' Add ↵'),
        x.why || x.risky ? h('span', { class: 'na-why' }, [x.why, x.risky ? 'needs more than reading – you confirm first' : null].filter(Boolean).join(' · ')) : null,
      ),
    ),
  );
}

function start() {
  return [
    h('h1', { class: 'na-h1' }, `Ideas for ${S.name}`),
    h('p', { class: 'na-sub' }, 'One click adds it. You can undo or change it right after.'),
    S.loading
      ? h('p', { class: 'na-meta' }, 'Looking at the project…')
      : h('ol', { class: 'na-ideas', 'aria-label': 'Ideas' }, S.ideas.map(ideaRow)),
    h('p', { class: 'na-meta na-pending' }, S.pending ? `Reading ${S.name} for ideas that fit it better…` : S.ideas.length ? [S.updated ? h('span', { class: 'na-updated', role: 'status' }, `Updated for ${S.name} · `) : null, link('More ideas', () => loadIdeas({ more: true }), 'q')] : null),
    h('div', { class: 'na-or' }, 'Or describe your own'),
    composer('“every weekday at 9 tell me what changed yesterday”'),
  ];
}

/** The sentence after a save – every word from the saved entry. */
function savedMsg(s, { old, adjusted } = {}) {
  const head = s.adjusted
    ? [h('b', {}, 'Saved, with one change: '), h('span', { class: 'na-warn' }, lc(s.when)), ` instead of “${s.adjusted.from}”${s.adjusted.why ? ` – ${s.adjusted.why}` : ''}. `, `${dot(cap(s.what || s.name))} `]
    : [h('b', {}, `Added ${s.name}.`), ' ', `${s.when}: ${dot(s.what || s.name)} `];
  return h(
    'div',
    { class: `na-ag${old ? ' old' : ''}` },
    h('p', {}, h('span', { class: 'na-ok', 'aria-hidden': 'true' }, '✓ '), ...head, s.readOnly ? 'Only reading – I change nothing.' : `It can ${s.can}.`),
    h('div', { class: 'na-meta' }, s.nextLabel ? `${s.enabled ? 'First run' : 'Would run'} ${s.nextLabel}` : s.enabled ? 'No next run' : 'Paused'),
    adjusted,
  );
}

function diffWords(from, to) {
  const a = from.split(' ');
  const b = to.split(' ');
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [b.slice(0, i).join(' ') + (i ? ' ' : ''), h('s', { class: 'na-was' }, a.slice(i).join(' ')), ' ', h('mark', { class: 'na-chg' }, b.slice(i).join(' '))];
}

function changedMsg(s, old) {
  const parts = [];
  for (const c of s.changes || []) {
    if (c.field === 'when') parts.push(...diffWords(c.from, c.to), '. ');
    else if (c.field === 'name') parts.push('name ', h('s', { class: 'na-was' }, c.from), ' ', h('mark', { class: 'na-chg' }, c.to), '. ');
    else if (c.field === 'prompt') parts.push(`what it does – now it will ${dot(c.to || 'do what you asked')} `);
    else if (c.field === 'access') parts.push(`now it can ${c.to}. `);
    else if (c.field === 'limit') parts.push('time limit ', h('s', { class: 'na-was' }, c.from), ' ', h('mark', { class: 'na-chg' }, c.to), '. ');
  }
  return h(
    'div',
    { class: `na-ag${old ? ' old' : ''}` },
    h('p', {}, h('span', { class: 'na-ok', 'aria-hidden': 'true' }, '✓ '), h('b', {}, parts.length ? 'Changed: ' : 'Nothing to change. '), ...parts, parts.length ? 'Everything else stays.' : ''),
    h('div', { class: 'na-meta' }, s.nextLabel ? `Next run ${s.nextLabel}` : 'No next run'),
  );
}

/** 243: the automation being edited, as it is now – the sentence and what it leaves out (folded under Details). */
function currentMsg(s, old) {
  const d = s.details || {};
  const det = h(
    'dl',
    { class: 'na-det' },
    h('dt', {}, 'Can'),
    h('dd', {}, d.can || s.can),
    h('dt', {}, 'Runs on'),
    h('dd', {}, d.runsOn || ''),
    h('dt', {}, 'Checks itself'),
    h('dd', {}, d.checks ? 'yes – a second agent checks the result' : 'no'),
    h('dt', {}, 'Time limit'),
    h('dd', {}, d.limit || ''),
    h('dt', {}, 'Prompt'),
    h('dd', { class: 'na-prompt' }, d.prompt || ''),
  );
  return h(
    'div',
    { class: `na-ag na-cur${old ? ' old' : ''}` },
    h('p', {}, h('b', {}, s.name), ` – ${lcWhen(s.when)}, ${dot(s.what || s.name)} `, s.readOnly ? 'Only reading – it changes nothing.' : `It can ${s.can}.`),
    d.error ? h('p', { class: 'na-problem' }, d.error) : null,
    h('div', { class: 'na-meta' }, !s.enabled ? 'Paused' : s.nextLabel ? `Next run ${s.nextLabel}` : 'No next run'),
    h('details', { class: 'na-details' }, h('summary', { class: 'na-lnk q' }, 'Details'), det, h('p', { class: 'na-meta na-hand' }, 'Here you change the time, the name, what it does and the time limit. The agent, the model, inputs and files: edit ', code(d.file || 'domek.json'), ' by hand.')),
  );
}

function cardMsg(c, live) {
  const det = h(
    'dl',
    { class: 'na-det' },
    h('dt', {}, 'Can'),
    h('dd', {}, c.details.can),
    h('dt', {}, 'Runs on'),
    h('dd', {}, c.details.runsOn),
    h('dt', {}, 'Checks itself'),
    h('dd', {}, c.details.checks ? 'yes – a second agent checks the result' : 'no'),
    h('dt', {}, 'Prompt'),
    h('dd', { class: 'na-prompt' }, c.details.prompt),
  );
  const details = h('details', { class: 'na-details' }, h('summary', { class: 'na-lnk q' }, 'Details'), det);
  return h(
    'div',
    { class: `na-ag${live ? '' : ' old'}` },
    h('p', {}, c.canSave ? 'Here it is – save it, or tell me what to change.' : 'I can’t save this one as it is.'),
    h(
      'div',
      { class: 'na-card' },
      h('p', { class: 'na-sent' }, h('b', {}, c.name), ` – ${lcWhen(c.when)}${c.what ? `, ${dot(c.what)}` : '.'}`),
      c.problem ? h('p', { class: 'na-problem' }, c.problem) : null,
      live && c.alternatives.length ? h('p', { class: 'na-alts' }, ...c.alternatives.flatMap((a, i) => [i ? sep() : null, link(`${a.label} instead`, () => saveCard({ schedule: a.schedule }), i ? 'q' : '')])) : null,
      details,
      live && c.canSave ? h('div', { class: 'na-row' }, h('button', { type: 'button', class: 'na-btn', onclick: () => saveCard() }, 'Save', h('span', { class: 'na-kbd' }, ' ↵')), h('span', { class: 'na-r' }, 'or type a change')) : null,
    ),
  );
}

function logView() {
  const out = [];
  const n = S.log.length;
  S.log.forEach((m, i) => {
    const old = i < n - 1;
    if (m.me) out.push(h('div', { class: 'na-me' }, m.me));
    else if (m.current) out.push(currentMsg(m.current, old));
    else if (m.saved) out.push(savedMsg(m.saved, { old }));
    else if (m.changed) out.push(changedMsg(m.changed, old));
    else if (m.card) out.push(cardMsg(m.card, !old && S.card?.id === m.card.id));
    else if (m.ask) out.push(h('div', { class: `na-ag${old ? ' old' : ''}` }, h('p', {}, m.ask)));
    else if (m.undone) out.push(h('div', { class: `na-ag${old ? ' old' : ''}` }, h('p', {}, h('b', {}, 'Undone. '), m.undone.removed ? 'The automation is gone – nothing will run.' : 'It is back to how it was.')));
    else if (m.started) out.push(h('div', { class: `na-ag${old ? ' old' : ''}` }, h('p', {}, `▶ Started ${m.started.name} now – the result will show up in your Inbox.`)));
    else if (m.err) out.push(h('div', { class: `na-ag na-err${old ? ' old' : ''}` }, h('p', {}, m.err)));
  });
  if (S.busy) out.push(h('div', { class: 'na-ag na-busy', role: 'status' }, h('p', {}, 'Working on it…')));
  const lastMsg = S.log[n - 1];
  if (!S.busy && S.last && (lastMsg?.saved || lastMsg?.changed || lastMsg?.started || lastMsg?.current)) {
    const acts = [link('Run now', runNow, 'a'), lastMsg.changed ? null : link('Change', () => S.el.querySelector('.na-input')?.focus(), 'q'), S.last.undo ? link(lastMsg.changed ? 'Undo the change' : 'Undo', undo, 'q') : null].filter(Boolean);
    out.push(h('p', { class: 'na-acts' }, ...acts.flatMap((a, i) => (i ? [sep(), a] : [a]))));
  }
  if (S.ideas.length && !S.edit) out.push(h('p', { class: 'na-more' }, 'More ideas: ', ...S.ideas.flatMap((x, i) => [i ? sep() : null, link(x.name, () => addIdea(i), 'q')])));
  return out;
}

function composer(placeholder) {
  const ta = h('textarea', { class: 'na-input', rows: 1, placeholder, 'aria-label': 'Describe an automation', enterkeyhint: 'send', autocomplete: 'off' });
  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
  });
  return h('div', { class: 'na-comp' }, ta, h('button', { type: 'button', class: 'na-send', 'aria-label': 'Send', title: 'Send (↵)', onclick: () => (send(ta.value), (ta.value = '')) }, '↑'));
}

function render({ keepFocus = false } = {}) {
  if (!S?.el.isConnected) return; // closed: nothing to draw
  const had = document.activeElement;
  const typed = S.el.querySelector('.na-input')?.value || '';
  const hadInput = had?.classList?.contains('na-input');
  const chat = S.log.length > 0 || !!S.edit;
  const hints = chat
    ? [S.last ? [h('span', { class: 'na-kbd' }, '⌘↵'), ' run now'] : null, S.last?.undo ? [h('span', { class: 'na-kbd' }, '⌘Z'), ' undo'] : null, S.card?.canSave ? [h('span', { class: 'na-kbd' }, '↵'), ' save'] : null]
    : [[h('span', { class: 'na-kbd' }, `1–${Math.max(1, S.ideas.length)}`), ' add an idea'], [h('span', { class: 'na-kbd' }, '↵'), ' save your own']];
  const body = h('div', { class: `na-msgs${chat ? ' chat' : ''}` }, S.edit && !S.log.length ? h('p', { class: 'na-meta' }, 'Opening…') : chat ? logView() : start());
  const title = S.edit ? `Edit · ${S.last?.name || S.name}` : `New automation · ${S.name}`;
  const kids = [
    h('div', { class: 'na-top' }, h('button', { type: 'button', class: 'na-back', 'aria-label': 'Close', onclick: () => ctx.closeModal() }, I('arrow-left', 20)), h('span', { class: 'na-title' }, title), h('button', { type: 'button', class: 'na-x', 'aria-label': 'Close', title: 'Close (esc)', onclick: () => ctx.closeModal() }, '×')),
    body,
    chat ? composer(S.card ? 'or type a change' : S.last ? (window.matchMedia('(max-width: 600px)').matches ? 'Change something…' : 'Change something – “make it 8 in the morning”') : 'Anything else?') : null,
    h('div', { class: 'na-hint' }, ...hints.filter(Boolean).map((x) => h('span', {}, ...x))),
  ];
  S.el.replaceChildren(...kids.filter(Boolean));
  const inp = S.el.querySelector('.na-input');
  if (inp) inp.value = typed;
  if (chat) body.scrollTop = body.scrollHeight;
  if (hadInput || (chat && !keepFocus && !S.busy)) inp?.focus();
  else if (keepFocus || !chat) S.el.focus({ preventScroll: true });
}
