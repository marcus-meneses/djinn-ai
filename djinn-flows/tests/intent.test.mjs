import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DjinnLlm } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';
import { State } from '@djinn-ai/core';

const text = (content, finish_reason = 'stop') => Response.json({ choices: [{ message: { content }, finish_reason }] });
const route = name => Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name, arguments: '{}' } }] } }] });
function fixture(fetch, overrides = {}, catalog) {
  const sessions = new Map(); const entries = []; let executions = 0;
  const store = { exclusive: async (_id, operation) => operation(), load: async id => structuredClone(sessions.get(id) ?? null), save: async session => { sessions.set(session.id, structuredClone(session)); } };
  const flows = [{ id: 'reservation', description: 'Make a reservation.', initial: 'ask', steps: {
    ask: { instructions: 'Ask for a name.', onExecute() { executions++; return { type: 'wait', resume: 'collect', instructions: 'Expect a personal name.', output: 'Name?' }; }, onUndo() {} },
    collect: { instructions: 'Expect a personal name.', onExecute({ input }) { executions++; return { type: 'complete', output: input }; }, onUndo() {} },
  } }];
  const model = new OpenAIModel({ model: randomUUID(), baseURL: 'https://fixture.invalid/v1', rateLimit: false, fetch, ...overrides });
  const agent = new DjinnLlm({ model, flows: catalog ?? flows, store, logger: entry => { entries.push(entry); }, state: new State({ private: 'private-marker' }) });
  return { agent, store, entries, executions: () => executions };
}

test('extracts a compact intent before routing original input, then resumes the waiting step', async () => {
  const requests = [];
  const { agent, store, entries, executions } = fixture(async (_url, init) => {
    const body = JSON.parse(init.body); requests.push(body);
    const context = JSON.parse(body.messages[1].content);
    assert.ok(!init.body.includes('private-marker'));
    if (!body.tools) {
      assert.equal(body.max_tokens, 512);
      assert.ok(body.messages[0].content.length < 250);
      assert.match(body.messages[0].content, /Omit reasoning steps in the response and return only the result\./);
      assert.deepEqual(Object.keys(context).sort(), ['expected', 'input', 'previousReply']);
      if (context.input === 'Marcus') {
        assert.equal(context.expected, 'Expect a personal name.');
        assert.equal(context.previousReply, 'Name?');
      } else { assert.equal(context.expected, null); assert.equal(context.previousReply, null); }
      return text(context.input === 'Marcus' ? 'Provide a booking name.' : 'Request a booking.');
    }
    assert.equal(context.intent, context.input === 'Marcus' ? 'Provide a booking name.' : 'Request a booking.');
    return route(context.activeFlow ? 'continue' : 'select_reservation');
  });
  const first = await agent.interact({ input: 'Reserve' });
  const second = await agent.interact({ input: 'Marcus', token: first.token });
  assert.equal(second.output, 'Marcus'); assert.equal(executions(), 2);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests.map(body => !!body.tools), [false, true, false, true]);
  assert.equal(JSON.parse(requests[1].messages[1].content).input, 'Reserve');
  assert.equal(JSON.parse(requests[3].messages[1].content).input, 'Marcus');
  assert.ok(!JSON.stringify(await store.load(second.sessionId)).includes('Provide a booking name.'));
  const traffic = entries.filter(entry => entry.event === 'model.request.started');
  assert.deepEqual(traffic.map(entry => entry.data.modelOperation), ['intent', 'selection', 'intent', 'selection']);
  assert.equal(traffic[0].data.interactionId, traffic[1].data.interactionId);
  assert.equal(traffic[0].data.flowId, null);
  assert.equal(traffic[2].data.flowId, 'reservation');
  assert.equal(traffic[2].data.stepId, 'collect');
  assert.equal(traffic[3].data.flowId, 'reservation');
  assert.equal(traffic[3].data.stepId, 'collect');
  assert.ok(!JSON.stringify(requests).includes(first.token));
});

for (const [label, reply, code] of [
  ['empty', () => text(''), 'MODEL_INTENT_INVALID'],
  ['too long', () => text('x'.repeat(161)), 'MODEL_INTENT_INVALID'],
  ['multiline', () => text('Book\na reservation'), 'MODEL_INTENT_INVALID'],
  ['truncated', () => text('Book', 'length'), 'MODEL_INTENT_INVALID'],
  ['refused', () => Response.json({ choices: [{ message: { refusal: 'private refusal' } }] }), 'MODEL_REFUSED'],
  ['malformed', () => new Response('{'), 'MODEL_RESPONSE_INVALID_JSON'],
  ['provider failure', () => new Response('private error', { status: 503 }), 'MODEL_UNAVAILABLE'],
]) {
  test(`intent ${label} stops before routing or steps and issues a safe replacement token`, async () => {
    let calls = 0;
    const { agent, executions } = fixture(async () => { calls++; return reply(); });
    const result = await agent.interact({ input: 'Reserve' });
    assert.equal(result.outcome, 'selection_failed'); assert.equal(result.error.code, code);
    assert.equal(result.status, 'idle'); assert.ok(result.token);
    assert.equal(calls, 1); assert.equal(executions(), 0);
    assert.ok(!JSON.stringify(result).includes('private'));
  });
}

test('intent timeout preserves a waiting flow and consumes the old token without retry', async () => {
  let calls = 0;
  const { agent, store, executions } = fixture(async (_url, init) => {
    calls++;
    if (calls === 1) return text('Request a booking.');
    if (calls === 2) return route('select_reservation');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(text('Late intent.')), 1000);
      const abort = () => { clearTimeout(timer); reject(init.signal.reason); };
      if (init.signal.aborted) abort(); else init.signal.addEventListener('abort', abort, { once: true });
    });
  }, { timeoutMs: 20 });
  const first = await agent.interact({ input: 'Reserve' });
  const failed = await agent.interact({ input: 'Marcus', token: first.token });
  assert.equal(failed.error.code, 'MODEL_TIMEOUT'); assert.equal(failed.status, 'waiting');
  assert.notEqual(failed.token, first.token); assert.equal(calls, 3); assert.equal(executions(), 1);
  assert.equal((await store.load(first.sessionId)).active.position, 'collect');
  await assert.rejects(agent.interact({ input: 'replay', token: first.token }), error => error.code === 'INVALID_TOKEN');
});

test('intent and selection share pacing while a new interaction is throttled before intent', async () => {
  const starts = [];
  const { agent, entries } = fixture(async (_url, init) => {
    starts.push(performance.now()); return JSON.parse(init.body).tools ? route('select_reservation') : text('Request a booking.');
  }, { rateLimit: { requestsPerMinute: 600 } });
  const first = await agent.interact({ input: 'Reserve' });
  assert.equal(first.outcome, 'executed'); assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 90);
  const blocked = await agent.interact({ input: 'Marcus', token: first.token });
  assert.equal(blocked.error.code, 'MODEL_THROTTLED'); assert.equal(blocked.status, 'waiting');
  assert.equal(starts.length, 2);
  assert.ok(entries.some(entry => entry.event === 'model.request.waiting' && entry.data.modelOperation === 'selection'));
});


test('a readable nine-word intent is accepted without requiring an exact word count', async () => {
  const intent = 'User wants to provide a personal name for reservation.';
  let calls = 0;
  const { agent } = fixture(async (_url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    if (!body.tools) {
      return text(`<think>Analyzing user message</think>\n<think>Confirming action</think>\n${intent}`);
    }
    assert.deepEqual(Object.keys(JSON.parse(body.messages[1].content)).sort(), ['activeFlow', 'input', 'intent', 'previousReply', 'recentFlows', 'stepInstructions']);
    assert.equal(JSON.parse(body.messages[1].content).intent, intent);
    return route('select_reservation');
  });
  assert.equal((await agent.interact({ input: 'Reserve' })).outcome, 'executed');
  assert.equal(calls, 2);
});

test('greetings remain distinct from the expected name answer during intent extraction', async () => {
  let calls = 0;
  const { agent } = fixture(async (_url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    const context = JSON.parse(body.messages[1].content);
    if (!body.tools) {
      if (context.input === 'hello') {
        assert.equal(context.expected, 'Expect a personal name.');
        assert.match(body.messages[0].content, /Prioritize the actual message/);
        assert.match(body.messages[0].content, /context only resolves ambiguity/);
        assert.match(body.messages[0].content, /hi => greet/);
        return text('Greet the assistant.');
      }
      return text('Request a booking.');
    }
    if (context.input === 'hello') {
      assert.equal(context.intent, 'Greet the assistant.');
      // Plain text resembling a tool call remains invalid, even with a valid intent.
      return text('select_reservation{}');
    }
    return route('select_reservation');
  });
  const first = await agent.interact({ input: 'Reserve' });
  const second = await agent.interact({ input: 'hello', token: first.token });
  assert.equal(second.error.code, 'MODEL_TOOL_CALL_MISSING');
  assert.equal(second.status, 'waiting');
  assert.equal(calls, 4);
});


test('greeting intent selects a meaningful stable flow tool regardless of catalog order', async () => {
  const smalltalk = { id: 'smalltalk', description: 'Greetings and conversation.', initial: 'reply', steps: {
    reply: { instructions: 'Reply to a greeting.', onExecute: () => ({ type: 'complete', output: 'Hello!' }), onUndo() {} },
  } };
  const reservation = { id: 'reservation', description: 'Create a reservation.', initial: 'ask', steps: {
    ask: { instructions: 'Ask for a name.', onExecute: () => ({ type: 'complete' }), onUndo() {} },
  } };
  for (const catalog of [[reservation, smalltalk], [smalltalk, reservation]]) {
    const { agent } = fixture(async (_url, init) => {
      const body = JSON.parse(init.body);
      const context = JSON.parse(body.messages[1].content);
      if (!body.tools) {
        assert.match(body.messages[0].content, /Name the intent, not the words/);
        assert.match(body.messages[0].content, /hi => greet/);
        assert.equal(body.max_tokens, 512);
        return text('greet');
      }
      assert.equal(context.input, 'hi'); assert.equal(context.intent, 'greet');
      assert.ok(body.messages[0].content.length < 200);
      assert.ok(body.tools.some(tool => tool.function.name === 'select_smalltalk'));
      assert.ok(body.tools.some(tool => tool.function.name === 'select_reservation'));
      assert.ok(!body.tools.some(tool => /^flow_\d+$/.test(tool.function.name)));
      return route('select_smalltalk');
    }, {}, catalog);
    const result = await agent.interact({ input: 'hi' });
    assert.equal(result.outcome, 'executed'); assert.equal(result.output, 'Hello!');
  }
});
