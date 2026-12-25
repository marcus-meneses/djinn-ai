import test from 'node:test';
import assert from 'node:assert/strict';
import { DecisionError, GeminiDecisionModel, TypesafeDecisionModel } from '@djinn-ai/models';
import { DjinnDecision } from '../dist/decision/index.js';
import { FlowStore, InteractionStore, MemoryStore, RamStoreAdapter, State, complete } from '@djinn-ai/core';

test('DecisionModel normalizes HTTP 401/403/404/429/500/parse errors without leaking raw upstream bodies', async () => {
  const secretLeak = 'UPSTREAM_INTERNAL_STACK_SECRET_TOKEN_XYZ';
  const cases = [
    [401, 'DECISION_AUTH_FAILED', 401, false],
    [403, 'DECISION_ACCESS_DENIED', 403, false],
    [404, 'DECISION_NOT_FOUND', 404, false],
    [429, 'DECISION_RATE_LIMITED', 429, true],
    [502, 'DECISION_UNAVAILABLE', 503, true],
    [400, 'DECISION_REQUEST_REJECTED', 400, false],
  ];

  for (const [httpStatus, expectedCode, expectedStatus, expectedRetryable] of cases) {
    let seenRedirect;
    const model = new TypesafeDecisionModel({
      model: 'decision-latest',
      fetch: async (_url, init) => {
        seenRedirect = init.redirect;
        return new Response(secretLeak, {
          status: httpStatus,
          headers: httpStatus === 429 ? { 'Retry-After': '12' } : {},
        });
      },
    });

    await assert.rejects(
      () => model.noul('Is this valid?', 'data'),
      err => {
        assert.ok(err instanceof DecisionError);
        assert.equal(err.code, expectedCode);
        assert.equal(err.statusCode, expectedStatus);
        assert.equal(err.retryable, expectedRetryable);
        assert.equal(err.message.includes(secretLeak), false);
        if (httpStatus === 429) assert.equal(err.retryAfterMs, 12_000);
        return true;
      },
    );
    assert.equal(seenRedirect, 'error');
  }

  // Corrupt JSON
  const badJsonModel = new TypesafeDecisionModel({
    model: 'decision-latest',
    fetch: async () => new Response('not-json', { status: 200 }),
  });
  await assert.rejects(
    () => badJsonModel.noul('Check', 'x'),
    err => err instanceof DecisionError && err.code === 'DECISION_PARSE_ERROR' && err.retryable === true,
  );
});

test('DjinnDecision rejects unpermitted flow IDs from Decision API cleanly via selection_failed', async () => {
  const model = new TypesafeDecisionModel({
    model: 'decision-latest',
    fetch: async () => Response.json({
      answers: {
        routing: { value: 'select_secret_admin_flow', probabilities: { select_secret_admin_flow: 0.99 } },
        is_ambiguous: { probability: 0.01 },
      },
    }),
  });

  const runtime = new DjinnDecision({
    flows: [{
      id: 'greet',
      description: 'Greet',
      initial: 'say',
      steps: { say: { onExecute: () => complete({ output: 'hi' }) } },
    }],
    model,
    store: new FlowStore(new RamStoreAdapter()),
  });

  const res = await runtime.interact({ input: 'do admin stuff' });
  assert.equal(res.outcome, 'selection_failed');
  assert.equal(res.error.code, 'DECISION_SELECTION_NOT_PERMITTED');
  assert.equal(res.error.retryable, true);
});

test('DecisionModel enforces per-instance rateLimit and provider 429 cooldowns', async () => {
  let calls = 0;
  const model = new TypesafeDecisionModel({
    model: 'decision-latest',
    rateLimit: { requestsPerMinute: 600, maxConcurrent: 1, cooldownMs: 5000, maxWaitMs: 0 },
    fetch: async () => {
      calls++;
      return new Response('rate limited', { status: 429, headers: { 'Retry-After': '5' } });
    },
  });

  await assert.rejects(
    () => model.noul('Check', 'a'),
    err => err instanceof DecisionError && err.code === 'DECISION_RATE_LIMITED' && err.retryAfterMs === 5000,
  );
  // Second call immediately rejected by local cooldown without hitting fetch
  await assert.rejects(
    () => model.noul('Check', 'b'),
    err => err instanceof DecisionError && err.code === 'DECISION_THROTTLED' && err.statusCode === 429 && err.retryable === true,
  );
  assert.equal(calls, 1);
});

test('DjinnDecision emits diagnostics, model.usage events, and supports deleteSession() with RamStoreAdapter', async () => {
  const logs = [];
  const usages = [];
  let step = 0;
  const model = new GeminiDecisionModel({
    model: 'gemini-decisions',
    apiKey: 'secret-gemini-decision-key',
    fetch: async () => {
      step++;
      if (step === 1) {
        return Response.json({
          answers: {
            routing: { value: 'select_gate', probabilities: { select_gate: 0.96 } },
            is_ambiguous: { probability: 0.02 },
          },
          usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 10, totalTokenCount: 90, cachedContentTokenCount: 20 },
        });
      }
      return Response.json({
        answers: { answer: { value: true, probability: 0.91 } },
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 5, totalTokenCount: 45 },
      });
    },
  });

  const adapter = new RamStoreAdapter();
  const store = new FlowStore(adapter);
  const runtime = new DjinnDecision({
    flows: [{
      id: 'gate',
      description: 'Check eligibility',
      initial: 'check',
      steps: {
        check: {
          async onExecute({ decision, input }) {
            const verdict = await decision.eval('Eligible?', input);
            return complete({ output: verdict.value });
          },
        },
      },
    }],
    model,
    store,
    logger: entry => logs.push(entry),
  });
  runtime.on('model.usage', u => usages.push(u));

  const res = await runtime.interact({ input: 'check me' });
  assert.equal(res.output, true);
  assert.deepEqual(usages.map(u => [u.operation, u.totalTokens]), [['select', 90], ['eval', 45]]);
  assert.equal(usages[0].cachedTokens, 20);
  assert.ok(logs.some(e => e.event === 'decision.request.started'));
  assert.ok(logs.some(e => e.event === 'decision.response.received'));
  assert.equal(JSON.stringify(logs).includes('secret-gemini-decision-key'), false);

  assert.equal(adapter.size, 1);
  await runtime.deleteSession(res.sessionId);
  assert.equal(adapter.size, 0);
  assert.equal(await store.load(res.sessionId), null);
});

test('DjinnDecision can bootstrap State from MemoryStore.snapshot()', async () => {
  const memory = new MemoryStore(new RamStoreAdapter());
  await memory.set('customer-7', 'tier', 'vip', ['billing']);

  const model = new TypesafeDecisionModel({
    model: 'decision-latest',
    fetch: async () => Response.json({
      answers: {
        routing: { value: 'select_route', probabilities: { select_route: 0.99 } },
        is_ambiguous: { probability: 0.01 },
      },
    }),
  });

  const runtime = new DjinnDecision({
    flows: [{
      id: 'route',
      description: 'Route customer',
      initial: 'check',
      steps: {
        check: { onExecute: ({ state }) => complete({ output: `tier:${state.get('tier')}` }) },
      },
    }],
    model,
    store: new FlowStore(new RamStoreAdapter()),
    state: new State(await memory.snapshot('customer-7', { tags: ['billing'] })),
  });

  const res = await runtime.interact({ input: 'help' });
  assert.equal(res.output, 'tier:vip');
});

test('DjinnDecision records interactions automatically when InteractionStore is configured', async () => {
  const adapter = new RamStoreAdapter();
  const interactions = new InteractionStore(adapter);

  const model = new TypesafeDecisionModel({
    model: 'decision-latest',
    fetch: async () => Response.json({
      answers: {
        routing: { value: 'select_greet', probabilities: { select_greet: 0.99 } },
        is_ambiguous: { probability: 0.01 },
      },
    }),
  });

  const runtime = new DjinnDecision({
    flows: [{
      id: 'greet',
      description: 'Greet user',
      initial: 'say_hi',
      steps: {
        say_hi: { onExecute: ({ input }) => complete({ output: `Hello ${String(input)}` }) },
      },
    }],
    model,
    store: new FlowStore(adapter),
    interactions,
  });

  const res = await runtime.interact({ input: 'Marcus' });
  assert.equal(res.output, 'Hello Marcus');
  const entries = await interactions.list(res.sessionId);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].content, 'Marcus');
  assert.equal(entries[1].content, 'Hello Marcus');

  await runtime.deleteSession(res.sessionId);
  assert.equal(await interactions.count(res.sessionId), 0);
});
