import type { JSONSchemaType } from 'ajv';
import type {
  ConversationMessage,
  FlowTransition,
  InteractionProblem,
  Json,
  ModelUsage,
} from '@djinn-ai/core';
import type { Toolbox } from './tools/toolbox.js';

export type ResponseSchema<T extends Json> = JSONSchemaType<T>;
export type ModelResponse<T extends Json = string> =
  | { ok: true; value: T; usage?: ModelUsage }
  | { ok: false; problem: InteractionProblem; usage?: ModelUsage };

export type ActToolCall = {
  name: string;
  args: Record<string, Json>;
  callId?: string;
  thoughtSignature?: string;
};

export type ActToolBatchItem = {
  tool: string;
  args: Record<string, Json>;
  result: Json;
  /** Optional provider tool-call ID preserved across turns. */
  callId?: string;
  /** Optional provider thought signature preserved across turns. */
  thoughtSignature?: string;
};

export type ActMessage =
  | { role: 'user'; content: Json }
  | { role: 'assistant'; content: string }
  | {
      role: 'tool';
      tool: string;
      args: Record<string, Json>;
      result: Json;
      /** Optional provider tool-call ID (e.g., OpenAI tool_call_id) preserved across turns. */
      callId?: string;
      /** Optional provider thought signature (e.g., Gemini 2.5/3 thoughtSignature) preserved across turns. */
      thoughtSignature?: string;
    }
  | {
      role: 'tool_batch';
      calls: readonly ActToolBatchItem[];
    };

export interface ActOptions {
  instructions: string;
  input: Json;
  toolbox: Toolbox;
  /** Optional native multi-turn conversation and tool-result history. When provided and nonempty, replaces the single user turn. */
  messages?: readonly ActMessage[];
  /** When true, forces the model to choose a tool instead of answering directly. */
  requireTool?: boolean;
  /** When true, permits the model to return multiple tool calls in one turn (`type: 'tool_batch'`). Defaults to false. */
  allowParallelTools?: boolean;
  /** Optional callback receiving live answer text deltas when the model answers directly. */
  onDelta?: (text: string) => void;
}

export type ActResult =
  | { type: 'tool'; name: string; args: Record<string, Json>; callId?: string; thoughtSignature?: string }
  | { type: 'tool_batch'; calls: ActToolCall[] }
  | { type: 'answer'; content: string };

export type EvalResult = {
  pass: boolean;
  reason: string;
};

export type RateResult = {
  rating: number;
  reason: string;
};

export type RateInterval = readonly [min: number, max: number];

export interface ModelAccess {
  respond(instructions: string, input: Json): Promise<ModelResponse<string>>;
  respond<T extends Json>(instructions: string, input: Json, schema: ResponseSchema<T>): Promise<ModelResponse<T>>;
  respondStream(instructions: string, input: Json, onDelta: (text: string) => void): Promise<ModelResponse<string>>;
  act(options: ActOptions): Promise<ModelResponse<ActResult>>;
  eval(criteria: string, input: Json): Promise<ModelResponse<EvalResult>>;
  rate(criteria: string, input: Json, interval?: RateInterval): Promise<ModelResponse<RateResult>>;
}

export interface ModelRateLimit {
  requestsPerMinute?: number;
  maxConcurrent?: number;
  cooldownMs?: number;
  /** Maximum routing admission wait before the first provider attempt; defaults to zero. */
  maxWaitMs?: number;
}

/** Configuration options for concrete LLM model classes (OpenAIModel, GeminiModel, AnthropicModel). */
export interface LlmModelOptions {
  model: string;
  /** API root or full provider endpoint. Defaults to the provider's standard API root. */
  baseURL?: string;
  /** Optional for endpoints which do not require authentication. */
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Optional pre-flight maximum UTF-8 request body size in bytes (rejected with MODEL_INPUT_TOO_LARGE 413 before fetch). */
  maxInputBytes?: number;
  /** Optional native provider output token cap for respond() and act(). */
  maxOutputTokens?: number;
  /** Per-instance model rate limit. Defaults: 10/minute, one in flight, 60s fallback cooldown. */
  rateLimit?: ModelRateLimit | false;
  /** Optional HTTP transport injection, primarily for deterministic tests. */
  fetch?: typeof globalThis.fetch;
}

export interface AnthropicModelOptions extends LlmModelOptions {
  /** Attach ephemeral prompt-caching breakpoints (`cache_control: { type: 'ephemeral' }`). Defaults to true. */
  promptCache?: boolean;
}

export interface FlowSelectionContext {
  input: Json;
  activeFlow: string | null;
  stepInstructions: string | null;
  flows: readonly { id: string; description: string }[];
  recentFlows: readonly FlowTransition[];
  previousReply: string | null;
  conversation?: ConversationMessage[];
}

export interface DecisionRateLimit {
  requestsPerMinute?: number;
  maxConcurrent?: number;
  cooldownMs?: number;
  /** Maximum admission wait before rejecting with DECISION_THROTTLED; defaults to 0. */
  maxWaitMs?: number;
}

export interface DecisionModelOptions {
  model: string;
  baseURL?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Optional per-instance rate limit and provider cooldown tracker. Disabled by default. */
  rateLimit?: DecisionRateLimit | false;
  fetch?: typeof globalThis.fetch;
}

export interface DecisionNoulQuestion {
  type: 'noul';
  instructions: string;
}

export interface DecisionChoiceQuestion {
  type: 'choice';
  options: string[];
  instructions: string;
  criteria?: Record<string, string>;
}

export interface DecisionScoreQuestion {
  type: 'score';
  rubric: Record<string, string>;
  instructions: string;
}

export type DecisionQuestion = DecisionNoulQuestion | DecisionChoiceQuestion | DecisionScoreQuestion;

export interface DecisionNoulAnswer {
  value: boolean;
  probability: number;
  confidence?: number;
}

export interface DecisionChoiceAnswer {
  value: string;
  probabilities: Record<string, number>;
  confidence?: number;
}

export interface DecisionScoreAnswer {
  value: string;
  score: number;
  probabilities?: Record<string, number>;
}

export type DecisionAnswer = DecisionNoulAnswer | DecisionChoiceAnswer | DecisionScoreAnswer;

export interface DecisionAccess {
  eval(criteria: string, state?: unknown): Promise<DecisionNoulAnswer>;
  noul(instructions: string, state?: unknown): Promise<DecisionNoulAnswer>;
  choice(options: string[], instructions: string, state?: unknown): Promise<DecisionChoiceAnswer>;
  score(rubric: Record<string, string>, instructions: string, state?: unknown): Promise<DecisionScoreAnswer>;
  respond(payload: {
    state: unknown;
    questions: Record<string, DecisionQuestion>;
  }): Promise<{ answers: Record<string, DecisionAnswer>; raw?: unknown; usage?: ModelUsage }>;
}
