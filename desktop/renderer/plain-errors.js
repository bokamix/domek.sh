// Errors in plain words – pure, no DOM. A classic script like project-split.js: the page gets window.zbErr, the tests
// load it with node:vm. What an agent, Node or the browser says ("error_during_execution", "hermes exit code 1",
// "Failed to fetch") becomes one sentence a person understands plus what to do; the raw text goes to "Details".
// A text that is already a human sentence (the agent's first line, the verifier's summary, our own messages) stays
// as it is. Values often arrive cut to one line ("process exited without a result (cod…"), so nothing is anchored
// at the end.
(function (root) {
  const AGENT = { claude: 'Claude Code', hermes: 'Hermes Agent', agy: 'Google Antigravity', antigravity: 'Google Antigravity' };
  const agentName = (bin) => AGENT[String(bin || '').split('/').pop()] || null;
  // [pattern, sentence, what to do] – the pattern may sit inside a longer line ("2× in a row: error_during_execution")
  const RULES = [
    [/\berror_during_execution\b/g, 'The agent stopped with an error', 'the transcript shows its last steps'],
    [/\berror_max_turns\b/g, 'The agent ran out of turns before it finished', 'run it again or give it a smaller task'],
    [/\berror_max_budget_usd\b/g, 'The agent reached its spending limit', 'raise the limit or give it a smaller task'],
    [/\berror_max_structured_output_retries\b/g, 'The agent could not give its answer in the expected form', 'run it again'],
    [/\bhermes exit code -?\d+/gi, 'Hermes Agent ended without an answer', 'the transcript shows its last steps'],
    [/\bantigravity status [\w-]*/gi, 'Google Antigravity ended without an answer', 'the transcript shows its last steps'],
    [/\bprocess exited without a result(?: \([^)]*\)?)?/gi, 'The agent ended without an answer', 'the transcript shows its last steps'],
    [/\bstopped \((?:SIG[A-Z]+|code -?\d+)\)/g, 'The agent process stopped before it finished', 'run it again'],
  ];
  const NO_SERVER = /failed to fetch|networkerror|load failed|network request failed|connection to the server lost|no connection to the server/i;
  const NOT_FOUND = /(?:command )?"([^"]+)"(?: of task "[^"]+")? (?:was )?not found in PATH|\(?"([^"]+)"\)? was not found in PATH/i;
  const START = /^failed to start "([^"]+)":\s*(.*)$/i;
  // a bare code no rule knows: snake_case, an errno (ENOENT – capitals only: "Ended" is a word), "<thing> exit code N",
  // a lone "error"; never a word or a number that may be a plain result ("404", "git status clean")
  const CODE = /^(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+|E[A-Z]{2,}|[\w-]+ exit code -?\d+|[Ee]rror)\.?…?$/;
  const GENERIC = 'Something went wrong';
  // 235 e2: what the server passes on from Node, git or the network ("ENOENT: no such file or directory, open '/x'",
  // "spawn gh ENOENT") – the whole line becomes one sentence + what to do, the raw text goes to Details
  const SPAWN = /\bspawn (\S+) ENOENT\b/;
  // only the raw shapes (anchored at the start): a human sentence that mentions "permission denied" stays as it is
  const ERRNO = /^(?:Error: )?(E[A-Z]+)(?::|\b)/;
  const NET = /^(?:Error: )?(?:connect|getaddrinfo|read|write) (E[A-Z_]+)\b/;
  const SYSTEM = {
    ENOENT: ['A file or folder is missing', 'it may have been moved or deleted – refresh and try again'],
    EACCES: ['No permission to change this file or folder', 'check who owns it, then try again'],
    EPERM: ['No permission to change this file or folder', 'check who owns it, then try again'],
    ENOSPC: ['The disk is full', 'free some space, then try again'],
    EEXIST: ['It already exists', 'pick another name'],
    ETIMEDOUT: ['It took too long to answer', 'try again in a moment'],
    ECONNREFUSED: ['Could not reach the other side', 'check the internet connection, then try again'],
    ECONNRESET: ['Could not reach the other side', 'check the internet connection, then try again'],
    ENOTFOUND: ['Could not reach the other side', 'check the internet connection, then try again'],
    EAI_AGAIN: ['Could not reach the other side', 'check the internet connection, then try again'],
  };
  const OTHER = [
    [/^fetch failed$/i, 'Could not reach the other side', 'check the internet connection, then try again'],
    [/^fatal: not a git repository\b/i, 'This folder is not a git repository', 'only a git folder has this'],
  ];
  // a missing value glued into a message ("✗ undefined") – nothing to show in Details
  const EMPTY = /^(?:undefined|null|\[object Object\])$/;
  const lower = (s) => s.charAt(0).toLowerCase() + s.slice(1);

  /**
   * One raw error → { text, fix, details }: text – the sentence (starts with a capital), fix – what to do (or ''),
   * details – the raw text when the sentence replaced it (null when the text was human already), generic – no rule knew the code. A leading glyph
   * (✗ ⚠ …) stays in front of the text.
   */
  function explain(raw) {
    const s = String(raw ?? '');
    const lead = /^([✓✗⚠▶■↻⧉↑])\s*/u.exec(s)?.[0] || '';
    const body = s.slice(lead.length).trim();
    const out = (text, fix) => ({ text: `${lead}${text}`, fix: fix || '', details: body });
    if (!body) return { text: s, fix: '', details: null };
    if (NO_SERVER.test(body)) return out('No connection to the server', 'try again when it is back');
    const nf = NOT_FOUND.exec(body);
    if (nf) {
      const bin = (nf[1] || nf[2] || '').split('/').pop();
      return out(`${agentName(bin) || `"${bin}"`} is not installed here`, 'Settings → Agents installs it');
    }
    const st = START.exec(body);
    if (st) {
      const who = agentName(st[1]) || 'The agent';
      return /ENOENT|not found/i.test(st[2]) ? out(`${who} is not installed here`, 'Settings → Agents installs it') : out(`${who} could not start`, 'try again in a moment');
    }
    if (EMPTY.test(body)) return { text: `${lead}${GENERIC}`, fix: 'try again', details: null, generic: true, empty: true };
    const sp = SPAWN.exec(body);
    if (sp) {
      const bin = sp[1].split('/').pop();
      const who = agentName(bin);
      return out(`${who || `"${bin}"`} is not installed here`, who ? 'Settings → Agents installs it' : 'install it, then try again');
    }
    const code = (NET.exec(body) || ERRNO.exec(body))?.[1];
    if (code && SYSTEM[code]) return out(...SYSTEM[code]);
    for (const [re, sentence, what] of OTHER) if (re.test(body)) return out(sentence, what);
    let fix = '';
    let changed = false;
    let text = body;
    for (const [re, sentence, what] of RULES) {
      text = text.replace(re, (m, at) => {
        changed = true;
        fix ||= what;
        return at === 0 || !/^The /.test(sentence) ? sentence : lower(sentence); // "Hermes Agent …" keeps its capital
      });
    }
    if (changed) return out(text, fix);
    if (CODE.test(body)) return { ...out(GENERIC, ''), generic: true };
    return { text: s, fix: '', details: null };
  }
  /** The sentence and what to do in one line ("The agent stopped with an error – the transcript shows its last steps"). */
  function plain(raw) {
    const e = explain(raw);
    if (e.empty) return `${e.text} – ${e.fix}`;
    if (e.generic) return `${e.text} (${e.details})`;
    return e.fix ? `${e.text} – ${e.fix}` : e.text;
  }
  /** Only the sentence – for a short line (a row, a tooltip); a human text stays as it is. */
  const short = (raw) => explain(raw).text;
  root.zbErr = { explain, plain, short };
})(typeof window !== 'undefined' ? window : globalThis);
