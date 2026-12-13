// Real screenshots of the app on demo data: docs/img/app.png (README) and site/img/{desk,phone}-*.webp (landing page).
// Manual – needs Google Chrome and puppeteer-core, not part of npm test. Everything runs in a temporary folder: a fake
// HOME (so paths read ~/code/…), a temporary CCS_HOME, CLAUDE_CONFIG_DIR and HERMES_HOME, CCS_NO_DISCOVERY=1 and the
// fake claude scripts/screenshots-claude.mjs – never the real claude, never ~/.domek. `domek serve` runs in this
// process (port 0, no token, loopback only). Desktop 1440×900, phone 390×844 as a home-screen app (PWA), both at DPR 2.
//   PUPPETEER=/path/to/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js node scripts/screenshots.mjs [out dir]
// Without [out dir] the pictures replace the ones in the repo; with it, everything (plus extra shots) goes there.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(here);
const OUT = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (OUT) fs.mkdirSync(OUT, { recursive: true });
/** Where a picture goes: the repo's own path, or the out dir when one was given (extras only there). */
const dest = (name, ext) => {
  if (OUT) return path.join(OUT, `${name}.${ext}`);
  if (name === 'app' && ext === 'png') return path.join(ROOT, 'docs/img/app.png');
  if (ext === 'webp' && SITE.includes(name)) return path.join(ROOT, 'site/img', `${name}.webp`);
  return null;
};
const SITE = ['desk-chat', 'desk-overview', 'desk-run-warning', 'phone-chat', 'phone-inbox', 'phone-run'];
const REAL_HOME = os.homedir();
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'domek-shots-')));
const HOME = path.join(tmp, 'home');
const BIN = path.join(tmp, 'bin');
fs.mkdirSync(path.join(HOME, 'code'), { recursive: true });
fs.mkdirSync(BIN);
const fake = path.join(BIN, 'claude');
fs.copyFileSync(path.join(here, 'screenshots-claude.mjs'), fake);
fs.chmodSync(fake, 0o755);
for (const [name, ver] of [['hermes', 'Hermes Agent v0.9.2'], ['agy', 'agy 1.4.0']]) {
  fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\necho "${ver}"\n`);
  fs.chmodSync(path.join(BIN, name), 0o755);
}
Object.assign(process.env, {
  HOME,
  PATH: `${BIN}:${process.env.PATH}`,
  CCS_HOME: path.join(HOME, '.domek'),
  CCS_CLAUDE_BIN: fake,
  CCS_NO_DISCOVERY: '1',
  CCS_NO_AUTO_DAEMON: '1',
  CCS_NO_PTY: '1',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
  HERMES_HOME: path.join(tmp, 'hermes-home'),
  CCS_AGY_HOME: path.join(tmp, 'agy-home'),
  CCS_SKILLS_DIR: path.join(tmp, 'skills'),
  GIT_AUTHOR_NAME: 'Alex Rivera',
  GIT_AUTHOR_EMAIL: 'alex@example.com',
  GIT_COMMITTER_NAME: 'Alex Rivera',
  GIT_COMMITTER_EMAIL: 'alex@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
});

const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
function project(name, files, commits) {
  const dir = path.join(HOME, 'code', name);
  for (const [f, t] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), t);
  }
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'Initial commit');
  for (const [f, t, msg] of commits) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), t);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', msg);
  }
  return dir;
}
const web = project(
  'acme-web',
  {
    'package.json': '{ "name": "acme-web", "private": true, "scripts": { "test": "vitest" } }\n',
    'CLAUDE.md': '# acme-web\nNext.js storefront. Run `npm test` before every commit.\n',
    'src/app/checkout/page.tsx': 'export default function Checkout() {\n  return <main>Checkout</main>;\n}\n',
    'src/app/cart/badge.tsx': 'export const Badge = ({ n }: { n: number }) => <span>{n}</span>;\n',
    'api/orders.ts': 'export async function createOrder() {}\n',
    'tests/e2e/checkout.spec.ts': "test('pays', async ({ page }) => {\n  await page.waitForTimeout(500);\n});\n",
    'README.md': '# acme-web\n',
  },
  [
    ['src/app/checkout/applepay.tsx', 'export const ApplePay = () => null;\n', 'checkout: Apple Pay button behind a flag (#212)'],
    ['api/retry.ts', 'export const retry = 3;\n', 'api/orders: retry on 502 from the payment provider'],
  ],
);
fs.writeFileSync(path.join(web, 'src/app/cart/badge.tsx'), 'export const Badge = ({ n }: { n: number }) => <span className="badge">{n > 99 ? "99+" : n}</span>;\n');
fs.writeFileSync(path.join(web, 'notes.md'), '- try the new cart badge on mobile\n');
const pipe = project('data-pipeline', { 'pyproject.toml': '[project]\nname = "data-pipeline"\n', 'scripts/row_counts.py': 'print("ok")\n', 'logs/etl-latest.log': 'ok\n' }, []);
const mobile = project('mobile-app', { 'package.json': '{ "name": "mobile-app", "private": true }\n', 'CHANGELOG.md': '# Changelog\n' }, [['app/cart.tsx', 'export {}\n', 'cart: swipe to delete']]);
const docs = project('docs-site', { 'package.json': '{ "name": "docs-site", "private": true }\n', 'docs/index.md': '# Docs\n' }, []);

const { saveConfig } = await import('../src/config.js');
const { registerProject } = await import('../src/registry.js');
saveConfig(web, {
  schedules: [
    { id: 'morning-review', name: 'Morning review', schedule: 'weekdays 9:00', model: 'sonnet', prompt: 'Review the changes from the last 24 hours (git log), run the tests and write a summary plus a to-do list to reports/.', check: "a report in reports/ with today's commits and a to-do list" },
    { id: 'deps-audit', name: 'Dependency audit', schedule: 'mon 8:00', prompt: 'Audit the dependencies (npm audit, npm outdated) and open a PR with the safe upgrades.' },
    { id: 'nightly-tests', name: 'Nightly e2e tests', schedule: 'daily 2:00', prompt: 'Run the full e2e suite; if something fails, find the commit that broke it and write reports/e2e.md.' },
  ],
});
saveConfig(pipe, {
  schedules: [
    { id: 'etl-check', name: 'Check the nightly ETL', schedule: 'daily 6:30', prompt: "Check last night's ETL run: read the log, compare row counts to the 7-day average and write reports/etl-check.md." },
    { id: 'weekly-metrics', name: 'Weekly metrics', schedule: 'fri 17:00', agent: 'hermes', prompt: 'Build the weekly metrics summary for the team channel.' },
  ],
});
saveConfig(mobile, {
  schedules: [
    { id: 'release-notes', name: 'Release notes', schedule: 'thu 15:00', inputs: [{ name: 'version', type: 'choice', options: ['2.4.0', '2.4.0-beta.2'], description: 'Version number' }], inputWaitMinutes: 5, prompt: 'Draft the release notes for the next version from the commits since the last tag.' },
  ],
});
saveConfig(docs, { schedules: [{ id: 'links', name: 'Broken links sweep', schedule: 'every 6h', agent: 'antigravity', prompt: 'Find broken links in docs/ and fix them.' }] });
for (const d of [web, pipe, mobile, docs]) registerProject(d, { approve: true });

const { Hub } = await import('../src/hub.js');
const { startServer } = await import('../src/serve.js');
const hub = new Hub({ mode: 'serve' }).start();
const srv = await startServer({ hub, host: '127.0.0.1', port: 0, noToken: true, localSocket: false });
const keep = setInterval(() => {}, 1000);
const BASE = `http://127.0.0.1:${srv.port}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (name, args = []) => (await (await fetch(`${BASE}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) })).json()).result;
async function runAndWait(dir, id) {
  await api('runNow', [dir, id]);
  for (let i = 0; i < 60; i++) {
    await wait(500);
    const p = await api('project', [dir]);
    const runs = (p.runs || []).filter((r) => r.scheduleId === id);
    if (runs.length && !runs.some((r) => r.outcome === 'running' || r.outcome === 'checking')) return runs[0];
  }
  return null;
}

let browser;
try {
  console.log('serve', BASE, 'home', HOME);
  for (let i = 0; i < 3; i++) await runAndWait(web, 'morning-review');
  await runAndWait(web, 'deps-audit');
  await runAndWait(pipe, 'etl-check');
  await runAndWait(pipe, 'etl-check');
  await api('runNow', [mobile, 'release-notes']);
  await api('learnMark', [null, 'dismissHint']); // no "Next to learn" line on the pictures
  const c1 = await api('chatStart', [pipe, {}]);
  await api('chatSend', [pipe, c1.chatId, 'Why did the orders row count jump on Monday?']);
  const c2 = await api('chatStart', [web, {}]);
  await wait(4000);
  await api('chatSend', [web, c2.chatId, 'The checkout test is flaky on CI – find out why, fix it and push.']);
  await wait(10000);
  // "Recently" (a journal entry) and "Suggestions" (check domek) in the project view – not empty cards on the pictures
  console.log('journal', JSON.stringify(await api('journalUpdate', [web])), 'review', JSON.stringify(await api('reviewStart', [web])));
  let pj = null;
  for (let i = 0; i < 60; i++) {
    await wait(1000);
    pj = await api('project', [web]);
    if (JSON.stringify(pj.journal || {}).includes('Flaky checkout') && pj.review?.lastDone) break;
  }
  const pw = await api('project', [web]);
  const runOf = (id) => pw.runs.find((r) => r.scheduleId === id);
  console.log('runs', pw.runs.map((r) => `${r.scheduleId || r.mode}:${r.status}:${r.outcome}`).join(' '));
  const inbox = await api('inbox');
  const io = await api('inboxIO');
  console.log('inbox', JSON.stringify(inbox).slice(0, 1500));
  console.log('inboxIO', JSON.stringify(io).slice(0, 800));
  // the scenes the pictures (and their alt texts) promise – a silent change in the app would otherwise give plausible
  // but wrong pictures
  const problems = [];
  if (runOf('deps-audit')?.outcome !== 'warning') problems.push('the Dependency audit run has no warning');
  if (!JSON.stringify(inbox).includes('git push')) problems.push('no pending approval for git push in the Inbox');
  if (!JSON.stringify(io).includes('Which version')) problems.push('no pending release-notes question in the Inbox');
  if (!JSON.stringify(pw.journal || {}).includes('Flaky checkout')) problems.push('no journal entry ("Recently") in acme-web');
  if (!pw.review?.proposals?.length) problems.push('no check-domek suggestions in acme-web');
  if (problems.length) throw new Error(`demo data not ready: ${problems.join('; ')}`);

  const puppeteer = (await import(process.env.PUPPETEER || 'puppeteer-core')).default;
  browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-sandbox'], env: { ...process.env, HOME: REAL_HOME } });
  const desk = { viewport: { width: 1440, height: 900, deviceScaleFactor: 2 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36' };
  const phone = { pwa: true, viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' };
  async function shot(name, vp, tab, { rpanel = false, after, ext = ['webp'] } = {}) {
    const page = await browser.newPage();
    await page.emulate(vp);
    page.on('pageerror', (e) => console.log(name, 'pageerror', e.message));
    if (vp.pwa) {
      // a home-screen app on an iPhone: navigator.standalone and display-mode: standalone (no Safari toolbars)
      await page.evaluateOnNewDocument(() => {
        Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true, configurable: true });
        const mm = window.matchMedia.bind(window);
        window.matchMedia = (q) => (/display-mode:\s*standalone/.test(q) ? { matches: true, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null } : mm(q));
      });
    }
    await page.evaluateOnNewDocument((rp) => {
      localStorage.setItem('zb.rpanel', rp ? '1' : '0');
      localStorage.setItem('zb.agentsSetupLater', String(Date.now() + 864e5));
    }, rpanel);
    // the demo HOME lives in a temp folder the page cannot shorten to ~ (it only knows /Users/<name>) – show ~ instead
    await page.evaluateOnNewDocument((home) => {
      const fix = (root) => {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n; (n = w.nextNode()); ) if (n.nodeValue.includes(home)) n.nodeValue = n.nodeValue.split(home).join('~');
      };
      addEventListener('DOMContentLoaded', () => {
        fix(document.body);
        new MutationObserver(() => fix(document.body)).observe(document.body, { subtree: true, childList: true, characterData: true });
      });
    }, HOME);
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await wait(2500);
    // a window opens through the app's own deep link (#open/<target>, the one Inbox notifications use)
    if (tab) (await page.evaluate((t) => (location.hash = `#open/${encodeURIComponent(JSON.stringify(t))}`), tab), await wait(2000));
    if (after) (await after(page), await wait(1200));
    if (vp.pwa && !(await page.evaluate(() => document.documentElement.classList.contains('pwa-full')))) console.log(name, 'WARNING: not in home-screen app mode');
    for (const e of OUT ? [...new Set([...ext, 'png'])] : ext) {
      const file = dest(name, e);
      if (file) await page.screenshot({ path: file, type: e, ...(e === 'webp' ? { quality: 80 } : {}) });
    }
    await page.close();
    console.log('shot', name);
  }
  const clickProj = (dir) => async (page) => page.evaluate((d) => document.querySelector(`.proj[data-dir="${d}"]`)?.click(), dir);
  const chat2 = { type: 'chat', dir: web, chatId: c2.chatId };
  const run1 = { type: 'run', dir: web, runId: runOf('morning-review').id };
  const runW = { type: 'run', dir: web, runId: runOf('deps-audit').id };
  await shot('desk-all', desk, null);
  await shot('app', desk, null, { after: clickProj(web), ext: ['png'] });
  await shot('desk-overview', desk, null, { rpanel: true, after: clickProj(web) });
  await shot('desk-chat', desk, chat2, { rpanel: true });
  await shot('desk-run', desk, run1);
  await shot('desk-run-warning', desk, runW);
  await shot('phone-inbox', phone, { type: 'inbox' });
  await shot('phone-chat', phone, chat2);
  await shot('phone-overview', phone, null, { after: clickProj(web) });
  await shot('phone-run', phone, run1);
} finally {
  await browser?.close();
  clearInterval(keep);
  await srv.close();
  hub.stop?.();
  spawnSync('pkill', ['-f', tmp]); // the fake claude of a session that still waits for approval (detached)
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  setTimeout(() => process.exit(0), 500);
}
