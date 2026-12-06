import {
  assertJson,
  DjinnError,
  JsonFileStore,
  SessionStore,
  validateId,
} from '@djinn-ai/core';
import type { AgentHistoryEntry } from './agent.js';

export interface AgentSession {
  version: 1;
  id: string;
  history: AgentHistoryEntry[];
  updatedAt: string;
}

/** Alias for durable agent session stores (SessionStore<AgentSession>). */
export type AgentStore = SessionStore<AgentSession>;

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
  if (typeof record.updatedAt !== 'string' || !record.updatedAt) {
    throw new DjinnError('CORRUPT_SESSION', 'Agent session updatedAt must be a nonempty string', 409, id);
  }
  try {
    assertJson(record);
  } catch {
    throw new DjinnError('CORRUPT_SESSION', 'Agent session contains non-JSON values', 409, id);
  }
}

/** Single-process JSON file store for durable Agent sessions. */
export class JsonAgentStore extends JsonFileStore<AgentSession> {
  constructor(directory = '.djinn/agent-sessions') {
    super(directory, validateAgentSession);
  }
}
