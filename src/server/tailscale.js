// Tailscale for "Connect phone" – the serve started by the app / daemon listens on 127.0.0.1 only, so the phone
// reaches it through `tailscale serve` (https://<machine>.<tailnet>.ts.net/). Here: find the tailscale CLI, read
// `tailscale status --json` + `tailscale serve status --json`, find a handler that proxies to our port, build the
// pairing addresses (no dead http://IP:port while the server is on loopback) and turn `tailscale serve` on for our
// port without touching a port another server already uses (e.g. :443 → some other local app).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { envVar } from '../core/brand.js';

/** Tailscale IPv4 addresses (100.64.0.0/10) of this machine. */
export function tailscaleAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      const [x, y] = a.address.split('.').map(Number);
      if (x === 100 && y >= 64 && y <= 127) out.push(a.address);
    }
  }
  return out;
}

const APP_BINS = ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/usr/bin/tailscale'];
const isExec = (p) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * The tailscale CLI: DOMEK_TAILSCALE_BIN (CCS_/ZENOBOT_ too) when set – only that one, "none" or a missing path =
 * no Tailscale (tests) –, else `tailscale` on PATH, else the usual install places (the app started from Finder has a
 * short PATH; the Mac app keeps its CLI inside Tailscale.app).
 */
export function tailscaleBin(env = process.env) {
  const forced = envVar('TAILSCALE_BIN', env);
  if (forced !== undefined) return forced !== 'none' && isExec(forced) ? forced : null;
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (dir && isExec(path.join(dir, 'tailscale'))) return path.join(dir, 'tailscale');
  }
  return APP_BINS.find(isExec) || null;
}

function run(bin, args, timeout = 4000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code, out: String(stdout || ''), err: String(stderr || ''), error: err }));
  });
}
const json = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

const LOOPBACK = (h) => /^(localhost|127\.\d+\.\d+\.\d+|::1|\[::1\])$/i.test(h);
/** "http://127.0.0.1:7788" / "localhost:7788" → 7788 when it points at this machine, else null. */
function proxyPort(p) {
  try {
    const u = new URL(/^[a-z+]+:\/\//i.test(p) ? p : `http://${p}`);
    if (!LOOPBACK(u.hostname)) return null;
    return Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch {
    return null;
  }
}
/** The serve configs of `serve status --json`: the background one and the foreground sessions. */
const configs = (cfg) => [cfg || {}, ...Object.values(cfg?.Foreground || {})];

/** Addresses of `tailscale serve` handlers ("/") that proxy to 127.0.0.1:<port>: ["https://box.tail.ts.net/", …]. */
export function serveUrlsFor(cfg, port) {
  const out = [];
  for (const c of configs(cfg)) {
    for (const [hp, web] of Object.entries(c?.Web || {})) {
      const target = web?.Handlers?.['/']?.Proxy;
      if (!target || proxyPort(target) !== Number(port)) continue;
      const i = hp.lastIndexOf(':');
      const host = i > 0 ? hp.slice(0, i) : hp;
      const p = i > 0 ? hp.slice(i + 1) : '443';
      const https = c?.TCP?.[p]?.HTTPS !== false && !c?.TCP?.[p]?.HTTP;
      const def = https ? '443' : '80';
      const url = `${https ? 'https' : 'http'}://${host}${p === def ? '' : `:${p}`}/`;
      if (!out.includes(url)) out.push(url);
    }
  }
  return out;
}

/** Ports already used by `tailscale serve` (any handler) – a new HTTPS share must not replace one of them. */
export function usedServePorts(cfg) {
  const used = new Set();
  for (const c of configs(cfg)) {
    for (const p of Object.keys(c?.TCP || {})) used.add(Number(p));
    for (const hp of Object.keys(c?.Web || {})) used.add(Number(hp.slice(hp.lastIndexOf(':') + 1)));
  }
  return used;
}
const HTTPS_PORTS = [443, 8443, 10000, 4443, 9443];
/** The HTTPS port for our share: 443 when free, else the first free of the usual ones (null: none free). */
export const freeHttpsPort = (cfg) => HTTPS_PORTS.find((p) => !usedServePorts(cfg).has(p)) ?? null;
/** The `tailscale serve` arguments that share 127.0.0.1:<port> on HTTPS port <https> (in the background). */
export const serveArgs = (port, https = 443) => ['serve', '--bg', ...(https === 443 ? [] : [`--https=${https}`]), String(port)];
export const serveCmd = (port, https = 443) => `tailscale ${serveArgs(port, https).join(' ')}`;

let cache = null; // { port, at, promise } – Settings asks for the pairing info from several sections at once
const CACHE_MS = 3000;

/**
 * Tailscale as seen from this machine, for our server port:
 * { installed, running, state, dnsName, serveUrls, httpsPort, cmd, error? }.
 */
export function tailscaleStatus(port, { env = process.env, fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && cache && cache.port === port && cache.env === env && now - cache.at < CACHE_MS) return cache.promise;
  const promise = readStatus(port, env);
  cache = { port, env, at: now, promise };
  return promise;
}
export const forgetTailscaleStatus = () => void (cache = null);

async function readStatus(port, env) {
  const bin = tailscaleBin(env);
  const base = { installed: !!bin, running: false, state: null, dnsName: null, serveUrls: [], httpsPort: 443, cmd: serveCmd(port) };
  if (!bin) return base;
  const st = await run(bin, ['status', '--json']);
  const s = json(st.out);
  if (!s) return { ...base, state: 'NoState', error: (st.err || st.error?.message || 'tailscale status failed').trim().split('\n')[0] };
  const state = s.BackendState || 'NoState';
  const dnsName = String(s.Self?.DNSName || '').replace(/\.$/, '') || null;
  if (state !== 'Running') return { ...base, state, dnsName };
  const sv = await run(bin, ['serve', 'status', '--json']);
  const cfg = json(sv.out) || {};
  const serveUrls = serveUrlsFor(cfg, port);
  const httpsPort = serveUrls.length ? 443 : freeHttpsPort(cfg);
  return { ...base, running: true, state, dnsName, serveUrls, httpsPort, cmd: httpsPort ? serveCmd(port, httpsPort) : null };
}

/**
 * Turns `tailscale serve` on for 127.0.0.1:<port> (in the background, on a free HTTPS port – never over a share of
 * another server). When Serve / HTTPS is still off on the tailnet the CLI prints a login.tailscale.com address and
 * waits: we stop it and hand that address back ({ ok: false, enableUrl }).
 * → { ok: true, url } | { ok: false, error, enableUrl?, cmd? }
 */
export async function enableTailscaleServe(port, { env = process.env, timeout = 20000 } = {}) {
  const bin = tailscaleBin(env);
  if (!bin) return { ok: false, error: 'Tailscale is not installed on this computer.' };
  const st = await tailscaleStatus(port, { env, fresh: true });
  if (!st.running) return { ok: false, error: st.error || `Tailscale is not connected (${st.state || 'stopped'}) – open Tailscale and sign in.` };
  if (st.serveUrls.length) return { ok: true, url: st.serveUrls[0] };
  if (!st.httpsPort) return { ok: false, error: 'All usual HTTPS ports of tailscale serve are taken on this computer.' };
  const args = serveArgs(port, st.httpsPort);
  const cmd = serveCmd(port, st.httpsPort);
  const res = await new Promise((resolve) => {
    let out = '';
    let done = false;
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ...r, out });
    };
    const timer = setTimeout(() => (child.kill(), finish({ code: null, timedOut: true })), timeout);
    const onData = (d) => {
      out += d;
      // "Serve is not enabled on your tailnet. To enable, visit: https://login.tailscale.com/f/serve?node=…" – it waits
      if (/https:\/\/login\.tailscale\.com\/\S+/.test(out)) child.kill(), finish({ code: null, waiting: true });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => finish({ code: null, error: e.message }));
    child.on('close', (code) => finish({ code }));
  });
  forgetTailscaleStatus();
  const enableUrl = res.out.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0]?.replace(/[.,)]+$/, '');
  if (enableUrl) return { ok: false, enableUrl, cmd, error: 'Turn on HTTPS / Serve for your tailnet first (one click in the Tailscale admin page), then press Turn on again.' };
  const after = await tailscaleStatus(port, { env, fresh: true });
  if (res.code === 0 && after.serveUrls.length) return { ok: true, url: after.serveUrls[0] };
  const msg = res.error || (res.timedOut ? 'tailscale serve did not answer in time' : res.out.trim().split('\n').filter(Boolean).slice(-2).join(' ') || `tailscale serve exited with ${res.code}`);
  return { ok: false, cmd, error: msg };
}

const loopbackHost = (h) => {
  const x = String(h || '127.0.0.1').replace(/^\[|\]$/g, '').toLowerCase();
  return x === 'localhost' || x === '::1' || /^127\./.test(x) || /^::ffff:127\./.test(x);
};
const anyHost = (h) => ['', '0.0.0.0', '::', '[::]'].includes(String(h ?? ''));

/**
 * The phone pairing addresses (099, 115) for a server on <host>:<port>: the `tailscale serve` HTTPS address first;
 * http://IP:port only when the server listens on that interface (never while it is on loopback – those links are
 * dead); localhost last. { ok, port, host, listen, hasToken, token, pairCode, pairExpiresAt, allowInsecureLan, urls,
 * tailscale, tailscaleCmd }
 * 124 (audit A1): the links carry a single-use pairing code (?pair=, 10 min, src/serve-auth.js), never the long-lived
 * token; plain-HTTP Wi-Fi addresses only with allowInsecureLan (`serve --allow-insecure-lan` or "allowInsecureLan":
 * true in config.json). `token` stays in the result for this machine (the desktop app); serve strips it for others.
 */
export async function pairingInfo({ port, host = '127.0.0.1', token = null, allowInsecureLan = false, env = process.env, withCode = true } = {}) {
  // 127 (P2-1): withCode false = the addresses only (serveAddresses, a phone's request) – no new pairing code is made
  const pair = token && withCode ? (await import('./serve-auth.js')).createPairCode() : null;
  const insecureLan = allowInsecureLan === true || (await import('../core/registry.js')).globalConfig().allowInsecureLan === true;
  const q = pair ? `?pair=${encodeURIComponent(pair.code)}` : '';
  const ts = await tailscaleStatus(port, { env });
  const urls = [];
  for (const u of ts.serveUrls) urls.push({ label: `Tailscale HTTPS (${new URL(u).host})`, url: `${u}${q}`, kind: 'https' });
  const loop = loopbackHost(host);
  if (!loop) {
    const all = anyHost(host);
    const ok = (ip) => all || ip === host;
    for (const ip of tailscaleAddresses()) if (ok(ip)) urls.push({ label: `Tailscale (${ip})`, url: `http://${ip}:${port}/${q}`, kind: 'tailscale' });
    for (const list of insecureLan ? Object.values(os.networkInterfaces()) : []) {
      for (const a of list || []) {
        if ((a.family !== 'IPv4' && a.family !== 4) || a.internal || !ok(a.address)) continue;
        if (urls.some((u) => u.url.includes(`://${a.address}:`))) continue;
        urls.push({ label: `Local Wi-Fi – insecure HTTP (${a.address})`, url: `http://${a.address}:${port}/${q}`, kind: 'lan' });
      }
    }
  }
  urls.push({ label: 'This computer (localhost)', url: `http://127.0.0.1:${port}/${q}`, kind: 'local' });
  const tailscale = { installed: ts.installed, running: ts.running, state: ts.state, dnsName: ts.dnsName, serving: ts.serveUrls.length > 0, error: ts.error || null };
  return { ok: true, port, host, listen: loop ? 'loopback' : 'network', hasToken: !!token, token: token || null, pairCode: pair?.code || null, pairExpiresAt: pair?.expiresAt || null, allowInsecureLan: insecureLan, urls, tailscale, tailscaleCmd: ts.cmd };
}
