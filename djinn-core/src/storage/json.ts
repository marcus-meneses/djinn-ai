import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Session, SessionValidator, StoredSession } from '../core/types.js';
import { SessionStore } from '../core/types.js';
import { DjinnError } from '../core/errors.js';
import { validateId, validateSession } from '../core/validation.js';

// Share locks even when ESM and CommonJS builds coexist in one Node.js process.
const lockKey = Symbol.for('djinn.json-file-store.locks.v1');
const processState = globalThis as typeof globalThis & { [lockKey]?: Map<string, Promise<void>> };
const locks = processState[lockKey] ??= new Map<string, Promise<void>>();

/** Single-process adapter. Use a trusted, private directory, never a shared writable one. */
export class JsonFileStore<TSession extends StoredSession = Session> extends SessionStore<TSession> {
  readonly directory: string;
  private readonly validate: SessionValidator<TSession>;

  constructor(
    directory = '.djinn/sessions',
    validate: SessionValidator<TSession> = validateSession as unknown as SessionValidator<TSession>,
  ) {
    super();
    this.directory = resolve(directory);
    this.validate = validate;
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

  async load(id: string): Promise<TSession | null> {
    validateId(id);
    let raw: string;
    try { raw = await readFile(join(this.directory, `${id}.json`), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    let session: unknown;
    try { session = JSON.parse(raw); }
    catch { throw new DjinnError('CORRUPT_SESSION', 'Session is not valid JSON', 409, id); }
    this.validate(session, id);
    return session;
  }

  async save(session: TSession): Promise<void> {
    validateId(session.id);
    this.validate(session, session.id);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = join(this.directory, `.${session.id}.${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(session)); await file.sync(); }
      finally { await file.close(); }
      await rename(temporary, join(this.directory, `${session.id}.json`));
      // Persist the rename as well as the file contents on supporting filesystems.
      const directory = await open(this.directory, 'r');
      try { await directory.sync(); }
      finally { await directory.close(); }
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
}
