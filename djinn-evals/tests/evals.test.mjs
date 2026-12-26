import test from 'node:test';
import assert from 'node:assert/strict';
import { compareBaseline, formatEvalTable, runEval } from '../dist/index.js';

test('runEval captures flow.selected, agent.tool.start, model.usage, runs judgeModel, and compareBaseline flags regressions', async () => {
  const target = {
    async interact({ input, onEvent }) {
      if (String(input).includes('refund')) {
        onEvent?.({ type: 'flow.selected', flow: 'refund', decision: 'flow' });
        onEvent?.({ type: 'agent.tool.start', turn: 1, tool: 'issue_refund', args: {} });
      } else {
        onEvent?.({ type: 'flow.selected', flow: 'support', decision: 'flow' });
      }
      onEvent?.({
        type: 'model.usage',
        model: 'stub',
        operation: 'respond',
        inputTokens: 40,
        outputTokens: 10,
        totalTokens: 50,
        latencyMs: 20,
      });
      return { status: 'completed', output: `Handled: ${input}` };
    },
  };

  const judgeModel = {
    async eval(criteria) {
      return { ok: true, value: { pass: !criteria.includes('FAIL_ME'), reason: 'judged' } };
    },
    async rate() {
      return { ok: true, value: { rating: 0.9, reason: 'high quality' } };
    },
  };

  const baseline = await runEval({
    name: 'checkout-eval',
    target,
    judgeModel,
    cases: [
      { id: 'refund_case', input: 'I want a refund', expectedFlow: 'refund', expectedTools: ['issue_refund'], expectedStatus: 'completed', criteria: 'Polite response' },
      { id: 'support_case', input: 'Help me', expectedFlow: 'support', minRating: { criteria: 'Helpful', min: 0.8 } },
    ],
  });

  assert.equal(baseline.total, 2);
  assert.equal(baseline.passed, 2);
  assert.equal(baseline.totalTokens, 100);

  // Now simulate a regression on refund_case
  const regressed = await runEval({
    name: 'checkout-eval',
    target,
    judgeModel,
    cases: [
      { id: 'refund_case', input: 'I want a refund', expectedFlow: 'billing', criteria: 'FAIL_ME' },
      { id: 'support_case', input: 'Help me', expectedFlow: 'support' },
    ],
  });

  assert.equal(regressed.failed, 1);
  const diff = compareBaseline(regressed, baseline);
  assert.ok(diff.regressions.some(r => r.id === 'refund_case' && r.type === 'status_regression'));
  const table = formatEvalTable(regressed, diff);
  assert.ok(table.includes('[FAIL] refund_case'));
  assert.ok(table.includes('[REGRESSION]'));
});
