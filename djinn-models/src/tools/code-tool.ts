import { randomUUID } from 'node:crypto';
import { assertJson, DjinnError, getLocals, getSignal, runWithScope, type Json } from '@djinn-ai/core';
import type { ValidateFunction } from 'ajv';
import { responseContract } from '../model/response.js';
import { BaseTool, type ToolAsyncCompleteHandler } from './base-tool.js';
import type {
  ToolAnnotations,
  ToolCallOptions,
  ToolCallResult,
  ToolDescription,
  ToolInputSchema,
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

export interface CodeToolOptions<
  TArgs extends Record<string, Json> = Record<string, Json>,
  TResult extends Json = Json,
> {
  name: string;
  description: string;
  /** Execution handler; optional when `suspend: true`. */
  handler?: CodeToolHandler<TArgs, TResult>;
  inputSchema?: ToolInputSchema;
  timeoutMs?: number;
  annotations?: ToolAnnotations;
  /** When true, calling this tool inside an Agent suspends the loop instead of executing a handler. Defaults to false. */
  suspend?: boolean;
  /** When true, validates args synchronously, detaches execution into an unlinked RunScope, returns `{ status: 'dispatched', jobId }` immediately, and invokes `onComplete` when finished. Requires `onComplete` and cannot be combined with `suspend: true`. */
  async?: boolean;
  /** Completion callback invoked when an `async: true` tool finishes (required when `async: true`). */
  onComplete?: ToolAsyncCompleteHandler;
}

/** @deprecated Use CodeToolOptions instead. */
export type CodeToolRegistration<
  TArgs extends Record<string, Json> = Record<string, Json>,
  TResult extends Json = Json,
> = CodeToolOptions<TArgs, TResult>;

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

/** Single in-process TypeScript/JavaScript tool with Ajv argument validation, timeout, and AbortSignal support. */
export class CodeTool<
  TArgs extends Record<string, Json> = Record<string, Json>,
  TResult extends Json = Json,
> extends BaseTool {
  readonly name: string;
  readonly description: string;
  override readonly suspend: boolean;
  override readonly async: boolean;
  private readonly handler: CodeToolHandler;
  private readonly onComplete: ToolAsyncCompleteHandler | undefined;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly schema: ToolInputSchema;
  private readonly validateArgs: ValidateFunction<Record<string, Json>>;
  private readonly timeoutMs: number;
  private readonly toolAnnotations?: ToolAnnotations;

  constructor(options: CodeToolOptions<TArgs, TResult>) {
    super();
    if (!isPlainObject(options)) {
      throw new DjinnError('INVALID_TOOL', 'CodeTool options must be an object', 400);
    }
    if (typeof options.name !== 'string' || !TOOL_NAME.test(options.name)) {
      throw new DjinnError('INVALID_TOOL', 'Tool name must be 1-64 characters of letters, digits, "_" or "-"', 400);
    }
    if (typeof options.description !== 'string' || !options.description.trim()) {
      throw new DjinnError('INVALID_TOOL', 'Tool description must be a nonempty string', 400);
    }
    if (options.suspend !== undefined && typeof options.suspend !== 'boolean') {
      throw new DjinnError('INVALID_TOOL', 'Tool suspend must be a boolean', 400);
    }
    const suspend = options.suspend === true;
    if (options.async !== undefined && typeof options.async !== 'boolean') {
      throw new DjinnError('INVALID_TOOL', 'Tool async must be a boolean', 400);
    }
    const isAsync = options.async === true;
    if (suspend && isAsync) {
      throw new DjinnError('INVALID_TOOL', 'Tool cannot set both suspend: true and async: true', 400);
    }
    if (options.onComplete !== undefined && typeof options.onComplete !== 'function') {
      throw new DjinnError('INVALID_TOOL', 'Tool onComplete must be a function', 400);
    }
    if (isAsync && typeof options.onComplete !== 'function') {
      throw new DjinnError('INVALID_TOOL', 'Tool with async: true requires an onComplete callback', 400);
    }
    if (options.handler !== undefined && typeof options.handler !== 'function') {
      throw new DjinnError('INVALID_TOOL', 'Tool handler must be a function', 400);
    }
    if (!suspend && typeof options.handler !== 'function') {
      throw new DjinnError('INVALID_TOOL', 'Tool handler must be a function', 400);
    }
    const inputSchema = validateInputSchema(options.inputSchema);
    const validateArgs = responseContract<Record<string, Json>>(inputSchema).validate;
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_TIMEOUT_MS)
    ) {
      throw new DjinnError('INVALID_TOOL', 'Tool timeoutMs must be a positive integer up to 2147483647', 400);
    }
    const annotations = validateAnnotations(options.annotations);

    this.name = options.name;
    this.description = options.description.trim();
    this.suspend = suspend;
    this.async = isAsync;
    this.handler = (options.handler ?? (() => null)) as unknown as CodeToolHandler;
    this.onComplete = options.onComplete;
    this.schema = inputSchema;
    this.validateArgs = validateArgs;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (annotations) {
      this.toolAnnotations = annotations;
    }
  }

  get inputSchema(): ToolInputSchema {
    return structuredClone(this.schema);
  }

  get annotations(): ToolAnnotations | undefined {
    return this.toolAnnotations ? structuredClone(this.toolAnnotations) : undefined;
  }

  describe(): ToolDescription {
    return {
      name: this.name,
      description: this.description,
      inputSchema: structuredClone(this.schema),
      ...(this.toolAnnotations ? { annotations: structuredClone(this.toolAnnotations) } : {}),
    };
  }

  override async drain(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  async call(args: Record<string, Json> = {}, options: ToolCallOptions = {}): Promise<ToolCallResult> {
    if (!isPlainObject(args)) {
      throw new DjinnError('INVALID_TOOL_ARGUMENTS', 'Tool arguments must be a plain JSON object', 400);
    }
    assertJson(args);
    if (!this.validateArgs(args)) {
      throw new DjinnError('INVALID_TOOL_ARGUMENTS', `Arguments did not match inputSchema for tool "${this.name}"`, 400);
    }

    const execute = async (callerSignal: AbortSignal): Promise<ToolCallResult> => {
      if (callerSignal.aborted) {
        return problem('TOOL_ABORTED', `Tool "${this.name}" call was aborted.`, 499, false);
      }
      const timeoutController = new AbortController();
      const timer = setTimeout(() => {
        timeoutController.abort(new DOMException('Tool timed out', 'TimeoutError'));
      }, this.timeoutMs);
      const signal = AbortSignal.any([timeoutController.signal, callerSignal]);

      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
      });

      let rawResult: unknown;
      try {
        const work = Promise.resolve().then(() => this.handler(structuredClone(args), { signal }));
        // Prevent unhandled rejection if abortPromise settles first.
        void work.catch(() => {});
        rawResult = await Promise.race([work, abortPromise]);
      } catch {
        if (callerSignal.aborted) return problem('TOOL_ABORTED', `Tool "${this.name}" call was aborted.`, 499, false);
        if (timeoutController.signal.aborted) return problem('TOOL_TIMEOUT', `Tool "${this.name}" timed out.`, 504, true);
        return problem('TOOL_EXECUTION_FAILED', `Tool "${this.name}" threw an execution error.`, 502, false);
      } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
      const value = rawResult === undefined ? null : rawResult;
      try {
        assertJson(value);
      } catch {
        return problem('TOOL_RESPONSE_INVALID', `Tool "${this.name}" returned non-JSON data.`, 502, false);
      }
      return { ok: true, value: structuredClone(value) as Json };
    };

    if (this.async) {
      const jobId = randomUUID();
      const clonedArgs = structuredClone(args) as Record<string, Json>;
      const mergedLocals = { ...getLocals(), ...(options.locals ?? {}) };
      const detached = runWithScope(
        { inheritSignal: false, inheritLocals: false, locals: mergedLocals, timeoutMs: this.timeoutMs },
        async ({ signal }) => {
          const result = await execute(signal);
          try {
            await this.onComplete?.(result, { jobId, args: clonedArgs });
          } catch {
            // Isolate observer errors so detached tool calls never cause unhandled rejections.
          }
        },
      );
      this.inFlight.add(detached);
      detached.finally(() => {
        this.inFlight.delete(detached);
      });
      return { ok: true, value: { status: 'dispatched', jobId } };
    }

    if (options.signal !== undefined || options.locals !== undefined) {
      return runWithScope({ signal: options.signal, locals: options.locals }, ({ signal }) => execute(signal));
    }
    return execute(getSignal());
  }
}
