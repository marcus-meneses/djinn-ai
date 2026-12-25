import { withIntent } from './fixtures/routing.mjs';
import { routingContext, routingResponse } from './fixtures/routing.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnLlm } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';
import { FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';

const modelConfig = { model: 'conversation-test', baseURL: 'https://fixture.invalid/v1', rateLimit: false };
const flows = [{ id: 'main', description: 'Main', initial: 'reply', steps: {
  reply: { instructions: 'Process the supplied test input.', onExecute: ({ input }) => ({ type: 'wait', resume: 'reply', instructions: 'Process the supplied test input.', output: { message: `Answer: ${input}` } }), onUndo() {} },
} }];
async function fixture(t, options = {}, catalog = flows) {
  const directory = await mkdtemp(join(tmpdir(), 'sybil-conversation-unit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new FlowStore(new FileStoreAdapter(directory)); const prompts = [];
  const fetchFn = withIntent(async (_url, init) => {
    const body = JSON.parse(init.body); const context = routingContext(body); prompts.push(context);
    return routingResponse(body, context.activeFlow ? null : 'main');
  });
  const makeAgent = (overrides = {}) => new DjinnLlm({
    model: new OpenAIModel({ ...modelConfig, fetch: fetchFn }),
    flows: catalog,
    store,
    ...options,
    ...overrides,
  });
  return { store, prompts, makeAgent, agent: makeAgent() };
}

test('transcripts contain completed messages, survive restart, and exclude transport tokens', async t => {
  let observed;
  const catalog = [{ ...flows[0], steps: { reply: { instructions: 'Process the supplied test input.',
    onExecute(context) { observed = context.conversation; return { type: 'wait', resume: 'reply', instructions: 'Process the supplied test input.', output: 'Hello' }; }, onUndo() {},
  } } }];
  const { agent, store, prompts, makeAgent } = await fixture(t, {}, catalog);
  const first = await agent.interact({ input: 'I need a massage appointment' });
  assert.deepEqual(observed, []); assert.deepEqual(prompts[0].recentFlows, []); assert.equal(prompts[0].previousReply, null);
  const expected = [{ role: 'user', content: 'I need a massage appointment' }, { role: 'assistant', content: 'Hello' }];
  assert.deepEqual((await store.load(first.sessionId)).conversation, expected);
  const restarted = makeAgent();
  const second = await restarted.interact({ input: 'What did I ask for?', token: first.token });
  assert.deepEqual(observed, expected); assert.deepEqual(prompts[1].recentFlows, []); assert.equal(prompts[1].previousReply, 'Hello');
  assert.ok(!JSON.stringify((await store.load(first.sessionId)).conversation).includes(first.token));
  observed[0].content = 'local mutation';
  assert.equal((await store.load(first.sessionId)).conversation[0].content, expected[0].content);
  const length = (await store.load(first.sessionId)).conversation.length;
  await assert.rejects(restarted.interact({ input: 'replay', token: first.token }), error => error.code === 'INVALID_TOKEN');
  assert.equal((await store.load(second.sessionId)).conversation.length, length);
});

test('conversation memory has message and character bounds; execution history stays intact', async t => {
  const { agent, store } = await fixture(t, { conversationLimit: 4 });
  let token;
  let result;
  for (let index = 0; index < 5; index++) {
    result = await agent.interact({ input: `${index}:` + 'x'.repeat(8000), ...(token ? { token } : {}) }); token = result.token;
  }
  const snapshot = await store.load(result.sessionId);
  assert.ok(snapshot.conversation.length <= 4);
  assert.ok(snapshot.conversation.reduce((size, message) => size + message.content.length, 0) <= 12000);
  assert.ok(snapshot.conversation.every(message => message.content.length <= 4000));
  assert.equal(snapshot.active.history.length, 5);
});

test('routing excludes application internals and uses a smaller window than steps', async t => {
  let observed;
  const catalog = [{ ...flows[0], steps: { reply: { instructions: 'Process the supplied test input.',
    onExecute(context) {
      observed = context;
      context.state.set('privateBusinessData', 'internal-only-marker');
      return { type: 'wait', resume: 'reply', instructions: 'Process the supplied test input.', output: `Answer: ${context.input}` };
    }, onUndo() {},
  } } }];
  const { agent, store, prompts } = await fixture(t, {}, catalog);
  let result;
  for (let index = 0; index < 6; index++) {
    result = await agent.interact({ input: `${index}:` + 'x'.repeat(900), ...(result ? { token: result.token } : {}) });
  }
  const selection = prompts.at(-1);
  assert.deepEqual(Object.keys(selection).sort(), ['activeFlow', 'flows', 'input', 'intent', 'previousReply', 'recentFlows', 'stepInstructions']);
  assert.equal(selection.activeFlow, 'main');
  assert.deepEqual(selection.flows, [{ id: 'main', description: 'Restart from the beginning — Main' }]);
  assert.deepEqual(selection.recentFlows, []);
  assert.ok(selection.previousReply.startsWith('Answer:'));
  assert.ok(selection.previousReply.length <= 512);
  assert.equal(selection.input.length, 902);
  assert.ok(!JSON.stringify(selection).includes('internal-only-marker'));
  assert.equal(observed.state.get('privateBusinessData'), 'internal-only-marker');
  assert.equal(observed.conversation.length, 10);
  assert.ok(observed.conversation.every(message => message.content.length > 512));
  assert.equal(observed.history.length, 5);
  assert.equal((await store.load(result.sessionId)).conversation.length, 12);
});

test('legacy version-1 snapshots need no migration and recovery does not duplicate conversation', async t => {
  const { agent, store, makeAgent } = await fixture(t);
  const first = await agent.interact({ input: 'first' });
  const legacy = await store.load(first.sessionId); delete legacy.conversation; await store.save(legacy);
  const restarted = makeAgent();
  const second = await restarted.interact({ input: 'second', token: first.token });
  const before = (await store.load(second.sessionId)).conversation;
  assert.equal(before.length, 2); assert.equal(before[0].content, 'second');
  await restarted.recover(second.sessionId);
  assert.deepEqual((await store.load(second.sessionId)).conversation, before);
});

test('conversation memory can be disabled and invalid limits fail early', async t => {
  const { agent, store, prompts } = await fixture(t, { conversationLimit: 0 });
  const first = await agent.interact({ input: 'first' });
  await agent.interact({ input: 'second', token: first.token });
  assert.deepEqual((await store.load(first.sessionId)).conversation, []);
  assert.equal(prompts[1].previousReply, null);
  for (const limit of [-1, 1.5, NaN]) assert.throws(() => new DjinnLlm({ model: new OpenAIModel(modelConfig), flows, conversationLimit: limit }), error => error.code === 'INVALID_CONFIGURATION');
});

test('conversation schemas are validated by the JSON adapter', async t => {
  const { agent, store } = await fixture(t);
  const first = await agent.interact({ input: 'hello' });
  const snapshot = await store.load(first.sessionId);
  snapshot.conversation = [{ role: 'system', content: 'untrusted instruction' }];
  await assert.rejects(store.save(snapshot), error => error.code === 'CORRUPT_SESSION');
});

test('transcript issuance failures do not persist a reply without its replacement token', async t => {
  const { store, makeAgent } = await fixture(t);
  const failing = makeAgent({ store: {
    exclusive: store.exclusive.bind(store), load: store.load.bind(store),
    save: async session => {
      if (session.token) throw new Error('Issuance unavailable');
      return store.save(session);
    },
  } });
  let sessionId;
  await assert.rejects(failing.interact({ input: 'hello' }), error => { sessionId = error.sessionId; return error.code === 'STORAGE_ERROR'; });
  const snapshot = await store.load(sessionId);
  assert.equal(snapshot.token, null);
  assert.deepEqual(snapshot.conversation ?? [], []);
  const recovered = await makeAgent().recover(sessionId);
  assert.ok(recovered.token);
  assert.deepEqual((await store.load(sessionId)).conversation, []);
});
