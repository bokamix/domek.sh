// does the last message of an agent's turn ask the user for something (a decision, a confirmation, data)?
// Only then does a session that finished its turn show in the Inbox ("waits for your reply"); a plain report ("Done,
// the tests pass.") stays a state in Active. A heuristic without a model call, Polish and English; when in doubt – no.
//   - only the end counts: code blocks, quotes and a trailing list of options are left out, then the last sentence
//     of the last paragraph (a courtesy like "Thanks!" after it is skipped)
//   - it asks when that sentence ends with "?", starts like a question ("Czy mam…", "Should I…") or asks for
//     something ("Daj znać, który…", "Please confirm…", "Wybierz…", "Podaj…")
//   - generic closers ("Let me know if you need anything else.", "Daj znać, gdybyś czegoś potrzebował.") do not ask

// \b and \w of JS regexps know only ASCII ("potwierdź", "któr…" would not match) – letters of any script instead
const W = '[\\p{L}\\p{N}_]';
const U = (re) => new RegExp(re.source.replace(/\\b/g, `(?:(?<!${W})(?=${W})|(?<=${W})(?!${W}))`).replace(/\\w/g, W), `${re.flags.replace('u', '')}u`);

const LIST_ITEM = /^\s*(?:[-*+•]|\d{1,2}[.)]|[a-hA-H][.)]|\[[ xX]\]|(?:option|opcja|wariant)\s+\w{1,3}\s*[:.)\-–])\s+/i;
const COURTESY = U(/^(?:thanks|thank you|cheers|dzięki|dziękuję|pozdrawiam|pozdro|ok|okay)\b[^?]{0,20}$/i);

// a sentence that starts like a question (even when the "?" is missing)
const QUESTION_START = [
  /^(?:czy|a czy)\s+(?:mam|mogę|możemy|mamy|chcesz|wolisz|powinienem|powinnam|powinniśmy|zrobić|dodać|scalić|kontynuować|przejść|wdrożyć|zostawić|usunąć|robimy|idziemy|kontynuujemy|jest ok|to ok)\b/i,
  /^(?:mam|możemy|mogę)\s+\S+.*\?/i,
  /^(?:should|shall|can|may|could)\s+(?:i|we)\b/i,
  /^(?:do|would)\s+you\s+(?:want|like|prefer)\b/i,
  /^(?:which|what)\s+(?:one|option|approach|way|version|variant)\b.*\b(?:do|would|should|shall)\b/i,
].map(U);

// a request for a decision / a confirmation / data, anywhere in the last sentence
const REQUEST = [
  /\bdaj(?:cie)?\s+(?:mi\s+)?znać,?\s+(?:czy|któr\w*|jak\w*|co|kiedy|gdzie|ile|jeśli\s+(?:mam|chcesz,?\s+(?:żebym|abym)))/i,
  /\bnapisz(?:\s+mi)?,?\s+(?:czy|któr\w*|jak\w*|co|kiedy)\b/i,
  /\b(?:potwierdź|zatwierdź|wybierz|zdecyduj|podaj|wskaż|prześlij\s+mi)\b/i,
  /\b(?:czekam|poczekam)\s+na\s+(?:twoj\w*|decyzj\w*|odpowied\w*|potwierdzeni\w*|zgod\w*|wybór|dane|informacj\w*|sygnał)/i,
  /\bpotrzebuję\s+(?:od\s+ciebie|twoj\w*|decyzji|potwierdzenia|informacji|danych|odpowiedzi|zgody|dostępu|hasła|klucza)/i,
  /\bproszę\s+o\s+(?:decyzj\w*|potwierdzeni\w*|odpowied\w*|wybór|informacj\w*|dane|zgod\w*|akceptacj\w*)/i,
  /\blet\s+me\s+know\s+(?:which|whether|how|what|when|where|if\s+(?:i\s+should|you\s+(?:want|would\s+like|'d\s+like|’d\s+like|prefer)\s+me\s+to|(?:this|that|it)\s+(?:works|looks)))/i,
  /\btell\s+me\s+(?:which|whether|how|what|if)\b/i,
  /\bplease\s+(?:confirm|choose|pick|select|decide|provide|send|share|approve|advise|specify|clarify)\b/i,
  /^(?:confirm|choose|pick|select|decide|provide)\b/i,
  /\b(?:waiting|wait)\s+for\s+your\s+(?:decision|confirmation|answer|input|reply|go-ahead|approval|choice)\b/i,
  /\bi\s+need\s+(?:you\s+to|your|a\s+decision|confirmation|the\s+\w+\s+(?:from\s+you))/i,
  /\b(?:your\s+call|up\s+to\s+you)\b/i,
].map(U);

// closers that only offer help – not a question to the user
const GENERIC = [
  /\blet\s+me\s+know\s+if\s+(?:you\s+)?(?:need|have|run\s+into|see|hit|want)\s+(?:anything|any|more|further|other|something)\b/i,
  /\blet\s+me\s+know\s+if\s+(?:anything|something|there(?:'s|’s|\s+is)\s+anything)\b/i,
  /\b(?:feel\s+free|happy\s+to\s+help|hope\s+(?:this|that|it)\s+helps)\b/i,
  /\bdaj(?:cie)?\s+(?:mi\s+)?znać,?\s+(?:jeśli|jeżeli|gdyby|gdybyś|w\s+razie)\b(?!\s+(?:mam|chcesz,?\s+(?:żebym|abym)))/i,
  /\b(?:anything\s+else|coś\s+jeszcze|czegoś\s+jeszcze)\b/i, // "Anything else?", "Can I help with anything else?"
].map(U);

/** Plain text of a message for the classifier: no code blocks, quotes, inline code, links or emphasis. */
function plain(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\s*(```|~~~)[\s\S]*?^\s*\1[^\n]*$/gm, '\n') // fenced code
    .replace(/^\s*(```|~~~)[\s\S]*$/m, '\n') // an unclosed fence at the end: all of it is code
    .replace(/^ {0,3}>.*$/gm, '') // quotes
    .replace(/`[^`\n]*`/g, 'code') // inline code: a "?" inside it does not ask
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'link')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|\s)[*_](\S[^*_\n]*?)[*_](?=\s|$|[.,!?:;])/g, '$1$2');
}

/** The end of a sentence without decoration: emoji, closing quotes / brackets / markdown. */
const trimEnd = (s) => s.replace(/[\s"'”’»)\]*_~\p{Extended_Pictographic}\u{FE0F}\u{200D}]+$/u, '');
const trimStart = (s) => s.replace(/^[\s"'„“«(\[*_~#-]+/u, '');

function sentences(par) {
  const flat = par.replace(/\s+/g, ' ').trim();
  if (!flat) return [];
  // a sentence ends at . ! ? … followed by a space – not inside "serve.test.js" or "v1.2"
  return flat.split(/(?<=[.!?…]["'”’»)\]]*)\s+/).map((s) => trimStart(trimEnd(s.trim()))).filter((s) => /[\p{L}\p{N}]/u.test(s));
}

/** Whether one sentence asks the user. */
function sentenceAsks(s) {
  if (!s) return false;
  if (GENERIC.some((re) => re.test(s))) return false;
  if (/\?$/.test(s)) return true;
  if (QUESTION_START.some((re) => re.test(s))) return true;
  return REQUEST.some((re) => re.test(s));
}

/**
 * Does the message ask the user for something? text: the last assistant message of a turn (markdown).
 * → true only for a clear question / request at its end.
 */
export function asksUser(text) {
  const lines = plain(text).split('\n');
  // trailing empty lines, then a trailing list (options to choose from, or the changes of a report)
  // trailing courtesy lines ("Thanks!") and empty lines
  while (lines.length && (!lines.at(-1).trim() || COURTESY.test(trimStart(trimEnd(lines.at(-1).trim()))))) lines.pop();
  const list = [];
  while (lines.length && (LIST_ITEM.test(lines.at(-1)) || (!lines.at(-1).trim() && list.length && LIST_ITEM.test(lines.at(-2) || '')))) {
    const l = lines.pop();
    if (l.trim()) list.unshift(l.replace(LIST_ITEM, ''));
  }
  // a list of questions ("1. Czy X? 2. Czy Y?") asks too
  if (list.length && /\?$/.test(trimEnd(list.at(-1)))) return true;
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  if (!lines.length) return false;
  // the last paragraph
  let start = lines.length - 1;
  while (start > 0 && lines[start - 1].trim()) start--;
  const sents = sentences(lines.slice(start).join(' '));
  if (!sents.length) return false;
  let i = sents.length - 1;
  if (i > 0 && COURTESY.test(sents[i])) i--;
  // before a list: "Which one do you prefer:" / "Wybierz jedną z opcji:" – the colon stands for the question
  const last = list.length ? sents[i].replace(/:$/, '') : sents[i];
  if (list.length && /:$/.test(sents[i]) && /\b(?:which|what|wybierz|któr\w*|choose|pick|select|wolisz|prefer)\b/i.test(sents[i])) return true;
  return sentenceAsks(last);
}
