import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnLlm } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';
import { FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const reply = content => Response.json({ choices: [{ message: { content } }] });
const route = name => Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name, arguments: '{}' } }] } }] });
const model = (extras = {}) => new OpenAIModel({ model: randomUUID(), baseURL: 'https://fixture.invalid/v1', rateLimit: false, ...extras });
const step = run => ({ instructions: 'Process the user answer.', onExecute: run, onUndo() {} });
const main = steps => ({ id: 'main', description: 'Main task.', initial: 'ask', steps });
const waiting = () => main({ ask: step(() => ({ type: 'wait', resume: 'finish', instructions: 'Process the user answer.', output: 'Name?' })), finish: step(({ input }) => ({ type: 'complete', output: input })) });
function memory() {
  const sessions = new Map();
  return { exclusive: async (_id, operation) => operation(), load: async id => structuredClone(sessions.get(id) ?? null), save: async session => { sessions.set(session.id, structuredClone(session)); } };
}
function fixture(flows, fetch, config = {}, options = {}) {
  const store = options.store ?? memory(); const entries = [];
  const agent = new DjinnLlm({ model: model({ ...config, fetch }), flows, ...options, store, logger: entry => { entries.push(entry); } });
  return { agent, store, entries };
}
const automatic = completion => async (_url, init) => {
  const body = JSON.parse(init.body);
  if (body.max_tokens === 512) return reply('Provide the requested information.');
  if (body.tools) return route(JSON.parse(body.messages[1].content).activeFlow ? 'continue' : 'select_main');
  return completion(init, body);
};

for (const phase of ['run', 'undo']) {
  test(`unfinished direct ${phase} model calls are drained before persisting failure`, async () => {
    let entered; let release; let calls = 0; let sessionId;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const work = { instructions: 'Do work or compensate it.',
      onExecute(context) {
        sessionId = context.sessionId;
        if (phase === 'run') void context.model.respond('Reply', null);
        return { type: 'wait', resume: 'ask', instructions: 'Wait for input.' };
      },
      onUndo(context) { void context.model.respond('Undo reply', null); },
    };
    const flows = [main({ ask: work }), { id: 'cancel', description: 'Cancel.', initial: 'cancel', interrupts: { main: 'compensate' }, steps: { cancel: step(() => ({ type: 'complete' })) } }];
    const { agent, store, entries } = fixture(flows, async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.max_tokens === 512) return reply('Perform requested action.');
      if (body.tools) return route(JSON.parse(body.messages[1].content).input === 'cancel' ? 'select_cancel' : 'select_main');
      calls++; entered(); await gate; return reply('Done');
    });
    let token;
    if (phase === 'undo') token = (await agent.interact({ input: 'start' })).token;
    const pending = agent.interact({ input: phase === 'undo' ? 'cancel' : 'start', ...(token ? { token } : {}) });
    // Attach the rejection handler before releasing the provider gate.
    const failed = assert.rejects(pending, error => error.code === (phase === 'undo' ? 'COMPENSATION_FAILED' : 'STEP_FAILED'));
    await started; await delay(5);
    const during = await store.load(sessionId);
    assert.equal(during.token, null);
    assert.equal(phase === 'undo' ? during.active.history[0].undo : during.active.history[0].status, 'running');
    release(); await failed;
    assert.equal(calls, 1);
    assert.ok(entries.some(entry => entry.data.code === 'UNAWAITED_MODEL_CALL'));
    assert.equal((await store.load(sessionId)).status, phase === 'undo' ? 'compensation_failed' : 'failed');
  });
}

test('a closed parent scope cannot send its queued model request', async () => {
  let completions = 0;
  const { agent } = fixture([main({ ask: step(({ model }) => {
    void model.respond('Reply', null); return { type: 'complete' };
  }) })], automatic(() => { completions++; return reply('Unexpected'); }), { timeoutMs: 1000, rateLimit: { requestsPerMinute: 6000 } });
  await assert.rejects(agent.interact({ input: 'start' }), error => error.code === 'STEP_FAILED');
  assert.equal(completions, 0);
});

for (const active of [false, true]) {
  test(`clarification ${active ? 'while waiting' : 'while idle'} is a normal durable outcome`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'sybil-clarification-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const store = new FlowStore(new FileStoreAdapter(directory));
    let mode = active ? 'select_main' : 'clarify'; let executions = 0;
    const flow = waiting();
    const original = flow.steps.finish.onExecute;
    flow.steps.finish.onExecute = context => { executions++; return original(context); };
    const fetch = async (_url, init) => JSON.parse(init.body).max_tokens === 512 ? reply('Unclear request.') : route(mode);
    const { agent } = fixture([flow], fetch, {}, { store });
    const first = await agent.interact({ input: 'start' });
    const before = await store.load(first.sessionId);
    mode = 'clarify';
    const clarified = active ? await agent.interact({ input: 'ambiguous', token: first.token }) : first;
    assert.equal(clarified.outcome, 'clarification_required'); assert.equal(clarified.error, null);
    assert.equal(clarified.status, active ? 'waiting' : 'idle'); assert.match(clarified.output, /clarify/i);
    assert.equal(executions, 0);
    const after = await store.load(first.sessionId);
    assert.deepEqual(after.active, before.active); assert.deepEqual(after.suspended, before.suspended);
    if (active) {
      assert.notEqual(clarified.token, first.token);
      await assert.rejects(agent.interact({ input: 'replay', token: first.token }), error => error.code === 'INVALID_TOKEN');
      mode = 'continue';
      const restarted = new DjinnLlm({ model: model({ fetch }), flows: [flow], store: new FlowStore(new FileStoreAdapter(directory)) });
      assert.equal((await restarted.interact({ input: 'Ada', token: clarified.token })).output, 'Ada');
      assert.equal(executions, 1);
    }
  });
}

test('failed selection is visible to the client without replacing semantic conversation context', async () => {
  let fail = false; let previousReply;
  const { agent, store } = fixture([waiting()], async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.max_tokens === 512) {
      previousReply = JSON.parse(body.messages[1].content).previousReply;
      return fail ? new Response('provider failure', { status: 503 }) : reply('Provide a name.');
    }
    return route(JSON.parse(body.messages[1].content).activeFlow ? 'continue' : 'select_main');
  });
  const first = await agent.interact({ input: 'start' });
  const before = (await store.load(first.sessionId)).conversation;
  fail = true;
  const failed = await agent.interact({ input: 'Ada', token: first.token });
  assert.equal(failed.outcome, 'selection_failed'); assert.equal(failed.error.code, 'MODEL_UNAVAILABLE');
  assert.deepEqual((await store.load(first.sessionId)).conversation, before);
  fail = false;
  assert.equal((await agent.interact({ input: 'Ada', token: failed.token })).output, 'Ada');
  assert.equal(previousReply, 'Name?');
});

test('response contracts generate schema guidance and validate against the same cached snapshot', async () => {
  const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false };
  const { agent } = fixture([main({ ask: step(async ({ model }) => {
    const first = await model.respond('Extract the name.', 'Ada', schema);
    schema.properties.name.type = 'number';
    const second = await model.respond('Extract the name.', 'Ada', schema);
    assert.equal(first.ok, true); assert.equal(second.ok, true);
    return { type: 'complete', output: second.value };
  }) })], automatic((_init, body) => {
    const [domain, serialized] = body.messages[0].content.split('\nReturn only JSON matching this schema: ');
    assert.ok(domain.includes('Extract the name.'));
    assert.equal(JSON.parse(serialized).properties.name.type, 'string');
    return reply('{"name":"Ada"}');
  }));
  assert.deepEqual((await agent.interact({ input: 'Ada' })).output, { name: 'Ada' });
});

test('model diagnostic events retain correlation without exposing raw HTTP bodies or headers', async () => {
  const { agent, entries } = fixture([waiting()], automatic(() => reply('Unused')));
  await agent.interact({ input: 'start' });
  const started = entries.filter(entry => entry.event === 'model.request.started');
  const received = entries.filter(entry => entry.event === 'model.response.received');
  assert.deepEqual(started.map(entry => entry.data.modelOperation), ['intent', 'selection']);
  assert.equal(received.length, 2);
  assert.equal(started[0].data.interactionId, received[1].data.interactionId);
  assert.ok(entries.every(entry => !('body' in entry.data) && !('headers' in entry.data)));
});

test('interaction deadline bounds model HTTP and a new continuation gets a fresh budget', async () => {
  let slow = true;
  const { agent } = fixture([waiting()], async (_url, init) => {
    if (slow) return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(reply('Late')), 1000);
      const abort = () => { clearTimeout(timer); reject(init.signal.reason); };
      if (init.signal.aborted) abort(); else init.signal.addEventListener('abort', abort, { once: true });
    });
    return JSON.parse(init.body).tools ? route('select_main') : reply('Start task.');
  }, { timeoutMs: 1000 }, { timeoutMs: 30 });
  const failed = await agent.interact({ input: 'start' });
  assert.equal(failed.outcome, 'selection_failed'); assert.equal(failed.error.code, 'INTERACTION_TIMEOUT');
  slow = false;
  assert.equal((await agent.interact({ input: 'start', token: failed.token })).status, 'waiting');
});

test('interaction deadline bounds routing admission without sending another model request', async () => {
  let requests = 0;
  const { agent } = fixture([waiting()], async () => { requests++; return reply('Start task.'); },
    { rateLimit: { requestsPerMinute: 60 } }, { timeoutMs: 30 });
  const failed = await agent.interact({ input: 'start' });
  assert.equal(failed.error.code, 'INTERACTION_TIMEOUT'); assert.equal(requests, 1);
});

test('deadline expiry waits for side effects to finish, then prevents the next step', async () => {
  let firstEffects = 0; let nextEffects = 0;
  const { agent, store } = fixture([main({
    ask: step(async () => { firstEffects++; await delay(40); return { type: 'next', step: 'finish', result: 'committed' }; }),
    finish: step(() => { nextEffects++; return { type: 'complete' }; }),
  })], automatic(() => reply('Unused')), {}, { timeoutMs: 15 });
  let sessionId;
  await assert.rejects(agent.interact({ input: 'start' }), error => { sessionId = error.sessionId; return error.code === 'INTERACTION_TIMEOUT'; });
  const snapshot = await store.load(sessionId);
  assert.equal(firstEffects, 1); assert.equal(nextEffects, 0);
  assert.equal(snapshot.active.history[0].status, 'completed'); assert.equal(snapshot.active.position, 'finish');
  assert.equal(snapshot.status, 'recovery_required');
  const recovered = await agent.recover(sessionId);
  await agent.interact({ input: 'finish', token: recovered.token });
  assert.equal(firstEffects, 1); assert.equal(nextEffects, 1);
});

test('invalid interaction budgets fail before model work', () => {
  for (const timeoutMs of [0, -1, NaN, 1.5, 2147483648]) {
    assert.throws(() => fixture([waiting()], automatic(() => reply('Unused')), {}, { timeoutMs }), error => error.code === 'INVALID_CONFIGURATION');
  }
});

test('expiry during a checkpoint does not start a step after its budget', async () => {
  let effects = 0;
  const base = memory();
  const store = { ...base, save: async session => {
    if (session.active?.history.at(-1)?.status === 'running') await delay(40);
    return base.save(session);
  } };
  const { agent } = fixture([main({ ask: step(() => { effects++; return { type: 'complete' }; }) })],
    automatic(() => reply('Unused')), {}, { store, timeoutMs: 15 });
  let sessionId;
  await assert.rejects(agent.interact({ input: 'start' }), error => { sessionId = error.sessionId; return error.code === 'INTERACTION_TIMEOUT'; });
  assert.equal(effects, 0);
  const snapshot = await base.load(sessionId);
  assert.equal(snapshot.status, 'recovery_required'); assert.equal(snapshot.active.history[0].status, 'retry');
});
