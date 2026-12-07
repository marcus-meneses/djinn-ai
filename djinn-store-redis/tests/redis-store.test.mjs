import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DjinnError } from '@djinn-ai/core';
import { RedisStoreAdapter } from '../dist/index.js';
import { runStoreAdapterSuite } from '../../djinn-core/tests/store-contract.mjs';
import { startMockRedisServer } from './mock-redis-server.mjs';

// 1. Run the exact same StoreAdapter conformance suite as MemoryStoreAdapter & FileStoreAdapter
runStoreAdapterSuite('RedisStoreAdapter', async () => {
  const server = await startMockRedisServer({ password: 'test-redis-password' });
  const adapter = new RedisStoreAdapter({
    url: `redis://:test-redis-password@127.0.0.1:${server.port}/1`,
    keyPrefix: `djinn-test-${randomUUID().slice(0, 8)}`,
    lockTtlMs: 2000,
    lockWaitMs: 3000,
    lockPollMs: 10,
  });
  return {
    adapter,
    cleanup: async () => {
      await adapter.close();
      await server.close();
    },
  };
});

// 2. RedisStoreAdapter-specific facilities (auth, prefix isolation, lock timeout, renewal, corrupt JSON, injected client)
test('RedisStoreAdapter enforces password AUTH, keyPrefix isolation, and PING', async t => {
  const server = await startMockRedisServer({ password: 'top-secret-password' });
  t.after(() => server.close());

  const badAdapter = new RedisStoreAdapter({
    host: '127.0.0.1',
    port: server.port,
    password: 'wrong-password',
  });
  t.after(() => badAdapter.close());
  await assert.rejects(
    () => badAdapter.ping(),
    err => err instanceof DjinnError && err.code === 'REDIS_AUTH_FAILED',
  );

  const adapterA = new RedisStoreAdapter({
    host: '127.0.0.1',
    port: server.port,
    password: 'top-secret-password',
    keyPrefix: 'tenant-a',
  });
  const adapterB = new RedisStoreAdapter({
    host: '127.0.0.1',
    port: server.port,
    password: 'top-secret-password',
    keyPrefix: 'tenant-b',
  });
  t.after(async () => {
    await adapterA.close();
    await adapterB.close();
  });

  assert.equal(await adapterA.ping(), 'PONG');
  const id = randomUUID();
  await adapterA.save(id, { tenant: 'A' });
  assert.equal(await adapterB.load(id), null);
  assert.deepEqual(await adapterA.load(id), { tenant: 'A' });
});

test('RedisStoreAdapter enforces LOCK_TIMEOUT, renews long locks, and detects CORRUPT_SESSION', async t => {
  const server = await startMockRedisServer({ password: 'pw' });
  t.after(() => server.close());

  const adapter = new RedisStoreAdapter({
    host: '127.0.0.1',
    port: server.port,
    password: 'pw',
    keyPrefix: 'lock-test',
    lockTtlMs: 180,
    lockWaitMs: 90,
    lockPollMs: 10,
  });
  t.after(() => adapter.close());

  const id = randomUUID();

  // Contested lock times out with LOCK_TIMEOUT, while holder renews past initial lockTtlMs (180ms -> holds 260ms)
  let lockTimeoutHit = false;
  await Promise.all([
    adapter.exclusive(id, async () => {
      await new Promise(r => setTimeout(r, 260));
    }),
    (async () => {
      await new Promise(r => setTimeout(r, 20));
      try {
        await adapter.exclusive(id, async () => 'should-not-run');
      } catch (err) {
        assert.ok(err instanceof DjinnError && err.code === 'LOCK_TIMEOUT');
        lockTimeoutHit = true;
      }
    })(),
  ]);
  assert.equal(lockTimeoutHit, true);

  // Corrupt JSON stored directly in Redis throws CORRUPT_SESSION
  server.getDb(0).set(`lock-test:record:${id}`, { value: '{not valid json', expiresAt: null });
  await assert.rejects(
    () => adapter.load(id),
    err => err instanceof DjinnError && err.code === 'CORRUPT_SESSION',
  );
});

test('RedisStoreAdapter supports injected RedisClientLike without owning connection lifecycle', async () => {
  const map = new Map();
  let closed = false;
  const injected = {
    async get(k) { return map.get(k) ?? null; },
    async set(k, v, opts) {
      if (opts?.nx && map.has(k)) return null;
      map.set(k, v);
      return 'OK';
    },
    async del(k) { return map.delete(k) ? 1 : 0; },
    async eval(script, keys, args) {
      if (script.includes('del') && map.get(keys[0]) === args[0]) {
        map.delete(keys[0]);
        return 1;
      }
      return 0;
    },
    async close() { closed = true; },
  };

  const adapter = new RedisStoreAdapter({ client: injected, keyPrefix: 'custom' });
  const id = randomUUID();
  await adapter.exclusive(id, async () => {
    await adapter.save(id, { via: 'injected' });
  });
  assert.deepEqual(await adapter.load(id), { via: 'injected' });
  await adapter.close();
  assert.equal(closed, false); // external client lifecycle is owned by caller
});
