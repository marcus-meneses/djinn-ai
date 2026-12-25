import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeTool, Dispatcher, DispatcherTool, Toolbox, redactValue, selectFields } from '../dist/index.js';
import { DjinnError, MemoryStore, RamStoreAdapter } from '@djinn-ai/core';

test('Dispatcher hydrates vault, memory, resolved, and typed args placeholders safely and hides internals from tool schema', async () => {
  const memoryStore = new MemoryStore(new RamStoreAdapter());
  await memoryStore.set('user-42', 'accountId', 'acct_987');

  const captured = [];
  const dispatcher = new Dispatcher({
    baseURL: 'https://api.bank.test/v1',
    headers: {
      authorization: 'Bearer {{vault.apiToken}}',
      'x-account': '{{memory.accountId}}',
    },
    vault: { apiToken: 'sk_live_super_secret' },
    memory: { store: memoryStore, id: 'user-42' },
    fetch: async (url, init) => {
      captured.push({
        url: String(url),
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        body: init.body ? JSON.parse(init.body) : undefined,
      });
      return Response.json({
        id: 'inv_123',
        amount: 250,
        status: 'paid',
        customer: { name: 'Alice', cpf: '123.456.789-00' },
        access_token: 'leaked_upstream_token',
        internalSecret: 'never-expose',
      });
    },
  });

  const createPayment = new DispatcherTool(dispatcher, {
    name: 'create_payment',
    description: 'Create a payment for an invoice.',
    inputSchema: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string' },
        amount: { type: 'number' },
      },
      required: ['invoiceId', 'amount'],
      additionalProperties: false,
    },
    resolve: () => ({ idempotencyKey: 'idem_001' }),
    request: {
      method: 'POST',
      path: '/accounts/{{memory.accountId}}/invoices/{{args.invoiceId}}/pay',
      query: { ref: 'inv:{{args.invoiceId}}' },
      headers: { 'idempotency-key': '{{resolved.idempotencyKey}}' },
      body: {
        amount: '{{args.amount}}',
        note: 'Paying invoice {{args.invoiceId}}',
        account: '{{memory.accountId}}',
      },
    },
    select: ['id', 'amount', 'status', 'customer.name', 'access_token'],
  });

  assert.ok(createPayment instanceof DispatcherTool);
  assert.ok(createPayment instanceof CodeTool);
  // Tool schema exposed to the LLM must NOT leak baseURL, headers, vault, memory, or select
  assert.deepEqual(createPayment.describe(), {
    name: 'create_payment',
    description: 'Create a payment for an invoice.',
    inputSchema: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string' },
        amount: { type: 'number' },
      },
      required: ['invoiceId', 'amount'],
      additionalProperties: false,
    },
  });

  const res = await createPayment.call({ invoiceId: 'inv_123', amount: 250 });
  assert.equal(res.ok, true);

  // Verify outbound request was safely hydrated with native JSON types preserved
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, 'https://api.bank.test/v1/accounts/acct_987/invoices/inv_123/pay?ref=inv%3Ainv_123');
  assert.equal(captured[0].method, 'POST');
  assert.equal(captured[0].headers['authorization'], 'Bearer sk_live_super_secret');
  assert.equal(captured[0].headers['x-account'], 'acct_987');
  assert.equal(captured[0].headers['idempotency-key'], 'idem_001');
  assert.deepEqual(captured[0].body, {
    amount: 250, // native number preserved!
    note: 'Paying invoice inv_123',
    account: 'acct_987',
  });

  // Verify select allowlist dropped internalSecret & cpf, and redactKeys still scrubbed access_token!
  assert.deepEqual(res.value, {
    id: 'inv_123',
    amount: 250,
    status: 'paid',
    customer: { name: 'Alice' },
    access_token: '[REDACTED]',
  });
});

test('Dispatcher fails fast at registration on unknown args, missing vault key, missing memory binding, or missing resolve hook', () => {
  const dispatcher = new Dispatcher({
    baseURL: 'https://api.example.test',
    vault: { present: 'ok' },
    fetch: async () => Response.json({}),
  });

  // Typo in {{args.*}} caught at startup
  assert.throws(
    () => new DispatcherTool(dispatcher, {
      name: 'bad_arg',
      description: 'Bad arg ref',
      inputSchema: { type: 'object', properties: { invoiceId: { type: 'string' } } },
      request: { method: 'GET', path: '/invoices/{{args.invoceId}}' },
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_DISPATCHER_TOOL',
  );

  // Missing vault key caught at startup
  assert.throws(
    () => new DispatcherTool(dispatcher, {
      name: 'bad_vault',
      description: 'Missing vault key',
      inputSchema: { type: 'object', properties: {} },
      request: { method: 'GET', path: '/items', headers: { authorization: 'Bearer {{vault.missing}}' } },
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_DISPATCHER_TOOL',
  );

  // {{memory.*}} without memory binding caught at startup
  assert.throws(
    () => new DispatcherTool(dispatcher, {
      name: 'no_memory',
      description: 'Missing memory binding',
      inputSchema: { type: 'object', properties: {} },
      request: { method: 'GET', path: '/users/{{memory.userId}}' },
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_DISPATCHER_TOOL',
  );

  // {{resolved.*}} without resolve() hook caught at startup
  assert.throws(
    () => new DispatcherTool(dispatcher, {
      name: 'no_resolve',
      description: 'Missing resolve hook',
      inputSchema: { type: 'object', properties: {} },
      request: { method: 'GET', path: '/users/{{resolved.uid}}' },
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_DISPATCHER_TOOL',
  );

  // Protocol-relative path rejected
  assert.throws(
    () => new DispatcherTool(dispatcher, {
      name: 'bad_path',
      description: 'Protocol relative path',
      inputSchema: { type: 'object', properties: {} },
      request: { method: 'GET', path: '//evil.com/steal' },
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_DISPATCHER_TOOL',
  );
});

test('Dispatcher blocks path traversal, CRLF header injection, missing MemoryStore keys, and redirects (fail-closed)', async () => {
  const memoryStore = new MemoryStore(new RamStoreAdapter());
  let fetchCalled = 0;

  const dispatcher = new Dispatcher({
    baseURL: 'https://api.secure.test',
    memory: { store: memoryStore, id: 'user-1' },
    fetch: async () => {
      fetchCalled += 1;
      return new Response(null, { status: 302, headers: { location: 'https://evil.test/redirect' } });
    },
  });

  const getItem = new DispatcherTool(dispatcher, {
    name: 'get_item',
    description: 'Get item',
    inputSchema: {
      type: 'object',
      properties: { itemId: { type: 'string' }, tag: { type: 'string' } },
      required: ['itemId'],
    },
    request: {
      method: 'GET',
      path: '/items/{{args.itemId}}',
      headers: { 'x-tag': '{{args.tag}}' },
    },
  });

  // 1. Path traversal blocked before fetch()
  const traversal = await getItem.call({ itemId: '../admin', tag: 'ok' });
  assert.equal(traversal.ok, false);
  assert.equal(fetchCalled, 0);

  // 2. CRLF header injection blocked before fetch()
  const crlf = await getItem.call({ itemId: '123', tag: 'ok\r\nX-Injected: evil' });
  assert.equal(crlf.ok, false);
  assert.equal(fetchCalled, 0);

  // 3. Redirect blocked by default (allowRedirects: false)
  const redirect = await getItem.call({ itemId: '123', tag: 'ok' });
  assert.equal(redirect.ok, false);
  assert.equal(fetchCalled, 1);

  // 4. Missing MemoryStore key fails closed before fetch()
  const needsMem = new DispatcherTool(dispatcher, {
    name: 'needs_mem',
    description: 'Needs memory key',
    inputSchema: { type: 'object', properties: {} },
    request: { method: 'GET', path: '/users/{{memory.missingKey}}' },
  });
  const missingRes = await needsMem.call({});
  assert.equal(missingRes.ok, false);
  assert.equal(fetchCalled, 1);
});

test('Dispatcher transform() can stash sensitive returned fields into MemoryStore while redactKeys still protects the output', async () => {
  const memoryStore = new MemoryStore(new RamStoreAdapter());
  const dispatcher = new Dispatcher({
    baseURL: 'https://api.auth.test',
    redactKeys: ['sessionSecret'],
    fetch: async () => Response.json({
      userId: 'u_99',
      sessionSecret: 'raw_secret_xyz',
      displayName: 'Marcus',
    }),
  });

  const linkAccount = new DispatcherTool(dispatcher, {
    name: 'link_account',
    description: 'Link external account.',
    inputSchema: { type: 'object', properties: {} },
    request: { method: 'POST', path: '/link' },
    transform: async (raw) => {
      // Stash sensitive value in MemoryStore in trusted code
      await memoryStore.set('user-1', 'sessionSecret', raw.sessionSecret, ['auth']);
      return { linked: true, displayName: raw.displayName, sessionSecret: raw.sessionSecret };
    },
  });

  const pingTool = new CodeTool({
    name: 'ping',
    description: 'Regular CodeTool mixed in the same Toolbox.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ pong: true }),
  });

  const toolbox = new Toolbox([linkAccount, pingTool]);
  assert.equal(toolbox.has('link_account'), true);
  assert.equal(toolbox.has('ping'), true);
  const res = await toolbox.call('link_account', {});
  assert.equal(res.ok, true);
  // Even if transform accidentally echoed sessionSecret, redactKeys still scrubbed it!
  assert.deepEqual(res.value, {
    linked: true,
    displayName: 'Marcus',
    sessionSecret: '[REDACTED]',
  });
  // Meanwhile MemoryStore holds the raw unredacted value for future trusted calls
  const stored = await memoryStore.get('user-1', 'sessionSecret');
  assert.equal(stored.value, 'raw_secret_xyz');
});

test('selectFields and redactValue pure utilities handle nested objects and arrays', () => {
  const data = [
    { id: 1, user: { name: 'A', cpf: '111' }, apiKey: 'k1', extra: 'drop' },
    { id: 2, user: { name: 'B', cpf: '222' }, apiKey: 'k2', extra: 'drop' },
  ];
  const projected = selectFields(data, ['id', 'user.name', 'apiKey']);
  assert.deepEqual(projected, [
    { id: 1, user: { name: 'A' }, apiKey: 'k1' },
    { id: 2, user: { name: 'B' }, apiKey: 'k2' },
  ]);
  const redacted = redactValue(projected, ['api_key']);
  assert.deepEqual(redacted, [
    { id: 1, user: { name: 'A' }, apiKey: '[REDACTED]' },
    { id: 2, user: { name: 'B' }, apiKey: '[REDACTED]' },
  ]);

  // Also redacts keys inside JSON-encoded string payloads (e.g. MCP content[].text)
  const mcpPayload = {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ customerId: 'c-1', internalApiKey: 'sk_live_secret' }),
      },
      {
        type: 'text',
        text: JSON.stringify({ customerId: 'c-1', note: 'no secrets here' }),
      },
    ],
    structuredContent: { customerId: 'c-1', internalApiKey: 'sk_live_secret' },
  };
  const redactedMcp = redactValue(mcpPayload, ['internalApiKey']);
  assert.equal(JSON.stringify(redactedMcp).includes('sk_live_secret'), false);
  assert.deepEqual(JSON.parse(redactedMcp.content[0].text), {
    customerId: 'c-1',
    internalApiKey: '[REDACTED]',
  });
  // Unmatched JSON strings remain untouched
  assert.equal(redactedMcp.content[1].text, mcpPayload.content[1].text);
});
