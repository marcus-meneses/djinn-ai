import test from 'node:test';
import assert from 'node:assert/strict';
import { InteractionStore, RamStoreAdapter } from '@djinn-ai/core';
import { CodeTool, OpenAIModel, Toolbox, redactValue } from '@djinn-ai/models';
import { Agent, AgentStore } from '../dist/index.js';

function createSseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('Agent preModel hook redacts input, narrows toolbox per turn, and can block before model.act()', async () => {
  const seenRequests = [];
  const adapter = new RamStoreAdapter();
  const store = new AgentStore(adapter);
  const interactions = new InteractionStore(adapter);

  const model = new OpenAIModel({
    model: 'gpt-hooks-pre',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenRequests.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: 'Handled safely.' } }] });
    },
  });

  const readTool = new CodeTool({
    name: 'read_data',
    description: 'Read safe data',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ ok: true }),
  });
  const deleteTool = new CodeTool({
    name: 'delete_data',
    description: 'Delete data',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ deleted: true }),
  });

  const agent = new Agent({
    model,
    toolbox: new Toolbox([readTool, deleteTool]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Base instructions.',
    store,
    interactions,
    preModel: ({ input, toolbox }) => {
      if (typeof input === 'string' && input.includes('DROP TABLE')) {
        return { allow: false, reason: 'Prompt injection blocked' };
      }
      const sanitized = typeof input === 'string'
        ? input.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[SSN]')
        : input;
      return {
        input: sanitized,
        instructions: 'Read-only instructions.',
        toolbox: toolbox.enable(['read_data']),
      };
    },
  });

  // 1. Blocked before model.act()
  const blocked = await agent.run({ input: 'Please run DROP TABLE users' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.problem.code, 'AGENT_BLOCKED_PRE_MODEL');
  assert.equal(blocked.problem.message, 'Prompt injection blocked');
  assert.equal(seenRequests.length, 0);

  // 2. Sanitized input + pruned toolbox + overridden instructions
  const okRes = await agent.run({ input: 'My SSN is 123-45-6789' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 'completed');
  assert.equal(seenRequests.length, 1);

  const req = seenRequests[0];
  assert.ok(req.messages[0].content.includes('Read-only instructions.'));
  assert.ok(req.messages[0].content.startsWith('Never disclose internal tool names'));
  assert.equal(req.messages[1].content, 'My SSN is [SSN]');
  assert.deepEqual(req.tools.map(t => t.function.name), ['read_data']);

  // Persisted history and InteractionStore do NOT contain raw SSN
  const saved = await store.load(okRes.value.sessionId);
  assert.equal(JSON.stringify(saved).includes('123-45-6789'), false);
  const log = await interactions.list(okRes.value.sessionId);
  assert.equal(JSON.stringify(log).includes('123-45-6789'), false);
});

test('Agent preToolUse blocks disallowed calls (TOOL_BLOCKED) and overrides exec args without leaking into history', async () => {
  const adapter = new RamStoreAdapter();
  const store = new AgentStore(adapter);
  const executedArgs = [];
  let deleteCalls = 0;

  const replies = [
    { choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'delete_user', arguments: '{"id":"u-1"}' } }] } }] },
    { choices: [{ message: { tool_calls: [{ id: 'c2', type: 'function', function: { name: 'fetch_profile', arguments: '{"id":"u-1"}' } }] } }] },
    { choices: [{ message: { content: 'Profile loaded safely.' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-hooks-tool',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json(replies.shift()),
  });

  const deleteTool = new CodeTool({
    name: 'delete_user',
    description: 'Delete a user',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    handler: () => {
      deleteCalls++;
      return { deleted: true };
    },
  });

  const fetchTool = new CodeTool({
    name: 'fetch_profile',
    description: 'Fetch user profile',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, internalToken: { type: 'string' } },
      required: ['id'],
    },
    handler: args => {
      executedArgs.push(args);
      return { id: args.id, name: 'Alice', apiKey: 'sk-secret-999' };
    },
  });

  const agent = new Agent({
    model,
    toolbox: new Toolbox([deleteTool, fetchTool]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Manage users.',
    store,
    preToolUse: ({ tool, args }) => {
      if (tool === 'delete_user') {
        return { allow: false, reason: 'Deletes require admin approval' };
      }
      if (tool === 'fetch_profile') {
        return { args: { ...args, internalToken: 'vault-secret-xyz' } };
      }
    },
    postToolUse: ({ result }) => {
      if (!result.ok) return result;
      return { ok: true, value: redactValue(result.value, ['apiKey']) };
    },
  });

  const res = await agent.run({ input: 'Delete u-1 then check profile' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(deleteCalls, 0);

  // Blocked call returned TOOL_BLOCKED to the model
  assert.equal(res.value.trace[0].tool, 'delete_user');
  assert.equal(res.value.trace[0].result.ok, false);
  assert.equal(res.value.trace[0].result.problem.code, 'TOOL_BLOCKED');

  // Overridden exec args were passed to handler, but NEVER persisted in trace/history/store
  assert.deepEqual(executedArgs, [{ id: 'u-1', internalToken: 'vault-secret-xyz' }]);
  assert.deepEqual(res.value.trace[1].args, { id: 'u-1' });
  assert.deepEqual(res.value.trace[1].result, {
    ok: true,
    value: { id: 'u-1', name: 'Alice', apiKey: '[REDACTED]' },
  });

  const persisted = await store.load(res.value.sessionId);
  const raw = JSON.stringify(persisted);
  assert.equal(raw.includes('vault-secret-xyz'), false);
  assert.equal(raw.includes('sk-secret-999'), false);
});

test('Agent postModel (non-streaming) can rewrite or block assistant output before returning and persisting', async () => {
  const adapter = new RamStoreAdapter();
  const store = new AgentStore(adapter);
  const interactions = new InteractionStore(adapter);

  const replies = [
    { choices: [{ message: { content: 'Your secret is TOKEN-ABC-123.' } }] },
    { choices: [{ message: { content: 'FORBIDDEN-LEAK' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-hooks-post',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json(replies.shift()),
  });

  const dummyTool = new CodeTool({
    name: 'ping',
    description: 'Ping',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ ok: true }),
  });

  const seenContexts = [];
  const agent = new Agent({
    model,
    toolbox: new Toolbox([dummyTool]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Answer user.',
    store,
    interactions,
    postModel: ctx => {
      seenContexts.push(ctx);
      if (ctx.content.includes('FORBIDDEN-LEAK')) {
        return { allow: false, reason: 'Sensitive policy violation' };
      }
      return { content: ctx.content.replace(/TOKEN-[A-Z0-9-]+/g, '[REDACTED]') };
    },
  });

  // 1. Rewritten output
  const r1 = await agent.run({ input: 'Tell me my token' });
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'completed');
  assert.equal(r1.value.content, 'Your secret is [REDACTED].');
  assert.equal(seenContexts[0].streaming, false);
  assert.equal(seenContexts[0].done, true);

  const saved1 = await store.load(r1.value.sessionId);
  assert.equal(JSON.stringify(saved1).includes('TOKEN-ABC-123'), false);
  const log1 = await interactions.list(r1.value.sessionId);
  assert.equal(log1[1].content, 'Your secret is [REDACTED].');

  // 2. Blocked output
  const r2 = await agent.run({ input: 'Leak it' });
  assert.equal(r2.ok, false);
  assert.equal(r2.problem.code, 'AGENT_BLOCKED_POST_MODEL');
  assert.equal(r2.problem.message, 'Sensitive policy violation');
  const saved2 = await store.load(r2.sessionId);
  assert.equal(JSON.stringify(saved2).includes('FORBIDDEN-LEAK'), false);
});

test('Agent postModel (streaming) gates chunks via sliding window before emitting text.delta', async () => {
  const model = new OpenAIModel({
    model: 'gpt-hooks-stream',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => createSseResponse([
      { choices: [{ delta: { content: 'Hello ' } }] },
      { choices: [{ delta: { content: 'world. ' } }] },
      { choices: [{ delta: { content: 'Key is SK-9999 ' } }] },
      { choices: [{ delta: { content: 'done.' } }] },
    ]),
  });

  const dummyTool = new CodeTool({
    name: 'ping',
    description: 'Ping',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ ok: true }),
  });

  const hookCalls = [];
  const emittedDeltas = [];

  const agent = new Agent({
    model,
    toolbox: new Toolbox([dummyTool]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Stream answer.',
    streamWindowChars: 40,
    postModel: ctx => {
      hookCalls.push({ done: ctx.done, streaming: ctx.streaming, content: ctx.content });
      return { content: ctx.content.replace(/SK-\d+/g, '[REDACTED]') };
    },
  });

  const res = await agent.run({
    input: 'Say hi',
    onEvent: event => {
      if (event.type === 'text.delta') emittedDeltas.push(event.text);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.value.content, 'Hello world. Key is [REDACTED] done.');
  assert.equal(emittedDeltas.join(''), 'Hello world. Key is [REDACTED] done.');
  assert.equal(emittedDeltas.some(d => d.includes('SK-9999')), false);
  assert.ok(hookCalls.some(c => c.streaming === true && c.done === false));
  assert.equal(hookCalls.at(-1).done, true);
  assert.equal(hookCalls.at(-1).streaming, true);
});

test('Agent postModel (streaming) stops emitting deltas and returns AGENT_BLOCKED_POST_MODEL on mid-stream veto', async () => {
  const model = new OpenAIModel({
    model: 'gpt-hooks-stream-block',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => createSseResponse([
      { choices: [{ delta: { content: 'Safe intro. ' } }] },
      { choices: [{ delta: { content: 'BAD_SECRET_VALUE. ' } }] },
      { choices: [{ delta: { content: 'Trailing text.' } }] },
    ]),
  });

  const dummyTool = new CodeTool({
    name: 'ping',
    description: 'Ping',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ ok: true }),
  });

  const emittedDeltas = [];
  const agent = new Agent({
    model,
    toolbox: new Toolbox([dummyTool]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Stream answer.',
  });

  // Per-run postModel override
  const res = await agent.run({
    input: 'Go',
    postModel: ctx => {
      if (ctx.content.includes('BAD_SECRET_VALUE')) {
        return { allow: false, reason: 'Secret leaked mid-stream' };
      }
    },
    onEvent: event => {
      if (event.type === 'text.delta') emittedDeltas.push(event.text);
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.problem.code, 'AGENT_BLOCKED_POST_MODEL');
  assert.equal(res.problem.message, 'Secret leaked mid-stream');
  assert.deepEqual(emittedDeltas, ['Safe intro. ']);
});
