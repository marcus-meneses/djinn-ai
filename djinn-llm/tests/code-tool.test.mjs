import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeTool, DjinnError, OpenAIModel, Toolbox } from '../dist/index.js';

test('CodeTool registers in-process handlers, describes safely, validates args, and returns cloned JSON', async () => {
  const codeTools = new CodeTool().register({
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

  const described = codeTools.describe('calculate_tip');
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

  const ok = await codeTools.call('calculate_tip', { bill: 80, percent: 15 });
  assert.deepEqual(ok, { ok: true, value: { tip: 12, total: 92 } });

  await assert.rejects(
    () => codeTools.call('calculate_tip', { bill: 'eighty', percent: 15 }),
    error => error instanceof DjinnError && error.code === 'INVALID_TOOL_ARGUMENTS' && error.statusCode === 400,
  );
});

test('CodeTool normalizes handler errors, non-JSON returns, timeouts, and AbortSignal without leaking secrets', async () => {
  const codeTools = new CodeTool()
    .register({
      name: 'explode',
      description: 'Throws a private error',
      handler: () => { throw new Error('secret-db-password'); },
    })
    .register({
      name: 'bad_json',
      description: 'Returns non-JSON value',
      handler: () => ({ fn: () => {} }),
    })
    .register({
      name: 'slow',
      description: 'Waits longer than timeout',
      timeoutMs: 40,
      handler: async (_args, { signal }) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve('late'), 5_000);
        timer.unref?.();
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      }),
    });

  const failed = await codeTools.call('explode');
  assert.equal(failed.ok, false);
  assert.equal(failed.problem.code, 'TOOL_EXECUTION_FAILED');
  assert.ok(!JSON.stringify(failed).includes('secret-db-password'));

  const invalidJson = await codeTools.call('bad_json');
  assert.equal(invalidJson.ok, false);
  assert.equal(invalidJson.problem.code, 'TOOL_RESPONSE_INVALID');

  const timedOut = await codeTools.call('slow');
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.problem.code, 'TOOL_TIMEOUT');
  assert.equal(timedOut.problem.retryable, true);

  const controller = new AbortController();
  const pending = codeTools.call('slow', {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.problem.code, 'TOOL_ABORTED');
});

test('CodeTool supports immutable enable/disable views and composes into Toolbox with model.act()', async () => {
  const codeTools = new CodeTool()
    .register({
      name: 'double',
      description: 'Double a number',
      inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false },
      handler: ({ n }) => ({ doubled: n * 2 }),
    })
    .register({
      name: 'admin_wipe',
      description: 'Wipe internal cache',
      handler: () => ({ wiped: true }),
    });

  const safe = codeTools.disable(['admin_wipe']);
  assert.ok(safe instanceof CodeTool);
  assert.deepEqual(safe.list().map(t => t.name), ['double']);
  assert.deepEqual(codeTools.list().map(t => t.name), ['double', 'admin_wipe']);

  const toolbox = new Toolbox([safe]);
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json({
      choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'double', arguments: '{"n":21}' } }] } }],
    }),
  });

  const action = await model.act({ instructions: 'Double 21.', input: '21', toolbox });
  assert.equal(action.ok, true);
  assert.equal(action.value.type, 'tool');

  const result = await toolbox.call(action.value.name, action.value.args);
  assert.deepEqual(result, { ok: true, value: { doubled: 42 } });

  await assert.rejects(
    () => toolbox.call('admin_wipe'),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
});

test('CodeTool rejects duplicate names and invalid registrations', () => {
  const codeTools = new CodeTool().register({ name: 'ping', description: 'Ping', handler: () => 'pong' });
  assert.throws(
    () => codeTools.register({ name: 'ping', description: 'Dup', handler: () => 'pong' }),
    error => error instanceof DjinnError && error.code === 'TOOL_EXISTS' && error.statusCode === 409,
  );
  for (const invalid of [
    { name: 'bad name!', description: 'x', handler: () => null },
    { name: 'no_desc', description: ' ', handler: () => null },
    { name: 'no_fn', description: 'x', handler: 'not-a-fn' },
    { name: 'bad_timeout', description: 'x', handler: () => null, timeoutMs: 0 },
  ]) {
    assert.throws(
      () => codeTools.register(invalid),
      error => error instanceof DjinnError && error.code === 'INVALID_TOOL' && error.statusCode === 400,
    );
  }
});
