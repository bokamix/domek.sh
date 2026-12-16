// 220: "Needs your review" on a project's Overview – the pull requests that wait for the user's review (the server asks
// the local gh, src/files/pulls.js), each with a link to GitHub and "Review": a new session of the project's default agent
// with a ready prompt. Nothing waits, no gh, not signed in, no network: no card and no word about it.
import { ctx } from './ctx.js';
import { $, I, OFFLINE_TEXT, act, h, keep, offline, toast } from './helpers.js';

const SHOWN = 3;
const ASK_MS = 60_000; // how often the page asks the server – which asks GitHub itself every 5 min at most
const lists = new Map(); // dir → { at, r, busy, open }
const listOf = (dir) => {
  if (!lists.has(dir)) lists.set(dir, { at: 0, r: null, busy: false, open: false });
  return lists.get(dir);
};
const onScreen = (dir) => ctx.state.dir === dir && ctx.state.proj?.dir === dir && !$('main').classList.contains('hidden') && document.visibilityState === 'visible';

/** Asks the server (never from the render itself, one call at a time); repaints only when the answer says something new. */
async function load(dir, { refresh = false } = {}) {
  const l = listOf(dir);
  if (l.busy) return l.r;
  l.busy = true;
  const before = JSON.stringify(l.r?.ok ? l.r.prs : []);
  let r = null;
  try {
    r = await window.ccs.prReviews(dir, { refresh });
  } catch {} // an older server, the connection lost: nothing to show
  l.busy = false;
  l.at = Date.now();
  l.r = r;
  if (JSON.stringify(r?.ok ? r.prs : []) !== before && ctx.state.proj?.dir === dir) ctx.renderMain();
  return r;
}
/** Only the project on screen is asked about. */
function ensure(dir) {
  if (!dir || !window.ccs.prReviews || ctx.state.screenshot || offline() || !onScreen(dir)) return;
  const l = listOf(dir);
  if (!l.busy && Date.now() - l.at >= ASK_MS) load(dir);
}
setInterval(() => ensure(ctx.state?.dir), 15_000);

const WHY = {
  'no-gh': 'GitHub CLI (gh) is not installed',
  'signed-out': 'GitHub CLI is not signed in – run gh auth login',
  'no-repo': 'this folder has no GitHub repository',
};
const refreshList = (dir) =>
  act(`prs:${dir}`, async () => {
    const r = await load(dir, { refresh: true });
    if (!r?.ok) toast(`✗ ${WHY[r?.reason] || 'could not ask GitHub – try again in a moment'}`, 'warn');
    else if (!r.prs.length) toast('No pull requests wait for your review', 'info');
    return r;
  });
/** The project's ⋯ menu: ask now – also while there is no card (only for a project whose pull requests gh can list). */
export const prMenuItems = (p, item) => (lists.get(p.dir)?.r?.ok ? [[item('Check pull requests', 'Asks GitHub which ones wait for your review'), () => refreshList(p.dir)]] : []);

const hasTerm = () => !ctx.state.web || !!ctx.state.web.terminal;
/** A new session like any other (New session), its first message ready; without a terminal here: a chat. */
function review(dir, pr, agent) {
  if (ctx.state.dir !== dir) return;
  if (offline()) return toast(OFFLINE_TEXT, 'warn');
  return act(`pr:${dir}:${pr.number}`, async () => {
    if (hasTerm()) return ctx.openTerm('pr-review', String(pr.number));
    const r = await window.ccs.chatStart(dir, { agent });
    if (!r?.ok) return toast(`✗ ${r?.error || 'could not start the review'}`, 'err');
    const s = await window.ccs.chatSend(dir, r.chatId, { text: pr.prompt });
    if (!s?.ok) toast(`✗ ${s?.error || 'the review was not started'}`, 'err');
    ctx.openChat(dir, r.chatId);
  });
}

function row(dir, pr, agent) {
  const can = hasTerm() || ctx.agentInfo(agent).chat;
  return h(
    'div',
    { class: 'pr-row', 'data-pr': pr.number },
    h(
      'div',
      { class: 'pr-main' },
      h('a', { class: 'pr-title', href: pr.url, target: '_blank', rel: 'noopener noreferrer', title: `${pr.title}\nOpen on GitHub` }, h('bdi', {}, pr.title), I('external', 12)),
      h('div', { class: 'pr-sub dim' }, h('span', { class: 'pr-n' }, `#${pr.number}`), pr.author ? [' · ', h('bdi', { class: 'pr-by' }, pr.author)] : null, pr.createdAt ? [' · opened ', h('span', { 'data-rel': pr.createdAt, title: ctx.fullDate(pr.createdAt) })] : null, pr.draft ? ' · draft' : null),
    ),
    can ? h('button', { type: 'button', class: 'btn small pr-review', 'data-act': `pr:${dir}:${pr.number}`, 'aria-label': `Review #${pr.number}`, title: `A new ${ctx.AGENT_NAMES[agent] || 'agent'} session reads this pull request and tells you what it found – nothing is published on GitHub`, onclick: () => review(dir, pr, agent) }, I('sparkle', 14), 'Review') : null,
  );
}
/** The card, or null while nothing waits. */
export function prReviewCard(p) {
  setTimeout(() => ensure(p.dir));
  const l = lists.get(p.dir);
  const prs = l?.r?.ok ? l.r.prs : [];
  if (!prs.length) return null;
  const agent = l.r.agent;
  const rows = l.open ? prs : prs.slice(0, SHOWN);
  const card = h(
    'div',
    { class: 'card prs' },
    h(
      'div',
      { class: 'card-title' },
      I('branch'),
      'Needs your review',
      h('span', { class: 'dim' }, ` ${prs.length}${l.r.more ? '+' : ''}`),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn ghost tiny pr-refresh', 'data-act': `prs:${p.dir}`, title: 'Ask GitHub again', 'aria-label': 'Refresh the pull requests', onclick: () => refreshList(p.dir) }, I('refresh', 13), 'Refresh'),
    ),
    rows.map((pr) => row(p.dir, pr, agent)),
    prs.length > SHOWN ? h('button', { type: 'button', class: 'btn ghost more-btn', 'aria-expanded': l.open ? 'true' : 'false', onclick: () => ((l.open = !l.open), ctx.renderMain()) }, l.open ? 'Show fewer' : `Show all ${prs.length}${l.r.more ? '+' : ''}`) : null,
  );
  return keep(card, 'prs', p.dir, prs, agent, l.open);
}
