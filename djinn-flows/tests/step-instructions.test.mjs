import { withIntent } from './fixtures/routing.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DjinnLlm, SubStep } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';
import { State } from '@djinn-ai/core';

const modelConfig = { model: 'instructions-test', baseURL: 'https://fixture.invalid/v1', rateLimit: false };
const call = (name, args = '{}') => Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name, arguments: args } }] } }] });
const text = content => Response.json({ choices: [{ message: { content } }] });
function store() {
  const sessions = new Map();
  return { exclusive: async (_id, operation) => operation(), load: async id => structuredClone(sessions.get(id) ?? null), save: async session => { sessions.set(session.id, structuredClone(session)); } };
}
const flow = steps => ({ id: 'reservation', description: 'Create a reservation.', initial: 'ask', steps });
const ask = { instructions: 'Ask for a name.', onExecute: () => ({ type: 'wait', resume: 'collect', instructions: 'Expect a personal name in response to the name question.', output: 'Name?' }), onUndo() {} };

test('waiting-step instructions inform routing and step model calls without leaking state or history', async () => {
  const requests = [];
  const collect = { instructions: 'Expect a personal name in response to the name question.',
    async onExecute({ model, input }) {
      const result = await model.respond('Reply with the supplied name.', input);
      return { type: 'complete', output: result.ok ? result.value : result.problem.message };
    }, onUndo() {},
  };
  const agent = new DjinnLlm({
    model: new OpenAIModel({ ...modelConfig, fetch: withIntent(async (_url, init) => {
      const body = JSON.parse(init.body); requests.push(body);
      if (!body.tools) return text('Marcus');
      const context = JSON.parse(body.messages[1].content);
      assert.deepEqual(Object.keys(context).sort(), ['activeFlow', 'input', 'intent', 'previousReply', 'recentFlows', 'stepInstructions']);
      assert.ok(!JSON.stringify(body).includes('private-marker'));
      assert.equal(body.tool_choice, 'required');
      assert.ok(body.tools.every(tool => Object.keys(tool.function.parameters.properties).length === 0));
      if (!context.activeFlow) {
        assert.equal(context.stepInstructions, null);
        assert.deepEqual(body.tools.map(tool => tool.function.name), ['select_reservation', 'no_match', 'clarify']);
        return call('select_reservation');
      }
      assert.equal(context.stepInstructions, collect.instructions);
      assert.deepEqual(body.tools.map(tool => tool.function.name), ['select_reservation', 'continue', 'clarify']);
      return call('continue');
    }) }),
    flows: [flow({ ask, collect })],
    store: store(),
    state: new State({ private: 'private-marker' }),
  });
  const first = await agent.interact({ input: 'Reserve' });
  const second = await agent.interact({ input: 'Marcus', token: first.token });
  assert.equal(second.output, 'Marcus');
  assert.equal(requests[2].messages[0].content, `${collect.instructions}\n\nReply with the supplied name.`);
});

test('substep model calls use only their own instructions and avoid exact duplication', async () => {
  class Validate extends SubStep {
    instructions = 'Validate a personal name. Return the extracted name.';
    run({ model, input }) { return model.respond(this.instructions, input); }
  }
  const child = new Validate();
  let captured;
  const agent = new DjinnLlm({
    model: new OpenAIModel({ ...modelConfig, fetch: withIntent(async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.tools) return call('select_reservation');
      captured = body.messages[0].content;
      return text('Marcus');
    }) }),
    flows: [flow({ ask: {
      instructions: 'Parent collects a reservation name.',
      async onExecute(context) {
        const reply = await context.runSubStep(child, context.input);
        return { type: 'complete', output: reply.ok ? reply.value : 'Unavailable' };
      }, onUndo() {},
    } })],
    store: store(),
  });
  assert.equal((await agent.interact({ input: 'Marcus' })).output, 'Marcus');
  assert.equal(captured, child.instructions);
  assert.ok(!captured.includes('Parent collects'));
});

for (const [name, args] of [['continue', 'null'], ['continue', '[]'], ['continue', '{"flow":null}'], ['continue', '{'], ['no_match', '{}'], ['flow_99', '{}']]) {
  test(`invalid routing ${name}(${args}) preserves waiting work and rotates the token`, async () => {
    let executions = 0; let calls = 0;
    const persistence = store();
    const agent = new DjinnLlm({
      model: new OpenAIModel({ ...modelConfig, fetch: withIntent(async () => ++calls === 1 ? call('select_reservation') : call(name, args)) }),
      flows: [flow({ ask, collect: {
        instructions: 'Expect a name.', onExecute() { executions++; return { type: 'complete' }; }, onUndo() {},
      } })],
      store: persistence,
    });
    const first = await agent.interact({ input: 'Reserve' });
    const second = await agent.interact({ input: 'Marcus', token: first.token });
    assert.equal(second.outcome, 'selection_failed');
    assert.equal(second.status, 'waiting');
    assert.notEqual(second.token, first.token);
    assert.equal((await persistence.load(second.sessionId)).active.position, 'collect');
    assert.equal(executions, 0); assert.equal(calls, 2);
  });
}

test('step instructions are optional, invalid when blank/non-string, and wait transitions require nonempty instructions', async () => {
  // Omitting instructions on a step is valid.
  const noStepInstructions = new DjinnLlm({
    model: new OpenAIModel({
      ...modelConfig,
      fetch: withIntent(async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.tools) return call('select_reservation');
        assert.equal(body.messages[0].content, 'Explicit prompt only.');
        return text('Ada');
      }),
    }),
    flows: [flow({
      ask: {
        async onExecute({ model, input }) {
          const reply = await model.respond('Explicit prompt only.', input);
          return { type: 'complete', output: reply.ok ? reply.value : 'err' };
        },
        onUndo() {},
      },
    })],
    store: store(),
  });
  assert.equal((await noStepInstructions.interact({ input: 'Ada' })).output, 'Ada');

  // Blank or non-string step instructions are still rejected.
  for (const instructions of ['', '  ', 123]) {
    assert.throws(() => new DjinnLlm({ model: new OpenAIModel(modelConfig), flows: [flow({ ask: { ...ask, instructions } })] }), error => error.code === 'INVALID_FLOW');
  }

  // Wait transitions without nonempty instructions fail the step.
  for (const instructions of [undefined, '', '   ', 123]) {
    const missingWaitInstructions = new DjinnLlm({
      model: new OpenAIModel({ ...modelConfig, fetch: withIntent(async () => call('select_reservation')) }),
      flows: [flow({ ask: { onExecute: () => ({ type: 'wait', resume: 'ask', instructions }), onUndo() {} } })],
      store: store(),
    });
    await assert.rejects(() => missingWaitInstructions.interact({ input: 'Reserve' }), error => error.code === 'STEP_FAILED');
  }
});

test('missing persisted steps retain the catalog-change recovery contract', async () => {
  const persistence = store();
  const first = await new DjinnLlm({
    model: new OpenAIModel({ ...modelConfig, fetch: withIntent(async () => call('select_reservation')) }),
    flows: [flow({ ask, collect: { instructions: 'Expect a name.', onExecute: () => ({ type: 'complete' }), onUndo() {} } })],
    store: persistence,
  }).interact({ input: 'Reserve' });
  const restarted = new DjinnLlm({
    model: new OpenAIModel({ ...modelConfig, fetch: withIntent(async (_url, init) => {
      assert.equal(JSON.parse(JSON.parse(init.body).messages[1].content).stepInstructions, null);
      return call('continue');
    }) }),
    flows: [flow({ ask })],
    store: persistence,
  });
  await assert.rejects(restarted.interact({ input: 'Marcus', token: first.token }), error => error.code === 'CATALOG_CHANGED');
  assert.equal((await persistence.load(first.sessionId)).status, 'recovery_required');
});
