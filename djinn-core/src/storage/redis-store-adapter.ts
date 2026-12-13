import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DjinnError } from '../core/errors.js';
import type { Json } from '../core/types.js';
import { assertJson, validateId } from '../core/validation.js';
import { StoreAdapter } from './adapter.js';
import { RespRedisClient, type RedisConnectionOptions } from './resp-client.js';

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const RENEW_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

/** Minimal client contract compatible with built-in RespRedisClient, ioredis wrappers, and test doubles. */
export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { nx?: boolean; px?: number }): Promise<string | null>;
  del(key: string): Promise<number>;
  eval(script: string, keys: readonly string[], args: readonly string[]): Promise<unknown>;
  ping?(): Promise<string>;
  close?(): Promise<void>;
}

export interface RedisStoreAdapterOptions extends RedisConnectionOptions {
  /** Optional custom Redis client (e.g., an ioredis/node-redis wrapper or deterministic test double). */
  client?: RedisClientLike;
  /** Key prefix isolating records and locks in shared Redis instances. Defaults to `"djinn"`. */
  keyPrefix?: string;
  /** Distributed lock lease duration in milliseconds. Defaults to 30000 (30s). */
  lockTtlMs?: number;
  /** Maximum time to wait to acquire a contested lock in milliseconds. Defaults to 15000 (15s). */
  lockWaitMs?: number;
  /** Base polling interval while waiting for a contested lock in milliseconds. Defaults to 25ms. */
  lockPollMs?: number;
}

function positiveInt(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new DjinnError('INVALID_STORE', `RedisStoreAdapter ${name} must be a positive integer`, 400);
  }
  return value;
}

/**
 * Distributed Redis implementation of StoreAdapter.
 * Plugs into both FlowStore (@djinn-ai/core) and AgentStore (@djinn-ai/agent).
 * Uses atomic `SET NX PX` locks with automatic renewal and Lua compare-and-delete release.
 */
export class RedisStoreAdapter extends StoreAdapter {
  readonly keyPrefix: string;
  private readonly client: RedisClientLike;
  private readonly ownsClient: boolean;
  private readonly lockTtlMs: number;
  private readonly lockWaitMs: number;
  private readonly lockPollMs: number;

  constructor(options: RedisStoreAdapterOptions = {}) {
    super();
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_STORE', 'RedisStoreAdapter options must be an object', 400);
    }
    const prefix = options.keyPrefix ?? 'djinn';
    if (typeof prefix !== 'string' || !prefix.trim()) {
      throw new DjinnError('INVALID_STORE', 'RedisStoreAdapter keyPrefix must be a nonempty string', 400);
    }
    this.keyPrefix = prefix.trim().replace(/:+$/, '');
    this.lockTtlMs = positiveInt(options.lockTtlMs, 'lockTtlMs', 30_000);
    this.lockWaitMs = positiveInt(options.lockWaitMs, 'lockWaitMs', 15_000);
    this.lockPollMs = positiveInt(options.lockPollMs, 'lockPollMs', 25);

    if (options.client !== undefined) {
      const c = options.client;
      if (!c || typeof c.get !== 'function' || typeof c.set !== 'function' || typeof c.del !== 'function' || typeof c.eval !== 'function') {
        throw new DjinnError('INVALID_STORE', 'RedisStoreAdapter client must implement get, set, del, and eval', 400);
      }
      this.client = c;
      this.ownsClient = false;
    } else {
      this.client = new RespRedisClient(options);
      this.ownsClient = true;
    }
  }

  private recordKey(id: string): string {
    return `${this.keyPrefix}:record:${id}`;
  }

  private lockKey(id: string): string {
    return `${this.keyPrefix}:lock:${id}`;
  }

  async exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    validateId(id);
    const key = this.lockKey(id);
    const token = randomUUID();
    const deadline = Date.now() + this.lockWaitMs;

    let acquired = false;
    while (true) {
      const result = await this.client.set(key, token, { nx: true, px: this.lockTtlMs });
      if (result === 'OK') {
        acquired = true;
        break;
      }
      if (Date.now() >= deadline) break;
      const jitter = Math.floor(Math.random() * Math.max(5, Math.floor(this.lockPollMs / 2)));
      await delay(Math.min(this.lockPollMs + jitter, Math.max(1, deadline - Date.now())));
    }

    if (!acquired) {
      throw new DjinnError('LOCK_TIMEOUT', `Timed out acquiring Redis lock for session "${id}"`, 409, id);
    }

    const renewIntervalMs = Math.max(50, Math.floor(this.lockTtlMs / 3));
    const heartbeat = setInterval(() => {
      void this.client.eval(RENEW_LOCK_LUA, [key], [token, String(this.lockTtlMs)]).catch(() => {});
    }, renewIntervalMs);
    heartbeat.unref?.();

    try {
      return await operation();
    } finally {
      clearInterval(heartbeat);
      await this.client.eval(RELEASE_LOCK_LUA, [key], [token]).catch(() => {});
    }
  }

  async load(id: string): Promise<Json | null> {
    validateId(id);
    const raw = await this.client.get(this.recordKey(id));
    if (raw === null) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new DjinnError('CORRUPT_SESSION', 'Session is not valid JSON', 409, id);
    }
    try {
      assertJson(parsed);
    } catch {
      throw new DjinnError('CORRUPT_SESSION', 'Session contains non-JSON values', 409, id);
    }
    return parsed as Json;
  }

  async save(id: string, record: Json): Promise<void> {
    validateId(id);
    assertJson(record);
    await this.client.set(this.recordKey(id), JSON.stringify(record));
  }

  async delete(id: string): Promise<void> {
    validateId(id);
    await this.client.del(this.recordKey(id));
  }

  async ping(): Promise<string> {
    if (typeof this.client.ping === 'function') return this.client.ping();
    return 'PONG';
  }

  async close(): Promise<void> {
    if (this.ownsClient && typeof this.client.close === 'function') {
      await this.client.close();
    }
  }
}
