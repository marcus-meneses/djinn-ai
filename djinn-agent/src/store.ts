import {
  assertJson,
  DjinnError,
  RamStoreAdapter,
  StoreAdapter,
  validateId,
  type Json,
} from '@djinn-ai/core';
import type { AgentHistoryEntry } from './agent.js';

export interface AgentSession {
  version: 1;
  id: string;
  history: AgentHistoryEntry[];
  updatedAt: string;
}

export function validateAgentSession(value: unknown, id: string): asserts value is AgentSession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DjinnError('CORRUPT_SESSION', 'Agent session snapshot must be an object', 409, id);
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) {
    throw new DjinnError('UNSUPPORTED_VERSION', 'Unsupported agent session version', 409, id);
  }
  if (typeof record.id !== 'string' || record.id !== id) {
    throw new DjinnError('CORRUPT_SESSION', 'Agent session identifier mismatch', 409, id);
  }
  validateId(record.id);
  if (!Array.isArray(record.history)) {
    throw new DjinnError('CORRUPT_SESSION', 'Agent session history must be an array', 409, id);
  }
  for (let i = 0; i < record.history.length; i++) {
    const entry = record.history[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DjinnError('CORRUPT_SESSION', `Agent session history entry at index ${i} must be an object`, 409, id);
    }
    const e = entry as Record<string, unknown>;
    if (e.agent !== undefined && (typeof e.agent !== 'string' || !e.agent.trim())) {
      throw new DjinnError('CORRUPT_SESSION', `Agent session history entry at index ${i} has an invalid agent id`, 409, id);
    }
    if (e.role === 'handoff') {
      if (typeof e.from !== 'string' || !e.from.trim() || typeof e.brief !== 'string' || !e.brief.trim()) {
        throw new DjinnError('CORRUPT_SESSION', `Handoff history entry at index ${i} must include nonempty from and brief`, 409, id);
      }
    }
    if (e.role === 'tool_batch') {
      if (!Array.isArray(e.calls) || e.calls.length === 0) {
        throw new DjinnError('CORRUPT_SESSION', `Tool batch history entry at index ${i} must include a non-empty calls array`, 409, id);
      }
      for (let j = 0; j < e.calls.length; j++) {
        const item = e.calls[j];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new DjinnError('CORRUPT_SESSION', `Tool batch item ${j} at index ${i} must be an object`, 409, id);
        }
        const rec = item as Record<string, unknown>;
        if (typeof rec.tool !== 'string' || !rec.tool.trim() || !rec.args || typeof rec.args !== 'object' || Array.isArray(rec.args) || typeof rec.ok !== 'boolean') {
          throw new DjinnError('CORRUPT_SESSION', `Tool batch item ${j} at index ${i} has invalid tool, args, or ok`, 409, id);
        }
      }
    }
  }
  if (typeof record.updatedAt !== 'string' || !record.updatedAt) {
    throw new DjinnError('CORRUPT_SESSION', 'Agent session updatedAt must be a nonempty string', 409, id);
  }
  try {
    assertJson(record);
  } catch {
    throw new DjinnError('CORRUPT_SESSION', 'Agent session contains non-JSON values', 409, id);
  }
}

/** Domain store for AgentSession persistence, backed by any swappable StoreAdapter. */
export class AgentStore {
  readonly adapter: StoreAdapter;

  constructor(adapter: StoreAdapter = new RamStoreAdapter()) {
    if (!(adapter instanceof StoreAdapter)) {
      throw new DjinnError('INVALID_STORE', 'AgentStore requires a StoreAdapter instance', 400);
    }
    this.adapter = adapter;
  }

  exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
    validateId(id);
    return this.adapter.exclusive(id, operation);
  }

  async load(id: string): Promise<AgentSession | null> {
    validateId(id);
    const raw = await this.adapter.load(id);
    if (raw === null) return null;
    validateAgentSession(raw, id);
    return raw;
  }

  async save(session: AgentSession): Promise<void> {
    validateId(session.id);
    validateAgentSession(session, session.id);
    await this.adapter.save(session.id, session as unknown as Json);
  }

  async delete(id: string): Promise<void> {
    validateId(id);
    await this.adapter.delete(id);
  }
}
