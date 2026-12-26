import test from 'node:test';
import assert from 'node:assert/strict';
import { InteractionStore, RamStoreAdapter, sanitizeMediaValue } from '@djinn-ai/core';
import {
  AnthropicModel,
  CodeTool,
  GeminiModel,
  OpenAIModel,
  Toolbox,
} from '../dist/index.js';

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('Multimodal ContentPart[] maps cleanly across OpenAI, Anthropic, and Gemini respond() + act() including MCP image tool results', async () => {
  const parts = [
    { type: 'text', text: 'Inspect this receipt' },
    { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
    { type: 'file', mimeType: 'application/pdf', data: 'JVBERi0xLjQK', name: 'invoice.pdf' },
  ];

  const dummyTool = new CodeTool({
    name: 'screenshot',
    description: 'Take screenshot',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => ({ content: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 }] }),
  });
  const toolbox = new Toolbox([dummyTool]);

  const toolMessages = [
    { role: 'user', content: 'Take a screenshot' },
    {
      role: 'tool',
      tool: 'screenshot',
      args: {},
      callId: 'c1',
      result: { ok: true, result: { content: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 }] } },
    },
  ];

  // 1. OpenAI
  const openaiBodies = [];
  const openai = new OpenAIModel({
    model: 'gpt-4o-mini',
    apiKey: 'test',
    rateLimit: false,
    fetch: async (_u, init) => {
      openaiBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Looks good' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal((await openai.respond('Analyze', parts)).ok, true);
  assert.equal(openaiBodies[0].messages[1].content[1].type, 'image_url');
  assert.equal(openaiBodies[0].messages[1].content[2].type, 'file');

  assert.equal((await openai.act({ instructions: 'Use tools', input: 'go', toolbox, messages: toolMessages })).ok, true);
  // OpenAI places tool images into a follow-up user message
  const lastOpenAIMsg = openaiBodies[1].messages.at(-1);
  assert.equal(lastOpenAIMsg.role, 'user');
  assert.equal(lastOpenAIMsg.content[1].type, 'image_url');

  // 2. Anthropic
  const anthropicBodies = [];
  const anthropic = new AnthropicModel({
    model: 'claude-sonnet-4-20250514',
    apiKey: 'test',
    rateLimit: false,
    promptCache: false,
    fetch: async (_u, init) => {
      anthropicBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'Looks good' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal((await anthropic.respond('Analyze', parts)).ok, true);
  assert.equal(anthropicBodies[0].messages[0].content[1].type, 'image');
  assert.equal(anthropicBodies[0].messages[0].content[2].type, 'document');

  assert.equal((await anthropic.act({ instructions: 'Use tools', input: 'go', toolbox, messages: toolMessages })).ok, true);
  const anthropicToolResult = anthropicBodies[1].messages[2].content[0];
  assert.equal(anthropicToolResult.type, 'tool_result');
  assert.equal(anthropicToolResult.content[1].type, 'image');

  // 3. Gemini
  const geminiBodies = [];
  const gemini = new GeminiModel({
    model: 'gemini-2.5-flash',
    apiKey: 'test',
    rateLimit: false,
    fetch: async (_u, init) => {
      geminiBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Looks good' }] } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.equal((await gemini.respond('Analyze', parts)).ok, true);
  assert.equal(geminiBodies[0].contents[0].parts[1].inlineData.mimeType, 'image/png');
  assert.equal(geminiBodies[0].contents[0].parts[2].inlineData.mimeType, 'application/pdf');

  assert.equal((await gemini.act({ instructions: 'Use tools', input: 'go', toolbox, messages: toolMessages })).ok, true);
  const geminiToolRespParts = geminiBodies[1].contents[2].parts;
  assert.equal(geminiToolRespParts[1].inlineData.mimeType, 'image/png');
});

test('InteractionStore and sanitizeMediaValue replace base64 media with compact placeholders', async () => {
  const store = new InteractionStore(new RamStoreAdapter());
  const parts = [
    { type: 'text', text: 'Here is my receipt' },
    { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
  ];
  await store.append('sess-media', [{ role: 'user', content: parts }]);
  const entries = await store.list('sess-media');
  const serialized = JSON.stringify(entries);
  assert.equal(serialized.includes(TINY_PNG_B64), false);
  assert.ok(serialized.includes('[image/png'));

  const sanitized = sanitizeMediaValue(parts);
  assert.equal(JSON.stringify(sanitized).includes(TINY_PNG_B64), false);
});
