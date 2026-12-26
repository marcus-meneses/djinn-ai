window.DJINN_DOCS = window.DJINN_DOCS || {};

window.DJINN_DOCS.overview = `
<section id="overview">
  <h1>What is Djinn AI?</h1>
  <p class="lead">
    Transactional, crash-safe conversational flow state machines and bounded tool-calling agents for Node.js 20+ and TypeScript — with near-zero dependencies and zero magic retries.
  </p>

  <p>
    Most AI frameworks hand application control flow to an LLM and bolt persistence on as an afterthought.
    <strong>Djinn flips that model:</strong> deterministic flows and steps own state transitions, side effects, compensation (<code>onUndo</code>), and continuation tokens, while LLMs, Decision APIs, and bounded agents act as disciplined workers inside the harness.
  </p>

  <div class="grid">
    <a class="card" href="#pkg-core" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/core <span class="badge badge-core">0 deps</span></div>
      <p>Crash-safe <code>DjinnEngine</code> state machine, typed <code>State&lt;Schema&gt;</code>, <code>Flow</code> / <code>Step</code> / <code>SubStep</code>, shared <code>RunScope</code> (<code>getSignal</code>, <code>getLocals</code>), <code>StoreAdapter</code> + <code>RamStoreAdapter</code>, <code>FlowStore</code>, <code>MemoryStore</code>, <code>InteractionStore</code>, and <code>EventStream</code>.</p>
    </a>
    <a class="card" href="#pkg-models" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/models <span class="badge badge-llm">core + ajv</span></div>
      <p><code>OpenAIModel</code>, <code>GeminiModel</code>, <code>AnthropicModel</code>, <code>TypesafeDecisionModel</code>, <code>GeminiDecisionModel</code>, opt-in parallel <code>act()</code>, <code>BaseTool</code>, <code>ToolProvider</code>, <code>CodeTool</code>, <code>LocalTool</code>, secret-blind <code>Dispatcher</code> / <code>DispatcherTool</code>, <code>memoryTools()</code>, and <code>Toolbox</code>.</p>
    </a>
    <a class="card" href="#pkg-flows" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/flows <span class="badge badge-decision">subpaths</span></div>
      <p>Transactional flow runtimes via isolated subpath exports: <code>@djinn-ai/flows/llm</code> (<code>DjinnLlm</code>) and <code>@djinn-ai/flows/decision</code> (<code>DjinnDecision</code>).</p>
    </a>
    <a class="card" href="#pkg-agent" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/agent <span class="badge badge-agent">core + models</span></div>
      <p>Bounded suspendable tool-calling <code>Agent</code> (<code>StatefulAgent</code> &amp; <code>StatelessAgent</code>, <code>workers</code>, <code>onComplete</code>), opt-in parallel read-only tool batches, <code>AgentManager</code> (handoffs + worker sorties + <code>drain()</code>), <code>Agent.defaultTools</code>, lifecycle security hooks, and explicit <code>compact()</code>.</p>
    </a>
    <a class="card" href="#pkg-mcp" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/mcp <span class="badge badge-agent">core + models</span></div>
      <p>Unified Streamable HTTP <code>Mcp</code> client, <code>Tool</code>, OAuth 2.1 client helpers, and framework-agnostic <code>McpServer</code> (<code>middleware()</code>, <code>nodeHandler()</code>, <code>handle()</code>) with RFC 9728 OAuth metadata.</p>
    </a>
    <a class="card" href="#pkg-adapters" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/adapters <span class="badge badge-core">subpaths</span></div>
      <p>Swappable <code>StoreAdapter</code> backends with zero dependency bleed: <code>/file</code>, <code>/redis</code>, <code>/memoir</code>, <code>/postgres</code>, and <code>/mysql</code>.</p>
    </a>
    <a class="card" href="#pkg-skills" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/skills <span class="badge badge-llm">dev CLI</span></div>
      <p>Standalone dev-time CLI compiling any Djinn <code>Toolbox</code> into a progressive-disclosure <code>SKILL.md</code> + single-file Node 20+ CLI (plus optional <code>--compile</code> via Bun).</p>
    </a>
    <a class="card" href="#pkg-otel" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/otel <span class="badge badge-core">OTel</span></div>
      <p>Zero-intrusion OpenTelemetry adapter (<code>attachOtel()</code>) mapping <code>EventStream</code> lifecycle events and <code>model.usage</code> into GenAI semantic spans.</p>
    </a>
    <a class="card" href="#pkg-client" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/client <span class="badge badge-decision">0 deps</span></div>
      <p>Browser/edge SSE SDK (<code>DjinnClient</code>) + React hooks subpath (<code>@djinn-ai/client/react</code>: <code>useDjinn</code>, <code>useDjinnAgent</code>) talking to Djinn JSON + SSE middleware.</p>
    </a>
    <a class="card" href="#pkg-evals" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/evals <span class="badge badge-agent">evals CLI</span></div>
      <p>Deterministic tool/flow assertions, LLM-as-a-judge rubrics (<code>runEval</code>), baseline regression diffing (<code>compareBaseline</code>), and CI CLI (<code>djinn-evals</code>).</p>
    </a>
  </div>

  <div class="callout">
    <strong>Zero-bloat peer policy:</strong> Node.js 20+, dual ESM/CJS builds with strict TypeScript declarations. Express (<code>^4.18.0 || ^5.0.0</code>), <code>pg</code>, <code>mysql2</code>, <code>@opentelemetry/api</code>, <code>react</code>, and <code>@djinn-ai/mcp</code> (for Memoir) are optional peer dependencies and are never imported unless used.
  </div>
</section>
`;
