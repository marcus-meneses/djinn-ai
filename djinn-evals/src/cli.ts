#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareBaseline, formatEvalTable, runEval, type EvalReport, type RunEvalOptions } from './runner.js';

function usage(): void {
  process.stdout.write(
    [
      'Usage: djinn-evals <suite.mjs|js> [--out report.json] [--baseline prev.json] [--fail-on-regression]',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    usage();
    return;
  }

  let suitePath: string | undefined;
  let outPath: string | undefined;
  let baselinePath: string | undefined;
  let failOnRegression = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--out') outPath = argv[++i];
    else if (arg === '--baseline') baselinePath = argv[++i];
    else if (arg === '--fail-on-regression') failOnRegression = true;
    else if (!arg.startsWith('-') && !suitePath) suitePath = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!suitePath) {
    usage();
    process.exitCode = 1;
    return;
  }

  const mod = (await import(pathToFileURL(resolve(suitePath)).href)) as Record<string, unknown>;
  const exported = mod.default ?? mod.suite;
  const spec = (typeof exported === 'function' ? await (exported as () => Promise<RunEvalOptions> | RunEvalOptions)() : exported) as RunEvalOptions;

  const report = await runEval(spec);
  let diff;
  if (baselinePath) {
    const baseline = JSON.parse(await readFile(resolve(baselinePath), 'utf8')) as EvalReport;
    diff = compareBaseline(report, baseline);
  }

  process.stdout.write(`${formatEvalTable(report, diff)}\n`);

  if (outPath) {
    await writeFile(resolve(outPath), JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (report.failed > 0 || (failOnRegression && diff && diff.regressions.length > 0)) {
    process.exitCode = 1;
  }
}

main().catch(err => {
  process.stderr.write(`djinn-evals error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
