import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const coreRoot = resolve(root, '../djinn-core');
const modelsRoot = resolve(root, '../djinn-models');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-flows-package-'));
const env = { ...process.env, npm_config_cache: process.env.npm_config_cache || join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pack = cwd => {
  const out = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], cwd));
  if (Array.isArray(out)) return out[0];
  return out && Array.isArray(out.files) ? out : Object.values(out)[0];
};
try {
  const packedCore = pack(coreRoot);
  const packedModels = pack(modelsRoot);
  const packedFlows = pack(root);
  assert.ok(packedFlows.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-flows-consumer-check',
    private: true,
    type: 'module',
    overrides: {
      '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}`,
      '@djinn-ai/models': `file:${join(temporary, packedModels.filename)}`,
    },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedFlows.filename)]);
  await writeFile(join(temporary, 'esm.mjs'), `import { DjinnLlm, Flow as LlmFlow, Step as LlmStep } from '@djinn-ai/flows/llm';
    import { DjinnDecision, Flow as DecisionFlow, Step as DecisionStep } from '@djinn-ai/flows/decision';
    if (typeof DjinnLlm !== 'function' || typeof DjinnDecision !== 'function' || typeof LlmStep !== 'function' || typeof DecisionStep !== 'function' || !LlmFlow || !DecisionFlow) throw Error('ESM Flows exports missing');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const { DjinnLlm } = require('@djinn-ai/flows/llm'); const { DjinnDecision } = require('@djinn-ai/flows/decision'); if (typeof DjinnLlm !== 'function' || typeof DjinnDecision !== 'function') throw Error('CJS Flows exports missing');"]);
  console.log('djinn-flows package check passed: clean tarball, subpath ESM/CJS verified.');
} finally { await rm(temporary, { recursive: true, force: true }); }
