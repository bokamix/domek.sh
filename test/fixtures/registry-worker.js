// one process of the concurrency test (test/registry-lock.test.js) – CCS_HOME comes from the parent.
// argv: <role> <untilMs> <dir>...
//  history – registers each dir ONCE as found in the agents' history (like a discovery scan: a folder lost by a race
//            is not added back until the next scan, minutes later), spread over the run
//  approve – approves its dirs and checks their approval in a loop until untilMs (the engines' ticks, the app's Approve)
const [role, until, ...dirs] = process.argv.slice(2);
const reg = await import('../../src/core/registry.js');
const end = Number(until);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let n = 0;
let errors = 0;
const step = (fn) => {
  try {
    fn();
    n++;
  } catch (e) {
    errors++;
    if (errors < 3) process.stderr.write(`${e.stack}\n`);
  }
};
if (role === 'history') {
  const gap = Math.max(1, Math.floor((end - Date.now()) / Math.max(1, dirs.length)) - 1);
  for (const d of dirs) {
    step(() => reg.registerProject(d, { history: true }));
    pause(gap);
  }
} else {
  while (Date.now() < end) {
    for (const d of dirs) {
      step(() => {
        reg.approveProject(d);
        reg.projectApproval(d, null);
      });
    }
  }
}
process.stdout.write(JSON.stringify({ role, n, errors }));
