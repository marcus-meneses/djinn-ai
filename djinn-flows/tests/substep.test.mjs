import { withIntent } from './fixtures/routing.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnLlm, SubStep } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';
import { FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';

const connection = { model: 'substep-test', baseURL: 'https://fixture.invalid/v1', rateLimit: false };
const route = flow => Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: flow === null ? 'continue' : `select_${flow}`, arguments: '{}' } }] } }] });
const complete = content => Response.json({ choices: [{ message: { content } }] });
const flow = step => ({ id: 'main', description: 'Main task', initial: 'parent', steps: { parent: step } });
async function fixture(t, flows, fetch = async () => route('main')) {
  const directory = await mkdtemp(join(tmpdir(), 'sybil-substep-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new FlowStore(new FileStoreAdapter(directory));
  const entries = [];
  const wrappedFetch = withIntent(fetch);
  const makeAgent = (modelOverrides = {}) => new DjinnLlm({
    model: new OpenAIModel({ ...connection, fetch: wrappedFetch, ...modelOverrides }),
    flows,
    store,
    logger: entry => { entries.push(entry); },
  });
  return { store, entries, makeAgent, agent: makeAgent() };
}
const hasCode = code => error => error.code === code;

class Echo extends SubStep {
  instructions = 'Process the supplied substep input.';

  run({ input }) { return input; }
}

test('substeps cannot be registered as flow steps', () => {
  assert.throws(() => new DjinnLlm({ model: new OpenAIModel(connection), flows: [flow(new Echo())] }), hasCode('INVALID_FLOW'));
});

test('substeps share parent model access and diagnostics without independent execution records', async t => {
  let childContext;
  class Validate extends SubStep {
  instructions = 'Process the supplied substep input.';

    async run(context) {
      childContext = context;
      assert.deepEqual(Object.keys(context).sort(), ['emit', 'executionId', 'input', 'model', 'sessionId', 'signal']);
      const res = await context.model.respond('Extract a name', context.input);
      assert.equal(res.ok, true);
      return { name: res.value };
    }
  }
  const child = new Validate();
  const { agent, store, entries } = await fixture(t, [flow({ instructions: 'Process the supplied test input.',
    async onExecute(context) {
      const result = await context.runSubStep(child, context.input);
      context.state.set('name', result.name);
      return { type: 'complete', result: result.name, output: result.name };
    }, onUndo() {},
  })], async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.tools) return route('main');
    const snapshot = await store.load(childContext.sessionId);
    assert.equal(snapshot.active.history.at(-1).status, 'running', 'Parent progress precedes the child model call');
    return complete('Ada');
  });
  const result = await agent.interact({ input: 'My name is Ada' });
  assert.equal(result.output, 'Ada');
  const snapshot = await store.load(result.sessionId);
  assert.deepEqual(snapshot.archive[0].history.map(record => record.step), ['parent']);
  assert.equal(snapshot.archive[0].history[0].id, childContext.executionId);
  assert.equal(snapshot.state.name, 'Ada');
  const childTraffic = entries.find(entry => entry.event === 'model.request.started' && entry.data.modelOperation === 'completion');
  assert.equal(childTraffic.data.substep, 'Validate');
  assert.equal(childTraffic.data.executionId, childContext.executionId);
  assert.deepEqual(entries.filter(entry => entry.event.startsWith('substep.')).map(entry => entry.event), ['substep.started', 'substep.completed']);
  assert.ok(!JSON.stringify(snapshot).includes('subcontext'));
});

test('subcontext is fresh after re-query and restart; interruption does not invoke validation', async t => {
  const contexts = [];
  class Validate extends SubStep {
  instructions = 'Process the supplied substep input.';

    run(context) {
      contexts.push(context);
      return context.input === 'Ada' ? { valid: true, name: 'Ada' } : { valid: false };
    }
  }
  const child = new Validate();
  const parent = { instructions: 'Process the supplied test input.',
    async onExecute(context) {
      const result = await context.runSubStep(child, context.input);
      if (!result.valid) return { type: 'wait', resume: 'parent', instructions: 'Expect a valid name.', output: 'Name?' };
      context.state.set('name', result.name);
      return { type: 'complete', output: result.name };
    }, onUndo() {},
  };
  const flows = [flow(parent), { id: 'smalltalk', description: 'A greeting', initial: 'reply', interrupts: { main: 'suspend' },
    steps: { reply: { instructions: 'Process the supplied test input.', onExecute: () => ({ type: 'complete', output: 'Hi, I am Sybil. Name?' }), onUndo() {} } } }];
  const fetch = async (_url, init) => {
    const context = JSON.parse(JSON.parse(init.body).messages[1].content);
    return route(context.input === 'hi' ? 'smalltalk' : context.activeFlow ? null : 'main');
  };
  const { agent, store, makeAgent } = await fixture(t, flows, fetch);
  const first = await agent.interact({ input: 'not a name' });
  const frameId = (await store.load(first.sessionId)).active.id;
  const resumed = await agent.interact({ input: 'hi', token: first.token });
  assert.equal(resumed.status, 'waiting'); assert.equal(contexts.length, 1);
  const suspended = await store.load(first.sessionId);
  assert.equal(suspended.active.id, frameId); assert.equal(suspended.active.position, 'parent');
  assert.equal(suspended.active.history.length, 1);
  await assert.rejects(async () => contexts[0].model.respond('Expired', null), hasCode('SUBSTEP_CONTEXT_CLOSED'));
  const restarted = makeAgent();
  const result = await restarted.interact({ input: 'Ada', token: resumed.token });
  assert.equal(result.output, 'Ada'); assert.equal(contexts.length, 2);
  assert.notEqual(contexts[0], contexts[1]); assert.notEqual(contexts[0].executionId, contexts[1].executionId);
  const final = await store.load(result.sessionId);
  const history = final.archive.find(frame => frame.flow === 'main').history;
  assert.deepEqual(history.map(record => record.step), ['parent', 'parent']);
  assert.deepEqual(Object.keys(final.state), ['name']);
});

test('substep input and returned data are copied and never directly mutate parent state', async t => {
  const source = { value: 'original' };
  let returned;
  class Mutate extends SubStep {
  instructions = 'Process the supplied substep input.';

    run({ input }) { input.value = 'changed'; returned = { value: input.value }; return returned; }
  }
  const { agent } = await fixture(t, [flow({ instructions: 'Process the supplied test input.',
    async onExecute(context) {
      context.state.set('value', source.value);
      const result = await context.runSubStep(new Mutate(), source);
      assert.equal(source.value, 'original'); assert.equal(context.state.get('value'), 'original');
      result.value = 'parent copy'; assert.equal(returned.value, 'changed');
      return { type: 'complete', output: result.value };
    }, onUndo() {},
  })]);
  assert.equal((await agent.interact({ input: null })).output, 'parent copy');
});

test('both parent and child invocation boundaries close subcontext model access', async t => {
  let parentContext; let childContext;
  class Capture extends SubStep {
  instructions = 'Process the supplied substep input.';
 run(context) { childContext = context; return 'done'; } }
  const { agent } = await fixture(t, [flow({ instructions: 'Process the supplied test input.',
    async onExecute(context) {
      parentContext = context;
      await context.runSubStep(new Capture(), null);
      await assert.rejects(async () => childContext.model.respond('Too late', null), hasCode('SUBSTEP_CONTEXT_CLOSED'));
      return { type: 'complete' };
    }, onUndo() {},
  })]);
  await agent.interact({ input: null });
  await assert.rejects(parentContext.runSubStep(new Echo(), null), hasCode('SUBSTEP_CONTEXT_CLOSED'));
});

for (const handled of [true, false]) {
  test(`substep failures ${handled ? 'can be handled by the parent' : 'retain parent recovery semantics'}`, async t => {
    let parentContext;
    class Fail extends SubStep {
  instructions = 'Process the supplied substep input.';
 run() { throw new Error('private failure'); } }
    const { agent, store, entries } = await fixture(t, [flow({ instructions: 'Process the supplied test input.',
      async onExecute(context) {
        parentContext = context;
        try { await context.runSubStep(new Fail(), null); }
        catch (error) {
          if (!handled) throw error;
          return { type: 'wait', resume: 'parent', instructions: 'Retry input.', output: 'Please try again' };
        }
      }, onUndo() {},
    })]);
    if (handled) {
      const result = await agent.interact({ input: null });
      assert.equal(result.status, 'waiting'); assert.ok(result.token);
      assert.equal((await store.load(result.sessionId)).active.history.length, 1);
    } else {
      await assert.rejects(agent.interact({ input: null }), hasCode('STEP_FAILED'));
      const snapshot = await store.load(parentContext.sessionId);
      assert.equal(snapshot.active.history.length, 1); assert.equal(snapshot.active.history[0].status, 'failed');
      assert.equal(snapshot.token, null);
      await assert.rejects(agent.recover(snapshot.id), hasCode('RECOVERY_REQUIRED'));
    }
    assert.ok(entries.some(entry => entry.event === 'substep.failed'));
    assert.ok(!JSON.stringify(entries).includes('private failure'));
    await assert.rejects(parentContext.runSubStep(new Echo(), null), hasCode('SUBSTEP_CONTEXT_CLOSED'));
  });
}

test('non-JSON substep results cannot leak local objects into persisted execution', async t => {
  class Invalid extends SubStep {
  instructions = 'Process the supplied substep input.';
 run() { return { callback() {} }; } }
  const { agent } = await fixture(t, [flow({ instructions: 'Process the supplied test input.',
    async onExecute(context) { await context.runSubStep(new Invalid(), null); return { type: 'complete' }; }, onUndo() {},
  })]);
  await assert.rejects(agent.interact({ input: null }), hasCode('STEP_FAILED'));
});

for (const rejects of [false, true]) {
  test(`unfinished substeps drain before the parent fails (${rejects ? 'child rejects' : 'child resolves'})`, async t => {
    let release; let started; let parentContext;
    const startedPromise = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    class Deferred extends SubStep {
  instructions = 'Process the supplied substep input.';

      async run() { started(); await gate; if (rejects) throw new Error('child failure'); return 'done'; }
    }
    const { agent, store, entries } = await fixture(t, [flow({ instructions: 'Process the supplied test input.',
      onExecute(context) { parentContext = context; void context.runSubStep(new Deferred(), null); return { type: 'complete' }; }, onUndo() {},
    })]);
    let finished = false;
    const interaction = agent.interact({ input: null });
    const expectedFailure = assert.rejects(interaction, hasCode('STEP_FAILED'));
    void interaction.then(() => { finished = true; }, () => { finished = true; });
    await startedPromise;
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(finished, false);
    const pending = await store.load(parentContext.sessionId);
    assert.equal(pending.active.history[0].status, 'running'); assert.equal(pending.token, null);
    release();
    await expectedFailure;
    const failed = await store.load(parentContext.sessionId);
    assert.equal(failed.active.history[0].status, 'failed'); assert.equal(failed.token, null);
    assert.ok(entries.some(entry => entry.event === 'substep.unawaited'));
    await assert.rejects(agent.recover(failed.id), hasCode('RECOVERY_REQUIRED'));
  });
}

test('a closed parent scope cannot send a queued substep model call', async t => {
  let calls = 0;
  class Queued extends SubStep {
  instructions = 'Process the supplied substep input.';
 async run({ model }) { return model.respond('Reply', null); } }
  const { store } = await fixture(t, []);
  const agent = new DjinnLlm({
    model: new OpenAIModel({ ...connection, model: 'closed-queue', rateLimit: { requestsPerMinute: 60 }, fetch: withIntent(async () => { calls++; return route('main'); }) }),
    flows: [flow({ instructions: 'Process the supplied test input.',
      onExecute(context) { void context.runSubStep(new Queued(), null); return { type: 'complete' }; }, onUndo() {},
    })],
    store,
  });
  await assert.rejects(agent.interact({ input: null }), hasCode('STEP_FAILED'));
  assert.equal(calls, 1);
});

test('unfinished compensation substeps drain before undo is marked failed', async t => {
  let release; let started; let sessionId;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  class Cleanup extends SubStep {
  instructions = 'Process the supplied substep input.';
 async run() { started(); await gate; return null; } }
  const catalog = [flow({ instructions: 'Process the supplied test input.',
    onExecute: () => ({ type: 'wait', resume: 'parent', instructions: 'Wait for input.' }),
    onUndo(context) { sessionId = context.sessionId; void context.runSubStep(new Cleanup(), null); },
  }), { id: 'cancel', description: 'Cancel', initial: 'cancel', interrupts: { main: 'compensate' },
    steps: { cancel: { instructions: 'Process the supplied test input.', onExecute: () => ({ type: 'complete' }), onUndo() {} } } }];
  const { agent, store } = await fixture(t, catalog, async (_url, init) => {
    const context = JSON.parse(JSON.parse(init.body).messages[1].content);
    return route(context.input === 'cancel' ? 'cancel' : 'main');
  });
  const first = await agent.interact({ input: 'start' });
  const interrupted = agent.interact({ input: 'cancel', token: first.token });
  const rejected = assert.rejects(interrupted, hasCode('COMPENSATION_FAILED'));
  await entered;
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await store.load(sessionId)).active.history[0].undo, 'running');
  release(); await rejected;
  const snapshot = await store.load(sessionId);
  assert.equal(snapshot.active.history[0].undo, 'failed'); assert.equal(snapshot.token, null);
});

test('a substep that forgets to await its model call cannot let the parent commit', async t => {
  let release; let started; let sessionId;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  class Forgetful extends SubStep {
  instructions = 'Process the supplied substep input.';

    run({ model }) { void model.respond('Reply', null); return 'premature result'; }
  }
  const { agent, store } = await fixture(t, [flow({ instructions: 'Process the supplied test input.',
    async onExecute(context) { sessionId = context.sessionId; await context.runSubStep(new Forgetful(), null); return { type: 'complete' }; }, onUndo() {},
  })], async (_url, init) => {
    if (JSON.parse(init.body).tools) return route('main');
    started(); await gate; return complete('late reply');
  });
  let finished = false;
  const interaction = agent.interact({ input: null });
  const rejected = assert.rejects(interaction, hasCode('STEP_FAILED'));
  void interaction.then(() => { finished = true; }, () => { finished = true; });
  await entered; await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(finished, false);
  assert.equal((await store.load(sessionId)).active.history[0].status, 'running');
  release(); await rejected;
  assert.equal((await store.load(sessionId)).active.history[0].status, 'failed');
});
