import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeTool, Toolbox } from '@djinn-ai/models';
import { Agent, AgentStore } from '../dist/index.js';
import { RamStoreAdapter } from '@djinn-ai/core';

function createStubModel(turns) {
  let idx = 0;
  const seenOptions = [];
  return {
    seenOptions,
    async respond() {
      return { ok: true, value: 'ok' };
    },
    async respondStream() {
      return { ok: true, value: 'ok' };
    },
    async eval() {
      return { ok: true, value: { pass: true, reason: 'ok' } };
    },
    async rate() {
      return { ok: true, value: { rating: 1, reason: 'ok' } };
    },
    async act(opts) {
      seenOptions.push(opts);
      const next = turns[idx++];
      if (!next) return { ok: true, value: { type: 'answer', content: 'done' } };
      return { ok: true, value: next };
    },
  };
}

test('Agent executes readOnlyHint: true batches concurrently via Promise.all and persists tool_batch history', async () => {
  let inFlight = 0;
  let maxConcurrent = 0;
  const preSeen = [];
  const postSeen = [];

  const fetchA = new CodeTool({
    name: 'fetch_a',
    description: 'Read A',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise(r => setTimeout(r, 40));
      inFlight -= 1;
      return { source: 'A' };
    },
  });
  const fetchB = new CodeTool({
    name: 'fetch_b',
    description: 'Read B',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise(r => setTimeout(r, 40));
      inFlight -= 1;
      return { source: 'B' };
    },
  });

  const model = createStubModel([
    {
      type: 'tool_batch',
      calls: [
        { name: 'fetch_a', args: {}, callId: 'c1' },
        { name: 'fetch_b', args: {}, callId: 'c2' },
      ],
    },
    { type: 'answer', content: 'Combined A and B' },
  ]);

  const store = new AgentStore(new RamStoreAdapter());
  const agent = new Agent({
    model,
    toolbox: new Toolbox([fetchA, fetchB]),
    instructions: 'Fetch data',
    store,
    allowParallelTools: true,
    preToolUse: ctx => { preSeen.push(ctx.tool); },
    postToolUse: ctx => { postSeen.push(ctx.tool); },
  });

  const res = await agent.run({ input: 'Get both' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.value.content, 'Combined A and B');
  assert.equal(model.seenOptions[0].allowParallelTools, true);
  assert.equal(maxConcurrent, 2, 'Expected both read-only tools to overlap concurrently');
  assert.deepEqual(preSeen.sort(), ['fetch_a', 'fetch_b']);
  assert.deepEqual(postSeen.sort(), ['fetch_a', 'fetch_b']);

  // Verify persisted session contains valid tool_batch entry and second act() received role: 'tool_batch'
  const session = await store.load(res.value.sessionId);
  assert.equal(session.history[1].role, 'tool_batch');
  assert.equal(session.history[1].calls.length, 2);
  assert.equal(model.seenOptions[1].messages[1].role, 'tool_batch');
});

test('Agent falls back to sequential execution when any tool in a batch is not readOnlyHint: true', async () => {
  const events = [];
  const readTool = new CodeTool({
    name: 'read_item',
    description: 'Read item',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      events.push('read-start');
      await new Promise(r => setTimeout(r, 30));
      events.push('read-end');
      return { ok: true };
    },
  });
  const writeTool = new CodeTool({
    name: 'write_item',
    description: 'Write item',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      events.push('write-start');
      await new Promise(r => setTimeout(r, 10));
      events.push('write-end');
      return { written: true };
    },
  });

  const model = createStubModel([
    {
      type: 'tool_batch',
      calls: [
        { name: 'read_item', args: {}, callId: 'm1' },
        { name: 'write_item', args: {}, callId: 'm2' },
      ],
    },
    { type: 'answer', content: 'Done sequentially' },
  ]);

  const agent = new Agent({
    model,
    toolbox: new Toolbox([readTool, writeTool]),
    instructions: 'Run tools',
    allowParallelTools: true,
    stateless: true,
  });

  const res = await agent.run({ input: 'Do both' });
  assert.equal(res.ok, true);
  assert.deepEqual(events, ['read-start', 'read-end', 'write-start', 'write-end']);
});

test('Agent handles suspend: true inside a tool_batch cleanly with zero unmatched callIds', async () => {
  const executed = [];
  const lookup = new CodeTool({
    name: 'lookup',
    description: 'Lookup',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    handler: async ({ id }) => {
      executed.push(id);
      return { found: id };
    },
  });

  const model = createStubModel([
    {
      type: 'tool_batch',
      calls: [
        { name: 'lookup', args: { id: 'first' }, callId: 'c_first' },
        { name: 'clarify', args: { question: 'Which region?' }, callId: 'c_clarify' },
        { name: 'lookup', args: { id: 'trailing' }, callId: 'c_trailing' },
      ],
    },
  ]);

  const agent = new Agent({
    model,
    toolbox: new Toolbox([lookup]),
    instructions: 'Help user',
    allowParallelTools: true,
    stateless: true,
  });

  const res = await agent.run({ input: 'Check' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'suspended');
  assert.equal(res.value.tool, 'clarify');
  assert.deepEqual(executed, ['first']);
  // History has user -> paired tool result for 'first' -> suspend for 'clarify'; 'trailing' is NOT stored
  assert.equal(res.value.history.length, 3);
  assert.equal(res.value.history[1].role, 'tool');
  assert.equal(res.value.history[1].callId, 'c_first');
  assert.equal(res.value.history[2].role, 'suspend');
  assert.equal(res.value.history[2].tool, 'clarify');
});
