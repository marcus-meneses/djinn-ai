import { spawn } from 'node:child_process';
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
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const ANNOTATION_KEYS = new Set(['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']);

export interface LocalToolRegistration {
  name: string;
  description: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  inputSchema?: ToolInputSchema;
  timeoutMs?: number;
  annotations?: ToolAnnotations;
}

interface StoredStdioTool {
  name: string;
  description: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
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

/** Registry and stdio process caller for local tool definitions. */
export class LocalTool {
  private readonly tools = new Map<string, StoredStdioTool>();

  private static fromRecords(records: readonly StoredStdioTool[]): LocalTool {
    const instance = new LocalTool();
    for (const record of records) {
      instance.tools.set(record.name, record);
    }
    return instance;
  }

  register(tool: LocalToolRegistration): this {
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
    if (typeof tool.command !== 'string' || !tool.command.trim()) {
      throw new DjinnError('INVALID_TOOL', 'Tool command must be a nonempty string', 400);
    }
    const args = validateArgs(tool.args);
    const env = validateEnv(tool.env);
    if (tool.cwd !== undefined && (typeof tool.cwd !== 'string' || !tool.cwd.trim())) {
      throw new DjinnError('INVALID_TOOL', 'Tool cwd must be a nonempty string', 400);
    }
    const inputSchema = validateInputSchema(tool.inputSchema);
    const validateArgsFn = responseContract<Record<string, Json>>(inputSchema).validate;
    if (tool.timeoutMs !== undefined && (!Number.isSafeInteger(tool.timeoutMs) || tool.timeoutMs <= 0 || tool.timeoutMs > MAX_TIMEOUT_MS)) {
      throw new DjinnError('INVALID_TOOL', 'Tool timeoutMs must be a positive integer up to 2147483647', 400);
    }
    const annotations = validateAnnotations(tool.annotations);

    this.tools.set(tool.name, {
      name: tool.name,
      description: tool.description.trim(),
      command: tool.command.trim(),
      args,
      ...(env ? { env } : {}),
      ...(tool.cwd !== undefined ? { cwd: tool.cwd.trim() } : {}),
      inputSchema,
      validateArgs: validateArgsFn,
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

  enable(names: readonly string[]): LocalTool {
    const allowed = validateScopeNames(name => this.has(name), 'enable', names, 'TOOL_NOT_FOUND');
    const filtered = [...this.tools.values()].filter(record => allowed.has(record.name));
    return LocalTool.fromRecords(filtered);
  }

  disable(names: readonly string[]): LocalTool {
    const blocked = validateScopeNames(name => this.has(name), 'disable', names, 'TOOL_NOT_FOUND');
    const filtered = [...this.tools.values()].filter(record => !blocked.has(record.name));
    return LocalTool.fromRecords(filtered);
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
    const timeoutSignal = AbortSignal.timeout(tool.timeoutMs);
    const signal = callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;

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
        child = spawn(tool.command, tool.args, {
          ...(tool.cwd ? { cwd: tool.cwd } : {}),
          env: tool.env ? { ...process.env, ...tool.env } : process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          signal,
        });
      } catch {
        finish(problem('TOOL_SPAWN_ERROR', `Failed to start tool "${name}".`, 502, false));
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
        if (callerSignal?.aborted) finish(problem('TOOL_ABORTED', `Tool "${name}" call was aborted.`, 499, false));
        else if (timeoutSignal.aborted) finish(problem('TOOL_TIMEOUT', `Tool "${name}" timed out.`, 504, true));
        else finish(problem('TOOL_SPAWN_ERROR', `Failed to start tool "${name}".`, 502, false));
      });

      child.on('close', (code, termSignal) => {
        if (overflow) {
          finish(problem('TOOL_OUTPUT_TOO_LARGE', `Tool "${name}" output exceeded the maximum allowed size.`, 502, false));
          return;
        }
        if (callerSignal?.aborted) {
          finish(problem('TOOL_ABORTED', `Tool "${name}" call was aborted.`, 499, false));
          return;
        }
        if (timeoutSignal.aborted) {
          finish(problem('TOOL_TIMEOUT', `Tool "${name}" timed out.`, 504, true));
          return;
        }
        if (code !== 0 || termSignal !== null) {
          finish(problem('TOOL_EXECUTION_FAILED', `Tool "${name}" exited abnormally.`, 502, false));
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
}
