import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DjinnEngine,
  Step,
  complete,
  getMaxInputBytes,
  getMaxOutputTokens,
  runWithScope,
} from '../dist/index.js';

test('DjinnEngine defaults to RamStoreAdapter when store is omitted (creates no files on disk)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-default-ram-'));
  const prevCwd = process.cwd();
  try {
    process.chdir(dir);
    class EchoStep extends Step {
      id = 'echo';
      onExecute(ctx) {
        return complete({ output: `echo:${ctx.input}` });
      }
    }
    const flow = { id: 'echo', description: 'Echo', initial: 'echo', steps: { echo: new EchoStep() } };
    const adapter = {
      select: async () => ({ type: 'flow', flow: 'echo' }),
      createStepExtras: () => ({}),
      createSubStepExtras: () => ({}),
    };
    const engine = new DjinnEngine(adapter, { flows: [flow] });
    const res = await engine.interact({ input: 'hello' });
    assert.equal(res.outcome, 'executed');
    assert.equal(res.output, 'echo:hello');
    const files = await readdir(dir);
    assert.deepEqual(files, []);
  } finally {
    process.chdir(prevCwd);
    await rm(dir, { recursive: true, force: true });
  }
});

test('RunScope propagates and overrides maxInputBytes and maxOutputTokens cleanly', () => {
  assert.equal(getMaxInputBytes(), undefined);
  assert.equal(getMaxOutputTokens(), undefined);

  runWithScope({ maxInputBytes: 4096, maxOutputTokens: 512 }, () => {
    assert.equal(getMaxInputBytes(), 4096);
    assert.equal(getMaxOutputTokens(), 512);

    runWithScope({ maxOutputTokens: 256 }, () => {
      assert.equal(getMaxInputBytes(), 4096);
      assert.equal(getMaxOutputTokens(), 256);
    });

    assert.equal(getMaxOutputTokens(), 512);
  });

  assert.equal(getMaxInputBytes(), undefined);
  assert.equal(getMaxOutputTokens(), undefined);
});
