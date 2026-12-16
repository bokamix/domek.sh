// The Assistant's drafts (168 e2) are written by its domek-control – a separate process (the chat's MCP server) – so
// the app / `domek serve` would only see a new one on their next poll (serve pushes changes and asks itself every
// 12 s). This watches the drafts folder and calls onChange() once a burst of writes settles (~250 ms): the hub's
// onChange → the page's 'changed' → the Inbox counter and the Assistant's cards at once.
// The folder may not exist yet (no Assistant so far): arm() looks again – called at start, when the Assistant opens and
// by a slow timer – and a watcher that fails (folder removed) is dropped and set up again by the next arm().
// 171: on macOS fs.watch starts its FSEvents stream asynchronously (libuv's thread), so a draft written right after
// arm() can be missed – under load it was, ~1 run in 10. arm() therefore looks at the folder a few times afterwards
// (CHECKS), and onChange() runs only when the drafts' signature (names, mtimes, sizes of *.json) really changed: a
// late watcher event after such a check, or several events of one write, do not fire twice.
import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from '../core/store.js';
import { assistantRaw } from './assistant-env.js';

/** The drafts folder (not created). */
export const draftsPath = () => path.join(dataPath(assistantRaw()), 'drafts');

const live = new Set();
/** Every watcher of this process looks again (the Assistant was just opened – its folder exists now). */
export function armDraftWatchers() {
  for (const x of live) x.arm();
}

/** What the drafts folder holds now: '' when missing. */
function signature(d) {
  let names;
  try {
    names = fs.readdirSync(d).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return '';
  }
  return names
    .map((n) => {
      try {
        const s = fs.statSync(path.join(d, n));
        return `${n}:${s.mtimeMs}:${s.size}`;
      } catch {
        return '';
      }
    })
    .join('|');
}

const CHECKS = [300, 1000, 3000, 10_000]; // ms after arm(): the watcher may not be live yet

/** Watches the drafts folder → onChange() per burst. Returns { arm(), armed(), close() }. dir: for tests. */
export function watchDrafts(onChange, { dir = null, debounce = 250, rearmMs = 30_000 } = {}) {
  let w = null;
  let timer = null;
  let closed = false;
  let seen = null; // signature at the last onChange (or at arm)
  let checks = [];
  const where = () => dir || draftsPath();
  const emit = (force = false) => {
    if (closed) return;
    const now = signature(where());
    if (!force && now === seen) return;
    seen = now;
    try {
      onChange();
    } catch {}
  };
  const clearChecks = () => {
    for (const t of checks) clearTimeout(t);
    checks = [];
  };
  // the Assistant's data folder exists (it was opened) but no draft yet: the drafts folder is made here, so the first
  // draft is seen too (its writer would make it the same way, src/assistant.js)
  const ensure = (d) => {
    if (fs.existsSync(d)) return true;
    if (!fs.existsSync(path.dirname(d))) return false;
    try {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      return true;
    } catch {
      return false;
    }
  };
  let forced = false;
  const fire = (force = false) => {
    if (closed) return;
    forced ||= force;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const f = forced;
      forced = false;
      emit(f);
    }, debounce);
    timer.unref?.();
  };
  const drop = () => {
    try {
      w?.close();
    } catch {}
    w = null;
  };
  function arm() {
    if (closed || w) return !!w;
    const d = where();
    if (!ensure(d)) return false;
    try {
      w = fs.watch(d, { persistent: false }, (_ev, name) => {
        // drafts are <id>.json written by rename; the .lock / .tmp files of a Send are not news by themselves
        if (name && !String(name).endsWith('.json')) return;
        fire();
      });
      w.on('error', drop);
      seen = signature(d);
      clearChecks();
      checks = CHECKS.map((ms) => {
        const t = setTimeout(() => emit(), ms);
        t.unref?.();
        return t;
      });
      return true;
    } catch {
      w = null;
      return false;
    }
  }
  arm();
  const re = setInterval(() => {
    if (w && !fs.existsSync(where())) drop();
    if (!w && arm()) fire(true); // drafts may have come while nobody watched
  }, rearmMs);
  re.unref?.();
  const me = {
    arm,
    armed: () => !!w,
    close() {
      live.delete(me);
      closed = true;
      clearTimeout(timer);
      clearChecks();
      clearInterval(re);
      drop();
    },
  };
  live.add(me);
  return me;
}
