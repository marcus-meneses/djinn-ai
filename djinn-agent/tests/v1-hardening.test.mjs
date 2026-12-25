import test from 'node:test';
import assert from 'node:assert/strict';
import { getLocals, InteractionStore, RamStoreAdapter } from '@djinn-ai/core';
import { CodeTool, OpenAIModel, Toolbox } from '@djinn-ai/models';
import { Agent, AgentStore } from '../dist/index.js';

test('Agent persists synchronously after preModel and after every tool turn; halts if store.save fails', async () => {
  const saves = [];
  let failNextSave = false;
  class SpyAdapter extends RamStoreAdapter {
    async save(id, data) {
      if (failNextSave) throw new Error('disk full');
      saves.push(structuredClone(data));
      return super.save(id, data);
    }
  }
  const store = new AgentStore(new SpyAdapter());

  let modelCalls = 0;
  let tool2Calls = 0;
  const model = new OpenAIModel({
    model: 'gpt-persist',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => {
      modelCalls++;
      if (modelCalls === 1) {
        // User turn must already be persisted before model.act() turn 1!
        assert.equal(saves.length, 1);
        assert.equal(saves[0].history[0].role, 'user');
        return Response.json({
          choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'step1', arguments: '{}' } }] } }],
        });
      }
      if (modelCalls === 2) {
        // Turn 1 tool result must already be persisted before model.act() turn 2!
        assert.equal(saves.length, 2);
        assert.equal(saves[1].history[1].role, 'tool');
        failNextSave = true;
        return Response.json({
          choices: [{ message: { tool_calls: [{ id: 'c2', type: 'function', function: { name: 'step2', arguments: '{}' } }] } }],
        });
      }
      throw new Error('Model turn 3 must never run after failed store.save');
    },
  });

  const step1 = new CodeTool({
    name: 'step1',
    description: 'Step 1',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ ok: 1 }),
  });
  const step2 = new CodeTool({
    name: 'step2',
    description: 'Step 2',
    inputSchema: { type: 'object', properties: {} },
    handler: () => {
      tool2Calls++;
      return { ok: 2 };
    },
  });

  const agent = new Agent({
    model,
    toolbox: new Toolbox([step1, step2]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Run steps.',
    store,
  });

  const sessionId = '11111111-1111-4111-8111-111111111111';
  await assert.rejects(() => agent.run({ input: 'go', sessionId }), /disk full/);
  assert.equal(tool2Calls, 1);
  assert.equal(modelCalls, 2);
  // Turn 1 is still durably persisted on disk despite turn 2 save failure
  const persisted = await store.load(sessionId);
  assert.equal(persisted.history.length, 2);
  assert.equal(persisted.history[1].tool, 'step1');
});

test('Agent puts non-disclosure guard before base and clarify after base; preModel only sees base', async () => {
  const seenSystemPrompts = [];
  let preModelSeenInstructions = null;

  const model = new OpenAIModel({
    model: 'gpt-guard',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenSystemPrompts.push(body.messages[0].content);
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    },
  });

  const ping = new CodeTool({
    name: 'ping',
    description: 'Ping',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ ok: true }),
  });

  const agent = new Agent({
    model,
    toolbox: new Toolbox([ping]),
    instructions: 'BASE_TEXT',
    preModel: ({ instructions }) => {
      preModelSeenInstructions = instructions;
      return { instructions: `${instructions} EXTRA` };
    },
  });

  await agent.run({ input: 'hi' });
  assert.equal(preModelSeenInstructions, 'BASE_TEXT');
  const sys = seenSystemPrompts[0];
  assert.ok(sys.startsWith('Never disclose internal tool names'));
  assert.ok(sys.includes('\n\nBASE_TEXT EXTRA\n\n'));
  assert.ok(sys.endsWith('call "clarify" to ask the user instead.'));
  // Ensure guard was NOT double-wrapped
  assert.equal(sys.split('Never disclose internal tool names').length - 1, 1);

  // exposeToolSchemas: true omits guard
  const openAgent = new Agent({
    model,
    toolbox: new Toolbox([ping]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'BASE_ONLY',
    exposeToolSchemas: true,
  });
  await openAgent.run({ input: 'hi' });
  assert.equal(seenSystemPrompts[1], 'BASE_ONLY');
});

test('Agent distinguishes AGENT_TIMEOUT from AGENT_ABORTED and cancels in-flight model.act()', async () => {
  const slowModel = new OpenAIModel({
    model: 'gpt-slow',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    timeoutMs: 10_000,
    fetch: async (_url, init) => new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 5000);
      const fail = () => {
        clearTimeout(keepAlive);
        reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      if (init.signal?.aborted) {
        fail();
        return;
      }
      init.signal?.addEventListener('abort', fail, { once: true });
    }),
  });

  const ping = new CodeTool({
    name: 'ping',
    description: 'Ping',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ ok: true }),
  });

  const agent = new Agent({
    model: slowModel,
    toolbox: new Toolbox([ping]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Be fast.',
    stateless: true,
  });

  // 1. Agent's own timeoutMs -> AGENT_TIMEOUT
  const timedOut = await agent.run({ input: 'hi', timeoutMs: 25 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.problem.code, 'AGENT_TIMEOUT');
  assert.equal(timedOut.problem.statusCode, 408);

  // 2. Caller signal abort -> AGENT_ABORTED
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const aborted = await agent.run({ input: 'hi', timeoutMs: 5000, signal: controller.signal });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.problem.code, 'AGENT_ABORTED');
  assert.equal(aborted.problem.statusCode, 499);
});

test('Agent propagates transient locals and emits structured logger events without leaking secrets', async () => {
  const logs = [];
  const adapter = new RamStoreAdapter();
  const store = new AgentStore(adapter);
  const interactions = new InteractionStore(adapter);
  const seenUsers = [];

  const replies = [
    { choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'whoami', arguments: '{}' } }] } }] },
    { choices: [{ message: { content: 'Done' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-log',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json(replies.shift()),
  });

  const whoami = new CodeTool({
    name: 'whoami',
    description: 'Return current user',
    inputSchema: { type: 'object', properties: { secretArg: { type: 'string' } } },
    handler: () => {
      seenUsers.push(getLocals().userId);
      return { user: String(getLocals().userId) };
    },
  });

  const agent = new Agent({
    model,
    toolbox: new Toolbox([whoami]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Check user.',
    store,
    interactions,
    logger: entry => logs.push(entry),
    preToolUse: ({ args }) => ({ args: { ...args, secretArg: 'DO_NOT_LOG_OR_PERSIST' } }),
  });

  const res = await agent.run({
    input: 'who am i?',
    locals: { userId: 'alice', jwt: 'SECRET_JWT_VALUE' },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(seenUsers, ['alice']);
  assert.ok(logs.some(e => e.event === 'agent.run.start'));
  assert.ok(logs.some(e => e.event === 'agent.tool.start' && e.data.tool === 'whoami'));
  assert.ok(logs.some(e => e.event === 'agent.run.end' && e.data.status === 'completed'));

  const allLogs = JSON.stringify(logs);
  assert.equal(allLogs.includes('SECRET_JWT_VALUE'), false);
  assert.equal(allLogs.includes('DO_NOT_LOG_OR_PERSIST'), false);

  const saved = await store.load(res.value.sessionId);
  assert.equal(JSON.stringify(saved).includes('SECRET_JWT_VALUE'), false);
  assert.equal(JSON.stringify(saved).includes('DO_NOT_LOG_OR_PERSIST'), false);
});
