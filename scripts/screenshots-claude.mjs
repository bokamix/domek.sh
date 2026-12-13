#!/usr/bin/env node
// Fake `claude` for scripts/screenshots.mjs – never the real CLI. Picks a scripted answer by keywords of the
// prompt / message: tool calls (written to the stream like Claude Code does), real files for the verifier's git facts,
// request_input through the run's MCP server `domek`, and in a chat (ask mode) one approval through the chat's MCP
// server `domek` that stays pending (the approval card). The verifier (--json-schema) gets a verdict per automation. Everything else: a short text.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const a = process.argv.slice(2);
const at = (f) => (a.includes(f) ? a[a.indexOf(f) + 1] : null);
const out = (o) => console.log(JSON.stringify(o));
setTimeout(() => process.exit(0), 240000).unref?.(); // a pending approval / question never outlives the shoot
let input = '';
let n = 0;
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', async () => {
  if (/journal/i.test(at('--system-prompt') || '')) return journalEntry();
  if ((at('--name') || '').includes('check domek')) return review();
  if (a.includes('--json-schema')) return verdict();
  const sid = at('--session-id') || at('--resume');
  await new Promise((r) => setTimeout(r, 2500 + Math.random() * 2000)); // a run that takes a few seconds, not "0 s"
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-6' });
  const tool = (name, inp, result) => {
    const id = `toolu_${Date.now()}_${n++}`;
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: inp }] } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result }] } });
  };
  const say = (text) => out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const done = (result, cost = 0.04, turns = 6) => out({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: cost, num_turns: turns, duration_ms: 38000 + Math.round(Math.random() * 20000), session_id: sid, permission_denials: [], usage: { input_tokens: 18400, output_tokens: 1260 } });
  const write = (f, text) => (fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true }), fs.writeFileSync(path.resolve(f), text));
  const mcp = (server) => {
    const file = at('--mcp-config');
    if (!file) return null;
    const s = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers?.[server];
    if (!s) return null;
    const srv = spawn(s.command, s.args, { env: { ...process.env, ...s.env }, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    let id = 1;
    const waiting = new Map();
    srv.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        waiting.get(m.id)?.(m);
      }
    });
    const rpc = (method, params) => new Promise((ok) => { const k = id++; waiting.set(k, ok); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: k, method, params }) + '\n'); });
    return { call: async (name, args) => (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } }), (await rpc('tools/call', { name, arguments: args })).result.content[0].text), end: () => srv.stdin.end() };
  };
  const has = (s) => input.includes(s);

  if (has('Review the changes from the last 24 hours')) {
    tool('Bash', { command: 'git log --since="24 hours ago" --stat --format="%h %an %s"' }, '7 commits, 23 files changed, 412 insertions(+), 96 deletions(-)');
    tool('Read', { file_path: 'src/app/checkout/page.tsx' }, '182 lines');
    tool('Bash', { command: 'npm test -- --silent' }, 'Tests: 148 passed, 1 skipped, 149 total');
    const today = new Date().toISOString().slice(0, 10);
    const report = `# Morning review – ${today}\n\n7 commits since yesterday 9:00.\n\n- checkout: Apple Pay button behind a feature flag (#212)\n- api/orders: retry on 502 from the payment provider\n- next 15.0.3 → 15.0.4\n\n## To do\n1. Remove the applePay flag after QA\n2. Test the 3rd retry in orders.retry\n3. Review PR #215 (cart badge)\n`;
    write(`reports/morning-${Date.now()}.md`, report);
    tool('Write', { file_path: `reports/${today}-morning.md`, content: report }, 'File written');
    return done(
      `## Morning review\n\n**7 commits** by 2 authors since yesterday 9:00.\n\n- \`checkout\` – Apple Pay button behind a feature flag (#212)\n- \`api/orders\` – retry on 502 from the payment provider\n- \`next\` 15.0.3 → 15.0.4\n\n**Tests:** 148 passed, 1 skipped.\n\n### To do today\n1. Remove the \`applePay\` flag once QA signs off\n2. \`orders.retry\` has no test for the 3rd attempt\n3. Review PR #215 (cart badge)\n\nSaved to \`reports/${today}-morning.md\`.`,
      0.06,
      8,
    );
  }
  if (has('Audit the dependencies')) {
    tool('Bash', { command: 'npm audit --omit=dev --json' }, '1 high, 2 moderate');
    tool('Bash', { command: 'npm outdated' }, '6 packages outdated');
    return done('npm audit found 1 high (`path-to-regexp` < 6.3.0, ReDoS) and 2 moderate issues.\n\nSafe upgrades: `path-to-regexp` 6.3.0, `zod` 3.23.8, `@types/node` 22.10.1.\n\nI could not open the PR – `gh pr create` needs approval in this mode.', 0.03, 5);
  }
  if (has("last night's ETL")) {
    tool('Bash', { command: 'tail -n 200 logs/etl-latest.log' }, 'run finished at 02:14 in 14m 02s');
    tool('Bash', { command: 'python scripts/row_counts.py --date yesterday' }, 'orders 18,204 (+3.1%) · events 2.41M (+0.4%) · users 912 new');
    write('reports/etl-check.md', `ETL ok ${Date.now()}\n`);
    return done('ETL finished at 02:14 (14 min). Row counts within ±5% of the 7-day average: **orders 18,204**, **events 2.41M**, **new users 912**. No failed tasks, no schema drift.', 0.02, 4);
  }
  if (has('Draft the release notes')) {
    tool('Bash', { command: 'git log v2.3.1..HEAD --oneline' }, '31 commits');
    const s = mcp('domek');
    if (s) {
      const r = await s.call('request_input', { name: 'version', type: 'choice', options: ['2.4.0', '2.4.0-beta.2'], question: 'Which version are these release notes for? Beta skips the App Store "What\'s new" text.' });
      say(r);
      s.end();
    }
    return done('Waiting for the version number.', 0.02, 3);
  }
  // chats (ask mode)
  if (has('checkout test is flaky')) {
    tool('Read', { file_path: 'tests/e2e/checkout.spec.ts' }, '96 lines');
    tool('Grep', { pattern: 'waitForTimeout', path: 'tests' }, 'tests/e2e/checkout.spec.ts:41');
    tool('Edit', { file_path: 'tests/e2e/checkout.spec.ts', old_string: 'await page.waitForTimeout(500)', new_string: "await expect(page.frameLocator('#pay').locator('button')).toBeVisible()" }, 'ok');
    tool('Bash', { command: 'npx playwright test checkout --repeat-each=20' }, '20 passed (41.3s)');
    tool('Bash', { command: 'git commit -am "test: wait for the payment iframe instead of a fixed timeout"' }, '[main 4f2c1d9] test: wait for the payment iframe');
    say("Found it: the test waited a fixed **500 ms** for the payment iframe, and on CI the iframe sometimes needs ~800 ms.\n\nI replaced the timeout with a real wait for the Pay button inside the iframe. **20/20** local runs are green.\n\nCommitted as `4f2c1d9`. Pushing to `main` now.");
    const s = mcp('domek'); // the chat's approve server (src/approve.js APPROVE_SERVER)
    if (s) {
      await s.call('approve', { tool_name: 'Bash', input: { command: 'git push origin main', description: 'Push the fix to main' }, tool_use_id: `toolu_push_${Date.now()}` });
      s.end();
    }
    return done('Pushed.', 0.05, 9);
  }
  if (has('orders row count jump')) {
    tool('Bash', { command: 'python scripts/row_counts.py --table orders --days 14' }, 'Mon 24,118 · 7-day avg 17,650');
    tool('Bash', { command: 'git log --since="10 days ago" --oneline -- scripts/' }, '2 commits');
    return done('Monday had **24,118** orders against a 7-day average of 17,650 (+37%).\n\nIt is real traffic, not a pipeline bug: the weekend promo emails went out on Monday morning, and the extra rows are spread across normal customers and products. No duplicates by `order_id`.\n\nWant me to add a promo-day note to the weekly metrics?', 0.03, 4);
  }
  if (has('What changed in the API this week')) {
    tool('Bash', { command: 'git log --since="7 days ago" -- api/' }, '12 commits');
    tool('Read', { file_path: 'api/openapi.yaml' }, '1,204 lines');
    return done('Three changes worth knowing:\n\n1. **`POST /orders`** now retries the payment provider on 502 (max 3, exponential backoff).\n2. **`GET /products`** accepts `?in_stock=true`.\n3. **Breaking for v1 clients:** `price` is an integer in cents (was a float). The v1 shim converts it until Jan 15.\n\nWant me to draft the changelog entry?', 0.03, 4);
  }
  return done('Done.', 0.01, 1);
});

// "Recently" in the project view: the journal entry (src/journal.js, --output-format json, one result line)
function journalEntry() {
  out({ type: 'result', subtype: 'success', total_cost_usd: 0.003, structured_output: {
    title: 'Flaky checkout test fixed, Apple Pay behind a flag',
    summary: 'The checkout e2e test waited a fixed 500 ms for the payment iframe; it now waits for the Pay button and passes 20/20. The dependency audit found one high issue, but no upgrade PR was opened.',
    points: ['Apple Pay button added behind a feature flag (#212)', 'orders API retries on 502 from the payment provider', 'path-to-regexp 6.3.0 upgrade still open (ReDoS)'],
  } });
}

// "Suggestions" (check domek, src/review.js): a read-only run that ends with proposals as structured output
async function review() {
  const sid = at('--session-id');
  await new Promise((r) => setTimeout(r, 1500));
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-6' });
  const lines = input.split('\n');
  const ref = (re) => (lines.find((l) => re.test(l)) || '').match(/\[ref=([^\]]+)\]/)?.[1];
  const audit = ref(/Dependency audit|deps-audit/);
  const chat = ref(/checkout test|flaky/);
  out({ type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0.05, num_turns: 4, duration_ms: 41000, session_id: sid, permission_denials: [], structured_output: {
    summary: 'Runs and chats mostly finish on their own; the weak spots are permissions for the audit and fixed timeouts in e2e tests.',
    proposals: [
      { category: 'permissions', title: 'Let the Dependency audit open its pull request', why: 'The task asks for a PR with the safe upgrades, but gh pr create needs approval in this mode, so the audit only lists them.', evidence: audit ? [audit] : [], change: { kind: 'allowed-tools', scheduleId: 'deps-audit', rule: 'Bash(gh pr create:*)' } },
      { category: 'instructions', title: 'No fixed timeouts in e2e tests', why: 'The flaky checkout test waited a fixed 500 ms. A line in CLAUDE.md keeps agents from writing new waits like that.', evidence: chat ? [chat] : [], change: { kind: 'file-edit', file: 'CLAUDE.md', diff: '@@ -2 +2,2 @@\n Next.js storefront. Run `npm test` before every commit.\n+In e2e tests wait for an element, never page.waitForTimeout().\n' } },
    ],
  } });
}

function verdict() {
  const v = (status, summary, steps, suggestions = []) => out({ type: 'result', subtype: 'success', total_cost_usd: 0.002, structured_output: { status, summary, steps, suggestions } });
  if (input.includes('Audit the dependencies'))
    return v('warning', 'The audit is in the answer, but the task asked for a PR with the safe upgrades – no branch, commit or PR was created.', ['ran npm audit (1 high, 2 moderate)', 'ran npm outdated', 'listed three safe upgrades in the answer', 'did not create a branch or a PR'], ['allow Bash(gh pr create:*) for this automation', 'name the branch to use, e.g. deps/weekly']);
  if (input.includes("last night's ETL"))
    return v('done', 'Checked the latest ETL log and row counts; reports/etl-check.md was written.', ['read the last 200 lines of logs/etl-latest.log', 'ran scripts/row_counts.py for yesterday', 'compared counts to the 7-day average', 'wrote reports/etl-check.md']);
  return v('done', 'The report exists in reports/, lists the commits from git log and has a to-do list; tests were run.', ['read git log for the last 24 h', 'opened src/app/checkout/page.tsx', 'ran the test suite (148 passed)', 'wrote the morning report to reports/']);
}
