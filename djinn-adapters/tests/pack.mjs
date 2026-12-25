import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const coreRoot = resolve(pkgRoot, '../djinn-core');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-adapters-pack-'));
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, stdio: 'pipe', encoding: 'utf8' });

const pack = cwd => {
  const out = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], cwd));
  if (Array.isArray(out)) return out[0];
  return out && Array.isArray(out.files) ? out : Object.values(out)[0];
};

const expectedOutputs = ['dist/file.js', 'dist/redis.js', 'dist/memoir.js', 'dist/postgres.js', 'dist/mysql.js'];

try {
  const packedCore = pack(coreRoot);
  const packedAdapters = pack(pkgRoot);
  for (const outPath of expectedOutputs) {
    if (!packedAdapters.files.some(f => f.path === outPath)) {
      throw new Error(`Missing expected adapter subpath output ${outPath} in tarball`);
    }
  }
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-adapters-consumer',
    private: true,
    type: 'module',
    overrides: {
      '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}`,
    },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedAdapters.filename)]);
  await writeFile(join(temporary, 'esm.mjs'), `
    import { FileStoreAdapter } from '@djinn-ai/adapters/file';
    import { RedisStoreAdapter, RespRedisClient } from '@djinn-ai/adapters/redis';
    import { MemoirStoreAdapter } from '@djinn-ai/adapters/memoir';
    import { PostgresStoreAdapter } from '@djinn-ai/adapters/postgres';
    import { MysqlStoreAdapter } from '@djinn-ai/adapters/mysql';
    if ([FileStoreAdapter, RedisStoreAdapter, RespRedisClient, MemoirStoreAdapter, PostgresStoreAdapter, MysqlStoreAdapter].some(x => typeof x !== 'function')) {
      throw Error('ESM adapters missing');
    }
  `);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', `
    const { FileStoreAdapter } = require('@djinn-ai/adapters/file');
    const { RedisStoreAdapter, RespRedisClient } = require('@djinn-ai/adapters/redis');
    const { MemoirStoreAdapter } = require('@djinn-ai/adapters/memoir');
    const { PostgresStoreAdapter } = require('@djinn-ai/adapters/postgres');
    const { MysqlStoreAdapter } = require('@djinn-ai/adapters/mysql');
    if ([FileStoreAdapter, RedisStoreAdapter, RespRedisClient, MemoirStoreAdapter, PostgresStoreAdapter, MysqlStoreAdapter].some(x => typeof x !== 'function')) {
      throw Error('CJS adapters missing');
    }
  `]);
  console.log('djinn-adapters package check passed: clean tarball, all 5 subpath ESM/CJS exports verified.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
