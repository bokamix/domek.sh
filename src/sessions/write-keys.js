// Writes with an id (a message, piece by piece) seen by this process: a Retry after a lost reply (a blocked event loop, a
// dead socket – it comes on a new connection) is confirmed again but not typed twice. Process-wide, the last
// WRITE_KEYS_MAX `<terminal>\n<key>`; a key is kept only once its write went through. Used by serve and the desktop app.
const WRITE_KEYS_MAX = 2000;
const writeKeys = new Set();
export function writeKeySeen(id, key) {
  return typeof key === 'string' && writeKeys.has(`${id}\n${key}`);
}
export function writeKeyAdd(id, key) {
  if (typeof key !== 'string' || !key || key.length > 200) return;
  writeKeys.add(`${id}\n${key}`);
  while (writeKeys.size > WRITE_KEYS_MAX) writeKeys.delete(writeKeys.values().next().value);
}
/** The process that had these writes is gone: they may be typed again. */
export function writeKeysDrop(id, prefix) {
  for (const k of writeKeys) if (k.startsWith(`${id}\n${prefix}`)) writeKeys.delete(k);
}
