import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeTool, OpenAIModel, Toolbox } from '../dist/index.js';
import { DjinnError } from '@djinn-ai/core';

test('CodeTool defines a single in-process tool, describes safely, validates args, and returns cloned JSON', async () => {
  const tipTool = new CodeTool({
    name: 'calculate_tip',
    description: '  Calculate tip and total  ',
    inputSchema: {
      type: 'object',
      properties: {
        bill: { type: 'number' },
        percent: { type: 'number' },
      },
      required: ['bill', 'percent'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: ({ bill, percent }, { signal }) => {
      assert.ok(signal instanceof AbortSignal);
      const tip = Number(((bill * percent) / 100).toFixed(2));
      return { tip, total: Number((bill + tip).toFixed(2)) };
    },
  });

  assert.equal(tipTool.name, 'calculate_tip');
  assert.equal(tipTool.description, 'Calculate tip and total');

  const described = tipTool.describe();
  assert.deepEqual(described, {
    name: 'calculate_tip',
    description: 'Calculate tip and total',
    inputSchema: {
      type: 'object',
      properties: { bill: { type: 'number' }, percent: { type: 'number' } },
      required: ['bill', 'percent'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  });
  assert.equal('handler' in described, false);
  assert.equal('timeoutMs' in described, false);

  const ok = await tipTool.call({ bill: 80, percent: 15 });
  assert.deepEqual(ok, { ok: true, value: { tip: 12, total: 92 } });

  await assert.rejects(
    () => tipTool.call({ bill: 'eighty', percent: 15 }),
    error => error instanceof DjinnError && error.code === 'INVALID_TOOL_ARGUMENTS' && error.statusCode === 400,
  );
});

test('CodeTool normalizes handler errors, non-JSON returns, timeouts, and AbortSignal without leaking secrets', async () => {
  const explodeTool = new CodeTool({
    name: 'explode',
    description: 'Throws a private error',
    handler: () => { throw new Error('secret-db-password'); },
  });
  const badJsonTool = new CodeTool({
    name: 'bad_json',
    description: 'Returns non-JSON value',
    handler: () => ({ fn: () => {} }),
  });
  const slowTool = new CodeTool({
    name: 'slow',
    description: 'Waits longer than timeout',
    timeoutMs: 40,
    handler: async (_args, { signal }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve('late'), 5_000);
      timer.unref?.();
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    }),
  });

  const failed = await explodeTool.call();
  assert.equal(failed.ok, false);
  assert.equal(failed.problem.code, 'TOOL_EXECUTION_FAILED');
  assert.ok(!JSON.stringify(failed).includes('secret-db-password'));

  const invalidJson = await badJsonTool.call();
  assert.equal(invalidJson.ok, false);
  assert.equal(invalidJson.problem.code, 'TOOL_RESPONSE_INVALID');

  const timedOut = await slowTool.call();
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.problem.code, 'TOOL_TIMEOUT');
  assert.equal(timedOut.problem.retryable, true);

  const controller = new AbortController();
  const pending = slowTool.call({}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.problem.code, 'TOOL_ABORTED');
});

test('CodeTool composes into Toolbox with immutable enable/disable scoping and pairs with model.act()', async () => {
  const doubleTool = new CodeTool({
    name: 'double',
    description: 'Double a number',
    inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false },
    handler: ({ n }) => ({ doubled: n * 2 }),
  });
  const wipeTool = new CodeTool({
    name: 'admin_wipe',
    description: 'Wipe internal cache',
    handler: () => ({ wiped: true }),
  });

  const fullBox = new Toolbox([doubleTool, wipeTool]);
  const safeBox = fullBox.disable(['admin_wipe']);
  assert.ok(safeBox instanceof Toolbox);
  assert.deepEqual(safeBox.list().map(t => t.name), ['double']);
  assert.deepEqual(fullBox.list().map(t => t.name), ['double', 'admin_wipe']);

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json({
      choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'double', arguments: '{"n":21}' } }] } }],
    }),
  });

  const action = await model.act({ instructions: 'Double 21.', input: '21', toolbox: safeBox });
  assert.equal(action.ok, true);
  assert.equal(action.value.type, 'tool');

  const result = await safeBox.call(action.value.name, action.value.args);
  assert.deepEqual(result, { ok: true, value: { doubled: 42 } });

  await assert.rejects(
    () => safeBox.call('admin_wipe'),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
});

test('CodeTool rejects invalid options and Toolbox rejects duplicate names', async () => {
  const ping1 = new CodeTool({ name: 'ping', description: 'Ping', handler: () => 'pong' });
  const ping2 = new CodeTool({ name: 'ping', description: 'Dup', handler: () => 'pong' });
  assert.throws(
    () => new Toolbox([ping1, ping2]),
    error => error instanceof DjinnError && error.code === 'TOOL_EXISTS' && error.statusCode === 409,
  );
  for (const invalid of [
    null,
    { name: 'bad name!', description: 'x', handler: () => null },
    { name: 'no_desc', description: ' ', handler: () => null },
    { name: 'no_fn', description: 'x', handler: 'not-a-fn' },
    { name: 'bad_timeout', description: 'x', handler: () => null, timeoutMs: 0 },
    { name: 'bad_suspend', description: 'x', handler: () => null, suspend: 'yes' },
  ]) {
    assert.throws(
      () => new CodeTool(invalid),
      error => error instanceof DjinnError && error.code === 'INVALID_TOOL' && error.statusCode === 400,
    );
  }

  const suspendOnly = new CodeTool({
    name: 'confirm_action',
    description: 'Pause for confirmation',
    suspend: true,
  });
  assert.equal(suspendOnly.suspend, true);
  assert.equal('suspend' in suspendOnly.describe(), false);
  assert.deepEqual(await suspendOnly.call(), { ok: true, value: null });
});
