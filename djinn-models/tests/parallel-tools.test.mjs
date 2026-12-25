import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AnthropicModel,
  CodeTool,
  GeminiModel,
  OpenAIModel,
  Toolbox,
} from '../dist/index.js';

function createLookupToolbox() {
  const weather = new CodeTool({
    name: 'get_weather',
    description: 'Get weather',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
      additionalProperties: false,
    },
    handler: async ({ city }) => ({ city, temp: 22 }),
  });
  const stock = new CodeTool({
    name: 'get_stock',
    description: 'Get stock price',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { symbol: { type: 'string' } },
      required: ['symbol'],
      additionalProperties: false,
    },
    handler: async ({ symbol }) => ({ symbol, price: 100 }),
  });
  return new Toolbox([weather, stock]);
}

function sseResponse(events) {
  const encoder = new TextEncoder();
  const payload = events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

test('OpenAIModel supports allowParallelTools (JSON + SSE) and formats tool_batch messages', async () => {
  const seenRequests = [];
  const toolbox = createLookupToolbox();

  const model = new OpenAIModel({
    model: 'gpt-4o-mini',
    apiKey: 'test-key',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenRequests.push(body);
      if (body.stream) {
        return sseResponse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_s1', type: 'function', function: { name: 'get_weather', arguments: '{"city":' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"SP"}' } }, { index: 1, id: 'call_s2', type: 'function', function: { name: 'get_stock', arguments: '{"symbol":"DJN"}' } }] } }] },
        ]);
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Rio"}' } },
              { id: 'call_2', type: 'function', function: { name: 'get_stock', arguments: '{"symbol":"ACME"}' } },
            ],
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  // Default (allowParallelTools: false) rejects multi-tool response
  const rejected = await model.act({ instructions: 'Look up info', input: 'Rio and ACME', toolbox });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.problem.code, 'MODEL_TOOL_CALL_INVALID');
  assert.equal(seenRequests[0].parallel_tool_calls, false);

  // Opt-in JSON parallel batch
  const batch = await model.act({ instructions: 'Look up info', input: 'Rio and ACME', toolbox, allowParallelTools: true });
  assert.equal(batch.ok, true);
  assert.equal(batch.value.type, 'tool_batch');
  assert.deepEqual(batch.value.calls, [
    { name: 'get_weather', args: { city: 'Rio' }, callId: 'call_1' },
    { name: 'get_stock', args: { symbol: 'ACME' }, callId: 'call_2' },
  ]);
  assert.equal(seenRequests[1].parallel_tool_calls, true);

  // Opt-in SSE streaming parallel batch + tool_batch history serialization
  const streamed = await model.act({
    instructions: 'Look up info',
    input: 'SP and DJN',
    toolbox,
    allowParallelTools: true,
    messages: [
      { role: 'user', content: 'Rio and ACME' },
      {
        role: 'tool_batch',
        calls: [
          { tool: 'get_weather', args: { city: 'Rio' }, result: { temp: 30 }, callId: 'call_1' },
          { tool: 'get_stock', args: { symbol: 'ACME' }, result: { price: 42 }, callId: 'call_2' },
        ],
      },
    ],
    onDelta: () => {},
  });
  assert.equal(streamed.ok, true);
  assert.equal(streamed.value.type, 'tool_batch');
  assert.deepEqual(streamed.value.calls, [
    { name: 'get_weather', args: { city: 'SP' }, callId: 'call_s1' },
    { name: 'get_stock', args: { symbol: 'DJN' }, callId: 'call_s2' },
  ]);
  const wireMsgs = seenRequests[2].messages;
  assert.equal(wireMsgs[2].role, 'assistant');
  assert.equal(wireMsgs[2].tool_calls.length, 2);
  assert.equal(wireMsgs[3].role, 'tool');
  assert.equal(wireMsgs[3].tool_call_id, 'call_1');
  assert.equal(wireMsgs[4].role, 'tool');
  assert.equal(wireMsgs[4].tool_call_id, 'call_2');
});

test('AnthropicModel supports allowParallelTools (JSON + SSE) and formats tool_batch messages', async () => {
  const seenRequests = [];
  const toolbox = createLookupToolbox();

  const model = new AnthropicModel({
    model: 'claude-sonnet-4-20250514',
    apiKey: 'test-key',
    rateLimit: false,
    promptCache: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenRequests.push(body);
      if (body.stream) {
        return sseResponse([
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'get_weather' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":"SP"}' } },
          { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_2', name: 'get_stock' } },
          { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"symbol":"DJN"}' } },
        ]);
      }
      return new Response(JSON.stringify({
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'get_weather', input: { city: 'Rio' } },
          { type: 'tool_use', id: 'tu_b', name: 'get_stock', input: { symbol: 'ACME' } },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const rejected = await model.act({ instructions: 'Look up', input: 'hi', toolbox });
  assert.equal(rejected.ok, false);
  assert.equal(seenRequests[0].tool_choice.disable_parallel_tool_use, true);

  const batch = await model.act({ instructions: 'Look up', input: 'hi', toolbox, allowParallelTools: true });
  assert.equal(batch.ok, true);
  assert.equal(batch.value.type, 'tool_batch');
  assert.equal(batch.value.calls.length, 2);
  assert.equal('disable_parallel_tool_use' in seenRequests[1].tool_choice, false);

  const streamed = await model.act({
    instructions: 'Look up',
    input: 'hi',
    toolbox,
    allowParallelTools: true,
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'tool_batch',
        calls: [
          { tool: 'get_weather', args: { city: 'Rio' }, result: { temp: 30 }, callId: 'tu_a' },
          { tool: 'get_stock', args: { symbol: 'ACME' }, result: { price: 42 }, callId: 'tu_b' },
        ],
      },
    ],
    onDelta: () => {},
  });
  assert.equal(streamed.ok, true);
  assert.equal(streamed.value.type, 'tool_batch');
  assert.deepEqual(streamed.value.calls.map(c => c.callId), ['tu_1', 'tu_2']);
  // Verify Anthropic wire pairing: 1 assistant message with 2 tool_use blocks, 1 user message with 2 tool_result blocks
  const msgs = seenRequests[2].messages;
  assert.equal(msgs[1].role, 'assistant');
  assert.equal(msgs[1].content.length, 2);
  assert.equal(msgs[2].role, 'user');
  assert.equal(msgs[2].content.length, 2);
});

test('GeminiModel supports allowParallelTools (JSON + SSE) and formats tool_batch messages', async () => {
  const seenRequests = [];
  const toolbox = createLookupToolbox();

  const model = new GeminiModel({
    model: 'gemini-2.5-flash',
    apiKey: 'test-key',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenRequests.push(body);
      if (_url.includes('streamGenerateContent')) {
        return sseResponse([
          {
            candidates: [{
              content: {
                parts: [
                  { functionCall: { name: 'get_weather', args: { city: 'SP' } }, thoughtSignature: 'sig_1' },
                  { functionCall: { name: 'get_stock', args: { symbol: 'DJN' } }, thoughtSignature: 'sig_2' },
                ],
              },
            }],
          },
        ]);
      }
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [
              { functionCall: { name: 'get_weather', args: { city: 'Rio' } }, thoughtSignature: 'sig_a' },
              { functionCall: { name: 'get_stock', args: { symbol: 'ACME' } }, thoughtSignature: 'sig_b' },
            ],
          },
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const rejected = await model.act({ instructions: 'Look up', input: 'hi', toolbox });
  assert.equal(rejected.ok, false);

  const batch = await model.act({ instructions: 'Look up', input: 'hi', toolbox, allowParallelTools: true });
  assert.equal(batch.ok, true);
  assert.equal(batch.value.type, 'tool_batch');
  assert.deepEqual(batch.value.calls, [
    { name: 'get_weather', args: { city: 'Rio' }, thoughtSignature: 'sig_a' },
    { name: 'get_stock', args: { symbol: 'ACME' }, thoughtSignature: 'sig_b' },
  ]);

  const streamed = await model.act({
    instructions: 'Look up',
    input: 'hi',
    toolbox,
    allowParallelTools: true,
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'tool_batch',
        calls: [
          { tool: 'get_weather', args: { city: 'Rio' }, result: { temp: 30 }, thoughtSignature: 'sig_a' },
          { tool: 'get_stock', args: { symbol: 'ACME' }, result: { price: 42 }, thoughtSignature: 'sig_b' },
        ],
      },
    ],
    onDelta: () => {},
  });
  assert.equal(streamed.ok, true);
  assert.equal(streamed.value.type, 'tool_batch');
  assert.deepEqual(streamed.value.calls.map(c => c.thoughtSignature), ['sig_1', 'sig_2']);
  const contents = seenRequests[2].contents;
  assert.equal(contents[1].role, 'model');
  assert.equal(contents[1].parts.length, 2);
  assert.equal(contents[2].role, 'user');
  assert.equal(contents[2].parts.length, 2);
});
