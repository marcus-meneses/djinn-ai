window.DJINN_DOCS = window.DJINN_DOCS || {};

window.DJINN_DOCS.packages = `
<section id="packages">
  <h1>Packages</h1>
  <p class="lead">
    Each publishable <code>@djinn-ai/*</code> package has a single responsibility, explicit exports, and minimal dependencies. Every class below is deep-linkable from examples and stubs across the docs.
  </p>

  <!-- ============================ djinn-core ============================= -->
  <h2 id="pkg-core">djinn-core <span class="badge badge-core">@djinn-ai/core</span> <span class="badge badge-core">0 deps</span></h2>
  <p>The zero-dependency foundation: transactional state machine, typed state, persistence port, file/memory adapters, and event streaming.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/core"></div></div>

  <div class="class-block" id="cls-DjinnEngine">
    <h3><code>DjinnEngine&lt;StepExtras, SubStepExtras, Schema&gt;</code></h3>
    <p>Core transactional state machine managing session locks, token hashing/rotation, step checkpoints, delegation, compensation, and crash recovery.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — DjinnEngine</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class DjinnEngine&lt;StepExtras = {}, SubStepExtras = {}, Schema = StateData&gt; {
  constructor(adapter: RuntimeAdapter | RuntimeAdapterFactory, options: {
    flows: Flow[];
    store: FlowStore;
    state?: State&lt;Schema&gt;;
    logger?: Logger | LogHandler;
    stream?: EventStream;
    interactionTimeoutMs?: number; // default 30000
    maxDelegationDepth?: number;   // default 16
  });
  createSession(opts?: { state?: Partial&lt;Schema&gt; | State&lt;Schema&gt;; sessionId?: string }): Promise&lt;CreateSessionResult&gt;;
  interact(req: { input: Json; token?: string; onEvent?: StreamHandler }): Promise&lt;InteractionResult&gt;;
  execute(req: { flow: string | Flow; input?: Json; sessionId?: string; onEvent?: StreamHandler }): Promise&lt;ExecutionResult&gt;;
  recover(sessionId: string, opts?: { resume?: boolean }): Promise&lt;InteractionResult&gt;;
  rollback(sessionId: string): Promise&lt;void&gt;;
  deleteSession(sessionId: string): Promise&lt;void&gt;;
  on(type: StreamEventType | '*', handler: StreamHandler): () =&gt; void;
  middleware(opts?: MiddlewareOptions): DjinnMiddleware;
}</code></pre>
    </div>
    <div class="related-links">
      <span>Used by:</span>
      <a class="cls-link" href="#cls-DjinnLlm">DjinnLlm</a>
      <a class="cls-link" href="#cls-DjinnDecision">DjinnDecision</a>
      <a class="cls-link" href="#cls-FlowStore">FlowStore</a>
      <a class="cls-link" href="#cls-State">State</a>
    </div>
  </div>

  <div class="class-block" id="cls-Flow">
    <h3><code>Flow&lt;Schema&gt;</code></h3>
    <p>Named step graph with an entry step (<code>initial</code>), optional interruption policies (<code>suspend</code>, <code>compensate</code>, <code>forbid</code>), and static transition helpers.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — Flow &amp; Flow.* helpers</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">interface Flow&lt;Schema = StateData&gt; {
  readonly id: string;
  readonly description: string;
  readonly initial: string;
  readonly steps: Record&lt;string, Step&lt;Schema&gt;&gt;;
  readonly routable?: boolean; // false =&gt; reachable via delegate() or execute() only
  readonly interrupts?: Record&lt;string, 'suspend' | 'compensate' | 'forbid'&gt;;
}

Flow.complete(opts?: { output?: Json; result?: Json });
Flow.fail(opts?: { output?: Json; result?: Json });
Flow.delegate(opts: { flow?: string; step?: string; next: string; input?: Json });
Flow.restart();</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-Step">
    <h3><code>Step&lt;Schema&gt;</code></h3>
    <p>One durable state inside a flow. Implement <code>onExecute</code> (required) and optional compensation/lifecycle hooks (<code>onUndo</code>, <code>onResume</code>, <code>onClarify</code>, <code>onReselect</code>, <code>onCancel</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — Step &amp; Step.* helpers</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">abstract class Step&lt;Schema = StateData&gt; {
  readonly instructions?: string;
  abstract onExecute(ctx: StepContext&lt;Schema&gt;): StepResult | Promise&lt;StepResult&gt;;
  onUndo?(ctx: StepContext&lt;Schema&gt;): void | Promise&lt;void&gt;;
  onResume?(ctx: ResumeContext&lt;Schema&gt;): ResumeResult | Promise&lt;ResumeResult&gt;;
  onClarify?(ctx: ClarifyContext&lt;Schema&gt;): ClarifyResult | Promise&lt;ClarifyResult&gt;;
  onReselect?(ctx: ReselectContext&lt;Schema&gt;): ReselectResult | Promise&lt;ReselectResult&gt;;
  onCancel?(ctx: CancelContext&lt;Schema&gt;): void | Promise&lt;void&gt;;
}

Step.next(opts?: { step?: string; result?: Json; output?: Json });
Step.wait(opts: { resume: string; instructions: string; output?: Json; result?: Json; sensitive?: boolean });</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-SubStep">
    <h3><code>SubStep&lt;Input, Result&gt;</code></h3>
    <p>Reusable, non-persistent helper executed inside a single step invocation via <code>ctx.runSubStep(subStep, input)</code>. Shares the parent's model/decision access and <code>AbortSignal</code> without creating transitions or history entries.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — SubStep</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">abstract class SubStep&lt;Input extends Json = Json, Result extends Json = Json&gt; {
  readonly instructions?: string;
  abstract run(ctx: SubStepContext&lt;Input&gt;): Result | Promise&lt;Result&gt;;
}</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-State">
    <h3><code>State&lt;Schema&gt;</code></h3>
    <p>JSON-only session state container with optional generic schema typing, defensive cloning, prototype-pollution protection, and closed-scope mutation guards.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — State</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class State&lt;Schema = StateData&gt; {
  constructor(initial?: Partial&lt;Schema&gt; | State&lt;Schema&gt;);
  get&lt;K extends keyof Schema&gt;(key: K): Schema[K] | undefined;
  set&lt;K extends keyof Schema&gt;(key: K, value: Schema[K]): this;
  has(key: keyof Schema): boolean;
  delete(key: keyof Schema): boolean;
  keys(): (keyof Schema)[];
  clear(): void;
  replace(data: Partial&lt;Schema&gt;): void;
  toJSON(): Partial&lt;Schema&gt;;
}</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-StoreAdapter">
    <h3><code>StoreAdapter</code> <span class="badge badge-core">port</span></h3>
    <p>Schema-agnostic 4-method persistence port shared by <a href="#cls-FlowStore"><code>FlowStore</code></a> and <a href="#cls-AgentStore"><code>AgentStore</code></a>. Implement this class to plug in any custom database.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — StoreAdapter</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">abstract class StoreAdapter {
  abstract exclusive&lt;T&gt;(id: string, operation: () =&gt; Promise&lt;T&gt;): Promise&lt;T&gt;;
  abstract load(id: string): Promise&lt;Json | null&gt;;
  abstract save(id: string, record: Json): Promise&lt;void&gt;;
  abstract delete(id: string): Promise&lt;void&gt;;
}</code></pre>
    </div>
    <div class="related-links">
      <span>Implementations:</span>
      <a class="cls-link" href="#cls-FileStoreAdapter">FileStoreAdapter</a>
      <a class="cls-link" href="#cls-RamStoreAdapter">RamStoreAdapter</a>
      <a class="cls-link" href="#cls-RedisStoreAdapter">RedisStoreAdapter</a>
    </div>
  </div>

  <div class="class-block" id="cls-FileStoreAdapter">
    <h3><code>FileStoreAdapter</code> &amp; <code id="cls-RamStoreAdapter">RamStoreAdapter</code></h3>
    <p>Built-in adapters: <code>FileStoreAdapter</code> persists atomic JSON files on disk (single-process Node.js), while <code>RamStoreAdapter</code> stores isolated JSON snapshots in RAM for tests and ephemeral runs.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — FileStoreAdapter &amp; RamStoreAdapter</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class FileStoreAdapter extends StoreAdapter {
  readonly directory: string;
  constructor(directory?: string); // default '.djinn/sessions'
}

class RamStoreAdapter extends StoreAdapter {
  get size(): number;
  clear(): void;
}</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-FlowStore">
    <h3><code>FlowStore</code></h3>
    <p>Domain store wrapping any <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a> and validating every loaded/saved <code>FlowSession</code> snapshot.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — FlowStore</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class FlowStore {
  readonly adapter: StoreAdapter;
  constructor(adapter?: StoreAdapter); // defaults to new FileStoreAdapter('.djinn/sessions')
  exclusive&lt;T&gt;(id: string, operation: () =&gt; Promise&lt;T&gt;): Promise&lt;T&gt;;
  load(id: string): Promise&lt;FlowSession | null&gt;;
  save(session: FlowSession): Promise&lt;void&gt;;
  delete(id: string): Promise&lt;void&gt;;
}</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-MemoryStore">
    <h3><code>MemoryStore</code></h3>
    <p>ID-bound, tagged key-value memory store wrapping any <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a> (File, RAM, or Redis). Every read and write is scoped to an explicit <code>id</code>, supporting lookup by <code>id</code>, by <code>tag</code>, by <code>key</code>, case-insensitive term search through values, and <code>snapshot()</code> for bootstrapping <code>State</code> in <code>DjinnLlm</code> / <code>DjinnDecision</code>.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — MemoryStore &amp; memoryTools()</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class MemoryStore {
  constructor(adapter?: StoreAdapter, options?: { maxEntries?: number; maxRecordBytes?: number });
  set(id: string, key: string, value: Json, tags?: readonly string[]): Promise&lt;MemoryEntry&gt;;
  get(id: string, key: string): Promise&lt;MemoryEntry | null&gt;;
  getAll(id: string): Promise&lt;MemoryEntry[]&gt;;
  getByTag(id: string, tag: string): Promise&lt;MemoryEntry[]&gt;;
  search(id: string, term: string, options?: { tag?: string }): Promise&lt;MemoryEntry[]&gt;;
  snapshot(id: string, options?: { tags?: readonly string[] }): Promise&lt;Record&lt;string, Json&gt;&gt;;
  deleteKey(id: string, key: string): Promise&lt;boolean&gt;;
  clear(id: string): Promise&lt;void&gt;;
}

// Expose MemoryStore to any Agent via @djinn-ai/llm or @djinn-ai/agent:
const box = memoryTools(memoryStore, { id: 'user-42' }); // pinned id (or omit id / pass allowedIds)</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-InteractionStore">
    <h3><code>InteractionStore</code></h3>
    <p>Optional append/read-only per-session transcript store wrapping any <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a>. Pass via <code>interactions</code> on <a href="#cls-DjinnLlm"><code>DjinnLlm</code></a>, <a href="#cls-DjinnDecision"><code>DjinnDecision</code></a>, or <a href="#cls-Agent"><code>Agent</code></a> to automatically record full turn-by-turn user/assistant interactions outside hot <code>FlowSession</code> / <code>AgentSession</code> checkpoints (honoring <code>sensitive: true</code> redaction and <code>deleteSession()</code> cleanup).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — InteractionStore</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class InteractionStore {
  constructor(adapter?: StoreAdapter, options?: { maxEntries?: number; maxRecordBytes?: number });
  list(sessionId: string, options?: { offset?: number; limit?: number }): Promise&lt;InteractionEntry[]&gt;;
  count(sessionId: string): Promise&lt;number&gt;;
  clear(sessionId: string): Promise&lt;void&gt;;
}

// Automatically updated per turn when provided:
const interactions = new InteractionStore(adapter);
const llm = new DjinnLlm({ flows, model, store: new FlowStore(adapter), interactions });
const transcript = await interactions.list(sessionId, { offset: 0, limit: 50 });</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-EventStream">
    <h3><code>EventStream</code> &amp; <code>Logger</code></h3>
    <p><code>EventStream</code> delivers out-of-band workflow, streaming text (<code>text.delta</code>), agent, and token usage (<code>model.usage</code>) events with per-request <code>AsyncLocalStorage</code> isolation. <code>ConsoleLogger</code> and <code>NoopLogger</code> handle redacted structured diagnostics.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — EventStream</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class EventStream {
  on&lt;K extends StreamEventType&gt;(type: K, handler: (event: StreamEventByType&lt;K&gt;) =&gt; void): () =&gt; void;
  on(type: '*', handler: StreamHandler): () =&gt; void;
  run&lt;T&gt;(handler: StreamHandler | undefined, operation: () =&gt; Promise&lt;T&gt;): Promise&lt;T&gt;;
  emit(event: StreamEvent): void;
}</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-llm ============================== -->
  <h2 id="pkg-llm">djinn-llm <span class="badge badge-llm">@djinn-ai/llm</span> <span class="badge badge-llm">core + ajv</span></h2>
  <p>LLM-routed flow runtime, concrete OpenAI/Gemini/Anthropic model clients with SSE streaming and token accounting, plus universal tooling (<code>CodeTool</code>, <code>LocalTool</code>, <code>Mcp</code>, <code>Toolbox</code>).</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/llm"></div></div>

  <div class="class-block" id="cls-DjinnLlm">
    <h3><code>DjinnLlm&lt;Schema&gt;</code></h3>
    <p>LLM-powered flow runtime built on <a href="#cls-DjinnEngine"><code>DjinnEngine</code></a>. Extracts transient user intent before selecting permitted flows and injects <code>ctx.model</code> into every step and substep.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — DjinnLlm</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class DjinnLlm&lt;Schema = StateData&gt; {
  constructor(options: {
    model: LlmModel;
    flows: Flow&lt;Schema&gt;[];
    store: FlowStore;
    state?: State&lt;Schema&gt;;
    logger?: Logger | LogHandler;
    stream?: EventStream;
    interactionTimeoutMs?: number;
  });
  createSession(opts?: CreateSessionOptions&lt;Schema&gt;): Promise&lt;CreateSessionResult&gt;;
  interact(req: Interaction): Promise&lt;InteractionResult&gt;;
  execute(req: Execution&lt;Schema&gt;): Promise&lt;ExecutionResult&gt;;
  recover(id: string, opts?: RecoveryOptions): Promise&lt;InteractionResult&gt;;
  rollback(sessionId: string): Promise&lt;void&gt;;
  deleteSession(sessionId: string): Promise&lt;void&gt;;
  on(type: StreamEventType | '*', handler: StreamHandler): () =&gt; void;
  middleware(opts?: MiddlewareOptions): DjinnMiddleware;
}</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-LlmModel">
    <h3><code>LlmModel</code> — <code id="cls-OpenAIModel">OpenAIModel</code>, <code id="cls-GeminiModel">GeminiModel</code>, <code id="cls-AnthropicModel">AnthropicModel</code></h3>
    <p>Provider-specific LLM clients sharing one constructor (<code>LlmModelOptions</code>), per-instance rate limiting, Ajv schema validation, automatic SSE streaming, and <code>ModelUsage</code> telemetry.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — LlmModel &amp; concrete providers</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">interface LlmModelOptions {
  model: string;
  baseURL?: string;
  apiKey?: string;
  headers?: Record&lt;string, string&gt;;
  timeoutMs?: number;
  rateLimit?: { requestsPerMinute?: number; maxConcurrent?: number; cooldownMs?: number; maxWaitMs?: number } | false;
  fetch?: typeof globalThis.fetch;
}

new OpenAIModel(options);    // Chat Completions API (OpenAI &amp; compatible endpoints)
new GeminiModel(options);    // Google Gemini generateContent / streamGenerateContent
new AnthropicModel(options); // Anthropic Claude Messages API (/v1/messages)

// Shared methods on every LlmModel:
model.respond(instructions, input, schema?): Promise&lt;ModelResponse&lt;T&gt;&gt;;
model.respondStream(instructions, input, onDelta): Promise&lt;ModelResponse&lt;string&gt;&gt;;
model.act({ instructions, input, toolbox, messages?, requireTool?, onDelta? }): Promise&lt;ModelResponse&lt;ActResult&gt;&gt;;
model.eval(criteria, input): Promise&lt;ModelResponse&lt;EvalResult&gt;&gt;;
model.rate(criteria, input, interval?): Promise&lt;ModelResponse&lt;RateResult&gt;&gt;;
model.on(type, handler): () =&gt; void;</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-CodeTool">
    <h3><code>CodeTool</code> &amp; <code id="cls-LocalTool">LocalTool</code></h3>
    <p>Each instance defines exactly one tool: <code>CodeTool</code> runs an in-process TypeScript handler; <code>LocalTool</code> runs a local stdio subprocess. Both support Ajv input validation, timeouts, <code>AbortSignal</code>, and <code>suspend: true</code> for human-in-the-loop pauses in <a href="#cls-Agent"><code>Agent</code></a>.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — CodeTool &amp; LocalTool</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">new CodeTool({
  name: string,
  description: string,
  inputSchema?: ToolInputSchema,
  handler?: (args: Record&lt;string, Json&gt;, ctx: { signal: AbortSignal }) =&gt; Json | Promise&lt;Json&gt;,
  suspend?: boolean, // true =&gt; handler optional; suspends Agent turn
  timeoutMs?: number,
});

new LocalTool({
  name: string,
  description: string,
  command: string,
  args?: string[],
  cwd?: string,
  env?: Record&lt;string, string&gt;,
  inputSchema?: ToolInputSchema,
  suspend?: boolean,
  timeoutMs?: number,
  maxOutputBytes?: number,
});</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-Mcp">
    <h3><code>Mcp</code> (Client) &amp; <code id="cls-Toolbox">Toolbox</code></h3>
    <p><code>Mcp.provide()</code> discovers tools once from a remote Streamable HTTP MCP server into inner <code>Tool</code> instances. <code>Toolbox</code> composes any mix of <code>CodeTool</code>, <code>LocalTool</code>, <code>Tool</code>, and <code>Mcp</code> and is the sole allowlist/denylist scope manager.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — Mcp.provide() &amp; Toolbox</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">const mcp = await Mcp.provide({
  url: 'https://mcp.example.com/mcp',
  apiKey?: string,
  headers?: Record&lt;string, string&gt;,
  prefix?: string,
  timeoutMs?: number,
});
await mcp.close();

class Toolbox {
  constructor(entries?: (CodeTool | LocalTool | Tool | Mcp)[]);
  register(entry: CodeTool | LocalTool | Tool | Mcp): this;
  enable(names: readonly string[]): Toolbox;  // immutable allowlist view
  disable(names: readonly string[]): Toolbox; // immutable denylist view
  list(): ToolDescription[];
  describe(name: string): ToolDescription;
  call(name: string, args?: Record&lt;string, Json&gt;, opts?: { signal?: AbortSignal }): Promise&lt;ToolCallResult&gt;;
}</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-decision ========================= -->
  <h2 id="pkg-decision">djinn-decision <span class="badge badge-decision">@djinn-ai/decision</span> <span class="badge badge-decision">core only</span></h2>
  <p>Zero-third-party-dependency deterministic Decision-API runtime and hardened provider models.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/decision"></div></div>

  <div class="class-block" id="cls-DjinnDecision">
    <h3><code>DjinnDecision&lt;Schema&gt;</code></h3>
    <p>Drop-in deterministic alternative to <a href="#cls-DjinnLlm"><code>DjinnLlm</code></a> sharing the exact same constructor shape, <code>Flow</code>/<code>Step</code>/<code>State</code>/<code>FlowStore</code> contracts, and methods (<code>createSession</code>, <code>interact</code>, <code>execute</code>, <code>recover</code>, <code>rollback</code>, <code>deleteSession</code>, <code>on</code>, <code>middleware</code>). Injects <code>ctx.decision</code> into steps and validates that routed flows are permitted.</p>
  </div>

  <div class="class-block" id="cls-DecisionModel">
    <h3><code>DecisionModel</code> — <code id="cls-TypesafeDecisionModel">TypesafeDecisionModel</code>, <code id="cls-GeminiDecisionModel">GeminiDecisionModel</code> &amp; <code id="cls-DecisionError">DecisionError</code></h3>
    <p>Hardened Decision API clients with safe HTTP 401/403/404/429/5xx error normalization (no raw upstream body leakage), <code>redirect: 'error'</code>, opt-in per-instance <code>rateLimit</code>, redacted diagnostics, and <code>model.usage</code> telemetry.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — DecisionModel &amp; DecisionError</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">new TypesafeDecisionModel({ model: 'decision-latest', apiKey?: string, baseURL?: string, rateLimit?: DecisionRateLimit | false });
new GeminiDecisionModel({ model: 'gemini-decisions', apiKey?: string, baseURL?: string, rateLimit?: DecisionRateLimit | false });

// Methods on DecisionModel &amp; ctx.decision:
decision.eval(criteria, state?): Promise&lt;DecisionNoulAnswer&gt;;
decision.noul(instructions, state?): Promise&lt;DecisionNoulAnswer&gt;;
decision.choice(options, instructions, state?): Promise&lt;DecisionChoiceAnswer&gt;;
decision.score(rubric, instructions, state?): Promise&lt;DecisionScoreAnswer&gt;;
decision.respond({ state, questions }): Promise&lt;{ answers: Record&lt;string, DecisionAnswer&gt;; usage?: ModelUsage }&gt;;

class DecisionError extends DjinnError {
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  toProblem(): InteractionProblem;
}</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-agent ============================ -->
  <h2 id="pkg-agent">djinn-agent <span class="badge badge-agent">@djinn-ai/agent</span> <span class="badge badge-agent">core + llm</span></h2>
  <p>Bounded, suspendable multi-turn tool-calling agent runtime with durable session storage.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/llm @djinn-ai/agent"></div></div>

  <div class="class-block" id="cls-Agent">
    <h3><code>Agent</code> — <code id="cls-StatefulAgent">StatefulAgent</code> &amp; <code id="cls-StatelessAgent">StatelessAgent</code></h3>
    <p><code>new Agent(options)</code> returns a <code>StatefulAgent</code> by default (retains history and active <code>sessionId</code>) or a concurrency-safe <code>StatelessAgent</code> when <code>stateless: true</code>. Exposes <code>Agent.defaultTools</code> (built-in suspendable <code>clarify</code> and <code>confirm</code> tools).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — Agent, StatefulAgent &amp; StatelessAgent</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">const stateful = new Agent({ model, toolbox, instructions, store? });                  // =&gt; StatefulAgent
const stateless = new Agent({ model, toolbox, instructions, store?, stateless: true }); // =&gt; StatelessAgent

// Built-in suspendable tools (Toolbox instance):
Agent.defaultTools;                          // clarify + confirm
Agent.defaultTools.disable(['confirm']);     // clarify only

// Shared methods:
await agent.run({ input, sessionId?, history?, signal?, maxTurns?, onEvent? });
await agent.deleteSession(sessionId?);       // lock-safe store deletion
agent.on(type, handler);
// StatefulAgent also provides: agent.history, agent.sessionId, agent.reset()</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-AgentStore">
    <h3><code>AgentStore</code></h3>
    <p>Domain store wrapping any <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a> and validating persisted <code>AgentSession</code> snapshots (<code>version</code>, <code>id</code>, <code>history</code>, <code>updatedAt</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — AgentStore</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class AgentStore {
  readonly adapter: StoreAdapter;
  constructor(adapter?: StoreAdapter); // defaults to new FileStoreAdapter('.djinn/agent-sessions')
  exclusive&lt;T&gt;(id: string, operation: () =&gt; Promise&lt;T&gt;): Promise&lt;T&gt;;
  load(id: string): Promise&lt;AgentSession | null&gt;;
  save(session: AgentSession): Promise&lt;void&gt;;
  delete(id: string): Promise&lt;void&gt;;
}</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-mcp ============================== -->
  <h2 id="pkg-mcp">djinn-mcp <span class="badge badge-agent">@djinn-ai/mcp</span> <span class="badge badge-agent">core + llm</span></h2>
  <p>Framework-agnostic Streamable HTTP / JSON-RPC 2.0 MCP server exposing any Djinn <a href="#cls-Toolbox"><code>Toolbox</code></a>.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/llm @djinn-ai/mcp"></div></div>

  <div class="class-block" id="cls-McpServer">
    <h3><code>McpServer</code></h3>
    <p>Serves <code>initialize</code>, <code>tools/list</code>, and <code>tools/call</code> from a <a href="#cls-Toolbox"><code>Toolbox</code></a> with Ajv validation, optional <code>authorize</code> hook, CORS, and opt-in stateful sessions (<code>requireSession: true</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — McpServer</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">const mcpServer = new McpServer({
  toolbox: myToolbox,
  name: 'billing-mcp',
  version: '1.0.0',
  requireSession: false,
  cors: true,
  authorize: req =&gt; req.headers['authorization'] === \`Bearer \${process.env.MCP_SECRET}\`,
});

// Mount anywhere:
app.all('/mcp', mcpServer.middleware());         // Express / Connect / Polka
http.createServer(mcpServer.nodeHandler());      // node:http
const res = await mcpServer.handle(httpRequest); // Fastify / Koa / Hono / custom</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-dispatcher ======================= -->
  <h2 id="pkg-dispatcher">djinn-dispatcher <span class="badge badge-llm">@djinn-ai/dispatcher</span> <span class="badge badge-core">core + llm</span></h2>
  <p>Secret-blind, template-driven HTTP tool dispatcher. Keeps <code>baseURL</code>, auth/vault secrets, <a href="#cls-MemoryStore"><code>MemoryStore</code></a> user identifiers, safe context-aware encoding, and response redaction inside trusted code while exposing clean, strictly-typed <a href="#cls-DispatcherTool"><code>DispatcherTool</code></a> (<code>extends CodeTool</code>) instances for any <a href="#cls-Toolbox"><code>Toolbox</code></a>.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/core @djinn-ai/llm @djinn-ai/dispatcher"></div></div>

  <div class="class-block" id="cls-Dispatcher">
    <h3><code>Dispatcher</code></h3>
    <p>Centralizes origin pinning (<code>baseURL</code>), default headers, static <code>vault</code> secrets, optional <a href="#cls-MemoryStore"><code>MemoryStore</code></a> binding, redirect blocking (<code>allowRedirects: false</code> by default), and recursive <code>redactKeys</code> (16 built-in secret/PII keys merged with custom keys).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — Dispatcher</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class Dispatcher {
  readonly baseURL: string;
  constructor(options: {
    baseURL: string;
    headers?: Record&lt;string, string&gt;;
    vault?: Record&lt;string, string&gt;;
    memory?: { store: MemoryStore; id: string | (() =&gt; string | Promise&lt;string&gt;) };
    timeoutMs?: number;                // default 15000
    allowRedirects?: boolean;          // default false (blocks 3xx SSRF redirects)
    redactKeys?: readonly string[];    // merged with built-in defaults
    replaceDefaultRedactKeys?: boolean;
    redactionValue?: string;           // default '[REDACTED]'
    fetch?: typeof globalThis.fetch;
  });
}</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-DispatcherTool">
    <h3><code>DispatcherTool</code></h3>
    <p>Extends <a href="#cls-CodeTool"><code>CodeTool</code></a>. Instantiate directly (<code>new DispatcherTool(dispatcher, options)</code>) or subclass (<code>extends DispatcherTool</code>) and pass straight into any <a href="#cls-Toolbox"><code>Toolbox</code></a> alongside regular <a href="#cls-CodeTool"><code>CodeTool</code></a>, <a href="#cls-LocalTool"><code>LocalTool</code></a>, or <a href="#cls-Mcp"><code>Mcp</code></a> tools. The LLM only sees <code>name</code>, <code>description</code>, and <code>inputSchema</code>.</p>
    <p>Supports four fail-fast validated placeholder namespaces: <code>{{args.*}}</code> (checked against <code>inputSchema.properties</code> on boot), <code>{{memory.*}}</code>, <code>{{vault.*}}</code>, and <code>{{resolved.*}}</code>. Every response runs through <code>raw -&gt; transform? -&gt; select[]? -&gt; redactKeys (always)</code>.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — DispatcherTool &amp; Utilities</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class DispatcherTool extends CodeTool {
  readonly dispatcher: Dispatcher;
  constructor(dispatcher: Dispatcher, options: {
    name: string;
    description: string;
    inputSchema: ToolInputSchema;
    annotations?: ToolAnnotations;
    request: {
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      path: string; // relative path starting with single '/'
      query?: Record&lt;string, string&gt;;
      headers?: Record&lt;string, string&gt;;
      body?: Json;  // exact "{{ns.key}}" preserves native JSON types
    };
    resolve?: (args: Record&lt;string, Json&gt;, ctx: { signal: AbortSignal }) =&gt; Record&lt;string, Json&gt; | Promise&lt;Record&lt;string, Json&gt;&gt;;
    transform?: (raw: Json, ctx: { status: number; headers: Headers; signal: AbortSignal }) =&gt; Json | Promise&lt;Json&gt;;
    select?: readonly string[];     // allowlist dot-paths (e.g. ['id', 'customer.name'])
    redactKeys?: readonly string[]; // extra per-tool keys to scrub
    timeoutMs?: number;
  });
}

function selectFields(value: Json, paths: readonly string[]): Json;
function redactValue(value: Json, keys: ReadonlySet&lt;string&gt; | readonly string[], replacement?: string): Json;</code></pre>
    </div>

    <div class="code-wrap">
      <div class="code-header"><span>Example — Secret-Blind Billing Tools in a Standard Toolbox</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { MemoryStore, RamStoreAdapter } from '@djinn-ai/core';
import { Toolbox } from '@djinn-ai/llm';
import { Dispatcher, DispatcherTool } from '@djinn-ai/dispatcher';

const memory = new MemoryStore(new RamStoreAdapter());
await memory.set('user-42', 'accountId', 'acct_987');

const bank = new Dispatcher({
  baseURL: 'https://api.mybank.com/v1',
  headers: { authorization: 'Bearer {{vault.bankToken}}' },
  vault: { bankToken: process.env.BANK_TOKEN! },
  memory: { store: memory, id: 'user-42' },
  redactKeys: ['cpf', 'cardCvv'],
});

const getInvoice = new DispatcherTool(bank, {
  name: 'get_invoice',
  description: 'Fetch an invoice by ID.',
  inputSchema: {
    type: 'object',
    properties: { invoiceId: { type: 'string' } },
    required: ['invoiceId'],
    additionalProperties: false,
  },
  request: {
    method: 'GET',
    path: '/accounts/{{memory.accountId}}/invoices/{{args.invoiceId}}',
  },
  select: ['id', 'amount', 'status', 'dueDate'],
});

const toolbox = new Toolbox([getInvoice]);</code></pre>
    </div>
    <div class="related-links">
      <span>Related classes:</span>
      <a class="cls-link" href="#cls-CodeTool">CodeTool</a>
      <a class="cls-link" href="#cls-Toolbox">Toolbox</a>
      <a class="cls-link" href="#cls-MemoryStore">MemoryStore</a>
      <a class="cls-link" href="#cls-Agent">Agent</a>
    </div>
  </div>

  <!-- ============================ djinn-store-redis ====================== -->
  <h2 id="pkg-store-redis">djinn-store-redis <span class="badge badge-core">@djinn-ai/store-redis</span> <span class="badge badge-core">core only</span></h2>
  <p>Zero-third-party-dependency distributed Redis <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a> with built-in RESP2 TCP/TLS client, password/ACL <code>AUTH</code>, <code>SET NX PX</code> locks, automatic lease renewal, and atomic Lua compare-and-delete release.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/core @djinn-ai/store-redis"></div></div>

  <div class="class-block" id="cls-RedisStoreAdapter">
    <h3><code>RedisStoreAdapter</code></h3>
    <p>Extends <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a> and passes the exact same conformance suite as <a href="#cls-FileStoreAdapter"><code>FileStoreAdapter</code></a> and <a href="#cls-RamStoreAdapter"><code>RamStoreAdapter</code></a>. Accepts either connection parameters (built-in zero-dep RESP2 client) or an injected <code>RedisClientLike</code> (e.g., <code>ioredis</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — RedisStoreAdapter</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class RedisStoreAdapter extends StoreAdapter {
  readonly keyPrefix: string;
  constructor(options?: {
    url?: string;              // e.g. 'redis://:secret@127.0.0.1:6379/0' or 'rediss://...'
    host?: string;             // default '127.0.0.1'
    port?: number;             // default 6379
    username?: string;
    password?: string;
    db?: number;               // default 0
    tls?: boolean;
    connectTimeoutMs?: number; // default 5000
    keyPrefix?: string;        // default 'djinn'
    lockTtlMs?: number;        // default 30000
    lockWaitMs?: number;       // default 15000
    lockPollMs?: number;       // default 25
    client?: RedisClientLike;  // optional external client
  });
  ping(): Promise&lt;string&gt;;
  close(): Promise&lt;void&gt;;
}</code></pre>
    </div>

    <h3>Using <code>RedisStoreAdapter</code> Interchangeably with <code>FileStoreAdapter</code></h3>
    <p>Because both <a href="#cls-FlowStore"><code>FlowStore</code></a> and <a href="#cls-AgentStore"><code>AgentStore</code></a> depend only on <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a>, switching from local disk files to distributed Redis is a one-line swap:</p>
    <div class="code-wrap">
      <div class="code-header"><span>Interchangeable adapter swap for FlowStore &amp; AgentStore</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { FileStoreAdapter, FlowStore, type StoreAdapter } from '@djinn-ai/core';
import { AgentStore } from '@djinn-ai/agent';
import { RedisStoreAdapter } from '@djinn-ai/store-redis';

const adapter: StoreAdapter = process.env.REDIS_HOST
  ? new RedisStoreAdapter({
      host: process.env.REDIS_HOST,
      port: Number(process.env.REDIS_PORT ?? 6379),
      password: process.env.REDIS_PASSWORD,
      keyPrefix: 'myapp',
    })
  : new FileStoreAdapter('./.djinn');

// Identical domain code regardless of backend:
const flowStore = new FlowStore(adapter);
const agentStore = new AgentStore(adapter);</code></pre>
    </div>
    <div class="related-links">
      <span>Related classes:</span>
      <a class="cls-link" href="#cls-StoreAdapter">StoreAdapter</a>
      <a class="cls-link" href="#cls-FileStoreAdapter">FileStoreAdapter</a>
      <a class="cls-link" href="#cls-FlowStore">FlowStore</a>
      <a class="cls-link" href="#cls-AgentStore">AgentStore</a>
    </div>
  </div>
</section>
`;
