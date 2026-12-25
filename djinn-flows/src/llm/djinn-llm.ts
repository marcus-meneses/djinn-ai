import {
  assertJson,
  DjinnEngine,
  DjinnError,
  runWithScope,
  validatePositiveInt,
  type AdapterScope,
  type CreateSessionOptions,
  type CreateSessionResult,
  type DjinnMiddleware,
  type ExecutionResult,
  type InteractionProblem,
  type InteractionResult,
  type Json,
  type MiddlewareOptions,
  type RecoveryOptions,
  type RuntimeAdapter,
  type StateData,
  type StateSchemaRecord,
  type StreamEventByType,
  type StreamEventType,
  type StreamHandler,
} from '@djinn-ai/core';
import {
  LlmModel,
  ModelError,
  type ActOptions,
  type ActResult,
  type EvalResult,
  type ModelAccess,
  type ModelResponse,
  type RateInterval,
  type RateResult,
  type ResponseSchema,
} from '@djinn-ai/models';
import type { DjinnLlmOptions, Execution, LlmExtras, LlmInteraction } from './types.js';

function createModelAccess(client: LlmModel, scope: AdapterScope): ModelAccess {
  const { executionId, instructions, assertActive, track, logs } = scope;
  const guide = (request: string): string => {
    if (typeof request !== 'string' || !request.trim()) {
      throw new DjinnError('INVALID_MODEL_REQUEST', 'Model instructions must be nonempty', 400);
    }
    if (!instructions) return request;
    return request === instructions ? instructions : `${instructions}\n\n${request}`;
  };
  const prepare = (input: Json): Json => {
    assertActive();
    assertJson(input);
    return structuredClone(input);
  };
  function respond(requestInstructions: string, input: Json): Promise<ModelResponse<string>>;
  function respond<T extends Json>(requestInstructions: string, input: Json, schema: ResponseSchema<T>): Promise<ModelResponse<T>>;
  function respond<T extends Json>(requestInstructions: string, input: Json, schema?: ResponseSchema<T>): Promise<ModelResponse<T | string>> {
    const value = prepare(input);
    return track(logs.run<Promise<ModelResponse<T | string>>>({ executionId }, () =>
      schema === undefined
        ? client.respond(guide(requestInstructions), value, undefined, assertActive)
        : client.respond(guide(requestInstructions), value, schema, assertActive),
    ));
  }
  function respondStream(requestInstructions: string, input: Json, onDelta: (text: string) => void): Promise<ModelResponse<string>> {
    const value = prepare(input);
    return track(logs.run<Promise<ModelResponse<string>>>({ executionId }, () =>
      client.respondStream(guide(requestInstructions), value, onDelta, assertActive),
    ));
  }
  function act(options: ActOptions): Promise<ModelResponse<ActResult>> {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_MODEL_REQUEST', 'Act options must be an object', 400);
    }
    const value = prepare(options.input);
    const guided = guide(options.instructions);
    return track(logs.run({ executionId }, () => client.act({
      ...options,
      instructions: guided,
      input: value,
    }, assertActive)));
  }
  function evalInput(criteria: string, input: Json): Promise<ModelResponse<EvalResult>> {
    const value = prepare(input);
    const guided = guide(criteria);
    return track(logs.run({ executionId }, () => client.eval(guided, value, assertActive)));
  }
  function rateInput(criteria: string, input: Json, interval?: RateInterval): Promise<ModelResponse<RateResult>> {
    const value = prepare(input);
    const guided = guide(criteria);
    return track(logs.run({ executionId }, () => client.rate(guided, value, interval, assertActive)));
  }
  return {
    respond,
    respondStream,
    act,
    eval: evalInput,
    rate: rateInput,
  };
}

export class DjinnLlm<StateSchema extends StateSchemaRecord<StateSchema> = StateData> {
  private readonly engine: DjinnEngine<LlmExtras, LlmExtras, StateSchema>;
  private readonly maxInputBytes: number | undefined;
  private readonly maxOutputTokens: number | undefined;

  constructor(options: DjinnLlmOptions<StateSchema>) {
    if (!options || typeof options !== 'object' || !(options.model instanceof LlmModel)) {
      throw new DjinnError('INVALID_MODEL', 'Provide an LlmModel instance (e.g. OpenAIModel or GeminiModel)', 400);
    }
    this.maxInputBytes = validatePositiveInt(options.maxInputBytes, 'INVALID_CONFIGURATION', 'maxInputBytes');
    this.maxOutputTokens = validatePositiveInt(options.maxOutputTokens, 'INVALID_CONFIGURATION', 'maxOutputTokens');
    const model = options.model;
    this.engine = new DjinnEngine<LlmExtras, LlmExtras, StateSchema>(
      ({ deadline, logs, stream }): RuntimeAdapter<LlmExtras, LlmExtras> => {
        model.bindRuntime(deadline, logs, stream);
        return {
          metadata: model.metadata,
          secrets: model.secrets,
          select: context => model.select(context),
          createStepExtras: scope => ({ model: createModelAccess(model, scope) }),
          createSubStepExtras: scope => ({ model: createModelAccess(model, scope) }),
          normalizeSelectionError: (error: unknown): InteractionProblem => {
            if (error instanceof ModelError) return error.toProblem();
            if (error instanceof DjinnError && error.code === 'INTERACTION_TIMEOUT') {
              return { code: error.code, message: error.message, statusCode: 504, retryable: true };
            }
            if (error instanceof DjinnError && error.code === 'MODEL_SELECTION_NOT_PERMITTED') {
              return { code: error.code, message: error.message, statusCode: 502, retryable: false };
            }
            return new ModelError('MODEL_SELECTION_FAILED', 'The assistant could not route that request. Please rephrase it.').toProblem();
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

  interact(request: LlmInteraction): Promise<InteractionResult> {
    const maxInputBytes = request?.maxInputBytes !== undefined
      ? validatePositiveInt(request.maxInputBytes, 'INVALID_REQUEST', 'maxInputBytes')
      : this.maxInputBytes;
    const maxOutputTokens = request?.maxOutputTokens !== undefined
      ? validatePositiveInt(request.maxOutputTokens, 'INVALID_REQUEST', 'maxOutputTokens')
      : this.maxOutputTokens;
    if (maxInputBytes === undefined && maxOutputTokens === undefined) {
      return this.engine.interact(request);
    }
    return runWithScope({ maxInputBytes, maxOutputTokens }, () => this.engine.interact(request));
  }

  execute(request: Execution<StateSchema>): Promise<ExecutionResult> {
    const maxInputBytes = request?.maxInputBytes !== undefined
      ? validatePositiveInt(request.maxInputBytes, 'INVALID_REQUEST', 'maxInputBytes')
      : this.maxInputBytes;
    const maxOutputTokens = request?.maxOutputTokens !== undefined
      ? validatePositiveInt(request.maxOutputTokens, 'INVALID_REQUEST', 'maxOutputTokens')
      : this.maxOutputTokens;
    if (maxInputBytes === undefined && maxOutputTokens === undefined) {
      return this.engine.execute(request);
    }
    return runWithScope({ maxInputBytes, maxOutputTokens }, () => this.engine.execute(request));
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

