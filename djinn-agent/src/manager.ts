import { createHash, randomUUID } from 'node:crypto';
import {
  assertJson,
  createAgentMiddleware,
  Diagnostics,
  DjinnError,
  EventStream,
  getLocals,
  InteractionStore,
  runWithScope,
  StoreAdapter,
  validateId,
  validateLocals,
  validatePositiveInt,
  validateTimeoutMs,
  type DjinnMiddleware,
  type InteractionProblem,
  type Json,
  type LoggerInput,
  type MiddlewareOptions,
  type ModelUsage,
  type StreamEventByType,
  type StreamEventType,
  type StreamHandler,
} from '@djinn-ai/core';
import { CodeTool, Toolbox } from '@djinn-ai/models';
import {
  addUsage,
  formatSuspendPrompt,
  StatefulAgent,
  type AgentHistoryEntry,
  type AgentResult,
  type AgentSuccess,
  type AgentSuspend,
  type AgentTraceStep,
} from './agent.js';
import { AgentStore } from './store.js';

const DEFAULT_MAX_HANDOFFS = 5;
const MAX_ALLOWED_HANDOFFS = 20;
const HANDOFF_TOOL_NAME = 'handoff';
const SORTIE_TOOL_NAME = 'sortie';
const HANDOFF_CONTINUATION_CUE =
  'Continue assisting the user directly based on the system handoff brief above. Respond to the user naturally without mentioning internal handoff syntax or agent IDs.';

export interface AgentManagerSession {
  version: 1;
  id: string;
  activeAgent: string;
  updatedAt: string;
}

function managerKey(sessionId: string): string {
  const hex = createHash('sha256').update(`agent-manager:${sessionId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function validateManagerSession(value: unknown, sessionId: string): asserts value is AgentManagerSession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DjinnError('CORRUPT_SESSION', 'AgentManager session snapshot must be an object', 409, sessionId);
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) {
    throw new DjinnError('UNSUPPORTED_VERSION', 'Unsupported AgentManager session version', 409, sessionId);
  }
  if (typeof record.id !== 'string' || record.id !== sessionId) {
    throw new DjinnError('CORRUPT_SESSION', 'AgentManager session identifier mismatch', 409, sessionId);
  }
  if (typeof record.activeAgent !== 'string' || !record.activeAgent.trim()) {
    throw new DjinnError('CORRUPT_SESSION', 'AgentManager session activeAgent must be a nonempty string', 409, sessionId);
  }
  if (typeof record.updatedAt !== 'string' || !record.updatedAt) {
    throw new DjinnError('CORRUPT_SESSION', 'AgentManager session updatedAt must be a nonempty string', 409, sessionId);
  }
}

/** Internal persistence wrapper storing `{ activeAgent }` under `manager:${sessionId}` to avoid nested lock deadlocks. */
class AgentManagerStore {
  constructor(private readonly adapter: StoreAdapter) {}

  exclusive<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    validateId(sessionId);
    return this.adapter.exclusive(managerKey(sessionId), operation);
  }

  async load(sessionId: string): Promise<AgentManagerSession | null> {
    validateId(sessionId);
    const raw = await this.adapter.load(managerKey(sessionId));
    if (raw === null) return null;
    validateManagerSession(raw, sessionId);
    return raw;
  }

  async save(session: AgentManagerSession): Promise<void> {
    validateId(session.id);
    validateManagerSession(session, session.id);
    await this.adapter.save(managerKey(session.id), session as unknown as Json);
  }

  async delete(sessionId: string): Promise<void> {
    validateId(sessionId);
    await this.adapter.delete(managerKey(sessionId));
  }
}

export interface AgentManagerOptions {
  /** Managed StatefulAgent instances; every agent must declare a unique nonempty `id` and share the same store adapter. */
  agents: readonly StatefulAgent[];
  /** Agent `id` that handles newly created sessions. */
  initial: string;
  /** Optional explicit handoff allowlist per agent id (defaults to all other registered agents). */
  handoffs?: Readonly<Record<string, readonly string[]>>;
  /** Optional shared AgentStore or StoreAdapter (defaults to the agents' shared store). */
  store?: AgentStore | StoreAdapter;
  /** Optional user-facing InteractionStore owned by the manager (never leaks internal handoff briefs). */
  interactions?: InteractionStore;
  /** Maximum handoffs per `manager.run()` call before failing with AGENT_MAX_HANDOFFS (default 5, max 20). */
  maxHandoffs?: number;
  /** Optional app-level lifecycle AbortSignal propagated to detached (`wait: false`) worker sorties. */
  signal?: AbortSignal;
  /** Optional run-level timeout in milliseconds (overridable per run). */
  timeoutMs?: number;
  /** Optional pre-flight max UTF-8 request body size in bytes overriding agent/model defaults. */
  maxInputBytes?: number;
  /** Optional native provider output token cap overriding agent/model defaults. */
  maxOutputTokens?: number;
  /** Optional shared EventStream. */
  stream?: EventStream;
  /** Optional structured diagnostics logger. */
  logger?: LoggerInput;
}

export interface AgentManagerRunOptions {
  input: Json;
  /** Optional UUID session identifier; auto-generated and returned if omitted. */
  sessionId?: string;
  /** Optional AbortSignal propagated via RunScope. */
  signal?: AbortSignal;
  /** Optional per-run timeout in milliseconds overriding manager default. */
  timeoutMs?: number;
  /** Optional per-run pre-flight max UTF-8 request body size in bytes. */
  maxInputBytes?: number;
  /** Optional per-run native provider output token cap. */
  maxOutputTokens?: number;
  /** Optional transient per-call caller locals propagated via RunScope. */
  locals?: Record<string, unknown>;
  /** Optional out-of-band stream event handler. */
  onEvent?: StreamHandler;
}

export type AgentManagerResult =
  | { ok: true; status: 'completed'; value: AgentSuccess & { sessionId: string; agent: string; handoffs: number } }
  | { ok: true; status: 'suspended'; value: AgentSuspend & { sessionId: string; agent: string; handoffs: number } }
  | { ok: false; problem: InteractionProblem; turns: number; trace: AgentTraceStep[]; history: AgentHistoryEntry[]; sessionId: string; agent: string; handoffs: number; usage?: ModelUsage };

function buildHandoffToolbox(
  targets: readonly string[],
  agentsById: ReadonlyMap<string, StatefulAgent>,
): Toolbox {
  const targetLines = targets.map(id => {
    const desc = agentsById.get(id)?.description;
    return desc ? `- ${id}: ${desc}` : `- ${id}`;
  });
  const tool = new CodeTool({
    name: HANDOFF_TOOL_NAME,
    description: `Transfer the conversation to another specialist agent with a concise internal handoff brief.\nAvailable targets:\n${targetLines.join('\n')}`,
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          enum: [...targets],
          description: 'Target specialist agent ID.',
        },
        brief: {
          type: 'string',
          minLength: 1,
          description: 'Concise factual summary of the user request and relevant context for the receiving agent.',
        },
      },
      required: ['to', 'brief'],
      additionalProperties: false,
    },
    suspend: true,
  });
  return new Toolbox([tool]);
}

/**
 * Multi-agent conversational orchestrator managing stateful handoffs across a single audited `sessionId`.
 */
export class AgentManager {
  private readonly agents = new Map<string, StatefulAgent>();
  private readonly handoffTargets = new Map<string, readonly string[]>();
  private readonly handoffToolboxes = new Map<string, Toolbox>();
  private readonly detachedSorties = new Set<Promise<void>>();
  private readonly appSignal: AbortSignal | undefined;
  private readonly initial: string;
  private readonly agentStore: AgentStore;
  private readonly managerStore: AgentManagerStore;
  private readonly interactions: InteractionStore | undefined;
  private readonly maxHandoffs: number;
  private readonly timeoutMs: number | undefined;
  private readonly maxInputBytes: number | undefined;
  private readonly maxOutputTokens: number | undefined;
  private readonly stream: EventStream;
  private readonly logs: Diagnostics;

  constructor(options: AgentManagerOptions) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_AGENT_MANAGER', 'AgentManager options must be an object', 400);
    }
    if (!Array.isArray(options.agents) || options.agents.length === 0) {
      throw new DjinnError('INVALID_AGENT_MANAGER', 'AgentManager requires a non-empty agents array', 400);
    }

    let resolvedStore: AgentStore | undefined;
    if (options.store !== undefined) {
      if (options.store instanceof AgentStore) {
        resolvedStore = options.store;
      } else if (options.store instanceof StoreAdapter) {
        resolvedStore = new AgentStore(options.store);
      } else {
        throw new DjinnError('INVALID_AGENT_MANAGER', 'AgentManager store must be an AgentStore or StoreAdapter instance', 400);
      }
    }

    for (const agent of options.agents) {
      if (!(agent instanceof StatefulAgent)) {
        throw new DjinnError('INVALID_AGENT_MANAGER', 'AgentManager agents must be StatefulAgent instances', 400);
      }
      if (!agent.id) {
        throw new DjinnError('INVALID_AGENT_MANAGER', 'Every agent registered in AgentManager must declare a nonempty id', 400);
      }
      if (this.agents.has(agent.id)) {
        throw new DjinnError('INVALID_AGENT_MANAGER', `Duplicate agent id "${agent.id}" in AgentManager`, 400);
      }
      if (!resolvedStore) {
        resolvedStore = agent.store;
      } else if (agent.store.adapter !== resolvedStore.adapter) {
        throw new DjinnError(
          'INVALID_AGENT_MANAGER',
          `Agent "${agent.id}" must share the same StoreAdapter as AgentManager and sibling agents`,
          400,
        );
      }
      this.agents.set(agent.id, agent);
    }

    if (typeof options.initial !== 'string' || !this.agents.has(options.initial)) {
      throw new DjinnError('INVALID_AGENT_MANAGER', 'AgentManager initial must reference a registered agent id', 400);
    }
    this.initial = options.initial;
    this.agentStore = resolvedStore!;
    this.managerStore = new AgentManagerStore(this.agentStore.adapter);

    if (options.interactions !== undefined && !(options.interactions instanceof InteractionStore)) {
      throw new DjinnError('INVALID_AGENT_MANAGER', 'AgentManager interactions must be an InteractionStore instance', 400);
    }
    this.interactions = options.interactions;

    if (options.maxHandoffs !== undefined) {
      if (typeof options.maxHandoffs !== 'number' || !Number.isSafeInteger(options.maxHandoffs) || options.maxHandoffs < 0 || options.maxHandoffs > MAX_ALLOWED_HANDOFFS) {
        throw new DjinnError('INVALID_AGENT_MANAGER', `AgentManager maxHandoffs must be an integer between 0 and ${MAX_ALLOWED_HANDOFFS}`, 400);
      }
      this.maxHandoffs = options.maxHandoffs;
    } else {
      this.maxHandoffs = DEFAULT_MAX_HANDOFFS;
    }

    if (options.stream !== undefined && !(options.stream instanceof EventStream)) {
      throw new DjinnError('INVALID_AGENT_MANAGER', 'AgentManager stream must be an EventStream instance', 400);
    }
    this.stream = options.stream ?? new EventStream();
    this.logs = new Diagnostics(options.logger);
    if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
      throw new DjinnError('INVALID_AGENT_MANAGER', 'AgentManager signal must be an AbortSignal', 400);
    }
    this.appSignal = options.signal;
    this.timeoutMs = validateTimeoutMs(options.timeoutMs, 'INVALID_AGENT_MANAGER', 'timeoutMs');
    this.maxInputBytes = validatePositiveInt(options.maxInputBytes, 'INVALID_AGENT_MANAGER', 'maxInputBytes');
    this.maxOutputTokens = validatePositiveInt(options.maxOutputTokens, 'INVALID_AGENT_MANAGER', 'maxOutputTokens');

    const allIds = [...this.agents.keys()].sort();
    if (options.handoffs !== undefined) {
      if (!options.handoffs || typeof options.handoffs !== 'object' || Array.isArray(options.handoffs)) {
        throw new DjinnError('INVALID_AGENT_MANAGER', 'AgentManager handoffs must be a record mapping agent ids to target arrays', 400);
      }
      for (const [fromId, rawTargets] of Object.entries(options.handoffs)) {
        if (!this.agents.has(fromId)) {
          throw new DjinnError('INVALID_AGENT_MANAGER', `Unknown source agent "${fromId}" in handoffs`, 400);
        }
        if (!Array.isArray(rawTargets)) {
          throw new DjinnError('INVALID_AGENT_MANAGER', `Handoff targets for "${fromId}" must be an array`, 400);
        }
        const uniqueTargets: string[] = [];
        for (const target of rawTargets) {
          if (typeof target !== 'string' || !this.agents.has(target) || target === fromId) {
            throw new DjinnError('INVALID_AGENT_MANAGER', `Invalid handoff target "${String(target)}" for agent "${fromId}"`, 400);
          }
          if (!uniqueTargets.includes(target)) uniqueTargets.push(target);
        }
        uniqueTargets.sort();
        this.handoffTargets.set(fromId, uniqueTargets);
      }
      for (const id of allIds) {
        if (!this.handoffTargets.has(id)) this.handoffTargets.set(id, []);
      }
    } else {
      for (const id of allIds) {
        this.handoffTargets.set(id, allIds.filter(other => other !== id));
      }
    }

    // Pre-build deterministic per-agent handoff toolboxes for prompt cache stability.
    for (const [id, targets] of this.handoffTargets.entries()) {
      if (targets.length > 0) {
        this.handoffToolboxes.set(id, buildHandoffToolbox(targets, this.agents));
      }
    }
  }

  /** Awaits all currently in-flight detached (`wait: false`) worker sorties and `async: true` tools on managed agents. */
  async drain(): Promise<void> {
    while (this.detachedSorties.size > 0) {
      await Promise.allSettled([...this.detachedSorties]);
    }
    await Promise.allSettled([...this.agents.values()].map(a => a.drain()));
  }

  /** Express/HTTP middleware supporting both JSON and `Accept: text/event-stream` SSE streaming. */
  middleware(options?: MiddlewareOptions): DjinnMiddleware {
    return createAgentMiddleware(req => this.run(req), options);
  }

  on<K extends StreamEventType>(type: K, handler: (event: StreamEventByType<K>) => void): () => void;
  on(type: '*', handler: StreamHandler): () => void;
  on(type: StreamEventType | '*', handler: (event: never) => void): () => void {
    return this.stream.on(type as '*', handler as StreamHandler);
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (typeof sessionId !== 'string') {
      throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
    }
    validateId(sessionId);
    await this.managerStore.exclusive(sessionId, async () => {
      await this.managerStore.delete(sessionId);
      await this.agentStore.exclusive(sessionId, () => this.agentStore.delete(sessionId));
      if (this.interactions) {
        await this.interactions.clear(sessionId);
      }
    });
  }

  private async appendSortieResultsEntry(sessionId: string, agentId: string, results: readonly Json[]): Promise<void> {
    await this.agentStore.exclusive(sessionId, async () => {
      const existing = await this.agentStore.load(sessionId);
      const history: AgentHistoryEntry[] = existing ? structuredClone(existing.history) : [];
      history.push({
        role: 'user',
        agent: agentId,
        content: `[Sortie results]: ${JSON.stringify(results)}`,
      });
      await this.agentStore.save({
        version: 1,
        id: sessionId,
        history,
        updatedAt: new Date().toISOString(),
      });
    });
  }

  private async dispatchSorties(agent: StatefulAgent, rawTasks: unknown): Promise<Json[]> {
    const tasks = Array.isArray(rawTasks) ? rawTasks : [];
    const workersById = new Map(agent.workers.map(w => [w.id!, w]));

    return Promise.all(
      tasks.map(async (raw): Promise<Json> => {
        const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        const targetId = typeof item.agent === 'string' ? item.agent : '';
        const task = typeof item.task === 'string' ? item.task : '';
        const wait = item.wait !== false;
        const worker = workersById.get(targetId);

        if (!worker || !task.trim()) {
          return {
            agent: targetId,
            status: 'failed',
            error: { code: 'SORTIE_INVALID_TASK', message: `Invalid worker "${targetId}" or empty task.` },
          };
        }

        if (!wait) {
          const sortieId = randomUUID();
          const from = agent.id ?? 'unknown';
          const started = Date.now();
          this.stream.emit({ type: 'agent.sortie.start', sortieId, from, agent: targetId, detached: true });
          const callerLocals = { ...getLocals() };
          const detached = runWithScope(
            {
              signal: this.appSignal,
              timeoutMs: this.timeoutMs,
              locals: callerLocals,
              inheritSignal: false,
              inheritLocals: false,
            },
            async () => {
              let ok = false;
              try {
                const res = await worker.run({ input: task });
                ok = res.ok && res.status === 'completed';
              } catch {
                this.logs.emit('error', 'agent.sortie.failed', { agent: targetId, detached: true });
              } finally {
                this.stream.emit({
                  type: 'agent.sortie.end',
                  sortieId,
                  from,
                  agent: targetId,
                  detached: true,
                  ok,
                  durationMs: Date.now() - started,
                });
              }
            },
          );
          this.detachedSorties.add(detached);
          detached.finally(() => {
            this.detachedSorties.delete(detached);
          });
          this.logs.emit('info', 'agent.sortie.dispatched', { from, agent: targetId, detached: true });
          return { agent: targetId, status: 'dispatched' };
        }

        const sortieId = randomUUID();
        const from = agent.id ?? 'unknown';
        const started = Date.now();
        this.stream.emit({ type: 'agent.sortie.start', sortieId, from, agent: targetId, detached: false });
        try {
          const workerRes = await worker.run({ input: task });
          const ok = workerRes.ok && workerRes.status === 'completed';
          this.stream.emit({
            type: 'agent.sortie.end',
            sortieId,
            from,
            agent: targetId,
            detached: false,
            ok,
            durationMs: Date.now() - started,
          });
          if (workerRes.ok && workerRes.status === 'completed') {
            return { agent: targetId, status: 'completed', output: workerRes.value.content };
          }
          if (workerRes.ok && workerRes.status === 'suspended') {
            return {
              agent: targetId,
              status: 'failed',
              error: { code: 'SORTIE_SUSPENDED', message: `Worker "${targetId}" suspended on "${workerRes.value.tool}".` },
            };
          }
          return {
            agent: targetId,
            status: 'failed',
            error: { code: workerRes.problem.code, message: workerRes.problem.message },
          };
        } catch (error) {
          this.stream.emit({
            type: 'agent.sortie.end',
            sortieId,
            from,
            agent: targetId,
            detached: false,
            ok: false,
            durationMs: Date.now() - started,
          });
          return {
            agent: targetId,
            status: 'failed',
            error: { code: 'SORTIE_WORKER_ERROR', message: error instanceof Error ? error.message : 'Worker failed.' },
          };
        }
      }),
    );
  }

  private async appendHandoffEntry(sessionId: string, from: string, to: string, brief: string): Promise<void> {
    await this.agentStore.exclusive(sessionId, async () => {
      const existing = await this.agentStore.load(sessionId);
      const history: AgentHistoryEntry[] = existing ? structuredClone(existing.history) : [];
      history.push({ role: 'handoff', agent: to, from, brief });
      await this.agentStore.save({
        version: 1,
        id: sessionId,
        history,
        updatedAt: new Date().toISOString(),
      });
    });
  }

  private async recordInteraction(sessionId: string, input: Json, result: AgentManagerResult): Promise<void> {
    if (!this.interactions || !result.ok) return;
    if (result.status === 'completed') {
      await this.interactions.append(sessionId, [
        { role: 'user', content: input, status: 'completed' },
        { role: 'assistant', content: result.value.content, status: 'completed' },
      ]);
    } else if (result.status === 'suspended') {
      await this.interactions.append(sessionId, [
        { role: 'user', content: input, status: 'suspended' },
        { role: 'assistant', content: formatSuspendPrompt(result.value.tool, result.value.args), status: 'suspended' },
      ]);
    }
  }

  async run(options: AgentManagerRunOptions): Promise<AgentManagerResult> {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_AGENT_RUN', 'AgentManager run options must be an object', 400);
    }
    assertJson(options.input);
    validateLocals(options.locals, 'INVALID_AGENT_RUN');
    const sessionId = options.sessionId ?? randomUUID();
    if (typeof sessionId !== 'string') {
      throw new DjinnError('INVALID_SESSION_ID', 'Invalid session identifier', 400);
    }
    validateId(sessionId);

    const effectiveTimeout = options.timeoutMs !== undefined
      ? validateTimeoutMs(options.timeoutMs, 'INVALID_AGENT_RUN', 'timeoutMs')
      : this.timeoutMs;
    const effectiveMaxInputBytes = options.maxInputBytes !== undefined
      ? validatePositiveInt(options.maxInputBytes, 'INVALID_AGENT_RUN', 'maxInputBytes')
      : this.maxInputBytes;
    const effectiveMaxOutputTokens = options.maxOutputTokens !== undefined
      ? validatePositiveInt(options.maxOutputTokens, 'INVALID_AGENT_RUN', 'maxOutputTokens')
      : this.maxOutputTokens;

    return this.logs.run({ runId: randomUUID(), sessionId }, () =>
      runWithScope(
        {
          signal: options.signal,
          timeoutMs: effectiveTimeout,
          locals: options.locals,
          maxInputBytes: effectiveMaxInputBytes,
          maxOutputTokens: effectiveMaxOutputTokens,
        },
        () =>
          this.stream.run(options.onEvent, () =>
            this.managerStore.exclusive(sessionId, async () => {
              const saved = await this.managerStore.load(sessionId);
              let activeAgent = saved?.activeAgent ?? this.initial;
              if (!this.agents.has(activeAgent)) {
                throw new DjinnError('CORRUPT_SESSION', `Unknown activeAgent "${activeAgent}" in AgentManager session`, 409, sessionId);
              }
              if (!saved) {
                await this.managerStore.save({
                  version: 1,
                  id: sessionId,
                  activeAgent,
                  updatedAt: new Date().toISOString(),
                });
              }

              let handoffs = 0;
              let totalTurns = 0;
              const totalTrace: AgentTraceStep[] = [];
              let totalUsage: ModelUsage | undefined;
              let pendingHandoffCue: string | undefined;
              let pendingSkipUserInput = false;

              while (true) {
                const agent = this.agents.get(activeAgent)!;
                const extraTools = this.handoffToolboxes.get(activeAgent);
                const result: AgentResult = await agent._runManaged({
                  input: options.input,
                  sessionId,
                  suppressInteractions: true,
                  suppressOnComplete: true,
                  ...(pendingSkipUserInput ? { skipUserInput: true } : {}),
                  ...(extraTools ? { extraTools } : {}),
                  ...(pendingHandoffCue ? { handoffCue: pendingHandoffCue } : {}),
                  ...(options.onEvent ? { onEvent: options.onEvent } : {}),
                });
                pendingHandoffCue = undefined;
                pendingSkipUserInput = false;

                const stepTurns = result.ok ? result.value.turns : result.turns;
                const stepTrace = result.ok ? result.value.trace : result.trace;
                const stepUsage = result.ok ? result.value.usage : result.usage;
                totalTurns += stepTurns;
                totalTrace.push(...stepTrace);
                totalUsage = addUsage(totalUsage, stepUsage);

                if (!result.ok) {
                  return {
                    ok: false,
                    problem: result.problem,
                    turns: totalTurns,
                    trace: totalTrace,
                    history: result.history,
                    sessionId,
                    agent: activeAgent,
                    handoffs,
                    ...(totalUsage ? { usage: totalUsage } : {}),
                  };
                }

                if (result.status === 'suspended' && result.value.tool === SORTIE_TOOL_NAME && agent.workers.length > 0) {
                  const sortieResults = await this.dispatchSorties(agent, result.value.args.tasks);
                  await this.appendSortieResultsEntry(sessionId, activeAgent, sortieResults);
                  pendingSkipUserInput = true;
                  continue;
                }

                if (result.status === 'suspended' && result.value.tool === HANDOFF_TOOL_NAME) {
                  const allowed = this.handoffTargets.get(activeAgent) ?? [];
                  const target = result.value.args.to;
                  const brief = result.value.args.brief;
                  if (typeof target !== 'string' || !allowed.includes(target) || typeof brief !== 'string' || !brief.trim()) {
                    return {
                      ok: false,
                      problem: {
                        code: 'AGENT_HANDOFF_INVALID',
                        message: 'The agent requested an invalid handoff.',
                        statusCode: 502,
                        retryable: false,
                      },
                      turns: totalTurns,
                      trace: totalTrace,
                      history: result.value.history,
                      sessionId,
                      agent: activeAgent,
                      handoffs,
                      ...(totalUsage ? { usage: totalUsage } : {}),
                    };
                  }
                  if (handoffs >= this.maxHandoffs) {
                    this.logs.emit('warn', 'agent.handoff.limit', { from: activeAgent, to: target, handoffs });
                    return {
                      ok: false,
                      problem: {
                        code: 'AGENT_MAX_HANDOFFS',
                        message: 'The conversation exceeded the maximum number of agent handoffs.',
                        statusCode: 502,
                        retryable: false,
                      },
                      turns: totalTurns,
                      trace: totalTrace,
                      history: result.value.history,
                      sessionId,
                      agent: activeAgent,
                      handoffs,
                      ...(totalUsage ? { usage: totalUsage } : {}),
                    };
                  }

                  const fromAgent = activeAgent;
                  await this.appendHandoffEntry(sessionId, fromAgent, target, brief.trim());
                  activeAgent = target;
                  handoffs += 1;
                  await this.managerStore.save({
                    version: 1,
                    id: sessionId,
                    activeAgent,
                    updatedAt: new Date().toISOString(),
                  });
                  this.logs.emit('info', 'agent.handoff', { from: fromAgent, to: target, handoffs });
                  this.stream.emit({ type: 'agent.handoff', from: fromAgent, to: target, handoffs, sessionId });
                  pendingHandoffCue = HANDOFF_CONTINUATION_CUE;
                  continue;
                }

                const finalResult: AgentManagerResult = result.status === 'completed'
                  ? {
                      ok: true,
                      status: 'completed',
                      value: {
                        ...result.value,
                        turns: totalTurns,
                        trace: totalTrace,
                        sessionId,
                        agent: activeAgent,
                        handoffs,
                        ...(totalUsage ? { usage: totalUsage } : {}),
                      },
                    }
                  : {
                      ok: true,
                      status: 'suspended',
                      value: {
                        ...result.value,
                        turns: totalTurns,
                        trace: totalTrace,
                        sessionId,
                        agent: activeAgent,
                        handoffs,
                        ...(totalUsage ? { usage: totalUsage } : {}),
                      },
                    };

                if (agent.onComplete) {
                  try {
                    await agent.onComplete(result);
                  } catch {
                    this.logs.emit('error', 'agent.onComplete.error', { agentId: activeAgent });
                  }
                }
                await this.recordInteraction(sessionId, options.input, finalResult);
                return finalResult;
              }
            }),
          ),
      ),
    );
  }
}
