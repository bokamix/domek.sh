// @ts-check
// Names of the app, its commands, files and folders – one place. The app was renamed three times: cc-scheduler / ccs →
// Zeno Bot (zenobot) → Zeno Blue (zenoblue) → domek.sh (domek). Old names stay in LEGACY_* lists (newest first): still read and migrated.
// No imports besides node builtins: everything else imports this module.

export const APP_NAME = 'domek.sh';
export const CMD = 'domek';
/** The short command of the Zeno Blue era – kept as an alias without a notice (domek itself is short). */
export const CMD_SHORT = 'zb';
/** Project config file, project data folder and the per-user folder (in $HOME). */
export const CONFIG_NAME = 'domek.json';
export const PROJECT_DIR = '.domek';
export const HOME_DIR_NAME = '.domek';
/** Install metadata written by install.sh next to the code (src/update.js). */
export const INSTALL_FILE = '.domek-install.json';
/** Claude Code skill folder (~/.claude/skills/<name>/). */
export const SKILL_NAME = 'domek';
export const LAUNCHD_LABEL = 'sh.domek.daemon';
export const SYSTEMD_UNIT = 'domek.service';
/** The public GitHub repo (install.sh, releases, update check, "Report a bug"). */
export const REPO = 'bokamix/domek.sh';
/** Where "Report a bug" opens a new issue (the public repo; title/body go in the URL, nothing is sent by the app). */
export const ISSUES_NEW_URL = `https://github.com/${REPO}/issues/new`;
/** npm package name (an npm install lives in <prefix>/lib/node_modules/<name>). */
export const NPM_NAME = 'domek.sh'; // npm refused plain "domek" (too close to existing names); the command stays domek

// Old names – newest first (Zeno Blue, Zeno Bot, then cc-scheduler). Still read (and migrated) so existing installs keep working.
export const LEGACY_APP_NAMES = ['Zeno Blue', 'Zeno Bot', 'cc-scheduler'];
export const LEGACY_CMDS = ['zenoblue', 'zenobot', 'ccs', 'cc-scheduler'];
export const LEGACY_CONFIG_NAMES = ['zenoblue.json', 'zenobot.json', 'cc-scheduler.json'];
export const LEGACY_PROJECT_DIRS = ['.zenoblue', '.zenobot', '.cc-scheduler'];
export const LEGACY_HOME_DIR_NAMES = ['.zenoblue', '.zenobot', '.cc-scheduler'];
export const LEGACY_INSTALL_FILES = ['.zenoblue-install.json', '.zenobot-install.json', '.ccs-install.json'];
export const LEGACY_SKILL_NAMES = ['zenoblue', 'zenobot', 'cc-scheduler'];
export const LEGACY_LAUNCHD_LABELS = ['com.zenoblue.daemon', 'com.zenobot.daemon', 'com.cc-scheduler.daemon'];
export const LEGACY_SYSTEMD_UNITS = ['zenoblue.service', 'zenobot.service', 'cc-scheduler.service'];
export const LEGACY_NPM_NAMES = ['domek', 'zenoblue', 'zenobot']; // domek: development builds before the npm name

/** Config file names a project folder may have, preferred first. */
export const CONFIG_NAMES = [CONFIG_NAME, ...LEGACY_CONFIG_NAMES];
/** Project data folder names, preferred first. */
export const PROJECT_DIRS = [PROJECT_DIR, ...LEGACY_PROJECT_DIRS];

/** A command line of one of our processes (any of the names) – never matches the unrelated `zeno` app (`zeno`, ~/.zeno).
 * domek only as our script (bin/domek.js), the `domek` command itself or a path in ~/.domek/ – a project folder
 * that merely has "domek" in its name (domek-site/server.js) is not ours. */
export const PROCESS_RE = /(^|\/)domek(\.js)?(\s|$)|\/\.domek\/|zenoblue|zenobot|\/zb\b|\bccs(\.js)?\b|cc-scheduler/; // /zb: started through the `zb` link

/** Environment variable prefixes, newest first: DOMEK_<name>, then ZENOBLUE_<name>, ZENOBOT_<name> and CCS_<name>. */
export const ENV_PREFIXES = ['DOMEK_', 'ZENOBLUE_', 'ZENOBOT_', 'CCS_'];

/**
 * Environment setting by its short name: DOMEK_<name>, falling back to the old ZENOBLUE_<name>, ZENOBOT_<name> and
 * CCS_<name>. envVar('HOME') → $DOMEK_HOME ?? $ZENOBLUE_HOME ?? $ZENOBOT_HOME ?? $CCS_HOME. Empty values count as unset.
 */
export function envVar(name, env = process.env) {
  for (const p of ENV_PREFIXES) {
    const v = env[`${p}${name}`];
    if (v !== undefined && v !== '') return v;
  }
  return undefined;
}

/**
 * 189: OpenAI Codex (187) is hidden until 187 e2 – it exists (registry, task agents, forms, error lists) only with
 * DOMEK_EXPERIMENTAL_CODEX=1 (or ZENOBLUE_/ZENOBOT_/CCS_). Read once, when src/agents/index.js and src/config.js load.
 */
export const experimentalCodex = (env = process.env) => envVar('EXPERIMENTAL_CODEX', env) === '1';

/** All spellings of a variable for a child process (old scripts and skills may still read ZENOBLUE_* / ZENOBOT_* / CCS_*). */
export const envPair = (name, value) => Object.fromEntries(ENV_PREFIXES.map((p) => [`${p}${name}`, value]));
