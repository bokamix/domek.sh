// releases of the public repo as the source of installs and updates (instead of the main branch).
// A release is a GitHub release tagged vX.Y.Z with two assets: zenoblue-X.Y.Z.tar.gz (the exported app, one top-level
// folder) and SHA256SUMS (`<sha256>  <file name>` lines, as `sha256sum` writes them). scripts/release-archive.mjs makes
// both; publishing them stays manual. install.sh does the same choice and check in bash (keep the two in step).
//   stable channel – the highest vX.Y.Z that is not a pre-release
//   beta channel   – the highest version of all, pre-releases included (a stable release newer than the last beta wins,
//                    like the npm beta dist-tag in update.js)
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const SUMS_FILE = 'SHA256SUMS';
const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** The archive name of a version: zenoblue-1.2.3.tar.gz. */
export const archiveName = (version, name = 'zenoblue') => `${name}-${version}.tar.gz`;

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Semver comparison of "1.2.3" / "v1.2.3-beta.1" (>0 when a is newer, <0 older, 0 equal). Pre-release < its release. */
export function cmpVersion(a, b) {
  const pa = SEMVER.exec(String(a).trim());
  const pb = SEMVER.exec(String(b).trim());
  if (!pa || !pb) return 0;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return d > 0 ? 1 : -1;
  }
  if (!pa[4] || !pb[4]) return pa[4] ? -1 : pb[4] ? 1 : 0;
  const xa = pa[4].split('.');
  const xb = pb[4].split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    const na = /^\d+$/.test(xa[i]);
    const nb = /^\d+$/.test(xb[i]);
    if (na && nb) {
      const d = Number(xa[i]) - Number(xb[i]);
      if (d) return d > 0 ? 1 : -1;
    } else if (na !== nb) return na ? -1 : 1;
    else if (xa[i] !== xb[i]) return xa[i] > xb[i] ? 1 : -1;
  }
  return 0;
}

/**
 * The release to install from a GitHub releases list (or one release object): drafts and tags other than vX.Y.Z are
 * skipped; stable ignores pre-releases. → { tag, version, prerelease, archive: {name,url}|null, sums: {name,url}|null }
 * or null when there is none.
 */
export function pickRelease(list, channel = 'stable', name = 'zenoblue') {
  const all = (Array.isArray(list) ? list : list && typeof list === 'object' ? [list] : []).filter(
    (r) => r && typeof r === 'object' && !r.draft && typeof r.tag_name === 'string' && TAG.test(r.tag_name.trim()),
  );
  const pool = all.filter((r) => channel === 'beta' || (!r.prerelease && !TAG.exec(r.tag_name.trim())[4]));
  let best = null;
  for (const r of pool) if (!best || cmpVersion(r.tag_name.trim(), best.tag_name.trim()) > 0) best = r;
  if (!best) return null;
  const tag = best.tag_name.trim();
  const version = tag.slice(1);
  const assets = (Array.isArray(best.assets) ? best.assets : []).filter((a) => a && typeof a.name === 'string' && typeof a.browser_download_url === 'string');
  const asset = (n) => {
    const a = assets.find((x) => x.name === n);
    return a ? { name: a.name, url: a.browser_download_url } : null;
  };
  // name may be a list (domek, then the old zenoblue / zenobot) – the first archive name the release has wins
  const archive = (Array.isArray(name) ? name : [name]).map((n) => asset(archiveName(version, n))).find(Boolean) || null;
  return { tag, version, prerelease: !!best.prerelease || !!TAG.exec(tag)[4], archive, sums: asset(SUMS_FILE) };
}

/** SHA256SUMS text → Map(file name → lowercase hex). Accepts `hex  name` and `hex *name` (binary mode). */
export function parseSums(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line.trim());
    if (m) map.set(m[2].replace(/^\.\//, ''), m[1].toLowerCase());
  }
  return map;
}

export const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * Checks `file` against the line for `name` in the SHA256SUMS text. Throws with a clear message when the list has no
 * such line or the sum differs; returns the sum when it matches.
 */
export function verifySha256(file, sumsText, name) {
  if (sumsText == null) throw new Error(`no ${SUMS_FILE} in the release – refusing to install code that cannot be checked`);
  const want = parseSums(sumsText).get(name);
  if (!want) throw new Error(`${name} is not listed in ${SUMS_FILE} – refusing to install code that cannot be checked`);
  const got = sha256File(file);
  if (got !== want) throw new Error(`SHA-256 mismatch for ${name} (expected ${want}, got ${got}) – the download is corrupt or was changed; nothing was installed`);
  return got;
}

/** Text or bytes of an http(s) URL, a file:// URL or a path. HTTP errors throw (status in the message, e.status). */
export async function fetchBytes(source, { timeoutMs = 60000, fetchImpl = globalThis.fetch, headers = {} } = {}) {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetchImpl(source, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'zenoblue', ...headers } });
    if (!res.ok) {
      const e = new Error(`HTTP ${res.status} for ${source}`);
      e.status = res.status;
      throw e;
    }
    return Buffer.from(await res.arrayBuffer());
  }
  return fs.promises.readFile(/^file:\/\//i.test(source) ? fileURLToPath(source) : source);
}

/**
 * Downloads the archive and SHA256SUMS of a picked release into `dest` and checks the sum (verifySha256).
 * @returns {Promise<{ file: string, sha256: string }>}
 */
export async function downloadVerified(release, dest, { fetchImpl, timeoutMs } = {}) {
  if (!release?.archive) throw new Error(`release ${release?.tag || '?'} has no ${archiveName(release?.version || 'X.Y.Z')} asset`);
  if (!release.sums) throw new Error(`release ${release.tag} has no ${SUMS_FILE} asset – refusing to install code that cannot be checked`);
  const sums = (await fetchBytes(release.sums.url, { fetchImpl, timeoutMs })).toString('utf8');
  const file = `${dest}/${release.archive.name}`;
  fs.writeFileSync(file, await fetchBytes(release.archive.url, { fetchImpl, timeoutMs }));
  return { file, sha256: verifySha256(file, sums, release.archive.name) };
}
