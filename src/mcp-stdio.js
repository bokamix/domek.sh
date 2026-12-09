// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0, no dependencies): initialize, ping, tools/list,
// tools/call; notifications get no reply. Shared by the "domek" servers: approve (chat mode "ask", src/approve-mcp.js)
// and the run tools submit_output / request_input / get_inputs (src/io-mcp.js).

export const PROTOCOL = '2025-06-18';

/**
 * Runs a server on a readable/writable pair. tools: tool definitions; call(name, args, { isClosed }) → result
 * ({ content: [...] , isError? }) or throws. Resolves when the input ends (the client exited).
 */
export function serveStdio({ serverName, tools, call, input = process.stdin, output = process.stdout, version = '0' }) {
  let closed = false;
  let client = null; // clientInfo.name from initialize (e.g. "claude-code") – passed to call() as ctx.client
  const send = (obj) => {
    try {
      output.write(JSON.stringify(obj) + '\n');
    } catch {}
  };
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  async function onCall(id, params) {
    const name = params?.name;
    if (!tools.some((t) => t.name === name)) return fail(id, -32602, `unknown tool "${String(name).slice(0, 40)}"`);
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    let result;
    try {
      result = await call(name, args, { isClosed: () => closed, client });
    } catch (e) {
      result = { content: [{ type: 'text', text: `domek.sh error: ${e.message}` }], isError: true };
    }
    reply(id, result);
  }

  function handle(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    if (typeof method !== 'string') return; // a response to us – we never ask anything
    if (!isRequest) return; // notifications (notifications/initialized, cancelled …): no reply
    if (method === 'initialize') {
      const n = params?.clientInfo?.name;
      if (typeof n === 'string' && n.trim()) client = n.trim().slice(0, 80);
      return reply(id, { protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: serverName, version } });
    }
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, { tools });
    if (method === 'tools/call') return void onCall(id, params);
    return fail(id, -32601, `method not found: ${method}`);
  }

  return new Promise((resolve) => {
    let buf = '';
    input.setEncoding?.('utf8');
    input.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
          continue;
        }
        handle(msg);
      }
    });
    const end = () => {
      closed = true;
      resolve();
    };
    input.on('end', end);
    input.on('close', end);
  });
}
