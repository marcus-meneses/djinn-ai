import type { StreamEvent, StreamHandler } from '@djinn-ai/core';

export type OtelAttributeValue = string | number | boolean;

export interface OtelSpanLike {
  setAttribute(key: string, value: OtelAttributeValue): unknown;
  setAttributes?(attributes: Record<string, OtelAttributeValue>): unknown;
  addEvent?(name: string, attributes?: Record<string, OtelAttributeValue>): unknown;
  setStatus?(status: { code: number; message?: string }): unknown;
  end(endTime?: number): void;
}

export interface OtelTracerLike {
  startSpan(name: string, options?: { attributes?: Record<string, OtelAttributeValue> }): OtelSpanLike;
}

export interface StreamableTarget {
  on(type: '*', handler: StreamHandler): () => void;
}

export interface AttachOtelOptions {
  /** OpenTelemetry Tracer instance (e.g. `trace.getTracer('my-service')`). */
  tracer: OtelTracerLike;
  /** Optional prefix for span names (default `'djinn'`). */
  spanPrefix?: string;
  /** When true, records sanitized tool arguments as JSON attributes (default `false` for safety). */
  recordInputs?: boolean;
}

const SPAN_STATUS_OK = 1;
const SPAN_STATUS_ERROR = 2;

function setAttrs(span: OtelSpanLike, attrs: Record<string, OtelAttributeValue>): void {
  if (typeof span.setAttributes === 'function') {
    span.setAttributes(attrs);
    return;
  }
  for (const [k, v] of Object.entries(attrs)) {
    span.setAttribute(k, v);
  }
}

/**
 * Attaches an OpenTelemetry tracing bridge to any Djinn runtime (`DjinnLlm`, `DjinnDecision`,
 * `Agent`, `AgentManager`, `LlmModel`, or `EventStream`). Returns an unsubscribe function.
 */
export function attachOtel(target: StreamableTarget, options: AttachOtelOptions): () => void {
  if (!target || typeof target.on !== 'function') {
    throw new Error('attachOtel requires a Djinn runtime or EventStream with .on()');
  }
  if (!options || !options.tracer || typeof options.tracer.startSpan !== 'function') {
    throw new Error('attachOtel requires an OpenTelemetry Tracer (options.tracer)');
  }

  const tracer = options.tracer;
  const prefix = options.spanPrefix?.trim() || 'djinn';
  const recordInputs = options.recordInputs === true;

  const activeSteps = new Map<string, OtelSpanLike>();
  const activeDelegates = new Map<string, OtelSpanLike>();
  const activeRollbacks = new Map<string, OtelSpanLike>();
  const activeTurns = new Map<number, OtelSpanLike>();
  const activeTools = new Map<string, OtelSpanLike[]>();
  const activeSorties = new Map<string, OtelSpanLike>();

  const toolKey = (turn: number, tool: string, callId?: string): string =>
    callId ? `call:${callId}` : `turn:${turn}:tool:${tool}`;

  const handler: StreamHandler = (event: StreamEvent) => {
    switch (event.type) {
      case 'flow.selected': {
        const span = tracer.startSpan(`${prefix}.flow.selected`, {
          attributes: {
            'djinn.flow.decision': event.decision,
            ...(event.flow ? { 'djinn.flow.id': event.flow } : {}),
          },
        });
        span.setStatus?.({ code: SPAN_STATUS_OK });
        span.end();
        break;
      }

      case 'step.start': {
        const span = tracer.startSpan(`${prefix}.step.${event.step}`, {
          attributes: {
            'djinn.flow.id': event.flow,
            'djinn.step.id': event.step,
            'djinn.execution.id': event.executionId,
          },
        });
        activeSteps.set(event.executionId, span);
        break;
      }

      case 'step.end': {
        const span = activeSteps.get(event.executionId);
        if (span) {
          activeSteps.delete(event.executionId);
          setAttrs(span, { 'djinn.step.transition': event.transition });
          span.setStatus?.({ code: event.transition === 'fail' ? SPAN_STATUS_ERROR : SPAN_STATUS_OK });
          span.end();
        }
        break;
      }

      case 'delegate.start': {
        const key = `${event.fromFlow}->${event.toFlow}`;
        const span = tracer.startSpan(`${prefix}.delegate`, {
          attributes: {
            'djinn.delegate.from_flow': event.fromFlow,
            'djinn.delegate.to_flow': event.toFlow,
            'djinn.delegate.to_step': event.toStep,
            'djinn.delegate.next_step': event.nextStep,
          },
        });
        activeDelegates.set(key, span);
        break;
      }

      case 'delegate.end': {
        const key = `${event.fromFlow}->${event.flow}`;
        const span = activeDelegates.get(key);
        if (span) {
          activeDelegates.delete(key);
          span.setStatus?.({ code: SPAN_STATUS_OK });
          span.end();
        }
        break;
      }

      case 'rollback.start': {
        const span = tracer.startSpan(`${prefix}.rollback`, {
          attributes: {
            'djinn.flow.id': event.flow,
            'djinn.rollback.reason': event.reason,
          },
        });
        activeRollbacks.set(event.flow, span);
        break;
      }

      case 'rollback.end': {
        const span = activeRollbacks.get(event.flow);
        if (span) {
          activeRollbacks.delete(event.flow);
          span.setStatus?.({ code: SPAN_STATUS_OK });
          span.end();
        }
        break;
      }

      case 'agent.turn.start': {
        const span = tracer.startSpan(`${prefix}.agent.turn`, {
          attributes: { 'djinn.agent.turn': event.turn },
        });
        activeTurns.set(event.turn, span);
        break;
      }

      case 'agent.turn.end': {
        const span = activeTurns.get(event.turn);
        if (span) {
          activeTurns.delete(event.turn);
          span.setStatus?.({ code: SPAN_STATUS_OK });
          span.end();
        }
        break;
      }

      case 'agent.tool.start': {
        const key = toolKey(event.turn, event.tool, event.callId);
        const span = tracer.startSpan(`${prefix}.tool.${event.tool}`, {
          attributes: {
            'djinn.agent.turn': event.turn,
            'djinn.tool.name': event.tool,
            ...(event.callId ? { 'djinn.tool.call_id': event.callId } : {}),
            ...(recordInputs ? { 'djinn.tool.args': JSON.stringify(event.args) } : {}),
          },
        });
        const list = activeTools.get(key) ?? [];
        list.push(span);
        activeTools.set(key, list);
        break;
      }

      case 'agent.tool.end': {
        const key = toolKey(event.turn, event.tool, event.callId);
        const list = activeTools.get(key);
        const span = list?.shift();
        if (list && list.length === 0) activeTools.delete(key);
        if (span) {
          setAttrs(span, {
            'djinn.tool.ok': event.ok,
            'djinn.tool.duration_ms': event.durationMs,
          });
          span.setStatus?.({ code: event.ok ? SPAN_STATUS_OK : SPAN_STATUS_ERROR });
          span.end();
        }
        break;
      }

      case 'agent.handoff': {
        const span = tracer.startSpan(`${prefix}.agent.handoff`, {
          attributes: {
            'djinn.handoff.from': event.from,
            'djinn.handoff.to': event.to,
            'djinn.handoff.count': event.handoffs,
            ...(event.sessionId ? { 'djinn.session.id': event.sessionId } : {}),
          },
        });
        span.setStatus?.({ code: SPAN_STATUS_OK });
        span.end();
        break;
      }

      case 'agent.sortie.start': {
        const span = tracer.startSpan(`${prefix}.agent.sortie.${event.agent}`, {
          attributes: {
            'djinn.sortie.id': event.sortieId,
            'djinn.sortie.from': event.from,
            'djinn.sortie.agent': event.agent,
            'djinn.sortie.detached': event.detached,
          },
        });
        activeSorties.set(event.sortieId, span);
        break;
      }

      case 'agent.sortie.end': {
        const span = activeSorties.get(event.sortieId);
        if (span) {
          activeSorties.delete(event.sortieId);
          setAttrs(span, {
            'djinn.sortie.ok': event.ok,
            'djinn.sortie.duration_ms': event.durationMs,
          });
          span.setStatus?.({ code: event.ok ? SPAN_STATUS_OK : SPAN_STATUS_ERROR });
          span.end();
        }
        break;
      }

      case 'agent.context.compacted': {
        const span = tracer.startSpan(`${prefix}.agent.compact`, {
          attributes: {
            'djinn.agent.turn': event.turn,
            'djinn.compact.previous_entries': event.previousEntries,
            'djinn.compact.compacted_entries': event.compactedEntries,
            ...(event.sessionId ? { 'djinn.session.id': event.sessionId } : {}),
          },
        });
        span.setStatus?.({ code: SPAN_STATUS_OK });
        span.end();
        break;
      }

      case 'model.usage': {
        const span = tracer.startSpan(`${prefix}.model.${event.operation}`, {
          attributes: {
            'gen_ai.request.model': event.model,
            'gen_ai.operation.name': event.operation,
            'gen_ai.usage.input_tokens': event.inputTokens,
            'gen_ai.usage.output_tokens': event.outputTokens,
            'gen_ai.usage.total_tokens': event.totalTokens,
            ...(event.cachedTokens !== undefined ? { 'gen_ai.usage.cached_tokens': event.cachedTokens } : {}),
            'djinn.model.latency_ms': event.latencyMs,
          },
        });
        span.setStatus?.({ code: SPAN_STATUS_OK });
        span.end();
        break;
      }

      default:
        break;
    }
  };

  return target.on('*', handler);
}
