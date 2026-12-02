import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertJson, DjinnError, type Json } from '@djinn-ai/core';
import type { IndexedChunk, MetadataFilter, RagChunk, SearchHit, VectorQuery } from './types.js';

export abstract class VectorStore {
  abstract upsert(chunks: readonly IndexedChunk[]): Promise<void>;
  abstract query(query: VectorQuery): Promise<SearchHit[]>;
  abstract deleteByDocument(documentId: string): Promise<void>;
  abstract clear(): Promise<void>;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter(token => token.length > 0);
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function matchesFilter(metadata: Record<string, Json>, filter: MetadataFilter | undefined): boolean {
  if (!filter) return true;
  for (const [key, expected] of Object.entries(filter)) {
    const actual = metadata[key];
    if (actual === undefined) return false;
    if (JSON.stringify(actual) !== JSON.stringify(expected)) return false;
  }
  return true;
}

function toRagChunk(entry: IndexedChunk): RagChunk {
  return {
    id: entry.id,
    documentId: entry.documentId,
    index: entry.index,
    text: entry.text,
    metadata: structuredClone(entry.metadata),
  };
}

function scoreBm25(queryTerms: readonly string[], entries: readonly { chunk: IndexedChunk; tokens: string[] }[]): Map<string, number> {
  const scores = new Map<string, number>();
  if (queryTerms.length === 0 || entries.length === 0) return scores;

  const k1 = 1.2;
  const b = 0.75;
  const n = entries.length;
  const avgLen = entries.reduce((sum, item) => sum + item.tokens.length, 0) / n || 1;

  const uniqueQuery = [...new Set(queryTerms)];
  const docFreq = new Map<string, number>();
  for (const term of uniqueQuery) {
    let df = 0;
    for (const item of entries) {
      if (item.tokens.includes(term)) df++;
    }
    docFreq.set(term, df);
  }

  for (const item of entries) {
    const dl = item.tokens.length;
    if (dl === 0) continue;
    let tfMap: Map<string, number> | undefined;
    let score = 0;
    for (const term of uniqueQuery) {
      const df = docFreq.get(term) ?? 0;
      if (df === 0) continue;
      if (!tfMap) {
        tfMap = new Map();
        for (const t of item.tokens) tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
      }
      const tf = tfMap.get(term) ?? 0;
      if (tf === 0) continue;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgLen))));
    }
    if (score > 0) scores.set(item.chunk.id, score);
  }

  return scores;
}

/** Reciprocal Rank Fusion (RRF) for merging multiple ranked SearchHit lists without score normalization. */
export function fuseRankings(lists: readonly (readonly SearchHit[])[], k = 60): SearchHit[] {
  const combined = new Map<string, { chunk: RagChunk; score: number }>();
  for (const list of lists) {
    for (let rank = 0; rank < list.length; rank++) {
      const hit = list[rank]!;
      const contribution = 1 / (k + rank + 1);
      const existing = combined.get(hit.chunk.id);
      if (existing) {
        existing.score += contribution;
      } else {
        combined.set(hit.chunk.id, { chunk: hit.chunk, score: contribution });
      }
    }
  }
  return [...combined.values()].sort((a, b) => b.score - a.score);
}

/** Zero-dependency in-memory vector + BM25 hybrid store for tests, CLIs, and small corpora. */
export class MemoryVectorStore extends VectorStore {
  protected readonly entries = new Map<string, IndexedChunk>();

  get size(): number {
    return this.entries.size;
  }

  async upsert(chunks: readonly IndexedChunk[]): Promise<void> {
    for (const chunk of chunks) {
      assertJson(chunk.metadata);
      this.entries.set(chunk.id, {
        id: chunk.id,
        documentId: chunk.documentId,
        index: chunk.index,
        text: chunk.text,
        metadata: structuredClone(chunk.metadata),
        vector: [...chunk.vector],
      });
    }
  }

  async query(query: VectorQuery): Promise<SearchHit[]> {
    if (!Number.isSafeInteger(query.topK) || query.topK <= 0) {
      throw new DjinnError('INVALID_QUERY', 'topK must be a positive integer', 400);
    }
    if (query.filter !== undefined) assertJson(query.filter);

    const candidates: IndexedChunk[] = [];
    for (const entry of this.entries.values()) {
      if (matchesFilter(entry.metadata, query.filter)) candidates.push(entry);
    }
    if (candidates.length === 0) return [];

    const vectorRanked: SearchHit[] = candidates
      .map(entry => ({ chunk: toRagChunk(entry), score: cosineSimilarity(query.vector, entry.vector) }))
      .sort((a, b) => b.score - a.score);

    const queryText = query.text?.trim();
    if (!queryText) {
      return vectorRanked.slice(0, query.topK);
    }

    const queryTerms = tokenize(queryText);
    const tokenized = candidates.map(chunk => ({ chunk, tokens: tokenize(chunk.text) }));
    const bm25Scores = scoreBm25(queryTerms, tokenized);
    if (bm25Scores.size === 0) {
      return vectorRanked.slice(0, query.topK);
    }

    const bm25Ranked: SearchHit[] = [...bm25Scores.entries()]
      .map(([id, score]) => ({ chunk: toRagChunk(this.entries.get(id)!), score }))
      .sort((a, b) => b.score - a.score);

    return fuseRankings([vectorRanked, bm25Ranked]).slice(0, query.topK);
  }

  async deleteByDocument(documentId: string): Promise<void> {
    for (const [id, entry] of this.entries) {
      if (entry.documentId === documentId) this.entries.delete(id);
    }
  }

  async clear(): Promise<void> {
    this.entries.clear();
  }
}

/** Single-process JSON file vector + BM25 hybrid store using atomic file replacement. */
export class JsonVectorStore extends MemoryVectorStore {
  private loaded = false;

  constructor(private readonly filePath: string) {
    super();
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new DjinnError('INVALID_STORE', 'JsonVectorStore requires a nonempty file path', 400);
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw new DjinnError('STORAGE_ERROR', 'Vector index could not be loaded', 503);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new DjinnError('STORAGE_ERROR', 'Vector index file contains invalid JSON', 503);
    }
    if (!parsed || typeof parsed !== 'object' || (parsed as Record<string, unknown>).version !== 1 || !Array.isArray((parsed as Record<string, unknown>).chunks)) {
      throw new DjinnError('STORAGE_ERROR', 'Unsupported or invalid vector index format', 503);
    }
    for (const item of (parsed as { chunks: IndexedChunk[] }).chunks) {
      this.entries.set(item.id, {
        id: item.id,
        documentId: item.documentId,
        index: item.index,
        text: item.text,
        metadata: structuredClone(item.metadata),
        vector: [...item.vector],
      });
    }
  }

  private async persist(): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    const payload = JSON.stringify({ version: 1, chunks: [...this.entries.values()] });
    try {
      await writeFile(temp, payload, 'utf8');
      await rename(temp, this.filePath);
    } catch {
      await rm(temp, { force: true }).catch(() => {});
      throw new DjinnError('STORAGE_ERROR', 'Vector index could not be persisted', 503);
    }
  }

  override async upsert(chunks: readonly IndexedChunk[]): Promise<void> {
    await this.ensureLoaded();
    await super.upsert(chunks);
    await this.persist();
  }

  override async query(query: VectorQuery): Promise<SearchHit[]> {
    await this.ensureLoaded();
    return super.query(query);
  }

  override async deleteByDocument(documentId: string): Promise<void> {
    await this.ensureLoaded();
    await super.deleteByDocument(documentId);
    await this.persist();
  }

  override async clear(): Promise<void> {
    this.loaded = true;
    await super.clear();
    await this.persist();
  }
}
