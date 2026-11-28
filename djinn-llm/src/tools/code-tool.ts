import { assertJson, DjinnError, type Json } from '@djinn-ai/core';
import type { ValidateFunction } from 'ajv';
import { responseContract } from '../model/response.js';
import {
  validateScopeNames,
  type ToolAnnotations,
  type ToolCallOptions,
  type ToolCallResult,
  type ToolDescription,
  type ToolInputSchema,
} from './types.js';

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_TIMEOUT_MS = 30_000;
const ANNOTATION_KEYS = new Set(['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']);

export interface CodeToolContext {
  /** Cooperative AbortSignal combining the tool's timeout and any caller-supplied signal. */
  readonly signal: AbortSignal;
}

export type CodeToolHandler<
  TArgs extends Record<string, Json> = Record<string, Json>,
  TResult extends Json = Json,
> = (args: TArgs, context: CodeToolContext) => TResult | Promise<TResult>;

export interface CodeToolRegistration<
  TArgs extends Record<string, Json> = Record<string, Json>,
  TResult extends Json = Json,
> {
  name: string;
  description: string;
  handler: CodeToolHandler<TArgs, TResult>;
  inputSchema?: ToolInputSchema;
  timeoutMs?: number;
  annotations?: ToolAnnotations;
}

interface StoredCodeTool {
  name: string;
  description: string;
  handler: CodeToolHandler;
  inputSchema: ToolInputSchema;
  validateArgs: ValidateFunction<Record<string, Json>>;
  timeoutMs: number;
  annotations?: ToolAnnotations;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defaultInputSchema(): ToolInputSchema {
  return { type: 'object', properties: {}, required: [] };
}

function validateInputSchema(value: unknown): ToolInputSchema {
  if (value === undefined) return defaultInputSchema();
  if (!isPlainObject(value) || value.type !== 'object') {
    throw new DjinnError('INVALID_TOOL', 'Tool inputSchema must be a JSON Schema object with type "object"', 400);
  }
  assertJson(value);
  return structuredClone(value) as ToolInputSchema;
}

function validateAnnotations(value: unknown): ToolAnnotations | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new DjinnError('INVALID_TOOL', 'Tool annotations must be a plain object of boolean hints', 400);
  }
  const copy: ToolAnnotations = {};
  for (const [key, val] of Object.entries(value)) {
    if (!ANNOTATION_KEYS.has(key) || typeof val !== 'boolean') {
      throw new DjinnError('INVALID_TOOL', `Invalid tool annotation "${key}"`, 400);
    }
    copy[key as keyof ToolAnnotations] = val;
  }
  return Object.keys(copy).length > 0 ? copy : undefined;
}

function problem(code: string, message: string, statusCode: number, retryable: boolean): ToolCallResult {
  return { ok: false, problem: { code, message, statusCode, retryable } };
}

/** Registry and runner for in-process TypeScript/JavaScript tool functions. */
export class CodeTool {
  private readonly tools = new Map<string, StoredCodeTool>();

  private static fromRecords(records: readonly StoredCodeTool[]): CodeTool {
    const instance = new CodeTool();
    for (const record of records) {
      instance.tools.set(record.name, record);
    }
    return instance;
  }

  register<TArgs extends Record<string, Json> = Record<string, Json>, TResult extends Json = Json>(
    tool: CodeToolRegistration<TArgs, TResult>,
  ): this {
    if (!isPlainObject(tool)) {
      throw new DjinnError('INVALID_TOOL', 'Tool registration must be an object', 400);
    }
    if (typeof tool.name !== 'string' || !TOOL_NAME.test(tool.name)) {
      throw new DjinnError('INVALID_TOOL', 'Tool name must be 1-64 characters of letters, digits, "_" or "-"', 400);
    }
    if (this.tools.has(tool.name)) {
      throw new DjinnError('TOOL_EXISTS', `Tool "${tool.name}" is already registered`, 409);
    }
    if (typeof tool.description !== 'string' || !tool.description.trim()) {
      throw new DjinnError('INVALID_TOOL', 'Tool description must be a nonempty string', 400);
    }
    if (typeof tool.handler !== 'function') {
      throw new DjinnError('INVALID_TOOL', 'Tool handler must be a function', 400);
    }
    const inputSchema = validateInputSchema(tool.inputSchema);
    const validateArgs = responseContract<Record<string, Json>>(inputSchema).validate;
    if (tool.timeoutMs !== undefined && (!Number.isSafeInteger(tool.timeoutMs) || tool.timeoutMs <= 0 || tool.timeoutMs > MAX_TIMEOUT_MS)) {
      throw new DjinnError('INVALID_TOOL', 'Tool timeoutMs must be a positive integer up to 2147483647', 400);
    }
    const annotations = validateAnnotations(tool.annotations);

    this.tools.set(tool.name, {
      name: tool.name,
      description: tool.description.trim(),
      handler: tool.handler as unknown as CodeToolHandler,
      inputSchema,
      validateArgs,
      timeoutMs: tool.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(annotations ? { annotations } : {}),
    });
    return this;
  }

  has(name: string): boolean {
    return typeof name === 'string' && this.tools.has(name);
  }

  describe(name: string): ToolDescription {
    if (typeof name !== 'string' || !name) {
      throw new DjinnError('TOOL_NOT_FOUND', 'Tool name must be a nonempty string', 404);
    }
    const tool = this.tools.get(name);
    if (!tool) {
      throw new DjinnError('TOOL_NOT_FOUND', `Unknown tool "${name}"`, 404);
    }
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: structuredClone(tool.inputSchema),
      ...(tool.annotations ? { annotations: structuredClone(tool.annotations) } : {}),
    };
  }

  list(): ToolDescription[] {
    return [...this.tools.values()].map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: structuredClone(tool.inputSchema),
      ...(tool.annotations ? { annotations: structuredClone(tool.annotations) } : {}),
    }));
  }

  enable(names: readonly string[]): CodeTool {
    const allowed = validateScopeNames(name => this.has(name), 'enable', names, 'TOOL_NOT_FOUND');
    const filtered = [...this.tools.values()].filter(record => allowed.has(record.name));
    return CodeTool.fromRecords(filtered);
  }

  disable(names: readonly string[]): CodeTool {
    const blocked = validateScopeNames(name => this.has(name), 'disable', names, 'TOOL_NOT_FOUND');
    const filtered = [...this.tools.values()].filter(record => !blocked.has(record.name));
    return CodeTool.fromRecords(filtered);
  }

  async call(name: string, args: Record<string, Json> = {}, options: ToolCallOptions = {}): Promise<ToolCallResult> {
    if (typeof name !== 'string' || !name) {
      throw new DjinnError('TOOL_NOT_FOUND', 'Tool name must be a nonempty string', 404);
    }
    const tool = this.tools.get(name);
    if (!tool) {
      throw new DjinnError('TOOL_NOT_FOUND', `Unknown tool "${name}"`, 404);
    }
    if (!isPlainObject(args)) {
      throw new DjinnError('INVALID_TOOL_ARGUMENTS', 'Tool arguments must be a plain JSON object', 400);
    }
    assertJson(args);
    if (!tool.validateArgs(args)) {
      throw new DjinnError('INVALID_TOOL_ARGUMENTS', `Arguments did not match inputSchema for tool "${name}"`, 400);
    }

    const callerSignal = options.signal;
    if (callerSignal?.aborted) {
      return problem('TOOL_ABORTED', `Tool "${name}" call was aborted.`, 499, false);
    }
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new DOMException('Tool timed out', 'TimeoutError'));
    }, tool.timeoutMs);
    const signal = callerSignal ? AbortSignal.any([timeoutController.signal, callerSignal]) : timeoutController.signal;

    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    });

    let rawResult: unknown;
    try {
      const work = Promise.resolve().then(() => tool.handler(structuredClone(args), { signal }));
      // Prevent unhandled rejection if abortPromise settles first.
      void work.catch(() => {});
      rawResult = await Promise.race([work, abortPromise]);
    } catch {
      if (callerSignal?.aborted) return problem('TOOL_ABORTED', `Tool "${name}" call was aborted.`, 499, false);
      if (timeoutController.signal.aborted) return problem('TOOL_TIMEOUT', `Tool "${name}" timed out.`, 504, true);
      return problem('TOOL_EXECUTION_FAILED', `Tool "${name}" threw an execution error.`, 502, false);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }

    const value = rawResult === undefined ? null : rawResult;
    try {
      assertJson(value);
    } catch {
      return problem('TOOL_RESPONSE_INVALID', `Tool "${name}" returned non-JSON data.`, 502, false);
    }
    return { ok: true, value: structuredClone(value) as Json };
  }
}
