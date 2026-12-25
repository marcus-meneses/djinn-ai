import test from 'node:test';
import assert from 'node:assert/strict';
import { DjinnError } from '@djinn-ai/core';
import {
  createMcpAuthUrl,
  discoverMcpOAuth,
  exchangeMcpOAuthCode,
  Mcp,
  refreshMcpOAuthToken,
  registerMcpOAuthClient,
} from '../dist/index.js';

test('Mcp.provide supports async dynamic apiKey provider and rejects empty resolved tokens', async () => {
  let tokenCounter = 0;
  const seenAuth = [];

  const mcp = await Mcp.provide({
    url: 'https://mcp.example.com/rpc',
    apiKey: async () => `tok-${++tokenCounter}`,
    fetch: async (_url, init) => {
      seenAuth.push(init.headers.get('Authorization'));
      const body = JSON.parse(init.body);
      if (body.method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', description: 'Ping' }] } });
      }
      if (body.method === 'tools/call') {
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong' }] } });
      }
      throw new Error('Unexpected method');
    },
  });

  await mcp.call('ping', {});
  assert.deepEqual(seenAuth, ['Bearer tok-1', 'Bearer tok-2']);

  await assert.rejects(
    () => Mcp.provide({
      url: 'https://mcp.example.com/rpc',
      apiKey: () => '',
      fetch: async () => Response.json({}),
    }),
    err => err instanceof DjinnError && err.code === 'MCP_AUTH_ERROR' && err.statusCode === 401,
  );
});

test('MCP OAuth 2.1 helpers discover metadata, register client, build PKCE URL, exchange, and refresh tokens', async () => {
  const fetcher = async (url, init) => {
    const href = String(url);
    if (href === 'https://mcp.example.com/mcp') {
      return new Response(null, {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
        },
      });
    }
    if (href === 'https://mcp.example.com/.well-known/oauth-protected-resource') {
      return Response.json({
        resource: 'https://mcp.example.com/mcp',
        authorization_servers: ['https://auth.example.com'],
        scopes_supported: ['read', 'write'],
      });
    }
    if (href === 'https://auth.example.com/.well-known/oauth-authorization-server') {
      return Response.json({
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        registration_endpoint: 'https://auth.example.com/register',
      });
    }
    if (href === 'https://auth.example.com/register') {
      const body = JSON.parse(init.body);
      assert.equal(body.client_name, 'djinn-test');
      return Response.json({ client_id: 'dyn-client-1', redirect_uris: body.redirect_uris });
    }
    if (href === 'https://auth.example.com/token') {
      const params = new URLSearchParams(init.body);
      if (params.get('grant_type') === 'authorization_code') {
        assert.equal(params.get('code'), 'code-123');
        assert.equal(params.get('resource'), 'https://mcp.example.com/mcp');
        assert.ok(params.get('code_verifier'));
        return Response.json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 });
      }
      if (params.get('grant_type') === 'refresh_token') {
        assert.equal(params.get('refresh_token'), 'refresh-1');
        return Response.json({ access_token: 'access-2', expires_in: 3600 });
      }
    }
    return new Response(null, { status: 404 });
  };

  const meta = await discoverMcpOAuth('https://mcp.example.com/mcp', { fetch: fetcher });
  assert.equal(meta.authorizationServer, 'https://auth.example.com');
  assert.equal(meta.authorizationEndpoint, 'https://auth.example.com/authorize');
  assert.equal(meta.tokenEndpoint, 'https://auth.example.com/token');
  assert.equal(meta.registrationEndpoint, 'https://auth.example.com/register');
  assert.deepEqual(meta.scopesSupported, ['read', 'write']);

  const reg = await registerMcpOAuthClient(meta.registrationEndpoint, {
    clientName: 'djinn-test',
    redirectUris: ['http://localhost:3334/cb'],
    fetch: fetcher,
  });
  assert.equal(reg.clientId, 'dyn-client-1');

  const auth = createMcpAuthUrl({
    authorizationEndpoint: meta.authorizationEndpoint,
    clientId: reg.clientId,
    redirectUri: 'http://localhost:3334/cb',
    resource: meta.resource,
    scope: 'read',
  });
  const parsed = new URL(auth.url);
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsed.searchParams.get('resource'), 'https://mcp.example.com/mcp');
  assert.equal(parsed.searchParams.get('state'), auth.state);

  const tokens = await exchangeMcpOAuthCode({
    tokenEndpoint: meta.tokenEndpoint,
    clientId: reg.clientId,
    code: 'code-123',
    redirectUri: 'http://localhost:3334/cb',
    codeVerifier: auth.codeVerifier,
    resource: meta.resource,
    fetch: fetcher,
  });
  assert.equal(tokens.accessToken, 'access-1');
  assert.equal(tokens.refreshToken, 'refresh-1');
  assert.ok(typeof tokens.expiresAt === 'number');

  const refreshed = await refreshMcpOAuthToken({
    tokenEndpoint: meta.tokenEndpoint,
    clientId: reg.clientId,
    refreshToken: tokens.refreshToken,
    resource: meta.resource,
    fetch: fetcher,
  });
  assert.equal(refreshed.accessToken, 'access-2');
});
