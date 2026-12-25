import { withIntent } from './fixtures/routing.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DjinnLlm, SubStep } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';

const route = flow => Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: flow === null ? 'continue' : `select_${flow}`, arguments: '{}' } }] } }] });
const text = content => Response.json({ choices: [{ message: { content } }] });
function fixture(step, fetch, rateLimit = false, timeoutMs = 1000) {
  const sessions = new Map(); const entries = [];
  const store = { exclusive: async (_id, op) => op(), load: async id => structuredClone(sessions.get(id) ?? null), save: async session => { sessions.set(session.id, structuredClone(session)); } };
  const model = new OpenAIModel({ model: randomUUID(), baseURL: 'https://fixture.invalid/v1', apiKey: 'fixture-secret', rateLimit, timeoutMs, fetch: withIntent(fetch) });
  const agent = new DjinnLlm({ model, flows: [{ id: 'task', description: 'Task', initial: 'run', steps: { run: step } }], store, logger: entry => { entries.push(entry); } });
  return { agent, entries, store };
}

test('steps use the configured model with the same transport and correlated respond traffic', async () => {
  const requests = [];
  const { agent, entries } = fixture({ instructions: 'Process the supplied test input.',
    async onExecute({ model, input }) {
      const res = await model.respond('Validate the name', input);
      assert.equal(res.ok, true);
      return { type: 'complete', output: res.value };
    }, onUndo() {},
  }, async (url, init) => {
    const body = JSON.parse(init.body); requests.push({ url, headers: Object.fromEntries(init.headers), body });
    return body.tools ? route('task') : text('Ada Lovelace');
  });
  const result = await agent.interact({ input: 'My name is Ada Lovelace' });
  assert.equal(result.output, 'Ada Lovelace'); assert.equal(requests.length, 2);
  assert.equal(requests[1].headers.authorization, 'Bearer fixture-secret');
  assert.ok(requests[1].body.messages[0].content.endsWith('Validate the name'));
  assert.ok(requests[1].body.messages[0].content.startsWith('Process the supplied test input.'));
  assert.equal(JSON.parse(requests[1].body.messages[1].content), 'My name is Ada Lovelace');
  assert.equal(requests[1].body.tools, undefined);
  const traffic = entries.filter(entry => entry.event === 'model.request.started' && entry.data.modelOperation !== 'intent');
  assert.equal(traffic[0].data.modelOperation, 'selection');
  assert.equal(traffic[1].data.modelOperation, 'completion');
  assert.equal(traffic[0].data.interactionId, traffic[1].data.interactionId);
  assert.equal(typeof traffic[1].data.executionId, 'string');
  assert.equal(traffic[1].data.flowId, 'task');
  assert.equal(traffic[1].data.stepId, 'run');
});

test('step calls wait for shared capacity before their first attempt', async () => {
  const starts = [];
  const { agent, entries } = fixture({ instructions: 'Process the supplied test input.',
    async onExecute({ model }) {
      const res = await model.respond('Reply', null);
      assert.equal(res.ok, true);
      return { type: 'complete', output: res.value };
    }, onUndo() {},
  }, async (_url, init) => {
    starts.push(performance.now()); return JSON.parse(init.body).tools ? route('task') : text('Hello');
  }, { requestsPerMinute: 600, maxConcurrent: 1 });
  assert.equal((await agent.interact({ input: 'test' })).output, 'Hello');
  assert.equal(starts.length, 2); assert.ok(starts[1] - starts[0] >= 90);
  assert.ok(entries.some(entry => entry.event === 'model.request.waiting'));
});

for (const [response, expected] of [
  [() => new Response('bad', { status: 503 }), 'MODEL_UNAVAILABLE'],
  [() => new Response('{'), 'MODEL_RESPONSE_INVALID_JSON'],
  [() => text(''), 'MODEL_RESPONSE_SCHEMA'],
  [() => Response.json({ choices: [{ message: { refusal: 'private reason' } }] }), 'MODEL_REFUSED'],
]) {
  test(`step can handle ${expected} with a wait transition and a fresh token, without retry`, async () => {
    let calls = 0;
    const { agent, store } = fixture({ instructions: 'Process the supplied test input.',
      async onExecute({ model, state }) {
        state.set('draft', true);
        const res = await model.respond('Validate', 'input');
        assert.equal(res.ok, false);
        assert.equal(res.problem.code, expected);
        return { type: 'wait', resume: 'run', instructions: 'Retry later.', output: 'Please try again later' };
      }, onUndo() {},
    }, async (_url, init) => { calls++; return JSON.parse(init.body).tools ? route('task') : response(); });
    const result = await agent.interact({ input: 'test' });
    assert.equal(result.status, 'waiting'); assert.ok(result.token);
    assert.equal(calls, 2); assert.equal((await store.load(result.sessionId)).state.draft, true);
  });
}

test('step provider cooldown is shared with routing and never retried', async () => {
  let calls = 0;
  const { agent } = fixture({ instructions: 'Process the supplied test input.',
    async onExecute({ model }) {
      const res = await model.respond('Reply', null);
      assert.equal(res.ok, false);
      assert.equal(res.problem.code, 'MODEL_RATE_LIMITED');
      return { type: 'wait', resume: 'run', instructions: 'Retry later.' };
    }, onUndo() {},
  }, async (_url, init) => { calls++; return JSON.parse(init.body).tools ? route('task') : new Response('busy', { status: 429, headers: { 'Retry-After': '60' } }); }, { requestsPerMinute: 6000 });
  const first = await agent.interact({ input: 'test' });
  const second = await agent.interact({ input: 'test again', token: first.token });
  assert.equal(second.error.code, 'MODEL_THROTTLED'); assert.equal(second.status, 'waiting');
  assert.equal(calls, 2); assert.notEqual(first.token, second.token);
});

test('selection waiting is bounded and never sends a routing call when its budget exceeds the timeout', async () => {
  let calls = 0;
  const { agent } = fixture({ instructions: 'Process the supplied test input.',
    onExecute() { throw new Error('No step should execute'); }, onUndo() {},
  }, async () => { calls++; return route('task'); }, { requestsPerMinute: 10 }, 10);
  const result = await agent.interact({ input: 'test' });
  assert.equal(result.status, 'idle');
  assert.equal(result.error.code, 'MODEL_THROTTLED');
  assert.equal(calls, 0);
});



const decisionSchema = {
  type: 'object',
  properties: { valid: { type: 'boolean' }, name: { type: ['string', 'null'] } },
  required: ['valid', 'name'], additionalProperties: false,
};

test('respond returns validated typed data through a substep and preserves scoped diagnostics', async () => {
  let childContext; let calls = 0;
  class Validate extends SubStep {
  instructions = 'Process the supplied substep input.';

    async run(context) { childContext = context; return context.model.respond('Return JSON', context.input, decisionSchema); }
  }
  const { agent, entries } = fixture({ instructions: 'Process the supplied test input.',
    async onExecute(context) { return { type: 'complete', output: await context.runSubStep(new Validate(), context.input) }; }, onUndo() {},
  }, async (_url, init) => { calls++; return JSON.parse(init.body).tools ? route('task') : text('{"valid":true,"name":"Ada"}'); });
  const result = await agent.interact({ input: 'Ada' });
  assert.deepEqual(result.output, { ok: true, value: { valid: true, name: 'Ada' } });
  assert.equal(calls, 2);
  const traffic = entries.find(entry => entry.event === 'model.request.started' && entry.data.substep === 'Validate');
  assert.equal(traffic.data.modelOperation, 'completion');
  assert.equal(traffic.data.executionId, childContext.executionId);
  await assert.rejects(async () => childContext.model.respond('Expired', null), error => error.code === 'SUBSTEP_CONTEXT_CLOSED');
});

test('respond without a schema returns text and does not require application try/catch', async () => {
  const { agent } = fixture({ instructions: 'Process the supplied test input.', async onExecute({ model }) { return { type: 'complete', output: await model.respond('Greet', null) }; }, onUndo() {} },
    async (_url, init) => JSON.parse(init.body).tools ? route('task') : text('Hello, I am Sybil.'));
  assert.deepEqual((await agent.interact({ input: null })).output, { ok: true, value: 'Hello, I am Sybil.' });
});

for (const [name, reply, code] of [
  ['bad JSON', () => text('{private-provider-data'), 'MODEL_RESPONSE_INVALID_JSON'],
  ['wrong field type', () => text('{"valid":"true","name":"Ada"}'), 'MODEL_RESPONSE_SCHEMA'],
  ['missing field', () => text('{"valid":true}'), 'MODEL_RESPONSE_SCHEMA'],
  ['extra field', () => text('{"valid":true,"name":"Ada","secret":"private-provider-data"}'), 'MODEL_RESPONSE_SCHEMA'],
  ['wrong root', () => text('[]'), 'MODEL_RESPONSE_SCHEMA'],
  ['empty reply', () => text(''), 'MODEL_RESPONSE_SCHEMA'],
  ['provider outage', () => new Response('private-provider-data', { status: 503 }), 'MODEL_UNAVAILABLE'],
  ['network failure', () => { throw new TypeError('private-provider-data'); }, 'MODEL_NETWORK_ERROR'],
  ['refusal', () => Response.json({ choices: [{ message: { refusal: 'private-provider-data' } }] }), 'MODEL_REFUSED'],
]) {
  test(`respond normalizes ${name} into a safe result without retry or loss of continuation`, async () => {
    let calls = 0;
    const { agent, entries } = fixture({ instructions: 'Process the supplied test input.',
      async onExecute({ model }) { return { type: 'wait', resume: 'run', instructions: 'Retry later.', output: await model.respond('Validate', 'Ada', decisionSchema) }; }, onUndo() {},
    }, async (_url, init) => { calls++; return JSON.parse(init.body).tools ? route('task') : reply(); });
    const result = await agent.interact({ input: 'Ada' });
    assert.equal(result.status, 'waiting'); assert.ok(result.token);
    assert.equal(result.output.ok, false); assert.equal(result.output.problem.code, code);
    assert.equal(result.output.problem.retryable, code !== 'MODEL_REFUSED');
    assert.ok(!JSON.stringify(result).includes('private-provider-data')); assert.equal(calls, 2);
    assert.ok(entries.some(entry => entry.event === 'model.request.failed' && entry.data.code === code));
    assert.ok(!entries.some(entry => entry.event === 'model.completion.completed'));
  });
}

test('respond accepts a nullable field without coercing the response', async () => {
  const { agent } = fixture({ instructions: 'Process the supplied test input.', async onExecute({ model }) { return { type: 'complete', output: await model.respond('Validate', null, decisionSchema) }; }, onUndo() {} },
    async (_url, init) => JSON.parse(init.body).tools ? route('task') : text('{"valid":false,"name":null}'));
  assert.deepEqual((await agent.interact({ input: null })).output, { ok: true, value: { valid: false, name: null } });
});

test('respond decodes markdown-fenced JSON cleanly', async () => {
  const fenced = '<think>Reasoning about input</think>\n```json\n{"valid":true,"name":"Ada"}\n```';
  const { agent } = fixture({ instructions: 'Process the supplied test input.',
    async onExecute({ model }) { return { type: 'complete', output: await model.respond('Validate', 'Ada', decisionSchema) }; }, onUndo() {},
  }, async (_url, init) => JSON.parse(init.body).tools ? route('task') : text(fenced));
  assert.deepEqual((await agent.interact({ input: 'Ada' })).output, { ok: true, value: { valid: true, name: 'Ada' } });
});

for (const schema of [{ type: 'not-a-type' }, { $async: true, type: 'string' }, { type: 'object', madeUpKeyword: true }]) {
  test('invalid response contracts fail the parent before a completion request is made', async () => {
    let calls = 0;
    const { agent, entries } = fixture({ instructions: 'Process the supplied test input.',
      async onExecute({ model }) { await model.respond('Validate', null, schema); return { type: 'complete' }; }, onUndo() {},
    }, async () => { calls++; return route('task'); });
    await assert.rejects(agent.interact({ input: null }), error => error.code === 'STEP_FAILED');
    assert.equal(calls, 1);
    assert.ok(!entries.some(entry => entry.event === 'model.request.started' && entry.data.modelOperation === 'completion'));
  });
}

test('respond preserves programming errors rather than turning them into model unavailability', async () => {
  let calls = 0;
  const { agent } = fixture({ instructions: 'Process the supplied test input.', async onExecute({ model }) { await model.respond('', null); return { type: 'complete' }; }, onUndo() {} },
    async () => { calls++; return route('task'); });
  await assert.rejects(agent.interact({ input: null }), error => error.code === 'STEP_FAILED');
  assert.equal(calls, 1);
});

test('respond timeout settles the nested substep and returns a usable waiting parent', async () => {
  let calls = 0;
  class Validate extends SubStep {
  instructions = 'Process the supplied substep input.';
 run({ model }) { return model.respond('Validate', null, decisionSchema); } }
  const { agent } = fixture({ instructions: 'Process the supplied test input.',
    async onExecute(context) { return { type: 'wait', resume: 'run', instructions: 'Retry later.', output: await context.runSubStep(new Validate(), null) }; }, onUndo() {},
  }, async (_url, { body, signal }) => {
    calls++;
    if (JSON.parse(body).tools) return route('task');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(text('{}')), 1000);
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    });
  }, false, 20);
  const result = await agent.interact({ input: 'Ada' });
  assert.equal(result.output.problem.code, 'MODEL_TIMEOUT'); assert.equal(result.output.ok, false);
  assert.equal(result.status, 'waiting'); assert.ok(result.token); assert.equal(calls, 2);
});

test('respond retains provider cooldown metadata and shares the budget with subsequent routing', async () => {
  let calls = 0;
  const { agent } = fixture({ instructions: 'Process the supplied test input.',
    async onExecute({ model }) { return { type: 'wait', resume: 'run', instructions: 'Retry later.', output: await model.respond('Validate', null) }; }, onUndo() {},
  }, async (_url, init) => { calls++; return JSON.parse(init.body).tools ? route('task') : new Response('busy', { status: 429, headers: { 'Retry-After': '60' } }); }, { requestsPerMinute: 6000 });
  const first = await agent.interact({ input: null });
  assert.equal(first.output.problem.code, 'MODEL_RATE_LIMITED'); assert.ok(first.output.problem.retryAfterMs > 59000);
  const second = await agent.interact({ input: null, token: first.token });
  assert.equal(second.error.code, 'MODEL_THROTTLED'); assert.equal(calls, 2);
});
