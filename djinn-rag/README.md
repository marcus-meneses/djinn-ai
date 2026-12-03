# `@djinn-ai/rag`

> **Workspace-private package:** `@djinn-ai/rag` is currently marked `"private": true` in this monorepo and is not yet published to npm.

Modular, zero-bloat RAG toolkit (chunking, embeddings, hybrid vector + BM25 retrieval, reranking, grounded generation, and `CodeTool` integration) built on `@djinn-ai/core` and `@djinn-ai/llm`.

## Features

- **Chunking:** `TextChunker` (boundary-aware with overlap) and `MarkdownChunker` (heading-aware breadcrumbs in chunk metadata).
- **Embeddings:** `OpenAIEmbeddingModel` (`/v1/embeddings`) and `GeminiEmbeddingModel` (`:batchEmbedContents`) with batching, timeouts, `AbortSignal`, and zero silent retries.
- **Indexing & hybrid retrieval:** `VectorStore` abstract class with built-in `MemoryVectorStore` and atomic `JsonVectorStore`, supporting cosine similarity, BM25 lexical scoring, Reciprocal Rank Fusion (`fuseRankings`), and JSON metadata filtering.
- **Reranking:** `Reranker` interface with `HttpReranker` (Cohere/Jina/Voyage `/rerank` endpoints) and `LlmReranker` (schema-validated scoring via any `LlmModel` or `context.model`).
- **Deterministic & Agentic RAG:**
  - Call `rag.retrieve()` or `rag.generate()` directly (or inside a `Step` with `context.model` and `context.signal`).
  - Expose retrieval to `Toolbox` / `Agent` in one line via `rag.asTool()`.

## Usage

```ts
import { OpenAIModel, Toolbox } from '@djinn-ai/llm';
import { Agent } from '@djinn-ai/agent';
import { MarkdownChunker, OpenAIEmbeddingModel, Rag } from '@djinn-ai/rag';

const embeddings = new OpenAIEmbeddingModel({
  model: 'text-embedding-3-small',
  apiKey: process.env.LLM_API_KEY!,
});
const model = new OpenAIModel({
  model: 'gpt-4o-mini',
  apiKey: process.env.LLM_API_KEY!,
});

const rag = new Rag({
  embeddings,
  model,
  chunker: new MarkdownChunker({ chunkSize: 800, overlap: 100 }),
});

await rag.ingest([
  { id: 'refunds', text: '# Refunds\nRefunds are available within 30 days.', metadata: { category: 'policy' } },
]);

// 1. Direct grounded generation (streams live if model.on('text.delta', ...) is attached):
const answer = await rag.generate('How many days do I have for a refund?');

// 2. Agentic RAG via Toolbox:
const toolbox = new Toolbox([rag.asTool()]);
const agent = new Agent({ model, toolbox, instructions: 'Search the knowledge base when needed.' });
```

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
