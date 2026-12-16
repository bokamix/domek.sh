// 168 e2: the Assistant in the page – the pinned card on top of the Inbox, its drafts (a message / an answer / a new
// session the Assistant wants to send – the user sends, edits or cancels it) as cards in the Inbox and in the
// Assistant's chat, and the strip on top of that chat (what it is, New conversation, a note). The chat itself is the
// ordinary chat view (app.js #chat with the Assistant's folder); app.js only hooks this in: zbAssistant.init(ctx),
// inboxCard() / inboxDrafts() from renderInbox, mountChat() from renderChat.
// Data: window.ccs.assistantDrafts({ all: true }) → { drafts, pending, dir?, chatId? }; assistantOpen({ fresh? });
// assistantDraftApprove(id, edits?) / assistantDraftEdit(id, edits) / assistantDraftReject(id) (src/appdata.js).
// Fresh data: the server watches the drafts folder and says 'changed' (src/assistant-watch.js) → changed() reloads
// while the Inbox or the Assistant is on screen; a slow poll (6 s) only while the Assistant's chat is shown.
// A card being edited is never rebuilt (its text lives here, the node stays) – a re-render keeps the cursor.
'use strict';

(function () {
  let C = null; // ctx: h, I, toast, relTime, fullDate, projectName, openSession, openAssistant, visible, isPhone, reduceMotion, offline, onDrafts
  const S = {
    drafts: [],
    loaded: false,
    error: null,
    dir: null,
    chatId: null,
    note: null,
    noteAgent: null, // the agent the note is about: what runs instead
    agents: null, // 223 e2: the picker's list – null: this server has no terminal (the Assistant is a chat there)
    agent: null, // what New conversation runs on (the last pick, kept by the server)
    loading: null,
    again: false,
    busy: new Set(), // ids with a request on its way
    editing: new Map(), // id → { text } | { answers: [] }
    cards: new Map(), // `${where}:${id}` → { node, sig }
    mounts: { chat: null, top: null, inbox: null, panel: null, due: null }, // 210 e2: panel – the drafts above the panel's field
    timer: null,
    deb: null,
  };
  const DIR_KEY = 'zb.assistantDir';
  try {
    S.dir = localStorage.getItem(DIR_KEY) || null;
  } catch {}

  const KIND = {
    send_message: ['Message to', 'chat'],
    answer: ['Answer to', 'enter'],
    start_session: ['New session in', 'plus'],
  };
  const RECENT_MS = 90 * 1000; // a decided draft stays in the Inbox this long (the user sees it went)
  const ms = (v) => {
    const t = Date.parse(v || '');
    return Number.isFinite(t) ? t : 0;
  };
  /** pending · sending · sent · rejected · error (pending after a failed Send) · interrupted. */
  function stateOf(d) {
    if (S.busy.has(d.id) && d.state === 'pending') return 'sending';
    if (d.interrupted) return 'interrupted';
    if (d.state === 'pending' && d.lastError) return 'error';
    return d.state;
  }
  const waiting = (d) => d.state === 'pending' || d.interrupted;
  const STATE_TXT = { pending: 'Waiting for you', sending: 'Sending…', sent: 'Sent', rejected: 'Cancelled', error: 'Not sent', interrupted: 'Interrupted' };

  // ---------- data ----------
  async function load() {
    if (!window.ccs?.assistantDrafts) return;
    if (S.loading) return void (S.again = true);
    S.again = false;
    S.loading = (async () => {
      try {
        const r = await window.ccs.assistantDrafts({ all: true });
        if (r?.ok) {
          S.drafts = Array.isArray(r.drafts) ? r.drafts : [];
          S.error = null;
          if (r.dir) setDir(r.dir);
          if (r.chatId) S.chatId = r.chatId;
          S.agents = Array.isArray(r.agents) ? r.agents : null;
          S.agent = r.agent || null;
          // a draft decided elsewhere (the phone, the Mac) – its edit here is over
          for (const id of [...S.editing.keys()]) if (!S.drafts.some((d) => d.id === id && waiting(d))) S.editing.delete(id);
        } else S.error = r?.error || 'could not read the drafts';
      } catch (e) {
        S.error = e.message;
      }
      S.loaded = true;
    })();
    await S.loading;
    S.loading = null;
    paint();
    C?.onDrafts?.();
    if (S.again) load();
  }
  function setDir(dir) {
    if (!dir || dir === S.dir) return;
    S.dir = dir;
    try {
      localStorage.setItem(DIR_KEY, dir);
    } catch {}
  }
  /** Schedules the slow poll while the Assistant's chat is on screen. */
  function tick() {
    clearTimeout(S.timer);
    if (!C?.visible('chat')) return;
    S.timer = setTimeout(async () => {
      if (!document.hidden && C.visible('chat')) await load();
      tick();
    }, 6000);
  }
  function replace(d) {
    if (!d?.id) return;
    const i = S.drafts.findIndex((x) => x.id === d.id);
    if (i >= 0) S.drafts[i] = d;
    else S.drafts.unshift(d);
  }

  // ---------- actions ----------
  function editsOf(d) {
    const e = S.editing.get(d.id);
    if (!e) return null;
    if (d.kind === 'answer') return { answers: e.answers.map((a, i) => (Array.isArray((d.answers || [])[i]) ? a.split(',').map((x) => x.trim()).filter(Boolean) : a.trim())) };
    return { text: e.text };
  }
  async function send(d) {
    if (S.busy.has(d.id)) return;
    if (C.offline()) return C.toast(C.offlineText, 'warn');
    const edits = editsOf(d);
    S.busy.add(d.id);
    paint();
    let r;
    try {
      r = await window.ccs.assistantDraftApprove(d.id, edits);
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    S.busy.delete(d.id);
    if (r?.draft) replace(r.draft);
    if (r?.ok) {
      S.editing.delete(d.id);
      C.toast(d.kind === 'start_session' ? 'Session started' : 'Sent', 'ok');
    } else {
      if (!r?.draft) replace({ ...d, lastError: r?.error || 'not sent' });
      C.toast(`✗ ${r?.error || 'not sent'}`, 'err');
    }
    paint();
    C.onDrafts?.();
    load();
  }
  async function cancel(d) {
    if (S.busy.has(d.id)) return;
    if (C.offline()) return C.toast(C.offlineText, 'warn');
    S.busy.add(d.id);
    paint();
    let r;
    try {
      r = await window.ccs.assistantDraftReject(d.id);
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    S.busy.delete(d.id);
    if (r?.draft) replace(r.draft);
    if (r?.ok) S.editing.delete(d.id);
    else C.toast(`✗ ${r?.error || 'not cancelled'}`, 'err');
    paint();
    C.onDrafts?.();
    load();
  }
  async function save(d) {
    const edits = editsOf(d);
    if (!edits || S.busy.has(d.id)) return;
    S.busy.add(d.id);
    let r;
    try {
      r = await window.ccs.assistantDraftEdit(d.id, edits);
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    S.busy.delete(d.id);
    if (r?.ok) {
      if (r.draft) replace(r.draft);
      S.editing.delete(d.id);
    } else C.toast(`✗ ${r?.error || 'not saved'}`, 'err');
    paint();
  }
  function startEdit(d, where) {
    S.editing.set(d.id, d.kind === 'answer' ? { answers: (d.answers || []).map((a) => (Array.isArray(a) ? a.join(', ') : String(a))) } : { text: d.text || '' });
    paint();
    // the cursor at the end of the text
    requestAnimationFrame(() => {
      const ta = S.cards.get(`${where}:${d.id}`)?.node.querySelector('textarea');
      if (!ta) return;
      ta.focus({ preventScroll: true });
      ta.closest('.asst-draft')?.scrollIntoView({ block: 'nearest', behavior: C.reduceMotion() ? 'auto' : 'smooth' });
      ta.setSelectionRange(ta.value.length, ta.value.length);
    });
  }

  // ---------- the card ----------
  const grow = (ta) => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight + 2, 320)}px`;
  };
  function body(d) {
    const { h } = C;
    const e = S.editing.get(d.id);
    if (!e) {
      if (d.kind === 'answer') return h('div', { class: 'ad-body ad-answers' }, (d.answers || []).map((a, i) => h('div', { class: 'ad-ans' }, (d.answers.length > 1 ? `${i + 1}. ` : '') + (Array.isArray(a) ? a.join(', ') : String(a)))));
      return h('div', { class: 'ad-body' }, d.text || '');
    }
    const field = (value, set, label) => {
      const ta = h('textarea', { class: 'ad-edit', rows: '2', 'aria-label': label, spellcheck: 'true' });
      ta.value = value;
      ta.addEventListener('input', () => (set(ta.value), grow(ta)));
      ta.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) (ev.preventDefault(), send(d));
        else if (ev.key === 'Escape') (ev.preventDefault(), ev.stopPropagation(), S.editing.delete(d.id), paint());
      });
      requestAnimationFrame(() => grow(ta));
      return ta;
    };
    if (d.kind === 'answer') return h('div', { class: 'ad-body editing' }, e.answers.map((a, i) => field(a, (v) => (e.answers[i] = v), `Answer ${i + 1}`)));
    return h('div', { class: 'ad-body editing' }, field(e.text, (v) => (e.text = v), d.kind === 'start_session' ? 'The first message of the new session' : 'The message'));
  }
  function card(d, where) {
    const { h, I } = C;
    const st = stateOf(d);
    const [kindTxt, kindIc] = KIND[d.kind] || ['To', 'chat'];
    const editing = S.editing.has(d.id);
    const busy = S.busy.has(d.id);
    const proj = C.projectName(d.project);
    const sess = d.kind === 'start_session' ? (d.agent ? C.agentName(d.agent) : null) : d.title || 'Session';
    const btn = (label, cls, fn, title, ic) => h('button', { type: 'button', class: `btn ${cls}`, title: title || null, disabled: busy || null, onclick: (ev) => (ev.stopPropagation(), fn()) }, ic ? I(ic, 14) : null, label);
    const acts = [];
    if (st === 'pending' || st === 'error' || st === 'interrupted') {
      if (editing) {
        acts.push(btn(d.kind === 'start_session' ? 'Start' : 'Send', 'primary small ad-send', () => send(d), 'Send the edited text (Cmd/Ctrl+Enter)', 'arrow-up'));
        acts.push(btn('Save', 'ghost small ad-save', () => save(d), 'Keep the edit without sending'));
        acts.push(btn('Discard edit', 'ghost small ad-discard', () => (S.editing.delete(d.id), paint())));
      } else {
        const again = st === 'error' ? 'Retry' : st === 'interrupted' ? 'Send again' : d.kind === 'start_session' ? 'Start' : 'Send';
        acts.push(btn(again, `primary small ad-send${st === 'error' ? ' ad-retry' : ''}`, () => send(d), st === 'error' ? 'Try to send it again' : 'Send it as it is', st === 'error' ? 'refresh' : 'arrow-up'));
        acts.push(btn('Edit', 'ghost small ad-editbtn', () => startEdit(d, where), 'Change the text first', 'edit'));
        acts.push(btn('Cancel', 'ghost small ad-cancel', () => cancel(d), 'Nothing is sent – the Assistant is told'));
      }
    } else if (st === 'sent' && (d.session_id || d.result?.session_id)) acts.push(btn('Open session', 'ghost small ad-open', () => C.openSession(d), null, 'external'));
    const pill = h('span', { class: `ad-state ads-${st}` }, st === 'sending' ? h('span', { class: 'ad-spin', 'aria-hidden': 'true' }) : st === 'sent' ? I('check', 12) : null, STATE_TXT[st] || st);
    const at = d.decidedAt || d.triedAt || d.createdAt;
    return h(
      'article',
      { class: `asst-draft ads-${st}${editing ? ' is-editing' : ''}${where === 'inbox' ? ' in-inbox' : ''}`, 'data-draft': d.id, 'aria-label': `${kindTxt} ${proj}` },
      h(
        'div',
        { class: 'ad-head' },
        h('span', { class: 'ad-ic' }, I(kindIc, 14)),
        h('span', { class: 'ad-to' }, h('span', { class: 'ad-kind' }, kindTxt), ' ', h('b', { class: 'ad-proj' }, proj), sess ? [h('span', { class: 'ad-sep' }, d.kind === 'start_session' ? ' · ' : ' › '), h('span', { class: 'ad-sess' }, sess)] : null),
        h('span', { class: 'spacer' }),
        pill,
      ),
      body(d),
      st === 'error' ? h('div', { class: 'ad-err', role: 'alert' }, C.I('error', 13), h('span', {}, d.lastError)) : null,
      st === 'interrupted' ? h('div', { class: 'ad-err ad-int', role: 'status' }, C.I('warning', 13), h('span', {}, d.note || 'The Send was interrupted – it may have reached the session. Check it, then send again or cancel.')) : null,
      h('div', { class: 'ad-foot' }, h('span', { class: 'ad-time', title: C.fullDate(at) }, `${st === 'sent' ? 'sent ' : st === 'rejected' ? 'cancelled ' : ''}${C.relTime(at) || ''}${d.edited ? ' · edited' : ''}`), h('span', { class: 'spacer' }), acts),
    );
  }
  const cardSig = (d) => JSON.stringify([d, stateOf(d), S.editing.has(d.id), S.busy.has(d.id), C.projectName(d.project), Math.floor(Date.now() / 60000)]);
  /** The cards of a list in el: a card whose draft did not change stays the same node; a card being edited too. */
  function put(el, where, list, extra = []) {
    const nodes = [];
    for (const d of list) {
      const k = `${where}:${d.id}`;
      const old = S.cards.get(k);
      const sig = cardSig(d);
      const keepEdit = old && S.editing.has(d.id) && old.editing && old.node.isConnected && old.busy === S.busy.has(d.id);
      if (old && (old.sig === sig || keepEdit)) nodes.push(old.node);
      else {
        const node = card(d, where);
        if (old && !C.reduceMotion()) node.classList.add('ad-changed');
        else if (!old && !C.reduceMotion()) node.classList.add('ad-new');
        S.cards.set(k, { node, sig, editing: S.editing.has(d.id), busy: S.busy.has(d.id) });
        nodes.push(node);
      }
    }
    const all = [...nodes, ...extra];
    const same = all.length === el.children.length && all.every((n, i) => el.children[i] === n);
    if (!same) {
      const a = document.activeElement;
      const sel = a && el.contains(a) && a.tagName === 'TEXTAREA' ? [a.selectionStart, a.selectionEnd] : null;
      el.replaceChildren(...all);
      if (sel && a.isConnected) (a.focus({ preventScroll: true }), a.setSelectionRange(...sel));
    }
    for (const k of [...S.cards.keys()]) if (k.startsWith(`${where}:`) && !list.some((d) => `${where}:${d.id}` === k)) S.cards.delete(k);
  }

  // ---------- where they show ----------
  /** The drafts of the Inbox: the waiting ones, the sending ones and the ones decided in the last minute and a half. */
  const inboxList = () => S.drafts.filter((d) => waiting(d) || d.state === 'sending' || S.busy.has(d.id) || Date.now() - ms(d.decidedAt) < RECENT_MS);
  /**
   * The drafts above the Assistant's field: every waiting / sending one, and this conversation's decided ones of the
   * last 10 minutes (compact – what happened to them; older ones are in the sessions they went to). Oldest first.
   */
  function chatList() {
    const mine = S.drafts.filter((d) => waiting(d) || d.state === 'sending' || S.busy.has(d.id) || ((!d.chatId || d.chatId === S.mountChat) && Date.now() - ms(d.decidedAt) < 10 * 60e3));
    return mine.slice(0, 12).reverse();
  }
  function paint() {
    if (!C) return;
    const m = S.mounts;
    if (m.inbox?.isConnected) put(m.inbox, 'inbox', inboxList());
    if (m.due?.isConnected) drawDue(m.due); // 223
    if (m.chat?.isConnected) {
      const list = m.due ? [] : chatList();
      m.chat.classList.toggle('hidden', !list.length);
      put(m.chat, 'chat', list);
    }
    if (m.panel?.isConnected) {
      const list = chatList();
      m.panel.classList.toggle('hidden', !list.length);
      put(m.panel, 'panel', list);
    }
    if (m.top?.isConnected) drawTop(m.top);
  }
  /** 223: Terminal of the Assistant's session – its drafts wait in Messages: one line that goes there. */
  function drawDue(el) {
    const n = pendingCount();
    if (el.zbN === n) return;
    el.zbN = n;
    el.classList.toggle('hidden', !n);
    fillIn(el, C.I('sparkle', 13), C.h('span', {}, `${n} draft${n === 1 ? ' waits' : 's wait'} for your OK`), C.h('b', {}, 'Review'));
    C.onDue?.();
  }
  function drawTop(el) {
    const { h, I } = C;
    const n = pendingCount();
    const sig = JSON.stringify([S.note, n, C.isPhone(), S.agent, !!S.agents]);
    if (el.zbSig === sig) return;
    el.zbSig = sig;
    fillIn(
      el,
      h('span', { class: 'at-ic' }, I('sparkle', 14)),
      h('span', { class: 'at-txt' }, h('b', {}, 'Sees every project'), h('span', { class: 'at-hint' }, ' – ask what is going on, find past sessions, have it write to a session. Nothing is sent without your OK.')),
      n ? h('span', { class: 'at-n', title: `${n} draft${n === 1 ? '' : 's'} wait for you below` }, String(n)) : null,
      h('span', { class: 'spacer' }),
      whatNextButton('btn ghost tiny at-next'),
      h('button', { type: 'button', class: 'btn ghost tiny at-new', title: 'Start a new conversation – this one stays in the history', onclick: () => C.openAssistant({ fresh: true }) }, I('plus', 13), C.isPhone() ? 'New' : 'New conversation'),
      pickButton('btn ghost tiny at-pick', !C.isPhone()),
      S.note ? h('div', { class: 'at-note', role: 'note' }, I('info', 12), h('span', {}, `Runs on ${C.agentName(S.noteAgent)}: ${S.note}`)) : null,
    );
  }
  /** 175: "What next?" – a new conversation whose ready prompt (src/assistant.js PRESETS.whatNext) goes out at once. */
  function whatNextButton(cls) {
    const { h, I } = C;
    return h(
      'button',
      { type: 'button', class: cls, 'data-act': 'what-next', title: 'A new conversation: the Assistant looks over the open sessions and recent runs of every project and proposes next steps (it sends nothing itself)', onclick: () => C.openAssistant({ fresh: true, preset: 'whatNext' }) },
      I('bulb', 13),
      C.isPhone() ? 'Next?' : 'What next?',
    );
  }
  /** 223 e2: next to every New conversation – the agent it runs on, and another one. null: nothing to pick here. */
  function pickButton(cls, named = false) {
    const { h, I } = C;
    if (!S.agents) return null;
    const name = C.agentName(S.agent);
    return h('button', { type: 'button', class: cls, 'data-act': 'asst-agent', title: `New conversations run on ${name} – pick another agent`, 'aria-label': `New conversation with another agent (now ${name})`, 'aria-haspopup': 'dialog', onclick: (e) => (e.stopPropagation(), pick()) }, named ? h('span', { class: `agent-tag agent-${S.agent}` }, C.agentShort(S.agent)) : null, I('chevron-down', 12));
  }
  const ABOUT = {
    claude: 'Reads your projects without asking; permission questions also in Messages.',
    hermes: 'Your Hermes with its memory and skills; the Assistant’s tools in this conversation only.',
    antigravity: 'Your Antigravity (agy); asks once whether you trust the Assistant’s folder.',
    codex: 'Your Codex; asks once whether you trust the Assistant’s folder.',
  };
  /** The window "New conversation": one agent = one click, and the next ones run on it too. */
  async function pick() {
    if (C.offline()) return C.toast(C.offlineText, 'warn');
    if (!S.agents) await load();
    if (!S.agents) return C.openAssistant({ fresh: true });
    const { h, I } = C;
    const go = (a) => {
      if (a.blocked) return C.toast(a.blocked, 'warn');
      C.closeModal();
      if (a.found) C.openAssistant({ fresh: true, agent: a.id });
      else C.agentsDlg();
    };
    const list = [...S.agents].sort((a, b) => (b.id === S.agent) - (a.id === S.agent));
    const row = (a, i) =>
      h(
        'button',
        { type: 'button', class: `choice choice-agent choice-${a.id}${a.found && !a.blocked ? '' : ' missing'}`, 'data-agent': a.id, 'aria-disabled': a.found && !a.blocked ? null : 'true', onclick: () => go(a) },
        h('span', { class: 'ic' }, I('sparkle', 22)),
        h(
          'span',
          {},
          h('b', {}, h('span', { class: `agent-tag agent-${a.id}` }, a.label), a.id === S.agent ? h('span', { class: 'dim small' }, '  · used by New conversation') : null),
          h('span', { class: 'dim small' }, !a.found ? 'Not installed on this machine.' : a.blocked ? a.blocked : `${ABOUT[a.id] || ''}${a.state === 'signed-out' ? ' Not signed in yet – it asks you first.' : ''}`),
        ),
        !a.found ? h('span', { class: 'btn ghost tiny ag-install-link' }, I('download', 12), 'Install…') : a.blocked ? null : h('kbd', { class: 'k' }, String(i + 1)),
      );
    C.openModal(
      C.dialogBox('New conversation', [h('div', { class: 'dim small dlg-note' }, 'Your pick stays for the next conversations.'), list.map(row)], null, 'small session-dlg asst-agent-dlg'),
      (e) => {
        const a = list[Number(e.key) - 1];
        return a ? (go(a), true) : false;
      },
    );
  }
  const fillIn = (el, ...kids) => el.replaceChildren(...kids.filter((k) => k != null && k !== false));
  function pendingCount() {
    return S.drafts.filter(waiting).length;
  }

  window.zbAssistant = {
    init(ctx) {
      C = ctx;
    },
    load,
    /** The server said something changed: reload while the drafts are on screen. */
    changed() {
      if (!C || !(C.visible('inbox') || C.visible('chat') || C.visible('panel'))) return;
      clearTimeout(S.deb);
      S.deb = setTimeout(load, 150);
    },
    isDir: (dir) => !!dir && !!S.dir && dir === S.dir,
    dir: () => S.dir,
    chatId: () => S.chatId,
    pendingCount,
    drafts: () => S.drafts,
    /** Opens (or starts – fresh) the Assistant's conversation → { ok, dir, chatId, note? }. */
    async open(opts = {}) {
      const r = await window.ccs.assistantOpen(opts);
      if (r?.ok) {
        setDir(r.dir);
        S.chatId = r.chatId;
        S.note = r.note || null;
        S.noteAgent = r.agent || null;
        load();
      }
      return r;
    },
    /** The pinned card on top of the Inbox (a new node each call; app.js keys it). */
    inboxCard(onOpen) {
      const { h, I } = C;
      const n = pendingCount();
      return h(
        'button',
        { type: 'button', class: `asst-pin${n ? ' has-drafts' : ''}`, 'data-row': 'assistant', title: 'Open the Assistant – one chat over every project and its sessions', onclick: onOpen },
        h('span', { class: 'ap-av', 'aria-hidden': 'true' }, I('sparkle', 18)),
        h('span', { class: 'ap-main' }, h('span', { class: 'ap-title' }, 'Assistant', h('span', { class: 'ap-tag' }, 'all projects')), h('span', { class: 'ap-sub' }, n ? `${n} draft${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} for your OK` : 'Ask what is going on, find past sessions, write to a session – you approve every message')),
        n ? h('span', { class: 'badge warn ap-n' }, String(n)) : null,
        h('span', { class: 'ap-go', 'aria-hidden': 'true' }, I('chevron-right', 16)),
      );
    },
    /** 175: the "What next?" button of the Inbox (next to the Assistant's card). */
    whatNextButton: () => whatNextButton('btn ghost small asst-next'),
    pickButton,
    pick,
    /** The Inbox's drafts section (one node, kept across re-renders) – null when there is nothing to show. */
    inboxDrafts() {
      const list = inboxList();
      if (!list.length) {
        S.mounts.inbox = null;
        return null;
      }
      const { h } = C;
      let el = S.mounts.inbox;
      if (!el) el = S.mounts.inbox = h('div', { class: 'asst-drafts in-inbox' });
      put(el, 'inbox', list);
      const n = list.filter(waiting).length;
      return h('section', { class: 'inbox-group group-assistant' }, h('div', { class: 'inbox-gtitle' }, 'From the Assistant', h('span', { class: 'dim' }, ` ${n || ''}`)), el);
    },
    inboxSig: () => JSON.stringify([inboxList().map((d) => [d.id, d.state]), pendingCount()]),
    /** The Assistant's chat on screen: its top strip and its drafts (elements of #chat; 223: or of #term). chatId:
     * the conversation shown. due: in Terminal – the line that stands for the drafts there. */
    mountChat(top, list, chatId, due = null) {
      if (S.mounts.due !== due) (due || S.mounts.due).zbN = null;
      S.mounts.due = due;
      S.mounts.top = top;
      S.mounts.chat = list;
      S.mountChat = chatId;
      if (chatId && !S.chatId) S.chatId = chatId;
      if (!S.loaded) load();
      paint();
      tick();
    },
    /** 210 e2: the Assistant's panel – its drafts (Send / Edit / Cancel) above the panel's field; null = closed. */
    mountPanel(list, chatId) {
      S.mounts.panel = list;
      if (!list) return;
      if (chatId) S.chatId = chatId;
      S.mountChat ||= chatId;
      if (!S.loaded) load();
      paint();
    },
    /** top: whose strip goes – the other view may have taken over already. */
    unmountChat(top) {
      if (top && S.mounts.top && S.mounts.top !== top) return;
      S.mounts.top = S.mounts.chat = S.mounts.due = null;
      clearTimeout(S.timer);
    },
    setNote(n) {
      S.note = n || null;
      paint();
    },
    /** tests / diagnostics */
    _state: () => S,
  };
})();
