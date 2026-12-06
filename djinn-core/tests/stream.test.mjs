import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DjinnEngine,
  EventStream,
  FlowStore,
  FileStoreAdapter,
  complete,
  delegate,
  wait,
} from '../dist/index.js';

function createEngine(dir, flows, route, stream) {
  return new DjinnEngine(
    {
      select: async context => route(context),
      createStepExtras: () => ({}),
      createSubStepExtras: () => ({}),
    },
    { flows, store: new FlowStore(new FileStoreAdapter(dir)), ...(stream ? { stream } : {}) },
  );
}

test('DjinnEngine.on() receives flow, step, custom, and delegation events during normal interact()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-stream-'));
  try {
    const authFlow = {
      id: 'auth',
      description: 'Verify identity',
      routable: false,
      initial: 'check',
      steps: {
        check: {
          onExecute(context) {
            context.emit({ type: 'custom', name: 'auth.verified', data: { user: context.input } });
            return complete({ result: { verified: true }, output: 'Verified' });
          },
          onUndo() {},
        },
      },
    };
    const orderFlow = {
      id: 'order',
      description: 'Place order',
      initial: 'start',
      steps: {
        start: {
          onExecute() {
            return delegate({ flow: 'auth', next: 'finish', input: 'alice' });
          },
          onUndo() {},
        },
        finish: {
          onExecute(context) {
            return complete({ output: `Order confirmed (${context.input.verified})` });
          },
          onUndo() {},
        },
      },
    };

    const engine = createEngine(dir, [orderFlow, authFlow], () => ({ type: 'flow', flow: 'order' }));
    const events = [];
    const customEvents = [];
    const offAll = engine.on('*', event => events.push(event));
    engine.on('custom', event => customEvents.push(event));

    const result = await engine.interact({ input: 'buy' });

    assert.equal(result.status, 'completed');
    assert.equal(result.output, 'Order confirmed (true)');
    assert.ok(result.token);
    assert.deepEqual(
      events.map(e => e.type),
      [
        'flow.selected',
        'step.start',
        'step.end',
        'delegate.start',
        'step.start',
        'custom',
        'step.end',
        'delegate.end',
        'step.start',
        'step.end',
      ],
    );
    assert.deepEqual(customEvents, [{ type: 'custom', name: 'auth.verified', data: { user: 'alice' } }]);

    // Unsubscribe stops further delivery.
    offAll();
    const countBefore = events.length;
    await engine.execute({ flow: 'order', input: 'buy again' });
    assert.equal(events.length, countBefore);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DjinnEngine.on() works with shared EventStream, execute(), and isolates throwing listeners', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-exec-stream-'));
  try {
    const flow = {
      id: 'ping',
      description: 'Ping',
      initial: 'run',
      steps: {
        run: {
          onExecute(context) {
            context.emit({ type: 'custom', name: 'progress', data: 50 });
            return complete({ output: 'pong', result: { ok: true } });
          },
          onUndo() {},
        },
      },
    };
    const shared = new EventStream();
    const seen = [];
    shared.on('step.start', e => seen.push(`start:${e.step}`));
    shared.on('custom', () => {
      throw new Error('broken SSE socket');
    });
    shared.on('step.end', e => seen.push(`end:${e.step}`));

    const engine = createEngine(dir, [flow], () => ({ type: 'flow', flow: 'ping' }), shared);

    const execResult = await engine.execute({ flow: 'ping', input: 'hi' });
    assert.equal(execResult.output, 'pong');
    assert.deepEqual(seen, ['start:run', 'end:run']);

    const interactResult = await engine.interact({ input: 'hi' });
    assert.equal(interactResult.status, 'completed');
    assert.equal(interactResult.output, 'pong');
    assert.ok(interactResult.token);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DjinnEngine.on() emits rollback.start and rollback.end when compensating on restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-rollback-stream-'));
  try {
    const flow = {
      id: 'checkout',
      description: 'Checkout',
      initial: 'ask',
      steps: {
        ask: {
          onExecute() {
            return wait({ resume: 'confirm', instructions: 'Confirm?', output: 'Confirm?' });
          },
          onUndo() {},
        },
        confirm: {
          onExecute() {
            return complete({ output: 'Done' });
          },
          onUndo() {},
        },
      },
    };
    const engine = createEngine(dir, [flow], () => ({ type: 'flow', flow: 'checkout' }));

    const first = await engine.interact({ input: 'start' });
    assert.equal(first.status, 'waiting');

    const rollbacks = [];
    engine.on('rollback.start', e => rollbacks.push(`start:${e.flow}:${e.reason}`));
    engine.on('rollback.end', e => rollbacks.push(`end:${e.flow}:${e.reason}`));

    await engine.interact({ input: 'restart', token: first.token });
    assert.deepEqual(rollbacks, ['start:checkout:restarted', 'end:checkout:restarted']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
