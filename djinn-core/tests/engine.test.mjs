import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnEngine, DjinnError, FlowStore, FileStoreAdapter, State, SubStep } from '../dist/index.js';

function createTestAdapter(routeFn) {
  return {
    metadata: { adapter: 'test' },
    select: routeFn,
    createStepExtras: () => ({}),
    createSubStepExtras: () => ({}),
  };
}

test('DjinnEngine executes multi-step interact, wait, token rotation, substep, and completion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-engine-'));
  try {
    class Upper extends SubStep {
      instructions = 'Uppercase input string.';
      run(context) {
        return context.input.toUpperCase();
      }
    }

    const flow = {
      id: 'greet',
      description: 'Greet a user',
      initial: 'ask',
      steps: {
        ask: {
          instructions: 'Ask for user name.',
          onExecute() {
            return { type: 'wait', resume: 'finish', instructions: 'Expect a name.', output: 'What is your name?' };
          },
          onUndo() {},
        },
        finish: {
          instructions: 'Greet the user by name.',
          async onExecute(context) {
            const upper = await context.runSubStep(new Upper(), String(context.input));
            assert.ok(context.state instanceof State);
            assert.deepEqual(context.state.toJSON(), {});
            context.state.set('name', upper);
            return { type: 'complete', output: `Hello ${upper}`, result: upper };
          },
          onUndo() {},
        },
      },
    };

    const adapter = createTestAdapter(async ({ activeFlow }) =>
      activeFlow ? { type: 'continue' } : { type: 'flow', flow: 'greet' },
    );
    const engine = new DjinnEngine(adapter, { flows: [flow], store: new FlowStore(new FileStoreAdapter(dir)) });

    const first = await engine.interact({ input: 'hi' });
    assert.equal(first.status, 'waiting');
    assert.equal(first.output, 'What is your name?');
    assert.equal(first.outcome, 'executed');

    // Replaying consumed token must fail after second turn.
    const second = await engine.interact({ input: 'marcus', token: first.token });
    assert.equal(second.status, 'completed');
    assert.equal(second.output, 'Hello MARCUS');

    await assert.rejects(
      () => engine.interact({ input: 'replay', token: first.token }),
      (error) => error instanceof DjinnError && error.code === 'INVALID_TOKEN',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DjinnEngine supports headless execute(), rollback(), suspend/onResume, and recover()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-exec-'));
  try {
    const undone = [];
    let failOnce = true;

    const mainFlow = {
      id: 'main',
      description: 'Main workflow',
      initial: 'step1',
      steps: {
        step1: {
          instructions: 'First step.',
          onExecute() {
            return { type: 'wait', resume: 'step2', instructions: 'Expect step 2 input.', output: 'Step 1 done', result: 'r1' };
          },
          onUndo(_ctx, result) {
            undone.push(result);
          },
        },
        step2: {
          instructions: 'Second step.',
          onExecute() {
            if (failOnce) {
              failOnce = false;
              throw new Error('boom');
            }
            return { type: 'complete', output: 'Step 2 done', result: 'r2' };
          },
          onUndo(_ctx, result) {
            undone.push(result);
          },
          onResume() {
            return { type: 'wait', output: 'Resumed main' };
          },
        },
      },
    };

    const sideFlow = {
      id: 'side',
      description: 'Side flow',
      initial: 'run',
      interrupts: { main: 'suspend' },
      steps: {
        run: {
          instructions: 'Run side flow.',
          onExecute() {
            return { type: 'complete', output: 'Side done', result: 'side-ok' };
          },
          onUndo() {},
        },
      },
    };

    const engine = new DjinnEngine(
      createTestAdapter(async ({ activeFlow }) => (activeFlow ? { type: 'continue' } : { type: 'no_match' })),
      { flows: [mainFlow, sideFlow], store: new FlowStore(new FileStoreAdapter(dir)) },
    );

    const exec1 = await engine.execute({ flow: 'main', input: 'start' });
    assert.equal(exec1.status, 'waiting');
    assert.equal(exec1.output, 'Step 1 done');

    // Execute side flow within same session: suspends main, completes side, runs main.step2.onResume.
    const execSide = await engine.execute({ flow: 'side', sessionId: exec1.sessionId });
    assert.equal(execSide.status, 'waiting');
    assert.equal(execSide.output, 'Resumed main');

    // Rollback active main flow undoes step1.
    await engine.rollback(exec1.sessionId);
    assert.deepEqual(undone, ['r1']);

    // Failure + recover(retry)
    const exec2 = await engine.execute({ flow: 'main' });
    assert.equal(exec2.status, 'waiting');
    const recovered = await engine.recover(exec2.sessionId);
    await assert.rejects(
      () => engine.interact({ input: 'go', token: recovered.token }),
      (error) => error instanceof DjinnError && error.code === 'STEP_FAILED',
    );
    const afterRecover = await engine.recover(exec2.sessionId, { run: { action: 'retry' } });
    assert.equal(afterRecover.status, 'waiting');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('State enforces JSON-only data, defensive cloning, clear/replace, template isolation, and closed-scope guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-state-'));
  try {
    const template = new State({ plan: 'Pro', nested: { count: 1 } });
    let leakedState;

    const flow = {
      id: 'mutate',
      description: 'Mutate state',
      initial: 'run',
      steps: {
        run: {
          instructions: 'Inspect and update state.',
          onExecute(context) {
            leakedState = context.state;
            assert.equal(context.state.get('plan'), 'Pro');
            assert.equal(context.state.has('plan'), true);
            // Mutating returned clone must not corrupt stored state.
            const nested = context.state.get('nested');
            nested.count = 999;
            assert.deepEqual(context.state.get('nested'), { count: 1 });

            // Non-JSON value must throw immediately on set().
            assert.throws(
              () => context.state.set('bad', new Date()),
              (error) => error instanceof DjinnError && error.code === 'INVALID_DATA',
            );

            if (context.input === 'wipe') {
              context.state.clear().set('fresh', true);
            } else if (context.input === 'replace') {
              context.state.replace({ replaced: true });
            } else {
              context.state.set('plan', 'Enterprise').delete('nested');
            }
            return { type: 'complete', output: context.state.toJSON() };
          },
          onUndo() {},
        },
      },
    };

    const engine = new DjinnEngine(
      createTestAdapter(async () => ({ type: 'flow', flow: 'mutate' })),
      { flows: [flow], store: new FlowStore(new FileStoreAdapter(dir)), state: template },
    );

    const s1 = await engine.interact({ input: 'upgrade' });
    assert.deepEqual(s1.output, { plan: 'Enterprise' });
    // Closed-scope guard must reject mutations after step returns.
    assert.throws(
      () => leakedState.set('late', true),
      (error) => error instanceof DjinnError && error.code === 'SUBSTEP_CONTEXT_CLOSED',
    );

    // Template and fresh sessions must remain isolated from s1's mutations.
    assert.equal(template.get('plan'), 'Pro');
    const s2 = await engine.interact({ input: 'wipe' });
    assert.deepEqual(s2.output, { fresh: true });
    const s3 = await engine.interact({ input: 'replace' });
    assert.deepEqual(s3.output, { replaced: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
