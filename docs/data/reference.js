window.DJINN_DOCS = window.DJINN_DOCS || {};

window.DJINN_DOCS.reference = `
<section id="ref-classes">
  <h1>API Reference</h1>
  <p class="lead">
    Complete index of classes, static helpers, methods, and <code>.on()</code> stream watchers across the <code>@djinn-ai/*</code> packages.
  </p>

  <div class="search-bar">
    <input id="ref-search" class="search-input" type="search" placeholder="Filter classes, methods, or stream events (e.g. delegate, State, text.delta, Mcp)..." aria-label="Filter API reference" />
  </div>

  <h2>Classes &amp; Methods Index</h2>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Package</th>
          <th>Class / Namespace</th>
          <th>Methods &amp; Static Helpers</th>
          <th>Summary</th>
        </tr>
      </thead>
      <tbody id="ref-classes-body">
        <tr class="ref-item" data-search="core DjinnEngine interact execute recover rollback middleware on">
          <td><span class="badge badge-core">@djinn-ai/core</span></td>
          <td><code>DjinnEngine&lt;E, SE, S&gt;</code></td>
          <td><code>on(type, fn)</code>, <code>interact(req)</code>, <code>execute(req)</code>, <code>recover(id, opts)</code>, <code>rollback(id)</code>, <code>middleware(opts)</code></td>
          <td>Core transactional state-machine runtime managing frames, locks, tokens, deadlines, and streams.</td>
        </tr>
        <tr class="ref-item" data-search="core Step next wait sensitive onExecute onUndo onResume onClarify onReselect onCancel">
          <td><span class="badge badge-core">@djinn-ai/core</span></td>
          <td><code>Step&lt;E, SE, S&gt;</code></td>
          <td><code>static next(opts?)</code>, <code>static wait({ resume, instructions?, sensitive? })</code>, <code>onExecute(ctx)</code>, <code>onUndo?(ctx, res)</code>, <code>onResume?</code>, <code>onClarify?</code>, <code>onReselect?</code>, <code>onCancel?</code></td>
          <td>Abstract base class for flow steps; inherited by <code>Step</code> in <code>@djinn-ai/llm</code> and <code>@djinn-ai/decision</code>.</td>
        </tr>
        <tr class="ref-item" data-search="core Flow complete fail delegate restart routable interrupts">
          <td><span class="badge badge-core">@djinn-ai/core</span></td>
          <td><code>Flow&lt;E, SE, S&gt;</code></td>
          <td><code>Flow.complete(opts?)</code>, <code>Flow.fail(opts?)</code>, <code>Flow.delegate(opts)</code>, <code>Flow.restart()</code></td>
          <td>Merged interface + helper namespace for flow definitions and flow-stack lifecycle transitions.</td>
        </tr>
        <tr class="ref-item" data-search="core SubStep run runSubStep">
          <td><span class="badge badge-core">@djinn-ai/core</span></td>
          <td><code>SubStep&lt;I, R, SE&gt;</code></td>
          <td><code>run(ctx)</code></td>
          <td>Local helper unit executed via <code>context.runSubStep()</code>; no persistence or compensation record.</td>
        </tr>
        <tr class="ref-item" data-search="core State Schema get set has keys delete clear replace toJSON">
          <td><span class="badge badge-core">@djinn-ai/core</span></td>
          <td><code>State&lt;Schema&gt;</code></td>
          <td><code>get(key)</code>, <code>set(key, val)</code>, <code>has(key)</code>, <code>keys()</code>, <code>delete(key)</code>, <code>clear()</code>, <code>replace(obj)</code>, <code>toJSON()</code></td>
          <td>JSON-only session state container with optional generic schema typing, defensive cloning, and scope guards.</td>
        </tr>
        <tr class="ref-item" data-search="core EventStream ModelUsage model.usage on emit run active hasTextListener">
          <td><span class="badge badge-core">@djinn-ai/core</span></td>
          <td><code>EventStream</code> / <code>ModelUsage</code></td>
          <td><code>on(type, fn)</code>, <code>emit(event)</code>, <code>run(fn, op)</code>, <code>model.usage</code>, <code>hasTextListener</code></td>
          <td>Out-of-band event registry (workflow, agent, <code>text.delta</code>, and <code>model.usage</code> token/latency telemetry) with <code>AsyncLocalStorage</code> per-call sink.</td>
        </tr>
        <tr class="ref-item" data-search="core StoreAdapter FileStoreAdapter MemoryStoreAdapter RedisStoreAdapter FlowStore FlowSession exclusive load save delete deleteSession">
          <td><span class="badge badge-core">@djinn-ai/core</span></td>
          <td><code>StoreAdapter</code> / <code>FileStoreAdapter</code> / <code>MemoryStoreAdapter</code> / <code>FlowStore</code></td>
          <td><code>exclusive(id, op)</code>, <code>load(id)</code>, <code>save(id, record)</code>, <code>delete(id)</code>, <code>new FlowStore(adapter)</code></td>
          <td>4-method schema-agnostic storage adapter port, atomic JSON file adapter, in-memory adapter, and validated <code>FlowSession</code> store.</td>
        </tr>
        <tr class="ref-item" data-search="redis store-redis RedisStoreAdapter exclusive load save delete ping close keyPrefix lockTtlMs">
          <td><span class="badge badge-core">@djinn-ai/store-redis</span></td>
          <td><code>RedisStoreAdapter</code></td>
          <td><code>new RedisStoreAdapter(opts)</code>, <code>exclusive(id, op)</code>, <code>load(id)</code>, <code>save(id, record)</code>, <code>delete(id)</code>, <code>ping()</code>, <code>close()</code></td>
          <td>Zero-extra-dependency distributed Redis <code>StoreAdapter</code> with <code>SET NX PX</code> locks, automatic renewal, Lua compare-and-delete release, and <code>AUTH</code>/TLS support.</td>
        </tr>
        <tr class="ref-item" data-search="core InteractionDeadline Diagnostics Logger ConsoleLogger NoopLogger DjinnError">
          <td><span class="badge badge-core">@djinn-ai/core</span></td>
          <td><code>InteractionDeadline</code> / <code>Logger</code> / <code>DjinnError</code></td>
          <td><code>deadline.signal</code>, <code>deadline.remaining</code>, <code>ConsoleLogger</code>, <code>NoopLogger</code></td>
          <td>Cooperative <code>AbortSignal</code> budgets, redacted structured diagnostics, and typed errors.</td>
        </tr>
        <tr class="ref-item" data-search="llm DjinnLlm interact execute createSession deleteSession recover rollback middleware on">
          <td><span class="badge badge-llm">@djinn-ai/llm</span></td>
          <td><code>DjinnLlm&lt;Schema&gt;</code></td>
          <td><code>on(type, fn)</code>, <code>createSession(opts?)</code>, <code>deleteSession(id)</code>, <code>interact(req)</code>, <code>execute(req)</code>, <code>recover(id, opts)</code>, <code>rollback(id)</code>, <code>middleware(opts)</code></td>
          <td>LLM-routed flow runtime with intent extraction, permitted-flow selection, step model access, and <code>model.usage</code> telemetry.</td>
        </tr>
        <tr class="ref-item" data-search="llm LlmModel OpenAIModel GeminiModel AnthropicModel respond respondStream act eval rate select on usage">
          <td><span class="badge badge-llm">@djinn-ai/llm</span></td>
          <td><code>LlmModel</code> / <code>OpenAIModel</code> / <code>GeminiModel</code> / <code>AnthropicModel</code></td>
          <td><code>on(type, fn)</code>, <code>respond(inst, input, schema?)</code>, <code>respondStream(inst, input, onDelta)</code>, <code>act(opts)</code>, <code>eval(criteria, input)</code>, <code>rate(criteria, input, interval?)</code>, <code>select(ctx)</code></td>
          <td>Concrete provider clients (OpenAI, Gemini, Anthropic Messages API) with per-instance rate limiting, Ajv validation, <code>ModelUsage</code> telemetry, boolean/numeric evaluation helpers, and automatic SSE streaming.</td>
        </tr>
        <tr class="ref-item" data-search="llm Mcp Tool provide get tools call close">
          <td><span class="badge badge-llm">@djinn-ai/llm</span></td>
          <td><code>Mcp</code> / <code>Tool</code></td>
          <td><code>static provide(opts)</code>, <code>get(name)</code>, <code>tools()</code>, <code>call(name, args, opts?)</code>, <code>close()</code></td>
          <td>Server-scoped Streamable HTTP / JSON-RPC MCP client with SSE decoding, <code>initialize</code> handshake, and session cleanup.</td>
        </tr>
        <tr class="ref-item" data-search="llm CodeTool LocalTool describe call">
          <td><span class="badge badge-llm">@djinn-ai/llm</span></td>
          <td><code>CodeTool</code> / <code>LocalTool</code></td>
          <td><code>new CodeTool(opts)</code>, <code>new LocalTool(opts)</code>, <code>describe()</code>, <code>call(args?, opts?)</code></td>
          <td>Single in-process JS/TS tool (<code>CodeTool</code>) or stdio subprocess tool (<code>LocalTool</code>) with Ajv validation &amp; timeouts.</td>
        </tr>
        <tr class="ref-item" data-search="llm Toolbox register use enable disable list describe call get has">
          <td><span class="badge badge-llm">@djinn-ai/llm</span></td>
          <td><code>Toolbox</code></td>
          <td><code>new Toolbox(entries)</code>, <code>register(entry)</code>, <code>enable(names)</code>, <code>disable(names)</code>, <code>list()</code>, <code>describe(name)</code>, <code>call(name, args, opts?)</code></td>
          <td>Tool catalog &amp; sole scope manager composing <code>CodeTool | LocalTool | Tool | Mcp</code> with immutable allowlist/denylist views.</td>
        </tr>
        <tr class="ref-item" data-search="decision DjinnDecision DecisionError DecisionRateLimit TypesafeDecisionModel GeminiDecisionModel createSession deleteSession eval noul choice score respond on usage">
          <td><span class="badge badge-decision">@djinn-ai/decision</span></td>
          <td><code>DjinnDecision&lt;Schema&gt;</code> / <code>DecisionModel</code> / <code>DecisionError</code></td>
          <td><code>on(type, fn)</code>, <code>createSession(opts?)</code>, <code>deleteSession(id)</code>, <code>interact(req)</code>, <code>execute(req)</code>, <code>eval()</code>, <code>noul()</code>, <code>choice()</code>, <code>score()</code>, <code>respond()</code></td>
          <td>Deterministic Decision-API flow runtime (zero third-party deps) with concrete <code>TypesafeDecisionModel</code> / <code>GeminiDecisionModel</code> clients, normalized <code>DecisionError</code>, opt-in <code>rateLimit</code>, and <code>model.usage</code> telemetry.</td>
        </tr>
        <tr class="ref-item" data-search="agent Agent StatefulAgent StatelessAgent AgentStore AgentSession FileStoreAdapter MemoryStoreAdapter StoreAdapter store sessionId deleteSession defaultTools clarify confirm suspend run on maxTurns maxToolResultBytes history reset stateless usage ModelUsage">
          <td><span class="badge badge-agent">@djinn-ai/agent</span></td>
          <td><code>Agent</code> / <code>StatefulAgent</code> / <code>StatelessAgent</code> / <code>AgentStore</code></td>
          <td><code>new Agent(opts)</code> (<code>stateless?</code>, <code>store?</code>, <code>defaultTools?</code>), <code>Agent.defaultTools</code>, <code>history</code>, <code>sessionId</code>, <code>reset()</code>, <code>deleteSession(id?)</code>, <code>on(type, fn)</code>, <code>run({ input, sessionId?, history?, signal?, maxTurns?, onEvent? })</code></td>
          <td>Suspendable bounded multi-turn tool-calling runner returning <code>StatefulAgent</code> (default) or concurrency-safe <code>StatelessAgent</code> (<code>stateless: true</code>), with optional <code>AgentStore(adapter)</code>, aggregated <code>ModelUsage</code>, built-in <code>Agent.defaultTools</code> (<code>clarify</code>, <code>confirm</code>), and live SSE streaming.</td>
        </tr>
        <tr class="ref-item" data-search="mcp McpServer middleware nodeHandler handle close sessionCount express cors authorize">
          <td><span class="badge badge-agent">@djinn-ai/mcp</span></td>
          <td><code>McpServer</code></td>
          <td><code>new McpServer(opts)</code>, <code>middleware()</code>, <code>nodeHandler()</code>, <code>handle(req)</code>, <code>close()</code>, <code>sessionCount</code></td>
          <td>Framework-agnostic Streamable HTTP MCP server exposing any Djinn <code>Toolbox</code> on Express, Connect, Polka, Fastify, Koa, Hono, or raw <code>node:http</code>.</td>
        </tr>
      </tbody>
    </table>
  </div>
</section>

<section id="ref-watchers">
  <h2>Event &amp; Watcher Index (<code>.on()</code>)</h2>
  <p>
    Every <code>.on(eventType, handler)</code> registration returns an unsubscribe function <code>() =&gt; void</code>. Handlers are strictly synchronous and isolated — exceptions thrown inside a watcher never abort execution, persistence, or token rotation.
  </p>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Event Type</th>
          <th>Payload Shape</th>
          <th>Emitted By</th>
          <th>Triggers SSE?</th>
        </tr>
      </thead>
      <tbody id="ref-watchers-body">
        <tr class="ref-item" data-search="watcher wildcard * all events stream">
          <td><code>'*'</code></td>
          <td><code>StreamEvent</code> (any event below)</td>
          <td>All emitters</td>
          <td><strong>Yes</strong></td>
        </tr>
        <tr class="ref-item" data-search="watcher text.delta stream token sse">
          <td><code>'text.delta'</code></td>
          <td><code>{ type, text: string }</code></td>
          <td><code>LlmModel</code>, <code>DjinnLlm</code>, <code>Agent</code></td>
          <td><strong>Yes</strong></td>
        </tr>
        <tr class="ref-item" data-search="watcher flow.selected routing decision">
          <td><code>'flow.selected'</code></td>
          <td><code>{ type, flow: string | null, decision: 'flow' | 'continue' | 'no_match' | 'clarify' }</code></td>
          <td><code>DjinnEngine</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher step.start executionId">
          <td><code>'step.start'</code></td>
          <td><code>{ type, flow: string, step: string, executionId: string }</code></td>
          <td><code>DjinnEngine</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher step.end transition">
          <td><code>'step.end'</code></td>
          <td><code>{ type, flow: string, step: string, executionId: string, transition: StepResult['type'] }</code></td>
          <td><code>DjinnEngine</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher delegate.start flow delegation">
          <td><code>'delegate.start'</code></td>
          <td><code>{ type, fromFlow: string, toFlow: string, toStep: string, nextStep: string }</code></td>
          <td><code>DjinnEngine</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher delegate.end flow delegation">
          <td><code>'delegate.end'</code></td>
          <td><code>{ type, flow: string, step: string | null, fromFlow: string }</code></td>
          <td><code>DjinnEngine</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher rollback.start compensation undo fail">
          <td><code>'rollback.start'</code></td>
          <td><code>{ type, flow: string, reason: 'rollback' | 'interrupted' | 'restarted' | 'failed' }</code></td>
          <td><code>DjinnEngine</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher rollback.end compensation undo fail">
          <td><code>'rollback.end'</code></td>
          <td><code>{ type, flow: string, reason: 'rollback' | 'interrupted' | 'restarted' | 'failed' }</code></td>
          <td><code>DjinnEngine</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher agent.turn.start agent">
          <td><code>'agent.turn.start'</code></td>
          <td><code>{ type, turn: number }</code></td>
          <td><code>Agent</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher agent.tool.start agent tool">
          <td><code>'agent.tool.start'</code></td>
          <td><code>{ type, turn: number, tool: string, args: Record&lt;string, Json&gt; }</code></td>
          <td><code>Agent</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher agent.tool.end agent tool durationMs">
          <td><code>'agent.tool.end'</code></td>
          <td><code>{ type, turn: number, tool: string, ok: boolean, durationMs: number }</code></td>
          <td><code>Agent</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher agent.turn.end agent">
          <td><code>'agent.turn.end'</code></td>
          <td><code>{ type, turn: number }</code></td>
          <td><code>Agent</code></td>
          <td>No</td>
        </tr>
        <tr class="ref-item" data-search="watcher custom context.emit">
          <td><code>'custom'</code></td>
          <td><code>{ type, name: string, data: Json }</code></td>
          <td>Steps / SubSteps via <code>context.emit()</code></td>
          <td>No</td>
        </tr>
      </tbody>
    </table>
  </div>
</section>
`;
