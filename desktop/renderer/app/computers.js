// Settings → Computers (260): the other computers this one is paired with (src/server/computers.js). The list comes at
// once, each row then asks for its own state – a computer that does not answer holds up only its own row.
import { ctx } from './ctx.js';
import { busyBtn, fill, h, humanError, I, skel, toast } from './helpers.js';

/** Added, renamed and removed only on the main computer (serve answers 403 elsewhere) – a phone sees the list. */
const canEdit = () => !ctx.state.web || !!ctx.state.web.mainLocal;
const call = (fn, ...args) => fn(...args).catch((e) => ({ ok: false, error: humanError(e.message) }));
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};
/** A sentence of the server with its commands (`…`) as code. */
const rich = (text) => String(text || '').split('`').map((s, i) => (i % 2 ? h('code', {}, s) : s));
const STATE = { online: 'Online', offline: 'Offline', revoked: 'Access ended' };

/** One computer. redraw(): the list again (after a removal). */
function computerRow(c, { edit, redraw, say }) {
  const dot = h('span', { class: 'comp-dot', 'aria-hidden': 'true' });
  const st = h('span', { class: 'comp-state' }, 'Checking…');
  const detail = h('div', { class: 'hint comp-detail', hidden: true });
  const name = h('div', { class: 'comp-name' }, c.name);
  const acts = h('div', { class: 'comp-acts' });
  const row = h('li', { class: 'comp-row', 'data-id': c.id }, dot, h('div', { class: 'comp-main' }, name, h('div', { class: 'comp-sub' }, st, h('span', { class: 'comp-host' }, hostOf(c.url))), detail), acts);

  const buttons = (focus = null) => {
    if (!edit) return;
    const ren = h('button', { class: 'btn ghost tiny comp-rename', type: 'button', 'aria-label': `Rename ${c.name}`, onclick: rename }, 'Rename');
    const rem = h('button', { class: 'btn ghost tiny comp-remove', type: 'button', 'aria-label': `Remove ${c.name}`, onclick: askRemove }, 'Remove');
    fill(acts, ren, rem);
    if (focus) (focus === 'rename' ? ren : rem).focus();
  };
  const showName = () => {
    fill(name, c.name);
    buttons('rename');
  };
  function rename() {
    const inp = h('input', { type: 'text', class: 'ntfy-input comp-name-input', maxlength: '60', autocomplete: 'off', spellcheck: 'false', 'aria-label': `New name of ${c.name}` });
    inp.value = c.name;
    const save = h('button', { class: 'btn primary tiny', type: 'button' }, 'Save');
    const done = () =>
      busyBtn(save, 'Saving…', async () => {
        const r = await call(window.ccs.computerRename, c.id, inp.value);
        if (!r.ok) return say(r.error, true);
        c.name = r.computer.name;
        ctx.loadMachines();
        say('');
        showName();
        check(); // the sentences name the computer
      });
    save.onclick = done;
    inp.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        done();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation(); // only the renaming, not the whole dialog
        showName();
      }
    };
    fill(name, inp);
    fill(acts, save, h('button', { class: 'btn ghost tiny', type: 'button', onclick: showName }, 'Cancel'));
    inp.focus();
    inp.select();
  }
  function askRemove() {
    const yes = h('button', { class: 'btn danger tiny comp-remove-yes', type: 'button' }, 'Remove');
    yes.onclick = () =>
      busyBtn(yes, 'Removing…', async () => {
        const r = await call(window.ccs.computerRemove, c.id);
        if (!r.ok) return say(r.error, true);
        if (r.note) say(r.note);
        else {
          say('');
          toast(`${c.name} removed`);
        }
        redraw();
      });
    const no = h('button', { class: 'btn ghost tiny', type: 'button', onclick: () => buttons('remove') }, 'Keep');
    fill(acts, h('span', { class: 'comp-ask' }, 'Remove?'), yes, no);
    no.focus(); // Enter pressed twice must not remove it
  }
  async function check() {
    const r = await call(window.ccs.computerStatus, c.id);
    if (!row.isConnected) return;
    const state = r.ok ? r.state : 'offline';
    row.dataset.state = state;
    row.classList.toggle('warn', state === 'online' && !!r.detail);
    st.textContent = r.ok ? STATE[state] + (state === 'online' && r.version ? ` · ${r.version}` : '') : 'Unknown';
    fill(detail, ...rich(r.ok ? r.detail : r.error));
    detail.hidden = !detail.textContent;
  }
  buttons();
  return { row, check };
}

export function computersSec() {
  const edit = canEdit();
  const list = h('div', { class: 'comp-list-box' }, skel(2));
  const status = h('div', { class: 'hint comp-status', role: 'status' });
  const say = (text, err = false) => {
    fill(status, ...rich(text));
    status.classList.toggle('err', !!err);
    if (text) status.scrollIntoView({ block: 'nearest' }); // under a long list it would go unseen
  };
  const again = h('button', { class: 'btn ghost tiny comp-again', type: 'button', hidden: true, onclick: () => load() }, I('refresh', 13), 'Check again');

  async function load() {
    const r = await call(window.ccs.computers);
    ctx.machinesChanged(r); // the switcher; a removed computer's memory goes
    if (!r.ok) {
      again.hidden = false;
      return void fill(list, h('div', { class: 'hint err' }, r.error || 'The list of computers could not be read.'));
    }
    again.hidden = !r.computers.length;
    if (!r.computers.length) {
      return void fill(list, h('div', { class: 'hint comp-empty' }, edit ? 'No other computers yet.' : 'No other computers yet. Add them on the computer that runs domek.sh.'));
    }
    const rows = r.computers.map((c) => computerRow(c, { edit, redraw: load, say }));
    fill(list, h('ul', { class: 'comp-list', 'aria-label': 'Computers' }, ...rows.map((x) => x.row)));
    for (const x of rows) x.check();
  }

  const link = h('input', { type: 'text', name: 'computerLink', class: 'ntfy-input comp-link', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'https://…/?pair=…', 'aria-label': 'Pairing link from the other computer' });
  const add = h('button', { class: 'btn primary small comp-add', type: 'submit' }, 'Add');
  const form = h(
    'form',
    {
      class: 'comp-form',
      onsubmit: (e) => {
        e.preventDefault();
        if (!link.value.trim()) return void link.focus();
        say('');
        busyBtn(add, 'Connecting…', async () => {
          const r = await call(window.ccs.computerAdd, link.value);
          if (!r.ok) return say(r.error, true);
          link.value = ''; // the code in it is used up
          say(r.repaired ? `${r.computer.name} is connected again.` : `${r.computer.name} added.`);
          await load();
        });
      },
    },
    h('div', { class: 'comp-form-title' }, 'Add a computer'),
    h(
      'ol',
      { class: 'comp-steps' },
      h('li', {}, 'On the other computer, install domek.sh and keep it running (the app, or ', h('code', {}, 'domek serve'), ').'),
      h('li', {}, 'Let it be reached over Tailscale: ', h('code', {}, 'tailscale serve --bg 7788')),
      h('li', {}, 'Run ', h('code', {}, 'domek serve pair'), ' there and paste the link here. It works once, for 10 minutes.'),
    ),
    h('div', { class: 'hs-row' }, link, add),
  );
  const box = h(
    'div',
    { class: 'settings-sec computers-settings' },
    h('div', { class: 'set-title' }, h('span', { class: 'comp-title' }, 'Computers'), again),
    list,
    edit ? form : h('div', { class: 'hint' }, 'Computers are added and removed on the computer that runs domek.sh (the app or a browser there).'),
    status,
    h('div', { class: 'hint comp-access' }, 'Whoever can use this computer’s domek.sh, including every paired phone, gets full access to all computers on this list, like SSH.'),
  );
  load();
  return box;
}
