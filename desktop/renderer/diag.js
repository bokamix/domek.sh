// the page's own diagnostics – uncaught errors, unhandled rejections, console.error and long tasks (> 100 ms,
// PerformanceObserver) go to the server / main process (window.ccs.diagReport), which writes them into the local logs
// (~/.domek/logs). Batched every 5 s, at most 50 a batch and 200 a minute, repeats collapsed here already.
// Also: window.zbDiag.section() – the Settings → Diagnostics block (app.js puts it into the Settings dialog).
(() => {
  'use strict';
  const queue = [];
  const seen = new Map(); // key -> count in this window
  let sentThisMinute = 0;
  let minute = 0;
  let longtasks = 0;

  const view = () => {
    try {
      return (location.hash || '').slice(1, 40) || undefined;
    } catch {
      return undefined;
    }
  };
  function add(ev) {
    try {
      const m = Math.floor(Date.now() / 60000);
      if (m !== minute) {
        minute = m;
        sentThisMinute = 0;
        seen.clear();
      }
      if (ev.src !== 'longtask') {
        const key = `${ev.src}|${String(ev.msg).slice(0, 200)}`;
        const n = seen.get(key) || 0;
        seen.set(key, n + 1);
        if (n) return; // the same error again within the minute
      }
      if (++sentThisMinute > 200) return;
      if (queue.length < 200) queue.push(ev);
    } catch {}
  }
  // objects are never serialised (they may carry messages / prompts) – only their type
  const text = (v) => {
    if (v instanceof Error) return v.message;
    if (typeof v === 'string') return v;
    if (v == null || typeof v === 'number' || typeof v === 'boolean') return String(v);
    return `[${Array.isArray(v) ? 'array' : v?.constructor?.name || typeof v}]`;
  };

  window.addEventListener('error', (e) => {
    // a failed <img>/<script> fires here too, without a message
    if (!e.message && e.target && e.target !== window) return;
    add({ lvl: 'error', src: 'window', msg: e.message || 'error', stack: e.error?.stack, ctx: { file: String(e.filename || '').replace(/^.*\//, ''), line: e.lineno, col: e.colno, view: view() } });
  });
  window.addEventListener('unhandledrejection', (e) => add({ lvl: 'error', src: 'promise', msg: text(e.reason), stack: e.reason?.stack, ctx: { view: view() } }));
  const origError = console.error.bind(console);
  console.error = (...args) => {
    origError(...args);
    add({ lvl: 'warn', src: 'console', msg: args.map(text).join(' ').slice(0, 500), stack: args.find((a) => a instanceof Error)?.stack, ctx: { view: view() } });
  };
  try {
    if ('PerformanceObserver' in window && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      new PerformanceObserver((list) => {
        for (const t of list.getEntries()) {
          if (t.duration < 100) continue;
          longtasks++;
          add({ src: 'longtask', ms: Math.round(t.duration), ctx: { view: view() } });
        }
      }).observe({ entryTypes: ['longtask'] });
    }
  } catch {}

  async function flush() {
    if (!queue.length || !window.ccs?.diagReport) return;
    const batch = queue.splice(0, 50);
    try {
      await window.ccs.diagReport(batch);
    } catch {} // the server is away – these are lost, never retried in a loop
  }
  setInterval(flush, 5000);
  window.addEventListener('pagehide', () => flush());

  // ---------- Settings → Diagnostics ----------
  const fmtBytes = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const ago = (iso) => {
    const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
    return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
  };
  let C = null; // ctx from app.js: h, I, mark, isPhone, openModal, dialogBox
  function init(ctx) {
    C = ctx;
  }
  const getCtx = () => ({
    h: C?.h || window.h || globalThis.h,
    I: C?.I || globalThis.I,
    mark: C?.mark || globalThis.mark,
    isPhone: C?.isPhone || globalThis.isPhone,
    openModal: C?.openModal || globalThis.openModal,
    dialogBox: C?.dialogBox || globalThis.dialogBox,
  });
  /** The Diagnostics block of the Settings dialog (uses app.js's h / I / mark helpers). */
  function section() {
    const { h, I, mark } = getCtx();
    const desktop = location.protocol === 'file:';
    const box = h('div', { class: 'diag-box' }, h('div', { class: 'hint' }, 'Reading the logs…'));
    const status = h('div', { class: 'hint diag-status' });
    const say = (cls, ...t) => {
      status.className = `hint diag-status ${cls}`;
      status.replaceChildren(...t);
    };
    // Open logs folder: the desktop app, or a browser on the server machine (web.local, 054)
    const openBtn = h('button', { class: 'btn ghost diag-open', type: 'button', hidden: !desktop, onclick: async () => {
      const r = await window.ccs.diagOpenFolder?.().catch((e) => ({ ok: false, error: e.message }));
      if (!r?.ok) say('err', mark('error', r?.error || 'could not open the folder'));
    } }, I('folder', 14), 'Open logs folder');
    if (!desktop) window.ccs.initial?.().then((i) => (openBtn.hidden = !i?.web?.local), () => {});
    const exportBtn = h('button', { class: 'btn ghost diag-export', type: 'button', onclick: async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      say('', 'Exporting…');
      let r;
      try {
        r = await window.ccs.diagExport();
      } catch (err) {
        r = { ok: false, error: err.message };
      }
      b.disabled = false;
      if (!r?.ok) return say('err', mark('error', r?.error || 'export failed'));
      if (r.text != null) {
        // domek serve: the logs come as text – saved by the browser as a download
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([r.text], { type: 'application/x-ndjson' }));
        a.download = r.name || 'domek-logs.jsonl';
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        return say('ok', mark('check', `saved ${r.name}`));
      }
      say('ok', mark('check', `saved ${String(r.file).replace(/^.*\//, '')} in Downloads`));
    } }, I('download', 14), 'Export');
    const bugBtn = h('button', { class: 'btn ghost diag-bug', type: 'button', onclick: () => bugReportDlg() }, I('bug', 14), 'Report a bug');
    const stat = (n, label, cls) => h('div', { class: `diag-stat ${n ? cls : ''}` }, h('b', {}, String(n)), h('span', {}, label));
    (async () => {
      let r;
      try {
        r = await window.ccs.diagStatus();
      } catch (e) {
        r = { ok: false, error: e.message };
      }
      if (!r?.ok) return box.replaceChildren(h('div', { class: 'hint err' }, mark('error', r?.error || 'logs not available')));
      const rows = (r.slowest || []).slice(0, 5).map((m) => h('tr', {}, h('td', { class: 'diag-name', title: `${m.proc} · ${m.kind}` }, m.name), h('td', { class: 'dim' }, m.kind), h('td', {}, `${m.p50} ms`), h('td', {}, `${m.p95} ms`), h('td', { class: 'dim' }, `×${m.n}`)));
      // replaceChildren turns a null into the text "null" (it showed under the tiles) – only real nodes go in
      box.replaceChildren(
        ...[
          h('div', { class: 'diag-stats' }, stat(r.errors24h, 'errors (24 h)', 'bad'), stat(r.warnings24h, 'warnings', 'warn'), stat(r.slow24h, 'slow calls', 'warn')),
          r.recent?.length ? h('div', { class: 'diag-recent' }, ...r.recent.slice(0, 3).map((e) => h('div', { class: 'diag-err', title: e.msg }, h('span', { class: 'dim' }, `${ago(e.t)} · ${e.proc}/${e.src}`), ' ', e.msg, e.repeat ? h('span', { class: 'dim' }, ` ×${e.repeat + 1}`) : null))) : null,
          rows.length ? h('table', { class: 'diag-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Slowest'), h('th', {}, ''), h('th', {}, 'p50'), h('th', {}, 'p95'), h('th', {}, ''))), h('tbody', {}, ...rows)) : h('div', { class: 'hint' }, 'No timings yet.'),
          // 237: the small model that checks whether a Claude Code turn asks you something (calls and cost)
          r.asksModel ? h('div', { class: 'hint diag-asks' }, r.asksModel.enabled ? `Question check (small model): ${r.asksModel.today.calls} call${r.asksModel.today.calls === 1 ? '' : 's'} today, $${r.asksModel.today.costUsd.toFixed(3)} · ${r.asksModel.total.calls} in total, $${r.asksModel.total.costUsd.toFixed(3)}${r.asksModel.today.errors ? ` · ${r.asksModel.today.errors} failed today` : ''}` : 'Question check (small model): off – "asksModel": false or DOMEK_NO_ASKS_MODEL') : null,
          h('div', { class: 'hint diag-path' }, `Logs: ${r.dir} · ${r.files} file${r.files === 1 ? '' : 's'}, ${fmtBytes(r.bytes || 0)} · kept 14 days, only on this machine${desktop ? '' : ' (the server)'}`),
        ].filter(Boolean),
      );
    })();
    const scr = desktop ? null : h('div', { class: 'hint diag-screen' }, screenLine());
    return h('div', { class: 'settings-sec diag-settings' }, h('div', { class: 'set-sep' }), h('div', { class: 'set-title' }, 'Diagnostics'), box, h('div', { class: 'hs-row diag-actions' }, bugBtn, openBtn, exportBtn), status, h('div', { class: 'hint' }, 'Errors and slow spots of the app, to find what breaks or slows it down. No prompts, messages or tokens are logged. In a terminal: domek logs.'), scr, desktop ? null : scrollLogBlock(h));
  }
  /** 145: what moved the Overview's scroll (#main) or the page – the newest line first; copy it after a jump. */
  function scrollLogBlock(h) {
    const vp = window.zbViewport;
    if (!vp?.scrollLog) return null;
    const pre = h('pre', { class: 'diag-scroll-log mono small' });
    const say = h('span', { class: 'hint' });
    const lines = () => vp.scrollLog().slice().reverse().map(vp.scrollLine);
    const show = () => (pre.textContent = lines().join('\n') || 'Nothing yet.');
    show();
    const copy = h('button', { class: 'btn ghost diag-scroll-copy', type: 'button', onclick: async () => {
      try {
        await navigator.clipboard.writeText(lines().join('\n'));
        say.textContent = 'Copied.';
      } catch {
        say.textContent = 'Copy failed – select the text instead.';
      }
    } }, 'Copy');
    const clear = h('button', { class: 'btn ghost diag-scroll-clear', type: 'button', onclick: () => (vp.clearScrollLog(), show(), (say.textContent = '')) }, 'Clear');
    const again = h('button', { class: 'btn ghost diag-scroll-refresh', type: 'button', onclick: () => show() }, 'Refresh');
    return h(
      'div',
      { class: 'diag-scroll' },
      h('div', { class: 'set-title small' }, 'Scroll log'),
      h('div', { class: 'hint' }, 'Every scroll of the project view or the page made by the app (who and from where to where), the page’s own moves and each start or reload – numbers only. When the view jumps: open this right after and Copy.'),
      pre,
      h('div', { class: 'hs-row' }, copy, again, clear, say),
    );
  }
  /** the screen as the page sees it (an iPhone home-screen app: is the viewport shorter than the screen?) – one
   *  line to copy from Settings when the bottom of the app looks wrong on a device. */
  function screenLine() {
    const p = document.createElement('div');
    p.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    document.body.append(p);
    const cs = getComputedStyle(p);
    const ins = [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].map((v) => Math.round(parseFloat(v) || 0)).join('/');
    p.remove();
    const vv = window.visualViewport;
    const de = document.documentElement;
    // what the CSS units resolve to (div probes), the status-bar meta (iOS fixes the real style at install
    // time – this is the page's value), the shell's height, where the tab bar ends and the applied correction
    const unit = (u) => {
      const d = document.createElement('div');
      d.style.cssText = `position:fixed;top:0;left:0;width:0;visibility:hidden;pointer-events:none;height:100${u}`;
      document.body.append(d);
      const v = Math.round(d.getBoundingClientRect().height);
      d.remove();
      return v || '–';
    };
    const px = (el, k) => (el && el.getClientRects().length ? Math.round(el.getBoundingClientRect()[k]) : '–');
    const sbs = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.content || '–';
    // the system (UA – Safari 26 freezes the OS token, so it may say 18.x on iOS 26), innerHeight over time
    // since the start (height@ms) and whether the document became taller / scrolled
    const ua = window.zbViewport?.uaInfo?.(navigator.userAgent) || {};
    const hs = (window.zbViewport?.heights?.() || []).map((x) => `${x.h}@${x.t}`).join('→') || '–';
    const sc = document.scrollingElement || de;
    const tail = ` · UA OS ${ua.os || '–'} Safari ${ua.safari || '–'} · inner over time ${hs} · doc ${sc.scrollHeight}/${Math.round(window.scrollY)}`;
    return `Screen: inner ${innerWidth}×${innerHeight} · visual ${vv ? `${Math.round(vv.width)}×${Math.round(vv.height)}+${Math.round(vv.offsetTop)}` : '–'} · client ${de.clientHeight} · screen ${screen.width}×${screen.height} · safe ${ins} · --vvh ${de.style.getPropertyValue('--vvh') || '–'} · standalone ${navigator.standalone === true || matchMedia('(display-mode: standalone)').matches ? 'yes' : 'no'} · vh/lvh/dvh ${unit('vh')}/${unit('lvh')}/${unit('dvh')} · status-bar ${sbs} · body ${px(document.body, 'height')} · layout ${px(document.getElementById('layout'), 'height')} · nav bottom ${px(document.getElementById('mobNav'), 'bottom')}${tail}`;
  }

  // ---------- 137: Report a bug ----------
  // The report is built on the server / main process (src/bugreport.js – the same code as `domek bug`); here the
  // user reads and edits it. Nothing is sent in the background: "Send to domek.sh" (190) has the server / main process
  // post the preview's text to bugs.domek.sh, "Open on GitHub" opens a new-issue link (title/body in the URL) in the
  // browser, "Copy report" puts it on the clipboard, "Save full diagnostics…" packs the logs on the Mac.
  /** The issue body – the same template as composeBody() in src/bugreport.js. */
  function composeBody({ what = '', steps = '', env = '', errors = '', slow = '', includeErrors = true }) {
    const out = ['### What happened', String(what).trim() || '_Describe what you did, what you expected and what happened instead._', ''];
    if (String(steps).trim()) out.push('### Steps to reproduce', String(steps).trim(), '');
    out.push(env);
    if (includeErrors && errors) out.push('', errors);
    if (includeErrors && slow) out.push('', slow);
    out.push('', '<sub>Report prepared by domek.sh – reviewed by the reporter before sending. Secrets and paths are masked.</sub>');
    return out.join('\n');
  }
  const titleOf = (title, what) => {
    const t = String(title || '').trim() || String(what || '').trim().split('\n')[0].trim();
    return !t ? 'Bug report' : t.length > 80 ? `${t.slice(0, 79)}…` : t;
  };
  function bugReportDlg() {
    const { h, I, mark, isPhone, openModal, dialogBox } = getCtx();
    const phone = typeof isPhone === 'function' && isPhone();
    const desktop = location.protocol === 'file:';
    const v = { id: Math.random().toString(36).slice(2, 12).padEnd(8, '0'), parts: null, edited: false, url: null, shortened: false, savedTo: null, seq: 0, timer: null };
    const title = h('input', { type: 'text', class: 'br-title', placeholder: 'Short summary, e.g. "Session window stays empty after Continue"', maxlength: '120', oninput: () => refresh() });
    const what = h('textarea', { class: 'br-what', rows: '3', placeholder: 'What did you do, what did you expect, what happened instead?', spellcheck: 'true', oninput: () => refresh() });
    const steps = h('textarea', { class: 'br-steps', rows: '2', placeholder: '1. Open …  2. Click …  3. See …', spellcheck: 'true', oninput: () => refresh() });
    const withErr = h('input', { type: 'checkbox', checked: true, onchange: () => refresh() });
    const errLbl = h('span', {}, 'Include recent errors');
    const preview = h('textarea', { class: 'br-preview mono', rows: phone ? '10' : '14', spellcheck: 'false', 'aria-label': 'Report preview', oninput: () => ((v.edited = true), resetBtn.hidden = false, link()), onblur: () => link() });
    const resetBtn = h('button', { class: 'btn ghost tiny br-reset', type: 'button', hidden: true, onclick: () => ((v.edited = false), (resetBtn.hidden = true), refresh()) }, 'Rebuild from the fields');
    const status = h('div', { class: 'hint br-status', role: 'status' });
    const say = (cls, ...t) => {
      status.className = `hint br-status ${cls}`;
      status.replaceChildren(...t);
    };
    // 199: "Send to domek.sh" stays hidden (and Open on GitHub primary) until the server says sending works (r.sendReady)
    const openBtn = h('button', { class: 'btn primary br-open', type: 'button', disabled: true, onclick: () => {
      if (!v.url) return;
      window.open(v.url, '_blank', 'noopener,noreferrer'); // the browser opens it (desktop: the default browser)
      say('ok', mark('check', v.shortened ? `Opened on GitHub – the link carries a shortened report${v.savedTo ? `; the full one is saved at ${v.savedTo}` : ''}. Review it there and press Submit.` : 'Opened on GitHub – review it there and press Submit.'));
    } }, I('external', 14), 'Open on GitHub');
    // 190: the same text, sent privately to bugs.domek.sh by the server / main process – only on this click
    const sendBtn = h('button', { class: 'btn primary br-send', type: 'button', disabled: true, onclick: async () => {
      if (!v.parts || v.sending || !window.ccs.bugSend) return;
      v.sending = true;
      sendBtn.disabled = true;
      say('', 'Sending to domek.sh…');
      let r;
      try {
        r = await window.ccs.bugSend({ title: titleOf(title.value, what.value), body: preview.value, mode: desktop ? 'desktop' : phone ? 'phone' : 'web' });
      } catch (e) {
        r = { ok: false, error: e.message };
      } finally {
        v.sending = false;
      }
      if (r?.ok) {
        if (typeof r.body === 'string' && document.activeElement !== preview) preview.value = r.body; // what was sent (masked)
        v.sentText = full();
        say('ok', mark('check', `Sent – report #${r.id}. Thank you! Only the domek.sh team can read it.`));
      } else {
        sendBtn.disabled = false;
        const msg = r?.error || 'Could not send the report.';
        say('err', mark('error', msg), /Open on GitHub|Copy report/.test(msg) ? '' : ' Open on GitHub and Copy report still work.');
      }
    } }, I('upload', 14), 'Send to domek.sh');
    sendBtn.hidden = true;
    const showSend = () => {
      if (!window.ccs.bugSend) return;
      sendBtn.hidden = false;
      openBtn.className = 'btn ghost br-open';
      intro.replaceChildren('Nothing is sent automatically. Below is exactly what goes into the report – edit anything. ', h('b', {}, 'Send to domek.sh'), ' sends this text privately to the domek.sh team (no account needed); ', h('b', {}, 'Open on GitHub'), ' opens a public issue in your browser that you submit yourself.');
    };
    // the same text twice in a row is not sent again; any edit unlocks the button
    const sendable = () => {
      if (!v.sending) sendBtn.disabled = !v.parts || !preview.value.trim() || v.sentText === full();
    };
    const full = () => `# ${titleOf(title.value, what.value)}\n\n${preview.value}`;
    const copyBtn = h('button', { class: 'btn ghost br-copy', type: 'button', onclick: async () => {
      let ok = false;
      try {
        if (window.ccs.copyText) ok = await window.ccs.copyText(full());
        else {
          await navigator.clipboard.writeText(full());
          ok = true;
        }
      } catch {}
      say(ok ? 'ok' : 'err', ok ? mark('check', 'Report copied – paste it into an email or an issue.') : mark('error', 'Could not copy – select the text in the preview and copy it.'));
    } }, I('copy', 14), 'Copy report');
    const saveBtn = h('button', { class: 'btn ghost br-save', type: 'button', onclick: async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      say('', 'Packing the logs…');
      let r;
      try {
        r = await window.ccs.bugSaveDiagnostics();
      } catch (err) {
        r = { ok: false, error: err.message };
      }
      b.disabled = false;
      if (!r?.ok) return say('err', mark('error', r?.error || 'could not save the logs'));
      const where = r.shown || r.file;
      say('ok', mark('check', desktop ? `Saved ${String(r.file).replace(/^.*\//, '')} in Downloads.` : `Saved on the computer running domek.sh: ${where}.`), ' Drag the file into the GitHub issue to attach it – read it first if you like, it holds only the app’s logs.');
    } }, I('download', 14), 'Save full diagnostics…');
    // a fresh link for the current text (debounced); the button waits for it, so a click opens it at once (iOS)
    function link() {
      openBtn.disabled = true;
      sendable();
      clearTimeout(v.timer);
      const seq = ++v.seq;
      v.timer = setTimeout(async () => {
        let r;
        try {
          r = await window.ccs.bugReportUrl({ id: v.id, title: titleOf(title.value, what.value), body: preview.value });
        } catch (e) {
          r = { ok: false, error: e.message };
        }
        if (seq !== v.seq) return;
        if (!r?.ok) return say('err', mark('error', r?.error || 'could not build the link'));
        Object.assign(v, { url: r.url, shortened: !!r.shortened, savedTo: r.savedTo || null });
        // the link carries the masked text (paths, tokens) – the preview shows the same, unless the user is typing in it
        if (typeof r.body === 'string' && r.body !== preview.value && document.activeElement !== preview) preview.value = r.body;
        openBtn.disabled = false;
        sendable();
        if (v.sending) return; // keep "Sending…" on screen
        if (r.shortened) say('warn', mark('warning', `Too long for a link – GitHub gets a shortened copy${r.savedTo ? `; the full report is saved at ${r.savedTo}` : ''}. Copy report gives you all of it.`));
        else if (status.classList.contains('warn')) say('', '');
      }, 350);
    }
    function refresh() {
      if (!v.parts) return;
      if (!v.edited) preview.value = composeBody({ what: what.value, steps: steps.value, ...v.parts, includeErrors: withErr.checked });
      link();
    }
    const field = (label, el, extra = null) => h('div', { class: 'field br-field' }, h('label', {}, label, extra), el);
    const intro = h('div', { class: 'hint br-intro' }, 'Nothing is sent automatically. Below is exactly what goes into the report – edit anything. ', h('b', {}, 'Open on GitHub'), ' opens a public issue in your browser that you submit yourself.');
    const body = h(
      'div',
      { class: 'br-body' },
      intro,
      field('Title', title),
      field('What happened?', what),
      field('Steps to reproduce (optional)', steps),
      h('label', { class: 'chk-row br-errs' }, withErr, errLbl),
      h('div', { class: 'field br-field' }, h('div', { class: 'br-prev-head' }, h('label', {}, 'Report preview – this exact text is sent'), resetBtn), preview),
      status,
    );
    const foot = h('div', { class: 'br-foot' }, saveBtn, h('span', { class: 'spacer' }), copyBtn, openBtn, sendBtn);
    openModal(dialogBox('Report a bug', body, foot, 'bug-dlg'));
    preview.value = 'Building the report…';
    (async () => {
      let r;
      try {
        r = await window.ccs.bugReport({ mode: desktop ? 'desktop' : phone ? 'phone' : 'web', includeErrors: true });
      } catch (e) {
        r = { ok: false, error: e.message };
      }
      if (!r?.ok) return (preview.value = ''), say('err', mark('error', r?.error || 'could not build the report'));
      v.parts = r.parts;
      if (r.sendReady) showSend();
      errLbl.textContent = r.errorCount ? `Include recent errors (${r.errorCount} found in the last 7 days)` : 'Include recent errors (none found)';
      refresh();
      setTimeout(() => what.focus(), 30);
    })();
  }

  // ---------- Request a feature ----------
  // A title and a description – no logs, no diagnostics. The same flow as Report a bug: the server builds the link
  // (label enhancement, masked once more), "Open on GitHub" opens it in the browser, "Copy" is the fallback.
  /** The issue body – the same template as composeFeatureBody() in src/bugreport.js. */
  function composeFeatureBody({ idea = '' } = {}) {
    const text = String(idea).trim() || '_What would you like the app to do, and why would it help?_';
    return ['### The idea', text, '', '<sub>Requested from domek.sh – reviewed by the requester before sending.</sub>'].join('\n');
  }
  const featureTitleOf = (title, idea) => {
    const t = String(title || '').trim() || String(idea || '').trim().split('\n')[0].trim();
    return !t ? 'Feature request' : t.length > 80 ? `${t.slice(0, 79)}…` : t;
  };
  function featureRequestDlg() {
    const { h, I, mark, isPhone, openModal, dialogBox } = getCtx();
    const phone = typeof isPhone === 'function' && isPhone();
    const v = { id: Math.random().toString(36).slice(2, 12).padEnd(8, '0'), edited: false, url: null, shortened: false, seq: 0, timer: null };
    const title = h('input', { type: 'text', class: 'br-title fr-title', placeholder: 'Short summary, e.g. "Pause all automations for a day"', maxlength: '120', oninput: () => refresh() });
    const idea = h('textarea', { class: 'br-what fr-idea', rows: '5', placeholder: 'What would you like the app to do? What problem would it solve for you?', spellcheck: 'true', oninput: () => refresh() });
    const preview = h('textarea', { class: 'br-preview fr-preview mono', rows: phone ? '7' : '8', spellcheck: 'false', 'aria-label': 'Request preview', oninput: () => ((v.edited = true), (resetBtn.hidden = false), link()), onblur: () => link() });
    const resetBtn = h('button', { class: 'btn ghost tiny br-reset', type: 'button', hidden: true, onclick: () => ((v.edited = false), (resetBtn.hidden = true), refresh()) }, 'Rebuild from the fields');
    const status = h('div', { class: 'hint br-status', role: 'status' });
    const say = (cls, ...t) => {
      status.className = `hint br-status ${cls}`;
      status.replaceChildren(...t);
    };
    const openBtn = h('button', { class: 'btn primary br-open', type: 'button', disabled: true, onclick: () => {
      if (!v.url) return;
      window.open(v.url, '_blank', 'noopener,noreferrer'); // the browser opens it (desktop: the default browser)
      say('ok', mark('check', v.shortened ? 'Opened on GitHub – the link carries a shortened copy (Copy gives you all of it). Review it there and press Submit.' : 'Opened on GitHub – review it there and press Submit.'));
    } }, I('external', 14), 'Open on GitHub');
    const full = () => `# ${featureTitleOf(title.value, idea.value)}\n\n${preview.value}`;
    const copyBtn = h('button', { class: 'btn ghost br-copy', type: 'button', onclick: async () => {
      let ok = false;
      try {
        if (window.ccs.copyText) ok = await window.ccs.copyText(full());
        else {
          await navigator.clipboard.writeText(full());
          ok = true;
        }
      } catch {}
      say(ok ? 'ok' : 'err', ok ? mark('check', 'Copied – paste it into an email or an issue.') : mark('error', 'Could not copy – select the text in the preview and copy it.'));
    } }, I('copy', 14), 'Copy');
    // a fresh link for the current text (debounced); the button waits for it, so a click opens it at once (iOS)
    function link() {
      openBtn.disabled = true;
      clearTimeout(v.timer);
      const seq = ++v.seq;
      v.timer = setTimeout(async () => {
        let r;
        try {
          r = await window.ccs.bugReportUrl({ id: v.id, kind: 'feature', title: featureTitleOf(title.value, idea.value), body: preview.value });
        } catch (e) {
          r = { ok: false, error: e.message };
        }
        if (seq !== v.seq) return;
        if (!r?.ok) return say('err', mark('error', r?.error || 'could not build the link'));
        Object.assign(v, { url: r.url, shortened: !!r.shortened });
        if (typeof r.body === 'string' && r.body !== preview.value && document.activeElement !== preview) preview.value = r.body;
        openBtn.disabled = false;
        if (r.shortened) say('warn', mark('warning', 'Too long for a link – GitHub gets a shortened copy. Copy gives you all of it.'));
        else if (status.classList.contains('warn')) say('', '');
      }, 350);
    }
    function refresh() {
      if (!v.edited) preview.value = composeFeatureBody({ idea: idea.value });
      link();
    }
    const field = (label, el) => h('div', { class: 'field br-field' }, h('label', {}, label), el);
    const body = h(
      'div',
      { class: 'br-body' },
      h('div', { class: 'hint br-intro' }, 'Have an idea? Nothing is sent automatically – ', h('b', {}, 'Open on GitHub'), ' opens a new issue in your browser with the text below; you submit it yourself. No logs or system details are included.'),
      field('Title', title),
      field('Your idea', idea),
      h('div', { class: 'field br-field' }, h('div', { class: 'br-prev-head' }, h('label', {}, 'Preview – this exact text goes into the issue'), resetBtn), preview),
      status,
    );
    const foot = h('div', { class: 'br-foot' }, h('span', { class: 'spacer' }), copyBtn, openBtn);
    openModal(dialogBox('Request a feature', body, foot, 'bug-dlg feature-dlg'));
    refresh();
    setTimeout(() => title.focus(), 30);
  }

  window.zbDiag = { init, section, flush, bugReportDlg, featureRequestDlg, composeBody, composeFeatureBody, stats: () => ({ queued: queue.length, longtasks }) };
})();
