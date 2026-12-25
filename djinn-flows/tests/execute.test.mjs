import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DjinnLlm, SubStep } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';
import { State } from '@djinn-ai/core';
import { withIntent } from './fixtures/routing.mjs';

const model = (fetch) => new OpenAIModel({
  model: `execute-${randomUUID()}`,
  baseURL: 'https://fixture.invalid/v1',
  rateLimit: false,
  ...(fetch ? { fetch } : {}),
});

function createStore() {
  const sessions = new Map();
  return {
    exclusive: async (_id, operation) => operation(),
    load: async id => structuredClone(sessions.get(id) ?? null),
    save: async session => { sessions.set(session.id, structuredClone(session)); },
  };
}

const route = name => Response.json({
  choices: [{ message: { tool_calls: [{ type: 'function', function: { name, arguments: '{}' } }] } }],
});

test('execute starts a headless session when no sessionId is provided and returns output and result without routing LLM calls', async () => {
  let modelCalls = 0;
  const store = createStore();
  const auditFlow = {
    id: 'audit',
    description: 'Compute an audit summary.',
    initial: 'prepare',
    steps: {
      prepare: {
        instructions: 'Prepare audit input.',
        onExecute({ input, state }) {
          state.set('prepared', input);
          return { type: 'next', step: 'finalize', result: { stage: 'prepared' }, output: 'preparing' };
        },
        onUndo({ state }) { state.delete('prepared'); },
      },
      finalize: {
        instructions: 'Finalize audit output and return structured result.',
        onExecute({ state }) {
          state.set('finalized', true);
          return {
            type: 'complete',
            output: `Audit completed for ${state.get('prepared')}`,
            result: { audited: state.get('prepared'), ok: true },
          };
        },
        onUndo({ state }) { state.delete('finalized'); },
      },
    },
  };
  const agent = new DjinnLlm({
    model: model(async () => { modelCalls++; throw new Error('Routing LLM must not be called by execute()'); }),
    flows: [auditFlow],
    store,
    state: new State({ tenant: 'acme' }),
  });

  const first = await agent.execute({ flow: 'audit', input: 'invoice-42' });
  assert.equal(modelCalls, 0);
  assert.ok(/^[0-9a-f-]{36}$/.test(first.sessionId));
  assert.equal(first.status, 'completed');
  assert.equal(first.output, 'Audit completed for invoice-42');
  assert.deepEqual(first.result, { audited: 'invoice-42', ok: true });

  const persisted = await store.load(first.sessionId);
  assert.equal(persisted.token, null);
  assert.equal(persisted.generation, 0);
  assert.deepEqual(persisted.state, { tenant: 'acme', prepared: 'invoice-42', finalized: true });
  assert.equal(persisted.archive.length, 1);
  assert.equal(persisted.archive[0].flow, 'audit');

  // Reusing the headless sessionId operates within the same session and state without issuing a token.
  const second = await agent.execute({ flow: auditFlow, input: 'invoice-99', sessionId: first.sessionId });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.status, 'completed');
  assert.equal(second.output, 'Audit completed for invoice-99');
  assert.deepEqual(second.result, { audited: 'invoice-99', ok: true });
  const updated = await store.load(first.sessionId);
  assert.equal(updated.token, null);
  assert.equal(updated.generation, 0);
  assert.equal(updated.archive.length, 2);
});

test('execute within an active session suspends the running flow, preserves the continuation token, and resumes waiting work', async () => {
  const store = createStore();
  const reservationFlow = {
    id: 'reservation',
    description: 'Make a reservation.',
    initial: 'ask',
    steps: {
      ask: {
        instructions: 'Start a draft and ask for the guest name.',
        onExecute({ state }) {
          state.set('draft', true);
          return { type: 'wait', resume: 'collect', instructions: 'Expect guest name.', output: 'What name should I use?' };
        },
        onUndo({ state }) { state.delete('draft'); },
      },
      collect: {
        instructions: 'Save the guest name and complete the reservation.',
        onExecute({ input, state }) {
          state.delete('draft');
          const reservation = { name: input };
          state.set('reservation', reservation);
          return { type: 'complete', output: `Confirmed for ${input}`, result: reservation };
        },
        onUndo({ state }) { state.delete('reservation'); },
      },
    },
  };
  // Note: inspectFlow intentionally declares no interrupts table, yet execute() must still suspend active flows.
  const inspectFlow = {
    id: 'inspect',
    description: 'Inspect session draft and reservation state.',
    initial: 'check',
    steps: {
      check: {
        instructions: 'Return current draft and reservation state.',
        onExecute({ state }) {
          const snapshot = { hasDraft: Boolean(state.get('draft')), reservation: state.get('reservation') ?? null };
          return { type: 'complete', output: snapshot.hasDraft ? 'Draft in progress' : 'Idle', result: snapshot };
        },
        onUndo() {},
      },
    },
  };

  const agent = new DjinnLlm({
    model: model(withIntent(async (_url, init) => {
      const context = JSON.parse(JSON.parse(init.body).messages[1].content);
      return route(context.activeFlow ? 'continue' : 'select_reservation');
    })),
    flows: [reservationFlow, inspectFlow],
    store,
  });

  const started = await agent.interact({ input: 'Book a table' });
  assert.equal(started.status, 'waiting');
  const before = await store.load(started.sessionId);
  const activeFrameId = before.active.id;
  const savedToken = structuredClone(before.token);
  assert.equal(before.generation, 1);

  const inspected = await agent.execute({ flow: 'inspect', sessionId: started.sessionId });
  assert.equal(inspected.sessionId, started.sessionId);
  assert.equal(inspected.status, 'waiting');
  assert.equal(inspected.output, 'Draft in progress');
  assert.deepEqual(inspected.result, { hasDraft: true, reservation: null });

  const afterInspect = await store.load(started.sessionId);
  assert.deepEqual(afterInspect.token, savedToken);
  assert.equal(afterInspect.generation, 1);
  assert.equal(afterInspect.active.id, activeFrameId);
  assert.equal(afterInspect.active.flow, 'reservation');
  assert.equal(afterInspect.active.position, 'collect');
  assert.equal(afterInspect.suspended.length, 0);
  assert.equal(afterInspect.archive.at(-1).flow, 'inspect');

  // The original continuation token from started.token still works on the next interact() call.
  const completed = await agent.interact({ input: 'Ada Lovelace', token: started.token });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.output, 'Confirmed for Ada Lovelace');
});

test('execute provides full model facilities, typed response contracts, substeps, and conversation access without polluting routing catalog', async () => {
  const store = createStore();
  const entries = [];
  const schema = {
    type: 'object',
    properties: { normalized: { type: 'string' }, score: { type: 'number' } },
    required: ['normalized', 'score'],
    additionalProperties: false,
  };

  class EnrichSubStep extends SubStep {
    instructions = 'Normalize the supplied label and score it.';
    async run({ input, model }) {
      const response = await model.respond('Return normalized JSON.', input, schema);
      if (!response.ok) throw new Error('Model response failed');
      return response.value;
    }
  }

  const chatFlow = {
    id: 'chat',
    description: 'Simple chat flow.',
    initial: 'greet',
    steps: {
      greet: {
        instructions: 'Greet the user.',
        onExecute() { return { type: 'complete', output: 'Welcome!' }; },
        onUndo() {},
      },
    },
  };

  const inlineFlow = {
    id: 'inline-enrichment',
    description: 'Ad-hoc programmatic flow.',
    initial: 'enrich',
    steps: {
      enrich: {
        instructions: 'Run substep and model completion to enrich input.',
        async onExecute(context) {
          const sub = await context.runSubStep(new EnrichSubStep(), context.input);
          const tagRes = await context.model.respond('Summarize tag.', sub.normalized);
          if (!tagRes.ok) throw new Error('Tag respond failed');
          const tag = tagRes.value;
          return {
            type: 'complete',
            output: `${sub.normalized}:${tag}`,
            result: {
              ...sub,
              tag,
              priorMessages: context.conversation.length,
            },
          };
        },
        onUndo() {},
      },
    },
  };

  const requests = [];
  const agent = new DjinnLlm({
    model: model(withIntent(async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (body.tools) {
        // Inline executed flow must never be exposed as a routing tool in interact().
        assert.ok(!body.tools.some(tool => tool.function.name.includes('inline')));
        return route('select_chat');
      }
      if (body.messages[0].content.includes('Return only JSON matching this schema:')) {
        return Response.json({ choices: [{ message: { content: '```json\n{"normalized":"vip-guest","score":95}\n```' } }] });
      }
      return Response.json({ choices: [{ message: { content: '<think>tagging</think>priority' } }] });
    })),
    flows: [chatFlow],
    store,
    logger: entry => { entries.push(entry); },
  });

  const chatTurn = await agent.interact({ input: 'Hello' });
  assert.equal(chatTurn.output, 'Welcome!');

  const executed = await agent.execute({
    flow: inlineFlow,
    input: 'VIP Guest',
    sessionId: chatTurn.sessionId,
  });
  assert.equal(executed.sessionId, chatTurn.sessionId);
  assert.equal(executed.status, 'completed');
  assert.equal(executed.output, 'vip-guest:priority');
  assert.deepEqual(executed.result, {
    normalized: 'vip-guest',
    score: 95,
    tag: 'priority',
    priorMessages: 2,
  });
  assert.ok(entries.some(entry => entry.event === 'substep.completed' && entry.data.substep === 'EnrichSubStep'));
  assert.ok(entries.some(entry => entry.event === 'execution.completed' && entry.data.sessionId === chatTurn.sessionId));
});

test('execute validates arguments, session states, and supports trusted recovery when a step fails', async () => {
  const store = createStore();
  let shouldFail = true;
  const flakyFlow = {
    id: 'flaky',
    description: 'Flow that can fail.',
    initial: 'work',
    steps: {
      work: {
        instructions: 'Perform work.',
        onExecute() {
          if (shouldFail) throw new Error('boom');
          return { type: 'complete', output: 'done', result: { ok: true } };
        },
        onUndo() {},
      },
    },
  };
  const agent = new DjinnLlm({ model: model(), flows: [flakyFlow], store });

  await assert.rejects(agent.execute(null), error => error.code === 'INVALID_REQUEST');
  await assert.rejects(agent.execute({ flow: 'missing' }), error => error.code === 'INVALID_FLOW');
  await assert.rejects(agent.execute({ flow: { id: 'bad', description: 'bad', initial: 'missing', steps: {} } }), error => error.code === 'INVALID_FLOW');
  await assert.rejects(agent.execute({ flow: 'flaky', sessionId: 'not-a-uuid' }), error => error.code === 'INVALID_SESSION_ID');
  await assert.rejects(agent.execute({ flow: 'flaky', sessionId: randomUUID() }), error => error.code === 'SESSION_NOT_FOUND' && error.statusCode === 404);
  await assert.rejects(agent.execute({ flow: 'flaky', input: () => {} }), error => error.code === 'INVALID_DATA');

  let failedSessionId;
  await assert.rejects(async () => {
    try {
      await agent.execute({ flow: 'flaky' });
    } catch (error) {
      failedSessionId = error.sessionId;
      throw error;
    }
  }, error => error.code === 'STEP_FAILED' && error.statusCode === 409);

  assert.ok(failedSessionId);
  await assert.rejects(agent.execute({ flow: 'flaky', sessionId: failedSessionId }), error => error.code === 'RECOVERY_REQUIRED' && error.statusCode === 409);

  shouldFail = false;
  await agent.recover(failedSessionId, { run: { action: 'retry' } });
  const retried = await agent.execute({ flow: 'flaky', sessionId: failedSessionId });
  assert.equal(retried.status, 'completed');
  assert.equal(retried.output, 'done');
  assert.deepEqual(retried.result, { ok: true });
});

test('rollback programmatically rolls back completed steps in reverse and terminates active frame', async () => {
  const store = createStore();
  const undos = [];
  const flow = {
    id: 'reversible',
    description: 'A reversible flow.',
    initial: 'step1',
    steps: {
      step1: {
        instructions: 'First step.',
        onExecute({ state }) {
          state.set('s1', true);
          return { type: 'next', step: 'step2', result: { step: 1 } };
        },
        onUndo({ state }, result) {
          undos.push({ step: 'step1', result });
          state.delete('s1');
        },
      },
      step2: {
        instructions: 'Second step.',
        onExecute({ state }) {
          state.set('s2', true);
          return { type: 'wait', resume: 'step2', instructions: 'Waiting in step 2.', output: 'waiting in step 2', result: { step: 2 } };
        },
        onUndo({ state }, result) {
          undos.push({ step: 'step2', result });
          state.delete('s2');
        },
      },
    },
  };
  const agent = new DjinnLlm({ model: model(), flows: [flow], store });

  const execution = await agent.execute({ flow: 'reversible' });
  assert.equal(execution.status, 'waiting');

  await agent.rollback(execution.sessionId);

  const session = await store.load(execution.sessionId);
  assert.equal(session.active, null);
  assert.equal(session.archive.length, 1);
  assert.equal(session.archive[0].status, 'terminated');
  assert.deepEqual(undos, [
    { step: 'step2', result: { step: 2 } },
    { step: 'step1', result: { step: 1 } },
  ]);
  assert.equal(session.state.s1, undefined);
  assert.equal(session.state.s2, undefined);
});
