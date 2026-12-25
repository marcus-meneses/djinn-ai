import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DjinnError } from '@djinn-ai/core';
import { MysqlStoreAdapter } from '../dist/mysql.js';
import { runStoreAdapterSuite } from '../../djinn-core/tests/store-contract.mjs';

function createMockMysqlPool({ maxConnections = 1 } = {}) {
  const rows = new Map();
  const namedLocks = new Map(); // lockName -> { owner, count, waiters }
  const observedLockNames = [];
  let activeConnections = 0;
  let totalCheckouts = 0;
  let tableCreated = false;
  let nextConnId = 1;

  const acquireLock = async (ownerId, lockName) => {
    observedLockNames.push(lockName);
    if (lockName.length > 64) {
      throw new Error(`MySQL GET_LOCK name exceeds 64 chars: ${lockName.length}`);
    }
    while (true) {
      const current = namedLocks.get(lockName);
      if (!current) {
        namedLocks.set(lockName, { owner: ownerId, count: 1, waiters: [] });
        return 1;
      }
      if (current.owner === ownerId) {
        current.count += 1;
        return 1;
      }
      await new Promise(resolve => current.waiters.push(resolve));
    }
  };

  const releaseLock = (ownerId, lockName) => {
    const current = namedLocks.get(lockName);
    if (!current || current.owner !== ownerId) return 0;
    current.count -= 1;
    if (current.count <= 0) {
      namedLocks.delete(lockName);
      for (const wake of current.waiters) wake();
    }
    return 1;
  };

  const runQuery = async (ownerId, sql, values = []) => {
    const trimmed = sql.trim();
    if (trimmed.startsWith('CREATE TABLE IF NOT EXISTS')) {
      tableCreated = true;
      return [[], undefined];
    }
    if (trimmed.startsWith('SELECT GET_LOCK')) {
      const acquired = await acquireLock(ownerId, String(values[0]));
      return [[{ acquired }], undefined];
    }
    if (trimmed.startsWith('SELECT RELEASE_LOCK')) {
      const released = releaseLock(ownerId, String(values[0]));
      return [[{ released }], undefined];
    }
    if (trimmed.startsWith('SELECT record FROM')) {
      const id = String(values[0]);
      if (!rows.has(id)) return [[], undefined];
      // Simulate mysql2 returning parsed JSON object or string
      return [[{ record: JSON.parse(rows.get(id)) }], undefined];
    }
    if (trimmed.startsWith('INSERT INTO')) {
      const [id, jsonText] = values;
      rows.set(String(id), String(jsonText));
      return [[], undefined];
    }
    if (trimmed.startsWith('DELETE FROM')) {
      rows.delete(String(values[0]));
      return [[], undefined];
    }
    throw new Error(`Unexpected SQL in mock MySQL pool: ${trimmed}`);
  };

  const waitingCheckouts = [];

  return {
    observedLockNames,
    get tableCreated() { return tableCreated; },
    get totalCheckouts() { return totalCheckouts; },
    get activeConnections() { return activeConnections; },
    async query(sql, values) {
      return runQuery('pool', sql, values);
    },
    async getConnection() {
      if (activeConnections >= maxConnections) {
        await new Promise(resolve => waitingCheckouts.push(resolve));
      }
      activeConnections += 1;
      totalCheckouts += 1;
      const connId = `conn-${nextConnId++}`;
      let released = false;
      return {
        query: (sql, values) => {
          if (released) throw new Error('Query on released connection');
          return runQuery(connId, sql, values);
        },
        release: () => {
          if (released) return;
          released = true;
          activeConnections -= 1;
          const next = waitingCheckouts.shift();
          if (next) next();
        },
      };
    },
  };
}

runStoreAdapterSuite('MysqlStoreAdapter', async () => {
  const pool = createMockMysqlPool({ maxConnections: 4 });
  const adapter = new MysqlStoreAdapter({ pool, tableName: 'djinn_mysql_test' });
  return { adapter };
});

test('MysqlStoreAdapter hashes lock names to 64 chars and reuses checked-out connection across nested exclusive() locks on a 1-connection pool', async () => {
  const pool = createMockMysqlPool({ maxConnections: 1 });
  const adapter = new MysqlStoreAdapter({ pool, tableName: 'djinn_mysql_nested_test' });
  const outerId = randomUUID();
  const innerId = randomUUID();

  const result = await adapter.exclusive(outerId, async () => {
    await adapter.save(outerId, { stage: 'outer', keepNull: null });
    return adapter.exclusive(innerId, async () => {
      await adapter.save(innerId, { stage: 'inner' });
      return {
        outer: await adapter.load(outerId),
        inner: await adapter.load(innerId),
      };
    });
  });

  assert.deepEqual(result, {
    outer: { stage: 'outer', keepNull: null },
    inner: { stage: 'inner' },
  });
  assert.equal(pool.tableCreated, true);
  assert.equal(pool.totalCheckouts, 1);
  assert.equal(pool.activeConnections, 0);
  assert.ok(pool.observedLockNames.length >= 2);
  assert.ok(pool.observedLockNames.every(name => name.length === 64));

  assert.throws(
    () => new MysqlStoreAdapter({ pool, tableName: 'bad-table' }),
    err => err instanceof DjinnError && err.code === 'INVALID_STORE',
  );
  assert.throws(
    () => new MysqlStoreAdapter({ pool, lockTimeoutSeconds: -1 }),
    err => err instanceof DjinnError && err.code === 'INVALID_STORE',
  );
});
