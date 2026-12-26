import type { Json, ModelUsage, StreamEvent, StreamHandler } from '@djinn-ai/core';
import type { ModelAccess, RateInterval } from '@djinn-ai/models';

export type EvalTarget =
  | { interact(req: { input: Json; onEvent?: StreamHandler }): Promise<unknown> }
  | { run(req: { input: Json; onEvent?: StreamHandler }): Promise<unknown> }
  | ((input: Json, onEvent: StreamHandler) => Promise<unknown>);

export interface EvalCase {
  id?: string;
  input: Json;
  expectedFlow?: string | null;
  expectedTools?: readonly string[];
  expectedStatus?: string;
  criteria?: string;
  minRating?: { criteria: string; min: number; interval?: RateInterval };
  assert?: (ctx: {
    output: Json;
    result: unknown;
    selectedFlow: string | null;
    tools: readonly string[];
    usage?: ModelUsage;
  }) => boolean | void | Promise<boolean | void>;
}

export interface RunEvalOptions {
  name?: string;
  target: EvalTarget;
  cases: readonly EvalCase[];
  judgeModel?: Pick<ModelAccess, 'eval' | 'rate'>;
  concurrency?: number;
}

export interface EvalCaseResult {
  id: string;
  passed: boolean;
  reasons: string[];
  selectedFlow: string | null;
  tools: string[];
  status: string | null;
  output: Json;
  latencyMs: number;
  tokens: number;
  rating?: number;
}

export interface EvalReport {
  name: string;
  timestamp: string;
  total: number;
  passed: number;
  failed: number;
  totalTokens: number;
  totalLatencyMs: number;
  cases: EvalCaseResult[];
}

export interface EvalRegressionItem {
  id: string;
  type: 'status_regression' | 'flow_changed' | 'tools_changed';
  detail: string;
}

export interface EvalBaselineDiff {
  regressions: EvalRegressionItem[];
  improvements: string[];
  tokenDelta: number;
  latencyDeltaMs: number;
}

function extractOutputAndStatus(result: unknown): { output: Json; status: string | null } {
  if (!result || typeof result !== 'object') {
    return { output: (result ?? null) as Json, status: null };
  }
  const rec = result as Record<string, unknown>;
  const status = typeof rec.status === 'string' ? rec.status : null;
  if ('output' in rec && rec.output !== undefined) {
    return { output: rec.output as Json, status };
  }
  if ('value' in rec && rec.value && typeof rec.value === 'object') {
    const val = rec.value as Record<string, unknown>;
    if ('content' in val && val.content !== undefined) {
      return { output: val.content as Json, status };
    }
    return { output: val as unknown as Json, status };
  }
  return { output: rec as unknown as Json, status };
}

function sumUsage(prev: ModelUsage | undefined, ev: Extract<StreamEvent, { type: 'model.usage' }>): ModelUsage {
  if (!prev) {
    return {
      inputTokens: ev.inputTokens,
      outputTokens: ev.outputTokens,
      totalTokens: ev.totalTokens,
      ...(ev.cachedTokens !== undefined ? { cachedTokens: ev.cachedTokens } : {}),
      latencyMs: ev.latencyMs,
    };
  }
  return {
    inputTokens: prev.inputTokens + ev.inputTokens,
    outputTokens: prev.outputTokens + ev.outputTokens,
    totalTokens: prev.totalTokens + ev.totalTokens,
    ...(prev.cachedTokens !== undefined || ev.cachedTokens !== undefined
      ? { cachedTokens: (prev.cachedTokens ?? 0) + (ev.cachedTokens ?? 0) }
      : {}),
    latencyMs: prev.latencyMs + ev.latencyMs,
  };
}

async function invokeTarget(target: EvalTarget, input: Json, onEvent: StreamHandler): Promise<unknown> {
  if (typeof target === 'function') return target(input, onEvent);
  if ('interact' in target && typeof target.interact === 'function') {
    return target.interact({ input, onEvent });
  }
  if ('run' in target && typeof target.run === 'function') {
    return target.run({ input, onEvent });
  }
  throw new Error('runEval target must have interact(), run(), or be an async function');
}

export async function runEval(options: RunEvalOptions): Promise<EvalReport> {
  if (!options || !Array.isArray(options.cases)) {
    throw new Error('runEval requires a cases array');
  }
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const results = new Array<EvalCaseResult>(options.cases.length);
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < options.cases.length) {
      const idx = cursor++;
      const c = options.cases[idx]!;
      const id = c.id ?? `case_${idx + 1}`;
      const started = Date.now();
      let selectedFlow: string | null = null;
      const tools: string[] = [];
      let usage: ModelUsage | undefined;
      const reasons: string[] = [];
      let rating: number | undefined;

      const onEvent: StreamHandler = event => {
        if (event.type === 'flow.selected') {
          selectedFlow = event.flow;
        } else if (event.type === 'agent.tool.start') {
          tools.push(event.tool);
        } else if (event.type === 'model.usage') {
          usage = sumUsage(usage, event);
        }
      };

      let rawResult: unknown = null;
      try {
        rawResult = await invokeTarget(options.target, c.input, onEvent);
      } catch (err) {
        reasons.push(`Target threw: ${err instanceof Error ? err.message : String(err)}`);
      }

      const { output, status } = extractOutputAndStatus(rawResult);

      if (c.expectedFlow !== undefined && selectedFlow !== c.expectedFlow) {
        reasons.push(`Expected flow "${String(c.expectedFlow)}", got "${String(selectedFlow)}"`);
      }
      if (c.expectedStatus !== undefined && status !== c.expectedStatus) {
        reasons.push(`Expected status "${c.expectedStatus}", got "${String(status)}"`);
      }
      if (c.expectedTools !== undefined) {
        for (const expectedTool of c.expectedTools) {
          if (!tools.includes(expectedTool)) {
            reasons.push(`Expected tool "${expectedTool}" to be called (called: [${tools.join(', ')}])`);
          }
        }
      }
      if (c.assert) {
        try {
          const ok = await c.assert({ output, result: rawResult, selectedFlow, tools, ...(usage ? { usage } : {}) });
          if (ok === false) reasons.push('Custom assert() returned false');
        } catch (err) {
          reasons.push(`Custom assert() failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (c.criteria) {
        if (!options.judgeModel) {
          reasons.push('Case specified criteria but no judgeModel was provided');
        } else {
          const evalRes = await options.judgeModel.eval(c.criteria, output);
          if (!evalRes.ok) {
            reasons.push(`Judge eval error: ${evalRes.problem.message}`);
          } else if (!evalRes.value.pass) {
            reasons.push(`Judge eval failed: ${evalRes.value.reason}`);
          }
        }
      }
      if (c.minRating) {
        if (!options.judgeModel) {
          reasons.push('Case specified minRating but no judgeModel was provided');
        } else {
          const rateRes = await options.judgeModel.rate(c.minRating.criteria, output, c.minRating.interval);
          if (!rateRes.ok) {
            reasons.push(`Judge rate error: ${rateRes.problem.message}`);
          } else {
            rating = rateRes.value.rating;
            if (rateRes.value.rating < c.minRating.min) {
              reasons.push(`Judge rating ${rateRes.value.rating} < ${c.minRating.min}: ${rateRes.value.reason}`);
            }
          }
        }
      }

      results[idx] = {
        id,
        passed: reasons.length === 0,
        reasons,
        selectedFlow,
        tools,
        status,
        output,
        latencyMs: Math.max(0, Date.now() - started),
        tokens: usage?.totalTokens ?? 0,
        ...(rating !== undefined ? { rating } : {}),
      };
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, options.cases.length) }, () => runWorker()));

  const passed = results.filter(r => r.passed).length;
  const totalTokens = results.reduce((acc, r) => acc + r.tokens, 0);
  const totalLatencyMs = results.reduce((acc, r) => acc + r.latencyMs, 0);

  return {
    name: options.name ?? 'djinn-eval',
    timestamp: new Date().toISOString(),
    total: results.length,
    passed,
    failed: results.length - passed,
    totalTokens,
    totalLatencyMs,
    cases: results,
  };
}

export function compareBaseline(current: EvalReport, baseline: EvalReport): EvalBaselineDiff {
  const baseMap = new Map(baseline.cases.map(c => [c.id, c]));
  const regressions: EvalRegressionItem[] = [];
  const improvements: string[] = [];

  for (const cur of current.cases) {
    const prev = baseMap.get(cur.id);
    if (!prev) continue;
    if (prev.passed && !cur.passed) {
      regressions.push({
        id: cur.id,
        type: 'status_regression',
        detail: `Regressed from PASS to FAIL (${cur.reasons.join('; ')})`,
      });
    } else if (!prev.passed && cur.passed) {
      improvements.push(cur.id);
    }
    if (prev.selectedFlow !== cur.selectedFlow) {
      regressions.push({
        id: cur.id,
        type: 'flow_changed',
        detail: `Flow changed from "${String(prev.selectedFlow)}" to "${String(cur.selectedFlow)}"`,
      });
    }
    if (prev.tools.join(',') !== cur.tools.join(',')) {
      regressions.push({
        id: cur.id,
        type: 'tools_changed',
        detail: `Tools changed from [${prev.tools.join(', ')}] to [${cur.tools.join(', ')}]`,
      });
    }
  }

  return {
    regressions,
    improvements,
    tokenDelta: current.totalTokens - baseline.totalTokens,
    latencyDeltaMs: current.totalLatencyMs - baseline.totalLatencyMs,
  };
}

export function formatEvalTable(report: EvalReport, diff?: EvalBaselineDiff): string {
  const lines: string[] = [
    `Eval: ${report.name} — ${report.passed}/${report.total} passed (${report.totalTokens} tokens, ${report.totalLatencyMs}ms)`,
  ];
  for (const c of report.cases) {
    const badge = c.passed ? 'PASS' : 'FAIL';
    const meta = [
      c.selectedFlow ? `flow=${c.selectedFlow}` : null,
      c.tools.length > 0 ? `tools=[${c.tools.join(',')}]` : null,
      `${c.tokens}tok`,
      `${c.latencyMs}ms`,
    ].filter(Boolean).join(' ');
    lines.push(`  [${badge}] ${c.id} (${meta})${c.reasons.length ? ` — ${c.reasons.join('; ')}` : ''}`);
  }
  if (diff) {
    lines.push(`Baseline diff: ${diff.regressions.length} regression(s), ${diff.improvements.length} improvement(s), tokens ${diff.tokenDelta >= 0 ? '+' : ''}${diff.tokenDelta}, latency ${diff.latencyDeltaMs >= 0 ? '+' : ''}${diff.latencyDeltaMs}ms`);
    for (const r of diff.regressions) {
      lines.push(`  [REGRESSION] ${r.id}: ${r.detail}`);
    }
  }
  return lines.join('\n');
}
