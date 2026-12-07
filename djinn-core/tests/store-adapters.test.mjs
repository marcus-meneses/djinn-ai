import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DjinnEngine,
  FileStoreAdapter,
  FlowStore,
  MemoryStoreAdapter,
  StoreAdapter,
} from '../dist/index.js';

test('MemoryStoreAdapter implements StoreAdapter with isolation, exclusive locking, and delete', async () => {
  const adapter = new MemoryStoreAdapter();
  assert.ok(adapter instanceof StoreAdapter);
  assert.equal(adapter.size, 0);
  const id = randomUUID();
  const missingId = randomUUID();
  assert.equal(await adapter.load(id), null);

  // Mutation isolation
  const payload = { nested: { count: 1 } };
  await adapter.save(id, payload);
  payload.nested.count = 999;
  const loaded = await adapter.load(id);
  assert.deepEqual(loaded, { nested: { count: 1 } });
  loaded.nested.count = 555;
  assert.deepEqual(await adapter.load(id), { nested: { count: 1 } });
  assert.equal(adapter.size, 1);

  // Exclusive serialization
  const order = [];
  await Promise.all([
    adapter.exclusive(id, async () => {
      order.push('a-start');
      await new Promise(r => setTimeout(r, 20));
      order.push('a-end');
    }),
    adapter.exclusive(id, async () => {
      order.push('b-start');
      order.push('b-end');
    }),
  ]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);

  // Delete is idempotent
  await adapter.delete(id);
  assert.equal(await adapter.load(id), null);
  assert.equal(adapter.size, 0);
  await adapter.delete(missingId);
});

test('FlowStore works end-to-end with MemoryStoreAdapter and supports delete()', async () => {
  const adapter = new MemoryStoreAdapter();
  const store = new FlowStore(adapter);
  const flow = {
    id: 'greet',
    description: 'Greet user',
    initial: 'say',
    steps: {
      say: {
        onExecute: ({ input }) => ({ type: 'complete', output: `hi ${input}` }),
        onUndo() {},
      },
    },
  };
  const runtimeAdapter = {
    select: async () => ({ type: 'flow', flow: 'greet' }),
    createStepExtras: () => ({}),
    createSubStepExtras: () => ({}),
  };
  const engine = new DjinnEngine(runtimeAdapter, { flows: [flow], store });
  const res = await engine.interact({ input: 'world' });
  assert.equal(res.output, 'hi world');
  assert.ok(await store.load(res.sessionId));

  await engine.deleteSession(res.sessionId);
  assert.equal(await store.load(res.sessionId), null);
  assert.equal(adapter.size, 0);
});

test('FileStoreAdapter.delete removes persisted session files and ignores ENOENT', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-file-delete-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter = new FileStoreAdapter(dir);
  const store = new FlowStore(adapter);

  const flow = {
    id: 'ping',
    description: 'Ping',
    initial: 'run',
    steps: { run: { onExecute: () => ({ type: 'complete', output: 'pong' }), onUndo() {} } },
  };
  const engine = new DjinnEngine(
    { select: async () => ({ type: 'flow', flow: 'ping' }), createStepExtras: () => ({}), createSubStepExtras: () => ({}) },
    { flows: [flow], store },
  );
  const res = await engine.interact({ input: 'go' });
  assert.ok(await store.load(res.sessionId));

  await store.delete(res.sessionId);
  assert.equal(await store.load(res.sessionId), null);
  // Second delete is a clean no-op
  await store.delete(res.sessionId);
});
