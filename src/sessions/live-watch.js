// Calm sync (151): the states a page shows that no engine event announces – a terminal session turning working /
// idle (its output within 5 s), waiting for you, asleep, renamed; the Inbox's items. A cheap check on the server
// (no disk, no transcript reads) compares a small signature and tells the pages only when it moves, so the page
// refreshes on a push instead of polling every 2 s.

/** Working = output / input within this long (the same line as activeView in appdata.js). */
export const WORKING_MS = 5000;

/** What a page shows of the live terminals – one entry per terminal, no clocks. */
export function termsSig(terms, now = Date.now()) {
  const rows = (Array.isArray(terms) ? terms : []).map((x) => {
    const working = typeof x?.busy === 'boolean' ? x.busy : !!(x?.lastAt && now - x.lastAt < WORKING_MS);
    // 223: + the folder-trust question; 237: + whether it asks (the small model may answer later) and is quiet
    const waiting = x?.waiting ? `${x.waiting.since ?? true}|${x.waiting.asks ? 1 : 0}|${x.waiting.quiet ? 1 : 0}` : !!x?.trust;
    return [x?.id ?? null, x?.dir ?? null, x?.runId ?? null, x?.title ?? null, !!x?.sleeping, waiting, working];
  });
  rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return JSON.stringify(rows);
}

/** The Inbox as a page sees it: which items are there (their keys). */
export function inboxSig(items) {
  return JSON.stringify((Array.isArray(items) ? items : []).map((i) => i?.key ?? `${i?.type}:${i?.dir}:${i?.runId}`).sort());
}

/**
 * Every `everyMs` (while `watching()` – a page is connected) reads `list()` and calls `onChange(kind)` when the
 * signature differs from the last one. The first read only remembers. Returns { check, stop } – check() runs one
 * round now (tests, and after a page connects).
 */
export function startLiveWatch({ list, onChange, everyMs = 1000, watching = () => true, now = () => Date.now() }) {
  let last = null;
  const check = () => {
    if (!watching()) return false;
    let sig;
    try {
      sig = termsSig(list(), now());
    } catch {
      return false;
    }
    const was = last;
    last = sig;
    if (was === null || was === sig) return false;
    try {
      onChange('terms');
    } catch {}
    return true;
  };
  const timer = setInterval(check, Math.max(50, Number(everyMs) || 1000));
  timer.unref?.();
  return { check, stop: () => clearInterval(timer) };
}
