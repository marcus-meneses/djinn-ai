import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const coreRoot = resolve(root, '../djinn-core');
const llmRoot = resolve(root, '../djinn-llm');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-dispatcher-package-'));
const env = { ...process.env, npm_config_cache: process.env.npm_config_cache || join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
try {
  const [packedCore] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], coreRoot));
  const [packedLlm] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], llmRoot));
  const [packedDispatcher] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], root));
  assert.ok(packedDispatcher.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-dispatcher-consumer-check',
    private: true,
    type: 'module',
    overrides: {
      '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}`,
      '@djinn-ai/llm': `file:${join(temporary, packedLlm.filename)}`,
    },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedDispatcher.filename)]);
  await writeFile(join(temporary, 'esm.mjs'), `import { Dispatcher, DispatcherTool, redactValue, selectFields } from '@djinn-ai/dispatcher';
    if (typeof Dispatcher !== 'function' || typeof DispatcherTool !== 'function' || typeof redactValue !== 'function' || typeof selectFields !== 'function') throw Error('ESM @djinn-ai/dispatcher exports missing');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const { Dispatcher, DispatcherTool, redactValue, selectFields } = require('@djinn-ai/dispatcher'); if (typeof Dispatcher !== 'function' || typeof DispatcherTool !== 'function' || typeof redactValue !== 'function' || typeof selectFields !== 'function') throw Error('CJS @djinn-ai/dispatcher exports missing');"]);
  console.log('djinn-dispatcher package check passed: clean tarball, ESM/CJS verified.');
} finally { await rm(temporary, { recursive: true, force: true }); }
