// 262: what the right panel says about a name and about an automation – no DOM in here (test/panel-model.test.js).

// ---------- a long name keeps its end ----------
const SHORT = 18; // a name up to this long is one piece
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/;
/** A place where a name may be cut: never inside a character (a surrogate pair, an accent of its own, a joined emoji). */
function cutAt(name, i) {
  while (i > 0 && (/^[\p{M}\u200d\ufe0f\u{1f3fb}-\u{1f3ff}\udc00-\udfff]/u.test(name.slice(i)) || name[i - 1] === '\u200d')) i--;
  return i;
}
/**
 * [beginning, end] of a name. The end is always shown, CSS shortens the beginning: "discount-rules-fo…ers.test.ts" – no
 * measuring, so thousands of rows, a dragged edge and ⋯ appearing in a row cost nothing. end: '' – the name is one piece.
 */
export function splitName(name) {
  if (name.length <= SHORT || RTL.test(name)) return [name, ''];
  const ext = name.match(/^.+?(\.[a-z0-9]{1,8}){1,2}$/i) ? name.match(/(\.[a-z0-9]{1,8}){1,2}$/i)[0].length : 0;
  let word = 0;
  if (!ext) word = name.match(/[-_/. ]([^-_/. ]{4,10})$/)?.[1].length || 6; // "feature/returning-cu…discounts"
  const i = cutAt(name, name.length - (ext ? ext + 3 : word));
  return i > 3 ? [name.slice(0, i), name.slice(i)] : [name, ''];
}

// ---------- the sign of a file's type ----------
const BADGES = [
  ['TS', 'ts', 'ts tsx mts cts'],
  ['JS', 'js', 'js jsx mjs cjs'],
  ['{}', 'json', 'json jsonc json5 jsonl webmanifest'],
  ['#', 'css', 'css scss sass less'],
  ['MD', 'md', 'md mdx markdown'],
  ['<>', 'html', 'html htm xml vue svelte'],
  ['PY', 'py', 'py pyi'],
  ['$', 'sh', 'sh bash zsh fish command'],
  ['', 'img', 'png jpg jpeg gif webp bmp ico avif svg heic'],
];
const BY_EXT = new Map(BADGES.flatMap(([text, kind, list]) => list.split(' ').map((x) => [x, { text, kind }])));
const PLAIN = { text: '', kind: 'file' };
/** { text ('' = an icon), kind } – kind 'img' and 'file' are icons. */
export const fileBadge = (name) => BY_EXT.get(name.slice(1).match(/\.([^.]+)$/)?.[1].toLowerCase()) || PLAIN;

// ---------- what the search found in a name ----------
/** One character the way the server compares it (src/files/find.js fold): letter case and accents do not matter. */
const fold = (c) => c.normalize('NFD').replace(/\p{M}/gu, '').replace(/[łŁ]/g, 'l').toLowerCase();
/** The parts of `name` that hold a word of the query, in order and never overlapping: [[from, to], …]. */
export function markRanges(name, query) {
  let plain = '';
  const at = []; // a character of `plain` → where it is in the name
  let i = 0;
  for (const c of name) {
    for (const x of fold(c)) for (let k = 0; k < x.length; k++) at.push(i);
    plain += fold(c);
    i += c.length;
  }
  at.push(name.length);
  // the end of a hit takes the accents that follow its last letter
  const end = (k) => at[k];
  const hits = [];
  for (const word of String(query).trim().split(/\s+/)) {
    const w = [...word.replace(/\/+$/, '').split('/').pop()].map(fold).join(''); // of "src/bas" the name has "bas"
    if (!w) continue;
    for (let k = plain.indexOf(w); k >= 0; k = plain.indexOf(w, k + w.length)) hits.push([at[k], end(k + w.length)]);
  }
  hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [a, b] of hits) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
/** `text` = the part of the name that starts at `from`, cut into [piece, is it a hit]. */
export function markedPieces(text, from, ranges) {
  const out = [];
  let at = 0;
  for (const [a, b] of ranges) {
    const x = Math.max(at, a - from);
    const y = Math.min(text.length, b - from);
    if (y <= x) continue;
    if (x > at) out.push([text.slice(at, x), false]);
    out.push([text.slice(x, y), true]);
    at = y;
  }
  if (at < text.length) out.push([text.slice(at), false]);
  return out;
}

// ---------- an automation ----------
export const REASON_TXT = { timeout: 'time limit', interrupted: 'interrupted', start: 'did not start', verify: 'the check found it not done', 'missing-output': 'a required output is missing', error: 'error' };
/**
 * How an automation is, from its last run (src/core/autostate.js): { tone: ok | err | off | run | wait | note | idle,
 * label (for a tooltip and screen readers), head + why (shown when there is something to say), failed }.
 * `short`: makes an error message readable (helpers.js errShort).
 */
export function autoState(s, short = (x) => x) {
  const st = s.state || {};
  const last = st.last || {};
  const why = short(last.error) || REASON_TXT[last.reason] || '';
  const line = short(st.line) || '';
  const say = (tone, head, text = '', more = {}) => ({ tone, label: head, head, why: text || '', failed: false, ...more });
  const quiet = (tone, label) => ({ tone, label, head: '', why: '', failed: false });
  switch (s.error ? 'invalid' : st.status) {
    case 'invalid':
      return say('err', 'Cannot run', short(s.error) || 'check its settings');
    case 'paused': {
      const [head] = line.split(':');
      return say('err', head || 'Paused after failures', why || line.slice(head.length + 1).trim(), { failed: true });
    }
    case 'failing':
    case 'failed':
      return say('err', 'Last run failed', why, { failed: true });
    case 'disabled':
      return quiet('off', 'Turned off');
    case 'blocked':
      return say('wait', 'Not started', why);
    case 'waiting':
      return say('wait', line || 'Waiting for you');
    case 'running':
      return say('run', /^checking/i.test(line) ? 'Checking the result' : 'Running');
    case 'notes':
      return say('note', 'Check the last run', short(last.note));
    case 'waiting-limit':
    case 'catch-up-pending':
      return say('idle', line || 'Waiting');
    case 'ok':
      return quiet('ok', 'Last run done');
    case 'stopped':
      return quiet('idle', 'Stopped by you');
    default:
      return s.enabled === false ? quiet('off', 'Turned off') : quiet('idle', 'Not run yet');
  }
}
/** "daily at 09:00", "next tomorrow 09:00" – the two halves of an automation's line. */
export function autoWhen(s) {
  if (s.error) return [s.scheduleLabel || ''];
  const next = s.enabled === false ? 'turned off' : s.nextLabel === 'finished' ? 'finished' : s.nextLabel ? `next ${s.nextLabel}` : '';
  return [s.scheduleLabel || '', next].filter(Boolean);
}
