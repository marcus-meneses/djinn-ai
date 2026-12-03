import { DjinnError, type Json } from '@djinn-ai/core';
import type {
  DecisionModelOptions,
  DecisionQuestion,
  DecisionAnswer,
  DecisionNoulAnswer,
  DecisionChoiceAnswer,
  DecisionScoreAnswer,
  DecisionAccess,
} from './types.js';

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
  private getDeadlineRemaining: (() => number) | undefined;

  abstract readonly providerName: string;

  constructor(options: DecisionModelOptions, defaultBaseURL: string) {
    if (!options || typeof options !== 'object') {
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
  }

  get metadata(): Record<string, Json> {
    return { model: this.model, provider: this.providerName };
  }

  /** Attaches the owning runtime's cooperative deadline check. */
  bindDeadline(getRemaining: () => number): void {
    this.getDeadlineRemaining = getRemaining;
  }

  protected abstract resolveEndpoint(parsed: URL, baseURL: string): string;
  protected abstract buildRequest(
    serializedState: string,
    questions: Record<string, DecisionQuestion>,
  ): { endpoint: string; headers: Record<string, string>; body: string };

  private normalizeAnswers(
    questions: Record<string, DecisionQuestion>,
    rawAnswers: Record<string, any>,
  ): Record<string, DecisionAnswer> {
    const normalizedAnswers: Record<string, DecisionAnswer> = {};

    for (const [key, q] of Object.entries(questions)) {
      const raw = rawAnswers[key];
      if (raw === undefined || raw === null) {
        throw new DjinnError('DECISION_PARSE_ERROR', `Missing answer for question "${key}"`, 502);
      }

      if (q.type === 'noul') {
        const rawObj = typeof raw === 'object' ? (raw as Record<string, any>) : null;
        const rawBool =
          typeof raw === 'boolean'
            ? raw
            : typeof rawObj?.value === 'boolean'
              ? rawObj.value
              : typeof rawObj?.answer === 'boolean'
                ? rawObj.answer
                : undefined;

        let prob: number;
        if (typeof raw === 'number') prob = raw;
        else if (typeof rawObj?.probability === 'number') prob = rawObj.probability;
        else if (typeof rawObj?.noul === 'number') prob = rawObj.noul;
        else if (typeof rawObj?.probabilities?.true === 'number') prob = rawObj.probabilities.true;
        else if (typeof rawObj?.probabilities?.yes === 'number') prob = rawObj.probabilities.yes;
        else if (typeof rawObj?.score === 'number') prob = rawObj.score;
        else if (rawBool !== undefined) {
          const conf = typeof rawObj?.confidence === 'number' ? rawObj.confidence : 1.0;
          prob = rawBool ? conf : 1 - conf;
        } else prob = 0;

        const val = rawBool !== undefined ? rawBool : prob >= 0.5;
        normalizedAnswers[key] = {
          value: val,
          probability: prob,
          confidence: typeof rawObj?.confidence === 'number' ? rawObj.confidence : undefined,
        } as DecisionNoulAnswer;
      } else if (q.type === 'choice') {
        const val = typeof raw === 'string' ? raw : (raw.value ?? raw.choice ?? raw.answer ?? '');
        normalizedAnswers[key] = {
          value: String(val),
          probabilities: raw.probabilities ?? {},
          confidence: raw.confidence,
        } as DecisionChoiceAnswer;
      } else if (q.type === 'score') {
        normalizedAnswers[key] = {
          value: String(raw.value ?? raw.score ?? ''),
          score: typeof raw.score === 'number' ? raw.score : 0,
          probabilities: raw.probabilities,
        } as DecisionScoreAnswer;
      }
    }

    return normalizedAnswers;
  }

  async respond(payload: {
    state: unknown;
    questions: Record<string, DecisionQuestion>;
  }): Promise<{ answers: Record<string, DecisionAnswer>; raw?: unknown }> {
    const remaining = this.getDeadlineRemaining ? this.getDeadlineRemaining() : Infinity;
    if (remaining <= 0) {
      throw new DjinnError('INTERACTION_TIMEOUT', 'This interaction took too long. Please try your message again.', 504);
    }

    const serializedState =
      typeof payload.state === 'string'
        ? payload.state
        : JSON.stringify(payload.state ?? null, null, 2);

    const request = this.buildRequest(serializedState, payload.questions);
    const effectiveTimeoutMs = Math.max(1, Math.ceil(Math.min(this.timeoutMs, remaining)));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    try {
      const response = await this.fetchFn(request.endpoint, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new DjinnError(
          'DECISION_HTTP_ERROR',
          `Decision API returned HTTP ${response.status}: ${errorText || response.statusText}`,
          response.status >= 500 ? 502 : 400,
        );
      }

      const json = (await response.json()) as any;
      const rawAnswers = json.answers ?? json.decisions ?? json.results ?? json.data ?? json;

      const normalizedAnswers = this.normalizeAnswers(payload.questions, rawAnswers);
      return { answers: normalizedAnswers, raw: json };
    } catch (err: any) {
      if (err instanceof DjinnError) throw err;
      if (err.name === 'AbortError') {
        const remainingNow = this.getDeadlineRemaining ? this.getDeadlineRemaining() : Infinity;
        if (remainingNow <= 0) {
          throw new DjinnError('INTERACTION_TIMEOUT', 'This interaction took too long. Please try your message again.', 504);
        }
        throw new DjinnError('DECISION_TIMEOUT', `Decision API request timed out after ${this.timeoutMs}ms`, 504);
      }
      throw new DjinnError('DECISION_NETWORK_ERROR', `Failed to reach Decision API: ${err.message}`, 502);
    } finally {
      clearTimeout(timeout);
    }
  }

  async eval(criteria: string, state?: unknown): Promise<DecisionNoulAnswer> {
    if (typeof criteria !== 'string' || !criteria.trim()) {
      throw new DjinnError('INVALID_DECISION_REQUEST', 'Evaluation criteria must be nonempty', 400);
    }
    return this.noul(criteria, state);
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
}
