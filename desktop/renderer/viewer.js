// Pure helpers of the file preview, the diff view and markdown – no DOM, no HTML strings.
// A classic script like gestures.js: the page gets window.zbView, the tests load it with node:vm.
//  - highlight(text, lang) → lines of [class, text] tokens; joined, the texts are exactly the input (app.js puts them
//    into text nodes only – nothing here is ever parsed as HTML);
//  - parseDiff(text) → hunks with old/new line numbers; foldLines() folds long unchanged runs;
//  - mdBlocks(text) → a small markdown tree (blocks + inline parts); links only http(s);
//  - textLinks(text) → addresses and possible paths in a line of a terminal or of code (215).
(function (root) {
  const MAX_HL = 200 * 1024; // characters: above this the preview is plain text (the DOM would choke on the tokens)
  const CLASSES = ['', 'c', 's', 'k', 'n', 't', 'a', 'p'];

  const EXT = {
    js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'ts', mts: 'ts', cts: 'ts',
    json: 'json', jsonc: 'json', webmanifest: 'json', md: 'md', markdown: 'md', mdx: 'md',
    py: 'py', pyw: 'py', sh: 'sh', bash: 'sh', zsh: 'sh', command: 'sh', env: 'sh',
    css: 'css', scss: 'css', less: 'css', html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html',
    go: 'go', rs: 'rs', sql: 'sql', yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'toml',
    swift: 'swift', rb: 'rb', java: 'java', kt: 'java', kts: 'java', c: 'c', h: 'c', cpp: 'c', hpp: 'c', cc: 'c',
    diff: 'diff', patch: 'diff', dockerfile: 'sh',
  };
  /** Language of a file name → lang id or null (no colours). */
  function langOf(name) {
    const base = String(name || '').split('/').pop().toLowerCase();
    if (base === '.env' || base.startsWith('.env.') || base === '.bashrc' || base === '.zshrc' || base === '.profile' || base === 'dockerfile') return 'sh';
    const i = base.lastIndexOf('.');
    return i > 0 || (i === 0 && base.length > 1) ? EXT[base.slice(i + 1)] || null : null;
  }

  const words = (s) => new Set(s.split(/\s+/).filter(Boolean));
  const JS_KW = 'break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield async await true false null undefined';
  const KW = {
    js: words(JS_KW),
    ts: words(`${JS_KW} interface type enum implements private public protected readonly as declare namespace abstract keyof never unknown any string number boolean`),
    py: words('and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self match case'),
    sh: words('if then else elif fi for while until do done case esac function in return local export echo exit set unset readonly source cd FROM RUN CMD COPY ENV WORKDIR EXPOSE ENTRYPOINT'),
    json: words('true false null'),
    css: words('important inherit initial unset none auto'),
    html: new Set(),
    md: new Set(),
    go: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil iota string int int64 uint float64 bool error byte rune any'),
    rs: words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while Option Some None Result Ok Err Vec String str usize isize i32 i64 u32 u64 bool'),
    sql: words('SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE DROP ALTER INDEX JOIN LEFT RIGHT INNER OUTER ON GROUP BY ORDER ASC DESC LIMIT OFFSET HAVING AS AND OR NOT IN IS NULL TRUE FALSE DISTINCT UNION CASE WHEN THEN ELSE END PRIMARY KEY FOREIGN REFERENCES DEFAULT BEGIN COMMIT ROLLBACK select from where insert into values update set delete create table drop alter join left right inner on group by order limit as and or not in is null true false'),
    yaml: words('true false null yes no on off'),
    toml: words('true false'),
    swift: words('actor as async await break case catch class continue default defer do else enum extension fallthrough false fileprivate for func guard if import in init inout internal is let nil open operator private protocol public repeat return self Self static struct subscript super switch throw throws true try typealias var where while'),
    rb: words('alias and begin break case class def defined? do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require require_relative'),
    java: words('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new null package private protected public return short static strictfp super switch synchronized this throw throws transient true false try void volatile while val var fun data object sealed override'),
    c: words('auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false NULL nullptr class public private protected template typename namespace using virtual override constexpr std'),
    diff: new Set(),
  };
  const S = (re) => new RegExp(re.source, `${re.flags.replace('y', '')}y`);
  const STR = [/"(?:[^"\\\n]|\\.)*"?/, /'(?:[^'\\\n]|\\.)*'?/];
  const NUM = /\b(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?n?)\b/;
  const WORD = /[A-Za-z_$][\w$]*/;
  const C_LIKE = [['c', /\/\/[^\n]*/], ['c', /\/\*[\s\S]*?(?:\*\/|$)/], ['s', STR[0]], ['s', STR[1]], ['n', NUM], ['w', WORD]];
  // per language: [class, regex] tried in order at every position; 'w' = a word (keyword or plain)
  const RULES = {
    js: [['c', /\/\/[^\n]*/], ['c', /\/\*[\s\S]*?(?:\*\/|$)/], ['s', STR[0]], ['s', STR[1]], ['s', /`(?:[^`\\]|\\[\s\S])*`?/], ['n', NUM], ['w', WORD]],
    json: [['p', /"(?:[^"\\\n]|\\.)*"(?=\s*:)/], ['s', STR[0]], ['n', /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/], ['w', WORD]],
    py: [['c', /#[^\n]*/], ['s', /[rRbBuUfF]{0,2}"""[\s\S]*?(?:"""|$)/], ['s', /[rRbBuUfF]{0,2}'''[\s\S]*?(?:'''|$)/], ['s', STR[0]], ['s', STR[1]], ['a', /@[\w.]+/], ['n', NUM], ['w', WORD]],
    sh: [['c', /(?<![^\s;])#[^\n]*/], ['s', STR[0]], ['s', /'[^'\n]*'?/], ['p', /\$\{[^}\n]*\}?|\$[\w@#?*!$-]/], ['n', /\b\d+\b/], ['w', /[A-Za-z_][\w-]*/]],
    css: [['c', /\/\*[\s\S]*?(?:\*\/|$)/], ['s', STR[0]], ['s', STR[1]], ['k', /@[\w-]+/], ['n', /#[\da-fA-F]{3,8}\b/], ['p', /--?[A-Za-z][\w-]*(?=\s*:(?!:))|[A-Za-z][\w-]*(?=\s*:\s*[^\s{;]+[^{]*;)/], ['n', /-?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|%|vh|vw|vmin|vmax|s|ms|deg|fr|ch|ex)?/], ['w', /[A-Za-z_][\w-]*/]],
    html: [['c', /<!--[\s\S]*?(?:-->|$)/], ['t', /<\/?[A-Za-z][\w:.-]*/], ['t', /\/?>/], ['a', /[A-Za-z_:][\w:.-]*(?==)/], ['s', STR[0]], ['s', STR[1]]],
    md: [['k', /(?<![^\n])#{1,6} [^\n]*/], ['c', /(?<![^\n])\s*```[^\n]*/], ['s', /`[^`\n]+`/], ['k', /\*\*[^*\n]+\*\*/], ['a', /\[[^\]\n]*\]\([^)\n]*\)/], ['p', /(?<![^\n])\s*(?:[-*+]|\d+[.)])(?= )/]],
    go: [...C_LIKE, ['s', /`[^`]*`?/]],
    rs: [['c', /\/\/[^\n]*/], ['c', /\/\*[\s\S]*?(?:\*\/|$)/], ['a', /#!?\[[^\]]*\]/], ['s', STR[0]], ['n', NUM], ['w', WORD]],
    sql: [['c', /--[^\n]*/], ['c', /\/\*[\s\S]*?(?:\*\/|$)/], ['s', STR[1]], ['s', STR[0]], ['n', NUM], ['w', WORD]],
    yaml: [['c', /#[^\n]*/], ['p', /(?<![^\n])\s*[\w.-]+(?=\s*:)/], ['s', STR[0]], ['s', STR[1]], ['n', NUM], ['w', WORD]],
    toml: [['c', /#[^\n]*/], ['t', /(?<![^\n])\s*\[+[^\]]+\]+/], ['p', /(?<![^\n])\s*[\w.-]+(?=\s*=)/], ['s', STR[0]], ['s', STR[1]], ['n', NUM], ['w', WORD]],
    swift: [['a', /@[\w]+/], ...C_LIKE],
    rb: [['c', /#[^\n]*/], ['s', STR[0]], ['s', STR[1]], ['p', /:[A-Za-z_]\w*/], ['n', NUM], ['w', /[A-Za-z_][\w]*[?!]?/]],
    java: [['a', /@[\w.]+/], ...C_LIKE],
    c: [['k', /(?<![^\n])\s*#\s*[a-zA-Z]+/], ...C_LIKE],
    diff: [['k', /(?<![^\n])@@[^\n]*/], ['s', /(?<![^\n])\+[^\n]*/], ['a', /(?<![^\n])-[^\n]*/], ['c', /(?<![^\n])(?:diff|index|---|\+\+\+)[^\n]*/]],
  };
  RULES.ts = RULES.js;
  const COMPILED = Object.fromEntries(Object.entries(RULES).map(([k, rs]) => [k, rs.map(([c, re]) => [c, S(re)])]));

  /** Tokens of the whole text: [[class, text], …] covering every character exactly once. */
  function tokens(text, lang) {
    const src = String(text ?? '');
    const rules = COMPILED[lang];
    if (!rules) return src ? [['', src]] : [];
    const kw = KW[lang] || new Set();
    const out = [];
    let plain = '';
    const push = (c, t) => {
      if (!t) return;
      if (c === '') {
        plain += t;
        return;
      }
      if (plain) out.push(['', plain]), (plain = '');
      out.push([c, t]);
    };
    let i = 0;
    while (i < src.length) {
      let hit = false;
      for (const [c, re] of rules) {
        re.lastIndex = i;
        const m = re.exec(src);
        if (m && m[0].length) {
          push(c === 'w' ? (kw.has(m[0]) ? 'k' : '') : c, m[0]);
          i += m[0].length;
          hit = true;
          break;
        }
      }
      if (!hit) push('', src[i++]);
    }
    if (plain) out.push(['', plain]);
    return out;
  }

  /**
   * Lines of [class, text] tokens (a token spanning lines – a block comment – is cut at each \n).
   * lang null / unknown or text over MAX_HL → one plain token per line.
   */
  function highlight(text, lang) {
    const src = String(text ?? '');
    const toks = lang && src.length <= MAX_HL ? tokens(src, lang) : src ? [['', src]] : [];
    const lines = [[]];
    for (const [c, t] of toks) {
      const parts = t.split('\n');
      parts.forEach((p, j) => {
        if (j) lines.push([]);
        if (p) lines[lines.length - 1].push([c, p]);
      });
    }
    return lines;
  }

  // ---------- diff ----------
  /** Unified diff of one file → { head: [lines before the first hunk], hunks: [{ header, lines }], binary }. */
  function parseDiff(text) {
    const out = { head: [], hunks: [], binary: false };
    let cur = null;
    let o = 0;
    let n = 0;
    const lines = String(text ?? '').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    for (const line of lines) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (m) {
        cur = { header: line, lines: [] };
        out.hunks.push(cur);
        o = Number(m[1]);
        n = Number(m[2]);
        continue;
      }
      if (!cur || /^diff --git /.test(line)) {
        cur = null;
        out.head.push(line);
        if (/^Binary files .* differ$/.test(line)) out.binary = true;
        continue;
      }
      const c = line[0];
      if (c === '+') cur.lines.push({ t: 'add', new: n++, text: line.slice(1) });
      else if (c === '-') cur.lines.push({ t: 'del', old: o++, text: line.slice(1) });
      else if (c === '\\') cur.lines.push({ t: 'meta', text: line });
      else cur.lines.push({ t: 'ctx', old: o++, new: n++, text: line.slice(1) });
    }
    return out;
  }
  /**
   * Fold runs of unchanged lines longer than 2·keep+1: → segments [{ lines }] and [{ fold: [hidden lines] }].
   * The first / last run of a hunk keeps only `keep` lines next to the change.
   */
  function foldLines(lines, keep = 3) {
    const segs = [];
    let i = 0;
    while (i < lines.length) {
      if (lines[i].t !== 'ctx') {
        let j = i;
        while (j < lines.length && lines[j].t !== 'ctx') j++;
        segs.push({ lines: lines.slice(i, j) });
        i = j;
        continue;
      }
      let j = i;
      while (j < lines.length && lines[j].t === 'ctx') j++;
      const run = lines.slice(i, j);
      const head = i === 0 ? 0 : keep;
      const tail = j === lines.length ? 0 : keep;
      if (run.length > head + tail + 1) {
        if (head) segs.push({ lines: run.slice(0, head) });
        segs.push({ fold: run.slice(head, run.length - tail) });
        if (tail) segs.push({ lines: run.slice(run.length - tail) });
      } else segs.push({ lines: run });
      i = j;
    }
    return segs;
  }

  /** Intra-line diff between a deleted and an added line → { a: [[changed, text]], b: [[changed, text]] }. */
  function wordDiff(aStr, bStr) {
    const a = String(aStr ?? '');
    const b = String(bStr ?? '');
    let pre = 0;
    const minLen = Math.min(a.length, b.length);
    while (pre < minLen && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (suf < minLen - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
    const seg = (s, midEnd) => {
      const out = [];
      if (pre) out.push([false, s.slice(0, pre)]);
      if (midEnd > pre) out.push([true, s.slice(pre, midEnd)]);
      if (suf) out.push([false, s.slice(midEnd)]);
      return out.length ? out : [[false, '']];
    };
    return { a: seg(a, a.length - suf), b: seg(b, b.length - suf) };
  }

  // ---------- markdown ----------
  const SAFE_URL = /^https?:\/\/[^\s<>"'`]+$/i;
  // a local file a message points to – a file:// URL, an absolute path or a ~/ path → '/…' or '~/…' (never
  // with a '.' / '..' segment, never a folder), else null. url: a markdown link target (percent-decoded like a URL).
  // The server (src/linked-files.js) collects the allowed paths with the same parser (linkedPaths), so a link shown
  // here is exactly a path the server accepts for this session.
  // 215: letters of any language (also decomposed, as macOS writes names), names without an extension (Makefile, a folder)
  const PC = '\\p{L}\\p{N}\\p{M}_@%+=,.~\\-'; // characters of a path's segments
  const PATH_SRC = `~?\\/(?:[${PC}]+\\/)*[${PC.replace('.', '')}](?:[${PC}]*[\\p{L}\\p{N}\\p{M}_])?`;
  // 261 e3: also a name that starts with a dot (~/proj/.github) – see softPath
  const DOT_SRC = `~?\\/(?:[${PC}]+\\/)+\\.[\\p{L}\\p{N}_](?:[${PC}]*[\\p{L}\\p{N}\\p{M}_])?`;
  const LINE_SRC = '(?::\\d+(?::\\d+)?)?'; // file.js:12 · file.js:12:5
  const HAS_EXT = /\.[A-Za-z0-9]{1,8}$/;
  const BARE_PATH = new RegExp(`^${PATH_SRC}$`, 'u');
  // a whole code span may hold a path with spaces (and brackets) – with an extension, never two paths
  const SPACED_PATH = /^~?\/(?:[^\s"<>|;*?$\\]| (?![\s-]|~?\/))+\.[A-Za-z0-9]{1,8}$/;
  /** "/clear" or "/api" alone is a command or a word, not a path: an extension, two segments or ~/ is needed. */
  const pathish = (p) => HAS_EXT.test(p) || /^~\/./.test(p) || /^\/[^/]+\/[^/]/.test(p);
  function filePathOf(raw, { url = false } = {}) {
    let s = String(raw ?? '').trim();
    if (s.length > 4096 || s.includes('\0')) return null;
    if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1);
    const isUrl = /^file:\/\//i.test(s);
    if (isUrl) s = s.replace(/^file:\/\/(?:localhost)?/i, '').replace(/[?#].*$/, '');
    if (isUrl || (url && /%[0-9a-fA-F]{2}/.test(s))) {
      try {
        s = decodeURIComponent(s);
      } catch {
        return null;
      }
    }
    if (isUrl || url) s = s.replace(/(\.[A-Za-z0-9]{1,8})(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, '$1'); // a line number is not a part of the name
    else if (!((BARE_PATH.test(s) && pathish(s)) || SPACED_PATH.test(s))) return null; // bare text: only something that looks like a path
    if (!/^~?\//.test(s) || s.includes('\0') || /^~?\/+$/.test(s) || s.endsWith('/')) return null;
    s = s.replace(/\/{2,}/g, '/');
    if (s.split('/').some((seg) => seg === '.' || seg === '..')) return null;
    return s;
  }
  /**
   * 261 e3: a path filePathOf leaves out – a folder's link that ends with "/", a last name that starts with a dot. The
   * page asks about it and shows a link when it is there; for the server the message did not name it (`soft`: not in
   * linkedPaths / blockPaths), so it opens only what needs no mention: a project's own files and folders.
   */
  const DOT_PATH = new RegExp(`^${DOT_SRC}$`, 'u');
  function softPath(raw, opts) {
    const s = String(raw ?? '').trim().replace(/(?<=[^/~])\/(>?)$/, '$1');
    return filePathOf(s, opts) || (!opts?.url && DOT_PATH.test(s) ? filePathOf(s, { url: true }) : null);
  }
  /** The path of a file:// address as terminals print it (with the computer's name: file://my-mac.local/Users/…), or null. */
  const fileUrlPath = (u, read = filePathOf) => read(String(u ?? '').replace(/^file:\/\/[^/]*/i, 'file://'), { url: true });

  // ---------- 215: addresses and paths in plain text (the terminal, code) ----------
  const count = (t, c) => t.split(c).length - 1;
  /** Cuts what belongs to the sentence, not to the address / path: punctuation, a bracket that was not opened in it. */
  function trimTail(t) {
    for (;;) {
      const n = t.replace(/[.,;:!?*…”’»]+$/, '');
      const c = n[n.length - 1];
      const o = { ')': '(', ']': '[', '}': '{' }[c];
      const r = o && count(n, c) > count(n, o) ? n.slice(0, -1) : n;
      if (r === t) return t;
      t = r;
    }
  }
  /** http(s) addresses in a text → [{ start, end, url }]. */
  function urlSpans(text) {
    const out = [];
    for (const m of String(text ?? '').matchAll(/https?:\/\/[^\s<>"'`─-╿\0]+/gi)) {
      const url = trimTail(m[0]);
      if (SAFE_URL.test(url) && /^https?:\/\/[^/?#]/i.test(url)) out.push({ start: m.index, end: m.index + url.length, url });
    }
    return out;
  }
  // in a terminal / code a segment may also hold brackets and the like: app/(group)/[id]/page.tsx, My\ File.pdf
  const TC = `(?:[${PC}()\\[\\]{}&#!$]|\\\\ )`;
  const TERM_PATH = new RegExp(
    [
      String.raw`(file:\/\/[^\s<>"'\x60\0]+)`,
      String.raw`(["'\x60])((?:~?\/|\.\/|[\p{L}\p{N}_@.])[^"'\x60\0]*?)(:\d+(?::\d+)?)?\2`,
      `(?<![\\p{L}\\p{N}\\p{M}_/~.%:<\\-])(~?\\/${TC}(?:${TC}|\\/)*|(?:\\.\\/)?[\\p{L}\\p{N}\\p{M}_@.\\-]+\\/(?:${TC}|\\/)*)(:\\d+(?::\\d+)?)?`,
    ].join('|'),
    'gu',
  );
  const unescape_ = (p) => p.replace(/\\ /g, ' ');
  const REL_PATH = /^(?:\.\/)?[^/~][^\0]*\/[^/\0]*\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,8}$/; // relative: always with an extension
  const noDots = (p) => !p.replace(/^\.\//, '').split('/').some((x) => x === '.' || x === '..' || x === '');
  /** text → a path to look for ('/…', '~/…' or 'src/…', no trailing slash), or null. */
  function asPath(raw) {
    const p = unescape_(raw).replace(/(?<=[^/~])\/$/, '');
    if (p.length > 1024 || !noDots(p.replace(/^~?\//, ''))) return null;
    if (/^~?\//.test(p)) return pathish(p) ? p : null;
    return REL_PATH.test(p) ? p.replace(/^\.\//, '') : null;
  }
  /**
   * What may be a link in a line of a terminal or of code, left to right: { start, end, url } or
   * { start, end, path, alts: [{ end, path }] } – alts: the same path read on over spaces ("/Users/me/My File.pdf"). A path
   * here is only a candidate: it becomes a link once the file is there (the caller asks).
   */
  function textLinks(text) {
    let t = String(text ?? '');
    const out = urlSpans(t);
    for (const u of out) t = t.slice(0, u.start) + '\0'.repeat(u.end - u.start) + t.slice(u.end);
    TERM_PATH.lastIndex = 0;
    for (let m = TERM_PATH.exec(t); m; m = TERM_PATH.exec(t)) {
      const at = m.index;
      if (m[1]) {
        const raw = trimTail(m[1]);
        const hard = fileUrlPath(raw);
        const path = hard || fileUrlPath(raw, softPath);
        if (path) out.push({ start: at, end: at + raw.length, path, alts: [], ...(hard ? {} : { soft: true }) });
        continue;
      }
      if (m[2]) {
        const path = /^\s|\s$|\s~?\//.test(m[3]) || (/\s/.test(m[3]) && !/^~?\//.test(m[3])) ? null : asPath(m[3]);
        if (path) out.push({ start: at + 1, end: at + m[0].length - 1, path, alts: [] });
        else TERM_PATH.lastIndex = at + 1; // quotes around something else ('see /a/b.js'): looked into again
        continue;
      }
      const raw = m[6] ? m[5] : trimTail(m[5]);
      const path = asPath(raw);
      const alts = [];
      if (!m[6] && raw === m[5] && /^~?\//.test(raw)) {
        let end = at + raw.length;
        for (let k = 0; k < 6 && alts.length < 3; k++) {
          const w = WORD_ON.exec(t.slice(end, end + 200));
          if (!w || /^ ~?\//.test(w[0])) break;
          const cut = trimTail(w[0]);
          const whole = t.slice(at, end + cut.length);
          const p = /\.\d+$/.test(whole) || !HAS_EXT.test(whole) ? null : asPath(whole);
          if (p) alts.push({ end: end + cut.length + (cut === w[0] ? LINE_ON.exec(t.slice(end + cut.length))[0].length : 0), path: p });
          if (cut !== w[0]) break;
          end += w[0].length;
        }
      }
      if (path || alts.length) out.push({ start: at, end: at + raw.length + (m[6] || '').length, path, alts });
    }
    return out.sort((a, b) => a.start - b.start);
  }
  const WORD_ON = new RegExp(`^ (?:${TC}|\\/)+`, 'u');
  const LINE_ON = new RegExp(`^${LINE_SRC}`);
  /** Absolute paths in the code blocks of a message (its links there) – no relative ones, no reading on over spaces. */
  const blockPaths = (text) =>
    mdBlocks(text)
      .filter((b) => b.t === 'code')
      .flatMap((b) => codeLinks(b.text).filter((l) => l.path && !l.soft).map((l) => l.path));
  const MAX_BLOCK_LINKS = 60;
  /** The addresses and absolute paths of a code block: { start, end, url } | { start, end, path }, at most MAX_BLOCK_LINKS. */
  function codeLinks(text) {
    const src = String(text ?? '');
    if (src.length > MAX_HL) return [];
    const out = [];
    let at = 0;
    for (const line of src.split('\n')) {
      if (line.length < 4000) for (const l of textLinks(line)) if (l.url || /^~?\//.test(l.path || '')) out.push({ start: at + l.start, end: at + l.end, ...(l.url ? { url: l.url } : { path: l.path, ...(l.soft ? { soft: true } : {}) }) });
      if (out.length >= MAX_BLOCK_LINKS) return out.slice(0, MAX_BLOCK_LINKS);
      at += line.length + 1;
    }
    return out;
  }

  // the inline rules, in order; BARE_AT stands for a bare path with its line number (PATH_SRC)
  const INLINE_SRC = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(!?\[([^\]\n]+)\]\((<[^>\n]+>|[^\s)]+)\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|((?<![\w*])\*[^*\s](?:[^*\n]*[^*\s])?\*(?![\w*]))|(~~[^~\s](?:[^~\n]*[^~\s])?~~)|(<[bB][rR]\s*\/?>)|((?<![\p{L}\p{N}\p{M}_/~.:%-])(?:file:\/\/[^\s<>()"'`\]]*[^\s<>()"'`\].,;:!?]|(?<!<)BARE_AT(?![\p{L}\p{N}\p{M}_/])))/gu;
  const INLINE_RE = new RegExp(INLINE_SRC.source.replace('BARE_AT', () => `(?:${DOT_SRC}(?![${PC}]*[\\p{L}\\p{N}\\p{M}_]|[${PC}]*\\/[${PC}])|${PATH_SRC})\\/?${LINE_SRC}`), 'gu');
  /**
   * Inline parts: strings and { t: 'code' | 'b' | 'i' | 's' | 'a', text, href?, parts? } and { t: 'br' } – href only
   * http(s). b / i / s carry `parts` (code and links inside bold, 078); `text` stays the plain inner text.
   * { t: 'file', text, path, img? } – a link to a local file (file:// / absolute / ~/ path, also bare in the
   * text); a `code` part whose text is such a path carries `path` too. `soft`: see softPath.
   * `<br>` is the only HTML understood (a line break); every other tag stays text.
   */
  function mdInline(s, depth = 0) {
    const out = [];
    // *italic*: no space right inside the stars ("*.js and *.ts" stays as it is)
    const re = new RegExp(INLINE_RE);
    let last = 0;
    let m;
    s = String(s ?? '');
    const wrap = (t, inner) => ({ t, text: inner, parts: depth < 2 ? mdInline(inner, depth + 1) : [inner] });
    while ((m = re.exec(s))) {
      if (m.index > last) out.push(s.slice(last, m.index));
      if (m[1]) {
        const code = m[1].slice(1, -1);
        const as = unescape_(code.trim()).replace(/:\d+(?::\d+)?$/, '').replace(/(?<=[^/~])\/$/, '');
        const p = filePathOf(as);
        const s = p ? null : softPath(as);
        out.push(p ? { t: 'code', text: code, path: p } : s ? { t: 'code', text: code, path: s, soft: true } : { t: 'code', text: code });
      } else if (m[2]) out.push(wrap('b', m[2].slice(2, -2)));
      else if (m[3]) {
        const p = !SAFE_URL.test(m[5]) && filePathOf(m[5], { url: true });
        const s = !p && !SAFE_URL.test(m[5]) && softPath(m[5], { url: true });
        if (p) out.push({ t: 'file', text: m[4], path: p, ...(m[3][0] === '!' ? { img: true } : {}) });
        else if (s) out.push({ t: 'file', text: m[4], path: s, soft: true, raw: m[3] });
        else out.push(SAFE_URL.test(m[5]) ? { t: 'a', text: m[4], href: m[5] } : m[3]); // not http(s): the text as written
      } else if (m[6]) out.push(SAFE_URL.test(m[6]) ? { t: 'a', text: m[6], href: m[6] } : m[6]);
      else if (m[7]) out.push(wrap('i', m[7].slice(1, -1)));
      else if (m[8]) out.push(wrap('s', m[8].slice(2, -2)));
      else if (m[9]) out.push({ t: 'br' });
      else {
        const url = /^file:/i.test(m[10]);
        const as = url ? m[10] : m[10].replace(/:\d+(?::\d+)?$/, '').replace(/(?<=[^/~])\/$/, '');
        const hard = !url && DOT_PATH.test(as) ? null : filePathOf(as, { url });
        const p = hard || softPath(as, { url });
        if (!p) {
          if (last < m.index) out.pop(); // not a path: stays a part of the text around it
          continue;
        }
        out.push({ t: 'file', text: m[10], path: p, ...(hard ? {} : { soft: true, raw: m[10] }), ...(p === m[10] || url ? {} : { bare: true }) });
      }
      last = re.lastIndex;
    }
    if (last < s.length) out.push(s.slice(last));
    return out;
  }
  /** every local file path the message links to (the order of the text, no repeats) – see filePathOf. */
  function linkedPaths(text) {
    const out = new Set();
    const walk = (parts) => {
      for (const x of parts || []) {
        if (!x || typeof x !== 'object') continue;
        if (x.path && !x.soft && (x.t === 'file' || x.t === 'code')) out.add(x.path);
        if (x.parts) walk(x.parts);
      }
    };
    for (const b of mdBlocks(text)) {
      if (b.parts) walk(b.parts);
      for (const l of b.lines || []) walk(l);
      for (const it of b.items || []) walk(it);
      if (b.head) for (const c of b.head) walk(c);
      for (const r of b.rows || []) for (const c of r) walk(c);
    }
    return [...out];
  }
  // ---- GFM tables (078) ----
  /** Cells of one table row: split on unescaped `|`, outer pipes optional, `\|` → `|`. */
  function tableCells(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '';
    for (let k = 0; k < s.length; k++) {
      if (s[k] === '\\' && s[k + 1] === '|') {
        cur += '|';
        k++;
      } else if (s[k] === '|') {
        cells.push(cur.trim());
        cur = '';
      } else cur += s[k];
    }
    cells.push(cur.trim());
    return cells;
  }
  const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  /** The table's column alignments when lines[i] (header) + lines[i+1] (separator) start a table, else null. */
  function tableStart(lines, i) {
    const head = lines[i];
    const sep = lines[i + 1];
    if (head == null || sep == null || !head.includes('|') || !sep.includes('|')) return null;
    if (!TABLE_SEP_RE.test(sep)) return null;
    const cols = tableCells(head).length;
    const aligns = tableCells(sep).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''));
    return aligns.length === cols ? aligns : null;
  }
  const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const HEAD_RE = /^(#{1,6})\s+(.*)$/;
  const FENCE_RE = /^\s*```/;
  const QUOTE_RE = /^\s*>\s?/;
  const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
  /**
   * Blocks: { t: 'code', text, lang } · { t: 'h', level, parts } · { t: 'ul' | 'ol', items: [parts] } ·
   * { t: 'quote', lines: [parts] } · { t: 'hr' } · { t: 'p', lines: [parts] } ·
   * { t: 'table', align: ['left' | 'center' | 'right' | ''], head: [parts], rows: [[parts]] }.
   * A list item that starts with `[ ]` / `[x]` begins with the part { t: 'task', done }.
   */
  function mdBlocks(text) {
    const blocks = [];
    const lines = String(text ?? '').split('\n');
    let i = 0;
    const plainLine = (l) => l.trim() && !FENCE_RE.test(l) && !HEAD_RE.test(l) && !LIST_RE.test(l) && !QUOTE_RE.test(l) && !HR_RE.test(l);
    while (i < lines.length) {
      const l = lines[i];
      if (FENCE_RE.test(l)) {
        const lang = l.replace(FENCE_RE, '').trim().split(/\s/)[0] || '';
        const buf = [];
        i++;
        while (i < lines.length && !FENCE_RE.test(lines[i])) buf.push(lines[i++]);
        i++;
        blocks.push({ t: 'code', text: buf.join('\n'), lang });
      } else if (!l.trim()) i++;
      else if (HR_RE.test(l)) {
        blocks.push({ t: 'hr' });
        i++;
      } else if (HEAD_RE.test(l)) {
        const m = HEAD_RE.exec(l);
        blocks.push({ t: 'h', level: m[1].length, parts: mdInline(m[2]) });
        i++;
      } else if (LIST_RE.test(l)) {
        const firstM = LIST_RE.exec(l);
        const t = /^\d/.test(firstM[2]) ? 'ol' : 'ul';
        const items = [];
        while (i < lines.length && LIST_RE.test(lines[i])) {
          const lm = LIST_RE.exec(lines[i]);
          const curT = /^\d/.test(lm[2]) ? 'ol' : 'ul';
          const indent = Math.floor(lm[1].replace(/\t/g, '  ').length / 2);
          if (indent === 0 && curT !== t) break;
          const body = lm[3];
          const task = t === 'ul' && /^\[([ xX])\]\s+/.exec(body);
          const parts = task ? [{ t: 'task', done: task[1] !== ' ' }, ...mdInline(body.slice(task[0].length))] : mdInline(body);
          if (indent > 0) parts.indent = indent;
          items.push(parts);
          i++;
        }
        blocks.push({ t, items });
      } else if (tableStart(lines, i)) {
        const align = tableStart(lines, i);
        const fit = (cells) => align.map((_, k) => mdInline(cells[k] ?? ''));
        const head = fit(tableCells(lines[i]));
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !FENCE_RE.test(lines[i])) rows.push(fit(tableCells(lines[i++])));
        blocks.push({ t: 'table', align, head, rows });
      } else if (QUOTE_RE.test(l)) {
        const q = [];
        while (i < lines.length && QUOTE_RE.test(lines[i])) q.push(mdInline(lines[i++].replace(QUOTE_RE, '')));
        blocks.push({ t: 'quote', lines: q });
      } else {
        const p = [];
        while (i < lines.length && plainLine(lines[i]) && !(p.length && tableStart(lines, i))) p.push(mdInline(lines[i++]));
        if (!p.length) p.push(mdInline(lines[i++])); // never stuck on a line no rule takes
        blocks.push({ t: 'p', lines: p });
      }
    }
    return blocks;
  }

  const v = { langOf, tokens, highlight, parseDiff, foldLines, wordDiff, mdInline, mdBlocks, filePathOf, fileUrlPath, softPath, linkedPaths, urlSpans, textLinks, codeLinks, blockPaths, MAX_HL, CLASSES };
  if (typeof module === 'object' && module.exports) module.exports = v;
  root.zbView = v;
})(typeof window !== 'undefined' ? window : globalThis);
