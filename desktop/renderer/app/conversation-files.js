// Chat attachments, linked files & image lightbox, chat input/send/queue, viewport keyboard layout, and dictation wiring.
import { ctx } from './ctx.js';
import { $, I, fill, h, mark, offline, toast } from './helpers.js';
import { startInsert } from './start-input.js';
import { extViaTerminal } from './conversation.js';

const kit = window.ccsTermKit;

// ----- chat attachments (022 e3): 📎 / drop / paste → uploaded at once into .domek/uploads/<chat>/ -----
export const ATT_MAX = 10;
export const ATT_BYTES = 25 * 1024 * 1024;
/** Attachments in a bubble: images as thumbnails, other files as a chip; a click opens the preview tab. */
export function attNodes(dir, list) {
  return h(
    'div',
    { class: 'att-row' },
    list.map((f) => {
      const kind = f.kind && f.kind !== 'file' ? f.kind : ctx.fileKindOf(f.name || f.path || '');
      const open = dir && f.path ? () => ctx.openFileTab(dir, f.path) : null;
      if (kind === 'image' && dir && f.path) return h('button', { class: 'att-img', type: 'button', title: f.name, onclick: open }, ctx.thumbNode({ dir, path: f.path }, f.name, 'att-thumb'));
      return h('button', { class: 'att-chip', type: 'button', title: f.name, disabled: !open, onclick: open }, ctx.kindIc(kind), h('span', { class: 'att-name' }, f.name), f.size != null ? h('span', { class: 'att-size' }, ctx.fmtSize(f.size)) : null);
    }),
  );
}
// ----- 138: files an agent linked in Messages (file:// links, absolute / ~/ paths – also outside the project) -----
// The server serves such a file only when its path was linked in an agent message of the session (ls: { kind:
// 'chat' | 'ext' | 'pty', dir, id, agent? }), see src/linked-files.js. A link opens the preview tab; images and SVG
// also get thumbnails under the message, a tap = full screen with zoom (lightbox).
// 215: the same calls serve the paths in a terminal (app/term-links.js). A file of the project opens as a plain project
// file. 261 e3: a folder of an added project opens in the Files panel (`at`: where it is, told by the server); any other
// one is shown in Finder, only where there is one.
const LINK_IMG = /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
const lsKey = (ls) => [ls.kind, ls.dir || '', ls.agent || '', ls.id].join('|');
const linkSt = new Map(); // `<session>|<path>` → { ok, kind, size } / { ok: false, error } (or its Promise)
/** The project-relative name of an absolute path in the session's project, or null. */
const relIn = (ls, p) => {
  const root = ls.dir ? `${ls.dir.replace(/\/+$/, '')}/` : null;
  return root && p.startsWith(root) && p.length > root.length ? p.slice(root.length) : null;
};
export function linkedStat(ls, p) {
  const k = `${lsKey(ls)}|${p}`;
  if (linkSt.has(k)) return linkSt.get(k);
  const pr = Promise.resolve()
    .then(() => (window.ccs.linkedFile ? window.ccs.linkedFile(ls, p, { head: true }) : { ok: false, error: 'not supported here' }))
    .catch((e) => ({ ok: false, error: e.message }))
    .then(async (r) => {
      // "monkey.js": the list of sensitive names is for files outside the project – inside it the Files panel's rules hold
      const rel = !r?.ok && /sensitive/.test(r?.error || '') ? relIn(ls, p) : null;
      const f = rel ? await window.ccs.readFile(ls.dir, rel).catch(() => null) : null;
      const d = rel && f?.error === 'is a folder' ? await window.ccs.listDir(ls.dir, rel).catch(() => null) : null;
      const v = f?.ok ? { ok: true, kind: f.kind, size: f.size, project: true } : d?.ok ? { ok: true, kind: 'folder', at: { dir: ls.dir, rel: d.rel } } : r?.ok ? { ok: true, kind: r.kind, size: r.size, at: r.at } : { ok: false, error: r?.error || 'not available' };
      linkSt.set(k, v);
      // the agent may still write it; a folder's project may be added or removed
      if (!v.ok || v.kind === 'folder') setTimeout(() => linkSt.get(k) === v && linkSt.delete(k), 15000);
      return v;
    });
  linkSt.set(k, pr);
  return pr;
}
const whenSt = (v, fn) => (v instanceof Promise ? v.then(fn) : fn(v));
function linkedImgSrc(ls, p) {
  const key = `l:${lsKey(ls)}|${p}`;
  if (ctx.thumbs.has(key)) return ctx.thumbs.get(key);
  if (window.ccs.linkedUrl) {
    const u = window.ccs.linkedUrl(ls, p);
    ctx.thumbs.set(key, u);
    return u;
  }
  const pr = (window.ccs.linkedData ? window.ccs.linkedData(ls, p).then((r) => (r?.ok ? r.url : null)) : Promise.resolve(null)).catch(() => null).then((s) => (ctx.thumbs.set(key, s), s));
  ctx.thumbs.set(key, pr);
  return pr;
}
const openLinkedTab = (ls, p) => ctx.openFresh({ type: 'file', dir: ls.dir || ctx.state.dir || '', path: p, linked: ls, title: p.split('/').pop() });
/** A folder is a link only where it can be shown: the Files panel (one of an added project), else Finder – the desktop app,
 * or a browser on the server's computer with an older answer. at === null: in a project, but not shown there (.git, a link out). */
export function linkedUsable(ls, p, st) {
  if (!st?.ok || st.kind !== 'folder') return !!st?.ok;
  if (st.at) return ctx.canShowFolder(st.at.dir);
  return st.at !== null && ((!ctx.state.web && !!window.ccs.linkedReveal) || (relIn(ls, p) != null && ctx.canReveal()));
}
const NO_FOLDER = 'this folder is not in a project added here';
/** 215: opens what a path points to: a project file as such (HTML / SVG keep the richer linked preview), a folder in the Files panel or Finder. */
export function openLinkedPath(ls, p, st) {
  const rel = relIn(ls, p);
  if (st?.kind === 'folder' && !linkedUsable(ls, p, st)) return toast(`✗ ${NO_FOLDER}`, 'err');
  if (st?.kind === 'folder' && st.at) return ctx.showFolder(st.at.dir, st.at.rel);
  if (st?.kind === 'folder') return rel != null && ctx.canReveal() ? ctx.fileAction(window.ccs.revealFile, ls.dir, rel) : ctx.fileAction(window.ccs.linkedReveal, ls, p);
  if (rel != null && (st?.project || (st?.ok && st.kind !== 'html' && st.kind !== 'svg'))) return ctx.openFileTab(ls.dir, rel);
  return openLinkedTab(ls, p);
}
/** A link to a local file in a message: opens the preview tab; greyed out with the reason when it is not available. */
export function linkedLink(ls, x) {
  const label = x.t === 'code' ? h('code', {}, x.text) : x.text;
  // a path in a code span or bare in the text (e.g. "/api/users.json" in prose) is a link only once the file is there
  const bare = x.t === 'code' || x.bare || x.text === x.path || /^file:/i.test(x.text);
  if (!ls && x.raw) return h('span', {}, x.raw);
  if (!ls && (x.bare || x.text === x.path)) return h('span', {}, x.text);
  if (!ls) return x.t === 'code' ? label : h('span', { class: 'md-flink off', title: x.path }, x.text);
  const btn = h('button', { type: 'button', class: `md-flink${x.t === 'code' ? ' code' : ''}`, title: x.path, 'data-path': x.path, onclick: () => whenSt(linkedStat(ls, x.path), (st) => openLinkedPath(ls, x.path, st)) }, label);
  if (x.soft || (bare && !/^file:/i.test(x.text))) {
    const plain = x.t === 'code' ? h('code', {}, x.text) : h('span', {}, x.raw || x.text);
    const st = linkedStat(ls, x.path);
    if (!(st instanceof Promise)) return linkedUsable(ls, x.path, st) ? btn : plain;
    st.then((v) => linkedUsable(ls, x.path, v) && plain.isConnected && plain.replaceWith(btn));
    return plain;
  }
  whenSt(linkedStat(ls, x.path), (st) => {
    if (st && !linkedUsable(ls, x.path, st)) {
      btn.classList.add('missing');
      btn.title = `${x.path} – ${st.ok ? NO_FOLDER : /no such file/.test(st.error) ? 'file not found' : st.error}`;
    }
  });
  return btn;
}
/** Thumbnails of the images / SVGs a message links to (at most 4, then "+N"); a tap → full screen. */
export function linkedThumbs(ls, text) {
  const imgs = window.zbView.linkedPaths(text).filter((p) => LINK_IMG.test(p));
  if (!imgs.length) return null;
  const MAX = 4;
  const row = h('div', { class: 'lthumbs' });
  imgs.slice(0, MAX).forEach((p, i) => {
    const name = p.split('/').pop();
    const box = h('button', { type: 'button', class: 'lthumb', title: name, 'aria-label': `View ${name}`, 'data-path': p, onclick: () => lightbox(ls, imgs, i) }, ctx.kindIc('image'));
    whenSt(linkedStat(ls, p), (st) => {
      if (st && (!st.ok || st.project || st.kind === 'folder')) {
        // no tile for a missing file (its link in the text is greyed out with the reason)
        box.remove();
        if (!row.querySelector('.lthumb:not(.more)')) row.remove();
        return;
      }
      whenSt(linkedImgSrc(ls, p), (u) => u && fill(box, h('img', { src: u, alt: name, loading: 'lazy', onerror: () => fill(box, ctx.kindIc('image')) })));
    });
    row.append(box);
  });
  if (imgs.length > MAX) row.append(h('button', { type: 'button', class: 'lthumb more', 'aria-label': `${imgs.length - MAX} more images`, onclick: () => lightbox(ls, imgs, MAX) }, `+${imgs.length - MAX}`));
  return row.querySelector('.lthumb:not(.more)') ? row : null;
}
/** Full-screen image viewer: pinch / wheel / double tap to zoom, drag to pan, swipe or ‹ › between the images. */
let lb = null;
function closeLightbox() {
  if (!lb) return;
  document.removeEventListener('keydown', lb.key, true);
  lb.root.remove();
  lb.opener?.focus?.({ preventScroll: true });
  lb = null;
}
function lightbox(ls, list, idx) {
  const opener = document.activeElement;
  closeLightbox();
  let i = idx;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  const img = h('img', { class: 'lb-img', alt: '', draggable: 'false' });
  const stage = h('div', { class: 'lb-stage checker' }, img);
  const name = h('span', { class: 'lb-name' });
  const count = h('span', { class: 'lb-count' });
  const apply = () => {
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    root.classList.toggle('zoomed', scale > 1.01);
  };
  const zoomTo = (s, cx, cy) => {
    s = Math.min(8, Math.max(1, s));
    const r = stage.getBoundingClientRect();
    const px = (cx ?? r.left + r.width / 2) - r.left - r.width / 2;
    const py = (cy ?? r.top + r.height / 2) - r.top - r.height / 2;
    tx = px - (px - tx) * (s / scale);
    ty = py - (py - ty) * (s / scale);
    scale = s;
    if (scale === 1) tx = ty = 0;
    apply();
  };
  const go = (d) => {
    const j = i + d;
    if (j >= 0 && j < list.length) {
      i = j;
      show();
    }
  };
  const prev = h('button', { type: 'button', class: 'lb-nav lb-prev', 'aria-label': 'Previous image', onclick: () => go(-1) }, '‹');
  const next = h('button', { type: 'button', class: 'lb-nav lb-next', 'aria-label': 'Next image', onclick: () => go(1) }, '›');
  // the bar is one line: name + counter, then the actions, × always last. A phone (≤ 600 px) hides the wide
  // actions (.lb-wide) – zoom is pinch / double tap there, the rest is in the ⋯ menu (.lb-more)
  const actBtn = (label, fn, extra = {}) => h('button', { type: 'button', class: 'btn ghost small lb-wide', onclick: fn, ...extra }, label);
  const moreItems = () => [
    ['Zoom in', () => zoomTo(scale * 1.5)],
    ['Zoom out', () => zoomTo(scale / 1.5)],
    ['Copy path', () => ctx.copyStr(list[i])],
    window.ccs.linkedDownload ? ['Download', () => ctx.fileAction(window.ccs.linkedDownload, ls, list[i])] : null,
    ['Open in a tab', () => (closeLightbox(), openLinkedTab(ls, list[i]))],
  ].filter(Boolean);
  const bar = h(
    'div',
    { class: 'lb-bar' },
    h('div', { class: 'lb-title' }, name, count),
    actBtn('−', () => zoomTo(scale / 1.5), { 'aria-label': 'Zoom out', title: 'Zoom out' }),
    actBtn('+', () => zoomTo(scale * 1.5), { 'aria-label': 'Zoom in', title: 'Zoom in' }),
    actBtn('Copy path', (e) => ctx.copyStr(list[i], e.currentTarget)),
    window.ccs.linkedDownload ? actBtn('Download', () => ctx.fileAction(window.ccs.linkedDownload, ls, list[i])) : null,
    actBtn('Open', () => (closeLightbox(), openLinkedTab(ls, list[i])), { title: 'Open in a tab' }),
    h('button', { type: 'button', class: 'btn ghost small lb-more', title: 'More', 'aria-label': 'More', 'aria-haspopup': 'menu', onclick: (e) => ctx.ctxMenu(e, moreItems(), { below: true }) }, I('more')),
    h('button', { type: 'button', class: 'btn ghost small lb-close', onclick: closeLightbox, 'aria-label': 'Close', title: 'Close (Esc)' }, '✕'),
  );
  const root = h('div', { class: 'lightbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Image preview' }, bar, stage, list.length > 1 ? [prev, next] : null);
  function show() {
    const p = list[i];
    scale = 1;
    tx = ty = 0;
    apply();
    fill(name, p.split('/').pop());
    name.title = p;
    fill(count, list.length > 1 ? `${i + 1} / ${list.length}` : '');
    img.removeAttribute('src');
    img.alt = p.split('/').pop();
    whenSt(linkedImgSrc(ls, p), (u) => list[i] === p && (u ? (img.src = u) : toast('no preview for this file', 'err')));
    prev.disabled = i === 0;
    next.disabled = i === list.length - 1;
  }
  // one pointer: pan (zoomed) or swipe (fit); two: pinch; a double tap / double click: 2.5× ↔ fit; the wheel: zoom
  const pts = new Map();
  let pinch = null;
  let start = null;
  let lastTap = 0;
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture?.(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: scale };
      start = null;
    } else if (pts.size === 1) start = { x: e.clientX, y: e.clientY, tx, ty };
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pts.size === 2) {
      const [a, b] = [...pts.values()];
      zoomTo((pinch.s * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.d, (a.x + b.x) / 2, (a.y + b.y) / 2);
    } else if (start && scale > 1.01) {
      tx = start.tx + e.clientX - start.x;
      ty = start.ty + e.clientY - start.y;
      apply();
    }
  });
  const up = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = null;
    if (!start || pts.size) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (scale <= 1.01 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1);
    else if (Math.abs(dx) < 8 && Math.abs(dy) < 8) {
      const now = Date.now();
      if (now - lastTap < 320) {
        zoomTo(scale > 1.01 ? 1 : 2.5, e.clientX, e.clientY);
        lastTap = 0;
      } else lastTap = now;
    }
    start = null;
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  stage.addEventListener('wheel', (e) => (e.preventDefault(), zoomTo(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY)), { passive: false });
  lb = {
    root,
    opener,
    key: (e) => {
      if (document.querySelector('.ctx-menu:not(.leaving)')) return; // the ⋯ menu takes its own keys (Esc closes it first)
      if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), closeLightbox());
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'ArrowRight') go(1);
    },
  };
  document.addEventListener('keydown', lb.key, true);
  document.body.append(root);
  show();
  root.querySelector('.lb-close').focus({ preventScroll: true });
}
/** The tray above the message field: picked files with progress, × removes one before Send. */
export function renderAtt() {
  const C = ctx.chatV;
  const list = C.att || [];
  const tray = $('chatAtt');
  $('chatAttach').disabled = !C.id || !!C.ext;
  $('chatAttach').title = C.ext ? 'Attachments work once this session is continued here – send a text first' : 'Attach files (or drop / paste them here) – max 10 files, 25 MB each';
  tray.classList.toggle('hidden', !list.length);
  fill(
    tray,
    list.map((a) =>
      h(
        'div',
        { class: `att-item${a.error ? ' err' : a.path ? ' done' : ' up'}`, title: a.error || a.name },
        a.local ? h('span', { class: 'att-thumb' }, h('img', { src: a.local, alt: '' })) : a.path && a.kind === 'image' ? ctx.thumbNode({ dir: C.dir, path: a.path }, a.name, 'att-thumb') : h('span', { class: 'att-thumb' }, ctx.kindIc(a.kind)),
        h('span', { class: 'att-txt' }, h('span', { class: 'att-name' }, a.name), h('span', { class: 'att-size' }, a.error ? mark('error', a.error) : a.path ? ctx.fmtSize(a.size) : `${Math.round((a.progress || 0) * 100)}%`)),
        a.path || a.error ? null : h('span', { class: 'att-bar' }, h('i')),
        h('button', { class: 'x att-del', type: 'button', title: 'Remove', 'aria-label': `Remove ${a.name}`, onclick: () => ((C.att = C.att.filter((x) => x !== a)), renderAtt()) }, I('close')),
      ),
    ),
  );
  // the progress bars: CSSOM width (style attributes are not allowed by the CSP)
  tray.querySelectorAll('.att-item.up .att-bar i').forEach((el, i) => (el.style.width = `${Math.round((list.filter((a) => !a.path && !a.error)[i]?.progress || 0) * 100)}%`));
}
/** Upload one file to the chat or to a task: web → XHR with progress; desktop → the bytes over IPC. */
export async function uploadOne(kind, dir, ref, file, onProgress) {
  if (window.ccs.uploadFile) return window.ccs.uploadFile(kind, dir, ref, file, onProgress);
  const bytes = new Uint8Array(await file.arrayBuffer());
  onProgress?.(0.5);
  if (kind === 'term') return (window.ccs.termFileData || window.ccs.termImageData)(dir, ref, file.name, bytes);
  return kind === 'task' ? window.ccs.taskFileData(dir, ref, file.name, bytes) : window.ccs.attachData(dir, ref, file.name, bytes);
}
export const readDataUrl = (file) => new Promise((ok) => {
  const fr = new FileReader();
  fr.onload = () => ok(String(fr.result));
  fr.onerror = () => ok(null);
  fr.readAsDataURL(file);
});
async function addAttachments(files) {
  const C = ctx.chatV;
  if (!files.length) return;
  if (!C.id || C.ext) return toast(C.ext ? 'attachments work once this session is continued here – send a text first' : 'no chat yet', 'info');
  C.att ||= [];
  const room = ATT_MAX - C.att.length;
  if (files.length > room) toast(`at most ${ATT_MAX} files per message – ${room > 0 ? `${files.length - room} not added` : 'remove some first'}`, 'err');
  for (const file of files.slice(0, Math.max(0, room))) {
    const a = { key: `${Date.now()}:${Math.random()}`, name: file.name || 'file', size: file.size, kind: ctx.fileKindOf(file.name || ''), progress: 0, path: null, error: null, local: null };
    C.att.push(a);
    if (file.size > ATT_BYTES) {
      a.error = `too large (max 25 MB, this one ${ctx.fmtSize(file.size)})`;
      continue;
    }
    if (a.kind === 'image' && file.size < 8 * 1024 * 1024) readDataUrl(file).then((u) => ((a.local = u), ctx.chatV === C && renderAtt()));
    uploadOne('chat', C.dir, C.id, file, (p) => ((a.progress = p), ctx.chatV === C && renderAtt()))
      .then((r) => {
        if (r?.ok && r.files?.[0]) Object.assign(a, { path: r.files[0].path, name: r.files[0].name, size: r.files[0].size, kind: r.files[0].kind });
        else a.error = r?.error || 'not uploaded';
      })
      .catch((e) => (a.error = e.message))
      .finally(() => ctx.chatV === C && renderAtt());
  }
  renderAtt();
}
/** 📎: desktop – the native dialog (files copied by the main process); web / phone – the file input. */
async function pickAttachments() {
  const C = ctx.chatV;
  if (!C.id || C.ext) return;
  if (ctx.state.web || !window.ccs.pickAttachments) return $('chatFile').click();
  const room = ATT_MAX - (C.att || []).length;
  if (room <= 0) return toast(`at most ${ATT_MAX} files per message`, 'err');
  const r = await window.ccs.pickAttachments(C.dir, C.id);
  if (r?.error) toast(`✗ ${r.error}`, 'err');
  C.att ||= [];
  for (const f of (r?.files || []).slice(0, room)) C.att.push({ key: f.path, name: f.name, size: f.size, kind: f.kind, path: f.path, progress: 1 });
  if ((r?.files || []).length > room) toast(`at most ${ATT_MAX} files per message`, 'err');
  if (ctx.chatV === C) renderAtt();
}
$('chatAttach').addEventListener('click', () => pickAttachments());
$('chatFile').addEventListener('change', (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = ''; // the same file can be picked again
  addAttachments(files);
});
$('chatInput').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return; // text: pasted as usual
  e.preventDefault();
  addAttachments(files);
});
{
  const chatEl = $('chat');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  chatEl.addEventListener('dragover', (e) => {
    if (!hasFiles(e) || !ctx.chatV.id || ctx.chatV.ext) return;
    e.preventDefault();
    chatEl.classList.add('drop');
  });
  chatEl.addEventListener('dragleave', (e) => !chatEl.contains(e.relatedTarget) && chatEl.classList.remove('drop'));
  chatEl.addEventListener('drop', (e) => {
    chatEl.classList.remove('drop');
    if (!hasFiles(e)) return;
    e.preventDefault();
    addAttachments([...e.dataTransfer.files]);
  });
}
export function renderChatQueue() {
  const box = $('chatQueue');
  if (!box) return;
  if (!ctx.chatV.queued) return void box.classList.add('hidden');
  box.classList.remove('hidden');
  fill(
    box,
    h('span', { class: 'cq-lbl' }, 'Queued:'),
    h('span', { class: 'cq-txt' }, ctx.chatV.queued.slice(0, 120)),
    h('button', { type: 'button', class: 'btn ghost tiny', onclick: () => {
      const q = ctx.chatV.queued;
      ctx.setQueued(ctx.chatV, null);
      renderChatQueue();
      if (q && !$('chatInput').value) {
        $('chatInput').value = q;
        autoGrow();
        $('chatInput').focus();
      }
    } }, 'Edit'),
    h('button', { type: 'button', class: 'x', 'aria-label': 'Cancel queued message', onclick: () => (ctx.setQueued(ctx.chatV, null), renderChatQueue()) }, I('close', 13)),
  );
}
export async function chatSendNow(overrideText = null) {
  const input = $('chatInput');
  const text = overrideText != null ? String(overrideText).trim() : input.value.trim();
  const C = ctx.chatV; // the window may change while this waits – everything below is about this chat
  const att = C.att || [];
  if (att.some((a) => !a.path && !a.error)) return toast('wait until the files are uploaded', 'info');
  const ready = att.filter((a) => a.path);
  // Queue follow-up message while busy (non-external chat)
  // 153: offline too – it goes out when the connection is back (chatFlushQueue on reconnect)
  if (!overrideText && (C.busy || (offline() && !C.queued)) && !C.ext && text && !ready.length) {
    ctx.setQueued(C, text); // 146 e2: kept over a reload, sent also when this chat is not on screen (chatFlushQueue)
    ctx.promptHist.push(text);
    input.value = '';
    ctx.draftStore.del(ctx.tabs.active);
    autoGrow();
    renderChatQueue();
    return;
  }
  // an external session's own work (in its terminal) does not block: it is taken over here first (036 e2)
  if ((!text && !ready.length) || (!C.id && !C.ext) || (C.busy && !C.ext) || C.sending || C.pending != null) return;
  if (C.ext && extViaTerminal(C.ext.agent)) return; // 240: goes on only in a terminal (Continue in Terminal) – no field
  if (C.ext && C.info?.active && !C.takeover) {
    // open in a terminal outside domek.sh: the confirmation first – the text stays in the field
    C.confirm = true;
    return ctx.renderChat();
  }
  if (text) ctx.promptHist.push(text);
  ctx.draftStore.del(ctx.tabs.active);
  // at once: the message as a bubble and the waiting dots – the server answers the Send, then the poll follows
  clearTimeout(C.timer);
  C.gen++; // a poll already on its way must not report "idle" over this
  C.sending = true;
  C.pending = text;
  C.pendingAtt = ready.map(({ name, path, size, kind }) => ({ name, path, size, kind }));
  C.att = [];
  C.justSent = true;
  const raw = overrideText != null ? overrideText : input.value;
  if (overrideText == null) {
    input.value = '';
    autoGrow();
  }
  ctx.renderChat();
  let ref = null; // for the message log, when the server did not hear of it
  try {
    const ext = C.ext;
    // 146 e2: the message's id – the same text sent again after a failure keeps it, so a message the server took
    // while its answer got lost (a dead connection, a blocked server) is not sent a second time
    const was = C.retry || ctx.chatRetry(C.dir, C.id);
    const mid = was && was.text === text ? was.mid : window.zbMsgOut.newId();
    C.retry = { text, mid };
    const kind = C.ext ? 'external' : 'chat';
    ref = { id: mid, text: text || `[${ready.map((a) => a.name).join(', ')}]`, kind: 'chat', via: kind, dir: C.dir, runId: C.id || null, agent: ext?.agent || C.info?.agent || null, title: C.info?.name || ext?.title || null, files: ready.map((a) => a.name) };
    const msg = { text, attachments: ready.map((a) => a.path), mid };
    const r = ext ? await window.ccs.externalContinue(C.dir, ext.agent, ext.id, text, { mid }) : await window.ccs.chatSend(C.dir, C.id, msg);
    if (r?.ok) {
      C.retry = null;
      ctx.setChatRetry(C.dir, C.id, null);
      if (was && was.mid !== mid) ctx.replaceMsg(was.mid); // the one that came back to the field was edited – not "Not delivered" any more
    }
    if (r?.ok && ext) {
      // it is a domek chat now (history copied into it): read it from the start, the row moves to the chat entry
      Object.assign(C, { id: r.chatId, ext: null, entries: [], next: 0, sig: '' });
      const t = ctx.tabs.list.find((x) => x.chat === C);
      if (t) {
        const was = t.key;
        Object.assign(t, { type: 'chat', id: r.chatId, sid: null });
        t.key = ctx.tabKey(t);
        if (ctx.tabs.active === was) ctx.tabs.active = t.key;
        if (ctx.tabs.shown === was) ctx.tabs.shown = t.key;
        for (const d in ctx.tabs.last) if (ctx.tabs.last[d] === was) ctx.tabs.last[d] = t.key;
        ctx.tabs.mru = ctx.tabs.mru.map((k) => (k === was ? t.key : k));
        ctx.saveTabs();
        ctx.renderTabbar();
      }
      if (ctx.chatV === C) $('chat').classList.remove('external');
      ctx.refresh();
    }
    if (!r?.ok) {
      C.pending = C.pendingAtt = null;
      C.att = [...att, ...(C.att || [])]; // the files come back too
      chatTextBack(C, raw); // not sent: the text comes back
      ctx.setChatRetry(C.dir, C.id, C.retry);
      toast(`✗ ${r?.error || 'not sent'} – the text is back in the field`, 'err');
    } else C.busy = true;
  } catch (e) {
    if (ref) ctx.reportMsg({ ...ref, reason: e.message });
    ctx.setChatRetry(C.dir, C.id, C.retry);
    C.pending = C.pendingAtt = null;
    C.att = [...att, ...(C.att || [])];
    chatTextBack(C, raw);
    toast(`✗ ${e.message} – the text is back in the field`, 'err');
  } finally {
    C.sending = false;
  }
  if (ctx.chatV !== C) return;
  ctx.renderChat();
  await ctx.chatPoll();
}
/**
 * 146: a chat message that was not sent comes back – always: in front of what was typed meanwhile (it was dropped
 * when the field was not empty), or into the draft of its tab when another window is on screen now.
 */
export function chatTextBack(C, raw) {
  const text = String(raw ?? '');
  if (!text.trim()) return;
  const back = window.zbMsgOut.textBack;
  if (ctx.chatV === C) {
    const input = $('chatInput');
    input.value = back(text, input.value);
    autoGrow();
    if (ctx.tabs.active) ctx.draftStore.set(ctx.tabs.active, input.value); // 146 e2: kept over a reload too
    return;
  }
  C.draft = back(text, C.draft);
  const t = ctx.tabs.list.find((x) => x.chat === C);
  if (t) ctx.draftStore.set(t.key, C.draft);
}
export function autoGrow() {
  const el = $('chatInput');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight + 2, inputCap(140, 200))}px`;
}
/** The chat before its first answer from the server: faint bubbles, not an empty field (034). */
export function chatSkeleton() {
  return h('div', { class: 'chat-skel', 'aria-hidden': 'true' }, h('div', { class: 'sk a' }), h('div', { class: 'sk u' }), h('div', { class: 'sk a' }));
}
/** Max height of a growing message field: ~5 lines on a phone, never more than a third of the visible area. */
export function inputCap(phone, desk) {
  if (!ctx.isPhone()) return desk;
  const vh = window.zbViewport?.state()?.height || window.innerHeight;
  return Math.max(48, Math.min(phone, Math.round(vh / 3)));
}
// ----- 034: one layout for the phone's keyboard (viewport.js) -----
/** Chat / terminal window on screen: the page under it is locked (html.session-open), only the logs scroll. */
export function syncSessionOpen() {
  document.documentElement.classList.toggle('session-open', !$('chat').classList.contains('hidden') || !$('term').classList.contains('hidden'));
}
/** Entrance of a window (opacity + a few px); the class goes at once when it ends. */
export function enterAnim(el) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  el.classList.remove('win-enter');
  void el.offsetWidth; // restart
  el.classList.add('win-enter');
  const done = (e) => e.target === el && (el.classList.remove('win-enter'), el.removeEventListener('animationend', done), el.removeEventListener('animationcancel', done));
  el.addEventListener('animationend', done);
  el.addEventListener('animationcancel', done);
}
/** A log that keeps its bottom: while it is scrolled to the end, a smaller box (keyboard up, the field growing) or a
 * bigger one keeps the latest line in view; scrolled up by the user, it stays where it is. */
function keepBottom(el, jumpBtn) {
  el._stick = true;
  const syncJump = () => {
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    el._stick = gap < 40;
    if (jumpBtn) jumpBtn.classList.toggle('hidden', gap < 140);
  };
  el.addEventListener('scroll', syncJump, { passive: true });
  if (jumpBtn) jumpBtn.addEventListener('click', () => (el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }), jumpBtn.classList.add('hidden')));
  new ResizeObserver(() => {
    if (el._stick && el.clientHeight) el.scrollTop = el.scrollHeight;
    syncJump();
  }).observe(el);
}
keepBottom($('chatLog'), $('chatJump'));
keepBottom($('termMsgs'), $('termJump'));
// the keyboard came or went: the field's cap follows, the shown xterm fits once it settles (bottom stays bottom)
window.zbViewport?.on('after', () => {
  if (!$('chat').classList.contains('hidden')) autoGrow();
  if (!$('term').classList.contains('hidden')) ctx.growTermInput();
});
window.zbViewport?.on('settled', () => !$('term').classList.contains('hidden') && ctx.fitInst(ctx.term));
$('chatForm').addEventListener('submit', (e) => (e.preventDefault(), chatSendNow()));
$('chatInput').addEventListener('input', () => {
  autoGrow();
  if (ctx.curTab().type === 'chat' || ctx.curTab().type === 'ext') ctx.draftStore.set(ctx.curTab().key, $('chatInput').value);
  ctx.mentionCheck($('chatInput'), () => ctx.chatV.dir || ctx.state.dir);
});
$('chatInput').addEventListener('input', () => ctx.chatV.confirm && ctx.renderChatNotice(true, ctx.agentKnown(ctx.chatV.ext?.agent) ? ctx.chatV.ext.agent : 'claude')); // Take over / Take over and send
$('chatInput').addEventListener('keydown', (e) => {
  if (ctx.mentionKey(e, $('chatInput'))) return;
  if (e.key === 'ArrowUp' && !e.shiftKey && $('chatInput').selectionStart === 0 && $('chatInput').selectionEnd === 0 && !$('chatInput').value.includes('\n')) {
    const prev = ctx.promptHist.prev($('chatInput').value);
    if (prev != null) {
      e.preventDefault();
      $('chatInput').value = prev;
      autoGrow();
      return;
    }
  }
  if (e.key === 'ArrowDown' && !e.shiftKey && $('chatInput').selectionStart === $('chatInput').value.length && !$('chatInput').value.includes('\n')) {
    const next = ctx.promptHist.next();
    if (next != null) {
      e.preventDefault();
      $('chatInput').value = next;
      autoGrow();
      return;
    }
  }
  // desktop: Enter sends, Shift+Enter = new line; phones (no hardware keyboard): the Send button
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !ctx.coarse()) {
    e.preventDefault();
    chatSendNow();
  }
});
$('termStopBtn').addEventListener('click', () => ctx.termStop());
$('chatStopBtn').addEventListener('click', async () => {
  const r = await window.ccs.chatStop(ctx.chatV.dir, ctx.chatV.id);
  if (!r?.ok) toast(`✗ ${r?.error}`, 'err');
  ctx.chatPoll();
});
/** A chat was ended (tab ×, sidebar ×, or chat head End session): closes the tab without opening a run tab. */
export function afterChatEnd(dir, id, r, { silent = false } = {}) {
  if (!r?.ok) return toast(`✗ ${r?.error}`, 'err');
  ctx.chatQStore.set(ctx.chatQScope(dir, id), []); // 146 e2: a queued follow-up must not open the ended chat again
  if (!silent) toast(r.deleted ? '✓ empty chat closed' : '✓ session ended – Continue from history', 'ok');
  const key = ctx.tabKey({ type: 'chat', dir, id });
  const tab = ctx.tabOf(key);
  const closedEntry = !r.deleted && dir && id && !window.zbAssistant?.isDir(dir) ? { type: 'run', dir, runId: id, title: tab?.title, agent: tab?.agent } : null;
  if (tab) {
    tab.chat = null; // ended: nothing to end when the tab detaches
    ctx.detachTab(key, { record: !!closedEntry, closedEntry, endEmpty: false });
  }
  ctx.refresh();
}
/** the chat head's "⋯" menu – Rename (a chat with a history entry) and End session (an open chat with messages). */
export function chatMenuItems() {
  const tab = ctx.tabs.list.find((t) => t.chat === ctx.chatV);
  const tg = ctx.renameTarget(tab);
  const canEnd = !ctx.chatV.ext && ctx.chatV.open && ctx.chatV.entries.length > 0;
  const markItem = tab ? ctx.markUnreadItem(tab, ctx.menuLabel) : null; // 183
  // 168 e2: the Assistant – a new conversation instead of a name
  if (window.zbAssistant?.isDir(ctx.chatV.dir)) return [[ctx.menuLabel('plus', 'New conversation'), () => ctx.openAssistant({ fresh: true })], window.zbAssistant._state().agents ? [ctx.menuLabel('sparkle', 'New conversation with…'), () => window.zbAssistant.pick()] : null, markItem, canEnd ? [ctx.menuLabel('close', 'End session'), endChatHead] : null].filter(Boolean);
  const br = tab ? ctx.branchItem(tab, ctx.menuLabel) : null; // 185
  return [markItem, br, tg ? [ctx.menuLabel('edit', 'Rename'), () => ctx.renameDlg(tg)] : null, canEnd ? [ctx.menuLabel('close', 'End session'), endChatHead] : null].filter(Boolean);
}
/** End session from the chat head – uses the same rules as tab × and sidebar ×. */
function endChatHead() {
  const { dir, id } = ctx.chatV;
  if (!id || ctx.chatV.ending) return;
  const tab = ctx.tabs.list.find((t) => t.chat === ctx.chatV);
  ctx.endSessionTarget(
    { type: 'chat', dir, id, title: tab?.title, agent: tab?.agent },
    { ask: true },
  );
}
$('chatMore').addEventListener('click', (e) => ctx.ctxMenu(e, chatMenuItems(), { below: true, back: () => $('chatInput').focus() }));
// dictation (desktop/renderer/dictation.js) – a mic next to Send in the chat and in Messages / the terminal field;
// the text goes to the tab that was on screen when the recording started (its draft, if another tab is shown now)
export let termDict = null; // the terminal head's dictation control
{
  const dictOpts = { toast, modal: (title, body) => ctx.openModal(ctx.dialogBox(title, body, h('button', { class: 'btn ghost', type: 'button', onclick: () => ctx.closeModal() }, 'Close'), 'small')), openSettings: (focus) => ctx.openModal(ctx.dialogBox('Dictation', window.zbDictation.settingsSection(focus, { inDialog: true }), h('button', { class: 'btn ghost', type: 'button', onclick: () => ctx.closeModal() }, 'Close'), 'small settings-dlg')) };
  window.zbDictation?.attach({ ...dictOpts, input: $('chatInput'), sendBtn: $('chatSendBtn'), target: () => ctx.chatV });
  window.zbDictation?.attach({ ...dictOpts, input: $('termInput'), sendBtn: $('termSendBtn'), target: () => ctx.term });
  // 063 G: the field's buttons in one order in both views – … · mic · Stop · Send
  $('chatSendBtn').before($('chatStopBtn'));
  $('termSendBtn').before($('termStopBtn'));
  // Terminal mode – the mic in the head (⌘⇧M from xterm too), the text pasted into the PTY of the session the
  // recording started in (bracketed paste, no Enter); a session that ended meanwhile gets nothing
  termDict = window.zbDictation?.attachTerminal({ ...dictOpts, btn: $('termMic'), bar: $('termDictBar'), target: () => ctx.term, deliver: deliverDictation }) || null;
  $('termMic').addEventListener('click', () => setTimeout(() => ctx.focusTerm(), 0));
}
/** dictated text → the terminal it was meant for. */
function deliverDictation(inst, text) {
  if (!inst?.id || inst.ended || ctx.terms.get(inst.id) !== inst) return toast('Dictated text dropped – that terminal session has ended', 'warn');
  // switched to Messages meanwhile (same session): the text goes into its field, like the bar's own mic
  if (inst === ctx.term && !$('termBar').classList.contains('hidden')) {
    const el = $('termInput');
    const s = el.selectionStart ?? el.value.length;
    const r = window.zbDictation.insertAt(el.value, s, el.selectionEnd ?? s, text);
    el.value = r.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.focus();
  }
  if (startInsert(inst, text)) return; // 263: its program still starts
  const w = kit.pasteText(text, !!inst.t?.modes?.bracketedPasteMode);
  if (!w) return;
  window.ccs.ptyWrite(inst.id, w);
  if (inst !== ctx.term || $('term').classList.contains('hidden')) toast(`Dictated text pasted into “${ctx.plainTitle(inst.head?.title) || ctx.TERM_AGENT[inst.agent] || 'its terminal'}”`, 'info');
  else ctx.focusTerm();
}
