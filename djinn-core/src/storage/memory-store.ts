import { createHash } from 'node:crypto';
import { DjinnError } from '../core/errors.js';
import type { Json } from '../core/types.js';
import { assertJson } from '../core/validation.js';
import { StoreAdapter } from './adapter.js';
import { FileStoreAdapter } from './file-store-adapter.js';

const DEFAULT_MAX_ENTRIES = 1000;
const DEFAULT_MAX_RECORD_BYTES = 512 * 1024; // 512 KiB
const MAX_ID_LENGTH = 256;
const MAX_KEY_LENGTH = 128;
const MAX_TAG_LENGTH = 64;

export interface MemoryEntry {
  key: string;
  value: Json;
  tags: string[];
  updatedAt: string;
}

export interface MemoryRecord {
  version: 1;
  id: string;
  entries: Record<string, MemoryEntry>;
  updatedAt: string;
}

export interface MemoryStoreOptions {
  /** Maximum number of entries per memory ID. Defaults to 1000. */
  maxEntries?: number;
  /** Maximum serialized JSON byte size per memory ID record. Defaults to 512 KiB. */
  maxRecordBytes?: number;
}

function validateMemoryId(id: unknown): string {
  if (typeof id !== 'string' || !id.trim() || id.trim().length > MAX_ID_LENGTH) {
    throw new DjinnError('INVALID_MEMORY_ID', `Memory id must be a nonempty string up to ${MAX_ID_LENGTH} characters`, 400);
  }
  return id.trim();
}

function validateKey(key: unknown): string {
  if (typeof key !== 'string' || !key.trim() || key.trim().length > MAX_KEY_LENGTH) {
    throw new DjinnError('INVALID_MEMORY_KEY', `Memory key must be a nonempty string up to ${MAX_KEY_LENGTH} characters`, 400);
  }
  const trimmed = key.trim();
  if (trimmed === '__proto__' || trimmed === 'constructor' || trimmed === 'prototype') {
    throw new DjinnError('INVALID_MEMORY_KEY', 'Reserved memory key is not permitted', 400);
  }
  return trimmed;
}

function normalizeTag(tag: unknown): string {
  if (typeof tag !== 'string' || !tag.trim() || tag.trim().length > MAX_TAG_LENGTH) {
    throw new DjinnError('INVALID_MEMORY_TAG', `Memory tag must be a nonempty string up to ${MAX_TAG_LENGTH} characters`, 400);
  }
  return tag.trim();
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (tags === undefined) return [];
  if (!Array.isArray(tags)) {
    throw new DjinnError('INVALID_MEMORY_TAG', 'Memory tags must be an array of strings', 400);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = normalizeTag(raw);
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

/** Deterministically maps any memory ID string to a UUID-formatted StoreAdapter key. */
function toStorageKey(id: string): string {
  const hex = createHash('sha256').update(`djinn:memory:v1:${id}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function serializeValueForSearch(value: Json): string {
  return typeof value === 'string' ? value.toLowerCase() : JSON.stringify(value).toLowerCase();
}

export function validateMemoryRecord(value: unknown, expectedId: string): asserts value is MemoryRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DjinnError('CORRUPT_MEMORY', 'Memory record must be an object', 409);
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) {
    throw new DjinnError('UNSUPPORTED_VERSION', 'Unsupported memory record version', 409);
  }
  if (typeof record.id !== 'string' || record.id !== expectedId) {
    throw new DjinnError('CORRUPT_MEMORY', 'Memory record identifier mismatch', 409);
  }
  if (!record.entries || typeof record.entries !== 'object' || Array.isArray(record.entries)) {
    throw new DjinnError('CORRUPT_MEMORY', 'Memory record entries must be an object', 409);
  }
  if (typeof record.updatedAt !== 'string' || !record.updatedAt) {
    throw new DjinnError('CORRUPT_MEMORY', 'Memory record updatedAt must be a nonempty string', 409);
  }
  for (const [k, entry] of Object.entries(record.entries as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DjinnError('CORRUPT_MEMORY', `Memory entry "${k}" must be an object`, 409);
    }
    const e = entry as Record<string, unknown>;
    if (e.key !== k || !Array.isArray(e.tags) || !e.tags.every(t => typeof t === 'string') || typeof e.updatedAt !== 'string') {
      throw new DjinnError('CORRUPT_MEMORY', `Invalid memory entry "${k}"`, 409);
    }
  }
  try {
    assertJson(record);
  } catch {
    throw new DjinnError('CORRUPT_MEMORY', 'Memory record contains non-JSON values', 409);
  }
}

/**
 * ID-bound, tagged key-value memory store backed by any swappable StoreAdapter
 * (FileStoreAdapter, RamStoreAdapter, RedisStoreAdapter, etc.).
 *
 * Every read and write is scoped to an explicit `id` (e.g., userId, orgId, or sessionId).
 */
export class MemoryStore {
  readonly adapter: StoreAdapter;
  private readonly maxEntries: number;
  private readonly maxRecordBytes: number;

  constructor(
    adapter: StoreAdapter = new FileStoreAdapter('.djinn/memory'),
    options: MemoryStoreOptions = {},
  ) {
    if (!(adapter instanceof StoreAdapter)) {
      throw new DjinnError('INVALID_STORE', 'MemoryStore requires a StoreAdapter instance', 400);
    }
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      throw new DjinnError('INVALID_STORE', 'MemoryStore maxEntries must be a positive integer', 400);
    }
    if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes <= 0) {
      throw new DjinnError('INVALID_STORE', 'MemoryStore maxRecordBytes must be a positive integer', 400);
    }
    this.adapter = adapter;
    this.maxEntries = maxEntries;
    this.maxRecordBytes = maxRecordBytes;
  }

  private async loadRecord(id: string): Promise<MemoryRecord | null> {
    const raw = await this.adapter.load(toStorageKey(id));
    if (raw === null) return null;
    validateMemoryRecord(raw, id);
    return raw;
  }

  /** Stores or updates a tagged key-value pair under `id` atomically under an exclusive lock. */
  async set(id: string, key: string, value: Json, tags?: readonly string[]): Promise<MemoryEntry> {
    const validId = validateMemoryId(id);
    const validKey = validateKey(key);
    assertJson(value);
    const normalizedTags = normalizeTags(tags);
    const storageKey = toStorageKey(validId);

    return this.adapter.exclusive(storageKey, async () => {
      const existing = await this.loadRecord(validId);
      const now = new Date().toISOString();
      const entries: Record<string, MemoryEntry> = existing ? { ...existing.entries } : {};

      if (!(validKey in entries) && Object.keys(entries).length >= this.maxEntries) {
        throw new DjinnError('MEMORY_LIMIT_EXCEEDED', `Memory store limit of ${this.maxEntries} entries reached for "${validId}"`, 400);
      }

      const entry: MemoryEntry = {
        key: validKey,
        value: structuredClone(value),
        tags: normalizedTags,
        updatedAt: now,
      };
      entries[validKey] = entry;

      const record: MemoryRecord = {
        version: 1,
        id: validId,
        entries,
        updatedAt: now,
      };

      const byteSize = Buffer.byteLength(JSON.stringify(record), 'utf8');
      if (byteSize > this.maxRecordBytes) {
        throw new DjinnError('MEMORY_LIMIT_EXCEEDED', `Memory record exceeds maxRecordBytes (${this.maxRecordBytes}) for "${validId}"`, 400);
      }

      await this.adapter.save(storageKey, record as unknown as Json);
      return structuredClone(entry);
    });
  }

  /** Fetches a single tagged entry by `id` and `key`, or `null` if not found. */
  async get(id: string, key: string): Promise<MemoryEntry | null> {
    const validId = validateMemoryId(id);
    const validKey = validateKey(key);
    const record = await this.loadRecord(validId);
    const entry = record?.entries[validKey];
    return entry ? structuredClone(entry) : null;
  }

  /** Fetches all memory entries stored under `id`. */
  async getAll(id: string): Promise<MemoryEntry[]> {
    const validId = validateMemoryId(id);
    const record = await this.loadRecord(validId);
    if (!record) return [];
    return Object.values(record.entries).map(e => structuredClone(e));
  }

  /** Fetches all memory entries under `id` that carry the given `tag`. */
  async getByTag(id: string, tag: string): Promise<MemoryEntry[]> {
    const validId = validateMemoryId(id);
    const validTag = normalizeTag(tag);
    const record = await this.loadRecord(validId);
    if (!record) return [];
    return Object.values(record.entries)
      .filter(e => e.tags.includes(validTag))
      .map(e => structuredClone(e));
  }

  /**
   * Performs a case-insensitive term search across entry values under `id`.
   * Optionally restricts matches to entries carrying `options.tag`.
   */
  async search(id: string, term: string, options?: { tag?: string }): Promise<MemoryEntry[]> {
    const validId = validateMemoryId(id);
    if (typeof term !== 'string' || !term.trim()) {
      throw new DjinnError('INVALID_MEMORY_QUERY', 'Memory search term must be a nonempty string', 400);
    }
    const needle = term.trim().toLowerCase();
    const filterTag = options?.tag !== undefined ? normalizeTag(options.tag) : undefined;
    const record = await this.loadRecord(validId);
    if (!record) return [];

    return Object.values(record.entries)
      .filter(entry => {
        if (filterTag !== undefined && !entry.tags.includes(filterTag)) return false;
        return serializeValueForSearch(entry.value).includes(needle);
      })
      .map(e => structuredClone(e));
  }

  /**
   * Projects memory entries under `id` into a plain `{ [key]: value }` JSON map
   * ready to pass into `new State(await memoryStore.snapshot(id))` for DjinnLlm / DjinnDecision.
   */
  async snapshot(id: string, options?: { tags?: readonly string[] }): Promise<Record<string, Json>> {
    const validId = validateMemoryId(id);
    const filterTags = options?.tags !== undefined ? normalizeTags(options.tags) : undefined;
    const record = await this.loadRecord(validId);
    if (!record) return {};

    const out: Record<string, Json> = {};
    for (const entry of Object.values(record.entries)) {
      if (filterTags && filterTags.length > 0 && !entry.tags.some(t => filterTags.includes(t))) {
        continue;
      }
      out[entry.key] = structuredClone(entry.value);
    }
    return out;
  }

  /** Removes a single key from `id`'s memory under an exclusive lock. Returns `true` if the key existed. */
  async deleteKey(id: string, key: string): Promise<boolean> {
    const validId = validateMemoryId(id);
    const validKey = validateKey(key);
    const storageKey = toStorageKey(validId);

    return this.adapter.exclusive(storageKey, async () => {
      const existing = await this.loadRecord(validId);
      if (!existing || !(validKey in existing.entries)) return false;

      const entries: Record<string, MemoryEntry> = { ...existing.entries };
      delete entries[validKey];

      if (Object.keys(entries).length === 0) {
        await this.adapter.delete(storageKey);
      } else {
        const record: MemoryRecord = {
          version: 1,
          id: validId,
          entries,
          updatedAt: new Date().toISOString(),
        };
        await this.adapter.save(storageKey, record as unknown as Json);
      }
      return true;
    });
  }

  /** Deletes the entire memory record for `id` under its exclusive lock. */
  async clear(id: string): Promise<void> {
    const validId = validateMemoryId(id);
    const storageKey = toStorageKey(validId);
    await this.adapter.exclusive(storageKey, () => this.adapter.delete(storageKey));
  }
}
