window.DJINN_DOCS = window.DJINN_DOCS || {};

window.DJINN_DOCS.overview = `
<section id="overview">
  <h1>What is Djinn AI?</h1>
  <p class="lead">
    Transactional, crash-safe conversational flow state machines and bounded tool-calling agents for Node.js and TypeScript — with near-zero dependencies and zero magic retries.
  </p>

  <p>
    Most AI frameworks hand application control flow to an LLM and bolt persistence on as an afterthought.
    <strong>Djinn flips that model:</strong> deterministic flows and steps own state transitions, side effects, compensation (<code>onUndo</code>), and continuation tokens, while LLMs and bounded agents act as disciplined workers inside the harness.
  </p>

  <div class="grid">
    <div class="card">
      <div class="card-title">@djinn-ai/core <span class="badge badge-core">0 deps</span></div>
      <p>Crash-safe <code>DjinnEngine</code>, typed <code>State&lt;Schema&gt;</code>, <code>Step.*</code> / <code>Flow.*</code> transitions, hashed rotating continuation tokens, <code>EventStream</code> (<code>model.usage</code>), <code>StoreAdapter</code> / <code>FileStoreAdapter</code> / <code>MemoryStoreAdapter</code> / <code>FlowStore</code>, and optional Express middleware.</p>
    </div>
    <div class="card">
      <div class="card-title">@djinn-ai/llm <span class="badge badge-llm">core + ajv</span></div>
      <p><code>DjinnLlm</code> router, <code>OpenAIModel</code>, <code>GeminiModel</code>, &amp; <code>AnthropicModel</code> with automatic SSE streaming, <code>ModelUsage</code> telemetry, per-instance rate limiting, Streamable HTTP <code>Mcp</code> client, <code>CodeTool</code>, <code>LocalTool</code>, and <code>Toolbox</code>.</p>
    </div>
    <div class="card">
      <div class="card-title">@djinn-ai/decision <span class="badge badge-decision">core only</span></div>
      <p><code>DjinnDecision</code> deterministic flow router using <code>TypesafeDecisionModel</code> &amp; <code>GeminiDecisionModel</code> (<code>eval</code>, <code>noul</code>, <code>choice</code>, <code>score</code>) with normalized <code>DecisionError</code>, opt-in rate limiting, and zero LLM tool-calling overhead.</p>
    </div>
    <div class="card">
      <div class="card-title">@djinn-ai/agent <span class="badge badge-agent">core + llm</span></div>
      <p>Bounded multi-turn tool-calling <code>Agent</code> (<code>StatefulAgent</code> / <code>StatelessAgent</code>, <code>AgentStore</code>, suspendable tools, <code>Agent.defaultTools</code>, aggregated <code>ModelUsage</code>, live <code>.on()</code> streaming) runnable standalone or inside any <code>Step</code>.</p>
    </div>
    <div class="card">
      <div class="card-title">@djinn-ai/mcp <span class="badge badge-agent">core + llm</span></div>
      <p>Framework-agnostic Streamable HTTP <code>McpServer</code> exposing any Djinn <code>Toolbox</code> via <code>middleware()</code> (Express/Connect/Polka), <code>nodeHandler()</code> (<code>node:http</code>), or <code>handle()</code> (Fastify/Koa/Hono).</p>
    </div>
    <div class="card">
      <div class="card-title">@djinn-ai/store-redis <span class="badge badge-core">core only</span></div>
      <p>Zero-extra-dependency distributed <code>RedisStoreAdapter</code> (<code>SET NX PX</code> locks, automatic renewal, Lua compare-and-delete release, <code>AUTH</code>/TLS) plugging directly into <code>FlowStore</code> and <code>AgentStore</code>.</p>
    </div>
  </div>

  <div class="callout">
    <strong>Modular by design:</strong> Use <code>@djinn-ai/llm</code> + <code>@djinn-ai/agent</code> standalone with zero state machine, use <code>@djinn-ai/decision</code> for fast deterministic routing with <code>Agent</code> workers inside steps, or run full conversational multi-flow orchestration with <code>@djinn-ai/llm</code> — all with the same primitives.
  </div>
</section>

<section id="install">
  <h2>Installation</h2>
  <p>
    Djinn requires <strong>Node.js 20+</strong> and ships dual ESM/CJS builds with strict TypeScript declarations.
    Toggle <strong>npm</strong> or <strong>yarn</strong> in the top bar (or below) to switch all install commands across the docs.
  </p>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Package</th>
          <th>When to install</th>
          <th>Command</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><code>@djinn-ai/core</code></td>
          <td>Building custom adapters or using the zero-dependency flow engine directly.</td>
          <td><div class="install-slot" data-pkg="@djinn-ai/core"></div></td>
        </tr>
        <tr>
          <td><code>@djinn-ai/llm</code></td>
          <td>Conversational LLM routing, OpenAI/Gemini/Anthropic models, MCP client, <code>CodeTool</code>, <code>LocalTool</code>, and <code>Toolbox</code>.</td>
          <td><div class="install-slot" data-pkg="@djinn-ai/llm"></div></td>
        </tr>
        <tr>
          <td><code>@djinn-ai/decision</code></td>
          <td>Ultra-fast deterministic Decision-API routing with zero third-party deps.</td>
          <td><div class="install-slot" data-pkg="@djinn-ai/decision"></div></td>
        </tr>
        <tr>
          <td><code>@djinn-ai/agent</code></td>
          <td>Bounded multi-turn tool-calling agents (standalone or inside Djinn steps).</td>
          <td><div class="install-slot" data-pkg="@djinn-ai/llm @djinn-ai/agent"></div></td>
        </tr>
        <tr>
          <td><code>@djinn-ai/mcp</code></td>
          <td>Exposing any Djinn <code>Toolbox</code> as a Streamable HTTP MCP server on Express, Connect, Polka, Fastify, Hono, or raw <code>node:http</code>.</td>
          <td><div class="install-slot" data-pkg="@djinn-ai/llm @djinn-ai/mcp"></div></td>
        </tr>
        <tr>
          <td><code>@djinn-ai/store-redis</code></td>
          <td>Multi-process distributed Redis persistence &amp; locking for <code>FlowStore</code> and <code>AgentStore</code> with zero third-party deps.</td>
          <td><div class="install-slot" data-pkg="@djinn-ai/core @djinn-ai/store-redis"></div></td>
        </tr>
      </tbody>
    </table>
  </div>

  <div class="callout callout-planned">
    <strong>Note (v0.1 preview):</strong> Package installation commands above reflect the upcoming public npm release layout for <code>@djinn-ai/*</code>. Express (<code>^4.18.0 || ^5.0.0</code>) is an optional peer dependency and is never required unless you mount <code>djinn.middleware()</code>.
  </div>
</section>
`;
