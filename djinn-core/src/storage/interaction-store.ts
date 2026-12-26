import { createHash, randomUUID } from 'node:crypto';
import { DjinnError } from '../core/errors.js';
import { sanitizeMediaValue } from '../core/content.js';
import type { Json } from '../core/types.js';
import { assertJson } from '../core/validation.js';
import { StoreAdapter } from './adapter.js';
import { RamStoreAdapter } from './ram-store-adapter.js';

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_RECORD_BYTES = 4 * 1024 * 1024; // 4 MiB
const MAX_ID_LENGTH = 256;

export interface InteractionEntry {
  id: string;
  role: 'user' | 'assistant';
  content: Json;
  timestamp: string;
  flow?: string | null;
  status?: string;
  sensitive?: boolean;
}

export type NewInteractionEntry = Omit<InteractionEntry, 'id' | 'timestamp'>;

export interface InteractionRecord {
  version: 1;
  sessionId: string;
  entries: InteractionEntry[];
  updatedAt: string;
}

export interface InteractionListOptions {
  offset?: number;
  limit?: number;
}

export interface InteractionStoreOptions {
  /** Maximum entries retained per sessionId (default 10000). */
  maxEntries?: number;
  /** Maximum serialized UTF-8 byte size per sessionId transcript record (default 4 MiB). */
  maxRecordBytes?: number;
}

function validateSessionKey(id: unknown): string {
  if (typeof id !== 'string') {
    throw new DjinnError('INVALID_INTERACTION_ID', 'Interaction sessionId must be a nonempty string', 400);
  }
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH || trimmed !== id) {
    throw new DjinnError('INVALID_INTERACTION_ID', `Interaction sessionId must be a trimmed string (1..${MAX_ID_LENGTH} chars)`, 400);
  }
  return trimmed;
}

/**
 * Deterministically maps any validated sessionId to a UUIDv4-formatted storage key
 * namespaced under `interaction:` so InteractionStore can safely share a StoreAdapter
 * with FlowStore, AgentStore, and MemoryStore without key collisions.
 */
function toStorageKey(sessionId: string): string {
  const hex = createHash('sha256').update(`interaction:${sessionId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function validateInteractionRecord(value: unknown, expectedSessionId: string): asserts value is InteractionRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DjinnError('CORRUPT_INTERACTIONS', 'Interaction record must be an object', 409);
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) {
    throw new DjinnError('UNSUPPORTED_VERSION', 'Unsupported interaction record version', 409);
  }
  if (typeof record.sessionId !== 'string' || record.sessionId !== expectedSessionId) {
    throw new DjinnError('CORRUPT_INTERACTIONS', 'Interaction record sessionId mismatch', 409);
  }
  if (!Array.isArray(record.entries)) {
    throw new DjinnError('CORRUPT_INTERACTIONS', 'Interaction record entries must be an array', 409);
  }
  if (typeof record.updatedAt !== 'string' || !record.updatedAt) {
    throw new DjinnError('CORRUPT_INTERACTIONS', 'Interaction record updatedAt must be a nonempty string', 409);
  }
  for (let i = 0; i < record.entries.length; i++) {
    const item = record.entries[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DjinnError('CORRUPT_INTERACTIONS', `Interaction entry at index ${i} must be an object`, 409);
    }
    const e = item as Record<string, unknown>;
    if (
      typeof e.id !== 'string' ||
      !e.id ||
      (e.role !== 'user' && e.role !== 'assistant') ||
      !('content' in e) ||
      typeof e.timestamp !== 'string' ||
      !e.timestamp
    ) {
      throw new DjinnError('CORRUPT_INTERACTIONS', `Invalid interaction entry at index ${i}`, 409);
    }
  }
  try {
    assertJson(record);
  } catch {
    throw new DjinnError('CORRUPT_INTERACTIONS', 'Interaction record contains non-JSON values', 409);
  }
}

/**
 * Append/read-only per-session interaction transcript store backed by any swappable StoreAdapter
 * (`FileStoreAdapter`, `RamStoreAdapter`, `RedisStoreAdapter`, etc.).
 *
 * Pass via `interactions` on `DjinnLlm`, `DjinnDecision`, or `Agent` to automatically record
 * full turn-by-turn transcripts outside hot `FlowSession` / `AgentSession` checkpoints.
 */
export class InteractionStore {
  readonly adapter: StoreAdapter;
  private readonly maxEntries: number;
  private readonly maxRecordBytes: number;

  constructor(
    adapter: StoreAdapter = new RamStoreAdapter(),
    options: InteractionStoreOptions = {},
  ) {
    if (!(adapter instanceof StoreAdapter)) {
      throw new DjinnError('INVALID_STORE', 'InteractionStore requires a StoreAdapter instance', 400);
    }
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      throw new DjinnError('INVALID_STORE', 'InteractionStore maxEntries must be a positive integer', 400);
    }
    if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes <= 0) {
      throw new DjinnError('INVALID_STORE', 'InteractionStore maxRecordBytes must be a positive integer', 400);
    }
    this.adapter = adapter;
    this.maxEntries = maxEntries;
    this.maxRecordBytes = maxRecordBytes;
  }

  private async loadRecord(sessionId: string): Promise<InteractionRecord | null> {
    const raw = await this.adapter.load(toStorageKey(sessionId));
    if (raw === null) return null;
    validateInteractionRecord(raw, sessionId);
    return raw;
  }

  /** Appends one or more interaction entries for `sessionId` atomically under an exclusive lock. */
  async append(
    sessionId: string,
    input: NewInteractionEntry | readonly NewInteractionEntry[],
  ): Promise<InteractionEntry[]> {
    const validId = validateSessionKey(sessionId);
    const items = Array.isArray(input) ? input : [input];
    if (items.length === 0) return [];

    const now = new Date().toISOString();
    const stamped: InteractionEntry[] = items.map((item, idx) => {
      if (!item || typeof item !== 'object' || (item.role !== 'user' && item.role !== 'assistant')) {
        throw new DjinnError('INVALID_INTERACTION', `Invalid interaction entry at index ${idx}`, 400);
      }
      assertJson(item.content);
      return {
        id: randomUUID(),
        role: item.role,
        content: sanitizeMediaValue(structuredClone(item.content)),
        timestamp: now,
        ...(item.flow !== undefined ? { flow: item.flow } : {}),
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...(item.sensitive === true ? { sensitive: true } : {}),
      };
    });

    const storageKey = toStorageKey(validId);
    return this.adapter.exclusive(storageKey, async () => {
      const existing = await this.loadRecord(validId);
      const entries = existing ? [...existing.entries, ...stamped] : [...stamped];
      if (entries.length > this.maxEntries) {
        throw new DjinnError(
          'INTERACTION_LIMIT_EXCEEDED',
          `InteractionStore limit of ${this.maxEntries} entries exceeded for session "${validId}"`,
          400,
        );
      }
      const record: InteractionRecord = {
        version: 1,
        sessionId: validId,
        entries,
        updatedAt: now,
      };
      if (Buffer.byteLength(JSON.stringify(record), 'utf8') > this.maxRecordBytes) {
        throw new DjinnError(
          'INTERACTION_LIMIT_EXCEEDED',
          `InteractionStore record size limit of ${this.maxRecordBytes} bytes exceeded for session "${validId}"`,
          400,
        );
      }
      await this.adapter.save(storageKey, record as unknown as Json);
      return structuredClone(stamped);
    });
  }

  /** Lists recorded interaction entries for `sessionId` with optional `offset` and `limit` pagination. */
  async list(sessionId: string, options: InteractionListOptions = {}): Promise<InteractionEntry[]> {
    const validId = validateSessionKey(sessionId);
    const offset = options.offset ?? 0;
    const limit = options.limit;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new DjinnError('INVALID_INTERACTION_QUERY', 'InteractionStore offset must be a nonnegative integer', 400);
    }
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new DjinnError('INVALID_INTERACTION_QUERY', 'InteractionStore limit must be a nonnegative integer', 400);
    }
    const record = await this.loadRecord(validId);
    if (!record) return [];
    const sliced = limit === undefined
      ? record.entries.slice(offset)
      : record.entries.slice(offset, offset + limit);
    return structuredClone(sliced);
  }

  /** Returns the number of recorded interaction entries for `sessionId`. */
  async count(sessionId: string): Promise<number> {
    const validId = validateSessionKey(sessionId);
    const record = await this.loadRecord(validId);
    return record ? record.entries.length : 0;
  }

  /** Maintenance helper: deletes all recorded interactions for `sessionId`. */
  async clear(sessionId: string): Promise<void> {
    const validId = validateSessionKey(sessionId);
    const storageKey = toStorageKey(validId);
    await this.adapter.exclusive(storageKey, async () => {
      await this.adapter.delete(storageKey);
    });
  }
}
