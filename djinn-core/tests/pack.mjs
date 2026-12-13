import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-core-package-'));
const env = { ...process.env, npm_config_cache: process.env.npm_config_cache || join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pack = cwd => {
  const out = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], cwd));
  if (Array.isArray(out)) return out[0];
  return out && Array.isArray(out.files) ? out : Object.values(out)[0];
};
try {
  const packed = pack(root);
  assert.ok(packed.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({ name: 'djinn-core-consumer-check', private: true, type: 'module' }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packed.filename)]);
  const consumer = `import { DjinnEngine, FlowStore, FileStoreAdapter, RamStoreAdapter, StoreAdapter, SubStep } from '@djinn-ai/core';
    import type { Flow, FlowSession, ModelUsage, Step, StepResult, SubStepContext, RuntimeAdapter } from '@djinn-ai/core';
    class Echo extends SubStep<string, string> { readonly instructions = 'Echo the supplied input.'; run(context: SubStepContext<string>): string { return context.input; } }
    // @ts-expect-error Substeps are not independently registered flow steps.
    const invalidStep: Step = new Echo();
    void invalidStep;
    const step: Step = { instructions: 'Echo the input.', onExecute: async context => ({ type: 'complete', output: await context.runSubStep(new Echo(), 'ok') }), onUndo: () => {} };
    const flow: Flow = { id: 'hello', description: 'hello', initial: 'start', steps: { start: step } };
    const adapter: RuntimeAdapter = { select: async () => ({ type: 'flow', flow: 'hello' }), createStepExtras: () => ({}), createSubStepExtras: () => ({}) };
    const storeAdapter: StoreAdapter = new FileStoreAdapter('./sessions');
    const memAdapter: StoreAdapter = new RamStoreAdapter();
    const runtime = new DjinnEngine(adapter, { flows: [flow], store: new FlowStore(storeAdapter) });
    const outcome: StepResult = { type: 'complete' };
    const sessionCheck: FlowSession | null = null;
    const usageCheck: ModelUsage | null = null;
    void outcome; void sessionCheck; void usageCheck; void memAdapter; void runtime.middleware();`;
  await writeFile(join(temporary, 'consumer.mts'), consumer);
  await writeFile(join(temporary, 'consumer.cts'), consumer);
  const tscPath = resolve(root, '../node_modules/typescript/bin/tsc');
  run(process.execPath, [tscPath, '--strict', '--noEmit', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', 'consumer.mts', 'consumer.cts']);
  await writeFile(join(temporary, 'esm.mjs'), `import { DjinnEngine, FlowStore, FileStoreAdapter, RamStoreAdapter, StoreAdapter, SubStep } from '@djinn-ai/core';
    class Echo extends SubStep { instructions = 'Echo the supplied input.'; run(context) { return context.input; } }
    const flow = { id: 'hello', description: 'hello', initial: 'start', steps: { start: { instructions: 'Echo the input.', onExecute: async context => ({ type: 'complete', output: await context.runSubStep(new Echo(), 'ok') }), onUndo() {} } } };
    const adapter = { select: async () => ({ type: 'flow', flow: 'hello' }), createStepExtras: () => ({}), createSubStepExtras: () => ({}) };
    const result = await new DjinnEngine(adapter, { flows: [flow], store: new FlowStore(new RamStoreAdapter()) }).interact({ input: 'hi' });
    if (result.output !== 'ok' || typeof StoreAdapter !== 'function' || typeof FileStoreAdapter !== 'function') throw Error('ESM failed');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const core = require('@djinn-ai/core'); if (!core.DjinnEngine || !core.FlowStore || !core.FileStoreAdapter || !core.RamStoreAdapter || !core.StoreAdapter || !core.SubStep || 'SybilError' in core) throw Error('CJS failed'); try { require.resolve('express'); throw Error('Express unexpectedly installed'); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }"]);
  console.log('djinn-core package check passed: clean tarball, zero runtime dependencies, ESM/CJS/DTS verified.');
} finally { await rm(temporary, { recursive: true, force: true }); }
