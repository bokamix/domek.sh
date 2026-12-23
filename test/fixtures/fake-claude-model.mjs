#!/usr/bin/env node
// Fake `claude -p` for one-shot model calls (234) – never the real CLI. Writes its argv and stdin to $FAKE_MODEL_LOG
// (JSON) and answers with the text of $FAKE_MODEL_REPLY (a file) as the result of `--output-format json`.
import fs from 'node:fs';

let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  if (process.env.FAKE_MODEL_LOG) fs.writeFileSync(process.env.FAKE_MODEL_LOG, JSON.stringify({ argv: process.argv.slice(2), input }));
  const reply = process.env.FAKE_MODEL_REPLY ? fs.readFileSync(process.env.FAKE_MODEL_REPLY, 'utf8') : '{}';
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: reply }));
});
