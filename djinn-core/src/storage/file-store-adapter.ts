import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Json } from '../core/types.js';
import { DjinnError } from '../core/errors.js';
import { assertJson, validateId } from '../core/validation.js';
import { StoreAdapter } from './adapter.js';

// Share locks even when ESM and CommonJS builds coexist in one Node.js process.
const lockKey = Symbol.for('djinn.file-store-adapter.locks.v1');
const processState = globalThis as typeof globalThis & { [lockKey]?: Map<string, Promise<void>> };
const locks = processState[lockKey] ??= new Map<string, Promise<void>>();

/**
 * Single-process JSON file implementation of StoreAdapter.
 * Use a trusted, private directory, never a shared writable one.
 * Switchable with distributed adapters (e.g. RedisStoreAdapter, PostgresStoreAdapter).
 */
export class FileStoreAdapter extends StoreAdapter {
  readonly directory: string;

  constructor(directory = '.djinn/sessions') {
    super();
    this.directory = resolve(directory);
  }

  async exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    validateId(id);
    const key = join(this.directory, id);
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(done => { release = done; });
    locks.set(key, current);
    await previous;
    try { return await operation(); }
    finally { release(); if (locks.get(key) === current) locks.delete(key); }
  }

  async load(id: string): Promise<Json | null> {
    validateId(id);
    let raw: string;
    try { raw = await readFile(join(this.directory, `${id}.json`), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { throw new DjinnError('CORRUPT_SESSION', 'Session is not valid JSON', 409, id); }
    try { assertJson(parsed); }
    catch { throw new DjinnError('CORRUPT_SESSION', 'Session contains non-JSON values', 409, id); }
    return parsed as Json;
  }

  async save(id: string, record: Json): Promise<void> {
    validateId(id);
    assertJson(record);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `.${id}.${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(record)); await file.sync(); }
      finally { await file.close(); }
      await rename(temporary, join(this.directory, `${id}.json`));
      // Persist the rename as well as the file contents on supporting filesystems.
      const directory = await open(this.directory, 'r');
      try { await directory.sync(); }
      finally { await directory.close(); }
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  async delete(id: string): Promise<void> {
    validateId(id);
    await unlink(join(this.directory, `${id}.json`)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
}
