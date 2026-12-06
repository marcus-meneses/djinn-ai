import { DjinnError } from './errors.js';
import type { StateData, StateSchemaRecord } from './state.js';
import type { Flow, FlowSession, ResumeResult, StepResult } from './types.js';
import { assertJson, validOutcome } from './validation.js';

const MAX_DELEGATION_DEPTH = 16;

const own = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

export function createIdleSession(id: string, state: StateData): FlowSession {
  return {
    version: 1,
    id,
    state,
    input: null,
    status: 'idle',
    phase: null,
    active: null,
    suspended: [],
    archive: [],
    pending: null,
    token: null,
    generation: 0,
    output: null,
    error: null,
  };
}

export function validateFlowDefinition<
  StepExtras extends Record<string, unknown>,
  SubStepExtras extends Record<string, unknown>,
  StateSchema extends StateSchemaRecord<StateSchema>,
>(flow: Flow<StepExtras, SubStepExtras, StateSchema>): Flow<StepExtras, SubStepExtras, StateSchema> {
  if (
    !flow ||
    typeof flow !== 'object' ||
    typeof flow.id !== 'string' ||
    !flow.id ||
    !flow.steps ||
    typeof flow.steps !== 'object' ||
    !own(flow.steps, flow.initial)
  ) {
    throw new DjinnError('INVALID_FLOW', 'Flow IDs must be unique and initial steps must exist', 400);
  }
  for (const step of Object.values(flow.steps)) {
    if (
      !step ||
      (step.instructions !== undefined && (typeof step.instructions !== 'string' || !step.instructions.trim())) ||
      typeof step.onExecute !== 'function' ||
      (step.onUndo !== undefined && typeof step.onUndo !== 'function')
    ) {
      throw new DjinnError('INVALID_FLOW', 'Every step needs onExecute, an optional onUndo function, and nonempty instructions if provided', 400);
    }
  }
  if (flow.routable !== undefined && typeof flow.routable !== 'boolean') {
    throw new DjinnError('INVALID_FLOW', 'Flow routable must be a boolean when provided', 400);
  }
  return { ...flow, steps: { ...flow.steps }, interrupts: { ...flow.interrupts } };
}

export function resolveSequentialNextStep<
  StepExtras extends Record<string, unknown>,
  SubStepExtras extends Record<string, unknown>,
  StateSchema extends StateSchemaRecord<StateSchema>,
>(flow: Flow<StepExtras, SubStepExtras, StateSchema>, currentStep: string | null): string | null {
  if (!currentStep) return null;
  const keys = Object.keys(flow.steps);
  const idx = keys.indexOf(currentStep);
  if (idx === -1 || idx + 1 >= keys.length) return null;
  return keys[idx + 1]!;
}

export function validateResumeTransition<
  StepExtras extends Record<string, unknown>,
  SubStepExtras extends Record<string, unknown>,
  StateSchema extends StateSchemaRecord<StateSchema>,
>(activeFlow: Flow<StepExtras, SubStepExtras, StateSchema>, result: ResumeResult): void {
  assertJson(result);
  if (!result || typeof result !== 'object' || !['next', 'wait', 'complete'].includes(result.type)) {
    throw new Error('Invalid resume result');
  }
  const next = result.type === 'next' ? result.step : result.type === 'wait' ? (result.resume ?? null) : null;
  if (next !== null && !own(activeFlow.steps, next)) {
    throw new Error('Unknown resume transition target');
  }
}

export function validateStepTransition<
  StepExtras extends Record<string, unknown>,
  SubStepExtras extends Record<string, unknown>,
  StateSchema extends StateSchemaRecord<StateSchema>,
>(
  session: FlowSession,
  result: StepResult,
  resolveFlow: (id: string) => Flow<StepExtras, SubStepExtras, StateSchema>,
): void {
  assertJson(result);
  if (!validOutcome(result)) throw new Error('Invalid step result');
  if (result.type === 'delegate') {
    if (session.suspended.length >= MAX_DELEGATION_DEPTH) {
      throw new Error('Maximum delegation depth exceeded');
    }
    const parentFlow = resolveFlow(session.active!.flow);
    if (!own(parentFlow.steps, result.next)) {
      throw new Error('Unknown delegation next step');
    }
    const targetFlowId = result.flow ?? session.active!.flow;
    const targetFlow = resolveFlow(targetFlowId);
    const targetStepId = result.step ?? targetFlow.initial;
    if (!own(targetFlow.steps, targetStepId)) {
      throw new Error('Unknown delegation target step');
    }
    return;
  }
  if (result.type === 'wait' && result.sensitive !== true) {
    if (typeof result.instructions !== 'string' || !result.instructions.trim()) {
      throw new Error('Wait transitions require nonempty instructions');
    }
  }
  const activeFlow = resolveFlow(session.active!.flow);
  if (result.type === 'next' && result.step === undefined) {
    if (resolveSequentialNextStep(activeFlow, session.active!.position) === null) {
      throw new Error('No next step available in flow');
    }
    return;
  }
  const next = result.type === 'next' ? (result.step ?? null) : result.type === 'wait' ? result.resume : null;
  if (next !== null && !own(activeFlow.steps, next)) {
    throw new Error('Unknown transition target');
  }
}
