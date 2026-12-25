import test from 'node:test';
import assert from 'node:assert/strict';
import { AnthropicModel, CodeTool, GeminiModel, OpenAIModel, Toolbox } from '@djinn-ai/models';
import { DjinnLlm, Step } from '../dist/llm/index.js';
import { complete } from '@djinn-ai/core';

const pingTool = new CodeTool({
  name: 'ping',
  description: 'Ping',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: () => ({ ok: true }),
});

test('Prompt caching: turn 1 string input is unquoted and AnthropicModel attaches ephemeral cache_control by default', async () => {
  const openaiBodies = [];
  const openai = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      openaiBodies.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: 'hi' } }] });
    },
  });
  await openai.act({ instructions: 'Help.', input: 'hello', toolbox: new Toolbox([pingTool]) });
  assert.equal(openaiBodies[0].messages[1].content, 'hello');

  const anthropicBodies = [];
  const anthropic = new AnthropicModel({
    model: 'claude-test',
    baseURL: 'https://anthropic.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      anthropicBodies.push(JSON.parse(init.body));
      return Response.json({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' });
    },
  });
  await anthropic.act({ instructions: 'Help.', input: 'hello', toolbox: new Toolbox([pingTool]) });
  const body = anthropicBodies[0];
  assert.deepEqual(body.system, [{ type: 'text', text: 'Help.', cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(body.tools[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(body.messages[0].content[0], { type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } });

  // Opt-out via promptCache: false
  const noCacheBodies = [];
  const noCache = new AnthropicModel({
    model: 'claude-test',
    baseURL: 'https://anthropic.test/v1',
    rateLimit: false,
    promptCache: false,
    fetch: async (_url, init) => {
      noCacheBodies.push(JSON.parse(init.body));
      return Response.json({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' });
    },
  });
  await noCache.act({ instructions: 'Help.', input: 'hello', toolbox: new Toolbox([pingTool]) });
  assert.equal(noCacheBodies[0].system, 'Help.');
  assert.equal(noCacheBodies[0].tools[0].cache_control, undefined);
  assert.equal(noCacheBodies[0].messages[0].content[0].cache_control, undefined);
});

test('maxInputBytes fails pre-flight with MODEL_INPUT_TOO_LARGE (413) before fetch() is called', async () => {
  let fetchCalls = 0;
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    maxInputBytes: 50,
    fetch: async () => {
      fetchCalls += 1;
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    },
  });
  const res = await model.respond('Respond.', 'x'.repeat(200));
  assert.equal(res.ok, false);
  assert.equal(res.problem.code, 'MODEL_INPUT_TOO_LARGE');
  assert.equal(res.problem.statusCode, 413);
  assert.equal(res.problem.retryable, false);
  assert.equal(fetchCalls, 0);
});

test('maxOutputTokens maps cleanly across OpenAI, Gemini, and Anthropic and DjinnLlm overrides without mutating model', async () => {
  const openaiBodies = [];
  const openai = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    maxOutputTokens: 1000,
    fetch: async (_url, init) => {
      openaiBodies.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    },
  });
  await openai.respond('Say hi.', 'hi');
  assert.equal(openaiBodies[0].max_tokens, 1000);

  class RespondStep extends Step {
    id = 'respond';
    async onExecute(ctx) {
      const r = await ctx.model.respond('Reply.', ctx.input);
      return complete({ output: r.ok ? r.value : r.problem.code });
    }
  }
  const flow = { id: 'reply', description: 'Reply', initial: 'respond', steps: { respond: new RespondStep() } };
  const djinn = new DjinnLlm({ flows: [flow], model: openai, maxOutputTokens: 300 });

  await djinn.execute({ flow: 'reply', input: 'hi' });
  assert.equal(openaiBodies[1].max_tokens, 300);

  await djinn.execute({ flow: 'reply', input: 'hi', maxOutputTokens: 120 });
  assert.equal(openaiBodies[2].max_tokens, 120);

  // Shared model instance was NOT mutated
  await openai.respond('Say hi.', 'hi');
  assert.equal(openaiBodies[3].max_tokens, 1000);

  // Gemini maxOutputTokens
  const geminiBodies = [];
  const gemini = new GeminiModel({
    model: 'gemini-test',
    baseURL: 'https://gemini.test/v1beta',
    rateLimit: false,
    maxOutputTokens: 256,
    fetch: async (_url, init) => {
      geminiBodies.push(JSON.parse(init.body));
      return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    },
  });
  await gemini.act({ instructions: 'Help.', input: 'hi', toolbox: new Toolbox([pingTool]) });
  assert.equal(geminiBodies[0].generationConfig.maxOutputTokens, 256);

  // Anthropic max_tokens override (above and below 4096)
  const anthropicBodies = [];
  const anthropic = new AnthropicModel({
    model: 'claude-test',
    baseURL: 'https://anthropic.test/v1',
    rateLimit: false,
    maxOutputTokens: 8192,
    fetch: async (_url, init) => {
      anthropicBodies.push(JSON.parse(init.body));
      return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    },
  });
  await anthropic.act({ instructions: 'Help.', input: 'hi', toolbox: new Toolbox([pingTool]) });
  assert.equal(anthropicBodies[0].max_tokens, 8192);
});
