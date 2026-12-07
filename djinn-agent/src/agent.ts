import { randomUUID } from 'node:crypto';
import {
  assertJson,
  DjinnError,
  EventStream,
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

export interface AgentOptions {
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

export interface AgentRunOptions {
  input: Json;
  /** Optional UUID session identifier when a `store` is configured. Auto-generated if omitted. */
  sessionId?: string;
  /** Optional AbortSignal (e.g., context.signal inside a Step or SubStep). */
  signal?: AbortSignal;
  /** Optional per-run maxTurns override (1..50). */
  maxTurns?: number;
  /** Optional out-of-band event listener (e.g., context.emit inside a Step or SubStep). */
  onEvent?: StreamHandler;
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

function validateHistory(value: unknown): AgentHistoryEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new DjinnError('INVALID_AGENT', 'Agent history must be an array of history entries', 400);
  }
  assertJson(value);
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
  input: Json,
  priorHistory: readonly AgentHistoryEntry[],
  trace: readonly AgentTraceStep[],
  maxToolResultBytes: number,
): ActMessage[] | undefined {
  if (priorHistory.length === 0 && trace.length === 0) return undefined;
  const messages: ActMessage[] = [];
  for (const entry of priorHistory) {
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
  messages.push({ role: 'user', content: input });
  for (const step of trace) {
    messages.push({
      role: 'tool',
      tool: step.tool,
      args: step.args,
      result: step.result.ok
        ? { ok: true, result: boundToolResult(step.result.value, maxToolResultBytes) }
        : { ok: false, error: { code: step.result.problem.code, message: step.result.problem.message } },
      ...(step.callId ? { callId: step.callId } : {}),
      ...(step.thoughtSignature ? { thoughtSignature: step.thoughtSignature } : {}),
    });
  }
  return messages;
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
  private readonly maxTurns: number;
  private readonly maxToolResultBytes: number;
  private readonly stream: EventStream;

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
    if (typeof options.instructions !== 'string' || !options.instructions.trim()) {
      throw new DjinnError('INVALID_AGENT', 'Agent instructions must be a nonempty string', 400);
    }
    if (options.stream !== undefined && !(options.stream instanceof EventStream)) {
      throw new DjinnError('INVALID_AGENT', 'Agent stream must be an EventStream instance', 400);
    }
    const defaultTools = options.defaultTools ?? createDefaultTools();
    this.model = options.model;
    this.toolbox = mergeToolboxes(options.toolbox, defaultTools);
    this.instructions = options.instructions.trim();
    this.store = options.store;
    this.maxTurns = validateMaxTurns(options.maxTurns, DEFAULT_MAX_TURNS);
    this.maxToolResultBytes = validateMaxToolResultBytes(options.maxToolResultBytes);
    this.stream = options.stream ?? new EventStream();
  }

  on<K extends StreamEventType>(type: K, handler: (event: StreamEventByType<K>) => void): () => void;
  on(type: '*', handler: StreamHandler): () => void;
  on(type: StreamEventType | '*', handler: (event: never) => void): () => void {
    return this.stream.on(type as '*', handler as StreamHandler);
  }

  /** Deletes a persisted agent session under its exclusive store lock. Requires a configured `store`. */
  async deleteSession(sessionId: string): Promise<void> {
    if (!this.store) {
      throw new DjinnError('INVALID_AGENT_RUN', 'deleteSession requires a configured Agent store', 400);
    }
    if (typeof sessionId !== 'string') {
      throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
    }
    validateId(sessionId);
    await this.store.exclusive(sessionId, () => this.store!.delete(sessionId));
  }

  async run(options: StatelessAgentRunOptions): Promise<AgentResult> {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_AGENT_RUN', 'Agent run options must be an object', 400);
    }
    assertJson(options.input);
    const limit = validateMaxTurns(options.maxTurns, this.maxTurns);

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
        const result = await this.executeLoop(options.input, priorHistory, limit, options.signal, options.onEvent, sessionId);
        const nextHistory = result.ok ? result.value.history : result.history;
        await store.save({
          version: 1,
          id: sessionId,
          history: structuredClone(nextHistory),
          updatedAt: new Date().toISOString(),
        });
        return result;
      });
    }

    if (options.sessionId !== undefined) {
      throw new DjinnError('INVALID_AGENT_RUN', 'sessionId requires a configured Agent store', 400);
    }
    const priorHistory = validateHistory(options.history);
    return this.executeLoop(options.input, priorHistory, limit, options.signal, options.onEvent);
  }

  private async executeLoop(
    rawInput: Json,
    priorHistory: AgentHistoryEntry[],
    limit: number,
    signal: AbortSignal | undefined,
    onEvent: StreamHandler | undefined,
    sessionId?: string,
  ): Promise<AgentResult> {
    const baseInput = structuredClone(rawInput);
    const trace: AgentTraceStep[] = [];
    const sidField = sessionId ? { sessionId } : {};
    let totalUsage: ModelUsage | undefined;
    const modelName = this.model instanceof LlmModel ? this.model.model : 'unknown';

    const buildNextHistory = (terminal?: AgentHistoryEntry): AgentHistoryEntry[] => [
      ...structuredClone(priorHistory),
      { role: 'user', content: structuredClone(baseInput) },
      ...trace.map(step => formatTraceEntry(step, this.maxToolResultBytes)),
      ...(terminal ? [terminal] : []),
    ];

    return this.stream.run(onEvent, async () => {
      for (let turn = 1; turn <= limit; turn++) {
        if (signal?.aborted) {
          return {
            ok: false,
            problem: { code: 'AGENT_ABORTED', message: 'The agent run was aborted.', statusCode: 499, retryable: false },
            turns: turn - 1,
            trace: structuredClone(trace),
            history: turn === 1 ? structuredClone(priorHistory) : buildNextHistory(),
            ...sidField,
            ...(totalUsage ? { usage: totalUsage } : {}),
          };
        }

        this.stream.emit({ type: 'agent.turn.start', turn });
        const actMessages = buildActMessages(baseInput, priorHistory, trace, this.maxToolResultBytes);
        const turnInstructions = buildTurnInstructions(this.instructions, this.toolbox.has('clarify'));
        const streamText = this.stream.hasTextListener;
        let streamedThisTurn = false;
        const action = await this.model.act({
          instructions: turnInstructions,
          input: baseInput,
          toolbox: this.toolbox,
          ...(actMessages ? { messages: actMessages } : {}),
          ...(streamText
            ? {
                onDelta: text => {
                  streamedThisTurn = true;
                  this.stream.emit({ type: 'text.delta', text });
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
            history: buildNextHistory(),
            ...sidField,
            ...(totalUsage ? { usage: totalUsage } : {}),
          };
        }

        if (action.value.type === 'answer') {
          if (streamText && !streamedThisTurn) {
            this.stream.emit({ type: 'text.delta', text: action.value.content });
          }
          this.stream.emit({ type: 'agent.turn.end', turn });
          const nextHistory = buildNextHistory({ role: 'assistant', content: action.value.content });
          return {
            ok: true,
            status: 'completed',
            value: {
              content: action.value.content,
              turns: turn,
              trace: structuredClone(trace),
              history: nextHistory,
              ...sidField,
              ...(totalUsage ? { usage: totalUsage } : {}),
            },
          };
        }

        const { name, args, callId, thoughtSignature } = action.value;
        const targetTool = this.toolbox.get(name);
        if ('suspend' in targetTool && targetTool.suspend === true) {
          this.stream.emit({ type: 'agent.turn.end', turn });
          const clonedArgs = structuredClone(args);
          const nextHistory = buildNextHistory({ role: 'suspend', tool: name, args: clonedArgs });
          return {
            ok: true,
            status: 'suspended',
            value: {
              tool: name,
              args: clonedArgs,
              turns: turn,
              trace: structuredClone(trace),
              history: nextHistory,
              ...sidField,
              ...(totalUsage ? { usage: totalUsage } : {}),
            },
          };
        }

        this.stream.emit({ type: 'agent.tool.start', turn, tool: name, args: structuredClone(args) });
        const toolStarted = Date.now();
        const callResult = await this.toolbox.call(name, args, signal ? { signal } : {});
        this.stream.emit({ type: 'agent.tool.end', turn, tool: name, ok: callResult.ok, durationMs: Date.now() - toolStarted });
        this.stream.emit({ type: 'agent.turn.end', turn });
        trace.push({
          turn,
          tool: name,
          args: structuredClone(args),
          result: structuredClone(callResult),
          ...(callId ? { callId } : {}),
          ...(thoughtSignature ? { thoughtSignature } : {}),
        });

        if (signal?.aborted) {
          return {
            ok: false,
            problem: { code: 'AGENT_ABORTED', message: 'The agent run was aborted.', statusCode: 499, retryable: false },
            turns: turn,
            trace: structuredClone(trace),
            history: buildNextHistory(),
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
        history: buildNextHistory(),
        ...sidField,
        ...(totalUsage ? { usage: totalUsage } : {}),
      };
    });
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
  private _history: AgentHistoryEntry[];
  private _sessionId: string | undefined;
  private running = false;

  constructor(options: StatefulAgentOptions) {
    this.runner = new StatelessAgent(options);
    this.hasStore = options.store !== undefined;
    if (options.sessionId !== undefined) {
      if (!this.hasStore) {
        throw new DjinnError('INVALID_AGENT', 'Agent sessionId requires a configured store', 400);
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

  /** Serializable JSON copy of the conversation and tool history retained by this agent. */
  get history(): AgentHistoryEntry[] {
    return structuredClone(this._history);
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
    if (!this.hasStore) {
      throw new DjinnError('INVALID_AGENT_RUN', 'deleteSession requires a configured Agent store', 400);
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
      const result = this.hasStore
        ? await this.runner.run({
            ...options,
            ...((options.sessionId ?? this._sessionId) ? { sessionId: options.sessionId ?? this._sessionId! } : {}),
          })
        : await this.runner.run({
            ...options,
            history: this._history,
          });
      this._history = result.ok ? structuredClone(result.value.history) : structuredClone(result.history);
      if (this.hasStore) {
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
