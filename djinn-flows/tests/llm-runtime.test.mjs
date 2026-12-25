import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnLlm } from '../dist/llm/index.js';
import { OpenAIModel, GeminiModel } from '@djinn-ai/models';
import { DjinnError, FlowStore, Logger } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';

test('DjinnLlm uses unified { flows, model, store, logger } with OpenAIModel and GeminiModel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-llm-unified-'));
  try {
    const events = [];
    class MemoryLogger extends Logger {
      write(entry) {
        events.push(entry.event);
      }
    }

    const flow = {
      id: 'greet',
      description: 'Greet the user',
      initial: 'say',
      steps: {
        say: {
          instructions: 'Reply politely.',
          async onExecute(context) {
            const res = await context.model.respond('Say hello', { input: context.input });
            return { type: 'complete', output: res.ok ? res.value : res.problem.message };
          },
          onUndo() {},
        },
      },
    };

    const openaiModel = new OpenAIModel({
      model: 'gpt-test',
      baseURL: 'https://openai.test/v1',
      apiKey: 'oa-secret',
      rateLimit: false,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.tools) {
          return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_greet', arguments: '{}' } }] } }] });
        }
        return Response.json({ choices: [{ message: { content: body.max_tokens === 512 ? 'greet' : 'Hello from OpenAI' } }] });
      },
    });

    const openaiRuntime = new DjinnLlm({
      flows: [flow],
      model: openaiModel,
      store: new FlowStore(new FileStoreAdapter(dir)),
      logger: new MemoryLogger(),
    });
    const res1 = await openaiRuntime.interact({ input: 'hi' });
    assert.equal(res1.status, 'completed');
    assert.equal(res1.output, 'Hello from OpenAI');
    assert.ok(events.includes('runtime.initialized'));

    let geminiUrl = '';
    let geminiKey = '';
    const geminiModel = new GeminiModel({
      model: 'gemini-2.5-flash',
      baseURL: 'https://gemini.test/v1beta',
      apiKey: 'gem-secret',
      rateLimit: false,
      fetch: async (url, init) => {
        geminiUrl = String(url);
        geminiKey = init.headers.get('x-goog-api-key');
        const body = JSON.parse(init.body);
        if (body.tools) {
          return Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: 'select_greet', args: {} } }] } }] });
        }
        const isIntent = body.generationConfig?.maxOutputTokens === 512;
        return Response.json({ candidates: [{ content: { parts: [{ text: isIntent ? 'greet' : 'Hello from Gemini' }] } }] });
      },
    });

    const geminiRuntime = new DjinnLlm({
      flows: [flow],
      model: geminiModel,
      store: new FlowStore(new FileStoreAdapter(dir)),
    });
    const res2 = await geminiRuntime.interact({ input: 'hi' });
    assert.equal(res2.status, 'completed');
    assert.equal(res2.output, 'Hello from Gemini');
    assert.equal(geminiUrl, 'https://gemini.test/v1beta/models/gemini-2.5-flash:generateContent');
    assert.equal(geminiKey, 'gem-secret');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Each LlmModel instance owns an isolated rate limiter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-llm-ratelimit-'));
  try {
    const flow = {
      id: 'ping',
      description: 'Ping',
      initial: 'run',
      steps: {
        run: {
          instructions: 'Return pong.',
          onExecute: () => ({ type: 'complete', output: 'pong' }),
          onUndo() {},
        },
      },
    };
    const mockFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.tools) {
        return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_ping', arguments: '{}' } }] } }] });
      }
      return Response.json({ choices: [{ message: { content: 'ping' } }] });
    };

    const modelA = new OpenAIModel({
      model: 'shared-name',
      baseURL: 'https://same.test/v1',
      rateLimit: { requestsPerMinute: 1, maxConcurrent: 1, maxWaitMs: 0 },
      fetch: async () => new Response('rate limited', { status: 429, headers: { 'Retry-After': '60' } }),
    });
    const modelB = new OpenAIModel({
      model: 'shared-name',
      baseURL: 'https://same.test/v1',
      rateLimit: { requestsPerMinute: 1000, maxConcurrent: 1, maxWaitMs: 0 },
      fetch: mockFetch,
    });

    const runtimeA = new DjinnLlm({ flows: [flow], model: modelA, store: new FlowStore(new FileStoreAdapter(dir)) });
    const runtimeB = new DjinnLlm({ flows: [flow], model: modelB, store: new FlowStore(new FileStoreAdapter(dir)) });

    // Trigger 429 cooldown on modelA.
    const failed = await runtimeA.interact({ input: 'ping' });
    assert.equal(failed.outcome, 'selection_failed');
    assert.equal(failed.error?.code, 'MODEL_RATE_LIMITED');

    // modelB must NOT be affected by modelA's cooldown even with the same endpoint & model name.
    const ok = await runtimeB.interact({ input: 'ping' });
    assert.equal(ok.outcome, 'executed');
    assert.equal(ok.output, 'pong');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DjinnLlm requires an LlmModel instance', () => {
  assert.throws(
    () => new DjinnLlm({ flows: [], model: {} }),
    (error) => error instanceof DjinnError && error.code === 'INVALID_MODEL',
  );
});
