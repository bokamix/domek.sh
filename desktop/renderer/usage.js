// 184: tokens and cost – one line at the bottom of the left column (today). 246: a click on it opens Stats – the
// same usage (Today / 7 days / 30 days, by project and by agent) plus how the work goes: how long decisions waited for
// you, sessions left alone, automation health, agent time per day. All projects, a project's own view (its row, or the
// compact Stats card in its Overview), one column on a phone. The numbers come from the server (window.ccs.stats →
// src/core/stats.js, window.ccs.usage → src/core/usage.js), the same for the desktop app and `domek serve`. Who pays is
// never mixed into one amount: billed (API key, extra usage, Hermes' provider) · "≈ API equivalent – covered by your
// plan" (Claude on a subscription) · billing unknown (older runs). No data is said in words, never shown as a 0.
// The phone has no line (the left column is a drawer there) – Settings → General → Stats and the palette open it.
// app.js hooks it in: zbUsage.init(ctx) once, open() from the line / Settings / ⌘K, card(dir) in a project's Overview.
'use strict';

(function () {
  let C = null; // ctx from app.js: h, I, openModal, closeModal, dialogBox, isPhone, openRun?
  let data = null;
  let loading = null;
  let timer = null;
  const statsCache = new Map(); // project ('' = all) → { at, v }
  const cards = new Map(); // dir → the Overview card (the same node every render)
  const CARD_TTL = 60_000;
  const WINDOWS = [
    ['today', 'Today'],
    ['d7', '7 days'],
    ['d30', '30 days'],
  ];
  const AGENT = { claude: 'Claude Code', hermes: 'Hermes Agent', antigravity: 'Google Antigravity', codex: 'OpenAI Codex' };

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
  /** 90_000 → "2 min", 5_400_000 → "1.5 h", 3 days → "3 d". */
  function fmtDur(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '–';
    const m = ms / 60e3;
    if (m < 1) return '<1 min';
    if (m < 60) return `${Math.round(m)} min`;
    const hrs = m / 60;
    if (hrs < 48) return `${hrs < 10 ? Math.round(hrs * 10) / 10 : Math.round(hrs)} h`;
    return `${Math.round(hrs / 24)} d`;
  }
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const totalTokens = (g) => (g?.tokens?.input || 0) + (g?.tokens?.output || 0);
  const cacheHit = (g) => (g?.tokens?.input > 0 && g.tokens.cacheRead > 0 ? Math.round((g.tokens.cacheRead / g.tokens.input) * 1000) / 10 : null);
  /** Inline sizes through the CSSOM – the page's CSP forbids style attributes. */
  const sty = (el, s) => (Object.assign(el.style, s), el);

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
  async function loadStats(project = null, fresh = false) {
    const k = project || '';
    try {
      const r = await window.ccs.stats({ project: project || null, fresh });
      if (r?.ok) {
        statsCache.set(k, { at: Date.now(), v: r });
        return r;
      }
      return statsCache.get(k)?.v || r || null;
    } catch (e) {
      // a page newer than its server (before the restart after an update): no "stats" there – the old Usage sheet
      // instead, no card
      if (!e?.offline && /unknown method/i.test(e?.message || '')) statsMissing = true;
      return statsCache.get(k)?.v || { ok: false, error: e?.message || 'could not read' };
    }
  }
  let statsMissing = false;
  const hasStats = () => !!window.ccs?.stats && !statsMissing;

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
    tip.push(hasStats() ?'Click for Stats – usage by project and agent, how the work goes' : 'Click for 7 and 30 days, by project and agent');
    b.title = tip.join('\n');
  }

  async function refresh(fresh = false) {
    await load(fresh);
    renderBar();
  }

  // ---------- usage: tiles and tables (the Stats screen; the old sheet for an older server) ----------
  function costSpans(cost, noCost) {
    const { h } = C;
    const out = [];
    if (cost.api > 0) out.push(h('span', { class: 'us-api', title: 'Billed – API key, extra usage or the provider of Hermes' }, fmtUsd(cost.api)));
    if (cost.plan > 0) out.push(h('span', { class: 'us-plan', title: 'API equivalent – covered by your Claude plan' }, `≈${fmtUsd(cost.plan)}`));
    if (cost.unknown > 0) out.push(h('span', { class: 'us-unk', title: 'Billing unknown (a run from before domek.sh recorded who pays)' }, `${fmtUsd(cost.unknown)}?`));
    if (!out.length) out.push(h('span', { class: 'us-none' }, noCost ? 'no data' : '$0'));
    return out;
  }
  const costCell = (g) => C.h('td', { class: 'us-cost' }, costSpans(g.cost, g.noCost));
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
  /** One window of usage: tiles, notes, by project (all projects only) and by agent. */
  function usageView(g, { byProject = true } = {}) {
    const { h } = C;
    if (!g) return h('p', { class: 'us-empty' }, 'Could not read the usage.');
    if (!g.entries && !g.open) return h('div', { class: 'us-view' }, h('p', { class: 'us-empty' }, 'No usage in this period yet.'));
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
    return h(
      'div',
      { class: 'us-view' },
      h('div', { class: 'us-tiles' }, tiles),
      notes.length ? h('ul', { class: 'us-notes' }, notes.map((n) => h('li', {}, n))) : null,
      byProject ? table('By project', g.byProject, 'Project') : null,
      table('By agent', g.byAgent, 'Agent'),
    );
  }
  function periodSeg(cur, onPick) {
    const { h } = C;
    return h(
      'div',
      { class: 'seg us-seg', role: 'radiogroup', 'aria-label': 'Period' },
      WINDOWS.map(([w, lbl]) => h('button', { type: 'button', role: 'radio', class: w === cur ? 'on' : null, 'aria-checked': w === cur ? 'true' : 'false', 'data-win': w, onclick: () => onPick(w) }, lbl)),
    );
  }

  // ---------- work hygiene: four measures ----------
  function waitsTile(w) {
    if (!w) return tile('Waiting for you', '–', 'No decisions yet – approvals, questions and requests show up here.', 'st-empty');
    const sub = [];
    if (w.closed) sub.push(`longest ${fmtDur(w.maxMs)} · ${plural(w.closed, 'decision')} in 30 days`);
    if (w.over1h) sub.push(`${w.over1h} over an hour${w.over24h ? `, ${w.over24h} over a day` : ''}`);
    if (w.open) sub.push(`${w.open} waiting now${w.longestOpenMs != null ? ` (longest ${fmtDur(w.longestOpenMs)})` : ''}`);
    return tile('Waiting for you · median', w.medianMs != null ? fmtDur(w.medianMs) : '–', sub.join(' · '), w.open ? 'st-warn' : '');
  }
  function abandonedTile(a) {
    const { h } = C;
    const n = a?.count || 0;
    const list = n ? h('ul', { class: 'st-list' }, a.items.slice(0, 3).map((x) => h('li', { title: x.dir || '' }, `${x.title}${x.project ? ` · ${x.project}` : ''}`))) : null;
    return h('div', { class: `us-tile ${n ? 'st-warn' : ''}` }, h('div', { class: 'us-tile-label' }, 'Sessions left alone'), h('div', { class: 'us-tile-value' }, String(n)), h('div', { class: 'us-tile-sub' }, n ? 'open, idle for more than 2 days' : 'Nothing idle for more than 2 days.'), list, n > 3 ? h('div', { class: 'us-tile-sub' }, `and ${n - 3} more`) : null);
  }
  function runsTile(r) {
    const { h } = C;
    if (!r || !r.total) return tile('Automation runs · 30 days', '–', r?.missed ? `No finished runs – ${plural(r.missed, 'missed run')}.` : 'No automation runs yet.', 'st-empty');
    const seg = (n, cls, label) => (n ? sty(h('span', { class: `st-bar-${cls}`, title: `${label}: ${n}` }), { flexGrow: String(n) }) : null);
    const sub = [`${r.done} done · ${r.warning} with a remark · ${r.error} failed`];
    if (r.missed) sub.push(`${r.missed} missed`);
    return h(
      'div',
      { class: `us-tile ${r.error ? 'st-warn' : ''}` },
      h('div', { class: 'us-tile-label' }, 'Automation runs · 30 days'),
      h('div', { class: 'us-tile-value' }, `${r.donePct}% done`),
      h('div', { class: 'st-bar', role: 'img', 'aria-label': `${r.done} done, ${r.warning} with a remark, ${r.error} failed` }, seg(r.done, 'ok', 'Done'), seg(r.warning, 'warn', 'With a remark'), seg(r.error, 'err', 'Failed')),
      h('div', { class: 'us-tile-sub' }, sub.join(' · ')),
      r.topFailing ? h('div', { class: 'us-tile-sub st-fail', title: r.topFailing.project || '' }, `Fails most: ${r.topFailing.name} (${r.topFailing.errors} of ${r.topFailing.runs})`) : null,
    );
  }
  /** Hours stay hours: several sessions add up, "21 d" out of 7 would read wrong. */
  const fmtHours = (ms) => (ms >= 48 * 3600e3 ? `${Math.round(ms / 3600e3)} h` : fmtDur(ms));
  /** Agent working time of an answer | null: an answer from before 246 e2 (an older server, the offline copy) has none. */
  const workedMs = (hr) => (Number.isFinite(hr?.workMs) ? hr.autoMs + hr.workMs : null);
  function hoursTile(hr) {
    const { h } = C;
    const label = 'Agent working time · 7 d';
    if (!hr) return tile(label, '–', 'No sessions or automation runs in the last 7 days.', 'st-empty');
    const total = workedMs(hr);
    if (total == null) return tile(label, '–', 'Not counted yet – restart domek.sh to finish the update.', 'st-empty');
    const context = [`sessions open ${fmtHours(hr.openMs)}`];
    if (hr.unread) context.push(`${plural(hr.unread, 'session')} without readable times`);
    if (!total) return tile(label, '–', context.join(' · '), 'st-empty');
    const max = Math.max(1, ...hr.days.map((d) => d.autoMs + d.workMs));
    const dayName = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { weekday: 'narrow' });
    const bars = h(
      'div',
      { class: 'st-days', role: 'img', 'aria-label': hr.days.map((d) => `${d.day}: ${fmtHours(d.autoMs + d.workMs)}`).join(', ') },
      hr.days.map((d) =>
        h(
          'div',
          { class: 'st-day', title: `${d.day}\nin sessions ${fmtHours(d.workMs)} · automations ${fmtHours(d.autoMs)}\nsessions open ${fmtHours(d.openMs)}` },
          h('div', { class: 'st-col' }, sty(h('span', { class: 'st-sess' }), { height: `${(d.workMs / max) * 100}%` }), sty(h('span', { class: 'st-auto' }), { height: `${(d.autoMs / max) * 100}%` })),
          h('span', { class: 'st-dl' }, dayName(d.day)),
        ),
      ),
    );
    const split = hr.autoMs && hr.workMs ? h('div', { class: 'us-tile-sub' }, `in sessions ${fmtHours(hr.workMs)} · automations ${fmtHours(hr.autoMs)}`) : null;
    return h('div', { class: 'us-tile st-hours' }, h('div', { class: 'us-tile-label' }, label), h('div', { class: 'us-tile-value' }, fmtHours(total)), bars, split, h('div', { class: 'us-tile-sub' }, context.join(' · ')));
  }
  // ---------- e3: when you answer, the 30-day trend, export ----------
  /** Thin bars side by side. items: [{ title, parts: [[css class, share 0…1]] }]; ticks under them: [[column, text]]. */
  function bars(items, label, ticks, cls = '') {
    const { h } = C;
    const cols = { gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` };
    return h(
      'div',
      { class: `st-chart ${cls}` },
      sty(h('div', { class: 'st-spark', role: 'img', 'aria-label': label }, items.map((x) => h('div', { class: 'st-sp', title: x.title }, x.parts.filter(([, v]) => v > 0).map(([c, v]) => sty(h('span', { class: c }), { height: `${v * 100}%` }))))), cols),
      sty(h('div', { class: 'st-ticks', 'aria-hidden': 'true' }, ticks.map(([i, t, end]) => sty(h('span', { class: end ? 'end' : null }, t), { gridColumn: end ? `1 / ${i + 2}` : `${i + 1} / -1` }))), cols),
    );
  }
  const shortDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const hh = (n) => `${String(n % 24).padStart(2, '0')}:00`;
  function rhythmTile(r) {
    const { h } = C;
    if (r === undefined) return null; // an answer from before e3 (an older server, the offline copy)
    const label = 'Your rhythm · when you answer';
    if (!r?.enough) return h('div', { class: 'us-tile st-wide st-empty' }, h('div', { class: 'us-tile-label' }, label), h('div', { class: 'us-tile-sub' }, 'Not enough decisions yet'));
    const max = Math.max(...r.hours);
    const top = r.hours.indexOf(max);
    const dayMax = Math.max(1, ...r.days.map((d) => d.n || 0));
    const since = r.from ? ` since ${new Date(r.from).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} (only the newest 100 are kept)` : ' in 30 days';
    const count = (d) => (d.n == null ? 'not kept' : plural(d.n, 'decision'));
    return h(
      'div',
      { class: 'us-tile st-wide' },
      h('div', { class: 'us-tile-label' }, label),
      h('div', { class: 'us-tile-value' }, `Mostly ${hh(top)}–${hh(top + 1)}`),
      h(
        'div',
        { class: 'st-rhythm' },
        h('div', {}, h('div', { class: 'us-tile-sub' }, `By hour · ${plural(r.total, 'decision')}${since}`), bars(r.hours.map((n, i) => ({ title: `${hh(i)}–${hh(i + 1)}: ${plural(n, 'decision')}`, parts: [['st-auto', n / max]] })), `Decisions by hour: ${r.hours.map((n, i) => (n ? `${hh(i)} ${n}` : '')).filter(Boolean).join(', ')}`, [[0, '0'], [6, '6'], [12, '12'], [18, '18']])),
        h('div', {}, h('div', { class: 'us-tile-sub' }, 'By day · 7 days'), h('div', { class: 'st-perday', role: 'img', 'aria-label': r.days.map((d) => `${d.day}: ${count(d)}`).join(', ') }, r.days.map((d) => h('div', { class: 'st-day', title: `${d.day}: ${count(d)}` }, h('span', { class: 'st-dn' }, d.n == null ? '–' : String(d.n)), h('div', { class: 'st-sp' }, d.n ? sty(h('span', { class: 'st-auto' }), { height: `${(d.n / dayMax) * 100}%` }) : null), h('span', { class: 'st-dl' }, new Date(`${d.day}T12:00:00`).toLocaleDateString('en-US', { weekday: 'narrow' })))))),
      ),
    );
  }
  /** "↑ 12%" – more or less is neither good nor bad here, so no colour. */
  const delta = (p) => (p == null ? '' : p === 0 ? ' → 0%' : ` ${p > 0 ? '↑' : '↓'} ${Math.abs(p).toLocaleString('en-US')}%`);
  function trendSection(t) {
    const { h } = C;
    if (!t) return null;
    const ticks = [[0, shortDay(t.days[0].day)], [t.days.length - 1, 'today', true]];
    const sum = (c) => c.api + c.plan + c.unknown;
    const money = (c) => [c.api > 0 ? `${fmtUsd(c.api)} billed` : '', c.plan > 0 ? `≈${fmtUsd(c.plan)} covered by your plan` : '', c.unknown > 0 ? `${fmtUsd(c.unknown)} billing unknown` : ''].filter(Boolean).join(' · ');
    const tMax = Math.max(1, ...t.days.map((d) => d.tokens));
    const cMax = Math.max(...t.days.map((d) => sum(d.cost))) || 1;
    const c = t.now.cost;
    const ch = t.change;
    const lines = [];
    if (c.api > 0) lines.push(['st-auto', `${fmtUsd(c.api)} billed${delta(ch.api)}`]);
    if (c.plan > 0) lines.push(['st-sess', `≈${fmtUsd(c.plan)} covered by your plan${delta(ch.plan)}`]);
    if (c.unknown > 0) lines.push(['st-unkn', `${fmtUsd(c.unknown)} billing unknown`]);
    // only the arrows really drawn: an amount that is 0 now has no line, so no arrow either
    const compared = (t.now.tokens > 0 && ch.tokens != null) || (c.api > 0 && ch.api != null) || (c.plan > 0 && ch.plan != null);
    const gap = t.costGap && lines.length ? ' No arrow for the cost – some sessions or runs report none.' : '';
    const note = compared ? `Arrows compare the total with the 30 days before.${gap}` : t.partial ? 'The 30 days before are only partly recorded – no comparison yet.' : t.before ? 'Not enough data to compare with the 30 days before.' : 'Nothing in the 30 days before to compare with.';
    return h(
      'section',
      { class: 'us-sec st-trend' },
      h('h3', { class: 'us-sec-title' }, 'Trend · 30 days'),
      h(
        'div',
        { class: 'us-tiles st-tiles' },
        h('div', { class: 'us-tile' }, h('div', { class: 'us-tile-label' }, 'Tokens · total, by day'), h('div', { class: 'us-tile-value' }, t.now.tokens ? fmtTokens(t.now.tokens) : 'no data', t.now.tokens ? h('span', { class: 'st-delta' }, delta(ch.tokens)) : null), t.now.tokens ? bars(t.days.map((d) => ({ title: `${shortDay(d.day)}: ${fmtTokens(d.tokens)} tokens`, parts: [['st-auto', d.tokens / tMax]] })), `Tokens per day, 30 days: ${fmtTokens(t.now.tokens)} in all`, ticks) : null),
        h('div', { class: 'us-tile' }, h('div', { class: 'us-tile-label' }, 'Cost · total, by day'), lines.length ? h('ul', { class: 'st-legend' }, lines.map(([k, txt]) => h('li', {}, h('i', { class: k }), txt))) : h('div', { class: 'us-tile-value' }, t.now.noCost ? 'no data' : '$0'), lines.length ? bars(t.days.map((d) => ({ title: `${shortDay(d.day)}: ${money(d.cost) || '$0'}`, parts: [['st-unkn', d.cost.unknown / cMax], ['st-sess', d.cost.plan / cMax], ['st-auto', d.cost.api / cMax]] })), `Cost per day, 30 days: ${money(c)}`, ticks) : null),
      ),
      h('p', { class: 'us-tile-sub' }, note),
    );
  }
  /** Hands the server's file over as a browser download (the desktop window asks where; a cancel there is not reported). */
  async function exportStats(project, format) {
    const r = await window.ccs.stats({ project: project || null, export: format });
    if (!r?.ok) throw new Error(r?.error || 'export failed');
    if (!r.export) throw new Error('restart domek.sh to finish the update'); // an older server answers with the screen
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([r.export.text], { type: r.export.type }));
    a.download = r.export.name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000); // a phone may ask first
    return r.export.name;
  }
  function exportControls(st) {
    const { h, I } = C;
    const fmt = h('select', { class: 'st-fmt', 'aria-label': 'Export format' }, h('option', { value: 'csv' }, 'CSV'), h('option', { value: 'json' }, 'JSON'));
    const msg = h('span', { class: 'st-export-msg small dim', role: 'status' });
    const btn = h('button', { class: 'btn ghost st-export', type: 'button', title: 'Tokens, cost, decisions, errors and working hours of the last 30 days, a row per project – no paths, no texts', onclick: async () => {
      btn.disabled = true;
      msg.textContent = 'Exporting…';
      try {
        msg.textContent = `File ready: ${await exportStats(st.project, fmt.value)}`; // not "Exported" – saving can still be cancelled
      } catch (e) {
        msg.textContent = `Could not export – ${e?.message || 'no answer'}`;
      }
      btn.disabled = false;
    } }, I('download', 14), 'Export');
    return [msg, fmt, btn];
  }
  function hygiene(v) {
    const { h } = C;
    return h('section', { class: 'us-sec st-hyg' }, h('h3', { class: 'us-sec-title' }, 'How the work goes'), h('div', { class: 'us-tiles st-tiles' }, waitsTile(v.waits), abandonedTile(v.abandoned), runsTile(v.runs), hoursTile(v.hours), rhythmTile(v.rhythm)));
  }
  function topList(v) {
    const { h } = C;
    if (!v.top?.length) return null;
    const open = (x) => (x.kind === 'task' && x.project && x.id && C.openRun ? () => (C.closeModal(), C.openRun(x.project, x.id)) : null);
    return h(
      'section',
      { class: 'us-sec' },
      h('h3', { class: 'us-sec-title' }, 'Most expensive · 30 days'),
      h(
        'table',
        { class: 'us-table st-top' },
        h(
          'tbody',
          {},
          v.top.map((x) => {
            const go = open(x);
            const tok = x.tokens ? x.tokens.input + x.tokens.output : 0;
            const cost = x.cost > 0 ? { api: 0, plan: 0, unknown: 0, [x.billing]: x.cost } : null;
            return h(
              'tr',
              { class: go ? 'st-click' : null, onclick: go, title: go ? 'Open this run' : null },
              h('td', { class: 'us-name' }, h('span', {}, x.name || (x.kind === 'task' ? 'Run' : 'Session')), h('span', { class: 'us-n' }, `${v.project ? '' : `${x.label} · `}${AGENT[x.agent] || x.agent} · ${new Date(x.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`)),
              h('td', { class: 'num' }, tok ? fmtTokens(tok) : h('span', { class: 'us-none' }, '–')),
              h('td', { class: 'us-cost' }, cost ? costSpans(cost, 0) : h('span', { class: 'us-none' }, 'no cost data')),
            );
          }),
        ),
      ),
    );
  }
  function projectsTable(v, go) {
    const { h } = C;
    if (!v.projects?.length) return null;
    return h(
      'section',
      { class: 'us-sec' },
      h('h3', { class: 'us-sec-title' }, 'Projects · 30 days'),
      h(
        'table',
        { class: 'us-table st-projects' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Project'), h('th', { class: 'num' }, 'Tokens'), h('th', { class: 'num' }, 'Cost'), h('th', { class: 'num st-hide-phone' }, 'Waits'), h('th', { class: 'num st-hide-phone' }, 'Failed'))),
        h(
          'tbody',
          {},
          v.projects.map((p) => {
            const facts = [];
            if (p.abandoned) facts.push(`${p.abandoned} left alone`);
            if (p.waitsOpen) facts.push(`${p.waitsOpen} waiting`);
            if (p.hoursMs) facts.push(`agents worked ${fmtHours(p.hoursMs)} in 7 d`);
            return h(
              'tr',
              { class: 'st-click', tabindex: '0', title: `${p.dir}\nOpen the stats of this project`, onclick: () => go(p.dir), onkeydown: (e) => e.key === 'Enter' && go(p.dir) },
              h('td', { class: 'us-name' }, h('span', {}, p.label), h('span', { class: 'us-n' }, facts.join(' · ') || plural(p.entries, 'entry', 'entries'))),
              h('td', { class: 'num' }, p.tokens ? fmtTokens(p.tokens) : h('span', { class: 'us-none' }, p.entries ? 'no data' : '–')),
              h('td', { class: 'us-cost' }, p.entries ? costSpans(p.cost, p.noCost) : h('span', { class: 'us-none' }, '–')),
              h('td', { class: 'num st-hide-phone' }, p.waitMedianMs != null ? fmtDur(p.waitMedianMs) : h('span', { class: 'us-none' }, '–')),
              h('td', { class: 'num st-hide-phone' }, p.errorPct != null ? `${p.errorPct}%` : h('span', { class: 'us-none' }, '–')),
            );
          }),
        ),
      ),
    );
  }
  /** The whole screen for one answer (all projects or one). */
  function statsBody(v, st) {
    const { h, I } = C;
    if (!v || v.ok === false) return h('p', { class: 'us-empty' }, `Could not read the stats${v?.error ? ` – ${v.error}` : ''}.`);
    const g = v.usage?.[st.win];
    const nothing = !v.usage?.d30?.entries && !v.usage?.d30?.open && !v.waits && !v.runs && !v.hours && !v.abandoned?.count;
    return h(
      'div',
      { class: 'st-view' },
      v.project
        ? h('div', { class: 'st-crumb' }, st.canBack ? h('button', { type: 'button', class: 'btn ghost tiny st-back', onclick: () => st.go(null) }, I('arrow-left', 13), 'All projects') : null, h('span', { class: 'st-pname', title: v.project }, v.label))
        : null,
      v.cached ? h('div', { class: 'st-offline small dim' }, `Offline – as of ${new Date(v.generatedAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`) : null,
      nothing
        ? h('p', { class: 'us-empty st-nothing' }, v.project ? 'Nothing has run in this project in the last 30 days.' : 'No runs yet – start a session or an automation and its numbers show up here.')
        : [
            hygiene(v),
            h('section', { class: 'us-sec' }, h('div', { class: 'st-usage-head' }, h('h3', { class: 'us-sec-title' }, 'Usage & cost'), periodSeg(st.win, st.pick)), usageView(g, { byProject: false })),
            trendSection(v.trend),
            v.project ? null : projectsTable(v, st.go),
            topList(v),
          ],
    );
  }

  /** Stats: all projects, or one (project: its folder). */
  async function open(arg = null) {
    if (!C || !window.ccs?.usage) return;
    if (!hasStats()) return openUsage(typeof arg === 'string' && WINDOWS.some(([w]) => w === arg) ? arg : 'today');
    const { h } = C;
    const first = typeof arg === 'string' && arg.startsWith('/') ? arg : arg && typeof arg === 'object' ? arg.project || null : null;
    const st = { win: 'd7', project: first, canBack: !first };
    const skel = () => h('div', { class: 'skel-lines', role: 'status', 'aria-label': 'Loading' }, h('div', { class: 'sk' }), h('div', { class: 'sk' }), h('div', { class: 'sk short' }));
    const stage = h('div', { class: 'us-stage' }, skel());
    const draw = () => {
      const c = statsCache.get(st.project || '');
      if (c) stage.replaceChildren(statsBody(c.v, st));
    };
    st.pick = (w) => ((st.win = w), draw());
    st.go = async (dir) => {
      st.project = dir || null;
      if (dir) st.canBack = true;
      if (statsCache.has(st.project || '')) draw();
      else stage.replaceChildren(skel());
      stage.closest('.dialog')?.scrollTo?.(0, 0);
      await loadStats(st.project, true);
      if (stage.isConnected) draw();
    };
    const refreshBtn = h('button', { class: 'btn ghost', type: 'button', onclick: () => st.go(st.project) }, 'Refresh');
    const body = h('div', { class: 'us st' }, stage, h('p', { class: 'us-foot hint' }, 'Counted on this computer from what domek.sh and the agents already keep – no AI calls. Decisions: from appearing to your answer (the newest 100 kept). Agent working time: automation runs, and in sessions from your message to the agent’s answer (gaps over 10 min left out, parallel sessions add up). Amounts are what the agents report – never estimated.'));
    const dlg = C.dialogBox('Stats', body, [...exportControls(st), refreshBtn, h('button', { class: 'btn ghost st-close', type: 'button', onclick: () => C.closeModal() }, 'Close')], 'usage-dlg stats-dlg');
    // the focus starts on the title: openModal would take the first field, the export format at the very bottom, and the
    // dialog would open scrolled down to it. The title is outside the stage, so a redraw does not lose the focus.
    const title = dlg.querySelector('.dlg-title-txt');
    title.setAttribute('tabindex', '-1');
    title.setAttribute('autofocus', '');
    C.openModal(dlg);
    draw();
    await st.go(st.project);
    if (statsMissing && stage.isConnected) return (C.closeModal(), openUsage('today'));
    load(true).then(renderBar);
  }

  /** The Usage sheet of 184 – kept for a page under an older server (no stats call). */
  async function openUsage(win = 'today') {
    const { h } = C;
    let cur = win;
    const stage = h('div', { class: 'us-stage' }, h('div', { class: 'skel-lines', role: 'status', 'aria-label': 'Loading' }, h('div', { class: 'sk' }), h('div', { class: 'sk' }), h('div', { class: 'sk short' })));
    const segWrap = h('div', {});
    const pick = (w) => {
      cur = w;
      segWrap.replaceChildren(periodSeg(cur, pick));
      if (data) stage.replaceChildren(usageView(data[w]));
    };
    const body = h('div', { class: 'us' }, segWrap, stage, h('p', { class: 'us-foot hint' }, 'From the automations, chats and sessions domek.sh ran (verifier and summary calls included). A terminal session is added when it ends. Amounts are what the agents report – never estimated.'));
    C.openModal(C.dialogBox('Usage & cost', body, h('button', { class: 'btn ghost', type: 'button', onclick: () => C.closeModal() }, 'Close'), 'usage-dlg'));
    pick(cur);
    await load(true);
    renderBar();
    if (stage.isConnected) pick(cur);
  }

  // ---------- the compact Stats card in a project's Overview ----------
  function cardLine(v) {
    const { h } = C;
    if (!v || v.ok === false) return h('span', { class: 'dim card-empty-line' }, 'could not read');
    const u = v.usage?.d30;
    const bits = [];
    if (u?.entries) {
      const tok = totalTokens(u);
      bits.push(['Tokens · 30 d', tok ? fmtTokens(tok) : 'no data']);
      const c = costSpans(u.cost, u.noCost);
      bits.push(['Cost · 30 d', c]);
    }
    if (v.waits?.medianMs != null) bits.push(['Waits for you', `${fmtDur(v.waits.medianMs)} median`]);
    else if (v.waits?.open) bits.push(['Waits for you', `${v.waits.open} now`]);
    if (v.abandoned?.count) bits.push(['Left alone', String(v.abandoned.count), 'warn']);
    if (v.runs?.total) bits.push(['Runs failed', `${v.runs.errorPct}%`, v.runs.error ? 'warn' : '']);
    if (workedMs(v.hours)) bits.push(['Agents worked · 7 d', fmtHours(workedMs(v.hours))]);
    if (!bits.length) return h('span', { class: 'dim card-empty-line' }, 'nothing in the last 30 days');
    return h(
      'div',
      { class: 'st-card-row' },
      bits.map(([k, val, cls]) => h('div', { class: `st-kv ${cls || ''}` }, h('span', { class: 'st-k' }, k), h('span', { class: 'st-v' }, val))),
    );
  }
  /** Numbers under the title; nothing to show → the title line alone says so (like the other empty cards). */
  function fillCard(c, v) {
    c.node.classList.toggle('hidden', statsMissing);
    const line = cardLine(v);
    const empty = line.classList.contains('card-empty-line');
    c.sub.replaceChildren(empty ? line : '');
    c.body.classList.toggle('hidden', empty);
    c.body.replaceChildren(empty ? '' : line);
  }
  /** The project's Stats card – the same node for a folder every render, filled when its numbers arrive. */
  function card(dir) {
    if (!C || !hasStats() || !dir) return null;
    const { h, I } = C;
    let c = cards.get(dir);
    if (!c) {
      const sub = h('span', { class: 'st-card-sub' }, h('span', { class: 'dim card-empty-line' }, 'counting…'));
      const body = h('div', { class: 'st-card-body hidden' });
      const node = h('div', { class: 'card stats-card', 'data-dir': dir }, h('div', { class: 'card-title' }, I('usage'), 'Stats', sub, h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn ghost tiny st-open', title: 'Tokens, cost and how the work goes in this project', onclick: () => open({ project: dir }) }, 'Open stats')), body);
      c = { node, body, sub, at: 0, busy: false };
      cards.set(dir, c);
      const kept = statsCache.get(dir);
      if (kept) fillCard(c, kept.v);
    }
    if (!c.busy && Date.now() - c.at > CARD_TTL) {
      c.busy = true;
      loadStats(dir).then((v) => {
        c.busy = false;
        c.at = Date.now();
        fillCard(c, v);
      });
    }
    return c.node;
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
    card,
    refresh,
    /** for tests: the pure helpers */
    _fmtTokens: fmtTokens,
    _fmtUsd: fmtUsd,
    _fmtDur: fmtDur,
  };
})();
