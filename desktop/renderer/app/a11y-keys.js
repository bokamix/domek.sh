// @ts-check
// 235: the keyboard of the WAI-ARIA Authoring Practices patterns. The pure part (no DOM) is tested in node; the
// delegated listener for tabs is installed once by settings.js next to the kbRow() keys.
//  - Menu (APG "Menu Button"): ↑↓ wrap around, Home/End, typeahead – a letter (or a quickly typed word) moves to the
//    next item starting with it; the same letter again cycles through the items with that letter.
//  - Tabs (APG "Tabs"): ←/→ (↑/↓ too – the Settings list is vertical on a wide screen) wrap around, Home/End,
//    disabled tabs skipped; the tab is activated as it gets the focus (the panels show at once), and only the
//    selected tab is in the Tab order (roving tabindex).

const NEXT = new Set(['ArrowDown', 'ArrowRight']);
const PREV = new Set(['ArrowUp', 'ArrowLeft']);

/** The index a key moves to in a list of n items from i (-1 = none focused), or null when the key does not move.
 * `skip(j)` marks items that cannot take the focus (disabled). Arrows wrap around; Home/End take the first/last
 * item that can. */
export function stepIndex(n, i, key, skip = (_j) => false) {
  if (!n) return null;
  if (key === 'Home' || key === 'End') {
    for (let k = 0; k < n; k++) {
      const j = key === 'Home' ? k : n - 1 - k;
      if (!skip(j)) return j;
    }
    return null;
  }
  const dir = NEXT.has(key) ? 1 : PREV.has(key) ? -1 : 0;
  if (!dir) return null;
  const from = i < 0 || i >= n ? (dir > 0 ? -1 : n) : i;
  for (let k = 1; k <= n; k++) {
    const j = (((from + dir * k) % n) + n) % n;
    if (!skip(j)) return j;
  }
  return null;
}

const norm = (s) =>
  String(s || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

/** The item a typed text jumps to: the first label after `from` (wrapping) that starts with `buf`, case and accents
 * ignored. A word being typed may stay on the current item; one repeated letter ("aa") cycles through the items
 * starting with it. -1 = none. */
export function typeaheadIndex(labels, from, buf) {
  let q = norm(buf);
  const n = labels.length;
  if (!q || !n) return -1;
  const same = q.length > 1 && [...q].every((c) => c === q[0]);
  if (same) q = q[0];
  const start = q.length > 1 ? 0 : 1;
  for (let k = start; k < n + start; k++) {
    const j = (((from + k) % n) + n) % n;
    if (norm(labels[j]).startsWith(q)) return j;
  }
  return -1;
}

/** A printable key for typeahead: not a shortcut and not Space (Space activates the item). */
export const isTypeKey = (ev) => !!ev && typeof ev.key === 'string' && ev.key.length === 1 && ev.key !== ' ' && !ev.metaKey && !ev.ctrlKey && !ev.altKey;

/** The text a menu item is found by: its title without the shortcut hint (<kbd>) and the second line (.mi-sub). */
export function itemLabel(el) {
  const t = el.querySelector?.('.mi-title') || el;
  let s = '';
  for (const node of t.childNodes || []) {
    if (node.nodeType === 3) s += node.textContent;
    else if (!node.matches?.('kbd, .mi-sub')) s += node.textContent;
  }
  return s.trim() || t.textContent || '';
}

/** A typeahead buffer that forgets after a pause (APG: about half a second). */
export function typeBuffer(ms = 600) {
  let buf = '';
  let at = 0;
  return (ch, now = Date.now()) => {
    buf = now - at > ms ? ch : buf + ch;
    at = now;
    return buf;
  };
}

// ----- the DOM side -----
const isOn = (t) => t.getAttribute('aria-selected') === 'true';
const tabsOf = (list) => [...list.querySelectorAll('[role=tab]')].filter((t) => t.closest('[role=tablist]') === list && t.getClientRects().length);

/** Roving tabindex: only the selected tab (else the first) is in the Tab order of its tablist. */
export function syncRoving(list) {
  if (!list) return;
  const tabs = [...list.querySelectorAll('[role=tab]')].filter((t) => t.closest('[role=tablist]') === list);
  const sel = tabs.find(isOn) || tabs.find((t) => !t.disabled);
  for (const t of tabs) t.setAttribute('tabindex', t === sel ? '0' : '-1');
}

/** ←/→/↑/↓/Home/End on a [role=tab] (the window tab bar keeps its own kbRow keys – its tabs have data-row – and
 * activates with Enter, as its tabs open whole windows). */
export function tabKeydown(e) {
  const tab = e.target;
  if (!tab?.getAttribute || tab.getAttribute('role') !== 'tab' || tab.hasAttribute('data-row')) return;
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  const list = tab.closest('[role=tablist]');
  if (!list) return;
  const tabs = tabsOf(list);
  const j = stepIndex(tabs.length, tabs.indexOf(tab), e.key, (k) => tabs[k].disabled || tabs[k].getAttribute('aria-disabled') === 'true');
  if (j == null) return;
  e.preventDefault();
  e.stopPropagation();
  const to = tabs[j];
  if (to === tab) return;
  // the list may be rebuilt by the click (h() re-renders) – then its twin at the same place takes the focus
  const where = { cls: list.className.split(/\s+/)[0], label: list.getAttribute('aria-label'), j };
  to.focus();
  to.click();
  // APG: the focus stays on the tab – a click may move it on (Terminal | Messages focuses the input box) or drop it with
  // a re-render; a dialog the click opened keeps it
  // …but not after the user moved on (the next key – Tab out of the list – or a tap elsewhere)
  let moved = false;
  const stop = () => (moved = true);
  document.addEventListener('keydown', stop, { capture: true, once: true });
  document.addEventListener('pointerdown', stop, { capture: true, once: true });
  const refocus = () => {
    if (moved) return;
    const a = document.activeElement;
    if (a?.getAttribute?.('role') === 'tab') return;
    const dlg = a?.closest?.('[role=dialog], [role=alertdialog]');
    const t = to.isConnected ? to : (() => {
      const twin = [...document.querySelectorAll('[role=tablist]')].find((l) => l.classList.contains(where.cls) && l.getAttribute('aria-label') === where.label);
      return twin && tabsOf(twin)[where.j];
    })();
    if (t && (!dlg || dlg.contains(t))) t.focus({ preventScroll: true });
  };
  refocus();
  setTimeout(refocus, 0);
  setTimeout(refocus, 200);
}

/** ↓/↑ on a closed menu button opens its menu (APG Menu Button: ↓ = first item, ↑ = last item). */
export function menuButtonKeydown(e) {
  const b = e.target;
  if (!b?.getAttribute || b.getAttribute('aria-haspopup') !== 'menu' || b.getAttribute('aria-expanded') === 'true') return;
  if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (b.getAttribute('role') === 'tab' || b.hasAttribute('data-row')) return;
  e.preventDefault();
  e.stopPropagation();
  b.click();
  if (e.key === 'ArrowUp') {
    const items = document.querySelectorAll('.ctx-menu:not(.leaving) [role=menuitem]');
    items[items.length - 1]?.focus();
  }
}
