import { DjinnError, type InteractionProblem, type Json } from '@djinn-ai/core';

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolInputSchema {
  type: 'object';
  [key: string]: Json;
}

export interface ToolDescription {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  annotations?: ToolAnnotations;
}

export interface ToolCallOptions {
  /** Optional AbortSignal to cancel an in-flight tool call externally. */
  signal?: AbortSignal;
  /** Optional transient per-call caller locals (shallow-merged into the enclosing RunScope). */
  locals?: Record<string, unknown>;
}

export type ToolCallResult<T extends Json = Json> =
  | { ok: true; value: T }
  | { ok: false; problem: InteractionProblem };

export function validateScopeNames(
  has: (name: string) => boolean,
  mode: 'enable' | 'disable',
  names: readonly string[],
  notFoundCode: string,
): Set<string> {
  if (!Array.isArray(names)) {
    throw new DjinnError('INVALID_TOOL_SCOPE', `${mode}() requires an array of tool names`, 400);
  }
  if (mode === 'enable' && names.length === 0) {
    throw new DjinnError('INVALID_TOOL_SCOPE', 'enable() requires at least one tool name', 400);
  }
  const set = new Set<string>();
  for (const name of names) {
    if (typeof name !== 'string' || !name.trim()) {
      throw new DjinnError('INVALID_TOOL_SCOPE', `Tool names passed to ${mode}() must be nonempty strings`, 400);
    }
    if (!has(name)) {
      throw new DjinnError(notFoundCode, `Unknown tool "${name}"`, 404);
    }
    set.add(name);
  }
  return set;
}
