import {
  Step as CoreStep,
  SubStep as CoreSubStep,
  type CancelContext as CoreCancelContext,
  type ClarifyContext as CoreClarifyContext,
  type DjinnEngineOptions,
  type Execution as CoreExecution,
  type Flow as CoreFlow,
  type Json,
  type ReselectContext as CoreReselectContext,
  type ResumeContext as CoreResumeContext,
  type StepContext as CoreStepContext,
  type SubStepContext as CoreSubStepContext,
} from '@djinn-ai/core';
import type { DecisionModel } from './client.js';

export interface DecisionModelOptions {
  model: string;
  baseURL?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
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
  noul(instructions: string, state?: unknown): Promise<DecisionNoulAnswer>;
  choice(options: string[], instructions: string, state?: unknown): Promise<DecisionChoiceAnswer>;
  score(rubric: Record<string, string>, instructions: string, state?: unknown): Promise<DecisionScoreAnswer>;
  respond(payload: {
    state: unknown;
    questions: Record<string, DecisionQuestion>;
  }): Promise<{ answers: Record<string, DecisionAnswer>; raw?: unknown }>;
}

export interface DecisionExtras extends Record<string, unknown> {
  readonly decision: DecisionAccess;
}

export type StepContext = CoreStepContext<DecisionExtras, DecisionExtras>;
export type SubStepContext<Input extends Json = Json> = CoreSubStepContext<Input, DecisionExtras>;
export type ResumeContext = CoreResumeContext<DecisionExtras>;
export type ClarifyContext = CoreClarifyContext<DecisionExtras>;
export type ReselectContext = CoreReselectContext<DecisionExtras>;
export type CancelContext = CoreCancelContext<DecisionExtras>;
export abstract class Step extends CoreStep<DecisionExtras, DecisionExtras> {}
export abstract class SubStep<Input extends Json = Json, Result extends Json = Json> extends CoreSubStep<Input, Result, DecisionExtras> {}
export type Flow = CoreFlow<DecisionExtras, DecisionExtras>;
export type Execution = CoreExecution<DecisionExtras, DecisionExtras>;

export interface DjinnDecisionOptions extends DjinnEngineOptions<DecisionExtras, DecisionExtras> {
  model: DecisionModel;
}
