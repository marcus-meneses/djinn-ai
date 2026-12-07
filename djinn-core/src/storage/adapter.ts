import type { Json } from '../core/types.js';

/**
 * Schema-agnostic storage adapter port shared by FlowStore and AgentStore.
 *
 * `exclusive` must span the entire callback and exclude concurrent operations on the same `id`.
 * `save` must replace the entire JSON record atomically. Neither implies external side-effect atomicity.
 */
export abstract class StoreAdapter {
  abstract exclusive<T>(id: string, operation: () => Promise<T>): Promise<T>;
  abstract load(id: string): Promise<Json | null>;
  abstract save(id: string, record: Json): Promise<void>;
  abstract delete(id: string): Promise<void>;
}
