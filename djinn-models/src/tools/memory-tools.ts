import { DjinnError, MemoryStore, type Json } from '@djinn-ai/core';
import { CodeTool } from './code-tool.js';
import { Toolbox } from './toolbox.js';

export interface MemoryToolsOptions {
  /**
   * Optional pinned memory ID (e.g., userId). When set, `id` is hidden from the LLM tool schemas
   * so the agent can only access this ID's memory. When omitted, `id` is required on every tool call.
   */
  id?: string;
  /** Optional allowlist of permitted memory IDs when `id` is not pinned. */
  allowedIds?: readonly string[];
  /** Optional prefix for registered tool names (e.g., `"org_"` -> `"org_remember"`). */
  prefix?: string;
}

/**
 * Builds a Toolbox exposing `MemoryStore` operations (`remember`, `recall`, `search_memory`, `forget`)
 * as Ajv-validated CodeTools for use in `Agent` or `model.act()`.
 * Scope with `.enable()` / `.disable()` (e.g., `.enable(['recall', 'search_memory'])` for read-only access).
 */
export function memoryTools(store: MemoryStore, options: MemoryToolsOptions = {}): Toolbox {
  if (!(store instanceof MemoryStore)) {
    throw new DjinnError('INVALID_STORE', 'memoryTools requires a MemoryStore instance', 400);
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new DjinnError('INVALID_TOOL', 'memoryTools options must be an object', 400);
  }

  const pinnedId = options.id !== undefined ? options.id.trim() : undefined;
  if (options.id !== undefined && !pinnedId) {
    throw new DjinnError('INVALID_MEMORY_ID', 'Pinned memory id must be a nonempty string', 400);
  }

  let allowedSet: Set<string> | undefined;
  if (options.allowedIds !== undefined) {
    if (!Array.isArray(options.allowedIds) || options.allowedIds.length === 0) {
      throw new DjinnError('INVALID_TOOL', 'memoryTools allowedIds must be a nonempty array of strings', 400);
    }
    allowedSet = new Set(options.allowedIds.map(v => {
      if (typeof v !== 'string' || !v.trim()) {
        throw new DjinnError('INVALID_MEMORY_ID', 'Each allowedId must be a nonempty string', 400);
      }
      return v.trim();
    }));
  }

  const prefix = options.prefix ? options.prefix.trim() : '';
  const nameOf = (base: string): string => `${prefix}${base}`;

  const resolveId = (args: Record<string, Json>): string => {
    if (pinnedId !== undefined) return pinnedId;
    const raw = args.id;
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new DjinnError('INVALID_MEMORY_ID', 'A nonempty memory id is required', 400);
    }
    const target = raw.trim();
    if (allowedSet && !allowedSet.has(target)) {
      throw new DjinnError('MEMORY_ACCESS_DENIED', `Memory id "${target}" is not permitted`, 403);
    }
    return target;
  };

  const idProp = pinnedId === undefined
    ? { id: { type: 'string', minLength: 1, description: 'Target memory identifier (e.g. user, org, or entity ID).' } }
    : {};
  const idReq = pinnedId === undefined ? ['id'] : [];

  const rememberTool = new CodeTool({
    name: nameOf('remember'),
    description: 'Save or update a tagged key-value fact in durable memory.',
    inputSchema: {
      type: 'object',
      properties: {
        ...idProp,
        key: { type: 'string', minLength: 1, description: 'Short unique key for the fact (e.g. "preferred_currency").' },
        value: { description: 'JSON value to store (string, number, boolean, array, or object).' },
        tags: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Optional tags for grouping and filtering.' },
      },
      required: [...idReq, 'key', 'value'],
      additionalProperties: false,
    },
    handler: async args => {
      const id = resolveId(args);
      const key = String(args.key);
      const value = args.value as Json;
      const tags = Array.isArray(args.tags) ? args.tags.map(String) : undefined;
      const entry = await store.set(id, key, value, tags);
      return entry as unknown as Json;
    },
  });

  const recallTool = new CodeTool({
    name: nameOf('recall'),
    description: 'Recall stored memory by key, by tag, or all entries for the target ID.',
    inputSchema: {
      type: 'object',
      properties: {
        ...idProp,
        key: { type: 'string', minLength: 1, description: 'Optional specific key to fetch.' },
        tag: { type: 'string', minLength: 1, description: 'Optional tag to filter entries by.' },
      },
      required: [...idReq],
      additionalProperties: false,
    },
    handler: async args => {
      const id = resolveId(args);
      if (typeof args.key === 'string' && args.key.trim()) {
        const entry = await store.get(id, args.key);
        return (entry ? { found: true, entry } : { found: false, entry: null }) as unknown as Json;
      }
      if (typeof args.tag === 'string' && args.tag.trim()) {
        const entries = await store.getByTag(id, args.tag);
        return { entries } as unknown as Json;
      }
      const entries = await store.getAll(id);
      return { entries } as unknown as Json;
    },
  });

  const searchTool = new CodeTool({
    name: nameOf('search_memory'),
    description: 'Search stored memory values by case-insensitive term, optionally filtered by tag.',
    inputSchema: {
      type: 'object',
      properties: {
        ...idProp,
        term: { type: 'string', minLength: 1, description: 'Search term to match against stored values.' },
        tag: { type: 'string', minLength: 1, description: 'Optional tag filter.' },
      },
      required: [...idReq, 'term'],
      additionalProperties: false,
    },
    handler: async args => {
      const id = resolveId(args);
      const term = String(args.term);
      const tag = typeof args.tag === 'string' && args.tag.trim() ? args.tag : undefined;
      const entries = await store.search(id, term, tag ? { tag } : undefined);
      return { entries } as unknown as Json;
    },
  });

  const forgetTool = new CodeTool({
    name: nameOf('forget'),
    description: 'Delete a stored memory entry by key.',
    inputSchema: {
      type: 'object',
      properties: {
        ...idProp,
        key: { type: 'string', minLength: 1, description: 'Key of the memory entry to remove.' },
      },
      required: [...idReq, 'key'],
      additionalProperties: false,
    },
    handler: async args => {
      const id = resolveId(args);
      const deleted = await store.deleteKey(id, String(args.key));
      return { deleted };
    },
  });

  return new Toolbox([rememberTool, recallTool, searchTool, forgetTool]);
}
