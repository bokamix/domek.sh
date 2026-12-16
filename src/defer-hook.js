#!/usr/bin/env node
// 224: the path domek.sh 0.3.0 wrote into settings files – the hooks of automation runs (night guards too).
// A 0.3.0 process not restarted since an update still starts this file. The module runs only as the main script,
// so it is made one; arguments and stdin pass through untouched.
import { fileURLToPath } from 'node:url';

const target = new URL('./guards/defer-hook.js', import.meta.url);
process.argv[1] = fileURLToPath(target);
await import(target.href);
