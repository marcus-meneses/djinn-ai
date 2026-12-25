import { withIntent } from './fixtures/routing.mjs';
import { routingContext, routingResponse } from './fixtures/routing.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnLlm } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';
import { State, DjinnError, FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import express from 'express';

const noop = async () => {};
const step = run => ({ instructions: 'Process the supplied test input.', onExecute: run, onUndo: noop });
const choose = { select: async ({ activeFlow, flows }) => activeFlow ? null : (flows[0]?.id ?? null) };
const connection = { model: 'test-model', baseURL: 'http://llm.test/v1', apiKey: 'test-only-secret', rateLimit: false };
function fetchFor(selector) {
  return async (_url, request) => {
    const body = JSON.parse(request.body);
    const context = routingContext(body);
    const flow = await selector.select(context);
    return routingResponse(body, flow);
  };
}
function runtime(selector, flows, options = {}) {
  const { initialState, ...rest } = options;
  return new DjinnLlm({
    model: new OpenAIModel({ ...connection, fetch: withIntent(fetchFor(selector)) }),
    flows,
    ...(initialState ? { state: new State(initialState) } : {}),
    ...rest,
  });
}

const flow = (steps, extras = {}) => ({ id: 'main', description: 'Main task', initial: 'start', steps, ...extras });
async function fixture(t, flows, model = choose, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'sybil-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new FlowStore(new FileStoreAdapter(directory));
  return { directory, store, agent: runtime(model, flows, { store, ...options }) };
}
const expectCode = code => error => error instanceof DjinnError && error.code === code;
const waitingFlow = () => flow({
  start: step(() => ({ type: 'wait', resume: 'finish', instructions: 'Expect a name.', result: 'prepared', output: 'Name?' })),
  finish: step(({ input }) => ({ type: 'complete', output: input })),
});

test('multiple steps, conditional transitions, state and history', async t => {
  const { agent, store } = await fixture(t, [flow({
    start: step(({ state }) => { state.set('count', 1); return { type: 'next', step: 'finish', result: 7 }; }),
    finish: step(({ state, history, executionId }) => {
      assert.equal(state.get('count'), 1); assert.equal(history[0].result, 7); assert.ok(executionId);
      return { type: 'complete', output: 'done' };
    }),
  })]);
  const result = await agent.interact({ input: 'go' });
  assert.equal(result.status, 'completed'); assert.equal(result.output, 'done');
  assert.equal((await store.load(result.sessionId)).archive[0].history.length, 2);
});

test('wait, restart, token rotation, hash-only persistence, replay rejection', async t => {
  const flows = [waitingFlow()];
  const { agent, store, directory } = await fixture(t, flows);
  const first = await agent.interact({ input: 'start' });
  assert.equal(first.status, 'waiting');
  const raw = await readFile(join(directory, `${first.sessionId}.json`), 'utf8');
  assert.ok(!raw.includes(first.token));
  const restarted = runtime(choose, flows, { store: new FlowStore(new FileStoreAdapter(directory)) });
  const second = await restarted.interact({ token: first.token, input: 'Ada' });
  assert.equal(second.output, 'Ada'); assert.notEqual(first.token, second.token);
  await assert.rejects(agent.interact({ token: first.token, input: 'replay' }), expectCode('INVALID_TOKEN'));
  assert.equal((await store.load(first.sessionId)).generation, 2);
});

test('concurrent requests across adapter instances consume token exactly once', async t => {
  let calls = 0;
  const flows = [flow({ start: step(() => ({ type: 'wait', resume: 'finish', instructions: 'Wait for input.' })), finish: step(async () => {
    calls++; await new Promise(resolve => setTimeout(resolve, 20)); return { type: 'complete' };
  }) })];
  const { agent, directory } = await fixture(t, flows);
  const first = await agent.interact({ input: null });
  const other = runtime(choose, flows, { store: new FlowStore(new FileStoreAdapter(directory)) });
  const results = await Promise.allSettled([agent, other].map(a => a.interact({ token: first.token, input: null })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1); assert.equal(calls, 1);
});

test('model only sees permitted flows and cannot select an unauthorized flow', async t => {
  let invalid = false;
  const blocked = flow({ start: step(() => ({ type: 'complete' })) }, { id: 'blocked' });
  const model = { select: async ({ activeFlow, flows }) => {
    if (activeFlow) { assert.deepEqual(flows.map(f => f.id), ['main']); return invalid ? 'blocked' : null; }
    return 'main';
  } };
  const { agent, store } = await fixture(t, [waitingFlow(), blocked], model);
  const first = await agent.interact({ input: null }); invalid = true;
  const rejected = await agent.interact({ token: first.token, input: null });
  assert.equal(rejected.outcome, 'selection_failed');
  assert.equal(rejected.error.code, 'MODEL_SELECTION_NOT_PERMITTED');
  assert.equal((await store.load(first.sessionId)).active.flow, 'main');
});

test('suspension preserves position and resumes after interrupt finishes', async t => {
  const interrupt = flow({ start: step(() => ({ type: 'complete', output: 'checked' })) },
    { id: 'check', interrupts: { main: 'suspend' } });
  const model = { select: async ({ input, activeFlow }) => input === 'check' ? 'check' : (activeFlow ? null : 'main') };
  const { agent, store } = await fixture(t, [waitingFlow(), interrupt], model);
  const first = await agent.interact({ input: null });
  const interrupted = await agent.interact({ input: 'check', token: first.token });
  assert.equal(interrupted.status, 'waiting'); assert.equal(interrupted.output, 'checked');
  assert.equal((await store.load(first.sessionId)).active.position, 'finish');
  const final = await agent.interact({ input: 'Ada', token: interrupted.token });
  assert.equal(final.output, 'Ada'); assert.equal(final.status, 'completed');
});

test('compensation runs in reverse order before interrupting flow', async t => {
  const events = [];
  const main = flow({
    start: { instructions: 'Process the supplied test input.', onExecute: () => ({ type: 'next', step: 'wait', result: 1 }), onUndo: async (_, result) => { events.push(result); } },
    wait: { instructions: 'Process the supplied test input.', onExecute: () => ({ type: 'wait', resume: 'wait', instructions: 'Wait for input.', result: 2 }), onUndo: async (_, result) => { events.push(result); } },
  });
  const cancel = flow({ start: step(() => { events.push('cancel'); return { type: 'complete' }; }) },
    { id: 'cancel', interrupts: { main: 'compensate' } });
  const { agent, store } = await fixture(t, [main, cancel], { select: async ({ input }) => input === 'cancel' ? 'cancel' : 'main' });
  const first = await agent.interact({ input: null });
  await agent.interact({ input: 'cancel', token: first.token });
  assert.deepEqual(events, [2, 1, 'cancel']);
  assert.equal((await store.load(first.sessionId)).archive[0].status, 'terminated');
});

test('failed compensation requires explicit retry; completed undos do not repeat', async t => {
  let fail = true; const undos = [];
  const main = flow({
    start: { instructions: 'Process the supplied test input.', onExecute: () => ({ type: 'next', step: 'wait' }), onUndo: async () => { if (fail) throw Error('private'); undos.push('start'); } },
    wait: { instructions: 'Process the supplied test input.', onExecute: () => ({ type: 'wait', resume: 'wait', instructions: 'Wait for input.' }), onUndo: async () => { undos.push('wait'); } },
  });
  const cancel = flow({ start: step(() => ({ type: 'complete' })) }, { id: 'cancel', interrupts: { main: 'compensate' } });
  const model = { select: async ({ input }) => input === 'cancel' ? 'cancel' : 'main' };
  const { agent, store } = await fixture(t, [main, cancel], model);
  const first = await agent.interact({ input: null });
  await assert.rejects(agent.interact({ input: 'cancel', token: first.token }), expectCode('COMPENSATION_FAILED'));
  assert.equal((await store.load(first.sessionId)).status, 'compensation_failed');
  await assert.rejects(agent.recover(first.sessionId), expectCode('RECOVERY_REQUIRED'));
  fail = false;
  const recovered = await agent.recover(first.sessionId, { retryCompensation: true });
  const final = await agent.interact({ token: recovered.token, input: null });
  assert.equal(final.status, 'completed'); assert.deepEqual(undos, ['wait', 'start']);
});

test('step failure never auto retries and authorized retry keeps idempotency key', async t => {
  const ids = []; let fail = true;
  const { agent, store } = await fixture(t, [flow({ start: step(({ executionId }) => {
    ids.push(executionId); if (fail) throw Error('secret'); return { type: 'complete' };
  }) })]);
  let id;
  await assert.rejects(agent.interact({ input: null }), error => { id = error.sessionId; return error.code === 'STEP_FAILED'; });
  const session = await store.load(id);
  assert.equal(session.active.history[0].status, 'failed'); assert.equal(session.token, null);
  assert.ok(!JSON.stringify(session).includes('secret'));
  await assert.rejects(agent.recover(id), expectCode('RECOVERY_REQUIRED'));
  fail = false;
  const recovered = await agent.recover(id, { run: { action: 'retry' } });
  await agent.interact({ input: null, token: recovered.token });
  assert.equal(ids.length, 2); assert.equal(ids[0], ids[1]);
});

test('crash after side effect requires reconciliation, not automatic repetition', async t => {
  let effects = 0; let breakSave = true;
  const flows = [flow({ start: step(() => { effects++; return { type: 'complete', output: 'done' }; }) })];
  const { store } = await fixture(t, flows);
  const failing = { exclusive: store.exclusive.bind(store), load: store.load.bind(store), save: async session => {
    if (breakSave && session.active?.history.at(-1)?.status === 'completed') throw Error('disk full');
    await store.save(session);
  } };
  const agent = runtime(choose, flows, { store: failing });
  let id;
  await assert.rejects(agent.interact({ input: null }), error => { id = error.sessionId; return error.code === 'STORAGE_ERROR'; });
  assert.equal((await store.load(id)).active.history[0].status, 'running');
  const restarted = runtime(choose, flows, { store });
  await assert.rejects(restarted.recover(id), expectCode('RECOVERY_REQUIRED'));
  breakSave = false;
  const recovered = await restarted.recover(id, { run: { action: 'complete', outcome: { type: 'complete', output: 'reconciled' } } });
  await restarted.interact({ token: recovered.token, input: null });
  assert.equal(effects, 1);
});

test('failed token consumption prevents model and step execution', async t => {
  let calls = 0;
  const { store } = await fixture(t, []);
  const agent = runtime({ select: async () => { calls++; return null; } }, [], {
    store: { exclusive: store.exclusive.bind(store), load: store.load.bind(store), save: async () => { throw Error('disk full'); } },
  });
  await assert.rejects(agent.interact({ input: null }), expectCode('STORAGE_ERROR')); assert.equal(calls, 0);
});

test('lost successful response can be recovered and invalidates undelivered token', async t => {
  const { agent } = await fixture(t, [waitingFlow()]);
  const lost = await agent.interact({ input: null });
  const replacement = await agent.recover(lost.sessionId);
  await assert.rejects(agent.interact({ input: null, token: lost.token }), expectCode('INVALID_TOKEN'));
  assert.equal((await agent.interact({ input: 'Ada', token: replacement.token })).output, 'Ada');
});

test('expired and malformed tokens are rejected', async t => {
  const { agent, store } = await fixture(t, [waitingFlow()]);
  const first = await agent.interact({ input: null });
  const session = await store.load(first.sessionId); session.token.expiresAt = 0; await store.save(session);
  await assert.rejects(agent.interact({ input: null, token: first.token }), expectCode('EXPIRED_TOKEN'));
  for (const token of ['', '../../secret', 5, null]) await assert.rejects(agent.interact({ input: null, token }), expectCode('INVALID_TOKEN'));
});

test('invalid transitions fail explicitly and loops are bounded', async t => {
  const { agent } = await fixture(t, [flow({ start: step(() => ({ type: 'next', step: 'unknown' })) })]);
  await assert.rejects(agent.interact({ input: null }), expectCode('STEP_FAILED'));
  const loop = await fixture(t, [flow({ start: step(() => ({ type: 'next', step: 'start' })) })], choose, { maxSteps: 3 });
  await assert.rejects(loop.agent.interact({ input: null }), expectCode('STEP_LIMIT'));
});

test('session ID traversal, incompatible schemas, and corrupt files are rejected', async t => {
  const { agent, store, directory } = await fixture(t, [waitingFlow()]);
  await assert.rejects(store.load('../private'), expectCode('INVALID_SESSION_ID'));
  const first = await agent.interact({ input: null });
  const file = join(directory, `${first.sessionId}.json`);
  const session = await store.load(first.sessionId);
  await writeFile(file, JSON.stringify({ ...session, version: 99 }));
  await assert.rejects(store.load(first.sessionId), expectCode('SCHEMA_VERSION'));
  await writeFile(file, '{'); await assert.rejects(store.load(first.sessionId), expectCode('CORRUPT_SESSION'));
  await writeFile(file, JSON.stringify({ ...session, active: { history: [] } }));
  await assert.rejects(store.load(first.sessionId), expectCode('CORRUPT_SESSION'));
});

test('non-JSON input and invalid flow definitions are rejected', async t => {
  const { agent } = await fixture(t, []);
  await assert.rejects(agent.interact({ input: new Date() }), expectCode('INVALID_DATA'));
  assert.throws(() => runtime(choose, [flow({ start: { instructions: 'Process the supplied test input.', run: noop } })]), expectCode('INVALID_FLOW'));
});

test('Express middleware returns documented HTTP payloads and error codes', async t => {
  const { agent } = await fixture(t, [waitingFlow()]);
  const app = express();
  app.post('/agent', agent.middleware(), (error, _req, res, _next) => {
    res.status(error.statusCode).json({ error: { code: error.code, message: error.message } });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const endpoint = `http://127.0.0.1:${server.address().port}/agent`;
  const post = body => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const first = await post({ input: 'start' }); assert.equal(first.status, 200); assert.equal(first.headers.get('cache-control'), 'no-store');
  const body = await first.json();
  assert.equal((await (await post({ input: 'Ada', token: body.token })).json()).output, 'Ada');
  assert.equal((await post({ input: 'replay', token: body.token })).status, 401);
  assert.equal((await post({})).status, 400);
});

test('interrupting request cannot select or undo while a step is running', async t => {
  let entered; let release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const events = [];
  const main = flow({
    start: step(() => ({ type: 'wait', resume: 'slow', instructions: 'Wait for input.' })),
    slow: { instructions: 'Process the supplied test input.', onExecute: async () => { events.push('run'); entered(); await gate; events.push('finished'); return { type: 'wait', resume: 'slow', instructions: 'Wait for input.' }; },
      onUndo: () => { events.push('undo'); } },
  });
  const cancel = flow({ start: step(() => ({ type: 'complete' })) }, { id: 'cancel', interrupts: { main: 'compensate' } });
  const model = { select: async ({ input, activeFlow }) => { events.push(`select:${input}`); return input === 'cancel' ? 'cancel' : (activeFlow ? null : 'main'); } };
  const { agent } = await fixture(t, [main, cancel], model);
  const first = await agent.interact({ input: 'start' });
  const running = agent.interact({ input: 'slow', token: first.token });
  await started;
  const interrupt = agent.interact({ input: 'cancel', token: first.token });
  // This request queues behind the running interaction; the token will be consumed.
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(events, ['select:start', 'select:slow', 'run']);
  release(); const second = await running;
  await assert.rejects(interrupt, expectCode('INVALID_TOKEN'));
  await agent.interact({ input: 'cancel', token: second.token });
  assert.deepEqual(events, ['select:start', 'select:slow', 'run', 'finished', 'select:cancel', 'undo']);
});

test('token issuance failure leaves durable consumption and recovery preserves completed work', async t => {
  let rejectIssuance = false; let effects = 0;
  const flows = [flow({ start: step(() => ({ type: 'complete', output: ++effects })) })];
  const { store } = await fixture(t, flows);
  const faultyStore = { exclusive: store.exclusive.bind(store), load: store.load.bind(store), save: async session => {
    if (rejectIssuance && session.token !== null) throw Error('disk full');
    await store.save(session);
  } };
  const model = { select: async ({ input }) => input === 'run' ? 'main' : null };
  const agent = runtime(model, flows, { store: faultyStore });
  const first = await agent.interact({ input: 'run' });
  rejectIssuance = true;
  await assert.rejects(agent.interact({ input: 'run', token: first.token }), expectCode('STORAGE_ERROR'));
  await assert.rejects(agent.interact({ input: 'run', token: first.token }), expectCode('INVALID_TOKEN'));
  assert.equal((await store.load(first.sessionId)).status, 'completed');
  rejectIssuance = false;
  const recovered = await agent.recover(first.sessionId);
  await agent.interact({ input: null, token: recovered.token });
  assert.equal(effects, 2);
});

test('corrupt missing frames and malformed UUID tokens fail with documented errors', async t => {
  const { agent, store, directory } = await fixture(t, [waitingFlow()]);
  await assert.rejects(agent.interact({ input: null, token: `${'0'.repeat(8)}-0000-0000-0000-000000000000.${'a'.repeat(43)}` }), expectCode('INVALID_TOKEN'));
  const first = await agent.interact({ input: null });
  const session = await store.load(first.sessionId);
  delete session.active;
  await writeFile(join(directory, `${first.sessionId}.json`), JSON.stringify(session));
  await assert.rejects(store.load(first.sessionId), expectCode('CORRUPT_SESSION'));
});

test('ESM and CommonJS stores coordinate in the same process', async t => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const cjsFlows = req('../dist/llm/index.cjs');
  const cjsModels = req('@djinn-ai/models');
  const cjsCore = req('@djinn-ai/core');
  const cjsFile = req('@djinn-ai/adapters/file');
  let effects = 0;
  const flows = [flow({ start: step(() => ({ type: 'wait', resume: 'finish', instructions: 'Wait for input.' })), finish: step(async () => {
    effects++; await new Promise(resolve => setTimeout(resolve, 20)); return { type: 'complete' };
  }) })];
  const { agent, directory } = await fixture(t, flows);
  const commonjs = new cjsFlows.DjinnLlm({
    model: new cjsModels.OpenAIModel({ ...connection, fetch: withIntent(fetchFor(choose)) }),
    flows,
    store: new cjsCore.FlowStore(new cjsFile.FileStoreAdapter(directory)),
  });
  const first = await agent.interact({ input: null });
  const attempts = await Promise.allSettled([agent, commonjs].map(runtime => runtime.interact({ input: null, token: first.token })));
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1); assert.equal(effects, 1);
});

test('LLM connection configuration drives internal prompting, authentication and tool selection', async t => {
  const { store } = await fixture(t, []);
  let captured;
  const request = async (url, options) => {
    captured = { url, options, body: JSON.parse(options.body) };
    return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_main', arguments: '{}' } }] } }] });
  };
  const agent = new DjinnLlm({
    model: new OpenAIModel({ ...connection, headers: { 'X-Tenant': 'example' }, timeoutMs: 1000, fetch: withIntent(request) }),
    flows: [waitingFlow()],
    store,
  });
  const reply = await agent.interact({ input: 'Please reserve' });
  assert.equal(reply.status, 'waiting');
  assert.equal(captured.url, 'http://llm.test/v1/chat/completions');
  assert.equal(captured.options.headers.get('authorization'), 'Bearer test-only-secret');
  assert.equal(captured.options.headers.get('x-tenant'), 'example');
  assert.equal(captured.options.redirect, 'error');
  assert.equal(captured.body.model, 'test-model');
  assert.equal(captured.body.tool_choice, 'required');
  assert.deepEqual(captured.body.tools.map(tool => tool.function.name), ['select_main', 'no_match', 'clarify']);
  assert.deepEqual(captured.body.tools[0].function.parameters, { type: 'object', properties: {}, required: [], additionalProperties: false });
  assert.equal(JSON.parse(captured.body.messages[1].content).input, 'Please reserve');
  assert.ok(!captured.options.body.includes(connection.apiKey));
  assert.ok(!JSON.stringify(await store.load(reply.sessionId)).includes(connection.apiKey));
});

test('rejects the old selection-callback API and invalid model access settings', () => {
  assert.throws(() => new DjinnLlm({ model: { select() {} }, flows: [] }), expectCode('INVALID_MODEL'));
  for (const config of [{ ...connection, model: '' }, { ...connection, baseURL: 'file:///secrets' },
    { ...connection, baseURL: 'https://user:password@example.test/v1' }, { ...connection, timeoutMs: 0 }]) {
    assert.throws(() => new OpenAIModel(config), expectCode('INVALID_MODEL'));
  }
});

test('malformed, failed, refused and unauthorized LLM responses fail without running steps', async t => {
  let executions = 0;
  const flows = [flow({ start: step(() => { executions++; return { type: 'complete' }; }) })];
  const { store } = await fixture(t, []);
  const completion = (name, args) => ({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name, arguments: args } }] } }] });
  for (const response of [Response.json({ error: 'private provider details' }, { status: 401 }),
    Response.json({ choices: [{ message: { refusal: 'no' } }] }),
    Response.json(completion('other_tool', '{"flow":"main"}')),
    Response.json(completion('unavailable', '{}')),
    Response.json(completion('select_main', '{'))]) {
    const agent = new DjinnLlm({ model: new OpenAIModel({ ...connection, fetch: withIntent(async () => response) }), flows, store });
    assert.equal((await agent.interact({ input: null })).outcome, 'selection_failed');
  }
  assert.equal(executions, 0);
});

test('accepts API roots and full completion endpoints without duplicating the path', async t => {
  const { store } = await fixture(t, []);
  for (const baseURL of ['https://example.test/api/v1', 'https://example.test/api/v1/',
    'https://example.test/api/v1/chat/completions', 'https://example.test/api/v1/chat/completions/']) {
    let endpoint;
    const agent = new DjinnLlm({
      model: new OpenAIModel({ ...connection, baseURL, fetch: withIntent(async (url, options) => {
        endpoint = url; return fetchFor(choose)(url, options);
      }) }),
      flows: [waitingFlow()],
      store,
    });
    await agent.interact({ input: 'reserve' });
    assert.equal(endpoint, 'https://example.test/api/v1/chat/completions');
  }
});

test('flow IDs map to stable named tools without scalar decoding or reserved-name collisions', async t => {
  const { store } = await fixture(t, []);
  for (const id of ['null', 'continue', 'no_match', '"main"', 'select_main']) {
    const catalog = waitingFlow(); catalog.id = id;
    const result = await runtime({ select: async () => id }, [catalog], { store }).interact({ input: null });
    assert.equal(result.status, 'waiting');
    assert.equal((await store.load(result.sessionId)).active.flow, id);
  }
});

test('structured diagnostics trace execution and rotation without leaking private data', async t => {
  const entries = [];
  const { agent } = await fixture(t, [waitingFlow()], choose, { logger: entry => entries.push(entry), initialState: { private: 'private-state-value' } });
  const first = await agent.interact({ input: 'private-input-value' });
  const second = await agent.interact({ input: 'private-output-value', token: first.token });
  const events = entries.map(entry => entry.event);
  for (const expected of ['runtime.initialized', 'session.created', 'model.request.started', 'model.response.received',
    'model.selection.completed', 'flow.selected', 'step.started', 'step.completed', 'session.saved',
    'token.consumed', 'token.issued', 'flow.completed', 'interaction.completed']) assert.ok(events.includes(expected), expected);
  const serialized = JSON.stringify(entries);
  for (const secret of [connection.apiKey, 'private-state-value', 'private-input-value', 'private-output-value', first.token, second.token]) assert.ok(!serialized.includes(secret));
  const completed = entries.filter(entry => entry.event === 'interaction.completed');
  assert.equal(completed.length, 2);
  assert.notEqual(completed[0].data.interactionId, completed[1].data.interactionId);
  assert.equal(completed[0].data.sessionId, first.sessionId);
  assert.equal(typeof completed[0].data.durationMs, 'number');
  for (const entry of entries.filter(entry => entry.event.startsWith('model.'))) assert.equal(entry.data.sessionId, first.sessionId);
});

test('diagnostics distinguish provider rejection and invalid tools without dumping provider messages', async t => {
  const entries = [];
  const { store } = await fixture(t, []);
  for (const [response, expected] of [
    [Response.json({ error: { message: 'private-provider-message' } }, { status: 403 }), 'MODEL_ACCESS_DENIED'],
    [Response.json({ choices: [{ message: { content: 'private-provider-message' } }] }), 'MODEL_TOOL_CALL_MISSING'],
  ]) {
    const agent = new DjinnLlm({ model: new OpenAIModel({ ...connection, fetch: withIntent(async () => response) }), flows: [waitingFlow()], store, logger: entry => entries.push(entry) });
    assert.equal((await agent.interact({ input: null })).outcome, 'selection_failed');
    assert.ok(entries.some(entry => entry.event === 'model.request.failed' && entry.data.code === expected));
  }
  assert.ok(!JSON.stringify(entries).includes('private-provider-message'));
  assert.ok(entries.some(entry => entry.event === 'model.response.received' && entry.data.httpStatus === 403));
});

test('throwing or rejecting loggers cannot change execution or token rotation', async t => {
  for (const logger of [() => { throw Error('logger offline'); }, async () => { throw Error('logger offline'); }]) {
    const { agent } = await fixture(t, [waitingFlow()], choose, { logger });
    const first = await agent.interact({ input: null });
    const second = await agent.interact({ input: 'Ada', token: first.token });
    assert.equal(second.status, 'completed'); assert.notEqual(first.token, second.token);
  }
});

test('concurrent sessions keep distinct diagnostic contexts', async t => {
  const entries = [];
  const { agent } = await fixture(t, [waitingFlow()], choose, { logger: entry => entries.push(entry) });
  const results = await Promise.all([agent.interact({ input: 'one' }), agent.interact({ input: 'two' })]);
  const completions = entries.filter(entry => entry.event === 'interaction.completed');
  assert.equal(new Set(completions.map(entry => entry.data.interactionId)).size, 2);
  for (const result of results) {
    const completed = completions.find(entry => entry.data.sessionId === result.sessionId);
    const modelEntries = entries.filter(entry => entry.event.startsWith('model.') && entry.data.sessionId === result.sessionId);
    assert.ok(modelEntries.length >= 3);
    for (const entry of modelEntries) assert.equal(entry.data.interactionId, completed.data.interactionId);
  }
});

test('middleware owns parsing and validation and forwards sanitized errors before consuming tokens', async t => {
  let selections = 0;
  const { agent, store } = await fixture(t, [waitingFlow()], { select: async ({ activeFlow }) => { selections++; return activeFlow ? null : 'main'; } });
  const errors = [];
  const app = express();
  const handleError = (error, _req, res, _next) => {
    errors.push(error);
    assert.ok(error instanceof DjinnError);
    res.status(error.statusCode).json({ error: { code: error.code, message: error.message } });
  };
  app.post('/agent', agent.middleware(), handleError);
  app.post('/tiny', agent.middleware({ bodyLimitBytes: 64, maxInputLength: 4 }), handleError);
  app.post('/preparsed', express.json(), agent.middleware(), handleError);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const raw = (path, body, contentType = 'application/json') => fetch(`${origin}${path}`, { method: 'POST', headers: { 'Content-Type': contentType }, body });
  const post = (path, body) => raw(path, JSON.stringify(body));
  const first = await (await post('/agent', { input: 'reserve' })).json();
  assert.equal(first.status, 'waiting'); assert.equal(selections, 1);
  for (const input of [null, '', ' ', 4, {}, [], 'x'.repeat(501)]) {
    const response = await post('/agent', { input, token: first.token });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'INVALID_REQUEST');
  }
  const malformed = await raw('/agent', '{"input":"private-malformed-message"');
  assert.equal(malformed.status, 400); assert.equal((await malformed.json()).error.code, 'INVALID_JSON');
  const oversized = await post('/agent', { input: 'reserve', extra: 'x'.repeat(40_000), token: first.token });
  assert.equal(oversized.status, 413); assert.equal((await oversized.json()).error.code, 'MESSAGE_TOO_LARGE');
  assert.equal((await raw('/agent', 'reserve', 'text/plain')).status, 400);
  assert.equal((await post('/agent', { input: 'reserve', token: false })).status, 401);
  assert.equal((await post('/tiny', { input: 'longer' })).status, 400);
  assert.equal((await post('/tiny', { input: 'go', extra: 'x'.repeat(65) })).status, 413);
  assert.equal(selections, 1);
  assert.equal((await store.load(first.sessionId)).generation, 1);
  assert.ok(!JSON.stringify(errors).includes('private-malformed-message'));
  assert.equal((await (await post('/agent', { input: 'Ada', token: first.token })).json()).output, 'Ada');
  assert.equal((await post('/preparsed', { input: 'reserve' })).status, 200);
  for (const options of [{ bodyLimitBytes: 0 }, { maxInputLength: -1 }]) {
    assert.throws(() => agent.middleware(options), expectCode('INVALID_CONFIGURATION'));
  }
});

test('provider outages rotate tokens, preserve the waiting frame, and continue after restart', async t => {
  const entries = [];
  let unavailable = false; let requests = 0; let executed = 0;
  const flows = [flow({
    start: step(({ state }) => { state.set('kept', 'original-state'); return { type: 'wait', resume: 'finish', instructions: 'Wait for input.' }; }),
    finish: step(({ state, input }) => { executed++; assert.equal(state.get('kept'), 'original-state'); return { type: 'complete', output: input }; }),
  })];
  const { store, directory } = await fixture(t, []);
  const transport = async (url, request) => {
    requests++;
    return unavailable ? Response.json({ error: { message: 'private-provider-message' } }, { status: 429 }) : fetchFor(choose)(url, request);
  };
  const agent = new DjinnLlm({ model: new OpenAIModel({ ...connection, fetch: withIntent(transport) }), flows, store, logger: entry => entries.push(entry) });
  const first = await agent.interact({ input: 'begin' });
  const frame = (await store.load(first.sessionId)).active;
  unavailable = true;
  const failure = await agent.interact({ input: 'Ada', token: first.token });
  assert.equal(failure.outcome, 'selection_failed');
  assert.equal(failure.status, 'waiting');
  assert.equal(failure.error.code, 'MODEL_RATE_LIMITED'); assert.equal(failure.error.statusCode, 429); assert.equal(failure.error.retryable, true);
  assert.ok(failure.token !== first.token); assert.equal(executed, 0); assert.equal(requests, 2);
  const snapshot = await store.load(first.sessionId);
  assert.deepEqual(snapshot.active, frame); assert.equal(snapshot.phase, null);
  assert.ok(!JSON.stringify(failure).includes('private-provider-message'));
  assert.ok(!JSON.stringify(snapshot).includes(failure.token));
  await assert.rejects(agent.interact({ input: 'Ada', token: first.token }), expectCode('INVALID_TOKEN'));
  assert.equal(requests, 2);
  unavailable = false;
  const restarted = new DjinnLlm({ model: new OpenAIModel({ ...connection, fetch: withIntent(transport) }), flows, store: new FlowStore(new FileStoreAdapter(directory)) });
  const done = await restarted.interact({ input: 'Ada', token: failure.token });
  assert.equal(done.outcome, 'executed'); assert.equal(done.error, null); assert.equal(done.output, 'Ada'); assert.equal(executed, 1);
  assert.equal(requests, 3);
  assert.ok(entries.some(entry => entry.event === 'flow.selection.failed' && entry.data.retryable === true));
});

test('no-match outcomes request clarification without executing work or losing session state', async t => {
  let matched = false; let executions = 0;
  const { agent, store } = await fixture(t, [flow({ start: step(({ state }) => {
    executions++; state.set('saved', true); return { type: 'complete', output: 'done' };
  }) })], { select: async () => matched ? 'main' : null });
  const missing = await agent.interact({ input: 'unclear' });
  assert.equal(missing.outcome, 'no_match'); assert.equal(missing.status, 'idle'); assert.equal(missing.error, null);
  assert.match(missing.output, /clarify/); assert.equal(executions, 0);
  matched = true;
  const done = await agent.interact({ input: 'do the task', token: missing.token });
  matched = false;
  const another = await agent.interact({ input: 'unsupported task', token: done.token });
  assert.equal(another.outcome, 'no_match'); assert.equal((await store.load(done.sessionId)).state.saved, true);
  assert.equal(executions, 1); assert.ok(another.token !== done.token);
  const recovered = await agent.recover(done.sessionId);
  assert.equal(recovered.outcome, 'no_match'); assert.match(recovered.output, /clarify/);
});

test('model errors have distinct safe codes, HTTP statuses and retry guidance', async t => {
  const { store } = await fixture(t, []);
  const completion = value => Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_main', arguments: value } }] } }] });
  const http = status => async () => Response.json({ error: 'private-provider-value' }, { status });
  for (const [request, code, statusCode, retryable] of [
    [http(429), 'MODEL_RATE_LIMITED', 429, true],
    [http(401), 'MODEL_AUTH_FAILED', 502, false],
    [http(403), 'MODEL_ACCESS_DENIED', 502, false],
    [http(404), 'MODEL_NOT_FOUND', 502, false],
    [http(400), 'MODEL_REQUEST_REJECTED', 502, false],
    [http(503), 'MODEL_UNAVAILABLE', 503, true],
    [http(504), 'MODEL_TIMEOUT', 504, true],
    [async () => { throw new TypeError('private-provider-value'); }, 'MODEL_NETWORK_ERROR', 503, true],
    [async () => { throw new DOMException('private-provider-value', 'TimeoutError'); }, 'MODEL_TIMEOUT', 504, true],
    [async () => new Response('{'), 'MODEL_RESPONSE_INVALID_JSON', 502, false],
    [async () => Response.json({ choices: [{ message: { refusal: 'private-provider-value' } }] }), 'MODEL_REFUSED', 502, false],
    [async () => completion('{'), 'MODEL_ARGUMENTS_INVALID', 502, false],
    [async () => completion('{"flow":"not-permitted"}'), 'MODEL_ARGUMENTS_INVALID', 502, false],
    [async () => ({ ok: true, status: 200, json: async () => { throw new DOMException('private-provider-value', 'TimeoutError'); } }), 'MODEL_TIMEOUT', 504, true],
  ]) {
    let requests = 0;
    const agent = new DjinnLlm({ model: new OpenAIModel({ ...connection, fetch: withIntent(async (...args) => { requests++; return request(...args); }) }), flows: [waitingFlow()], store });
    const result = await agent.interact({ input: 'request' });
    assert.equal(result.outcome, 'selection_failed'); assert.equal(result.status, 'idle');
    assert.deepEqual({ code: result.error.code, statusCode: result.error.statusCode, retryable: result.error.retryable }, { code, statusCode, retryable });
    assert.ok(result.token); assert.equal(requests, 1); assert.ok(!JSON.stringify(result).includes('private-provider-value'));
    assert.equal((await store.load(result.sessionId)).token.generation, 1);
  }
});

test('selection failure issuance errors remain fatal and never return an undurable token', async t => {
  const { store } = await fixture(t, []);
  let failSave = false; let unavailable = false;
  const faulty = { exclusive: store.exclusive.bind(store), load: store.load.bind(store), save: async session => {
    if (failSave && session.lastInteraction?.outcome === 'selection_failed') throw Error('disk full');
    await store.save(session);
  } };
  const agent = new DjinnLlm({
    model: new OpenAIModel({ ...connection, fetch: withIntent(async (url, request) => unavailable ? Response.json({}, { status: 503 }) : fetchFor(choose)(url, request)) }),
    flows: [waitingFlow()],
    store: faulty,
  });
  const first = await agent.interact({ input: 'begin' });
  unavailable = true; failSave = true;
  await assert.rejects(agent.interact({ input: 'Ada', token: first.token }), expectCode('STORAGE_ERROR'));
  assert.equal((await store.load(first.sessionId)).token, null);
  await assert.rejects(agent.interact({ input: 'Ada', token: first.token }), expectCode('INVALID_TOKEN'));
  failSave = false; unavailable = false;
  const recovered = await agent.recover(first.sessionId);
  assert.equal((await agent.interact({ input: 'Ada', token: recovered.token })).status, 'completed');
});

test('HTTP selection failures carry distinct statuses and usable continuations; fatal step errors do not', async t => {
  let mode = 'rate';
  const { store } = await fixture(t, []);
  const agent = new DjinnLlm({
    model: new OpenAIModel({ ...connection, fetch: withIntent(async (url, request) => {
      if (mode === 'rate') return Response.json({}, { status: 429 });
      if (mode === 'no-match') return fetchFor({ select: async () => null })(url, request);
      return fetchFor(choose)(url, request);
    }) }),
    flows: [waitingFlow()],
    store,
  });
  const broken = runtime(choose, [flow({ start: step(() => { throw Error('private-step-error'); }) })], { store });
  const app = express();
  const errors = (error, _req, res, _next) => { res.status(error.statusCode).json({ error: { code: error.code } }); };
  app.post('/agent', agent.middleware(), errors); app.post('/broken', broken.middleware(), errors);
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (input, token, path = '/agent') => fetch(`${origin}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input, ...(token ? { token } : {}) }) });
  const limited = await post('begin'); assert.equal(limited.status, 429); assert.equal(limited.headers.get('cache-control'), 'no-store');
  const retry = await limited.json(); assert.equal(retry.error.code, 'MODEL_RATE_LIMITED'); assert.ok(retry.token);
  mode = 'no-match';
  const unmatched = await post('unclear', retry.token); assert.equal(unmatched.status, 200);
  const clarification = await unmatched.json(); assert.equal(clarification.outcome, 'no_match'); assert.match(clarification.output, /clarify/);
  mode = 'normal';
  assert.equal((await post('begin', clarification.token)).status, 200);
  assert.equal((await post('old token', retry.token)).status, 401);
  const failed = await post('break', undefined, '/broken'); assert.equal(failed.status, 409);
  const failure = await failed.json(); assert.equal(failure.error.code, 'STEP_FAILED'); assert.equal('token' in failure, false);
});

test('a timeout while reading the provider body remains a retryable timeout', async t => {
  const { store } = await fixture(t, []);
  const agent = new DjinnLlm({
    model: new OpenAIModel({ ...connection, timeoutMs: 5, fetch: withIntent(async (_url, { signal }) => ({
      ok: true, status: 200,
      json: () => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({}), 500);
        const abort = () => { clearTimeout(timer); reject(new DOMException('body aborted', 'AbortError')); };
        if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
      }),
    })) }),
    flows: [waitingFlow()],
    store,
  });
  const result = await agent.interact({ input: 'request' });
  assert.equal(result.error.code, 'MODEL_TIMEOUT'); assert.equal(result.error.retryable, true); assert.ok(result.token);
});
