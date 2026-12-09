#!/usr/bin/env node
// Old command names (zenoblue, zenobot, ccs, cc-scheduler) – kept for a while after the renames (cc-scheduler →
// Zeno Bot → Zeno Blue → domek.sh); same CLI, one notice line on stderr (stdout stays clean: `zenoblue mcp` in old
// .mcp.json entries speaks MCP over stdio). Installed links, launchd plists and systemd units of older installs still
// point at this file. `zb` (the short name of the Zeno Blue era) stays a silent alias – old zb links point here.
import path from 'node:path';

const name = path.basename(process.argv[1] || '').replace(/\.js$/, '');
if (name !== 'zb') {
  const old = ['zenoblue', 'zenobot', 'ccs', 'cc-scheduler'].includes(name) ? name : 'zenoblue';
  process.stderr.write(`${old} is now domek – this alias will go away; use: domek …\n`);
}
await import('./domek.js');
