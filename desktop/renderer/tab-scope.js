// @ts-check
// Which tabs the bar on top shows – pure helpers, no DOM. A classic script like viewer.js: the page gets
// window.zbTabs, the tests load it with node:vm.
//  - The scope comes from the active tab, there is no state of its own (scopeOf): All projects active = the global
//    scope; the Inbox or a window of the Assistant's folder (`home`, 173: the Inbox is the "home project") = the
//    Inbox scope; every other tab = the project scope of the selected project (state.dir).
//  - Project scope: the project's Overview + the windows of that project (t.dir === dir). Windows of other projects
//    and of the Inbox stay open (terminals keep running), only hidden; they come back when their scope is chosen.
//  - Inbox scope (182): the Inbox tab (first, like the Overview) + the windows of the Assistant's folder (its
//    conversations). No Overview and
//    no window of the project selected before – the sidebar keeps state.dir meanwhile, so the project's bar (and its
//    last tab) comes back when the project is clicked.
//  - Global scope (All projects): All projects, the Inbox and every window of every project (labels keep the
//    project's name) – no Overview, it belongs to one project.
//  - The active tab is always shown (a window whose project is not known – a run's output without a folder).
(function (root) {
  /** A tab of the Inbox scope: the Inbox itself or a window of the Assistant's folder (`home`). */
  const inInbox = (t, home) => !!t && (t.type === 'inbox' || (!!home && !!t.dir && t.dir === home));
  /** Tabs of no project (All projects, the Inbox scope): never remembered as a project's last tab. */
  const isGlobal = (t, home) => !!t && (t.type === 'all' || inInbox(t, home));
  /** The bar shows every window (All projects active, or no known active tab). */
  const allScope = (t) => !t || t.type === 'all';
  /** 'all' | 'inbox' | 'project' – the scope of the bar while `t` is the active tab. */
  const scopeOf = (t, home) => (allScope(t) ? 'all' : inInbox(t, home) ? 'inbox' : 'project');

  /** The tabs on the bar, in the order of the list. `home` = the Assistant's folder (null while unknown). */
  function visibleTabs(list, activeKey, dir, home) {
    const active = list.find((t) => t.key === activeKey) || null;
    const scope = scopeOf(active, home);
    if (scope === 'all') return list.filter((t) => t.type !== 'overview');
    // the Inbox tab first, like a project's Overview, then the conversations in the order of the list
    if (scope === 'inbox') return list.filter((t) => t.key === activeKey || inInbox(t, home)).sort((a, b) => /** @type {any} */ (b.type === 'inbox') - /** @type {any} */ (a.type === 'inbox'));
    return list.filter((t) => t.key === activeKey || t.type === 'overview' || (!!t.dir && t.dir === dir && !inInbox(t, home)));
  }

  /** "news · Shell · 21:59" → "Shell · 21:59" when the bar shows only the windows of news (the project is implied). */
  function shortLabel(label, dir) {
    const name = String(dir || '').split('/').filter(Boolean).pop();
    const pre = name ? `${name} · ` : '';
    return pre && label.startsWith(pre) && label.length > pre.length ? label.slice(pre.length) : label;
  }

  /** The tab that takes over when the tab `key` closes: the right neighbour on the bar, else the left one, else null. */
  function neighbour(visible, key) {
    const i = visible.findIndex((t) => t.key === key);
    if (i < 0) return null;
    return visible[i + 1] || visible[i - 1] || null;
  }

  /** Cmd/Ctrl+1..9: the n-th tab of the bar (1-based) or null. */
  const nthTab = (visible, n) => visible[n - 1] || null;

  /** Remembers the active tab of a project (`last` is { dir: key }); global and Inbox tabs are not remembered. */
  function remember(last, tab, dir, home) {
    if (!tab || !dir || isGlobal(tab, home)) return last;
    if (tab.type !== 'overview' && tab.dir !== dir) return last;
    last[dir] = tab.key;
    return last;
  }

  /** The tab a project comes back to: the remembered one while it is open and still of that project, else its Overview. */
  function lastTab(list, last, dir) {
    const key = last && dir ? last[dir] : null;
    const t = key ? list.find((x) => x.key === key) : null;
    return t && t.type !== 'overview' && t.dir === dir ? t.key : 'overview';
  }

  /** 229 e2: the most recently active tab first (`mru` is a list of keys); returns a new list, at most 200 keys. */
  const touch = (mru, key) => [key, ...(Array.isArray(mru) ? mru : []).filter((k) => k !== key)].slice(0, 200);

  /**
   * 229 e2: where Option+N takes a project – its last tab (lastTab); when that tab is closed (or not known), the most
   * recently active of the project's other open tabs (`mru`), else its newest tab opened by the user, else the Overview.
   * The Overview remembered as the last tab stays the Overview.
   */
  function jumpTab(list, last, mru, dir) {
    const k = lastTab(list, last, dir);
    if (k !== 'overview' || (last && last[dir] === 'overview')) return k;
    const mine = (t) => !!t && t.type !== 'overview' && t.type !== 'all' && !!dir && t.dir === dir;
    for (const key of Array.isArray(mru) ? mru : []) {
      const t = list.find((x) => x.key === key);
      if (mine(t)) return t.key;
    }
    const rest = list.filter((t) => mine(t) && !t.auto);
    return rest.length ? rest[rest.length - 1].key : 'overview';
  }

  /**
   * 253: where ‹ Back of the window `t` leads. A window belongs to its project: Back → that project's Overview
   * ({ project }), whatever it was opened from – the list of projects, All projects, a session of another project, or
   * nothing known any more (a reload). Two ways out stay as they were: opened in the Inbox → the Inbox; a part of
   * another window of the project (a file, a run in its automation) → that window. A window of no known project (the
   * Assistant's, a removed folder): where it was opened from, else null (its tab's start).
   * tabOf(key) → tab | null, known(dir) → is it a project with an Overview.
   */
  function backOf(t, tabOf, known) {
    if (!t) return null;
    const from = t.mobFrom && t.mobFrom !== t.key ? tabOf(t.mobFrom) : null;
    if (from && from.type === 'inbox') return from.key;
    if (!t.dir || !known(t.dir)) return t.mobFrom === 'projects' ? 'projects' : from ? from.key : null;
    const part = t.type === 'file' || t.type === 'diff' || (t.type === 'run' && !!from && from.type === 'task');
    return part && from && from.dir === t.dir ? from.key : { project: t.dir };
  }

  const v = { backOf, inInbox, isGlobal, allScope, scopeOf, visibleTabs, shortLabel, neighbour, nthTab, remember, lastTab, touch, jumpTab };
  if (typeof module === 'object' && module.exports) module.exports = v;
  root.zbTabs = v;
})(typeof window !== 'undefined' ? window : globalThis);
