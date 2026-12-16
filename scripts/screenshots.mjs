// Real screenshots of the app on demo data: docs/img/app.png (README) and site/img/{desk,phone}-*.webp (landing page).
// Manual – needs Google Chrome (uses puppeteer-core if PUPPETEER or package is available, otherwise CDP over ws), not part
// of npm test. Everything runs in a temporary folder: a fake HOME (so paths read ~/code/…), a temporary CCS_HOME,
// CLAUDE_CONFIG_DIR and HERMES_HOME, CCS_NO_DISCOVERY=1 and the fake claude scripts/screenshots-claude.mjs – never the
// real claude, never ~/.domek. `domek serve` runs in this process (port 0, no token, loopback only). Desktop 1440×900,
// phone 390×844 as a home-screen app (PWA), both at DPR 2.
//   node scripts/screenshots.mjs [out dir]
//   PUPPETEER=/path/to/puppeteer-core.js node scripts/screenshots.mjs [out dir]
// Without [out dir] the pictures replace the ones in the repo; with it, everything (plus extra shots) goes there.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

const { saveConfig } = await import('../src/core/config.js');
const { registerProject } = await import('../src/core/registry.js');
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

const { Hub } = await import('../src/core/hub.js');
const { startServer } = await import('../src/server/serve.js');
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

async function launchCdpBrowser({ executablePath, args = [], env }) {
  const { default: WebSocket } = await import('ws');
  const profileDir = path.join(tmp, `chrome-profile-${Date.now()}`);
  fs.mkdirSync(profileDir, { recursive: true });
  const proc = spawn(
    executablePath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      `--user-data-dir=${profileDir}`,
      ...args,
    ],
    { env, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const wsUrl = await new Promise((resolve, reject) => {
    let errBuf = '';
    const timer = setTimeout(() => reject(new Error(`Chrome CDP startup timed out. stderr:\n${errBuf}`)), 20000);
    proc.stderr.on('data', (chunk) => {
      errBuf += chunk.toString('utf8');
      const m = errBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited before DevTools was ready (code ${code}). stderr:\n${errBuf}`));
    });
    proc.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const ws = new WebSocket(wsUrl, { maxPayload: 256 * 1024 * 1024 });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8'));
    if (msg.id) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${msg.error.message || 'CDP error'} (${msg.error.code ?? ''})`));
        else p.resolve(msg.result);
      }
    } else if (msg.method) {
      for (const fn of listeners) fn(msg);
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      ws.send(JSON.stringify(payload));
    });

  return {
    async newPage() {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const cdp = (method, params = {}) => send(method, params, sessionId);
      const pageErrorHandlers = [];
      const onMsg = (msg) => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === 'Runtime.exceptionThrown') {
          const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'pageerror';
          for (const h of pageErrorHandlers) h(new Error(desc));
        }
      };
      listeners.add(onMsg);
      await cdp('Page.enable');
      await cdp('Runtime.enable');
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });

      return {
        on(ev, fn) {
          if (ev === 'pageerror') pageErrorHandlers.push(fn);
        },
        async emulate(vp) {
          const { width, height, deviceScaleFactor = 1, isMobile = false, hasTouch = false } = vp.viewport || vp;
          await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: !!isMobile });
          if (vp.userAgent) await cdp('Emulation.setUserAgentOverride', { userAgent: vp.userAgent });
          if (hasTouch) await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
        },
        async evaluateOnNewDocument(fn, ...fnArgs) {
          const serialized = fnArgs.map((v) => JSON.stringify(v)).join(',');
          await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(${fn.toString()})(${serialized})` });
        },
        async goto(url) {
          const loaded = new Promise((resolve) => {
            const timer = setTimeout(done, 15000);
            function done() {
              clearTimeout(timer);
              listeners.delete(onLoad);
              resolve();
            }
            function onLoad(msg) {
              if (msg.sessionId === sessionId && msg.method === 'Page.loadEventFired') done();
            }
            listeners.add(onLoad);
          });
          await cdp('Page.navigate', { url });
          await loaded;
          await wait(500);
        },
        async evaluate(fn, ...fnArgs) {
          const serialized = fnArgs.map((v) => JSON.stringify(v)).join(',');
          const res = await cdp('Runtime.evaluate', {
            expression: `(${fn.toString()})(${serialized})`,
            awaitPromise: true,
            returnByValue: true,
          });
          if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate error');
          }
          return res.result?.value;
        },
        async screenshot({ path: outPath, type = 'png', quality }) {
          const params = { format: type };
          if (quality != null && type !== 'png') params.quality = quality;
          const { data } = await cdp('Page.captureScreenshot', params);
          fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
        },
        async close() {
          listeners.delete(onMsg);
          try {
            await send('Target.closeTarget', { targetId });
          } catch {}
        },
      };
    },
    async close() {
      try {
        await send('Browser.close');
      } catch {}
      try {
        ws.close();
      } catch {}
      try {
        proc.kill('SIGTERM');
      } catch {}
      await wait(300);
      if (proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }
    },
  };
}

async function launchBrowser() {
  const executablePath = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const launchOpts = { executablePath, headless: true, args: ['--no-sandbox'], env: { ...process.env, HOME: REAL_HOME } };
  let puppeteer = null;
  if (process.env.PUPPETEER) {
    const mod = process.env.PUPPETEER;
    const spec = fs.existsSync(mod) ? pathToFileURL(mod).href : mod;
    puppeteer = (await import(spec)).default;
  } else {
    try {
      puppeteer = (await import('puppeteer-core')).default;
    } catch {}
  }
  if (puppeteer) return puppeteer.launch(launchOpts);
  return launchCdpBrowser(launchOpts);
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
  // "Suggestions" (check domek) first, then "Timeline" (journalUpdate) so check domek is included in the written entry
  console.log('review', JSON.stringify(await api('reviewStart', [web])));
  let pj = null;
  for (let i = 0; i < 60; i++) {
    await wait(1000);
    pj = await api('project', [web]);
    if (pj.review?.lastDone) break;
  }
  console.log('journal', JSON.stringify(await api('journalUpdate', [web])));
  for (let i = 0; i < 60; i++) {
    await wait(1000);
    pj = await api('project', [web]);
    if (JSON.stringify(pj.journal || {}).includes('Flaky checkout')) break;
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

  browser = await launchBrowser();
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
      localStorage.setItem('zb.whatsNewSeen', '99.99.99');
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
    if (tab) {
      await page.evaluate((t) => (location.hash = `#open/${encodeURIComponent(JSON.stringify(t))}`), tab);
      // Inbox greeting switches from Polish to English after 3s + ~1.4s blur transition; wait 5s so it settles cleanly.
      await wait(tab.type === 'inbox' ? 5000 : 2000);
    }
    if (after) (await after(page), await wait(1200));
    if (vp.pwa && !(await page.evaluate(() => document.documentElement.classList.contains('pwa-full')))) console.log(name, 'WARNING: not in home-screen app mode');
    if (tab?.type === 'inbox') {
      const helloLang = await page.evaluate(() => document.querySelector('.ib-hello')?.getAttribute('lang'));
      if (helloLang !== 'en') console.log(name, 'WARNING: Inbox greeting lang is', helloLang);
    }
    for (const e of OUT ? [...new Set([...ext, 'png'])] : ext) {
      const file = dest(name, e);
      if (file) await page.screenshot({ path: file, type: e, ...(e === 'webp' ? { quality: 82 } : {}) });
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
  await shot('desk-overview', desk, null);
  await shot('desk-chat', desk, chat2, { rpanel: true });
  await shot('desk-run', desk, run1);
  await shot('desk-run-warning', desk, runW);
  await shot('phone-inbox', phone, { type: 'inbox' });
  await shot('phone-chat', phone, chat2);
  await shot('phone-overview', phone, null, { after: clickProj(web) });
  await shot('phone-run', phone, run1);
} finally {
  try {
    await browser?.close();
  } catch {}
  clearInterval(keep);
  try {
    await srv.close();
  } catch {}
  try {
    hub.stop?.();
  } catch {}
  try {
    spawnSync('pkill', ['-f', tmp]); // the fake claude of a session that still waits for approval (detached)
  } catch {}
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
  setTimeout(() => process.exit(0), 500);
}
