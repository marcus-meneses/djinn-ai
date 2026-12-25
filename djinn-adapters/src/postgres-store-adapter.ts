import { AsyncLocalStorage } from 'node:async_hooks';
import { assertJson, DjinnError, StoreAdapter, validateId, type Json } from '@djinn-ai/core';

const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export interface PostgresQueryResult<Row = Record<string, unknown>> {
  rows: Row[];
}

export interface PostgresClientLike {
  query<Row = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<PostgresQueryResult<Row>>;
  release(): void;
}

export interface PostgresPoolLike {
  query<Row = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<PostgresQueryResult<Row>>;
  connect(): Promise<PostgresClientLike>;
  end?(): Promise<void>;
}

export interface PostgresStoreAdapterOptions {
  /** PostgreSQL `pg.Pool` (or compatible pool) instance. */
  pool: PostgresPoolLike;
  /** SQL table name (default `djinn_store`, alphanumeric + underscore). */
  tableName?: string;
  /** Optional lock namespace prefix (default `djinn`). */
  lockPrefix?: string;
}

interface ActiveClientScope {
  client: PostgresClientLike;
  depth: number;
}

/**
 * Distributed StoreAdapter backed by PostgreSQL (`JSONB` + session-level `pg_advisory_lock`).
 * Reuses the checked-out `PoolClient` via `AsyncLocalStorage` inside `exclusive()` so nested locks
 * and `load`/`save`/`delete` calls never starve a bounded connection pool.
 */
export class PostgresStoreAdapter extends StoreAdapter {
  private readonly pool: PostgresPoolLike;
  private readonly tableName: string;
  private readonly lockPrefix: string;
  private readonly localLocks = new Map<string, Promise<void>>();
  private readonly activeClient = new AsyncLocalStorage<ActiveClientScope>();
  private tableReady: Promise<void> | undefined;

  constructor(options: PostgresStoreAdapterOptions) {
    super();
    if (!options || !options.pool || typeof options.pool.query !== 'function' || typeof options.pool.connect !== 'function') {
      throw new DjinnError('INVALID_STORE', 'PostgresStoreAdapter requires a pg Pool-compatible instance', 400);
    }
    const tableName = options.tableName ?? 'djinn_store';
    if (typeof tableName !== 'string' || !TABLE_NAME.test(tableName)) {
      throw new DjinnError('INVALID_STORE', 'PostgresStoreAdapter tableName must be a valid SQL identifier', 400);
    }
    this.pool = options.pool;
    this.tableName = tableName;
    this.lockPrefix = options.lockPrefix?.trim() || 'djinn';
  }

  private get runner(): Pick<PostgresClientLike, 'query'> {
    return this.activeClient.getStore()?.client ?? this.pool;
  }

  async ensureTable(): Promise<void> {
    if (!this.tableReady) {
      this.tableReady = this.runner
        .query(`CREATE TABLE IF NOT EXISTS "${this.tableName}" (id TEXT PRIMARY KEY, record JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
        .then(() => undefined);
    }
    return this.tableReady;
  }

  private async withLocalLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.localLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const chain = previous.then(() => current);
    this.localLocks.set(id, chain);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.localLocks.get(id) === chain) {
        this.localLocks.delete(id);
      }
    }
  }

  async exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    validateId(id);
    await this.ensureTable();
    const lockKey = `${this.lockPrefix}:${this.tableName}:${id}`;

    return this.withLocalLock(id, async () => {
      const existing = this.activeClient.getStore();
      if (existing) {
        existing.depth += 1;
        await existing.client.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
        try {
          return await operation();
        } finally {
          await existing.client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => {});
          existing.depth -= 1;
        }
      }

      const client = await this.pool.connect();
      try {
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [lockKey]);
        try {
          return await this.activeClient.run({ client, depth: 1 }, operation);
        } finally {
          await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => {});
        }
      } finally {
        client.release();
      }
    });
  }

  async load(id: string): Promise<Json | null> {
    validateId(id);
    await this.ensureTable();
    const res = await this.runner.query<{ record: Json }>(
      `SELECT record FROM "${this.tableName}" WHERE id = $1`,
      [id],
    );
    if (!res.rows || res.rows.length === 0) return null;
    const raw = res.rows[0]!.record;
    return structuredClone(typeof raw === 'string' ? JSON.parse(raw) : raw) as Json;
  }

  async save(id: string, record: Json): Promise<void> {
    validateId(id);
    assertJson(record);
    await this.ensureTable();
    await this.runner.query(
      `INSERT INTO "${this.tableName}" (id, record, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET record = EXCLUDED.record, updated_at = NOW()`,
      [id, JSON.stringify(record)],
    );
  }

  async delete(id: string): Promise<void> {
    validateId(id);
    await this.ensureTable();
    await this.runner.query(`DELETE FROM "${this.tableName}" WHERE id = $1`, [id]);
  }
}
