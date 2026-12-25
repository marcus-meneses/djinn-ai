import {
  Diagnostics,
  DjinnError,
  EventStream,
  InteractionDeadline,
  type InteractionProblem,
  type Json,
  type ModelUsage,
  type StreamEventByType,
  type StreamEventType,
  type StreamHandler,
} from '@djinn-ai/core';
import { setTimeout as delay } from 'node:timers/promises';
import { DecisionRateLimiter, parseRetryAfterMs } from './rate-limit.js';
import type {
  DecisionModelOptions,
  DecisionQuestion,
  DecisionAnswer,
  DecisionNoulAnswer,
  DecisionChoiceAnswer,
  DecisionScoreAnswer,
  DecisionAccess,
} from '../types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateBaseURL(baseURL: string): URL {
  let url: URL;
  try {
    url = new URL(baseURL);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
  } catch {
    throw new DjinnError('INVALID_MODEL', `Invalid decision model baseURL "${baseURL}"`, 400);
  }
  return url;
}

function buildGeminiQuestions(questions: Record<string, DecisionQuestion>): Record<string, Record<string, unknown>> {
  const mapped: Record<string, Record<string, unknown>> = {};
  for (const [key, q] of Object.entries(questions)) {
    if (q.type === 'noul') {
      mapped[key] = { type: 'noul', instructions: q.instructions };
    } else if (q.type === 'choice') {
      const criteria: Record<string, string> = {};
      for (const option of q.options) {
        criteria[option] = q.criteria?.[option] ?? option;
      }
      mapped[key] = { type: 'choice', instructions: q.instructions, criteria };
    } else if (q.type === 'score') {
      mapped[key] = { type: 'score', instructions: q.instructions, rubric: q.rubric };
    }
  }
  return mapped;
}

function toStringNumberMap(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/** Normalized decision API failure carrying safe, actionable metadata without raw upstream error bodies. */
export class DecisionError extends DjinnError {
  constructor(
    code: string,
    message: string,
    statusCode = 502,
    readonly retryable = false,
    readonly retryAfterMs?: number,
  ) {
    super(code, message, statusCode);
  }

  toProblem(): InteractionProblem {
    return {
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
      retryable: this.retryable,
      ...(this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs }),
    };
  }
}

function httpDecisionFailure(status: number, retryAfterMs?: number): DecisionError {
  if (status === 429) {
    const waitHint = retryAfterMs === undefined ? ' Please wait' : ` Please wait at least ${Math.ceil(retryAfterMs / 1000)} seconds`;
    return new DecisionError('DECISION_RATE_LIMITED', `The decision service is rate limited.${waitHint} and try again.`, 429, true, retryAfterMs);
  }
  if (status === 408 || status === 504) {
    return new DecisionError('DECISION_TIMEOUT', 'The decision service timed out. Please try again.', 504, true);
  }
  if (status === 401) {
    return new DecisionError('DECISION_AUTH_FAILED', 'The decision service could not authenticate. Please contact the server operator.', 401, false);
  }
  if (status === 403) {
    return new DecisionError('DECISION_ACCESS_DENIED', 'Access to the decision service was denied. Please contact the server operator.', 403, false);
  }
  if (status === 404) {
    return new DecisionError('DECISION_NOT_FOUND', 'The configured decision model or endpoint was not found. Please contact the server operator.', 404, false);
  }
  if (status >= 500) {
    return new DecisionError('DECISION_UNAVAILABLE', 'The decision service is temporarily unavailable. Please try again.', 503, true, retryAfterMs);
  }
  return new DecisionError('DECISION_REQUEST_REJECTED', 'The decision service rejected the request. Please contact the server operator.', 400, false);
}

/** Base class for provider-specific Decision API models. */
export abstract class DecisionModel implements DecisionAccess {
  readonly apiKey: string;
  readonly baseURL: string;
  readonly model: string;
  readonly headers: Record<string, string>;
  readonly timeoutMs: number;
  readonly secrets: readonly string[];
  protected readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly limiter: DecisionRateLimiter | undefined;
  private deadline: InteractionDeadline | undefined;
  private getDeadlineRemaining: (() => number) | undefined;
  private logs: Diagnostics;
  private stream: EventStream;

  abstract readonly providerName: string;

  constructor(options: DecisionModelOptions, defaultBaseURL: string) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_MODEL', 'Decision model options must be an object', 400);
    }
    if (typeof options.model !== 'string' || !options.model.trim()) {
      throw new DjinnError('INVALID_MODEL', 'Decision model ID must be a nonempty string', 400);
    }
    if (options.baseURL !== undefined && (typeof options.baseURL !== 'string' || !options.baseURL.trim())) {
      throw new DjinnError('INVALID_MODEL', 'Decision model baseURL must be a nonempty string', 400);
    }
    if (options.apiKey !== undefined && (typeof options.apiKey !== 'string' || !options.apiKey.trim())) {
      throw new DjinnError('INVALID_MODEL', 'Decision model apiKey must be a nonempty string', 400);
    }
    if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2_147_483_647)) {
      throw new DjinnError('INVALID_MODEL', 'Decision model timeoutMs must be a positive integer up to 2147483647', 400);
    }
    this.apiKey = options.apiKey ?? '';
    this.baseURL = (options.baseURL ?? defaultBaseURL).trim().replace(/\/+$/, '');
    const parsedUrl = validateBaseURL(this.baseURL);
    this.model = options.model.trim();
    this.headers = { ...(options.headers ?? {}) };
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.secrets = [this.apiKey, ...Object.values(this.headers)].filter(Boolean);
    this.endpoint = this.resolveEndpoint(parsedUrl, this.baseURL);
    this.logs = new Diagnostics(undefined, this.secrets);
    this.stream = new EventStream();
    if (options.rateLimit !== undefined && options.rateLimit !== false) {
      this.limiter = new DecisionRateLimiter(options.rateLimit);
    }
  }

  get metadata(): Record<string, Json> {
    return { model: this.model, provider: this.providerName };
  }

  on<K extends StreamEventType>(type: K, handler: (event: StreamEventByType<K>) => void): () => void;
  on(type: '*', handler: StreamHandler): () => void;
  on(type: StreamEventType | '*', handler: (event: never) => void): () => void {
    return this.stream.on(type as '*', handler as StreamHandler);
  }

  /** Attaches the owning runtime's cooperative deadline, diagnostics sink, and event stream. */
  bindRuntime(deadline: InteractionDeadline, logs: Diagnostics, stream?: EventStream): void {
    this.deadline = deadline;
    this.getDeadlineRemaining = () => deadline.remaining;
    this.logs = logs;
    if (stream) this.stream = stream;
  }

  /** Attaches a standalone cooperative deadline getter. */
  bindDeadline(getRemaining: () => number): void {
    this.getDeadlineRemaining = getRemaining;
  }

  protected abstract resolveEndpoint(parsed: URL, baseURL: string): string;
  protected abstract buildRequest(
    serializedState: string,
    questions: Record<string, DecisionQuestion>,
  ): { endpoint: string; headers: Record<string, string>; body: string };
  protected extractUsage(_body: unknown): Omit<ModelUsage, 'latencyMs'> | undefined {
    return undefined;
  }

  private remainingMs(): number {
    if (this.deadline) return this.deadline.remaining;
    return this.getDeadlineRemaining ? this.getDeadlineRemaining() : Infinity;
  }

  private normalizeAnswers(
    questions: Record<string, DecisionQuestion>,
    rawAnswers: Record<string, unknown>,
  ): Record<string, DecisionAnswer> {
    const normalizedAnswers: Record<string, DecisionAnswer> = {};

    for (const [key, q] of Object.entries(questions)) {
      const raw = rawAnswers[key];
      if (raw === undefined || raw === null) {
        throw new DecisionError('DECISION_PARSE_ERROR', `Missing answer for question "${key}"`, 502, true);
      }

      if (q.type === 'noul') {
        const rawObj = isRecord(raw) ? raw : null;
        const rawBool =
          typeof raw === 'boolean'
            ? raw
            : typeof rawObj?.value === 'boolean'
              ? rawObj.value
              : typeof rawObj?.answer === 'boolean'
                ? rawObj.answer
                : undefined;

        const probs = rawObj && isRecord(rawObj.probabilities) ? rawObj.probabilities : null;
        let prob: number;
        if (typeof raw === 'number') prob = raw;
        else if (typeof rawObj?.probability === 'number') prob = rawObj.probability;
        else if (typeof rawObj?.noul === 'number') prob = rawObj.noul;
        else if (typeof probs?.true === 'number') prob = probs.true;
        else if (typeof probs?.yes === 'number') prob = probs.yes;
        else if (typeof rawObj?.score === 'number') prob = rawObj.score;
        else if (rawBool !== undefined) {
          const conf = typeof rawObj?.confidence === 'number' ? rawObj.confidence : 1.0;
          prob = rawBool ? conf : 1 - conf;
        } else prob = 0;

        const val = rawBool !== undefined ? rawBool : prob >= 0.5;
        const confidence = typeof rawObj?.confidence === 'number' ? rawObj.confidence : undefined;
        normalizedAnswers[key] = {
          value: val,
          probability: prob,
          ...(confidence !== undefined ? { confidence } : {}),
        } satisfies DecisionNoulAnswer;
      } else if (q.type === 'choice') {
        const rawObj = isRecord(raw) ? raw : null;
        const val = typeof raw === 'string'
          ? raw
          : (rawObj?.value ?? rawObj?.choice ?? rawObj?.answer ?? '');
        const probabilities = toStringNumberMap(rawObj?.probabilities) ?? {};
        const confidence = typeof rawObj?.confidence === 'number' ? rawObj.confidence : undefined;
        normalizedAnswers[key] = {
          value: String(val),
          probabilities,
          ...(confidence !== undefined ? { confidence } : {}),
        } satisfies DecisionChoiceAnswer;
      } else if (q.type === 'score') {
        const rawObj = isRecord(raw) ? raw : null;
        const probabilities = toStringNumberMap(rawObj?.probabilities);
        normalizedAnswers[key] = {
          value: String(rawObj?.value ?? rawObj?.score ?? ''),
          score: typeof rawObj?.score === 'number' ? rawObj.score : 0,
          ...(probabilities !== undefined ? { probabilities } : {}),
        } satisfies DecisionScoreAnswer;
      }
    }

    return normalizedAnswers;
  }

  private async acquirePermit(): Promise<{ release: () => void } | undefined> {
    if (!this.limiter) return undefined;
    const waitDeadline = performance.now() + this.limiter.maxWaitMs;
    let permit = this.limiter.acquire();
    while ('retryAfterMs' in permit) {
      const remaining = this.remainingMs();
      if (remaining <= 0) {
        throw new DecisionError('INTERACTION_TIMEOUT', 'This interaction took too long. Please try your message again.', 504, true);
      }
      if (this.limiter.maxWaitMs === 0 || permit.reason === 'provider_cooldown' || permit.retryAfterMs > waitDeadline - performance.now()) {
        this.logs.emit('warn', 'decision.request.throttled', { reason: permit.reason, retryAfterMs: permit.retryAfterMs });
        throw new DecisionError(
          'DECISION_THROTTLED',
          `The decision service is busy. Please wait at least ${Math.ceil(permit.retryAfterMs / 1000)} seconds and try again.`,
          429,
          true,
          permit.retryAfterMs,
        );
      }
      if (permit.retryAfterMs >= remaining) {
        throw new DecisionError('INTERACTION_TIMEOUT', 'This interaction took too long. Please try your message again.', 504, true);
      }
      await delay(permit.retryAfterMs);
      permit = this.limiter.acquire();
    }
    return permit;
  }

  async respond(
    payload: { state: unknown; questions: Record<string, DecisionQuestion> },
    operation: 'respond' | 'select' | 'eval' = 'respond',
  ): Promise<{ answers: Record<string, DecisionAnswer>; raw?: unknown; usage?: ModelUsage }> {
    const remaining = this.remainingMs();
    if (remaining <= 0) {
      throw new DecisionError('INTERACTION_TIMEOUT', 'This interaction took too long. Please try your message again.', 504, true);
    }

    const permit = await this.acquirePermit();
    const started = Date.now();
    const serializedState =
      typeof payload.state === 'string'
        ? payload.state
        : JSON.stringify(payload.state ?? null, null, 2);

    const request = this.buildRequest(serializedState, payload.questions);
    const effectiveTimeoutMs = Math.max(1, Math.ceil(Math.min(this.timeoutMs, this.remainingMs())));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    this.logs.emit('debug', 'decision.request.started', {
      model: this.model,
      provider: this.providerName,
      endpointOrigin: new URL(request.endpoint).origin,
      timeoutMs: effectiveTimeoutMs,
    });

    try {
      const response = await this.fetchFn(request.endpoint, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
        redirect: 'error',
        signal: controller.signal,
      });

      this.logs.emit(response.ok ? 'debug' : 'error', 'decision.response.received', {
        httpStatus: response.status,
        durationMs: Date.now() - started,
      });

      const retryAfterHeader = response.ok ? null : response.headers.get('Retry-After');
      const retryAfterMs = !response.ok && (response.status === 429 || (response.status === 503 && retryAfterHeader !== null))
        ? (this.limiter ? this.limiter.cooldown(retryAfterHeader) : parseRetryAfterMs(retryAfterHeader))
        : undefined;
      if (retryAfterMs !== undefined && this.limiter) {
        this.logs.emit('warn', 'decision.cooldown.started', { httpStatus: response.status, retryAfterMs });
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw httpDecisionFailure(response.status, retryAfterMs);
      }

      let json: unknown;
      try {
        json = await response.json();
      } catch {
        throw new DecisionError('DECISION_PARSE_ERROR', 'The decision service returned unreadable JSON. Please try again.', 502, true);
      }

      const rawUsage = this.extractUsage(json);
      let usage: ModelUsage | undefined;
      if (rawUsage) {
        usage = {
          inputTokens: rawUsage.inputTokens,
          outputTokens: rawUsage.outputTokens,
          totalTokens: rawUsage.totalTokens,
          ...(rawUsage.cachedTokens !== undefined ? { cachedTokens: rawUsage.cachedTokens } : {}),
          latencyMs: Math.max(0, Date.now() - started),
        };
        this.stream.emit({ type: 'model.usage', model: this.model, operation, ...usage });
      }

      const envelope = isRecord(json) ? json : null;
      const candidateAnswers = envelope
        ? (envelope.answers ?? envelope.decisions ?? envelope.results ?? envelope.data ?? envelope)
        : null;
      if (!isRecord(candidateAnswers)) {
        throw new DecisionError('DECISION_PARSE_ERROR', 'The decision service returned an invalid response structure.', 502, true);
      }

      const normalizedAnswers = this.normalizeAnswers(payload.questions, candidateAnswers);
      return { answers: normalizedAnswers, raw: json, ...(usage ? { usage } : {}) };
    } catch (error: unknown) {
      if (error instanceof DjinnError) {
        this.logs.emit('error', 'decision.request.failed', { code: error.code, durationMs: Date.now() - started });
        throw error;
      }
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        if (this.remainingMs() <= 0) {
          const timeoutErr = new DecisionError('INTERACTION_TIMEOUT', 'This interaction took too long. Please try your message again.', 504, true);
          this.logs.emit('error', 'decision.request.failed', { code: timeoutErr.code, durationMs: Date.now() - started });
          throw timeoutErr;
        }
        const timeoutErr = new DecisionError('DECISION_TIMEOUT', `Decision API request timed out after ${this.timeoutMs}ms`, 504, true);
        this.logs.emit('error', 'decision.request.failed', { code: timeoutErr.code, durationMs: Date.now() - started });
        throw timeoutErr;
      }
      const netErr = new DecisionError('DECISION_NETWORK_ERROR', 'Could not reach the decision service. Please try again.', 503, true);
      this.logs.emit('error', 'decision.request.failed', { code: netErr.code, durationMs: Date.now() - started });
      throw netErr;
    } finally {
      clearTimeout(timeout);
      permit?.release();
    }
  }

  async eval(criteria: string, state?: unknown): Promise<DecisionNoulAnswer> {
    if (typeof criteria !== 'string' || !criteria.trim()) {
      throw new DjinnError('INVALID_DECISION_REQUEST', 'Evaluation criteria must be nonempty', 400);
    }
    const res = await this.respond(
      { state, questions: { answer: { type: 'noul', instructions: criteria } } },
      'eval',
    );
    return res.answers.answer as DecisionNoulAnswer;
  }

  async noul(instructions: string, state?: unknown): Promise<DecisionNoulAnswer> {
    const res = await this.respond({
      state,
      questions: { answer: { type: 'noul', instructions } },
    });
    return res.answers.answer as DecisionNoulAnswer;
  }

  async choice(options: string[], instructions: string, state?: unknown): Promise<DecisionChoiceAnswer> {
    const res = await this.respond({
      state,
      questions: { answer: { type: 'choice', options, instructions } },
    });
    return res.answers.answer as DecisionChoiceAnswer;
  }

  async score(rubric: Record<string, string>, instructions: string, state?: unknown): Promise<DecisionScoreAnswer> {
    const res = await this.respond({
      state,
      questions: { answer: { type: 'score', rubric, instructions } },
    });
    return res.answers.answer as DecisionScoreAnswer;
  }
}

/** Typesafe System-One Decision API model. */
export class TypesafeDecisionModel extends DecisionModel {
  readonly providerName = 'typesafe';

  constructor(options: DecisionModelOptions) {
    super(options, 'https://api.typesafe.ai/v1');
  }

  protected resolveEndpoint(_parsed: URL, baseURL: string): string {
    return `${baseURL}/systemone`;
  }

  protected buildRequest(
    serializedState: string,
    questions: Record<string, DecisionQuestion>,
  ): { endpoint: string; headers: Record<string, string>; body: string } {
    return {
      endpoint: this.endpoint,
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        ...this.headers,
      },
      body: JSON.stringify({ model: this.model, state: serializedState, questions }),
    };
  }

  protected override extractUsage(body: unknown): Omit<ModelUsage, 'latencyMs'> | undefined {
    if (!isRecord(body) || !isRecord(body.usage)) return undefined;
    const u = body.usage;
    const hasPrompt = typeof u.prompt_tokens === 'number' && Number.isFinite(u.prompt_tokens);
    const hasCompletion = typeof u.completion_tokens === 'number' && Number.isFinite(u.completion_tokens);
    const hasTotal = typeof u.total_tokens === 'number' && Number.isFinite(u.total_tokens);
    if (!hasPrompt && !hasCompletion && !hasTotal) return undefined;
    const inputTokens = hasPrompt ? (u.prompt_tokens as number) : 0;
    const outputTokens = hasCompletion ? (u.completion_tokens as number) : 0;
    const totalTokens = hasTotal ? (u.total_tokens as number) : inputTokens + outputTokens;
    return { inputTokens, outputTokens, totalTokens };
  }
}

/** Google Gemini Decisions REST API model. */
export class GeminiDecisionModel extends DecisionModel {
  readonly providerName = 'gemini';

  constructor(options: DecisionModelOptions) {
    super(options, 'https://generativelanguage.googleapis.com/v1beta');
  }

  protected resolveEndpoint(parsed: URL, baseURL: string): string {
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (!pathname) return `${baseURL}/v1beta/decisions`;
    if (/\/decisions$/i.test(pathname)) return baseURL;
    return `${baseURL}/decisions`;
  }

  protected buildRequest(
    serializedState: string,
    questions: Record<string, DecisionQuestion>,
  ): { endpoint: string; headers: Record<string, string>; body: string } {
    return {
      endpoint: this.endpoint,
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { 'x-goog-api-key': this.apiKey } : {}),
        ...this.headers,
      },
      body: JSON.stringify({
        model: this.model,
        input: serializedState,
        questions: buildGeminiQuestions(questions),
      }),
    };
  }

  protected override extractUsage(body: unknown): Omit<ModelUsage, 'latencyMs'> | undefined {
    if (!isRecord(body) || !isRecord(body.usageMetadata)) return undefined;
    const u = body.usageMetadata;
    const hasPrompt = typeof u.promptTokenCount === 'number' && Number.isFinite(u.promptTokenCount);
    const hasCandidates = typeof u.candidatesTokenCount === 'number' && Number.isFinite(u.candidatesTokenCount);
    const hasTotal = typeof u.totalTokenCount === 'number' && Number.isFinite(u.totalTokenCount);
    if (!hasPrompt && !hasCandidates && !hasTotal) return undefined;
    const inputTokens = hasPrompt ? (u.promptTokenCount as number) : 0;
    const outputTokens = hasCandidates ? (u.candidatesTokenCount as number) : 0;
    const totalTokens = hasTotal ? (u.totalTokenCount as number) : inputTokens + outputTokens;
    const cachedTokens = typeof u.cachedContentTokenCount === 'number' && Number.isFinite(u.cachedContentTokenCount)
      ? u.cachedContentTokenCount
      : undefined;
    return { inputTokens, outputTokens, totalTokens, ...(cachedTokens !== undefined ? { cachedTokens } : {}) };
  }
}
