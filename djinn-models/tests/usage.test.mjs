import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeTool, GeminiModel, OpenAIModel, Toolbox } from '../dist/index.js';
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

test('OpenAIModel surfaces usage on respond(), streaming respond(), and model.usage events', async () => {
  const seenPayloads = [];
  let call = 0;
  const model = new OpenAIModel({
    model: 'gpt-4o-mini',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenPayloads.push(JSON.parse(init.body));
      call++;
      if (call === 1) {
        return Response.json({
          choices: [{ message: { content: 'Hello!' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 30,
            total_tokens: 150,
            prompt_tokens_details: { cached_tokens: 40 },
          },
        });
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Streamed"}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":10,"total_tokens":90}}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });

  const events = [];
  model.on('model.usage', e => events.push(e));

  const res1 = await model.respond('Greet', 'hi');
  assert.equal(res1.ok, true);
  assert.equal(res1.value, 'Hello!');
  assert.equal(res1.usage.inputTokens, 120);
  assert.equal(res1.usage.outputTokens, 30);
  assert.equal(res1.usage.totalTokens, 150);
  assert.equal(res1.usage.cachedTokens, 40);
  assert.equal(typeof res1.usage.latencyMs, 'number');

  const deltas = [];
  const res2 = await model.respondStream('Greet', 'hi', d => deltas.push(d));
  assert.equal(res2.ok, true);
  assert.equal(res2.value, 'Streamed');
  assert.deepEqual(seenPayloads[1].stream_options, { include_usage: true });
  assert.equal(res2.usage.inputTokens, 80);
  assert.equal(res2.usage.outputTokens, 10);
  assert.equal(res2.usage.totalTokens, 90);
  assert.equal('cachedTokens' in res2.usage, false);

  assert.equal(events.length, 2);
  assert.equal(events[0].operation, 'respond');
  assert.equal(events[0].model, 'gpt-4o-mini');
  assert.equal(events[0].cachedTokens, 40);
  assert.equal(events[1].totalTokens, 90);
});

test('GeminiModel surfaces usageMetadata on JSON respond(), streaming act(), and model.usage events', async () => {
  let call = 0;
  const model = new GeminiModel({
    model: 'gemini-2.5-flash',
    baseURL: 'https://gemini.test/v1beta',
    rateLimit: false,
    fetch: async () => {
      call++;
      if (call === 1) {
        return Response.json({
          candidates: [{ content: { parts: [{ text: 'Gemini reply' }] }, finishReason: 'STOP' }],
          usageMetadata: {
            promptTokenCount: 200,
            candidatesTokenCount: 50,
            totalTokenCount: 250,
            cachedContentTokenCount: 100,
          },
        });
      }
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Answer"}]}}],"usageMetadata":{"promptTokenCount":60,"candidatesTokenCount":15,"totalTokenCount":75}}\n\n',
      ]);
    },
  });

  const events = [];
  model.on('model.usage', e => events.push(e));

  const res = await model.respond('Reply', 'ping');
  assert.equal(res.ok, true);
  assert.equal(res.usage.inputTokens, 200);
  assert.equal(res.usage.outputTokens, 50);
  assert.equal(res.usage.totalTokens, 250);
  assert.equal(res.usage.cachedTokens, 100);

  const toolbox = new Toolbox([new CodeTool({ name: 'noop', description: 'Noop', handler: () => 'ok' })]);
  const actRes = await model.act({
    instructions: 'Answer directly',
    input: 'hello',
    toolbox,
    onDelta: () => {},
  });
  assert.equal(actRes.ok, true);
  assert.equal(actRes.usage.totalTokens, 75);

  assert.equal(events.length, 2);
  assert.equal(events[0].operation, 'respond');
  assert.equal(events[1].operation, 'act');
});

test('DjinnLlm emits model.usage for intent, select, and step respond() via runtime.on()', async () => {
  let step = 0;
  const model = new OpenAIModel({
    model: 'gpt-route',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => {
      step++;
      if (step === 1) {
        return Response.json({
          choices: [{ message: { content: 'greet' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        });
      }
      if (step === 2) {
        return Response.json({
          choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_hi', arguments: '{}' } }] } }],
          usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 },
        });
      }
      return Response.json({
        choices: [{ message: { content: 'Hey there!' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 },
      });
    },
  });

  const flow = {
    id: 'hi',
    description: 'Greet',
    initial: 'say',
    steps: {
      say: {
        async onExecute({ model: m, input }) {
          const r = await m.respond('Say hi', input);
          return complete({ output: r.ok ? r.value : 'err' });
        },
      },
    },
  };

  const runtime = new DjinnLlm({
    flows: [flow],
    model,
    store: new FlowStore(new RamStoreAdapter()),
  });

  const usages = [];
  runtime.on('model.usage', e => usages.push(e));

  const out = await runtime.interact({ input: 'hello' });
  assert.equal(out.output, 'Hey there!');
  assert.deepEqual(
    usages.map(u => [u.operation, u.totalTokens]),
    [['intent', 12], ['select', 45], ['respond', 34]],
  );
});
