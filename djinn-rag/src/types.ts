import type { InteractionProblem, Json, ModelUsage } from '@djinn-ai/core';

export type MetadataFilter = Record<string, Json>;

export interface RagDocument {
  id: string;
  text: string;
  metadata?: Record<string, Json>;
}

export interface RagChunk {
  id: string;
  documentId: string;
  index: number;
  text: string;
  metadata: Record<string, Json>;
}

export interface IndexedChunk extends RagChunk {
  vector: readonly number[];
}

export interface SearchHit {
  chunk: RagChunk;
  score: number;
}

export interface VectorQuery {
  vector: readonly number[];
  /** Optional raw query text enabling hybrid BM25 + vector retrieval in supporting stores. */
  text?: string;
  topK: number;
  filter?: MetadataFilter;
}

export interface Chunker {
  chunk(document: RagDocument): RagChunk[];
}

export interface Reranker {
  rerank(
    query: string,
    hits: readonly SearchHit[],
    options?: { topK?: number; signal?: AbortSignal },
  ): Promise<SearchHit[]>;
}

export interface RagGenerateSuccess {
  content: string;
  sources: SearchHit[];
  usage?: ModelUsage;
}

export type RagGenerateResult =
  | { ok: true; value: RagGenerateSuccess }
  | { ok: false; problem: InteractionProblem; sources: SearchHit[]; usage?: ModelUsage };
