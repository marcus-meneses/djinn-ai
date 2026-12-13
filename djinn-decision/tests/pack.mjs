import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const coreRoot = resolve(root, '../djinn-core');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-decision-package-'));
const env = { ...process.env, npm_config_cache: process.env.npm_config_cache || join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pack = cwd => {
  const out = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], cwd));
  if (Array.isArray(out)) return out[0];
  return out && Array.isArray(out.files) ? out : Object.values(out)[0];
};
try {
  const packedCore = pack(coreRoot);
  const packedDecision = pack(root);
  assert.ok(packedDecision.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-decision-consumer-check',
    private: true,
    type: 'module',
    overrides: { '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}` },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedDecision.filename)]);
  await writeFile(join(temporary, 'esm.mjs'), `import { DjinnDecision, TypesafeDecisionModel, FlowStore, FileStoreAdapter, StoreAdapter } from '@djinn-ai/decision';
    const flow = { id: 'hello', description: 'hello', initial: 'start', steps: { start: { instructions: 'Say ok.', onExecute: () => ({ type: 'complete', output: 'ok' }), onUndo() {} } } };
    const result = await new DjinnDecision({
      flows: [flow],
      model: new TypesafeDecisionModel({ model: 'decision-latest', fetch: async () => Response.json({ answers: { routing: { value: 'select_hello', probabilities: { select_hello: 0.99 } }, is_ambiguous: { probability: 0.01 } } }) }),
      store: new FlowStore(new FileStoreAdapter('./sessions')),
    }).interact({ input: 'hi' });
    if (result.output !== 'ok' || typeof StoreAdapter !== 'function') throw Error('ESM failed');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const { DjinnDecision, DecisionError, TypesafeDecisionModel, GeminiDecisionModel, FlowStore, FileStoreAdapter, RamStoreAdapter, StoreAdapter, Logger } = require('@djinn-ai/decision'); if (!DjinnDecision || !DecisionError || !TypesafeDecisionModel || !GeminiDecisionModel || !FlowStore || !FileStoreAdapter || !RamStoreAdapter || !StoreAdapter || !Logger) throw Error('CJS failed'); for (const dep of ['express', 'ajv']) { try { require.resolve(dep); throw Error(dep + ' unexpectedly installed'); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; } }"]);
  console.log('djinn-decision package check passed: clean tarball, zero third-party deps (no ajv/express), ESM/CJS verified.');
} finally { await rm(temporary, { recursive: true, force: true }); }
