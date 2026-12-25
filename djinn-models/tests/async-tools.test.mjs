import test from 'node:test';
import assert from 'node:assert/strict';
import { DjinnError, getLocals, runWithScope } from '@djinn-ai/core';
import { CodeTool, LocalTool, Toolbox } from '../dist/index.js';

test('CodeTool async: true validates args synchronously, detaches from caller abort, preserves locals, fires onComplete, and drains', async () => {
  const completed = [];
  let sawTenant = null;

  const slowJob = new CodeTool({
    name: 'slow_job',
    description: 'Slow background job',
    inputSchema: {
      type: 'object',
      properties: { report: { type: 'string' } },
      required: ['report'],
      additionalProperties: false,
    },
    async: true,
    onComplete: (result, ctx) => {
      completed.push({ result, ctx });
    },
    handler: async ({ report }) => {
      sawTenant = getLocals().tenantId;
      await new Promise(r => setTimeout(r, 50));
      return { generated: report };
    },
  });

  // Invalid args still fail synchronously before dispatch
  await assert.rejects(
    () => slowJob.call({ report: 123 }),
    err => err instanceof DjinnError && err.code === 'INVALID_TOOL_ARGUMENTS',
  );

  // Detached execution survives caller AbortSignal while keeping locals
  const reqAbort = new AbortController();
  const toolbox = new Toolbox([slowJob]);
  const res = await runWithScope({ signal: reqAbort.signal, locals: { tenantId: 'tenant-async' } }, () =>
    toolbox.call('slow_job', { report: 'Q4' }),
  );
  assert.equal(res.ok, true);
  assert.equal(res.value.status, 'dispatched');
  assert.ok(typeof res.value.jobId === 'string' && res.value.jobId.length > 0);
  reqAbort.abort(new Error('HTTP response sent'));

  await toolbox.drain();
  assert.equal(sawTenant, 'tenant-async');
  assert.equal(completed.length, 1);
  assert.equal(completed[0].result.ok, true);
  assert.deepEqual(completed[0].result.value, { generated: 'Q4' });
  assert.equal(completed[0].ctx.jobId, res.value.jobId);
  assert.deepEqual(completed[0].ctx.args, { report: 'Q4' });

  // Fail-fast constructor guards
  assert.throws(
    () => new CodeTool({ name: 'bad1', description: 'x', async: true, handler: () => 1 }),
    err => err instanceof DjinnError && err.code === 'INVALID_TOOL',
  );
  assert.throws(
    () => new CodeTool({ name: 'bad2', description: 'x', suspend: true, async: true, onComplete: () => {} }),
    err => err instanceof DjinnError && err.code === 'INVALID_TOOL',
  );
});

test('LocalTool async: true spawns detached CLI, returns dispatched immediately, fires onComplete, and drains', async () => {
  const completed = [];
  const cliTool = new LocalTool({
    name: 'legacy_cli',
    description: 'Slow legacy CLI',
    command: process.execPath,
    args: ['-e', 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>setTimeout(()=>console.log(JSON.stringify({echo:JSON.parse(d)})),50));'],
    inputSchema: {
      type: 'object',
      properties: { quarter: { type: 'string' } },
      required: ['quarter'],
      additionalProperties: false,
    },
    async: true,
    onComplete: (result, ctx) => {
      completed.push({ result, ctx });
    },
  });

  const reqAbort = new AbortController();
  const res = await cliTool.call({ quarter: 'Q1' }, { signal: reqAbort.signal });
  assert.equal(res.ok, true);
  assert.equal(res.value.status, 'dispatched');
  reqAbort.abort(new Error('caller gone'));

  await cliTool.drain();
  assert.equal(completed.length, 1);
  assert.equal(completed[0].result.ok, true);
  assert.deepEqual(completed[0].result.value, { echo: { quarter: 'Q1' } });
});
