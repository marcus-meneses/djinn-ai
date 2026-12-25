import { execFileSync } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { build as esbuild } from 'esbuild';
import type { ToolDescription } from '@djinn-ai/models';

export interface CompileSkillOptions {
  /** Path to a TS/JS entrypoint exporting a Djinn `Toolbox` (default or named `toolbox`, or a sync/async factory returning one). */
  entry: string;
  /** Destination directory where `<cliName>` and `SKILL.md` will be written. */
  outDir: string;
  /** Skill name for SKILL.md frontmatter (defaults to basename of `outDir`). */
  name?: string;
  /** Short skill description for SKILL.md frontmatter. */
  description?: string;
  /** Output CLI filename (defaults to `<name>.mjs`). */
  cliName?: string;
  /** Optional: compile the bundled CLI into a standalone native binary via `bun build --compile`. */
  compile?: boolean;
}

export interface CompileSkillResult {
  name: string;
  outDir: string;
  cliPath: string;
  skillPath: string;
  binaryPath?: string;
  tools: ToolDescription[];
}

function sanitizeSkillName(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'djinn-skill';
}

function buildWrapperSource(absoluteEntry: string): string {
  const importPath = JSON.stringify(absoluteEntry);
  return `
import * as userMod from ${importPath};

async function resolveToolbox() {
  const mod = userMod as Record<string, unknown>;
  const candidate = mod['default'] ?? mod['toolbox'] ?? mod;
  const resolved = typeof candidate === 'function' ? await (candidate as () => unknown)() : await candidate;
  if (!resolved || typeof (resolved as Record<string, unknown>).list !== 'function' || typeof (resolved as Record<string, unknown>).call !== 'function') {
    throw new Error('Entrypoint must export a Djinn Toolbox instance (default or named "toolbox") or a factory returning one.');
  }
  return resolved as { list(): unknown[]; call(name: string, args: unknown): Promise<{ ok: boolean }> };
}

async function main() {
  const args = process.argv.slice(2);
  const toolbox = await resolveToolbox();

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    const names = toolbox.list().map(t => t.name).join(', ');
    process.stdout.write(\`Usage: <cli> --list | <cli> <tool-name> [--json '<args>']\\nTools: \${names}\\n\`);
    return;
  }

  if (args[0] === '--list') {
    process.stdout.write(JSON.stringify(toolbox.list(), null, 2) + '\\n');
    return;
  }

  const toolName = args[0];
  let parsedArgs = {};
  const jsonIdx = args.indexOf('--json');
  if (jsonIdx !== -1) {
    const raw = args[jsonIdx + 1];
    if (raw === undefined) {
      process.stderr.write(JSON.stringify({ ok: false, problem: { code: 'INVALID_ARGS', message: 'Missing JSON value after --json' } }) + '\\n');
      process.exitCode = 1;
      return;
    }
    try {
      parsedArgs = JSON.parse(raw);
    } catch (err) {
      process.stderr.write(JSON.stringify({ ok: false, problem: { code: 'INVALID_JSON', message: err instanceof Error ? err.message : 'Invalid JSON' } }) + '\\n');
      process.exitCode = 1;
      return;
    }
  }

  const result = await toolbox.call(toolName, parsedArgs);
  process.stdout.write(JSON.stringify(result, null, 2) + '\\n');
  if (!result.ok) {
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  const rec = err && typeof err === 'object' ? (err as Record<string, unknown>) : {};
  const code = typeof rec.code === 'string' && rec.code ? rec.code : 'CLI_ERROR';
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(JSON.stringify({ ok: false, problem: { code, message } }) + '\\n');
  process.exitCode = 1;
});
`;
}

export function generateSkillMarkdown(options: {
  name: string;
  description: string;
  cliCommand: string;
  tools: readonly ToolDescription[];
}): string {
  const { name, description, cliCommand, tools } = options;
  const lines: string[] = [
    '---',
    `name: ${name}`,
    `description: ${description.replace(/\r?\n/g, ' ').trim()}`,
    '---',
    '',
    `# ${name}`,
    '',
    description.trim(),
    '',
    '> **Security Note:** This compiled skill CLI is intended for **trusted local and coding agents** (progressive disclosure). Do not expose raw skill CLIs to untrusted public end-user prompts.',
    '',
    '## Usage',
    '',
    '```bash',
    '# List all tools and schemas',
    `${cliCommand} --list`,
    '',
    '# Invoke a tool with JSON arguments',
    `${cliCommand} <tool-name> --json '{"key":"value"}'`,
    '```',
    '',
    '## Available Tools',
    '',
  ];

  for (const tool of tools) {
    const badges: string[] = [];
    if (tool.annotations?.readOnlyHint) badges.push('read-only');
    if (tool.annotations?.destructiveHint) badges.push('destructive');
    if (tool.annotations?.idempotentHint) badges.push('idempotent');
    const badgeStr = badges.length > 0 ? ` _(${badges.join(', ')})_` : '';

    lines.push(`### \`${tool.name}\`${badgeStr}`);
    lines.push('');
    lines.push(tool.description);
    lines.push('');
    lines.push('**Input Schema:**');
    lines.push('```json');
    lines.push(JSON.stringify(tool.inputSchema, null, 2));
    lines.push('```');
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Compiles a Djinn `Toolbox` entrypoint into a single-file Node 20+ CLI (`.mjs`),
 * auto-generated `SKILL.md`, and optional standalone Bun executable (`--compile`).
 */
export async function compileSkill(options: CompileSkillOptions): Promise<CompileSkillResult> {
  if (!options || typeof options.entry !== 'string' || !options.entry.trim()) {
    throw new Error('compileSkill requires a nonempty entry file path');
  }
  if (typeof options.outDir !== 'string' || !options.outDir.trim()) {
    throw new Error('compileSkill requires a nonempty outDir path');
  }

  const entryPath = resolve(options.entry);
  const outDir = resolve(options.outDir);
  const name = sanitizeSkillName(options.name ?? basename(outDir));
  const cliName = options.cliName?.trim() || `${name}.mjs`;
  const cliPath = join(outDir, cliName);
  const skillPath = join(outDir, 'SKILL.md');

  await mkdir(outDir, { recursive: true });

  await esbuild({
    stdin: {
      contents: buildWrapperSource(entryPath),
      resolveDir: dirname(entryPath),
      sourcefile: 'djinn-skill-wrapper.ts',
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile: cliPath,
    banner: {
      js: '#!/usr/bin/env node\nimport { createRequire as __djinnCreateRequire } from "node:module"; const require = __djinnCreateRequire(import.meta.url);',
    },
  });

  await chmod(cliPath, 0o755);

  const rawList = execFileSync(process.execPath, [cliPath, '--list'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tools = JSON.parse(rawList) as ToolDescription[];

  let binaryPath: string | undefined;
  let cliCommand = `./${cliName}`;
  if (options.compile) {
    binaryPath = join(outDir, name);
    try {
      execFileSync('bun', ['build', '--compile', cliPath, '--outfile', binaryPath], {
        stdio: 'pipe',
        encoding: 'utf8',
      });
    } catch (error) {
      throw new Error(
        `Failed to compile native binary with Bun (--compile requires Bun installed on PATH): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    cliCommand = `./${name}`;
  }

  const description =
    options.description?.trim() ||
    `Compiled Djinn skill exposing ${tools.length} tool${tools.length === 1 ? '' : 's'}: ${tools.map(t => t.name).join(', ')}.`;

  const markdown = generateSkillMarkdown({
    name,
    description,
    cliCommand,
    tools,
  });
  await writeFile(skillPath, markdown, 'utf8');

  return {
    name,
    outDir,
    cliPath,
    skillPath,
    ...(binaryPath ? { binaryPath } : {}),
    tools,
  };
}
