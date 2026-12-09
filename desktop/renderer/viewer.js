// Pure helpers of the file preview, the diff view and markdown – no DOM, no HTML strings.
// A classic script like gestures.js: the page gets window.zbView, the tests load it with node:vm.
//  - highlight(text, lang) → lines of [class, text] tokens; joined, the texts are exactly the input (app.js puts them
//    into text nodes only – nothing here is ever parsed as HTML);
//  - parseDiff(text) → hunks with old/new line numbers; foldLines() folds long unchanged runs;
//  - mdBlocks(text) → a small markdown tree (blocks + inline parts); links only http(s).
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
  const BARE_PATH = /^~?\/(?:[\w@%+=,.~-]+\/)*[\w@%+=,~-][\w@%+=,.~-]*\.[A-Za-z0-9]{1,8}$/;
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
    if (!isUrl && !url && !BARE_PATH.test(s)) return null; // bare text: only something that looks like a file path
    if (!/^~?\//.test(s) || s.includes('\0') || /^~?\/+$/.test(s) || s.endsWith('/')) return null;
    s = s.replace(/\/{2,}/g, '/');
    if (s.split('/').some((seg) => seg === '.' || seg === '..')) return null;
    return s;
  }
  /**
   * Inline parts: strings and { t: 'code' | 'b' | 'i' | 's' | 'a', text, href?, parts? } and { t: 'br' } – href only
   * http(s). b / i / s carry `parts` (code and links inside bold, 078); `text` stays the plain inner text.
   * { t: 'file', text, path, img? } – a link to a local file (file:// / absolute / ~/ path, also bare in the
   * text); a `code` part whose text is such a path carries `path` too.
   * `<br>` is the only HTML understood (a line break); every other tag stays text.
   */
  function mdInline(s, depth = 0) {
    const out = [];
    // *italic*: no space right inside the stars ("*.js and *.ts" stays as it is)
    const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(!?\[([^\]\n]+)\]\((<[^>\n]+>|[^\s)]+)\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])|((?<![\w*])\*[^*\s](?:[^*\n]*[^*\s])?\*(?![\w*]))|(~~[^~\s](?:[^~\n]*[^~\s])?~~)|(<[bB][rR]\s*\/?>)|((?<![\w/~.:%-])(?:file:\/\/[^\s<>()"'`\]]*[^\s<>()"'`\].,;:!?]|~?\/(?:[\w@%+=,.~-]+\/)*[\w@%+=,~-][\w@%+=,.~-]*\.[A-Za-z0-9]{1,8}(?![\w/])))/g;
    let last = 0;
    let m;
    s = String(s ?? '');
    const wrap = (t, inner) => ({ t, text: inner, parts: depth < 2 ? mdInline(inner, depth + 1) : [inner] });
    while ((m = re.exec(s))) {
      if (m.index > last) out.push(s.slice(last, m.index));
      if (m[1]) {
        const code = m[1].slice(1, -1);
        const p = filePathOf(code.replace(/:\d+(?::\d+)?$/, ''));
        out.push(p ? { t: 'code', text: code, path: p } : { t: 'code', text: code });
      } else if (m[2]) out.push(wrap('b', m[2].slice(2, -2)));
      else if (m[3]) {
        const p = !SAFE_URL.test(m[5]) && filePathOf(m[5], { url: true });
        if (p) out.push({ t: 'file', text: m[4], path: p, ...(m[3][0] === '!' ? { img: true } : {}) });
        else out.push(SAFE_URL.test(m[5]) ? { t: 'a', text: m[4], href: m[5] } : m[3]); // not http(s): the text as written
      } else if (m[6]) out.push(SAFE_URL.test(m[6]) ? { t: 'a', text: m[6], href: m[6] } : m[6]);
      else if (m[7]) out.push(wrap('i', m[7].slice(1, -1)));
      else if (m[8]) out.push(wrap('s', m[8].slice(2, -2)));
      else if (m[9]) out.push({ t: 'br' });
      else {
        const p = filePathOf(m[10], { url: /^file:/i.test(m[10]) });
        out.push(p ? { t: 'file', text: m[10], path: p } : m[10]);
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
        if (x.path && (x.t === 'file' || x.t === 'code')) out.add(x.path);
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

  const v = { langOf, tokens, highlight, parseDiff, foldLines, wordDiff, mdInline, mdBlocks, filePathOf, linkedPaths, MAX_HL, CLASSES };
  if (typeof module === 'object' && module.exports) module.exports = v;
  root.zbView = v;
})(typeof window !== 'undefined' ? window : globalThis);
