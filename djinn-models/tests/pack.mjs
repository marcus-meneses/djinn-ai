import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const coreRoot = resolve(root, '../djinn-core');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-models-package-'));
const env = { ...process.env, npm_config_cache: process.env.npm_config_cache || join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pack = cwd => {
  const out = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], cwd));
  if (Array.isArray(out)) return out[0];
  return out && Array.isArray(out.files) ? out : Object.values(out)[0];
};
try {
  const packedCore = pack(coreRoot);
  const packedModels = pack(root);
  assert.ok(packedModels.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-models-consumer-check',
    private: true,
    type: 'module',
    overrides: {
      '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}`,
    },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedModels.filename)]);
  await writeFile(join(temporary, 'esm.mjs'), `import { OpenAIModel, GeminiModel, AnthropicModel, TypesafeDecisionModel, GeminiDecisionModel, BaseTool, ToolProvider, Toolbox, CodeTool, LocalTool, Dispatcher, memoryTools } from '@djinn-ai/models';
    if (typeof OpenAIModel !== 'function' || typeof GeminiDecisionModel !== 'function' || typeof BaseTool !== 'function' || typeof ToolProvider !== 'function' || typeof Toolbox !== 'function' || typeof Dispatcher !== 'function' || typeof memoryTools !== 'function') throw Error('ESM Models exports missing');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const m = require('@djinn-ai/models'); if (typeof m.OpenAIModel !== 'function' || typeof m.GeminiDecisionModel !== 'function' || typeof m.BaseTool !== 'function' || typeof m.ToolProvider !== 'function' || typeof m.Toolbox !== 'function') throw Error('CJS Models exports missing');"]);
  console.log('djinn-models package check passed: clean tarball, ESM/CJS verified.');
} finally { await rm(temporary, { recursive: true, force: true }); }
