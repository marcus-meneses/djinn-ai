import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMiddleware,
  DjinnEngine,
  Flow,
  FlowStore,
  getLocals,
  getRemainingMs,
  getSignal,
  InteractionStore,
  RamStoreAdapter,
  runWithScope,
  Step,
} from '../dist/index.js';

test('RunScope isolates concurrent locals, returns frozen {} outside scope, and supports inheritSignal: false', async () => {
  const outside = getLocals();
  assert.deepEqual(outside, {});
  assert.equal(Object.isFrozen(outside), true);
  assert.equal(getSignal().aborted, false);
  assert.equal(getRemainingMs(), Infinity);

  const [alice, bob] = await Promise.all([
    runWithScope({ locals: { userId: 'alice' } }, async () => {
      await new Promise(r => setTimeout(r, 15));
      assert.equal(Object.isFrozen(getLocals()), true);
      return getLocals().userId;
    }),
    runWithScope({ locals: { userId: 'bob' } }, async () => {
      await new Promise(r => setTimeout(r, 5));
      return getLocals().userId;
    }),
  ]);
  assert.equal(alice, 'alice');
  assert.equal(bob, 'bob');

  // Nested scope merges locals, takes min expiresAt, and inheritSignal: false detaches aborted parent
  const parentController = new AbortController();
  parentController.abort('stop');
  const detached = runWithScope(
    { signal: parentController.signal, timeoutMs: 1000, locals: { userId: 'alice', role: 'user' } },
    () => {
      assert.equal(getSignal().aborted, true);
      return runWithScope(
        { inheritSignal: false, inheritLocals: true, locals: { role: 'admin' }, timeoutMs: 5000 },
        () => ({
          aborted: getSignal().aborted,
          locals: getLocals(),
        }),
      );
    },
  );
  assert.equal(detached.aborted, false);
  assert.deepEqual(detached.locals, { userId: 'alice', role: 'admin' });
});

test('DjinnEngine rolls back completed steps on external signal abort, records aborted history, and continues session', async () => {
  const store = new FlowStore(new RamStoreAdapter());
  const interactions = new InteractionStore(new RamStoreAdapter());
  const undoEvents = [];
  const controller = new AbortController();

  const orderFlow = {
    id: 'checkout',
    description: 'Checkout flow',
    initial: 'reserve',
    steps: {
      reserve: {
        onExecute() {
          return Step.next({ step: 'charge', result: { reservationId: 'res-1' } });
        },
        onUndo(_ctx, result) {
          undoEvents.push({
            reservationId: result.reservationId,
            userId: getLocals().userId,
            signalAborted: getSignal().aborted,
          });
        },
      },
      charge: {
        async onExecute(ctx) {
          controller.abort(new DOMException('User cancelled', 'AbortError'));
          assert.equal(ctx.signal.aborted, true);
          return Flow.complete({ output: 'should not complete' });
        },
        onUndo() {
          undoEvents.push({ shouldNotRun: true });
        },
      },
    },
  };

  const engine = new DjinnEngine(
    {
      select: async () => ({ type: 'flow', flow: 'checkout' }),
      createStepExtras: () => ({}),
      createSubStepExtras: () => ({}),
    },
    { flows: [orderFlow], store, interactions, timeoutMs: 5000 },
  );

  const res = await engine.interact({
    input: 'buy item',
    signal: controller.signal,
    locals: { userId: 'alice', secretJwt: 'jwt-never-persist' },
  });

  assert.equal(res.outcome, 'aborted');
  assert.equal(res.status, 'idle');
  assert.equal(typeof res.token, 'string');
  assert.deepEqual(undoEvents, [
    { reservationId: 'res-1', userId: 'alice', signalAborted: false },
  ]);

  const saved = await store.load(res.sessionId);
  assert.equal(saved.lastInteraction.outcome, 'aborted');
  assert.equal(saved.archive[0].history[1].status, 'aborted');
  assert.equal(JSON.stringify(saved).includes('jwt-never-persist'), false);
  const log = await interactions.list(res.sessionId);
  assert.equal(JSON.stringify(log).includes('jwt-never-persist'), false);
});

test('createMiddleware only aborts on req close when res.writableEnded is false', async () => {
  let observedSignal;
  const listeners = new Map();
  const mw = createMiddleware(async req => {
    observedSignal = req.signal;
    // Simulate normal response completion where close fires after writableEnded = true
    res.writableEnded = true;
    listeners.get('close')?.();
    return { sessionId: '00000000-0000-4000-8000-000000000001', status: 'idle', outcome: 'executed', error: null, output: 'ok', token: 'tok' };
  });

  const req = {
    body: { input: 'hello' },
    on: (ev, fn) => listeners.set(ev, fn),
    off: ev => listeners.delete(ev),
  };
  const res = {
    writableEnded: false,
    setHeader() {},
    status() { return this; },
    json() { return this; },
  };
  await mw(req, res);
  assert.equal(observedSignal.aborted, false);
});
