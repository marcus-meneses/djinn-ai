import test from 'node:test';
import assert from 'node:assert/strict';
import { DjinnError, getLocals } from '@djinn-ai/core';
import { CodeTool, Toolbox } from '@djinn-ai/models';
import { McpServer } from '../dist/index.js';

function createTools() {
  const readTool = new CodeTool({
    name: 'read_item',
    description: 'Read item',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ userId: String(getLocals().userId ?? ''), reqId: String(getLocals().reqId ?? '') }),
  });
  const deleteTool = new CodeTool({
    name: 'delete_item',
    description: 'Delete item',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ deleted: true }),
  });
  return new Toolbox([readTool, deleteTool]);
}

test('McpServer requires authorize when oauth is configured and allows authorize without oauth', () => {
  assert.throws(
    () => new McpServer({
      toolbox: createTools(),
      oauth: {
        resource: 'https://mcp.myapp.com/mcp',
        authorizationServers: ['https://auth.myapp.com'],
      },
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_MCP_SERVER' && err.statusCode === 400,
  );

  // authorize without oauth remains allowed
  const custom = new McpServer({
    toolbox: createTools(),
    authorize: () => true,
  });
  assert.ok(custom instanceof McpServer);
});

test('McpServer serves RFC 9728 metadata, emits WWW-Authenticate on 401, and supports authorize locals + scoped toolbox', async () => {
  const baseToolbox = createTools();
  const server = new McpServer({
    toolbox: baseToolbox,
    cors: { origin: 'https://app.example.com' },
    oauth: {
      resource: 'https://mcp.myapp.com/mcp',
      authorizationServers: ['https://auth.myapp.com'],
      scopesSupported: ['read', 'write'],
    },
    authorize: (req, toolbox) => {
      const auth = req.headers['authorization'];
      if (auth === 'Bearer alice-token') {
        return {
          allow: true,
          locals: { userId: 'alice' },
          toolbox: toolbox.disable(['delete_item']),
        };
      }
      if (auth === 'Bearer admin-token') {
        return {
          allow: true,
          locals: { userId: 'admin' },
        };
      }
      return false;
    },
  });

  // 1. Metadata endpoint via handle()
  const meta = await server.handle({
    method: 'GET',
    path: '/.well-known/oauth-protected-resource',
    headers: {},
  });
  assert.equal(meta.status, 200);
  assert.deepEqual(meta.body, {
    resource: 'https://mcp.myapp.com/mcp',
    authorization_servers: ['https://auth.myapp.com'],
    bearer_methods_supported: ['header'],
    scopes_supported: ['read', 'write'],
  });
  assert.equal(meta.headers['access-control-expose-headers'], 'mcp-session-id, www-authenticate');

  // 2. Unauthorized -> 401 with WWW-Authenticate
  const unauth = await server.handle({
    method: 'POST',
    path: '/mcp',
    headers: {},
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(unauth.status, 401);
  assert.equal(
    unauth.headers['www-authenticate'],
    'Bearer resource_metadata="https://mcp.myapp.com/.well-known/oauth-protected-resource", scope="read write"',
  );

  // 3. Alice: only sees read_item, cannot call delete_item, authorize.locals overrides handle.locals
  const aliceList = await server.handle({
    method: 'POST',
    headers: { authorization: 'Bearer alice-token' },
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  });
  assert.deepEqual(aliceList.body.result.tools.map(t => t.name), ['read_item']);

  const aliceDelete = await server.handle({
    method: 'POST',
    headers: { authorization: 'Bearer alice-token' },
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'delete_item', arguments: {} } },
  });
  assert.equal(aliceDelete.body.error.code, -32602);

  const aliceRead = await server.handle({
    method: 'POST',
    headers: { authorization: 'Bearer alice-token' },
    locals: { userId: 'spoofed', reqId: 'req-99' },
    body: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_item', arguments: {} } },
  });
  assert.deepEqual(aliceRead.body.result.structuredContent, { userId: 'alice', reqId: 'req-99' });

  // 4. Admin: still sees both tools (baseToolbox was NOT mutated)
  const adminList = await server.handle({
    method: 'POST',
    headers: { authorization: 'Bearer admin-token' },
    body: { jsonrpc: '2.0', id: 5, method: 'tools/list' },
  });
  assert.deepEqual(adminList.body.result.tools.map(t => t.name), ['read_item', 'delete_item']);
  assert.deepEqual(baseToolbox.list().map(t => t.name), ['read_item', 'delete_item']);

  // 5. Dedicated oauthMetadataMiddleware()
  const mw = server.oauthMetadataMiddleware();
  let mwStatus = 0;
  let mwBody = '';
  mw({}, {
    writableEnded: false,
    headers: {},
    set statusCode(code) { mwStatus = code; },
    setHeader(k, v) { this.headers[k] = v; },
    hasHeader(k) { return k in this.headers; },
    end(chunk) { mwBody = String(chunk ?? ''); this.writableEnded = true; },
  });
  assert.equal(mwStatus, 200);
  assert.equal(JSON.parse(mwBody).resource, 'https://mcp.myapp.com/mcp');
});
