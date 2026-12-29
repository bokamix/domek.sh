// 215: links in the built-in terminal – http(s) addresses open in the browser, paths of existing files in a preview tab,
// a folder of an added project in the Files panel (261 e3).
// What may be a link: viewer.js textLinks; where it is on screen: term-kit.js lineAt / cellRange; whether the file is there
// and may be shown: the server (src/files/linked-files.js), asked through linkedStat – the same as a path in Messages.
import { ctx } from './ctx.js';
import { $, toast } from './helpers.js';

const kit = window.ccsTermKit;
const view = window.zbView;

/** http(s) only: a new browser tab; in the desktop app main.js hands it to the default browser. */
const openWeb = (url) => window.open(url, '_blank', 'noopener,noreferrer');
const sessionOf = (inst) => ({ kind: 'pty', id: inst.id, dir: inst.dir });

/** The places a path from the terminal may mean: as printed; a relative one – from the session's folder, then the project. */
function placesOf(inst, p) {
  if (/^~?\//.test(p)) return [p];
  const root = inst.dir?.replace(/\/+$/, '');
  if (!root) return [];
  const cwd = inst.head?.cwd?.replace(/\/+$/, '');
  return [...(cwd && cwd !== root && cwd.startsWith(`${root}/`) ? [`${cwd}/${p}`] : []), `${root}/${p}`];
}
/** The file a candidate stands for: { start, end, path, st } or null; a Promise while the server has not answered yet. */
function findFile(inst, item) {
  const ls = sessionOf(inst);
  const list = [...(item.path ? [item] : []), ...item.alts].flatMap((c) => placesOf(inst, c.path).map((path) => ({ start: item.start, end: c.end, path })));
  let folder = null; // "/Users/me/My" may be a folder next to "/Users/me/My File.pdf": a file wins
  const from = (i) => {
    for (; i < list.length; i++) {
      const st = ctx.linkedStat(ls, list[i].path);
      if (st instanceof Promise) return st.then((v) => take(i, v) || from(i + 1));
      const hit = take(i, st);
      if (hit) return hit;
    }
    return folder;
  };
  const take = (i, st) => {
    if (!ctx.linkedUsable(ls, list[i].path, st)) return null;
    const hit = { ...list[i], st };
    if (st.kind !== 'folder') return hit;
    folder ||= hit;
    return null;
  };
  return from(0);
}
const openFound = (inst, f) => ctx.openLinkedPath(sessionOf(inst), f.path, f.st);

/** A hyperlink the program itself made (OSC 8): http(s) → the browser, file:// → as a path, anything else is not opened. */
async function openUri(inst, uri) {
  if (/^https?:\/\//i.test(uri)) return openWeb(uri);
  const path = /^file:/i.test(uri) ? view.fileUrlPath(uri, view.softPath) : null;
  if (!path) return toast('This kind of link does not open from here', 'info');
  const f = await findFile(inst, { start: 0, end: 0, path, alts: [] });
  if (f) openFound(inst, f);
  else toast('✗ this file or folder is not available', 'err');
}
/** xterm's linkHandler. Its own one asks with confirm() and opens an empty window first – the desktop app refuses that. */
export const oscLinks = (inst, el) => ({
  allowNonHttpProtocols: true, // file:// too; what opens is decided in openUri
  activate: (_e, uri) => openUri(inst, uri),
  hover: (_e, uri) => (el.title = uri),
  leave: () => (el.title = ''),
});

/** The links on a row: [{ start, end, open, title }] known now, and a Promise of all of them when files are still checked. */
function linksOn(inst, line, y) {
  const on = (a, b) => line.at[a]?.[1] <= y && line.at[b - 1]?.[1] >= y;
  const items = view.textLinks(line.text).filter((l) => on(l.start, Math.max(l.end, ...(l.alts || []).map((x) => x.end))));
  const got = items.map((l) => (l.url ? { ...l } : findFile(inst, l)));
  const tidy = (list) => {
    let end = -1;
    return list
      .filter((l) => l && !(l instanceof Promise) && l.start >= end && (end = l.end) && on(l.start, l.end))
      .map((l) => ({ start: l.start, end: l.end, title: l.url || l.path, open: () => (l.url ? openWeb(l.url) : openFound(inst, l)) }));
  };
  return { now: tidy(got), later: got.some((g) => g instanceof Promise) ? Promise.all(got).then(tidy) : null };
}
export function registerTermLinks(t, inst, el) {
  if (!t.registerLinkProvider) return;
  let asked = 0;
  t.registerLinkProvider({
    provideLinks(y, cb) {
      const me = ++asked;
      const line = kit.lineAt(t.buffer.active, y);
      if (!line?.text) return cb(undefined);
      const give = (list) =>
        cb(
          list.length
            ? list.map((l) => ({
                range: kit.cellRange(line, l.start, l.end),
                text: line.text.slice(l.start, l.end),
                activate: l.open,
                hover: () => (el.title = l.title),
                leave: () => (el.title = ''),
              }))
            : undefined,
        );
      const { now, later } = linksOn(inst, line, y);
      give(now);
      // the answer of the server: only while the pointer is still on this row (xterm keeps one row's links)
      later?.then((all) => me === asked && all.length > now.length && give(all));
    },
  });
}

// ----- touch: a tap on a link (xterm follows only the mouse, and the terminal's touch scroll keeps clicks away from it) -----
/** The target of the hyperlink (OSC 8) in a cell; xterm has no public way to read it – without it only text links work. */
const oscAt = (t, x, y) => {
  const id = t.buffer.active.getLine(y - 1)?.getCell(x - 1)?.extended?.urlId;
  return (id && t._core?._oscLinkService?.getLinkData?.(id)?.uri) || null;
};
async function tapAt(inst, cx, cy) {
  const t = inst.t;
  const box = inst.el?.querySelector('.xterm-screen')?.getBoundingClientRect();
  if (!box?.width || cx < box.left || cx > box.right || cy < box.top || cy > box.bottom) return;
  const x = Math.min(t.cols, Math.floor(((cx - box.left) / box.width) * t.cols) + 1);
  const y = t.buffer.active.viewportY + Math.min(t.rows, Math.floor(((cy - box.top) / box.height) * t.rows) + 1);
  const uri = oscAt(t, x, y);
  if (uri) return openUri(inst, uri);
  const line = kit.lineAt(t.buffer.active, y);
  if (!line?.text) return;
  // a finger is wider than a letter: two cells to the sides count too
  const under = (list) =>
    list.find((l) => {
      const r = kit.cellRange(line, l.start, l.end);
      const p = y * t.cols + x;
      return p >= r.start.y * t.cols + r.start.x - 2 && p <= r.end.y * t.cols + r.end.x + 2;
    });
  const { now, later } = linksOn(inst, line, y);
  const hit = under(now) || under((await later) || []); // an address opens at once: the browser allows a new tab only within the tap
  hit?.open();
}
let tap = null;
// on the document: before the terminal's own touch handlers, which stop these events (terminal-touch.js)
document.addEventListener(
  'touchstart',
  (e) => {
    const p = e.touches[0];
    const el = e.touches.length === 1 && ctx.touchUI?.() && e.target.closest?.('.term-inst');
    tap = el && $('termBody').contains(el) ? { x: p.clientX, y: p.clientY, at: e.timeStamp } : null;
  },
  { capture: true, passive: true },
);
document.addEventListener(
  'touchmove',
  (e) => {
    const p = e.touches[0];
    if (tap && Math.hypot(p.clientX - tap.x, p.clientY - tap.y) > 8) tap = null;
  },
  { capture: true, passive: true },
);
document.addEventListener(
  'touchend',
  (e) => {
    const p = tap;
    tap = null;
    if (p && e.timeStamp - p.at < 600 && ctx.term?.t) tapAt(ctx.term, p.x, p.y);
  },
  { capture: true, passive: true },
);
