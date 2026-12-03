import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createMiddleware, type MiddlewareOptions, type DjinnMiddleware } from '../integrations/express.js';
import type {
  CancelContext,
  CancelResult,
  ClarifyContext,
  ClarifyResult,
  ConversationMessage,
  CreateSessionOptions,
  CreateSessionResult,
  DjinnEngineOptions,
  Execution,
  ExecutionRecord,
  ExecutionResult,
  Flow,
  FlowTransition,
  Frame,
  Interaction,
  InteractionProblem,
  InteractionResult,
  Json,
  RecoveryOptions,
  ReselectContext,
  ReselectResult,
  ResumeContext,
  ResumeResult,
  RoutingDecision,
  RuntimeAdapter,
  RuntimeAdapterFactory,
  Session,
  SessionStore,
  StepContext,
  StepResult,
} from './types.js';
import { DjinnError } from './errors.js';
import { JsonFileStore } from '../storage/json.js';
import { assertJson, validateId, validateSession, validOutcome } from './validation.js';
import { Diagnostics } from './diagnostics.js';
import { InteractionDeadline } from './deadline.js';
import { EventStream, type StreamEvent, type StreamEventByType, type StreamEventType, type StreamHandler } from './stream.js';
import { State, type StateData, type StateSchemaRecord } from './state.js';

const hash = (token: string): string => createHash('sha256').update(token).digest('hex');
const own = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

export class DjinnEngine<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> {
  private readonly flows = new Map<string, Flow<StepExtras, SubStepExtras, StateSchema>>();
  private readonly executedFlows = new Map<string, Flow<StepExtras, SubStepExtras, StateSchema>>();
  private readonly store: SessionStore;
  private readonly ttl: number;
  private readonly interactionTimeoutMs: number | undefined;
  private readonly maxSteps: number;
  private readonly conversationLimit: number;
  private readonly initialState: State<StateSchema>;
  private readonly adapter: RuntimeAdapter<StepExtras, SubStepExtras>;
  readonly deadline: InteractionDeadline;
  readonly logs: Diagnostics;
  readonly stream: EventStream;

  constructor(
    adapterOrFactory: RuntimeAdapter<StepExtras, SubStepExtras> | RuntimeAdapterFactory<StepExtras, SubStepExtras>,
    options: DjinnEngineOptions<StepExtras, SubStepExtras, StateSchema>,
    secrets: readonly string[] = [],
  ) {
    if (!options || typeof options !== 'object' || !Array.isArray(options.flows)) {
      throw new DjinnError('INVALID_CONFIGURATION', 'Provide an options object with a flows array', 400);
    }
    this.deadline = new InteractionDeadline();
    this.logs = new Diagnostics(options.logger, secrets);
    if (options.stream !== undefined && !(options.stream instanceof EventStream)) {
      throw new DjinnError('INVALID_CONFIGURATION', 'stream must be an EventStream instance', 400);
    }
    this.stream = options.stream ?? new EventStream();
    this.adapter = typeof adapterOrFactory === 'function'
      ? adapterOrFactory({ deadline: this.deadline, logs: this.logs, stream: this.stream })
      : adapterOrFactory;
    this.store = options.store ?? new JsonFileStore();
    this.interactionTimeoutMs = options.interactionTimeoutMs;
    if (this.interactionTimeoutMs !== undefined && (!Number.isSafeInteger(this.interactionTimeoutMs) || this.interactionTimeoutMs <= 0 || this.interactionTimeoutMs > 2_147_483_647)) {
      throw new DjinnError('INVALID_CONFIGURATION', 'Interaction timeout must be a positive integer up to 2147483647', 400);
    }
    this.ttl = options.tokenTtlMs ?? 30 * 60_000;
    this.maxSteps = options.maxSteps ?? 100;
    this.conversationLimit = options.conversationLimit ?? 20;
    if (!Number.isSafeInteger(this.conversationLimit) || this.conversationLimit < 0) {
      throw new DjinnError('INVALID_CONFIGURATION', 'Conversation limit must be a nonnegative integer', 400);
    }
    if (options.state !== undefined && !(options.state instanceof State)) {
      throw new DjinnError('INVALID_CONFIGURATION', 'state must be a State instance', 400);
    }
    this.initialState = options.state ? new State<StateSchema>(options.state.toJSON() as Partial<StateSchema>) : new State<StateSchema>();
    if (!Number.isSafeInteger(this.ttl) || this.ttl <= 0 || !Number.isSafeInteger(this.maxSteps) || this.maxSteps <= 0) {
      throw new DjinnError('INVALID_CONFIGURATION', 'TTL and step limit must be positive integers', 400);
    }
    for (const flow of options.flows) {
      if (!flow || !flow.id || this.flows.has(flow.id)) {
        throw new DjinnError('INVALID_FLOW', 'Flow IDs must be unique and initial steps must exist', 400);
      }
      this.flows.set(flow.id, this.validateFlow(flow));
    }
    for (const flow of this.flows.values()) {
      for (const [target, policy] of Object.entries(flow.interrupts ?? {})) {
        if (!this.flows.has(target) || target === flow.id || !['suspend', 'compensate'].includes(policy)) {
          throw new DjinnError('INVALID_FLOW', 'Interruption targets and policies must be explicit and valid', 400);
        }
      }
    }
    this.logs.emit('info', 'runtime.initialized', {
      flows: [...this.flows.keys()],
      ...(this.adapter.metadata ?? {}),
      maxSteps: this.maxSteps,
    });
  }

  on<K extends StreamEventType>(type: K, handler: (event: StreamEventByType<K>) => void): () => void;
  on(type: '*', handler: StreamHandler): () => void;
  on(type: StreamEventType | '*', handler: (event: never) => void): () => void {
    return this.stream.on(type as '*', handler as StreamHandler);
  }

  async interact(request: Interaction): Promise<InteractionResult> {
    return this.stream.run(request?.onEvent, () => this.logs.run({ interactionId: randomUUID() }, async () => {
      const started = Date.now();
      this.logs.emit('debug', 'interaction.received', { hasContinuation: typeof request?.token === 'string' });
      try {
        const result = await this.deadline.run(this.interactionTimeoutMs, () => this.interactInternal(request));
        this.logs.emit(result.error ? 'warn' : 'info', 'interaction.completed', { sessionId: result.sessionId, status: result.status, outcome: result.outcome, durationMs: Date.now() - started });
        return result;
      } catch (error) {
        this.logs.emit(error instanceof DjinnError && error.statusCode < 500 ? 'warn' : 'error', 'interaction.failed', {
          code: error instanceof DjinnError ? error.code : 'INTERNAL_ERROR',
          sessionId: error instanceof DjinnError ? error.sessionId ?? null : null,
          durationMs: Date.now() - started,
        });
        throw error;
      }
    }));
  }

  private async interactInternal(request: Interaction): Promise<InteractionResult> {
    if (!request || !('input' in request)) throw new DjinnError('INVALID_REQUEST', 'An input field is required', 400);
    assertJson(request.input);
    if (request.token !== undefined && (typeof request.token !== 'string' || !/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(request.token))) {
      throw new DjinnError('INVALID_TOKEN', 'Invalid continuation token', 401);
    }
    const id = request.token?.split('.')[0] ?? randomUUID();
    try { validateId(id); }
    catch { throw new DjinnError('INVALID_TOKEN', 'Invalid continuation token', 401); }
    const queued = Date.now();
    return this.logs.run({ sessionId: id }, () => this.store.exclusive(id, async () => {
      this.logs.emit('debug', 'session.lock.acquired', { waitMs: Date.now() - queued });
      let session: Session;
      if (request.token !== undefined) {
        session = await this.load(id);
        const expected = session.token;
        if (!expected || !timingSafeEqual(Buffer.from(expected.hash, 'hex'), Buffer.from(hash(request.token), 'hex'))) {
          throw new DjinnError('INVALID_TOKEN', 'Invalid or consumed continuation token', 401, id);
        }
        if (expected.expiresAt <= Date.now()) throw new DjinnError('EXPIRED_TOKEN', 'Continuation token expired', 401, id);
        const resumedCompensation = session.phase === 'compensation' && session.status === 'waiting';
        if ((!resumedCompensation && session.phase !== null) || ['processing', 'failed', 'compensation_failed', 'recovery_required'].includes(session.status)) {
          throw new DjinnError('RECOVERY_REQUIRED', 'Session requires trusted recovery', 409, id);
        }
      } else {
        session = {
          version: 1, id, state: this.initialState.toJSON(), input: null,
          status: 'idle', phase: null, active: null, suspended: [], archive: [],
          pending: null, token: null, generation: 0, output: null, error: null,
        };
      }
      const resumedCompensation = session.phase === 'compensation';
      const lastTransition = session.active?.history.at(-1)?.transition;
      const isSensitiveWait = !resumedCompensation && session.status === 'waiting' && lastTransition?.type === 'wait' && lastTransition.sensitive === true;
      session.input = isSensitiveWait ? '[redacted]' : structuredClone(request.input);
      session.token = null;
      session.status = 'processing';
      session.phase = resumedCompensation ? 'compensation' : isSensitiveWait ? 'execution' : 'selection';
      session.output = null;
      session.error = null;
      session.lastInteraction = { outcome: 'executed', error: null };
      // No model call or side effect occurs until consumption has been persisted.
      await this.save(session);
      this.logs.emit('info', request.token ? 'token.consumed' : 'session.created', { generation: session.generation });
      if (isSensitiveWait) {
        this.logs.emit('info', 'flow.selected', { selectedFlow: null, activeFlow: session.active?.flow ?? null, sensitive: true });
        this.stream.emit({ type: 'flow.selected', flow: session.active?.flow ?? null, decision: 'continue' });
        await this.runSteps(session, undefined, request.input);
        return this.issue(session, true, '[redacted]');
      }
      if (!resumedCompensation && !await this.select(session)) return this.issue(session, true, request.input);
      await this.runSteps(session);
      return this.issue(session, true, request.input);
    }));
  }

  async execute(request: Execution<StepExtras, SubStepExtras, StateSchema>): Promise<ExecutionResult> {
    return this.stream.run(request?.onEvent, () => this.logs.run({ interactionId: randomUUID() }, async () => {
      const started = Date.now();
      this.logs.emit('debug', 'execution.received', { hasSessionId: typeof request?.sessionId === 'string' });
      try {
        const result = await this.deadline.run(this.interactionTimeoutMs, () => this.executeInternal(request));
        this.logs.emit('info', 'execution.completed', { sessionId: result.sessionId, status: result.status, durationMs: Date.now() - started });
        return result;
      } catch (error) {
        this.logs.emit(error instanceof DjinnError && error.statusCode < 500 ? 'warn' : 'error', 'execution.failed', {
          code: error instanceof DjinnError ? error.code : 'INTERNAL_ERROR',
          sessionId: error instanceof DjinnError ? error.sessionId ?? null : null,
          durationMs: Date.now() - started,
        });
        throw error;
      }
    }));
  }

  private async executeInternal(request: Execution<StepExtras, SubStepExtras, StateSchema>): Promise<ExecutionResult> {
    if (!request || typeof request !== 'object' || !('flow' in request)) {
      throw new DjinnError('INVALID_REQUEST', 'A flow field is required', 400);
    }
    const input = request.input === undefined ? null : request.input;
    assertJson(input);
    let targetFlow: Flow<StepExtras, SubStepExtras, StateSchema>;
    if (typeof request.flow === 'string') {
      const registered = this.flows.get(request.flow);
      if (!registered) throw new DjinnError('INVALID_FLOW', 'Unknown flow', 400);
      targetFlow = registered;
    } else if (request.flow && typeof request.flow === 'object') {
      targetFlow = this.validateFlow(request.flow);
      if (!this.flows.has(targetFlow.id)) this.executedFlows.set(targetFlow.id, targetFlow);
    } else {
      throw new DjinnError('INVALID_FLOW', 'A valid flow ID or definition is required', 400);
    }
    if (request.sessionId !== undefined) {
      if (typeof request.sessionId !== 'string') throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
      validateId(request.sessionId);
    }
    const id = request.sessionId ?? randomUUID();
    const queued = Date.now();
    return this.logs.run({ sessionId: id }, () => this.store.exclusive(id, async () => {
      this.logs.emit('debug', 'session.lock.acquired', { waitMs: Date.now() - queued });
      let session: Session;
      if (request.sessionId !== undefined) {
        session = await this.load(id, 'SESSION_NOT_FOUND', 404);
        if (session.phase !== null || ['processing', 'failed', 'compensation_failed', 'recovery_required'].includes(session.status)) {
          throw new DjinnError('RECOVERY_REQUIRED', 'Session requires trusted recovery', 409, id);
        }
      } else {
        session = {
          version: 1, id, state: this.initialState.toJSON(), input: null,
          status: 'idle', phase: null, active: null, suspended: [], archive: [],
          pending: null, token: null, generation: 0, output: null, error: null,
        };
        this.logs.emit('info', 'session.created', { generation: session.generation });
      }
      const retryingCurrent = session.active?.flow === targetFlow.id && session.active.history.at(-1)?.status === 'retry';
      let executedFrame: Frame;
      if (retryingCurrent) {
        executedFrame = session.active!;
      } else {
        if (session.active) {
          const fromFlow = session.active.flow;
          session.active.status = 'suspended';
          (session.active.interruptedBy ??= []).push(targetFlow.id);
          session.suspended.push(session.active);
          this.logs.emit('info', 'flow.interruption', { fromFlow, toFlow: targetFlow.id, policy: 'suspend' });
        }
        executedFrame = { id: randomUUID(), flow: targetFlow.id, position: targetFlow.initial, history: [], status: 'active' };
        session.active = executedFrame;
      }
      session.input = structuredClone(input);
      session.status = 'processing';
      session.phase = 'execution';
      session.output = null;
      session.error = null;
      await this.save(session);
      await this.runSteps(session, targetFlow);
      const lastRecord = executedFrame.history.at(-1);
      return {
        sessionId: session.id,
        status: session.status,
        output: structuredClone(session.output),
        result: structuredClone(lastRecord?.result ?? null),
      };
    }));
  }

  /** Bootstraps a new idle session with optional pre-seeded state and returns its sessionId and continuation token without making model calls. */
  async createSession(options: CreateSessionOptions<StateSchema> = {}): Promise<CreateSessionResult> {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_REQUEST', 'createSession options must be an object', 400);
    }
    if (options.sessionId !== undefined) {
      if (typeof options.sessionId !== 'string') {
        throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
      }
      validateId(options.sessionId);
    }
    let extraState: StateData = {};
    if (options.state !== undefined) {
      if (options.state instanceof State) {
        extraState = options.state.toJSON();
      } else {
        const proto = options.state && typeof options.state === 'object' && !Array.isArray(options.state)
          ? Object.getPrototypeOf(options.state)
          : undefined;
        if (proto !== Object.prototype && proto !== null) {
          throw new DjinnError('INVALID_STATE', 'Session state must be a plain JSON object or State instance', 400);
        }
        assertJson(options.state);
        extraState = structuredClone(options.state) as StateData;
      }
    }
    const id = options.sessionId ?? randomUUID();
    const mergedState: StateData = { ...this.initialState.toJSON(), ...extraState };
    return this.logs.run({ sessionId: id }, () => this.store.exclusive(id, async () => {
      const existing = await this.store.load(id);
      if (existing) {
        throw new DjinnError('SESSION_EXISTS', 'Session already exists', 409, id);
      }
      const token = `${id}.${randomBytes(32).toString('base64url')}`;
      const session: Session = {
        version: 1,
        id,
        state: mergedState,
        input: null,
        status: 'idle',
        phase: null,
        active: null,
        suspended: [],
        archive: [],
        pending: null,
        token: { hash: hash(token), expiresAt: Date.now() + this.ttl, generation: 1 },
        generation: 1,
        output: null,
        error: null,
      };
      await this.save(session);
      this.logs.emit('info', 'session.created', { generation: session.generation, bootstrapped: true });
      return { sessionId: id, token };
    }));
  }

  /** Trusted administrative recovery. Never expose directly without authorization.
   * Does not execute application code; issues a replacement continuation token.
   */
  async recover(id: string, options: RecoveryOptions = {}): Promise<InteractionResult> {
    validateId(id);
    return this.logs.run({ sessionId: id, recoveryId: randomUUID() }, () => this.store.exclusive(id, async () => {
      this.logs.emit('warn', 'recovery.started', { runAction: options.run?.action ?? null, retryCompensation: options.retryCompensation ?? false });
      const session = await this.load(id);
      const last = session.active?.history.at(-1);
      if (last && ['running', 'failed'].includes(last.status)) {
        if (!options.run) throw new DjinnError('RECOVERY_REQUIRED', 'Reconcile the uncertain or failed run explicitly', 409, id);
        if (options.run.action === 'retry') last.status = 'retry';
        else {
          this.validateTransition(session, options.run.outcome);
          last.status = 'completed';
          last.result = options.run.outcome.result ?? null;
          last.transition = structuredClone(options.run.outcome);
          this.apply(session, options.run.outcome);
        }
      }
      if (session.phase === 'compensation') {
        const uncertain = session.active?.history.some(record => record.undo === 'running' || record.undo === 'failed');
        if (uncertain && !options.retryCompensation) throw new DjinnError('RECOVERY_REQUIRED', 'Reconcile compensation before authorizing a retry', 409, id);
        if (options.retryCompensation) {
          for (const record of session.active?.history ?? []) {
            if (record.undo === 'running' || record.undo === 'failed') record.undo = 'pending';
          }
        }
        session.status = 'waiting';
      } else {
        if (session.phase === 'selection') session.pending = null;
        session.phase = null;
        session.status = session.active ? 'waiting' : 'idle';
      }
      session.error = null;
      const result = await this.issue(session);
      this.logs.emit('info', 'recovery.completed', { status: session.status });
      return result;
    }));
  }

  /** Programmatically rolls back the active flow in a session, executing step undos in reverse order. */
  async rollback(sessionId: string): Promise<void> {
    validateId(sessionId);
    return this.logs.run({ sessionId, action: 'rollback' }, () =>
      this.store.exclusive(sessionId, async () => {
        const session = await this.load(sessionId, 'SESSION_NOT_FOUND', 404);
        if (!session.active) return;
        session.phase = 'compensation';
        await this.save(session);
        await this.compensate(session);
      }),
    );
  }

  middleware(options: MiddlewareOptions = {}): DjinnMiddleware {
    return createMiddleware(request => this.interact(request), options);
  }

  private async load(id: string, missingCode = 'INVALID_TOKEN', missingStatus = 401): Promise<Session> {
    try {
      const session = await this.store.load(id);
      if (!session) throw new DjinnError(missingCode, 'Unknown session', missingStatus, id);
      validateSession(session, id);
      this.logs.emit('debug', 'session.loaded', { flowId: session.active?.flow ?? null, stepId: session.active?.position ?? null, status: session.status, phase: session.phase, generation: session.generation });
      return session;
    } catch (error) {
      this.logs.emit('error', 'session.load.failed', { code: error instanceof DjinnError ? error.code : 'STORAGE_ERROR' });
      if (error instanceof DjinnError) throw error;
      throw new DjinnError('STORAGE_ERROR', 'Session could not be loaded', 503, id);
    }
  }

  private async save(session: Session): Promise<void> {
    const started = Date.now();
    try {
      assertJson(session); await this.store.save(session);
      this.logs.emit('debug', 'session.saved', { flowId: session.active?.flow ?? null, stepId: session.active?.position ?? null, status: session.status, phase: session.phase, durationMs: Date.now() - started });
    } catch {
      this.logs.emit('error', 'session.save.failed', { status: session.status, phase: session.phase, durationMs: Date.now() - started });
      throw new DjinnError('STORAGE_ERROR', 'Session could not be persisted; reconcile before recovery', 503, session.id);
    }
  }

  private async issue(session: Session, recordConversation = false, userInput?: Json): Promise<InteractionResult> {
    if (recordConversation && session.lastInteraction?.outcome !== 'selection_failed' && this.conversationLimit > 0) {
      const text = (value: Json): string => typeof value === 'string' ? value
        : value && !Array.isArray(value) && typeof value === 'object' && typeof value.message === 'string'
          ? value.message : JSON.stringify(value);
      session.conversation = this.boundConversation([...(session.conversation ?? []),
        { role: 'user', content: text(userInput === undefined ? session.input : userInput) }, { role: 'assistant', content: text(session.output) }]);
    } else session.conversation = this.boundConversation(session.conversation ?? []);
    const token = `${session.id}.${randomBytes(32).toString('base64url')}`;
    session.generation += 1;
    session.token = { hash: hash(token), expiresAt: Date.now() + this.ttl, generation: session.generation };
    await this.save(session);
    this.logs.emit('debug', 'token.issued', { flowId: session.active?.flow ?? null, stepId: session.active?.position ?? null, generation: session.generation, ttlMs: this.ttl });
    return {
      sessionId: session.id, status: session.status, output: structuredClone(session.output), token,
      ...structuredClone(session.lastInteraction ?? { outcome: 'executed' as const, error: null }),
    };
  }

  private boundConversation(messages: ConversationMessage[]): ConversationMessage[] {
    if (this.conversationLimit === 0) return [];
    let remaining = 12_000;
    const bounded: ConversationMessage[] = [];
    for (let index = messages.length - 1; index >= 0 && bounded.length < this.conversationLimit && remaining > 0; index--) {
      const message = messages[index]!;
      const content = message.content.slice(0, Math.min(4_000, remaining));
      if (!content) continue;
      remaining -= content.length;
      bounded.unshift({ role: message.role, content });
    }
    return bounded;
  }

  private validateFlow(flow: Flow<StepExtras, SubStepExtras, StateSchema>): Flow<StepExtras, SubStepExtras, StateSchema> {
    if (!flow || typeof flow !== 'object' || typeof flow.id !== 'string' || !flow.id || !flow.steps || typeof flow.steps !== 'object' || !own(flow.steps, flow.initial)) {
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

  private frame(flow: string, startStep?: string, extraFlow?: Flow<StepExtras, SubStepExtras, StateSchema>): Frame {
    return { id: randomUUID(), flow, position: startStep ?? this.flow(flow, extraFlow).initial, history: [], status: 'active' };
  }

  private flow(id: string, extraFlow?: Flow<StepExtras, SubStepExtras, StateSchema>): Flow<StepExtras, SubStepExtras, StateSchema> {
    const flow = extraFlow?.id === id ? extraFlow : this.flows.get(id) ?? this.executedFlows.get(id);
    if (!flow) throw new DjinnError('CATALOG_CHANGED', 'Persisted flow is unavailable; restore its definition before recovery', 409);
    return flow;
  }

  private normalizeSelectionProblem(error: unknown): InteractionProblem {
    if (this.adapter.normalizeSelectionError) return this.adapter.normalizeSelectionError(error);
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
      message: 'The assistant could not route that request. Please rephrase it.',
      statusCode: 502,
      retryable: false,
    };
  }

  private async select(session: Session): Promise<boolean> {
    const active = session.active?.flow ?? null;
    const permitted = [...this.flows.values()].filter(flow =>
      active === null
        ? flow.routable !== false
        : flow.id === active || own(flow.interrupts ?? {}, active),
    );
    let decision: RoutingDecision;
    this.logs.emit('debug', 'flow.selection.started', { activeFlow: active, permittedFlows: permitted.map(flow => flow.id) });
    const recentFlows: FlowTransition[] = [...session.archive, ...session.suspended]
      .slice(-2)
      .map(frame => ({ flow: frame.flow, status: frame.status }));
    const previousReply = session.conversation?.filter(message => message.role === 'assistant').at(-1)?.content.slice(0, 512) ?? null;
    try {
      if (this.deadline.expired) {
        throw new DjinnError('INTERACTION_TIMEOUT', 'This interaction took too long. Please try your message again.', 504);
      }
      const waitingStep = session.active?.position ? this.flow(session.active.flow).steps[session.active.position] : undefined;
      const lastTransition = session.active?.history.at(-1)?.transition;
      const waitInstructions = lastTransition?.type === 'wait' && typeof lastTransition.instructions === 'string' && lastTransition.instructions.trim()
        ? lastTransition.instructions.trim()
        : undefined;
      decision = await this.logs.run({ flowId: active, stepId: session.active?.position ?? null }, () => this.adapter.select({
        input: structuredClone(session.input),
        activeFlow: active,
        stepInstructions: waitingStep ? (waitInstructions ?? waitingStep.instructions?.trim() ?? null) : null,
        recentFlows,
        previousReply,
        conversation: this.boundConversation(session.conversation ?? []),
        flows: permitted.map(({ id, description }) => ({ id, description })),
      }));
      if (decision.type === 'flow') {
        const selectedId = decision.flow;
        if (!permitted.some(flow => flow.id === selectedId)) {
          throw new DjinnError('MODEL_SELECTION_NOT_PERMITTED', 'The assistant selected an unavailable task. Please rephrase your request.', 502);
        }
      }
    } catch (error) {
      const problem = this.normalizeSelectionProblem(error);
      session.phase = null;
      session.status = session.active ? 'waiting' : 'idle';
      session.error = problem.code;
      session.output = problem.message;
      session.lastInteraction = { outcome: 'selection_failed', error: problem };
      this.logs.emit(problem.retryable ? 'warn' : 'error', 'flow.selection.failed', { code: problem.code, retryable: problem.retryable });
      return false;
    }
    if (decision.type === 'clarify') {
      this.stream.emit({ type: 'flow.selected', flow: active, decision: 'clarify' });
      this.logs.emit('info', 'flow.clarification_required', { activeFlow: active });
      return this.handleClarify(session, 'clarification_required', 'Could you clarify what you would like to do?');
    }
    const selected = decision.type === 'flow' ? decision.flow : null;
    this.logs.emit('info', 'flow.selected', { selectedFlow: selected, activeFlow: active });
    if (decision.type === 'no_match' || (selected === null && active === null)) {
      this.stream.emit({ type: 'flow.selected', flow: null, decision: 'no_match' });
      this.logs.emit('info', 'flow.no_match');
      return this.handleClarify(session, 'no_match', 'I could not match that request to an available task. Please clarify what you would like to do.');
    }
    this.stream.emit({
      type: 'flow.selected',
      flow: selected ?? active,
      decision: decision.type === 'flow' ? 'flow' : 'continue',
    });
    if (selected && selected === active) {
      const activeFrame = session.active!;
      const activeStep = activeFrame.position ? this.flow(active).steps[activeFrame.position] : undefined;
      if (activeStep?.onReselect && activeFrame.position) {
        const reselectData = { flowId: active, stepId: activeFrame.position };
        let reselectResult: ReselectResult | void;
        try {
          reselectResult = await this.logs.run(reselectData, () =>
            this.withReselectContext(session, activeFrame.position!, activeStep.instructions, context => activeStep.onReselect!(context)),
          );
          if (reselectResult !== undefined && reselectResult.type !== 'restart') {
            this.validateResumeResult(session, reselectResult);
          }
          assertJson(session.state);
        } catch (error) {
          this.logs.emit('error', 'step.reselect.failed', { ...reselectData, code: error instanceof DjinnError ? error.code : 'STEP_FAILED' });
          await this.fail(session, 'STEP_FAILED', 'failed');
          return false;
        }
        if (reselectResult !== undefined && reselectResult.type !== 'restart') {
          if (reselectResult.output !== undefined) session.output = structuredClone(reselectResult.output);
          if (reselectResult.type === 'wait') {
            if (reselectResult.resume !== undefined) activeFrame.position = reselectResult.resume;
            session.phase = null;
            session.status = 'waiting';
            session.lastInteraction = { outcome: 'executed', error: null };
            return false;
          }
          if (reselectResult.type === 'next') {
            activeFrame.position = reselectResult.step;
            session.phase = 'execution';
            await this.save(session);
            return true;
          }
          if (reselectResult.type === 'complete') {
            activeFrame.position = null;
            session.phase = 'execution';
            await this.save(session);
            return true;
          }
        }
      }

      session.pending = { flow: active, mode: 'compensate' };
      this.logs.emit('info', 'flow.restarted', { flowId: active });
      session.phase = 'compensation';
      await this.save(session);
      await this.compensate(session, 'restarted', active);
    } else if (selected && selected !== active) {
      if (active) {
        session.pending = { flow: selected, mode: this.flow(selected).interrupts![active]! };
        this.logs.emit('info', 'flow.interruption', { fromFlow: active, toFlow: selected, policy: session.pending.mode });
        await this.save(session);
        if (session.pending.mode === 'compensate') {
          session.phase = 'compensation';
          await this.save(session);
          await this.compensate(session, 'interrupted', selected);
        } else {
          session.active!.status = 'suspended';
          (session.active!.interruptedBy ??= []).push(selected);
          session.suspended.push(session.active!);
          session.active = this.frame(selected);
          session.pending = null;
          await this.save(session);
        }
      } else session.active = this.frame(selected);
    }
    session.phase = 'execution';
    await this.save(session);
    return true;
  }

  private async handleClarify(
    session: Session,
    reason: 'clarification_required' | 'no_match',
    defaultOutput: string,
  ): Promise<boolean> {
    const activeFrame = session.active;
    const activeStep = activeFrame?.position ? this.flow(activeFrame.flow).steps[activeFrame.position] : undefined;
    if (activeStep?.onClarify && activeFrame?.position) {
      const clarifyData = { flowId: activeFrame.flow, stepId: activeFrame.position, reason };
      let clarifyResult: ClarifyResult | void;
      try {
        clarifyResult = await this.logs.run(clarifyData, () =>
          this.withClarifyContext(session, reason, activeFrame.position!, activeStep.instructions, context => activeStep.onClarify!(context)),
        );
        if (clarifyResult !== undefined) {
          this.validateResumeResult(session, clarifyResult);
        }
        assertJson(session.state);
      } catch (error) {
        this.logs.emit('error', 'step.clarify.failed', { ...clarifyData, code: error instanceof DjinnError ? error.code : 'STEP_FAILED' });
        await this.fail(session, 'STEP_FAILED', 'failed');
        return false;
      }
      if (clarifyResult !== undefined) {
        if (clarifyResult.output !== undefined) session.output = structuredClone(clarifyResult.output);
        if (clarifyResult.type === 'next') {
          activeFrame.position = clarifyResult.step;
          session.phase = 'execution';
          session.lastInteraction = { outcome: 'executed', error: null };
          await this.save(session);
          return true;
        }
        if (clarifyResult.type === 'complete') {
          activeFrame.position = null;
          session.phase = 'execution';
          session.lastInteraction = { outcome: 'executed', error: null };
          await this.save(session);
          return true;
        }
        if (clarifyResult.type === 'wait') {
          if (clarifyResult.resume !== undefined) activeFrame.position = clarifyResult.resume;
          if (clarifyResult.output === undefined) session.output = defaultOutput;
          session.phase = null;
          session.status = 'waiting';
          session.lastInteraction = { outcome: reason, error: null };
          return false;
        }
      }
    }
    session.phase = null;
    session.status = session.active ? 'waiting' : 'idle';
    session.output = defaultOutput;
    session.lastInteraction = { outcome: reason, error: null };
    return false;
  }

  private async withContext<T>(
    session: Session,
    record: ExecutionRecord,
    operation: (context: StepContext<StepExtras, SubStepExtras, StateSchema>) => T | Promise<T>,
    extraFlow?: Flow<StepExtras, SubStepExtras, StateSchema>,
    inputOverride?: Json,
  ): Promise<T> {
    let active = true;
    const pending = new Set<Promise<unknown>>();
    const tracked = new Set<Promise<unknown>>();
    const assertActive = (): void => {
      if (!active) throw new DjinnError('SUBSTEP_CONTEXT_CLOSED', 'Substeps may only run during their parent invocation');
    };
    const track = <U>(call: Promise<U>): Promise<U> => {
      tracked.add(call);
      void call.then(() => tracked.delete(call), () => tracked.delete(call));
      return call;
    };
    const stepInstructions = this.flow(session.active!.flow, extraFlow).steps[record.step]!.instructions;
    const stepExtras = this.adapter.createStepExtras({
      executionId: record.id,
      ...(stepInstructions !== undefined ? { instructions: stepInstructions } : {}),
      assertActive,
      track,
      logs: this.logs,
      deadline: this.deadline,
      stream: this.stream,
    });
    const emit = (event: StreamEvent): void => {
      this.stream.emit(event);
    };
    const liveState = new State<StateSchema>(session.state as Partial<StateSchema>, assertActive);
    const context = {
      sessionId: session.id,
      executionId: record.id,
      input: structuredClone(inputOverride !== undefined ? inputOverride : record.input),
      state: liveState,
      history: structuredClone(session.active!.history.filter(item => item.status === 'completed')),
      conversation: this.boundConversation(session.conversation ?? []),
      interruptedBy: session.active!.interruptedBy ? [...session.active!.interruptedBy] : [],
      signal: this.deadline.signal,
      emit,
      ...stepExtras,
      runSubStep: (step, input) => {
        const work = (async () => {
          assertActive();
          assertJson(input);
          if (step.instructions !== undefined && (typeof step.instructions !== 'string' || !step.instructions.trim())) {
            throw new DjinnError('INVALID_SUBSTEP', 'Substep instructions must be nonempty when provided', 400);
          }
          let childActive = true;
          const childTracked = new Set<Promise<unknown>>();
          const assertChildActive = (): void => {
            assertActive();
            if (!childActive) throw new DjinnError('SUBSTEP_CONTEXT_CLOSED', 'The substep invocation has finished');
          };
          const trackChild = <U>(call: Promise<U>): Promise<U> => {
            childTracked.add(call);
            void call.then(() => childTracked.delete(call), () => childTracked.delete(call));
            return call;
          };
          return this.logs.run({ executionId: record.id, substep: step.constructor.name }, async () => {
            const started = Date.now();
            this.logs.emit('debug', 'substep.started');
            try {
              const subExtras = this.adapter.createSubStepExtras({
                executionId: record.id,
                ...(step.instructions !== undefined ? { instructions: step.instructions } : {}),
                assertActive: assertChildActive,
                track: trackChild,
                logs: this.logs,
                deadline: this.deadline,
                stream: this.stream,
              });
              const result = await step.run({
                sessionId: session.id,
                executionId: record.id,
                input: structuredClone(input),
                signal: this.deadline.signal,
                emit,
                ...subExtras,
              });
              if (childTracked.size > 0) throw new DjinnError('UNAWAITED_MODEL_CALL', 'Substep returned with unfinished model calls');
              assertActive();
              assertJson(result);
              this.logs.emit('debug', 'substep.completed', { durationMs: Date.now() - started });
              return structuredClone(result);
            } catch (error) {
              this.logs.emit('error', 'substep.failed', { code: error instanceof DjinnError ? error.code : 'SUBSTEP_FAILED', durationMs: Date.now() - started });
              throw error;
            } finally {
              childActive = false;
              await Promise.allSettled([...childTracked]);
            }
          });
        })();
        pending.add(work);
        void work.then(() => pending.delete(work), () => pending.delete(work));
        return work;
      },
    } as StepContext<StepExtras, SubStepExtras, StateSchema>;
    try {
      const result = await operation(context);
      if (tracked.size > 0) throw new DjinnError('UNAWAITED_MODEL_CALL', 'Step returned with unfinished model calls');
      if (pending.size > 0) {
        this.logs.emit('error', 'substep.unawaited', { executionId: record.id, count: pending.size });
        throw new DjinnError('UNAWAITED_SUBSTEP', 'Parent returned with unfinished substeps');
      }
      session.state = liveState.toJSON();
      return result;
    } finally {
      active = false;
      await Promise.allSettled([...pending, ...tracked]);
    }
  }

  private async withHookScope<T>(
    session: Session,
    instructions: string | undefined,
    buildContext: (extras: StepExtras, state: State<StateSchema>) => T,
    operation: (context: T) => unknown,
  ): Promise<unknown> {
    let active = true;
    const tracked = new Set<Promise<unknown>>();
    const assertActive = (): void => {
      if (!active) throw new DjinnError('STEP_CONTEXT_CLOSED', 'The step invocation has finished');
    };
    const track = <U>(call: Promise<U>): Promise<U> => {
      tracked.add(call);
      void call.then(() => tracked.delete(call), () => tracked.delete(call));
      return call;
    };
    const extras = this.adapter.createStepExtras({
      executionId: randomUUID(),
      ...(instructions !== undefined ? { instructions } : {}),
      assertActive,
      track,
      logs: this.logs,
      deadline: this.deadline,
      stream: this.stream,
    });
    const liveState = new State<StateSchema>(session.state as Partial<StateSchema>, assertActive);
    try {
      const result = await operation(buildContext(extras, liveState));
      if (tracked.size > 0) throw new DjinnError('UNAWAITED_MODEL_CALL', 'Step returned with unfinished model calls');
      session.state = liveState.toJSON();
      return result;
    } finally {
      active = false;
      await Promise.allSettled([...tracked]);
    }
  }

  private async withResumeContext(
    session: Session,
    interruptedBy: string,
    stepId: string,
    instructions: string | undefined,
    operation: (context: ResumeContext<StepExtras, StateSchema>) => ResumeResult | void | Promise<ResumeResult | void>,
  ): Promise<ResumeResult | void> {
    return this.withHookScope<ResumeContext<StepExtras, StateSchema>>(
      session,
      instructions,
      (extras, state) => ({
        sessionId: session.id,
        flow: session.active!.flow,
        step: stepId,
        interruptedBy,
        interruptions: [...(session.active!.interruptedBy ?? [interruptedBy])],
        interruptionOutput: structuredClone(session.output),
        state,
        conversation: this.boundConversation(session.conversation ?? []),
        ...extras,
      }),
      operation,
    ) as Promise<ResumeResult | void>;
  }

  private async withClarifyContext(
    session: Session,
    reason: 'clarification_required' | 'no_match',
    stepId: string,
    instructions: string | undefined,
    operation: (context: ClarifyContext<StepExtras, StateSchema>) => ClarifyResult | void | Promise<ClarifyResult | void>,
  ): Promise<ClarifyResult | void> {
    return this.withHookScope<ClarifyContext<StepExtras, StateSchema>>(
      session,
      instructions,
      (extras, state) => ({
        sessionId: session.id,
        flow: session.active!.flow,
        step: stepId,
        input: structuredClone(session.input),
        reason,
        state,
        conversation: this.boundConversation(session.conversation ?? []),
        ...extras,
      }),
      operation,
    ) as Promise<ClarifyResult | void>;
  }

  private async withReselectContext(
    session: Session,
    stepId: string,
    instructions: string | undefined,
    operation: (context: ReselectContext<StepExtras, StateSchema>) => ReselectResult | void | Promise<ReselectResult | void>,
  ): Promise<ReselectResult | void> {
    return this.withHookScope<ReselectContext<StepExtras, StateSchema>>(
      session,
      instructions,
      (extras, state) => ({
        sessionId: session.id,
        flow: session.active!.flow,
        step: stepId,
        input: structuredClone(session.input),
        state,
        conversation: this.boundConversation(session.conversation ?? []),
        ...extras,
      }),
      operation,
    ) as Promise<ReselectResult | void>;
  }

  private async withCancelContext(
    session: Session,
    reason: 'rollback' | 'interrupted' | 'restarted' | 'failed',
    interruptedBy: string | null,
    stepId: string,
    instructions: string | undefined,
    operation: (context: CancelContext<StepExtras, StateSchema>) => CancelResult | void | Promise<CancelResult | void>,
  ): Promise<CancelResult | void> {
    return this.withHookScope<CancelContext<StepExtras, StateSchema>>(
      session,
      instructions,
      (extras, state) => ({
        sessionId: session.id,
        flow: session.active!.flow,
        step: stepId,
        reason,
        interruptedBy,
        state,
        conversation: this.boundConversation(session.conversation ?? []),
        ...extras,
      }),
      operation,
    ) as Promise<CancelResult | void>;
  }

  private validateResumeResult(session: Session, result: ResumeResult, extraFlow?: Flow<StepExtras, SubStepExtras, StateSchema>): void {
    assertJson(result);
    if (!result || typeof result !== 'object' || !['next', 'wait', 'complete'].includes(result.type)) {
      throw new Error('Invalid resume result');
    }
    const next = result.type === 'next' ? result.step : result.type === 'wait' ? (result.resume ?? null) : null;
    if (next !== null && !own(this.flow(session.active!.flow, extraFlow).steps, next)) {
      throw new Error('Unknown resume transition target');
    }
  }

  private resolveNextStep(
    session: Session,
    extraFlow?: Flow<StepExtras, SubStepExtras, StateSchema>,
  ): string | null {
    const flow = this.flow(session.active!.flow, extraFlow);
    const current = session.active!.position;
    if (!current) return null;
    const keys = Object.keys(flow.steps);
    const idx = keys.indexOf(current);
    if (idx === -1 || idx + 1 >= keys.length) return null;
    return keys[idx + 1]!;
  }

  private validateTransition(session: Session, result: StepResult, extraFlow?: Flow<StepExtras, SubStepExtras, StateSchema>): void {
    assertJson(result);
    if (!validOutcome(result)) throw new Error('Invalid step result');
    if (result.type === 'delegate') {
      if (session.suspended.length >= 16) {
        throw new Error('Maximum delegation depth exceeded');
      }
      const parentFlow = this.flow(session.active!.flow, extraFlow);
      if (!own(parentFlow.steps, result.next)) {
        throw new Error('Unknown delegation next step');
      }
      const targetFlowId = result.flow ?? session.active!.flow;
      const targetFlow = this.flow(targetFlowId, extraFlow);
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
    if (result.type === 'next' && result.step === undefined) {
      if (this.resolveNextStep(session, extraFlow) === null) {
        throw new Error('No next step available in flow');
      }
      return;
    }
    const next = result.type === 'next' ? (result.step ?? null) : result.type === 'wait' ? result.resume : null;
    if (next !== null && !own(this.flow(session.active!.flow, extraFlow).steps, next)) {
      throw new Error('Unknown transition target');
    }
  }

  private apply(session: Session, result: StepResult, extraFlow?: Flow<StepExtras, SubStepExtras, StateSchema>): void {
    if (result.type === 'delegate') {
      const parent = session.active!;
      const targetFlowId = result.flow ?? parent.flow;
      const targetFlow = this.flow(targetFlowId, extraFlow);
      const targetStepId = result.step ?? targetFlow.initial;
      parent.position = result.next;
      parent.status = 'suspended';
      parent.delegated = true;
      session.suspended.push(parent);
      session.active = this.frame(targetFlowId, targetStepId, extraFlow);
      if (result.input !== undefined) session.input = structuredClone(result.input);
      if (result.output !== undefined) session.output = structuredClone(result.output);
      this.logs.emit('info', 'flow.delegated', {
        fromFlow: parent.flow,
        nextStep: result.next,
        toFlow: targetFlowId,
        toStep: targetStepId,
        depth: session.suspended.length,
      });
      return;
    }
    session.active!.position =
      result.type === 'complete' || result.type === 'fail'
        ? null
        : result.type === 'wait'
          ? result.resume
          : result.step ?? this.resolveNextStep(session, extraFlow);
    if (result.output !== undefined) session.output = structuredClone(result.output);
    if (result.type === 'wait') session.status = 'waiting';
  }

  private async runSteps(
    session: Session,
    extraFlow?: Flow<StepExtras, SubStepExtras, StateSchema>,
    transientInput?: Json,
  ): Promise<void> {
    let pendingTransientInput = transientInput;
    if (session.phase === 'compensation') {
      const reason = session.pending
        ? session.pending.flow === session.active?.flow
          ? 'restarted'
          : 'interrupted'
        : 'rollback';
      await this.compensate(session, reason, session.pending?.flow ?? null);
    }
    let count = 0;
    while (session.active) {
      if (session.active.position === null) {
        const completedFrame = session.active;
        const completedFlowId = completedFrame.flow;
        const lastCompleted = completedFrame.history.at(-1);
        const delegatedReturnValue = lastCompleted?.transition && 'result' in lastCompleted.transition && lastCompleted.transition.result !== undefined
          ? lastCompleted.result
          : session.output;
        completedFrame.status = 'completed';
        this.logs.emit('info', 'flow.completed', { flowId: completedFlowId, steps: completedFrame.history.length });
        session.archive.push(completedFrame);
        session.active = session.suspended.pop() ?? null;
        if (session.active) {
          session.active.status = 'active';
          if (session.active.delegated === true) {
            delete session.active.delegated;
            session.input = structuredClone(delegatedReturnValue);
            session.phase = 'execution';
            this.logs.emit('info', 'flow.delegation.returned', {
              flowId: session.active.flow,
              stepId: session.active.position,
              fromFlow: completedFlowId,
            });
            this.stream.emit({
              type: 'delegate.end',
              flow: session.active.flow,
              step: session.active.position,
              fromFlow: completedFlowId,
            });
            await this.save(session);
            continue;
          }
          this.logs.emit('info', 'flow.resumed', { flowId: session.active.flow, stepId: session.active.position, interruptedBy: completedFlowId });
          const resumedFrame = session.active;
          const resumedStep = resumedFrame.position ? this.flow(resumedFrame.flow, extraFlow).steps[resumedFrame.position] : undefined;
          if (resumedStep?.onResume && resumedFrame.position) {
            const resumeData = { flowId: resumedFrame.flow, stepId: resumedFrame.position, interruptedBy: completedFlowId };
            let resumeResult: ResumeResult | void;
            try {
              resumeResult = await this.logs.run(resumeData, () =>
                this.withResumeContext(session, completedFlowId, resumedFrame.position!, resumedStep.instructions, context => resumedStep.onResume!(context)),
              );
              if (resumeResult !== undefined) {
                this.validateResumeResult(session, resumeResult, extraFlow);
              }
              assertJson(session.state);
            } catch (error) {
              this.logs.emit('error', 'step.resume.failed', { ...resumeData, code: error instanceof DjinnError ? error.code : 'STEP_FAILED' });
              await this.fail(session, 'STEP_FAILED', 'failed');
              return;
            }
            if (resumeResult !== undefined) {
              if (resumeResult.output !== undefined) session.output = structuredClone(resumeResult.output);
              if (resumeResult.type === 'next') {
                resumedFrame.position = resumeResult.step;
                delete resumedFrame.interruptedBy;
                session.phase = 'execution';
                await this.save(session);
                continue;
              }
              if (resumeResult.type === 'complete') {
                resumedFrame.position = null;
                delete resumedFrame.interruptedBy;
                await this.save(session);
                continue;
              }
              if (resumeResult.type === 'wait' && resumeResult.resume !== undefined) {
                resumedFrame.position = resumeResult.resume;
              }
            }
          }
          session.status = 'waiting';
        } else session.status = 'completed';
        session.phase = null;
        await this.save(session);
        return;
      }
      if (this.deadline.expired) await this.fail(session, 'INTERACTION_TIMEOUT', 'recovery_required');
      if (++count > this.maxSteps) { await this.fail(session, 'STEP_LIMIT', 'recovery_required'); return; }
      const frame = session.active;
      const step = this.flow(frame.flow, extraFlow).steps[frame.position!]!;
      if (!step) { await this.fail(session, 'CATALOG_CHANGED', 'recovery_required'); return; }
      let record = frame.history.at(-1);
      if (record?.status !== 'retry') {
        record = { id: randomUUID(), step: frame.position!, input: structuredClone(session.input), status: 'running', result: null, transition: null, undo: 'pending' };
        frame.history.push(record);
      } else record.status = 'running';
      session.phase = 'execution';
      await this.save(session);
      if (this.deadline.expired) {
        record.status = 'retry';
        await this.fail(session, 'INTERACTION_TIMEOUT', 'recovery_required');
      }
      const started = Date.now();
      const stepData = { flowId: frame.flow, stepId: record.step, executionId: record.id };
      this.logs.emit('debug', 'step.started', stepData);
      this.stream.emit({ type: 'step.start', flow: frame.flow, step: record.step, executionId: record.id });
      const stepInput = pendingTransientInput;
      pendingTransientInput = undefined;
      let result: StepResult;
      try {
        result = await this.logs.run(stepData, () => this.withContext(session, record, context => step.onExecute(context), extraFlow, stepInput));
        this.validateTransition(session, result, extraFlow);
        assertJson(session.state);
      } catch (error) {
        this.logs.emit('error', 'step.failed', { ...stepData, code: error instanceof DjinnError ? error.code : 'STEP_FAILED', durationMs: Date.now() - started });
        record.status = 'failed'; await this.fail(session, 'STEP_FAILED', 'failed'); return;
      }
      if (result.type === 'fail') {
        record.status = 'failed';
        record.result = structuredClone(result.result ?? null);
        record.transition = structuredClone(result);
        if (frame.interruptedBy) delete frame.interruptedBy;
        if (result.output !== undefined) session.output = structuredClone(result.output);
        session.phase = 'compensation';
        await this.save(session);
        this.logs.emit('info', 'step.completed', { ...stepData, transition: result.type, nextStep: null, durationMs: Date.now() - started });
        this.stream.emit({ type: 'step.end', flow: frame.flow, step: record.step, executionId: record.id, transition: result.type });
        const failedFlowId = frame.flow;
        const failureReturnValue = result.result !== undefined ? result.result : session.output;
        const resumedDelegatedParent = await this.compensate(session, 'failed', null, extraFlow, failureReturnValue, failedFlowId);
        if (resumedDelegatedParent) continue;
        return;
      }
      record.status = 'completed';
      record.result = structuredClone(result.result ?? null);
      record.transition = structuredClone(result);
      if (frame.interruptedBy) delete frame.interruptedBy;
      this.apply(session, result, extraFlow);
      await this.save(session);
      this.logs.emit('info', 'step.completed', { ...stepData, transition: result.type, nextStep: frame.position, durationMs: Date.now() - started });
      this.stream.emit({ type: 'step.end', flow: frame.flow, step: record.step, executionId: record.id, transition: result.type });
      if (result.type === 'delegate' && session.active) {
        this.stream.emit({
          type: 'delegate.start',
          fromFlow: frame.flow,
          toFlow: session.active.flow,
          toStep: session.active.position ?? '',
          nextStep: result.next,
        });
      }
      if (result.type === 'wait') { session.phase = null; await this.save(session); return; }
    }
    session.phase = null;
    session.status = 'idle';
    await this.save(session);
  }

  private async compensate(
    session: Session,
    reason: 'rollback' | 'interrupted' | 'restarted' | 'failed' = 'rollback',
    interruptedBy: string | null = null,
    extraFlow?: Flow<StepExtras, SubStepExtras, StateSchema>,
    delegatedReturnValue?: Json,
    failedFlowId?: string,
  ): Promise<boolean> {
    this.logs.emit('info', 'compensation.started', { flowId: session.active!.flow, reason });
    this.stream.emit({ type: 'rollback.start', flow: session.active!.flow, reason });
    for (const record of [...session.active!.history].reverse()) {
      if (record.status !== 'completed' || record.undo === 'completed') continue;
      if (this.deadline.expired) await this.fail(session, 'INTERACTION_TIMEOUT', 'recovery_required');
      record.undo = 'running';
      await this.save(session);
      if (this.deadline.expired) {
        record.undo = 'pending';
        await this.fail(session, 'INTERACTION_TIMEOUT', 'recovery_required');
      }
      const started = Date.now();
      const undoData = { flowId: session.active!.flow, stepId: record.step, executionId: record.id };
      this.logs.emit('debug', 'compensation.step.started', undoData);
      try {
        const step = this.flow(session.active!.flow, extraFlow).steps[record.step];
        if (!step) throw new Error('Missing compensation step');
        if (step.onUndo) {
          await this.logs.run(undoData, () => this.withContext(session, record, context => step.onUndo!(context, structuredClone(record.result)), extraFlow));
        }
        assertJson(session.state);
      } catch (error) {
        this.logs.emit('error', 'compensation.step.failed', { ...undoData, code: error instanceof DjinnError ? error.code : 'COMPENSATION_FAILED', durationMs: Date.now() - started });
        record.undo = 'failed'; await this.fail(session, 'COMPENSATION_FAILED', 'compensation_failed'); return false;
      }
      record.undo = 'completed';
      await this.save(session);
      this.logs.emit('info', 'compensation.step.completed', { ...undoData, durationMs: Date.now() - started });
    }
    const activeFrame = session.active!;
    const activeStep = activeFrame.position ? this.flow(activeFrame.flow, extraFlow).steps[activeFrame.position] : undefined;
    if (activeStep?.onCancel && activeFrame.position) {
      const cancelData = { flowId: activeFrame.flow, stepId: activeFrame.position, reason, interruptedBy };
      try {
        const cancelResult = await this.logs.run(cancelData, () =>
          this.withCancelContext(session, reason, interruptedBy, activeFrame.position!, activeStep.instructions, context => activeStep.onCancel!(context)),
        );
        if (cancelResult !== undefined) {
          assertJson(cancelResult);
          if (cancelResult.output !== undefined) session.output = structuredClone(cancelResult.output);
        }
        assertJson(session.state);
      } catch (error) {
        this.logs.emit('error', 'step.cancel.failed', { ...cancelData, code: error instanceof DjinnError ? error.code : 'COMPENSATION_FAILED' });
        await this.fail(session, 'COMPENSATION_FAILED', 'compensation_failed');
        return false;
      }
    }
    this.logs.emit('info', 'compensation.completed', { flowId: session.active!.flow, reason });
    this.stream.emit({ type: 'rollback.end', flow: session.active!.flow, reason });
    session.active!.status = 'terminated';
    session.archive.push(session.active!);
    if (session.pending) {
      session.active = this.frame(session.pending.flow, undefined, extraFlow);
      session.pending = null;
      session.phase = 'execution';
      await this.save(session);
      return false;
    }
    session.active = session.suspended.pop() ?? null;
    if (session.active) {
      if (reason === 'failed' && session.active.delegated === true) {
        delete session.active.delegated;
        session.active.status = 'active';
        session.input = structuredClone(delegatedReturnValue ?? null);
        session.phase = 'execution';
        this.logs.emit('info', 'flow.delegation.returned', {
          flowId: session.active.flow,
          stepId: session.active.position,
          fromFlow: failedFlowId ?? activeFrame.flow,
        });
        this.stream.emit({
          type: 'delegate.end',
          flow: session.active.flow,
          step: session.active.position,
          fromFlow: failedFlowId ?? activeFrame.flow,
        });
        await this.save(session);
        return true;
      }
      delete session.active.delegated;
      session.active.status = 'active';
      session.status = 'waiting';
    } else {
      session.status = reason === 'failed' ? 'idle' : 'completed';
    }
    session.phase = null;
    await this.save(session);
    return false;
  }

  private async fail(session: Session, code: string, status: Session['status']): Promise<never> {
    this.logs.emit('error', 'execution.failed', { code, status, phase: session.phase, flowId: session.active?.flow ?? null, stepId: session.active?.position ?? null });
    session.status = status;
    session.error = code;
    await this.save(session);
    throw new DjinnError(code, 'Interaction stopped; trusted recovery is required', 409, session.id);
  }
}
