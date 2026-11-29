import {
  assertJson,
  DjinnError,
  EventStream,
  type InteractionProblem,
  type Json,
  type StreamEventByType,
  type StreamEventType,
  type StreamHandler,
} from '@djinn-ai/core';
import { LlmModel, Toolbox, type ModelAccess, type ToolCallResult } from '@djinn-ai/llm';

const DEFAULT_MAX_TURNS = 6;
const MAX_ALLOWED_TURNS = 50;
const DEFAULT_MAX_TOOL_RESULT_BYTES = 24 * 1024;
const MAX_ALLOWED_TOOL_RESULT_BYTES = 1024 * 1024;

export interface AgentOptions {
  /** Concrete LlmModel (OpenAIModel / GeminiModel) or step/substep context.model. */
  model: LlmModel | ModelAccess;
  /** Prebuilt Toolbox of permitted Mcp and/or LocalTool/CodeTool instances. */
  toolbox: Toolbox;
  /** Natural-language instructions guiding the agent's goal and tool usage. */
  instructions: string;
  /** Maximum act -> tool turns before failing with AGENT_MAX_TURNS (default 6, max 50). */
  maxTurns?: number;
  /** Maximum UTF-8 byte size per tool result sent back in model toolHistory (default 24576 / 24 KiB). */
  maxToolResultBytes?: number;
  /** Optional shared EventStream for registering out-of-band stream listeners. */
  stream?: EventStream;
}

export interface AgentRunOptions {
  input: Json;
  /** Optional AbortSignal (e.g., context.signal inside a Step or SubStep). */
  signal?: AbortSignal;
  /** Optional per-run maxTurns override (1..50). */
  maxTurns?: number;
  /** Optional out-of-band event listener (e.g., context.emit inside a Step or SubStep). */
  onEvent?: StreamHandler;
}

export interface AgentTraceStep {
  turn: number;
  tool: string;
  args: Record<string, Json>;
  result: ToolCallResult;
}

export interface AgentSuccess {
  content: string;
  turns: number;
  trace: AgentTraceStep[];
}

export type AgentResult =
  | { ok: true; value: AgentSuccess }
  | { ok: false; problem: InteractionProblem; turns: number; trace: AgentTraceStep[] };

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

function buildTurnInput(input: Json, trace: readonly AgentTraceStep[], maxToolResultBytes: number): Json {
  if (trace.length === 0) return input;
  return {
    input,
    toolHistory: trace.map(step => ({
      turn: step.turn,
      tool: step.tool,
      args: step.args,
      ...(step.result.ok
        ? { ok: true, result: boundToolResult(step.result.value, maxToolResultBytes) }
        : { ok: false, error: { code: step.result.problem.code, message: step.result.problem.message } }),
    })),
  };
}

/** Bounded multi-turn tool-calling agent that runs standalone or inside any Djinn Step/SubStep. */
export class Agent {
  private readonly model: LlmModel | ModelAccess;
  private readonly toolbox: Toolbox;
  private readonly instructions: string;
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
    if (typeof options.instructions !== 'string' || !options.instructions.trim()) {
      throw new DjinnError('INVALID_AGENT', 'Agent instructions must be a nonempty string', 400);
    }
    if (options.stream !== undefined && !(options.stream instanceof EventStream)) {
      throw new DjinnError('INVALID_AGENT', 'Agent stream must be an EventStream instance', 400);
    }
    this.model = options.model;
    this.toolbox = options.toolbox;
    this.instructions = options.instructions.trim();
    this.maxTurns = validateMaxTurns(options.maxTurns, DEFAULT_MAX_TURNS);
    this.maxToolResultBytes = validateMaxToolResultBytes(options.maxToolResultBytes);
    this.stream = options.stream ?? new EventStream();
  }

  on<K extends StreamEventType>(type: K, handler: (event: StreamEventByType<K>) => void): () => void;
  on(type: '*', handler: StreamHandler): () => void;
  on(type: StreamEventType | '*', handler: (event: never) => void): () => void {
    return this.stream.on(type as '*', handler as StreamHandler);
  }

  async run(options: AgentRunOptions): Promise<AgentResult> {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_AGENT_RUN', 'Agent run options must be an object', 400);
    }
    assertJson(options.input);
    const limit = validateMaxTurns(options.maxTurns, this.maxTurns);
    const signal = options.signal;
    const baseInput = structuredClone(options.input);
    const trace: AgentTraceStep[] = [];

    return this.stream.run(options.onEvent, async () => {
      for (let turn = 1; turn <= limit; turn++) {
        if (signal?.aborted) {
          return {
            ok: false,
            problem: { code: 'AGENT_ABORTED', message: 'The agent run was aborted.', statusCode: 499, retryable: false },
            turns: turn - 1,
            trace: structuredClone(trace),
          };
        }

        this.stream.emit({ type: 'agent.turn.start', turn });
        const turnInput = buildTurnInput(baseInput, trace, this.maxToolResultBytes);
        const streamText = this.stream.hasTextListener;
        let streamedThisTurn = false;
        const action = await this.model.act({
          instructions: this.instructions,
          input: turnInput,
          toolbox: this.toolbox,
          ...(streamText
            ? {
                onDelta: text => {
                  streamedThisTurn = true;
                  this.stream.emit({ type: 'text.delta', text });
                },
              }
            : {}),
        });

        if (!action.ok) {
          this.stream.emit({ type: 'agent.turn.end', turn });
          return {
            ok: false,
            problem: action.problem,
            turns: turn,
            trace: structuredClone(trace),
          };
        }

        if (action.value.type === 'answer') {
          if (streamText && !streamedThisTurn) {
            this.stream.emit({ type: 'text.delta', text: action.value.content });
          }
          this.stream.emit({ type: 'agent.turn.end', turn });
          return {
            ok: true,
            value: {
              content: action.value.content,
              turns: turn,
              trace: structuredClone(trace),
            },
          };
        }

        const { name, args } = action.value;
        this.stream.emit({ type: 'agent.tool.start', turn, tool: name, args: structuredClone(args) });
        const toolStarted = Date.now();
        const callResult = await this.toolbox.call(name, args, signal ? { signal } : {});
        this.stream.emit({ type: 'agent.tool.end', turn, tool: name, ok: callResult.ok, durationMs: Date.now() - toolStarted });
        this.stream.emit({ type: 'agent.turn.end', turn });
        trace.push({ turn, tool: name, args: structuredClone(args), result: structuredClone(callResult) });

        if (signal?.aborted) {
          return {
            ok: false,
            problem: { code: 'AGENT_ABORTED', message: 'The agent run was aborted.', statusCode: 499, retryable: false },
            turns: turn,
            trace: structuredClone(trace),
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
      };
    });
  }
}
