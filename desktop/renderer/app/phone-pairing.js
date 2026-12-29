// Phone & remote access pairing (QR, Tailscale), PWA Home Screen guide, ntfy, and Telegram notification channels.
import { ctx } from './ctx.js';
import { busyBtn, fill, h, humanError, I, inBrowser, skel, toast } from './helpers.js';
/**
 * Settings → Notifications → More channels → ntfy – Inbox requests as pushes on the phone (ntfy app), approvals with Approve /
 * Deny buttons that reach domek serve at the address set here (Tailscale). Saved in ~/.domek/config.json.
 */
export function ntfySec() {
  const box = h('div', { class: 'settings-sec ntfy-settings' }, h('div', { class: 'set-title' }, 'Push to phone (ntfy)'));
  const inp = (name, label, extra = {}) => h('input', { type: 'text', name, class: 'ntfy-input', autocomplete: 'off', spellcheck: 'false', 'aria-label': label, ...extra });
  const enabled = h('input', { type: 'checkbox', name: 'ntfyEnabled' });
  const server = inp('ntfyServer', 'ntfy server', { placeholder: 'https://ntfy.sh' });
  const topic = inp('ntfyTopic', 'Topic');
  const token = inp('ntfyToken', 'Access token', { type: 'password', placeholder: 'optional' });
  const base = inp('ntfyBase', 'Address of this server', { placeholder: 'http://100.x.y.z:7788' });
  const status = h('div', { class: 'hint ntfy-status', role: 'status' });
  const save = h('button', { class: 'btn primary ntfy-save', type: 'submit' }, 'Save');
  const test = h('button', { class: 'btn ghost small ntfy-test', type: 'button' }, 'Send test');
  const tokenOff = h('button', { class: 'btn ghost tiny ntfy-token-off', type: 'button', hidden: true }, 'Remove');
  const suggest = h('select', { class: 'dict-lang ntfy-suggest', 'aria-label': 'Use a pairing address', hidden: true });
  let hasToken = false;
  let dropToken = false;
  const patch = () => {
    const p = { enabled: enabled.checked, server: server.value.trim(), topic: topic.value.trim(), baseUrl: base.value.trim() };
    if (token.value.trim()) p.token = token.value.trim();
    else if (dropToken) p.token = '';
    return p;
  };
  const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
  const show = (r) => {
    if (!r?.ok) return void (status.textContent = r?.error || 'not available');
    enabled.checked = !!r.enabled;
    server.value = r.server || '';
    topic.value = r.topic || '';
    base.value = r.baseUrl || '';
    token.value = '';
    hasToken = !!r.hasToken;
    dropToken = false;
    token.placeholder = hasToken ? 'saved – type to replace' : 'optional';
    tokenOff.hidden = !hasToken;
    const bits = [];
    if (r.last) bits.push(r.last.ok ? `Last push: ${when(r.last.at)}` : `Last push failed: ${r.last.error}`);
    if (r.lastPing) bits.push(`Test button pressed: ${when(r.lastPing)}`);
    status.textContent = bits.join(' · ');
  };
  tokenOff.onclick = () => {
    dropToken = true;
    tokenOff.hidden = true;
    token.placeholder = 'removed on Save';
  };
  test.onclick = async () => {
    test.disabled = true;
    status.textContent = 'Sending…';
    const r = await window.ccs.ntfyTest(patch()).catch((e) => ({ ok: false, error: e.message }));
    test.disabled = false;
    status.textContent = r?.ok ? `Sent to ${r.sentTo} – check the ntfy app on your phone.` : r?.error || 'not sent';
  };
  const form = h(
    'form',
    {
      class: 'ntfy-form',
      onsubmit: async (e) => {
        e.preventDefault();
        save.disabled = true;
        const r = await window.ccs.setNtfySettings(patch()).catch((err) => ({ ok: false, error: err.message }));
        save.disabled = false;
        if (!r?.ok) return void (status.textContent = r?.error || 'not saved');
        show(r);
        status.textContent = r.enabled ? 'Saved – new approvals and questions go to your phone.' : 'Saved – pushes are off.';
      },
    },
    h('div', { class: 'hint' }, 'Approvals and questions from the Inbox as notifications in the ntfy app (iPhone / Android). Approvals get Approve / Deny buttons; a question with up to 3 options gets a button per option.'),
    h('label', { class: 'chk-row' }, enabled, h('span', {}, 'Send Inbox requests to ntfy')),
    h('label', { class: 'hs-label' }, 'Server'),
    h('div', { class: 'hs-row' }, server),
    h('label', { class: 'hs-label' }, 'Topic'),
    h(
      'div',
      { class: 'hs-row' },
      topic,
      h(
        'button',
        {
          class: 'btn ghost tiny',
          type: 'button',
          title: 'A new random topic',
          onclick: () => (topic.value = `domek-${Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'[b & 63]).join('')}`),
        },
        'New',
      ),
    ),
    h('div', { class: 'hint' }, 'The topic works like a password: anyone who knows it can read these notifications. Subscribe to it in the ntfy app.'),
    h('label', { class: 'hs-label' }, 'Access token (own server with login)'),
    h('div', { class: 'hs-row' }, token, tokenOff),
    h('label', { class: 'hs-label' }, 'Address of this server for the buttons'),
    h('div', { class: 'hs-row' }, base, suggest),
    h('div', { class: 'hint' }, 'What your phone opens to reach domek serve, e.g. its Tailscale address. Empty = no buttons and no link. A button works once, for 30 minutes.'),
    h('div', { class: 'hs-row' }, save, test),
    status,
  );
  box.append(form, h('div', { class: 'set-sep' }));
  channelLockOnPhone(box);
  window.ccs
    .ntfySettings()
    .then(show)
    .catch((e) => (status.textContent = e.message));
  // the server's addresses as ready answers for "Address of this server" (127: serveAddresses – no pairing code made)
  serverAddresses()
    .then((info) => {
      const urls = (info?.urls || []).filter((u) => u.kind !== 'local').map((u) => ({ label: u.label, url: u.url.replace(/[?#].*$/, '').replace(/\/+$/, '') }));
      if (!urls.length) return;
      fill(suggest, h('option', { value: '' }, 'Use…'), ...urls.map((u) => h('option', { value: u.url }, u.label)));
      suggest.hidden = false;
      suggest.onchange = () => suggest.value && ((base.value = suggest.value), (suggest.value = ''));
    })
    .catch(() => {});
  return box;
}
/** 127 (P2-1): the server's addresses without a pairing code; an older desktop app / serve without it: pairingInfo. */
export function serverAddresses() {
  if (window.ccs.serveAddresses) return window.ccs.serveAddresses();
  return window.ccs.pairingInfo ? window.ccs.pairingInfo() : Promise.resolve(null);
}
/**
 * 127 (P2-2): a notification channel (ntfy server, Telegram bot and pairing) is set on the computer that runs domek.sh –
 * a phone or another computer sees it read-only (serve answers 403 there). A disabled fieldset also covers the buttons
 * the section adds later (Pair / Unpair).
 */
function channelLockOnPhone(box) {
  if (!ctx.state.web || ctx.state.web.localRequest) return;
  const fs = h('fieldset', { class: 'remote-lock' });
  fs.disabled = true;
  fs.append(...[...box.childNodes].slice(1)); // all but the section title
  box.append(
    h('div', { class: 'hint remote-lock-note' }, 'Change this on the computer that runs domek.sh (the app or a browser there) – a channel set from a phone would keep working after the phone is unpaired.'),
    fs,
  );
}
/**
 * Settings → Notifications → More channels → Telegram – one bot of the user (token from @BotFather, kept on the server: only
 * "saved" comes back), paired with one Telegram account by a code (/start <code>); Inbox requests arrive with buttons.
 */
export function telegramSec() {
  const box = h('div', { class: 'settings-sec tg-settings' }, h('div', { class: 'set-title' }, 'Telegram'));
  const inp = (name, label, extra = {}) => h('input', { type: 'text', name, class: 'ntfy-input', autocomplete: 'off', spellcheck: 'false', 'aria-label': label, ...extra });
  const token = inp('tgToken', 'Bot token', { type: 'password', placeholder: '123456789:AAH… from @BotFather' });
  const saveToken = h('button', { class: 'btn primary small tg-save-token', type: 'button' }, 'Save token');
  const tokenOff = h('button', { class: 'btn ghost tiny tg-token-off', type: 'button', hidden: true }, 'Remove');
  const botLine = h('div', { class: 'hint tg-bot' });
  const pairBox = h('div', { class: 'tg-pair' });
  const enabled = h('input', { type: 'checkbox', name: 'tgEnabled' });
  const enabledRow = h('label', { class: 'chk-row' }, enabled, h('span', {}, 'Send Inbox requests to Telegram'));
  const base = inp('tgBase', 'Address of this server', { placeholder: 'http://100.x.y.z:7788' });
  const saveBase = h('button', { class: 'btn ghost small tg-save-base', type: 'button' }, 'Save');
  const suggest = h('select', { class: 'dict-lang ntfy-suggest', 'aria-label': 'Use a pairing address', hidden: true });
  const test = h('button', { class: 'btn ghost small tg-test', type: 'button' }, 'Send test');
  const status = h('div', { class: 'hint tg-status', role: 'status' });
  const pairedOnly = h('div', { class: 'tg-paired-only' }, enabledRow, h('div', { class: 'hs-row' }, test));
  let poll = null;
  const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
  const call = (fn, ...a) => fn(...a).catch((e) => ({ ok: false, error: e.message }));
  const stopPoll = () => (clearInterval(poll), (poll = null));
  const show = (r, keepStatus = false) => {
    if (!r?.ok) return void (status.textContent = r?.error || 'not available');
    token.value = '';
    token.placeholder = r.hasToken ? 'saved – paste a new one to replace' : '123456789:AAH… from @BotFather';
    tokenOff.hidden = !r.hasToken;
    botLine.textContent = r.hasToken ? `Bot: @${r.bot}` : 'Create a bot: open @BotFather in Telegram, send /newbot, paste the token it gives you here.';
    base.value = r.baseUrl || '';
    enabled.checked = !!r.enabled;
    pairedOnly.hidden = !r.paired;
    fill(pairBox);
    if (r.paired) {
      stopPoll();
      pairBox.append(
        h(
          'div',
          { class: 'hs-row' },
          h('span', { class: 'tg-paired' }, `Paired with ${r.paired.name}`),
          h('button', { class: 'btn ghost tiny tg-unpair', type: 'button', onclick: (ev) => busyBtn(ev.currentTarget, 'Unpairing…', async () => show(await call(window.ccs.telegramUnpair))) }, 'Unpair'),
        ),
      );
    } else if (r.pairing) {
      pairBox.append(
        h('div', { class: 'hint' }, 'Send this to your bot in Telegram (or open the link on the phone and tap Start):'),
        h(
          'div',
          { class: 'hs-row' },
          h('code', { class: 'tg-code' }, `/start ${r.pairing.code}`),
          r.pairing.link ? h('a', { class: 'btn ghost tiny', href: r.pairing.link, target: '_blank', rel: 'noopener' }, `Open @${r.bot}`) : null,
        ),
        h('div', { class: 'hint' }, `Valid until ${new Date(r.pairing.expiresAt).toLocaleTimeString()}. Only that Telegram account will be able to answer.`),
      );
      if (!poll) poll = setInterval(async () => (box.isConnected ? show(await call(window.ccs.telegramSettings), true) : stopPoll()), 2000);
    } else if (r.hasToken) {
      stopPoll();
      pairBox.append(
        h(
          'div',
          { class: 'hs-row' },
          h('button', { class: 'btn primary small tg-pair-btn', type: 'button', onclick: (ev) => busyBtn(ev.currentTarget, 'Pairing…', async () => show(await call(window.ccs.telegramPair))) }, 'Pair'),
          h('span', { class: 'hint' }, 'Not paired – nothing is sent yet.'),
        ),
      );
    } else stopPoll();
    if (keepStatus) return;
    const bits = [];
    if (r.pollError) bits.push(`Telegram: ${r.pollError}`);
    if (r.last) bits.push(r.last.ok ? `Last message: ${when(r.last.at)}` : `Last message failed: ${r.last.error}`);
    if (r.lastPing) bits.push(`Test button pressed: ${when(r.lastPing)}`);
    status.textContent = bits.join(' · ');
  };
  saveToken.onclick = async () => {
    if (!token.value.trim()) return void (status.textContent = 'paste the bot token first');
    saveToken.disabled = true;
    status.textContent = 'Checking the token…';
    const r = await call(window.ccs.setTelegramSettings, { token: token.value.trim() });
    saveToken.disabled = false;
    show(r);
    if (r?.ok) status.textContent = `Saved – bot @${r.bot}. Now press Pair.`;
  };
  tokenOff.onclick = async () => show(await call(window.ccs.setTelegramSettings, { token: '' }));
  enabled.onchange = async () => show(await call(window.ccs.setTelegramSettings, { enabled: enabled.checked }));
  saveBase.onclick = async () => {
    const r = await call(window.ccs.setTelegramSettings, { baseUrl: base.value.trim() });
    show(r);
    if (r?.ok) status.textContent = 'Saved.';
  };
  test.onclick = async () => {
    test.disabled = true;
    status.textContent = 'Sending…';
    const r = await call(window.ccs.telegramTest);
    test.disabled = false;
    status.textContent = r?.ok ? `Sent to ${r.sentTo} – check Telegram.` : r?.error || 'not sent';
  };
  box.append(
    h('div', { class: 'hint' }, 'Approvals and questions from the Inbox as messages from your own Telegram bot, with Approve / Deny and option buttons. Reply to a message to answer a question. Needs domek serve running (the app starts it).'),
    h('label', { class: 'hs-label' }, 'Bot token'),
    h('div', { class: 'hs-row' }, token, saveToken, tokenOff),
    botLine,
    pairBox,
    pairedOnly,
    h('label', { class: 'hs-label' }, 'Address of this server for “Open in domek.sh”'),
    h('div', { class: 'hs-row' }, base, suggest, saveBase),
    h('div', { class: 'hint' }, 'Optional: what your phone opens to reach domek serve, e.g. its Tailscale address.'),
    status,
    h('div', { class: 'set-sep' }),
  );
  channelLockOnPhone(box);
  call(window.ccs.telegramSettings).then((r) => show(r));
  serverAddresses()
    .then((info) => {
      const urls = (info?.urls || []).filter((u) => u.kind !== 'local').map((u) => ({ label: u.label, url: u.url.replace(/[?#].*$/, '').replace(/\/+$/, '') }));
      if (!urls.length) return;
      fill(suggest, h('option', { value: '' }, 'Use…'), ...urls.map((u) => h('option', { value: u.url }, u.label)));
      suggest.hidden = false;
      suggest.onchange = () => suggest.value && ((base.value = suggest.value), (suggest.value = ''));
    })
    .catch(() => {});
  return box;
}
export function phonePairingSec() {
  const box = h('div', { class: 'settings-sec phone-settings' }, h('div', { class: 'set-title' }, 'Phone & Remote Access'));
  box.append(phonePairBody(), phoneAwakeNote());
  return box;
}
/**
 * 039 e3: the phone reaches the sessions through the computer that runs domek.sh – asleep, it does not answer. A quiet
 * note with where to change it; nothing is changed on the computer from here.
 */
export function phoneAwakeNote() {
  const mac = ctx.finderMac(); // the platform of the computer that runs domek.sh (state.web.platform), not of this phone
  return h(
    'div',
    { class: 'phone-awake', role: 'note' },
    h('b', {}, 'Keep the computer awake. '),
    'While the computer that runs domek.sh sleeps, the phone cannot connect to it – no sessions, no Inbox until it wakes.',
    mac
      ? h(
          'ul',
          {},
          h('li', {}, 'In System Settings under Battery (Energy on a desktop Mac), turn on the option that prevents automatic sleeping on power adapter.'),
          h('li', {}, 'Or only for a while: run ', h('code', {}, 'caffeinate -is'), ' in a terminal (until you stop it with Ctrl-C).'),
          h('li', {}, 'A closed MacBook lid still puts it to sleep (unless an external display is connected).'),
        )
      : h('div', {}, 'Turn off automatic sleep in the system’s power settings while you use the phone.'),
  );
}
/**
 * the QR code that opens domek.sh on a phone, signed in – Settings → Phone and the "Connect phone" dialog.
 * The link carries the install marker (install=1): the phone shows how to add the app to its Home Screen.
 */
export function phonePairBody() {
  const body = h('div', { class: 'phone-body' }, skel(3));
  if (!window.ccs.pairingInfo) {
    fill(body, h('div', { class: 'hint' }, 'Run domek serve on your computer to connect your phone over Tailscale or local Wi-Fi.'));
    return body;
  }
  // 127 (P2-1): pairing codes are made on the computer only – a QR from here would open just the token prompt
  if (ctx.state.web && !ctx.state.web.mainLocal) {
    fill(body, h('div', { class: 'hint' }, 'This device is already connected. To connect another phone, open Connect phone on the computer that runs domek.sh (the app or a browser there) and scan its QR code.'));
    return body;
  }
  const load = () =>
    window.ccs
      .pairingInfo()
      .then((info) => {
        if (!body.isConnected) return;
        if (!info?.ok) return void fill(body, h('div', { class: 'hint err' }, info?.error || 'Remote pairing info unavailable'));
        // localhost is no address for a phone – without a reachable one, the step that makes one instead of a dead QR
        const urls = pairUrls(info).filter((u) => u.kind !== 'local');
        if (!urls.length) return void fill(body, phoneAccessStep(info, load));
        showQr(info, urls);
      })
      .catch((e) => body.isConnected && fill(body, h('div', { class: 'hint err' }, e.message)));
  const showQr = (info, urls) => {
    let selIdx = 0;
    const qrWrap = h('div', { class: 'qr-wrap' });
    const urlOut = h('code', { class: 'qr-url' });
    const tsHint = h('div', { class: 'hint pair-ts-hint' });
    const copyBtn = h(
      'button',
      {
        type: 'button',
        class: 'btn primary small',
        onclick: async () => {
          const u = urls[selIdx]?.url || '';
          const ok = window.ccs.copyText ? await window.ccs.copyText(u) : await navigator.clipboard?.writeText(u).then(() => true).catch(() => false);
          toast(ok ? 'Pairing link copied' : 'Copy failed', ok ? 'ok' : 'err');
        },
      },
      I('copy', 14),
      'Copy link',
    );
    const renderQr = () => {
      const cur = urls[selIdx] || urls[0];
      urlOut.textContent = cur.url;
      fill(qrWrap, window.zbQr ? window.zbQr.svg(cur.url, 184) : h('div', { class: 'dim small' }, 'QR unavailable'));
      // plain http to an IP: no install button on Android, no dictation – the HTTPS address of Tailscale has both
      tsHint.textContent = /^https:/.test(cur.url)
        ? ''
        : 'Over plain http the phone can still add domek.sh to its Home Screen (iPhone: Safari), but Android shows no Install button and dictation needs HTTPS – see Tailscale below.';
      tsHint.hidden = !tsHint.textContent;
    };
    const pick = h(
      'select',
      {
        class: 'dict-lang',
        'aria-label': 'Connection address',
        onchange: (e) => {
          selIdx = Number(e.target.value) || 0;
          renderQr();
        },
      },
      urls.map((u, i) => h('option', { value: String(i) }, u.label)),
    );
    renderQr();
    fill(
      body,
      h('div', { class: 'hint' }, 'Scan this QR code with your phone camera. domek.sh opens signed in and shows how to add it to your Home Screen.'),
      h('div', { class: 'qr-card' }, qrWrap, h('div', { class: 'qr-side' }, h('label', { class: 'hs-label' }, 'Address'), pick, urlOut, h('div', { class: 'hs-row' }, copyBtn))),
      tsHint,
      // no HTTPS address yet (the server listens on the network) – the same one-click step, folded
      urls.some((u) => /^https:/.test(u.url))
        ? null
        : h('details', { class: 'dict-where' }, h('summary', { class: 'dim small' }, 'Best for iPhone dictation & PWA: HTTPS via Tailscale'), phoneAccessStep(info, load)),
    );
  };
  load();
  return body;
}
/**
 * the server listens on this computer only (127.0.0.1) – the phone reaches it through `tailscale serve`. One step
 * for each state: no Tailscale → install it; not signed in → open it; running → "Turn on phone access" runs
 * `tailscale serve --bg <port>` (a free HTTPS port – never over another share), then the QR reloads (reload()).
 */
function phoneAccessStep(info, reload) {
  const ts = info?.tailscale || {};
  const box = h('div', { class: 'phone-step' });
  const status = h('div', { class: 'hint phone-step-status', role: 'status' });
  const again = h('button', { type: 'button', class: 'btn ghost small phone-step-again', onclick: () => ((again.disabled = true), (status.textContent = 'Checking…'), reload()) }, 'Check again');
  const why = h('div', { class: 'hint' }, 'domek.sh listens only on this computer. Tailscale gives your phone a private HTTPS address to it – nothing is opened to the internet.');
  const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener' }, text);
  if (!ts.installed) {
    box.append(
      h('div', { class: 'set-title' }, 'Connect through Tailscale'),
      why,
      h(
        'ol',
        { class: 'phone-steps' },
        h('li', {}, 'Install Tailscale on this computer and on your phone: ', link('https://tailscale.com/download', 'tailscale.com/download')),
        h('li', {}, 'Sign in with the same account on both.'),
        h('li', {}, 'Come back here and press Check again.'),
      ),
      h('div', { class: 'hs-row' }, again),
      status,
    );
    return box;
  }
  if (!ts.running) {
    fill(
      box,
      h('div', { class: 'set-title' }, 'Tailscale is not connected'),
      h('div', { class: 'hint' }, `Open the Tailscale app on this computer and sign in${ts.state && ts.state !== 'NoState' ? ` (now: ${ts.state})` : ''}, then press Check again.`),
      ts.error ? h('div', { class: 'hint dim' }, ts.error) : null,
      h('div', { class: 'hs-row' }, again),
      status,
    );
    return box;
  }
  const cmd = h('pre', { class: 'dict-cmd' }, info.tailscaleCmd || '');
  cmd.hidden = !info.tailscaleCmd;
  const on = h('button', { type: 'button', class: 'btn primary small phone-step-on', disabled: !info.tailscaleCmd || !window.ccs.enableTailscaleServe }, 'Turn on phone access');
  on.onclick = async () => {
    on.disabled = true;
    status.textContent = 'Turning on…';
    const r = await window.ccs.enableTailscaleServe().catch((e) => ({ ok: false, error: e.message }));
    if (!box.isConnected) return;
    if (r?.ok) {
      toast('Phone access is on', 'ok');
      return void reload();
    }
    on.disabled = false;
    fill(
      status,
      humanError(r?.error || 'Could not turn it on'),
      r?.enableUrl ? h('div', { class: 'hs-row' }, link(r.enableUrl, 'Open the Tailscale admin page')) : null,
      h('div', { class: 'dim small' }, 'Or run the command from Details in Terminal, then press Check again.'),
    );
  };
  box.append(
    h('div', { class: 'set-title' }, 'One step left: let your phone reach domek.sh'),
    why,
    h('div', { class: 'hint' }, info.tailscaleCmd ? 'Only your own devices signed in to Tailscale can open it.' : 'Tailscale has no free HTTPS port on this computer – free one, then press Check again.'),
    info.tailscaleCmd
      ? h('details', { class: 'ag-details' }, h('summary', { class: 'dim small' }, 'Details'), h('div', { class: 'dim small' }, `Address in your tailnet${ts.dnsName ? `: ${ts.dnsName}` : ''}. It runs:`), cmd)
      : null,
    h('div', { class: 'hs-row' }, on, again),
    status,
  );
  return box;
}
/**
 * the addresses for the QR, each with the install marker. The page opened over HTTPS on a real host (e.g. the
 * address of `tailscale serve`) comes first; then the HTTPS address of `tailscale serve` found by pairingInfo (115),
 * http://IP:port (only when the server listens on the network), localhost.
 */
export function pairUrls(info) {
  // a single-use pairing code (10 min) – the long-lived token never goes into a QR / URL
  const q = info?.pairCode ? `?pair=${encodeURIComponent(info.pairCode)}` : '';
  const list = (info?.urls || []).map((u) => ({ ...u }));
  const host = location.hostname;
  if (location.protocol === 'https:' && !/^(localhost|127\.|\[?::1\]?$)/.test(host)) {
    const here = new URL('./', location.href);
    const url = `${here.origin}${here.pathname}${q}`;
    if (!list.some((u) => u.url === url)) list.unshift({ label: `This address (HTTPS, ${host})`, url, kind: 'https' });
  }
  const order = { https: 0, tailscale: 1, lan: 2, local: 3 };
  list.sort((a, b) => (order[a.kind] ?? 2) - (order[b.kind] ?? 2));
  const link = window.zbQr?.pairLink || ((u) => u);
  return list.map((u) => ({ ...u, url: link(u.url) }));
}
/** the "Connect phone" button of the left column (a computer only) → the QR code in a dialog. */
export function connectPhoneDlg() {
  ctx.openModal(ctx.dialogBox('Connect phone', phonePairBody(), h('button', { class: 'btn ghost', type: 'button', onclick: () => ctx.closeModal() }, 'Close'), 'small phone-dlg'));
}
// the device the page runs on – the Home Screen guide and the "Connect phone" button follow it
export const pwaStandalone = () => navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
export const thisDevice = () =>
  window.zbQr?.detectDevice
    ? window.zbQr.detectDevice({ ua: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints || 0, standalone: pwaStandalone() })
    : { os: 'desktop', browser: 'other', standalone: false };
// Android Chrome (HTTPS only) offers its install dialog once – kept for the guide's Install button
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  document.querySelectorAll('.pwa-install-slot').forEach((s) => fill(s, installBtn()));
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  if (document.querySelector('.pwa-guide')) ctx.closeModal();
  toast('domek.sh is on your Home Screen', 'ok');
});
function installBtn() {
  if (!installPrompt) return null;
  return h(
    'button',
    {
      type: 'button',
      class: 'btn primary pwa-install-btn',
      onclick: async () => {
        const p = installPrompt;
        installPrompt = null;
        try {
          await p.prompt();
          const r = await p.userChoice;
          if (r?.outcome === 'accepted') ctx.closeModal();
        } catch {}
      },
    },
    I('download', 15),
    'Install domek.sh',
  );
}
/**
 * the phone opened the QR link (?install=1, not the Home Screen app, not the desktop app) – how to add domek.sh
 * to the Home Screen on this system. The marker leaves the address bar at once (a reload does not show it again).
 */
export function maybeInstallGuide() {
  if (!window.zbQr?.wantsInstall(location.search)) return;
  try {
    history.replaceState(history.state, '', location.pathname + window.zbQr.dropInstall(location.search) + location.hash);
  } catch {}
  if (!inBrowser() || ctx.state.screenshot) return;
  const dev = thisDevice();
  if (dev.standalone) return;
  installGuideDlg(dev);
}
export function installGuideDlg(dev = thisDevice()) {
  const step = (n, ...txt) => h('li', { class: 'pwa-step' }, h('span', { class: 'pwa-n' }, String(n)), h('span', {}, ...txt));
  const b = (t) => h('b', {}, t);
  const ic = (name) => h('span', { class: 'pwa-ic' }, I(name, 15));
  let intro = 'Add domek.sh to your Home Screen – it opens full screen, like an app.';
  let steps = [];
  let extra = null;
  if (dev.os === 'ios' && dev.browser === 'safari') {
    steps = [
      step(1, 'Tap ', ic('share'), b('Share'), ' in Safari’s toolbar (on iPhone at the bottom, on iPad at the top).'),
      step(2, 'Scroll down and tap ', ic('plus-square'), b('Add to Home Screen'), '.'),
      step(3, 'Tap ', b('Add'), ', then open domek.sh from your Home Screen.'),
    ];
    extra = iosSignInNote();
  } else if (dev.os === 'ios') {
    const name = { chrome: 'Chrome', firefox: 'Firefox', edge: 'Edge', opera: 'Opera' }[dev.browser] || 'this browser';
    intro = `On iPhone and iPad, domek.sh goes to the Home Screen from Safari (or from ${name}’s Share menu on iOS 16.4 and newer).`;
    steps = [
      step(
        1,
        dev.browser === 'chrome'
          ? ['Tap ', ic('share'), b('Share'), ' (next to the address bar). If you see ', b('Add to Home Screen'), ', tap it and you are done.']
          : ['Look for ', ic('share'), b('Share'), ' → ', b('Add to Home Screen'), ' in this browser’s menu. Nothing like that? Go on with step 2.'],
      ),
      step(2, 'Otherwise copy this page’s address, open ', b('Safari'), ', paste it and open it.'),
      step(3, 'In Safari tap ', ic('share'), b('Share'), ' → ', ic('plus-square'), b('Add to Home Screen'), ' → ', b('Add'), '.'),
    ];
    extra = h(
      'div',
      {},
      h('div', { class: 'hs-row' }, h('button', { type: 'button', class: 'btn ghost small', onclick: () => copyPlain(location.href, 'Address copied') }, I('copy', 14), 'Copy address')),
      iosSignInNote(),
    );
  } else if (dev.os === 'android' && dev.browser === 'chrome') {
    steps = [
      step(1, 'Tap ', b('Install domek.sh'), ' below – or open Chrome’s menu ', b('⋮'), '.'),
      step(2, 'Choose ', b('Install app'), ' (or ', b('Add to Home screen'), ' → ', b('Install'), ').'),
      step(3, 'Open domek.sh from your Home Screen or app drawer.'),
    ];
    extra = h(
      'div',
      {},
      h('div', { class: 'pwa-install-slot' }, installBtn()),
      window.isSecureContext
        ? null
        : h('div', { class: 'hint dim' }, 'This address is plain http, so Chrome only adds a shortcut. For a real app (and dictation) use the HTTPS address of Tailscale – Settings → Phone on your computer.'),
    );
  } else if (dev.os === 'android') {
    const name = { samsung: 'Samsung Internet', firefox: 'Firefox', edge: 'Edge', opera: 'Opera' }[dev.browser] || 'your browser';
    steps = [
      step(1, `Open the menu of ${name} (☰ or ⋮).`),
      step(2, 'Choose ', b('Add page to'), ' → ', b('Home screen'), ' (or ', b('Install'), ' / ', b('Add to Home screen'), ').'),
      step(3, 'Works best in Chrome: there it installs as a real app.'),
    ];
    extra = h('div', { class: 'pwa-install-slot' }, installBtn());
  } else {
    intro = 'domek.sh can live on your Home Screen like an app.';
    steps = [
      step(1, 'Open this page in your phone’s main browser – Safari on iPhone and iPad, Chrome on Android.'),
      step(2, 'Use its menu: ', b('Share → Add to Home Screen'), ' (iPhone) or ', b('⋮ → Install app'), ' (Android).'),
    ];
    extra = h('div', { class: 'pwa-install-slot' }, installBtn());
  }
  const body = h('div', { class: 'pwa-guide' }, h('p', { class: 'pwa-intro' }, intro), h('ol', { class: 'pwa-steps' }, steps), extra);
  ctx.openModal(ctx.dialogBox('Add to Home Screen', body, h('button', { class: 'btn ghost', type: 'button', onclick: () => ctx.closeModal() }, 'Not now'), 'small pwa-guide-dlg'));
}
/**
 * the Home Screen app of iOS keeps its own cookies – the first start asks for the token once (013). The guide
 * offers the token to copy now, so it is one paste there.
 */
function iosSignInNote() {
  const box = h('div', { class: 'pwa-signin' });
  if (!window.ccs.pairingInfo) return box;
  window.ccs
    .pairingInfo()
    .then((info) => {
      // a phone gets a single-use sign-in code (valid 10 min), the token itself only this machine
      const code = info?.token || info?.pairCode;
      if (!box.isConnected) return;
      // 127 (P2-1): a phone makes no pairing codes – the token, or a new code from Connect phone on the computer
      if (!code)
        return void (
          info?.hasToken &&
          fill(
            box,
            h(
              'div',
              { class: 'hint' },
              'The Home Screen app may ask for the token once (iPhone keeps its sign-in apart from Safari). Paste the token there (domek serve --show-token on the computer), or scan the Connect phone QR on the computer again from the Home Screen app.',
            ),
          )
        );
      const what = info.token ? 'token' : 'sign-in code (single use, valid 10 minutes)';
      fill(
        box,
        h('div', { class: 'hint' }, `The Home Screen app may ask for the token once (iPhone keeps its sign-in apart from Safari). Copy this ${what} now and paste it there:`),
        h(
          'div',
          { class: 'hs-row' },
          h(
            'button',
            { type: 'button', class: 'btn ghost small', onclick: () => copyPlain(code, 'Copied – paste it in the Home Screen app if it asks') },
            I('copy', 14),
            info.token ? 'Copy token' : 'Copy sign-in code',
          ),
        ),
      );
    })
    .catch(() => {});
  return box;
}
export async function copyPlain(text, done) {
  const ok = window.ccs.copyText ? await window.ccs.copyText(text) : await navigator.clipboard?.writeText(text).then(() => true).catch(() => false);
  toast(ok ? done : 'Copy failed', ok ? 'ok' : 'err');
}

