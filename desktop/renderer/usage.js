// 184: tokens and cost – one line at the bottom of the left column (today) and its sheet: Today / 7 days / 30 days,
// by project and by agent. The numbers come from the server (window.ccs.usage → src/usage.js), the same for the
// desktop app and `domek serve`. Who pays is never mixed into one amount: billed (API key, extra usage, Hermes'
// provider) · "≈ API equivalent – covered by your plan" (Claude on a subscription) · billing unknown (older runs).
// The phone has no line (the left column is a drawer there) – Settings → General → Usage opens the same sheet.
// app.js hooks it in: zbUsage.init(ctx) once, open() from the line / Settings. Built with the DOM only.
'use strict';

(function () {
  let C = null; // ctx from app.js: h, I, openModal, closeModal, dialogBox, isPhone
  let data = null;
  let loading = null;
  let timer = null;
  const WINDOWS = [
    ['today', 'Today'],
    ['d7', '7 days'],
    ['d30', '30 days'],
  ];

  /** 1234 → "1.2k", 194_000_000 → "194M". */
  function fmtTokens(n) {
    if (!Number.isFinite(n) || n <= 0) return '0';
    const u = [
      [1e9, 'B'],
      [1e6, 'M'],
      [1e3, 'k'],
    ];
    for (const [v, s] of u) if (n >= v) return `${(n / v).toFixed(n / v >= 100 ? 0 : 1).replace(/\.0$/, '')}${s}`;
    return String(Math.round(n));
  }
  function fmtUsd(v) {
    if (!Number.isFinite(v) || v <= 0) return '$0';
    if (v < 0.01) return '<$0.01';
    return `$${v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2)}`;
  }
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const totalTokens = (g) => (g?.tokens?.input || 0) + (g?.tokens?.output || 0);
  const cacheHit = (g) => (g?.tokens?.input > 0 && g.tokens.cacheRead > 0 ? Math.round((g.tokens.cacheRead / g.tokens.input) * 1000) / 10 : null);

  async function load(fresh = false) {
    if (!window.ccs?.usage) return null;
    if (loading) return loading;
    loading = (async () => {
      try {
        const r = await window.ccs.usage({ fresh });
        if (r?.ok) data = r;
      } catch {}
      loading = null;
      return data;
    })();
    return loading;
  }

  // ---------- the line at the bottom of the left column ----------
  function renderBar() {
    const b = document.getElementById('usageBar');
    if (!b || !C) return;
    const { h, I } = C;
    if (!window.ccs?.usage || !data) return b.classList.add('hidden');
    b.classList.remove('hidden');
    const t = data.today;
    const parts = [];
    const tok = totalTokens(t);
    parts.push(h('span', { class: 'ub-tok' }, tok ? `${fmtTokens(tok)} tok` : 'no usage yet'));
    if (t.cost.api > 0) parts.push(h('span', { class: 'ub-api' }, fmtUsd(t.cost.api)));
    if (t.cost.plan > 0) parts.push(h('span', { class: 'ub-plan' }, `≈${fmtUsd(t.cost.plan)}`)); // the plan's API equivalent (tooltip, sheet)
    if (t.cost.unknown > 0) parts.push(h('span', { class: 'ub-unk' }, `${fmtUsd(t.cost.unknown)}?`));
    b.replaceChildren(h('span', { class: 'ic' }, I('usage', 16)), h('span', { class: 'ub-label' }, 'Today'), h('span', { class: 'ub-parts' }, parts));
    const tip = [`Today: ${tok ? `${fmtTokens(t.tokens.input)} in · ${fmtTokens(t.tokens.output)} out` : 'no tokens yet'}`];
    if (t.cost.api > 0) tip.push(`${fmtUsd(t.cost.api)} billed (API)`);
    if (t.cost.plan > 0) tip.push(`≈ ${fmtUsd(t.cost.plan)} API equivalent – covered by your plan`);
    if (t.cost.unknown > 0) tip.push(`${fmtUsd(t.cost.unknown)} – billing unknown`);
    tip.push('Click for 7 and 30 days, by project and agent');
    b.title = tip.join('\n');
  }

  async function refresh(fresh = false) {
    await load(fresh);
    renderBar();
  }

  // ---------- the sheet ----------
  function costCell(g) {
    const { h } = C;
    const out = [];
    if (g.cost.api > 0) out.push(h('span', { class: 'us-api', title: 'Billed – API key, extra usage or the provider of Hermes' }, fmtUsd(g.cost.api)));
    if (g.cost.plan > 0) out.push(h('span', { class: 'us-plan', title: 'API equivalent – covered by your Claude plan' }, `≈${fmtUsd(g.cost.plan)}`));
    if (g.cost.unknown > 0) out.push(h('span', { class: 'us-unk', title: 'Billing unknown (a run from before domek.sh recorded who pays)' }, `${fmtUsd(g.cost.unknown)}?`));
    if (!out.length) out.push(h('span', { class: 'us-none' }, g.noCost ? 'no data' : '$0'));
    return h('td', { class: 'us-cost' }, out);
  }
  function table(title, groups, what) {
    const { h } = C;
    if (!groups.length) return null;
    return h(
      'section',
      { class: 'us-sec' },
      h('h3', { class: 'us-sec-title' }, title),
      h(
        'table',
        { class: 'us-table' },
        h('thead', {}, h('tr', {}, h('th', {}, what), h('th', { class: 'num' }, 'Tokens'), h('th', { class: 'num' }, 'Cost'))),
        h(
          'tbody',
          {},
          groups.map((g) =>
            h(
              'tr',
              {},
              h('td', { class: 'us-name', title: g.key || '' }, h('span', {}, g.label), h('span', { class: 'us-n' }, plural(g.entries, 'entry', 'entries'))),
              h('td', { class: 'num', title: `${(g.tokens.input || 0).toLocaleString('en-US')} in · ${(g.tokens.output || 0).toLocaleString('en-US')} out` }, totalTokens(g) ? fmtTokens(totalTokens(g)) : g.noTokens ? h('span', { class: 'us-none' }, 'no data') : '0'),
              costCell(g),
            ),
          ),
        ),
      ),
    );
  }
  function tile(label, value, sub, cls = '') {
    const { h } = C;
    return h('div', { class: `us-tile ${cls}` }, h('div', { class: 'us-tile-label' }, label), h('div', { class: 'us-tile-value' }, value), sub ? h('div', { class: 'us-tile-sub' }, sub) : null);
  }
  function view(win) {
    const { h } = C;
    const g = data?.[win];
    if (!g) return h('p', { class: 'us-empty' }, 'Could not read the usage.');
    const hit = cacheHit(g);
    const tiles = [
      tile('Tokens', fmtTokens(totalTokens(g)), `${fmtTokens(g.tokens.input)} in · ${fmtTokens(g.tokens.output)} out${hit != null ? ` · cache hit ${hit}%` : ''}`),
      tile('Billed', fmtUsd(g.cost.api), 'API key, extra usage, other providers', 'us-t-api'),
      tile('Covered by your plan', `≈ ${fmtUsd(g.cost.plan)}`, 'API equivalent – you do not pay this', 'us-t-plan'),
    ];
    if (g.cost.unknown > 0) tiles.push(tile('Billing unknown', fmtUsd(g.cost.unknown), 'older runs – who paid was not recorded', 'us-t-unk'));
    const notes = [];
    if (g.noCost) {
      const who = g.byAgent.filter((a) => a.noCost).map((a) => (a.key === 'claude' ? 'Claude Code terminal sessions' : a.label));
      notes.push(`${plural(g.noCost, 'entry', 'entries')} without cost data – ${who.join(', ')} report${who.length === 1 && !who[0].endsWith('sessions') ? 's' : ''} no cost.`);
    }
    if (g.noTokens) notes.push(`${plural(g.noTokens, 'entry', 'entries')} without token data.`);
    if (g.open) notes.push(`${plural(g.open, 'open session')} – counted when ${g.open === 1 ? 'it ends' : 'they end'}.`);
    if (!g.entries && !g.open) return h('div', { class: 'us-view' }, h('p', { class: 'us-empty' }, 'Nothing yet in this period.'));
    return h(
      'div',
      { class: 'us-view' },
      h('div', { class: 'us-tiles' }, tiles),
      notes.length ? h('ul', { class: 'us-notes' }, notes.map((n) => h('li', {}, n))) : null,
      table('By project', g.byProject, 'Project'),
      table('By agent', g.byAgent, 'Agent'),
    );
  }

  async function open(win = 'today') {
    if (!C || !window.ccs?.usage) return;
    const { h } = C;
    let cur = win;
    const stage = h('div', { class: 'us-stage' }, h('div', { class: 'skel-lines', role: 'status', 'aria-label': 'Loading' }, h('div', { class: 'sk' }), h('div', { class: 'sk' }), h('div', { class: 'sk short' })));
    const seg = h('div', { class: 'seg us-seg', role: 'radiogroup', 'aria-label': 'Period' });
    const pick = (w) => {
      cur = w;
      for (const b of seg.children) {
        const on = b.dataset.win === w;
        b.classList.toggle('on', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      }
      if (data) stage.replaceChildren(view(w));
    };
    for (const [w, lbl] of WINDOWS) seg.append(h('button', { type: 'button', role: 'radio', 'data-win': w, onclick: () => pick(w) }, lbl));
    const body = h(
      'div',
      { class: 'us' },
      seg,
      stage,
      h('p', { class: 'us-foot hint' }, 'From the automations, chats and sessions domek.sh ran (verifier and summary calls included). A terminal session is added when it ends. Amounts are what the agents report – never estimated.'),
    );
    C.openModal(C.dialogBox('Usage & cost', body, h('button', { class: 'btn ghost', type: 'button', onclick: () => C.closeModal() }, 'Close'), 'usage-dlg'));
    pick(cur);
    await load(true);
    renderBar();
    if (stage.isConnected) pick(cur);
  }

  window.zbUsage = {
    init(ctx) {
      C = ctx;
      const b = document.getElementById('usageBar');
      if (!window.ccs?.usage) return b?.classList.add('hidden');
      b?.addEventListener('click', () => open());
      refresh();
      clearInterval(timer);
      timer = setInterval(() => !document.hidden && refresh(), 60_000);
    },
    open,
    refresh,
    /** for tests: the pure helpers */
    _fmtTokens: fmtTokens,
    _fmtUsd: fmtUsd,
  };
})();
