// Files & images pasted/dropped/attached into terminals, helper session return, and PTY data/exit event listeners.
import { ctx } from './ctx.js';
import { $, I, fill, h, mark, toast } from './helpers.js';

const kit = window.ccsTermKit;

// ---------- files & images into the terminal (036, 134): paste / drop / 📎 → <data>/uploads/<PTY id>/ → path ref ----------
const TERM_IMG_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const TERM_IMG_RE = /\.(png|jpe?g|gif|webp)$/i;
const isTermImage = (f) => !!TERM_IMG_EXT[f.type] || TERM_IMG_RE.test(f.name || '');
/** A pasted image is often "image.png" or has no name at all: the extension from its type. */
function termImgName(f) {
  const n = f.name || '';
  if (TERM_IMG_RE.test(n)) return n;
  return `${n.replace(/\.[^.]*$/, '') || 'image'}${TERM_IMG_EXT[f.type] || '.png'}`;
}
/** The tiles above the field: thumbnail / file icon, name, progress / error; × removes the attachment and its label. */
export function renderTermAtt() {
  const list = ctx.term.att || [];
  const tray = $('termAtt');
  tray.classList.toggle('hidden', !list.length);
  $('termAttach').disabled = !ctx.term.id || !!ctx.term.ended;
  fill(
    tray,
    list.map((a) =>
      h(
        'div',
        { class: `att-item${a.error ? ' err' : a.path ? ' done' : ' up'}`, title: a.error || a.name },
        h('span', { class: 'att-thumb' }, a.local ? h('img', { src: a.local, alt: '' }) : ctx.kindIc(a.kind || (a.isImage ? 'image' : 'file'))),
        h('span', { class: 'att-txt' }, h('span', { class: 'att-name' }, a.isImage && a.label ? a.label.slice(1, -1) : a.name), h('span', { class: 'att-size' }, a.error ? mark('error', a.error) : a.path ? ctx.fmtSize(a.size) : `uploading ${Math.round((a.progress || 0) * 100)}%`)),
        a.path || a.error ? null : h('span', { class: 'att-bar' }, h('i')),
        h('button', { class: 'x att-del', type: 'button', title: 'Remove (and its reference from the text)', 'aria-label': `Remove ${a.name}`, onclick: () => removeTermAtt(a) }, I('close')),
      ),
    ),
  );
  tray.querySelectorAll('.att-item.up .att-bar i').forEach((el, i) => (el.style.width = `${Math.round((list.filter((a) => !a.path && !a.error)[i]?.progress || 0) * 100)}%`));
}
/** Text without one occurrence of `tok` (and one space next to it). */
function dropToken(v, tok) {
  const i = v.indexOf(tok);
  if (i < 0) return v;
  let a = i;
  let b = i + tok.length;
  if (v[b] === ' ') b++;
  if (b >= v.length && a > 0 && v[a - 1] === ' ') a--; // at the end: the space put before it goes too
  return v.slice(0, a) + v.slice(b);
}
function removeTermAtt(a) {
  ctx.term.att = (ctx.term.att || []).filter((x) => x !== a);
  const el = $('termInput');
  if (a.token) el.value = dropToken(el.value, a.label || a.token);
  relabelTermAtt(ctx.term);
  ctx.growTermInput();
  renderTermAtt();
}
/**
 * the images of the message numbered 1, 2, … after those already sent – after one is removed or failed, the
 * ones after it move up ("[Image 3]" → "[Image 2]" in the field), as Claude Code will number them.
 */
/** Images already in this session: sent from here, or "[Image #N]" in its transcript (another device, a reload). */
function imgBase(inst) {
  let n = inst.imgSent || 0;
  for (const e of inst.mEntries || []) if (e.role === 'user') for (const m of String(e.text || '').matchAll(/\[Image #(\d+)\]/g)) n = Math.max(n, Number(m[1]));
  return n;
}
function relabelTermAtt(inst) {
  let v = inst === ctx.term ? $('termInput').value : inst.draft || '';
  let n = imgBase(inst);
  for (const x of inst.att || []) {
    if (x.error || !x.isImage) continue;
    const label = kit.imageLabel(++n);
    if (x.label === label) continue;
    if (x.token && x.label) v = v.split(x.label).join(label);
    x.label = label;
  }
  if (inst === ctx.term) $('termInput').value = v;
  else inst.draft = v;
}
/** The path/label into the field at the caret (or at the end of another terminal's kept draft), spaces around it. */
function insertTermText(inst, s) {
  if (inst !== ctx.term) {
    const d = inst.draft || '';
    inst.draft = `${d}${d && !/\s$/.test(d) ? ' ' : ''}${s} `;
    return;
  }
  const el = $('termInput');
  const v = el.value;
  const focused = document.activeElement === el;
  const at = focused ? el.selectionStart : v.length;
  const end = focused ? el.selectionEnd : v.length;
  const pre = at > 0 && !/\s/.test(v[at - 1]) ? ' ' : '';
  const post = end < v.length && /\s/.test(v[end]) ? '' : ' ';
  el.value = v.slice(0, at) + pre + s + post + v.slice(end);
  const caret = at + pre.length + s.length + post.length;
  if (focused) el.setSelectionRange(caret, caret);
  ctx.growTermInput();
}
function failTermAtt(inst, a, msg) {
  a.error = msg;
  a.label = null; // never in the field: the others take its number
  relabelTermAtt(inst);
  if (inst === ctx.term) ctx.growTermInput();
}
export function addTermFiles(files) {
  const inst = ctx.term;
  if (!files.length) return;
  if (!inst.id || inst.ended) return toast('this terminal has ended', 'info');
  inst.att ||= [];
  const room = ctx.ATT_MAX - inst.att.length;
  if (files.length > room) toast(`at most ${ctx.ATT_MAX} files per message – ${room > 0 ? `${files.length - room} not added` : 'remove some first'}`, 'err');
  for (const file of files.slice(0, Math.max(0, room))) {
    const isImg = isTermImage(file);
    const name = isImg ? termImgName(file) : file.name || 'file';
    const kind = isImg ? 'image' : ctx.fileKindOf(name);
    const a = { name, size: file.size, kind, isImage: isImg, progress: 0, path: null, abs: null, token: null, error: null, local: null, label: null };
    inst.att.push(a);
    if (isImg) a.label = kit.imageLabel(imgBase(inst) + inst.att.filter((x) => x.isImage && !x.error).length); // shown instead of the path
    if (file.size > ctx.ATT_BYTES) {
      a.error = `too large (max 25 MB, this one ${ctx.fmtSize(file.size)})`;
      a.label = null;
      continue;
    }
    if (isImg && file.size < 8 * 1024 * 1024) ctx.readDataUrl(file).then((u) => ((a.local = u), inst === ctx.term && renderTermAtt()));
    const f = name === file.name ? file : new File([file], name, { type: file.type || (isImg ? 'image/png' : 'application/octet-stream') });
    ctx.uploadOne('term', inst.dir, inst.id, f, (p) => ((a.progress = p), inst === ctx.term && renderTermAtt()))
      .then((r) => {
        const up = r?.ok && r.files?.[0];
        if (!up?.abs) return void failTermAtt(inst, a, r?.error || 'not uploaded');
        if (!inst.att.includes(a)) return; // removed while it was uploading
        const label = a.isImage ? a.label : kit.fileLabel(up.name);
        Object.assign(a, { path: up.path, abs: up.abs, name: up.name, size: up.size, kind: up.kind || a.kind, label, token: kit.quotePath(up.abs) });
        insertTermText(inst, a.label);
      })
      .catch((e) => failTermAtt(inst, a, e.message))
      .finally(() => inst === ctx.term && renderTermAtt());
  }
  renderTermAtt();
}
/** desktop Terminal mode (no floating input bar) – upload dropped/pasted files and paste their disk paths straight into the PTY. */
export async function dropTermFilesToPty(files) {
  const inst = ctx.term;
  if (!files.length) return;
  if (!inst.id || inst.ended) return toast('this terminal has ended', 'info');
  const id = inst.id;
  if (files.length > ctx.ATT_MAX) toast(`at most ${ctx.ATT_MAX} files at once – ${files.length - ctx.ATT_MAX} skipped`, 'err');
  const picked = files.slice(0, ctx.ATT_MAX);
  const uploaded = [];
  for (const file of picked) {
    const isImg = isTermImage(file);
    const name = isImg ? termImgName(file) : file.name || 'file';
    if (file.size > ctx.ATT_BYTES) {
      toast(`${name}: too large (max 25 MB, this one ${ctx.fmtSize(file.size)})`, 'err');
      continue;
    }
    const f = name === file.name ? file : new File([file], name, { type: file.type || (isImg ? 'image/png' : 'application/octet-stream') });
    try {
      const r = await ctx.uploadOne('term', inst.dir, id, f);
      const up = r?.ok && r.files?.[0];
      if (!up?.abs) toast(`${name}: ${r?.error || 'not uploaded'}`, 'err');
      else uploaded.push({ isImg, abs: up.abs, tok: kit.quotePath(up.abs) });
    } catch (e) {
      toast(`${name}: ${e.message}`, 'err');
    }
  }
  if (!uploaded.length || inst.ended) return;
  const bp = !!inst.t?.modes?.bracketedPasteMode;
  let at = 0;
  for (const u of uploaded) {
    const pasteImg = inst.agent === 'claude' && u.isImg && bp;
    const chunk = pasteImg ? `\x1b[200~${u.tok}\x1b[201~` : `${u.tok} `;
    if (!at) window.ccs.ptyWrite(id, chunk);
    else setTimeout(() => !inst.ended && window.ccs.ptyWrite(id, chunk), at);
    at += pasteImg ? 500 : 80;
  }
  if (inst === ctx.term) inst.t?.focus();
}
$('termAttach').addEventListener('click', () => {
  if (!ctx.term.id || ctx.term.ended) return;
  $('termFile').click();
});
$('termFile').addEventListener('change', (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = ''; // the same file can be picked again
  addTermFiles(files);
});
$('termInput').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return; // text: pasted as usual
  e.preventDefault();
  addTermFiles(files);
});
export function openSession(r) {
  if (!r.sessionId) return toast('✗ this run has no session', 'err');
  ctx.openTerm('resume', r.id);
}
/** Improve / Fix with Claude; from a run (069 J, P2-6) the session starts from that run – "<task id>\n<run id>". */
export function improveTask(s, runId = null) {
  ctx.openTerm('improve', runId ? `${s.id}\n${runId}` : s.id);
}
// every terminal window gets its own stream, shown or not (021)
window.ccs.onPtyData((id, d) => {
  const inst = ctx.terms.get(id);
  if (!inst?.t) return;
  if (inst.stateText === 'Waking up…') {
    clearTimeout(inst.wakeT);
    ctx.setTermState('', inst);
    if (inst === ctx.term) $('termWake')?.classList.add('hidden');
  }
  if (inst.pend) return void inst.pend.push(d); // attaching: after the kept buffer (showTerm)
  // the first visible output replaces the skeleton (a TUI's opening control sequences alone are a black screen)
  inst.t.write(d, inst.load ? () => ctx.termHasText(inst) && ctx.termLoaded(inst) : undefined);
});
// a reconnect whose missed output is no longer all kept: the whole buffer comes again
window.ccs.onPtyReset?.((id) => ctx.terms.get(id)?.t?.reset());
const idleLabel = (info) => (info?.idleMinutes >= 1 ? `${info.idleMinutes} min` : 'a while');
window.ccs.onPtyReturned((id) => {
  const inst = ctx.terms.get(id);
  if (!inst) return;
  ctx.setTermState('saved – closing…', inst);
  ctx.state.sig = null;
  if (!inst.helper) toast(inst.kind === 'improve' ? '✓ back from Claude – the automation was updated' : '✓ back from Claude – the new automation is on the list', 'ok');
  else helperFind(inst); // 069 L: the entry is looked up now – the window closes in 3 s
  ctx.refresh();
});
// 069 L (P2-5): the first message of a "With Claude" session, as Messages shows it
export const HELPER_INTRO = { add: 'New automation with Claude', improve: 'Improve this automation with Claude' };
/** The automation the skill saved: improve → its own id; add → the id the project did not have before (null: none). */
async function helperFind(inst) {
  const hp = inst.helper;
  if (hp.task) return (hp.found = hp.task);
  for (let i = 0; i < 8 && !hp.found; i++) {
    if (ctx.state.dir === hp.dir && ctx.state.proj) hp.found = ctx.state.proj.schedules.find((s) => !hp.ids.has(s.id))?.id || null;
    if (hp.found) break;
    ctx.state.sig = null;
    await ctx.refresh();
    await new Promise((ok) => setTimeout(ok, 400));
  }
  return hp.found;
}
/**
 * 069 L (P2-5): back from "With Claude" – the window closes; the entry opens in its own window (state, schedule,
 * prompt, the switch, Fix) when that window was in front, else a toast with "Open" (also when it could not be found).
 */
async function helperReturned(inst, wasFront) {
  const hp = inst.helper;
  const id = hp.found || (await helperFind(inst));
  const s = id && ctx.state.dir === hp.dir ? ctx.state.proj?.schedules.find((x) => x.id === id) : null;
  const what = hp.kind === 'improve' ? 'Automation updated' : 'New automation saved';
  if (!id) return toast(`✓ back from Claude – ${hp.kind === 'improve' ? 'the automation was updated' : 'the new automation is on the list'}`, 'ok');
  const open = () => ctx.openTaskView(id, hp.dir);
  if (wasFront && ctx.state.dir === hp.dir) ctx.openTaskView(id);
  toast(`✓ ${what}${s ? `: “${s.name}”${s.enabled ? '' : ' – off until you turn it on'}` : ''}`, 'ok', wasFront && ctx.state.dir === hp.dir ? {} : { action: { label: 'Open', run: open } });
}
window.ccs.onPtyExit((id, info) => {
  for (const ok of ctx.exitWaiters.get(id) || []) ok(info);
  ctx.exitWaiters.delete(id);
  const inst = ctx.terms.get(id);
  if (!inst) return;
  inst.ended = true;
  if (info.lost) inst.lost = true; // 166: attached again when it is shown (showTerm)
  // an installer / sign-in ended – check the agents again (a toast says what changed)
  if (inst.setup) ctx.agentSetupEnded(inst.setup, info, inst.setupKind);
  if (ctx.userEndingPtys?.has(id)) {
    // ended by closeTab / endRow / endTerm — endPtySession detaches the tab and shows the toast
    if (info.lost && inst === ctx.term) {
      $('term').classList.add('ended');
      ctx.paintTermHead();
      ctx.updateTermBar();
    }
    return;
  }
  const key = `term:${id}`;
  const isFront = ctx.curTab()?.key === key;
  if (info.returned) {
    ctx.detachTab(key, { record: false });
    if (inst.helper) helperReturned(inst, isFront);
    return;
  }
  // Normal exit (exitCode 0 / null / signal) or background tab: close the tab automatically (zero ghost tabs).
  // Exceptions: info.lost (serve disconnect – showTerm re-attaches) or non-zero exitCode in the active tab (so the user sees the error).
  const keepForError = !info.lost && !info.signal && !!info.exitCode && isFront;
  const close = () => {
    const tab = ctx.tabOf(key);
    const closedEntry = tab ? ctx.historyEntryOf(tab) : null;
    if (tab) ctx.detachTab(key, { record: !!closedEntry, closedEntry });
    else ctx.disposeTerm(id, { kill: false });
    ctx.refresh();
  };
  // messages the conversation did not show yet (a session that did not wake up, …): the window stays until it is known
  // what became of them – closed, it took the message with it and nobody was told
  const open = !info.lost && inst.mOut?.length > 0;
  if (!info.lost && !keepForError && !open) return close();
  if (keepForError || open) inst.keepEnded = true;
  if (open) {
    ctx.termOutsEnded(inst).then((left) => {
      if (left) toast('✗ the session ended without your message – it is kept in its window', 'err');
      else if (!keepForError && ctx.terms.get(id) === inst) close();
    });
  }
  const why = info.idle ? `closed after ${idleLabel(info)} without activity` : info.lost ? 'the connection to the terminal was lost' : `session ended${info.exitCode ? ` (exit ${info.exitCode})` : ''}`;
  ctx.setTermState(why, inst);
  const more = inst.runId ? ' – Continue from the history brings it back' : '';
  inst.t?.write(`\r\n\x1b[2m[${why}${more} · ${ctx.isPhone() ? '‹ Back returns to the list' : 'close the window with the × on its tab'}]\x1b[0m\r\n`);
  if (inst === ctx.term) {
    $('term').classList.add('ended');
    ctx.paintTermHead();
    ctx.updateTermBar();
    if (ctx.term.mode === 'messages') ctx.term.msgs === 'text' || ctx.term.mText ? ctx.renderTermText() : ctx.renderTermMsgs();
  }
  ctx.refresh();
});
