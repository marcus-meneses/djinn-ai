import type { SubStep } from './substep.js';
import type { Diagnostics } from './diagnostics.js';
import type { InteractionDeadline } from './deadline.js';
import type { LoggerInput } from './logger.js';
import type { State, StateData, StateSchemaRecord } from './state.js';
import type { FlowStore } from '../storage/flow-store.js';
import type { InteractionStore } from '../storage/interaction-store.js';
import type { EventStream, StreamEvent, StreamHandler } from './stream.js';
import type { SensitiveEscapeOptions } from './escape.js';
import {
  complete,
  delegate,
  fail,
  next,
  restart,
  wait,
  type NextOptions,
  type WaitOptions,
} from './transitions.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
/** Recent completed interaction text, separate from execution/compensation history. */
export type ConversationMessage = { role: 'user' | 'assistant'; content: string };

export type RoutingDecision =
  | { type: 'flow'; flow: string }
  | { type: 'continue' | 'no_match' | 'clarify' };

export interface FlowTransition {
  flow: string;
  status: Frame['status'];
}

export interface RoutingSelectionInput {
  input: Json;
  activeFlow: string | null;
  /** Instructions of the currently waiting step, or null when idle. */
  stepInstructions: string | null;
  flows: readonly { id: string; description: string }[];
  /** Last 2 flow transitions from archive and suspended stacks. */
  recentFlows: readonly FlowTransition[];
  /** Immediate previous assistant reply, or null if idle / no prior assistant reply. */
  previousReply: string | null;
  /** Preserved bounded conversation messages. */
  conversation: ConversationMessage[];
}

export interface AdapterScope {
  readonly executionId: string;
  readonly instructions?: string;
  readonly assertActive: () => void;
  readonly track: <T>(work: Promise<T>) => Promise<T>;
  readonly logs: Diagnostics;
  readonly deadline: InteractionDeadline;
  readonly stream: EventStream;
}

export interface RuntimeAdapter<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
> {
  /** Optional metadata emitted in runtime.initialized diagnostics. */
  readonly metadata?: Record<string, Json>;
  /** Optional secret values redacted from normal diagnostics. */
  readonly secrets?: readonly string[];
  /** Route an incoming user interaction to a permitted flow or action. */
  select(context: RoutingSelectionInput): Promise<RoutingDecision>;
  /** Inject adapter-specific capabilities onto StepContext and lifecycle hook contexts. */
  createStepExtras(scope: AdapterScope): StepExtras;
  /** Inject adapter-specific capabilities onto SubStepContext. */
  createSubStepExtras(scope: AdapterScope): SubStepExtras;
  /** Normalize an operational error thrown by select() into a safe InteractionProblem. */
  normalizeSelectionError?(error: unknown): InteractionProblem;
}

export type RuntimeAdapterFactory<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
> = (deps: { deadline: InteractionDeadline; logs: Diagnostics; stream: EventStream }) => RuntimeAdapter<StepExtras, SubStepExtras>;

export type StepResult =
  | { type: 'next'; step?: string; result?: Json; output?: Json }
  | { type: 'wait'; resume: string; instructions: string; sensitive?: false; result?: Json; output?: Json }
  | { type: 'wait'; resume: string; sensitive: true; instructions?: string; escapeOn?: SensitiveEscapeOptions; result?: Json; output?: Json }
  | { type: 'complete'; result?: Json; output?: Json }
  | { type: 'fail'; result?: Json; output?: Json }
  | { type: 'delegate'; flow?: string; step?: string; next: string; input?: Json; result?: Json; output?: Json };

export type ResumeResult =
  | { type: 'next'; step: string; output?: Json }
  | { type: 'wait'; resume?: string; output?: Json }
  | { type: 'complete'; output?: Json; result?: Json };

export type ClarifyResult =
  | { type: 'next'; step: string; output?: Json }
  | { type: 'wait'; resume?: string; output?: Json }
  | { type: 'complete'; output?: Json; result?: Json };

export type ReselectResult =
  | { type: 'restart' }
  | { type: 'next'; step: string; output?: Json }
  | { type: 'wait'; resume?: string; output?: Json }
  | { type: 'complete'; output?: Json; result?: Json };

export interface CancelResult {
  output?: Json;
}

export interface BaseResumeContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> {
  readonly sessionId: string;
  readonly flow: string;
  readonly step: string;
  readonly interruptedBy: string;
  readonly interruptions: readonly string[];
  readonly interruptionOutput: Json;
  readonly state: State<StateSchema>;
  readonly conversation: ConversationMessage[];
}

export type ResumeContext<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> = BaseResumeContext<StateSchema> & StepExtras;

export interface BaseClarifyContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> {
  readonly sessionId: string;
  readonly flow: string;
  readonly step: string;
  readonly input: Json;
  readonly reason: 'clarification_required' | 'no_match';
  readonly state: State<StateSchema>;
  readonly conversation: ConversationMessage[];
}

export type ClarifyContext<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> = BaseClarifyContext<StateSchema> & StepExtras;

export interface BaseReselectContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> {
  readonly sessionId: string;
  readonly flow: string;
  readonly step: string;
  readonly input: Json;
  readonly state: State<StateSchema>;
  readonly conversation: ConversationMessage[];
}

export type ReselectContext<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> = BaseReselectContext<StateSchema> & StepExtras;

export interface BaseCancelContext<StateSchema extends StateSchemaRecord<StateSchema> = StateData> {
  readonly sessionId: string;
  readonly flow: string;
  readonly step: string;
  readonly reason: 'rollback' | 'interrupted' | 'restarted' | 'failed' | 'aborted';
  readonly interruptedBy: string | null;
  readonly state: State<StateSchema>;
  readonly conversation: ConversationMessage[];
}

export type CancelContext<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> = BaseCancelContext<StateSchema> & StepExtras;

export interface BaseSubStepContext<Input extends Json = Json> {
  readonly sessionId: string;
  /** The parent execution ID; a substep has no independent execution record. */
  readonly executionId: string;
  readonly input: Input;
  /** Cooperative AbortSignal bound to the active interaction deadline. */
  readonly signal: AbortSignal;
  /** Emits an out-of-band stream event (or passes through as onEvent to nested agents). */
  readonly emit: (event: StreamEvent) => void;
}

export type SubStepContext<
  Input extends Json = Json,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
> = BaseSubStepContext<Input> & SubStepExtras;

export interface BaseStepContext<
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> {
  readonly sessionId: string;
  /** Stable across an explicitly authorized retry; forward to external APIs. */
  readonly executionId: string;
  readonly input: Json;
  readonly state: State<StateSchema>;
  readonly history: readonly ExecutionRecord[];
  readonly conversation: ConversationMessage[];
  /** Interrupting flow IDs that ran while this frame was suspended before this step resumed. */
  readonly interruptedBy: readonly string[];
  /** Cooperative AbortSignal bound to the active interaction deadline. */
  readonly signal: AbortSignal;
  /** Emits an out-of-band stream event (or passes through as onEvent to nested agents). */
  readonly emit: (event: StreamEvent) => void;
  /** Await local work inside this invocation. Its context is never persisted. */
  runSubStep<Input extends Json, Result extends Json>(
    step: SubStep<Input, Result, SubStepExtras>,
    input: Input,
  ): Promise<Result>;
}

export type StepContext<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> = BaseStepContext<SubStepExtras, StateSchema> & StepExtras;

export abstract class Step<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> {
  /** Transitions to another step in the current flow (or the next step in `flow.steps` when `step` is omitted). */
  static next(options: NextOptions = {}): Extract<StepResult, { type: 'next' }> {
    return next(options);
  }
  /** Pauses the current flow and waits for the next user turn at `resume`. */
  static wait(options: WaitOptions): Extract<StepResult, { type: 'wait' }> {
    return wait(options);
  }
  /** Optional natural-language guidance prepended to step model calls when present. */
  readonly instructions?: string;
  abstract onExecute(context: StepContext<StepExtras, SubStepExtras, StateSchema>): StepResult | Promise<StepResult>;
  /** Optional compensation hook invoked in reverse order on rollback, interruption, restart, or Flow.fail(). Defaults to a no-op. */
  onUndo?(context: StepContext<StepExtras, SubStepExtras, StateSchema>, result: Json): void | Promise<void>;
  /** Optional hook invoked immediately when a suspended frame resumes after an interrupting flow finishes. */
  onResume?(context: ResumeContext<StepExtras, StateSchema>): ResumeResult | void | Promise<ResumeResult | void>;
  /** Optional hook invoked when a waiting step receives a clarification_required or no_match routing outcome. */
  onClarify?(context: ClarifyContext<StepExtras, StateSchema>): ClarifyResult | void | Promise<ClarifyResult | void>;
  /** Optional hook invoked before rollback when the router re-selects the currently active flow midway. */
  onReselect?(context: ReselectContext<StepExtras, StateSchema>): ReselectResult | void | Promise<ReselectResult | void>;
  /** Optional hook invoked when an active flow is cancelled, rolled back, or restarted after onUndo completes. */
  onCancel?(context: CancelContext<StepExtras, StateSchema>): CancelResult | void | Promise<CancelResult | void>;
}

export interface Flow<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> {
  id: string;
  description: string;
  initial: string;
  steps: Record<string, Step<StepExtras, SubStepExtras, StateSchema>>;
  /** This flow may interrupt the listed target flows using these policies. */
  interrupts?: Record<string, 'suspend' | 'compensate'>;
  /** Whether top-level idle routing may select this flow directly (defaults to true). Set false for delegate-only helper flows. */
  routable?: boolean;
}

/** Flow-level lifecycle transition helpers (`Flow.complete`, `Flow.fail`, `Flow.delegate`, `Flow.restart`). */
export const Flow = {
  complete,
  fail,
  delegate,
  restart,
} as const;

export interface ExecutionRecord {
  id: string;
  step: string;
  input: Json;
  status: 'running' | 'completed' | 'failed' | 'retry' | 'aborted';
  result: Json;
  transition: StepResult | null;
  undo: 'pending' | 'running' | 'completed' | 'failed';
}

export interface Frame {
  id: string;
  flow: string;
  position: string | null;
  history: ExecutionRecord[];
  status: 'active' | 'suspended' | 'completed' | 'terminated';
  /** Optional for compatibility with existing version-1 snapshots. */
  interruptedBy?: string[];
  /** Set on suspended frames awaiting a delegated child frame (continues automatically without onResume). */
  delegated?: boolean;
}

export interface FlowSession {
  version: 1;
  id: string;
  state: StateData;
  input: Json;
  status: 'idle' | 'processing' | 'waiting' | 'completed' | 'failed' | 'compensation_failed' | 'recovery_required';
  phase: 'selection' | 'execution' | 'compensation' | null;
  active: Frame | null;
  suspended: Frame[];
  archive: Frame[];
  pending: { flow: string; mode: 'suspend' | 'compensate' } | null;
  token: { hash: string; expiresAt: number; generation: number } | null;
  generation: number;
  output: Json;
  /** Sanitized error code only. Application exceptions may contain secrets. */
  error: string | null;
  /** Optional for compatibility with existing version-1 snapshots. */
  lastInteraction?: InteractionOutcome;
  /** Optional for compatibility with existing version-1 snapshots. */
  conversation?: ConversationMessage[];
}

export interface Interaction {
  input: Json;
  token?: string;
  /** Optional out-of-band event listener for streaming progress and text deltas. */
  onEvent?: StreamHandler;
  /** Optional caller-supplied AbortSignal to cancel this interaction cooperatively. */
  signal?: AbortSignal;
  /** Optional per-call timeout in milliseconds overriding the engine's default `timeoutMs`. */
  timeoutMs?: number;
  /** Optional transient per-call caller locals (never serialized, logged, or sent to models). */
  locals?: Record<string, unknown>;
}

export interface Execution<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> {
  flow: string | Flow<StepExtras, SubStepExtras, StateSchema>;
  input?: Json;
  sessionId?: string;
  /** Optional out-of-band event listener for streaming progress and text deltas. */
  onEvent?: StreamHandler;
  /** Optional caller-supplied AbortSignal to cancel this execution cooperatively. */
  signal?: AbortSignal;
  /** Optional per-call timeout in milliseconds overriding the engine's default `timeoutMs`. */
  timeoutMs?: number;
  /** Optional transient per-call caller locals (never serialized, logged, or sent to models). */
  locals?: Record<string, unknown>;
}

export interface ExecutionResult {
  sessionId: string;
  status: FlowSession['status'];
  output: Json;
  result: Json;
}

export interface CreateSessionOptions<StateSchema extends StateSchemaRecord<StateSchema> = StateData> {
  /** Optional initial state merged on top of the engine's default state template. */
  state?: Partial<StateSchema> | State<StateSchema>;
  /** Optional caller-supplied UUID session identifier; defaults to randomUUID(). */
  sessionId?: string;
}

export interface CreateSessionResult {
  sessionId: string;
  token: string;
}

export type InteractionProblem = {
  code: string;
  message: string;
  statusCode: number;
  /** The caller may retry; Djinn never automatically repeats the request. */
  retryable: boolean;
  retryAfterMs?: number;
};

export interface InteractionOutcome {
  outcome: 'executed' | 'no_match' | 'clarification_required' | 'selection_failed' | 'aborted';
  error: InteractionProblem | null;
}

export interface InteractionResult extends InteractionOutcome {
  sessionId: string;
  status: FlowSession['status'];
  output: Json;
  token: string;
}

export interface DjinnEngineOptions<
  StepExtras extends Record<string, unknown> = Record<string, never>,
  SubStepExtras extends Record<string, unknown> = Record<string, never>,
  StateSchema extends StateSchemaRecord<StateSchema> = StateData,
> {
  flows: readonly Flow<StepExtras, SubStepExtras, StateSchema>[];
  /** Optional structured diagnostics. Payloads and credentials are always excluded and redacted. */
  logger?: LoggerInput;
  /** Optional shared EventStream for registering out-of-band stream listeners. */
  stream?: EventStream;
  store?: FlowStore;
  /** Optional append/read-only per-session interaction transcript store updated automatically on every turn. */
  interactions?: InteractionStore;
  tokenTtlMs?: number;
  /** Optional cooperative budget in milliseconds for waits/HTTP and starting application operations. */
  timeoutMs?: number;
  maxSteps?: number;
  /** Optional initial state template cloned into each newly created session. */
  state?: State<StateSchema>;
  /** Recent completed messages retained, default 20; zero disables conversation memory. */
  conversationLimit?: number;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  event: string;
  data: Readonly<Record<string, Json>>;
}

export interface RecoveryOptions {
  /** Required for uncertain/failed runs; application must reconcile side effects first. */
  run?: { action: 'retry' } | { action: 'complete'; outcome: StepResult };
  /** Explicit authorization to retry an uncertain/failed compensation. */
  retryCompensation?: boolean;
  /** Optional transient per-call caller locals (never serialized, logged, or sent to models). */
  locals?: Record<string, unknown>;
}
