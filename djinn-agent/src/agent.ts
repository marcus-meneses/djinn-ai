import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  assertJson,
  DjinnError,
  EventStream,
  InteractionStore,
  validateId,
  type InteractionProblem,
  type Json,
  type ModelUsage,
  type StreamEventByType,
  type StreamEventType,
  type StreamHandler,
} from '@djinn-ai/core';
import { CodeTool, LlmModel, Toolbox, type ActMessage, type ModelAccess, type ToolCallResult } from '@djinn-ai/llm';
import { AgentStore } from './store.js';
import {
  PostModelStreamGate,
  resolveAgentHooks,
  validateAgentHooks,
  validateToolArgsOverride,
  validateToolResultOverride,
  type AgentHooks,
  type ResolvedAgentHooks,
} from './hooks.js';

const DEFAULT_MAX_TURNS = 6;
const MAX_ALLOWED_TURNS = 50;
const DEFAULT_MAX_TOOL_RESULT_BYTES = 24 * 1024;
const MAX_ALLOWED_TOOL_RESULT_BYTES = 1024 * 1024;

const CLARIFY_TOOL = new CodeTool({
  name: 'clarify',
  description: 'Ask the user a clarifying question when the request is unclear, ambiguous, or missing any required tool parameter. Never guess or invent missing required arguments — call clarify instead.',
  inputSchema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'The clarifying question to ask the user.',
      },
    },
    required: ['question'],
    additionalProperties: false,
  },
  suspend: true,
});

const CONFIRM_TOOL = new CodeTool({
  name: 'confirm',
  description: 'Ask the user for explicit yes/no confirmation before performing a destructive, irreversible, or sensitive action.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        description: 'Short description of the action requiring user confirmation.',
      },
      details: {
        type: 'string',
        description: 'Optional key parameters or impact of the action.',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  suspend: true,
});

function createDefaultTools(): Toolbox {
  return new Toolbox([CLARIFY_TOOL, CONFIRM_TOOL]);
}

export type AgentHistoryEntry =
  | { role: 'user'; content: Json }
  | { role: 'assistant'; content: string }
  | { role: 'tool'; tool: string; args: Record<string, Json>; ok: true; result: Json; callId?: string; thoughtSignature?: string }
  | { role: 'tool'; tool: string; args: Record<string, Json>; ok: false; error: { code: string; message: string }; callId?: string; thoughtSignature?: string }
  | { role: 'suspend'; tool: string; args: Record<string, Json> };

export interface AgentOptions extends AgentHooks {
  /** Concrete LlmModel (OpenAIModel / GeminiModel) or step/substep context.model. */
  model: LlmModel | ModelAccess;
  /** Prebuilt Toolbox of permitted Mcp, LocalTool, CodeTool, or Tool instances. */
  toolbox: Toolbox;
  /** Built-in default agent tools (defaults to `Agent.defaultTools`). Scope via `Agent.defaultTools.disable(['clarify'])`. */
  defaultTools?: Toolbox;
  /** Natural-language instructions guiding the agent's goal and tool usage. */
  instructions: string;
  /** Optional durable session store (e.g., `new AgentStore(new FileStoreAdapter('./.djinn-agent'))`). */
  store?: AgentStore;
  /** Optional append/read-only per-session interaction transcript store updated automatically on every run(). */
  interactions?: InteractionStore;
  /** Maximum act -> tool turns before failing with AGENT_MAX_TURNS (default 6, max 50). */
  maxTurns?: number;
  /** Maximum UTF-8 byte size per tool result sent back in model toolHistory (default 24576 / 24 KiB). */
  maxToolResultBytes?: number;
  /** Optional shared EventStream for registering out-of-band stream listeners. */
  stream?: EventStream;
}

export interface StatefulAgentOptions extends AgentOptions {
  /** Optional prior conversation history to hydrate a stateful Agent instance (when no store is configured). */
  history?: readonly AgentHistoryEntry[];
  /** Optional existing sessionId to attach a stateful Agent to when a store is configured. */
  sessionId?: string;
}

export interface AgentTurnEndContext {
  /** Defensive read-only snapshot of the conversation history at the end of the turn (after tool results are appended). */
  readonly history: readonly AgentHistoryEntry[];
  /** 1-based turn number that just completed. */
  readonly turn: number;
  /** Replaces the conversation history for subsequent turns (and persistence) after structural validation. */
  compact(nextHistory: readonly AgentHistoryEntry[]): void;
}

export interface AgentRunOptions extends AgentHooks {
  input: Json;
  /** Optional UUID session identifier when a `store` is configured. Auto-generated if omitted. */
  sessionId?: string;
  /** Optional AbortSignal (e.g., context.signal inside a Step or SubStep). */
  signal?: AbortSignal;
  /** Optional per-run maxTurns override (1..50). */
  maxTurns?: number;
  /** Optional out-of-band event listener (e.g., context.emit inside a Step or SubStep). */
  onEvent?: StreamHandler;
  /** Optional turn-boundary hook invoked after each turn's tool_result / assistant entry is appended. */
  onTurnEnd?: (ctx: AgentTurnEndContext) => void | Promise<void>;
}

export interface StatelessAgentRunOptions extends AgentRunOptions {
  /** Optional prior conversation history for resuming a stateless run across requests (when no store is configured). */
  history?: readonly AgentHistoryEntry[];
}

export interface AgentTraceStep {
  turn: number;
  tool: string;
  args: Record<string, Json>;
  result: ToolCallResult;
  callId?: string;
  thoughtSignature?: string;
}

export interface AgentSuccess {
  content: string;
  turns: number;
  trace: AgentTraceStep[];
  history: AgentHistoryEntry[];
  sessionId?: string;
  usage?: ModelUsage;
}

export interface AgentSuspend {
  tool: string;
  args: Record<string, Json>;
  turns: number;
  trace: AgentTraceStep[];
  history: AgentHistoryEntry[];
  sessionId?: string;
  usage?: ModelUsage;
}

export type AgentResult =
  | { ok: true; status: 'completed'; value: AgentSuccess }
  | { ok: true; status: 'suspended'; value: AgentSuspend }
  | { ok: false; problem: InteractionProblem; turns: number; trace: AgentTraceStep[]; history: AgentHistoryEntry[]; sessionId?: string; usage?: ModelUsage };

function addUsage(total: ModelUsage | undefined, next: ModelUsage | undefined): ModelUsage | undefined {
  if (!next) return total;
  if (!total) return { ...next };
  const cachedTokens =
    total.cachedTokens !== undefined || next.cachedTokens !== undefined
      ? (total.cachedTokens ?? 0) + (next.cachedTokens ?? 0)
      : undefined;
  return {
    inputTokens: total.inputTokens + next.inputTokens,
    outputTokens: total.outputTokens + next.outputTokens,
    totalTokens: total.totalTokens + next.totalTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    latencyMs: total.latencyMs + next.latencyMs,
  };
}

function isModelLike(value: unknown): value is LlmModel | ModelAccess {
  if (value instanceof LlmModel) return true;
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.act === 'function' && typeof candidate.respond === 'function';
}

function validateMaxTurns(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > MAX_ALLOWED_TURNS) {
    throw new DjinnError('INVALID_AGENT', `Agent maxTurns must be an integer between 1 and ${MAX_ALLOWED_TURNS}`, 400);
  }
  return value;
}

function validateMaxToolResultBytes(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_TOOL_RESULT_BYTES;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > MAX_ALLOWED_TOOL_RESULT_BYTES) {
    throw new DjinnError('INVALID_AGENT', `Agent maxToolResultBytes must be an integer between 1 and ${MAX_ALLOWED_TOOL_RESULT_BYTES}`, 400);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateHistory(value: unknown): AgentHistoryEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new DjinnError('INVALID_AGENT', 'Agent history must be an array of history entries', 400);
  }
  assertJson(value);
  return structuredClone(value) as AgentHistoryEntry[];
}

function validateCompactedHistory(value: unknown): AgentHistoryEntry[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new DjinnError(
      'INVALID_COMPACTION',
      'Compacted history must be a non-empty array of AgentHistoryEntry items',
      400,
    );
  }
  try {
    assertJson(value);
  } catch {
    throw new DjinnError('INVALID_COMPACTION', 'Compacted history must contain valid JSON values only', 400);
  }

  let hasPrecedingUser = false;
  const seenCallIds = new Set<string>();

  for (let i = 0; i < value.length; i++) {
    const raw: unknown = value[i];
    if (!isPlainObject(raw) || typeof raw.role !== 'string') {
      throw new DjinnError('INVALID_COMPACTION', `Invalid AgentHistoryEntry at index ${i}`, 400);
    }

    if (raw.role === 'user') {
      if (!('content' in raw) || raw.content === undefined) {
        throw new DjinnError('INVALID_COMPACTION', `User history entry at index ${i} must include content`, 400);
      }
      hasPrecedingUser = true;
      continue;
    }

    if (raw.role === 'assistant') {
      if (typeof raw.content !== 'string') {
        throw new DjinnError('INVALID_COMPACTION', `Assistant history entry at index ${i} must include string content`, 400);
      }
      continue;
    }

    if (raw.role === 'suspend') {
      if (typeof raw.tool !== 'string' || !raw.tool.trim() || !isPlainObject(raw.args)) {
        throw new DjinnError(
          'INVALID_COMPACTION',
          `Suspend history entry at index ${i} must include tool name and args object`,
          400,
        );
      }
      continue;
    }

    if (raw.role === 'tool') {
      if (!hasPrecedingUser) {
        throw new DjinnError(
          'INVALID_COMPACTION',
          `Orphaned tool_result at index ${i}: tool entries must follow a user turn`,
          400,
        );
      }
      if (typeof raw.tool !== 'string' || !raw.tool.trim() || !isPlainObject(raw.args)) {
        throw new DjinnError(
          'INVALID_COMPACTION',
          `Orphaned tool_result at index ${i}: tool entries must include matching tool name and args`,
          400,
        );
      }
      if (typeof raw.ok !== 'boolean') {
        throw new DjinnError('INVALID_COMPACTION', `Tool history entry at index ${i} must include boolean ok`, 400);
      }
      if (raw.ok) {
        if (!('result' in raw) || raw.result === undefined) {
          throw new DjinnError('INVALID_COMPACTION', `Successful tool entry at index ${i} must include result`, 400);
        }
      } else {
        if (
          !isPlainObject(raw.error) ||
          typeof raw.error.code !== 'string' ||
          !raw.error.code.trim() ||
          typeof raw.error.message !== 'string'
        ) {
          throw new DjinnError(
            'INVALID_COMPACTION',
            `Failed tool entry at index ${i} must include error { code, message }`,
            400,
          );
        }
      }
      if (raw.callId !== undefined) {
        if (typeof raw.callId !== 'string' || !raw.callId.trim()) {
          throw new DjinnError('INVALID_COMPACTION', `Tool entry at index ${i} has an invalid callId`, 400);
        }
        if (seenCallIds.has(raw.callId)) {
          throw new DjinnError('INVALID_COMPACTION', `Duplicate tool callId "${raw.callId}" at index ${i}`, 400);
        }
        seenCallIds.add(raw.callId);
      }
      if (raw.thoughtSignature !== undefined && typeof raw.thoughtSignature !== 'string') {
        throw new DjinnError('INVALID_COMPACTION', `Tool entry at index ${i} has an invalid thoughtSignature`, 400);
      }
      continue;
    }

    throw new DjinnError(
      'INVALID_COMPACTION',
      `Invalid or orphaned history entry role "${raw.role}" at index ${i}`,
      400,
    );
  }

  return structuredClone(value) as AgentHistoryEntry[];
}

function mergeToolboxes(userToolbox: Toolbox, defaultTools: Toolbox): Toolbox {
  const merged = new Toolbox();
  for (const desc of userToolbox.list()) {
    merged.register(userToolbox.get(desc.name));
  }
  for (const desc of defaultTools.list()) {
    if (!merged.has(desc.name)) {
      merged.register(defaultTools.get(desc.name));
    }
  }
  return merged;
}

function boundToolResult(value: Json, maxBytes: number): Json {
  const serialized = JSON.stringify(value);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= maxBytes) return value;
  const preview = Buffer.from(serialized, 'utf8')
    .subarray(0, maxBytes)
    .toString('utf8')
    .replace(/\uFFFD+$/, '');
  return { truncated: true, originalBytes: bytes, preview };
}

function formatTraceEntry(step: AgentTraceStep, maxToolResultBytes: number): AgentHistoryEntry {
  const meta = {
    ...(step.callId ? { callId: step.callId } : {}),
    ...(step.thoughtSignature ? { thoughtSignature: step.thoughtSignature } : {}),
  };
  return step.result.ok
    ? { role: 'tool', tool: step.tool, args: structuredClone(step.args), ok: true, result: boundToolResult(step.result.value, maxToolResultBytes), ...meta }
    : { role: 'tool', tool: step.tool, args: structuredClone(step.args), ok: false, error: { code: step.result.problem.code, message: step.result.problem.message }, ...meta };
}

function formatSuspendPrompt(tool: string, args: Record<string, Json>): string {
  if (typeof args.question === 'string' && args.question.trim()) return args.question;
  if (typeof args.action === 'string' && args.action.trim()) {
    return typeof args.details === 'string' && args.details.trim()
      ? `${args.action} (${args.details})`
      : args.action;
  }
  return `[${tool}] ${JSON.stringify(args)}`;
}

function buildTurnInstructions(baseInstructions: string, hasClarify: boolean): string {
  if (!hasClarify) return baseInstructions;
  return `${baseInstructions}\n\nNever guess, assume, or invent missing required tool arguments — call "clarify" to ask the user instead.`;
}

function buildActMessages(
  workingHistory: readonly AgentHistoryEntry[],
  forceMessages: boolean,
): ActMessage[] | undefined {
  if (!forceMessages && workingHistory.length === 1 && workingHistory[0]?.role === 'user') {
    return undefined;
  }
  const messages: ActMessage[] = [];
  for (const entry of workingHistory) {
    if (entry.role === 'user') {
      messages.push({ role: 'user', content: entry.content });
    } else if (entry.role === 'assistant') {
      messages.push({ role: 'assistant', content: entry.content });
    } else if (entry.role === 'suspend') {
      messages.push({ role: 'assistant', content: formatSuspendPrompt(entry.tool, entry.args) });
    } else {
      messages.push({
        role: 'tool',
        tool: entry.tool,
        args: entry.args,
        result: entry.ok ? { ok: true, result: entry.result } : { ok: false, error: entry.error },
        ...(entry.callId ? { callId: entry.callId } : {}),
        ...(entry.thoughtSignature ? { thoughtSignature: entry.thoughtSignature } : {}),
      });
    }
  }
  return messages;
}

interface ActiveRunScope {
  getHistory: () => AgentHistoryEntry[];
  stageCompaction: (validated: AgentHistoryEntry[]) => void;
}

/**
 * Stateless, concurrency-safe bounded multi-turn tool-calling agent.
 * Safe to share as a singleton across concurrent HTTP requests; pass optional `history` to `run()`.
 */
export class StatelessAgent {
  private readonly model: LlmModel | ModelAccess;
  private readonly toolbox: Toolbox;
  private readonly instructions: string;
  private readonly store: AgentStore | undefined;
  private readonly interactions: InteractionStore | undefined;
  private readonly maxTurns: number;
  private readonly maxToolResultBytes: number;
  private readonly stream: EventStream;
  private readonly hooks: Partial<AgentHooks>;
  private readonly runScope = new AsyncLocalStorage<ActiveRunScope>();

  constructor(options: AgentOptions) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_AGENT', 'Agent options must be an object', 400);
    }
    if (!isModelLike(options.model)) {
      throw new DjinnError('INVALID_AGENT', 'Provide an LlmModel instance or step context.model', 400);
    }
    if (!(options.toolbox instanceof Toolbox)) {
      throw new DjinnError('INVALID_TOOLBOX', 'Provide a Toolbox instance', 400);
    }
    if (options.toolbox.list().length === 0) {
      throw new DjinnError('INVALID_TOOLBOX', 'Toolbox must contain at least one registered tool', 400);
    }
    if (options.defaultTools !== undefined && !(options.defaultTools instanceof Toolbox)) {
      throw new DjinnError('INVALID_TOOLBOX', 'Agent defaultTools must be a Toolbox instance', 400);
    }
    if (options.store !== undefined && !(options.store instanceof AgentStore)) {
      throw new DjinnError('INVALID_AGENT', 'Agent store must be an AgentStore instance', 400);
    }
    if (options.interactions !== undefined && !(options.interactions instanceof InteractionStore)) {
      throw new DjinnError('INVALID_AGENT', 'Agent interactions must be an InteractionStore instance', 400);
    }
    if (typeof options.instructions !== 'string' || !options.instructions.trim()) {
      throw new DjinnError('INVALID_AGENT', 'Agent instructions must be a nonempty string', 400);
    }
    if (options.stream !== undefined && !(options.stream instanceof EventStream)) {
      throw new DjinnError('INVALID_AGENT', 'Agent stream must be an EventStream instance', 400);
    }
    validateAgentHooks(options, 'INVALID_AGENT');
    const defaultTools = options.defaultTools ?? createDefaultTools();
    this.model = options.model;
    this.toolbox = mergeToolboxes(options.toolbox, defaultTools);
    this.instructions = options.instructions.trim();
    this.store = options.store;
    this.interactions = options.interactions;
    this.maxTurns = validateMaxTurns(options.maxTurns, DEFAULT_MAX_TURNS);
    this.maxToolResultBytes = validateMaxToolResultBytes(options.maxToolResultBytes);
    this.stream = options.stream ?? new EventStream();
    this.hooks = {
      ...(options.preModel !== undefined ? { preModel: options.preModel } : {}),
      ...(options.preToolUse !== undefined ? { preToolUse: options.preToolUse } : {}),
      ...(options.postToolUse !== undefined ? { postToolUse: options.postToolUse } : {}),
      ...(options.postModel !== undefined ? { postModel: options.postModel } : {}),
      ...(options.streamWindowChars !== undefined ? { streamWindowChars: options.streamWindowChars } : {}),
    };
  }

  on<K extends StreamEventType>(type: K, handler: (event: StreamEventByType<K>) => void): () => void;
  on(type: '*', handler: StreamHandler): () => void;
  on(type: StreamEventType | '*', handler: (event: never) => void): () => void {
    return this.stream.on(type as '*', handler as StreamHandler);
  }

  /**
   * Defensive copy of the current request's in-flight conversation history when read inside an active `run()`
   * (e.g., from a custom `CodeTool` handler). Returns `[]` outside an active `run()`.
   */
  get history(): AgentHistoryEntry[] {
    const active = this.runScope.getStore();
    return active ? structuredClone(active.getHistory()) : [];
  }

  /**
   * Stages a caller-supplied compacted history for the currently executing `run()` request
   * (scoped via `AsyncLocalStorage`, so concurrent requests on a shared `StatelessAgent` stay isolated).
   * Applied at the end of the current turn after all `tool_result` entries are appended.
   */
  compact(nextHistory: readonly AgentHistoryEntry[]): void {
    const validated = validateCompactedHistory(nextHistory);
    const active = this.runScope.getStore();
    if (!active) {
      throw new DjinnError(
        'AGENT_NOT_RUNNING',
        'Cannot call compact() on a StatelessAgent outside an active run()',
        409,
      );
    }
    active.stageCompaction(validated);
  }

  /** Deletes a persisted agent session (and any recorded interactions) under its exclusive lock. */
  async deleteSession(sessionId: string): Promise<void> {
    if (!this.store && !this.interactions) {
      throw new DjinnError('INVALID_AGENT_RUN', 'deleteSession requires a configured Agent store or interactions store', 400);
    }
    if (typeof sessionId !== 'string') {
      throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
    }
    validateId(sessionId);
    if (this.store) {
      await this.store.exclusive(sessionId, () => this.store!.delete(sessionId));
    }
    if (this.interactions) {
      await this.interactions.clear(sessionId);
    }
  }

  private async recordInteraction(sessionId: string, input: Json, result: AgentResult): Promise<void> {
    if (!this.interactions || !result.ok) return;
    if (result.status === 'completed') {
      await this.interactions.append(sessionId, [
        { role: 'user', content: input, status: 'completed' },
        { role: 'assistant', content: result.value.content, status: 'completed' },
      ]);
    } else if (result.status === 'suspended') {
      await this.interactions.append(sessionId, [
        { role: 'user', content: input, status: 'suspended' },
        { role: 'assistant', content: formatSuspendPrompt(result.value.tool, result.value.args), status: 'suspended' },
      ]);
    }
  }

  async run(options: StatelessAgentRunOptions): Promise<AgentResult> {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_AGENT_RUN', 'Agent run options must be an object', 400);
    }
    if (options.onTurnEnd !== undefined && typeof options.onTurnEnd !== 'function') {
      throw new DjinnError('INVALID_AGENT_RUN', 'Agent onTurnEnd must be a function', 400);
    }
    validateAgentHooks(options, 'INVALID_AGENT_RUN');
    assertJson(options.input);
    const limit = validateMaxTurns(options.maxTurns, this.maxTurns);
    const hooks = resolveAgentHooks(this.hooks, options);

    if (this.store) {
      if (options.history !== undefined) {
        throw new DjinnError('INVALID_AGENT_RUN', 'Cannot pass explicit history when an Agent store is configured; pass sessionId instead', 400);
      }
      const sessionId = options.sessionId ?? randomUUID();
      if (typeof sessionId !== 'string') {
        throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
      }
      validateId(sessionId);
      const store = this.store;
      return store.exclusive(sessionId, async () => {
        const existing = await store.load(sessionId);
        const priorHistory = existing ? validateHistory(existing.history) : [];
        let effectiveInput: Json = options.input;
        const result = await this.executeLoop(
          options.input,
          priorHistory,
          limit,
          options.signal,
          options.onEvent,
          options.onTurnEnd,
          hooks,
          input => { effectiveInput = input; },
          sessionId,
        );
        const nextHistory = result.ok ? result.value.history : result.history;
        await store.save({
          version: 1,
          id: sessionId,
          history: structuredClone(nextHistory),
          updatedAt: new Date().toISOString(),
        });
        await this.recordInteraction(sessionId, effectiveInput, result);
        return result;
      });
    }

    if (this.interactions) {
      const sessionId = options.sessionId ?? randomUUID();
      if (typeof sessionId !== 'string') {
        throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
      }
      validateId(sessionId);
      const priorHistory = validateHistory(options.history);
      let effectiveInput: Json = options.input;
      const result = await this.executeLoop(
        options.input,
        priorHistory,
        limit,
        options.signal,
        options.onEvent,
        options.onTurnEnd,
        hooks,
        input => { effectiveInput = input; },
        sessionId,
      );
      await this.recordInteraction(sessionId, effectiveInput, result);
      return result;
    }

    if (options.sessionId !== undefined) {
      throw new DjinnError('INVALID_AGENT_RUN', 'sessionId requires a configured Agent store or interactions store', 400);
    }
    const priorHistory = validateHistory(options.history);
    return this.executeLoop(
      options.input,
      priorHistory,
      limit,
      options.signal,
      options.onEvent,
      options.onTurnEnd,
      hooks,
    );
  }

  private async executeLoop(
    rawInput: Json,
    priorHistory: AgentHistoryEntry[],
    limit: number,
    signal: AbortSignal | undefined,
    onEvent: StreamHandler | undefined,
    onTurnEnd: ((ctx: AgentTurnEndContext) => void | Promise<void>) | undefined,
    hooks: ResolvedAgentHooks,
    onEffectiveInput?: (input: Json) => void,
    sessionId?: string,
  ): Promise<AgentResult> {
    let baseInput = structuredClone(rawInput);
    const trace: AgentTraceStep[] = [];
    const sidField = sessionId ? { sessionId } : {};
    let totalUsage: ModelUsage | undefined;
    const modelName = this.model instanceof LlmModel ? this.model.model : 'unknown';

    let workingHistory: AgentHistoryEntry[] = structuredClone(priorHistory);
    let userInputAppended = false;
    let compacted = false;
    let stagedFromTool: AgentHistoryEntry[] | null = null;

    const scope: ActiveRunScope = {
      getHistory: () => workingHistory,
      stageCompaction: next => {
        stagedFromTool = next;
      },
    };

    const applyTurnEndCallback = async (turn: number): Promise<void> => {
      if (!onTurnEnd) return;
      let turnEndStaged: AgentHistoryEntry[] | null = null;
      await onTurnEnd({
        history: structuredClone(workingHistory),
        turn,
        compact(nextHistory: readonly AgentHistoryEntry[]) {
          turnEndStaged = validateCompactedHistory(nextHistory);
        },
      });
      if (turnEndStaged !== null) {
        const previousEntries = workingHistory.length;
        workingHistory = turnEndStaged;
        compacted = true;
        this.stream.emit({
          type: 'agent.context.compacted',
          ...(sessionId ? { sessionId } : {}),
          turn,
          previousEntries,
          compactedEntries: workingHistory.length,
        });
      }
    };

    return this.runScope.run(scope, () => this.stream.run(onEvent, async () => {
      for (let turn = 1; turn <= limit; turn++) {
        if (signal?.aborted) {
          return {
            ok: false,
            problem: { code: 'AGENT_ABORTED', message: 'The agent run was aborted.', statusCode: 499, retryable: false },
            turns: turn - 1,
            trace: structuredClone(trace),
            history: structuredClone(workingHistory),
            ...sidField,
            ...(totalUsage ? { usage: totalUsage } : {}),
          };
        }

        let turnToolbox = this.toolbox;
        let turnInput = baseInput;
        let turnInstructions = buildTurnInstructions(this.instructions, turnToolbox.has('clarify'));

        if (hooks.preModel) {
          const preRes = await hooks.preModel({
            turn,
            instructions: turnInstructions,
            input: structuredClone(turnInput),
            toolbox: turnToolbox,
            history: structuredClone(workingHistory),
            ...sidField,
          });
          if (preRes && preRes.allow === false) {
            return {
              ok: false,
              problem: {
                code: 'AGENT_BLOCKED_PRE_MODEL',
                message: preRes.reason,
                statusCode: 403,
                retryable: false,
              },
              turns: turn,
              trace: structuredClone(trace),
              history: structuredClone(workingHistory),
              ...sidField,
              ...(totalUsage ? { usage: totalUsage } : {}),
            };
          }
          if (preRes && preRes.toolbox !== undefined) {
            if (!(preRes.toolbox instanceof Toolbox)) {
              throw new DjinnError('INVALID_HOOK_RESULT', 'preModel toolbox override must be a Toolbox instance', 400);
            }
            turnToolbox = preRes.toolbox;
            if (preRes.instructions === undefined) {
              turnInstructions = buildTurnInstructions(this.instructions, turnToolbox.has('clarify'));
            }
          }
          if (preRes && preRes.instructions !== undefined) {
            if (typeof preRes.instructions !== 'string' || !preRes.instructions.trim()) {
              throw new DjinnError('INVALID_HOOK_RESULT', 'preModel instructions override must be a nonempty string', 400);
            }
            turnInstructions = preRes.instructions.trim();
          }
          if (preRes && preRes.input !== undefined) {
            assertJson(preRes.input);
            turnInput = structuredClone(preRes.input);
            if (!userInputAppended) {
              baseInput = turnInput;
              onEffectiveInput?.(structuredClone(turnInput));
            }
          }
        }

        if (!userInputAppended) {
          workingHistory.push({ role: 'user', content: structuredClone(turnInput) });
          userInputAppended = true;
        }

        this.stream.emit({ type: 'agent.turn.start', turn });
        const actMessages = buildActMessages(workingHistory, compacted);
        const streamText = this.stream.hasTextListener;
        const streamGate = streamText && hooks.postModel
          ? new PostModelStreamGate({
              hook: hooks.postModel,
              windowChars: hooks.streamWindowChars,
              turn,
              ...sidField,
              emitDelta: text => {
                this.stream.emit({ type: 'text.delta', text });
              },
            })
          : null;
        let streamedThisTurn = false;
        const action = await this.model.act({
          instructions: turnInstructions,
          input: turnInput,
          toolbox: turnToolbox,
          ...(actMessages ? { messages: actMessages } : {}),
          ...(streamText
            ? {
                onDelta: text => {
                  if (streamGate) {
                    streamGate.push(text);
                  } else {
                    streamedThisTurn = true;
                    this.stream.emit({ type: 'text.delta', text });
                  }
                },
              }
            : {}),
        });

        if (action.usage) {
          totalUsage = addUsage(totalUsage, action.usage);
          this.stream.emit({ type: 'model.usage', model: modelName, operation: 'act', ...action.usage });
        }

        if (!action.ok) {
          this.stream.emit({ type: 'agent.turn.end', turn });
          return {
            ok: false,
            problem: action.problem,
            turns: turn,
            trace: structuredClone(trace),
            history: structuredClone(workingHistory),
            ...sidField,
            ...(totalUsage ? { usage: totalUsage } : {}),
          };
        }

        if (action.value.type === 'answer') {
          let finalContent = action.value.content;
          if (streamGate) {
            const gateRes = await streamGate.finalize(action.value.content);
            if (!gateRes.allow) {
              this.stream.emit({ type: 'agent.turn.end', turn });
              return {
                ok: false,
                problem: {
                  code: 'AGENT_BLOCKED_POST_MODEL',
                  message: gateRes.reason,
                  statusCode: 403,
                  retryable: false,
                },
                turns: turn,
                trace: structuredClone(trace),
                history: structuredClone(workingHistory),
                ...sidField,
                ...(totalUsage ? { usage: totalUsage } : {}),
              };
            }
            finalContent = gateRes.content;
          } else if (hooks.postModel) {
            const postRes = await hooks.postModel({
              content: action.value.content,
              done: true,
              streaming: false,
              turn,
              ...sidField,
            });
            if (postRes && postRes.allow === false) {
              this.stream.emit({ type: 'agent.turn.end', turn });
              return {
                ok: false,
                problem: {
                  code: 'AGENT_BLOCKED_POST_MODEL',
                  message: postRes.reason,
                  statusCode: 403,
                  retryable: false,
                },
                turns: turn,
                trace: structuredClone(trace),
                history: structuredClone(workingHistory),
                ...sidField,
                ...(totalUsage ? { usage: totalUsage } : {}),
              };
            }
            if (postRes && typeof postRes.content === 'string') {
              finalContent = postRes.content;
            }
          } else if (streamText && !streamedThisTurn) {
            this.stream.emit({ type: 'text.delta', text: action.value.content });
          }
          workingHistory.push({ role: 'assistant', content: finalContent });
          this.stream.emit({ type: 'agent.turn.end', turn });
          await applyTurnEndCallback(turn);
          return {
            ok: true,
            status: 'completed',
            value: {
              content: finalContent,
              turns: turn,
              trace: structuredClone(trace),
              history: structuredClone(workingHistory),
              ...sidField,
              ...(totalUsage ? { usage: totalUsage } : {}),
            },
          };
        }

        const { name, args, callId, thoughtSignature } = action.value;
        const targetTool = turnToolbox.get(name);
        if ('suspend' in targetTool && targetTool.suspend === true) {
          const clonedArgs = structuredClone(args);
          workingHistory.push({ role: 'suspend', tool: name, args: clonedArgs });
          this.stream.emit({ type: 'agent.turn.end', turn });
          await applyTurnEndCallback(turn);
          return {
            ok: true,
            status: 'suspended',
            value: {
              tool: name,
              args: clonedArgs,
              turns: turn,
              trace: structuredClone(trace),
              history: structuredClone(workingHistory),
              ...sidField,
              ...(totalUsage ? { usage: totalUsage } : {}),
            },
          };
        }

        this.stream.emit({ type: 'agent.tool.start', turn, tool: name, args: structuredClone(args) });
        const toolStarted = Date.now();
        let callResult: ToolCallResult;
        let blockedByPreTool = false;
        let execArgs = args;
        if (hooks.preToolUse) {
          const preToolRes = await hooks.preToolUse({
            turn,
            tool: name,
            args: structuredClone(args),
            ...(callId ? { callId } : {}),
            ...sidField,
          });
          if (preToolRes && preToolRes.allow === false) {
            blockedByPreTool = true;
            callResult = {
              ok: false,
              problem: {
                code: 'TOOL_BLOCKED',
                message: preToolRes.reason,
                statusCode: 403,
                retryable: false,
              },
            };
          } else if (preToolRes && preToolRes.args !== undefined) {
            execArgs = validateToolArgsOverride(preToolRes.args);
          }
        }
        if (!blockedByPreTool) {
          callResult = await turnToolbox.call(name, execArgs, signal ? { signal } : {});
          if (hooks.postToolUse) {
            const postToolRes = await hooks.postToolUse({
              turn,
              tool: name,
              args: structuredClone(args),
              result: structuredClone(callResult),
              ...(callId ? { callId } : {}),
              ...sidField,
            });
            if (postToolRes !== undefined) {
              callResult = validateToolResultOverride(postToolRes);
            }
          }
        }
        this.stream.emit({ type: 'agent.tool.end', turn, tool: name, ok: callResult!.ok, durationMs: Date.now() - toolStarted });

        const step: AgentTraceStep = {
          turn,
          tool: name,
          args: structuredClone(args),
          result: structuredClone(callResult!),
          ...(callId ? { callId } : {}),
          ...(thoughtSignature ? { thoughtSignature } : {}),
        };
        trace.push(step);
        const turnToolEntry = formatTraceEntry(step, this.maxToolResultBytes);
        workingHistory.push(turnToolEntry);

        if (stagedFromTool !== null) {
          const staged = stagedFromTool;
          stagedFromTool = null;
          const previousEntries = workingHistory.length;
          workingHistory = [...staged, turnToolEntry];
          compacted = true;
          this.stream.emit({
            type: 'agent.context.compacted',
            ...(sessionId ? { sessionId } : {}),
            turn,
            previousEntries,
            compactedEntries: workingHistory.length,
          });
        }

        this.stream.emit({ type: 'agent.turn.end', turn });
        await applyTurnEndCallback(turn);

        if (signal?.aborted) {
          return {
            ok: false,
            problem: { code: 'AGENT_ABORTED', message: 'The agent run was aborted.', statusCode: 499, retryable: false },
            turns: turn,
            trace: structuredClone(trace),
            history: structuredClone(workingHistory),
            ...sidField,
            ...(totalUsage ? { usage: totalUsage } : {}),
          };
        }
      }

      return {
        ok: false,
        problem: {
          code: 'AGENT_MAX_TURNS',
          message: 'The agent reached its maximum number of turns without completing.',
          statusCode: 502,
          retryable: false,
        },
        turns: limit,
        trace: structuredClone(trace),
        history: structuredClone(workingHistory),
        ...sidField,
        ...(totalUsage ? { usage: totalUsage } : {}),
      };
    }));
  }
}

/**
 * Stateful per-conversation bounded multi-turn tool-calling agent.
 * Retains conversation & tool history on the instance across `run()` calls;
 * hydrate via `options.history` (or attach a `store` + optional `sessionId`).
 */
export class StatefulAgent {
  private readonly runner: StatelessAgent;
  private readonly hasStore: boolean;
  private readonly hasInteractions: boolean;
  private _history: AgentHistoryEntry[];
  private _sessionId: string | undefined;
  private running = false;

  constructor(options: StatefulAgentOptions) {
    this.runner = new StatelessAgent(options);
    this.hasStore = options.store !== undefined;
    this.hasInteractions = options.interactions !== undefined;
    if (options.sessionId !== undefined) {
      if (!this.hasStore && !this.hasInteractions) {
        throw new DjinnError('INVALID_AGENT', 'Agent sessionId requires a configured store or interactions store', 400);
      }
      if (typeof options.sessionId !== 'string') {
        throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
      }
      validateId(options.sessionId);
      this._sessionId = options.sessionId;
    }
    this._history = validateHistory(options.history);
  }

  /** Active durable session identifier when a `store` is configured. */
  get sessionId(): string | undefined {
    return this._sessionId;
  }

  /**
   * Serializable JSON defensive copy of the conversation and tool history retained by this agent.
   * During an active `run()`, returns a defensive copy of the in-flight history so custom tools can inspect it.
   */
  get history(): AgentHistoryEntry[] {
    return this.running ? this.runner.history : structuredClone(this._history);
  }

  /**
   * Replaces the conversation history with a caller-supplied compacted history.
   *
   * When called during an active `run()` (e.g., from a custom `CodeTool` handler), the replacement
   * is validated immediately, staged, and applied at the end of the current turn after all
   * `tool_result` entries have been appended — preserving the current turn's tool result for the
   * next `model.act()` iteration (or `AgentStore` persistence).
   */
  compact(nextHistory: readonly AgentHistoryEntry[]): void {
    const validated = validateCompactedHistory(nextHistory);
    if (this.running) {
      this.runner.compact(validated);
      return;
    }
    this._history = validated;
  }

  /** Clears all retained conversation history (and detaches any active store sessionId) on this agent instance. */
  reset(): void {
    if (this.running) {
      throw new DjinnError('AGENT_BUSY', 'Cannot reset a stateful Agent while a run is in progress', 409);
    }
    this._history = [];
    this._sessionId = undefined;
  }

  /** Deletes a persisted session under its exclusive store lock (defaults to the active sessionId). */
  async deleteSession(sessionId?: string): Promise<void> {
    if (this.running) {
      throw new DjinnError('AGENT_BUSY', 'Cannot delete a stateful Agent session while a run is in progress', 409);
    }
    if (!this.hasStore && !this.hasInteractions) {
      throw new DjinnError('INVALID_AGENT_RUN', 'deleteSession requires a configured Agent store or interactions store', 400);
    }
    const targetId = sessionId ?? this._sessionId;
    if (targetId === undefined) return;
    await this.runner.deleteSession(targetId);
    if (targetId === this._sessionId) {
      this._history = [];
      this._sessionId = undefined;
    }
  }

  on<K extends StreamEventType>(type: K, handler: (event: StreamEventByType<K>) => void): () => void;
  on(type: '*', handler: StreamHandler): () => void;
  on(type: StreamEventType | '*', handler: (event: never) => void): () => void {
    return this.runner.on(type as '*', handler as StreamHandler);
  }

  async run(options: AgentRunOptions): Promise<AgentResult> {
    if (this.running) {
      throw new DjinnError('AGENT_BUSY', 'Stateful Agent already has a run in progress; use StatelessAgent for concurrent requests', 409);
    }
    this.running = true;
    try {
      const effectiveSessionId = options.sessionId ?? this._sessionId;
      const result = this.hasStore
        ? await this.runner.run({
            ...options,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          })
        : await this.runner.run({
            ...options,
            ...(this.hasInteractions && effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
            history: this._history,
          });
      this._history = result.ok ? structuredClone(result.value.history) : structuredClone(result.history);
      if (this.hasStore || this.hasInteractions) {
        this._sessionId = result.ok ? result.value.sessionId : result.sessionId;
      }
      return result;
    } finally {
      this.running = false;
    }
  }
}

export type AgentFactoryOptions =
  | (AgentOptions & { stateless: true })
  | (StatefulAgentOptions & { stateless?: false });

export interface AgentConstructor {
  /** Creates a concurrency-safe StatelessAgent when `stateless: true`. */
  new (options: AgentOptions & { stateless: true }): StatelessAgent;
  /** Creates a stateful per-conversation StatefulAgent by default (or `stateless: false`). */
  new (options: StatefulAgentOptions & { stateless?: false }): StatefulAgent;
  /** Built-in default agent tools as a real Toolbox (includes `clarify` and `confirm`). Scope via `.disable(['clarify', 'confirm'])`. */
  readonly defaultTools: Toolbox;
  readonly [Symbol.hasInstance]: (value: unknown) => boolean;
}

function AgentFactory(this: unknown, options: AgentFactoryOptions): StatefulAgent | StatelessAgent {
  if (!new.target) {
    throw new DjinnError('INVALID_AGENT', 'Agent must be instantiated with new Agent(options)', 400);
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new DjinnError('INVALID_AGENT', 'Agent options must be an object', 400);
  }
  if (options.stateless === true) {
    return new StatelessAgent(options);
  }
  return new StatefulAgent(options);
}

Object.defineProperty(AgentFactory, 'defaultTools', {
  get(): Toolbox {
    return createDefaultTools();
  },
  enumerable: true,
});

Object.defineProperty(AgentFactory, Symbol.hasInstance, {
  value(value: unknown): boolean {
    return value instanceof StatefulAgent || value instanceof StatelessAgent;
  },
});

/**
 * Agent constructor factory:
 * - `new Agent({ ... })` or `new Agent({ ..., stateless: false })` -> `StatefulAgent`
 * - `new Agent({ ..., stateless: true })` -> `StatelessAgent`
 * - `Agent.defaultTools` -> built-in `Toolbox` (contains `clarify` with `suspend: true`)
 */
export const Agent = AgentFactory as unknown as AgentConstructor;
export type Agent = StatefulAgent | StatelessAgent;
