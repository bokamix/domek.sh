// Small secret helpers shared by `domek serve` and the webhook listener (no UI / terminal imports).
import crypto from 'node:crypto';

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

/** Constant-time token comparison (hashes first, so different lengths do not throw or leak). */
export function tokenMatches(given, token) {
  if (!given || !token) return false;
  return crypto.timingSafeEqual(digest(given), digest(token));
}

/** Random URL-safe secret (base64url, `bytes` of entropy). */
export const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
