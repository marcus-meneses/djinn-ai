import test from 'node:test';
import assert from 'node:assert/strict';
import { DjinnError } from '@djinn-ai/core';
import { Toolbox } from '@djinn-ai/models';
import { Mcp, Tool } from '../dist/index.js';

function listResponse(tools, nextCursor) {
  return Response.json({
    jsonrpc: '2.0',
    id: '1',
    result: { tools, ...(nextCursor ? { nextCursor } : {}) },
  });
}

test('Mcp.provide discovers multiple tools (including pagination), creates Tool instances, and persists them for lifetime', async () => {
  const requests = [];
  const mcp = await Mcp.provide({
    url: 'https://mcp.example.com/rpc',
    apiKey: 'secret-token',
    headers: { 'X-Tenant': 'acme' },
    prefix: 'gh_',
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url: String(url), headers: init.headers, body });
      if (body.method === 'tools/list' && !body.params.cursor) {
        return listResponse([
          {
            name: 'get_issue',
            description: '  Fetch a GitHub issue  ',
            inputSchema: {
              type: 'object',
              properties: { id: { type: 'number' } },
              required: ['id'],
            },
            annotations: { readOnlyHint: true, idempotentHint: true, title: 'Ignored extra field' },
          },
        ], 'page-2');
      }
      if (body.method === 'tools/list' && body.params.cursor === 'page-2') {
        return listResponse([
          { name: 'ping' },
        ]);
      }
      throw new Error('Unexpected fetch');
    },
  });

  // Discovery happened once across 2 pages; subsequent list/get/describe never re-fetch.
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://mcp.example.com/rpc');
  assert.equal(requests[0].headers.get('Authorization'), 'Bearer secret-token');
  assert.equal(requests[0].headers.get('X-Tenant'), 'acme');

  assert.equal(mcp.has('gh_get_issue'), true);
  assert.equal(mcp.has('gh_ping'), true);
  assert.equal(mcp.has('get_issue'), false);

  const innerTool = mcp.get('gh_get_issue');
  assert.ok(innerTool instanceof Tool);
  assert.equal(innerTool.name, 'gh_get_issue');
  assert.equal(innerTool.remoteName, 'get_issue');
  assert.equal(innerTool.description, 'Fetch a GitHub issue');
  assert.deepEqual(innerTool.annotations, { readOnlyHint: true, idempotentHint: true });

  assert.equal(mcp.tools().length, 2);
  assert.ok(mcp.tools().every(item => item instanceof Tool));

  const described = mcp.describe('gh_get_issue');
  assert.deepEqual(described, {
    name: 'gh_get_issue',
    description: 'Fetch a GitHub issue',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number' } },
      required: ['id'],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  });
  // Never leak transport/auth or remoteName in describe().
  assert.equal('url' in described, false);
  assert.equal('headers' in described, false);
  assert.equal('apiKey' in described, false);
  assert.equal('remoteName' in described, false);

  // Mutating returned schema does not mutate stored schema.
  described.inputSchema.required.push('tampered');
  assert.deepEqual(mcp.describe('gh_get_issue').inputSchema.required, ['id']);

  // Default description & inputSchema when omitted by server.
  assert.deepEqual(mcp.describe('gh_ping'), {
    name: 'gh_ping',
    description: 'ping',
    inputSchema: { type: 'object', properties: {}, required: [] },
  });

  // Still only the initial 2 discovery calls.
  assert.equal(requests.length, 2);
});

test('Toolbox unpacks Mcp tools and manages immutable enable/disable scopes', async () => {
  const mcp = await Mcp.provide({
    url: 'https://mcp.example.com/rpc',
    fetch: async () => listResponse([
      { name: 'tool1', description: 'One' },
      { name: 'tool2', description: 'Two' },
      { name: 'tool3', description: 'Three' },
    ]),
  });

  // Mcp delegates scoping exclusively to Toolbox.
  assert.equal('enable' in mcp, false);
  assert.equal('disable' in mcp, false);

  const box = new Toolbox([mcp]);

  const enabled = box.enable(['tool1', 'tool2']);
  assert.ok(enabled instanceof Toolbox);
  assert.deepEqual(enabled.list().map(t => t.name), ['tool1', 'tool2']);
  assert.equal(enabled.has('tool1'), true);
  assert.equal(enabled.has('tool3'), false);
  assert.throws(
    () => enabled.describe('tool3'),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
  await assert.rejects(
    () => enabled.call('tool3'),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );

  const disabled = box.disable(['tool3']);
  assert.ok(disabled instanceof Toolbox);
  assert.deepEqual(disabled.list().map(t => t.name), ['tool1', 'tool2']);
  assert.equal(disabled.has('tool3'), false);

  // Original Toolbox was NOT mutated.
  assert.deepEqual(box.list().map(t => t.name), ['tool1', 'tool2', 'tool3']);

  // Fail fast on unknown names or empty enable().
  assert.throws(
    () => box.enable(['nonexistent']),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
  assert.throws(
    () => box.disable(['nonexistent']),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
  assert.throws(
    () => box.enable([]),
    error => error instanceof DjinnError && error.code === 'INVALID_TOOL_SCOPE' && error.statusCode === 400,
  );
});

test('Mcp rejects direct construction, invalid config, and discovery errors', async () => {
  assert.throws(
    () => new Mcp(),
    error => error instanceof DjinnError && error.code === 'INVALID_MCP' && error.statusCode === 400,
  );
  assert.throws(
    () => new Tool(),
    error => error instanceof DjinnError && error.code === 'INVALID_MCP_TOOL' && error.statusCode === 400,
  );

  const invalidConfigs = [
    null,
    { url: '' },
    { url: 'stdio://local' },
    { url: 'https://user:pass@mcp.example.com' },
    { url: 'https://mcp.example.com', apiKey: '   ' },
    { url: 'https://mcp.example.com', timeoutMs: 0 },
    { url: 'https://mcp.example.com', headers: { 'X-Num': 123 } },
    { url: 'https://mcp.example.com', prefix: 'bad prefix!' },
  ];

  for (const config of invalidConfigs) {
    await assert.rejects(
      () => Mcp.provide(config),
      error => error instanceof DjinnError && error.code === 'INVALID_MCP' && error.statusCode === 400,
    );
  }

  await assert.rejects(
    () => Mcp.provide({ url: 'https://mcp.example.com/rpc', fetch: async () => new Response('down', { status: 503 }) }),
    error => error instanceof DjinnError && error.code === 'MCP_DISCOVERY_FAILED' && error.statusCode === 503,
  );
  await assert.rejects(
    () => Mcp.provide({ url: 'https://mcp.example.com/rpc', fetch: async () => Response.json({ jsonrpc: '2.0', id: '1', error: { code: -32601, message: 'Method not found' } }) }),
    error => error instanceof DjinnError && error.code === 'MCP_DISCOVERY_FAILED' && error.statusCode === 502,
  );
  await assert.rejects(
    () => Mcp.provide({ url: 'https://mcp.example.com/rpc', fetch: async () => listResponse([{ name: 'dup' }, { name: 'dup' }]) }),
    error => error instanceof DjinnError && error.code === 'MCP_TOOL_EXISTS' && error.statusCode === 409,
  );
});

test('Mcp supports Streamable HTTP (Accept: application/json, text/event-stream, SSE responses, initialize handshake, and mcp-session-id)', async () => {
  const seen = [];
  const sse = (payload, headers = {}) => new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', ...headers },
  });

  const mcp = await Mcp.provide({
    url: 'https://streamable.mcp.example/mcp',
    fetch: async (_url, init) => {
      if (init.method === 'DELETE') {
        seen.push({ method: 'DELETE', sessionId: init.headers.get('mcp-session-id') });
        return new Response(null, { status: 204 });
      }
      const accept = init.headers.get('Accept');
      assert.equal(accept, 'application/json, text/event-stream');
      const body = JSON.parse(init.body);
      seen.push({ method: body.method, sessionId: init.headers.get('mcp-session-id') });

      if (body.method === 'tools/list' && !init.headers.get('mcp-session-id')) {
        return new Response('Session required', { status: 400 });
      }
      if (body.method === 'initialize') {
        return sse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }, { 'mcp-session-id': 'sess-42' });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return sse({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ask_question', description: 'Ask a repo question' }] } });
      }
      if (body.method === 'tools/call') {
        return sse({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'Express uses middleware.' }] } });
      }
      throw new Error(`Unexpected method ${body.method}`);
    },
  });

  assert.equal(mcp.has('ask_question'), true);
  const callRes = await mcp.call('ask_question', {});
  assert.deepEqual(callRes, { ok: true, value: { content: [{ type: 'text', text: 'Express uses middleware.' }] } });
  await mcp.close();
  await mcp.close(); // idempotent
  assert.deepEqual(seen, [
    { method: 'tools/list', sessionId: null },
    { method: 'initialize', sessionId: null },
    { method: 'notifications/initialized', sessionId: 'sess-42' },
    { method: 'tools/list', sessionId: 'sess-42' },
    { method: 'tools/call', sessionId: 'sess-42' },
    { method: 'DELETE', sessionId: 'sess-42' },
  ]);
});

test('Mcp.provide negotiates MCP-Protocol-Version 2025-06-18 and sends header on post-initialize requests', async () => {
  const seen = [];
  let advertisedVersion = null;

  const mcp = await Mcp.provide({
    url: 'https://mcp.example.com/v2',
    fetch: async (_url, init) => {
      const protocolHeader = init.headers.get('MCP-Protocol-Version');
      if (init.method === 'DELETE') {
        seen.push({ method: 'DELETE', protocolHeader });
        return new Response(null, { status: 204 });
      }
      const body = JSON.parse(init.body);
      seen.push({ method: body.method, protocolHeader });
      if (body.method === 'tools/list' && !init.headers.get('mcp-session-id')) {
        return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'Server not initialized' } }, { status: 400 });
      }
      if (body.method === 'initialize') {
        advertisedVersion = body.params?.protocolVersion ?? null;
        return Response.json(
          { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } },
          { headers: { 'mcp-session-id': 'sess-2025' } },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', description: 'Ping' }] } });
      }
      if (body.method === 'tools/call') {
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong' }] } });
      }
      throw new Error(`Unexpected method ${body.method}`);
    },
  });

  assert.equal(advertisedVersion, '2025-06-18');
  const res = await mcp.call('ping', {});
  assert.equal(res.ok, true);
  await mcp.close();

  assert.deepEqual(seen, [
    { method: 'tools/list', protocolHeader: null },
    { method: 'initialize', protocolHeader: null },
    { method: 'notifications/initialized', protocolHeader: '2025-06-18' },
    { method: 'tools/list', protocolHeader: '2025-06-18' },
    { method: 'tools/call', protocolHeader: '2025-06-18' },
    { method: 'DELETE', protocolHeader: '2025-06-18' },
  ]);
});
