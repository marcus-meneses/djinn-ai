window.DJINN_DOCS = window.DJINN_DOCS || {};

window.DJINN_DOCS.reference = `
<section id="ref-watchers">
  <h1>Event &amp; Watcher Index</h1>
  <p class="lead">
    Register listeners via <code>.on(type, handler)</code> on <a href="#cls-DjinnLlm"><code>DjinnLlm</code></a>, <a href="#cls-DjinnDecision"><code>DjinnDecision</code></a>, <a href="#cls-LlmModel"><code>LlmModel</code></a>, <a href="#cls-DecisionModel"><code>DecisionModel</code></a>, or <a href="#cls-Agent"><code>Agent</code></a>—or pass a per-request <code>onEvent</code> callback to <code>interact()</code>, <code>execute()</code>, or <code>run()</code>.
  </p>

  <input id="ref-search" class="search-input" type="search" placeholder="Filter events (e.g. text.delta, model.usage, delegate, agent.tool)..." aria-label="Filter events" />

  <div class="event-card ref-item" data-search="flow.selected routing flow decision continue no_match clarify">
    <div class="event-card-head">
      <code>flow.selected</code>
      <span class="badge badge-core">DjinnEngine</span>
    </div>
    <code>{ type: 'flow.selected', flow: string | null, decision: 'flow' | 'continue' | 'no_match' | 'clarify' }</code>
    <p>Emitted after the router picks a permitted flow, continues a waiting step, or requests clarification.</p>
  </div>

  <div class="event-card ref-item" data-search="step.start step.end executionId transition">
    <div class="event-card-head">
      <code>step.start</code> / <code>step.end</code>
      <span class="badge badge-core">DjinnEngine</span>
    </div>
    <code>{ type: 'step.start' | 'step.end', flow: string, step: string, executionId: string, transition?: StepResult['type'] }</code>
    <p>Emitted before and after each durable step execution.</p>
  </div>

  <div class="event-card ref-item" data-search="delegate.start delegate.end fromFlow toFlow toStep nextStep">
    <div class="event-card-head">
      <code>delegate.start</code> / <code>delegate.end</code>
      <span class="badge badge-core">DjinnEngine</span>
    </div>
    <code>{ type: 'delegate.start' | 'delegate.end', fromFlow: string, toFlow?: string, toStep?: string, nextStep?: string, flow?: string, step?: string | null }</code>
    <p>Emitted when a parent frame delegates to a child flow/step and when control returns to the parent's <code>next</code> step.</p>
  </div>

  <div class="event-card ref-item" data-search="rollback.start rollback.end compensation undo failed interrupted restarted aborted">
    <div class="event-card-head">
      <code>rollback.start</code> / <code>rollback.end</code>
      <span class="badge badge-core">DjinnEngine</span>
    </div>
    <code>{ type: 'rollback.start' | 'rollback.end', flow: string, reason: 'rollback' | 'interrupted' | 'restarted' | 'failed' | 'aborted' }</code>
    <p>Emitted around reverse <code>onUndo</code> compensation sweeps.</p>
  </div>

  <div class="event-card ref-item" data-search="text.delta sse streaming tokens">
    <div class="event-card-head">
      <code>text.delta</code>
      <span class="badge badge-llm">LlmModel / Agent</span>
    </div>
    <code>{ type: 'text.delta', text: string }</code>
    <p>Incremental text chunk streamed via SSE. Attaching a <code>text.delta</code> or <code>'*'</code> listener automatically upgrades plain <code>respond()</code> and <code>act()</code> calls to SSE streaming.</p>
  </div>

  <div class="event-card ref-item" data-search="model.usage tokens latencyMs cachedTokens inputTokens outputTokens totalTokens">
    <div class="event-card-head">
      <code>model.usage</code>
      <span class="badge badge-llm">LlmModel / DecisionModel / Agent</span>
    </div>
    <code>{ type: 'model.usage', model: string, operation: 'respond' | 'act' | 'select' | 'intent' | 'eval' | 'rate', inputTokens: number, outputTokens: number, totalTokens: number, cachedTokens?: number, latencyMs: number }</code>
    <p>Token and latency telemetry emitted whenever a provider reports usage (including OpenAI, Gemini, and Anthropic cached prompt tokens).</p>
  </div>

  <div class="event-card ref-item" data-search="agent.turn.start agent.turn.end agent.tool.start agent.tool.end callId durationMs">
    <div class="event-card-head">
      <code>agent.turn.start</code> / <code>agent.tool.start</code> / <code>agent.tool.end</code> / <code>agent.turn.end</code>
      <span class="badge badge-agent">Agent</span>
    </div>
    <code>{ type: 'agent.tool.start', turn: number, tool: string, callId?: string, args: Record&lt;string, Json&gt; }</code>
    <p>Full lifecycle telemetry for every turn and tool invocation inside <code>Agent.run()</code> (including <code>callId</code> for correlating parallel read-only tool batches in <code>@djinn-ai/otel</code>).</p>
  </div>

  <div class="event-card ref-item" data-search="agent.handoff agent.sortie.start agent.sortie.end manager worker">
    <div class="event-card-head">
      <code>agent.handoff</code> / <code>agent.sortie.start</code> / <code>agent.sortie.end</code>
      <span class="badge badge-agent">AgentManager</span>
    </div>
    <code>{ type: 'agent.handoff', from: string, to: string, sessionId?: string }</code>
    <p>Emitted by <code>AgentManager</code> when transferring control between <code>StatefulAgent</code>s or dispatching/completing awaited or detached worker sorties.</p>
  </div>

  <div class="event-card ref-item" data-search="agent.context.compacted compact history sessionId turn previousEntries compactedEntries">
    <div class="event-card-head">
      <code>agent.context.compacted</code>
      <span class="badge badge-agent">Agent</span>
    </div>
    <code>{ type: 'agent.context.compacted', sessionId?: string, turn: number, previousEntries: number, compactedEntries: number }</code>
    <p>Emitted at the turn boundary whenever caller-controlled compaction (via <code>agent.compact()</code> or <code>onTurnEnd</code>) replaces conversation history.</p>
  </div>

  <div class="event-card ref-item" data-search="custom emit context.emit">
    <div class="event-card-head">
      <code>custom</code>
      <span class="badge badge-core">context.emit</span>
    </div>
    <code>{ type: 'custom', name: string, data: Json }</code>
    <p>Application-defined progress events emitted from inside any step or substep via <code>ctx.emit({ type: 'custom', name, data })</code>.</p>
  </div>
</section>
`;
