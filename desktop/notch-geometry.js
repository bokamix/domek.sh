// 192: where the notch overlay sits and how big it is – pure geometry from an Electron display ({ bounds, workArea,
// internal }). The sizes are JedeNotch's (~/JedeNotch, App.swift layout() + Views.swift): a belt flanking the camera
// on a notched Mac, a 210 × 34 pill on any other screen, a 380-wide box growing down from the top edge when expanded.
//
// Electron has no NSScreen.safeAreaInsets / auxiliaryTop*Area (what JedeNotch measures the camera with), so:
// - notch = a built-in display whose panel is taller than 16:10 – every notched MacBook (1512 × 982, 1728 × 1117,
//   1470 × 956, 1710 × 1107 … at any scaling) is 16:10 plus the notch strip, so height − width / 1.6 is the notch's
//   height in points (~37). A plain MacBook (1440 × 900, 1280 × 800) gives 0. This holds with the menu bar hidden
//   automatically too. A menu bar taller than 30 pt on the built-in display (workArea.y − bounds.y) also says "notch".
// - the camera's width is not reported: ~5.1 × its height (190 pt at 37 pt), JedeNotch's fallback is 180.

/** Room on each side of the camera in the collapsed belt (JedeNotch's notchFlankWidth). */
export const FLANK_W = 84;
/** The concave top shoulders: the box's top edge is wider than its body by this on each side (bodyInset). */
export const SHOULDER = 13;
/** No notch: a compact pill against the top edge. */
export const PILL_W = 210;
export const PILL_H = 34;
/** Expanded: 40 header + 44 per row (at least one) + 14 bottom. */
export const EXPANDED_W = 380;
export const HEAD_H = 40;
export const ROW_H = 44;
export const FOOT_H = 14;
/** "+N more" under the rows (JedeNotch shows 7 rows and nothing more). */
export const MORE_H = 22;
/** Notched Mac, expanded: the summary line under the rows (the camera hides the header's middle). */
export const SUM_H = 16;
/** Bottom corner radius: collapsed / expanded. */
export const RADIUS = 18;
export const RADIUS_EXPANDED = 22;
/** A notched panel's camera: width ≈ this × its height. */
export const NOTCH_RATIO = 190 / 37;
export const NOTCH_W = 190;

/** Is there a camera cutout on this display: { notched, menuBarH (= the notch's height on a notched one), notchW }. */
export function detectNotch(display) {
  const b = display?.bounds || { x: 0, y: 0, width: 0, height: 0 };
  const wa = display?.workArea || b;
  const bar = Math.max(0, Math.round(wa.y - b.y));
  const internal = display?.internal !== false;
  const extra = b.width > 0 ? b.height - b.width / 1.6 : 0;
  const byShape = internal && extra >= 28 && extra <= 60;
  const byBar = internal && bar >= 30;
  const notched = byShape || byBar;
  if (!notched) return { notched: false, menuBarH: bar || 24, notchW: 0 };
  const notchH = byBar ? bar : Math.round(extra);
  const notchW = Math.max(150, Math.min(260, Math.round(notchH * NOTCH_RATIO)));
  return { notched: true, menuBarH: notchH, notchW };
}

/** The display to sit on: a notched one first (the built-in screen), else the primary one. */
export function pickDisplay(displays, primary) {
  const list = Array.isArray(displays) ? displays : [];
  return list.find((d) => detectNotch(d).notched) || primary || list[0] || null;
}

/**
 * The overlay window's bounds – always glued to the top edge of the display (bounds.y, never workArea.y: the overlay
 * sits ON the menu bar, round the camera) and centred on it.
 * @param display  an Electron display
 * @param o  { expanded, rows (shown), more (hidden rows) }
 * @returns {{ x, y, width, height, radius, visible, notched, notchW, menuBarH }}
 */
export function overlayBounds(display, o = {}) {
  const { notched, menuBarH, notchW } = detectNotch(display);
  const b = display?.bounds || { x: 0, y: 0, width: 1440, height: 900 };
  const rows = Math.max(0, Math.floor(o.rows || 0));
  let width;
  let height;
  let radius = RADIUS;
  if (o.expanded) {
    width = EXPANDED_W;
    // a notch: the camera covers the middle of the header, so "N active · M waiting" goes to a line at the bottom
    height = HEAD_H + Math.max(rows, 1) * ROW_H + FOOT_H + (o.more ? MORE_H : 0) + (notched ? SUM_H : 0);
    radius = RADIUS_EXPANDED;
  } else if (notched) {
    // a belt flanking the camera at menu-bar level: wider, not taller
    width = notchW + 2 * FLANK_W;
    height = menuBarH;
  } else {
    width = PILL_W;
    height = PILL_H;
  }
  const x = Math.round(b.x + (b.width - width) / 2);
  return { x, y: b.y, width: Math.round(width), height: Math.round(height), radius, visible: true, notched, notchW, menuBarH };
}

/**
 * JedeNotch's "hide until the next status change" (the eye-slash button): rows whose key was hidden in the same group
 * leave the list and the counts; a hidden key whose row is back in another group is forgotten (a row that is gone
 * keeps its mark – a brief absence must not bring it back). Decides the window's height, hence here.
 * @param {Map<string,string>} hidden  key → group it was hidden in (pruned in place)
 */
export function withoutHidden(data, hidden) {
  if (!hidden.size) return data;
  for (const r of data.rows) if (hidden.has(r.key) && hidden.get(r.key) !== r.group) hidden.delete(r.key);
  const counts = { ...data.counts };
  const rows = data.rows.filter((r) => {
    if (hidden.get(r.key) !== r.group) return true;
    if (r.group in counts) counts[r.group] = Math.max(0, counts[r.group] - 1);
    return false;
  });
  return { ...data, counts, rows, quiet: counts.working + counts.waiting + counts.unread === 0 };
}

/**
 * JedeNotch's NotchHugShape as an SVG path: a full-width top edge, concave shoulders (quadratic, control point at the
 * corner) flaring in to the body, a body inset by `top` on each side, convex bottom corners of `bottom`.
 */
export function hugPath(w, h, top = SHOULDER, bottom = RADIUS) {
  const tr = Math.min(top, w / 2);
  const br = Math.min(bottom, w / 2, h / 2);
  const f = (n) => Math.round(n * 100) / 100;
  return [
    `M0 0`,
    `L${f(w)} 0`,
    `Q${f(w - tr)} 0 ${f(w - tr)} ${f(tr)}`,
    `L${f(w - tr)} ${f(h - br)}`,
    `Q${f(w - tr)} ${f(h)} ${f(w - tr - br)} ${f(h)}`,
    `L${f(tr + br)} ${f(h)}`,
    `Q${f(tr)} ${f(h)} ${f(tr)} ${f(h - br)}`,
    `L${f(tr)} ${f(tr)}`,
    `Q${f(tr)} 0 0 0`,
    'Z',
  ].join(' ');
}
