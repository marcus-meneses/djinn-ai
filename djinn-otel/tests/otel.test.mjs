import test from 'node:test';
import assert from 'node:assert/strict';
import { EventStream } from '@djinn-ai/core';
import { attachOtel } from '../dist/index.js';

function createMockTracer() {
  const spans = [];
  return {
    spans,
    startSpan(name, options) {
      const span = {
        name,
        attributes: { ...(options?.attributes ?? {}) },
        status: null,
        ended: false,
        setAttribute(k, v) { this.attributes[k] = v; },
        setAttributes(attrs) { Object.assign(this.attributes, attrs); },
        setStatus(s) { this.status = s; },
        end() { this.ended = true; },
      };
      spans.push(span);
      return span;
    },
  };
}

test('attachOtel maps parallel tool calls by callId, sorties, handoffs, steps, and GenAI model.usage attributes', () => {
  const stream = new EventStream();
  const tracer = createMockTracer();
  const detach = attachOtel(stream, { tracer });

  stream.emit({ type: 'flow.selected', flow: 'checkout', decision: 'flow' });
  stream.emit({ type: 'step.start', flow: 'checkout', step: 'pay', executionId: 'ex-1' });
  stream.emit({ type: 'step.end', flow: 'checkout', step: 'pay', executionId: 'ex-1', transition: 'complete' });

  // Parallel calls to the SAME tool name correlated by callId
  stream.emit({ type: 'agent.tool.start', turn: 1, tool: 'get_weather', args: { city: 'Rio' }, callId: 'c1' });
  stream.emit({ type: 'agent.tool.start', turn: 1, tool: 'get_weather', args: { city: 'SP' }, callId: 'c2' });
  stream.emit({ type: 'agent.tool.end', turn: 1, tool: 'get_weather', ok: true, durationMs: 12, callId: 'c2' });
  stream.emit({ type: 'agent.tool.end', turn: 1, tool: 'get_weather', ok: false, durationMs: 25, callId: 'c1' });

  // Handoff + sortie
  stream.emit({ type: 'agent.handoff', from: 'triage', to: 'billing', handoffs: 1, sessionId: 's1' });
  stream.emit({ type: 'agent.sortie.start', sortieId: 'so-1', from: 'triage', agent: 'pricing', detached: false });
  stream.emit({ type: 'agent.sortie.end', sortieId: 'so-1', from: 'triage', agent: 'pricing', detached: false, ok: true, durationMs: 40 });

  // GenAI usage
  stream.emit({
    type: 'model.usage',
    model: 'gemini-3.5-flash-lite',
    operation: 'act',
    inputTokens: 120,
    outputTokens: 30,
    totalTokens: 150,
    cachedTokens: 50,
    latencyMs: 310,
  });

  detach();

  const c1Span = tracer.spans.find(s => s.attributes['djinn.tool.call_id'] === 'c1');
  const c2Span = tracer.spans.find(s => s.attributes['djinn.tool.call_id'] === 'c2');
  assert.equal(c1Span.ended, true);
  assert.equal(c1Span.attributes['djinn.tool.ok'], false);
  assert.equal(c1Span.attributes['djinn.tool.args'], undefined, 'recordInputs must default to false');
  assert.equal(c2Span.ended, true);
  assert.equal(c2Span.attributes['djinn.tool.ok'], true);

  const sortieSpan = tracer.spans.find(s => s.name === 'djinn.agent.sortie.pricing');
  assert.equal(sortieSpan.ended, true);
  assert.equal(sortieSpan.attributes['djinn.sortie.duration_ms'], 40);

  const usageSpan = tracer.spans.find(s => s.name === 'djinn.model.act');
  assert.equal(usageSpan.attributes['gen_ai.request.model'], 'gemini-3.5-flash-lite');
  assert.equal(usageSpan.attributes['gen_ai.usage.input_tokens'], 120);
  assert.equal(usageSpan.attributes['gen_ai.usage.cached_tokens'], 50);
});
