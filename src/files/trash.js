// The system's Trash (261 e2). The desktop app gives Electron's shell.trashItem (useTrash); domek serve runs in plain Node:
//  - macOS: NSFileManager trashItemAtURL through osascript (JavaScript for Automation) – the call Finder's own Trash is
//    made of ("Put Back" works); it does not steer Finder, so macOS asks for no permission. The path is an argument, no shell;
//  - Linux: `gio trash` when it is installed (the freedesktop Trash; no desktop session needed);
//  - anything else: no Trash. It is then said, never replaced by a silent delete (ops.js deleteEntry).
// DOMEK_TRASH_CMD: a program called with the path instead ("none" = this computer has no Trash) – the tests.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { envVar } from '../core/brand.js';

const JXA = `ObjC.import('Foundation');
function run(argv) {
  const err = Ref();
  if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError($.NSURL.fileURLWithPath(argv[0]), null, err))
    throw new Error(ObjC.unwrap(err[0].localizedDescription));
}`;

function onPath(name) {
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(d)) continue;
    const f = path.join(d, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return f;
    } catch {}
  }
  return null;
}

/** path → the command that puts it in the Trash [program, args], or null: no Trash here. */
function command(file) {
  const custom = envVar('TRASH_CMD');
  if (custom) return custom === 'none' ? null : [custom, [file]];
  if (process.env.NODE_TEST_CONTEXT) return null; // safety net: a test never fills the user's real Trash
  if (process.platform === 'darwin') return ['/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA, file]];
  const gio = process.platform === 'linux' ? onPath('gio') : null;
  return gio && [gio, ['trash', '--', file]];
}

let native = null;
/** The desktop app's own way (shell.trashItem). */
export const useTrash = (fn) => (native = fn);
const isNative = () => !!native && !envVar('TRASH_CMD');
/** Is there a Trash on this computer? (a disk without one still refuses: trashPath says so) */
export const hasTrash = () => isNative() || !!command('/');

/** Puts an absolute, already checked path in the Trash. → { ok } | { ok: false, error } */
export async function trashPath(file) {
  if (isNative()) {
    try {
      await native(file);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
  const cmd = command(file);
  if (!cmd) return { ok: false, error: 'this computer has no Trash' };
  return new Promise((done) => {
    execFile(cmd[0], cmd[1], { timeout: 60_000, windowsHide: true }, (err, _out, said) => {
      const why = String(said || '').trim().split('\n').pop().replace(/^.*?Error: (?:Error: )?/, '').slice(0, 300);
      done(err ? { ok: false, error: why || err.message } : { ok: true });
    });
  });
}
