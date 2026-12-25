import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnLlm } from '../dist/llm/index.js';
import { GeminiModel, OpenAIModel } from '@djinn-ai/models';
import { FlowStore, complete } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

test('OpenAIModel.on("text.delta") streams SSE deltas during normal respond() and strips <think>', async () => {
  const seenPayloads = [];
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenPayloads.push(JSON.parse(init.body));
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"nk>secret thought</think>Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"!"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });

  const deltas = [];
  model.on('text.delta', e => deltas.push(e.text));

  const res = await model.respond('Greet the user', 'hi');
  assert.equal(res.ok, true);
  assert.equal(res.value, 'Hello world!');
  assert.deepEqual(deltas, ['Hello', ' world', '!']);
  assert.equal(seenPayloads[0].stream, true);
});

test('GeminiModel.on("text.delta") uses streamGenerateContent?alt=sse and ignores thought parts', async () => {
  const seenUrls = [];
  const model = new GeminiModel({
    model: 'gemini-2.5-flash',
    baseURL: 'https://gemini.test/v1beta',
    rateLimit: false,
    fetch: async url => {
      seenUrls.push(String(url));
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"internal"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"Hi "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"there!"}]}}]}\n\n',
      ]);
    },
  });

  const deltas = [];
  model.on('text.delta', e => deltas.push(e.text));

  const res = await model.respond('Greet', 'hi');
  assert.equal(res.ok, true);
  assert.equal(res.value, 'Hi there!');
  assert.deepEqual(deltas, ['Hi ', 'there!']);
  assert.match(seenUrls[0], /:streamGenerateContent\?alt=sse$/);
});

test('OpenAIModel streaming handles refusal chunk and JSON fallback cleanly', async () => {
  const refusalModel = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => sseResponse([
      'data: {"choices":[{"delta":{"refusal":"Cannot comply"}}]}\n\n',
    ]),
  });
  refusalModel.on('text.delta', () => {});
  const refused = await refusalModel.respond('Do bad', 'x');
  assert.equal(refused.ok, false);
  assert.equal(refused.problem.code, 'MODEL_REFUSED');

  const jsonFallbackModel = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json({ choices: [{ message: { content: 'Plain JSON reply' } }] }),
  });
  const deltas = [];
  jsonFallbackModel.on('text.delta', e => deltas.push(e.text));
  const fallback = await jsonFallbackModel.respond('Reply', 'x');
  assert.equal(fallback.ok, true);
  assert.equal(fallback.value, 'Plain JSON reply');
  assert.deepEqual(deltas, ['Plain JSON reply']);
});

test('DjinnLlm.on() automatically streams text.delta and workflow events during normal interact()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-llm-stream-'));
  try {
    const model = new OpenAIModel({
      model: 'gpt-test',
      baseURL: 'https://openai.test/v1',
      rateLimit: false,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.stream === true) {
          return sseResponse([
            'data: {"choices":[{"delta":{"content":"Order "}}]}\n\n',
            'data: {"choices":[{"delta":{"content":"confirmed."}}]}\n\n',
            'data: [DONE]\n\n',
          ]);
        }
        if (body.tools) {
          return Response.json({
            choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_order', arguments: '{}' } }] } }],
          });
        }
        return Response.json({ choices: [{ message: { content: 'place order' } }] });
      },
    });

    const flow = {
      id: 'order',
      description: 'Place an order',
      initial: 'reply',
      steps: {
        reply: {
          async onExecute(context) {
            const reply = await context.model.respond('Confirm the order.', context.input);
            assert.equal(reply.ok, true);
            return complete({ output: reply.value });
          },
          onUndo() {},
        },
      },
    };

    const runtime = new DjinnLlm({ flows: [flow], model, store: new FlowStore(new FileStoreAdapter(dir)) });
    const events = [];
    const deltas = [];
    runtime.on('*', event => events.push(event.type));
    runtime.on('text.delta', event => deltas.push(event.text));

    const result = await runtime.interact({ input: 'Order a coffee' });

    assert.equal(result.status, 'completed');
    assert.equal(result.output, 'Order confirmed.');
    assert.deepEqual(events, ['flow.selected', 'step.start', 'text.delta', 'text.delta', 'step.end']);
    assert.deepEqual(deltas, ['Order ', 'confirmed.']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('OpenAIModel.act streams real SSE tool call fragments and real SSE answer deltas', async () => {
  const { CodeTool, Toolbox } = await import('@djinn-ai/models');
  const toolbox = new Toolbox([
    new CodeTool({
      name: 'lookup',
      description: 'Lookup item',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      handler: ({ id }) => ({ id }),
    }),
  ]);

  let call = 0;
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.stream, true);
      call++;
      if (call === 1) {
        return sseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"type":"function","function":{"name":"lookup","arguments":"{\\"id\\":"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"42\\"}"}}]}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Item "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"42 "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"found."}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });

  const deltas = [];
  model.on('text.delta', e => deltas.push(e.text));

  const turn1 = await model.act({ instructions: 'Use lookup.', input: 'find 42', toolbox });
  assert.equal(turn1.ok, true);
  assert.deepEqual(turn1.value, { type: 'tool', name: 'lookup', args: { id: '42' } });
  assert.deepEqual(deltas, []);

  const turn2 = await model.act({ instructions: 'Answer.', input: 'done', toolbox });
  assert.equal(turn2.ok, true);
  assert.deepEqual(turn2.value, { type: 'answer', content: 'Item 42 found.' });
  assert.deepEqual(deltas, ['Item ', '42 ', 'found.']);
});

test('GeminiModel.act streams real SSE tool calls and real SSE answer deltas', async () => {
  const { CodeTool, Toolbox } = await import('@djinn-ai/models');
  const toolbox = new Toolbox([
    new CodeTool({
      name: 'lookup',
      description: 'Lookup item',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      handler: ({ id }) => ({ id }),
    }),
  ]);

  let call = 0;
  const model = new GeminiModel({
    model: 'gemini-2.5-flash',
    baseURL: 'https://gemini.test/v1beta',
    rateLimit: false,
    fetch: async url => {
      assert.match(String(url), /:streamGenerateContent\?alt=sse$/);
      call++;
      if (call === 1) {
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"lookup","args":{"id":"99"}}}]}}]}\n\n',
        ]);
      }
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"thinking"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"Found "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"99."}]}}]}\n\n',
      ]);
    },
  });

  const deltas = [];
  model.on('text.delta', e => deltas.push(e.text));

  const turn1 = await model.act({ instructions: 'Use lookup.', input: 'find 99', toolbox });
  assert.equal(turn1.ok, true);
  assert.deepEqual(turn1.value, { type: 'tool', name: 'lookup', args: { id: '99' } });
  assert.deepEqual(deltas, []);

  const turn2 = await model.act({ instructions: 'Answer.', input: 'done', toolbox });
  assert.equal(turn2.ok, true);
  assert.deepEqual(turn2.value, { type: 'answer', content: 'Found 99.' });
  assert.deepEqual(deltas, ['Found ', '99.']);
});
