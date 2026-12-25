import {
  Flow as CoreFlow,
  Step as CoreStep,
  SubStep as CoreSubStep,
  type CancelContext as CoreCancelContext,
  type ClarifyContext as CoreClarifyContext,
  type DjinnEngineOptions,
  type Execution as CoreExecution,
  type Interaction as CoreInteraction,
  type Json,
  type ReselectContext as CoreReselectContext,
  type ResumeContext as CoreResumeContext,
  type StateData,
  type StateSchemaRecord,
  type StepContext as CoreStepContext,
  type SubStepContext as CoreSubStepContext,
} from '@djinn-ai/core';
import type { LlmModel, ModelAccess } from '@djinn-ai/models';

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
