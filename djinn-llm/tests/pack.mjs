import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const coreRoot = resolve(root, '../djinn-core');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-llm-package-'));
const env = { ...process.env, npm_config_cache: process.env.npm_config_cache || join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pack = cwd => {
  const out = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], cwd));
  if (Array.isArray(out)) return out[0];
  return out && Array.isArray(out.files) ? out : Object.values(out)[0];
};
try {
  const packedCore = pack(coreRoot);
  const packedLlm = pack(root);
  assert.ok(packedLlm.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-llm-consumer-check',
    private: true,
    type: 'module',
    overrides: { '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}` },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedLlm.filename)]);
  await writeFile(join(temporary, 'esm.mjs'), `import { DjinnLlm, OpenAIModel, Mcp, Tool, LocalTool, CodeTool, Toolbox, FlowStore, FileStoreAdapter, StoreAdapter } from '@djinn-ai/llm';
    const mcp = await Mcp.provide({ url: 'https://mcp.example.com/rpc', fetch: async () => Response.json({ jsonrpc: '2.0', id: '1', result: { tools: [{ name: 'ping', description: 'Ping service' }] } }) });
    if (!(mcp.get('ping') instanceof Tool)) throw Error('Tool failed');
    const local = new LocalTool({ name: 'echo', description: 'Echo', command: 'echo' });
    const code = new CodeTool({ name: 'add', description: 'Add', handler: () => 2 });
    const box = new Toolbox([mcp, local, code]).enable(['ping', 'add']);
    if (box.describe('ping').name !== 'ping' || box.describe('add').name !== 'add') throw Error('Toolbox failed');
    const flow = { id: 'hello', description: 'hello', initial: 'start', steps: { start: { instructions: 'Say ok.', onExecute: () => ({ type: 'complete', output: 'ok' }), onUndo() {} } } };
    const result = await new DjinnLlm({
      flows: [flow],
      model: new OpenAIModel({ model: 'test-model', baseURL: 'http://llm.test/v1', rateLimit: false, fetch: async (_url, init) => JSON.parse(init.body).tools ? Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_hello', arguments: '{}' } }] } }] }) : Response.json({ choices: [{ message: { content: 'greet' } }] }) }),
      store: new FlowStore(new FileStoreAdapter('./sessions')),
    }).interact({ input: 'hi' });
    if (result.output !== 'ok' || typeof StoreAdapter !== 'function') throw Error('ESM failed');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const { DjinnLlm, OpenAIModel, GeminiModel, AnthropicModel, Mcp, Tool, LocalTool, CodeTool, Toolbox, FlowStore, FileStoreAdapter, RamStoreAdapter, StoreAdapter, Logger } = require('@djinn-ai/llm'); if (!DjinnLlm || !OpenAIModel || !GeminiModel || !AnthropicModel || !Mcp || !Tool || !LocalTool || !CodeTool || !Toolbox || !FlowStore || !FileStoreAdapter || !RamStoreAdapter || !StoreAdapter || !Logger) throw Error('CJS failed'); try { require.resolve('express'); throw Error('Express unexpectedly installed'); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }"]);
  console.log('djinn-llm package check passed: clean tarball, ESM/CJS verified, no Express dependency.');
} finally { await rm(temporary, { recursive: true, force: true }); }
