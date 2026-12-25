import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnDecision } from '../dist/decision/index.js';
import { FlowStore, complete } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { TypesafeDecisionModel } from '@djinn-ai/models';

test('DjinnDecision.on() emits workflow and custom events during normal interact() and execute()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-decision-stream-'));
  try {
    const model = new TypesafeDecisionModel({
      model: 'decision-test',
      baseURL: 'https://decision.test',
      apiKey: 'secret',
      fetch: async () => Response.json({
        answers: {
          routing: { value: 'select_greet', probabilities: { select_greet: 0.99 } },
          is_ambiguous: { value: false, probability: 0.01 },
        },
      }),
    });

    const flow = {
      id: 'greet',
      description: 'Greet the user',
      initial: 'say_hi',
      steps: {
        say_hi: {
          onExecute(context) {
            context.emit({ type: 'custom', name: 'greeting.ready', data: { input: context.input } });
            return complete({ output: 'Hello!' });
          },
          onUndo() {},
        },
      },
    };

    const runtime = new DjinnDecision({ flows: [flow], model, store: new FlowStore(new FileStoreAdapter(dir)) });
    const events = [];
    runtime.on('*', event => events.push(event.type));

    const result = await runtime.interact({ input: 'hi' });
    assert.equal(result.status, 'completed');
    assert.equal(result.output, 'Hello!');
    assert.deepEqual(events, ['flow.selected', 'step.start', 'custom', 'step.end']);

    events.length = 0;
    const execResult = await runtime.execute({ flow: 'greet', input: 'direct' });
    assert.equal(execResult.output, 'Hello!');
    assert.deepEqual(events, ['step.start', 'custom', 'step.end']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
