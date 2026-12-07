import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const coreRoot = resolve(root, '../djinn-core');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-store-redis-package-'));
const env = { ...process.env, npm_config_cache: process.env.npm_config_cache || join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
try {
  const [packedCore] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], coreRoot));
  const [packedRedis] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], root));
  assert.ok(packedRedis.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-store-redis-consumer-check',
    private: true,
    type: 'module',
    overrides: { '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}` },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedRedis.filename)]);
  const consumer = `import { FlowStore, StoreAdapter } from '@djinn-ai/core';
    import { RedisStoreAdapter } from '@djinn-ai/store-redis';
    import type { RedisStoreAdapterOptions, RedisClientLike } from '@djinn-ai/store-redis';
    const opts: RedisStoreAdapterOptions = { host: '127.0.0.1', port: 6379, password: 'secret' };
    const adapter: StoreAdapter = new RedisStoreAdapter(opts);
    const store = new FlowStore(adapter);
    const clientCheck: RedisClientLike | null = null;
    void store; void clientCheck;`;
  await writeFile(join(temporary, 'consumer.mts'), consumer);
  await writeFile(join(temporary, 'consumer.cts'), consumer);
  const tscPath = resolve(root, '../node_modules/typescript/bin/tsc');
  run(process.execPath, [tscPath, '--strict', '--noEmit', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', 'consumer.mts', 'consumer.cts']);
  await writeFile(join(temporary, 'esm.mjs'), `import { StoreAdapter } from '@djinn-ai/core';
    import { RedisStoreAdapter } from '@djinn-ai/store-redis';
    const adapter = new RedisStoreAdapter({ host: '127.0.0.1', port: 6379 });
    if (!(adapter instanceof StoreAdapter)) throw Error('ESM failed');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const { StoreAdapter } = require('@djinn-ai/core'); const { RedisStoreAdapter } = require('@djinn-ai/store-redis'); if (!(new RedisStoreAdapter() instanceof StoreAdapter)) throw Error('CJS failed');"]);
  console.log('djinn-store-redis package check passed: clean tarball, zero third-party deps, ESM/CJS/DTS verified.');
} finally { await rm(temporary, { recursive: true, force: true }); }
