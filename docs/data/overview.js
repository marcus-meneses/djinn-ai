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
      <p>Crash-safe <code>DjinnEngine</code> state machine, typed <code>State&lt;Schema&gt;</code>, <code>Flow</code> / <code>Step</code> / <code>SubStep</code>, <code>StoreAdapter</code>, <code>FileStoreAdapter</code>, <code>RamStoreAdapter</code>, <code>FlowStore</code>, <code>MemoryStore</code>, <code>InteractionStore</code>, and <code>EventStream</code>.</p>
    </a>
    <a class="card" href="#pkg-llm" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/llm <span class="badge badge-llm">core + ajv</span></div>
      <p><code>DjinnLlm</code> router, <code>OpenAIModel</code>, <code>GeminiModel</code>, <code>AnthropicModel</code>, <code>ModelUsage</code> telemetry, SSE streaming, Streamable HTTP <code>Mcp</code> client, <code>CodeTool</code>, <code>LocalTool</code>, and <code>Toolbox</code>.</p>
    </a>
    <a class="card" href="#pkg-decision" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/decision <span class="badge badge-decision">core only</span></div>
      <p><code>DjinnDecision</code> deterministic router with <code>TypesafeDecisionModel</code> &amp; <code>GeminiDecisionModel</code> (<code>eval</code>, <code>noul</code>, <code>choice</code>, <code>score</code>) and zero third-party deps.</p>
    </a>
    <a class="card" href="#pkg-agent" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/agent <span class="badge badge-agent">core + llm</span></div>
      <p>Bounded suspendable tool-calling <code>Agent</code> (<code>StatefulAgent</code> &amp; <code>StatelessAgent</code>), <code>Agent.defaultTools</code> (<code>clarify</code>, <code>confirm</code>), and <code>AgentStore</code>.</p>
    </a>
    <a class="card" href="#pkg-mcp" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/mcp <span class="badge badge-agent">core + llm</span></div>
      <p>Framework-agnostic Streamable HTTP <code>McpServer</code> exposing any <code>Toolbox</code> via <code>middleware()</code>, <code>nodeHandler()</code>, or <code>handle()</code>.</p>
    </a>
    <a class="card" href="#pkg-dispatcher" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/dispatcher <span class="badge badge-llm">core + llm</span></div>
      <p>Secret-blind, template-driven HTTP <code>Dispatcher</code> &amp; <code>DispatcherTool</code> (<code>extends CodeTool</code>) with safe hydration, SSRF/redirect protection, <code>select</code> allowlists, and automatic response redaction.</p>
    </a>
    <a class="card" href="#pkg-store-redis" style="text-decoration:none;color:inherit;">
      <div class="card-title">@djinn-ai/store-redis <span class="badge badge-core">core only</span></div>
      <p>Zero-extra-dependency distributed <code>RedisStoreAdapter</code> (<code>SET NX PX</code> locks + Lua renewal/release) interchangeable with <code>FileStoreAdapter</code>.</p>
    </a>
  </div>

  <div class="callout">
    <strong>Zero-bloat peer policy:</strong> Node.js 20+, dual ESM/CJS builds with strict TypeScript declarations. Express (<code>^4.18.0 || ^5.0.0</code>) is an optional peer dependency and is never imported at runtime unless you mount <code>.middleware()</code>.
  </div>
</section>
`;
