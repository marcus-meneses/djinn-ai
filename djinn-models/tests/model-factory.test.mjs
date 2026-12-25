import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DjinnLlm } from '@djinn-ai/flows/llm';
import { GeminiModel, OpenAIModel } from '../dist/index.js';

function memoryStore() {
  const sessions = new Map();
  return {
    exclusive: async (_id, operation) => operation(),
    load: async id => structuredClone(sessions.get(id) ?? null),
    save: async session => { sessions.set(session.id, structuredClone(session)); },
  };
}

const geminiText = (text, finishReason = 'STOP') => Response.json({
  candidates: [{
    content: {
      role: 'model',
      parts: [
        { text: 'internal reasoning', thought: true },
        { text },
      ],
    },
    finishReason,
  }],
});

const geminiToolCall = (name, args = {}) => Response.json({
  candidates: [{
    content: {
      role: 'model',
      parts: [{ functionCall: { name, args } }],
    },
    finishReason: 'STOP',
  }],
});

test('gemini provider resolves v1beta generateContent endpoint, authenticates via x-goog-api-key, and completes routing and step respond', async () => {
  const requests = [];
  const entries = [];
  const schema = {
    type: 'object',
    properties: { guest: { type: 'string' } },
    required: ['guest'],
    additionalProperties: false,
  };
  const flows = [{
    id: 'reservation',
    description: 'Make a reservation.',
    initial: 'collect',
    steps: {
      collect: {
        instructions: 'Extract the guest name.',
        async onExecute({ model, input }) {
          const response = await model.respond('Return the guest name JSON.', input, schema);
          assert.equal(response.ok, true);
          return { type: 'complete', output: response.value.guest, result: response.value };
        },
        onUndo() {},
      },
    },
  }];

  const agent = new DjinnLlm({
    model: new GeminiModel({
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/',
      model: 'gemini-flash-latest',
      apiKey: 'gemini-secret-key',
      rateLimit: false,
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        requests.push({ url: String(url), headers: Object.fromEntries(init.headers), body });
        if (requests.length === 1) return geminiText('book reservation');
        if (requests.length === 2) return geminiToolCall('select_reservation');
        return geminiText('{"guest":"Ada"}');
      },
    }),
    flows,
    store: memoryStore(),
    logger: entry => { entries.push(entry); },
  });

  const result = await agent.interact({ input: 'Book for Ada' });
  assert.equal(result.outcome, 'executed');
  assert.equal(result.output, 'Ada');
  assert.equal(requests.length, 3);

  for (const req of requests) {
    assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent');
    assert.equal(req.headers['x-goog-api-key'], 'gemini-secret-key');
    assert.equal(req.headers.authorization, undefined);
  }

  assert.equal(requests[0].body.generationConfig.maxOutputTokens, 512);
  assert.match(requests[0].body.systemInstruction.parts[0].text, /Name the intent, not the words/);
  assert.equal(requests[1].body.toolConfig.functionCallingConfig.mode, 'ANY');
  assert.ok(requests[1].body.tools[0].functionDeclarations.some(fn => fn.name === 'select_reservation'));
  assert.match(requests[2].body.systemInstruction.parts[0].text, /Return only JSON matching this schema:/);

  const started = entries.filter(entry => entry.event === 'model.request.started');
  assert.equal(started.length, 3);
  assert.ok(!JSON.stringify(entries).includes('gemini-secret-key'));
});

test('gemini provider normalizes refusals, truncation, and tool call errors safely', async () => {
  const flows = [{
    id: 'main',
    description: 'Main flow.',
    initial: 'ask',
    steps: {
      ask: { instructions: 'Handle input.', onExecute: () => ({ type: 'complete', output: 'ok' }), onUndo() {} },
    },
  }];

  for (const [response, expectedCode] of [
    [() => Response.json({ promptFeedback: { blockReason: 'SAFETY' } }), 'MODEL_REFUSED'],
    [() => Response.json({ candidates: [{ finishReason: 'SAFETY', content: { role: 'model', parts: [] } }] }), 'MODEL_REFUSED'],
    [() => Response.json({ candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model' } }] }), 'MODEL_INTENT_INVALID'],
  ]) {
    const agent = new DjinnLlm({
      model: new GeminiModel({
        baseURL: 'https://generativelanguage.googleapis.com/v1beta/models',
        model: 'models/gemini-flash-latest',
        rateLimit: false,
        fetch: async () => response(),
      }),
      flows,
      store: memoryStore(),
    });
    const res = await agent.interact({ input: 'hello' });
    assert.equal(res.outcome, 'selection_failed');
    assert.equal(res.error.code, expectedCode);
  }
});

test('OpenAIModel routes with OpenAI-compatible endpoints and DjinnLlm rejects non-LlmModel inputs', async () => {
  const flows = [{
    id: 'main',
    description: 'Main flow.',
    initial: 'ask',
    steps: {
      ask: { instructions: 'Handle input.', onExecute: () => ({ type: 'complete', output: 'ok' }), onUndo() {} },
    },
  }];

  const agent = new DjinnLlm({
    model: new OpenAIModel({
      baseURL: 'https://fixture.invalid/v1',
      model: randomUUID(),
      rateLimit: false,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (!body.tools) return Response.json({ choices: [{ message: { content: 'greet' }, finish_reason: 'stop' }] });
        return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_main', arguments: '{}' } }] } }] });
      },
    }),
    flows,
    store: memoryStore(),
  });

  const res = await agent.interact({ input: 'hi' });
  assert.equal(res.outcome, 'executed');
  assert.equal(res.output, 'ok');

  assert.throws(() => new DjinnLlm({
    model: { baseURL: 'https://fixture.invalid/v1', model: 'test' },
    flows,
  }), error => error.code === 'INVALID_MODEL');
});

test('normalizes incomplete baseURLs and model prefixes/suffixes for both gemini and openai providers', async () => {
  const flows = [{
    id: 'main',
    description: 'Main flow.',
    initial: 'ask',
    steps: {
      ask: { instructions: 'Handle input.', onExecute: () => ({ type: 'complete', output: 'ok' }), onUndo() {} },
    },
  }];

  const geminiCases = [
    ['https://generativelanguage.googleapis.com', 'gemini-flash-latest'],
    ['https://generativelanguage.googleapis.com/', 'models/gemini-flash-latest'],
    ['https://generativelanguage.googleapis.com/v1beta', 'gemini-flash-latest:generateContent'],
    ['https://generativelanguage.googleapis.com/v1beta/', 'models/gemini-flash-latest:generateContent'],
    ['https://generativelanguage.googleapis.com/v1beta/models', 'gemini-flash-latest'],
    ['https://generativelanguage.googleapis.com/v1beta/models/', 'models/gemini-flash-latest'],
    ['https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest', 'gemini-flash-latest'],
    ['https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest/', 'gemini-flash-latest'],
    ['https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent', 'gemini-flash-latest'],
    ['https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent/', 'gemini-flash-latest'],
  ];

  for (const [baseURL, model] of geminiCases) {
    const urls = [];
    const agent = new DjinnLlm({
      model: new GeminiModel({
        baseURL,
        model,
        rateLimit: false,
        fetch: async url => {
          urls.push(String(url));
          return urls.length === 1 ? geminiText('greet') : geminiToolCall('select_main');
        },
      }),
      flows,
      store: memoryStore(),
    });
    const res = await agent.interact({ input: 'hi' });
    assert.equal(res.outcome, 'executed');
    assert.deepEqual(urls, [
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent',
    ]);
  }

  const openaiCases = [
    'https://fixture.invalid',
    'https://fixture.invalid/',
    'https://fixture.invalid/v1',
    'https://fixture.invalid/v1/',
    'https://fixture.invalid/v1/chat',
    'https://fixture.invalid/v1/chat/',
    'https://fixture.invalid/v1/chat/completions',
    'https://fixture.invalid/v1/chat/completions/',
  ];

  for (const baseURL of openaiCases) {
    const urls = [];
    const agent = new DjinnLlm({
      model: new OpenAIModel({
        baseURL,
        model: 'gpt-test',
        rateLimit: false,
        fetch: async (url, init) => {
          urls.push(String(url));
          const body = JSON.parse(init.body);
          if (!body.tools) return Response.json({ choices: [{ message: { content: 'greet' }, finish_reason: 'stop' }] });
          return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_main', arguments: '{}' } }] } }] });
        },
      }),
      flows,
      store: memoryStore(),
    });
    const res = await agent.interact({ input: 'hi' });
    assert.equal(res.outcome, 'executed');
    assert.deepEqual(urls, [
      'https://fixture.invalid/v1/chat/completions',
      'https://fixture.invalid/v1/chat/completions',
    ]);
  }
});
