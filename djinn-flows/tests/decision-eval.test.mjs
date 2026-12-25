import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnDecision, Flow } from '../dist/decision/index.js';
import { DjinnError, FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { TypesafeDecisionModel } from '@djinn-ai/models';

test('DecisionModel.eval() and context.decision.eval() wrap noul() cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-decision-eval-'));
  try {
    let call = 0;
    const model = new TypesafeDecisionModel({
      model: 'decision-test',
      baseURL: 'https://decision.test',
      apiKey: 'secret',
      fetch: async () => {
        call++;
        if (call === 1) {
          return Response.json({ answers: { answer: { value: true, probability: 0.94 } } });
        }
        if (call === 2) {
          return Response.json({
            answers: {
              routing: { value: 'select_gate', probabilities: { select_gate: 0.98 } },
              is_ambiguous: { value: false, probability: 0.02 },
            },
          });
        }
        return Response.json({ answers: { answer: { value: false, probability: 0.12 } } });
      },
    });

    const direct = await model.eval('Is this polite?', { text: 'Thank you!' });
    assert.equal(direct.value, true);
    assert.equal(direct.probability, 0.94);

    await assert.rejects(
      () => model.eval('   ', {}),
      e => e instanceof DjinnError && e.code === 'INVALID_DECISION_REQUEST',
    );

    const gateFlow = {
      id: 'gate',
      description: 'Evaluate input',
      initial: 'check',
      steps: {
        check: {
          async onExecute(context) {
            const check = await context.decision.eval('Is the request approved?', { input: context.input });
            return Flow.complete({ output: `approved=${check.value} (${check.probability})` });
          },
          onUndo() {},
        },
      },
    };

    const runtime = new DjinnDecision({ flows: [gateFlow], model, store: new FlowStore(new FileStoreAdapter(dir)) });
    const res = await runtime.interact({ input: 'check this' });
    assert.equal(res.status, 'completed');
    assert.equal(res.output, 'approved=false (0.12)');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
