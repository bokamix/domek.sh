// Dictation: a microphone button next to a message field → local Whisper on the Mac → the text goes
// into the field (the user checks it and sends it). Recording: MediaRecorder; the audio is decoded and resampled in the
// page (AudioContext / OfflineAudioContext → 16 kHz mono 16-bit WAV, no ffmpeg anywhere) and sent through
// window.ccs.dictationTranscribe (Electron IPC / POST dictation/transcribe). Settings → Dictation: settingsSection().
// A classic script (like term-kit.js): window.zbDictation in the page, module.exports for tests.
'use strict';

(function () {
  const RATE = 16000;
  const MAX_MS = 5 * 60 * 1000; // a recording stops by itself after 5 minutes

  // ---------- pure helpers (tested in node) ----------

  /** Float32 samples (-1…1) at `rate` → 16-bit PCM WAV bytes (mono). */
  function wavBytes(samples, rate = RATE) {
    const n = samples.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (o, s) => {
      for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
    };
    str(0, 'RIFF');
    v.setUint32(4, 36 + n * 2, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); // PCM
    v.setUint16(22, 1, true); // mono
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str(36, 'data');
    v.setUint32(40, n * 2, true);
    // a typed array instead of DataView.setInt16 per sample (several times faster on a phone; every platform the
    // page runs on is little-endian, like WAV)
    const pcm = new Int16Array(buf, 44, n);
    toPcm16(samples, pcm);
    return new Uint8Array(buf);
  }
  /** Float32 samples → 16-bit PCM into `out` (at `at`). */
  function toPcm16(samples, out, at = 0) {
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i] || 0));
      out[at + i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  /** 16-bit PCM (kept as such while recording, 082) → WAV bytes: a header and one copy – no work per sample. */
  function wav16(pcm, rate = RATE) {
    const out = wavBytes(new Float32Array(0), rate);
    const all = new Uint8Array(44 + pcm.length * 2);
    all.set(out);
    const v = new DataView(all.buffer);
    v.setUint32(4, 36 + pcm.length * 2, true);
    v.setUint32(40, pcm.length * 2, true);
    all.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length * 2), 44);
    return all;
  }

  /** Text from the engine put into the field's value at the cursor: one space on each side where words would touch. */
  function insertAt(value, start, end, text) {
    const before = value.slice(0, start);
    const after = value.slice(end);
    const t = String(text || '').trim();
    if (!t) return { value, caret: start };
    const pre = before && !/\s$/.test(before) ? ' ' : '';
    const post = after && !/^\s/.test(after) ? ' ' : '';
    const v = before + pre + t + post + after;
    return { value: v, caret: (before + pre + t).length };
  }

  // live dictation. The field holds: text before · the working text (the engine's latest guess for the recording so
  // far, inserted with insertAt's spaces) · text after. `span` = {start, end} of the working part in the value; each
  // partial replaces only that part, the final transcript replaces it once more – text typed before stays as it was.

  /** The working text of `span` replaced with `text` (insertAt's spaces) → { value, span } of the new working part. */
  function liveReplace(value, span, text) {
    const before = value.slice(0, span.start);
    const after = value.slice(span.end);
    const r = insertAt(before + after, before.length, before.length, text);
    return { value: r.value, span: { start: before.length, end: before.length + r.value.length - before.length - after.length } };
  }

  /**
   * The field changed under the working text (the user typed, pasted, sent): where is the span now? An edit before it
   * shifts it, one after it leaves it; an edit touching it → null (the working text is the user's now – leave it alone).
   */
  function rebase(span, oldV, newV) {
    if (oldV === newV) return span;
    let p = 0;
    const max = Math.min(oldV.length, newV.length);
    while (p < max && oldV[p] === newV[p]) p++;
    let q = 0;
    while (q < max - p && oldV[oldV.length - 1 - q] === newV[newV.length - 1 - q]) q++;
    const oldEnd = oldV.length - q; // changed part of the old value: [p, oldEnd)
    const delta = newV.length - oldV.length;
    if (oldEnd <= span.start) return { start: span.start + delta, end: span.end + delta }; // typed right before it: before
    if (p >= span.end) return span;
    return null;
  }

  /** Float32 samples at `from` Hz → `to` Hz (16 kHz for Whisper): averaged, so higher frequencies do not alias. */
  function downsample(samples, from, to = RATE) {
    if (from === to) return Float32Array.from(samples);
    const ratio = from / to;
    const n = Math.floor(samples.length / ratio);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.floor(i * ratio);
      const b = Math.min(samples.length, Math.max(a + 1, Math.floor((i + 1) * ratio)));
      let s = 0;
      for (let j = a; j < b; j++) s += samples[j];
      out[i] = s / (b - a);
    }
    return out;
  }

  /** The end of a long working text (the terminal's one-line preview shows what was said last). */
  const tail = (t, n = 70) => (t.length > n ? `…${t.slice(-n).replace(/^\S*\s/, '')}` : t);

  const mb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n < 1e7 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e6)} MB`);
  const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  /** Is the shortcut Cmd+Shift+M (Mac) / Ctrl+Shift+M? */
  const isShortcut = (e) => (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && (e.code === 'KeyM' || String(e.key).toLowerCase() === 'm');

  // the ring around the mic shows the sound level live.

  /** Float32 samples → 0…1 for the ring: RMS on a dB scale (-55 dB = silence … -15 dB = loud speech). */
  function levelOf(samples) {
    let s = 0;
    const n = samples?.length || 0;
    for (let i = 0; i < n; i++) s += samples[i] * samples[i];
    const rms = n ? Math.sqrt(s / n) : 0;
    const db = 20 * Math.log10(rms + 1e-9);
    return Math.max(0, Math.min(1, (db + 55) / 40));
  }
  /**
   * The ring follows a louder sound at once and falls back slowly (no flicker between syllables). dt = ms since the
   * previous value (082: read once a frame, ~16 ms – the same speed as the old 85 ms steps).
   */
  const smoothLevel = (prev, x, dt = 85) => prev + (x - prev) * (1 - Math.pow(x > prev ? 0.4 : 0.82, Math.min(4, dt / 85)));

  // long dictation. Before, every preview sent the whole recording so far – at 2 minutes one preview took ~15 s on
  // the Mac (and the final ~17 s), the page copied and encoded megabytes of samples on its main thread every second
  // (the orb stuttered), and Whisper dropped whole sentences from a long recording. Now the recording is cut into
  // pieces at pauses ("commits", 8–25 s, each within one 30 s Whisper window): a piece is transcribed once, the previews
  // cover only what was said since the last cut, and the final text = the pieces + the last bit (< ~2 s after Done).
  // (pause: 0.2 s under VOICE_LVL – a gap between words or sentences, never inside a word; measured on Polish speech
  // the pauses between sentences were 0.2–0.35 s, so 0.35 s cut only by force at 25 s)
  const CHUNK = { min: 8, max: 25, pause: 0.2 };

  /** Where to cut the recording [from, now) (samples): the middle of the first pause after `min` s; after `max` s the quietest moment. -1 = not yet. */
  function findCut(ends, lvls, from, now, o = {}) {
    const rate = o.rate || RATE;
    const min = from + (o.min ?? CHUNK.min) * rate;
    const pause = (o.pause ?? CHUNK.pause) * rate;
    const quiet = o.quiet ?? VOICE_LVL;
    if (now < min) return -1;
    let run = -1;
    let longest = -1; // the middle of the longest quiet run so far
    let longLen = 0;
    let best = -1; // the middle of the quietest frame (the later one of equals)
    let bestLvl = Infinity;
    for (let i = 0; i < ends.length && ends[i] <= now; i++) {
      const start = i ? ends[i - 1] : 0;
      if (start < min) continue;
      if (lvls[i] < quiet) {
        if (run < 0) run = start;
        const len = ends[i] - run;
        if (len >= pause) return Math.round((run + ends[i]) / 2);
        if (len >= longLen) (longLen = len), (longest = Math.round((run + ends[i]) / 2));
      } else run = -1;
      if (lvls[i] <= bestLvl) {
        bestLvl = lvls[i];
        best = Math.round((start + ends[i]) / 2);
      }
    }
    if (now - from < (o.max ?? CHUNK.max) * rate) return -1;
    return longest > from ? longest : best > from ? best : -1;
  }
  /** Is there voice (a frame over VOICE_LVL) in [a, b)? Silence never goes to Whisper – it "hears" words in it. */
  function hasVoice(ends, lvls, a, b, quiet = VOICE_LVL) {
    for (let i = 0; i < ends.length; i++) {
      const start = i ? ends[i - 1] : 0;
      if (start >= b) break;
      if (ends[i] > a && lvls[i] >= quiet) return true;
    }
    return false;
  }
  /**
   * The texts of the pieces → one text. Whisper ends every piece with a full stop; when the next piece goes on in
   * lower case the sentence went on over the cut – that stop goes.
   */
  /**
   * Is a preview that heard [a, heardTo) good for the piece [a, cut)? Only when no voice lies between heardTo and cut –
   * either way: a preview that ran past a forced cut also holds words of the next piece (they would come twice).
   */
  const sameVoice = (ends, lvls, heardTo, cut) => !hasVoice(ends, lvls, Math.min(heardTo, cut), Math.max(heardTo, cut));
  function joinText(parts) {
    const ps = parts.map((t) => String(t || '').trim()).filter(Boolean);
    return ps.map((t, i) => (i < ps.length - 1 && /^\p{Ll}/u.test(ps[i + 1]) ? t.replace(/(\p{L})\.$/u, '$1') : t)).join(' ');
  }
  /** A streaming resampler `from` Hz → `to` Hz: averages, carries the fraction between calls (44.1 kHz too). */
  function makeResampler(from, to = RATE) {
    const ratio = from / to;
    let sum = 0;
    let n = 0;
    let t = 0;
    let lastV = 0;
    return (x) => {
      const out = new Float32Array(Math.floor((x.length + t) / ratio) + 2);
      let k = 0;
      for (let i = 0; i < x.length; i++) {
        sum += x[i];
        n++;
        t += 1;
        while (t >= ratio) {
          if (n) (lastV = sum / n), (sum = 0), (n = 0);
          out[k++] = lastV;
          t -= ratio;
        }
      }
      return out.subarray(0, k);
    };
  }

  // the language of one dictation is fixed once – short previews guess it badly (Polish heard as English). With the
  // Auto setting: the previews of the first seconds go in the language of the last dictation (if any), the first preview
  // of ≥ LOCK_S seconds lets Whisper detect it, a sure answer fixes it for the rest of the previews and the final.
  const LOCK_S = 3;
  // Seconds = seconds of voice (sound over VOICE_LVL), not of recording: a long pause before three words is no ground.
  const VOICE_LVL = 0.3; // ≈ -43 dB
  /** A result → the language to fix (or null): detected with p ≥ 0.5 after ≥ LOCK_S s of voice. */
  function langLock(r, secs) {
    if (!r?.ok || r.skipped || !r.lang || r.lang === 'auto' || r.langP == null) return null; // a fixed setting: no need
    return secs >= LOCK_S && r.langP >= 0.5 ? r.lang : null;
  }
  /** The language to ask for: the fixed one; before that the last dictation's for short previews; else Auto (undefined). */
  const langFor = (locked, remembered, secs) => locked || (secs < LOCK_S && remembered) || undefined;

  const kit = { wavBytes, wav16, toPcm16, insertAt, liveReplace, rebase, downsample, mb, clock, isShortcut, levelOf, smoothLevel, langLock, langFor, findCut, hasVoice, sameVoice, joinText, makeResampler, CHUNK, LOCK_S, VOICE_LVL, RATE };
  if (typeof module !== 'undefined' && module.exports) module.exports = kit;
  if (typeof window === 'undefined') return;

  // ---------- page ----------

  const api = () => window.ccs || {};
  const I = (name, size = 16) => (window.icon ? window.icon(name, { size }) : document.createTextNode(''));
  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'class') e.className = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
    return e;
  }
  const fillEl = (e, ...kids) => {
    e.replaceChildren();
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
    return e;
  };
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  const shortcutLabel = isMac ? '⌘⇧M' : 'Ctrl+Shift+M';
  const idleTitle = `Dictate (${shortcutLabel}) – speech to text on this Mac, nothing leaves it`;

  /** The recording → 16 kHz mono WAV (decoded by the browser: webm/opus, mp4/aac, ogg …). */
  async function toWav(blob) {
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    try {
      const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
      const frames = Math.max(1, Math.ceil(audio.duration * RATE));
      const off = new OfflineAudioContext(1, frames, RATE);
      const src = off.createBufferSource();
      src.buffer = audio;
      src.connect(off.destination); // more channels are mixed down to one
      src.start();
      const out = await off.startRendering();
      return wavBytes(out.getChannelData(0), RATE);
    } finally {
      ctx.close?.().catch?.(() => {});
    }
  }

  // one dictation at a time in the page
  let active = null;
  const ctls = []; // all attached controls (for global ⌘⇧M shortcut)
  const MIC_KEY = 'zenobot.dictationMic';
  const savedMic = () => {
    try {
      return localStorage.getItem(MIC_KEY) || '';
    } catch {
      return '';
    }
  };
  const pickMimeType = () => {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
    for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
      try {
        if (MediaRecorder.isTypeSupported(t)) return t;
      } catch {}
    }
    return '';
  };
  const LANG_CYCLE = [
    { id: '', label: 'Auto' },
    { id: 'pl', label: 'PL' },
    { id: 'en', label: 'EN' },
  ];
  const visibleCtl = () => {
    for (const c of ctls) {
      const node = c.opts.input || c.btn;
      if (node && node.isConnected && node.offsetParent !== null && !node.closest('.hidden')) return c;
    }
    return null;
  };
  document.addEventListener('keydown', (e) => {
    if (!isShortcut(e)) return;
    if (e.defaultPrevented) return;
    const c = active?.ctl || visibleCtl();
    if (!c) return;
    e.preventDefault();
    e.stopPropagation();
    toggle(c);
  });

  /**
   * A microphone button for a message field.
   * opts: { input, sendBtn (the button goes before it), target() – the tab's object (its `draft` gets the text when
   *         the tab changed meanwhile), toast(text, kind), openSettings() – Settings → Dictation, modal(title, body) }
   */
  // no bar over the field. While dictating a round "orb" floats over the page (Siri-like): it breathes and grows
  // with the sound level, a tap on it = Done (the text goes in, the orb goes away), the small × beside it = Cancel.
  // The mic button only starts it. Phone: big, centred just above the message field (thumb, never over the field and
  // its working text); desktop: smaller, above the mic. A terminal (no field) shows its working text under the orb.
  let orb = null; // one dictation at a time → one orb in the page
  function orbEl() {
    if (orb) return orb;
    const glow = el('span', { class: 'dict-orb-glow', 'aria-hidden': 'true' });
    const ball = el('span', { class: 'dict-orb-ball', 'aria-hidden': 'true' });
    const core = el('button', { class: 'dict-orb', type: 'button', onclick: () => active && active.phase === 'listening' && stop() }, glow, ball, el('span', { class: 'dict-orb-ico' }));
    const x = el('button', { class: 'dict-orb-x', type: 'button', title: 'Cancel dictation (Esc)', 'aria-label': 'Cancel dictation', onclick: () => cancel() }, I('close', 14));
    const langBtn = el('button', {
      class: 'dict-orb-lang',
      type: 'button',
      title: 'Switch dictation language (Auto / PL / EN)',
      onclick: () => {
        if (!active || active.phase !== 'listening') return;
        const cur = active.lang || '';
        const idx = LANG_CYCLE.findIndex((l) => l.id === cur);
        const next = LANG_CYCLE[(idx + 1) % LANG_CYCLE.length];
        active.lang = next.id || null;
        try {
          if (next.id) localStorage.setItem(LANG_KEY, next.id);
          else localStorage.removeItem(LANG_KEY);
        } catch {}
        langBtn.textContent = next.label;
      },
    }, 'Auto');
    const time = el('div', { class: 'dict-orb-time', 'aria-hidden': 'true' });
    const warn = el('div', { class: 'dict-orb-warn hidden', 'aria-live': 'polite' }, 'No audio — check mic');
    const text = el('div', { class: 'dict-orb-text', 'aria-hidden': 'true' });
    const say = el('span', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
    const wrap = el('div', { class: 'dict-orb-wrap' }, langBtn, core, x);
    const box = el('div', { class: 'dict-orb-box hidden' }, time, wrap, warn, text, say);
    document.body.append(box);
    orb = { box, core, x, langBtn, time, warn, text, say, wrap, glow, ball, pos: '' };
    const relayout = () => active && placeOrb(active.ctl);
    window.addEventListener('resize', relayout);
    window.visualViewport?.addEventListener('resize', relayout);
    return orb;
  }
  /** Where the orb goes for this control (fixed, px): { cx, bottom, size }. */
  function placeOrb(ctl) {
    const o = orbEl();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const phone = vw < 700;
    const size = phone ? 92 : 64;
    let cx;
    let bottom;
    if (ctl.opts.input) {
      const form = ctl.opts.sendBtn?.closest('.chat-form') || ctl.opts.input.parentElement;
      let r = form.getBoundingClientRect();
      if (!r.width && !r.height) r = { top: vh, bottom: vh }; // the field went off screen meanwhile: bottom centre
      const b = ctl.btn.getBoundingClientRect();
      cx = phone || !b.width ? vw / 2 : b.left + b.width / 2;
      bottom = vh - r.top + (phone ? 20 : 14);
    } else {
      const area = ctl.bar?.parentElement || document.body; // the terminal's stack
      let r = area.getBoundingClientRect();
      if (!r.width && !r.height) r = { right: vw / 2 + 40 + size / 2, bottom: vh };
      cx = phone ? vw / 2 : r.right - 40 - size / 2;
      bottom = vh - r.bottom + 24;
    }
    const half = size / 2 + 14;
    cx = Math.max(half, Math.min(vw - half, cx));
    // written only when the place changed (it is checked 4× a second – each write re-laid out the orb)
    const pos = `${Math.round(cx)}|${Math.round(Math.max(8, bottom))}|${size}|${phone}`;
    if (pos === o.pos) return;
    o.pos = pos;
    o.box.style.left = `${Math.round(cx)}px`;
    o.box.style.bottom = `${Math.round(Math.max(8, bottom))}px`;
    o.box.style.setProperty('--orb', `${size}px`);
    o.box.classList.toggle('phone', phone);
  }

  function attach(opts) {
    const { input, sendBtn } = opts;
    if (!input || !sendBtn || input._dictation) return;
    const btn = el('button', { class: 'btn ghost attach-btn mic-btn', type: 'button', title: idleTitle, 'aria-label': 'Dictate', 'aria-pressed': 'false' }, I('mic', 18));
    sendBtn.before(btn);
    const ctl = { opts, btn, bar: null };
    input._dictation = ctl;
    ctls.push(ctl);
    btn.addEventListener('click', () => toggle(ctl));
    input.addEventListener('keydown', (e) => {
      if (isShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        toggle(ctl);
      } else if (e.key === 'Escape' && active?.ctl === ctl) {
        e.preventDefault();
        e.stopPropagation();
        cancel();
      }
    });
    return ctl;
  }

  /**
   * dictation for a terminal (xterm) – no text field: the page gives the button and an element in the terminal's
   * area (`bar` – 072: only its parent is used, to place the orb; it stays hidden), and deliver(target, text) puts the
   * text where it belongs (a bracketed paste into the PTY of the session the recording started in – never into the
   * terminal shown when it ends). The shortcut comes from the page too (xterm's key handler): toggle(ctl).
   * opts: { btn, bar, target(), deliver(target, text), toast, modal, openSettings }
   */
  function attachTerminal(opts) {
    const { btn, bar } = opts;
    if (!btn || !bar || btn._dictation) return btn?._dictation;
    bar.classList.add('hidden');
    btn.setAttribute('aria-pressed', 'false');
    const ctl = { opts, btn, bar };
    btn._dictation = ctl;
    ctls.push(ctl);
    setUi(ctl, null);
    btn.addEventListener('click', () => toggle(ctl));
    return ctl;
  }
  /** The phase of this control's dictation ('starting' | 'listening' | 'transcribing') or null. */
  const phaseOf = (ctl) => (active?.ctl === ctl ? active.phase : null);
  /** Cancels a dictation only when it is this control's (another field's recording goes on). */
  function cancelFor(ctl) {
    if (active?.ctl === ctl) cancel();
  }

  function toggle(ctl) {
    if (active?.ctl === ctl && active.phase === 'listening') return stop();
    if (active?.ctl === ctl) return; // starting / transcribing – a second tap must not throw the text away (× / Esc cancel)
    if (active) cancel();
    start(ctl);
  }

  function setUi(ctl, phase, extra) {
    const { btn } = ctl;
    btn.classList.toggle('rec', phase === 'listening');
    btn.classList.toggle('busy', phase === 'transcribing' || phase === 'starting');
    btn.setAttribute('aria-pressed', phase === 'listening' ? 'true' : 'false');
    btn.title = phase === 'listening' ? 'Done – put the text in' : phase === 'transcribing' ? 'Transcribing…' : idleTitle;
    if (!phase) {
      if (orb && (!active || active.ctl === ctl)) {
        orb.box.classList.add('hidden');
        restLevel(orb);
        orb.say.textContent = '';
      }
      return;
    }
    const o = orbEl();
    placeOrb(ctl);
    o.box.classList.remove('hidden');
    o.box.dataset.phase = phase;
    o.box.classList.toggle('term', !ctl.opts.input);
    if (phase !== 'listening') restLevel(o);
    fillEl(o.core.querySelector('.dict-orb-ico'), I(phase === 'transcribing' ? 'loader' : phase === 'listening' ? 'check' : 'mic', 26));
    o.core.setAttribute('aria-label', phase === 'listening' ? 'Done – put the dictated text in' : phase === 'transcribing' ? 'Transcribing' : 'Starting the microphone');
    o.core.title = phase === 'listening' ? 'Tap when done – the text goes in' : phase === 'transcribing' ? 'Transcribing…' : 'Starting the microphone…';
    o.time.textContent = phase === 'listening' ? clock(extra || 0) : phase === 'transcribing' ? 'Transcribing…' : 'Starting…';
    if (o.langBtn) {
      const lc = LANG_CYCLE.find((l) => l.id === (active?.lang || '')) || LANG_CYCLE[0];
      o.langBtn.textContent = lc.label;
      o.langBtn.classList.toggle('hidden', phase !== 'listening');
    }
    if (o.warn) o.warn.classList.add('hidden');
    // 060 / 067: a terminal gets the working text only here (never into the PTY before Done)
    o.text.textContent = !ctl.opts.input && active?.ctl === ctl ? tail(active.work || '') : '';
    o.say.textContent = phase === 'listening' ? 'Listening – tap the round button when done, Escape cancels' : phase === 'transcribing' ? 'Transcribing…' : 'Starting the microphone…';
  }
  /** The time while listening (under… above the orb). */
  function showTime(ctl, ms) {
    if (orb && active?.ctl === ctl) {
      const t = clock(ms);
      if (orb.time.textContent !== t) orb.time.textContent = t; // once a second, not 4× (each write = a re-layout)
      placeOrb(ctl); // the field grows / the keyboard comes: the orb stays just above it
    }
  }

  /**
   * the sound level → the orb, once a frame (requestAnimationFrame), read from an AnalyserNode: only `transform`
   * and `opacity` of the ball and its glow are written (no layout, no paint – the compositor moves them). Before, a CSS
   * variable on the whole box changed ~12× a second and a 90 ms transition chased it (steps, style work on the box and
   * its text). Reduced motion: no scaling – the CSS variable --lvl on the orb only, ~10× a second (brightness/rim).
   */
  function startLevel(me) {
    const an = me.audio?.an;
    if (!an || typeof requestAnimationFrame !== 'function') return;
    const o = orbEl();
    const buf = new Float32Array(an.fftSize);
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let lvl = 0;
    let shown = -1;
    let last = 0;
    let lastVar = 0;
    const frame = (t) => {
      if (active !== me || me.phase !== 'listening' || me.audio?.an !== an) return void (me.raf = 0);
      me.raf = requestAnimationFrame(frame);
      try {
        an.getFloatTimeDomainData(buf);
      } catch {
        return;
      }
      lvl = smoothLevel(lvl, levelOf(buf), last ? t - last : 16);
      last = t;
      if (Math.abs(lvl - shown) < 0.004) return;
      if (still) {
        if (t - lastVar < 100) return;
        lastVar = t;
        shown = lvl;
        return void o.wrap.style.setProperty('--lvl', lvl.toFixed(3));
      }
      shown = lvl;
      o.ball.style.transform = `scale(${(1 + lvl * 0.2).toFixed(4)})`;
      o.glow.style.transform = `scale(${(0.86 + lvl * 0.5).toFixed(4)})`;
      o.glow.style.opacity = (0.3 + lvl * 0.6).toFixed(3);
    };
    me.raf = requestAnimationFrame(frame);
  }
  /** The orb at rest (not listening). */
  function restLevel(o) {
    o.wrap.style.removeProperty('--lvl');
    o.ball.style.transform = '';
    o.glow.style.transform = '';
    o.glow.style.opacity = '';
  }

  // ---------- 067: live text ----------

  /**
   * Recording for the previews: the microphone's samples from an AudioContext, kept at 16 kHz (live = 067's previews
   * on) with a level per piece (the cuts at pauses, 082; the voiced seconds for the language lock, 072). 082: the samples
   * come from an AudioWorklet (dictation-worklet.js – off the main thread, nothing lost when the page is busy); where
   * there is none (an old browser, a page from file:// that cannot load it) from a ScriptProcessor as before – then the
   * final text comes from the whole recording (MediaRecorder), since that capture may have gaps. The orb: startLevel.
   */
  async function startPcm(me, live = true) {
    let ctx;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();
      const src = ctx.createMediaStreamSource(me.stream);
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      src.connect(an);
      me.audio = { ctx, src, an, node: null };
      Object.assign(me, { capturing: true, live16: live, buf: new Int16Array(live ? RATE * 30 : 0), len: 0, ends: [], lvls: [], voiced: 0, resample: makeResampler(ctx.sampleRate) });
      ctx.resume?.().catch?.(() => {});
      startLevel(me);
      let node = null;
      try {
        if (ctx.audioWorklet && window.AudioWorkletNode) {
          await ctx.audioWorklet.addModule('dictation-worklet.js');
          if (me.audio?.ctx !== ctx) return; // stopped meanwhile
          node = new AudioWorkletNode(ctx, 'zb-dictation-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
          node.port.onmessage = (e) => {
            onPcm(me, e.data.pcm, ctx.sampleRate);
            if (e.data.flushed) me.onFlushed?.();
          };
          me.safe = true;
        }
      } catch {
        node = null;
      }
      if (me.audio?.ctx !== ctx) return;
      if (!node) {
        node = ctx.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (e) => onPcm(me, e.inputBuffer.getChannelData(0), ctx.sampleRate);
        me.safe = false;
      }
      src.connect(node);
      node.connect(ctx.destination); // a node runs only when connected; it outputs silence
      me.audio.node = node;
      if (live) me.liveTick = setInterval(() => pump(me, true), 1000);
    } catch {
      if (me.audio?.ctx === ctx) stopPcm(me);
      me.safe = false; // no previews – the final transcript works as before
    }
  }
  /** One piece of the microphone (ctx rate) → the 16 kHz recording + its level (one "frame" for the cuts). */
  function onPcm(me, raw, rate) {
    if (!me.capturing || me.cancelled) return;
    const lvl = levelOf(raw);
    if (lvl >= VOICE_LVL) me.voiced += raw.length / rate; // for the language lock
    if (!me.live16) return;
    const part = me.resample(raw);
    if (me.len + part.length > me.buf.length) {
      const nb = new Int16Array(Math.max(me.buf.length * 2, me.len + part.length));
      nb.set(me.buf.subarray(0, me.len));
      me.buf = nb;
    }
    toPcm16(part, me.buf, me.len); // kept as 16-bit: a request is a header + one copy (082)
    me.len += part.length;
    me.ends.push(me.len);
    me.lvls.push(lvl);
  }
  /** Done: the worklet hands over what it still holds (the end of the last word), then capture stops. */
  function flushPcm(me) {
    const port = me.safe && me.audio?.node?.port;
    if (!port) return void (me.capturing = false), Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        me.capturing = false;
        me.onFlushed = null;
        resolve();
      };
      me.onFlushed = done;
      setTimeout(done, 300);
      port.postMessage('flush');
    });
  }
  function stopPcm(me) {
    clearInterval(me.liveTick);
    if (me.raf) cancelAnimationFrame(me.raf);
    me.raf = 0;
    me.capturing = false;
    const a = me.audio;
    me.audio = null;
    if (!a) return;
    try {
      if (a.node) {
        a.node.onaudioprocess = null;
        if (a.node.port) a.node.port.onmessage = null;
        a.node.disconnect();
      }
      a.src.disconnect();
    } catch {}
    a.ctx.close?.().catch?.(() => {});
  }

  /**
   * the next step of the live text – one request of this dictation at a time; a cut piece goes first (it may
   * overtake a preview on its way: the engine drops a running preview for it), then a preview of what was said since
   * the last cut. Called every second (tick: a preview may start), after each answer, and by the final.
   */
  function pump(me, tick = false) {
    if (me.cancelled || !me.live16 || !me.buf) return;
    if (me.phase === 'listening') {
      const cut = findCut(me.ends, me.lvls, me.done, me.len);
      if (cut > me.done) {
        me.commits.push({ a: me.done, b: cut });
        me.done = cut;
      }
    }
    if (me.inflight === 'commit') return;
    if (me.commits.length) {
      // a preview on its way that hears all the voice of the piece (the user paused): its answer will be the piece's text
      const q = me.inflight === 'partial' && me.asked;
      if (q && q.a === me.commits[0].a && sameVoice(me.ends, me.lvls, q.b, me.commits[0].b)) return;
      return void sendCommit(me, me.commits.shift());
    }
    if (!tick || me.inflight || me.phase !== 'listening' || active !== me) return;
    preview(me);
  }
  /** The last preview's text, when it heard all the voice of [a, b) – then the piece needs no engine run of its own. */
  const previewFor = (me, a, b) => {
    const p = me.preview;
    return p && p.a === a && sameVoice(me.ends, me.lvls, p.b, b) ? p.text : undefined;
  };

  /** The language of a piece: the fixed one; before that the last dictation's (short) or Auto; the final: the guess too. */
  const pieceLang = (me, final) => langFor(me.lang, rememberedLang(), me.voiced) || (final ? me.guess : undefined);

  /** A cut piece (or the final's last bit) → its text, once; silence → '' without asking the engine. */
  async function sendCommit(me, c) {
    me.inflight = 'commit';
    me.seq++; // a preview on its way is stale now
    const heard = previewFor(me, c.a, c.b);
    let text = heard ?? '';
    if (heard == null && hasVoice(me.ends, me.lvls, c.a, c.b)) {
      let r;
      try {
        r = await api().dictationTranscribe(wav16(me.buf.subarray(c.a, c.b), RATE), { language: pieceLang(me, c.final) });
      } catch (e) {
        r = { ok: false, error: e.message || String(e) };
      }
      if (!r?.ok || r.skipped) me.chunkErr = r || { ok: false };
      else {
        lockLang(me, r, c.final ? Math.max(LOCK_S, me.voiced) : me.voiced);
        showLang(me);
        if (r.lang && r.lang !== 'auto') me.guess = r.lang;
        text = r.text || '';
      }
    }
    me.inflight = null;
    if (me.cancelled) return c.resolve?.();
    me.doneText.push(text);
    c.resolve?.();
    // nothing said since the cut: the pieces alone (else the next preview shows pieces + what is said now)
    if (me.phase === 'listening' && active === me && (me.lang || me.langFixed) && !hasVoice(me.ends, me.lvls, me.done, me.len)) showWork(me, joinText(me.doneText));
    pump(me);
  }

  /** One preview: what was said since the last cut → the engine (skipped while another request runs: one at a time). */
  async function preview(me) {
    const a = me.done;
    const b = me.len;
    if (b - a < RATE * 0.8 || b === me.sentLen) return; // under a second, or nothing new
    me.sentLen = b;
    if (!hasVoice(me.ends, me.lvls, a, b)) {
      // only silence: no preview (Whisper "hears" words like "you" in it); none at all after 4 s → "No audio — check mic"
      if (orb?.warn && active === me && Date.now() - (me.t0 || 0) > 4000 && !(me.voiced > 0)) orb.warn.classList.remove('hidden');
      return;
    }
    if (orb?.warn && active === me) orb.warn.classList.add('hidden');
    me.inflight = 'partial';
    me.asked = { a, b };
    const voiced = me.voiced;
    const seq = ++me.seq;
    let r = null;
    try {
      r = await api().dictationTranscribe(wav16(me.buf.subarray(a, b), RATE), { partial: true, language: langFor(me.lang, rememberedLang(), voiced) });
    } catch {}
    if (me.inflight === 'partial') me.inflight = me.asked = null;
    if (me.cancelled || seq !== me.seq || active !== me) return; // stale: a cut / Cancel came
    if (r?.ok && !r.skipped) {
      lockLang(me, r, voiced);
      showLang(me);
      if (r.langP == null) me.langFixed = true; // a language was named (the setting / the last dictation's): no detection
      // a guess on a few words (Auto, nothing fixed yet) is not shown: it may be in the wrong language (072)
      if (r.langP == null || me.lang) {
        me.preview = { a, b, text: r.text || '' };
        if (me.phase === 'listening') showWork(me, joinText([...me.doneText, r.text || '']));
      }
    }
    pump(me); // a piece waiting for this answer goes now (with its text, or to the engine)
  }

  /**
   * the final text from the pieces: the pieces still on their way + the last bit since the last cut (the last
   * preview's text when it already heard all of it and only silence came after). null = use the whole recording.
   */
  async function chunkedFinal(me) {
    if (!me.safe || !me.live16 || !me.buf || me.chunkErr) return null;
    let a = me.done;
    const b = me.len;
    me.done = b;
    // a cut piece not sent yet goes with the last bit in one request (one engine run less) when both fit one window;
    // not one the last preview already heard (that one costs nothing)
    while (me.commits.length && b - me.commits[me.commits.length - 1].a <= 28 * RATE && previewFor(me, me.commits[me.commits.length - 1].a, me.commits[me.commits.length - 1].b) == null) a = me.commits.pop().a;
    await new Promise((resolve) => {
      me.commits.push({ a, b, final: true, resolve });
      pump(me);
    });
    if (me.chunkErr) return null;
    const text = joinText(me.doneText);
    // nothing from the pieces (speech too quiet for the cuts' threshold): the whole recording goes to Whisper as before
    return text ? { ok: true, text } : null;
  }

  // the language of the last dictation (this browser) – the first previews of the next one go in it
  const LANG_KEY = 'zenobot.dictationLang';
  function rememberedLang() {
    try {
      return localStorage.getItem(LANG_KEY) || undefined;
    } catch {
      return undefined;
    }
  }
  /** The orb's language button names the fixed language. */
  function showLang(me) {
    if (orb?.langBtn && active === me && me.lang && me.phase === 'listening') orb.langBtn.textContent = me.lang.toUpperCase();
  }
  function lockLang(me, r, secs) {
    if (me.lang) return;
    const l = langLock(r, secs);
    if (!l) return;
    me.lang = l;
    try {
      localStorage.setItem(LANG_KEY, l);
    } catch {}
  }

  function showWork(me, text) {
    me.work = text;
    const { ctl } = me;
    if (ctl.opts.deliver) {
      if (orb && active === me) orb.text.textContent = tail(text); // under the orb
      return;
    }
    if (!me.live) return;
    if (!liveSync(me)) return;
    const { input } = ctl.opts;
    const old = me.live.span;
    const focused = document.activeElement === input;
    const s0 = input.selectionStart;
    const s1 = input.selectionEnd;
    const r = liveReplace(input.value, old, text);
    const delta = r.value.length - input.value.length;
    input.value = r.value;
    me.live.span = r.span;
    me.live.lastValue = r.value;
    if (focused && s0 != null) {
      // the caret stays where the user had it (never focus() here: the card's "Other" field keeps its focus – 061)
      // (a caret right where the dictation started rides along at the end of the working text)
      const move = (pos) => (pos < old.start ? pos : pos >= old.end ? pos + delta : r.span.end);
      try {
        input.setSelectionRange(move(s0), move(s1));
      } catch {}
    }
    input.dispatchEvent(new Event('input', { bubbles: true })); // autoGrow
    mirror(me);
  }

  /**
   * Is the working text still where we left it? The tab changed (the field shows another tab now) or the user edited the
   * working text itself → the live text is given up (it stays as plain text; the final goes in like before 067).
   */
  function liveSync(me) {
    const lv = me.live;
    if (!lv) return false;
    const { input } = me.ctl.opts;
    if (me.ctl.opts.target && me.ctl.opts.target() !== me.target) return void dropLive(me, true), false;
    if (input.value !== lv.lastValue) {
      const span = rebase(lv.span, lv.lastValue, input.value);
      if (!span) {
        me.liveUserEdited = true; // user took ownership of the working text – never duplicate it on Done
        dropLive(me);
        return false;
      }
      lv.span = span;
      lv.lastValue = input.value;
    }
    return true;
  }
  /** Gives the live text up; away = the tab changed: its saved draft loses the working text (the final is added there). */
  function dropLive(me, away) {
    const lv = me.live;
    if (!lv) return;
    if (away && me.target && me.target.draft === lv.lastValue) me.target.draft = restored(lv);
    clearInterval(me.syncTick);
    me.ctl.opts.input?.removeEventListener('input', lv.onInput);
    mirrorOff(me);
    me.live = null;
  }
  /** The value without the working text: what was there before (a selection the dictation replaced comes back). */
  const restored = (lv) => lv.lastValue.slice(0, lv.span.start) + lv.sel + lv.lastValue.slice(lv.span.end);

  /** The working text shown dimmed: a copy of the field behind it (the field's own text transparent while live). */
  function mirror(me) {
    const lv = me.live;
    const { input } = me.ctl.opts;
    if (!lv || lv.span.end <= lv.span.start) return mirrorOff(me);
    let m = lv.mirror;
    const parent = input.parentElement;
    if (!m) {
      m = lv.mirror = el('div', { class: 'dict-mirror', 'aria-hidden': 'true' });
      if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
      parent.insertBefore(m, input);
      lv.onScroll = () => (m.scrollTop = input.scrollTop);
      input.addEventListener('scroll', lv.onScroll);
      if (typeof ResizeObserver !== 'undefined') {
        lv.ro = new ResizeObserver(() => me.live && mirror(me));
        lv.ro.observe(input);
      }
      input.classList.add('dict-live');
    }
    const cs = getComputedStyle(input);
    for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textAlign', 'textIndent', 'tabSize', 'paddingTop', 'paddingLeft', 'paddingBottom', 'boxSizing', 'borderTopWidth', 'borderLeftWidth', 'borderBottomWidth', 'borderRightWidth', 'borderRadius']) m.style[k] = cs[k];
    const scrollbar = Math.max(0, input.offsetWidth - input.clientWidth - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth));
    m.style.paddingRight = `${parseFloat(cs.paddingRight) + scrollbar}px`;
    Object.assign(m.style, { position: 'absolute', zIndex: '0', margin: '0', borderStyle: 'solid', borderColor: 'transparent', pointerEvents: 'none', overflow: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', left: `${input.offsetLeft}px`, top: `${input.offsetTop}px`, width: `${input.offsetWidth}px`, height: `${input.offsetHeight}px` });
    const v = input.value;
    const key = `${lv.span.start}:${lv.span.end}:${v}`;
    if (lv.mirrorKey !== key) {
      lv.mirrorKey = key; // the text is rebuilt only when it changed
      fillEl(m, v.slice(0, lv.span.start), el('span', { class: 'dict-work' }, v.slice(lv.span.start, lv.span.end)), v.slice(lv.span.end), '​');
    }
    m.scrollTop = input.scrollTop;
  }
  function mirrorOff(me) {
    const lv = me.live;
    const { input } = me.ctl.opts;
    input?.classList.remove('dict-live');
    if (!lv?.mirror) return;
    input.removeEventListener('scroll', lv.onScroll);
    lv.ro?.disconnect?.();
    lv.ro = null;
    lv.mirror.remove();
    lv.mirror = null;
    lv.mirrorKey = null;
  }

  /** Why the microphone cannot work here (plain http on a phone) – an instruction, not an error. */
  function insecureHelp(ctl) {
    const host = location.host;
    const body = el(
      'div',
      { class: 'dict-help' },
      el('p', {}, 'The browser lets a page use the microphone only over HTTPS (or on this computer as localhost). This page is open over plain http, so dictation cannot start here.'),
      el('p', {}, 'Open domek.sh over HTTPS – for example with Tailscale on the Mac that runs domek serve:'),
      el('pre', { class: 'dict-cmd' }, `tailscale serve --bg ${host.split(':')[1] || '7788'}`),
      el('p', { class: 'hint' }, 'Then open the https://…ts.net address it prints. The speech is still turned into text on the Mac.'),
    );
    ctl.opts.modal ? ctl.opts.modal('Dictation needs HTTPS', body) : ctl.opts.toast?.('Dictation needs HTTPS (e.g. tailscale serve)', 'warn');
  }

  async function start(ctl) {
    if (!window.isSecureContext) return insecureHelp(ctl);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      return ctl.opts.toast?.('This browser does not support microphone recording', 'warn');
    }
    if (!api().dictationStatus) return ctl.opts.toast?.('Dictation is not available here', 'warn');
    const me = (active = { ctl, phase: 'starting', target: ctl.opts.target?.(), cancelled: false });
    setUi(ctl, 'starting');
    let st;
    try {
      st = await api().dictationStatus();
    } catch (e) {
      st = { ok: false, error: e.message };
    }
    if (me.cancelled) return;
    if (!st?.ok || !st.ready) {
      finish(me);
      if (!st?.ok) return ctl.opts.toast?.(`Dictation: ${st?.error || 'not available'}`, 'err');
      return ctl.opts.openSettings ? ctl.opts.openSettings(st.engine?.ok ? 'model' : 'engine') : ctl.opts.toast?.('Set up dictation in Settings', 'info');
    }
    let stream;
    try {
      const micId = savedMic();
      const audio = { channelCount: 1, echoCancellation: true, noiseSuppression: true, ...(micId ? { deviceId: { ideal: micId } } : {}) };
      stream = await navigator.mediaDevices.getUserMedia({ audio });
    } catch (e) {
      finish(me);
      return ctl.opts.toast?.(e?.name === 'NotAllowedError' ? 'Microphone access was refused – allow it for this page (and in System Settings → Privacy → Microphone)' : `Microphone: ${e.message || e.name}`, 'err');
    }
    if (me.cancelled) return void stream.getTracks().forEach((t) => t.stop());
    me.stream = stream;
    me.chunks = [];
    const mimeType = pickMimeType();
    const rec = (me.rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream));
    rec.ondataavailable = (e) => e.data?.size && me.chunks.push(e.data);
    rec.onstop = async () => {
      rec.onstop = null; // once
      await me.flushed; // the worklet's last samples are in
      if (me.cancelled) return;
      release(me); // the microphone goes off only after the recorder has handed over its last piece
      transcribe(me);
    };
    rec.start(250);
    me.phase = 'listening';
    me.t0 = Date.now();
    // live text – previews about every second while the user speaks (an older server / app: only the final)
    me.seq = 0;
    Object.assign(me, { done: 0, doneText: [], commits: [], inflight: null, preview: null, chunkErr: null, flushed: Promise.resolve() }); // the pieces
    me.work = '';
    if (api().dictationLive) {
      const { input } = ctl.opts;
      if (input) {
        const s = input.selectionStart ?? input.value.length;
        const e = input.selectionEnd ?? s;
        me.live = { span: { start: s, end: e }, sel: input.value.slice(s, e), lastValue: input.value, mirror: null };
        // the copy behind the field follows every change, not only the previews: typing, a send or a tab switch that
        // set the value without an input event (the field's own text is transparent while the copy is shown)
        const sync = () => me.live && liveSync(me) && mirror(me);
        me.live.onInput = sync;
        input.addEventListener('input', sync);
        // the tick only compares (a change without an input event); the copy is rebuilt only when something changed
        me.syncTick = setInterval(() => me.live && (input.value !== me.live.lastValue || (ctl.opts.target && ctl.opts.target() !== me.target)) && sync(), 250);
      }
    }
    startPcm(me, !!api().dictationLive); // the orb's level always, the previews only with a live-capable API
    setUi(ctl, 'listening', 0);
    me.tick = setInterval(() => {
      const ms = Date.now() - me.t0;
      if (ms >= MAX_MS) return stop();
      showTime(ctl, ms);
    }, 250);
    document.addEventListener('keydown', escKey, true);
  }

  function escKey(e) {
    if (e.key === 'Escape' && active) {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }
  }

  function release(me) {
    clearInterval(me.tick);
    stopPcm(me);
    me.stream?.getTracks().forEach((t) => t.stop());
    document.removeEventListener('keydown', escKey, true);
  }
  function finish(me) {
    release(me);
    if (active === me) active = null;
    setUi(me.ctl, null);
  }

  function stop() {
    const me = active;
    if (!me || me.phase !== 'listening') return;
    me.phase = 'transcribing';
    setUi(me.ctl, 'transcribing');
    clearInterval(me.tick);
    try {
      me.flushed = flushPcm(me); // 082
      me.rec.stop(); // → onstop → transcribe
    } catch {
      finish(me);
      dropLive(me); // the working text stays as plain text
    }
  }

  function cancel() {
    const me = active;
    if (!me) return;
    me.cancelled = true;
    try {
      if (me.rec && me.rec.state !== 'inactive') {
        me.rec.onstop = null;
        me.rec.stop();
      }
    } catch {}
    finish(me);
    clearLive(me); // the working text goes away, the field is as it was
  }

  /** The working text taken out of the field (Cancel, nothing heard). */
  function clearLive(me) {
    if (!me.live) return;
    if (liveSync(me)) {
      const { input } = me.ctl.opts;
      const v = restored(me.live);
      if (v !== input.value) {
        const caret = me.live.span.start + me.live.sel.length;
        input.value = v;
        if (document.activeElement === input)
          try {
            input.setSelectionRange(caret, caret);
          } catch {}
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    dropLive(me);
  }

  /** the final transcript in place of the working text. false = no live text to replace (put() as before). */
  function putLive(me, text) {
    if (!me.live) return false;
    const { ctl } = me;
    if (ctl.opts.target && ctl.opts.target() !== me.target) {
      // another tab is on screen: its saved draft still holds the working text → the final goes exactly there
      const lv = me.live;
      if (me.target?.draft === lv.lastValue) {
        me.target.draft = liveReplace(lv.lastValue, lv.span, text).value;
        dropLive(me);
        ctl.opts.toast?.('Dictated text added to the other tab’s message', 'info');
        return true;
      }
      dropLive(me, true);
      return false;
    }
    if (!liveSync(me)) return false;
    const { input } = ctl.opts;
    const r = liveReplace(input.value, me.live.span, text);
    const oldSpan = me.live.span;
    const inserted = r.value.slice(oldSpan.start, r.span.end);
    dropLive(me);
    input.focus();
    if (window.zbUx?.replaceField) window.zbUx.replaceField(input, oldSpan.start, oldSpan.end, inserted);
    else {
      input.value = r.value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    try {
      input.setSelectionRange(r.span.end, r.span.end);
    } catch {}
    return true;
  }

  async function transcribe(me) {
    if (me.cancelled) return;
    const { ctl } = me;
    let r;
    try {
      r = await chunkedFinal(me); // the pieces + the last bit
      if (me.cancelled) return;
      if (!r) {
        // the whole recording (no live pieces: an older API, no worklet, a piece failed)
        let wav = null;
        const blob = new Blob(me.chunks, { type: me.rec.mimeType || pickMimeType() || 'audio/mp4' });
        if (blob.size) {
          try {
            wav = await toWav(blob);
          } catch {}
        }
        // iOS Safari fallback: if decodeAudioData fails on fragmented MediaRecorder chunks, use captured 16 kHz PCM
        if (!wav && me.buf && me.len > 0) wav = wav16(me.buf.subarray(0, me.len), RATE);
        if (!wav) throw new Error('nothing was recorded');
        if (me.cancelled) return;
        // the final in the language fixed from the previews (none fixed: Whisper detects it on the whole recording)
        r = await api().dictationTranscribe(wav, me.lang ? { language: me.lang } : undefined);
        if (!me.lang && r?.ok && r.langP >= 0.5) lockLang(me, r, LOCK_S); // remembered for the next one
        if (r?.ok && r.text) window.zbLearnAuto?.('dictation'); // Learn – "Talk instead of typing"
      }
    } catch (e) {
      r = { ok: false, error: e.message || String(e) };
    }
    if (me.cancelled) return;
    finish(me);
    if (!r?.ok) {
      // the final failed – the last working text stays in the field as plain text (better than losing it);
      // a terminal keeps nothing (only a final transcript goes into a PTY)
      if (me.live) dropLive(me);
      if ((r?.needModel || r?.needEngine) && ctl.opts.openSettings) return ctl.opts.openSettings(r.needEngine ? 'engine' : 'model');
      return ctl.opts.toast?.(`Dictation: ${r?.error || 'failed'}`, 'err');
    }
    if (!r.text) {
      clearLive(me);
      return ctl.opts.toast?.('No speech heard', 'info');
    }
    if (ctl.opts.deliver) return ctl.opts.deliver(me.target, r.text); // a terminal
    if (me.liveUserEdited) return; // user manually edited the live working text – don't duplicate it
    if (putLive(me, r.text)) return;
    put(ctl, me.target, r.text);
  }

  /** The text into the field – or, when another tab is on screen now, into that tab's draft (never into a stranger's field). */
  function put(ctl, target, text) {
    const { input } = ctl.opts;
    const now = ctl.opts.target?.();
    if (target && now !== target) {
      target.draft = insertAt(target.draft || '', (target.draft || '').length, (target.draft || '').length, text).value;
      return ctl.opts.toast?.('Dictated text added to the other tab’s message', 'info');
    }
    const s = input.selectionStart ?? input.value.length;
    const e = input.selectionEnd ?? s;
    const r = insertAt(input.value, s, e, text);
    const ins = r.value.slice(s, r.value.length - (input.value.length - e));
    input.focus();
    if (window.zbUx?.replaceField) window.zbUx.replaceField(input, s, e, ins);
    else {
      input.value = r.value;
      input.dispatchEvent(new Event('input', { bubbles: true })); // autoGrow, drafts, notices follow
    }
    try {
      input.setSelectionRange(r.caret, r.caret);
    } catch {}
  }

  // ---------- Settings → Dictation ----------

  /** The Dictation section (engine, language, models with download / delete). focus: 'engine' | 'model' – a hint on top. */
  // 063 G (062 P3-3): in its own dialog (titled "Dictation") no second title; one model choice (radio rows) + one
  // button for the chosen model (Download / Delete); the paths folded under "Where the files are"
  function settingsSection(focus, { inDialog = false } = {}) {
    const box = el('div', { class: 'settings-sec dictation-settings' }, inDialog ? null : el('div', { class: 'set-title' }, I('mic', 16), 'Dictation'));
    const body = el('div', { class: 'dict-set' }, el('div', { class: 'hint' }, 'Reading…'));
    box.append(body);
    let timer = null;
    let busy = false;
    const call = async (fn, ...args) => {
      if (busy) return;
      busy = true;
      try {
        render(await api()[fn](...args));
      } catch (e) {
        fillEl(body, el('div', { class: 'hint err' }, e.message));
      } finally {
        busy = false;
      }
    };
    let first = true;
    const poll = async () => {
      timer = null;
      if (!first && !box.isConnected) return; // the dialog was closed – stop polling
      first = false;
      try {
        render(await api().dictationStatus());
      } catch {}
    };
    function render(st) {
      if (!st?.ok) return void fillEl(body, el('div', { class: 'hint err' }, st?.error || 'Dictation is not available here'));
      const kids = [];
      kids.push(el('div', { class: 'hint' }, 'Speak instead of typing: the mic button next to a message field or in a terminal’s header (', shortcutLabel, '). Whisper turns speech into text on this Mac – the audio never leaves it. A round button floats over the page while you speak and follows your voice; the text shows up dimmed in the field and is finished when you tap the round button (× or Esc cancels; in a terminal: pasted at the prompt, without Enter); you check it and send.'));
      if (!st.engine.ok) {
        kids.push(
          el(
            'div',
            { class: `dict-engine missing${focus === 'engine' ? ' focus' : ''}` },
            I('warning', 16),
            el('div', {}, el('b', {}, 'whisper.cpp is not installed'), el('div', {}, st.engine.hint?.text || ''), st.engine.hint?.command ? el('pre', { class: 'dict-cmd' }, st.engine.hint.command) : null),
          ),
        );
      } else kids.push(el('div', { class: 'dict-engine ok' }, I('check', 14), el('span', {}, 'Engine: ', el('code', {}, st.engine.name))));
      if (focus === 'model' && !st.ready && st.engine.ok) kids.push(el('div', { class: 'dict-engine missing focus' }, I('download', 16), el('div', {}, el('b', {}, 'Download a model first'), el('div', {}, 'Pick one below – it is saved once in ', el('code', {}, st.dir), ' and works offline.'))));
      const lang = el(
        'select',
        { class: 'dict-lang', 'aria-label': 'Language', onchange: (e) => call('dictationSettings', { language: e.target.value }) },
        st.languages.map((l) => el('option', { value: l, selected: l === st.language }, { auto: 'Detect automatically (once per recording)', pl: 'Polish', en: 'English', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', uk: 'Ukrainian', cs: 'Czech' }[l] || l)),
      );
      kids.push(el('div', { class: 'hs-row dict-lang-row' }, el('label', { class: 'hs-label' }, 'Language'), lang));
      // Microphone input device selector (when supported by browser)
      if (navigator.mediaDevices?.enumerateDevices) {
        const micSel = el(
          'select',
          {
            class: 'dict-lang dict-mic-sel',
            'aria-label': 'Microphone',
            onchange: (e) => {
              try {
                if (e.target.value) localStorage.setItem(MIC_KEY, e.target.value);
                else localStorage.removeItem(MIC_KEY);
              } catch {}
            },
          },
          el('option', { value: '' }, 'System default'),
        );
        navigator.mediaDevices
          .enumerateDevices()
          .then((devs) => {
            const curMic = savedMic();
            const mics = devs.filter((d) => d.kind === 'audioinput' && d.deviceId);
            if (!mics.length) return;
            for (const d of mics) {
              micSel.append(el('option', { value: d.deviceId, selected: d.deviceId === curMic }, d.label || `Microphone (${d.deviceId.slice(0, 6)})`));
            }
          })
          .catch(() => {});
        kids.push(el('div', { class: 'hs-row dict-lang-row' }, el('label', { class: 'hs-label' }, 'Microphone'), micSel));
      }
      const list = el('div', { class: 'dict-models', role: 'radiogroup', 'aria-label': 'Model' });
      let downloading = false;
      for (const m of st.models) {
        const d = m.download;
        if (d?.active) downloading = true;
        const chosen = m.id === st.model;
        const pick = el('input', { type: 'radio', name: 'dictModel', value: m.id, checked: chosen, onchange: () => call('dictationSettings', { model: m.id }) });
        const pct = d?.total ? Math.min(100, Math.round((d.received / d.total) * 100)) : 0;
        list.append(
          el(
            'div',
            { class: `dict-model${chosen ? ' on' : ''}`, 'data-model': m.id },
            el('label', { class: 'dict-pick' }, pick, el('span', { class: 'dict-name' }, m.label), m.id === st.recommended ? el('span', { class: 'tag dict-rec' }, 'recommended') : null, el('span', { class: 'dim small' }, mb(m.size)), m.installed ? el('span', { class: 'tag ok dict-have' }, 'downloaded') : null),
            el('div', { class: 'dim small dict-note' }, m.note),
            d?.active ? el('div', { class: 'dict-prog', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, el('span', { style: `width:${pct}%` }), el('em', {}, `${mb(d.received)} / ${mb(d.total)} · ${pct}%`)) : null,
            d?.active ? el('div', { class: 'dict-acts' }, el('button', { class: 'btn ghost tiny', type: 'button', onclick: () => call('dictationCancel', m.id) }, 'Cancel')) : null,
            d?.error ? el('div', { class: 'hint err' }, `Download failed: ${d.error}`) : null,
          ),
        );
      }
      kids.push(list);
      // one button for the chosen model
      const cur = st.models.find((m) => m.id === st.model);
      if (cur && !cur.download?.active) {
        const act = cur.installed
          ? el('button', { class: 'btn ghost small dict-del', type: 'button', title: `Delete ${cur.file} (${mb(cur.size)})`, onclick: () => confirm(`Delete the ${cur.label} model (${mb(cur.size)})?`) && call('dictationDelete', cur.id) }, I('trash', 14), `Delete ${cur.label}`)
          : el('button', { class: 'btn primary small dict-dl', type: 'button', onclick: () => call('dictationDownload', cur.id) }, I('download', 14), `Download ${cur.label} (${mb(cur.size)})`);
        kids.push(el('div', { class: 'dict-main-act' }, cur.installed ? el('span', { class: 'dim small' }, 'Ready – used for dictation.') : el('span', { class: 'dim small' }, 'Saved once on this Mac, works offline.'), act));
      }
      kids.push(
        el(
          'details',
          { class: 'dict-where', open: !!body.querySelector('.dict-where')?.open }, // stays open across the download's re-renders
          el('summary', { class: 'dim small' }, 'Where the files are'),
          st.engine.ok ? el('div', { class: 'hint' }, 'Engine: ', el('code', {}, st.engine.path)) : null,
          el('div', { class: 'hint' }, 'Models come from the official whisper.cpp repository (Hugging Face) and are checked against their SHA-256 before use. Stored in ', el('code', {}, st.dir), '.'),
        ),
      );
      fillEl(body, kids);
      if (downloading && !timer) timer = setTimeout(poll, 600);
    }
    poll();
    return box;
  }

  // a dictation on its way (any field) – the page does not reload itself under it
  const busy = () => !!active;
  window.zbDictation = { ...kit, attach, attachTerminal, toggle, phaseOf, cancelFor, settingsSection, toWav, cancel, busy };
})();
