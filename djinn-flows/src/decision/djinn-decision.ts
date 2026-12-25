import {
  DjinnEngine,
  DjinnError,
  type AdapterScope,
  type CreateSessionOptions,
  type CreateSessionResult,
  type DjinnMiddleware,
  type ExecutionResult,
  type Interaction,
  type InteractionProblem,
  type InteractionResult,
  type MiddlewareOptions,
  type RecoveryOptions,
  type RoutingDecision,
  type RoutingSelectionInput,
  type RuntimeAdapter,
  type StateData,
  type StateSchemaRecord,
  type StreamEventByType,
  type StreamEventType,
  type StreamHandler,
} from '@djinn-ai/core';
import { DecisionError, DecisionModel, type DecisionAccess } from '@djinn-ai/models';
import type { DecisionExtras, DjinnDecisionOptions, Execution } from './types.js';

function createDecisionAccess(model: DecisionModel, scope: AdapterScope): DecisionAccess {
  const { assertActive, track } = scope;
  return {
    eval: (criteria, state) => {
      assertActive();
      return track(model.eval(criteria, state));
    },
    noul: (instructions, state) => {
      assertActive();
      return track(model.noul(instructions, state));
    },
    choice: (options, instructions, state) => {
      assertActive();
      return track(model.choice(options, instructions, state));
    },
    score: (rubric, instructions, state) => {
      assertActive();
      return track(model.score(rubric, instructions, state));
    },
    respond: payload => {
      assertActive();
      return track(model.respond(payload));
    },
  };
}

async function selectWithDecision(model: DecisionModel, context: RoutingSelectionInput): Promise<RoutingDecision> {
  const active = context.activeFlow;
  const flowOptions = context.flows.map(f => `select_${f.id}`);
  const routingOptions = active ? ['continue', 'no_match', ...flowOptions] : ['no_match', ...flowOptions];

  const routingCriteria: Record<string, string> = {
    no_match: active
      ? 'The user input does not match any available flow and does not answer the waiting step.'
      : 'The user input does not match any available flow or lacks actionable intent.',
  };
  if (active) {
    routingCriteria.continue = context.stepInstructions
      ? `The user input provides an answer or continuation for the waiting step: ${context.stepInstructions}`
      : 'The user input provides information for the waiting step of the active flow.';
  }
  for (const f of context.flows) {
    routingCriteria[`select_${f.id}`] =
      f.id === active
        ? `Explicitly restart the ${f.id} flow from the beginning: ${f.description}`
        : f.description;
  }

  const decision = await model.respond({
    state: {
      userInput: context.input,
      activeFlow: active,
      waitingStep: context.stepInstructions,
      previousReply: context.previousReply,
      recentTransitions: context.recentFlows,
      availableFlows: context.flows.map(f => ({ id: f.id, description: f.description })),
    },
    questions: {
      routing: {
        type: 'choice',
        options: routingOptions,
        criteria: routingCriteria,
        instructions:
          'Select the action matching userInput. Use previousReply and waitingStep to interpret short contextual replies (such as "yes", "no", "proceed"). Choose "continue" if userInput answers or continues the waitingStep. Choose a select_<flow> option if userInput matches an available flow (or explicitly asks to restart the active flow from the beginning). Choose "no_match" if userInput neither matches any available flow nor answers the waitingStep.',
      },
      is_ambiguous: {
        type: 'noul',
        instructions:
          'Is userInput completely unclear, gibberish, or ambiguous even considering ALL availableFlows, previousReply, and the waitingStep? Answer false if userInput clearly matches any availableFlow (including greetings/smalltalk or status checks) or clearly answers previousReply/waitingStep (including short replies like "yes", "no", "proceed").',
      },
    },
  }, 'select');

  const routingAnswer = decision.answers.routing as { value: string; probabilities?: Record<string, number>; confidence?: number };
  const ambiguityAnswer = decision.answers.is_ambiguous as { probability: number };
  const selectedProb = routingAnswer.probabilities?.[routingAnswer.value];
  const topProb = typeof selectedProb === 'number'
    ? selectedProb
    : typeof routingAnswer.confidence === 'number'
      ? routingAnswer.confidence
      : 1.0;

  if (ambiguityAnswer.probability > 0.75 || topProb < 0.50) {
    return { type: 'clarify' };
  }
  if (routingAnswer.value === 'no_match' || (!active && !routingAnswer.value.startsWith('select_'))) {
    return { type: 'no_match' };
  }
  if (routingAnswer.value === 'continue') {
    return { type: 'continue' };
  }
  if (routingAnswer.value.startsWith('select_')) {
    const selectedFlow = routingAnswer.value.replace(/^select_/, '');
    if (!context.flows.some(f => f.id === selectedFlow)) {
      throw new DecisionError(
        'DECISION_SELECTION_NOT_PERMITTED',
        'The decision service selected an unavailable task. Please rephrase your request.',
        502,
        true,
      );
    }
    return { type: 'flow', flow: selectedFlow };
  }
  return { type: 'no_match' };
}

export class DjinnDecision<StateSchema extends StateSchemaRecord<StateSchema> = StateData> {
  private readonly engine: DjinnEngine<DecisionExtras, DecisionExtras, StateSchema>;

  constructor(options: DjinnDecisionOptions<StateSchema>) {
    if (!options || typeof options !== 'object' || !(options.model instanceof DecisionModel)) {
      throw new DjinnError('INVALID_MODEL', 'Provide a DecisionModel instance (e.g. TypesafeDecisionModel or GeminiDecisionModel)', 400);
    }
    const model = options.model;
    this.engine = new DjinnEngine<DecisionExtras, DecisionExtras, StateSchema>(
      ({ deadline, logs, stream }): RuntimeAdapter<DecisionExtras, DecisionExtras> => {
        model.bindRuntime(deadline, logs, stream);
        return {
          metadata: model.metadata,
          secrets: model.secrets,
          select: context => selectWithDecision(model, context),
          createStepExtras: scope => ({ decision: createDecisionAccess(model, scope) }),
          createSubStepExtras: scope => ({ decision: createDecisionAccess(model, scope) }),
          normalizeSelectionError: (error: unknown): InteractionProblem => {
            if (error instanceof DecisionError) {
              return error.toProblem();
            }
            if (error instanceof DjinnError) {
              return {
                code: error.code,
                message: error.message,
                statusCode: error.statusCode,
                retryable: error.statusCode >= 500 || error.statusCode === 429,
              };
            }
            return {
              code: 'SELECTION_FAILED',
              message: 'The assistant could not route that request. Please try again.',
              statusCode: 502,
              retryable: true,
            };
          },
        };
      },
      options,
      model.secrets,
    );
  }

  on<K extends StreamEventType>(type: K, handler: (event: StreamEventByType<K>) => void): () => void;
  on(type: '*', handler: StreamHandler): () => void;
  on(type: StreamEventType | '*', handler: (event: never) => void): () => void {
    return this.engine.on(type as '*', handler as StreamHandler);
  }

  interact(request: Interaction): Promise<InteractionResult> {
    return this.engine.interact(request);
  }

  execute(request: Execution<StateSchema>): Promise<ExecutionResult> {
    return this.engine.execute(request);
  }

  createSession(options?: CreateSessionOptions<StateSchema>): Promise<CreateSessionResult> {
    return this.engine.createSession(options);
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.engine.deleteSession(sessionId);
  }

  recover(id: string, options?: RecoveryOptions): Promise<InteractionResult> {
    return this.engine.recover(id, options);
  }

  rollback(sessionId: string): Promise<void> {
    return this.engine.rollback(sessionId);
  }

  middleware(options?: MiddlewareOptions): DjinnMiddleware {
    return this.engine.middleware(options);
  }
}

