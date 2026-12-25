import test from 'node:test';
import assert from 'node:assert/strict';
import { AnthropicModel, CodeTool, Toolbox } from '../dist/index.js';
import { DjinnLlm } from '@djinn-ai/flows/llm';
import { FlowStore, RamStoreAdapter, complete } from '@djinn-ai/core';

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

test('AnthropicModel sends x-api-key + anthropic-version, parses respond() text, usage, and refusals', async () => {
  const seen = [];
  let call = 0;
  const model = new AnthropicModel({
    model: 'claude-sonnet-4-20250514',
    apiKey: 'sk-ant-test-secret',
    baseURL: 'https://anthropic.test/v1',
    rateLimit: false,
    fetch: async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      call++;
      if (call === 1) {
        return Response.json({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'internal' },
            { type: 'text', text: 'Hello from Claude!' },
          ],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 150,
            output_tokens: 25,
            cache_read_input_tokens: 60,
          },
        });
      }
      return Response.json({
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        stop_reason: 'refusal',
      });
    },
  });

  const res = await model.respond('Greet the user', 'hi');
  assert.equal(res.ok, true);
  assert.equal(res.value, 'Hello from Claude!');
  assert.equal(res.usage.inputTokens, 150);
  assert.equal(res.usage.outputTokens, 25);
  assert.equal(res.usage.totalTokens, 175);
  assert.equal(res.usage.cachedTokens, 60);
  assert.equal(seen[0].url, 'https://anthropic.test/v1/messages');
  assert.equal(seen[0].headers.get('x-api-key'), 'sk-ant-test-secret');
  assert.equal(seen[0].headers.get('anthropic-version'), '2023-06-01');
  assert.equal(seen[0].body.max_tokens, 4096);

  const refused = await model.respond('Refuse this', 'bad');
  assert.equal(refused.ok, false);
  assert.equal(refused.problem.code, 'MODEL_REFUSED');
});

test('AnthropicModel streams SSE text deltas and merges split message_start + message_delta usage', async () => {
  const model = new AnthropicModel({
    model: 'claude-sonnet-4-20250514',
    baseURL: 'https://anthropic.test',
    rateLimit: false,
    fetch: async () => sseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s1","usage":{"input_tokens":110,"output_tokens":1,"cache_read_input_tokens":30}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi "}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"there!"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":14}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]),
  });

  const deltas = [];
  const usages = [];
  model.on('model.usage', u => usages.push(u));

  const res = await model.respondStream('Greet', 'hello', d => deltas.push(d));
  assert.equal(res.ok, true);
  assert.equal(res.value, 'Hi there!');
  assert.deepEqual(deltas, ['Hi ', 'there!']);
  assert.equal(res.usage.inputTokens, 110);
  assert.equal(res.usage.outputTokens, 14);
  assert.equal(res.usage.totalTokens, 124);
  assert.equal(res.usage.cachedTokens, 30);
  assert.equal(usages.length, 1);
  assert.equal(usages[0].totalTokens, 124);
});

test('AnthropicModel.act() supports JSON + SSE tool_use, multi-turn tool_result messages, and DjinnLlm routing', async () => {
  const seenBodies = [];
  const replies = [
    // 1. Streaming act() -> tool_use
    () => sseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":90,"output_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_01","name":"add","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":2,"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"b\\":3}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}\n\n',
    ]),
    // 2. JSON act() with multi-turn messages -> direct answer
    () => Response.json({
      content: [{ type: 'text', text: 'The sum is 5.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 130, output_tokens: 8 },
    }),
    // 3. DjinnLlm intent
    () => Response.json({
      content: [{ type: 'text', text: 'greet' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 20, output_tokens: 2 },
    }),
    // 4. DjinnLlm select
    () => Response.json({
      content: [{ type: 'tool_use', id: 'toolu_r1', name: 'select_hello', input: {} }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 50, output_tokens: 6 },
    }),
  ];

  const model = new AnthropicModel({
    model: 'claude-sonnet-4-20250514',
    baseURL: 'https://anthropic.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenBodies.push(JSON.parse(init.body));
      return replies.shift()();
    },
  });

  const toolbox = new Toolbox([
    new CodeTool({
      name: 'add',
      description: 'Add two numbers',
      inputSchema: {
        type: 'object',
        properties: { a: { type: 'number' }, b: { type: 'number' } },
        required: ['a', 'b'],
        additionalProperties: false,
      },
      handler: ({ a, b }) => a + b,
    }),
  ]);

  const act1 = await model.act({
    instructions: 'Use add tool.',
    input: '2 + 3',
    toolbox,
    onDelta: () => {},
  });
  assert.equal(act1.ok, true);
  assert.equal(act1.value.type, 'tool');
  assert.equal(act1.value.name, 'add');
  assert.deepEqual(act1.value.args, { a: 2, b: 3 });
  assert.equal(act1.value.callId, 'toolu_01');
  assert.equal(act1.usage.totalTokens, 108);

  const act2 = await model.act({
    instructions: 'Answer user.',
    input: '2 + 3',
    toolbox,
    messages: [
      { role: 'user', content: '2 + 3' },
      { role: 'tool', tool: 'add', args: { a: 2, b: 3 }, result: { ok: true, value: 5 }, callId: 'toolu_01' },
    ],
  });
  assert.equal(act2.ok, true);
  assert.equal(act2.value.type, 'answer');
  assert.equal(act2.value.content, 'The sum is 5.');
  assert.equal(seenBodies[1].messages[1].role, 'assistant');
  assert.equal(seenBodies[1].messages[1].content[0].type, 'tool_use');
  assert.equal(seenBodies[1].messages[1].content[0].id, 'toolu_01');
  assert.equal(seenBodies[1].messages[2].role, 'user');
  assert.equal(seenBodies[1].messages[2].content[0].type, 'tool_result');
  assert.equal(seenBodies[1].messages[2].content[0].tool_use_id, 'toolu_01');

  // Full DjinnLlm routing with AnthropicModel
  const runtime = new DjinnLlm({
    flows: [{
      id: 'hello',
      description: 'Say hello',
      initial: 'say',
      steps: { say: { onExecute: () => complete({ output: 'hi!' }) } },
    }],
    model,
    store: new FlowStore(new RamStoreAdapter()),
  });
  const result = await runtime.interact({ input: 'hello' });
  assert.equal(result.output, 'hi!');
});
