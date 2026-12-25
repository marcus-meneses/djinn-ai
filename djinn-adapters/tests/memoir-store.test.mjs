import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DjinnError } from '@djinn-ai/core';
import { MemoirStoreAdapter } from '../dist/memoir.js';
import { runStoreAdapterSuite } from '../../djinn-core/tests/store-contract.mjs';

function createMockMemoirClient() {
  const namespaces = new Map();
  const store = new Map(); // `${ns}:${key}` -> { data, version, expiresAt }
  const calls = [];
  let closed = false;

  const getBucketKey = (ns, key) => `${ns}:${key}`;
  const isExpired = entry => entry && entry.expiresAt !== null && Date.now() >= entry.expiresAt;

  return {
    calls,
    namespaces,
    store,
    get closed() {
      return closed;
    },
    async close() {
      closed = true;
    },
    async call(name, args = {}) {
      calls.push({ name, args: structuredClone(args) });
      switch (name) {
        case 'memoir_list_namespaces':
          return {
            ok: true,
            value: {
              structuredContent: {
                namespaces: [...namespaces.values()],
              },
            },
          };
        case 'memoir_create_namespace':
          namespaces.set(args.namespace, { name: args.namespace, freeform: Boolean(args.freeform) });
          return { ok: true, value: { structuredContent: { created: true } } };
        case 'memoir_read': {
          const entry = store.get(getBucketKey(args.namespace, args.key));
          if (!entry || isExpired(entry)) {
            store.delete(getBucketKey(args.namespace, args.key));
            return { ok: true, value: { structuredContent: { found: false } } };
          }
          return {
            ok: true,
            value: {
              structuredContent: {
                found: true,
                key: args.key,
                data: structuredClone(entry.data),
                version: entry.version,
              },
            },
          };
        }
        case 'memoir_upsert': {
          const bk = getBucketKey(args.namespace, args.key);
          const prev = store.get(bk);
          const version = prev && !isExpired(prev) ? prev.version + 1 : 1;
          const expiresAt = typeof args.ttlSeconds === 'number' ? Date.now() + args.ttlSeconds * 1000 : null;
          store.set(bk, { data: structuredClone(args.data), version, expiresAt });
          return { ok: true, value: { structuredContent: { key: args.key, version } } };
        }
        case 'memoir_create': {
          const bk = getBucketKey(args.namespace, args.key);
          const prev = store.get(bk);
          if (prev && !isExpired(prev)) {
            return {
              ok: false,
              problem: { code: 'ALREADY_EXISTS', message: `Key ${args.key} already exists`, statusCode: 409 },
            };
          }
          const expiresAt = typeof args.ttlSeconds === 'number' ? Date.now() + args.ttlSeconds * 1000 : null;
          store.set(bk, { data: structuredClone(args.data), version: 1, expiresAt });
          return { ok: true, value: { structuredContent: { key: args.key, version: 1 } } };
        }
        case 'memoir_update': {
          const bk = getBucketKey(args.namespace, args.key);
          const prev = store.get(bk);
          if (!prev || isExpired(prev) || prev.version !== args.expectedVersion) {
            return {
              ok: false,
              problem: { code: 'CONFLICT', message: 'Version mismatch', statusCode: 409 },
            };
          }
          const expiresAt = typeof args.ttlSeconds === 'number' ? Date.now() + args.ttlSeconds * 1000 : prev.expiresAt;
          const nextVersion = prev.version + 1;
          store.set(bk, { data: structuredClone(args.data), version: nextVersion, expiresAt });
          return { ok: true, value: { structuredContent: { key: args.key, version: nextVersion } } };
        }
        case 'memoir_delete': {
          if (args.key) {
            const deleted = store.delete(getBucketKey(args.namespace, args.key)) ? 1 : 0;
            return { ok: true, value: { structuredContent: { deleted } } };
          }
          if (typeof args.filter === 'string') {
            const match = args.filter.match(/\$key\s*=\s*'([^']+)'\s+AND\s+owner\s*=\s*'([^']+)'/);
            if (match) {
              const [, key, owner] = match;
              const bk = getBucketKey(args.namespace, key);
              const entry = store.get(bk);
              if (entry && entry.data?.owner === owner) {
                store.delete(bk);
                return { ok: true, value: { structuredContent: { deleted: 1 } } };
              }
            }
            return { ok: true, value: { structuredContent: { deleted: 0 } } };
          }
          return { ok: true, value: { structuredContent: { deleted: 0 } } };
        }
        default:
          return { ok: false, problem: { code: 'UNKNOWN_TOOL', message: `Unknown tool ${name}`, statusCode: 404 } };
      }
    },
  };
}

runStoreAdapterSuite('MemoirStoreAdapter', async () => {
  const client = createMockMemoirClient();
  const adapter = new MemoirStoreAdapter(client, { namespace: 'djinn_test' });
  await adapter.ensureNamespaces();
  return { adapter };
});

test('MemoirStoreAdapter ensures freeform namespaces, wraps primitives cleanly, and honors distributed lease contention', async () => {
  const client = createMockMemoirClient();
  const adapterA = new MemoirStoreAdapter(client, {
    namespace: 'djinn_app',
    lockTtlSeconds: 2,
    lockWaitMs: 500,
    lockRetryMs: 15,
  });
  const adapterB = new MemoirStoreAdapter(client, {
    namespace: 'djinn_app',
    lockTtlSeconds: 2,
    lockWaitMs: 500,
    lockRetryMs: 15,
  });

  await adapterA.ensureNamespaces();
  assert.equal(client.namespaces.get('djinn_app')?.freeform, true);
  assert.equal(client.namespaces.get('djinn_app_locks')?.freeform, true);

  // Primitive / array round-trip via sentinel, while plain objects stay raw unwrapped JSON
  const idObj = randomUUID();
  const idArr = randomUUID();
  await adapterA.save(idObj, { hello: 'world', explicitNull: null });
  await adapterA.save(idArr, [1, 'two', null]);
  assert.deepEqual(client.store.get(`djinn_app:${idObj}`).data, { hello: 'world', explicitNull: null });
  assert.deepEqual(await adapterA.load(idArr), [1, 'two', null]);

  // Cross-instance distributed lock serialization
  const lockId = randomUUID();
  const order = [];
  await Promise.all([
    adapterA.exclusive(lockId, async () => {
      order.push('A-in');
      await new Promise(r => setTimeout(r, 45));
      order.push('A-out');
    }),
    (async () => {
      await new Promise(r => setTimeout(r, 10));
      await adapterB.exclusive(lockId, async () => {
        order.push('B-in');
        order.push('B-out');
      });
    })(),
  ]);
  assert.deepEqual(order, ['A-in', 'A-out', 'B-in', 'B-out']);

  // Invalid namespace rejected
  assert.throws(() => new MemoirStoreAdapter(client, { namespace: 'bad namespace!' }), err => err instanceof DjinnError && err.code === 'INVALID_STORE');
});
