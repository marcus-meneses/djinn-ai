import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnEngine, FlowStore, FileStoreAdapter } from '../dist/index.js';

function createEngine(flows, store, select) {
  return new DjinnEngine(
    () => ({
      select,
      createStepExtras: () => ({}),
      createSubStepExtras: () => ({}),
    }),
    { flows, store },
  );
}

test('flow-wise delegation suspends parent, runs multi-step child across restart, skips onResume, and passes child result to next', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-delegate-flow-'));
  try {
    const events = [];
    let onResumeCalled = false;

    const orderFlow = {
      id: 'order',
      description: 'Place an order',
      initial: 'checkout',
      steps: {
        checkout: {
          instructions: 'Start checkout and delegate auth',
          onExecute(ctx) {
            events.push(`order.checkout:${ctx.input}`);
            ctx.state.set('item', 'keyboard');
            return {
              type: 'delegate',
              flow: 'auth',
              next: 'finalize',
              input: { email: 'ada@example.com' },
              result: 'checkout-done',
            };
          },
          onUndo() {},
        },
        finalize: {
          instructions: 'Finalize order after auth',
          onResume() {
            onResumeCalled = true;
          },
          onExecute(ctx) {
            events.push(`order.finalize:${JSON.stringify(ctx.input)}`);
            return {
              type: 'complete',
              output: `Order confirmed for ${ctx.state.get('item')} (verified=${ctx.input.verified})`,
              result: { confirmed: true, auth: ctx.input },
            };
          },
          onUndo() {},
        },
      },
    };

    const authFlow = {
      id: 'auth',
      description: 'Authenticate user via OTP',
      initial: 'send_otp',
      steps: {
        send_otp: {
          instructions: 'Send OTP code',
          onExecute(ctx) {
            events.push(`auth.send_otp:${ctx.input.email}`);
            return { type: 'wait', resume: 'verify_otp', instructions: 'Expect a 6-digit OTP code.', output: 'Enter the 6-digit code.' };
          },
          onUndo() {},
        },
        verify_otp: {
          instructions: 'Verify OTP code',
          onExecute(ctx) {
            events.push(`auth.verify_otp:${ctx.input}`);
            return { type: 'next', step: 'issue_grant', result: { code: ctx.input } };
          },
          onUndo() {},
        },
        issue_grant: {
          instructions: 'Issue auth grant',
          onExecute() {
            events.push('auth.issue_grant');
            return { type: 'complete', output: 'Verified!', result: { verified: true, method: 'otp' } };
          },
          onUndo() {},
        },
      },
    };

    const select = async ({ activeFlow }) => (activeFlow ? { type: 'continue' } : { type: 'flow', flow: 'order' });
    const store = new FlowStore(new FileStoreAdapter(dir));
    const engine1 = createEngine([orderFlow, authFlow], store, select);

    // Turn 1: order.checkout delegates to auth.send_otp which waits for user OTP.
    const r1 = await engine1.interact({ input: 'place my order' });
    assert.equal(r1.status, 'waiting');
    assert.equal(r1.output, 'Enter the 6-digit code.');

    const mid = await store.load(r1.sessionId);
    assert.equal(mid.active.flow, 'auth');
    assert.equal(mid.active.position, 'verify_otp');
    assert.equal(mid.suspended.length, 1);
    assert.equal(mid.suspended[0].flow, 'order');
    assert.equal(mid.suspended[0].position, 'finalize');
    assert.equal(mid.suspended[0].delegated, true);

    // Turn 2 (after restart): user submits OTP -> auth completes -> order.finalize runs automatically!
    const engine2 = createEngine([orderFlow, authFlow], new FlowStore(new FileStoreAdapter(dir)), select);
    const r2 = await engine2.interact({ input: '482910', token: r1.token });
    assert.equal(r2.status, 'completed');
    assert.equal(r2.output, 'Order confirmed for keyboard (verified=true)');
    assert.equal(onResumeCalled, false);

    assert.deepEqual(events, [
      'order.checkout:place my order',
      'auth.send_otp:ada@example.com',
      'auth.verify_otp:482910',
      'auth.issue_grant',
      'order.finalize:{"verified":true,"method":"otp"}',
    ]);

    // Conversation transcript must record user inputs, never internal delegated payloads.
    const done = await store.load(r1.sessionId);
    assert.deepEqual(done.conversation, [
      { role: 'user', content: 'place my order' },
      { role: 'assistant', content: 'Enter the 6-digit code.' },
      { role: 'user', content: '482910' },
      { role: 'assistant', content: 'Order confirmed for keyboard (verified=true)' },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('step-wise delegation supports targeting a specific step in another flow or the same flow in one turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-delegate-step-'));
  try {
    const mainFlow = {
      id: 'main',
      description: 'Main flow',
      initial: 'start',
      steps: {
        start: {
          instructions: 'Delegate to helper step in same flow',
          onExecute() {
            return { type: 'delegate', step: 'local_helper', next: 'after_local', input: 20 };
          },
          onUndo() {},
        },
        local_helper: {
          instructions: 'Double the number',
          onExecute(ctx) {
            return { type: 'complete', result: ctx.input * 2 };
          },
          onUndo() {},
        },
        after_local: {
          instructions: 'Delegate to specific step in math flow',
          onExecute(ctx) {
            return { type: 'delegate', flow: 'math', step: 'add_two', next: 'finish', input: ctx.input };
          },
          onUndo() {},
        },
        finish: {
          instructions: 'Return final value',
          onExecute(ctx) {
            return { type: 'complete', output: `Result=${ctx.input}`, result: ctx.input };
          },
          onUndo() {},
        },
      },
    };

    const mathFlow = {
      id: 'math',
      description: 'Math helpers',
      initial: 'unused',
      steps: {
        unused: {
          instructions: 'Unused initial step',
          onExecute() { throw new Error('Should not run initial step'); },
          onUndo() {},
        },
        add_two: {
          instructions: 'Add 2',
          onExecute(ctx) {
            return { type: 'complete', result: ctx.input + 2 };
          },
          onUndo() {},
        },
      },
    };

    const engine = createEngine([mainFlow, mathFlow], new FlowStore(new FileStoreAdapter(dir)), async () => ({ type: 'flow', flow: 'main' }));
    const res = await engine.interact({ input: 'go' });
    assert.equal(res.status, 'completed');
    assert.equal(res.output, 'Result=42');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('nested delegation preserves falsy results and rollback clears delegated state cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-delegate-nested-'));
  try {
    const undos = [];
    const flowA = {
      id: 'a',
      description: 'Flow A',
      initial: 's1',
      steps: {
        s1: { instructions: 'Delegate to B', onExecute: () => ({ type: 'delegate', flow: 'b', next: 's2' }), onUndo() {} },
        s2: { instructions: 'Complete with B result', onExecute: ctx => ({ type: 'complete', output: ctx.input }), onUndo() {} },
      },
    };
    const flowB = {
      id: 'b',
      description: 'Flow B',
      initial: 's1',
      steps: {
        s1: { instructions: 'Delegate to C', onExecute: () => ({ type: 'delegate', flow: 'c', next: 's2' }), onUndo() { undos.push('b.s1'); } },
        s2: { instructions: 'Return falsy 0', onExecute: ctx => ({ type: 'complete', result: ctx.input === false ? 0 : 1 }), onUndo() {} },
      },
    };
    const flowC = {
      id: 'c',
      description: 'Flow C',
      initial: 's1',
      steps: {
        s1: { instructions: 'Return false', onExecute: () => ({ type: 'complete', result: false }), onUndo() {} },
      },
    };

    const store = new FlowStore(new FileStoreAdapter(dir));
    const engine = createEngine([flowA, flowB, flowC], store, async () => ({ type: 'flow', flow: 'a' }));
    const res = await engine.interact({ input: 'run' });
    assert.equal(res.status, 'completed');
    assert.equal(res.output, 0);

    // Rollback of a waiting delegated child must pop parent cleanly without leaving delegated: true.
    const waitChild = {
      id: 'child',
      description: 'Waiting child',
      initial: 'hold',
      steps: {
        hold: {
          instructions: 'Wait',
          onExecute: () => ({ type: 'wait', resume: 'hold', instructions: 'Wait for continuation.', output: 'waiting' }),
          onUndo: () => { undos.push('child.hold'); },
        },
      },
    };
    const parent = {
      id: 'parent',
      description: 'Parent',
      initial: 'go',
      steps: {
        go: { instructions: 'Delegate to child', onExecute: () => ({ type: 'delegate', flow: 'child', next: 'after' }), onUndo() {} },
        after: { instructions: 'After', onExecute: () => ({ type: 'complete', output: 'done' }), onUndo() {} },
      },
    };
    const e2 = createEngine([parent, waitChild], store, async () => ({ type: 'flow', flow: 'parent' }));
    const started = await e2.interact({ input: 'start' });
    await e2.rollback(started.sessionId);
    const afterRollback = await store.load(started.sessionId);
    assert.deepEqual(undos, ['child.hold']);
    assert.equal(afterRollback.active.flow, 'parent');
    assert.equal(afterRollback.active.delegated, undefined);
    assert.equal(afterRollback.status, 'waiting');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('delegate rejects invalid targets and enforces max delegation depth', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-delegate-guard-'));
  try {
    const store = new FlowStore(new FileStoreAdapter(dir));
    const badCases = [
      { type: 'delegate', flow: 'missing_flow', next: 'done' },
      { type: 'delegate', flow: 'main', step: 'missing_step', next: 'done' },
      { type: 'delegate', flow: 'main', next: 'missing_next' },
    ];
    for (const outcome of badCases) {
      const flow = {
        id: 'main',
        description: 'Main',
        initial: 'start',
        steps: {
          start: { instructions: 'Bad delegate', onExecute: () => outcome, onUndo() {} },
          done: { instructions: 'Done', onExecute: () => ({ type: 'complete' }), onUndo() {} },
        },
      };
      const engine = createEngine([flow], store, async () => ({ type: 'flow', flow: 'main' }));
      await assert.rejects(() => engine.interact({ input: 'go' }), err => err.code === 'STEP_FAILED');
    }

    // Infinite self-delegation hits depth limit (16) cleanly.
    const recursiveFlow = {
      id: 'loop',
      description: 'Recursive',
      initial: 'recur',
      steps: {
        recur: { instructions: 'Delegate to self', onExecute: () => ({ type: 'delegate', flow: 'loop', next: 'recur' }), onUndo() {} },
      },
    };
    const engine = createEngine([recursiveFlow], store, async () => ({ type: 'flow', flow: 'loop' }));
    await assert.rejects(() => engine.interact({ input: 'go' }), err => err.code === 'STEP_FAILED');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('routable: false hides helper flows from idle routing while still allowing delegation and waiting continuation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-routable-'));
  try {
    const seenIdleFlows = [];
    const seenWaitingFlows = [];

    const parent = {
      id: 'order',
      description: 'Order flow',
      initial: 'start',
      steps: {
        start: { onExecute: () => ({ type: 'delegate', flow: 'helper', next: 'done' }), onUndo() {} },
        done: { onExecute: ctx => ({ type: 'complete', output: `Done:${ctx.input}` }), onUndo() {} },
      },
    };
    const helper = {
      id: 'helper',
      description: 'Internal helper flow',
      routable: false,
      initial: 'ask',
      steps: {
        ask: { onExecute: () => ({ type: 'wait', resume: 'finish', instructions: 'Expect answer.', output: 'Helper asks?' }), onUndo() {} },
        finish: { onExecute: ctx => ({ type: 'complete', result: ctx.input }), onUndo() {} },
      },
    };

    const engine = createEngine([parent, helper], new FlowStore(new FileStoreAdapter(dir)), async ({ activeFlow, flows }) => {
      if (activeFlow === null) {
        seenIdleFlows.push(flows.map(f => f.id));
        return { type: 'flow', flow: 'order' };
      }
      seenWaitingFlows.push({ activeFlow, flows: flows.map(f => f.id) });
      return { type: 'continue' };
    });

    const t1 = await engine.interact({ input: 'start' });
    assert.equal(t1.status, 'waiting');
    assert.equal(t1.output, 'Helper asks?');
    assert.deepEqual(seenIdleFlows, [['order']]);

    const t2 = await engine.interact({ input: 'yes', token: t1.token });
    assert.equal(t2.status, 'completed');
    assert.equal(t2.output, 'Done:yes');
    assert.deepEqual(seenWaitingFlows, [{ activeFlow: 'helper', flows: ['helper'] }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
