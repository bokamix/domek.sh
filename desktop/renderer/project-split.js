// Which projects the left column (and the phone's drawer – the same list) shows at once – pure, no DOM.
// A classic script like tab-scope.js: the page gets window.zbProjSplit, the tests load it with node:vm.
// 172 + 188: on top the projects with sessions under them in the tree (open / live sessions and runs), alphabetical;
// below them the projects without sessions, alphabetical too (the shown name, case and accents ignored). A state
// change (working / waiting / idle) or new activity never moves a row – only a project's first session opening or
// its last one closing does; a project only crosses between the top and "Show more" when it passes the ACTIVE_DAYS line.
//  - Active = something happened in the project in the last ACTIVE_DAYS (7) days: a run (manual, scheduled, webhook),
//    a session of any agent, a chat turn (snapshot: lastActivity), or a live / recent session the Active list knows.
//  - Always shown, whatever the time: the selected project, a project with a live / open session or a running
//    automation, with an item in the Inbox, waiting for approval (found on disk), pinned (★ – the user asked for it)
//    or added in the last ACTIVE_DAYS.
//  - The rest goes under "Show more (N)", alphabetical too. Nothing active: the 3 most recent projects.
//  - A filter text searches every project (the split is ignored).
(function (root) {
  const ACTIVE_DAYS = 7;
  const WINDOW_MS = ACTIVE_DAYS * 24 * 3600e3;
  const MIN_SHOWN = 3;
  const ms = (v) => {
    const t = Date.parse(v || '');
    return Number.isFinite(t) ? t : 0;
  };
  /** The newest moment we know of in the project (snapshot + Active / Recent rows of it). */
  function lastSeen(p, extra) {
    return Math.max(ms(p.lastActivity), ms(p.last?.finishedAt), ms(p.last?.startedAt), extra?.get?.(p.dir) || 0);
  }
  /** Why a project is in the short list (null = it is not); the reason helps the tests and a row's tooltip. */
  function reason(p, o, now, extra) {
    if (p.dir === o.selected) return 'selected';
    if (o.live?.has?.(p.dir) || p.active > 0) return 'live';
    if (o.inbox?.has?.(p.dir)) return 'inbox';
    if (p.pending && p.hasConfig !== false) return 'pending'; // a folder without automations waiting for approval is not urgent
    if (o.pinned?.has?.(p.dir)) return 'pinned';
    if (now - ms(p.addedAt) < WINDOW_MS) return 'added';
    if (now - lastSeen(p, extra) < WINDOW_MS) return 'active'; // a warning / failure is a run – activity too
    return null;
  }
  /**
   * projects: the list in its display order. o: { now, selected, live: Set<dir>, inbox: Set<dir>, pinned: Set<dir>,
   * seen: Map<dir, ms> (Active / Recent rows), query, expanded }.
   * → { list: the rows to show, more: how many are behind "Show more" (0 = no button), expanded, short: Set<dir> }
   */
  function split(projects, o = {}) {
    const ps = Array.isArray(projects) ? projects : [];
    const now = o.now ?? Date.now();
    const q = String(o.query || '').trim().toLowerCase();
    if (q) return { list: ps.filter((p) => String(p.name || '').toLowerCase().includes(q) || String(p.dir || '').toLowerCase().includes(q)), more: 0, expanded: false, short: new Set(), filtered: true };
    const short = new Set(ps.filter((p) => reason(p, o, now, o.seen)).map((p) => p.dir));
    if (!short.size) {
      // nothing in ACTIVE_DAYS: the few most recent ones, so the column is never empty
      [...ps].sort((a, b) => lastSeen(b, o.seen) - lastSeen(a, o.seen)).slice(0, MIN_SHOWN).forEach((p) => short.add(p.dir));
    }
    const more = ps.length - short.size;
    const expanded = !!o.expanded && more > 0;
    return { list: expanded ? ps : ps.filter((p) => short.has(p.dir)), more, expanded, short, filtered: false };
  }
  /**
   * 172 + 188: the display order – first the projects with sessions under them (o.withSessions: the dirs the tree
   * draws sessions / runs under), then the rest; each part alphabetical by the shown name (localeCompare, sensitivity
   * base: case and accents ignored, Polish letters in place), a tie → by folder. Only having sessions or not moves a
   * row between the parts – their state (working / waiting / idle), activity and ★ never do.
   */
  function order(projects, o = {}) {
    const ps = Array.isArray(projects) ? projects : [];
    const has = new Set(o.withSessions || []);
    const nm = (p) => String(p.name || p.dir?.split('/').filter(Boolean).pop() || '');
    const grp = (p) => (has.has(p.dir) ? 0 : 1);
    return [...ps].sort((a, b) => grp(a) - grp(b) || nm(a).localeCompare(nm(b), undefined, { sensitivity: 'base' }) || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  }
  /** The newest moment per project from the Active / Recent lists (state.act) – a live chat's turn, an ended session. */
  function seenFromActivity(act) {
    const m = new Map();
    for (const a of [...(act?.active || []), ...(act?.recent || [])]) {
      if (!a?.dir) continue;
      const t = Math.max(ms(a.lastAt), ms(a.finishedAt), ms(a.startedAt));
      if (t > (m.get(a.dir) || 0)) m.set(a.dir, t);
    }
    return m;
  }
  root.zbProjSplit = { split, order, lastSeen, reason, seenFromActivity, ACTIVE_DAYS, WINDOW_MS, MIN_SHOWN };
})(typeof window !== 'undefined' ? window : globalThis);

// the "By project" sessions layout (the only one since 240 e2)
// – pure helpers, no DOM.
// Lives in project-split.js so live-reload (068) ships it immediately to desktop & mobile without restarting serve.
(function (root) {
  const STALE_IDLE_MS = 2 * 3600e3;

  const ms = (v) => {
    const t = Date.parse(v || '');
    return Number.isFinite(t) ? t : 0;
  };

  /** Session urgently needs the user (waiting for input/answer, pending approval, or detached host). */
  function isUrgent(a) {
    if (!a) return false;
    return a.state === 'waiting' || a.state === 'detached' || (a.approvals || 0) > 0 || !!(a.waitingFor && a.waitingFor.kind !== 'unseen');
  }

  /** Session is actively running / streaming right now. */
  function isWorking(a) {
    return !!a && a.state === 'working';
  }

  /** AI agent session (excludes plain shells and scheduled automation runs) that may edit project files. */
  function isAgentSession(a) {
    if (!a) return false;
    if (a.type === 'run') return false;
    if (a.agent === 'shell') return false;
    return true;
  }

  /** Most recent known timestamp for an active or catch-up session. */
  function activityAt(a) {
    return Math.max(ms(a?.lastAt), ms(a?.startedAt), ms(a?.since));
  }

  /**
   * An idle / open / sleeping session untouched for at least staleMs is considered stale idle
   * (used by sortItems / stateRank; neither the left column's project tree nor wantsTab folds by age).
   */
  function isStaleIdle(a, now = Date.now(), staleMs = STALE_IDLE_MS) {
    if (!a || isUrgent(a) || isWorking(a)) return false;
    const at = activityAt(a);
    if (!at) return false;
    return now - at >= staleMs;
  }

  /** Priority rank inside a project group (lower = higher up). */
  function stateRank(a, now = Date.now(), staleMs = STALE_IDLE_MS) {
    if (!a) return 99;
    if (a.state === 'waiting' || (a.approvals || 0) > 0 || (a.waitingFor && a.waitingFor.kind !== 'unseen')) return 0;
    if (a.state === 'detached') return 1;
    if (a.state === 'working') return 2;
    if (!isStaleIdle(a, now, staleMs)) {
      if (a.state === 'sleeping') return 4;
      return 3;
    }
    return a.state === 'sleeping' ? 6 : 5;
  }

  function sortItems(list, now = Date.now(), staleMs = STALE_IDLE_MS) {
    return [...list].sort(
      (a, b) =>
        stateRank(a, now, staleMs) - stateRank(b, now, staleMs) ||
        activityAt(b) - activityAt(a) ||
        String(a.title || '').localeCompare(String(b.title || '')),
    );
  }

  /** When the session started (startedAt / since) – fixed for its whole life, unlike lastAt. */
  function startAt(a) {
    return Math.max(ms(a?.startedAt), ms(a?.since));
  }

  const sessKey = (a) => `${a?.type || ''}:${a?.runId || a?.pty || ''}`;

  /**
   * 164: the fixed order of sessions under a project – the newest started on top, a tie → title, then key.
   * State and lastAt never move a row (the dot / the look of the row says the state).
   */
  function sortByStart(list) {
    return [...list].sort(
      (a, b) =>
        startAt(b) - startAt(a) ||
        String(a.title || '').localeCompare(String(b.title || '')) ||
        (sessKey(a) < sessKey(b) ? -1 : sessKey(a) > sessKey(b) ? 1 : 0),
    );
  }

  const BRANCH_DEPTH_MAX = 3; // deeper branches are drawn at this indent (the order still follows the tree)
  /**
   * 185: branches under their parents – a list in sortByStart order → the same rows, each branch right below its
   * parent (its own branches below it, siblings in the list's order), as copies with branchDepth (1, 2, … up to
   * BRANCH_DEPTH_MAX). A branch whose parent is not in the list keeps its place (no depth – the row says "from: …").
   * Fixed order (164): a row moves only when its parent opens or closes, never on a state change.
   */
  function nestBranches(list) {
    const items = Array.isArray(list) ? list : [];
    const byRun = new Map();
    for (const a of items) if (a && a.runId && !byRun.has(a.runId)) byRun.set(a.runId, a);
    const kids = new Map();
    const roots = [];
    for (const a of items) {
      const p = a?.parent?.runId;
      if (p && p !== a.runId && byRun.has(p)) {
        if (!kids.has(p)) kids.set(p, []);
        kids.get(p).push(a);
      } else roots.push(a);
    }
    if (!kids.size) return items;
    const out = [];
    const seen = new Set();
    const walk = (a, depth) => {
      if (seen.has(a)) return;
      seen.add(a);
      out.push(depth ? { ...a, branchDepth: Math.min(depth, BRANCH_DEPTH_MAX) } : a);
      for (const k of (a.runId && kids.get(a.runId)) || []) walk(k, depth + 1);
    };
    for (const a of roots) walk(a, 0);
    for (const a of items) if (!seen.has(a)) walk(a, 0); // a loop of parents (never made, but a file can say so)
    return out;
  }

  /** The sessions under one project in the left column: newest started on top (164), a branch under its parent (185). */
  const sessionsInOrder = (items) => nestBranches(sortByStart(items));

  // ---------- 221: the phone's ‹ 2/5 › in a session's head (app/session-hop.js) ----------
  /** What the left column lists under the Inbox, in its order: the Inbox's automation runs, then the Assistant's chats. */
  function homeRows(act) {
    return { runs: (act?.active || []).filter((a) => a.home), chats: act?.assistant?.chats || [] };
  }
  /**
   * The rows the left column shows next to a window of `dir`, in the same order: under its project, or under the Inbox
   * for the Assistant's folder (o.home).
   */
  function hopRows(act, dir, o = {}) {
    if (!act || !dir) return [];
    if (o.home && dir === o.home) {
      const { runs, chats } = homeRows(act);
      return [...runs, ...chats];
    }
    return sessionsInOrder((act.active || []).filter((a) => a && !a.home && a.dir === dir));
  }
  /** The row of the window on screen: by its tab key, else the same session under another row (its run id); -1 = none. */
  function hopIndex(rows, t, keyOf) {
    if (!t) return -1;
    const i = rows.findIndex((a) => keyOf(a) === t.key);
    const run = t.runId || (t.type === 'chat' ? t.id : null);
    return i >= 0 || !run ? i : rows.findIndex((a) => a.runId === run && a.dir === t.dir);
  }
  /** The row `delta` steps away, round the ends; null when there is nowhere to go. */
  function hopStep(rows, i, delta) {
    const n = rows.length;
    return i < 0 || n < 2 ? null : rows[(((i + delta) % n) + n) % n];
  }
  /**
   * Where ‹ Back goes after a hop: the place before the sessions, not each session hopped over. From `from` back along
   * mobFrom past every session of the list (keys) → a tab key, 'projects' or null (the tab's start). A place that was
   * itself reached from `target` would make Back go round – then the target's own way out.
   */
  function hopOrigin(tabOf, from, target, keys) {
    const out = (t) => {
      const seen = new Set();
      for (let c = t; c; ) {
        if (c !== t && !keys.has(c.key)) return c.key;
        if (seen.has(c.key)) return null;
        seen.add(c.key);
        if (!c.mobFrom || c.mobFrom === 'projects') return c.mobFrom || null;
        c = tabOf(c.mobFrom);
      }
      return null;
    };
    const o = out(from);
    const seen = new Set();
    for (let c = tabOf(o); c && !seen.has(c.key); c = tabOf(c.mobFrom)) {
      if (c.key === target) return out(c);
      seen.add(c.key);
    }
    return o;
  }
  /** Waits for the user: a question or an approval (not a lost host – that one is no question). */
  const asksYou = (a) => stateRank(a) === 0;

  /** Count open, non-sleeping AI agent sessions in a list of same-project items (age does not matter, 164). */
  function countActiveAgents(items) {
    let n = 0;
    for (const a of items) {
      if (isAgentSession(a) && a.state !== 'sleeping') n++;
    }
    return n;
  }

  /**
   * Build the grouped sidebar / mobile Projects model from the active list.
   * o: { now, selected, expandedMap (plain object dir -> bool), visibleDirs (iterable) }
   * 164: every open session stays visible under its project, in sortByStart order; no folding by age.
   */
  function groupByProject(active, o = {}) {
    const list = Array.isArray(active) ? active : [];
    const selected = o.selected || null;
    const expMap = o.expandedMap && typeof o.expandedMap === 'object' ? o.expandedMap : {};
    const visible = o.visibleDirs ? new Set(o.visibleDirs) : null;

    const raw = new Map();
    for (const a of list) {
      if (!a) continue;
      const dir = a.dir || '';
      if (!raw.has(dir)) raw.set(dir, []);
      raw.get(dir).push(a);
    }

    const byDir = new Map();
    const orphans = [];

    for (const [dir, items] of raw.entries()) {
      const sorted = sessionsInOrder(items);
      let urgent = 0;
      let working = 0;

      for (const a of sorted) {
        if (isUrgent(a)) urgent++;
        if (isWorking(a)) working++;
      }

      const activeAgents = countActiveAgents(sorted);
      const hasOverride = Object.prototype.hasOwnProperty.call(expMap, dir);
      // 164: open by default whenever it has sessions (their age does not fold it); the user's own fold stays
      const expanded = hasOverride ? !!expMap[dir] : dir === selected || sorted.length > 0;

      const group = {
        dir,
        items: sorted,
        urgent,
        working,
        activeAgents,
        sharedWarning: activeAgents >= 2,
        expanded,
      };

      if (!dir || (visible && !visible.has(dir))) orphans.push(...sorted);
      else byDir.set(dir, group);
    }

    // the "Needs you" strip is needsYou(active) – the app builds it apart (renderLive), the groups here
    return { byDir, orphans: sortByStart(orphans) };
  }

  /** The "Needs you" strip: the urgent sessions, waiting ones first. */
  function needsYou(active, now = Date.now(), staleMs = STALE_IDLE_MS) {
    return sortItems((Array.isArray(active) ? active : []).filter(isUrgent), now, staleMs);
  }

  /** Compact pill label for a collapsed project row ("1 waiting", "2 working", "3 idle"). */
  function summaryPill(g) {
    if (!g || !g.items.length) return null;
    if (g.urgent) return { cls: 'warn', text: `${g.urgent} waiting`, count: g.items.length };
    if (g.working) return { cls: 'live', text: `${g.working} working`, count: g.items.length };
    return { cls: 'idle', text: `${g.items.length} idle`, count: g.items.length };
  }

  // ---------- 141: sessions get their tab on the bar by themselves ----------
  /** The key of the tab an Active item opens in (the same as app.js tabKey of openActive's tab), or null. */
  function tabKeyOf(a) {
    if (!a) return null;
    if (a.type === 'term') return a.pty ? `term:${a.pty}` : null;
    if (a.type === 'chat') return a.dir && a.runId ? `chat:${a.dir}:${a.runId}` : null;
    if (a.type === 'session') return a.dir && a.runId ? `run:${a.dir}:${a.runId}` : null;
    return null; // automation runs (type 'run') are not sessions – they keep their place in the left column only
  }

  /** working / waiting (Needs you) / calm – a closed tab comes back when this turns working or waiting anew. */
  function heatOf(a) {
    return isUrgent(a) ? 'waiting' : isWorking(a) ? 'working' : 'calm';
  }

  /** Every live session in Active (term, chat, detached/elsewhere session) gets a tab — 1:1 with the left column. */
  function wantsTab(a) {
    return !!tabKeyOf(a);
  }

  // 186: output this close to the × is not new activity – showing / closing a terminal makes it print (attach, resize
  // → the agent redraws; xterm's focus reports are input), so it reads "working" (output < 5 s) for a moment
  const DISMISS_GRACE_MS = 15000;
  // a closed session missing from Active (a refresh without it, a serve restart) keeps its × this long after last seen
  const DISMISS_KEEP_MS = 24 * 3600e3;

  /**
   * 186: the keys one session is known by in the dismissed map: "<dir>\n<runId>" first (the same for its terminal
   * under any pty, its chat, its "session" row – detached / elsewhere), then its tab key. x: an Active item or a tab.
   */
  function dismissKeys(x) {
    if (!x || typeof x !== 'object') return [];
    const out = [];
    const id = x.runId || (x.type === 'chat' ? x.id : null);
    if (x.dir && id) out.push(`${x.dir}\n${id}`);
    const k = x.key || tabKeyOf(x);
    if (k && !out.includes(k)) out.push(k);
    return out;
  }

  /** What brings a closed tab back: 'waiting' (a question / a turn waiting for you; not a detached host), 'working', 'calm'. */
  function dismissHeat(a) {
    if (!a) return 'calm';
    if (a.state === 'waiting' || (a.approvals || 0) > 0 || !!(a.waitingFor && a.waitingFor.kind !== 'unseen')) return 'waiting';
    return isWorking(a) ? 'working' : 'calm';
  }

  /** × of a session's tab (x: its Active item, else the tab): { key: entry } to merge into the dismissed map. */
  function dismissEntry(x, now = Date.now()) {
    const k = dismissKeys(x)[0];
    return k ? { [k]: { heat: dismissHeat(x), at: now, seen: now } } : {};
  }

  /** A copy of the dismissed map without the entries of x (a tab / item the user opened again). */
  function undismiss(map, ...xs) {
    const out = { ...(map && typeof map === 'object' ? map : {}) };
    for (const x of xs) for (const k of dismissKeys(x)) delete out[k];
    return out;
  }

  /** An entry of the map; before 186 it was the heat alone ({ key: 'calm' }) – no close time known. */
  function entryOf(v) {
    if (typeof v === 'string') return { heat: v === 'working' || v === 'waiting' ? v : 'calm', at: 0, seen: 0 };
    if (!v || typeof v !== 'object') return null;
    const at = Number(v.at) || 0;
    return { heat: v.heat === 'working' || v.heat === 'waiting' ? v.heat : 'calm', at, seen: Number(v.seen) || at };
  }

  /** New activity since the ×: a turn that starts after it (not the blip of the close), a question / a wait after it. */
  function freshActivity(a, heat, p) {
    if (heat === 'calm' || heat === p.heat) return false;
    if (heat === 'working') return activityAt(a) > p.at + DISMISS_GRACE_MS;
    const since = ms(a.waitSince); // a turn that ended before the × and shows as waiting later is not new
    return !since || since > p.at;
  }

  /**
   * Which sessions of the Active list get a tab now. o: { now, staleMs, open (iterable of open tab keys),
   * dismissed (the tabs closed by ×: { key (dismissKeys): { heat, at: closed at, seen } }) }. Returns { add: items to
   * open (at the end of the bar, never activated), dismissed: the new map }. A closed tab stays closed until its session
   * has new activity after the × (freshActivity): it starts working DISMISS_GRACE_MS+ after the close from another
   * state, or it waits for you (a question, a turn ended after the close). 186: one session under another key (a new
   * pty, a "session" row) is the same entry; one missing from a refresh keeps it (DISMISS_KEEP_MS); a tab open again
   * drops it.
   * o.auto: keys of the open tabs added automatically and never looked at – `drop` lists those whose session left Active
   * (the tab leaves the bar with its session).
   */
  function autoTabs(active, o = {}) {
    const now = o.now ?? Date.now();
    const staleMs = o.staleMs ?? STALE_IDLE_MS;
    const open = new Set(o.open || []);
    const prev = o.dismissed && typeof o.dismissed === 'object' ? o.dismissed : {};
    const has = (k) => Object.prototype.hasOwnProperty.call(prev, k) && !!entryOf(prev[k]);
    const dismissed = {};
    const used = new Set();
    const add = [];
    const seen = new Set();
    const keep = new Set();
    for (const a of Array.isArray(active) ? active : []) {
      const key = tabKeyOf(a);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (wantsTab(a)) keep.add(key);
      const ks = dismissKeys(a);
      const hit = ks.find(has);
      for (const k of ks) used.add(k);
      if (open.has(key)) continue; // open again – its entry leaves
      if (hit === undefined) {
        if (wantsTab(a)) add.push(a);
        continue;
      }
      const p = entryOf(prev[hit]);
      const heat = dismissHeat(a);
      if (freshActivity(a, heat, p)) add.push(a);
      else {
        // working within the grace of the × (the blip) is no new baseline either: a turn that goes on past the grace
        // still counts; seen moves only every 10 min (it feeds DISMISS_KEEP_MS – no localStorage write per refresh)
        const blip = heat === 'working' && p.heat !== 'working';
        dismissed[ks[0]] = { heat: blip ? p.heat : heat, at: p.at, seen: now - p.seen > 600e3 ? now : p.seen };
      }
    }
    // not in this list: kept a while (a refresh without it must not forget the ×), unless its tab is open
    for (const k of Object.keys(prev)) {
      if (used.has(k) || open.has(k) || Object.prototype.hasOwnProperty.call(dismissed, k)) continue;
      const p = entryOf(prev[k]);
      if (p && now - p.seen < DISMISS_KEEP_MS) dismissed[k] = p;
    }
    const drop = [...new Set(o.auto || [])].filter((k) => !keep.has(k));
    return { add: sortItems(add, now, staleMs), drop, dismissed };
  }

  // ---------- 039 e3: "Continue: <the last session>" on top of the phone's list ----------
  /**
   * The session a phone most likely wants back: the newest agent session of Active (a terminal – also an asleep one,
   * it wakes on open – or a chat) by its last activity; ones that open somewhere else (detached, held by another
   * window) only when nothing else is there; else the newest of Recent (an ended session or an idle chat).
   * Shells and automation runs are not sessions to continue. Returns { item, from: 'active' | 'recent' } or null.
   */
  function continuePick(active, recent) {
    const ok = (a) => !!a && a.agent !== 'shell' && a.type !== 'run';
    const at = (a) => Math.max(ms(a?.lastAt), ms(a?.finishedAt), ms(a?.startedAt), ms(a?.since));
    const newest = (xs) => xs.reduce((b, a) => (!b || at(a) > at(b) ? a : b), null);
    const act = (Array.isArray(active) ? active : []).filter((a) => ok(a) && tabKeyOf(a));
    const direct = act.filter((a) => a.type === 'term' || a.type === 'chat');
    const a = newest(direct.length ? direct : act);
    if (a) return { item: a, from: 'active' };
    const r = newest((Array.isArray(recent) ? recent : []).filter((x) => ok(x) && x.dir && x.runId));
    return r ? { item: r, from: 'recent' } : null;
  }

  /**
   * Unread marks of live sessions: a session that went from working to idle / open / waiting while not on screen gets
   * one; the active tab never has one. Keys of sessions that are neither an open tab nor in the server's active list
   * any more are dropped from both `unread` and `prev` (they would pile up for the page's lifetime).
   * tabs: [{ key, type, state }] (state = its live state), active: the server's active items, activeKey: the tab on screen.
   * Mutates unread (Set) and prev (Map key → last state).
   */
  function trackUnread(unread, prev, { tabs = [], active = [], activeKey = null } = {}) {
    const seen = new Set();
    const note = (key, st) => {
      if (!key || seen.has(key)) return;
      seen.add(key);
      const was = prev.get(key);
      prev.set(key, st);
      if (key === activeKey) return void unread.delete(key);
      if (was === 'working' && (st === 'idle' || st === 'open' || st === 'waiting')) unread.add(key);
    };
    for (const t of tabs) if (t && (t.type === 'term' || t.type === 'chat')) note(t.key, t.state);
    for (const a of active) if (a && (a.type === 'term' || a.type === 'chat')) note(tabKeyOf(a), a.state);
    for (const k of [...unread]) if (!seen.has(k)) unread.delete(k);
    for (const k of [...prev.keys()]) if (!seen.has(k)) prev.delete(k);
  }

  /**
   * 183: the key of a session's "Mark as unread" – the same for its row in a list (an Active / Recent item) and its
   * tab, and stable across restarts: "<dir>\n<runId>" (a chat tab keeps its runId in `id`); a terminal without a
   * history entry (a plain shell): "term:<pty>". Automation runs, files, the Overview: null (nothing to mark).
   */
  function markKeyOf(a) {
    if (!a || typeof a !== 'object') return null;
    if (a.type !== 'term' && a.type !== 'chat' && a.type !== 'session' && a.type !== 'run') return null;
    if (a.type === 'run' && a.scheduleId != null) return null; // an automation's run, not a session
    const id = a.runId || (a.type === 'chat' ? a.id : null);
    if (a.dir && id) return `${a.dir}\n${id}`;
    return a.type === 'term' && a.pty ? `term:${a.pty}` : null;
  }

  root.zbSideTree = {
    markKeyOf,
    trackUnread,
    continuePick,
    STALE_IDLE_MS,
    activityAt,
    tabKeyOf,
    heatOf,
    wantsTab,
    autoTabs,
    dismissKeys,
    dismissEntry,
    undismiss,
    isStaleIdle,
    sortByStart,
    nestBranches,
    homeRows,
    hopRows,
    hopIndex,
    hopStep,
    hopOrigin,
    asksYou,
    groupByProject,
    needsYou,
    summaryPill,
  };
})(typeof window !== 'undefined' ? window : globalThis);

// 151 e2: calm lists and one session state everywhere – pure, no DOM (window.zbCalm). Here, not in a file of its own,
// so it ships with the files serve / the PWA / the export already list.
(function (root) {
  /**
   * The rows a list shows. prev = { keys, data } – what is on screen (null: nothing yet). Not frozen (the list at its
   * top, no finger on the screen): the natural order, and it becomes the new base. Frozen: the rows on screen keep
   * their slots and their height – each with its fresh data (a state changes in place), one that vanished from its last
   * data (gone: true) – and a new row waits (pending: the "N new ↑" pill) instead of pushing the list down.
   * moved: what is shown differs from the natural order (a release has something to do).
   * dropGone (258): a vanished row is not shown even while frozen – the others keep their order; its slot stays in the
   * base, so a row missing from one answer only (a restart of serve) comes back where it was, not behind the pill.
   */
  function freezeOrder(prev, items, keyOf, frozen, { dropGone = false } = {}) {
    const list = Array.isArray(items) ? items : [];
    const keys = list.map(keyOf);
    const now = new Map(keys.map((k, i) => [k, list[i]]));
    if (!frozen || !prev) return { rows: keys.map((k) => ({ key: k, item: now.get(k), gone: false })), base: { keys, data: now }, pending: 0, moved: false };
    const known = new Set(prev.keys);
    const pending = keys.filter((k) => !known.has(k)).length;
    const data = new Map(prev.keys.map((k) => [k, now.has(k) ? now.get(k) : prev.data.get(k)]));
    const rows = prev.keys.map((k) => ({ key: k, item: data.get(k), gone: !now.has(k) }));
    const moved = pending > 0 || rows.some((r) => r.gone) || prev.keys.join('\n') !== keys.join('\n');
    return { rows: dropGone ? rows.filter((r) => !r.gone) : rows, base: { keys: prev.keys, data }, pending, moved };
  }
  const STATES = {
    working: 'working',
    waiting: 'waiting for you',
    done: 'done',
    sleeping: 'sleeping',
    detached: 'no terminal',
    elsewhere: 'in another window',
  };
  /**
   * One state of a session, the same in every list, tab and drawer: working · waiting for you · done (its turn is over;
   * unread = a reply nobody has looked at yet) · sleeping. The raw states of the server (Active: working / waiting /
   * idle / open / sleeping / detached / elsewhere; a run: running) map onto them; null = not live (no mark).
   */
  function sessState(raw, o = {}) {
    if (raw == null || raw === '') return null;
    const key = raw === 'working' || raw === 'running' || raw === 'live' ? 'working' : raw === 'idle' || raw === 'open' || raw === 'ended' ? 'done' : raw in STATES ? raw : 'done';
    const unread = key === 'done' && !!o.unread;
    return { key, label: STATES[key], unread, cls: `ss-${key}${unread ? ' ss-unread' : ''}` };
  }
  root.zbCalm = { freezeOrder, sessState, STATES };
})(typeof window !== 'undefined' ? window : globalThis);

// 152: the phone as a remote – its start screen and a project's Overview show three sections only: Needs you, Working
// now, Done recently (window.zbPilot). Pure, no DOM.
(function (root) {
  const ms = (v) => {
    const t = Date.parse(v || '');
    return Number.isFinite(t) ? t : 0;
  };
  const DAY = 24 * 60 * 60 * 1000;
  /** Which section a live session (an Active row) belongs to: needs · working · done. */
  function liveSection(a) {
    if (!a) return null;
    if (a.state === 'waiting' || a.state === 'detached' || (a.approvals || 0) > 0 || !!(a.waitingFor && a.waitingFor.kind !== 'unseen')) return 'needs';
    if (a.state === 'working' || a.state === 'running' || a.state === 'elsewhere') return 'working';
    return 'done'; // idle / open (its turn is over) · sleeping
  }
  const liveKey = (a) => `live:${a.type}:${a.dir}:${a.runId || a.pty || a.title}`;
  /**
   * o: { active (Active rows), recent (ended sessions of Active – act.recent), runs (history rows: automation runs and
   * sessions of the project / of All projects' Recent activity), dir (one project; null = all), inboxCount, inboxDirs,
   * now, doneLimit (6), doneWindowMs (24 h) }.
   * Each thing lands in one section only (needs > working > done); a history row of a session that is live is dropped.
   * Returns { needs, working, done, inbox, doneMore } – rows { key, kind: 'live' | 'ended' | 'run', item, at }; inbox:
   * the Inbox count to show as one row (0: none; on a project: 1 when the project has something in the Inbox).
   */
  function sections(o = {}) {
    const now = o.now ?? Date.now();
    const dir = o.dir || null;
    const mine = (x) => !!x && (!dir || x.dir === dir);
    const limit = o.doneLimit ?? 6;
    const win = o.doneWindowMs ?? DAY;
    const needs = [];
    const working = [];
    const done = [];
    const liveRuns = new Set();
    for (const a of Array.isArray(o.active) ? o.active : []) {
      if (!mine(a)) continue;
      if (a.runId) liveRuns.add(`${a.dir}\n${a.runId}`);
      const at = Math.max(ms(a.lastAt), ms(a.startedAt));
      const row = { key: liveKey(a), kind: 'live', item: a, at };
      const s = liveSection(a);
      (s === 'needs' ? needs : s === 'working' ? working : done).push(row);
    }
    const seen = new Set();
    const ended = [];
    for (const r of Array.isArray(o.recent) ? o.recent : []) {
      if (!mine(r) || !r.runId) continue;
      const k = `${r.dir}\n${r.runId}`;
      if (liveRuns.has(k) || seen.has(k)) continue;
      seen.add(k);
      ended.push({ key: `end:${k}`, kind: 'ended', item: r, at: Math.max(ms(r.finishedAt), ms(r.lastAt), ms(r.startedAt)) });
    }
    for (const r of Array.isArray(o.runs) ? o.runs : []) {
      if (!mine(r) || !r.id) continue;
      const k = `${r.dir}\n${r.id}`;
      // 219: open in a terminal outside domek.sh – a live row too, though Active does not hold it
      if (r.kind === 'external' && r.active && r.open && !seen.has(k)) {
        seen.add(k);
        const item = { type: 'ext', dir: r.dir, project: r.project, runId: r.id, sessionId: r.sessionId, agent: r.agent, title: r.name, state: r.working ? 'working' : 'idle', startedAt: r.startedAt, lastAt: r.lastAt };
        (r.working ? working : done).push({ key: liveKey(item), kind: 'live', item, at: ms(r.lastAt) });
        continue;
      }
      // live ones are in Active (their state is there); a run still going without an Active row: not done yet
      // (checking: its result is still being verified; waiting: it waits for an answer – both not done)
      if (liveRuns.has(k) || seen.has(k) || ['running', 'checking', 'waiting'].includes(r.outcome) || r.status === 'running' || r.active) continue;
      seen.add(k);
      ended.push({ key: `end:${k}`, kind: 'run', item: r, at: Math.max(ms(r.finishedAt), ms(r.lastAt), ms(r.startedAt)) });
    }
    const fresh = ended.filter((x) => x.at && now - x.at < win);
    // a live session whose turn ended long ago is not "recent" either – it stays in the lists under More
    const doneAll = [...done.filter((x) => !x.at || now - x.at < win), ...fresh].sort((a, b) => b.at - a.at);
    // live rows that need you / work: by their start only – a working terminal's lastAt (its last output) moves all
    // the time and would swap the rows on every refresh
    const byStart = (a, b) => ms(b.item.startedAt) - ms(a.item.startedAt);
    const inbox = dir ? ((o.inboxDirs || []).includes(dir) ? 1 : 0) : Math.max(0, Number(o.inboxCount) || 0);
    return { needs: needs.sort(byStart), working: working.sort(byStart), done: doneAll.slice(0, limit), doneMore: Math.max(0, doneAll.length - limit), inbox };
  }
  /**
   * 244: the rows of the project's Sessions card. o: { runs (its history rows), isSession(r), isLive(r), filter
   * ('sessions' | 'scheduled' | 'all'), taskId (only this automation's runs), above (a phone: the run ids the sections on
   * top show live; null = desktop), size (rows of the short list), more (rows added by "Show more") }.
   * Desktop: live ("Live now") + rest. A phone: no live part – a live session is on top or, when the sections leave it
   * out, first in rest, before the cut: never behind "Show more".
   * Returns { live, rest (the rows to show), total, left (rows cut), cap, openAbove (an open session is on top – an
   * automation's run going on is not one) }.
   */
  function sessionCard(o) {
    const phone = !!o.above;
    const sess = o.runs.filter((r) => o.isSession(r) && !r.headless);
    const isAbove = (r) => phone && o.above.has(r.id);
    const open = o.filter === 'scheduled' ? [] : sess.filter((r) => o.isLive(r) && !isAbove(r));
    const older = o.runs.filter((r) => (o.isSession(r) ? o.filter !== 'scheduled' && !r.headless && !o.isLive(r) && !isAbove(r) : o.filter !== 'sessions' && (!o.taskId || r.scheduleId === o.taskId)));
    // a phone's cut does not depend on the open ones: a session leaving the sections must not re-cut a scrolled list
    const cap = (phone ? o.size : Math.max(3, o.size - open.length)) + (o.more || 0);
    const cut = older.slice(0, cap);
    return { live: phone ? [] : open, rest: phone ? [...open, ...cut] : cut, total: open.length + older.length, left: older.length - cut.length, cap, openAbove: sess.some(isAbove) };
  }
  root.zbPilot = { sections, liveSection, sessionCard };
})(typeof window !== 'undefined' ? window : globalThis);
