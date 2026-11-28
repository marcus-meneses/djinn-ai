import test from 'node:test';
import assert from 'node:assert/strict';
import { DjinnError, LocalTool, Mcp, OpenAIModel, Toolbox } from '../dist/index.js';

test('Mcp.call and Tool.call send JSON-RPC tools/call with auth, validate args, and normalize errors and aborts', async () => {
  let capturedUrl = '';
  let capturedHeaders;
  let capturedBody;

  const callResponses = [
    () => Response.json({ jsonrpc: '2.0', id: '1', result: { tempC: 22 } }),
    () => Response.json({ jsonrpc: '2.0', id: '2', result: { tempC: 19 } }),
    () => new Response('upstream failure', { status: 503 }),
    () => Response.json({ jsonrpc: '2.0', id: '3', error: { code: -32000, message: 'boom' } }),
    () => Response.json({ jsonrpc: '2.0', id: '4', result: { isError: true, content: [{ type: 'text', text: 'City not found in registry' }] } }),
  ];

  const mcp = await Mcp.provide({
    url: 'https://mcp.example.com/rpc',
    apiKey: 'secret-token',
    headers: { 'X-Tenant': 'acme' },
    prefix: 'wx_',
    fetch: async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = init.headers;
      capturedBody = JSON.parse(init.body);
      if (capturedBody.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: 'list-1',
          result: {
            tools: [{
              name: 'get_weather',
              description: 'Get current weather',
              inputSchema: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city'],
                additionalProperties: false,
              },
            }],
          },
        });
      }
      return callResponses.shift()();
    },
  });

  // 1. Successful JSON-RPC call via mcp.call()
  const ok = await mcp.call('wx_get_weather', { city: 'Lisbon' });
  assert.deepEqual(ok, { ok: true, value: { tempC: 22 } });
  assert.equal(capturedUrl, 'https://mcp.example.com/rpc');
  assert.equal(capturedHeaders.get('Authorization'), 'Bearer secret-token');
  assert.equal(capturedHeaders.get('X-Tenant'), 'acme');
  assert.equal(capturedBody.jsonrpc, '2.0');
  assert.equal(capturedBody.method, 'tools/call');
  assert.deepEqual(capturedBody.params, { name: 'get_weather', arguments: { city: 'Lisbon' } });

  // 2. Inner Tool.call() delegates cleanly through owning Mcp
  const viaInner = await mcp.get('wx_get_weather').call({ city: 'Porto' });
  assert.deepEqual(viaInner, { ok: true, value: { tempC: 19 } });

  // 3. Invalid arguments throw DjinnError before HTTP
  await assert.rejects(
    () => mcp.call('wx_get_weather', { city: 123 }),
    (error) => error instanceof DjinnError && error.code === 'INVALID_TOOL_ARGUMENTS' && error.statusCode === 400,
  );

  // 4. HTTP 503 -> retryable MCP_HTTP_ERROR
  const httpErr = await mcp.call('wx_get_weather', { city: 'Lisbon' });
  assert.equal(httpErr.ok, false);
  assert.equal(httpErr.problem.code, 'MCP_HTTP_ERROR');
  assert.equal(httpErr.problem.retryable, true);

  // 5. JSON-RPC error -> MCP_RPC_ERROR
  const rpcErr = await mcp.call('wx_get_weather', { city: 'Lisbon' });
  assert.equal(rpcErr.ok, false);
  assert.equal(rpcErr.problem.code, 'MCP_RPC_ERROR');

  // 6. MCP isError -> MCP_TOOL_ERROR with surfaced domain detail
  const toolErr = await mcp.call('wx_get_weather', { city: 'Lisbon' });
  assert.equal(toolErr.ok, false);
  assert.equal(toolErr.problem.code, 'MCP_TOOL_ERROR');
  assert.match(toolErr.problem.message, /City not found in registry/);

  // 7. External AbortSignal -> TOOL_ABORTED
  const controller = new AbortController();
  controller.abort();
  const aborted = await mcp.call('wx_get_weather', { city: 'Lisbon' }, { signal: controller.signal });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.problem.code, 'TOOL_ABORTED');
});

test('LocalTool.call executes stdio process with JSON stdin/stdout, env, timeout, and AbortSignal', async () => {
  const localTools = new LocalTool()
    .register({
      name: 'echo_upper',
      description: 'Uppercase text from JSON stdin',
      command: process.execPath,
      args: ['-e', 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const i=JSON.parse(d);process.stdout.write(JSON.stringify({out:i.text.toUpperCase(),tag:process.env.TOOL_TAG}));});'],
      env: { TOOL_TAG: 'v1' },
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    })
    .register({
      name: 'fail_exit',
      description: 'Exit with non-zero code',
      command: process.execPath,
      args: ['-e', 'process.exit(2)'],
    })
    .register({
      name: 'slow_tool',
      description: 'Sleeps longer than timeout',
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10_000)'],
      timeoutMs: 60,
    });

  const ok = await localTools.call('echo_upper', { text: 'hello' });
  assert.deepEqual(ok, { ok: true, value: { out: 'HELLO', tag: 'v1' } });

  await assert.rejects(
    () => localTools.call('echo_upper', { wrong: true }),
    (error) => error instanceof DjinnError && error.code === 'INVALID_TOOL_ARGUMENTS',
  );

  const failed = await localTools.call('fail_exit');
  assert.equal(failed.ok, false);
  assert.equal(failed.problem.code, 'TOOL_EXECUTION_FAILED');

  const timedOut = await localTools.call('slow_tool');
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.problem.code, 'TOOL_TIMEOUT');
  assert.equal(timedOut.problem.retryable, true);

  const controller = new AbortController();
  const pending = localTools.call('slow_tool', {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 15);
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.problem.code, 'TOOL_ABORTED');
});

test('Toolbox.call dispatches transparently across scoped Mcp/LocalTool views and pairs with model.act()', async () => {
  const github = await Mcp.provide({
    url: 'https://github.mcp.example/rpc',
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: '1',
          result: {
            tools: [
              { name: 'get_issue', description: 'Get issue', inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'], additionalProperties: false } },
              { name: 'delete_repo', description: 'Delete repository' },
            ],
          },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: '2', result: { id: body.params.arguments.id, title: 'Bug' } });
    },
  });

  const stripe = await Mcp.provide({
    url: 'https://stripe.mcp.example/rpc',
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: '1',
          result: { tools: [{ name: 'get_balance', description: 'Get balance' }] },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: '2', result: { usd: 500 } });
    },
  });

  const localTools = new LocalTool()
    .register({
      name: 'add_nums',
      description: 'Add two numbers',
      command: process.execPath,
      args: ['-e', 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const {a,b}=JSON.parse(d);process.stdout.write(JSON.stringify({sum:a+b}));});'],
      inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false },
    })
    .register({
      name: 'dangerous_rm',
      description: 'Remove files',
      command: 'rm',
    });

  const toolbox = new Toolbox([
    github.enable(['get_issue']),
    localTools.disable(['dangerous_rm']),
    stripe,
  ]);

  assert.deepEqual(toolbox.list().map(t => t.name), ['get_issue', 'add_nums', 'get_balance']);
  assert.equal(toolbox.has('delete_repo'), false);
  assert.equal(toolbox.has('dangerous_rm'), false);

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json({
      choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'add_nums', arguments: '{"a":20,"b":22}' } }] } }],
    }),
  });

  const action = await model.act({ instructions: 'Compute the sum.', input: '20 + 22', toolbox });
  assert.equal(action.ok, true);
  assert.equal(action.value.type, 'tool');

  const toolResult = await toolbox.call(action.value.name, action.value.args);
  assert.deepEqual(toolResult, { ok: true, value: { sum: 42 } });

  const mcpResult = await toolbox.call('get_issue', { id: 7 });
  assert.deepEqual(mcpResult, { ok: true, value: { id: 7, title: 'Bug' } });

  const stripeResult = await toolbox.call('get_balance');
  assert.deepEqual(stripeResult, { ok: true, value: { usd: 500 } });

  await assert.rejects(
    () => toolbox.call('delete_repo', {}),
    (error) => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
  await assert.rejects(
    () => toolbox.call('dangerous_rm', {}),
    (error) => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
});
