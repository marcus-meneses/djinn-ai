import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  DjinnEngine,
  DjinnError,
  FlowStore,
  MemoryStore,
  StoreAdapter,
  complete,
  wait,
} from '../dist/index.js';

/**
 * Shared StoreAdapter conformance test suite.
 * Every StoreAdapter implementation (RamStoreAdapter, FileStoreAdapter, RedisStoreAdapter, ...)
 * is tested against the exact same suite by changing only the connector factory.
 */
export function runStoreAdapterSuite(name, createConnector) {
  test(`[${name}] implements StoreAdapter, round-trips UTF-8 JSON with mutation isolation, and handles missing/corrupt IDs`, async t => {
    const { adapter, cleanup } = await createConnector();
    if (cleanup) t.after(cleanup);

    assert.ok(adapter instanceof StoreAdapter);
    const id = randomUUID();
    const missingId = randomUUID();
    assert.equal(await adapter.load(missingId), null);

    // Invalid IDs rejected across all 4 StoreAdapter methods
    for (const badId of ['', 'not-a-uuid', '../escape']) {
      await assert.rejects(() => adapter.load(badId), err => err instanceof DjinnError && err.code === 'INVALID_SESSION_ID');
      await assert.rejects(() => adapter.save(badId, { ok: true }), err => err instanceof DjinnError && err.code === 'INVALID_SESSION_ID');
      await assert.rejects(() => adapter.delete(badId), err => err instanceof DjinnError && err.code === 'INVALID_SESSION_ID');
      await assert.rejects(() => adapter.exclusive(badId, async () => 1), err => err instanceof DjinnError && err.code === 'INVALID_SESSION_ID');
    }

    // Round-trip + UTF-8 + mutation isolation
    const payload = {
      nested: { count: 1, text: 'Olá Djinn 🧞‍♂️ 日本語', flags: [true, false, null] },
      extra: 'will-be-replaced',
    };
    await adapter.save(id, payload);
    payload.nested.count = 999;

    const loaded = await adapter.load(id);
    assert.deepEqual(loaded, {
      nested: { count: 1, text: 'Olá Djinn 🧞‍♂️ 日本語', flags: [true, false, null] },
      extra: 'will-be-replaced',
    });
    loaded.nested.count = 555;
    assert.equal((await adapter.load(id)).nested.count, 1);

    // Atomic full replacement removes old keys
    await adapter.save(id, { replaced: true });
    assert.deepEqual(await adapter.load(id), { replaced: true });

    // Non-JSON rejected on save
    await assert.rejects(() => adapter.save(id, { bad: undefined }), err => err instanceof DjinnError && err.code === 'INVALID_DATA');
    await assert.rejects(() => adapter.save(id, { bad: Number.NaN }), err => err instanceof DjinnError && err.code === 'INVALID_DATA');
  });

  test(`[${name}] delete() removes records cleanly and is idempotent`, async t => {
    const { adapter, cleanup } = await createConnector();
    if (cleanup) t.after(cleanup);

    const id = randomUUID();
    await adapter.save(id, { hello: 'world' });
    assert.deepEqual(await adapter.load(id), { hello: 'world' });

    await adapter.delete(id);
    assert.equal(await adapter.load(id), null);

    // Idempotent second delete and delete of never-created ID
    await adapter.delete(id);
    await adapter.delete(randomUUID());
  });

  test(`[${name}] exclusive() serializes same-ID operations, isolates different IDs, and releases lock on error`, async t => {
    const { adapter, cleanup } = await createConnector();
    if (cleanup) t.after(cleanup);

    const idA = randomUUID();
    const idB = randomUUID();

    // Same ID: strictly serialized
    const order = [];
    const [r1, r2] = await Promise.all([
      adapter.exclusive(idA, async () => {
        order.push('a1-start');
        await new Promise(r => setTimeout(r, 35));
        order.push('a1-end');
        return 'first';
      }),
      adapter.exclusive(idA, async () => {
        order.push('a2-start');
        order.push('a2-end');
        return 'second';
      }),
    ]);
    assert.equal(r1, 'first');
    assert.equal(r2, 'second');
    assert.deepEqual(order, ['a1-start', 'a1-end', 'a2-start', 'a2-end']);

    // Different IDs: do not block each other
    let bFinishedWhileAHolding = false;
    let aFinished = false;
    await Promise.all([
      adapter.exclusive(idA, async () => {
        await new Promise(r => setTimeout(r, 60));
        aFinished = true;
      }),
      adapter.exclusive(idB, async () => {
        await new Promise(r => setTimeout(r, 10));
        bFinishedWhileAHolding = !aFinished;
      }),
    ]);
    assert.equal(bFinishedWhileAHolding, true);

    // Lock released when callback throws
    await assert.rejects(
      () => adapter.exclusive(idA, async () => { throw new Error('boom'); }),
      /boom/,
    );
    const recovered = await adapter.exclusive(idA, async () => 'ok-after-error');
    assert.equal(recovered, 'ok-after-error');
  });

  test(`[${name}] FlowStore & DjinnEngine full lifecycle (createSession, wait, token rotation, complete, deleteSession)`, async t => {
    const { adapter, cleanup } = await createConnector();
    if (cleanup) t.after(cleanup);

    const store = new FlowStore(adapter);
    const flow = {
      id: 'order',
      description: 'Order an item',
      initial: 'ask',
      steps: {
        ask: {
          onExecute: ({ state }) => wait({
            resume: 'finish',
            instructions: 'Ask for item name',
            output: `Hello ${state.get('user')}, what item?`,
          }),
        },
        finish: {
          onExecute: ({ input, state }) => {
            state.set('item', input);
            return complete({ output: `${state.get('user')} ordered ${input}` });
          },
        },
      },
    };
    const runtimeAdapter = {
      select: async ({ activeFlow }) => (activeFlow ? { type: 'continue' } : { type: 'flow', flow: 'order' }),
      createStepExtras: () => ({}),
      createSubStepExtras: () => ({}),
    };

    const engine = new DjinnEngine(runtimeAdapter, { flows: [flow], store });
    const created = await engine.createSession({ state: { user: 'Marcus' } });
    assert.ok(created.sessionId);
    assert.ok(created.token);

    const turn1 = await engine.interact({ token: created.token, input: 'start' });
    assert.equal(turn1.status, 'waiting');
    assert.equal(turn1.output, 'Hello Marcus, what item?');
    assert.notEqual(turn1.token, created.token);

    const turn2 = await engine.interact({ token: turn1.token, input: 'coffee' });
    assert.equal(turn2.status, 'completed');
    assert.equal(turn2.output, 'Marcus ordered coffee');

    const persisted = await store.load(created.sessionId);
    assert.equal(persisted.state.item, 'coffee');

    // Lock-safe deleteSession removes persisted FlowSession
    await engine.deleteSession(created.sessionId);
    assert.equal(await store.load(created.sessionId), null);
  });

  test(`[${name}] MemoryStore ID-bound tagged pairs, value term search, snapshot, and isolation`, async t => {
    const { adapter, cleanup } = await createConnector();
    if (cleanup) t.after(cleanup);

    const memory = new MemoryStore(adapter);
    const userA = 'user-alpha';
    const userB = 'user-beta';

    await memory.set(userA, 'currency', 'BRL', ['preferences', 'billing', 'preferences']);
    await memory.set(userA, 'company', { name: 'Acme Corp', country: 'Brazil' }, ['profile']);
    await memory.set(userA, 'notes', 'Prefers dark roast coffee', ['preferences']);
    await memory.set(userB, 'currency', 'USD', ['preferences']);

    // 1. By ID -> all memory (isolated from userB)
    const allA = await memory.getAll(userA);
    assert.equal(allA.length, 3);
    assert.equal((await memory.getAll(userB)).length, 1);

    // 2. By key (requires ID)
    const currA = await memory.get(userA, 'currency');
    assert.equal(currA.value, 'BRL');
    assert.deepEqual(currA.tags, ['preferences', 'billing']);
    assert.equal(await memory.get(userB, 'company'), null);

    // 3. By tag (requires ID)
    const prefsA = await memory.getByTag(userA, 'preferences');
    assert.deepEqual(prefsA.map(e => e.key).sort(), ['currency', 'notes']);

    // 4. Term search through values (requires ID, case-insensitive, works on strings & nested JSON)
    const foundBrazil = await memory.search(userA, 'brazil');
    assert.deepEqual(foundBrazil.map(e => e.key), ['company']);
    const foundCoffee = await memory.search(userA, 'ROAST', { tag: 'preferences' });
    assert.deepEqual(foundCoffee.map(e => e.key), ['notes']);
    assert.deepEqual(await memory.search(userB, 'brazil'), []);

    // 5. Snapshot projection for State bootstrapping
    const snap = await memory.snapshot(userA, { tags: ['billing'] });
    assert.deepEqual(snap, { currency: 'BRL' });

    // 6. deleteKey & clear
    assert.equal(await memory.deleteKey(userA, 'notes'), true);
    assert.equal(await memory.deleteKey(userA, 'notes'), false);
    assert.equal(await memory.get(userA, 'notes'), null);

    await memory.clear(userA);
    assert.deepEqual(await memory.getAll(userA), []);
    assert.equal((await memory.get(userB, 'currency')).value, 'USD');
  });
}
