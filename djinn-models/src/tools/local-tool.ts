import { spawn } from 'node:child_process';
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
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const ANNOTATION_KEYS = new Set(['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']);

export interface LocalToolOptions {
  name: string;
  description: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  inputSchema?: ToolInputSchema;
  timeoutMs?: number;
  annotations?: ToolAnnotations;
  /** When true, calling this tool inside an Agent suspends the loop instead of spawning the process. Defaults to false. */
  suspend?: boolean;
  /** When true, validates args synchronously, spawns the process detached from caller AbortSignal, returns `{ status: 'dispatched', jobId }` immediately, and invokes `onComplete` when finished. Requires `onComplete` and cannot be combined with `suspend: true`. */
  async?: boolean;
  /** Completion callback invoked when an `async: true` tool finishes (required when `async: true`). */
  onComplete?: ToolAsyncCompleteHandler;
}

/** @deprecated Use LocalToolOptions instead. */
export type LocalToolRegistration = LocalToolOptions;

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

function validateArgs(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new DjinnError('INVALID_TOOL', 'Tool args must be an array of strings', 400);
  }
  return [...value];
}

function validateEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new DjinnError('INVALID_TOOL', 'Tool env must be a plain object of string values', 400);
  }
  const copy: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (!key.trim() || typeof val !== 'string') {
      throw new DjinnError('INVALID_TOOL', 'Tool env entries must have nonempty string keys and string values', 400);
    }
    copy[key] = val;
  }
  return Object.keys(copy).length > 0 ? copy : undefined;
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

/** Single local stdio executable tool with Ajv argument validation, timeout, and AbortSignal support. */
export class LocalTool extends BaseTool {
  readonly name: string;
  readonly description: string;
  override readonly suspend: boolean;
  override readonly async: boolean;
  private readonly command: string;
  private readonly args: string[];
  private readonly env?: Record<string, string>;
  private readonly cwd?: string;
  private readonly onComplete: ToolAsyncCompleteHandler | undefined;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly schema: ToolInputSchema;
  private readonly validateArgs: ValidateFunction<Record<string, Json>>;
  private readonly timeoutMs: number;
  private readonly toolAnnotations?: ToolAnnotations;

  constructor(options: LocalToolOptions) {
    super();
    if (!isPlainObject(options)) {
      throw new DjinnError('INVALID_TOOL', 'LocalTool options must be an object', 400);
    }
    if (typeof options.name !== 'string' || !TOOL_NAME.test(options.name)) {
      throw new DjinnError('INVALID_TOOL', 'Tool name must be 1-64 characters of letters, digits, "_" or "-"', 400);
    }
    if (typeof options.description !== 'string' || !options.description.trim()) {
      throw new DjinnError('INVALID_TOOL', 'Tool description must be a nonempty string', 400);
    }
    if (typeof options.command !== 'string' || !options.command.trim()) {
      throw new DjinnError('INVALID_TOOL', 'Tool command must be a nonempty string', 400);
    }
    const args = validateArgs(options.args);
    const env = validateEnv(options.env);
    if (options.cwd !== undefined && (typeof options.cwd !== 'string' || !options.cwd.trim())) {
      throw new DjinnError('INVALID_TOOL', 'Tool cwd must be a nonempty string', 400);
    }
    const inputSchema = validateInputSchema(options.inputSchema);
    const validateArgsFn = responseContract<Record<string, Json>>(inputSchema).validate;
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_TIMEOUT_MS)
    ) {
      throw new DjinnError('INVALID_TOOL', 'Tool timeoutMs must be a positive integer up to 2147483647', 400);
    }
    if (options.suspend !== undefined && typeof options.suspend !== 'boolean') {
      throw new DjinnError('INVALID_TOOL', 'Tool suspend must be a boolean', 400);
    }
    if (options.async !== undefined && typeof options.async !== 'boolean') {
      throw new DjinnError('INVALID_TOOL', 'Tool async must be a boolean', 400);
    }
    const suspend = options.suspend === true;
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
    const annotations = validateAnnotations(options.annotations);

    this.name = options.name;
    this.description = options.description.trim();
    this.suspend = suspend;
    this.async = isAsync;
    this.onComplete = options.onComplete;
    this.command = options.command.trim();
    this.args = args;
    if (env) this.env = env;
    if (options.cwd !== undefined) this.cwd = options.cwd.trim();
    this.schema = inputSchema;
    this.validateArgs = validateArgsFn;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (annotations) this.toolAnnotations = annotations;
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

  private runProcess(args: Record<string, Json>, callerSignal: AbortSignal): Promise<ToolCallResult> {
    if (callerSignal.aborted) {
      return Promise.resolve(problem('TOOL_ABORTED', `Tool "${this.name}" call was aborted.`, 499, false));
    }
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = AbortSignal.any([timeoutSignal, callerSignal]);

    return new Promise<ToolCallResult>(resolve => {
      let settled = false;
      let stdoutBytes = 0;
      let overflow = false;
      const chunks: Buffer[] = [];

      const finish = (result: ToolCallResult): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      let child;
      try {
        child = spawn(this.command, this.args, {
          ...(this.cwd ? { cwd: this.cwd } : {}),
          env: this.env ? { ...process.env, ...this.env } : process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          signal,
        });
      } catch {
        finish(problem('TOOL_SPAWN_ERROR', `Failed to start tool "${this.name}".`, 502, false));
        return;
      }

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          overflow = true;
          child.kill('SIGKILL');
          return;
        }
        chunks.push(chunk);
      });
      // Drain stderr without retaining unbounded memory or leaking raw output.
      child.stderr.resume();

      child.on('error', () => {
        if (callerSignal?.aborted) finish(problem('TOOL_ABORTED', `Tool "${this.name}" call was aborted.`, 499, false));
        else if (timeoutSignal.aborted) finish(problem('TOOL_TIMEOUT', `Tool "${this.name}" timed out.`, 504, true));
        else finish(problem('TOOL_SPAWN_ERROR', `Failed to start tool "${this.name}".`, 502, false));
      });

      child.on('close', (code, termSignal) => {
        if (overflow) {
          finish(problem('TOOL_OUTPUT_TOO_LARGE', `Tool "${this.name}" output exceeded the maximum allowed size.`, 502, false));
          return;
        }
        if (callerSignal?.aborted) {
          finish(problem('TOOL_ABORTED', `Tool "${this.name}" call was aborted.`, 499, false));
          return;
        }
        if (timeoutSignal.aborted) {
          finish(problem('TOOL_TIMEOUT', `Tool "${this.name}" timed out.`, 504, true));
          return;
        }
        if (code !== 0 || termSignal !== null) {
          finish(problem('TOOL_EXECUTION_FAILED', `Tool "${this.name}" exited abnormally.`, 502, false));
          return;
        }

        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          finish({ ok: true, value: null });
          return;
        }
        try {
          const parsed = JSON.parse(raw) as unknown;
          assertJson(parsed);
          finish({ ok: true, value: structuredClone(parsed) as Json });
        } catch {
          finish({ ok: true, value: raw });
        }
      });

      child.stdin.on('error', () => {});
      child.stdin.end(`${JSON.stringify(args)}\n`);
    });
  }

  async call(args: Record<string, Json> = {}, options: ToolCallOptions = {}): Promise<ToolCallResult> {
    if (!isPlainObject(args)) {
      throw new DjinnError('INVALID_TOOL_ARGUMENTS', 'Tool arguments must be a plain JSON object', 400);
    }
    assertJson(args);
    if (!this.validateArgs(args)) {
      throw new DjinnError('INVALID_TOOL_ARGUMENTS', `Arguments did not match inputSchema for tool "${this.name}"`, 400);
    }

    if (this.async) {
      const jobId = randomUUID();
      const clonedArgs = structuredClone(args) as Record<string, Json>;
      const mergedLocals = { ...getLocals(), ...(options.locals ?? {}) };
      const detached = runWithScope(
        { inheritSignal: false, inheritLocals: false, locals: mergedLocals, timeoutMs: this.timeoutMs },
        async ({ signal }) => {
          const result = await this.runProcess(clonedArgs, signal);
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

    const scopeSignal = getSignal();
    const callerSignal = options.signal ? AbortSignal.any([scopeSignal, options.signal]) : scopeSignal;
    return this.runProcess(args, callerSignal);
  }
}
