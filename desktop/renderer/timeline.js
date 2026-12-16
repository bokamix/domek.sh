// 169: the project's Timeline – the journal (048) as a vertical timeline: days with sticky headers, a "Now" node with
// what happened since the newest entry (+ Update now), entries as chapters that open to their sources (sessions with a
// line of their summary – a click opens them –, automation runs with their status, commits with +/−), filter chips,
// older entries loaded as the view scrolls. Data: window.ccs.journalTimeline(dir, { before, limit }) (src/journal.js
// journalTimeline). app.js only hooks it in: zbTimeline.init(ctx) once, view(p) from renderMain – since 169 e2 the
// Timeline is the lower, main part of the project's Overview (no view of its own; ⋯ → Timeline scrolls to it).
// "Build history" (e2) writes entries for the days before the journal: window.ccs.journalBackfill(dir, { action }).
// The view keeps its own state per project (loaded pages, opened entries, the filter) and patches itself – the 2-second
// re-render of #main never rebuilds it, so the scroll stays and the entrance animations play once per entry.
// 173: the same view over every project at once – the Inbox (zbTimeline.globalView()): window.ccs.journalTimelineAll
// ({ before, limit, project }); each entry carries its project (a coloured label; its sources open in that project),
// a chip row filters by project (on the server: the pages are the filtered ones), Now sums what no project has written
// up yet; Update now and Build history stay in the projects.
// 218: the "Active" chip – only what lives now: the app's Active list (the left column's, ctx.active()) + external
// sessions the server flags as live. Its rows come from that list, not from the journal: a session opened long ago shows
// too, and a finished one leaves within a refresh.
'use strict';

(function () {
  let C = null; // ctx from app.js: h, I, relTime, fullDate, agentIcon, agentName, openSource, updateNow, reduceMotion, isPhone, swatch, active, openActive, stateMark, unreadOf, plainTitle, patchKids, withSig
  const views = new Map(); // dir → view state

  const FILTERS = [
    ['all', 'All', null],
    ['active', 'Active', 'live'],
    ['conv', 'Conversations', 'chat'],
    ['auto', 'Automations', 'clock'],
    ['commits', 'Commits', 'branch'],
  ];
  const PAGE = 20;
  const NOW_MS = 60 * 1000;

  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const ms = (v) => {
    const t = Date.parse(v || '');
    return Number.isFinite(t) ? t : 0;
  };
  const dayKey = (iso) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  };
  function dayLabel(iso) {
    const d = new Date(iso);
    const t = new Date();
    const y = new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1);
    const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    const date = d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', ...(d.getFullYear() !== t.getFullYear() ? { year: 'numeric' } : {}) });
    if (same(d, t)) return ['Today', date];
    if (same(d, y)) return ['Yesterday', date];
    return [d.toLocaleDateString(undefined, { weekday: 'long' }), d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', ...(d.getFullYear() !== t.getFullYear() ? { year: 'numeric' } : {}) })];
  }
  const hm = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '');
  function range(en) {
    if (!en.from) return `up to ${hm(en.to)}`;
    const a = new Date(en.from);
    const b = new Date(en.to);
    if (dayKey(en.from) === dayKey(en.to)) return `${hm(en.from)} – ${hm(en.to)}`;
    const days = Math.round((b - a) / 86400e3);
    return days >= 1 ? `${a.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${hm(en.from)} – ${hm(en.to)}` : `${hm(en.from)} – ${hm(en.to)}`;
  }
  const writerText = (agent, model, fallbackFrom) => `${C.agentName(agent || 'claude')}${model ? ` · ${model}` : ''}${fallbackFrom && fallbackFrom !== agent ? `, in place of ${C.agentName(fallbackFrom)}` : ''}`;

  /** The types an entry (or Now) has – what the filter chips and the coloured marks go by. */
  function typesOf(d) {
    return { conv: d?.sessions?.length || 0, auto: d?.runs?.length || 0, commits: d?.commits?.length || 0 };
  }
  /** Does an entry (or Now) have something to show under the filter? dir: the folder of its sources. */
  const shows = (v, d, dir) => (v.filter === 'all' ? true : v.filter === 'active' ? !!d && [...(d.sessions || []), ...(d.runs || [])].some((x) => v.live.has(x, x.dir || dir)) : typesOf(d)[v.filter] > 0);

  // ---------- 218: what lives now ----------
  /**
   * The live items of the timeline. act: the app's Active answer (null = not loaded yet) – the one definition of "live"
   * for everything domek.sh runs: a stale flag in the loaded journal never keeps an ended session. An external session is
   * live when it is in that list or flagged: the project's row (runs: its `active`) or, without one, `live` of a source.
   * dir: one folder (null = all). sources: [{ dir, x }] – the sessions of the loaded Now and entries.
   * → { loaded, sessions, runs, n, has(x, dir), sig } (rows in the order of the Active list, one per session)
   */
  function liveModel({ act = null, dir = null, runs = [], sources = [] } = {}) {
    const loaded = Array.isArray(act?.active);
    const out = { loaded, sessions: [], runs: [], n: 0 };
    const keys = new Set();
    const id = (d, ref) => `${d}\n${ref}`;
    const put = (kind, d, ref, item) => {
      if (!ref || keys.has(id(d, ref))) return;
      keys.add(id(d, ref));
      out[kind].push({ ref, dir: d, ...item });
    };
    for (const a of loaded ? act.active : []) {
      if (!a || (dir && a.dir !== dir)) continue;
      const ext = a.sessionId ? `ext-${a.agent || 'claude'}-${a.sessionId}` : null;
      put(a.type === 'run' ? 'runs' : 'sessions', a.dir, a.runId || ext || a.pty, { agent: a.agent, title: a.title, at: a.startedAt || null, state: a.state, project: a.project, assistant: !!a.home, row: a });
      if (ext) keys.add(id(a.dir, ext)); // the same session under its external key
    }
    const known = new Map(); // external sessions of the shown project – its list is fresher than the journal's answer
    for (const r of runs) {
      if (r?.kind !== 'external' || !dir) continue;
      known.set(id(dir, r.id), !!r.active);
      if (r.active) put('sessions', dir, r.id, { kind: 'external', agent: r.agent, sessionId: r.sessionId, title: r.name, recap: r.summary || null, at: r.startedAt || r.lastAt || null });
    }
    const flagged = (x, d) => (known.has(id(d, x.ref)) ? known.get(id(d, x.ref)) : x.kind === 'external' || !loaded ? !!x.live : false);
    for (const { dir: d, x } of sources) if (x?.ref && flagged(x, d)) put('sessions', d, x.ref, { ...x });
    out.n = out.sessions.length + out.runs.length;
    out.has = (x, d) => !!x && (keys.has(id(d, x.ref)) || flagged(x, d));
    out.sig = JSON.stringify([loaded, [...out.sessions, ...out.runs].map((x) => [x.dir, x.ref, x.state || null, x.title])]);
    return out;
  }
  /** The live ones first, each part in its order – before a list is cut to its first few. */
  const liveFirst = (list, isLive) => [...list.filter((x) => isLive(x)), ...list.filter((x) => !isLive(x))];

  function liveOf(v) {
    const sources = [];
    for (const x of v.now?.detail?.sessions || []) sources.push({ dir: x.dir || v.dir, x });
    for (const en of v.entries) for (const x of en.detail?.sessions || []) sources.push({ dir: en.dir || v.dir, x });
    const m = liveModel({ act: C.active?.() || null, dir: v.multi ? v.proj : v.dir, runs: v.multi ? [] : v.project?.runs || [], sources });
    m.sig += [...m.sessions].map((x) => (x.row && C.unreadOf?.(x.row) ? '1' : '0')).join('');
    return m;
  }
  const ekey = (en) => en.key || en.id; // 173: the global timeline's entries are keyed by project + id
  const ALL = '\u0000all'; // the global view's state key (never a folder)

  function vs(dir) {
    let v = views.get(dir);
    if (!v) {
      v = { dir, multi: dir === ALL, proj: null, projects: [], entries: [], next: null, hasMore: false, loading: false, loadingMore: false, error: null, now: null, writer: null, running: false, lastError: null, total: 0, filter: 'all', open: new Set(), seen: new Set(), nodes: new Map(), live: liveModel(), fetchedAt: 0, sig: null, root: null, io: null, first: true };
      views.set(dir, v);
    }
    return v;
  }

  // ---------- data ----------
  async function load(v, { more = false } = {}) {
    if (!window.ccs?.journalTimeline) return;
    if (v.multi ? !window.ccs?.journalTimelineAll : false) return;
    if (more ? v.loadingMore || !v.hasMore : v.loading) return;
    const asked = v.proj; // a project chip clicked meanwhile: this answer is for the old filter
    if (more) v.loadingMore = true;
    else v.loading = true;
    draw(v);
    try {
      const limit = more ? PAGE : Math.min(100, Math.max(PAGE, v.entries.length));
      const r = v.multi ? await window.ccs.journalTimelineAll(more ? { before: v.next, limit, project: v.proj } : { limit, project: v.proj }) : await window.ccs.journalTimeline(v.dir, more ? { before: v.next, limit } : { limit });
      if (!r || r.ok === false) throw new Error(r?.error || 'could not load the timeline');
      if (v.proj !== asked) return;
      if (more) {
        const have = new Set(v.entries.map((e) => ekey(e) + e.to));
        v.entries.push(...r.entries.filter((e) => !have.has(ekey(e) + e.to)));
        v.next = r.next;
        v.hasMore = r.hasMore;
      } else {
        // the first page again: newer entries come in on top, the older pages already loaded stay
        const last = r.entries.at(-1);
        const at = last ? v.entries.findIndex((e) => ekey(e) === ekey(last)) : -1;
        const older = !last ? [] : at >= 0 ? v.entries.slice(at + 1) : v.entries.filter((e) => ms(e.to) < ms(last.to));
        v.entries = [...r.entries, ...older];
        if (!older.length) {
          v.next = r.next;
          v.hasMore = r.hasMore;
        }
        v.now = r.now || null;
        v.writer = r.writer || null;
        v.running = !!r.running;
        v.lastError = r.lastError || null;
        v.total = r.total || 0;
        v.backfill = r.backfill || null;
        v.enabled = r.enabled !== false;
        v.intervalHours = r.intervalHours || 3;
        if (v.multi) v.projects = Array.isArray(r.projects) ? r.projects : [];
        v.fetchedAt = Date.now();
      }
      v.error = null;
    } catch (e) {
      v.error = e.message;
      if (!more) v.fetchedAt = Date.now(); // 173: a failing fetch is tried again a minute later, not on every Inbox poll
    } finally {
      v.loading = false;
      v.loadingMore = false;
      v.stagger = v.first; // the first page comes in one after another; later ones each as it arrives
      v.first = false;
      v.staggerN = 0;
      draw(v);
      v.stagger = false;
      // a short page that does not fill the screen: the sentinel is still in view – keep going
      requestAnimationFrame(() => checkSentinel(v));
    }
  }

  function checkSentinel(v) {
    const s = v.root?.querySelector('.tl-sentinel');
    if (!s || !v.hasMore || v.loadingMore || v.filter === 'active' || !v.root.isConnected) return;
    const r = s.getBoundingClientRect();
    if (r.top < window.innerHeight + 400) load(v, { more: true });
  }

  // ---------- drawing ----------
  const h = (...a) => C.h(...a);
  const I = (...a) => C.I(...a);

  function chip(v, k, label, icon, n) {
    const on = v.filter === k;
    return C.withSig(
      h(
        'button',
        { type: 'button', class: `tl-chip tl-c-${k}${on ? ' on' : ''}`, 'data-row': `tl-chip:${k}`, 'aria-pressed': on ? 'true' : 'false', title: k === 'active' ? 'Only what is open or running right now' : null, onclick: () => ((v.filter = k), v.nodes.clear(), draw(v)) },
        icon ? h('span', { class: 'tl-chip-dot' }) : null,
        label,
        n != null ? h('span', { class: 'tl-chip-n' }, String(n)) : null,
      ),
    );
  }

  /** 173: the project chips of the global view – All + every project with entries (the Assistant first). */
  function projChips(v) {
    if (!v.multi || v.projects.length < 2) return null;
    const list = [...v.projects].sort((a, b) => (b.assistant ? 1 : 0) - (a.assistant ? 1 : 0) || a.name.localeCompare(b.name));
    const pick = (dir) => {
      if (v.proj === dir) return;
      v.proj = dir;
      v.entries = [];
      v.next = null;
      v.hasMore = false;
      v.nodes.clear();
      v.loading = false;
      v.first = true;
      load(v);
    };
    return h(
      'div',
      { class: 'tl-chips tl-pchips', 'data-patch': 'pchips', role: 'group', 'aria-label': 'Project' },
      h('button', { type: 'button', class: `tl-chip tl-pchip${!v.proj ? ' on' : ''}`, 'aria-pressed': !v.proj ? 'true' : 'false', onclick: () => pick(null) }, 'All projects'),
      list.map((x) =>
        h(
          'button',
          { type: 'button', class: `tl-chip tl-pchip${x.assistant ? ' asst' : ''}${v.proj === x.dir ? ' on' : ''}`, style: `--tl-p:${projColor(x)}`, 'aria-pressed': v.proj === x.dir ? 'true' : 'false', title: x.dir, onclick: () => pick(x.dir) },
          x.assistant ? h('span', { class: 'tl-pchip-ic' }, I('sparkle', 11)) : h('span', { class: 'tl-pchip-sq' }, (x.name || '?').slice(0, 1).toUpperCase()),
          x.name,
          h('span', { class: 'tl-chip-n' }, String(x.entries)),
        ),
      ),
    );
  }
  const projColor = (x) => (x.assistant ? 'var(--accent)' : C.swatch(x.name || x.project || '?'));
  /** 173: an entry's (or a source's) project in the global view – a coloured label */
  function projTag(name, assistant) {
    return h('span', { class: `tl-proj${assistant ? ' asst' : ''}`, style: `--tl-p:${projColor({ name, assistant })}` }, assistant ? I('sparkle', 10) : h('i'), name);
  }

  function header(v, p) {
    const counts = { active: 0, conv: 0, auto: 0, commits: 0 };
    for (const e of v.entries) {
      const t = typesOf(e.detail);
      for (const k in counts) counts[k] += t[k] ? 1 : 0;
    }
    counts.active = v.live.n; // the live items themselves, not entries
    const sub = v.multi ? `${v.total ? plural(v.total, 'entry', 'entries') : 'No entries yet'} · ${v.proj ? v.projects.find((x) => x.dir === v.proj)?.name || 'one project' : 'all projects'}` : v.total ? `${plural(v.total, 'entry', 'entries')}${v.writer ? ` · written by ${writerText(v.writer.agent, v.writer.model, v.writer.fallback ? v.writer.wanted : null)}` : ''}` : v.writer ? `Written by ${writerText(v.writer.agent, v.writer.model, v.writer.fallback ? v.writer.wanted : null)}` : '';
    return h(
      'header',
      { class: 'tl-top', 'data-patch': 'top' },
      h(
        'div',
        { class: 'tl-top-row' },
        h('span', { class: 'tl-ic', 'aria-hidden': 'true' }, I('list', 15)),
        h('div', { class: 'tl-hgroup' }, h('h2', {}, 'Timeline'), sub ? h('div', { class: 'tl-sub' }, sub) : null),
        v.multi ? null : bfPill(v),
      ),
      projChips(v),
      h('div', { class: 'tl-chips', 'data-patch': 'chips', role: 'group', 'aria-label': 'Show' }, FILTERS.map(([k, label, icon]) => chip(v, k, label, icon, k === 'all' ? null : k === 'active' && v.live.loaded ? counts.active : counts[k] || null))),
    );
  }

  /** 218: Now under "Active" – every live session and run, no limit. */
  function activeNode(v) {
    const L = v.live;
    const parts = [];
    if (L.sessions.length) parts.push(plural(L.sessions.length, 'conversation'));
    if (L.runs.length) parts.push(plural(L.runs.length, 'automation run'));
    const np = new Set([...L.sessions, ...L.runs].map((x) => x.dir)).size;
    const where = v.multi && !v.proj ? 'in any project' : 'in this project';
    const title = !L.loaded && !L.n ? 'Checking what is active…' : L.n ? `${L.n} active now` : 'Nothing is active right now';
    const sub = L.n ? `${parts.join(' · ')}${v.multi && np > 1 ? ` in ${np} projects` : ''}` : L.loaded ? `No open sessions and no automations running ${where}.` : '';
    return h(
      'li',
      { class: `tl-now tl-now-active${L.n ? ' fresh' : ''}`, 'data-patch': 'now-active' },
      h('div', { class: 'tl-gutter' }, h('span', { class: 'tl-time' }, 'Now')),
      C.withSig(h('span', { class: 'tl-node tl-node-now', 'data-keep': 'node', 'aria-hidden': 'true' }, h('i'))),
      h(
        'div',
        { class: 'tl-card tl-now-card', 'data-patch': 'card' },
        h('div', { class: 'tl-now-head' }, h('div', { class: 'tl-now-text', role: 'status' }, h('div', { class: 'tl-now-title' }, title), sub ? h('div', { class: 'tl-now-sub' }, sub) : null)),
        L.n
          ? h(
              'div',
              { class: 'tl-detail', 'data-patch': 'live' },
              L.sessions.length ? h('div', { class: 'tl-src tl-c-conv', 'data-patch': 'live-conv' }, L.runs.length ? liveHead('Conversations', L.sessions.length) : null, L.sessions.map((x) => activeRow(v, x))) : null,
              L.runs.length ? h('div', { class: 'tl-src tl-c-auto', 'data-patch': 'live-auto' }, liveHead('Automations', L.runs.length), L.runs.map((x) => activeRow(v, x, true))) : null,
            )
          : null,
      ),
    );
  }
  const liveHead = (text, n) => h('div', { class: 'tl-src-h' }, h('span', { class: 'tl-chip-dot' }), text, h('span', { class: 'tl-src-n' }, String(n)));
  /** One live item – the state in the app's words (stateMark); a click opens it as its row in the left column does. */
  function activeRow(v, x, run = false) {
    const unread = !!x.row && !!C.unreadOf?.(x.row);
    const [tone, word] = OUTCOME[x.state === 'waiting' ? 'waiting' : 'running'];
    const title = C.plainTitle(x.title) || (run ? 'Run' : 'Session');
    const name = v.multi ? v.projects.find((p) => p.dir === x.dir) : null;
    const tag = v.multi && !v.proj && (name?.name || x.project) ? projTag(name?.name || x.project, name ? name.assistant : x.assistant) : null;
    const today = x.at && dayKey(x.at) === dayKey(new Date().toISOString());
    const when = !x.at ? '' : today ? hm(x.at) : new Date(x.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    return C.withSig(
      h(
        'button',
        { type: 'button', class: `tl-row ${run ? 'tl-run' : 'tl-sess'} tl-active-row`, 'data-row': `tl-live:${x.dir}:${x.ref}`, title: `Open – ${title}`, onclick: () => (x.row ? C.openActive(x.row) : C.openSource(x.dir, x)) },
        run ? h('span', { class: `tl-st tl-st-${tone}`, 'aria-hidden': 'true' }) : h('span', { class: 'tl-row-ic' }, C.agentIcon(x.agent)),
        h(
          'span',
          { class: 'tl-row-main' },
          h('span', { class: 'tl-row-title' }, tag, title, !run && !x.state ? h('span', { class: 'tl-live' }, 'live') : null),
          run ? h('span', { class: `tl-row-sub tl-tone-${tone}` }, word) : x.state || x.recap ? h('span', { class: 'tl-row-sub' }, x.state ? C.stateMark(x.state, { unread }) : x.recap) : null,
        ),
        when ? h('span', { class: 'tl-row-when', title: `Started ${C.fullDate(x.at)}` }, when) : null,
      ),
      x.row ? { ...x.row, lastAt: null } : x,
    );
  }

  function nowNode(v) {
    if (v.filter === 'active') return activeNode(v);
    const n = v.now;
    const busy = !v.multi && (v.running || C.busy(v.dir));
    const parts = [];
    if (n?.counts?.sessions) parts.push(plural(n.counts.sessions, 'conversation'));
    if (n?.counts?.runs) parts.push(plural(n.counts.runs, 'run'));
    if (n?.counts?.commits) parts.push(plural(n.counts.commits, 'commit'));
    const fresh = parts.length > 0;
    if (!shows(v, n?.detail, v.dir) && !busy) return null;
    const btn = h(
      'button',
      { type: 'button', class: `btn ${fresh ? 'primary-soft' : 'ghost'} tiny tl-update`, disabled: busy || !v.enabled, title: 'Write a new entry now – about what happened since the last one', onclick: () => C.updateNow(v.dir) },
      I(busy ? 'loader' : 'sparkle', 13),
      busy ? 'Writing…' : 'Update now',
    );
    const items = fresh ? detailBody(v, n.detail, { compact: true }) : null;
    const np = n?.projects?.length || 0;
    const sub = v.multi
      ? fresh
        ? `${parts.join(' · ')}${np > 1 ? ` in ${np} projects` : np === 1 ? ` in ${n.projects[0].project}` : ''}`
        : v.total
          ? `Nothing new since the last entries. Each project's journal gets a new entry every ${v.intervalHours} h when something happens.`
          : `Each project's journal gets an entry every ${v.intervalHours} h when something happens – they all come together here.`
      : null;
    return h(
      'li',
      { class: `tl-now${fresh ? ' fresh' : ''}${busy ? ' busy' : ''}` },
      h('div', { class: 'tl-gutter' }, h('span', { class: 'tl-time' }, 'Now')),
      h('span', { class: 'tl-node tl-node-now', 'aria-hidden': 'true' }, h('i')),
      h(
        'div',
        { class: 'tl-card tl-now-card' },
        h(
          'div',
          { class: 'tl-now-head' },
          h(
            'div',
            { class: 'tl-now-text' },
            h('div', { class: 'tl-now-title' }, busy ? `${C.agentName(v.writer?.agent || 'claude')} is writing a new entry…` : fresh ? 'Not written up yet' : v.total ? 'All caught up' : 'No entries yet'),
            h('div', { class: 'tl-now-sub' }, sub != null ? sub : fresh ? `${parts.join(' · ')}${n.since ? ` since ${hm(n.since)}${dayKey(n.since) === dayKey(new Date().toISOString()) ? '' : `, ${new Date(n.since).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`}` : ''}` : v.total ? `Nothing new since the last entry. A new one is written every ${v.intervalHours} h when something happens.` : `Update now writes the first entry from the recent conversations, runs and commits – after that one comes every ${v.intervalHours} h when something happens.`),
          ),
          v.multi ? null : btn,
        ),
        items,
        v.lastError && !busy ? h('div', { class: 'tl-err' }, I('warning', 13), h('span', {}, v.lastError.message)) : null,
      ),
    );
  }

  function marks(t) {
    const m = [];
    if (t.conv) m.push(h('span', { class: 'tl-mark tl-c-conv', title: plural(t.conv, 'conversation') }, I('chat', 12), String(t.conv)));
    if (t.auto) m.push(h('span', { class: 'tl-mark tl-c-auto', title: plural(t.auto, 'automation run') }, I('clock', 12), String(t.auto)));
    if (t.commits) m.push(h('span', { class: 'tl-mark tl-c-commits', title: plural(t.commits, 'commit') }, I('branch', 12), String(t.commits)));
    return m;
  }

  const OUTCOME = { done: ['ok', 'done'], warning: ['warn', '⚠ done – check this'], error: ['err', 'failed'], running: ['run', 'running'], checking: ['run', 'checking'], waiting: ['warn', 'waiting for you'], missed: ['dim', 'missed'], stopped: ['dim', 'stopped'] };
  const STATUS = { success: ['ok', 'done'], error: ['err', 'failed'], interrupted: ['err', 'interrupted'], running: ['run', 'running'], waiting_input: ['warn', 'waiting for input'], timeout: ['err', 'timed out'] };

  /** The sources of an entry (or Now), grouped by type; each group only when the filter lets it through. */
  function detailBody(v, d, { compact = false, dir = v.dir } = {}) {
    const tag = (x) => (v.multi && compact && x.project ? projTag(x.project, x.assistant) : null);
    if (!d) return null;
    const live = (x) => v.live.has(x, x.dir || dir);
    // 218: Active keeps the live sources only; Now puts them first, before its list is cut
    const pick = (list) => (v.filter === 'active' ? list.filter(live) : compact ? liveFirst(list, live) : list);
    d = { sessions: pick(d.sessions || []), runs: pick(d.runs || []), commits: v.filter === 'active' ? [] : d.commits };
    const f = v.filter === 'active' ? 'all' : v.filter;
    const max = compact ? 4 : Infinity;
    const groups = [];
    if ((f === 'all' || f === 'conv') && d.sessions?.length) {
      groups.push(
        h(
          'div',
          { class: 'tl-src tl-c-conv' },
          compact ? null : h('div', { class: 'tl-src-h' }, h('span', { class: 'tl-chip-dot' }), 'Conversations', h('span', { class: 'tl-src-n' }, String(d.sessions.length))),
          d.sessions.slice(0, max).map((x) =>
            h(
              'button',
              { type: 'button', class: `tl-row tl-sess${x.gone ? ' gone' : ''}`, disabled: !!x.gone, title: x.gone ? 'This session was removed from the history' : `Open – ${x.title}`, onclick: (e) => (e.stopPropagation(), C.openSource(x.dir || dir, x)) },
              h('span', { class: 'tl-row-ic' }, C.agentIcon(x.agent)),
              h('span', { class: 'tl-row-main' }, h('span', { class: 'tl-row-title' }, tag(x), x.title || 'Session', live(x) ? h('span', { class: 'tl-live' }, 'live') : null), x.recap ? h('span', { class: 'tl-row-sub' }, x.recap) : null),
              x.at ? h('span', { class: 'tl-row-when' }, hm(x.at)) : null,
            ),
          ),
          d.sessions.length > max ? h('div', { class: 'tl-row-more' }, `+${d.sessions.length - max} more`) : null,
        ),
      );
    }
    if ((f === 'all' || f === 'auto') && d.runs?.length) {
      groups.push(
        h(
          'div',
          { class: 'tl-src tl-c-auto' },
          compact ? null : h('div', { class: 'tl-src-h' }, h('span', { class: 'tl-chip-dot' }), 'Automations', h('span', { class: 'tl-src-n' }, String(d.runs.length))),
          d.runs.slice(0, max).map((x) => {
            // 180: the server's one run state (error wins over the verifier, a remark = ⚠ check this); raw status for old data
            const [tone, word] = (x.outcome === 'error' && STATUS[x.status]?.[0] === 'err' ? STATUS[x.status] : OUTCOME[x.outcome]) || STATUS[x.status] || ['dim', x.status || ''];
            return h(
              'button',
              { type: 'button', class: `tl-row tl-run${x.gone ? ' gone' : ''}`, disabled: !!x.gone, title: x.gone ? 'This run was removed from the history' : `Open this run – ${x.name}`, onclick: (e) => (e.stopPropagation(), C.openSource(x.dir || dir, { ...x, kind: 'run' })) },
              h('span', { class: `tl-st tl-st-${tone}`, 'aria-hidden': 'true' }),
              h('span', { class: 'tl-row-main' }, h('span', { class: 'tl-row-title' }, tag(x), x.name), h('span', { class: `tl-row-sub tl-tone-${tone}` }, word, !x.outcome && x.verify && x.verify !== 'done' ? ` · verifier: ${x.verify}` : '')),
              x.at ? h('span', { class: 'tl-row-when' }, hm(x.at)) : null,
            );
          }),
          d.runs.length > max ? h('div', { class: 'tl-row-more' }, `+${d.runs.length - max} more`) : null,
        ),
      );
    }
    if ((f === 'all' || f === 'commits') && d.commits?.length) {
      groups.push(
        h(
          'div',
          { class: 'tl-src tl-c-commits' },
          compact ? null : h('div', { class: 'tl-src-h' }, h('span', { class: 'tl-chip-dot' }), 'Commits', h('span', { class: 'tl-src-n' }, String(d.commits.length))),
          d.commits.slice(0, max).map((c) => {
            const tot = (c.added || 0) + (c.removed || 0);
            const bar = tot
              ? h(
                  'span',
                  { class: 'tl-diffbar', 'aria-hidden': 'true' },
                  Array.from({ length: 5 }, (_, i) => {
                    const adds = Math.round((5 * (c.added || 0)) / tot);
                    return h('i', { class: i < adds ? 'a' : 'd' });
                  }),
                )
              : null;
            return h(
              'div',
              { class: 'tl-row tl-commit', title: `${c.hash} ${c.subject}${c.files ? `\n${plural(c.files, 'file')} changed` : ''}` },
              h('code', { class: 'tl-hash' }, c.hash),
              h('span', { class: 'tl-row-main' }, h('span', { class: 'tl-row-title' }, tag(c), c.subject || '')),
              c.added != null ? h('span', { class: 'tl-delta' }, h('span', { class: 'tl-add' }, `+${c.added}`), h('span', { class: 'tl-del' }, `−${c.removed || 0}`), bar) : null,
            );
          }),
          d.commits.length > max ? h('div', { class: 'tl-row-more' }, `+${d.commits.length - max} more`) : null,
        ),
      );
    }
    return groups.length ? h('div', { class: `tl-detail${compact ? ' compact' : ''}` }, groups) : null;
  }

  function entryNode(v, en) {
    const id = ekey(en);
    const open = v.open.has(id);
    const t = typesOf(en.detail);
    const on = (en.detail?.sessions || []).filter((x) => v.live.has(x, en.dir || v.dir)).map((x) => x.ref); // the live badges
    const sig = JSON.stringify([id, en.to, en.title, en.summary, open, v.filter, en.detail, on, v.filter === 'active' ? v.live.sig : null, C.isPhone()]);
    const kept = v.nodes.get(id);
    if (kept && kept.sig === sig) return kept.el;
    const lead = v.filter !== 'all' && v.filter !== 'active' ? v.filter : t.conv ? 'conv' : t.auto ? 'auto' : t.commits ? 'commits' : 'none';
    const toggle = (byKey = false) => {
      if (open) v.open.delete(id);
      else (v.open.add(id), (v.unfold = id)); // only the entry just opened unfolds (animated)
      draw(v);
      v.unfold = null;
      // its node was rebuilt: the keyboard focus goes back to the new card
      if (byKey) v.root.querySelector(`.tl-entry[data-id="${CSS.escape(id)}"] > .tl-card`)?.focus({ preventScroll: true });
    };
    const hasMore = (en.points?.length || 0) > 0 || t.conv + t.auto + t.commits > 0;
    const el = h(
      'li',
      { class: `tl-entry tl-lead-${lead}${open ? ' open' : ''}`, 'data-id': id, 'data-keep': `entry:${id}` },
      h('div', { class: 'tl-gutter' }, h('span', { class: 'tl-time', title: C.fullDate(en.to) }, hm(en.to))),
      h('span', { class: 'tl-node', 'aria-hidden': 'true' }, h('i')),
      h(
        'article',
        { class: 'tl-card', tabindex: '0', role: 'button', 'aria-expanded': open ? 'true' : 'false', onclick: (e) => (e.target.closest('button, a, .tl-row') ? null : toggle()), onkeydown: (e) => ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget ? (e.preventDefault(), toggle(true)) : null) },
        h('div', { class: 'tl-card-head' }, h('h3', { class: 'tl-title' }, en.title || 'Journal entry'), h('span', { class: 'tl-chev' }, I('chevron-down', 14))),
        h('div', { class: 'tl-meta' }, v.multi && en.project ? projTag(en.project, en.assistant) : null, h('span', { class: 'tl-range', title: `${C.fullDate(en.from || en.to)} → ${C.fullDate(en.to)}` }, I('clock', 12), range(en)), h('span', { class: 'tl-marks' }, marks(t)), h('span', { class: 'tl-by', title: `Written by ${writerText(en.agent, en.model, en.fallbackFrom)}${en.costUsd != null ? ` · $${Number(en.costUsd).toFixed(3)}` : ''}` }, C.agentIcon(en.agent || 'claude'))),
        en.summary ? h('p', { class: 'tl-sum' }, en.summary) : null,
        open && en.points?.length ? h('ul', { class: 'tl-points' }, en.points.map((p) => h('li', {}, p))) : null,
        open ? detailBody(v, en.detail, { dir: en.dir || v.dir }) : null,
        !open && hasMore ? h('div', { class: 'tl-peek' }, en.points?.length ? plural(en.points.length, 'point') : null, en.points?.length && t.conv + t.auto + t.commits ? ' · ' : null, t.conv + t.auto + t.commits ? `${plural(t.conv + t.auto + t.commits, 'source')}` : null, h('span', { class: 'tl-peek-go' }, 'Open')) : null,
      ),
    );
    if (!v.seen.has(id) && !C.reduceMotion()) {
      el.classList.add('tl-in');
      if (v.stagger) el.style.setProperty('--tl-i', String(Math.min(v.staggerN++, 8)));
      el.addEventListener('animationend', () => el.classList.remove('tl-in'), { once: true });
    }
    if (open && v.unfold === id && !C.reduceMotion()) {
      el.classList.add('tl-unfold');
      el.addEventListener('animationend', (e) => e.target.classList.contains('tl-detail') && el.classList.remove('tl-unfold'));
    }
    el.zbSig = sig; // patchKids: the same node stays where it is
    v.seen.add(id);
    v.nodes.set(id, { sig, el });
    return el;
  }

  function days(v) {
    const shown = v.entries.filter((e) => shows(v, e.detail, e.dir || v.dir));
    const out = [];
    let cur = null;
    for (const en of shown) {
      const k = dayKey(en.to);
      if (!cur || cur.k !== k) {
        const [a, b] = dayLabel(en.to);
        cur = { k, a, b, items: [] };
        out.push(cur);
      }
      cur.items.push(en);
    }
    return out.map((d) =>
      h(
        'li',
        { class: 'tl-day', 'data-patch': `day:${d.k}` },
        h('div', { class: 'tl-day-h' }, h('span', { class: 'tl-day-a' }, d.a), h('span', { class: 'tl-day-b' }, d.b), h('span', { class: 'tl-day-n' }, plural(d.items.length, 'entry', 'entries'))),
        h('ol', { class: 'tl-list', 'data-patch': `list:${d.k}` }, d.items.map((en) => entryNode(v, en))),
      ),
    );
  }

  // ---------- Build history (169 e2) ----------
  const BF_SHORT = 10; // a journal shorter than this offers Build history
  const money = (n) => "$" + Number(n || 0).toFixed(2);
  const shortDay = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) : '');
  const bfRunning = (b) => b && (b.state === 'running' || b.state === 'queued');
  async function backfill(v, action) {
    if (!window.ccs?.journalBackfill || v.bfBusy) return;
    v.bfBusy = true;
    draw(v);
    try {
      const r = await window.ccs.journalBackfill(v.dir, { action });
      if (!r || r.ok === false) throw new Error(r?.error || 'could not start');
      if (r.backfill) v.backfill = r.backfill;
      v.bfError = null;
    } catch (e) {
      v.bfError = e.message;
    } finally {
      v.bfBusy = false;
      load(v);
    }
  }
  /** "Writing 3/12…" next to the header while it runs. */
  function bfPill(v) {
    const b = v.backfill;
    if (!bfRunning(b)) return null;
    const at = Math.min(b.total, (b.done || 0) + (b.failed || 0) + (b.skipped || 0) + 1);
    return h('span', { class: 'tl-bf-pill', role: 'status' }, h('span', { class: 'tl-spin' }, I('loader', 12)), b.state === 'queued' || !b.total ? 'Building history…' : `Writing ${at}/${b.total}…`);
  }
  function bfNode(v) {
    if (v.multi || v.enabled === false || !window.ccs?.journalBackfill) return null;
    const b = v.backfill;
    const run = bfRunning(b);
    const recent = b?.finishedAt && Date.now() - Date.parse(b.finishedAt) < 3600e3;
    if (!run && !recent && v.total >= BF_SHORT) return null;
    if (v.hasMore && !run) return null; // shown at the journal's start, once the older pages are loaded
    let title;
    let text;
    let btn = null;
    let bar = null;
    const days = b?.days || 30;
    const start = (label, primary = true) => h('button', { type: 'button', class: `btn ${primary ? 'primary-soft' : 'ghost'} tiny tl-bf-go`, disabled: !!v.bfBusy, onclick: () => backfill(v, 'start') }, I('sparkle', 13), label);
    if (run) {
      const fin = (b.done || 0) + (b.failed || 0) + (b.skipped || 0);
      const at = Math.min(b.total, fin + 1);
      title = b.state === 'queued' || !b.total ? 'Building history…' : `Writing ${at}/${b.total}…`;
      text = b.current ? `${C.agentName(v.writer?.agent || 'claude')} is writing ${shortDay(b.current.to)} · ${money(b.spentUsd)} of ${money(b.budgetUsd)}` : 'Looking for days with conversations, runs and commits…';
      bar = h('div', { class: 'tl-bf-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(b.total || 1), 'aria-valuenow': String(fin) }, h('i', { style: `width:${b.total ? Math.round((100 * fin) / b.total) : 4}%` }));
      btn = h('button', { type: 'button', class: 'btn ghost tiny tl-bf-stop', disabled: !!v.bfBusy, onclick: () => backfill(v, 'stop') }, I('stop', 12), 'Stop');
    } else if (b && recent && b.state === 'done') {
      title = b.done ? `History built – ${plural(b.done, 'day')} written` : 'Nothing earlier to write';
      text = b.done ? `From the conversations, runs and commits of the ${days} days before the journal${b.spentUsd ? ` · ${money(b.spentUsd)}` : ''}.` : `No conversations, runs or commits in the ${days} days before the journal that are not in it already.`;
    } else if (b && recent && (b.state === 'budget' || b.state === 'stopped' || b.state === 'failed')) {
      title = b.state === 'budget' ? `Stopped at the cost limit (${money(b.budgetUsd)})` : b.state === 'stopped' ? 'Build history stopped' : 'Build history failed';
      text = b.state === 'failed' && b.lastError ? b.lastError.message : `${plural(b.done || 0, 'day')} written. Continue writes the older days.`;
      btn = start(b.state === 'failed' ? 'Try again' : 'Continue', false);
    } else {
      title = v.total ? 'Build the history before this' : 'Build history';
      text = `Writes an entry for each day of the last ${days} days with conversations, runs or commits – one after another, at most ${money(b?.budgetUsd || 1)} in all.`;
      btn = start('Build history');
    }
    return h(
      'li',
      { class: `tl-bf${run ? ' busy' : ''}` },
      h('div', { class: 'tl-gutter' }),
      h('span', { class: 'tl-node tl-node-bf', 'aria-hidden': 'true' }, h('i')),
      h(
        'div',
        { class: 'tl-card tl-bf-card' },
        h('div', { class: 'tl-now-head' }, h('div', { class: 'tl-now-text' }, h('div', { class: 'tl-now-title' }, title), h('div', { class: 'tl-now-sub' }, text)), btn),
        bar,
        v.bfError ? h('div', { class: 'tl-err' }, I('warning', 13), h('span', {}, v.bfError)) : null,
      ),
    );
  }

  function skeleton() {
    return h(
      'li',
      { class: 'tl-day tl-skel', 'aria-label': 'Loading', role: 'status' },
      h('div', { class: 'tl-day-h' }, h('span', { class: 'tl-sk w30' })),
      h('ol', { class: 'tl-list' }, [0, 1, 2].map(() => h('li', { class: 'tl-entry' }, h('div', { class: 'tl-gutter' }), h('span', { class: 'tl-node' }, h('i')), h('div', { class: 'tl-card' }, h('span', { class: 'tl-sk w60' }), h('span', { class: 'tl-sk w90' }), h('span', { class: 'tl-sk w40' }))))),
    );
  }

  function draw(v) {
    if (!v.root || !C) return;
    const p = v.project;
    v.live = liveOf(v);
    const active = v.filter === 'active'; // 218: no paging through the whole journal for it – Now has every live item
    const list = days(v);
    const filtered = v.filter !== 'all' && !active && !list.length && v.entries.length;
    const end = active ? null : v.loadingMore
      ? h('div', { class: 'tl-sentinel loading' }, h('span', { class: 'tl-spin' }, I('loader', 14)), 'Loading older entries…')
      : v.hasMore
        ? h('div', { class: 'tl-sentinel' }, h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => load(v, { more: true }) }, 'Load older entries'))
        : v.entries.length && !bfRunning(v.backfill)
          ? h('div', { class: 'tl-sentinel tl-start' }, h('span', { class: 'tl-start-dot' }), v.multi ? 'The journals start here' : 'The journal starts here')
          : null;
    const body = [
      header(v, p),
      v.error ? h('div', { class: 'tl-err tl-err-top' }, I('warning', 13), h('span', {}, v.error)) : null,
      v.enabled === false ? h('div', { class: 'tl-off' }, 'The journal is off for this project ("journal": false in domek.json, or journalHours 0).') : null,
      h('ol', { class: 'tl-rail', 'data-patch': 'rail' }, active ? [nowNode(v), list] : v.first && v.loading ? skeleton() : [v.enabled === false ? null : nowNode(v), list, bfNode(v)]),
      filtered ? h('div', { class: 'tl-empty' }, `No entries with ${FILTERS.find((x) => x[0] === v.filter)[1].toLowerCase()} in what is loaded.`, v.hasMore ? ' Older ones load as you scroll.' : '') : null,
      end,
    ];
    C.patchKids(v.root, body); // 218: what did not change stays the same node – the list does not jump, the focus stays
    // the day headers stick right under the view's header, whatever its height (wrapped chips, the phone)
    const top = v.root.querySelector('.tl-top');
    // and flush with the top of the scrolling parent: its top padding (it differs between layouts) is pulled back
    if (top)
      requestAnimationFrame(() => {
        if (!top.isConnected) return;
        const hh = Math.round(top.getBoundingClientRect().height);
        if (hh) v.root.style.setProperty('--tl-head-h', `${hh}px`);
        const sc = v.root.closest('#main, #inbox') || v.root.parentElement; // the scrolling parent (173: the Inbox wraps it)
        if (sc) v.root.style.setProperty('--tl-pad', getComputedStyle(sc).paddingTop);
      });
    if (v.io) v.io.disconnect();
    const s = v.root.querySelector('.tl-sentinel');
    if (s && v.hasMore && !active && 'IntersectionObserver' in window) {
      v.io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && load(v, { more: true }), { rootMargin: '0px 0px 400px 0px' });
      v.io.observe(s);
    }
  }

  /** 218: drawn again only when a live item came, went or changed its state (called on every refresh of the page). */
  function redrawLive(v) {
    if (!v.root.firstChild || liveOf(v).sig !== v.live.sig) draw(v);
  }

  // ---------- API for app.js ----------
  window.zbTimeline = {
    init(ctx) {
      C = ctx;
    },
    /** The Timeline's root in the Overview (the same node every call – keyed for patchKids); fetches when the journal moved. */
    view(p) {
      const v = vs(p.dir);
      v.project = p;
      if (!v.root) {
        v.root = C.h('section', { class: 'ptl', 'aria-label': 'Timeline' });
        v.root.dataset.keep = 'timeline';
        v.root.zbSig = `timeline|${p.dir}`; // one root per project: another project's Overview never keeps this one
      }
      const j = p.journal || {};
      const bf = j.backfill;
      const sig = JSON.stringify([j.entries?.[0]?.id, j.entries?.length, !!j.running, j.lastError?.message || null, C.busy(p.dir), bf ? [bf.state, bf.done, bf.failed, bf.skipped, bf.current?.to] : null]);
      // the project changed under the same node (another project's Overview): a fresh fetch
      if (sig !== v.sig || Date.now() - v.fetchedAt > (bfRunning(bf) ? 5000 : NOW_MS)) {
        const changed = v.sig != null && sig !== v.sig;
        v.sig = sig;
        if (changed) v.running = !!j.running || C.busy(p.dir);
        load(v);
      }
      redrawLive(v);
      return v.root;
    },
    /**
     * 173: the timeline of every project (the Inbox) – one root, kept across the Inbox's re-renders; fetches on the
     * first call, then at most once a minute (or at once with refresh: true – e.g. on the app's 'changed' event).
     */
    globalView({ refresh = false } = {}) {
      const v = vs(ALL);
      if (!v.root) {
        v.root = C.h('section', { class: 'ptl ptl-all', 'aria-label': 'Timeline of all projects' });
        v.root.dataset.keep = 'timeline-all';
      }
      if (!v.fetchedAt || Date.now() - v.fetchedAt > (refresh ? 5000 : NOW_MS)) load(v);
      redrawLive(v);
      return v.root;
    },
    /** 218: pure – test/timeline-active.test.js */
    liveModel,
    liveFirst,
    /** tests / diagnostics */
    _state: (dir) => views.get(dir),
  };
})();
