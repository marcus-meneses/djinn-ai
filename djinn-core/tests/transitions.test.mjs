import test from 'node:test';
import assert from 'node:assert/strict';
import { Step, Flow, next, wait, complete, fail, delegate, restart } from '../dist/index.js';

test('Step.* and Flow.* helpers build exact plain transition objects without undefined properties', () => {
  assert.deepEqual(Step.next(), { type: 'next' });
  assert.deepEqual(Step.next({ result: 1 }), { type: 'next', result: 1 });
  assert.deepEqual(Step.next({ step: 'step2' }), { type: 'next', step: 'step2' });
  assert.deepEqual(Step.next({ step: 'step2', result: 42, output: 'moving' }), { type: 'next', step: 'step2', result: 42, output: 'moving' });
  assert.equal('output' in Step.next({ step: 'step2', output: undefined }), false);

  assert.deepEqual(Step.wait({ resume: 'collect', instructions: 'Expect a name.' }), { type: 'wait', resume: 'collect', instructions: 'Expect a name.' });
  assert.deepEqual(Step.wait({ resume: 'collect', instructions: 'Expect a name.', output: 'Name?', result: { draft: true } }), { type: 'wait', resume: 'collect', instructions: 'Expect a name.', output: 'Name?', result: { draft: true } });
  assert.deepEqual(Step.wait({ resume: 'verify_pin', sensitive: true, output: 'PIN?' }), { type: 'wait', resume: 'verify_pin', sensitive: true, output: 'PIN?' });

  assert.deepEqual(Flow.complete(), { type: 'complete' });
  assert.deepEqual(Flow.complete({ output: 'Done', result: { ok: true } }), { type: 'complete', output: 'Done', result: { ok: true } });

  assert.deepEqual(Flow.fail(), { type: 'fail' });
  assert.deepEqual(Flow.fail({ output: 'Declined', result: { reason: 'insufficient_funds' } }), { type: 'fail', output: 'Declined', result: { reason: 'insufficient_funds' } });
  assert.equal('output' in Flow.fail({ output: undefined }), false);

  assert.deepEqual(Flow.delegate({ next: 'after', flow: 'auth' }), { type: 'delegate', next: 'after', flow: 'auth' });
  assert.deepEqual(
    Flow.delegate({ flow: 'pricing', step: 'apply_vip', next: 'finalize', input: { total: 100 }, result: 'ok', output: 'calculating' }),
    { type: 'delegate', flow: 'pricing', step: 'apply_vip', next: 'finalize', input: { total: 100 }, result: 'ok', output: 'calculating' },
  );

  assert.deepEqual(Flow.restart(), { type: 'restart' });

  // Standalone helpers remain equivalent.
  assert.deepEqual(next(), Step.next());
  assert.deepEqual(wait({ resume: 'a', instructions: 'b' }), Step.wait({ resume: 'a', instructions: 'b' }));
  assert.deepEqual(complete(), Flow.complete());
  assert.deepEqual(fail(), Flow.fail());
  assert.deepEqual(delegate({ next: 'a' }), Flow.delegate({ next: 'a' }));
  assert.deepEqual(restart(), Flow.restart());
});
