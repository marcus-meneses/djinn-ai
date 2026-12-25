import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve('.');
const coreRoot = resolve(root, '../djinn-core');
const modelsRoot = resolve(root, '../djinn-models');
const temporary = await mkdtemp(join(tmpdir(), 'djinn-mcp-package-'));
const env = { ...process.env, npm_config_cache: process.env.npm_config_cache || join(root, '../node_modules/.cache/npm') };
const run = (command, args, cwd = temporary) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const pack = cwd => {
  const out = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], cwd));
  if (Array.isArray(out)) return out[0];
  return out && Array.isArray(out.files) ? out : Object.values(out)[0];
};
try {
  const packedCore = pack(coreRoot);
  const packedModels = pack(modelsRoot);
  const packedMcp = pack(root);
  assert.ok(packedMcp.files.every(file => /^(dist\/|README.md$|LICENSE$|package.json$)/.test(file.path)));
  await writeFile(join(temporary, 'package.json'), JSON.stringify({
    name: 'djinn-mcp-consumer-check',
    private: true,
    type: 'module',
    overrides: {
      '@djinn-ai/core': `file:${join(temporary, packedCore.filename)}`,
      '@djinn-ai/models': `file:${join(temporary, packedModels.filename)}`,
    },
  }));
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packedMcp.filename)]);
  await writeFile(join(temporary, 'esm.mjs'), `import { Mcp, Tool, McpServer, discoverMcpOAuth } from '@djinn-ai/mcp';
    if (typeof Mcp !== 'function' || typeof Tool !== 'function' || typeof McpServer !== 'function' || typeof discoverMcpOAuth !== 'function') throw Error('ESM MCP exports missing');`);
  run(process.execPath, ['esm.mjs']);
  run(process.execPath, ['-e', "const { Mcp, Tool, McpServer, discoverMcpOAuth } = require('@djinn-ai/mcp'); if (typeof Mcp !== 'function' || typeof Tool !== 'function' || typeof McpServer !== 'function' || typeof discoverMcpOAuth !== 'function') throw Error('CJS MCP exports missing');"]);
  console.log('djinn-mcp package check passed: clean tarball, ESM/CJS verified.');
} finally { await rm(temporary, { recursive: true, force: true }); }
