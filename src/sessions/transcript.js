// Turns the stream-json stream into readable lines (without hook/system noise).

export function short(v, n = 120) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  const one = (s || '').replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/** The most telling argument of a tool call (command, file, pattern, URL…), shortened. */
export function toolArg(input = {}) {
  input = input && typeof input === 'object' ? input : {};
  // 232 e2: AskUserQuestion → its question (more than one: "+ n more"), ExitPlanMode → the plan's first line – never raw JSON
  if (Array.isArray(input.questions) && input.questions.length) {
    const q = input.questions.map((x) => (typeof x === 'string' ? x : x?.question || x?.header || '')).filter(Boolean);
    if (q.length) return short(q.length > 1 ? `${q[0]} (+${q.length - 1} more)` : q[0], 90);
  }
  if (typeof input.plan === 'string' && input.plan.trim()) return short(input.plan.trim().split('\n').find((l) => l.trim()).replace(/^#+\s*/, ''), 90);
  const key =
    input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt ?? input.code ?? input.image_url;
  return key !== undefined ? short(key, 90) : short(input, 90);
}

function toolSummary(name, input = {}) {
  return `${name}(${toolArg(input)})`;
}

// "user" lines Claude Code writes that the user never typed – the summary continuing a compacted conversation
// and an interrupted turn. session.js fromClaudeTranscript turns them into domek marks; older stored streams still
// have them as ccsPrompt events, so the views (chatEntries, transcriptLines) check the text too.
const COMPACT_RE = /^\s*This session is being continued from a previous conversation\b/i;
const INTERRUPT_RE = /^\s*\[(Request interrupted by user|Request cancelled by user|Interrupted by user)[^\]]*\]\s*$/i;
/** 'compact' | 'interrupted' | null for the text of a "user" line. */
export const systemMark = (text) => (COMPACT_RE.test(String(text ?? '')) ? 'compact' : INTERRUPT_RE.test(String(text ?? '')) ? 'interrupted' : null);

/** Returns a list of { kind, text } – kind:'text' | 'tool' | 'toolResult' | 'error' | 'result' | 'info'. */
export function transcriptLines(events) {
  const out = [];
  for (const ev of events) {
    if (ev.type === 'system' && ev.subtype === 'init') {
      out.push({ kind: 'info', text: ev.cwd ? `model: ${ev.model || '?'} · cwd: ${ev.cwd} · mode: ${ev.permissionMode || '?'}` : `model: ${ev.model || '?'}` });
    } else if (ev.type === 'assistant' && ev.message?.content) {
      for (const c of ev.message.content) {
        if (c.type === 'text' && c.text?.trim()) out.push({ kind: 'text', text: c.text.trim() });
        else if (c.type === 'tool_use') out.push({ kind: 'tool', text: toolSummary(c.name, c.input) });
      }
    } else if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const c of ev.message.content) {
        // the user's own messages – only in custom sessions (session.js marks them), never in `claude -p` streams
        if (ev.ccsPrompt && c.type === 'text' && c.text?.trim()) {
          const m = systemMark(c.text);
          if (m === 'compact') out.push({ kind: 'info', text: '— conversation compacted —' });
          else if (!m) out.push({ kind: 'prompt', text: c.text.trim() });
        }
        if (c.type !== 'tool_result') continue;
        let content = c.content;
        if (Array.isArray(content)) content = content.map((x) => x.text || '').join(' ');
        out.push({ kind: c.is_error ? 'error' : 'toolResult', text: short(content || '(empty)', 160) });
      }
    } else if (ev.type === 'zenobot' && ev.subtype === 'compact') {
      out.push({ kind: 'info', text: '— conversation compacted —' }); // never a "prompt"
    } else if (ev.type === 'result') {
      const cost = ev.total_cost_usd != null ? ` · $${ev.total_cost_usd.toFixed(4)}` : '';
      const dur = ev.duration_ms != null ? ` · ${(ev.duration_ms / 1000).toFixed(0)} s` : '';
      out.push({ kind: ev.is_error ? 'error' : 'result', text: `end: ${ev.subtype}${dur}${cost}${ev.agent && ev.agent !== 'claude' ? (ev.error ? ` · ${short(ev.error, 120)}` : '') : ` · turns: ${ev.num_turns ?? '?'}`}` });
      for (const d of ev.permission_denials || []) {
        out.push({ kind: 'error', text: `permission denied: ${d.tool_name} ${short(d.tool_input || '', 80)}` });
      }
    }
  }
  return out;
}

/** Wraps text to a width (with a prefix for the first and following lines). */
export function wrap(text, width, first = '', rest = '') {
  const lines = [];
  for (const para of String(text).split('\n')) {
    let cur = '';
    let prefix = lines.length === 0 ? first : rest;
    const w = Math.max(10, width - prefix.length);
    const words = para.split(/(\s+)/);
    for (const word of words) {
      if ((cur + word).length > w && cur.trim()) {
        lines.push(prefix + cur.trimEnd());
        prefix = rest;
        cur = word.trimStart();
        while (cur.length > w) {
          lines.push(prefix + cur.slice(0, w));
          cur = cur.slice(w);
        }
      } else {
        cur += word;
      }
    }
    lines.push(prefix + cur.trimEnd());
  }
  return lines;
}
