// Runs after `npm install` in desktop/.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const modules = path.join(__dirname, '..', 'node_modules');

// 1. The electron package (since 42) no longer downloads its binary on install – only lazily, on the first require('electron').
// Download it now, so `domek app` / install.sh never start (or report "installed") without one. install.js exits
// at once when the binary is already there. Its downloader is ESM-only and needs Node ≥ 22.12 (fails on 18), so
// skip it when the binary is already in place.
const installer = path.join(modules, 'electron', 'install.js');
const hasBinary = () => {
  try {
    const rel = fs.readFileSync(path.join(modules, 'electron', 'path.txt'), 'utf8');
    return !!rel && fs.existsSync(path.join(modules, 'electron', 'dist', rel));
  } catch {
    return false;
  }
};
if (fs.existsSync(installer) && !hasBinary()) {
  const r = spawnSync(process.execPath, [installer], { stdio: 'inherit' });
  if (r.status !== 0) {
    const [maj, min] = process.versions.node.split('.').map(Number);
    const old = maj < 22 || (maj === 22 && min < 12);
    console.error(
      `✖ downloading the Electron binary failed${r.error ? ` (${r.error.message})` : ''}` +
        (old ? ` – the desktop app needs Node.js 22.12+ to install (this is ${process.version})` : ''),
    );
    process.exit(1);
  }
}

// 2. node-pty ships N-API prebuilds (they work in Electron without a rebuild), but npm may unpack its
// spawn-helper without the executable bit – then every pty.spawn fails with "posix_spawnp failed".
let entries = [];
try {
  entries = fs.readdirSync(path.join(modules, 'node-pty', 'prebuilds'));
} catch {}
for (const e of entries) {
  try {
    fs.chmodSync(path.join(modules, 'node-pty', 'prebuilds', e, 'spawn-helper'), 0o755);
  } catch {}
}
