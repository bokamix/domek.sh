// "Connect phone" – the install marker of the QR link and which Home Screen guide fits a device (qr.js helpers).
import './_agy-home.js'; // a temporary Antigravity folder, never the real ~/.gemini
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { readRendererApp } from './_renderer-src.js';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const ctx = { TextEncoder, Uint8Array, Int8Array };
vm.runInNewContext(fs.readFileSync(path.join(root, 'desktop/renderer/qr.js'), 'utf8'), ctx);
const { zbQr } = ctx;

const UA = {
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  iphoneFirefox: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15',
  ipadDesktopUa: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  androidChrome: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  androidSamsung: 'Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
  androidFirefox: 'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
  androidWebview: 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36',
  macChrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  electron: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) zenobot/0.1.0 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36',
};

test('pairLink adds install=1 once and keeps the token', () => {
  assert.equal(zbQr.pairLink('http://100.64.0.1:7788/?token=abc'), 'http://100.64.0.1:7788/?token=abc&install=1');
  assert.equal(zbQr.pairLink('http://10.0.0.2:7788/'), 'http://10.0.0.2:7788/?install=1');
  assert.equal(zbQr.pairLink('https://mac.tail1.ts.net/?token=a%2Bb&install=1'), 'https://mac.tail1.ts.net/?token=a%2Bb&install=1');
  assert.equal(zbQr.pairLink('https://h/sub/?token=t#inbox'), 'https://h/sub/?token=t&install=1#inbox');
  // a long Tailscale link still fits the QR generator (≤ 271 bytes)
  const long = zbQr.pairLink(`https://macbook-pro-office.tail12345.ts.net/?token=${'a'.repeat(64)}`);
  assert.ok(zbQr.encode(long).version <= 10);
});

test('wantsInstall / dropInstall read and remove the marker (the server leaves it after the token hop)', () => {
  assert.equal(zbQr.wantsInstall('?install=1'), true);
  assert.equal(zbQr.wantsInstall('?a=1&install=1'), true);
  assert.equal(zbQr.wantsInstall('?install=10'), false);
  assert.equal(zbQr.wantsInstall('?noinstall=1'), false);
  assert.equal(zbQr.wantsInstall(''), false);
  assert.equal(zbQr.dropInstall('?install=1'), '');
  assert.equal(zbQr.dropInstall('?a=1&install=1&b=2'), '?a=1&b=2');
  // the server's ?token= hop deletes only "token" – the marker survives it
  const u = new URL(zbQr.pairLink('http://10.0.0.2:7788/?token=abc'));
  u.searchParams.delete('token');
  assert.equal(zbQr.wantsInstall(u.search), true);
});

test('detectDevice picks the guide: iOS Safari / other iOS browsers / Android Chrome / other Android / desktop', () => {
  const d = (ua, extra = {}) => {
    const r = zbQr.detectDevice({ ua, ...extra });
    return `${r.os}/${r.browser}${r.standalone ? '/standalone' : ''}`;
  };
  assert.equal(d(UA.iphoneSafari, { maxTouchPoints: 5 }), 'ios/safari');
  assert.equal(d(UA.iphoneChrome, { maxTouchPoints: 5 }), 'ios/chrome');
  assert.equal(d(UA.iphoneFirefox, { maxTouchPoints: 5 }), 'ios/firefox');
  assert.equal(d(UA.ipadDesktopUa, { maxTouchPoints: 5 }), 'ios/safari', 'iPadOS says Macintosh – touch points tell it apart');
  assert.equal(d(UA.ipadDesktopUa, { maxTouchPoints: 0 }), 'desktop/other', 'a real Mac with Safari');
  assert.equal(d(UA.androidChrome), 'android/chrome');
  assert.equal(d(UA.androidSamsung), 'android/samsung');
  assert.equal(d(UA.androidFirefox), 'android/firefox');
  assert.equal(d(UA.androidWebview), 'android/webview');
  assert.equal(d(UA.macChrome), 'desktop/other');
  assert.equal(d(UA.electron), 'desktop/other');
  assert.equal(d(UA.iphoneSafari, { maxTouchPoints: 5, standalone: true }), 'ios/safari/standalone');
});

test('Connect phone is wired: left-column button, one shared QR body, guide on ?install=1', () => {
  const html = fs.readFileSync(path.join(root, 'desktop/renderer/index.html'), 'utf8');
  const app = readRendererApp(root);
  assert.match(html, /<div class="side-foot">[\s\S]*id="phoneBtn"[\s\S]*id="settingsBtn"/, 'the button sits in the left column foot');
  assert.match(app, /function phonePairingSec\(\)[\s\S]{0,300}phonePairBody\(\)/, 'Settings → Phone uses the shared body');
  assert.match(app, /function connectPhoneDlg\(\)[\s\S]{0,200}phonePairBody\(\)/, 'the dialog uses the shared body');
  assert.match(app, /function maybeInstallGuide\(\)[\s\S]{0,600}dev\.standalone\) return/, 'no guide in the Home Screen app');
  assert.match(app, /function maybeInstallGuide\(\)[\s\S]{0,400}!inBrowser\(\)/, 'no guide in the desktop app, also on another computer (260)');
});
