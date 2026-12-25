import {
  Flow as CoreFlow,
  Step as CoreStep,
  SubStep as CoreSubStep,
  type CancelContext as CoreCancelContext,
  type ClarifyContext as CoreClarifyContext,
  type DjinnEngineOptions,
  type Execution as CoreExecution,
  type Json,
  type ReselectContext as CoreReselectContext,
  type ResumeContext as CoreResumeContext,
  type StateData,
  type StateSchemaRecord,
  type StepContext as CoreStepContext,
  type SubStepContext as CoreSubStepContext,
} from '@djinn-ai/core';
import type { DecisionAccess, DecisionModel } from '@djinn-ai/models';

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
