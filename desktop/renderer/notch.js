// 192: the notch overlay's page – JedeNotch's look (~/JedeNotch, Views.swift) on domek's data. Gets { data, layout }
// from main.js (data = zbNotch.summarize of the main window's page; layout = overlayBounds of
// desktop/notch-geometry.js: the box size, the camera) and draws it: a black NotchHugShape (concave top shoulders,
// rounded bottom) that grows down from the top edge on hover, a belt round the camera on a notched Mac, a pill
// elsewhere. A click on a session opens it in the main window. No server calls; the only timer is the 0.22 s animation.
(function () {
  const api = window.zbNotchApi || null;
  const el = document.getElementById('notch');
  const NS = 'http://www.w3.org/2000/svg';
  const SHOULDER = 13; // keep in step with desktop/notch-geometry.js (test/notch.test.js checks hugPath)
  const ANIM_MS = 220;

  /** JedeNotch's state colours. domek → JedeNotch: waiting for you = attention, done (new) = waiting. */
  const COLOR = { attention: '#f0873d', working: '#40ba4f', waiting: '#59a6ff', ended: '#f7524a', idle: '#8c8c8c' };
  const GROUP_STATUS = { waiting: 'attention', working: 'working', unread: 'waiting', done: 'idle' };

  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'style') n.style.cssText = v; // CSSOM – the page's CSP allows no style attributes
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c)));
    return n;
  }
  function s(tag, attrs, ...kids) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
    for (const c of kids) n.append(c);
    return n;
  }

  /** SF Symbol dot.radiowaves.left.and.right, drawn (12 pt in the belt, 11 pt in the pill). */
  const waves = (size, color) => {
    const g = s('svg', { class: 'waves', viewBox: '0 0 22 14', width: String(Math.round(size * 1.5)), height: String(size), 'aria-hidden': 'true' });
    g.style.color = color;
    g.append(
      s('circle', { cx: '11', cy: '7', r: '2.1', fill: 'currentColor' }),
      ...['M7.4 3.4a5 5 0 0 0 0 7.2', 'M4.4 0.9a8.6 8.6 0 0 0 0 12.2', 'M14.6 3.4a5 5 0 0 1 0 7.2', 'M17.6 0.9a8.6 8.6 0 0 1 0 12.2'].map((d) =>
        s('path', { d, fill: 'none', stroke: 'currentColor', 'stroke-width': '1.9', 'stroke-linecap': 'round' }),
      ),
    );
    return g;
  };
  /** SF Symbol eye.slash, drawn. */
  const eyeSlash = () =>
    s(
      'svg',
      { viewBox: '0 0 24 24', width: '14', height: '14', 'aria-hidden': 'true' },
      s('path', { d: 'M2.5 12s3.5-6.2 9.5-6.2 9.5 6.2 9.5 6.2-3.5 6.2-9.5 6.2S2.5 12 2.5 12z', fill: 'none', stroke: 'currentColor', 'stroke-width': '2' }),
      s('circle', { cx: '12', cy: '12', r: '2.8', fill: 'currentColor' }),
      s('path', { d: 'M4 3.5l16 17', stroke: '#000', 'stroke-width': '4.5', 'stroke-linecap': 'round' }),
      s('path', { d: 'M4 3.5l16 17', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round' }),
    );

  /** JedeNotch's NotchHugShape (same as hugPath in desktop/notch-geometry.js). */
  function hugPath(w, ht, top, bottom) {
    const tr = Math.min(top, w / 2);
    const br = Math.min(bottom, w / 2, ht / 2);
    const f = (n) => Math.round(n * 100) / 100;
    return [
      `M0 0`,
      `L${f(w)} 0`,
      `Q${f(w - tr)} 0 ${f(w - tr)} ${f(tr)}`,
      `L${f(w - tr)} ${f(ht - br)}`,
      `Q${f(w - tr)} ${f(ht)} ${f(w - tr - br)} ${f(ht)}`,
      `L${f(tr + br)} ${f(ht)}`,
      `Q${f(tr)} ${f(ht)} ${f(tr)} ${f(ht - br)}`,
      `L${f(tr)} ${f(tr)}`,
      `Q${f(tr)} 0 0 0`,
      'Z',
    ].join(' ');
  }

  /** Headline (the most important state) and counts the JedeNotch way: total live, "attention" = what wants you. */
  function sums(data) {
    const c = data.counts || {};
    const total = (data.rows || []).length + (data.more || 0);
    const needs = (c.waiting || 0) + (c.unread || 0);
    const head = c.waiting ? 'attention' : c.unread ? 'waiting' : c.working ? 'working' : 'idle';
    return { total, needs, head };
  }

  const num = (cls, n) => h('span', { class: `num ${cls}` }, String(n));

  function collapsed(data, lay) {
    const { total, needs, head } = sums(data);
    // a notched Mac: the count beside the camera on the left, what wants you on the right, the camera itself empty
    if (lay.notched)
      return h(
        'div',
        { class: 'belt' },
        h('span', { class: 'side l' }, waves(12, COLOR[head]), num('big', total)),
        h('span', { class: 'cam', style: `width:${lay.notchW}px` }),
        h('span', { class: 'side r' }, needs > 0 ? num('big', needs) : null),
      );
    return h(
      'div',
      { class: 'pill' },
      waves(11, COLOR[head]),
      ...(needs > 0 ? [num('', needs), h('span', { class: 'word' }, 'waiting')] : [num('', total)]),
      h('i', { class: 'dot6', style: `background:${COLOR[head]}`, 'aria-hidden': 'true' }),
    );
  }

  function row(r) {
    const color = COLOR[GROUP_STATUS[r.group] || 'idle'];
    const stop = (fn) => (e) => (e.stopPropagation(), fn());
    return h(
      'div',
      { class: `row ${r.group}`, role: 'button', tabindex: '0', title: `${r.title}\n${r.project} · ${r.agentLabel} · ${r.label}`, onclick: () => api?.open(r.key), onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && api?.open(r.key) },
      h('i', { class: 'dot9', style: `background:${color}`, 'aria-hidden': 'true' }),
      h('span', { class: 'main' }, h('span', { class: 't' }, r.title || r.project), h('span', { class: 's' }, `${r.project} · ${r.agentLabel} · ${r.label}`)),
      h('button', { class: 'btn hide', type: 'button', title: 'Hide until the next status change', onclick: stop(() => api?.dismiss(r.key)) }, eyeSlash()),
      h('button', { class: 'btn go', type: 'button', title: 'Open in domek.sh', onclick: stop(() => api?.open(r.key)) }, '↗'),
    );
  }

  function expanded(data, lay) {
    const { total, needs } = sums(data);
    const rows = data.rows || [];
    const sum = `${total} active` + (needs > 0 ? ` · ${needs} waiting` : '');
    return h(
      'div',
      { class: 'list' },
      // a notch: brand on the left of the camera, ✕ on its right, the summary under the rows
      h(
        'div',
        { class: 'head' },
        h('span', { class: 'brand' }, 'domek.sh'),
        h('span', { class: 'spacer' }),
        lay.notched ? null : h('span', { class: 'sum' }, sum),
        h('button', { class: 'x', type: 'button', title: 'Collapse', onclick: () => api?.collapse() }, '✕'),
      ),
      rows.length ? rows.map(row) : h('div', { class: 'empty' }, 'No active sessions'),
      data.more ? h('div', { class: 'more' }, `+${data.more} more – open domek.sh`) : null,
      lay.notched ? h('div', { class: 'foot' }, sum) : null,
    );
  }

  // ---- the shape: drawn at the size of the box, animated between sizes (top edge glued, grows down) ----
  const svg = s('svg', { class: 'shape', 'aria-hidden': 'true' });
  const path = s('path', { fill: '#000' });
  svg.append(path);
  const box = h('div', { class: 'box' });
  el.replaceChildren(svg, box);
  let cur = null; // { w, h, r } drawn now
  let anim = 0;
  function draw(g) {
    cur = g;
    el.style.width = `${g.w}px`;
    el.style.height = `${g.h}px`;
    svg.setAttribute('width', String(g.w));
    svg.setAttribute('height', String(g.h));
    svg.setAttribute('viewBox', `0 0 ${g.w} ${g.h}`);
    path.setAttribute('d', hugPath(g.w, g.h, SHOULDER, g.r));
  }
  function animateTo(to, grow) {
    cancelAnimationFrame(anim);
    const from = cur;
    if (!from || matchMedia('(prefers-reduced-motion: reduce)').matches) return draw(to);
    if (from.w === to.w && from.h === to.h && from.r === to.r) return draw(to);
    const t0 = performance.now();
    // Core Animation's easeOut (expand) / easeIn (collapse), close enough
    const ease = grow ? (t) => 1 - (1 - t) * (1 - t) : (t) => t * t;
    const step = (now) => {
      const t = Math.min(1, (now - t0) / ANIM_MS);
      const k = ease(t);
      draw({ w: from.w + (to.w - from.w) * k, h: from.h + (to.h - from.h) * k, r: from.r + (to.r - from.r) * k });
      if (t < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }

  /** Draw a state: { data: zbNotch.summarize(...), layout: { expanded, notched, notchW, menuBarH, boxW, boxH, radius } }. */
  let wasExpanded = false;
  function render(st, opts = {}) {
    const data = st?.data || { counts: {}, quiet: true, rows: [], more: 0 };
    const lay = st?.layout || {};
    const target = { w: lay.boxW || 210, h: lay.boxH || 34, r: lay.radius || 18 };
    el.className = `notch${lay.expanded ? ' expanded' : ''}${lay.notched ? ' notched' : ''}`;
    // the content is laid out at the final size and clipped by the box while the shape grows / shrinks
    box.style.width = `${target.w - 2 * SHOULDER}px`;
    box.style.height = `${target.h}px`;
    box.replaceChildren(lay.expanded ? expanded(data, lay) : collapsed(data, lay));
    if (opts.instant) draw(target);
    else animateTo(target, !!lay.expanded && !wasExpanded ? true : !lay.expanded && wasExpanded ? false : true);
    wasExpanded = !!lay.expanded;
  }

  document.documentElement.addEventListener('mouseenter', () => api?.hover(true));
  document.documentElement.addEventListener('mouseleave', () => api?.hover(false));
  api?.onState(render);
  window.zbNotchView = { render, hugPath, COLOR };
})();
