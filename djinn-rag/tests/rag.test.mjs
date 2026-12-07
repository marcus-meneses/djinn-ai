import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnError } from '@djinn-ai/core';
import { OpenAIModel, Toolbox } from '@djinn-ai/llm';
import {
  GeminiEmbeddingModel,
  HttpReranker,
  JsonVectorStore,
  LlmReranker,
  MarkdownChunker,
  MemoryVectorStore,
  OpenAIEmbeddingModel,
  Rag,
  TextChunker,
  fuseRankings,
} from '../dist/index.js';

/** Deterministic bag-of-keywords embedding stub (3D basis vectors). */
function fakeVector(text) {
  const lower = text.toLowerCase();
  const v = [
    lower.includes('refund') || lower.includes('return') ? 1 : 0.05,
    lower.includes('shipping') || lower.includes('delivery') ? 1 : 0.05,
    lower.includes('oauth') || lower.includes('token') || lower.includes('auth') ? 1 : 0.05,
  ];
  return v;
}

function createFakeOpenAIEmbeddings(batchSize = 2) {
  let calls = 0;
  const model = new OpenAIEmbeddingModel({
    model: 'text-embedding-3-small',
    baseURL: 'https://openai.test/v1',
    apiKey: 'secret-key',
    batchSize,
    fetch: async (_url, init) => {
      calls++;
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer secret-key');
      const body = JSON.parse(init.body);
      return Response.json({
        data: body.input.map((text, index) => ({ index, embedding: fakeVector(text) })),
      });
    },
  });
  return { model, getCalls: () => calls };
}

test('TextChunker splits cleanly on boundaries with overlap and validates inputs', () => {
  const chunker = new TextChunker({ chunkSize: 40, overlap: 10 });
  const chunks = chunker.chunk({
    id: 'doc-1',
    text: 'First sentence here. Second sentence here. Third sentence here.',
    metadata: { source: 'handbook' },
  });

  assert.ok(chunks.length >= 2);
  assert.equal(chunks[0].id, 'doc-1#0');
  assert.equal(chunks[0].documentId, 'doc-1');
  assert.deepEqual(chunks[0].metadata, { source: 'handbook' });
  assert.throws(() => new TextChunker({ chunkSize: 10, overlap: 10 }), e => e instanceof DjinnError && e.code === 'INVALID_CHUNKER');
});

test('MarkdownChunker preserves heading breadcrumbs and ignores hashes inside fenced code blocks', () => {
  const md = [
    '# Guide',
    'Intro text.',
    '## Auth',
    'Use OAuth tokens.',
    '```sh',
    '# not a heading',
    'echo hi',
    '```',
    '### Refresh',
    'Rotate tokens daily.',
  ].join('\n');

  const chunker = new MarkdownChunker({ chunkSize: 500, overlap: 50 });
  const chunks = chunker.chunk({ id: 'md-1', text: md });

  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].metadata.heading, 'Guide');
  assert.equal(chunks[1].metadata.heading, 'Guide > Auth');
  assert.match(chunks[1].text, /# not a heading/);
  assert.equal(chunks[2].metadata.heading, 'Guide > Auth > Refresh');
});

test('OpenAIEmbeddingModel and GeminiEmbeddingModel batch requests and normalize errors', async () => {
  const { model: openai, getCalls } = createFakeOpenAIEmbeddings(2);
  const vecs = await openai.embed(['refund policy', 'shipping speed', 'oauth token']);
  assert.equal(vecs.length, 3);
  assert.equal(getCalls(), 2);

  let geminiUrl = '';
  let geminiKey = '';
  const gemini = new GeminiEmbeddingModel({
    model: 'text-embedding-004',
    baseURL: 'https://gemini.test/v1beta',
    apiKey: 'gem-secret',
    dimensions: 3,
    fetch: async (url, init) => {
      geminiUrl = String(url);
      geminiKey = new Headers(init.headers).get('x-goog-api-key');
      const body = JSON.parse(init.body);
      assert.equal(body.requests[0].outputDimensionality, 3);
      return Response.json({
        embeddings: body.requests.map(r => ({ values: fakeVector(r.content.parts[0].text) })),
      });
    },
  });
  const gVec = await gemini.embedOne('refund');
  assert.equal(gVec.length, 3);
  assert.match(geminiUrl, /:batchEmbedContents$/);
  assert.equal(geminiKey, 'gem-secret');

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => openai.embedOne('refund', { signal: controller.signal }), e => e.code === 'EMBEDDING_ABORTED');
});

test('MemoryVectorStore and JsonVectorStore support hybrid vector+BM25 retrieval, metadata filtering, and persistence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-rag-store-'));
  try {
    const file = join(dir, 'index.json');
    const store = new JsonVectorStore(file);
    const { model: embeddings } = createFakeOpenAIEmbeddings(10);
    const rag = new Rag({ embeddings, store });

    await rag.ingest([
      { id: 'policy-refund', text: 'Refunds are issued within 30 days for unopened items.', metadata: { dept: 'billing' } },
      { id: 'policy-shipping', text: 'Express shipping arrives in 2 business days.', metadata: { dept: 'logistics' } },
      { id: 'security-auth', text: 'OAuth bearer token rotation is mandatory.', metadata: { dept: 'security' } },
    ]);

    // Reload from disk in a fresh JsonVectorStore instance.
    const reloadedStore = new JsonVectorStore(file);
    const reloadedRag = new Rag({ embeddings, store: reloadedStore });

    const hits = await reloadedRag.retrieve('How do refunds work?', { topK: 2 });
    assert.equal(hits.length, 2);
    assert.equal(hits[0].chunk.documentId, 'policy-refund');

    // Metadata filter narrows to logistics only.
    const filtered = await reloadedRag.retrieve('refunds', { topK: 5, filter: { dept: 'logistics' } });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].chunk.documentId, 'policy-shipping');

    // Re-ingesting the same document replaces old chunks cleanly.
    await reloadedRag.ingest({ id: 'policy-refund', text: 'Refunds are issued within 60 days.', metadata: { dept: 'billing' } });
    const updated = await reloadedRag.retrieve('60 days refund', { topK: 1 });
    assert.match(updated[0].chunk.text, /60 days/);

    await reloadedRag.delete('policy-refund');
    const afterDelete = await reloadedRag.retrieve('refund', { topK: 5, filter: { dept: 'billing' } });
    assert.equal(afterDelete.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('HttpReranker, LlmReranker, and fuseRankings reorder candidate hits cleanly', async () => {
  const { model: embeddings } = createFakeOpenAIEmbeddings(10);
  const store = new MemoryVectorStore();

  const httpReranker = new HttpReranker({
    url: 'https://rerank.test/v2/rerank',
    model: 'rerank-v3',
    apiKey: 'rk-secret',
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.documents.length, 2);
      return Response.json({
        results: [
          { index: 1, relevance_score: 0.98 },
          { index: 0, relevance_score: 0.21 },
        ],
      });
    },
  });

  const rag = new Rag({ embeddings, store, reranker: httpReranker });
  await rag.ingest([
    { id: 'doc-a', text: 'General refund overview.' },
    { id: 'doc-b', text: 'Exact refund SLA is 14 days for EU customers.' },
  ]);

  const reranked = await rag.retrieve('EU refund SLA', { topK: 2 });
  assert.equal(reranked.length, 2);
  assert.equal(reranked[0].score, 0.98);

  const llmModel = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json({
      choices: [{ message: { content: JSON.stringify({ ranked: [{ index: 1, score: 0.95 }, { index: 0, score: 0.1 }] }) } }],
    }),
  });
  const llmReranker = new LlmReranker({ model: llmModel });
  const llmHits = await llmReranker.rerank('EU refund SLA', reranked, { topK: 1 });
  assert.equal(llmHits.length, 1);
  assert.equal(llmHits[0].score, 0.95);

  const fused = fuseRankings([[reranked[0], reranked[1]], [reranked[1], reranked[0]]]);
  assert.equal(fused.length, 2);
});

test('Rag.generate() grounds answers with live streaming and Rag.asTool() integrates into Toolbox', async () => {
  const { model: embeddings } = createFakeOpenAIEmbeddings(10);
  const encoder = new TextEncoder();
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.stream === true) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Refunds take "}}]}\n\n'));
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"30 days."}}]}\n\n'));
              controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":15,"total_tokens":65}}\n\n'));
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return Response.json({ choices: [{ message: { content: 'Refunds take 30 days.' } }] });
    },
  });

  const deltas = [];
  model.on('text.delta', e => deltas.push(e.text));

  const rag = new Rag({ embeddings, model });
  await rag.ingest([
    { id: 'refunds', text: 'Refunds are processed within 30 days.' },
    { id: 'shipping', text: 'Shipping takes 3 days.' },
  ]);

  const answer = await rag.generate('How long do refunds take?', { topK: 1 });
  assert.equal(answer.ok, true);
  assert.equal(answer.value.content, 'Refunds take 30 days.');
  assert.equal(answer.value.sources[0].chunk.documentId, 'refunds');
  assert.equal(answer.value.usage.inputTokens, 50);
  assert.equal(answer.value.usage.outputTokens, 15);
  assert.equal(answer.value.usage.totalTokens, 65);
  assert.deepEqual(deltas, ['Refunds take ', '30 days.']);

  // Toolbox / Agentic RAG integration via rag.asTool().
  const toolbox = new Toolbox([rag.asTool({ name: 'kb_search' })]);
  assert.deepEqual(toolbox.list().map(t => t.name), ['kb_search']);
  const toolRes = await toolbox.call('kb_search', { query: 'shipping time', topK: 1 });
  assert.equal(toolRes.ok, true);
  assert.equal(toolRes.value.hits[0].documentId, 'shipping');
});
