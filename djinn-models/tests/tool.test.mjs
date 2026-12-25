import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalTool, Toolbox } from '../dist/index.js';
import { DjinnError } from '@djinn-ai/core';

test('LocalTool defines a single stdio tool and describes it without leaking command/env or allowing mutation', () => {
  const args = ['--json', '--quiet'];
  const env = { API_SECRET: 'super-secret' };
  const inputSchema = {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  };
  const annotations = { readOnlyHint: true, idempotentHint: true };

  const readFile = new LocalTool({
    name: 'read_file',
    description: '  Read a local file via stdio helper  ',
    command: 'node',
    args,
    env,
    cwd: '/tmp',
    inputSchema,
    timeoutMs: 5000,
    annotations,
  });

  // Mutating caller objects must not affect stored tool.
  args.push('--tampered');
  env.API_SECRET = 'changed';
  inputSchema.required.push('tampered');
  annotations.readOnlyHint = false;

  const described = readFile.describe();
  assert.deepEqual(described, {
    name: 'read_file',
    description: 'Read a local file via stdio helper',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  });

  // Never leak stdio execution details or env secrets in describe().
  assert.equal('command' in described, false);
  assert.equal('args' in described, false);
  assert.equal('env' in described, false);
  assert.equal('cwd' in described, false);
  assert.equal('timeoutMs' in described, false);

  // Mutating the returned description must not affect subsequent describe() calls.
  described.inputSchema.required.push('mutated');
  assert.deepEqual(readFile.describe().inputSchema.required, ['path']);
});

test('LocalTool defaults inputSchema and scopes cleanly via Toolbox.enable / Toolbox.disable', async () => {
  const listCwd = new LocalTool({ name: 'list_cwd', description: 'List files', command: 'ls' });
  const deleteFile = new LocalTool({ name: 'delete_file', description: 'Delete file', command: 'rm' });

  assert.deepEqual(listCwd.describe(), {
    name: 'list_cwd',
    description: 'List files',
    inputSchema: { type: 'object', properties: {}, required: [] },
  });

  const box = new Toolbox([listCwd, deleteFile]);

  const safe = box.disable(['delete_file']);
  assert.ok(safe instanceof Toolbox);
  assert.deepEqual(safe.list().map(t => t.name), ['list_cwd']);
  assert.equal(safe.has('delete_file'), false);
  await assert.rejects(
    () => safe.call('delete_file'),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );

  const onlyList = box.enable(['list_cwd']);
  assert.ok(onlyList instanceof Toolbox);
  assert.deepEqual(onlyList.list().map(t => t.name), ['list_cwd']);

  // Source toolbox remains untouched.
  assert.deepEqual(box.list().map(t => t.name), ['list_cwd', 'delete_file']);

  assert.throws(
    () => box.disable(['missing']),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
});

test('LocalTool rejects invalid stdio options and Toolbox rejects duplicates', () => {
  const a = new LocalTool({ name: 'search_docs', description: 'Search local docs', command: 'rg' });
  const b = new LocalTool({ name: 'search_docs', description: 'Duplicate', command: 'rg' });

  assert.throws(
    () => new Toolbox([a, b]),
    (error) => error instanceof DjinnError && error.code === 'TOOL_EXISTS' && error.statusCode === 409,
  );

  const invalidCases = [
    null,
    { name: 'bad name!', description: 'Invalid chars', command: 'node' },
    { name: 'no_desc', description: '   ', command: 'node' },
    { name: 'no_cmd', description: 'Missing command', command: '   ' },
    { name: 'bad_args', description: 'Non-string args', command: 'node', args: [123] },
    { name: 'bad_env', description: 'Non-string env', command: 'node', env: { PORT: 8080 } },
    { name: 'bad_cwd', description: 'Blank cwd', command: 'node', cwd: '   ' },
    { name: 'bad_schema', description: 'Wrong schema type', command: 'node', inputSchema: { type: 'array' } },
    { name: 'bad_timeout', description: 'Zero timeout', command: 'node', timeoutMs: 0 },
    { name: 'bad_annotation', description: 'Unknown hint', command: 'node', annotations: { unknownHint: true } },
  ];

  for (const invalid of invalidCases) {
    assert.throws(
      () => new LocalTool(invalid),
      (error) => error instanceof DjinnError && error.code === 'INVALID_TOOL' && error.statusCode === 400,
    );
  }
});
