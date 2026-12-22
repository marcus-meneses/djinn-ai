import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const coreRoot = resolve(root, '../djinn-core');
const llmRoot = resolve(root, '../djinn-llm');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-agent-package-'));
const env = { ...process.env, npm_config_cache: process.env.npm_config_cache || join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pack = cwd => {
  const out = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], cwd));
  if (Array.isArray(out)) return out[0];
  return out && Array.isArray(out.files) ? out : Object.values(out)[0];
};
try {
  const packedCore = pack(coreRoot);
  const packedLlm = pack(llmRoot);
  const packedAgent = pack(root);
  assert.ok(packedAgent.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-agent-consumer-check',
    private: true,
    type: 'module',
    overrides: {
      '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}`,
      '@djinn-ai/llm': `file:${join(temporary, packedLlm.filename)}`,
    },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedAgent.filename)]);
  await writeFile(join(temporary, 'esm.mjs'), `import { Agent, AgentManager, StatefulAgent, StatelessAgent, AgentStore, FileStoreAdapter, StoreAdapter } from '@djinn-ai/agent';
    if (typeof Agent !== 'function' || typeof AgentManager !== 'function' || typeof StatefulAgent !== 'function' || typeof StatelessAgent !== 'function' || typeof AgentStore !== 'function' || typeof FileStoreAdapter !== 'function' || typeof StoreAdapter !== 'function') throw Error('ESM Agent exports missing');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const { Agent, AgentManager, StatefulAgent, StatelessAgent, AgentStore, FileStoreAdapter, StoreAdapter } = require('@djinn-ai/agent'); if (typeof Agent !== 'function' || typeof AgentManager !== 'function' || typeof StatefulAgent !== 'function' || typeof StatelessAgent !== 'function' || typeof AgentStore !== 'function' || typeof FileStoreAdapter !== 'function' || typeof StoreAdapter !== 'function') throw Error('CJS Agent exports missing');"]);
  console.log('djinn-agent package check passed: clean tarball, ESM/CJS verified.');
} finally { await rm(temporary, { recursive: true, force: true }); }
