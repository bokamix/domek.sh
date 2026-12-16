// What an agent shows on its screen only (no hook, no transcript): the question whether a folder is trusted, asked once
// at the first interactive start in a folder. Its highlighted answer is "Yes", so the Enter of a message typed into the
// session would accept it – the terminal host holds messages back while it is open (src/sessions/terminal.js).
// Hermes has no such question.
import { adapterOf } from './index.js';

// the words without spaces (see bare); the last one is an answer, below the question
const ASKS = {
  claude: /doyoutrustthefilesinthisfolder|yes,?i?trustthisfolder|isthisaprojectyoucreatedoroneyoutrust/g,
  // agy 1.5: "Do you trust the contents of this project?" – "Yes, I trust this folder" / "No, exit"
  antigravity: /doyoutrustthecontentsofthis(?:project|folder|directory|workspace)|yes,?itrustthisfolder/g,
  // codex-rs/tui/src/onboarding/trust_directory.rs: "Trust this folder? Codex can …" – "Trust and continue" / "Quit";
  // before: "Do you trust the contents of this directory?" – "Yes, continue" / "No, quit"
  codex: /trustthisfolder\?codexcan|trustandcontinue|doyoutrustthecontentsofthisdirectory/g,
};
const TAIL = 12_000; // characters of raw output looked at
const AFTER = 400; // the rest of the question itself; more text than this below it = the screen went on

/** The text of raw terminal output without control sequences and white space (Ink moves the cursor instead of spaces). */
const bare = (raw) =>
  String(raw || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][0-9A-Za-z]|\x1b./g, '')
    .replace(/[\s\x00-\x1f]/g, '')
    .toLowerCase();

/** Is the folder-trust question of this agent the last thing on this screen? */
export function trustQuestionOpen(raw, agent = 'claude') {
  const asks = Object.hasOwn(ASKS, agent) ? ASKS[agent] : null;
  if (!asks) return false;
  const t = bare(String(raw || '').slice(-TAIL));
  let end = -1;
  for (const m of t.matchAll(asks)) end = m.index + m[0].length;
  return end >= 0 && t.length - end < AFTER;
}

export const trustWaits = (agent) => `${adapterOf(agent).label} asks whether you trust this folder – answer it in Terminal first`;
