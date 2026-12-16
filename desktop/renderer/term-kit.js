// Pure helpers for the built-in terminal on touch screens (no DOM): the key row of the floating input bar and the
// plain-text view of a terminal buffer (Hermes in "Messages"). A classic script – the page gets window.ccsTermKit;
// the tests load it with node:vm.
(function (root) {
  /** Key row of the floating bar → the bytes a real keyboard would send. appCursor = DECCKM (xterm modes). */
  const KEYS = {
    esc: '\x1b',
    ctrlc: '\x03',
    tab: '\t',
    shifttab: '\x1b[Z',
    enter: '\r',
    ctrld: '\x04',
    ctrll: '\x0c',
    ctrlr: '\x12',
    ctrlo: '\x0f',
    ctrlz: '\x1a',
    up: 'A',
    down: 'B',
    right: 'C',
    left: 'D',
  };
  /** One letter/symbol with Ctrl held → ASCII control character (e.g. 'c' → \x03), or null. */
  function ctrlChar(ch) {
    const s = String(ch || '');
    if (s.length !== 1) return null;
    const code = s.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
    return null;
  }
  function keySeq(name, appCursor = false) {
    const k = KEYS[name];
    if (k == null) return null;
    if (k.length === 1 && /[A-D]/.test(k)) return (appCursor ? '\x1bO' : '\x1b[') + k;
    return k;
  }

  /**
   * Text typed in the bar → what goes to the PTY before the Enter. Line breaks become \r (what Return sends);
   * with bracketed paste on (the app asked for it), a multi-line text is wrapped so the app takes it as one paste
   * and not as several submits.
   */
  function composeText(text, bracketedPaste = false) {
    const s = String(text ?? '').replace(/\r\n?/g, '\n');
    if (!s.includes('\n')) return s;
    const body = s.replace(/\n/g, '\r');
    return bracketedPaste ? `\x1b[200~${body}\x1b[201~` : body;
  }

  /**
   * Dictated text → one PTY write that is a paste and never a submit (060): line breaks become spaces (a \r would be
   * Enter), control characters are dropped (no escape sequence can ride in on a transcript); wrapped in bracketed
   * paste when the program asked for it. '' when nothing is left.
   */
  function pasteText(text, bracketedPaste = false) {
    const s = String(text ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
      .trim();
    if (!s) return '';
    return bracketedPaste ? `\x1b[200~${s}\x1b[201~` : s;
  }

  /**
   * An uploaded file's absolute path as it goes into the field (036): as is when it has only safe characters, else
   * in single quotes ('\'' for a quote) – what a shell takes, and what Claude Code strips before it checks a pasted
   * path (its paste handler removes outer quotes and backslash escapes).
   */
  function quotePath(p) {
    const s = String(p ?? '');
    return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
  }

  /**
   * Text of the bar → the PTY writes before the Enter (036). `paths` = the quoted image paths put into the field
   * (quotePath). With `pastePaths` (Claude Code with bracketed paste on) every such path that is still in the text
   * goes as its own bracketed paste – Claude Code attaches a pasted image path only when the paste is the path alone
   * (as when a file is dropped on a terminal window); the text around it is typed as usual. Otherwise one write
   * (composeText). → [string] – the page writes them one by one with a short pause.
   */
  function termWrites(text, paths = [], pastePaths = false, bracketedPaste = false) {
    const s = String(text ?? '').replace(/\r\n?/g, '\n');
    const list = pastePaths && bracketedPaste ? [...new Set((paths || []).filter((p) => p && s.includes(p)))] : [];
    if (!list.length) return s ? [composeText(s, bracketedPaste)] : [];
    const out = [];
    let rest = s;
    while (rest) {
      let at = -1;
      let hit = '';
      for (const p of list) {
        const i = rest.indexOf(p);
        if (i >= 0 && (at < 0 || i < at || (i === at && p.length > hit.length))) [at, hit] = [i, p];
      }
      if (at < 0) {
        out.push(composeText(rest, bracketedPaste));
        break;
      }
      if (at > 0) out.push(composeText(rest.slice(0, at), bracketedPaste));
      out.push(`\x1b[200~${hit}\x1b[201~`);
      rest = rest.slice(at + hit.length);
    }
    return out.filter(Boolean);
  }

  /**
   * 044 / 134: what the field shows for an uploaded attachment instead of its full path – "[Image 1]", "[Image 2]"…
   * for images, "[File: report.pdf]" for any other file.
   */
  const imageLabel = (n) => `[Image ${n}]`;
  const fileLabel = (name) => `[File: ${name}]`;

  /**
   * The field's text → the text with real paths (044, 134): every label of `att` ({ label, token } – token = the quoted
   * path, quotePath) still in the text becomes its token. A label the user deleted = that file is not sent. Split /
   * join, never String.replace (a path may have "$"); longest labels first.
   */
  function expandImageLabels(text, att = []) {
    let s = String(text ?? '');
    const list = [...(att || [])].filter((a) => a && a.label && a.token).sort((a, b) => b.label.length - a.label.length);
    for (const a of list) if (s.includes(a.label)) s = s.split(a.label).join(a.token);
    return s;
  }

  // an uploaded file's path in a message (036, 112, 134): absolute, inside <project>/.domek/uploads/<id>/<name> or
  // ~/.domek/projects/<slug>/uploads/<id>/<name>, in '…' when quotePath quoted it, or bare (trailing sentence
  // punctuation kept outside unquoted paths)
  const UPLOAD_IMG_RE = /\.(?:png|jpe?g|gif|webp)$/i;
  const UPLOAD_RE = String.raw`'(\/(?:[^']|'\\'')*?\/\.(?:domek|zenoblue|zenobot|cc-scheduler)\/(?:projects\/(?:[^'\/]|'\\'')+\/)?uploads\/(?:[^'\/]|'\\'')+\/(?:[^'\/]|'\\'')+)'|(\/[^\s'"]*?\/\.(?:domek|zenoblue|zenobot|cc-scheduler)\/(?:projects\/[^\s'"\/]+\/)?uploads\/[^\s'"\/]+\/[^\s'"\/]*[^\s'"\/.,;:!?)\]])`;
  /**
   * Maps an absolute path inside the project or its outside data folder (~/.domek/projects/<slug>/uploads/…) to
   * the project-relative path expected by openFileTab / GET /files/raw (".domek/uploads/…"), or null.
   */
  function uploadRelPath(abs, dir) {
    if (!abs || !dir) return null;
    const root = `${String(dir).replace(/\/+$/, '')}/`;
    if (abs.startsWith(root)) return abs.slice(root.length);
    const m = /\/\.(?:domek|zenoblue|zenobot|cc-scheduler)\/(?:projects\/[^/]+\/)?(uploads\/.+)$/.exec(abs);
    return m ? `.domek/${m[1]}` : null;
  }
  /**
   * A user's message → parts for its bubble (044, 134): { text }, { image: true, n, path } and { file: true, name, path }.
   * "[Image #N]" from Claude Code's transcript (path from `images`, [{ n, path }]), "[Image N]" and uploaded image paths
   * become image parts; any other uploaded file path becomes a file part. n is null for an image path not in `images`.
   */
  function imageParts(text, images = []) {
    const s = String(text ?? '');
    const byN = new Map();
    for (const im of images || []) if (im && im.n != null && im.path) byN.set(Number(im.n), String(im.path));
    const nOf = (p) => {
      for (const [n, q] of byN) if (q === p) return n;
      return null;
    };
    const re = new RegExp(String.raw`\[Image #?(\d+)\]|` + UPLOAD_RE, 'gi');
    const out = [];
    let last = 0;
    let m;
    while ((m = re.exec(s))) {
      if (m.index > last) out.push({ text: s.slice(last, m.index) });
      if (m[1]) {
        const n = Number(m[1]);
        out.push({ image: true, n, path: byN.get(n) || null });
      } else {
        const p = (m[2] || m[3]).replace(/'\\''/g, "'");
        if (UPLOAD_IMG_RE.test(p)) out.push({ image: true, n: nOf(p), path: p });
        else out.push({ file: true, name: p.split('/').pop(), path: p });
      }
      last = m.index + m[0].length;
    }
    if (last < s.length) out.push({ text: s.slice(last) });
    return out;
  }

  // box drawing, block elements, braille spinners, a few UI glyphs TUIs draw frames with
  const FRAME = /[─-▟⠀-⣿]/g;

  /**
   * Terminal buffer lines ({ text, wrapped } – wrapped = continues the line above, xterm's isWrapped) → readable
   * plain text: soft-wrapped lines joined, frame characters gone, trailing spaces trimmed, runs of blank lines
   * collapsed to one, blank lines at the ends dropped.
   */
  function cleanTerminalText(lines) {
    const joined = [];
    for (const l of lines || []) {
      const t = String(l?.text ?? '');
      if (l?.wrapped && joined.length) joined[joined.length - 1] += t;
      else joined.push(t);
    }
    const out = [];
    for (const raw of joined) {
      const t = raw
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') // stray CSI, should a raw string be passed
        .replace(/^(\s*[─-▟⠀-⣿]+)+\s*/, '') // a frame's left edge or a spinner starts the line
        .replace(FRAME, ' ')
        .replace(/\s+$/, '')
        .replace(/ {3,}/g, (m, i, s) => (/\S/.test(s.slice(0, i)) ? '  ' : m)); // wide gaps left by removed frames
      if (!t.trim()) {
        if (out.length && out[out.length - 1] !== '') out.push('');
        continue;
      }
      out.push(t);
    }
    while (out.length && out[out.length - 1] === '') out.pop();
    // common left margin (a frame's left edge) goes
    const margin = Math.min(...out.filter((x) => x).map((x) => /^ */.exec(x)[0].length));
    return out.map((x) => (Number.isFinite(margin) ? x.slice(margin) : x)).join('\n');
  }

  /** Touch drag → whole lines to scroll; the remainder carries over. Returns [lines, rest]. Finger up = positive dy. */
  function dragLines(dyPx, cellPx) {
    const c = cellPx > 0 ? cellPx : 16;
    const n = Math.trunc(dyPx / c);
    return [n, dyPx - n * c];
  }

  /**
   * answers of Hermes's clarify question → the keys its terminal panel takes, one write each (sent a moment apart).
   * questions: [{ choices: [..] | null, multi }], answers: [{ pick: index | 'other', picks: [index], other: bool,
   * text }] in the same order. The panel (hermes_cli: _clarify_batch_*) answers the questions in turn: a digit locks
   * choice N at once (0 = the 10th), the digit after the last choice opens "Other" (text + Enter); multi-select:
   * digits toggle, Enter locks; a question without choices takes text + Enter. Locking one moves to the next unanswered.
   * Returns null when an answer is missing.
   */
  function clarifyKeys(questions, answers) {
    const digit = (i) => (i === 9 ? '0' : String(i + 1));
    const line = (t) => String(t || '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
    const out = [];
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i] || {};
      const a = answers[i] || {};
      const n = Array.isArray(q.choices) ? q.choices.length : 0;
      if (!n) {
        if (!line(a.text)) return null;
        out.push(line(a.text), '\r');
      } else if (q.multi) {
        const picks = (Array.isArray(a.picks) ? a.picks : []).filter((x) => Number.isInteger(x) && x >= 0 && x < n).sort((x, y) => x - y);
        const other = !!a.other && !!line(a.text);
        if (!picks.length && !other) return null;
        for (const p of picks) out.push(digit(p));
        if (other) out.push(digit(n), '\r', line(a.text), '\r');
        else out.push('\r');
      } else if (a.pick === 'other') {
        if (!line(a.text)) return null;
        out.push(digit(n), line(a.text), '\r');
      } else if (Number.isInteger(a.pick) && a.pick >= 0 && a.pick < n) out.push(digit(a.pick));
      else return null;
    }
    return out;
  }

  /** the question a text typed in the message field answers – the first one without an answer, else the last. */
  function openQuestion(questions, answers) {
    if (!Array.isArray(questions) || !questions.length) return -1;
    const i = questions.findIndex((q, k) => !clarifyKeys([q], [(answers || [])[k] || {}]));
    return i < 0 ? questions.length - 1 : i;
  }

  /**
   * text typed in the ordinary message field while a question card is open = the "Other" answer of
   * openQuestion() (a question without options: its text; multi-select: Other next to the picks kept).
   * → { answers (a copy), index, done: every question has an answer now } or null (no text / no question).
   */
  function answerFromText(questions, answers, text) {
    const t = String(text || '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
    const i = openQuestion(questions, answers);
    if (!t || i < 0) return null;
    const out = questions.map((_, k) => {
      const a = (answers || [])[k] || {};
      return { pick: a.pick ?? null, picks: Array.isArray(a.picks) ? [...a.picks] : [], other: !!a.other, text: a.text || '' };
    });
    const q = questions[i] || {};
    const a = out[i];
    a.text = t;
    if (Array.isArray(q.choices) && q.choices.length) {
      if (q.multi) a.other = true;
      else a.pick = 'other';
    }
    return { answers: out, index: i, done: !!clarifyKeys(questions, out) };
  }

  // ---------- 215: links over wrapped lines ----------
  const LINE_MAX = 4000; // characters of one logical line that are read (a screen-long base64 blob stays cheap)
  /**
   * The whole line around row y (1-based) of an xterm buffer: rows the terminal wrapped itself (isWrapped) are one line.
   * → { text, at: [x, y, width] per UTF-16 unit } – cells, not characters: 日 is one character over two cells, "é" may
   * be two characters in one. null when there is no such row.
   */
  function lineAt(buf, y) {
    if (!buf.getLine(y - 1)) return null;
    let first = y - 1;
    let last = y - 1;
    let size = buf.getLine(first).length;
    while (first > 0 && buf.getLine(first).isWrapped && size < LINE_MAX) size += buf.getLine(--first).length;
    while (buf.getLine(last + 1)?.isWrapped && size < 2 * LINE_MAX) size += buf.getLine(++last).length;
    let text = '';
    const at = [];
    for (let r = first; r <= last; r++) {
      const row = buf.getLine(r);
      for (let x = 0; x < row.length; x++) {
        const c = row.getCell(x);
        const w = c ? c.getWidth() : 1;
        if (!w) continue; // the second half of a wide character
        const ch = c?.getChars() || '';
        if (!ch && r < last && x === row.length - 1) continue; // a wide character did not fit here and went to the next row
        for (let k = 0; k < (ch || ' ').length; k++) at.push([x + 1, r + 1, w]);
        text += ch || ' ';
      }
    }
    return { text: text.trimEnd(), at };
  }
  /** The cells of text[start, end) of such a line → an xterm link range (1-based, both ends included). */
  function cellRange(line, start, end) {
    const a = line.at[start];
    const b = line.at[end - 1];
    return { start: { x: a[0], y: a[1] }, end: { x: b[0] + b[2] - 1, y: b[1] } };
  }

  const kit = { lineAt, cellRange, keySeq, ctrlChar, composeText, pasteText, quotePath, termWrites, imageLabel, fileLabel, expandImageLabels, uploadRelPath, imageParts, cleanTerminalText, dragLines, clarifyKeys, openQuestion, answerFromText, KEYS: Object.keys(KEYS) };
  if (typeof module === 'object' && module.exports) module.exports = kit;
  root.ccsTermKit = kit;
})(typeof window !== 'undefined' ? window : globalThis);
