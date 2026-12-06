import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DjinnEngine,
  DjinnError,
  Flow,
  FlowStore,
  FileStoreAdapter,
  State,
} from '../dist/index.js';

function createRuntime(dir, { adapterCalls = { count: 0 }, state } = {}) {
  const greetFlow = {
    id: 'greet',
    description: 'Greet using pre-seeded state',
    initial: 'run',
    steps: {
      run: {
        onExecute(context) {
          return Flow.complete({
            output: {
              userId: context.state.get('userId') ?? null,
              role: context.state.get('role') ?? null,
              tenant: context.state.get('tenant') ?? null,
              input: context.input,
            },
          });
        },
      },
    },
  };

  const adapter = {
    metadata: { adapter: 'test' },
    async select() {
      adapterCalls.count++;
      return { type: 'flow', flow: 'greet' };
    },
    createStepExtras: () => ({}),
    createSubStepExtras: () => ({}),
  };

  const engine = new DjinnEngine(adapter, {
    flows: [greetFlow],
    store: new FlowStore(new FileStoreAdapter(dir)),
    ...(state ? { state } : {}),
  });

  return { engine, adapterCalls };
}

test('createSession bootstraps an idle session with merged state and token without calling the adapter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-create-session-'));
  try {
    const { engine, adapterCalls } = createRuntime(dir, {
      state: new State({ tenant: 'acme', role: 'guest' }),
    });

    const created = await engine.createSession({
      state: { userId: 'u-42', role: 'admin' },
    });

    assert.equal(adapterCalls.count, 0);
    assert.ok(created.sessionId);
    assert.ok(created.token.startsWith(`${created.sessionId}.`));

    const turn1 = await engine.interact({ input: 'hello', token: created.token });
    assert.equal(turn1.sessionId, created.sessionId);
    assert.equal(turn1.status, 'completed');
    assert.deepEqual(turn1.output, {
      userId: 'u-42',
      role: 'admin',
      tenant: 'acme',
      input: 'hello',
    });
    assert.notEqual(turn1.token, created.token);

    // Default initialState on engine was not mutated by the override.
    const second = await engine.createSession();
    const secondRes = await engine.execute({ flow: 'greet', sessionId: second.sessionId, input: 'hi' });
    assert.deepEqual(secondRes.output, {
      userId: null,
      role: 'guest',
      tenant: 'acme',
      input: 'hi',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createSession accepts State instances and custom UUIDs, and rejects duplicate sessionIds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-create-session-id-'));
  try {
    const { engine } = createRuntime(dir);
    const customId = randomUUID();

    const created = await engine.createSession({
      sessionId: customId,
      state: new State({ userId: 'u-99', role: 'owner' }),
    });
    assert.equal(created.sessionId, customId);

    await assert.rejects(
      () => engine.createSession({ sessionId: customId, state: { userId: 'hijack' } }),
      err => err instanceof DjinnError && err.code === 'SESSION_EXISTS' && err.statusCode === 409,
    );

    const execRes = await engine.execute({ flow: 'greet', sessionId: customId, input: 'check' });
    assert.deepEqual(execRes.output, {
      userId: 'u-99',
      role: 'owner',
      tenant: null,
      input: 'check',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createSession validates options, sessionId, and JSON-only state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-create-session-invalid-'));
  try {
    const { engine } = createRuntime(dir);

    await assert.rejects(
      () => engine.createSession(/** @type {any} */ (null)),
      err => err instanceof DjinnError && err.code === 'INVALID_REQUEST' && err.statusCode === 400,
    );
    await assert.rejects(
      () => engine.createSession({ sessionId: 'not-a-uuid' }),
      err => err instanceof DjinnError && err.code === 'INVALID_SESSION_ID' && err.statusCode === 400,
    );
    await assert.rejects(
      () => engine.createSession({ state: /** @type {any} */ (['bad']) }),
      err => err instanceof DjinnError && err.code === 'INVALID_STATE' && err.statusCode === 400,
    );
    await assert.rejects(
      () => engine.createSession({ state: /** @type {any} */ ({ bad: () => {} }) }),
      err => err instanceof DjinnError && err.statusCode === 400,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
