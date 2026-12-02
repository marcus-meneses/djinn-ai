import { DjinnError, type Json } from '@djinn-ai/core';
import { LlmModel, ModelError, type ModelAccess, type ResponseSchema } from '@djinn-ai/llm';
import type { Reranker, SearchHit } from './types.js';

export interface HttpRerankerOptions {
  /** Full rerank endpoint URL (e.g. https://api.cohere.com/v2/rerank or https://api.jina.ai/v1/rerank). */
  url: string;
  model: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

/** Generic HTTP reranker compatible with Cohere / Jina / Voyage style /rerank endpoints. */
export class HttpReranker implements Reranker {
  private readonly url: string;
  private readonly model: string;
  private readonly headers: Headers;
  private readonly timeoutMs: number;
  private readonly request: typeof globalThis.fetch;

  constructor(options: HttpRerankerOptions) {
    if (
      !options ||
      typeof options !== 'object' ||
      typeof options.url !== 'string' ||
      !options.url.trim() ||
      typeof options.model !== 'string' ||
      !options.model.trim() ||
      (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2_147_483_647))
    ) {
      throw new DjinnError('INVALID_RERANKER', 'Provide a valid reranker url and model', 400);
    }
    try {
      const parsed = new URL(options.url);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
      this.url = parsed.href;
    } catch {
      throw new DjinnError('INVALID_RERANKER', 'Invalid reranker URL', 400);
    }
    this.model = options.model.trim();
    this.headers = new Headers(options.headers);
    this.headers.set('Content-Type', 'application/json');
    if (options.apiKey) this.headers.set('Authorization', `Bearer ${options.apiKey}`);
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.request = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async rerank(
    query: string,
    hits: readonly SearchHit[],
    options?: { topK?: number; signal?: AbortSignal },
  ): Promise<SearchHit[]> {
    if (hits.length === 0) return [];
    const topK = options?.topK ?? hits.length;
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

    let response: Awaited<ReturnType<typeof this.request>>;
    try {
      response = await this.request(this.url, {
        method: 'POST',
        headers: this.headers,
        redirect: 'error',
        signal,
        body: JSON.stringify({
          model: this.model,
          query,
          documents: hits.map(hit => hit.chunk.text),
          top_n: Math.min(topK, hits.length),
        }),
      });
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error;
      if (cause instanceof Error && cause.name === 'AbortError') {
        throw new ModelError('RERANK_ABORTED', 'The rerank request was aborted.', 499, false);
      }
      if (cause instanceof Error && cause.name === 'TimeoutError') {
        throw new ModelError('RERANK_TIMEOUT', 'The rerank request timed out.', 504, true);
      }
      throw new ModelError('RERANK_NETWORK_ERROR', 'Could not connect to the rerank endpoint.', 503, true);
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ModelError('RERANK_FAILED', `Rerank endpoint returned HTTP ${response.status}.`, response.status >= 500 || response.status === 429 ? 503 : 502, response.status >= 500 || response.status === 429);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ModelError('RERANK_RESPONSE_INVALID', 'Rerank endpoint returned unreadable JSON.', 502, true);
    }

    if (!body || typeof body !== 'object' || !('results' in body) || !Array.isArray(body.results)) {
      throw new ModelError('RERANK_RESPONSE_INVALID', 'Rerank endpoint returned an invalid payload.', 502, true);
    }

    const reranked: SearchHit[] = [];
    for (const item of body.results as unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const idx = rec.index;
      const score = typeof rec.relevance_score === 'number'
        ? rec.relevance_score
        : typeof rec.score === 'number'
          ? rec.score
          : undefined;
      if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0 || idx >= hits.length || score === undefined || !Number.isFinite(score)) {
        continue;
      }
      reranked.push({ chunk: structuredClone(hits[idx]!.chunk), score });
    }
    return reranked.sort((a, b) => b.score - a.score).slice(0, topK);
  }
}

type LlmRankPayload = { ranked: { index: number; score: number }[] };

const LLM_RERANK_SCHEMA: ResponseSchema<LlmRankPayload> = {
  type: 'object',
  properties: {
    ranked: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          score: { type: 'number' },
        },
        required: ['index', 'score'],
        additionalProperties: false,
      },
    },
  },
  required: ['ranked'],
  additionalProperties: false,
};

function isModelLike(value: unknown): value is LlmModel | ModelAccess {
  if (value instanceof LlmModel) return true;
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.respond === 'function';
}

/** LLM-backed reranker using strict schema-validated scoring on any LlmModel or step context.model. */
export class LlmReranker implements Reranker {
  private readonly model: LlmModel | ModelAccess;
  private readonly instructions: string;

  constructor(options: { model: LlmModel | ModelAccess; instructions?: string }) {
    if (!options || typeof options !== 'object' || !isModelLike(options.model)) {
      throw new DjinnError('INVALID_RERANKER', 'Provide an LlmModel instance or step context.model', 400);
    }
    this.model = options.model;
    this.instructions = options.instructions?.trim() ||
      'Score each candidate passage for relevance to the query on a 0.0 to 1.0 scale. Return all candidates ordered from most relevant to least relevant.';
  }

  async rerank(
    query: string,
    hits: readonly SearchHit[],
    options?: { topK?: number; signal?: AbortSignal },
  ): Promise<SearchHit[]> {
    if (hits.length === 0) return [];
    if (options?.signal?.aborted) {
      throw new ModelError('RERANK_ABORTED', 'The rerank request was aborted.', 499, false);
    }
    const topK = options?.topK ?? hits.length;
    const payload: Json = {
      query,
      candidates: hits.map((hit, index) => ({
        index,
        text: hit.chunk.text.slice(0, 1500),
      })),
    };

    const res = await (this.model as ModelAccess).respond(this.instructions, payload, LLM_RERANK_SCHEMA);
    if (!res.ok) {
      throw new ModelError(res.problem.code, res.problem.message, res.problem.statusCode, res.problem.retryable, res.problem.retryAfterMs);
    }

    const seen = new Set<number>();
    const reranked: SearchHit[] = [];
    for (const item of res.value.ranked) {
      if (!Number.isSafeInteger(item.index) || item.index < 0 || item.index >= hits.length || seen.has(item.index)) {
        continue;
      }
      seen.add(item.index);
      reranked.push({ chunk: structuredClone(hits[item.index]!.chunk), score: item.score });
    }
    return reranked.sort((a, b) => b.score - a.score).slice(0, topK);
  }
}
