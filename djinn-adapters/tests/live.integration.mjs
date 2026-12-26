import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { runStoreAdapterSuite } from '../../djinn-core/tests/store-contract.mjs';
import { RedisStoreAdapter } from '../dist/redis.js';
import { MemoirStoreAdapter } from '../dist/memoir.js';
import { PostgresStoreAdapter } from '../dist/postgres.js';
import { MysqlStoreAdapter } from '../dist/mysql.js';

const { POSTGRES_URL, MYSQL_URL, REDIS_URL, MEMOIR_URL, MEMOIR_API_KEY } = process.env;

if (POSTGRES_URL) {
  const pgMod = await import('pg').catch(() => null);
  if (!pgMod) {
    test('[Live PostgresStoreAdapter] skipped (pg not installed)', t => t.skip('Install pg to run live Postgres tests'));
  } else {
    const { Pool } = pgMod.default ?? pgMod;
    runStoreAdapterSuite('Live PostgresStoreAdapter', async () => {
      const pool = new Pool({ connectionString: POSTGRES_URL, max: 4 });
      const tableName = `djinn_live_${randomUUID().slice(0, 8).replace(/-/g, '')}`;
      const adapter = new PostgresStoreAdapter({ pool, tableName });
      await adapter.ensureTable();
      return {
        adapter,
        cleanup: async () => {
          await pool.query(`DROP TABLE IF EXISTS "${tableName}"`).catch(() => {});
          await pool.end();
        },
      };
    });

    test('[Live PostgresStoreAdapter] nested exclusive() locks succeed on max:1 pool', async t => {
      const pool = new Pool({ connectionString: POSTGRES_URL, max: 1 });
      const tableName = `djinn_nest_${randomUUID().slice(0, 8).replace(/-/g, '')}`;
      const adapter = new PostgresStoreAdapter({ pool, tableName });
      t.after(async () => {
        await pool.query(`DROP TABLE IF EXISTS "${tableName}"`).catch(() => {});
        await pool.end();
      });
      const outer = randomUUID();
      const inner = randomUUID();
      const out = await adapter.exclusive(outer, async () => {
        await adapter.save(outer, { level: 'outer' });
        return adapter.exclusive(inner, async () => {
          await adapter.save(inner, { level: 'inner' });
          return { outer: await adapter.load(outer), inner: await adapter.load(inner) };
        });
      });
      assert.deepEqual(out, { outer: { level: 'outer' }, inner: { level: 'inner' } });
    });
  }
} else {
  test('[Live PostgresStoreAdapter] skipped (set POSTGRES_URL to run)', t => t.skip('POSTGRES_URL not set'));
}

if (MYSQL_URL) {
  const mysqlMod = await import('mysql2/promise').catch(() => null);
  if (!mysqlMod) {
    test('[Live MysqlStoreAdapter] skipped (mysql2 not installed)', t => t.skip('Install mysql2 to run live MySQL tests'));
  } else {
    const mysql = mysqlMod.default ?? mysqlMod;
    runStoreAdapterSuite('Live MysqlStoreAdapter', async () => {
      const pool = mysql.createPool({ uri: MYSQL_URL, connectionLimit: 4 });
      const tableName = `djinn_live_${randomUUID().slice(0, 8).replace(/-/g, '')}`;
      const adapter = new MysqlStoreAdapter({ pool, tableName });
      await adapter.ensureTable();
      return {
        adapter,
        cleanup: async () => {
          await pool.query(`DROP TABLE IF EXISTS \`${tableName}\``).catch(() => {});
          await pool.end();
        },
      };
    });

    test('[Live MysqlStoreAdapter] nested exclusive() locks succeed on connectionLimit:1 pool', async t => {
      const pool = mysql.createPool({ uri: MYSQL_URL, connectionLimit: 1 });
      const tableName = `djinn_nest_${randomUUID().slice(0, 8).replace(/-/g, '')}`;
      const adapter = new MysqlStoreAdapter({ pool, tableName });
      t.after(async () => {
        await pool.query(`DROP TABLE IF EXISTS \`${tableName}\``).catch(() => {});
        await pool.end();
      });
      const outer = randomUUID();
      const inner = randomUUID();
      const out = await adapter.exclusive(outer, async () => {
        await adapter.save(outer, { level: 'outer' });
        return adapter.exclusive(inner, async () => {
          await adapter.save(inner, { level: 'inner' });
          return { outer: await adapter.load(outer), inner: await adapter.load(inner) };
        });
      });
      assert.deepEqual(out, { outer: { level: 'outer' }, inner: { level: 'inner' } });
    });
  }
} else {
  test('[Live MysqlStoreAdapter] skipped (set MYSQL_URL to run)', t => t.skip('MYSQL_URL not set'));
}

if (REDIS_URL) {
  runStoreAdapterSuite('Live RedisStoreAdapter', async () => {
    const adapter = new RedisStoreAdapter({
      url: REDIS_URL,
      keyPrefix: `djinn_live_${randomUUID().slice(0, 8)}`,
    });
    assert.equal(await adapter.ping(), 'PONG');
    return {
      adapter,
      cleanup: () => adapter.close(),
    };
  });
} else {
  test('[Live RedisStoreAdapter] skipped (set REDIS_URL to run)', t => t.skip('REDIS_URL not set'));
}

if (MEMOIR_URL && MEMOIR_API_KEY) {
  runStoreAdapterSuite('Live MemoirStoreAdapter', async () => {
    const adapter = await MemoirStoreAdapter.connect({
      url: MEMOIR_URL,
      apiKey: MEMOIR_API_KEY,
      namespace: 'djinn_live_ci',
    });
    return {
      adapter,
      cleanup: () => adapter.close(),
    };
  });
} else {
  test('[Live MemoirStoreAdapter] skipped (set MEMOIR_URL & MEMOIR_API_KEY to run)', t => t.skip('MEMOIR_URL not set'));
}
