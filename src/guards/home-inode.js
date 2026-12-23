// 233: a write to a hard-linked file in a live session is refused only when the file is one of ~/.domek's (the same
// inode under another name) – split out of guard-commands.js.
import fs from 'node:fs';
import path from 'node:path';

/**
 * Is the file p the same inode as a file inside one of prot.dirs (~/.domek, its outbox)? Walks those dirs (bounded:
 * past max entries it answers true – too big to be sure). Only reached for a write to a file with more than one name.
 */
export function sharesHomeInode(p, prot, max = 50000) {
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return false;
  }
  let seen = 0;
  const stack = [...(prot?.dirs || [])];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (++seen > max) return true;
      const q = path.join(d, e.name);
      if (e.isDirectory()) stack.push(q);
      else if (e.isFile()) {
        try {
          const s = fs.statSync(q);
          if (s.ino === st.ino && s.dev === st.dev) return true;
        } catch {}
      }
    }
  }
  return false;
}
