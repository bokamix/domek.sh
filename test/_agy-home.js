// imported first by every test that does not set its own ZENOBLUE_AGY_HOME – Antigravity's folder is an empty
// temporary one, so no test reads the real ~/.gemini/antigravity-cli (conversations, prompt history, settings).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.ZENOBLUE_AGY_HOME && !process.env.CCS_AGY_HOME && !process.env.ZENOBOT_AGY_HOME) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-agy-home-'));
  process.env.ZENOBLUE_AGY_HOME = dir;
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
}
