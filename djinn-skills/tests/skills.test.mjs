import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSkill } from '../dist/index.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const modelsDist = resolve(pkgRoot, '../djinn-models/dist/index.js');

test('compileSkill bundles a TS Toolbox entrypoint into a single-file executable .mjs CLI and SKILL.md', async t => {
  const workDir = await mkdtemp(join(tmpdir(), 'djinn-skills-test-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const entryFile = join(workDir, 'my-toolbox.ts');
  const outDir = join(workDir, 'out-skill');

  await writeFile(entryFile, `
    import { CodeTool, Toolbox } from ${JSON.stringify(modelsDist)};

    const calc = new CodeTool({
      name: 'multiply',
      description: 'Multiply two numbers',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          a: { type: 'number' },
          b: { type: 'number' },
        },
        required: ['a', 'b'],
        additionalProperties: false,
      },
      handler: async ({ a, b }) => ({ product: (a as number) * (b as number) }),
    });

    export default new Toolbox([calc]);
  `, 'utf8');

  const compiled = await compileSkill({
    entry: entryFile,
    outDir,
    name: 'math-skill',
    description: 'Math helper tools for local agents.',
  });

  assert.equal(compiled.name, 'math-skill');
  assert.equal(compiled.tools.length, 1);
  assert.equal(compiled.tools[0].name, 'multiply');

  // Execute bundled CLI directly (zero external node_modules needed)
  const out = execFileSync(process.execPath, [compiled.cliPath, 'multiply', '--json', '{"a":6,"b":7}'], {
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, { product: 42 });

  // Invalid schema arguments return ok: false and non-zero exit code
  assert.throws(
    () => execFileSync(process.execPath, [compiled.cliPath, 'multiply', '--json', '{"a":"bad"}'], { encoding: 'utf8', stdio: 'pipe' }),
    err => {
      const parsedErr = JSON.parse(err.stdout || err.stderr);
      return parsedErr.ok === false && parsedErr.problem.code === 'INVALID_TOOL_ARGUMENTS';
    },
  );

  // Verify SKILL.md content
  const skillMd = await readFile(compiled.skillPath, 'utf8');
  assert.ok(skillMd.includes('name: math-skill'));
  assert.ok(skillMd.includes('### `multiply` _(read-only, idempotent)_'));
  assert.ok(skillMd.includes('trusted local and coding agents'));
});
