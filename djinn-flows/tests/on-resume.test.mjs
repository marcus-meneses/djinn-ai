import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnLlm } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';
import { FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { routingContext, routingResponse, withIntent } from './fixtures/routing.mjs';

const modelConfig = { model: 'stub', baseURL: 'https://model.example/v1', apiKey: 'k', rateLimit: false };

test('djinn-core onResume composes wait output, persists interruptedBy, and never consumes interrupting input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-onresume-'));
  try {
    const seenInputs = [];
    const seenInterruptedBy = [];
    let resumeSnapshot = null;

    const cancelFlow = {
      id: 'cancel',
      description: 'Cancel subscription',
      initial: 'ask',
      steps: {
        ask: {
          instructions: 'Ask for cancellation reason',
          onExecute: () => ({ type: 'wait', resume: 'evaluate', instructions: 'Expect cancellation reason.', output: 'Why are you cancelling?' }),
          onUndo: () => {},
        },
        evaluate: {
          instructions: 'Evaluate cancellation reason',
          onResume: (ctx) => {
            resumeSnapshot = {
              flow: ctx.flow,
              step: ctx.step,
              interruptedBy: ctx.interruptedBy,
              interruptions: [...ctx.interruptions],
              interruptionOutput: ctx.interruptionOutput,
            };
            return {
              type: 'wait',
              output: `${ctx.interruptionOutput} Back to cancellation: why are you cancelling?`,
            };
          },
          onExecute: (ctx) => {
            seenInputs.push(ctx.input);
            seenInterruptedBy.push([...ctx.interruptedBy]);
            return { type: 'complete', output: `Reason: ${ctx.input}` };
          },
          onUndo: () => {},
        },
      },
    };

    const smalltalkFlow = {
      id: 'smalltalk',
      description: 'Greet user',
      initial: 'greet',
      interrupts: { cancel: 'suspend' },
      steps: {
        greet: {
          instructions: 'Reply to greeting',
          onExecute: () => ({ type: 'complete', output: 'Hello!' }),
          onUndo: () => {},
        },
      },
    };

    const djinn = new DjinnLlm({
      model: new OpenAIModel({
        ...modelConfig,
        fetch: withIntent(async (_url, init) => {
          const body = JSON.parse(init.body);
          const ctx = routingContext(body);
          if (ctx.input === 'cancel') return routingResponse(body, 'cancel');
          if (ctx.input === 'hi') return routingResponse(body, 'smalltalk');
          return routingResponse(body, null);
        }),
      }),
      flows: [cancelFlow, smalltalkFlow],
      store: new FlowStore(new FileStoreAdapter(dir)),
    });

    const r1 = await djinn.interact({ input: 'cancel' });
    assert.equal(r1.output, 'Why are you cancelling?');

    const r2 = await djinn.interact({ input: 'hi', token: r1.token });
    assert.equal(r2.status, 'waiting');
    assert.equal(r2.output, 'Hello! Back to cancellation: why are you cancelling?');
    assert.deepEqual(seenInputs, []);
    assert.deepEqual(resumeSnapshot, {
      flow: 'cancel',
      step: 'evaluate',
      interruptedBy: 'smalltalk',
      interruptions: ['smalltalk'],
      interruptionOutput: 'Hello!',
    });

    const r3 = await djinn.interact({ input: 'too expensive', token: r2.token });
    assert.equal(r3.status, 'completed');
    assert.equal(r3.output, 'Reason: too expensive');
    assert.deepEqual(seenInputs, ['too expensive']);
    assert.deepEqual(seenInterruptedBy, [['smalltalk']]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('djinn-core onResume supports stepping back via next and finishing via complete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-onresume-next-'));
  try {
    const mainFlow = {
      id: 'main',
      description: 'Main flow',
      initial: 'step-one',
      steps: {
        'step-one': {
          instructions: 'Prompt user in step one',
          onExecute: (ctx) => {
            const count = Number(ctx.state.get('stepOneRuns') ?? 0) + 1;
            ctx.state.set('stepOneRuns', count);
            return { type: 'wait', resume: 'step-two', instructions: 'Wait in step two.', output: `Step one #${count}` };
          },
          onUndo: () => {},
        },
        'step-two': {
          instructions: 'Wait in step two',
          onResume: (ctx) => {
            if (ctx.state.get('stepBack') === true) {
              ctx.state.set('stepBack', false);
              return { type: 'next', step: 'step-one' };
            }
            if (ctx.state.get('done') === true) {
              return { type: 'complete', output: 'Completed by onResume!' };
            }
          },
          onExecute: () => ({ type: 'complete', output: 'Step two done' }),
          onUndo: () => {},
        },
      },
    };

    const interruptFlow = {
      id: 'interrupt',
      description: 'Interrupt flow',
      initial: 'run',
      interrupts: { main: 'suspend' },
      steps: {
        run: {
          instructions: 'Mutate state during interruption',
          onExecute: (ctx) => {
            if (ctx.input === 'stepback') ctx.state.set('stepBack', true);
            if (ctx.input === 'finish') ctx.state.set('done', true);
            return { type: 'complete', output: 'Interrupted' };
          },
          onUndo: () => {},
        },
      },
    };

    const djinn = new DjinnLlm({
      model: new OpenAIModel({
        ...modelConfig,
        fetch: withIntent(async (_url, init) => {
          const body = JSON.parse(init.body);
          const ctx = routingContext(body);
          if (ctx.input === 'start') return routingResponse(body, 'main');
          return routingResponse(body, 'interrupt');
        }),
      }),
      flows: [mainFlow, interruptFlow],
      store: new FlowStore(new FileStoreAdapter(dir)),
    });

    const r1 = await djinn.interact({ input: 'start' });
    assert.equal(r1.output, 'Step one #1');

    const r2 = await djinn.interact({ input: 'stepback', token: r1.token });
    assert.equal(r2.status, 'waiting');
    assert.equal(r2.output, 'Step one #2');

    const r3 = await djinn.interact({ input: 'finish', token: r2.token });
    assert.equal(r3.status, 'completed');
    assert.equal(r3.output, 'Completed by onResume!');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('djinn-core onClarify handles clarification_required and no_match on waiting steps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-onclarify-'));
  try {
    const clarifyCalls = [];

    const flow = {
      id: 'color',
      description: 'Collect favorite color',
      initial: 'ask',
      steps: {
        ask: {
          instructions: 'Ask for color',
          onExecute: () => ({ type: 'wait', resume: 'collect', instructions: 'Expect favorite color.', output: 'What is your favorite color?' }),
          onUndo: () => {},
        },
        collect: {
          instructions: 'Collect favorite color',
          onClarify: (ctx) => {
            clarifyCalls.push({ reason: ctx.reason, input: ctx.input, step: ctx.step });
            if (ctx.input === 'reset') return { type: 'next', step: 'ask' };
            return { type: 'wait', output: `Custom clarify (${ctx.reason}): please name a color.` };
          },
          onExecute: (ctx) => ({ type: 'complete', output: `Color: ${ctx.input}` }),
          onUndo: () => {},
        },
      },
    };

    const djinn = new DjinnLlm({
      model: new OpenAIModel({
        ...modelConfig,
        fetch: withIntent(async (_url, init) => {
          const body = JSON.parse(init.body);
          const ctx = routingContext(body);
          if (ctx.input === 'start') return routingResponse(body, 'color');
          return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'clarify', arguments: '{}' } }] } }] });
        }),
      }),
      flows: [flow],
      store: new FlowStore(new FileStoreAdapter(dir)),
    });

    const r1 = await djinn.interact({ input: 'start' });
    const r2 = await djinn.interact({ input: '???', token: r1.token });
    assert.equal(r2.outcome, 'clarification_required');
    assert.equal(r2.status, 'waiting');
    assert.equal(r2.output, 'Custom clarify (clarification_required): please name a color.');

    const r3 = await djinn.interact({ input: 'reset', token: r2.token });
    assert.equal(r3.outcome, 'executed');
    assert.equal(r3.status, 'waiting');
    assert.equal(r3.output, 'What is your favorite color?');
    assert.deepEqual(clarifyCalls, [
      { reason: 'clarification_required', input: '???', step: 'collect' },
      { reason: 'clarification_required', input: 'reset', step: 'collect' },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('djinn-core restarting a flow midway triggers onUndo rollback and onCancel before restarting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-restart-'));
  try {
    const events = [];

    const flow = {
      id: 'order',
      description: 'Create an order',
      initial: 'step-one',
      steps: {
        'step-one': {
          instructions: 'First step',
          onExecute: (ctx) => {
            const attempt = Number(ctx.state.get('attempt') ?? 0) + 1;
            ctx.state.set('attempt', attempt);
            ctx.state.set('draft', `draft-${attempt}`);
            events.push(`execute:step-one:${attempt}`);
            return { type: 'wait', resume: 'step-two', instructions: 'Expect value.', output: `Enter value (attempt ${attempt})` };
          },
          onUndo: (ctx) => {
            events.push(`undo:step-one:${ctx.state.get('draft')}`);
            ctx.state.delete('draft');
          },
        },
        'step-two': {
          instructions: 'Second step',
          onCancel: (ctx) => {
            events.push(`cancel:step-two:${ctx.reason}:${ctx.interruptedBy}`);
            assert.equal(ctx.state.get('draft'), undefined, 'onUndo should have invalidated draft state before onCancel');
          },
          onExecute: (ctx) => {
            events.push(`execute:step-two:${ctx.input}`);
            return { type: 'complete', output: `Saved ${ctx.input} with ${ctx.state.get('draft')}` };
          },
          onUndo: () => {
            events.push('undo:step-two');
          },
        },
      },
    };

    const djinn = new DjinnLlm({
      model: new OpenAIModel({
        ...modelConfig,
        fetch: withIntent(async (_url, init) => {
          const body = JSON.parse(init.body);
          const ctx = routingContext(body);
          if (ctx.input === 'start order' || ctx.input === 'restart order') return routingResponse(body, 'order');
          return routingResponse(body, null);
        }),
      }),
      flows: [flow],
      store: new FlowStore(new FileStoreAdapter(dir)),
    });

    const r1 = await djinn.interact({ input: 'start order' });
    assert.equal(r1.output, 'Enter value (attempt 1)');

    const r2 = await djinn.interact({ input: 'restart order', token: r1.token });
    assert.equal(r2.status, 'waiting');
    assert.equal(r2.output, 'Enter value (attempt 2)');

    const r3 = await djinn.interact({ input: 'widget', token: r2.token });
    assert.equal(r3.status, 'completed');
    assert.equal(r3.output, 'Saved widget with draft-2');

    assert.deepEqual(events, [
      'execute:step-one:1',
      'undo:step-one:draft-1',
      'cancel:step-two:restarted:order',
      'execute:step-one:2',
      'execute:step-two:widget',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('djinn-core onReselect can absorb panic retyping with wait or run maintenance before rollback/restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-onreselect-'));
  try {
    const events = [];

    const flow = {
      id: 'order',
      description: 'Create an order',
      initial: 'step-one',
      steps: {
        'step-one': {
          instructions: 'First step',
          onExecute: (ctx) => {
            const attempt = Number(ctx.state.get('attempt') ?? 0) + 1;
            ctx.state.set('attempt', attempt);
            events.push(`execute:step-one:${attempt}`);
            return { type: 'wait', resume: 'step-two', instructions: 'Wait in step two.', output: `Step one #${attempt}` };
          },
          onUndo: () => {
            events.push('undo:step-one');
          },
        },
        'step-two': {
          instructions: 'Second step',
          onReselect: (ctx) => {
            events.push(`reselect:step-two:${ctx.input}`);
            if (ctx.input === 'panic retype') {
              return { type: 'wait', output: 'Already in progress — please provide your answer.' };
            }
            ctx.state.set('cleanedBeforeRestart', true);
            return { type: 'restart' };
          },
          onCancel: (ctx) => {
            events.push(`cancel:step-two:${ctx.reason}:cleaned=${Boolean(ctx.state.get('cleanedBeforeRestart'))}`);
          },
          onExecute: () => ({ type: 'complete', output: 'Done' }),
          onUndo: () => {},
        },
      },
    };

    const djinn = new DjinnLlm({
      model: new OpenAIModel({
        ...modelConfig,
        fetch: withIntent(async (_url, init) => {
          const body = JSON.parse(init.body);
          return routingResponse(body, 'order');
        }),
      }),
      flows: [flow],
      store: new FlowStore(new FileStoreAdapter(dir)),
    });

    const r1 = await djinn.interact({ input: 'start' });
    assert.equal(r1.output, 'Step one #1');

    const r2 = await djinn.interact({ input: 'panic retype', token: r1.token });
    assert.equal(r2.status, 'waiting');
    assert.equal(r2.output, 'Already in progress — please provide your answer.');

    const r3 = await djinn.interact({ input: 'start over', token: r2.token });
    assert.equal(r3.status, 'waiting');
    assert.equal(r3.output, 'Step one #2');

    assert.deepEqual(events, [
      'execute:step-one:1',
      'reselect:step-two:panic retype',
      'reselect:step-two:start over',
      'undo:step-one',
      'cancel:step-two:restarted:cleaned=true',
      'execute:step-one:2',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('djinn-core accepts plain Step objects and Step class instances interchangeably', async () => {
  const { Step } = await import('../dist/llm/index.js');
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-step-interop-'));
  try {
    class ClassStep extends Step {
      instructions = 'Class-based first step';
      onExecute() {
        return { type: 'next', step: 'plain' };
      }
      onUndo() {}
    }

    const plainStep = {
      instructions: 'Plain object second step',
      onExecute: () => ({ type: 'complete', output: 'interop-ok' }),
      onUndo: () => {},
    };

    const flow = {
      id: 'interop',
      description: 'Mix class and plain steps',
      initial: 'cls',
      steps: { cls: new ClassStep(), plain: plainStep },
    };

    const djinn = new DjinnLlm({
      model: new OpenAIModel({
        ...modelConfig,
        fetch: withIntent(async (_url, init) => routingResponse(JSON.parse(init.body), 'interop')),
      }),
      flows: [flow],
      store: new FlowStore(new FileStoreAdapter(dir)),
    });

    const res = await djinn.interact({ input: 'go' });
    assert.equal(res.status, 'completed');
    assert.equal(res.output, 'interop-ok');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
