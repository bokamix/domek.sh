// Which tabs the bar on top shows – pure helpers, no DOM. A classic script like viewer.js: the page gets
// window.zbTabs, the tests load it with node:vm.
//  - The scope comes from the active tab, there is no state of its own: All projects active = the global scope,
//    every other tab = the project scope of the selected project (state.dir) – the Inbox too: the sidebar keeps the
//    project selected meanwhile, so the bar keeps its tabs and the Inbox tab joins them while it is active.
//  - Project scope: the project's Overview + the windows of that project (t.dir === dir). Windows of other projects
//    stay open (terminals keep running), only hidden; they come back when their project is selected.
//  - Global scope (All projects): All projects, the Inbox and every window of every project (labels keep the
//    project's name) – no Overview, it belongs to one project.
//  - The active tab is always shown (the Inbox, a window whose project is not known – a run's output without a folder).
(function (root) {
  /** Tabs of no project (All projects, Inbox): never remembered as a project's last tab. */
  const isGlobal = (t) => !!t && (t.type === 'all' || t.type === 'inbox' || t.type === 'catchup'); // the catch-up panel
  /** The bar shows every window (All projects active, or no known active tab). */
  const allScope = (t) => !t || t.type === 'all';

  /** The tabs on the bar, in the order of the list. */
  function visibleTabs(list, activeKey, dir) {
    const active = list.find((t) => t.key === activeKey) || null;
    if (allScope(active)) return list.filter((t) => t.type !== 'overview');
    return list.filter((t) => t.key === activeKey || t.type === 'overview' || (!!t.dir && t.dir === dir));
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

  /** Remembers the active tab of a project (`last` is { dir: key }); global tabs are not remembered. */
  function remember(last, tab, dir) {
    if (!tab || !dir || isGlobal(tab)) return last;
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

  const v = { isGlobal, allScope, visibleTabs, shortLabel, neighbour, nthTab, remember, lastTab };
  if (typeof module === 'object' && module.exports) module.exports = v;
  root.zbTabs = v;
})(typeof window !== 'undefined' ? window : globalThis);
