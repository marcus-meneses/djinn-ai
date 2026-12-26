import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporary = await mkdtemp(`${tmpdir()}/djinn-evals-pack-`);

try {
  const out = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], {
      cwd: pkgRoot,
      stdio: 'pipe',
      encoding: 'utf8',
    }),
  );
  const packed = Array.isArray(out) ? out[0] : (out && Array.isArray(out.files) ? out : Object.values(out)[0]);
  for (const file of ['dist/index.js', 'dist/index.cjs', 'dist/index.d.ts', 'dist/cli.js']) {
    if (!packed.files.some(f => f.path === file)) {
      throw new Error(`Missing ${file} in @djinn-ai/evals tarball`);
    }
  }
  console.log('djinn-evals package check passed: clean tarball with CLI bin and ESM/CJS/DTS exports.');
} finally {
  await rm(temporary, { recursive: true, force: true });
}
