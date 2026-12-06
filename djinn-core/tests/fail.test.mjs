import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DjinnEngine,
  Flow,
  FlowStore,
  FileStoreAdapter,
  State,
  Step,
  complete,
  delegate,
  fail,
  next,
} from '../dist/index.js';

function createEngine(dir, flows, route, state) {
  return new DjinnEngine(
    {
      select: async context => route(context),
      createStepExtras: () => ({}),
      createSubStepExtras: () => ({}),
    },
    { flows, store: new FlowStore(new FileStoreAdapter(dir)), ...(state ? { state } : {}) },
  );
}

test('fail() runs onUndo on previously completed steps in reverse order, calls onCancel, emits rollback events, and keeps session healthy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-fail-'));
  try {
    const log = [];
    const checkoutFlow = {
      id: 'checkout',
      description: 'Checkout order',
      initial: 'reserve',
      steps: {
        reserve: {
          onExecute(context) {
            log.push('exec:reserve');
            context.state.set('reserved', true);
            return next({ step: 'hold', result: { reservationId: 'res-1' } });
          },
          onUndo(context, result) {
            log.push(`undo:reserve:${result.reservationId}`);
            context.state.delete('reserved');
          },
        },
        hold: {
          onExecute() {
            log.push('exec:hold');
            return next({ step: 'charge', result: { holdId: 'hold-1' } });
          },
          onUndo(_context, result) {
            log.push(`undo:hold:${result.holdId}`);
          },
        },
        charge: {
          onExecute() {
            log.push('exec:charge');
            return fail({ output: 'Card declined.', result: { code: 'CARD_DECLINED' } });
          },
          onUndo() {
            log.push('undo:charge:SHOULD_NOT_RUN');
          },
          onCancel(context) {
            log.push(`cancel:charge:${context.reason}`);
          },
        },
      },
    };
    const greetFlow = {
      id: 'greet',
      description: 'Greet',
      initial: 'hi',
      steps: {
        hi: {
          onExecute(context) {
            return complete({ output: `Hi! reserved=${String(context.state.has('reserved'))}` });
          },
          onUndo() {},
        },
      },
    };

    let turn = 0;
    const engine = createEngine(
      dir,
      [checkoutFlow, greetFlow],
      () => ({ type: 'flow', flow: ++turn === 1 ? 'checkout' : 'greet' }),
      new State({ reserved: false }),
    );

    const events = [];
    engine.on('*', e => events.push(e));

    const first = await engine.interact({ input: 'buy' });
    assert.equal(first.status, 'idle');
    assert.equal(first.output, 'Card declined.');
    assert.ok(first.token);

    assert.deepEqual(log, [
      'exec:reserve',
      'exec:hold',
      'exec:charge',
      'undo:hold:hold-1',
      'undo:reserve:res-1',
      'cancel:charge:failed',
    ]);
    assert.ok(events.some(e => e.type === 'step.end' && e.step === 'charge' && e.transition === 'fail'));
    assert.ok(events.some(e => e.type === 'rollback.start' && e.flow === 'checkout' && e.reason === 'failed'));
    assert.ok(events.some(e => e.type === 'rollback.end' && e.flow === 'checkout' && e.reason === 'failed'));

    // Session is healthy and accepts the next interaction using the rotated continuation token.
    const second = await engine.interact({ input: 'hello', token: first.token });
    assert.equal(second.status, 'completed');
    assert.equal(second.output, 'Hi! reserved=false');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fail() inside a delegated child flow compensates only the child and passes failure result to parent next step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-fail-delegate-'));
  try {
    const log = [];
    const paymentFlow = {
      id: 'payment',
      description: 'Process payment',
      routable: false,
      initial: 'authorize',
      steps: {
        authorize: {
          onExecute() {
            log.push('child:exec:authorize');
            return next({ step: 'capture', result: 'auth-99' });
          },
          onUndo(_ctx, result) {
            log.push(`child:undo:authorize:${result}`);
          },
        },
        capture: {
          onExecute() {
            log.push('child:exec:capture');
            return fail({ result: { ok: false, reason: 'declined' }, output: 'Capture failed' });
          },
          onUndo() {
            log.push('child:undo:capture:SHOULD_NOT_RUN');
          },
        },
      },
    };
    const orderFlow = {
      id: 'order',
      description: 'Order',
      initial: 'start',
      steps: {
        start: {
          onExecute() {
            log.push('parent:exec:start');
            return delegate({ flow: 'payment', next: 'after_payment', input: { amount: 50 } });
          },
          onUndo() {
            log.push('parent:undo:start:SHOULD_NOT_RUN');
          },
        },
        after_payment: {
          onExecute(context) {
            log.push(`parent:exec:after:${context.input.reason}`);
            return complete({ output: `Handled failure: ${context.input.reason}` });
          },
          onUndo() {},
        },
      },
    };

    const engine = createEngine(dir, [orderFlow, paymentFlow], () => ({ type: 'flow', flow: 'order' }));
    const res = await engine.interact({ input: 'place order' });

    assert.equal(res.status, 'completed');
    assert.equal(res.output, 'Handled failure: declined');
    assert.deepEqual(log, [
      'parent:exec:start',
      'child:exec:authorize',
      'child:exec:capture',
      'child:undo:authorize:auth-99',
      'parent:exec:after:declined',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fail() works cleanly in headless execute()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-fail-exec-'));
  try {
    let undone = false;
    const flow = {
      id: 'job',
      description: 'Job',
      initial: 'prep',
      steps: {
        prep: {
          onExecute() {
            return next({ step: 'run', result: 'prep-ok' });
          },
          onUndo() {
            undone = true;
          },
        },
        run: {
          onExecute() {
            return fail({ output: 'Job aborted', result: { reason: 'quota' } });
          },
          onUndo() {},
        },
      },
    };
    const engine = createEngine(dir, [flow], () => ({ type: 'flow', flow: 'job' }));
    const res = await engine.execute({ flow: 'job', input: null });
    assert.equal(res.status, 'idle');
    assert.equal(res.output, 'Job aborted');
    assert.deepEqual(res.result, { reason: 'quota' });
    assert.equal(undone, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Step.next() without target step advances sequentially through flow.steps and rejects on last step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-implicit-next-'));
  try {
    const order = [];
    class ReusableStep extends Step {
      constructor(label) {
        super();
        this.label = label;
      }
      onExecute(context) {
        order.push(this.label);
        context.state.set(this.label, true);
        return Step.next({ result: this.label });
      }
      onUndo() {}
    }

    const linearFlow = {
      id: 'linear',
      description: 'Linear flow',
      initial: 'first',
      steps: {
        first: new ReusableStep('first'),
        second: new ReusableStep('second'),
        finish: {
          onExecute() {
            order.push('finish');
            return Flow.complete({ output: 'all done' });
          },
          onUndo() {},
        },
      },
    };

    const brokenLastFlow = {
      id: 'broken_last',
      description: 'Calls Step.next() on last step',
      initial: 'only',
      steps: {
        only: {
          onExecute() {
            return Step.next();
          },
          onUndo() {},
        },
      },
    };

    const engine = createEngine(dir, [linearFlow, brokenLastFlow], () => ({ type: 'flow', flow: 'linear' }));
    const res = await engine.interact({ input: 'go' });
    assert.equal(res.status, 'completed');
    assert.equal(res.output, 'all done');
    assert.deepEqual(order, ['first', 'second', 'finish']);

    // Calling Step.next() on the final step fails cleanly as STEP_FAILED instead of silently completing.
    await assert.rejects(
      () => engine.execute({ flow: 'broken_last', input: 'go' }),
      e => e.code === 'STEP_FAILED' && e.statusCode === 409,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('onUndo is optional on Step (defaults to no-op during compensation) and rejects non-function values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-optional-undo-'));
  try {
    const undone = [];
    const flow = {
      id: 'mixed',
      description: 'Mix of steps with and without onUndo',
      initial: 'reserve',
      steps: {
        reserve: {
          onExecute() {
            return Step.next({ result: 'r1' });
          },
          onUndo(_ctx, result) {
            undone.push(result);
          },
        },
        read_only_check: {
          onExecute() {
            return Step.next();
          },
        },
        abort_here: {
          onExecute() {
            return Flow.fail({ output: 'Stopped' });
          },
        },
      },
    };

    const engine = createEngine(dir, [flow], () => ({ type: 'flow', flow: 'mixed' }));
    const res = await engine.interact({ input: 'go' });
    assert.equal(res.status, 'idle');
    assert.equal(res.output, 'Stopped');
    assert.deepEqual(undone, ['r1']);

    assert.throws(
      () => createEngine(dir, [{
        id: 'bad',
        description: 'Invalid onUndo',
        initial: 's1',
        steps: { s1: { onExecute: () => Flow.complete(), onUndo: 'not-a-fn' } },
      }], () => ({ type: 'no_match' })),
      e => e.code === 'INVALID_FLOW',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('State<Schema> enforces compile-time schema keys/values while preserving untyped State compatibility', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-state-types-'));
  try {
    const coreDist = resolve('dist/index.d.ts');
    const tsFile = join(dir, 'check.ts');
    await writeFile(tsFile, `
import { State, type Flow, type Json } from ${JSON.stringify(coreDist.replace(/\.d\.ts$/, '.js'))};

interface OrderState {
  count: number;
  customer: { id: string; vip: boolean };
}

// Typed State<OrderState>
const typed = new State<OrderState>({ count: 0 });
typed.set('count', 1);
typed.set('customer', { id: 'u1', vip: true });
const c: number | undefined = typed.get('count');
const cust: { id: string; vip: boolean } | undefined = typed.get('customer');
void c;
void cust;

// @ts-expect-error wrong value type for 'count'
typed.set('count', 'not-a-number');
// @ts-expect-error unknown key
typed.get('nonexistent');
// @ts-expect-error unknown key
typed.set('nonexistent', 123);

// Typed Flow<..., OrderState>
const flow: Flow<Record<string, never>, Record<string, never>, OrderState> = {
  id: 'order',
  description: 'Order',
  initial: 'start',
  steps: {
    start: {
      onExecute(context) {
        const n: number | undefined = context.state.get('count');
        context.state.set('count', (n ?? 0) + 1);
        return { type: 'complete' };
      },
      onUndo() {},
    },
  },
};
void flow;

// Untyped State remains fully dynamic and supports explicit get<T>()
const dynamic = new State({ name: 'Ada' });
dynamic.set('anything', [1, 2, 3]);
const anyVal: Json | undefined = dynamic.get('anything');
const strVal: string | undefined = dynamic.get<string>('name');
void anyVal;
void strVal;
`);
    const tscBin = resolve('../node_modules/.bin/tsc');
    execFileSync(tscBin, ['--noEmit', '--strict', '--exactOptionalPropertyTypes', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', '--skipLibCheck', tsFile], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
