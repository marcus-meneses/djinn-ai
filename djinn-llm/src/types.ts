import type { JSONSchemaType } from 'ajv';
import {
  Step as CoreStep,
  SubStep as CoreSubStep,
  type CancelContext as CoreCancelContext,
  type ClarifyContext as CoreClarifyContext,
  type ConversationMessage,
  type DjinnEngineOptions,
  type Execution as CoreExecution,
  type Flow as CoreFlow,
  type FlowTransition,
  type InteractionProblem,
  type Json,
  type ReselectContext as CoreReselectContext,
  type ResumeContext as CoreResumeContext,
  type StepContext as CoreStepContext,
  type SubStepContext as CoreSubStepContext,
} from '@djinn-ai/core';
import type { LlmModel } from './model/client.js';
import type { Toolbox } from './tools/toolbox.js';

export type ResponseSchema<T extends Json> = JSONSchemaType<T>;
export type ModelResponse<T extends Json = string> =
  | { ok: true; value: T }
  | { ok: false; problem: InteractionProblem };

export interface ActOptions {
  instructions: string;
  input: Json;
  toolbox: Toolbox;
  /** When true, forces the model to choose a tool instead of answering directly. */
  requireTool?: boolean;
  /** Optional callback receiving live answer text deltas when the model answers directly. */
  onDelta?: (text: string) => void;
}

export type ActResult =
  | { type: 'tool'; name: string; args: Record<string, Json> }
  | { type: 'answer'; content: string };

export interface ModelAccess {
  respond(instructions: string, input: Json): Promise<ModelResponse<string>>;
  respond<T extends Json>(instructions: string, input: Json, schema: ResponseSchema<T>): Promise<ModelResponse<T>>;
  respondStream(instructions: string, input: Json, onDelta: (text: string) => void): Promise<ModelResponse<string>>;
  act(options: ActOptions): Promise<ModelResponse<ActResult>>;
}

export interface ModelRateLimit {
  requestsPerMinute?: number;
  maxConcurrent?: number;
  cooldownMs?: number;
  /** Maximum routing admission wait before the first provider attempt; defaults to zero. */
  maxWaitMs?: number;
}

/** Configuration options for concrete LLM model classes (OpenAIModel, GeminiModel, etc.). */
export interface LlmModelOptions {
  model: string;
  /** API root or full provider endpoint. Defaults to the provider's standard API root. */
  baseURL?: string;
  /** Optional for endpoints which do not require authentication. */
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Per-instance model rate limit. Defaults: 10/minute, one in flight, 60s fallback cooldown. */
  rateLimit?: ModelRateLimit | false;
  /** Optional HTTP transport injection, primarily for deterministic tests. */
  fetch?: typeof globalThis.fetch;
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

export type StepContext = CoreStepContext<LlmExtras, LlmExtras>;
export type SubStepContext<Input extends Json = Json> = CoreSubStepContext<Input, LlmExtras>;
export type ResumeContext = CoreResumeContext<LlmExtras>;
export type ClarifyContext = CoreClarifyContext<LlmExtras>;
export type ReselectContext = CoreReselectContext<LlmExtras>;
export type CancelContext = CoreCancelContext<LlmExtras>;
export abstract class Step extends CoreStep<LlmExtras, LlmExtras> {}
export abstract class SubStep<Input extends Json = Json, Result extends Json = Json> extends CoreSubStep<Input, Result, LlmExtras> {}
export type Flow = CoreFlow<LlmExtras, LlmExtras>;
export type Execution = CoreExecution<LlmExtras, LlmExtras>;

export interface DjinnLlmOptions extends DjinnEngineOptions<LlmExtras, LlmExtras> {
  model: LlmModel;
}
