import { withIntent } from './fixtures/routing.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import express from 'express';
import { DjinnLlm } from '@djinn-ai/flows/llm';
import { OpenAIModel } from '@djinn-ai/models';
import { DjinnError } from '@djinn-ai/core';

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const completion = () => Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: {
  name: 'select_main', arguments: '{}',
} }] } }] });
const model = (rateLimit, fetch) => new OpenAIModel({
  model: `limit-${randomUUID()}`,
  baseURL: 'http://fixture.invalid/v1',
  apiKey: 'test-credential',
  ...(rateLimit === undefined ? {} : { rateLimit }),
  ...(fetch ? { fetch } : {}),
});
function memoryStore() {
  const sessions = new Map(); const locks = new Map();
  return {
    async exclusive(id, operation) {
      const previous = locks.get(id) ?? Promise.resolve();
      let release;
      const current = new Promise(resolve => { release = resolve; });
      locks.set(id, current); await previous;
      try { return await operation(); }
      finally { release(); if (locks.get(id) === current) locks.delete(id); }
    },
    load: async id => structuredClone(sessions.get(id) ?? null),
    save: async session => { sessions.set(session.id, structuredClone(session)); },
  };
}
const flows = [{ id: 'main', description: 'Task', initial: 'wait', steps: {
  wait: { instructions: 'Process the supplied test input.', onExecute: ({ state }) => { state.set('runs', Number(state.get('runs') ?? 0) + 1); return { type: 'wait', resume: 'wait', instructions: 'Process the supplied test input.' }; }, onUndo() {} },
} }];

for (const useCommonJS of [false, true]) {
  test(`default budget is shared across sessions on the same model instance (${useCommonJS ? 'ESM/CommonJS' : 'multiple runtimes'})`, async () => {
    const store = memoryStore(); let calls = 0;
    const transport = withIntent(async () => { calls++; return completion(); });
    const sharedModel = model(undefined, transport);
    const firstAgent = new DjinnLlm({ model: sharedModel, flows, store });
    const first = await firstAgent.interact({ input: 'begin' });
    const Runtime = useCommonJS ? createRequire(import.meta.url)('../dist/llm/index.cjs').DjinnLlm : DjinnLlm;
    const secondAgent = useCommonJS
      ? firstAgent
      : new Runtime({ model: sharedModel, flows, store });
    const blockedSession = await secondAgent.interact({ input: 'new session' });
    assert.equal(blockedSession.error.code, 'MODEL_THROTTLED');
    assert.equal(blockedSession.error.retryable, true);
    assert.ok(blockedSession.error.retryAfterMs > 5000 && blockedSession.error.retryAfterMs <= 6000);
    assert.equal(blockedSession.status, 'idle');
    const blockedContinuation = await firstAgent.interact({ input: 'continue', token: first.token });
    assert.equal(blockedContinuation.error.code, 'MODEL_THROTTLED'); assert.equal(blockedContinuation.status, 'waiting');
    assert.ok(blockedContinuation.token !== first.token); assert.equal(calls, 1);
    assert.equal((await store.load(first.sessionId)).state.runs, 1);
    await assert.rejects(firstAgent.interact({ input: 'replay', token: first.token }), error => error.code === 'INVALID_TOKEN');
    assert.equal(calls, 1);
  });
}

test('request spacing expires and a throttled session continues with its new token', async () => {
  let calls = 0;
  const agent = new DjinnLlm({ model: model({ requestsPerMinute: 60 }, withIntent(async () => { calls++; return completion(); })), flows, store: memoryStore() });
  const first = await agent.interact({ input: 'begin' });
  const blocked = await agent.interact({ input: 'continue', token: first.token });
  assert.equal(blocked.error.code, 'MODEL_THROTTLED'); assert.equal(calls, 1);
  await delay(blocked.error.retryAfterMs + 20);
  const next = await agent.interact({ input: 'continue', token: blocked.token });
  assert.equal(next.outcome, 'executed'); assert.equal(calls, 2);
});

for (const outcome of ['success', 'network-error', 'invalid-response']) {
  test(`in-flight capacity is released after ${outcome}`, async () => {
    let enter; let release; let calls = 0;
    const entered = new Promise(resolve => { enter = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const agent = new DjinnLlm({ model: model({ requestsPerMinute: 60000, maxConcurrent: 1 }, withIntent(async () => {
      calls++;
      if (calls === 1) {
        enter(); await gate;
        if (outcome === 'network-error') throw new TypeError('test transport failed');
        if (outcome === 'invalid-response') return Response.json({});
      }
      return completion();
    })), flows, store: memoryStore() });
    const pending = agent.interact({ input: 'one' }); await entered;
    const blocked = await agent.interact({ input: 'two' });
    assert.equal(blocked.error.code, 'MODEL_THROTTLED'); assert.equal(calls, 1);
    release(); await pending; await delay(10);
    assert.equal((await agent.interact({ input: 'three', token: blocked.token })).outcome, 'executed');
    assert.equal(calls, 2);
  });
}

test('a configured concurrency limit allows two in flight and prevents a third', async () => {
  let calls = 0; let release; const gate = new Promise(resolve => { release = resolve; });
  const started = [];
  const transport = withIntent(async () => { calls++; started.splice(0).forEach(resolve => resolve()); await gate; return completion(); });
  const agent = new DjinnLlm({ model: model({ requestsPerMinute: 60000, maxConcurrent: 2 }, transport), flows, store: memoryStore() });
  const firstStarted = new Promise(resolve => started.push(resolve));
  const first = agent.interact({ input: 'one' }); await firstStarted; await delay(10);
  const secondStarted = new Promise(resolve => started.push(resolve));
  const second = agent.interact({ input: 'two' }); await secondStarted; await delay(10);
  const third = await agent.interact({ input: 'three' });
  assert.equal(third.error.code, 'MODEL_THROTTLED'); assert.equal(calls, 2);
  release(); await Promise.all([first, second]);
});

for (const retryAfter of ['120', 'http-date', 'invalid']) {
  test(`provider cooldown honors Retry-After ${retryAfter === '120' ? 'seconds' : retryAfter === 'invalid' ? 'fallback' : 'HTTP-date'}`, async () => {
    let calls = 0;
    const store = memoryStore();
    const transport = withIntent(async () => { calls++; return Response.json({}, { status: 429, headers: { 'Retry-After': retryAfter === 'http-date' ? new Date(Date.now() + 120000).toUTCString() : retryAfter } }); });
    const agent = new DjinnLlm({ model: model(undefined, transport), flows, store });
    const first = await agent.interact({ input: 'begin' });
    assert.equal(first.error.code, 'MODEL_RATE_LIMITED');
    assert.ok(first.error.retryAfterMs >= (retryAfter === 'invalid' ? 59000 : 118000));
    const second = await agent.interact({ input: 'retry', token: first.token });
    assert.equal(second.error.code, 'MODEL_THROTTLED'); assert.equal(calls, 1);
    assert.ok(second.error.retryAfterMs > 0); assert.ok(second.token !== first.token);
  });
}

test('short configured cooldown expires without automatically repeating a request', async () => {
  let calls = 0;
  const agent = new DjinnLlm({ model: model({ requestsPerMinute: 60000, cooldownMs: 200 }, withIntent(async () => {
    calls++; return calls === 1 ? Response.json({}, { status: 429 }) : completion();
  })), flows, store: memoryStore() });
  const first = await agent.interact({ input: 'begin' });
  const blocked = await agent.interact({ input: 'retry', token: first.token });
  assert.equal(blocked.error.code, 'MODEL_THROTTLED'); assert.equal(calls, 1);
  await delay(first.error.retryAfterMs + 30); assert.equal(calls, 1);
  assert.equal((await agent.interact({ input: 'retry', token: blocked.token })).outcome, 'executed'); assert.equal(calls, 2);
});

test('a provider 503 with Retry-After also prevents immediate repeated calls', async () => {
  let calls = 0;
  const agent = new DjinnLlm({ model: model(undefined, withIntent(async () => {
    calls++; return Response.json({}, { status: 503, headers: { 'Retry-After': '120' } });
  })), flows, store: memoryStore() });
  const first = await agent.interact({ input: 'begin' });
  assert.equal(first.error.code, 'MODEL_UNAVAILABLE'); assert.ok(first.error.retryAfterMs > 119000);
  assert.equal((await agent.interact({ input: 'retry', token: first.token })).error.code, 'MODEL_THROTTLED'); assert.equal(calls, 1);
});

test('separate model instances maintain independent rate-limit budgets', async () => {
  let calls = 0; const transport = withIntent(async () => { calls++; return completion(); }); const store = memoryStore();
  const first = new DjinnLlm({ model: model({ requestsPerMinute: 10, maxConcurrent: 1 }, transport), flows, store });
  await first.interact({ input: 'first' });
  assert.equal((await first.interact({ input: 'second' })).error.code, 'MODEL_THROTTLED');
  const independent = new DjinnLlm({ model: model({ requestsPerMinute: 10, maxConcurrent: 1 }, transport), flows, store });
  assert.equal((await independent.interact({ input: 'independent' })).outcome, 'executed'); assert.equal(calls, 2);
});

test('HTTP throttles include Retry-After and a fresh usable continuation', async t => {
  let calls = 0;
  const agent = new DjinnLlm({ model: model(undefined, withIntent(async () => { calls++; return completion(); })), flows, store: memoryStore() });
  const app = express();
  app.post('/agent', agent.middleware(), (error, _req, res, _next) => res.status(error.statusCode).json({ error: { code: error.code } }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const post = token => fetch(`http://127.0.0.1:${server.address().port}/agent`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: 'request', ...(token ? { token } : {}) }) });
  const first = await (await post()).json();
  const response = await post(first.token); assert.equal(response.status, 429);
  const second = await response.json(); assert.equal(second.error.code, 'MODEL_THROTTLED');
  assert.ok(Number(response.headers.get('retry-after')) >= 1); assert.ok(second.token !== first.token); assert.equal(calls, 1);
  assert.equal((await post(first.token)).status, 401); assert.equal(calls, 1);
});

test('invalid limits are rejected, and explicit disabling is reserved for controlled tests', async () => {
  for (const rateLimit of [null, [], 'bad', { requestsPerMinute: 0 }, { requestsPerMinute: 1.5 }, { maxConcurrent: -1 }, { cooldownMs: NaN }]) {
    assert.throws(() => new DjinnLlm({ model: model(rateLimit), flows }), error => error instanceof DjinnError && error.code === 'INVALID_MODEL');
  }
  let calls = 0;
  const agent = new DjinnLlm({ model: model(false, withIntent(async () => { calls++; return completion(); })), flows, store: memoryStore() });
  await agent.interact({ input: 'one' }); await agent.interact({ input: 'two' }); assert.equal(calls, 2);
});

test('a valid provider Retry-After replaces the fallback while preserving the local rate budget', async () => {
  const agent = new DjinnLlm({ model: model({ requestsPerMinute: 60000 }, withIntent(async () => Response.json({}, { status: 429, headers: { 'Retry-After': '1' } }))), flows, store: memoryStore() });
  const result = await agent.interact({ input: 'begin' });
  assert.equal(result.error.code, 'MODEL_RATE_LIMITED');
  assert.ok(result.error.retryAfterMs >= 900 && result.error.retryAfterMs <= 1000);
});

test('routing may wait for first-attempt admission without retrying provider operations', async () => {
  const starts = []; const entries = [];
  const agent = new DjinnLlm({ model: model({ requestsPerMinute: 600, maxWaitMs: 300 }, withIntent(async () => { starts.push(performance.now()); return completion(); })), flows, store: memoryStore(), logger: entry => { entries.push(entry); } });
  const first = await agent.interact({ input: 'start' });
  const second = await agent.interact({ input: 'continue', token: first.token });
  assert.equal(second.outcome, 'executed'); assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 90);
  assert.ok(entries.some(entry => entry.event === 'model.request.waiting' && entry.data.modelOperation === 'selection'));
});

test('routing admission is bounded and provider cooldown still rejects immediately', async () => {
  for (const cooldown of [false, true]) {
    let calls = 0;
    const agent = new DjinnLlm({ model: model({ requestsPerMinute: cooldown ? 6000 : 10, maxWaitMs: 50 }, withIntent(async () => { calls++; return cooldown ? new Response('busy', { status: 429, headers: { 'Retry-After': '60' } }) : completion(); })), flows, store: memoryStore() });
    const first = await agent.interact({ input: 'start' });
    const started = performance.now();
    const second = await agent.interact({ input: 'continue', token: first.token });
    assert.equal(second.error.code, 'MODEL_THROTTLED'); assert.equal(calls, 1);
    assert.ok(performance.now() - started < 1000);
  }
  for (const maxWaitMs of [-1, 0.5, NaN, 2147483648]) assert.throws(() => new DjinnLlm({ model: model({ maxWaitMs }), flows }), error => error.code === 'INVALID_MODEL');
});
