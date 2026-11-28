import test from 'node:test';
import assert from 'node:assert/strict';
import { next, wait, complete, delegate, restart } from '../dist/index.js';

test('step transition helpers build exact plain StepResult/ReselectResult objects without undefined properties', () => {
  assert.deepEqual(next({ step: 'step2' }), { type: 'next', step: 'step2' });
  assert.deepEqual(next({ step: 'step2', result: 42, output: 'moving' }), { type: 'next', step: 'step2', result: 42, output: 'moving' });
  assert.equal('output' in next({ step: 'step2', output: undefined }), false);

  assert.deepEqual(wait({ resume: 'collect', instructions: 'Expect a name.' }), { type: 'wait', resume: 'collect', instructions: 'Expect a name.' });
  assert.deepEqual(wait({ resume: 'collect', instructions: 'Expect a name.', output: 'Name?', result: { draft: true } }), { type: 'wait', resume: 'collect', instructions: 'Expect a name.', output: 'Name?', result: { draft: true } });

  assert.deepEqual(complete(), { type: 'complete' });
  assert.deepEqual(complete({ output: 'Done', result: { ok: true } }), { type: 'complete', output: 'Done', result: { ok: true } });

  assert.deepEqual(delegate({ next: 'after', flow: 'auth' }), { type: 'delegate', next: 'after', flow: 'auth' });
  assert.deepEqual(
    delegate({ flow: 'pricing', step: 'apply_vip', next: 'finalize', input: { total: 100 }, result: 'ok', output: 'calculating' }),
    { type: 'delegate', flow: 'pricing', step: 'apply_vip', next: 'finalize', input: { total: 100 }, result: 'ok', output: 'calculating' },
  );

  assert.deepEqual(restart(), { type: 'restart' });
});
