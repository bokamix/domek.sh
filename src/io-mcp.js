#!/usr/bin/env node
// 224: the path domek.sh 0.3.0 wrote into settings files – the input / output server of automation runs.
// A 0.3.0 process not restarted since an update still starts this file. The module runs only as the main script,
// so it is made one; arguments and stdin pass through untouched.
import { fileURLToPath } from 'node:url';

const target = new URL('./mcp/io-mcp.js', import.meta.url);
process.argv[1] = fileURLToPath(target);
await import(target.href);
