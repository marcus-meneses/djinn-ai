import type { Json } from '../core/types.js';
import { assertJson, validateId } from '../core/validation.js';
import { StoreAdapter } from './adapter.js';

/**
 * In-memory implementation of StoreAdapter.
 * Stores serialized JSON snapshots for mutation isolation and enforces per-ID exclusive locking.
 * Ideal for unit tests, ephemeral sessions, and serverless/stateless prototypes.
 */
export class MemoryStoreAdapter extends StoreAdapter {
  readonly #records = new Map<string, string>();
  readonly #locks = new Map<string, Promise<void>>();

  async exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    validateId(id);
    const previous = this.#locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(done => { release = done; });
    this.#locks.set(id, current);
    await previous;
    try { return await operation(); }
    finally { release(); if (this.#locks.get(id) === current) this.#locks.delete(id); }
  }

  async load(id: string): Promise<Json | null> {
    validateId(id);
    const raw = this.#records.get(id);
    return raw === undefined ? null : JSON.parse(raw) as Json;
  }

  async save(id: string, record: Json): Promise<void> {
    validateId(id);
    assertJson(record);
    this.#records.set(id, JSON.stringify(record));
  }

  async delete(id: string): Promise<void> {
    validateId(id);
    this.#records.delete(id);
  }

  get size(): number {
    return this.#records.size;
  }

  clear(): void {
    this.#records.clear();
  }
}
