#!/usr/bin/env node
import { compileSkill } from './compiler.js';

function printUsage(): void {
  process.stdout.write(
    [
      'Usage: djinn-skills <entry.ts|js> --out <dir> [options]',
      '',
      'Options:',
      '  --out <dir>            Output directory for CLI and SKILL.md (required)',
      '  --name <name>          Skill name for SKILL.md frontmatter',
      '  --description <text>   Skill description for SKILL.md frontmatter',
      '  --cli-name <file.mjs>  Output bundled CLI filename',
      '  --compile              Also compile a standalone binary via `bun build --compile`',
      '  -h, --help             Show help',
      '',
    ].join('\n'),
  );
}

async function run(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    return;
  }

  let entry: string | undefined;
  let outDir: string | undefined;
  let name: string | undefined;
  let description: string | undefined;
  let cliName: string | undefined;
  let compile = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--out') {
      outDir = argv[++i];
    } else if (arg === '--name') {
      name = argv[++i];
    } else if (arg === '--description') {
      description = argv[++i];
    } else if (arg === '--cli-name') {
      cliName = argv[++i];
    } else if (arg === '--compile') {
      compile = true;
    } else if (!arg.startsWith('-') && !entry) {
      entry = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!entry || !outDir) {
    printUsage();
    process.exitCode = 1;
    return;
  }

  const res = await compileSkill({
    entry,
    outDir,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(cliName ? { cliName } : {}),
    ...(compile ? { compile } : {}),
  });

  process.stdout.write(
    `Compiled skill "${res.name}" (${res.tools.length} tool${res.tools.length === 1 ? '' : 's'}):\n` +
      `  CLI:   ${res.cliPath}\n` +
      `  Skill: ${res.skillPath}\n` +
      (res.binaryPath ? `  Bin:   ${res.binaryPath}\n` : ''),
  );
}

run().catch(error => {
  process.stderr.write(`djinn-skills error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
