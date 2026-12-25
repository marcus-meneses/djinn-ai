import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { assertJson, DjinnError, StoreAdapter, validateId, type Json } from '@djinn-ai/core';

const PRIMITIVE_KEY = '__djinnPrimitive';
const DEFAULT_LOCK_TTL_SECONDS = 30;
const DEFAULT_LOCK_WAIT_MS = 15_000;
const DEFAULT_LOCK_RETRY_MS = 50;

export interface MemoirToolCallResult {
  ok: boolean;
  value?: Json;
  problem?: { code: string; message: string; statusCode?: number };
}

/** Minimal MCP client interface compatible with `@djinn-ai/mcp`'s `Mcp` instance and test doubles. */
export interface MemoirMcpClientLike {
  call(name: string, args: Record<string, Json>): Promise<MemoirToolCallResult>;
  close?(): Promise<void>;
}

export interface MemoirStoreAdapterOptions {
  /** Target Memoir namespace for stored records (auto-created with `freeform: true` when allowed). */
  namespace: string;
  /** Separate Memoir namespace for distributed lease locks (defaults to `${namespace}_locks`). */
  lockNamespace?: string;
  /** Optional record TTL in seconds applied on every `save()`. */
  ttlSeconds?: number;
  /** Distributed lock TTL in seconds (default 30, renewed automatically while operation runs). */
  lockTtlSeconds?: number;
  /** Maximum time in ms to wait to acquire a distributed lock (default 15000). */
  lockWaitMs?: number;
  /** Polling interval in ms when contending for a distributed lock (default 50). */
  lockRetryMs?: number;
  /** Whether this adapter owns the underlying MCP client lifecycle (closed by `close()`). */
  ownsClient?: boolean;
}

export interface MemoirConnectOptions extends Omit<MemoirStoreAdapterOptions, 'ownsClient'> {
  url: string;
  apiKey?: string | (() => string | Promise<string>);
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

function isPlainObject(value: unknown): value is Record<string, Json> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function encodeRecord(record: Json): Record<string, Json> {
  if (isPlainObject(record) && !(PRIMITIVE_KEY in record)) {
    return structuredClone(record);
  }
  return { [PRIMITIVE_KEY]: structuredClone(record) };
}

function decodeRecord(data: Json): Json {
  if (isPlainObject(data) && Object.keys(data).length === 1 && PRIMITIVE_KEY in data) {
    return structuredClone(data[PRIMITIVE_KEY]!);
  }
  return structuredClone(data);
}

function unwrapMemoirPayload(res: MemoirToolCallResult): Record<string, unknown> {
  if (!res.ok) {
    throw new DjinnError(
      res.problem?.code || 'MEMOIR_ERROR',
      res.problem?.message || 'Memoir MCP tool call failed',
      res.problem?.statusCode || 502,
    );
  }
  const val = res.value;
  if (isPlainObject(val)) {
    if (isPlainObject(val.structuredContent)) return val.structuredContent;
    if (Array.isArray(val.content) && val.content.length > 0) {
      const first = val.content[0];
      if (isPlainObject(first) && typeof first.text === 'string') {
        try {
          const parsed = JSON.parse(first.text);
          if (isPlainObject(parsed)) return parsed;
        } catch {
          // fall through
        }
      }
    }
    return val;
  }
  throw new DjinnError('MEMOIR_ERROR', 'Unexpected Memoir MCP response payload', 502);
}

function escapeFilterString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Distributed StoreAdapter backed by a Memoir MCP server (`freeform: true` namespace + full-replace `memoir_upsert` + `memoir_create` lease locks).
 */
export class MemoirStoreAdapter extends StoreAdapter {
  private readonly client: MemoirMcpClientLike;
  private readonly namespace: string;
  private readonly lockNamespace: string;
  private readonly ttlSeconds: number | undefined;
  private readonly lockTtlSeconds: number;
  private readonly lockWaitMs: number;
  private readonly lockRetryMs: number;
  private readonly ownsClient: boolean;
  private readonly localLocks = new Map<string, Promise<void>>();
  private initialized: Promise<void> | undefined;

  constructor(client: MemoirMcpClientLike, options: MemoirStoreAdapterOptions) {
    super();
    if (!client || typeof client.call !== 'function') {
      throw new DjinnError('INVALID_STORE', 'MemoirStoreAdapter requires an Mcp client with call()', 400);
    }
    const NAMESPACE_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
    if (!options || typeof options.namespace !== 'string' || !NAMESPACE_PATTERN.test(options.namespace.trim())) {
      throw new DjinnError('INVALID_STORE', 'MemoirStoreAdapter requires a valid namespace (alphanumeric, _, ., -)', 400);
    }
    this.client = client;
    this.namespace = options.namespace.trim();
    this.lockNamespace = options.lockNamespace?.trim() || `${this.namespace}_locks`;
    if (!NAMESPACE_PATTERN.test(this.lockNamespace)) {
      throw new DjinnError('INVALID_STORE', 'MemoirStoreAdapter requires a valid lockNamespace (alphanumeric, _, ., -)', 400);
    }
    this.ttlSeconds = options.ttlSeconds;
    this.lockTtlSeconds = options.lockTtlSeconds ?? DEFAULT_LOCK_TTL_SECONDS;
    this.lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    this.lockRetryMs = options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
    this.ownsClient = options.ownsClient === true;
  }

  /** Connects to a Memoir MCP server via `@djinn-ai/mcp`'s `Mcp.provide()` and ensures namespaces exist. */
  static async connect(options: MemoirConnectOptions): Promise<MemoirStoreAdapter> {
    const mcpMod = await import('@djinn-ai/mcp');
    const mcp = await mcpMod.Mcp.provide({
      url: options.url,
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.headers !== undefined ? { headers: options.headers } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    });
    const adapter = new MemoirStoreAdapter(mcp, { ...options, ownsClient: true });
    await adapter.ensureNamespaces();
    return adapter;
  }

  async ensureNamespaces(): Promise<void> {
    if (!this.initialized) {
      this.initialized = (async () => {
        for (const ns of [this.namespace, this.lockNamespace]) {
          const res = await this.client.call('memoir_create_namespace', { namespace: ns, freeform: true });
          if (!res.ok) {
            const msg = (res.problem?.message || '').toLowerCase();
            if (!msg.includes('already exists') && !msg.includes('conflict') && res.problem?.statusCode !== 409) {
              // Ignore if namespace already exists or auto-create is disabled on pre-provisioned namespace
              const check = await this.client.call('memoir_get_schema', { namespace: ns });
              if (!check.ok) {
                throw new DjinnError('MEMOIR_INIT_FAILED', res.problem?.message || `Failed to prepare Memoir namespace "${ns}"`, 502);
              }
            }
          }
        }
      })();
    }
    return this.initialized;
  }

  async close(): Promise<void> {
    if (this.ownsClient && typeof this.client.close === 'function') {
      await this.client.close();
    }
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
    await this.ensureNamespaces();
    return this.withLocalLock(id, async () => {
      const owner = randomUUID();
      const deadline = Date.now() + this.lockWaitMs;
      let version = 1;
      let acquired = false;

      while (!acquired) {
        const res = await this.client.call('memoir_create', {
          namespace: this.lockNamespace,
          key: id,
          data: { owner },
          ttlSeconds: this.lockTtlSeconds,
        });
        if (res.ok) {
          const payload = unwrapMemoirPayload(res);
          const result = isPlainObject(payload.result) ? payload.result : payload;
          const rec = isPlainObject(result.record) ? result.record : result;
          if (typeof rec.version === 'number') version = rec.version;
          acquired = true;
          break;
        }
        if (Date.now() >= deadline) {
          throw new DjinnError('LOCK_TIMEOUT', `Could not acquire Memoir lock for "${id}" within ${this.lockWaitMs}ms`, 409, id);
        }
        await delay(this.lockRetryMs);
      }

      const renewEveryMs = Math.max(1000, Math.floor((this.lockTtlSeconds * 1000) / 2));
      const renewTimer = setInterval(() => {
        void this.client.call('memoir_update', {
          namespace: this.lockNamespace,
          key: id,
          data: { owner },
          expectedVersion: version,
          ttlSeconds: this.lockTtlSeconds,
        }).then(r => {
          if (r.ok) {
            const p = unwrapMemoirPayload(r);
            const result = isPlainObject(p.result) ? p.result : p;
            const rec = isPlainObject(result.record) ? result.record : result;
            if (typeof rec.version === 'number') version = rec.version;
          }
        }).catch(() => {});
      }, renewEveryMs);
      renewTimer.unref?.();

      try {
        return await operation();
      } finally {
        clearInterval(renewTimer);
        await this.client.call('memoir_delete', {
          namespace: this.lockNamespace,
          filter: `$key = '${escapeFilterString(id)}' AND owner = '${escapeFilterString(owner)}'`,
        }).catch(() => {});
      }
    });
  }

  async load(id: string): Promise<Json | null> {
    validateId(id);
    await this.ensureNamespaces();
    const res = await this.client.call('memoir_read', { namespace: this.namespace, key: id });
    if (!res.ok) {
      if (res.problem?.statusCode === 404 || /not found/i.test(res.problem?.message || '')) {
        return null;
      }
      throw new DjinnError(res.problem?.code || 'MEMOIR_READ_FAILED', res.problem?.message || 'Failed to read from Memoir', 502, id);
    }
    const payload = unwrapMemoirPayload(res);
    const result = isPlainObject(payload.result) ? payload.result : payload;
    const records = Array.isArray(result.items)
      ? result.items
      : Array.isArray(result.records)
        ? result.records
        : null;
    if (records) {
      if (records.length === 0) return null;
      const first = records[0];
      if (isPlainObject(first) && 'data' in first) return decodeRecord(first.data as Json);
      return null;
    }
    if ('record' in result) {
      if (result.record === null) return null;
      if (isPlainObject(result.record) && 'data' in result.record) return decodeRecord(result.record.data as Json);
    }
    if ('data' in result) {
      return result.data === null ? null : decodeRecord(result.data as Json);
    }
    return null;
  }

  async save(id: string, record: Json): Promise<void> {
    validateId(id);
    assertJson(record);
    await this.ensureNamespaces();
    const res = await this.client.call('memoir_upsert', {
      namespace: this.namespace,
      key: id,
      data: encodeRecord(record),
      ...(this.ttlSeconds !== undefined ? { ttlSeconds: this.ttlSeconds } : {}),
    });
    unwrapMemoirPayload(res);
  }

  async delete(id: string): Promise<void> {
    validateId(id);
    await this.ensureNamespaces();
    const res = await this.client.call('memoir_delete', { namespace: this.namespace, key: id });
    if (!res.ok && res.problem?.statusCode !== 404 && !/not found/i.test(res.problem?.message || '')) {
      throw new DjinnError(res.problem?.code || 'MEMOIR_DELETE_FAILED', res.problem?.message || 'Failed to delete from Memoir', 502, id);
    }
  }
}
