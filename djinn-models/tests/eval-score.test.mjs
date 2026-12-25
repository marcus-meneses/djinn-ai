import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DjinnError, FlowStore } from '@djinn-ai/core';
import { DjinnLlm, Flow, Step } from '@djinn-ai/flows/llm';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { OpenAIModel } from '../dist/index.js';

test('LlmModel.eval() returns validated { pass, reason } and never streams text.delta', async () => {
  const seenPayloads = [];
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenPayloads.push(body);
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ pass: true, reason: 'Contains a valid email.' }) } }],
      });
    },
  });

  const deltas = [];
  model.on('text.delta', e => deltas.push(e.text));

  const res = await model.eval('Input must contain a valid email address.', 'ada@example.com');
  assert.equal(res.ok, true);
  assert.deepEqual(res.value, { pass: true, reason: 'Contains a valid email.' });
  assert.equal(seenPayloads[0].stream, undefined);
  assert.deepEqual(deltas, []);

  await assert.rejects(
    () => model.eval('   ', 'ada@example.com'),
    e => e instanceof DjinnError && e.code === 'INVALID_MODEL_REQUEST',
  );
});

test('LlmModel.rate() enforces [min, max] bounds and rejects out-of-range responses', async () => {
  const replies = [
    { rating: 0.85, reason: 'High relevance.' },
    { rating: 8, reason: 'Strong match.' },
    { rating: 12, reason: 'Out of bounds!' },
  ];
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json({
      choices: [{ message: { content: JSON.stringify(replies.shift()) } }],
    }),
  });

  const defaultRange = await model.rate('Rate relevance.', 'hello');
  assert.equal(defaultRange.ok, true);
  assert.deepEqual(defaultRange.value, { rating: 0.85, reason: 'High relevance.' });

  const customRange = await model.rate('Rate quality.', 'hello', [0, 10]);
  assert.equal(customRange.ok, true);
  assert.deepEqual(customRange.value, { rating: 8, reason: 'Strong match.' });

  const outOfRange = await model.rate('Rate quality.', 'hello', [0, 10]);
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.problem.code, 'MODEL_RESPONSE_SCHEMA');

  await assert.rejects(
    () => model.rate('Rate', 'x', [10, 10]),
    e => e instanceof DjinnError && e.code === 'INVALID_MODEL_REQUEST',
  );
  await assert.rejects(
    () => model.rate('Rate', 'x', [5, 1]),
    e => e instanceof DjinnError && e.code === 'INVALID_MODEL_REQUEST',
  );
  await assert.rejects(
    () => model.rate('   ', 'x', [0, 1]),
    e => e instanceof DjinnError && e.code === 'INVALID_MODEL_REQUEST',
  );
});

test('context.model.eval() and context.model.rate() work cleanly inside DjinnLlm steps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-llm-eval-rate-'));
  try {
    let completionCall = 0;
    const model = new OpenAIModel({
      model: 'gpt-test',
      baseURL: 'https://openai.test/v1',
      rateLimit: false,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.tools) {
          return Response.json({
            choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_review', arguments: '{}' } }] } }],
          });
        }
        completionCall++;
        if (completionCall === 1) {
          return Response.json({ choices: [{ message: { content: 'review draft' } }] });
        }
        if (completionCall === 2) {
          return Response.json({ choices: [{ message: { content: JSON.stringify({ pass: true, reason: 'Polite tone.' }) } }] });
        }
        return Response.json({ choices: [{ message: { content: JSON.stringify({ rating: 9, reason: 'Very clear.' }) } }] });
      },
    });

    const reviewFlow = {
      id: 'review',
      description: 'Review a message draft',
      initial: 'check',
      steps: {
        check: {
          async onExecute(context) {
            const gate = await context.model.eval('Message must be polite.', context.input);
            assert.equal(gate.ok, true);
            if (!gate.value.pass) {
              return Step.wait({ resume: 'check', instructions: 'Expect a revised draft.', output: gate.value.reason });
            }
            const rated = await context.model.rate('Rate clarity from 1 to 10.', context.input, [1, 10]);
            assert.equal(rated.ok, true);
            return Flow.complete({
              output: `Approved (${rated.value.rating}/10): ${rated.value.reason}`,
              result: { pass: gate.value.pass, rating: rated.value.rating },
            });
          },
          onUndo() {},
        },
      },
    };

    const runtime = new DjinnLlm({ flows: [reviewFlow], model, store: new FlowStore(new FileStoreAdapter(dir)) });
    const res = await runtime.interact({ input: 'Thank you for your help!' });
    assert.equal(res.status, 'completed');
    assert.equal(res.output, 'Approved (9/10): Very clear.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
