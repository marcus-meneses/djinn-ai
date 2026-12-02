import { DjinnError, type Json } from '@djinn-ai/core';
import { ModelError } from '@djinn-ai/llm';

export interface EmbeddingModelOptions {
  model: string;
  baseURL?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Maximum texts per HTTP batch request (default 64). */
  batchSize?: number;
  /** Optional output embedding dimensions (when supported by provider/model). */
  dimensions?: number;
  /** Optional HTTP transport injection for deterministic tests. */
  fetch?: typeof globalThis.fetch;
}

function transportFailure(error: unknown): ModelError {
  if (error instanceof Error && error.name === 'AbortError') {
    return new ModelError('EMBEDDING_ABORTED', 'The embedding request was aborted.', 499, false);
  }
  return error instanceof Error && error.name === 'TimeoutError'
    ? new ModelError('EMBEDDING_TIMEOUT', 'The embedding request timed out. Please try again.', 504, true)
    : new ModelError('EMBEDDING_NETWORK_ERROR', 'Could not connect to the embedding endpoint. Please try again.', 503, true);
}

function httpFailure(status: number): ModelError {
  if (status === 429) return new ModelError('EMBEDDING_RATE_LIMITED', 'Embedding endpoint is rate limited. Please try again later.', 429, true);
  if (status === 408 || status === 504) return new ModelError('EMBEDDING_TIMEOUT', 'The embedding request timed out. Please try again.', 504, true);
  if (status === 401) return new ModelError('EMBEDDING_AUTH_FAILED', 'Could not authenticate with the embedding endpoint.', 502, false);
  if (status === 403) return new ModelError('EMBEDDING_ACCESS_DENIED', 'Access denied by the embedding endpoint.', 502, false);
  if (status === 404) return new ModelError('EMBEDDING_NOT_FOUND', 'Configured embedding model or endpoint was not found.', 502, false);
  if (status >= 500) return new ModelError('EMBEDDING_UNAVAILABLE', 'The embedding service is temporarily unavailable.', 503, true);
  return new ModelError('EMBEDDING_REQUEST_REJECTED', 'The embedding endpoint rejected the request.', 502, false);
}

function validateVector(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'The embedding endpoint returned an empty or invalid vector.', 502, true);
  }
  const vec: number[] = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const value = raw[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'The embedding endpoint returned non-finite vector values.', 502, true);
    }
    vec[i] = value;
  }
  return vec;
}

/** Base class for embedding providers; owns HTTP transport, batching, timeouts, and error normalization. */
export abstract class EmbeddingModel {
  readonly model: string;
  protected readonly endpoint: string;
  protected readonly headers: Headers;
  protected readonly dimensions: number | undefined;
  private readonly timeoutMs: number;
  private readonly batchSize: number;
  private readonly request: typeof globalThis.fetch;

  abstract readonly providerName: string;

  constructor(options: EmbeddingModelOptions, defaultBaseURL: string) {
    if (
      !options ||
      typeof options !== 'object' ||
      typeof options.model !== 'string' ||
      !options.model.trim() ||
      (options.baseURL !== undefined && (typeof options.baseURL !== 'string' || !options.baseURL.trim())) ||
      (options.apiKey !== undefined && (typeof options.apiKey !== 'string' || !options.apiKey.trim())) ||
      (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2_147_483_647)) ||
      (options.batchSize !== undefined && (!Number.isSafeInteger(options.batchSize) || options.batchSize <= 0 || options.batchSize > 2048)) ||
      (options.dimensions !== undefined && (!Number.isSafeInteger(options.dimensions) || options.dimensions <= 0))
    ) {
      throw new DjinnError('INVALID_EMBEDDING_MODEL', 'Provide a valid embedding model ID and connection settings', 400);
    }
    const rawBaseURL = options.baseURL ?? defaultBaseURL;
    try {
      const base = new URL(rawBaseURL);
      if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
        throw new Error();
      }
      const endpoint = base.href.replace(/\/+$/, '');
      this.endpoint = this.resolveEndpoint(base, endpoint, options.model);
      this.headers = new Headers(options.headers);
      this.headers.set('Content-Type', 'application/json');
      if (options.apiKey) this.applyAuthHeader(this.headers, options.apiKey);
    } catch {
      throw new DjinnError('INVALID_EMBEDDING_MODEL', 'Invalid embedding endpoint or request headers', 400);
    }
    this.model = options.model.trim();
    this.dimensions = options.dimensions;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.batchSize = options.batchSize ?? 64;
    this.request = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  protected abstract resolveEndpoint(base: URL, endpoint: string, model: string): string;
  protected abstract applyAuthHeader(headers: Headers, apiKey: string): void;
  protected abstract buildBatchRequest(texts: readonly string[]): Record<string, Json>;
  protected abstract decodeBatchResponse(body: unknown, expectedCount: number): number[][];

  async embedOne(text: string, options?: { signal?: AbortSignal }): Promise<number[]> {
    const [vector] = await this.embed([text], options);
    if (!vector) {
      throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'The embedding endpoint returned no vector.', 502, true);
    }
    return vector;
  }

  async embed(texts: readonly string[], options?: { signal?: AbortSignal }): Promise<number[][]> {
    if (!Array.isArray(texts)) {
      throw new DjinnError('INVALID_EMBEDDING_REQUEST', 'texts must be an array of strings', 400);
    }
    if (texts.length === 0) return [];
    for (const item of texts) {
      if (typeof item !== 'string') {
        throw new DjinnError('INVALID_EMBEDDING_REQUEST', 'Every embedding input must be a string', 400);
      }
    }

    const results: number[][] = [];
    for (let offset = 0; offset < texts.length; offset += this.batchSize) {
      if (options?.signal?.aborted) {
        throw new ModelError('EMBEDDING_ABORTED', 'The embedding request was aborted.', 499, false);
      }
      const batch = texts.slice(offset, offset + this.batchSize);
      const body = await this.requestJSON(this.buildBatchRequest(batch), options?.signal);
      const vectors = this.decodeBatchResponse(body, batch.length);
      if (vectors.length !== batch.length) {
        throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'The embedding endpoint returned a mismatched number of vectors.', 502, true);
      }
      for (const vec of vectors) results.push(validateVector(vec));
    }
    return results;
  }

  private async requestJSON(payload: Record<string, Json>, callerSignal?: AbortSignal): Promise<unknown> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    let response: Awaited<ReturnType<typeof this.request>>;
    try {
      response = await this.request(this.endpoint, {
        method: 'POST',
        headers: this.headers,
        redirect: 'error',
        signal,
        body: JSON.stringify(payload),
      });
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error;
      throw transportFailure(cause);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw httpFailure(response.status);
    }
    try {
      return await response.json();
    } catch (error) {
      if (signal.aborted) throw transportFailure(signal.reason);
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError' || error instanceof TypeError)) {
        throw transportFailure(error);
      }
      throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'The embedding endpoint returned unreadable JSON.', 502, true);
    }
  }
}

export class OpenAIEmbeddingModel extends EmbeddingModel {
  readonly providerName = 'openai';

  constructor(options: EmbeddingModelOptions) {
    super(options, 'https://api.openai.com/v1');
  }

  protected resolveEndpoint(base: URL, endpoint: string): string {
    const pathname = base.pathname.replace(/\/+$/, '');
    if (!pathname) return `${endpoint}/v1/embeddings`;
    if (pathname.endsWith('/embeddings')) return endpoint;
    return `${endpoint}/embeddings`;
  }

  protected applyAuthHeader(headers: Headers, apiKey: string): void {
    headers.set('Authorization', `Bearer ${apiKey}`);
  }

  protected buildBatchRequest(texts: readonly string[]): Record<string, Json> {
    return {
      model: this.model,
      input: [...texts],
      ...(this.dimensions === undefined ? {} : { dimensions: this.dimensions }),
    };
  }

  protected decodeBatchResponse(body: unknown, expectedCount: number): number[][] {
    if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data)) {
      throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'Invalid OpenAI embeddings response.', 502, true);
    }
    const items = [...body.data] as unknown[];
    const ordered: (number[] | undefined)[] = new Array(expectedCount);
    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      if (!entry || typeof entry !== 'object' || !('embedding' in entry)) {
        throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'Invalid OpenAI embedding entry.', 502, true);
      }
      const idx = 'index' in entry && typeof entry.index === 'number' && Number.isSafeInteger(entry.index) ? entry.index : i;
      if (idx < 0 || idx >= expectedCount) {
        throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'Embedding index out of bounds.', 502, true);
      }
      ordered[idx] = validateVector(entry.embedding);
    }
    if (ordered.some(v => v === undefined)) {
      throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'Missing embedding entries in response.', 502, true);
    }
    return ordered as number[][];
  }
}

export class GeminiEmbeddingModel extends EmbeddingModel {
  readonly providerName = 'gemini';

  constructor(options: EmbeddingModelOptions) {
    super(options, 'https://generativelanguage.googleapis.com/v1beta');
  }

  private normalizedModelPath(): string {
    const modelId = this.model.replace(/^\/?models\/+/i, '').replace(/:(batchEmbedContents|embedContent)\/?$/i, '').replace(/^\/+|\/+$/g, '');
    return `models/${modelId}`;
  }

  protected resolveEndpoint(base: URL, endpoint: string, model: string): string {
    const modelId = model.trim().replace(/^\/?models\/+/i, '').replace(/:(batchEmbedContents|embedContent)\/?$/i, '').replace(/^\/+|\/+$/g, '');
    if (!modelId) throw new Error('Invalid Gemini embedding model ID');
    const pathname = base.pathname.replace(/\/+$/, '');
    if (!pathname) return `${endpoint}/v1beta/models/${modelId}:batchEmbedContents`;
    if (/:batchEmbedContents$/i.test(pathname)) return endpoint;
    if (pathname.endsWith('/models')) return `${endpoint}/${modelId}:batchEmbedContents`;
    if (/\/models\/[^/]+$/i.test(pathname)) return `${endpoint}:batchEmbedContents`;
    return `${endpoint}/models/${modelId}:batchEmbedContents`;
  }

  protected applyAuthHeader(headers: Headers, apiKey: string): void {
    headers.set('x-goog-api-key', apiKey);
  }

  protected buildBatchRequest(texts: readonly string[]): Record<string, Json> {
    const modelPath = this.normalizedModelPath();
    return {
      requests: texts.map(text => ({
        model: modelPath,
        content: { parts: [{ text }] },
        ...(this.dimensions === undefined ? {} : { outputDimensionality: this.dimensions }),
      })),
    };
  }

  protected decodeBatchResponse(body: unknown): number[][] {
    if (!body || typeof body !== 'object' || !('embeddings' in body) || !Array.isArray(body.embeddings)) {
      throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'Invalid Gemini batchEmbedContents response.', 502, true);
    }
    return body.embeddings.map(entry => {
      if (!entry || typeof entry !== 'object' || !('values' in entry)) {
        throw new ModelError('EMBEDDING_RESPONSE_INVALID', 'Invalid Gemini embedding entry.', 502, true);
      }
      return validateVector(entry.values);
    });
  }
}
