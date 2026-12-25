import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { assertJson, DjinnError, StoreAdapter, validateId, type Json } from '@djinn-ai/core';

const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const DEFAULT_LOCK_TIMEOUT_SECONDS = 30;

export interface MysqlConnectionLike {
  query<Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<[Row[], unknown?]>;
  release(): void;
}

export interface MysqlPoolLike {
  query<Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<[Row[], unknown?]>;
  getConnection(): Promise<MysqlConnectionLike>;
  end?(): Promise<void>;
}

export interface MysqlStoreAdapterOptions {
  /** MySQL 8.0+ `mysql2/promise` Pool (or compatible pool) instance. */
  pool: MysqlPoolLike;
  /** SQL table name (default `djinn_store`, alphanumeric + underscore). */
  tableName?: string;
  /** Optional lock namespace prefix (default `djinn`). */
  lockPrefix?: string;
  /** Maximum seconds to wait for `GET_LOCK` (default 30). */
  lockTimeoutSeconds?: number;
}

interface ActiveMysqlScope {
  connection: MysqlConnectionLike;
  depth: number;
}

function hashLockName(prefix: string, tableName: string, id: string): string {
  // MySQL GET_LOCK names are capped at 64 characters.
  return createHash('sha256').update(`${prefix}:${tableName}:${id}`).digest('hex');
}

/**
 * Distributed StoreAdapter backed by MySQL 8.0+ (`JSON` column + `GET_LOCK`/`RELEASE_LOCK`).
 * Reuses the checked-out connection via `AsyncLocalStorage` inside `exclusive()` so nested locks
 * (MySQL 8.0+ multi-lock per session) and `load`/`save`/`delete` calls never starve the pool.
 */
export class MysqlStoreAdapter extends StoreAdapter {
  private readonly pool: MysqlPoolLike;
  private readonly tableName: string;
  private readonly lockPrefix: string;
  private readonly lockTimeoutSeconds: number;
  private readonly localLocks = new Map<string, Promise<void>>();
  private readonly activeConn = new AsyncLocalStorage<ActiveMysqlScope>();
  private tableReady: Promise<void> | undefined;

  constructor(options: MysqlStoreAdapterOptions) {
    super();
    if (!options || !options.pool || typeof options.pool.query !== 'function' || typeof options.pool.getConnection !== 'function') {
      throw new DjinnError('INVALID_STORE', 'MysqlStoreAdapter requires a mysql2/promise Pool-compatible instance', 400);
    }
    const tableName = options.tableName ?? 'djinn_store';
    if (typeof tableName !== 'string' || !TABLE_NAME.test(tableName)) {
      throw new DjinnError('INVALID_STORE', 'MysqlStoreAdapter tableName must be a valid SQL identifier', 400);
    }
    const lockTimeoutSeconds = options.lockTimeoutSeconds ?? DEFAULT_LOCK_TIMEOUT_SECONDS;
    if (!Number.isSafeInteger(lockTimeoutSeconds) || lockTimeoutSeconds < 0) {
      throw new DjinnError('INVALID_STORE', 'MysqlStoreAdapter lockTimeoutSeconds must be a nonnegative integer', 400);
    }
    this.pool = options.pool;
    this.tableName = tableName;
    this.lockPrefix = options.lockPrefix?.trim() || 'djinn';
    this.lockTimeoutSeconds = lockTimeoutSeconds;
  }

  private get runner(): Pick<MysqlConnectionLike, 'query'> {
    return this.activeConn.getStore()?.connection ?? this.pool;
  }

  async ensureTable(): Promise<void> {
    if (!this.tableReady) {
      this.tableReady = this.runner
        .query(`CREATE TABLE IF NOT EXISTS \`${this.tableName}\` (id VARCHAR(255) PRIMARY KEY, record JSON NOT NULL, updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3))`)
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

  private async acquireNamedLock(connection: MysqlConnectionLike, lockName: string, id: string): Promise<void> {
    const [rows] = await connection.query<{ acquired: number | null }>('SELECT GET_LOCK(?, ?) AS acquired', [
      lockName,
      this.lockTimeoutSeconds,
    ]);
    const acquired = rows?.[0]?.acquired;
    if (acquired !== 1) {
      throw new DjinnError('LOCK_TIMEOUT', `Could not acquire MySQL lock for "${id}" within ${this.lockTimeoutSeconds}s`, 409, id);
    }
  }

  async exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    validateId(id);
    await this.ensureTable();
    const lockName = hashLockName(this.lockPrefix, this.tableName, id);

    return this.withLocalLock(id, async () => {
      const existing = this.activeConn.getStore();
      if (existing) {
        existing.depth += 1;
        await this.acquireNamedLock(existing.connection, lockName, id);
        try {
          return await operation();
        } finally {
          await existing.connection.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
          existing.depth -= 1;
        }
      }

      const connection = await this.pool.getConnection();
      try {
        await this.acquireNamedLock(connection, lockName, id);
        try {
          return await this.activeConn.run({ connection, depth: 1 }, operation);
        } finally {
          await connection.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
        }
      } finally {
        connection.release();
      }
    });
  }

  async load(id: string): Promise<Json | null> {
    validateId(id);
    await this.ensureTable();
    const [rows] = await this.runner.query<{ record: Json | string }>(
      `SELECT record FROM \`${this.tableName}\` WHERE id = ?`,
      [id],
    );
    if (!rows || rows.length === 0) return null;
    const raw = rows[0]!.record;
    return structuredClone(typeof raw === 'string' ? JSON.parse(raw) : raw) as Json;
  }

  async save(id: string, record: Json): Promise<void> {
    validateId(id);
    assertJson(record);
    await this.ensureTable();
    await this.runner.query(
      `INSERT INTO \`${this.tableName}\` (id, record) VALUES (?, ?) ON DUPLICATE KEY UPDATE record = VALUES(record)`,
      [id, JSON.stringify(record)],
    );
  }

  async delete(id: string): Promise<void> {
    validateId(id);
    await this.ensureTable();
    await this.runner.query(`DELETE FROM \`${this.tableName}\` WHERE id = ?`, [id]);
  }
}
