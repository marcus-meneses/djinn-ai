import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnDecision, SubStep } from '../dist/decision/index.js';
import { TypesafeDecisionModel, GeminiDecisionModel } from '@djinn-ai/models';
import { DjinnError, FlowStore, Logger } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';

test('TypesafeDecisionModel and GeminiDecisionModel build provider-specific endpoints and auth headers', async () => {
  let lastUrl = '';
  let lastHeaders = {};
  const typesafe = new TypesafeDecisionModel({
    model: 'decision-latest',
    apiKey: 'ts-key',
    baseURL: 'https://decision.test/v1',
    fetch: async (url, init) => {
      lastUrl = String(url);
      lastHeaders = init.headers;
      return Response.json({ answers: { answer: { value: true, probability: 0.92 } } });
    },
  });
  const tsRes = await typesafe.noul('Is valid?', { text: 'ok' });
  assert.equal(lastUrl, 'https://decision.test/v1/systemone');
  assert.equal(lastHeaders.Authorization, 'Bearer ts-key');
  assert.equal(tsRes.value, true);

  const gemini = new GeminiDecisionModel({
    model: 'gemini-decision-1',
    apiKey: 'gem-key',
    baseURL: 'https://gemini.test/v1beta',
    fetch: async (url, init) => {
      lastUrl = String(url);
      lastHeaders = init.headers;
      return Response.json({ answers: { answer: { value: 'yes', probabilities: { yes: 0.95 } } } });
    },
  });
  const gemRes = await gemini.choice(['yes', 'no'], 'Choose', { text: 'yep' });
  assert.equal(lastUrl, 'https://gemini.test/v1beta/decisions');
  assert.equal(lastHeaders['x-goog-api-key'], 'gem-key');
  assert.equal(gemRes.value, 'yes');
});

test('DjinnDecision uses unified { flows, model, store, logger } constructor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-decision-'));
  try {
    const events = [];
    class MemoryLogger extends Logger {
      write(entry) {
        events.push(entry.event);
      }
    }

    class CheckSub extends SubStep {
      instructions = 'Check if input is approved.';
      async run(context) {
        const res = await context.decision.noul('Approved?', context.input);
        return res.value;
      }
    }

    const undone = [];
    const flow = {
      id: 'approve',
      description: 'Approve a request',
      initial: 'ask',
      steps: {
        ask: {
          instructions: 'Ask for approval.',
          onExecute() {
            return { type: 'wait', resume: 'confirm', instructions: 'Expect approval.', output: 'Approve?' };
          },
          onUndo() {
            undone.push('ask');
          },
        },
        confirm: {
          instructions: 'Confirm approval.',
          async onExecute(context) {
            const approved = await context.runSubStep(new CheckSub(), { reply: context.input });
            return { type: 'complete', output: approved ? 'Approved' : 'Rejected', result: approved };
          },
          onUndo() {
            undone.push('confirm');
          },
        },
      },
    };

    const responses = [
      { answers: { routing: { value: 'select_approve', probabilities: { select_approve: 0.95 } }, is_ambiguous: { probability: 0.05 } } },
      { answers: { routing: { value: 'continue', probabilities: { continue: 0.3 } }, is_ambiguous: { probability: 0.9 } } },
      { answers: { routing: { value: 'continue', probabilities: { continue: 0.95 } }, is_ambiguous: { probability: 0.05 } } },
      { answers: { answer: { value: true, probability: 0.98 } } },
    ];

    const runtime = new DjinnDecision({
      flows: [flow],
      model: new TypesafeDecisionModel({
        model: 'decision-latest',
        apiKey: 'test',
        baseURL: 'https://decision.test/v1',
        fetch: async () => Response.json(responses.shift()),
      }),
      store: new FlowStore(new FileStoreAdapter(dir)),
      logger: new MemoryLogger(),
    });

    const first = await runtime.interact({ input: 'approve my request' });
    assert.equal(first.status, 'waiting');
    assert.equal(first.output, 'Approve?');

    const ambiguous = await runtime.interact({ input: '???', token: first.token });
    assert.equal(ambiguous.outcome, 'clarification_required');
    assert.equal(ambiguous.status, 'waiting');

    const final = await runtime.interact({ input: 'yes', token: ambiguous.token });
    assert.equal(final.status, 'completed');
    assert.equal(final.output, 'Approved');
    assert.ok(events.includes('runtime.initialized'));

    const headless = await runtime.execute({ flow: 'approve' });
    assert.equal(headless.status, 'waiting');
    await runtime.rollback(headless.sessionId);
    assert.deepEqual(undone, ['ask']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DjinnDecision requires a DecisionModel instance', () => {
  assert.throws(
    () => new DjinnDecision({ flows: [], model: {} }),
    (error) => error instanceof DjinnError && error.code === 'INVALID_MODEL',
  );
});
