// Modals, focus trapping, row keyboard navigation, and the Settings & Phone pairing dialogs.
import { ctx } from './ctx.js';
import { $, afterAnims, fill, h, I, inBrowser, IS_MAC, mark, toast } from './helpers.js';
import { computersSec } from './computers.js';
import { menuButtonKeydown, syncRoving, tabKeydown } from './a11y-keys.js';

// ---------- modals ----------
let modalKeys = null; // extra keys of the open modal (e.g. y/n in a confirmation)
let modalBack = null; // 063 B: what had the focus before the dialog opened – it gets it back on close
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
/** The elements Tab can reach inside root, in order (shown ones only). */
const focusables = (root) => [...root.querySelectorAll(FOCUSABLE)].filter((el) => el.getClientRects().length && !el.closest('[inert], .hidden'));
export function handleModalKey(e) {
  return !!modalKeys?.(e);
}
let modalGone = null; // 236: the open dialog's clean-up – run once, at once, when it closes (or another replaces it)
const runGone = () => {
  const f = modalGone;
  modalGone = null;
  f?.();
};
export function openModal(dialog, keys = null, onClose = null) {
  const m = $('modal');
  ctx.closeStatusPop(true); // 216: it would lie over the dialog (⌘K, ?); the focus comes back to its dot
  const a = document.activeElement;
  if (!modalOpen()) modalBack = a && a !== document.body && !m.contains(a) ? a : null; // a dialog replacing a dialog keeps the first opener
  ctx.setDrawer(false); // a dialog opened from the phone's project drawer (+ Add folder, approve) is not hidden behind it
  runGone(); // 236: a dialog replacing one – what the first borrowed goes back first
  modalGone = onClose;
  // 063 B: a real dialog for screen readers – named by its title (dialogBox: #dlgTitle; others: the head's text)
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  if (!dialog.hasAttribute('tabindex')) dialog.setAttribute('tabindex', '-1');
  const title = dialog.querySelector('.dlg-title-txt');
  if (title) dialog.setAttribute('aria-labelledby', title.id);
  else if (!dialog.hasAttribute('aria-label')) {
    const head = dialog.querySelector('.dlg-head');
    const txt = head
      ? [...head.childNodes]
          .filter((n) => !(n instanceof Element && n.matches('button, .back-btn')))
          .map((n) => n.textContent)
          .join('')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
    if (txt) dialog.setAttribute('aria-label', txt);
  }
  modalGen++; // 063 D: a dialog opened while the last one is still leaving – its clean-up must not hide this one
  m.inert = false;
  fill(m, dialog);
  m.className = '';
  modalKeys = keys;
  m.onmousedown = (e) => {
    if (e.target === m) closeModal();
  };
  // the phone keeps dialogs inside the visible area above the keyboard through viewport.js (--vvh / --vvt, 034)
  // 063 B: nothing to type in or confirm – the focus goes to the dialog itself (Tab then walks its controls)
  requestAnimationFrame(() =>
    (
      dialog.querySelector('[autofocus]') ||
      dialog.querySelector('input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select, button.primary, .choice') ||
      dialog
    ).focus(),
  );
}
let modalGen = 0;
export function closeModal() {
  // 063 D: closed at once for the app (modalOpen() false, keys and focus back now); on screen the dialog plays its
  // exit (.leaving, inert – no clicks, no focus) and only then is emptied
  const m = $('modal');
  runGone(); // before the dialog is emptied: what it borrowed goes back
  if (modalOpen()) {
    const gen = ++modalGen;
    m.className = 'leaving';
    m.inert = true;
    m.onmousedown = null;
    afterAnims(m, () => {
      if (gen !== modalGen) return;
      m.className = 'hidden';
      m.inert = false;
      fill(m);
    });
  } else if (modalOpen() || !m.classList.contains('leaving')) {
    modalGen++;
    m.className = 'hidden';
    m.inert = false;
    fill(m);
  }
  modalKeys = null;
  const back = modalBack;
  modalBack = null;
  // 063 B: back to the button that opened the dialog (or its new copy after a re-render: same id / row key)
  const again =
    back && !back.isConnected
      ? (back.id && $(back.id)) || (back.getAttribute('data-row') != null && document.querySelector(`[data-row="${CSS.escape(back.getAttribute('data-row'))}"]`))
      : back;
  const term = ctx.getTerm();
  if (again && again.isConnected && again.getClientRects().length) again.focus({ preventScroll: true });
  else if (term.id && !term.ended) ctx.focusTerm();
}
export const modalOpen = () => !$('modal').classList.contains('hidden') && !$('modal').classList.contains('leaving');
let dlgN = 0;
export function dialogBox(title, body, foot, cls = '') {
  const id = `dlgTitle${++dlgN}`;
  return h(
    'div',
    { class: `dialog ${cls}` },
    h(
      'div',
      { class: 'dlg-head' },
      ctx.backBtn('modal'),
      h('span', { class: 'dlg-title-txt', id }, title),
      h('span', { class: 'spacer' }),
      h('button', { class: 'x', title: 'close (esc)', 'aria-label': 'Close', onclick: closeModal }, I('close')),
    ),
    h('div', { class: 'dlg-body' }, body),
    foot ? h('div', { class: 'dlg-foot' }, foot) : null,
  );
}
/** In-window confirmation (y / enter = yes, n / esc = no). */
export function confirmDlg(text, yesLabel, onYes) {
  const yes = async () => {
    closeModal();
    await onYes();
  };
  openModal(
    dialogBox(
      'Are you sure?',
      h('div', { class: 'confirm-text' }, text),
      [
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn', onclick: closeModal, autofocus: true }, 'Cancel', h('kbd', {}, 'n')),
        h('button', { class: 'btn primary danger-bg confirm-yes', onclick: yes }, yesLabel, h('kbd', {}, 'y')),
      ],
      'small',
    ),
    (e) => {
      if (e.key === 'y') return yes(), true; // like the TUI: only y confirms (enter on a focused button clicks it)
      if (e.key === 'n') return closeModal(), true;
      return false;
    },
  );
}
// 063 B: Tab and Shift+Tab stay inside an open dialog (they walked out into the page under it)
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key !== 'Tab' || !modalOpen() || e.target.closest?.('.ctx-menu')) return;
    const m = $('modal');
    const list = focusables(m);
    const a = document.activeElement;
    if (!list.length) return e.preventDefault(), m.querySelector('.dialog')?.focus();
    const i = list.indexOf(a);
    let to = null;
    if (!m.contains(a)) to = e.shiftKey ? list.at(-1) : list[0];
    else if (e.shiftKey && i <= 0) to = list.at(-1);
    else if (!e.shiftKey && i === list.length - 1) to = list[0];
    if (to) e.preventDefault(), to.focus();
  },
  true,
);
// 063 B: the clickable rows of kbRow() – Enter / Space click; ↑↓ (tabs: ←→), Home, End move to the next row of the
// same list (the row's parent, or its nearest [data-rows] container)
document.addEventListener(
  'keydown',
  (e) => {
    const row = e.target;
    if (!row?.hasAttribute?.('data-row') || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    if (e.key === 'Enter' || e.key === ' ') return e.preventDefault(), e.stopPropagation(), row.click();
    const tab = row.getAttribute('role') === 'tab';
    const step = { [tab ? 'ArrowRight' : 'ArrowDown']: 1, [tab ? 'ArrowLeft' : 'ArrowUp']: -1, Home: -Infinity, End: Infinity }[e.key];
    if (!step) return;
    const box = row.parentElement?.closest('[data-rows]') || row.parentElement;
    const rows = [...box.querySelectorAll('[data-row]')].filter((r) => r.getClientRects().length && (tab ? r.getAttribute('role') === 'tab' : r.getAttribute('role') !== 'tab'));
    const i = rows.indexOf(row);
    const to = rows[step === -Infinity ? 0 : step === Infinity ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, i + step))];
    e.preventDefault();
    e.stopPropagation();
    if (to && to !== row) to.focus(), to.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  },
  true,
);
// 235: APG Tabs (←/→ Home End on the other tablists – Terminal | Messages, Settings, Files | Changes, subagents) and
// APG Menu Button (↓/↑ on a "⋯" opens its menu)
document.addEventListener('keydown', tabKeydown, true);
document.addEventListener('keydown', menuButtonKeydown, true);

// ---------- Settings (029): Hermes Agent's subagent budget of a one-shot run ----------
// Read and written only through `hermes config get/set delegation.oneshot_max_children` (src/hermes-config.js). The
// dialog opens at once; the value comes in when hermes answers (it can take a few seconds).
const hermesSub = { value: null, at: 0 };
export async function loadHermesSub(force = false) {
  if (!force && hermesSub.value && Date.now() - hermesSub.at < 60_000) return hermesSub.value;
  let r;
  try {
    r = window.ccs.hermesSubagents ? await window.ccs.hermesSubagents() : { ok: false, error: 'not available here' };
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  hermesSub.value = r;
  hermesSub.at = Date.now();
  return r;
}
export const subLabel = (r) => (r?.ok ? (r.unlimited ? 'no limit' : String(r.limit)) + (r.default ? ' (Hermes default)' : '') : '?');
/**
 * Settings → Sessions – after how many minutes without activity a session sleeps (its process stops; it resumes by
 * itself when opened or written to) and after how many days asleep it ends for real (summary, Recent).
 */
function sessionSettingsSec() {
  const num = (name, max, label) =>
    h('input', { type: 'number', name, class: 'num-input', min: '0', max: String(max), step: '1', inputmode: 'numeric', disabled: true, 'aria-label': label });
  const mins = num('idleMinutes', 1440, 'Minutes without activity before a session sleeps');
  const days = num('expireDays', 365, 'Days asleep before a session ends');
  const status = h('div', { class: 'hint ss-status', role: 'status' });
  const save = h('button', { class: 'btn primary ss-save', type: 'submit', disabled: true }, 'Save');
  let loaded = null;
  const cur = () => `${mins.value.trim()}|${days.value.trim()}`;
  const valid = () => /^\d+$/.test(mins.value.trim()) && Number(mins.value) <= 1440 && /^\d+$/.test(days.value.trim()) && Number(days.value) <= 365;
  const sync = () => (save.disabled = !(valid() && cur() !== loaded));
  mins.addEventListener('input', sync);
  days.addEventListener('input', sync);
  const show = (r) => {
    if (!r?.ok && r?.error) return void (status.textContent = r.error);
    mins.value = String(r.idleMinutes);
    days.value = String(r.expireDays);
    mins.disabled = days.disabled = false;
    loaded = cur();
    sync();
  };
  const form = h(
    'form',
    {
      class: 'ss-form',
      onsubmit: async (e) => {
        e.preventDefault();
        if (save.disabled) return;
        save.disabled = true;
        const r = await window.ccs.setSessionSettings({ idleMinutes: Number(mins.value), expireDays: Number(days.value) }).catch((err) => ({ ok: false, error: err.message }));
        if (!r?.ok) return void ((status.textContent = r?.error || 'not saved'), sync());
        show({ ...r, ok: true });
        status.textContent = 'Saved – new sessions use it; a sleeping one ends after the days you set.';
      },
    },
    h('label', { class: 'hs-label', for: 'ssMins' }, 'Sleep after (minutes without activity)'),
    h('div', { class: 'hs-row' }, mins),
    h('label', { class: 'hs-label', for: 'ssDays' }, 'End a sleeping session after (days)'),
    h('div', { class: 'hs-row' }, days, save),
    h('div', { class: 'hint' }, 'A sleeping session keeps its tab and its place in the left column and resumes where it was when you open it or send it a message. 0 = never.'),
    status,
  );
  mins.id = 'ssMins';
  days.id = 'ssDays';
  window.ccs
    .sessionSettings()
    .then((r) => show({ ok: true, ...r }))
    .catch((err) => (status.textContent = err.message));
  return h('div', { class: 'settings-sec session-settings' }, h('div', { class: 'set-title' }, 'Sessions'), form, h('div', { class: 'set-sep' }));
}
/**
 * Settings → Notifications → "Push on this device" (domek serve only): Web Push to this phone / browser even
 * with no Zeno page open. Subscribing asks for the permission – only from the switch, never on load.
 */
function pushSettings() {
  const wp = window.ccs.webPush;
  let st = null;
  const chk = h('input', { type: 'checkbox', class: 'push-toggle', disabled: true });
  const testBtn = h('button', { type: 'button', class: 'btn ghost tiny push-test', disabled: true }, 'Send test');
  const note = h('div', { class: 'hint push-note' }, 'Checking…');
  const BLOCKERS = {
    'needs-https': 'Needs an https address (e.g. tailscale serve) – browsers allow push only there.',
    'ios-home-screen': 'On iPhone / iPad: Share → Add to Home Screen, open domek.sh from there and turn this on (iOS 16.4+).',
    unsupported: 'This browser has no Web Push.',
  };
  const paint = () => {
    const on = !!st?.on;
    chk.checked = on;
    chk.disabled = !st || !!st.blocker;
    testBtn.disabled = !on;
    note.className = `hint push-note${st?.blocker || st?.permission === 'denied' ? ' warn' : ''}`;
    note.textContent = !st
      ? 'Checking…'
      : st.blocker
        ? BLOCKERS[st.blocker] || BLOCKERS.unsupported
        : st.permission === 'denied'
          ? 'Notifications are blocked for this site – allow them in the browser / system settings.'
          : on
            ? `On – ${st.devices === 1 ? '1 device gets' : `${st.devices} devices get`} pushes. Not sent while domek.sh is open and focused on that device.`
            : 'Approvals, questions and input requests reach this device even when domek.sh is closed. Tap opens that session.';
  };
  const refresh = async () => {
    try {
      st = await wp.status();
    } catch (e) {
      st = { blocker: null, on: false, devices: 0, error: e.message };
    }
    paint();
  };
  chk.onchange = async () => {
    const want = chk.checked;
    chk.disabled = true;
    try {
      // enable() asks for the permission first thing – still inside this click (iOS needs the gesture)
      const r = want ? await wp.enable(st?.publicKey) : await wp.disable();
      if (want && !r?.ok) toast(r?.error || 'Push could not be turned on', 'warn');
      else if (want) toast('Push is on for this device', 'ok');
    } catch (e) {
      toast(`Push: ${e.message || e}`, 'warn');
    }
    await refresh();
  };
  testBtn.onclick = async () => {
    testBtn.disabled = true;
    try {
      const r = await wp.test();
      toast(r?.ok ? 'Test sent – it should arrive in a few seconds' : r?.error || 'Test failed', r?.ok ? 'ok' : 'warn');
    } catch (e) {
      toast(`Push: ${e.message || e}`, 'warn');
    }
    testBtn.disabled = !st?.on;
  };
  refresh();
  return h('div', { class: 'push-settings' }, h('label', { class: 'chk-row' }, chk, h('span', {}, 'Push on this device (phone / installed app) – also when domek.sh is closed'), testBtn), note);
}

export async function settingsDlg(initialTab = 'general') {
  const ux = ctx.ux;
  const input = h('input', {
    type: 'number',
    name: 'hermesSubagents',
    class: 'num-input hs-input',
    min: '0',
    max: '50',
    step: '1',
    inputmode: 'numeric',
    disabled: true,
    'aria-label': 'Subagents per one-shot run',
  });
  const tag = h('span', { class: 'dim small hs-default' });
  const status = h('div', { class: 'hint hs-status' });
  const save = h('button', { class: 'btn primary hs-save', type: 'submit', disabled: true, title: 'Change the number first' }, 'Save');
  let loaded = null;
  const valid = () => /^\d+$/.test(input.value.trim()) && Number(input.value) <= 50;
  const syncSave = () => {
    const can = valid() && input.value.trim() !== loaded;
    save.disabled = !can;
    save.title = can ? 'Save to the Hermes config' : valid() ? 'Change the number first' : 'A whole number from 0 to 50';
  };
  input.addEventListener('input', syncSave);
  const hsState = (ic, title, text, cls = '') => h('div', { class: `hs-state ${cls}` }, I(ic, 16), h('div', {}, h('b', {}, title), text));
  const hermesBox = h('div', { class: 'hs-box' }, hsState('loader', 'Reading the Hermes config…', 'Asking hermes for its current limit – this can take a few seconds.', 'loading'));
  const form = h(
    'form',
    { class: 'hs-form', onsubmit: (e) => (e.preventDefault(), doSave()) },
    h('label', { class: 'hs-label', for: 'hsInput' }, 'Subagents per one-shot run (automations and chats)'),
    h('div', { class: 'hs-row' }, input, save, tag),
    h('div', { class: 'hint' }, '0–50 · 0 = no limit. Global for Hermes. Every subagent is a separate agent run – the cost grows with their number.'),
    status,
  );
  input.id = 'hsInput';

  const themeSeg = h(
    'div',
    { class: 'seg theme-seg', role: 'radiogroup', 'aria-label': 'Theme' },
    [
      ['auto', 'monitor', 'Auto'],
      ['dark', 'moon', 'Dark'],
      ['light', 'sun', 'Light'],
      ...(window.zbTheme?.presets || []).map((p) => [p.id, null, p.label]), // 250: a two-colour dot instead of an icon
    ].map(([m, ic, lbl]) =>
      h(
        'button',
        {
          type: 'button',
          role: 'radio',
          'data-theme-opt': m,
          'aria-checked': window.zbTheme?.get() === m ? 'true' : 'false',
          class: window.zbTheme?.get() === m ? 'on' : '',
          onclick: (e) => {
            window.zbTheme?.set(m);
            for (const b of themeSeg.children) {
              const on = b.dataset.themeOpt === m;
              b.classList.toggle('on', on);
              b.setAttribute('aria-checked', on ? 'true' : 'false');
            }
            ctx.applyAllTermAppearance();
            e.currentTarget.focus();
          },
        },
        ic ? I(ic, 14) : h('span', { class: `theme-sw sw-${m}`, 'aria-hidden': 'true' }),
        lbl,
      ),
    ),
  );

  // UI density + terminal font size + light terminal toggle
  const curDensity = ux.getPref?.('density') || 'normal';
  const densitySeg = h(
    'div',
    { class: 'seg', role: 'radiogroup', 'aria-label': 'Density' },
    [
      ['normal', 'Comfortable'],
      ['compact', 'Compact'],
    ].map(([d, lbl]) =>
      h(
        'button',
        {
          type: 'button',
          role: 'radio',
          'aria-checked': curDensity === d ? 'true' : 'false',
          class: curDensity === d ? 'on' : '',
          onclick: () => {
            ux.setPref?.('density', d);
            ctx.applyUxPrefs();
            for (const b of densitySeg.children) b.classList.toggle('on', b.textContent === lbl);
          },
        },
        lbl,
      ),
    ),
  );
  const fsLbl = h('span', { class: 'dim small mono' }, `${ux.getPref?.('termFontSize') || 12.5}px`);
  const bumpFs = (delta) => {
    const next = Math.max(10, Math.min(20, Math.round(((ux.getPref?.('termFontSize') || 12.5) + delta) * 2) / 2));
    ux.setPref?.('termFontSize', next);
    fsLbl.textContent = `${next}px`;
    ctx.applyAllTermAppearance();
  };
  const lightTermChk = h('input', {
    type: 'checkbox',
    checked: !!ux.getPref?.('termLight'),
    onchange: (e) => {
      ux.setPref?.('termLight', e.target.checked);
      ctx.applyAllTermAppearance();
    },
  });

  // Notifications & sound settings
  // in a browser the switch is on only with the site's permission – asked here, after this click, never on load
  const notifChk = h('input', {
    type: 'checkbox',
    class: 'notify-toggle',
    checked: !!ux.notifyOn?.(inBrowser()),
    onchange: async (e) => {
      const on = e.target.checked;
      if (on && inBrowser()) {
        const perm = typeof Notification === 'undefined' ? 'unsupported' : await ux.requestNotifyPermission?.();
        if (perm !== 'granted') {
          e.target.checked = false;
          ux.setPref?.('notify', false);
          toast(perm === 'unsupported' ? 'This browser cannot show notifications' : 'Browser notifications not allowed – change it in the site settings', 'warn');
          return;
        }
      }
      ux.setPref?.('notify', on);
      if (on) toast('You will get a notification when an agent waits for you', 'ok');
    },
  });
  const soundChk = h('input', {
    type: 'checkbox',
    checked: !!ux.getPref?.('sound'),
    onchange: (e) => {
      ux.setPref?.('sound', e.target.checked);
      if (e.target.checked) ux.playChime?.('inbox');
    },
  });
  const permNote =
    inBrowser() && typeof Notification !== 'undefined' && Notification.permission === 'denied'
      ? h('div', { class: 'hint warn' }, 'Browser notifications are blocked in site settings.')
      : null;
  // 245: one place for every channel – the standard ones first (this device, Web Push, the notch), ntfy and Telegram
  // folded under "More channels" (same forms as before, phone-pairing.js)
  const notifSec = h(
    'div',
    { class: 'settings-sec notif-settings' },
    h('div', { class: 'set-title' }, 'Notifications'),
    h('div', { class: 'hint notif-intro' }, 'How an agent that waits for you (an approval, a question, input) reaches you. These work without any setup.'),
    h('label', { class: 'chk-row' }, notifChk, h('span', {}, 'System notification when an agent waits for you (approval, question, input) – not while you are looking at it')),
    h('label', { class: 'chk-row' }, soundChk, h('span', {}, 'Subtle sound chime when an agent waits for you'), h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => ux.playChime?.('inbox') }, 'Test')),
    permNote,
    ctx.state.web && window.ccs.webPush ? pushSettings() : null,
    h('div', { class: 'set-sep' }),
  );
  // 192: the notch overlay – the desktop app on a Mac only (main.js keeps the choice in its userData/notch.json)
  const notchChk = h('input', {
    type: 'checkbox',
    class: 'notch-chk',
    checked: ctx.notchV.on,
    onchange: async (e) => {
      const r = await window.ccs.setNotch(e.target.checked).catch(() => null);
      e.target.checked = !!r?.enabled;
      ctx.setNotchOn(!!r?.enabled);
    },
  });
  const notchSec =
    !inBrowser() && window.ccs.setNotch && IS_MAC
      ? h(
          'div',
          { class: 'settings-sec notch-settings' },
          h('div', { class: 'set-title' }, 'Notch'),
          h('label', { class: 'chk-row' }, notchChk, h('span', {}, 'Show sessions at the notch – working, waiting for you, done (all agents)')),
          h('div', { class: 'hint' }, 'A small black pill round the camera, on every desktop. Hover it for the list, click a session to open it here. Also in the menu of the domek icon in the menu bar (Show Notch).'),
          h('div', { class: 'set-sep' }),
        )
      : null;
  const extraChannels = [window.ccs.ntfySettings ? ctx.ntfySec() : null, window.ccs.telegramSettings ? ctx.telegramSec() : null].filter(Boolean);
  const moreSec = extraChannels.length
    ? h(
        'details',
        { class: 'settings-sec more-channels' },
        h('summary', { class: 'set-title more-channels-sum' }, 'More channels', h('span', { class: 'dim small' }, ' · ntfy, Telegram')),
        h('div', { class: 'hint' }, 'Optional. Approve / Deny buttons in the ntfy app or in your own Telegram bot – for a phone without the Home Screen app, or if you live in Telegram. Both need domek serve running (the app starts it).'),
        ...extraChannels,
      )
    : null;

  const look = h(
    'div',
    { class: 'settings-sec appearance-settings' },
    h('div', { class: 'set-title' }, 'Appearance'),
    h('div', { class: 'hs-row hs-row-wrap' }, h('span', { class: 'hs-label' }, 'Theme'), themeSeg),
    h('div', { class: 'hs-row' }, h('span', { class: 'hs-label' }, 'Density'), densitySeg),
    h(
      'div',
      { class: 'hs-row' },
      h('span', { class: 'hs-label' }, 'Terminal font'),
      h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => bumpFs(-1) }, 'A−'),
      fsLbl,
      h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => bumpFs(1) }, 'A+'),
      h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => (ux.setPref?.('termFontSize', 12.5), (fsLbl.textContent = '12.5px'), ctx.applyAllTermAppearance()) }, 'Reset'),
    ),
    h('label', { class: 'chk-row' }, lightTermChk, h('span', {}, 'Use light terminal theme in Light mode')),
    ctx.coarse() ? null : h('div', { class: 'hs-row' }, h('button', { class: 'btn ghost small kb-open', type: 'button', onclick: () => ctx.shortcutsDlg() }, I('keyboard', 14), 'Keyboard shortcuts', h('kbd', {}, '?'))),
    h('div', { class: 'set-sep' }),
  );

  const agentsSec = h(
    'div',
    { class: 'settings-sec agents-settings' },
    h('div', { class: 'set-title' }, 'Agents'),
    ctx.agentsList(h('div', { class: 'ag-list' })),
    window.ccs.contextStatus
      ? h(
          'div',
          { class: 'hs-row' },
          h(
            'button',
            {
              class: 'btn ghost small cx-global-btn',
              type: 'button',
              title: 'Global instructions, skills and MCP servers of each agent',
              onclick: () => (closeModal(), ctx.openContext(null)),
            },
            I('robot', 14),
            'Global context…',
          ),
        )
      : null,
    h('div', { class: 'set-sep' }),
    h('div', { class: 'settings-sec hermes-settings' }, h('div', { class: 'set-title' }, h('span', { class: 'agent-ic agent-hermes' }, 'H'), 'Hermes Agent'), hermesBox),
  );

  // 184: tokens and cost – the phone has no line under the left column, so the sheet opens from here too
  const usageSec =
    window.zbUsage && window.ccs.usage
      ? h(
          'div',
          { class: 'settings-sec usage-settings' },
          h('div', { class: 'set-title' }, 'Stats'),
          h('div', { class: 'hs-row' }, h('button', { class: 'btn ghost small usage-open', type: 'button', onclick: () => window.zbUsage.open() }, I('usage', 14), 'Tokens, cost and work stats…')),
          h('div', { class: 'hint' }, 'Usage by project and agent (plan usage as its API equivalent), how long decisions waited for you, sessions left alone, automation health, agent time.'),
          h('div', { class: 'set-sep' }),
        )
      : null;
  const panes = {
    general: h('div', { class: 'set-pane' }, look, usageSec, ctx.updatesSec()),
    notifications: h('div', { class: 'set-pane' }, notifSec, notchSec, moreSec),
    agents: h('div', { class: 'set-pane' }, agentsSec),
    sessions: h('div', { class: 'set-pane' }, ctx.statusSettings(), window.ccs.sessionSettings ? sessionSettingsSec() : null),
    voice: window.zbDictation ? h('div', { class: 'set-pane' }, window.zbDictation.settingsSection(null, { inDialog: true })) : null,
    phone: h('div', { class: 'set-pane' }, ctx.phonePairingSec()),
    computers: window.ccs.computers ? () => h('div', { class: 'set-pane' }, computersSec()) : null, // 260: made when picked – it asks every computer for its state
    diagnostics: window.zbDiag ? h('div', { class: 'set-pane' }, window.zbDiag.section()) : null,
  };
  const navItems = [
    ['general', 'settings', 'General'],
    ['notifications', 'bell', 'Notifications'],
    ['agents', 'robot', 'Agents'],
    ['sessions', 'terminal', 'Sessions'],
    ...(panes.voice ? [['voice', 'mic', 'Voice']] : []),
    ['phone', 'external', 'Phone & Remote'],
    ...(panes.computers ? [['computers', 'monitor', 'Computers']] : []),
    ...(panes.diagnostics ? [['diagnostics', 'info', 'Diagnostics']] : []),
  ];
  let curTabId = panes[initialTab] ? initialTab : 'general';
  const nav = h('div', { class: 'set-nav', role: 'tablist', 'aria-label': 'Settings categories' });
  const stage = h('div', { class: 'set-stage' });
  const pickTab = (id) => {
    curTabId = id;
    for (const b of nav.children) {
      const on = b.dataset.stab === id;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    syncRoving(nav);
    fill(stage, typeof panes[id] === 'function' ? panes[id]() : panes[id]);
  };
  for (const [id, ic, lbl] of navItems) {
    nav.append(h('button', { type: 'button', role: 'tab', class: 'set-nav-btn', 'data-stab': id, onclick: () => pickTab(id) }, I(ic, 15), h('span', {}, lbl)));
  }
  pickTab(curTabId);
  const body = h('div', { class: 'settings-shell' }, nav, stage);
  openModal(dialogBox('Settings', body, h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Close'), 'settings-dlg settings-tabbed'));

  const show = (r) => {
    if (!r.ok) {
      const missing = r.missing || /not found/i.test(r.error || '');
      fill(
        hermesBox,
        missing
          ? hsState('info', 'Hermes Agent is not installed', 'Install it above to configure Hermes subagent limits.', 'hs-missing')
          : hsState('error', 'Could not read the Hermes config', r.error || '', 'err'),
      );
      return;
    }
    fill(hermesBox, form);
    input.disabled = false;
    input.value = String(r.limit);
    loaded = input.value;
    syncSave();
    tag.textContent = r.default ? 'Hermes default' : r.unlimited ? 'no limit' : '';
    status.textContent = '';
    status.className = 'hint hs-status';
  };
  const doSave = async () => {
    if (save.disabled) return;
    save.disabled = true;
    status.className = 'hint hs-status';
    status.textContent = 'Saving…';
    let r;
    try {
      r = await window.ccs.setHermesSubagents(input.value.trim());
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    if (!r?.ok) {
      syncSave();
      status.className = 'hint err hs-status';
      fill(status, mark('error', r?.error || 'could not save'));
      return;
    }
    hermesSub.value = { ok: true, limit: r.limit, default: false, unlimited: r.unlimited };
    hermesSub.at = Date.now();
    loaded = input.value.trim();
    syncSave();
    tag.textContent = r.unlimited ? 'no limit' : '';
    status.className = 'hint ok hs-status';
    fill(status, mark('check', `saved – ${r.unlimited ? 'no limit' : `${r.limit} subagent${r.limit === 1 ? '' : 's'} per run`}`));
  };
  const r = await loadHermesSub(true);
  if (hermesBox.isConnected || panes.agents) show(r);
}
$('settingsBtn').addEventListener('click', () => settingsDlg());
$('phoneBtn')?.addEventListener('click', () => (ctx.setDrawer(false), ctx.connectPhoneDlg()));
// Feedback (above Settings): a small menu – Report a bug (the report window) / Request a feature (title + idea)
$('feedbackBtn')?.addEventListener('click', (e) =>
  ctx.ctxMenu(
    e,
    [
      [
        h('span', { class: 'mi mi-ic' }, I('bug', 16), h('span', {}, h('span', { class: 'mi-title' }, 'Report a bug'), h('span', { class: 'mi-sub' }, 'Something does not work as it should'))),
        () => (ctx.setDrawer(false), window.zbDiag?.bugReportDlg()),
      ],
      [
        h('span', { class: 'mi mi-ic' }, I('idea', 16), h('span', {}, h('span', { class: 'mi-title' }, 'Request a feature'), h('span', { class: 'mi-sub' }, 'An idea for the app'))),
        () => (ctx.setDrawer(false), window.zbDiag?.featureRequestDlg()),
      ],
    ],
    { above: true },
  ),
);
