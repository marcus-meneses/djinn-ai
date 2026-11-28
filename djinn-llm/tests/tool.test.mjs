import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalTool, DjinnError } from '../dist/index.js';

test('LocalTool registers stdio tools and describes them without leaking command/env or allowing mutation', () => {
  const localTools = new LocalTool();
  const args = ['--json', '--quiet'];
  const env = { API_SECRET: 'super-secret' };
  const inputSchema = {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  };
  const annotations = { readOnlyHint: true, idempotentHint: true };

  const returned = localTools.register({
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

  assert.equal(returned, localTools);

  // Mutating caller objects must not affect stored tool.
  args.push('--tampered');
  env.API_SECRET = 'changed';
  inputSchema.required.push('tampered');
  annotations.readOnlyHint = false;

  const described = localTools.describe('read_file');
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
  assert.deepEqual(localTools.describe('read_file').inputSchema.required, ['path']);
});

test('LocalTool defaults inputSchema and supports immutable enable/disable scopes', async () => {
  const localTools = new LocalTool()
    .register({ name: 'list_cwd', description: 'List files', command: 'ls' })
    .register({ name: 'delete_file', description: 'Delete file', command: 'rm' });

  assert.deepEqual(localTools.describe('list_cwd'), {
    name: 'list_cwd',
    description: 'List files',
    inputSchema: { type: 'object', properties: {}, required: [] },
  });

  const safe = localTools.disable(['delete_file']);
  assert.ok(safe instanceof LocalTool);
  assert.deepEqual(safe.list().map(t => t.name), ['list_cwd']);
  assert.equal(safe.has('delete_file'), false);
  await assert.rejects(
    () => safe.call('delete_file'),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );

  const onlyList = localTools.enable(['list_cwd']);
  assert.ok(onlyList instanceof LocalTool);
  assert.deepEqual(onlyList.list().map(t => t.name), ['list_cwd']);

  // Source registry remains untouched.
  assert.deepEqual(localTools.list().map(t => t.name), ['list_cwd', 'delete_file']);

  assert.throws(
    () => localTools.disable(['missing']),
    error => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
});

test('LocalTool throws DjinnError on unknown tool in describe()', () => {
  const localTools = new LocalTool();
  assert.throws(
    () => localTools.describe('missing_tool'),
    (error) => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
  assert.throws(
    () => localTools.describe(''),
    (error) => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
});

test('LocalTool rejects duplicate tool names and invalid stdio registrations', () => {
  const localTools = new LocalTool();
  localTools.register({
    name: 'search_docs',
    description: 'Search local docs',
    command: 'rg',
  });

  assert.throws(
    () => localTools.register({ name: 'search_docs', description: 'Duplicate', command: 'rg' }),
    (error) => error instanceof DjinnError && error.code === 'TOOL_EXISTS' && error.statusCode === 409,
  );

  const invalidCases = [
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
      () => localTools.register(invalid),
      (error) => error instanceof DjinnError && error.code === 'INVALID_TOOL' && error.statusCode === 400,
    );
  }
});
