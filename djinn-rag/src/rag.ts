import { assertJson, DjinnError, type Json } from '@djinn-ai/core';
import { CodeTool, LlmModel, ModelError, type ModelAccess } from '@djinn-ai/llm';
import { TextChunker } from './chunker.js';
import { EmbeddingModel } from './embeddings.js';
import { MemoryVectorStore, VectorStore } from './store.js';
import type {
  Chunker,
  IndexedChunk,
  MetadataFilter,
  RagDocument,
  RagGenerateResult,
  Reranker,
  SearchHit,
} from './types.js';

export interface RagOptions {
  /** Embedding model used for ingestion and query vectorization. */
  embeddings: EmbeddingModel;
  /** Vector store backend (defaults to MemoryVectorStore). */
  store?: VectorStore;
  /** Document chunker (defaults to TextChunker). */
  chunker?: Chunker;
  /** Optional reranker applied after initial retrieval. */
  reranker?: Reranker;
  /** Optional default LLM model used by generate(). */
  model?: LlmModel | ModelAccess;
  /** Default number of chunks returned by retrieve()/generate() (default 5). */
  defaultTopK?: number;
  /** Candidate over-fetch multiplier when a reranker is configured (default 3). */
  fetchMultiplier?: number;
  /** Default generation instructions used by generate(). */
  instructions?: string;
}

export interface RetrieveOptions {
  topK?: number;
  filter?: MetadataFilter;
  /** Enable hybrid vector + BM25 search when supported by the store (default true). */
  hybrid?: boolean;
  signal?: AbortSignal;
}

export interface GenerateOptions extends RetrieveOptions {
  /** Override the generation model (e.g., step context.model). */
  model?: LlmModel | ModelAccess;
  /** Override the default grounded generation instructions. */
  instructions?: string;
}

export interface AsToolOptions {
  /** Tool name exposed to Toolbox / Agent (default "search_knowledge"). */
  name?: string;
  /** Tool description shown to the model. */
  description?: string;
  /** Default topK when the model does not specify one. */
  topK?: number;
  /** Enable hybrid vector + BM25 search (default true). */
  hybrid?: boolean;
  /** Optional default metadata filter applied to every tool search. */
  filter?: MetadataFilter;
  /** Optional timeout in ms for the CodeTool execution (default 30000). */
  timeoutMs?: number;
}

const DEFAULT_GENERATION_INSTRUCTIONS =
  'Answer the user query using ONLY the provided context passages. Cite source document IDs when helpful. If the context does not contain enough information, say so clearly.';

function isModelLike(value: unknown): value is LlmModel | ModelAccess {
  if (value instanceof LlmModel) return true;
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.respond === 'function';
}

/** End-to-end modular RAG pipeline: ingest, index, retrieve, rerank, generate, and expose as CodeTool. */
export class Rag {
  readonly embeddings: EmbeddingModel;
  readonly store: VectorStore;
  readonly chunker: Chunker;
  readonly reranker: Reranker | undefined;
  private readonly model: LlmModel | ModelAccess | undefined;
  private readonly defaultTopK: number;
  private readonly fetchMultiplier: number;
  private readonly instructions: string;

  constructor(options: RagOptions) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new DjinnError('INVALID_RAG', 'Rag options must be an object', 400);
    }
    if (!(options.embeddings instanceof EmbeddingModel)) {
      throw new DjinnError('INVALID_RAG', 'Provide an EmbeddingModel instance', 400);
    }
    if (options.store !== undefined && !(options.store instanceof VectorStore)) {
      throw new DjinnError('INVALID_RAG', 'store must be a VectorStore instance', 400);
    }
    if (options.chunker !== undefined && typeof options.chunker?.chunk !== 'function') {
      throw new DjinnError('INVALID_RAG', 'chunker must implement chunk(document)', 400);
    }
    if (options.reranker !== undefined && typeof options.reranker?.rerank !== 'function') {
      throw new DjinnError('INVALID_RAG', 'reranker must implement rerank(query, hits)', 400);
    }
    if (options.model !== undefined && !isModelLike(options.model)) {
      throw new DjinnError('INVALID_RAG', 'model must be an LlmModel or step context.model', 400);
    }
    const defaultTopK = options.defaultTopK ?? 5;
    if (!Number.isSafeInteger(defaultTopK) || defaultTopK <= 0) {
      throw new DjinnError('INVALID_RAG', 'defaultTopK must be a positive integer', 400);
    }
    const fetchMultiplier = options.fetchMultiplier ?? 3;
    if (!Number.isSafeInteger(fetchMultiplier) || fetchMultiplier <= 0) {
      throw new DjinnError('INVALID_RAG', 'fetchMultiplier must be a positive integer', 400);
    }
    this.embeddings = options.embeddings;
    this.store = options.store ?? new MemoryVectorStore();
    this.chunker = options.chunker ?? new TextChunker();
    this.reranker = options.reranker;
    this.model = options.model;
    this.defaultTopK = defaultTopK;
    this.fetchMultiplier = fetchMultiplier;
    this.instructions = options.instructions?.trim() || DEFAULT_GENERATION_INSTRUCTIONS;
  }

  /** Chunks, embeds, and indexes one or more documents (replacing existing chunks for matching document IDs). */
  async ingest(
    documents: RagDocument | readonly RagDocument[],
    options?: { signal?: AbortSignal },
  ): Promise<{ documents: number; chunks: number }> {
    const list = Array.isArray(documents) ? documents : [documents];
    if (list.length === 0) return { documents: 0, chunks: 0 };

    const allChunks = list.flatMap(doc => this.chunker.chunk(doc));
    const uniqueDocIds = [...new Set(list.map(doc => doc.id))];
    for (const docId of uniqueDocIds) {
      await this.store.deleteByDocument(docId);
    }
    if (allChunks.length === 0) return { documents: list.length, chunks: 0 };

    const vectors = await this.embeddings.embed(
      allChunks.map(c => c.text),
      options?.signal ? { signal: options.signal } : {},
    );

    const indexed: IndexedChunk[] = allChunks.map((chunk, i) => ({
      ...chunk,
      vector: vectors[i]!,
    }));
    await this.store.upsert(indexed);
    return { documents: list.length, chunks: indexed.length };
  }

  async delete(documentId: string): Promise<void> {
    if (typeof documentId !== 'string' || !documentId.trim()) {
      throw new DjinnError('INVALID_DOCUMENT', 'documentId must be a nonempty string', 400);
    }
    await this.store.deleteByDocument(documentId);
  }

  /** Retrieves (and optionally reranks) the top-K relevant chunks for a query. */
  async retrieve(query: string, options: RetrieveOptions = {}): Promise<SearchHit[]> {
    if (typeof query !== 'string' || !query.trim()) {
      throw new DjinnError('INVALID_QUERY', 'Query must be a nonempty string', 400);
    }
    const topK = options.topK ?? this.defaultTopK;
    if (!Number.isSafeInteger(topK) || topK <= 0) {
      throw new DjinnError('INVALID_QUERY', 'topK must be a positive integer', 400);
    }
    if (options.filter !== undefined) assertJson(options.filter);

    const vector = await this.embeddings.embedOne(
      query,
      options.signal ? { signal: options.signal } : {},
    );

    const fetchK = this.reranker ? topK * this.fetchMultiplier : topK;
    const hits = await this.store.query({
      vector,
      ...(options.hybrid !== false ? { text: query } : {}),
      topK: fetchK,
      ...(options.filter !== undefined ? { filter: options.filter } : {}),
    });

    if (!this.reranker || hits.length === 0) {
      return hits.slice(0, topK);
    }
    return this.reranker.rerank(query, hits, {
      topK,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  /** Retrieves grounded context and generates an answer using the configured (or override) LLM model. */
  async generate(query: string, options: GenerateOptions = {}): Promise<RagGenerateResult> {
    const model = options.model ?? this.model;
    if (!model || !isModelLike(model)) {
      throw new DjinnError('INVALID_RAG', 'Provide a model in Rag options or generate() options', 400);
    }
    let sources: SearchHit[];
    try {
      sources = await this.retrieve(query, options);
    } catch (error) {
      if (error instanceof ModelError) {
        return { ok: false, problem: error.toProblem(), sources: [] };
      }
      throw error;
    }

    const contextPayload: Json = {
      query,
      sources: sources.map(hit => ({
        id: hit.chunk.id,
        documentId: hit.chunk.documentId,
        score: Number(hit.score.toFixed(4)),
        metadata: hit.chunk.metadata,
        text: hit.chunk.text,
      })),
    };

    const instructions = options.instructions?.trim() || this.instructions;
    const reply = await model.respond(instructions, contextPayload);
    if (!reply.ok) {
      return { ok: false, problem: reply.problem, sources, ...(reply.usage ? { usage: reply.usage } : {}) };
    }
    return {
      ok: true,
      value: {
        content: reply.value,
        sources,
        ...(reply.usage ? { usage: reply.usage } : {}),
      },
    };
  }

  /** Exposes retrieval as a CodeTool that drops directly into Toolbox and Agent. */
  asTool(options: AsToolOptions = {}): CodeTool {
    const name = options.name?.trim() || 'search_knowledge';
    const description =
      options.description?.trim() ||
      'Search indexed knowledge documents and return the most relevant passages.';
    const defaultTopK = options.topK ?? this.defaultTopK;
    const hybrid = options.hybrid !== false;
    const defaultFilter = options.filter ? structuredClone(options.filter) : undefined;

    return new CodeTool({
      name,
      description,
      timeoutMs: options.timeoutMs ?? 30_000,
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          topK: { type: 'integer', minimum: 1, maximum: 20, description: 'Number of passages to return' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const q = String(args.query);
        const k = typeof args.topK === 'number' ? args.topK : defaultTopK;
        const hits = await this.retrieve(q, {
          topK: k,
          hybrid,
          signal: ctx.signal,
          ...(defaultFilter ? { filter: defaultFilter } : {}),
        });
        return {
          query: q,
          hits: hits.map(hit => ({
            id: hit.chunk.id,
            documentId: hit.chunk.documentId,
            score: Number(hit.score.toFixed(4)),
            metadata: hit.chunk.metadata,
            text: hit.chunk.text,
          })),
        };
      },
    });
  }
}
