// Shared test helpers for reading split desktop renderer sources (CSS and JS) in cascade / load order.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CSS_IMPORT_RE = /^@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?\s*;\r?\n?/gm;

function expandCssFile(filePath, seen) {
  const abs = path.resolve(filePath);
  if (seen.has(abs)) return '';
  seen.add(abs);
  const src = fs.readFileSync(abs, 'utf8');
  const dir = path.dirname(abs);
  return src.replace(CSS_IMPORT_RE, (full, href) => {
    const clean = href.split(/[?#]/)[0];
    if (/^(?:https?:)?\/\//i.test(clean)) return full;
    return expandCssFile(path.resolve(dir, clean), seen);
  });
}

/**
 * Reads `desktop/renderer/style.css` and expands all relative `@import` directives in order,
 * returning the full combined stylesheet.
 * @param {string} [root]
 * @returns {string}
 */
export function readRendererCss(root = REPO_ROOT) {
  return expandCssFile(path.join(root, 'desktop', 'renderer', 'style.css'), new Set());
}

function listJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) listJsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/**
 * Reads `desktop/renderer/app.js` together with any split modules under `desktop/renderer/app/*.js`.
 * @param {string} [root]
 * @returns {string}
 */
export function readRendererApp(root = REPO_ROOT) {
  const rendererDir = path.join(root, 'desktop', 'renderer');
  const chunks = [];
  const mainApp = path.join(rendererDir, 'app.js');
  if (fs.existsSync(mainApp)) chunks.push(fs.readFileSync(mainApp, 'utf8'));
  for (const file of listJsFiles(path.join(rendererDir, 'app'))) {
    chunks.push(fs.readFileSync(file, 'utf8'));
  }
  return chunks.join('\n');
}
