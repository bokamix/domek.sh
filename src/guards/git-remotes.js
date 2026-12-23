// Which repository a git push goes to – the remote's push URLs, normalized to "host/owner/repo" (guard.allowPushTo,
// split out of guard-commands.js).
import { spawnSync } from 'node:child_process';

const REPO_PATH_RE = /^[\w.~-]+(\/[\w.-]+)+$/;
/** "owner/repo" (lowercase) when the text is a valid repository path, else null. */
export function validRepoPath(p) {
  const s = String(p || '').toLowerCase();
  return REPO_PATH_RE.test(s) && !s.split('/').some((x) => x === '.' || x === '..') ? s : null;
}

/**
 * The repository ("host/owner/repo", lowercase, no ".git", no user or port) of a network git URL: scp-like
 * (git@host:owner/repo.git) or scheme (ssh://, https://, http://, git://). A local path or file:// → null – it never
 * matches an allowed repo. The host is part of it: github.com/acme/app and gitlab.example.com/acme/app differ.
 */
export function repoPathOfUrl(url) {
  const u = String(url || '').trim();
  let host = null;
  let p = null;
  const m = /^(?:ssh|git|https?|git\+ssh|ssh\+git):\/\/(?:[^@/]*@)?([^/:@]+)(?::\d*)?\/(.+)$/i.exec(u);
  if (m) [host, p] = [m[1], m[2]];
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    // scp-like: no "/" before the first ":" (a local path has one; "C:\…" is a single letter)
    const s = /^(?:[^@/:]+@)?([^/:@]{2,}):(.+)$/.exec(u);
    if (s) [host, p] = [s[1], s[2]];
  }
  if (!p || !host || !/^[\w.-]+$/.test(host) || /^\.|\.$/.test(host)) return null;
  const repo = validRepoPath(p.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/^\/+/, ''));
  return repo ? `${host.toLowerCase()}/${repo}` : null;
}

/**
 * An entry of guard.allowPushTo → "host/owner/repo" or null. A git URL keeps its host; "host/owner/repo" (first part
 * with a dot, three parts or more) as is; a bare "owner/repo" means GitHub (github.com/owner/repo).
 */
export function allowPushEntry(e) {
  if (typeof e !== 'string' || !e.trim()) return null;
  const t = e.trim();
  if (/:/.test(t)) return repoPathOfUrl(t);
  const p = validRepoPath(t.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, ''));
  if (!p) return null;
  const parts = p.split('/');
  return parts.length >= 3 && parts[0].includes('.') ? p : `github.com/${p}`;
}

/**
 * The remote's own config pushes something other than the branch named on the command line: remote.<n>.mirror or
 * any remote.<n>.push refspec (e.g. "+refs/heads/*:refs/heads/*") – the allow list is not used for such a remote.
 */
function remoteRewritesPush(dir, name) {
  try {
    if (/^(true|yes|on|1)$/i.test(gitConfigValue(dir, `remote.${name}.mirror`) || '')) return true;
    const r = spawnSync('git', ['-C', dir, 'config', '--get-all', `remote.${name}.push`], { encoding: 'utf8', timeout: 3000 });
    if (r.status === 0 && r.stdout.trim()) return true;
    // status 1 = not set; anything else (a broken config) – unknown, refused
    return r.status !== 1;
  } catch {
    return true;
  }
}

const gitConfigValue = (dir, key) => {
  try {
    const r = spawnSync('git', ['-C', dir, 'config', '--get', key], { encoding: 'utf8', timeout: 3000 });
    return r.status === 0 ? r.stdout.trim() || null : null;
  } catch {
    return null;
  }
};

/**
 * The push URLs of a remote of the repository in dir (remote null = where a plain `git push` on branch goes:
 * branch.<b>.pushRemote, remote.pushDefault, branch.<b>.remote, origin) → [url] or null (unknown remote, no git).
 */
export function pushRemoteUrls(dir, remote, branch) {
  let name = remote;
  if (!name) name = (branch && gitConfigValue(dir, `branch.${branch}.pushRemote`)) || gitConfigValue(dir, 'remote.pushDefault') || (branch && gitConfigValue(dir, `branch.${branch}.remote`)) || 'origin';
  if (!/^[\w][\w.-]*$/.test(name)) return null;
  if (remoteRewritesPush(dir, name)) return null;
  try {
    const r = spawnSync('git', ['-C', dir, 'remote', 'get-url', '--push', '--all', name], { encoding: 'utf8', timeout: 3000 });
    if (r.status !== 0) return null;
    const urls = r.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
    return urls.length ? urls : null;
  } catch {
    return null;
  }
}
