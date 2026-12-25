import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DjinnError } from '@djinn-ai/core';
import { PostgresStoreAdapter } from '../dist/postgres.js';
import { runStoreAdapterSuite } from '../../djinn-core/tests/store-contract.mjs';

function createMockPgPool({ maxConnections = 1 } = {}) {
  const rows = new Map();
  const advisoryLocks = new Map(); // key -> { owner, count, waiters }
  let activeConnections = 0;
  let totalCheckouts = 0;
  let tableCreated = false;
  let nextConnId = 1;

  const acquireLock = async (ownerId, key) => {
    while (true) {
      const current = advisoryLocks.get(key);
      if (!current) {
        advisoryLocks.set(key, { owner: ownerId, count: 1, waiters: [] });
        return;
      }
      if (current.owner === ownerId) {
        current.count += 1;
        return;
      }
      await new Promise(resolve => current.waiters.push(resolve));
    }
  };

  const releaseLock = (ownerId, key) => {
    const current = advisoryLocks.get(key);
    if (!current || current.owner !== ownerId) return;
    current.count -= 1;
    if (current.count <= 0) {
      advisoryLocks.delete(key);
      for (const wake of current.waiters) wake();
    }
  };

  const runQuery = async (ownerId, text, values = []) => {
    const sql = text.trim();
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS')) {
      tableCreated = true;
      return { rows: [] };
    }
    if (sql.startsWith('SELECT pg_advisory_lock')) {
      await acquireLock(ownerId, String(values[0]));
      return { rows: [{ pg_advisory_lock: '' }] };
    }
    if (sql.startsWith('SELECT pg_advisory_unlock')) {
      releaseLock(ownerId, String(values[0]));
      return { rows: [{ pg_advisory_unlock: true }] };
    }
    if (sql.startsWith('SELECT record FROM')) {
      const id = String(values[0]);
      if (!rows.has(id)) return { rows: [] };
      return { rows: [{ record: JSON.parse(rows.get(id)) }] };
    }
    if (sql.startsWith('INSERT INTO')) {
      const [id, jsonText] = values;
      rows.set(String(id), String(jsonText));
      return { rows: [] };
    }
    if (sql.startsWith('DELETE FROM')) {
      rows.delete(String(values[0]));
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL in mock PG pool: ${sql}`);
  };

  const waitingCheckouts = [];

  return {
    get tableCreated() { return tableCreated; },
    get totalCheckouts() { return totalCheckouts; },
    get activeConnections() { return activeConnections; },
    async query(text, values) {
      return runQuery('pool', text, values);
    },
    async connect() {
      if (activeConnections >= maxConnections) {
        await new Promise(resolve => waitingCheckouts.push(resolve));
      }
      activeConnections += 1;
      totalCheckouts += 1;
      const connId = `conn-${nextConnId++}`;
      let released = false;
      return {
        query: (text, values) => {
          if (released) throw new Error('Query on released client');
          return runQuery(connId, text, values);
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

runStoreAdapterSuite('PostgresStoreAdapter', async () => {
  const pool = createMockPgPool({ maxConnections: 4 });
  const adapter = new PostgresStoreAdapter({ pool, tableName: 'djinn_pg_test' });
  return { adapter };
});

test('PostgresStoreAdapter reuses checked-out client across nested exclusive() locks without starving a 1-connection pool', async () => {
  const pool = createMockPgPool({ maxConnections: 1 });
  const adapter = new PostgresStoreAdapter({ pool, tableName: 'djinn_nested_test' });
  const outerId = randomUUID();
  const innerId = randomUUID();

  const result = await adapter.exclusive(outerId, async () => {
    await adapter.save(outerId, { stage: 'outer' });
    return adapter.exclusive(innerId, async () => {
      await adapter.save(innerId, { stage: 'inner' });
      const inner = await adapter.load(innerId);
      const outer = await adapter.load(outerId);
      return { outer, inner };
    });
  });

  assert.deepEqual(result, { outer: { stage: 'outer' }, inner: { stage: 'inner' } });
  assert.equal(pool.tableCreated, true);
  // Only 1 connection checked out for the entire nested lock tree!
  assert.equal(pool.totalCheckouts, 1);
  assert.equal(pool.activeConnections, 0);

  assert.throws(
    () => new PostgresStoreAdapter({ pool, tableName: 'bad; DROP TABLE users;' }),
    err => err instanceof DjinnError && err.code === 'INVALID_STORE',
  );
});
