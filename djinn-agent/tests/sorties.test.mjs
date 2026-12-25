import test from 'node:test';
import assert from 'node:assert/strict';
import { DjinnError, getLocals, RamStoreAdapter } from '@djinn-ai/core';
import { CodeTool, Toolbox } from '@djinn-ai/models';
import { Agent, AgentManager, AgentStore } from '../dist/index.js';

function createStubModel(handler) {
  let turn = 0;
  return {
    async respond() { return { ok: true, value: 'ok' }; },
    async respondStream() { return { ok: true, value: 'ok' }; },
    async eval() { return { ok: true, value: { pass: true, reason: 'ok' } }; },
    async rate() { return { ok: true, value: { rating: 1, reason: 'ok' } }; },
    async act(opts) {
      turn += 1;
      const res = await handler(opts, turn);
      return { ok: true, value: res };
    },
  };
}

function dummyTool(name = 'ping') {
  return new CodeTool({
    name,
    description: 'Ping',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => ({ pong: true }),
  });
}

test('Regular Agent with workers suspends on sortie when run standalone, and AgentManager executes awaited workers in parallel', async () => {
  let activeWorkers = 0;
  let maxConcurrent = 0;
  const observedLocals = [];
  const completedWorkers = [];
  let capturedSortieToolDesc = '';

  const pricing = new Agent({
    id: 'pricing',
    description: 'Calculates SKU prices',
    stateless: true,
    instructions: 'SECRET_PRICING_PROMPT',
    toolbox: new Toolbox([dummyTool('noop_p')]),
    onComplete: res => { completedWorkers.push({ id: 'pricing', ok: res.ok, content: res.ok ? res.value.content : null }); },
    model: createStubModel(async ({ input }) => {
      activeWorkers += 1;
      maxConcurrent = Math.max(maxConcurrent, activeWorkers);
      observedLocals.push(getLocals().tenantId);
      await new Promise(r => setTimeout(r, 35));
      activeWorkers -= 1;
      return { type: 'answer', content: `Price: ${input}` };
    }),
  });

  const inventory = new Agent({
    id: 'inventory',
    description: 'Checks SKU stock',
    stateless: true,
    instructions: 'SECRET_INVENTORY_PROMPT',
    toolbox: new Toolbox([dummyTool('noop_i')]),
    onComplete: res => { completedWorkers.push({ id: 'inventory', ok: res.ok, content: res.ok ? res.value.content : null }); },
    model: createStubModel(async ({ input }) => {
      activeWorkers += 1;
      maxConcurrent = Math.max(maxConcurrent, activeWorkers);
      observedLocals.push(getLocals().tenantId);
      await new Promise(r => setTimeout(r, 35));
      activeWorkers -= 1;
      return { type: 'answer', content: `Stock: ${input}` };
    }),
  });

  // 1. Standalone run without AgentManager returns status: 'suspended' cleanly
  const standaloneCoord = new Agent({
    id: 'standalone',
    instructions: 'Coordinate.',
    toolbox: new Toolbox([dummyTool('noop_s')]),
    workers: [pricing, inventory],
    model: createStubModel(async ({ toolbox }) => {
      capturedSortieToolDesc = toolbox.describe('sortie')?.description ?? '';
      return {
        type: 'tool',
        name: 'sortie',
        args: { tasks: [{ agent: 'pricing', task: 'SKU-1' }] },
      };
    }),
  });

  const standaloneRes = await standaloneCoord.run({ input: 'Check SKU-1' });
  assert.equal(standaloneRes.ok, true);
  assert.equal(standaloneRes.status, 'suspended');
  assert.equal(standaloneRes.value.tool, 'sortie');
  assert.equal(capturedSortieToolDesc.includes('SECRET_PRICING_PROMPT'), false);

  // 2. Through AgentManager, manager intercepts sortie suspension, runs workers in parallel, and resumes coordinator
  const store = new AgentStore(new RamStoreAdapter());
  const coordinator = new Agent({
    id: 'coordinator',
    store,
    instructions: 'Coordinate specialists.',
    toolbox: new Toolbox([dummyTool('noop_c')]),
    workers: [pricing, inventory],
    model: createStubModel(async ({ messages }, turn) => {
      if (turn === 1) {
        return {
          type: 'tool',
          name: 'sortie',
          args: {
            tasks: [
              { agent: 'pricing', task: 'SKU-ABC' },
              { agent: 'inventory', task: 'SKU-ABC' },
            ],
          },
        };
      }
      const lastMsg = messages.at(-1);
      return { type: 'answer', content: String(lastMsg.content) };
    }),
  });

  const manager = new AgentManager({
    agents: [coordinator],
    initial: 'coordinator',
  });

  const res = await manager.run({ input: 'Check SKU-ABC', locals: { tenantId: 'tenant-42' } });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(maxConcurrent, 2, 'Expected awaited workers to run in parallel');
  assert.deepEqual(observedLocals, ['tenant-42', 'tenant-42']);
  assert.equal(completedWorkers.length, 2);
  assert.ok(res.value.content.includes('Price: SKU-ABC'));
  assert.ok(res.value.content.includes('Stock: SKU-ABC'));
});

test('AgentManager runs wait: false workers detached, fires worker onComplete, survives caller abort, and awaits via drain()', async () => {
  const deliveries = [];
  let workerSawTenant = null;

  const digest = new Agent({
    id: 'digest',
    description: 'Background digest writer',
    stateless: true,
    instructions: 'Write digest.',
    toolbox: new Toolbox([dummyTool('noop_d')]),
    onComplete: async res => {
      deliveries.push({ ok: res.ok, content: res.ok ? res.value.content : null });
    },
    model: createStubModel(async () => {
      workerSawTenant = getLocals().tenantId;
      await new Promise(r => setTimeout(r, 60));
      return { type: 'answer', content: 'Digest saved' };
    }),
  });

  const front = new Agent({
    id: 'front',
    store: new AgentStore(new RamStoreAdapter()),
    instructions: 'Dispatch digest.',
    toolbox: new Toolbox([dummyTool('noop_f')]),
    workers: [digest],
    model: createStubModel(async (_opts, turn) => {
      if (turn === 1) {
        return {
          type: 'tool',
          name: 'sortie',
          args: { tasks: [{ agent: 'digest', task: 'summarize session', wait: false }] },
        };
      }
      return { type: 'answer', content: 'Dispatched!' };
    }),
  });

  const appShutdown = new AbortController();
  const manager = new AgentManager({
    agents: [front],
    initial: 'front',
    signal: appShutdown.signal,
  });

  const requestAbort = new AbortController();
  const res = await manager.run({ input: 'Kick off digest', signal: requestAbort.signal, locals: { tenantId: 'acme' } });
  assert.equal(res.ok, true);
  assert.equal(res.value.content, 'Dispatched!');
  // Abort HTTP request immediately; detached worker must still finish and fire onComplete
  requestAbort.abort(new Error('HTTP request ended'));

  await manager.drain();
  assert.equal(workerSawTenant, 'acme');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].content, 'Digest saved');
});

test('Agent validates workers fail-fast (requires StatelessAgent with id, description, and onComplete)', () => {
  const model = createStubModel(async () => ({ type: 'answer', content: 'ok' }));

  const statefulWorker = new Agent({
    id: 'stateful_w',
    description: 'Not stateless',
    instructions: 'Hi',
    toolbox: new Toolbox([dummyTool('t1')]),
    onComplete: () => {},
    model,
  });

  const noOnComplete = new Agent({
    id: 'no_cb',
    description: 'Missing onComplete',
    stateless: true,
    instructions: 'Hi',
    toolbox: new Toolbox([dummyTool('t2')]),
    model,
  });

  assert.throws(
    () => new Agent({ id: 'c1', instructions: 'Hi', toolbox: new Toolbox([dummyTool('t3')]), model, workers: [statefulWorker] }),
    err => err instanceof DjinnError && err.code === 'INVALID_AGENT',
  );
  assert.throws(
    () => new Agent({ id: 'c2', instructions: 'Hi', toolbox: new Toolbox([dummyTool('t4')]), model, workers: [noOnComplete] }),
    err => err instanceof DjinnError && err.code === 'INVALID_AGENT',
  );
});

test('Agent.drain() and AgentManager.drain() automatically drain in-flight async: true tools', async () => {
  const done = [];
  const asyncReport = new CodeTool({
    name: 'generate_report',
    description: 'Generate async report',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    async: true,
    onComplete: (result, ctx) => { done.push({ ok: result.ok, value: result.ok ? result.value : null, jobId: ctx.jobId }); },
    handler: async ({ id }) => {
      await new Promise(r => setTimeout(r, 50));
      return { pdf: `${id}.pdf` };
    },
  });

  const agent = new Agent({
    id: 'reporter',
    store: new AgentStore(new RamStoreAdapter()),
    instructions: 'Run reports.',
    toolbox: new Toolbox([asyncReport]),
    model: createStubModel(async (_opts, turn) => {
      if (turn === 1) {
        return { type: 'tool', name: 'generate_report', args: { id: 'q4' } };
      }
      return { type: 'answer', content: 'Report started.' };
    }),
  });

  const manager = new AgentManager({ agents: [agent], initial: 'reporter' });
  const res = await manager.run({ input: 'Generate Q4 report' });
  assert.equal(res.ok, true);
  assert.equal(res.value.content, 'Report started.');
  assert.equal(done.length, 0, 'Async tool should still be running after manager.run() returns');

  await manager.drain();
  assert.equal(done.length, 1);
  assert.deepEqual(done[0].value, { pdf: 'q4.pdf' });
});
