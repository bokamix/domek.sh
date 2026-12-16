// the app's look without a restart – watches the folders of the page's files (desktop/renderer, its pwa/ and
// pwa/icons/) and calls onChange once things settle (~300 ms after the last write). Folders, not files: editors save
// by writing a new file and renaming it over the old one. Not `recursive` (Linux on Node 18 has no such option).
// A watcher that fails (folder gone, too many watches) is just dropped – it never takes the process down.
import fs from 'node:fs';
import path from 'node:path';

/** Folders under dir worth watching: dir itself and its sub-folders (one level deeper too, e.g. pwa/icons). */
export function shellDirs(dir, depth = 2) {
  const out = [dir];
  if (depth <= 0) return out;
  let ents = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {}
  for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') out.push(...shellDirs(path.join(dir, e.name), depth - 1));
  return out;
}

/** Watches dirs; onChange() runs once per burst of changes. Returns { close() }. */
export function watchShell(dirs, onChange, { debounce = 300 } = {}) {
  const watchers = [];
  let timer = null;
  let closed = false;
  const fire = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      try {
        onChange();
      } catch {}
    }, debounce);
    timer.unref?.();
  };
  for (const d of dirs) {
    try {
      const w = fs.watch(d, { persistent: false }, fire);
      w.on('error', () => {
        try {
          w.close();
        } catch {}
      });
      watchers.push(w);
    } catch {}
  }
  return {
    close() {
      closed = true;
      clearTimeout(timer);
      for (const w of watchers) {
        try {
          w.close();
        } catch {}
      }
    },
  };
}
