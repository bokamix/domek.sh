// Regenerates the domek.sh icons from the "Peek" logo (renderer/brand/domek-app-icon.svg – the regular master, and
// domek-app-icon-small.svg – the bolder master for 16–24 px): PWA icons, favicon, the Electron icon.png and icon.icns
// (macOS, iconutil). Not part of the build – run by hand after a logo change:
//   npm i --no-save puppeteer-core   (in some scratch folder)
//   PUPPETEER_CORE=<that folder>/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js node desktop/scripts/make-icons.mjs
// Needs Google Chrome in /Applications (or CHROME=<path>).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { default: puppeteer } = await import(process.env.PUPPETEER_CORE ? pathToFileURL(process.env.PUPPETEER_CORE).href : 'puppeteer-core');
const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const brand = path.join(desktop, 'renderer', 'brand');
const pwa = path.join(desktop, 'renderer', 'pwa', 'icons');
const build = path.join(desktop, 'build');
const iconset = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'domek-icons-')), 'domek.iconset');
fs.mkdirSync(iconset);
fs.mkdirSync(build, { recursive: true });

const REGULAR = fs.readFileSync(path.join(brand, 'domek-app-icon.svg'), 'utf8');
const SMALL = fs.readFileSync(path.join(brand, 'domek-app-icon-small.svg'), 'utf8');
const inner = (svg) => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
// the tile with a transparent margin (pad in 64-units) – the macOS icon grid: ~824/1024 body
const padded = (svg, pad) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><g transform="translate(${pad} ${pad}) scale(${(64 - 2 * pad) / 64})">${inner(svg)}</g></svg>`;
// a full opaque square (maskable / apple-touch: the platform cuts the shape): the tile's gradient everywhere (the
// tile's own rounded square and edge left out), the drawing scaled into the safe zone
const art = (svg) => inner(svg).replace(/<rect width="64" height="64"[^>]*\/>/, '').replace(/<rect x="\.6"[^>]*\/>/, '');
const bgId = (svg) => /<linearGradient id="([^"]+)"/.exec(svg)[1];
const full = (svg, scale) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${/<defs>.*<\/defs>/.exec(svg)[0]}<rect width="64" height="64" fill="url(#${bgId(svg)})"/><g transform="translate(32 32) scale(${scale}) translate(-32 -32)">${art(svg).replace(/<defs>.*<\/defs>/, '')}</g></svg>`;
const MAC = padded(REGULAR, 5);
const MAC_SMALL = padded(SMALL, 5);

const jobs = [
  [path.join(pwa, 'icon-192.png'), 192, REGULAR],
  [path.join(pwa, 'icon-512.png'), 512, REGULAR],
  [path.join(pwa, 'icon-maskable-512.png'), 512, full(REGULAR, 0.78)],
  [path.join(pwa, 'apple-touch-icon.png'), 180, full(REGULAR, 1)],
  // the browser shows the favicon at 16–32 px: the bolder master
  [path.join(pwa, 'favicon.png'), 64, SMALL],
  [path.join(build, 'icon.png'), 1024, MAC],
  // the tray / menu bar (18 pt): the bolder master, @2x for Retina (Electron picks it by the name)
  [path.join(build, 'tray.png'), 18, SMALL],
  [path.join(build, ['tray', '@2x.png'].join('')), 36, SMALL],
];
// 16 and 32 px (and their @2x) from the small master, the rest from the regular one
const sets = { 16: ['16x16'], 32: ['16x16@2x', '32x32'], 64: ['32x32@2x'], 128: ['128x128'], 256: ['128x128@2x', '256x256'], 512: ['256x256@2x', '512x512'], 1024: ['512x512@2x'] };
for (const [size, names] of Object.entries(sets)) for (const n of names) jobs.push([path.join(iconset, `icon_${n}.png`), Number(size), Number(size) <= 64 ? MAC_SMALL : MAC]);

const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const page = await browser.newPage();
  for (const [file, size, svg] of jobs) {
    await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
    await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" style="display:block" `)}</body></html>`);
    await page.screenshot({ path: file, omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  }
} finally {
  await browser.close();
}
const r = spawnSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(build, 'icon.icns')], { stdio: 'inherit' });
if (r.status !== 0) console.error('iconutil failed (macOS only) – icon.icns not updated');
fs.rmSync(path.dirname(iconset), { recursive: true, force: true });
console.log('icons written to', pwa, 'and', build);
