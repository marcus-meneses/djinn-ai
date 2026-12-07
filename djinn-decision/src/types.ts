import {
  Flow as CoreFlow,
  Step as CoreStep,
  SubStep as CoreSubStep,
  type CancelContext as CoreCancelContext,
  type ClarifyContext as CoreClarifyContext,
  type DjinnEngineOptions,
  type Execution as CoreExecution,
  type Json,
  type ModelUsage,
  type ReselectContext as CoreReselectContext,
  type ResumeContext as CoreResumeContext,
  type StateData,
  type StateSchemaRecord,
  type StepContext as CoreStepContext,
  type SubStepContext as CoreSubStepContext,
} from '@djinn-ai/core';
import type { DecisionModel } from './client.js';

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

export interface DecisionExtras extends Record<string, unknown> {
  readonly decision: DecisionAccess;
}

export type StepContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreStepContext<DecisionExtras, DecisionExtras, StateSchema>;
export type SubStepContext<Input extends Json = Json> = CoreSubStepContext<Input, DecisionExtras>;
export type ResumeContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreResumeContext<DecisionExtras, StateSchema>;
export type ClarifyContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreClarifyContext<DecisionExtras, StateSchema>;
export type ReselectContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreReselectContext<DecisionExtras, StateSchema>;
export type CancelContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreCancelContext<DecisionExtras, StateSchema>;
export abstract class Step<StateSchema extends StateSchemaRecord<StateSchema> = StateData> extends CoreStep<DecisionExtras, DecisionExtras, StateSchema> {}
export abstract class SubStep<Input extends Json = Json, Result extends Json = Json> extends CoreSubStep<Input, Result, DecisionExtras> {}
export type Flow<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreFlow<DecisionExtras, DecisionExtras, StateSchema>;
export const Flow = CoreFlow;
export type Execution<StateSchema extends StateSchemaRecord<StateSchema> = StateData> = CoreExecution<DecisionExtras, DecisionExtras, StateSchema>;

export interface DjinnDecisionOptions<StateSchema extends StateSchemaRecord<StateSchema> = StateData> extends DjinnEngineOptions<DecisionExtras, DecisionExtras, StateSchema> {
  model: DecisionModel;
}
