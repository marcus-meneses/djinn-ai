import type { JSONSchemaType } from 'ajv';
import {
  Flow as CoreFlow,
  Step as CoreStep,
  SubStep as CoreSubStep,
  type CancelContext as CoreCancelContext,
  type ClarifyContext as CoreClarifyContext,
  type ConversationMessage,
  type DjinnEngineOptions,
  type Execution as CoreExecution,
  type FlowTransition,
  type Interaction as CoreInteraction,
  type InteractionProblem,
  type Json,
  type ModelUsage,
  type ReselectContext as CoreReselectContext,
  type ResumeContext as CoreResumeContext,
  type StateData,
  type StateSchemaRecord,
  type StepContext as CoreStepContext,
  type SubStepContext as CoreSubStepContext,
} from '@djinn-ai/core';
import type { LlmModel } from './model/client.js';
import type { Toolbox } from './tools/toolbox.js';

export type ResponseSchema<T extends Json> = JSONSchemaType<T>;
export type ModelResponse<T extends Json = string> =
  | { ok: true; value: T; usage?: ModelUsage }
  | { ok: false; problem: InteractionProblem; usage?: ModelUsage };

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
    };

export interface ActOptions {
  instructions: string;
  input: Json;
  toolbox: Toolbox;
  /** Optional native multi-turn conversation and tool-result history. When provided and nonempty, replaces the single user turn. */
  messages?: readonly ActMessage[];
  /** When true, forces the model to choose a tool instead of answering directly. */
  requireTool?: boolean;
  /** Optional callback receiving live answer text deltas when the model answers directly. */
  onDelta?: (text: string) => void;
}

export type ActResult =
  | { type: 'tool'; name: string; args: Record<string, Json>; callId?: string; thoughtSignature?: string }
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

export interface LlmExtras extends Record<string, unknown> {
  /** Uses the configured LLM, sharing its per-instance budget and diagnostics with flow selection. */
  readonly model: ModelAccess;
}

export type StepContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreStepContext<LlmExtras, LlmExtras, StateSchema>;
export type SubStepContext<Input extends Json = Json> = CoreSubStepContext<Input, LlmExtras>;
export type ResumeContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreResumeContext<LlmExtras, StateSchema>;
export type ClarifyContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreClarifyContext<LlmExtras, StateSchema>;
export type ReselectContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreReselectContext<LlmExtras, StateSchema>;
export type CancelContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreCancelContext<LlmExtras, StateSchema>;
export abstract class Step<StateSchema extends StateSchemaRecord<StateSchema> = StateData> extends CoreStep<LlmExtras, LlmExtras, StateSchema> {}
export abstract class SubStep<Input extends Json = Json, Result extends Json = Json> extends CoreSubStep<Input, Result, LlmExtras> {}
export type Flow<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreFlow<LlmExtras, LlmExtras, StateSchema>;
export const Flow = CoreFlow;
export interface LlmInteraction extends CoreInteraction {
  /** Optional per-call pre-flight max UTF-8 request body size in bytes overriding instance/model defaults. */
  maxInputBytes?: number;
  /** Optional per-call native provider output token cap overriding instance/model defaults. */
  maxOutputTokens?: number;
}

export type Execution<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreExecution<LlmExtras, LlmExtras, StateSchema> & {
  /** Optional per-call pre-flight max UTF-8 request body size in bytes overriding instance/model defaults. */
  maxInputBytes?: number;
  /** Optional per-call native provider output token cap overriding instance/model defaults. */
  maxOutputTokens?: number;
};

export interface DjinnLlmOptions<StateSchema extends StateSchemaRecord<StateSchema> = StateData> extends DjinnEngineOptions<LlmExtras, LlmExtras, StateSchema> {
  model: LlmModel;
  /** Optional pre-flight max UTF-8 request body size in bytes overriding model default (non-mutating). */
  maxInputBytes?: number;
  /** Optional native provider output token cap overriding model default (non-mutating). */
  maxOutputTokens?: number;
}
