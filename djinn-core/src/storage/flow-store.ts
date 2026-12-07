import { DjinnError } from '../core/errors.js';
import type { FlowSession, Json } from '../core/types.js';
import { validateFlowSession, validateId } from '../core/validation.js';
import { StoreAdapter } from './adapter.js';
import { FileStoreAdapter } from './file-store-adapter.js';

/** Domain store for FlowSession persistence, backed by any swappable StoreAdapter. */
export class FlowStore {
  readonly adapter: StoreAdapter;

  constructor(adapter: StoreAdapter = new FileStoreAdapter('.djinn/sessions')) {
    if (!(adapter instanceof StoreAdapter)) {
      throw new DjinnError('INVALID_STORE', 'FlowStore requires a StoreAdapter instance', 400);
    }
    this.adapter = adapter;
  }

  exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    validateId(id);
    return this.adapter.exclusive(id, operation);
  }

  async load(id: string): Promise<FlowSession | null> {
    validateId(id);
    const raw = await this.adapter.load(id);
    if (raw === null) return null;
    validateFlowSession(raw, id);
    return raw;
  }

  async save(session: FlowSession): Promise<void> {
    validateId(session.id);
    validateFlowSession(session, session.id);
    await this.adapter.save(session.id, session as unknown as Json);
  }

  async delete(id: string): Promise<void> {
    validateId(id);
    await this.adapter.delete(id);
  }
}
