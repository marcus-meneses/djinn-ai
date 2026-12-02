import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const coreRoot = resolve(root, '../djinn-core');
const llmRoot = resolve(root, '../djinn-llm');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-rag-package-'));
const env = { ...process.env, npm_config_cache: join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
try {
  const [packedCore] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], coreRoot));
  const [packedLlm] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], llmRoot));
  const [packedRag] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], root));
  assert.ok(packedRag.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-rag-consumer-check',
    private: true,
    type: 'module',
    overrides: {
      '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}`,
      '@djinn-ai/llm': `file:${join(temporary, packedLlm.filename)}`,
    },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedRag.filename)]);
  await writeFile(join(temporary, 'esm.mjs'), `import { Rag, TextChunker, MarkdownChunker, OpenAIEmbeddingModel, GeminiEmbeddingModel, MemoryVectorStore, JsonVectorStore, HttpReranker, LlmReranker } from '@djinn-ai/rag';
    if (typeof Rag !== 'function' || typeof TextChunker !== 'function' || typeof MarkdownChunker !== 'function') throw Error('ESM Rag exports missing');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const { Rag, MemoryVectorStore, HttpReranker } = require('@djinn-ai/rag'); if (typeof Rag !== 'function' || typeof MemoryVectorStore !== 'function' || typeof HttpReranker !== 'function') throw Error('CJS Rag exports missing');"]);
  console.log('djinn-rag package check passed: clean tarball, ESM/CJS verified.');
} finally { await rm(temporary, { recursive: true, force: true }); }
