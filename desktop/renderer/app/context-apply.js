// Agent context read-only audit (instructions, skills, MCP) and project/global Apply + Undo flow.
import { ctx } from './ctx.js';
import { $, I, act, fill, h, mark, skel, tilde, toast } from './helpers.js';

// ---------- 070 M2: Context – what each agent sees (instructions, skills, MCP), read only ----------
// A window like an automation's (#detail). dir = a project, null = the global layer (Settings → Agents). The scan
// (src/context.js, schema 1) runs on open and on Refresh only – never on every refresh of the page.
const CX_AGENTS = [
  ['claude', 'Claude Code', 'Claude'],
  ['hermes', 'Hermes', 'Hermes'],
  ['antigravity', 'Antigravity', 'agy'],
];
const CX_MARK = { sees: '✓', warn: '⚠', no: '✗', na: '–' };
const CX_WORD = { sees: 'sees', warn: 'divergence', no: 'does not see', na: 'not applicable' };
const ctxV = { cache: new Map(), open: {} };
/** Opens the Context window of a project (dir) or the global one (null). */
export function openContext(dir = ctx.state.dir) {
  ctx.openTab({ type: 'context', dir: dir || null, title: dir ? 'Context' : 'Global context' });
}
async function loadContext(t, force = false) {
  const key = t.dir || '';
  const have = ctxV.cache.get(key);
  if (have?.loading || (have && !force)) return;
  ctxV.cache.set(key, { ...(have || {}), loading: true });
  if (ctx.tabs.shown === t.key) ctx.renderDetail();
  let r;
  try {
    r = window.ccs.contextStatus ? await window.ccs.contextStatus(t.dir || null) : { ok: false, error: 'not available here' };
  } catch (e) {
    r = { ok: false, error: e?.message || String(e) };
  }
  ctxV.cache.set(key, { loading: false, at: Date.now(), r: r?.ok ? r.context : have?.r || null, apply: r?.ok ? r.apply || null : have?.apply || null, error: r?.ok ? null : r?.error || 'the scan failed' });
  ctx.loadAgents(force).then(() => ctx.tabs.shown === ctx.curTab()?.key && ctx.curTab().type === 'context' && ctx.renderDetail());
  if (ctx.tabs.shown === t.key) ctx.renderDetail();
}
/** One ✓ ⚠ ✗ – cell: the mark, a word under it (source or kind), the reason in the tooltip. */
function cxCell(c, id, short) {
  const st = c?.state || 'na';
  const what = st === 'sees' || st === 'warn' ? c.source || c.kind || '' : '';
  const tip = [`${short}: ${CX_WORD[st]}${c?.uncertain ? ' (not confirmed)' : ''}`, c?.reason, c?.uncertainWhy].filter(Boolean).join('\n');
  return h('span', { class: `cx-cell cx-${st} cx-ag-${id}`, title: tip }, h('span', { class: 'cx-who' }, short), h('b', { class: 'cx-mk' }, CX_MARK[st] || '?', c?.uncertain ? '?' : ''), what ? h('span', { class: 'cx-what' }, what) : null);
}
/** The reasons of the cells that are not ✓ – as text (a phone has no hover). */
function cxWhy(agents) {
  const lines = CX_AGENTS.filter(([id]) => agents[id] && agents[id].state !== 'sees' && agents[id].reason).map(([id, , short]) => h('div', {}, h('b', {}, `${short} ${CX_MARK[agents[id].state]} `), agents[id].reason));
  return lines.length ? h('div', { class: 'cx-why' }, lines) : null;
}
function cxRow(name, agents, src, extra) {
  return h('div', { class: 'cx-row' }, h('div', { class: 'cx-name', title: name }, name, extra ? h('span', { class: 'cx-extra' }, extra) : null), h('div', { class: 'cx-cells' }, CX_AGENTS.map(([id, , short]) => cxCell(agents[id], id, short))), h('div', { class: 'cx-src', title: src }, src), cxWhy(agents));
}
const cxHead = () => h('div', { class: 'cx-row cx-headrow', 'aria-hidden': 'true' }, h('div', { class: 'cx-name' }), h('div', { class: 'cx-cells' }, CX_AGENTS.map(([id, label]) => h('span', { class: `cx-cell cx-ag-${id}` }, label))), h('div', { class: 'cx-src' }, 'source'));
function cxFold(key, title, body, open = false) {
  return h('details', { class: 'cx-fold', open: ctxV.open[key] ?? open, ontoggle: (e) => (ctxV.open[key] = e.target.open) }, h('summary', {}, title), body);
}
const cxLegend = () =>
  h(
    'div',
    { class: 'cx-legend dim small' },
    [
      ['sees', 'sees'],
      ['warn', 'divergence / needs trust'],
      ['no', 'does not see'],
      ['na', 'not applicable'],
    ].map(([st, w]) => h('span', { class: `cx-${st}` }, h('b', { class: 'cx-mk' }, CX_MARK[st]), ` ${w}`)),
    h('span', {}, h('b', { class: 'cx-mk' }, '?'), ' not confirmed'),
  );
/** Agents installed here (Settings → Agents): a column of an agent that is not installed is muted. */
function cxAgentsBar() {
  const list = ctx.agentsInfo.list || [];
  return h(
    'div',
    { class: 'cx-agents' },
    CX_AGENTS.map(([id, label]) => {
      const a = list.find((x) => x.id === id);
      const [tone, word] = !a ? ['muted', 'checking…'] : a.state === 'ready' ? ['ok', a.version ? `ready · ${String(a.version).split(/\s/)[0]}` : 'ready'] : a.state === 'signed-out' ? ['warn', 'installed · not signed in'] : ['err', 'not installed'];
      return h('span', { class: `chip ${tone} cx-agent`, title: a ? `${label}: ${word}${a.path ? `\n${a.path}` : ''}` : label }, h('i', { class: 'dot' }), h('b', {}, label), h('span', {}, word));
    }),
    h('button', { class: 'btn ghost tiny cx-agents-btn', type: 'button', title: 'Install or sign in (Settings → Agents)', onclick: () => ctx.agentsDlg() }, 'Agents…'),
  );
}
function cxInstructions(ins, global) {
  const rows = CX_AGENTS.map(([id, label, short]) => {
    const a = ins.agents[id] || { state: 'na', reads: [], ignored: [] };
    const reads = a.reads.filter((x) => !x.empty).map((x) => `${x.display}${x.via === 'import' ? ' (import)' : x.via === 'link' ? ' (link)' : ''}`);
    return h(
      'div',
      { class: `cx-ins cx-${a.state}` },
      h('div', { class: 'cx-ins-head' }, h('b', { class: 'cx-mk', title: CX_WORD[a.state] }, CX_MARK[a.state] || '?', a.uncertain ? '?' : ''), h('span', { class: 'cx-ins-who' }, label), h('span', { class: 'cx-ins-what mono' }, reads.join(', ') || (a.state === 'sees' ? '' : ''))),
      a.reason ? h('div', { class: 'cx-ins-note dim small' }, a.reason) : null,
      a.uncertainWhy ? h('div', { class: 'cx-ins-note dim small' }, `not confirmed: ${a.uncertainWhy}`) : null,
      a.ignored.map((x) => h('div', { class: 'cx-ins-note dim small' }, h('span', { class: 'mono' }, x.display), ` – not read: ${x.reason}`)),
    );
  });
  const g = ins.global;
  return [
    h('div', { class: 'cx-ins-list' }, rows),
    ins.shared ? h('div', { class: 'dim small cx-note' }, h('span', { class: 'mono' }, ins.shared.display), ins.shared.note ? ` – ${ins.shared.note}` : '') : null,
    !global && g
      ? h('div', { class: 'cx-ins-global small' }, h('span', { class: 'dim' }, 'Global instructions: '), CX_AGENTS.map(([id, , short]) => cxCell(g.agents[id], id, short)), h('button', { type: 'button', class: 'linkish', onclick: () => openContext(null) }, 'Global context ›'))
      : null,
  ];
}
function cxTable(kind, rows, r) {
  const layer = r.scope;
  const mine = rows.filter((x) => x.scope === layer);
  const others = rows.filter((x) => x.scope !== layer);
  const bundled = kind === 'skills' ? mine.filter((x) => x.sources.length && x.sources.every((s) => s.bundled)) : [];
  const main = mine.filter((x) => !bundled.includes(x));
  const srcOf = kind === 'skills' ? (x) => [...new Set(x.sources.map((s) => `${s.display}${s.kind === 'link' ? ' (link)' : ''}`))].join(', ') : (x) => [...new Set(x.sources.map((s) => s.display || s.origin))].join(', ');
  const extraOf = kind === 'skills' ? (x) => (x.identical ? null : 'copies differ') : (x) => [x.sources[0]?.transport, x.identical ? null : 'entries differ'].filter(Boolean).join(' · ') || null;
  const list = (xs) => h('div', { class: 'cx-table' }, cxHead(), xs.map((x) => cxRow(x.name, x.agents, srcOf(x), extraOf(x))));
  return [
    main.length ? list(main) : h('div', { class: 'dim small cx-none' }, kind === 'skills' ? (layer === 'global' ? 'No global skills.' : 'No skills in this project.') : layer === 'global' ? 'No global MCP servers.' : 'No MCP servers in this project.'),
    bundled.length ? cxFold(`${kind}:bundled`, `${bundled.length} skill${bundled.length === 1 ? '' : 's'} bundled with Hermes – only Hermes has them`, list(bundled)) : null,
    others.length && layer === 'project' ? cxFold(`${kind}:global`, `Plus ${others.length} global ${kind === 'skills' ? `skill${others.length === 1 ? '' : 's'}` : `server${others.length === 1 ? '' : 's'}`} (all projects)`, list(others)) : null,
  ];
}
// ---------- 070 M3: Apply in a project – a preview of each fix, Apply (a copy first), Undo ----------
// The server works the change out again from a fresh scan (src/context-apply.js); the page only names the proposal
// (code + item), shows the preview and sends back its hash. 070 M4: the same for the global layer (t.dir === null):
// every global change needs the confirm box, and only on the machine that runs Zeno (a phone previews only).
ctxV.plan = null; // the open preview: { key, dir, code, item, loading, res, choice, confirm }
const cxPlanKey = (p) => `${p.code}\u0000${p.item ?? ''}`;
const CX_DONE = {
  'add-agents-md': 'Renamed to AGENTS.md',
  'compare-skill': 'Skill copies made one',
  'link-global-instructions': 'Global instructions linked',
  'shared-global-instructions': 'Global instructions moved to ~/.agents/AGENTS.md',
  'share-global-skill': 'Skill shared from ~/.agents/skills',
  'replace-imported-copy': 'Hermes copy replaced by the shared skill',
  'install-zenobot-skill': 'domek skill installed',
  'move-claude-to-agents': 'CLAUDE.md moved to AGENTS.md',
  'fill-agents-md': 'AGENTS.md filled from CLAUDE.md',
  'import-agents-in-claude': 'CLAUDE.md now imports AGENTS.md',
  'move-skill-to-agents': 'Skill moved to .agents/skills',
  'link-skill-for-claude': 'Skill linked for Claude',
  'fix-skill-front-matter': 'Front matter fixed',
  'hermes-trust': 'Hermes trusts this repository',
  'add-mcp': 'MCP server added',
  'compare-mcp': 'MCP entries made the same',
};
const CX_KIND = { create: ['ok', 'new file'], modify: ['warn', 'changes'], move: ['info', 'move'], link: ['info', 'symlink'], stash: ['warn', 'to the copy folder'], replace: ['warn', 'becomes a symlink'] };
/** global Apply / Undo only where Zeno runs – the desktop app, or a browser on that machine (serve refuses others). */
const cxGlobalHere = () => !ctx.state.web || !!ctx.state.web.localRequest;
async function cxPreview(t, p, choice = null) {
  const key = cxPlanKey(p);
  const prev = ctxV.plan?.key === key && ctxV.plan.dir === t.dir ? ctxV.plan : null;
  ctxV.plan = { key, dir: t.dir, code: p.code, item: p.item ?? null, loading: true, res: prev?.res || null, choice, confirm: false };
  ctx.renderDetail();
  let res;
  try {
    res = await window.ccs.contextPlan(t.dir, p.code, p.item ?? null, choice ? { choice } : {});
  } catch (e) {
    res = { ok: false, error: e?.message || String(e) };
  }
  if (ctxV.plan?.key !== key || ctxV.plan.dir !== t.dir) return; // closed or another one opened meanwhile
  ctxV.plan = { ...ctxV.plan, loading: false, res };
  if (ctx.tabs.shown === t.key) ctx.renderDetail();
}
function cxClosePlan() {
  ctxV.plan = null;
  ctx.renderDetail();
}
async function cxApply(t, pl) {
  const x = pl.res?.plan;
  if (!x) return;
  const r = await act(`cx-apply:${pl.key}`, () => window.ccs.contextApply(t.dir, pl.code, pl.item, { expect: x.hash, confirm: pl.confirm === true, ...(pl.choice ? { choice: pl.choice } : {}) }));
  if (!r) return;
  if (r.ok && r.state === 'applied') {
    ctxV.plan = null;
    toast(`✓ ${CX_DONE[pl.code] || 'Applied'} – a copy is kept`, 'ok', { action: { label: 'Undo', run: () => cxUndo(t, r.id) } });
    for (const w of (r.warnings || []).filter((w) => !x.warnings.includes(w))) toast(`⚠ ${w}`, 'warn', { ms: 9000 });
  } else if (r.ok) {
    ctxV.plan = null;
    toast('Nothing to do – it is already fixed', 'info');
  } else {
    if (r.plan) ctxV.plan = { ...pl, res: { ok: true, plan: r.plan }, confirm: false };
    toast(`✗ ${r.error}`, 'err');
  }
  loadContext(t, true);
}
async function cxUndo(t, id = null) {
  const r = await act(`cx-undo:${t.dir}`, () => window.ccs.contextUndo(t.dir, id));
  if (!r) return;
  toast(r.ok ? `↻ Undone: ${CX_DONE[r.code] || r.title || 'the last change'}` : `✗ ${r.error}`, r.ok ? 'info' : 'err');
  loadContext(t, true);
}
/** The persistent "Undo last change" bar (the toast's Undo goes away after a few seconds). */
function cxLastChange(t, last) {
  return h(
    'div',
    { class: 'cx-last' },
    I('refresh', 14),
    h('span', { class: 'cx-last-text' }, h('b', {}, 'Last change: '), CX_DONE[last.code] || last.title, last.at ? h('span', { class: 'dim' }, ` · ${ctx.ago(last.at)}`) : null),
    h('button', { class: 'btn ghost small cx-undo-btn', type: 'button', 'data-act': `cx-undo:${t.dir}`, disabled: !t.dir && !cxGlobalHere(), title: !t.dir && !cxGlobalHere() ? 'Only on the computer that runs domek.sh' : 'Put the files back as they were before this change (only while nobody changed them since)', onclick: () => cxUndo(t, last.id) }, 'Undo last change'),
  );
}
function cxDiff(text) {
  return h(
    'pre',
    { class: 'cx-diff' },
    String(text)
      .split('\n')
      .map((l) => h('span', { class: l.startsWith('+ ') ? 'add' : l.startsWith('- ') ? 'del' : l === '…' ? 'gap' : 'ctx' }, l, '\n')),
  );
}
function cxPlanView(t, p, pl) {
  const res = pl.res;
  if (pl.loading && !res) return h('div', { class: 'cx-plan' }, skel(2));
  const close = h('button', { class: 'btn ghost small', type: 'button', onclick: cxClosePlan }, 'Close');
  if (!res?.ok) return h('div', { class: 'cx-plan' }, h('div', { class: 'banner err' }, mark('error', res?.error || 'No preview')), h('div', { class: 'cx-plan-btns' }, close));
  if (!res.plan) return h('div', { class: 'cx-plan' }, h('div', { class: 'dim small' }, 'Nothing to do – it is already fixed.'), h('div', { class: 'cx-plan-btns' }, close));
  const x = res.plan;
  const picking = x.choices && !x.choice;
  const remote = !t.dir && !cxGlobalHere();
  const can = !x.blocked && !pl.loading && !remote && (!x.needsConfirm || pl.confirm);
  return h(
    'div',
    { class: 'cx-plan', 'aria-busy': pl.loading ? 'true' : null },
    x.summary ? h('div', { class: 'cx-plan-sum small' }, x.summary) : null,
    x.choices
      ? h(
          'div',
          { class: 'cx-choices', role: 'radiogroup', 'aria-label': 'Which entry stays' },
          h('div', { class: 'small dim' }, 'Which entry stays?'),
          x.choices.map((c) =>
            h(
              'label',
              { class: `cx-choice${x.choice === c.id ? ' on' : ''}` },
              h('input', { type: 'radio', name: `cx-choice-${pl.key}`, checked: x.choice === c.id, onchange: () => cxPreview(t, p, c.id) }),
              h('span', {}, h('b', {}, c.label), h('span', { class: 'mono small cx-choice-entry' }, c.entry)),
            ),
          ),
        )
      : null,
    x.blocked && !picking ? h('div', { class: 'banner warn' }, mark('warning', x.blocked)) : null,
    !x.blocked
      ? h(
          'div',
          { class: 'cx-files' },
          x.files.map((f) => {
            const [tone, word] = CX_KIND[f.kind] || ['muted', f.kind];
            return h('div', { class: 'cx-file' }, h('div', { class: 'cx-file-head' }, h('span', { class: `chip ${tone}` }, word), h('span', { class: 'mono cx-file-name' }, f.display)), f.diff ? cxDiff(f.diff) : null, f.list?.length ? h('ul', { class: 'cx-file-list mono small' }, f.list.map((l) => h('li', {}, l))) : null);
          }),
        )
      : null,
    !x.blocked && x.commands.length ? h('div', { class: 'cx-cmds small' }, h('b', {}, 'Runs: '), x.commands.map((c) => h('code', { class: 'mono' }, c))) : null,
    !x.blocked && x.warnings.length ? h('ul', { class: 'cx-plan-warns small' }, x.warnings.map((w) => h('li', {}, h('b', { class: 'cx-mk' }, '⚠'), h('span', {}, w)))) : null,
    !x.blocked && remote ? h('div', { class: 'banner info cx-remote' }, mark('info', 'Global changes are made only on the computer that runs domek.sh (the desktop app or a browser there) – here you can preview them.')) : null,
    !x.blocked && x.needsConfirm && !remote
      ? h(
          'label',
          { class: 'cx-confirm small' },
          h('input', { type: 'checkbox', checked: !!pl.confirm, onchange: (e) => ((ctxV.plan.confirm = e.target.checked), ctx.renderDetail()) }),
          h('span', {}, pl.code === 'hermes-trust' ? 'I trust this repository – let Hermes load its skills' : !t.dir ? `I understand: this changes the agents’ settings for every project${x.commands.length ? ' and runs the command' + (x.commands.length > 1 ? 's' : '') + ' above' : ''}` : 'Run the command now (it changes the agent’s own settings)'),
        )
      : null,
    h(
      'div',
      { class: 'cx-plan-btns' },
      h('button', { class: 'btn primary small cx-apply-btn', type: 'button', disabled: !can, 'data-act': `cx-apply:${pl.key}`, onclick: () => cxApply(t, pl) }, x.needsConfirm ? (x.commands.length > 1 ? 'Run commands' : 'Run command') : 'Apply'),
      close,
    ),
  );
}
function cxProposal(t, p, codes) {
  const can = codes.includes(p.code);
  const pl = ctxV.plan && ctxV.plan.dir === t.dir && ctxV.plan.key === cxPlanKey(p) ? ctxV.plan : null;
  return h(
    'li',
    { class: `cx-prop${pl ? ' open' : ''}` },
    h(
      'div',
      { class: 'cx-prop-head' },
      h('span', { class: 'cx-prop-text' }, p.text),
      can
        ? h('button', { class: 'btn ghost small cx-prev-btn', type: 'button', 'aria-expanded': pl ? 'true' : 'false', onclick: () => (pl ? cxClosePlan() : cxPreview(t, p)) }, pl ? 'Hide' : 'Preview…')
        : h('span', { class: 'chip muted cx-byhand', title: 'domek.sh cannot do this one yet – do it by hand' }, 'by hand'),
    ),
    pl ? cxPlanView(t, p, pl) : null,
  );
}
export function renderContextView(t) {
  const d = $('detail');
  // an agent that is not installed here: its column is muted (Settings → Agents installs it)
  const off = CX_AGENTS.filter(([id]) => ctx.agentsInfo.list?.some((a) => a.id === id && !a.installed && a.state !== 'ready' && a.state !== 'signed-out')).map(([id]) => ` cx-off-${id}`).join('');
  d.className = `context-view${off}`;
  const key = t.dir || '';
  const c = ctxV.cache.get(key);
  if (!c) loadContext(t);
  const r = c?.r;
  const proj = t.dir ? ctx.state.snap?.projects.find((p) => p.dir === t.dir) : null;
  const title = t.dir ? `Context · ${proj?.name || t.dir.split('/').pop()}` : 'Global context';
  const head = h(
    'div',
    { class: 'd-head' },
    ctx.backBtn('detail'),
    h('div', { class: 'd-title' }, title),
    h('button', { class: 'btn ghost tiny cx-refresh', type: 'button', title: 'Scan again', disabled: !!c?.loading, onclick: () => loadContext(t, true) }, I(c?.loading ? 'loader' : 'refresh', 13), h('span', { class: 'tv-lbl' }, c?.loading ? 'Scanning…' : 'Refresh')),
  );
  if (!r) return fill(d, head, c?.error ? h('div', { class: 'banner err' }, mark('error', `The scan failed: ${c.error}`)) : h('div', { class: 'none' }, 'Scanning what each agent sees…'));
  const g = r.scope === 'global';
  const divs = r.divergences.filter((x) => !!x.global === g);
  const builtin = divs.filter((x) => x.code === 'skill-builtin');
  const shown = divs.filter((x) => x.code !== 'skill-builtin');
  const warnN = shown.filter((x) => x.severity === 'warn').length;
  const props = r.proposals.filter((p) => !!p.global === g);
  const count = (rows) => rows.filter((x) => x.scope === r.scope && !(x.sources?.length && x.sources.every((s) => s.bundled))).length;
  fill(
    d,
    head,
    h(
      'div',
      { class: 'cx-sub dim small' },
      h('span', { class: 'mono' }, g ? tilde(r.home) : tilde(r.dir)),
      !g ? (r.gitRoot ? (r.gitRoot === r.dir ? null : ` · git root ${tilde(r.gitRoot)}`) : ' · not a git repository') : ' · applies to every project',
      !c.apply ? ' · read only – nothing is changed here' : g && !cxGlobalHere() ? ' · preview only here – apply on the computer that runs domek.sh' : ' · nothing is changed until you press Apply',
    ),
    c.error ? h('div', { class: 'banner err' }, mark('error', `Refresh failed: ${c.error} – showing the previous scan`)) : null,
    c.apply?.last ? cxLastChange(t, c.apply.last) : null,
    cxAgentsBar(),
    h(
      'div',
      { class: `cx-summary ${warnN ? 'warn' : 'ok'}` },
      mark(warnN ? 'warning' : 'check', warnN ? `${warnN} difference${warnN === 1 ? '' : 's'} between the agents` : 'The agents see the same things'),
    ),
    shown.length || builtin.length
      ? ctx.section(
          'Differences',
          h(
            'ul',
            { class: 'cx-divs' },
            shown.map((x) => h('li', { class: `cx-div ${x.severity}` }, h('b', { class: 'cx-mk' }, x.severity === 'warn' ? '⚠' : 'i'), h('span', {}, x.message, x.uncertain ? h('span', { class: 'dim' }, ' (not confirmed)') : null))),
            builtin.length ? h('li', { class: 'cx-div info' }, h('b', { class: 'cx-mk' }, 'i'), h('span', {}, `${builtin.length} skill${builtin.length === 1 ? '' : 's'} bundled with Hermes – only Hermes has them (see Skills)`)) : null,
          ),
        )
      : null,
    ctx.section(g ? 'Global instructions' : 'Instructions', cxInstructions(r.instructions, g)),
    ctx.section(`Skills (${count(r.skills)})`, cxTable('skills', r.skills, r)),
    ctx.section(`MCP servers (${count(r.mcp)})`, cxTable('mcp', r.mcp, r)),
    props.length && c.apply && window.ccs.contextPlan
      ? ctx.section(
          'Possible fixes',
          h('div', { class: 'cx-soon dim small' }, g ? 'Global: a change here reaches every project, so each one asks you to confirm. Preview shows exactly what would change; a copy goes to ~/.domek/backup first, and Undo puts it back.' : 'Preview shows exactly what would change. A copy is kept before every change, and Undo puts it back.'),
          h('ul', { class: 'cx-props cx-props-apply' }, props.map((p) => cxProposal(t, p, c.apply.codes))),
        )
      : props.length
        ? ctx.section(
            'Possible fixes',
            h('div', { class: 'cx-soon dim small' }, h('span', { class: 'chip muted' }, 'coming soon'), g ? ' Apply for the global layer comes in a later version – nothing is changed now. You can do these by hand:' : ' Apply buttons come in a later version – nothing is changed now. You can do these by hand:'),
            h('ul', { class: 'cx-props' }, props.map((p) => h('li', {}, p.text))),
          )
        : null,
    r.warnings.length ? ctx.section(`Files that could not be read (${r.warnings.length})`, h('ul', { class: 'cx-warns' }, r.warnings.map((x) => h('li', {}, h('b', { class: 'cx-mk' }, '!'), h('span', {}, x.message))))) : null,
    cxLegend(),
  );
}

