// Agents status, installation, sign-in, and pre-flight "Check for tonight" dialogs.
import { ctx } from './ctx.js';
import { fill, h, I, mark, tilde, toast } from './helpers.js';

// ---------- 051: Agents – installed / signed in, Install and Sign in with each agent's official tools ----------
// The server (src/agents.js) owns the commands; the page only names the agent and the action. Install = the official
// installer in a visible terminal after a confirmation that shows the command; without a terminal: copy-paste steps.
export const agentsInfo = { list: null, at: 0, p: null, subs: new Set() };
export async function loadAgents(force = false) {
  if (!force && agentsInfo.list && Date.now() - agentsInfo.at < 60_000) return agentsInfo.list;
  if (agentsInfo.p) return agentsInfo.p;
  agentsInfo.p = (async () => {
    let r = null;
    try {
      r = window.ccs.agents ? await window.ccs.agents() : null;
    } catch {}
    if (r?.ok) agentsInfo.list = r.agents;
    agentsInfo.at = Date.now();
    agentsInfo.p = null;
    for (const fn of agentsInfo.subs) {
      try {
        fn();
      } catch {}
    }
    return agentsInfo.list;
  })();
  return agentsInfo.p;
}
export const agentOf = (id) => agentsInfo.list?.find((a) => a.id === id) || null;
export const agentMissing = (id) => agentOf(id)?.state === 'missing';
export const termAvailable = () => !!window.Terminal && (!ctx.state.web || !!ctx.state.web.terminal);
export const AGENT_STATE = { ready: ['check', 'Ready', 'ok'], 'signed-out': ['warning', 'Sign in needed', 'warn'], missing: ['error', 'Not installed', 'err'] };
export const agentLetter = (id) => (ctx.AGENT_NAMES[id] || id).slice(0, 1).toUpperCase();
/** A command to copy: monospace, with a Copy button. */
export const cmdBox = (cmd) =>
  h('div', { class: 'ag-cmd' }, h('code', { class: 'mono' }, cmd), h('button', { class: 'btn ghost tiny ag-copy', type: 'button', title: 'Copy the command', onclick: () => ctx.copyPath(cmd) }, I('copy', 13), 'Copy'));
const docLink = (url, text = 'Documentation') => h('a', { class: 'ag-doc', href: url, target: '_blank', rel: 'noopener noreferrer' }, I('external', 12), text);

/** One agent: its state, version and path, what it is for, and Install / Sign in / Check again. */
function agentRow(a, rerender) {
  // the files say signed in, but the check before a run (the CLI itself) says signed out
  const [ic, label, cls] = a.state === 'ready' && a.health?.loggedOut ? ['warning', 'Signed out for runs', 'warn'] : AGENT_STATE[a.state] || AGENT_STATE.missing;
  const acts = [];
  if (a.state === 'missing') acts.push(h('button', { class: 'btn primary small ag-install', type: 'button', onclick: () => agentSetup('install', a, rerender) }, I('download', 14), 'Install…'));
  if (a.state === 'signed-out') acts.push(h('button', { class: 'btn primary small ag-signin', type: 'button', onclick: () => agentSetup('login', a, rerender) }, I('enter', 14), 'Sign in…'));
  if (a.state === 'ready')
    acts.push(h('button', { class: 'btn ghost small ag-signin', type: 'button', title: 'Sign in again or switch the account', onclick: () => agentSetup('login', a, rerender) }, 'Sign in again'));
  // 181 (audit P2-3): the state in one sentence – what it means and what to do; the rest is for "Details"
  const toolsOff = a.zeno && (a.zeno.skill !== 'current' || a.zeno.mcp !== 'current');
  if (toolsOff && a.state === 'ready' && termAvailable())
    acts.unshift(
      h(
        'button',
        {
          class: 'btn primary small ag-connect',
          type: 'button',
          title: 'Adds the domek.sh skill and tools to this agent – in a terminal window, so you see every step',
          onclick: () => (ctx.closeModal(), ctx.openTerm('agent-connect', a.id)),
        },
        I('robot', 14),
        'Connect domek.sh tools',
      ),
    );
  const say = a.health?.loggedOut
    ? `Signed out for runs without you${a.health.checkedAt ? ` (checked ${ctx.since(a.health.checkedAt)} ago)` : ''} – its automations do not start until you sign in again.`
    : a.state === 'signed-out'
      ? 'It cannot start sessions or automations until you sign in.'
      : a.state === 'missing'
        ? null // the chip says it, Install… is next to it
        : toolsOff
          ? 'domek.sh tools not connected – in a session it cannot see or add your automations.'
          : a.pathAdded
            ? 'Your shell does not find it – automations in the background may not start.'
            : null; // Ready – the chip says it
  const sayWarn = !!(a.health?.loggedOut || a.state === 'signed-out' || toolsOff || a.pathAdded);
  const row = (k, v) => h('div', { class: 'dim small ag-meta' }, h('span', { class: 'ag-k' }, `${k}: `), v);
  const details = !a.installed
    ? []
    : [
        a.version ? row('Version', h('span', { class: 'mono' }, a.version)) : null,
        a.path ? row('Program', h('span', { class: 'mono', title: a.path }, tilde(a.path))) : null,
        a.signInHow ? row('Signed in', a.state === 'signed-out' ? `no – Sign in runs ${a.signIn.command}` : a.signInHow) : null,
        a.health?.loggedOut ? row('On a server', h('span', { class: 'mono' }, 'claude setup-token')) : null,
        a.pathAdded ? row('PATH', `not on your PATH – add ${tilde(a.path.replace(/\/[^/]+$/, ''))} to it so the background daemon finds it`) : null,
        // the domek skill and the domek-control MCP server in this agent (Claude: user scope)
        a.zeno
          ? row(
              'domek.sh tools',
              `skill ${{ current: '✓', outdated: 'outdated' }[a.zeno.skill] || '✗'} · MCP${a.id === 'claude' ? ' (user)' : ''} ${{ current: '✓', disabled: 'disabled', different: 'other entry' }[a.zeno.mcp] || '✗'}`,
            )
          : null,
        toolsOff ? cmdBox(a.zeno.command) : null,
      ].filter(Boolean);
  return h(
    'div',
    { class: `ag-row ag-${a.state}`, 'data-agent': a.id },
    h('span', { class: `agent-ic agent-${a.id}` }, agentLetter(a.id)),
    h(
      'div',
      { class: 'ag-main' },
      h('div', { class: 'ag-head' }, h('b', {}, a.label), h('span', { class: `chip ag-state ${cls}` }, I(ic, 12), label)),
      h('div', { class: 'dim small ag-desc' }, a.description),
      say ? h('div', { class: `small ag-say${sayWarn ? ' hint warn' : ''}` }, say) : null,
      details.length ? h('details', { class: 'ag-details' }, h('summary', { class: 'dim small' }, 'Details'), details) : null,
    ),
    h('div', { class: 'ag-acts' }, acts),
  );
}
/** The list of agents in `box` (Settings and the Agents dialog); kept fresh while it is on screen. */
export function agentsList(box, { force = false } = {}) {
  const render = () => {
    if (!box.isConnected && box.dataset.mounted) return agentsInfo.subs.delete(render);
    box.dataset.mounted = '1';
    const list = agentsInfo.list;
    if (!list)
      return fill(box, h('div', { class: 'hs-state loading' }, I('loader', 16), h('div', {}, h('b', {}, 'Checking the agents…'), 'Looking for Claude Code and Hermes Agent on this machine.')));
    const tn = agentsInfo.tonight;
    fill(
      box,
      list.map((a) => agentRow(a, () => loadAgents(true))),
      h(
        'div',
        { class: 'ag-foot' },
        h('button', { class: 'btn ghost tiny ag-recheck', type: 'button', onclick: () => (fill(box), (agentsInfo.list = null), render(), loadAgents(true)) }, I('refresh', 13), 'Check again'),
        window.ccs.agentsCheck
          ? h(
              'button',
              {
                class: 'btn ghost tiny ag-tonight',
                type: 'button',
                disabled: !!tn?.busy,
                title: 'Asks Claude Code now, without a model: is it signed in for unattended runs, are the MCP servers of your projects connected',
                onclick: () => checkTonightUI(),
              },
              I(tn?.busy ? 'loader' : 'moon', 13),
              tn?.busy ? 'Checking…' : 'Check for tonight',
            )
          : null,
      ),
      tn?.res ? tonightResult(tn.res) : null,
    );
  };
  agentsInfo.subs.add(render);
  render();
  loadAgents(force);
  return box;
}
/** Agents → Check for tonight – asks now (no model) and lists what would stop a run. */
async function checkTonightUI() {
  agentsInfo.tonight = { busy: true, res: agentsInfo.tonight?.res || null };
  const notify = () => {
    for (const fn of agentsInfo.subs) {
      try {
        fn();
      } catch {}
    }
  };
  notify();
  let res = null;
  try {
    res = await window.ccs.agentsCheck();
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  agentsInfo.tonight = { busy: false, res };
  loadAgents(true); // the row's "signed out" line follows the new answer
  notify();
  ctx.inboxV.sig = null;
  ctx.inboxPoll?.();
}
function tonightResult(res) {
  if (!res?.ok) return h('div', { class: 'ag-tonight-res' }, mark('error', res?.error || 'The check failed'));
  const row = (ok, head, text) =>
    h('div', { class: `ag-tn-row ${ok === false ? 'err' : ok ? 'ok' : 'unknown'}` }, h('span', { class: 'ag-tn-ic' }, ok === false ? '✗' : ok ? '✓' : '?'), h('b', {}, head), text ? h('span', { class: 'dim small' }, ` – ${text}`) : null);
  const rows = [
    ...(res.agents || []).map((a) => row(a.ok, ctx.AGENT_NAMES[a.id] || a.id, a.ok ? 'signed in for unattended runs' : a.reason)),
    ...(res.projects || []).map((p) => row(p.ok, p.project, p.ok ? `MCP: ${p.servers.map((s) => s.name).join(', ')} connected` : p.reason)),
  ];
  const all = [...(res.agents || []), ...(res.projects || [])];
  const bad = all.filter((x) => x.ok === false).length;
  const unsure = all.some((x) => x.ok == null);
  return h(
    'div',
    { class: 'ag-tonight-res' },
    h(
      'div',
      { class: 'ag-tn-head' },
      h('b', {}, bad ? `${bad} thing${bad > 1 ? 's' : ''} would stop tonight’s runs` : unsure ? 'Not everything could be confirmed' : 'Ready for tonight'),
      h('span', { class: 'dim small' }, ` · checked ${ctx.since(res.at)} ago, without a model`),
    ),
    rows,
    res.projects?.length ? null : h('div', { class: 'dim small' }, 'No project has MCP servers in .mcp.json – only the sign-in was checked.'),
  );
}
/** Settings → Agents, or on its own (first start without a ready agent; Install… from a picker). */
export function agentsDlg({ firstRun = false } = {}) {
  const body = h(
    'div',
    { class: 'agents-dlg-body' },
    firstRun
      ? h(
          'div',
          { class: 'ag-intro' },
          h('b', {}, 'Set up an agent to get started'),
          h('div', { class: 'dim small' }, 'domek.sh runs your automations and sessions with a coding agent on this machine. Install at least one – with its official installer, in a terminal you can watch – and sign in.'),
        )
      : h('div', { class: 'dim small ag-intro' }, 'The agents domek.sh can run. Install and Sign in open a terminal with the agent’s own official tools.'),
    agentsList(h('div', { class: 'ag-list' }), { force: true }),
  );
  const foot = firstRun
    ? [
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn ghost ag-later', type: 'button', onclick: () => (localStorage.setItem('zb.agentsSetupLater', String(Date.now())), ctx.closeModal()) }, 'Not now'),
      ]
    : h('button', { class: 'btn ghost', type: 'button', onclick: () => ctx.closeModal() }, 'Close');
  ctx.openModal(ctx.dialogBox('Agents', body, foot, 'small agents-dlg'));
}
/**
 * Install / Sign in: first what will run (the official command, the docs), then a terminal on a click. No terminal
 * here (domek serve without node-pty): the same steps to do by hand.
 */
export function agentSetup(action, a, after) {
  const install = action === 'install';
  const cmd = install ? a.install.command : a.signIn.command;
  const docs = install ? a.install.docs : a.signIn.docs;
  const where = ctx.state.web ? `on ${ctx.state.web.host.replace(/:\d+$/, '')} (the machine that runs domek.sh)` : 'on this Mac';
  const steps = install
    ? [
        h('li', {}, `Open a terminal ${where}.`),
        h('li', {}, 'Run the official installer:', cmdBox(cmd)),
        h('li', {}, 'Sign in:', cmdBox(a.signIn.command), h('div', { class: 'dim small' }, a.signIn.hint)),
        h('li', {}, 'Come back here and click Check again.'),
      ]
    : [h('li', {}, `Open a terminal ${where}.`), h('li', {}, 'Run:', cmdBox(cmd), h('div', { class: 'dim small' }, a.signIn.hint)), h('li', {}, 'Come back here and click Check again.')]; // by hand in a terminal: the CLI's own words fit
  const term = termAvailable();
  const run = () => {
    ctx.closeModal();
    ctx.openTerm(install ? 'agent-install' : 'agent-login', a.id);
  };
  const body = h(
    'div',
    { class: 'ag-setup' },
    install ? h('div', { class: 'small' }, `Installs ${a.label} with its official installer.`) : h('div', { class: 'small' }, a.signIn.appHint || a.signIn.hint),
    term
      ? [
          h('div', { class: 'dim small' }, install ? 'It runs in a terminal window – you see every step and can stop it.' : 'It opens in a terminal window.'),
          h('details', { class: 'ag-details' }, h('summary', { class: 'dim small' }, 'Details'), install ? h('div', { class: 'dim small' }, a.install.note) : null, cmdBox(cmd)),
        ]
      : [
          h('div', { class: 'banner info small' }, `The built-in terminal is not available here${ctx.state.web?.terminalError ? ` (${ctx.state.web.terminalError})` : ''} – do it by hand:`),
          h('ol', { class: 'ag-steps' }, steps),
        ],
    h('div', { class: 'small' }, docLink(docs, install ? `${a.label} installation docs` : `${a.label} sign-in docs`)),
  );
  const foot = [
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn ghost', type: 'button', onclick: () => agentsDlg() }, term ? 'Cancel' : 'Back'),
    term
      ? h('button', { class: 'btn primary ag-run', type: 'button', onclick: run }, I('terminal', 14), install ? 'Run installer in terminal' : 'Open sign-in in terminal')
      : h('button', { class: 'btn primary ag-recheck', type: 'button', onclick: () => (after?.(), agentsDlg()) }, I('refresh', 14), 'Check again'),
  ];
  ctx.openModal(ctx.dialogBox(install ? `Install ${a.label}` : `Sign in · ${a.label}`, body, foot, 'small agents-dlg ag-setup-dlg'));
}
/** A setup terminal ended: check again and say what changed (the terminal stays open with the installer’s output). */
export async function agentSetupEnded(id, info, kind = null) {
  const list = await loadAgents(true);
  const a = list?.find((x) => x.id === id);
  if (!a) return;
  // 181: Connect domek.sh tools – say whether the tools are there now (not "ready", which it was before)
  if (kind === 'agent-connect') {
    const on = a.zeno && a.zeno.skill === 'current' && a.zeno.mcp === 'current';
    return void toast(on ? `${a.label} can use the domek.sh tools now` : `⚠ ${a.label}: the domek.sh tools are not fully connected – see the terminal`, on ? 'ok' : 'warn');
  }
  const msg =
    a.state === 'ready'
      ? `${a.label} is ready${a.version ? ` (${a.version})` : ''}`
      : a.state === 'signed-out'
        ? `${a.label} is installed – next: Sign in (Settings → Agents)`
        : `${a.label} is still not installed${info?.exitCode ? ` (exit ${info.exitCode})` : ''} – see the terminal`;
  toast(a.state === 'missing' ? `✗ ${msg}` : msg, a.state === 'ready' ? 'ok' : a.state === 'missing' ? 'err' : 'info');
  // after a sign-in ask again at once – the "signed out" card goes when the CLI agrees
  if (a.state === 'ready' && window.ccs.agentsCheck) window.ccs.agentsCheck().then(() => ((ctx.inboxV.sig = null), ctx.inboxPoll(), loadAgents(true)), () => {});
  ctx.state.sig = null;
  if (ctx.onb.parked) ctx.resumeOnboarding(); // back to the intro's first step, now with the new state
  ctx.refresh();
}
/** Install… next to a missing agent in a picker – the Agents dialog (it shows the official command first). */
export const installLink = (id, cls = '') =>
  h('button', { class: `btn ghost tiny ag-install-link ${cls}`, type: 'button', onclick: (e) => (e.preventDefault(), e.stopPropagation(), ctx.closeModal(), agentsDlg()) }, I('download', 12), 'Install…');
/** First start: no agent ready → the Agents step (once a day at most after "Not now"). */
export async function agentsFirstRun() {
  if (ctx.state.screenshot || window.zbMachine?.id) return; // 260: agents of another computer are installed there
  if (ctx.onb.el || !ctx.onboarded()) return; // the intro's first step is this check
  const later = Number(localStorage.getItem('zb.agentsSetupLater') || 0);
  if (Date.now() - later < 24 * 3600e3) return;
  const list = await loadAgents();
  if (!list || list.some((a) => a.state === 'ready') || ctx.modalOpen()) return;
  agentsDlg({ firstRun: true });
}
