// Update badge, automatic updates choice, first-start onboarding, and Learn lessons panel.
import { ctx } from './ctx.js';
import { $, fill, h, I, inBrowser, mark, skel, tilde, toast, withSig } from './helpers.js';

// ---------- update badge (src/update-actions.js behind window.ccs) ----------
// Quiet on purpose: one chip in the top bar, a small popover on click – no modal, no system notification.
export const upd = { status: null, open: false, busy: false, done: null, fail: null, stopped: false };
export async function loadUpdate() {
  try {
    upd.status = await window.ccs.updateStatus();
  } catch {
    upd.status = null;
  }
  const s = upd.status;
  if (s?.result && !upd.done) upd.done = { ...s.result, restart: s.restart }; // updated earlier (another tab / reload)
  // an automatic update finished and this app / server already runs it – one quiet note per device and version
  const au = s?.auto;
  if (au?.updated?.to && au.updated.to === au.runs) {
    let seen = null;
    try {
      seen = localStorage.getItem('zb.autoUpdatedSeen');
      localStorage.setItem('zb.autoUpdatedSeen', au.updated.to);
    } catch {}
    if (seen !== au.updated.to) toast(`Updated to ${au.updated.to}`, 'ok');
  }
  renderUpdate();
  renderUpdAsk();
  if (s?.running && !upd.busy) setTimeout(loadUpdate, 3000); // another page runs it – follow until it ends
}
async function updateNow() {
  upd.busy = true;
  upd.fail = null;
  upd.open = true;
  renderUpdate();
  await new Promise((ok) => setTimeout(ok, 60)); // paint "Updating…" first (the update blocks the backend)
  let r;
  try {
    r = await window.ccs.runUpdate();
  } catch (e) {
    r = { ok: false, message: e.message };
  }
  upd.busy = false;
  if (r.ok) upd.done = r;
  else upd.fail = r;
  upd.open = true;
  renderUpdate();
}
async function dismissUpd() {
  const v = upd.status?.check?.latest;
  upd.open = false;
  if (v) await window.ccs.dismissUpdate(v);
  await loadUpdate();
}
const restartUpd = () => ctx.unsavedFirst('Restarting', 'Restart anyway', restartUpdNow); // 231
async function restartUpdNow() {
  const r = await window.ccs.restartApp();
  if (r?.ok && r.kind === 'exit') {
    upd.stopped = true;
    upd.open = false;
  } else if (r?.local) toast('Restart domek.sh on the computer that runs it'); // a phone – not an error
  else if (!r?.ok) toast(r?.command ? `run on the server: ${r.command}` : `✗ ${r?.error || 'could not restart'}`, 'err');
  renderUpdate();
}
/**
 * the update stopped every old daemon / serve except a serve from before 120 with live sessions (its older code
 * may end them instead of putting them to sleep) – a warning and a button that stops it anyway.
 */
function oldServeWarning(risky, btn) {
  if (!Array.isArray(risky) || !risky.length || !window.ccs.stopOldProcesses) return [];
  const which = risky.map((p) => `pid ${p.pid}${p.port ? `, port ${p.port}` : ''}`).join('; ');
  return [
    h(
      'p',
      { class: 'upd-warn' },
      `⚠ An old domek serve still runs (${which}) with live sessions or runs. Its code is older than sleeping sessions – stopping it may end them. Finish what runs there first, or stop it now.`,
    ),
    h(
      'div',
      { class: 'upd-actions' },
      btn('danger', upd.stopping ? 'Stopping…' : 'Stop old server', stopOldServe, 'stops the old domek serve – its live sessions may end'),
    ),
  ];
}
async function stopOldServe() {
  if (upd.stopping) return;
  upd.stopping = true;
  renderUpdate();
  let r;
  try {
    r = await window.ccs.stopOldProcesses();
  } catch (e) {
    r = { ok: false, log: e.message };
  }
  upd.stopping = false;
  if (upd.done) upd.done = { ...upd.done, risky: r?.risky || [], log: [upd.done.log, r?.log].filter(Boolean).join('\n') };
  toast(r?.ok ? 'old domek serve stopped' : `✗ ${r?.log || 'could not stop it'}`, r?.ok ? undefined : 'err');
  renderUpdate();
}
export function renderUpdate() {
  const s = upd.status;
  const c = s?.check;
  const restart = upd.done?.restart || s?.restart || { kind: 'none' };
  let chip = null;
  let body = null;
  const btn = (cls, text, fn, title) => h('button', { class: `btn ${cls}`, title, onclick: (e) => (e.stopPropagation(), fn()) }, text);
  const logBox = (log) => (log ? h('details', { class: 'upd-log' }, h('summary', {}, 'log'), h('pre', {}, log)) : null);
  if (upd.stopped) {
    chip = ['muted', null, 'server stopped – start domek serve again'];
  } else if (upd.busy || s?.running) {
    chip = ['run', 'pulse', 'Updating…'];
    body = [
      h('div', { class: 'upd-title' }, 'Updating domek.sh…'),
      h('p', { class: 'dim' }, 'Downloading and installing. The app may not respond for a moment.'),
    ];
  } else if (upd.done) {
    chip = ['ok', null, `updated to ${upd.done.version}`];
    let how;
    if (restart.kind === 'relaunch')
      how = [
        h('p', { class: 'dim' }, 'Restart the app to use the new version.'),
        h('div', { class: 'upd-actions' }, btn('primary', 'Restart', restartUpd)),
      ];
    else if (restart.kind === 'exit')
      how = [
        h('p', { class: 'dim' }, 'Restart stops this server – then start it again on the server: ', h('code', {}, 'domek serve')),
        h(
          'div',
          { class: 'upd-actions' },
          btn('primary', 'Stop server', restartUpd, 'ends domek serve; this page goes offline until it is started again'),
        ),
      ];
    else if (restart.kind === 'command')
      how = [h('p', { class: 'dim' }, 'Restart the service on the server:'), h('pre', { class: 'upd-cmd' }, restart.command)];
    else how = [h('p', { class: 'dim' }, 'Restart domek to use the new version.')];
    const wn =
      window.zbWhatsNew && window.ccs.whatsNew
        ? h(
            'div',
            { class: 'upd-actions' },
            btn('ghost', "See what's new", () => ((upd.open = false), renderUpdate(), window.zbWhatsNew.open()), 'the release notes of domek.sh'),
          )
        : null; // 176
    body = [
      h('div', { class: 'upd-title' }, `Updated to ${upd.done.version}`),
      ...how,
      wn,
      ...oldServeWarning(upd.done.risky, btn),
      logBox(upd.done.log),
    ];
  } else if (upd.fail) {
    chip = ['err', null, 'update failed'];
    body = [
      h('div', { class: 'upd-title' }, 'The update failed'),
      h('pre', { class: 'upd-cmd' }, upd.fail.message || 'unknown error'),
      logBox(upd.fail.log),
      h(
        'div',
        { class: 'upd-actions' },
        btn('primary', 'Try again', updateNow),
        btn('ghost', 'Close', () => ((upd.fail = null), (upd.open = false), renderUpdate())),
      ),
    ];
  } else if (s?.auto?.failed && s.auto.mode === 'auto') {
    // an automatic update failed – the old version runs on; tried again after a day
    const f = s.auto.failed;
    chip = ['err', null, 'update failed'];
    body = [
      h('div', { class: 'upd-title' }, 'The automatic update failed'),
      f.partial
        ? h(
            'p',
            { class: 'upd-warn' },
            `The update to ${f.version} stopped half-way: the new files are in place (${f.onDisk}), but a later step failed. Try again, or reinstall: curl -fsSL https://domek.sh | bash`,
          )
        : h(
            'p',
            { class: 'dim' },
            `domek.sh ${f.version} could not be installed – you still have ${c?.current || s.auto.runs || 'the previous version'}, nothing changed. It tries again tomorrow.`,
          ),
      h('pre', { class: 'upd-cmd' }, f.message || 'unknown error'),
      logBox(f.log),
      h(
        'div',
        { class: 'upd-actions' },
        btn('primary', 'Try now', updateNow),
        btn('ghost', 'Hide', dismissAutoFail, 'hide this note (the next automatic try still happens)'),
      ),
    ];
  } else if (c?.available && !c.dismissed) {
    chip = ['accent', null, `${c.latest} available`];
    body = [
      h('div', { class: 'upd-title' }, `domek.sh ${c.latest} is available`),
      h(
        'p',
        { class: 'dim' },
        `You have ${c.current}.${s?.auto?.mode === 'auto' && s.auto.eligible ? ' It installs by itself once nothing runs.' : ''}`,
      ),
      h(
        'div',
        { class: 'upd-actions' },
        btn('primary', 'Update now', updateNow),
        btn('ghost', 'Dismiss', dismissUpd, 'hide until a newer version comes out'),
      ),
    ];
  }
  // the chip's place – the phone's top bar, or the tab bar of a wide window (no bar of its own there)
  const el = $('update');
  if (ctx.isPhone()) {
    if (el.parentNode !== $('topbar')) $('topbar').insertBefore(el, $('filesBtn'));
  } else if (el.parentNode !== $('updSlot')) $('updSlot').append(el);
  if (!chip) return fill(el);
  const [cls, dot, text] = chip;
  const pop =
    upd.open && body
      ? h('div', { class: 'upd-pop', onclick: (e) => e.stopPropagation() }, h('div', { class: 'upd-back' }, ctx.backBtn('upd')), body)
      : null;
  fill(
    $('update'),
    h(
      'button',
      {
        id: 'updBadge',
        class: `chip ${cls} upd-chip`,
        title: 'domek.sh update',
        onclick: (e) => (e.stopPropagation(), (upd.open = !upd.open && !!body), renderUpdate()),
      },
      dot ? h('i', { class: `dot ${dot}` }) : null,
      text,
    ),
    pop,
  );
  // a badge near the right edge (many chips, a narrow window): shift the popover left so it stays on screen
  if (pop) {
    const over = pop.getBoundingClientRect().right - (document.documentElement.clientWidth - 8);
    if (over > 0) pop.style.left = `${-over}px`;
  }
}
async function dismissAutoFail() {
  upd.open = false;
  try {
    await window.ccs.dismissAutoFailure?.();
  } catch {}
  await loadUpdate();
}

// ---------- automatic updates: the choice (asked once – the intro or a card), Settings → General → Updates ----------
// Kept on the server (~/.domek/config.json "updateMode"); changed only on the computer that runs domek.sh.
const canSetUpdMode = () => !!window.ccs.setUpdateMode && (!ctx.state.web || !!ctx.state.web.mainLocal);
const UPD_MODES = [
  ['auto', 'Automatically', 'New versions install by themselves when nothing runs. Recommended.'],
  ['manual', 'Manually', 'A quiet note when one is out – you click Update.'],
];
/** Two radio cards; cur null = none picked yet. */
function updModeChoice(cur, onPick, disabled = false) {
  const box = h('div', { class: 'upd-modes', role: 'radiogroup', 'aria-label': 'Updates' });
  const draw = (v) =>
    fill(
      box,
      UPD_MODES.map(([m, title, text]) =>
        h(
          'button',
          {
            type: 'button',
            role: 'radio',
            class: `upd-mode${v === m ? ' on' : ''}`,
            'data-mode': m,
            'aria-checked': v === m ? 'true' : 'false',
            disabled,
            onclick: () => (draw(m), onPick(m)),
          },
          h('span', { class: 'upd-radio', 'aria-hidden': 'true' }),
          h('span', { class: 'upd-mode-txt' }, h('b', {}, title), h('span', { class: 'dim small' }, text)),
        ),
      ),
    );
  draw(cur);
  return box;
}
async function saveUpdMode(mode) {
  let r;
  try {
    r = await window.ccs.setUpdateMode(mode);
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (!r?.ok) {
    toast(`✗ ${r?.error || 'could not save the update setting'}`, 'err');
    return false;
  }
  if (upd.status?.auto) upd.status.auto = { ...upd.status.auto, mode, ask: false };
  renderUpdAsk();
  renderUpdate();
  return true;
}
const updAsk = { pick: 'auto', saving: false };
/** The first-start question (an install made without a terminal, or an older install): a card, not a modal. */
function renderUpdAsk() {
  let el = document.getElementById('updAsk');
  const show = !!upd.status?.auto?.ask && canSetUpdMode() && !onb.el && !onb.parked;
  if (!show) return void el?.remove();
  if (!el) {
    el = h('div', { id: 'updAsk', class: 'upd-ask', role: 'group', 'aria-label': 'Updates' });
    document.body.append(el);
  }
  const save = async () => {
    updAsk.saving = true;
    renderUpdAsk();
    const ok = await saveUpdMode(updAsk.pick);
    updAsk.saving = false;
    if (ok) toast(updAsk.pick === 'auto' ? 'Automatic updates on' : 'Manual updates – a note shows when a new version is out', 'ok');
    renderUpdAsk();
  };
  fill(
    el,
    h('div', { class: 'upd-ask-top' }, brandLogo(22), h('b', {}, 'How should domek.sh update?')),
    updModeChoice(updAsk.pick, (m) => (updAsk.pick = m)),
    h(
      'div',
      { class: 'upd-ask-acts' },
      h('span', { class: 'dim small' }, 'Change it any time in Settings → General.'),
      h('button', { type: 'button', class: 'btn primary small upd-ask-save', disabled: updAsk.saving, onclick: save }, updAsk.saving ? 'Saving…' : 'Save'),
    ),
  );
}
/** Settings → General → Updates. */
export function updatesSec() {
  const body = h('div', { class: 'upd-set-body' }, h('div', { class: 'hint' }, 'Reading…'));
  const sec = h('div', { class: 'settings-sec updates-settings' }, h('div', { class: 'set-title' }, 'Updates'), body, h('div', { class: 'set-sep' }));
  (async () => {
    let s = upd.status;
    try {
      s = await window.ccs.updateStatus();
      upd.status = s;
    } catch {}
    const a = s?.auto;
    // 176: the release notes from here too
    const wnLink =
      window.zbWhatsNew && window.ccs.whatsNew
        ? h('button', { type: 'button', class: 'linkish wn-set-link', onclick: () => (ctx.closeModal(), window.zbWhatsNew.open()) }, "What's new")
        : null;
    const ver = a?.runs ? h('div', { class: 'hint' }, `This is domek.sh ${a.runs}. `, wnLink) : null;
    if (!a) return fill(body, h('div', { class: 'hint' }, 'Update settings are not available here.'));
    if (!a.eligible) {
      const why =
        a.reason === 'dev'
          ? 'A developer checkout (git, on a branch): it does not install releases by itself – git pull, then Restart when the app asks.'
          : a.reason === 'source'
            ? 'Installed from a source archive without a release checksum, so it does not update by itself – reinstall once with curl -fsSL https://domek.sh | bash.'
            : 'This copy cannot update itself (started through npx or not installed) – install it with curl -fsSL https://domek.sh | bash.';
      return fill(body, h('div', { class: 'hint upd-set-dev' }, why), ver);
    }
    const can = canSetUpdMode();
    const status = h('div', { class: 'hint upd-set-status' });
    fill(
      body,
      updModeChoice(
        a.mode,
        async (m) => {
          if (await saveUpdMode(m))
            fill(
              status,
              mark('check', m === 'auto' ? 'saved – new versions install by themselves when nothing runs' : 'saved – install new versions with the Update button'),
            );
        },
        !can,
      ),
      a.mode ? null : h('div', { class: 'hint' }, 'Not chosen yet – manual until you pick.'),
      a.checkOn ? null : h('div', { class: 'hint warn' }, 'The daily check is off ("updateCheck": false) – no new version is found until it is on.'),
      can ? null : h('div', { class: 'hint' }, 'Change it on the computer that runs domek.sh – in the app, or: ', h('code', {}, 'domek update --mode auto')),
      ver,
      status,
    );
  })();
  return sec;
}

// the code on disk is newer than the running app / serve / daemon (domek update elsewhere, git pull) – a bar
// at the top: "domek.sh was updated – Restart" (snapshot.codeUpdate; not while the "updated to X" chip offers it)
const codeUpd = { restarting: false, hidden: null };
export function renderCodeUpdate() {
  const cu = ctx.state.snap?.codeUpdate || null;
  let bar = document.getElementById('codeBar');
  if (codeUpd.restarting && inBrowser() && !cu && !ctx.asksToStay()) return location.reload(); // the new serve answers – the new page too
  if (!cu || upd.done || codeUpd.hidden === cu.version) return void bar?.remove();
  if (!bar) {
    bar = h('div', { id: 'codeBar', class: 'code-bar', role: 'status' });
    document.body.append(bar);
  }
  const k = cu.restart?.kind || 'none';
  // 127 (P2-6): a phone may take the restart that brings the app back by itself (sessions sleep and wake); stopping
  // serve or a service command stays on the computer – no button that could only end in an error here
  const remote = !!ctx.state.web && !ctx.state.web.localRequest;
  const actBtn = codeUpd.restarting
    ? h('span', { class: 'cb-wait' }, 'Restarting…')
    : remote && (k === 'exit' || k === 'command')
      ? h('span', { class: 'cb-wait' }, 'restart it on the computer')
      : k === 'command'
        ? h('code', { class: 'cb-cmd' }, cu.restart.command)
        : k === 'none'
          ? h('span', { class: 'cb-wait' }, 'restart domek to use it')
          : h(
              'button',
              {
                class: 'btn primary small',
                title: k === 'exit' ? 'stops domek serve – start it again on the server' : 'sessions sleep and wake in the new version',
                onclick: restartCode,
              },
              k === 'exit' ? 'Stop server' : 'Restart',
            );
  const ver = cu.version ? ` (${cu.version})` : '';
  fill(
    bar,
    h('i', { class: 'dot accent' }),
    h('span', { class: 'cb-text' }, `domek.sh was updated${ver} – restart to use the new version`),
    actBtn,
    h('button', { class: 'btn ghost tiny cb-x', title: 'hide until the next update', onclick: () => ((codeUpd.hidden = cu.version), renderCodeUpdate()) }, '×'),
  );
}
/**
 * 146 e2: the server's hello had no caps – its process runs code older than this page (read from disk live). A quiet
 * line at the top (not a dialog): messages are not confirmed until it is restarted. Gone once a newer server answers.
 */
const oldSrv = { on: false, hidden: false };
export function renderOldServer(old) {
  if (typeof old === 'boolean') oldSrv.on = old;
  let bar = document.getElementById('oldSrvBar');
  if (!oldSrv.on || oldSrv.hidden) return void bar?.remove();
  if (!bar) {
    bar = h('div', { id: 'oldSrvBar', class: 'code-bar old-srv', role: 'status' });
    document.body.append(bar);
  }
  fill(
    bar,
    h('i', { class: 'dot warn' }),
    h(
      'span',
      {
        class: 'cb-text',
        title: 'The domek.sh server process started before its code was updated – sent messages cannot be confirmed until it runs the new code.',
      },
      'Server runs older code – restart it',
    ),
    h('button', { class: 'btn ghost tiny cb-x', title: 'hide', onclick: () => ((oldSrv.hidden = true), renderOldServer()) }, '×'),
  );
}
const restartCode = () => ctx.unsavedFirst('Restarting', 'Restart anyway', restartCodeNow); // 231
async function restartCodeNow() {
  codeUpd.restarting = true;
  renderCodeUpdate();
  let r;
  try {
    r = await window.ccs.restartApp();
  } catch (e) {
    r = { ok: false, error: e.message };
  }
  if (r?.ok && r.kind === 'exit') upd.stopped = true;
  if (!r?.ok) {
    codeUpd.restarting = false;
    // a phone asking for a restart only the computer can do → a plain note, not an error
    if (r?.local) toast('Restart domek.sh on the computer that runs it');
    else toast(r?.command ? `run on the server: ${r.command}` : `✗ ${r?.error || 'could not restart'}`, 'err');
  }
  renderCodeUpdate();
  renderUpdate();
}
// web UI: once the server runs the new code again (domek serve started anew / the service restarted – it no longer
// knows about the finished update), reload the page so it gets the new frontend too
setInterval(async () => {
  if (!inBrowser() || !(upd.stopped || upd.done?.restart?.kind === 'command')) return;
  try {
    const s = await window.ccs.updateStatus();
    if (s && !s.result && !s.running && !ctx.asksToStay()) location.reload();
  } catch {} // still down
}, 5000);
// phone ↔ wide – the update chip changes its place, the warning its line
window.matchMedia('(max-width: 600px)').addEventListener('change', () => {
  renderUpdate();
  if (!ctx.state?.snap) return;
  ctx.renderStatus();
  // 152: the phone's start / Overview (three sections + More) ↔ the desktop's cards
  if (ctx.state.proj) ctx.renderMain();
  ctx.renderAll(true);
});
document.addEventListener('click', () => {
  if (!upd.open) return;
  upd.open = false;
  renderUpdate();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && upd.open) {
    e.preventDefault(); // handled – the phone's Esc (closes the top layer) skips it
    upd.open = false;
    renderUpdate();
  }
});

// ---------- 110: the first start – onboarding (agent → first folder → how to use it) and the empty home ----------
// A layer over the app (not a dialog: the folder picker and the agent installer open their own dialogs above it). It
// shows once, while there are no projects; "Skip intro", "Start using domek.sh" or the first project ends it for good
// (localStorage), after that an empty list gets the empty home below.
const ONB_KEY = 'zb.onboarded';
const BRAND_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="bg-app-b" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1e2127"/><stop offset="1" stop-color="#0f1115"/></linearGradient><radialGradient id="gl-app-b" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#eea87c" stop-opacity=".28"/><stop offset="1" stop-color="#eea87c" stop-opacity="0"/></radialGradient></defs><rect width="64" height="64" rx="14.5" fill="url(#bg-app-b)"/><rect x=".6" y=".6" width="62.8" height="62.8" rx="13.9" fill="none" stroke="#fff" stroke-opacity=".09" stroke-width="1.2"/><ellipse cx="32" cy="42" rx="17" ry="11.5" fill="url(#gl-app-b)"/><path d="M12.5 31.5 L29.6 17 Q32 15 34.4 17 L51.5 31.5" fill="none" stroke="#eeedea" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/><rect x="22.2" y="36.1" width="6.6" height="10.8" rx="3.3" fill="#eea87c"/><rect x="35.2" y="36.1" width="6.6" height="10.8" rx="3.3" fill="#eea87c"/></svg>';
// 16–26 px – the bolder master of the logo
const BRAND_SVG_SMALL =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="bg-sm-bs" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1e2127"/><stop offset="1" stop-color="#0f1115"/></linearGradient><radialGradient id="gl-sm-bs" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#eea87c" stop-opacity=".28"/><stop offset="1" stop-color="#eea87c" stop-opacity="0"/></radialGradient></defs><rect width="64" height="64" rx="14.5" fill="url(#bg-sm-bs)"/><rect x=".6" y=".6" width="62.8" height="62.8" rx="13.9" fill="none" stroke="#fff" stroke-opacity=".09" stroke-width="1.2"/><ellipse cx="32" cy="42" rx="17" ry="11.5" fill="url(#gl-sm-bs)"/><path d="M11 32 L29.2 16.6 Q32 14.4 34.8 16.6 L53 32" fill="none" stroke="#eeedea" stroke-width="6.4" stroke-linecap="round" stroke-linejoin="round"/><rect x="20.2" y="36.75" width="8.6" height="12.5" rx="4.3" fill="#eea87c"/><rect x="35.2" y="36.75" width="8.6" height="12.5" rx="4.3" fill="#eea87c"/></svg>';
/** The domek.sh mark – “Peek” (a constant SVG – no user data in it). */
export function brandLogo(size = 56) {
  const s = h('span', { class: 'brand-mark' });
  s.innerHTML = size <= 26 ? BRAND_SVG_SMALL : BRAND_SVG;
  s.style.width = s.style.height = `${size}px`;
  return s;
}
export const onboarded = () => {
  try {
    return !!localStorage.getItem(ONB_KEY);
  } catch {
    return true;
  }
};
const markOnboarded = () => {
  try {
    localStorage.setItem(ONB_KEY, String(Date.now()));
  } catch {}
};
export const onb = { el: null, step: 1, parked: false, pill: null };
/** After every snapshot: open the intro on a fresh install, move on from step 2 once the first folder is added. */
export function onbSync() {
  if (ctx.state.screenshot) return;
  const n = ctx.state.snap?.projects?.length || 0;
  if (onb.parked) return; // an agent's sign-in / installer runs in a terminal tab – the intro comes back after it
  if (!onb.el) {
    if (n) markOnboarded();
    else if (!onboarded()) openOnboarding(1);
    return;
  }
  if (onb.step === 2 && n) {
    markOnboarded();
    onbGo(3);
  }
}
function onbKeys(e) {
  if (!onb.el || ctx.modalOpen()) return;
  if (e.key === 'Escape') return void (e.preventDefault(), closeOnboarding());
  // the app's one-key shortcuts (n, t, a…) stay behind the intro; Tab / Enter / Space on its buttons still work
  if (!e.target?.closest?.('input, textarea')) e.stopPropagation();
}
export function openOnboarding(step = 1) {
  if (!onb.el) {
    onb.el = h('div', { id: 'onboard', class: 'onb', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Welcome to domek.sh' });
    document.body.append(onb.el);
    window.addEventListener('keydown', onbKeys, true);
  }
  onbGo(step);
  renderUpdAsk(); // the intro asks about updates itself
}
/** Steps aside for the agent's terminal (it opens as a tab under the intro); a pill brings the intro back. */
export function parkOnboarding() {
  if (!onb.el) return;
  window.removeEventListener('keydown', onbKeys, true);
  onb.el.remove();
  onb.el = null;
  onb.parked = true;
  onb.pill?.remove();
  onb.pill = h('button', { type: 'button', class: 'onb-resume', onclick: resumeOnboarding }, brandLogo(22), 'Continue the intro');
  document.body.append(onb.pill);
}
export function resumeOnboarding() {
  onb.pill?.remove();
  onb.pill = null;
  if (!onb.parked) return;
  onb.parked = false;
  openOnboarding(onb.step);
}
export function closeOnboarding() {
  markOnboarded();
  learnAuto('welcome'); // the intro = the first lesson
  onb.parked = false;
  onb.pill?.remove();
  onb.pill = null;
  window.removeEventListener('keydown', onbKeys, true);
  const el = onb.el;
  onb.el = null;
  renderUpdAsk(); // skipped before the updates question – the card asks
  if (!el) return;
  el.classList.add('leaving');
  setTimeout(() => el.remove(), 220);
}
/** Ends the intro, then does what the button says (a session, an automation, the Inbox…). */
const onbThen = (fn) => () => (closeOnboarding(), fn());
function onbGo(step) {
  onb.step = step;
  if (!onb.el) return;
  const names = ['Agent', 'Project', 'Get going'];
  const progress = h(
    'ol',
    { class: 'onb-steps', 'aria-label': `Step ${step} of 3` },
    names.map((t, i) =>
      h(
        'li',
        { class: i + 1 < step ? 'done' : i + 1 === step ? 'on' : null },
        h('span', { class: 'onb-dot' }, i + 1 < step ? I('check', 12) : String(i + 1)),
        h('span', { class: 'onb-step-name' }, t),
      ),
    ),
  );
  const body = step === 1 ? onbAgent() : step === 2 ? onbFolder() : onbUse();
  fill(
    onb.el,
    h(
      'div',
      { class: 'onb-card' },
      h(
        'div',
        { class: 'onb-top' },
        h('div', { class: 'onb-brand' }, brandLogo(26), h('b', { class: 'brand-word' }, 'domek', h('span', { class: 'brand-tld' }, '.sh'))),
        h('button', { type: 'button', class: 'linkish onb-skip', onclick: closeOnboarding }, 'Skip intro'),
      ),
      progress,
      h('div', { class: `onb-body onb-s${step}` }, body),
    ),
  );
  requestAnimationFrame(() => onb.el?.querySelector('.onb-body .btn.primary')?.focus());
}
/** Step 1: is there an agent to run? Ready → on; missing → its official installer (051); signed out → sign in. */
function onbAgent() {
  const box = h('div', { class: 'onb-pane' });
  let checked = false;
  const draw = () => {
    if (!box.isConnected && checked) return;
    const list = ctx.agentsInfo.list;
    const ready = (list || []).filter((a) => a.state === 'ready');
    const next = (label = 'Continue', cls = 'primary') =>
      h('button', { type: 'button', class: `btn ${cls} onb-next`, onclick: () => onbGo(2) }, label, cls === 'primary' ? I('enter', 15) : null);
    const acts = [];
    if (!list || ready.length) acts.push(next());
    else {
      const out = list.find((a) => a.state === 'signed-out');
      const a = out || list.find((x) => x.id === 'claude') || list[0];
      const name = ctx.AGENT_NAMES[a.id] || a.id;
      // the sign-in / installer runs in a terminal tab of the app: the intro steps aside and comes back when it ends
      acts.push(
        h(
          'button',
          {
            type: 'button',
            class: 'btn primary onb-agent-act',
            onclick: () => (parkOnboarding(), ctx.agentSetup(out ? 'login' : 'install', a, () => ctx.loadAgents(true).then(draw))),
          },
          I(out ? 'enter' : 'download', 15),
          out ? `Sign in to ${name}…` : `Install ${name}…`,
        ),
      );
      acts.push(next('Later', 'ghost'));
    }
    const rows = list
      ? list.map((a) => {
          const [ic, label, cls] = ctx.AGENT_STATE[a.state] || ctx.AGENT_STATE.missing;
          return h(
            'div',
            { class: `onb-agent ${cls}` },
            h('span', { class: `onb-ag-ic ag-${a.id}` }, ctx.agentLetter(a.id)),
            h('div', { class: 'onb-ag-name' }, h('b', {}, ctx.AGENT_NAMES[a.id] || a.id), a.version ? h('span', { class: 'dim small' }, a.version) : null),
            h('span', { class: `onb-badge ${cls}` }, I(ic, 13), label),
          );
        })
      : [h('div', { class: 'onb-agent dim' }, checked ? 'Could not check the agents here – later: Settings → Agents.' : 'Looking for agents on this machine…')];
    fill(
      box,
      h('div', { class: 'onb-eyebrow' }, 'Welcome to domek.sh'),
      h('h1', {}, ready.length ? 'Your agent is ready' : 'First, an AI agent'),
      h(
        'p',
        { class: 'onb-lead' },
        'domek.sh is a home for coding agents – Claude Code, Hermes Agent, Google Antigravity. They do the work in your folders; domek.sh keeps them running, on schedule and in one place.',
      ),
      h('div', { class: 'onb-agents' }, rows),
      h('div', { class: 'onb-acts' }, acts),
    );
  };
  draw();
  ctx.loadAgents().then(() => ((checked = true), draw()), () => ((checked = true), draw()));
  return box;
}
/** Step 2: the first project folder – the folder picker (024) or one found on this machine. */
function onbFolder() {
  return h(
    'div',
    { class: 'onb-pane' },
    h('h1', {}, 'Add your first project'),
    h(
      'p',
      { class: 'onb-lead' },
      'A project is any folder you work in – a repo, a notes folder, a website. Agents work there, and its automations are kept in it. Nothing leaves your machine.',
    ),
    h(
      'div',
      { class: 'onb-acts' },
      h('button', { type: 'button', class: 'btn primary onb-add', onclick: () => ctx.addFolder() }, I('folder', 15), 'Choose a folder…'),
      h('button', { type: 'button', class: 'btn ghost', onclick: () => onbGo(1) }, 'Back'),
      h('button', { type: 'button', class: 'linkish onb-later', onclick: () => onbGo(3) }, 'Later'),
    ),
    suggestedList(),
  );
}
/** Step 3: how to use it – one line and one button each. */
function onbUse() {
  const has = !!(ctx.state.snap?.projects || []).length;
  // automatic or manual updates – asked here once (Automatically preselected); saved by "Start using domek.sh"
  const askUpd = !!upd.status?.auto?.ask && canSetUpdMode();
  const row = (ic, title, text, btn, fn) =>
    h(
      'div',
      { class: 'onb-use' },
      h('span', { class: 'onb-use-ic' }, I(ic, 18)),
      h('div', { class: 'onb-use-txt' }, h('b', {}, title), h('span', { class: 'dim' }, text)),
      btn ? h('button', { type: 'button', class: 'btn ghost small', onclick: onbThen(fn) }, btn) : null,
    );
  return h(
    'div',
    { class: 'onb-pane' },
    h('h1', {}, has ? 'You are all set' : 'How domek.sh works'),
    h('p', { class: 'onb-lead' }, 'Four things to know – everything else is in the menus.'),
    h(
      'div',
      { class: 'onb-uses' },
      row('chat', 'Work with an agent', 'A live session with Claude Code or Hermes in your project – here and on your phone.', has ? 'New session' : null, () => ctx.sessionDlg()),
      row('clock', 'Automate it', 'Tell an agent what to do and when. It runs on schedule, also with the window closed.', has ? 'New automation' : null, () => ctx.newMenu()),
      row('inbox', 'Answer in the Inbox', 'When an agent needs you – an approval, a question – it waits in the Inbox.', 'Open Inbox', () => ctx.openTab({ type: 'inbox', title: 'Inbox' })),
      window.ccs.pairingInfo ? row('phone', 'Take it with you', 'Pair your phone to follow and answer from anywhere.', 'Connect phone', () => ctx.connectPhoneDlg()) : null,
    ),
    askUpd
      ? h('div', { class: 'onb-upd' }, h('div', { class: 'onb-upd-title' }, I('download', 15), h('b', {}, 'Updates')), updModeChoice(updAsk.pick, (m) => (updAsk.pick = m)))
      : null,
    h(
      'div',
      { class: 'onb-acts' },
      h(
        'button',
        {
          type: 'button',
          class: 'btn primary onb-done',
          onclick: async () => (askUpd && (await saveUpdMode(updAsk.pick)), closeOnboarding()),
        },
        'Start using domek.sh',
      ),
      has ? null : h('button', { type: 'button', class: 'btn ghost', onclick: () => onbGo(2) }, 'Back'),
    ),
  );
}
/** No projects (after the intro): the mark, one sentence, one main action and the folders found on this machine. */
export function emptyHome() {
  return h(
    'div',
    { class: 'empty-home' },
    brandLogo(64),
    h('h2', {}, 'No projects yet'),
    h('p', {}, 'Add a folder you work in. Agents run there, automations keep it going while you are away, and anything that needs you lands in the Inbox.'),
    h(
      'div',
      { class: 'onb-acts' },
      h('button', { type: 'button', class: 'btn primary', onclick: () => ctx.addFolder() }, I('plus', 15), 'Add project folder'),
      h('button', { type: 'button', class: 'btn ghost', onclick: () => openOnboarding(1) }, 'Show the intro'),
    ),
    suggestedList(),
  );
}
/** "Found on this machine": up to 5 suggested project folders, one click adds one. */
function suggestedList() {
  const sugWrap = h('div', { class: 'onb-sug' });
  if (window.ccs.suggestedProjects) {
    window.ccs
      .suggestedProjects()
      .then((r) => {
        const list = (r?.projects || r?.dirs || []).slice(0, 5);
        if (!list.length || !sugWrap.isConnected) return;
        fill(
          sugWrap,
          h('div', { class: 'dim small onb-sug-title' }, 'Detected on this machine'),
          h(
            'div',
            { class: 'onb-sug-list' },
            list.map((d) => {
              const p = typeof d === 'string' ? d : d.path || d.dir;
              const name = (typeof d === 'object' && d.name) || p.split('/').pop();
              return h(
                'button',
                {
                  type: 'button',
                  class: 'btn ghost small onb-sug-item',
                  title: p,
                  onclick: async () => {
                    const cmd = (await window.ccs.defaultCommand?.()) || 'claude';
                    const res = await window.ccs.saveProject(p, cmd, {});
                    if (res?.ok) {
                      toast(`Added ${name}`, 'ok');
                      await ctx.refresh();
                      ctx.selectProject(res.dir || p);
                      if (res.pending) ctx.approveDlg({ dir: res.dir || p, name });
                    } else toast(`✗ ${res?.error || 'could not add'}`, 'err');
                  },
                },
                I('folder', 14),
                h('span', {}, name),
                h('span', { class: 'dim small mono' }, tilde(p)),
              );
            }),
          ),
        );
      })
      .catch(() => {});
  }
  return sugWrap;
}

// ---------- 130: Learn – short lessons about the app; the progress lives on the server (src/learn.js, learn.json) ----------
// The left column's Learn row (a ring + "3/14", in the drawer on a phone), the panel (groups → lessons with Show me /
// Mark as done / Skip), the spotlight of Show me and one "Next to learn" line on All projects (closed for good).
// Lessons tick themselves off from the data (server) or from a few signals only the page sees (learnAuto: the intro
// done, an Inbox answer, a session started, dictation used).
export const learnV = { s: null, at: 0, p: null, again: false, mt: undefined, open: null, body: null, sent: new Set(), spot: null };
const learnKey = () => (learnV.s ? `${learnV.s.done}/${learnV.s.total}:${learnV.s.next?.id || ''}:${learnV.s.hintDismissed ? 1 : 0}` : '');
/** The state from the server – at most every 30 s unless forced (refresh() calls it on every snapshot). */
export function learnLoad(force = false) {
  if (!window.ccs.learnState) return Promise.resolve(null);
  if (learnV.p) {
    if (force) learnV.again = true; // a change came in while this answer was on its way – ask once more after it
    return learnV.p;
  }
  if (!force && learnV.s && Date.now() - learnV.at < 30e3) return Promise.resolve(learnV.s);
  learnV.at = Date.now();
  learnV.p = window.ccs
    .learnState()
    .then(
      (s) => (s?.ok && learnSet(s), learnV.s),
      () => learnV.s,
    )
    .finally(() => {
      learnV.p = null;
      if (learnV.again) (learnV.again = false), learnLoad(true);
    });
  return learnV.p;
}
function learnSet(s) {
  const before = learnKey();
  learnV.s = s;
  learnV.at = Date.now();
  learnSync();
  // "Next to learn" sits on All projects and on a project's Overview – the shown one is drawn again
  if (learnKey() !== before) {
    if (!$('allp').classList.contains('hidden')) ctx.renderAll(true);
    else if (ctx.state.proj && ctx.state.snap) ctx.renderMain();
  }
  // the intro done (or skipped) = the first lesson; a live session open = "Start a live session"
  if (onboarded() && !onb.el) learnAuto('welcome');
  if (ctx.state.snap?.active > 0) learnAuto('session');
}
/** A lesson done by using it – stored only if the user never marked, skipped or undid it (server: action 'auto'). */
export function learnAuto(id) {
  const l = learnV.s?.lessons.find((x) => x.id === id);
  if (!l || l.state !== 'open' || learnV.sent.has(id) || !window.ccs.learnMark) return;
  learnV.sent.add(id);
  window.ccs.learnMark(id, 'auto').then(
    (s) => s?.ok && learnSet(s),
    () => {},
  );
}
window.zbLearnAuto = learnAuto; // dictation.js: a dictation turned into text
async function learnMark(id, action) {
  let s;
  try {
    s = await window.ccs.learnMark(id, action);
  } catch (e) {
    s = { ok: false, error: e.message };
  }
  if (!s?.ok) return void toast(`✗ ${s?.error || 'not saved'}`, 'err');
  if ((action === 'done' || action === 'skip') && learnV.open === id) learnV.open = s.next?.id || null; // on to the next one
  learnSet(s);
  if (action === 'dismissHint') toast('Hidden – Learn stays in the left column', 'info');
}
/** The progress ring (SVG built with the DOM, no data in markup). */
function learnRing(done, total, size = 18) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('class', 'learn-ring');
  svg.setAttribute('aria-hidden', 'true');
  const c = 2 * Math.PI * 8;
  for (const cls of ['lr-bg', 'lr-fg']) {
    const e = document.createElementNS(NS, 'circle');
    e.setAttribute('cx', '10');
    e.setAttribute('cy', '10');
    e.setAttribute('r', '8');
    e.setAttribute('class', cls);
    if (cls === 'lr-fg') {
      e.setAttribute('stroke-dasharray', `${(c * (total ? done / total : 0)).toFixed(2)} ${c.toFixed(2)}`);
      e.setAttribute('transform', 'rotate(-90 10 10)');
    }
    svg.append(e);
  }
  return svg;
}
/** The left column's row + an open panel follow the state. */
function learnSync() {
  const s = learnV.s;
  const btn = $('learnBtn');
  if (btn && s) {
    btn.classList.remove('hidden');
    const all = s.done >= s.total;
    fill(
      btn,
      h('span', { class: 'ic learn-ic' }, learnRing(s.done, s.total)),
      h('span', { class: 'side-main' }, 'Learn'),
      h('span', { class: `learn-count${all ? ' all' : ''}` }, all ? I('check', 13) : `${s.done}/${s.total}`),
    );
    btn.title = `Learn domek.sh – ${s.done} of ${s.total} lessons done`;
  }
  if (learnV.body?.isConnected && s) fill(learnV.body, learnPanelBody());
}
/** `code` in a lesson's text → <code> (text nodes only). */
const learnText = (t) =>
  String(t)
    .split(/`([^`]+)`/)
    .map((x, i) => (i % 2 ? h('code', {}, x) : x));
export function learnDlg(openId = null) {
  ctx.setDrawer(false);
  learnV.open = openId || learnV.s?.next?.id || null;
  learnV.body = h('div', { class: 'learn-body' }, learnV.s ? learnPanelBody() : skel(6));
  ctx.openModal(ctx.dialogBox('Learn domek.sh', learnV.body, null, 'learn-dlg'));
  learnLoad(true);
  if (openId) requestAnimationFrame(() => learnV.body?.querySelector(`[data-lesson="${CSS.escape(openId)}"]`)?.scrollIntoView({ block: 'nearest' }));
}
function learnPanelBody() {
  const s = learnV.s;
  const all = s.done >= s.total;
  const head = h(
    'div',
    { class: 'learn-head' },
    learnRing(s.done, s.total, 46),
    h(
      'div',
      { class: 'learn-head-txt' },
      h('b', {}, all ? 'All lessons done' : `${s.done} of ${s.total} done`),
      h('span', { class: 'dim small' }, 'Short lessons about what domek.sh can do. Most tick themselves off when you use the feature.'),
    ),
  );
  const groups = s.groups.map((g) => {
    const ls = s.lessons.filter((l) => l.group === g.id);
    return h(
      'section',
      { class: 'learn-group' },
      h('div', { class: 'learn-gtitle' }, h('span', {}, g.title), h('span', { class: 'dim' }, `${ls.filter((l) => l.state === 'done').length}/${ls.length}`)),
      ls.map(learnRow),
    );
  });
  const foot = s.hintDismissed
    ? h(
        'div',
        { class: 'learn-foot' },
        h('button', { type: 'button', class: 'linkish small', onclick: () => learnMark(null, 'showHint') }, 'Show “Next to learn” on All projects and Overview again'),
      )
    : null;
  return [head, groups, foot];
}
function learnRow(l) {
  const open = learnV.open === l.id;
  const mk = h('span', { class: `learn-mk ${l.state}` }, l.state === 'done' ? I('check', 12) : l.state === 'skipped' ? I('skip', 10) : null);
  const top = h(
    'button',
    {
      type: 'button',
      class: 'learn-top',
      'data-row': `learn:${l.id}`,
      'aria-expanded': open ? 'true' : 'false',
      onclick: () => ((learnV.open = open ? null : l.id), learnSync()),
    },
    mk,
    h('span', { class: 'learn-title' }, l.title),
    l.state === 'skipped' ? h('span', { class: 'learn-tag' }, 'skipped') : null,
    I(open ? 'chevron-down' : 'chevron-right', 13),
  );
  const btn = (cls, label, fn, kind = 'ghost') => h('button', { type: 'button', class: `btn ${kind} small ${cls}`, onclick: fn }, label);
  const detail = open
    ? h(
        'div',
        { class: 'learn-detail' },
        h('p', {}, learnText(l.text)),
        l.state === 'done' ? h('div', { class: 'dim small learn-when' }, mark('check', l.auto ? ' Done – you used it' : ' Marked as done')) : null,
        h(
          'div',
          { class: 'learn-acts' },
          btn('learn-show', 'Show me', () => learnShow(l), 'primary'),
          l.state === 'open'
            ? btn('learn-done', 'Mark as done', () => learnMark(l.id, 'done'))
            : btn('learn-undo', l.state === 'done' ? 'Mark as not done' : 'Undo skip', () => learnMark(l.id, 'undo')),
          l.state === 'open' ? h('button', { type: 'button', class: 'linkish learn-skip', onclick: () => learnMark(l.id, 'skip') }, 'Skip') : null,
        ),
      )
    : null;
  return h('div', { class: `learn-row ls-${l.state}${open ? ' expanded' : ''}`, 'data-lesson': l.id }, top, detail);
}
/** "Next to learn" on All projects and on a project's Overview – one line (two on a narrow screen), closed for good
 * with × in both places at once (hintDismissed). Kept as the same node while it does not change (patchKids). */
export function learnHint() {
  const s = learnV.s;
  if (!s?.next || s.hintDismissed || ctx.state.screenshot) return null;
  const l = s.lessons.find((x) => x.id === s.next.id);
  if (!l) return null;
  return withSig(
    h(
      'div',
      { class: 'learn-hint', role: 'note', 'data-keep': 'learn-hint' },
      h('span', { class: 'learn-hint-ic' }, learnRing(s.done, s.total, 20)),
      h(
        'button',
        { type: 'button', class: 'learn-hint-txt', title: 'Open Learn', onclick: () => learnDlg(l.id) },
        h('span', { class: 'dim' }, 'Next to learn: '),
        h('b', {}, l.title),
      ),
      h('button', { type: 'button', class: 'btn ghost tiny learn-hint-show', onclick: () => learnShow(l) }, 'Show me'),
      h(
        'button',
        {
          type: 'button',
          class: 'x learn-hint-x',
          title: 'Hide for good (Learn stays in the left column)',
          'aria-label': 'Hide for good',
          onclick: () => learnMark(null, 'dismissHint'),
        },
        I('close', 13),
      ),
    ),
  );
}
const learnWait = (ms) => new Promise((ok) => setTimeout(ok, ms));
/** The first of the selectors that is drawn (a size, not in a hidden part). */
function learnTarget(sels = []) {
  for (const sel of sels)
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && !el.closest('.hidden')) return el;
    }
  return null;
}
/** Show me: the panel closes, the view opens, the element gets a ring; nothing to point at → its tip. */
async function learnShow(l) {
  if (ctx.modalOpen()) ctx.closeModal();
  await learnWait(60);
  if (!(await learnGo(l.show, l.title))) toast(l.show?.tip || 'Not on this screen', 'info', { ms: 6000 });
}
async function learnGo(sh, label) {
  if (await learnGo1(sh, label)) return true;
  return sh?.else ? learnGo1(sh.else, label) : false;
}
async function learnGo1(sh, label) {
  if (!sh || !sh.targets?.length) return false;
  const v = sh.view;
  if (v === 'all') ctx.activateTab('all');
  else if (v === 'overview') {
    if (!ctx.state.dir) return false;
    if (ctx.isPhone()) ctx.selectProject(ctx.state.dir);
    else ctx.activateTab('overview');
  } else if (v === 'inbox') ctx.openTab({ type: 'inbox', title: 'Inbox' });
  else if (v?.startsWith('settings:')) {
    // a tab this page has not got (Voice without dictation, e.g. on a phone): not opened at all – the tip says where
    const tab = v.slice(9);
    if ((tab === 'voice' && !window.zbDictation) || (tab === 'diagnostics' && !window.zbDiag)) return false;
    ctx.settingsDlg(tab);
  }
  await learnWait(v?.startsWith('settings:') ? 500 : 320);
  if (v === 'drawer' && ctx.isPhone()) ctx.setDrawer(true);
  // a folded part (a <details>) holding the first target is opened, so the row itself gets the ring
  if (sh.expand)
    for (const d of document.querySelectorAll(sh.expand)) if (d.tagName === 'DETAILS' && !d.open && d.querySelector(sh.targets[0])) d.open = true;
  const el = learnTarget(sh.targets);
  if (!el) {
    if (v?.startsWith('settings:') && ctx.modalOpen()) ctx.closeModal();
    return v === 'drawer' && ctx.isPhone() ? (ctx.setDrawer(false), false) : false;
  }
  if (ctx.isPhone() && el.closest('#sidebar') && !document.body.classList.contains('drawer')) ctx.setDrawer(true);
  await learnWait(ctx.isPhone() ? 300 : 0);
  learnSpot(el, label);
  return true;
}
/** A ring over the element (fixed, above dialogs and the drawer) + its label; gone after a click, a key or 6 s. */
function learnSpot(el, label) {
  learnSpotOff();
  try {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  } catch {}
  const ring = h('div', { class: 'learn-spot', 'aria-hidden': 'true' });
  const bub = label ? h('div', { class: 'learn-spot-tip', role: 'status' }, label) : null;
  document.body.append(ring);
  if (bub) document.body.append(bub);
  const place = () => {
    if (!el.isConnected) return learnSpotOff();
    const r = el.getBoundingClientRect();
    const pad = 5;
    Object.assign(ring.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + 2 * pad}px`, height: `${r.height + 2 * pad}px` });
    if (!bub) return;
    const bw = bub.offsetWidth;
    const bh = bub.offsetHeight;
    const x = Math.min(Math.max(8, r.left + r.width / 2 - bw / 2), window.innerWidth - bw - 8);
    let y = r.bottom + pad + 8;
    if (y + bh > window.innerHeight - 8) y = r.top - pad - 8 - bh;
    Object.assign(bub.style, { left: `${x}px`, top: `${Math.max(8, y)}px` });
  };
  place();
  const once = () => learnSpotOff();
  learnV.spot = {
    ring,
    bub,
    once,
    iv: setInterval(place, 100),
    t: setTimeout(once, 6000),
    on: setTimeout(() => (window.addEventListener('pointerdown', once, true), window.addEventListener('keydown', once, true)), 80),
  };
}
function learnSpotOff() {
  const s = learnV.spot;
  if (!s) return;
  learnV.spot = null;
  clearInterval(s.iv);
  clearTimeout(s.t);
  clearTimeout(s.on);
  window.removeEventListener('pointerdown', s.once, true);
  window.removeEventListener('keydown', s.once, true);
  s.ring.remove();
  s.bub?.remove();
}
$('learnBtn')?.addEventListener('click', () => learnDlg());
