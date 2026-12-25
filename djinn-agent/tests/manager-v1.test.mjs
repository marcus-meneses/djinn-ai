import test from 'node:test';
import assert from 'node:assert/strict';
import { DjinnError, InteractionStore, RamStoreAdapter, getLocals } from '@djinn-ai/core';
import { CodeTool, OpenAIModel, Toolbox } from '@djinn-ai/models';
import { Agent, AgentManager, AgentStore, StatefulAgent, StatelessAgent } from '../dist/index.js';

function makeEchoTool(name = 'echo') {
  return new CodeTool({
    name,
    description: `Echo tool (${name})`,
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    handler: ({ text }) => ({ echoed: text, user: getLocals().userId ?? null }),
  });
}

test('StatefulAgent defaults to RamStoreAdapter, serves concurrent users per sessionId, and StatelessAgent uses ephemeral RAM', async () => {
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const last = body.messages.at(-1).content;
      return Response.json({ choices: [{ message: { content: `reply:${last}` } }] });
    },
  });

  // 1. Default StatefulAgent uses RamStoreAdapter and isolates concurrent users
  const stateful = new Agent({ model, toolbox: new Toolbox([makeEchoTool()]), instructions: 'Help.' });
  assert.ok(stateful instanceof StatefulAgent);
  const [a1, b1] = await Promise.all([
    stateful.run({ input: 'alice-1' }),
    stateful.run({ input: 'bob-1' }),
  ]);
  assert.equal(a1.ok, true);
  assert.equal(b1.ok, true);
  assert.ok(a1.value.sessionId);
  assert.ok(b1.value.sessionId);
  assert.notEqual(a1.value.sessionId, b1.value.sessionId);

  const a2 = await stateful.run({ input: 'alice-2', sessionId: a1.value.sessionId });
  assert.equal(a2.ok, true);
  assert.equal(a2.value.history.length, 4);
  assert.equal(a2.value.history[0].content, 'alice-1');

  // 2. StatelessAgent rejects store & sessionId, returns ephemeral history, retains zero cross-run state
  const store = new AgentStore(new RamStoreAdapter());
  assert.throws(
    () => new Agent({ model, toolbox: new Toolbox([makeEchoTool()]), instructions: 'Help.', store, stateless: true }),
    err => err instanceof DjinnError && err.code === 'INVALID_AGENT',
  );
  const stateless = new Agent({ model, toolbox: new Toolbox([makeEchoTool()]), instructions: 'Help.', stateless: true });
  assert.ok(stateless instanceof StatelessAgent);
  const s1 = await stateless.run({ input: 'one' });
  assert.equal(s1.ok, true);
  assert.equal(s1.value.sessionId, undefined);
  assert.equal(s1.value.history.length, 2);
  const s2 = await stateless.run({ input: 'two' });
  assert.equal(s2.ok, true);
  assert.equal(s2.value.history.length, 2);
  assert.equal(s2.value.history[0].content, 'two');
});

test('Agent onTurnEnd receives turn usage and Agent maxInputBytes/maxOutputTokens override model without mutation', async () => {
  const seenBodies = [];
  let fetchCalls = 0;
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    maxOutputTokens: 900,
    fetch: async (_url, init) => {
      fetchCalls += 1;
      seenBodies.push(JSON.parse(init.body));
      return Response.json({
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
      });
    },
  });

  const agent = new Agent({
    model,
    toolbox: new Toolbox([makeEchoTool()]),
    instructions: 'Help.',
    maxOutputTokens: 250,
  });

  let turnUsage;
  const r1 = await agent.run({
    input: 'hi',
    onTurnEnd: ctx => { turnUsage = ctx.usage; },
  });
  assert.equal(r1.ok, true);
  assert.equal(seenBodies[0].max_tokens, 250);
  assert.equal(turnUsage.totalTokens, 60);

  // Per-run override
  await agent.run({ input: 'hi', maxOutputTokens: 99 });
  assert.equal(seenBodies[1].max_tokens, 99);

  // Pre-flight maxInputBytes rejects before fetch()
  const beforeCalls = fetchCalls;
  const tooBig = await agent.run({ input: 'x'.repeat(200), maxInputBytes: 50 });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.problem.code, 'MODEL_INPUT_TOO_LARGE');
  assert.equal(fetchCalls, beforeCalls);
});

test('AgentManager coordinates multi-agent handoff with brief, isolated slices, shared audit session, locals, and clean InteractionStore', async () => {
  const adapter = new RamStoreAdapter();
  const store = new AgentStore(adapter);
  const interactions = new InteractionStore(adapter);

  const billingMessages = [];
  let triagePreModelCalls = 0;

  const triageModel = new OpenAIModel({
    model: 'gpt-triage',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json({
      choices: [{
        message: {
          tool_calls: [{
            id: 'h1',
            type: 'function',
            function: { name: 'handoff', arguments: '{"to":"billing","brief":"User wants a refund for order #99."}' },
          }],
        },
      }],
      usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
    }),
  });

  const billingReplies = [
    {
      choices: [{
        message: {
          tool_calls: [{
            id: 'b1',
            type: 'function',
            function: { name: 'refund', arguments: '{"text":"order-99"}' },
          }],
        },
      }],
      usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
    },
    {
      choices: [{ message: { content: 'Refund processed for order #99.' } }],
      usage: { prompt_tokens: 60, completion_tokens: 12, total_tokens: 72 },
    },
    {
      choices: [{ message: { content: 'Yes, it takes 3-5 business days.' } }],
      usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 },
    },
  ];
  const billingModel = new OpenAIModel({
    model: 'gpt-billing',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      billingMessages.push(JSON.parse(init.body));
      return Response.json(billingReplies.shift());
    },
  });

  const triage = new Agent({
    id: 'triage',
    description: 'Initial intake',
    model: triageModel,
    toolbox: new Toolbox([makeEchoTool('lookup')]),
    instructions: 'Route billing requests to billing.',
    store,
    preModel: () => {
      triagePreModelCalls += 1;
      return { allow: true };
    },
  });

  const billing = new Agent({
    id: 'billing',
    description: 'Refunds and invoices',
    model: billingModel,
    toolbox: new Toolbox([makeEchoTool('refund')]),
    instructions: 'Handle billing and refunds.',
    store,
  });

  const manager = new AgentManager({
    agents: [triage, billing],
    initial: 'triage',
    handoffs: { triage: ['billing'], billing: ['triage'] },
    store,
    interactions,
    maxHandoffs: 3,
    maxOutputTokens: 400,
  });

  // Turn 1: triage hands off to billing inside the same manager.run()
  const r1 = await manager.run({
    input: 'Please refund order #99',
    locals: { userId: 'u-42' },
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'completed');
  assert.equal(r1.value.agent, 'billing');
  assert.equal(r1.value.handoffs, 1);
  assert.equal(r1.value.content, 'Refund processed for order #99.');
  assert.equal(r1.value.usage.totalTokens, 40 + 55 + 72);
  assert.equal(triagePreModelCalls, 1);

  // Verify billing received handoff brief + continuation cue in message (not system prompt), and locals propagated into refund tool
  assert.equal(billingMessages[0].max_tokens, 400);
  assert.ok(billingMessages[0].messages[1].content.includes('[System handoff from "triage"]: User wants a refund for order #99.'));
  assert.equal(r1.value.trace[0].result.ok, true);
  assert.equal(r1.value.trace[0].result.value.user, 'u-42');

  // Turn 2: next user message goes straight to activeAgent ('billing')
  const r2 = await manager.run({ input: 'How long does it take?', sessionId: r1.value.sessionId });
  assert.equal(r2.ok, true);
  assert.equal(r2.value.agent, 'billing');
  assert.equal(r2.value.handoffs, 0);
  assert.equal(r2.value.content, 'Yes, it takes 3-5 business days.');

  // Audit store has ONE user-bound sessionId containing both triage and billing stamped entries + handoff row
  const saved = await store.load(r1.value.sessionId);
  assert.ok(saved.history.some(e => e.agent === 'triage' && e.role === 'user'));
  assert.ok(saved.history.some(e => e.agent === 'billing' && e.role === 'handoff' && e.from === 'triage'));
  assert.ok(saved.history.some(e => e.agent === 'billing' && e.role === 'assistant'));

  // InteractionStore has ONLY clean user-facing pairs (no internal brief or [handoff])
  const log = await interactions.list(r1.value.sessionId);
  assert.equal(log.length, 4);
  assert.equal(log[0].content, 'Please refund order #99');
  assert.equal(log[1].content, 'Refund processed for order #99.');
  assert.equal(JSON.stringify(log).includes('handoff'), false);

  // deleteSession cleans up manager store, agent store, and interaction store
  await manager.deleteSession(r1.value.sessionId);
  assert.equal(await store.load(r1.value.sessionId), null);
  assert.equal(await interactions.count(r1.value.sessionId), 0);
});

test('AgentManager enforces maxHandoffs and rejects agents with different StoreAdapters', async () => {
  const sharedAdapter = new RamStoreAdapter();
  const otherAdapter = new RamStoreAdapter();
  const makePingPong = (id, to, store) => new Agent({
    id,
    model: new OpenAIModel({
      model: 'gpt-loop',
      baseURL: 'https://openai.test/v1',
      rateLimit: false,
      fetch: async () => Response.json({
        choices: [{
          message: {
            tool_calls: [{ id: `h-${id}`, type: 'function', function: { name: 'handoff', arguments: JSON.stringify({ to, brief: 'ping' }) } }],
          },
        }],
      }),
    }),
    toolbox: new Toolbox([makeEchoTool()]),
    instructions: 'Handoff.',
    store,
  });

  // Rejects mismatched stores
  assert.throws(
    () => new AgentManager({
      agents: [
        makePingPong('a', 'b', new AgentStore(sharedAdapter)),
        makePingPong('b', 'a', new AgentStore(otherAdapter)),
      ],
      initial: 'a',
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_AGENT_MANAGER',
  );

  // Enforces maxHandoffs
  const sharedStore = new AgentStore(sharedAdapter);
  const manager = new AgentManager({
    agents: [makePingPong('a', 'b', sharedStore), makePingPong('b', 'a', sharedStore)],
    initial: 'a',
    maxHandoffs: 2,
  });
  const res = await manager.run({ input: 'start' });
  assert.equal(res.ok, false);
  assert.equal(res.problem.code, 'AGENT_MAX_HANDOFFS');
  assert.equal(res.handoffs, 2);
});
