// 192: the notch overlay of the desktop app (macOS) – what it shows, pure (no DOM, window.zbNotch). The main window's
// page builds the overlay's state from the same Active list and unread marks as every other list (zbCalm.sessState),
// main.js forwards it to the overlay window (desktop/renderer/notch.html). Tested in test/notch.test.js.
(function (root) {
  /** Short agent names for a row (src/agents.js ids). */
  const AGENT_SHORT = { claude: 'Claude', hermes: 'Hermes', antigravity: 'Antigravity', agy: 'Antigravity', codex: 'Codex' };
  /** Rows of a group shown at most; the rest is "+N more". */
  const MAX_ROWS = 7; // JedeNotch: prefix(7)
  /** A finished session (already read) stays in the list this long after its last activity (the 2 h line of 139). */
  const DONE_FRESH_MS = 2 * 3600e3;
  /** waiting for you → working → done, not seen yet → done (read, fresh). */
  const ORDER = { waiting: 0, working: 1, unread: 2, done: 3 };

  /** The key the overlay sends back on a click – the same as the tab key of the session (zbSideTree.tabKeyOf). */
  function rowKey(a) {
    if (!a) return null;
    if (a.type === 'term') return a.pty ? `term:${a.pty}` : null;
    if (a.type === 'chat') return a.dir && a.runId ? `chat:${a.dir}:${a.runId}` : null;
    if (a.type === 'session' || a.type === 'run') return a.dir && a.runId ? `run:${a.dir}:${a.runId}` : null;
    return null;
  }

  /** The raw state of an Active item → working / waiting / done (sessState's words); null = not in the overlay. */
  function stateKey(raw) {
    if (raw === 'working' || raw === 'running' || raw === 'live') return 'working';
    if (raw === 'waiting') return 'waiting';
    if (raw === 'idle' || raw === 'open' || raw === 'ended') return 'done';
    return null; // sleeping, detached, elsewhere: nothing happens there right now
  }

  const timeOf = (a) => Date.parse(a.lastAt || a.startedAt || '') || 0;
  const plain = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  /**
   * The overlay's state from the Active list.
   * @param {object[]} active  state.act.active
   * @param {{unreadOf?: (a) => boolean, now?: number, freshMs?: number, limit?: number, far?: object[]}} o  far: 260 – what
   *   waits on the other computers (decisions-model.js farRows): a row per session, its key is the link that leads there
   * @returns {{counts: {working, waiting, unread}, quiet: boolean, rows: object[], more: number}}
   */
  function summarize(active, o = {}) {
    const unreadOf = typeof o.unreadOf === 'function' ? o.unreadOf : () => false;
    const now = Number.isFinite(o.now) ? o.now : Date.now();
    const freshMs = Number.isFinite(o.freshMs) ? o.freshMs : DONE_FRESH_MS;
    const limit = Number.isFinite(o.limit) ? o.limit : MAX_ROWS;
    const counts = { working: 0, waiting: 0, unread: 0 };
    const rows = [];
    const seen = new Set();
    for (const a of Array.isArray(active) ? active : []) {
      if (!a || a.agent === 'shell') continue; // a plain shell is not an agent
      const key = rowKey(a);
      const st = stateKey(a.state);
      if (!key || !st || seen.has(key)) continue;
      seen.add(key);
      const unread = st === 'done' && !!unreadOf(a);
      const group = unread ? 'unread' : st;
      if (group === 'done' && now - timeOf(a) > freshMs) continue; // an old finished turn: not news
      if (group in counts) counts[group]++;
      rows.push({
        key,
        group,
        state: st,
        unread,
        label: st === 'waiting' ? 'waiting for you' : st === 'working' ? 'working' : unread ? 'done · new' : 'done',
        project: plain(a.project) || '–',
        title: plain(a.title) || 'Session',
        agent: a.agent || 'claude',
        agentLabel: AGENT_SHORT[a.agent || 'claude'] || plain(a.agent) || 'Agent',
        at: timeOf(a),
      });
    }
    for (const f of Array.isArray(o.far) ? o.far : []) {
      if (!/^#at\/\w+\/open\//.test(f?.href || '') || f.type === 'left' || seen.has(f.href)) continue;
      seen.add(f.href);
      counts.waiting++;
      rows.push({ key: f.href, group: 'waiting', state: 'waiting', unread: false, label: 'waiting for you', project: `${plain(f.project) || '–'} · ${plain(f.computer)}`, title: plain(f.title) || 'Session', agent: f.agent || 'claude', agentLabel: AGENT_SHORT[f.agent || 'claude'] || plain(f.agent) || 'Agent', at: Date.parse(f.since || '') || 0 });
    }
    rows.sort((x, y) => ORDER[x.group] - ORDER[y.group] || y.at - x.at || (x.key < y.key ? -1 : 1));
    const shown = rows.slice(0, Math.max(0, limit)).map(({ at, ...r }) => r);
    return { counts, quiet: counts.working + counts.waiting + counts.unread === 0, rows: shown, more: Math.max(0, rows.length - shown.length) };
  }

  root.zbNotch = { summarize, rowKey, stateKey, AGENT_SHORT, MAX_ROWS, DONE_FRESH_MS };
})(typeof window !== 'undefined' ? window : globalThis);
