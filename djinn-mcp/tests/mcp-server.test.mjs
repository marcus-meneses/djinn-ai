import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { CodeTool, Toolbox } from '@djinn-ai/models';
import { Mcp, McpServer } from '../dist/index.js';

function createSampleToolbox() {
  const weather = new CodeTool({
    name: 'get_weather',
    description: 'Returns weather for a city',
    inputSchema: {
      type: 'object',
      properties: {
        city: { type: 'string' },
      },
      required: ['city'],
    },
    annotations: { readOnlyHint: true },
    handler: async ({ city }) => {
      if (city === 'Atlantis') {
        throw new Error('City not found in weather registry');
      }
      return { city, tempC: 24, condition: 'sunny' };
    },
  });
  const echo = new CodeTool({
    name: 'echo_text',
    description: 'Echoes plain text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    handler: ({ text }) => String(text),
  });
  return new Toolbox([weather, echo]);
}

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('McpServer validates constructor options', () => {
  assert.throws(() => new McpServer(/** @type {any} */ (null)), /options must be an object/i);
  assert.throws(() => new McpServer(/** @type {any} */ ({ toolbox: 'bad' })), /requires a Toolbox/i);
  assert.throws(() => new McpServer({ toolbox: [], name: '' }), /name must be a nonempty string/i);
  assert.throws(() => new McpServer({ toolbox: [], maxBodyBytes: 0 }), /maxBodyBytes/i);
  assert.throws(() => new McpServer({ toolbox: [], cors: { origin: '' } }), /cors\.origin/i);
});

test('McpServer.handle() implements JSON-RPC 2.0 Streamable HTTP methods', async () => {
  const mcpServer = new McpServer({
    name: 'weather-mcp',
    version: '1.2.3',
    toolbox: createSampleToolbox(),
  });

  const init = await mcpServer.handle({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
  });
  assert.equal(init.status, 200);
  // Stateless mode (default): no session allocated or stored
  assert.equal(init.headers['mcp-session-id'], undefined);
  assert.equal(mcpServer.sessionCount, 0);
  assert.deepEqual(init.body, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'weather-mcp', version: '1.2.3' },
    },
  });

  const notified = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
  });
  assert.equal(notified.status, 202);
  assert.equal(notified.body, undefined);

  const ping = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: { jsonrpc: '2.0', id: 2, method: 'ping' },
  });
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.body, { jsonrpc: '2.0', id: 2, result: {} });

  const list = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
  });
  assert.equal(list.status, 200);
  assert.equal(list.body.result.tools.length, 2);
  assert.equal(list.body.result.tools[0].name, 'get_weather');
  assert.deepEqual(list.body.result.tools[0].annotations, { readOnlyHint: true });

  const callObj = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'get_weather', arguments: { city: 'Recife' } },
    },
  });
  assert.equal(callObj.status, 200);
  assert.deepEqual(callObj.body.result.structuredContent, { city: 'Recife', tempC: 24, condition: 'sunny' });
  assert.equal(callObj.body.result.content[0].type, 'text');
  assert.deepEqual(JSON.parse(callObj.body.result.content[0].text), { city: 'Recife', tempC: 24, condition: 'sunny' });

  const callStr = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'echo_text', arguments: { text: 'hello' } },
    },
  });
  assert.equal(callStr.status, 200);
  assert.equal(callStr.body.result.content[0].text, 'hello');
  assert.equal(callStr.body.result.structuredContent, undefined);

  const callErr = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'get_weather', arguments: { city: 'Atlantis' } },
    },
  });
  assert.equal(callErr.status, 200);
  assert.equal(callErr.body.result.isError, true);
  assert.match(callErr.body.result.content[0].text, /execution error/i);

  const badArgs = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'get_weather', arguments: {} },
    },
  });
  assert.equal(badArgs.status, 200);
  assert.equal(badArgs.body.error.code, -32602);

  const unknownTool = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'missing_tool', arguments: {} },
    },
  });
  assert.equal(unknownTool.status, 200);
  assert.equal(unknownTool.body.error.code, -32602);

  const unknownMethod = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: { jsonrpc: '2.0', id: 9, method: 'resources/list' },
  });
  assert.equal(unknownMethod.status, 200);
  assert.equal(unknownMethod.body.error.code, -32601);

  const badJson = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: '{broken',
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.error.code, -32700);

  const del = await mcpServer.handle({
    method: 'DELETE',
    headers: {},
  });
  assert.equal(del.status, 204);
  assert.equal(mcpServer.sessionCount, 0);
});

test('McpServer enforces requireSession, authorize, and CORS headers', async () => {
  const mcpServer = new McpServer({
    toolbox: createSampleToolbox(),
    requireSession: true,
    authorize: (req) => req.headers['authorization'] === 'Bearer secret-token',
    cors: { origin: 'https://app.example.com', maxAgeSeconds: 600 },
  });

  const preflight = await mcpServer.handle({ method: 'OPTIONS', headers: {} });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'https://app.example.com');
  assert.equal(preflight.headers['access-control-expose-headers'], 'mcp-session-id');
  assert.equal(preflight.headers['access-control-max-age'], '600');

  const unauth = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers['access-control-allow-origin'], 'https://app.example.com');

  const noSession = await mcpServer.handle({
    method: 'POST',
    headers: { authorization: 'Bearer secret-token' },
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  });
  assert.equal(noSession.status, 400);

  const init = await mcpServer.handle({
    method: 'POST',
    headers: { authorization: 'Bearer secret-token' },
    body: { jsonrpc: '2.0', id: 3, method: 'initialize' },
  });
  assert.equal(init.status, 200);
  const sid = init.headers['mcp-session-id'];

  const listed = await mcpServer.handle({
    method: 'POST',
    headers: { authorization: 'Bearer secret-token', 'mcp-session-id': sid },
    body: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.result.tools.length, 2);

  mcpServer.close();
  assert.equal(mcpServer.sessionCount, 0);
});

test('McpServer.nodeHandler() round-trips live with Djinn Mcp.provide() client (stateful)', async () => {
  const mcpServer = new McpServer({
    name: 'djinn-live-test',
    toolbox: createSampleToolbox(),
    requireSession: true,
    authorize: (req) => req.headers['authorization'] === 'Bearer test-key',
  });

  const httpServer = await startServer(mcpServer.nodeHandler());
  try {
    const client = await Mcp.provide({
      url: httpServer.url,
      apiKey: 'test-key',
    });

    assert.equal(mcpServer.sessionCount, 1);
    assert.deepEqual(
      client.tools().map(t => t.name).sort(),
      ['echo_text', 'get_weather'],
    );

    const okResult = await client.call('get_weather', { city: 'Sao Paulo' });
    assert.equal(okResult.ok, true);
    assert.deepEqual(okResult.value.structuredContent, {
      city: 'Sao Paulo',
      tempC: 24,
      condition: 'sunny',
    });

    const errResult = await client.call('get_weather', { city: 'Atlantis' });
    assert.equal(errResult.ok, false);
    assert.equal(errResult.problem.code, 'MCP_TOOL_ERROR');

    await client.close();
    assert.equal(mcpServer.sessionCount, 0);
  } finally {
    await httpServer.close();
  }
});

test('McpServer.middleware() works with pre-parsed Express req.body and raw streams', async () => {
  const mcpServer = new McpServer({
    toolbox: createSampleToolbox(),
    maxBodyBytes: 128,
  });
  const middleware = mcpServer.middleware();

  // 1. Pre-parsed req.body (as provided by express.json())
  const invokePreParsed = () => new Promise((resolve) => {
    const req = Object.assign(new Readable({ read() { this.push(null); } }), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { jsonrpc: '2.0', id: 'mw-1', method: 'tools/list', params: {} },
    });
    const headers = {};
    let finished = false;
    let payload = '';
    const listeners = new Map();
    const res = {
      statusCode: 200,
      get writableEnded() { return finished; },
      setHeader(k, v) { headers[k.toLowerCase()] = String(v); },
      hasHeader(k) { return k.toLowerCase() in headers; },
      on(ev, fn) { listeners.set(ev, fn); },
      off(ev) { listeners.delete(ev); },
      end(chunk = '') {
        payload += String(chunk);
        finished = true;
        resolve({ statusCode: res.statusCode, headers, body: JSON.parse(payload) });
      },
    };
    middleware(req, res, (err) => {
      throw err;
    });
  });

  const preParsed = await invokePreParsed();
  assert.equal(preParsed.statusCode, 200);
  assert.equal(preParsed.body.id, 'mw-1');
  assert.equal(preParsed.body.result.tools.length, 2);

  // 2. Raw stream over real http.Server + 413 payload limit
  const httpServer = await startServer((req, res) => middleware(req, res));
  try {
    const okRes = await fetch(httpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { jsonrpc: '2.0', id: 1, result: {} });

    const tooLarge = await fetch(httpServer.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: { pad: 'x'.repeat(200) } }),
    });
    assert.equal(tooLarge.status, 413);
  } finally {
    await httpServer.close();
  }
});

test('McpServer forwards AbortSignal into tool handlers', async () => {
  let observedAbort = false;
  const slowOp = new CodeTool({
    name: 'slow_op',
    description: 'Waits until aborted',
    inputSchema: { type: 'object', properties: {} },
    handler: (_args, ctx) => new Promise((_resolve, reject) => {
      if (ctx.signal.aborted) {
        observedAbort = true;
        reject(new Error('aborted'));
        return;
      }
      ctx.signal.addEventListener('abort', () => {
        observedAbort = true;
        reject(new Error('aborted'));
      }, { once: true });
    }),
  });

  const mcpServer = new McpServer({ toolbox: [slowOp] });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);

  const res = await mcpServer.handle({
    method: 'POST',
    headers: {},
    signal: controller.signal,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow_op', arguments: {} } },
  });

  assert.equal(observedAbort, true);
  assert.equal(res.status, 200);
  assert.equal(res.body.result.isError, true);
});

test('McpServer negotiates protocolVersion (2025-06-18 default, 2025-03-26 compat) and allows mcp-protocol-version in CORS', async () => {
  const mcpServer = new McpServer({
    toolbox: createSampleToolbox(),
    cors: { origin: '*' },
  });

  const preflight = await mcpServer.handle({ method: 'OPTIONS', headers: {} });
  assert.equal(preflight.status, 204);
  assert.ok(preflight.headers['access-control-allow-headers'].includes('mcp-protocol-version'));

  const defaultInit = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: { jsonrpc: '2.0', id: 1, method: 'initialize' },
  });
  assert.equal(defaultInit.status, 200);
  assert.equal(defaultInit.body.result.protocolVersion, '2025-06-18');

  const compatInit = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
  });
  assert.equal(compatInit.status, 200);
  assert.equal(compatInit.body.result.protocolVersion, '2025-03-26');

  const unknownInit = await mcpServer.handle({
    method: 'POST',
    headers: {},
    body: { jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2099-01-01' } },
  });
  assert.equal(unknownInit.status, 200);
  assert.equal(unknownInit.body.result.protocolVersion, '2025-06-18');
});
