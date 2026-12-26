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
    timeoutMs?: number;
    maxSteps?: number;             // default 100
    interactions?: InteractionStore;
  });
  createSession(opts?: { state?: Partial&lt;Schema&gt; | State&lt;Schema&gt;; sessionId?: string }): Promise&lt;CreateSessionResult&gt;;
  interact(req: { input: Json; token?: string; onEvent?: StreamHandler; signal?: AbortSignal; timeoutMs?: number; locals?: Record&lt;string, unknown&gt; }): Promise&lt;InteractionResult&gt;;
  execute(req: { flow: string | Flow; input?: Json; sessionId?: string; onEvent?: StreamHandler; signal?: AbortSignal; timeoutMs?: number; locals?: Record&lt;string, unknown&gt; }): Promise&lt;ExecutionResult&gt;;
  recover(sessionId: string, opts?: { run?: { action: 'retry' } | { action: 'complete'; outcome: StepResult }; retryCompensation?: boolean; locals?: Record&lt;string, unknown&gt; }): Promise&lt;InteractionResult&gt;;
  rollback(sessionId: string, opts?: { locals?: Record&lt;string, unknown&gt; }): Promise&lt;void&gt;;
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

  <div class="class-block" id="cls-RunScope">
    <h3><code>RunScope</code> — <code>runWithScope</code>, <code>getSignal</code>, <code>getLocals</code>, <code>getRemainingMs</code></h3>
    <p>Shared module-level <code>AsyncLocalStorage</code> scope automatically entered by <code>interact()</code>, <code>execute()</code>, <code>agent.run()</code>, and <code>McpServer.handle()</code>. Propagates cooperative <code>AbortSignal</code> (plus deadline <code>expiresAt</code>) and read-only transient <code>locals</code> (untyped <code>Record&lt;string, unknown&gt;</code>, frozen <code>{}</code> outside a scope; never serialized, logged, or sent to models).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Example — Reading getLocals() &amp; getSignal()</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { getLocals, getSignal, runWithScope } from '@djinn-ai/core';

// Entered automatically at the edge:
await agent.run({ input: 'show my orders', timeoutMs: 15_000, locals: { userId: req.user.id } });

// Read anywhere inside a Step, SubStep, CodeTool, or Dispatcher.resolve():
const { userId } = getLocals(); // frozen {} outside a scope
const signal = getSignal();     // combined caller + parent + timeout AbortSignal</code></pre>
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
Step.wait(opts: { resume: string; instructions: string; output?: Json; result?: Json; sensitive?: false } | { resume: string; sensitive: true; instructions?: string; escapeOn?: { keywords?: readonly string[]; patterns?: readonly string[] }; output?: Json; result?: Json });</code></pre>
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
      <a class="cls-link" href="#cls-RamStoreAdapter">RamStoreAdapter</a>
      <a class="cls-link" href="#cls-FileStoreAdapter">FileStoreAdapter</a>
      <a class="cls-link" href="#cls-RedisStoreAdapter">RedisStoreAdapter</a>
      <a class="cls-link" href="#cls-MemoirStoreAdapter">MemoirStoreAdapter</a>
      <a class="cls-link" href="#cls-PostgresStoreAdapter">PostgresStoreAdapter</a>
      <a class="cls-link" href="#cls-MysqlStoreAdapter">MysqlStoreAdapter</a>
    </div>
  </div>

  <div class="class-block" id="cls-RamStoreAdapter">
    <h3><code>RamStoreAdapter</code></h3>
    <p>In-memory <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a> storing isolated deep-cloned JSON snapshots in RAM. Default adapter when <code>store</code> is omitted on <code>DjinnEngine</code>, <code>FlowStore</code>, <code>AgentStore</code>, <code>MemoryStore</code>, <code>InteractionStore</code>, and ephemeral <code>StatelessAgent</code> runs (never silently writes files on disk). For durable/distributed adapters, see <a href="#pkg-adapters"><code>@djinn-ai/adapters</code></a>.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — RamStoreAdapter</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class RamStoreAdapter extends StoreAdapter {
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
  constructor(adapter?: StoreAdapter); // defaults to new RamStoreAdapter()
  exclusive&lt;T&gt;(id: string, operation: () =&gt; Promise&lt;T&gt;): Promise&lt;T&gt;;
  load(id: string): Promise&lt;FlowSession | null&gt;;
  save(session: FlowSession): Promise&lt;void&gt;;
  delete(id: string): Promise&lt;void&gt;;
}</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-MemoryStore">
    <h3><code>MemoryStore</code></h3>
    <p>ID-bound, tagged key-value memory store wrapping any <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a> (RAM, File, Redis, Memoir, PostgreSQL, or MySQL). Every read and write is scoped to an explicit <code>id</code>, supporting lookup by <code>id</code>, by <code>tag</code>, by <code>key</code>, case-insensitive term search through values, and <code>snapshot()</code> for bootstrapping <code>State</code> in <code>DjinnLlm</code> / <code>DjinnDecision</code>.</p>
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

// Expose MemoryStore to any Agent via @djinn-ai/models:
import { memoryTools } from '@djinn-ai/models';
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

  <!-- ============================ djinn-models =========================== -->
  <h2 id="pkg-models">djinn-models <span class="badge badge-llm">@djinn-ai/models</span> <span class="badge badge-llm">core + ajv</span></h2>
  <p>Provider-neutral LLM (<code>OpenAIModel</code>, <code>GeminiModel</code>, <code>AnthropicModel</code>) and Decision (<code>TypesafeDecisionModel</code>, <code>GeminiDecisionModel</code>) models, plus universal tooling (<code>BaseTool</code>, <code>ToolProvider</code>, <code>CodeTool</code>, <code>LocalTool</code>, <code>Dispatcher</code>, <code>memoryTools</code>, <code>Toolbox</code>).</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/models"></div></div>

  <div class="class-block" id="cls-LlmModel">
    <h3><code>LlmModel</code> — <code id="cls-OpenAIModel">OpenAIModel</code>, <code id="cls-GeminiModel">GeminiModel</code>, <code id="cls-AnthropicModel">AnthropicModel</code></h3>
    <p>Provider-specific LLM clients sharing one constructor (<code>LlmModelOptions</code>), per-instance rate limiting, Ajv schema validation, automatic SSE streaming, <code>ModelUsage</code> telemetry, and opt-in parallel tool calls (<code>allowParallelTools: true</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — LlmModel &amp; concrete providers</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">interface LlmModelOptions {
  model: string;
  baseURL?: string;
  apiKey?: string;
  headers?: Record&lt;string, string&gt;;
  timeoutMs?: number;
  maxInputBytes?: number;
  maxOutputTokens?: number;
  rateLimit?: { requestsPerMinute?: number; maxConcurrent?: number; cooldownMs?: number; maxWaitMs?: number } | false;
  fetch?: typeof globalThis.fetch;
}

new OpenAIModel(options);    // Chat Completions API (OpenAI &amp; compatible endpoints)
new GeminiModel(options);    // Google Gemini generateContent / streamGenerateContent
new AnthropicModel(options); // Anthropic Claude Messages API (/v1/messages, promptCache: true)

// Shared methods on every LlmModel:
model.respond(instructions, input, schema?): Promise&lt;ModelResponse&lt;T&gt;&gt;;
model.respondStream(instructions, input, onDelta): Promise&lt;ModelResponse&lt;string&gt;&gt;;
model.act({ instructions, input, toolbox, messages?, requireTool?, allowParallelTools?, onDelta? }): Promise&lt;ModelResponse&lt;ActResult&gt;&gt;;
model.eval(criteria, input): Promise&lt;ModelResponse&lt;EvalResult&gt;&gt;;
model.rate(criteria, input, interval?): Promise&lt;ModelResponse&lt;RateResult&gt;&gt;;
model.on(type, handler): () =&gt; void;</code></pre>
    </div>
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

  <div class="class-block" id="cls-CodeTool">
    <h3><code>CodeTool</code>, <code id="cls-LocalTool">LocalTool</code> &amp; <code id="cls-Toolbox">Toolbox</code></h3>
    <p><code>CodeTool</code> and <code>LocalTool</code> extend <code>BaseTool</code>; <code>Mcp</code> (from <code>@djinn-ai/mcp</code>) extends <code>ToolProvider</code>. <code>Toolbox</code> composes any mix of <code>BaseTool | ToolProvider</code> and is the sole allowlist/denylist scope manager.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — CodeTool, LocalTool &amp; Toolbox</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">new CodeTool({
  name: string,
  description: string,
  inputSchema?: ToolInputSchema,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean },
  handler?: (args: Record&lt;string, Json&gt;, ctx: { signal: AbortSignal }) =&gt; Json | Promise&lt;Json&gt;,
  suspend?: boolean, // true =&gt; handler optional; suspends Agent turn
  async?: boolean,   // true =&gt; detaches execution, returns { status: 'dispatched', jobId }, requires onComplete
  onComplete?: (result: ToolCallResult, ctx: { jobId: string; args: Record&lt;string, Json&gt; }) =&gt; void | Promise&lt;void&gt;,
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
  async?: boolean,
  onComplete?: (result: ToolCallResult, ctx: { jobId: string; args: Record&lt;string, Json&gt; }) =&gt; void | Promise&lt;void&gt;,
  timeoutMs?: number,
  maxOutputBytes?: number,
});

class Toolbox {
  constructor(entries?: (BaseTool | ToolProvider)[]);
  register(entry: BaseTool | ToolProvider): this;
  enable(names: readonly string[]): Toolbox;  // immutable allowlist view
  disable(names: readonly string[]): Toolbox; // immutable denylist view
  list(): ToolDescription[];
  describe(name: string): ToolDescription;
  drain(): Promise&lt;void&gt;;
  call(name: string, args?: Record&lt;string, Json&gt;, opts?: { signal?: AbortSignal; locals?: Record&lt;string, unknown&gt; }): Promise&lt;ToolCallResult&gt;;
}</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-Dispatcher">
    <h3><code>Dispatcher</code> &amp; <code id="cls-DispatcherTool">DispatcherTool</code></h3>
    <p>Secret-blind, template-driven HTTP tools built into <code>@djinn-ai/models</code>. <code>Dispatcher</code> owns <code>baseURL</code>, default headers, static <code>vault</code> secrets, <a href="#cls-MemoryStore"><code>MemoryStore</code></a> bindings, redirect blocking, and recursive <code>redactKeys</code>. <code>DispatcherTool extends CodeTool</code> composes directly into any <a href="#cls-Toolbox"><code>Toolbox</code></a>; the LLM only sees <code>name</code>, <code>description</code>, and <code>inputSchema</code>.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Example — Secret-Blind HTTP Tools in a Standard Toolbox</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { MemoryStore, RamStoreAdapter } from '@djinn-ai/core';
import { Dispatcher, DispatcherTool, Toolbox } from '@djinn-ai/models';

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
  </div>

  <!-- ============================ djinn-flows ============================ -->
  <h2 id="pkg-flows">djinn-flows <span class="badge badge-decision">@djinn-ai/flows</span> <span class="badge badge-decision">subpaths</span></h2>
  <p>Transactional flow runtimes built on <code>@djinn-ai/core</code> + <code>@djinn-ai/models</code> via two isolated subpath exports: <code>@djinn-ai/flows/llm</code> and <code>@djinn-ai/flows/decision</code>.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/flows"></div></div>

  <div class="class-block" id="cls-DjinnLlm">
    <h3><code>DjinnLlm&lt;Schema&gt;</code> <span class="badge badge-llm">@djinn-ai/flows/llm</span></h3>
    <p>LLM-powered flow runtime built on <a href="#cls-DjinnEngine"><code>DjinnEngine</code></a>. Extracts transient user intent before selecting permitted flows and injects <code>ctx.model</code> into every step and substep.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — DjinnLlm</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { DjinnLlm } from '@djinn-ai/flows/llm';

class DjinnLlm&lt;Schema = StateData&gt; {
  constructor(options: {
    model: LlmModel;
    flows: Flow&lt;Schema&gt;[];
    store?: FlowStore; // defaults to new FlowStore(new RamStoreAdapter())
    state?: State&lt;Schema&gt;;
    interactions?: InteractionStore;
    logger?: Logger | LogHandler;
    stream?: EventStream;
    timeoutMs?: number;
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

  <div class="class-block" id="cls-DjinnDecision">
    <h3><code>DjinnDecision&lt;Schema&gt;</code> <span class="badge badge-decision">@djinn-ai/flows/decision</span></h3>
    <p>Drop-in deterministic alternative to <a href="#cls-DjinnLlm"><code>DjinnLlm</code></a> sharing the exact same constructor shape, <code>Flow</code>/<code>Step</code>/<code>State</code>/<code>FlowStore</code> contracts, and methods. Injects <code>ctx.decision</code> into steps and validates that routed flows are permitted.</p>
  </div>

  <!-- ============================ djinn-agent ============================ -->
  <h2 id="pkg-agent">djinn-agent <span class="badge badge-agent">@djinn-ai/agent</span> <span class="badge badge-agent">core + models</span></h2>
  <p>Bounded, suspendable multi-turn tool-calling agent runtime, opt-in parallel read-only tool batches, and multi-agent orchestration (handoffs + sorties).</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/models @djinn-ai/agent"></div></div>

  <div class="class-block" id="cls-Agent">
    <h3><code>Agent</code> — <code id="cls-StatefulAgent">StatefulAgent</code> &amp; <code id="cls-StatelessAgent">StatelessAgent</code></h3>
    <p><code>new Agent(options)</code> returns a concurrency-safe, store-backed <code>StatefulAgent</code> by default (defaults to <code>new AgentStore(new RamStoreAdapter())</code>; isolates concurrent users per <code>sessionId</code>) or a truly ephemeral <code>StatelessAgent</code> when <code>stateless: true</code> (rejects <code>store</code>/<code>sessionId</code>, runs in ephemeral RAM, returns <code>history</code>). Set <code>allowParallelTools: true</code> to execute multi-tool batches concurrently via <code>Promise.all</code> <strong>only</strong> when every tool in the batch declares <code>annotations.readOnlyHint === true</code> and is non-suspending.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — Agent, StatefulAgent &amp; StatelessAgent</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">const stateful = new Agent({ id?, description?, model, toolbox, instructions, workers?, onComplete?, store?, interactions?, allowParallelTools?, logger?, timeoutMs?, maxInputBytes?, maxOutputTokens?, exposeToolSchemas?, preModel?, preToolUse?, postToolUse?, postModel?, streamWindowChars? }); // =&gt; StatefulAgent
const stateless = new Agent({ id?, description?, model, toolbox, instructions, stateless: true, workers?, onComplete?, allowParallelTools?, logger?, timeoutMs?, maxInputBytes?, maxOutputTokens?, preModel?, preToolUse?, postToolUse?, postModel? }); // =&gt; StatelessAgent

// Built-in suspendable tools (Toolbox instance):
Agent.defaultTools;                          // clarify + confirm
Agent.defaultTools.disable(['confirm']);     // clarify only

// Run &amp; lifecycle:
const res = await stateful.run({ input, sessionId?, signal?, timeoutMs?, maxInputBytes?, maxOutputTokens?, locals?, maxTurns?, onEvent?, onTurnEnd?, preModel?, preToolUse?, postToolUse?, postModel? });
await stateful.deleteSession(res.value.sessionId); // lock-safe store deletion
await stateful.drain();                            // drains in-flight async: true tools
await stateless.run({ input, history?, signal?, timeoutMs?, maxInputBytes?, maxOutputTokens?, locals?, onTurnEnd? });
agent.on(type, handler);</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-AgentManager">
    <h3><code>AgentManager</code> (Handoffs &amp; Worker Sorties)</h3>
    <p>Coordinates sequential conversational <strong>handoffs</strong> across <code>StatefulAgent</code> instances (unique <code>id</code> + shared <code>StoreAdapter</code>) on a single audited <code>sessionId</code>, and manages parallel/detached <strong>sorties</strong> whenever a managed agent with <code>workers</code> (<code>StatelessAgent[]</code>, each with <code>id</code>, <code>description</code>, and <code>onComplete</code>) returns a <code>sortie</code> call from a turn.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — AgentManager with Handoffs &amp; Worker Sorties</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">const pricing = new Agent({ id: 'pricing', description: 'Calculates SKU price', stateless: true, model, toolbox, instructions, onComplete: res =&gt; {} });
const coordinator = new Agent({ id: 'coordinator', model, toolbox, instructions, workers: [pricing] });

const manager = new AgentManager({
  agents: [coordinator, billing],
  initial: 'coordinator',
  handoffs: { coordinator: ['billing'], billing: ['coordinator'] },
  signal: appShutdown.signal, // optional lifecycle signal for wait: false workers
  store, interactions?, maxHandoffs?, timeoutMs?, maxInputBytes?, maxOutputTokens?, logger?,
});
const res = await manager.run({ input, sessionId?, signal?, timeoutMs?, maxInputBytes?, maxOutputTokens?, locals?, onEvent? });
await manager.drain();
await manager.deleteSession(sessionId);</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-AgentStore">
    <h3><code>AgentStore</code></h3>
    <p>Domain store wrapping any <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a> and validating persisted <code>AgentSession</code> snapshots (<code>version</code>, <code>id</code>, <code>history</code>, <code>updatedAt</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — AgentStore</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">class AgentStore {
  readonly adapter: StoreAdapter;
  constructor(adapter?: StoreAdapter); // defaults to new RamStoreAdapter()
  exclusive&lt;T&gt;(id: string, operation: () =&gt; Promise&lt;T&gt;): Promise&lt;T&gt;;
  load(id: string): Promise&lt;AgentSession | null&gt;;
  save(session: AgentSession): Promise&lt;void&gt;;
  delete(id: string): Promise&lt;void&gt;;
}</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-mcp ============================== -->
  <h2 id="pkg-mcp">djinn-mcp <span class="badge badge-agent">@djinn-ai/mcp</span> <span class="badge badge-agent">core + models</span></h2>
  <p>Unified Streamable HTTP / JSON-RPC 2.0 MCP client (<code>Mcp</code>, <code>Tool</code>, OAuth 2.1 helpers) and framework-agnostic MCP server (<code>McpServer</code>).</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/models @djinn-ai/mcp"></div></div>

  <div class="class-block" id="cls-Mcp">
    <h3><code>Mcp</code> (Client) &amp; OAuth 2.1 Helpers</h3>
    <p><code>Mcp.provide()</code> discovers tools once from a remote Streamable HTTP MCP server into inner <code>Tool</code> instances (extending <code>ToolProvider</code> / <code>BaseTool</code> so it plugs straight into any <a href="#cls-Toolbox"><code>Toolbox</code></a>). Includes zero-dep OAuth 2.1 helpers (<code>discoverMcpOAuth</code>, <code>registerMcpOAuthClient</code>, <code>createMcpAuthUrl</code>, <code>exchangeMcpOAuthCode</code>, <code>refreshMcpOAuthToken</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — Mcp.provide()</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { Mcp } from '@djinn-ai/mcp';

const mcp = await Mcp.provide({
  url: 'https://mcp.example.com/mcp',
  apiKey?: string | (() =&gt; string | Promise&lt;string&gt;), // static key or rotating OAuth token getter
  headers?: Record&lt;string, string&gt;,
  prefix?: string,
  timeoutMs?: number,
});
await mcp.close();</code></pre>
    </div>
  </div>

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
  oauth: { // optional RFC 9728 metadata (requires authorize)
    resource: 'https://mcp.myapp.com/mcp',
    authorizationServers: ['https://auth.myapp.com'],
    scopesSupported: ['read', 'write'],
  },
  authorize: async (req, toolbox) =&gt; {
    const claims = await verifyJwt(req.headers['authorization']);
    if (!claims) return false;
    return {
      allow: true,
      locals: { userId: claims.sub },
      toolbox: claims.role === 'admin' ? toolbox : toolbox.disable(['delete_invoice']),
    };
  },
});

// Mount anywhere:
app.get('/.well-known/oauth-protected-resource', mcpServer.oauthMetadataMiddleware());
app.all('/mcp', mcpServer.middleware());         // Express / Connect / Polka
http.createServer(mcpServer.nodeHandler());      // node:http
const res = await mcpServer.handle(httpRequest); // Fastify / Koa / Hono / custom</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-adapters ========================= -->
  <h2 id="pkg-adapters">djinn-adapters <span class="badge badge-core">@djinn-ai/adapters</span> <span class="badge badge-core">subpaths</span></h2>
  <p>Swappable <a href="#cls-StoreAdapter"><code>StoreAdapter</code></a> backends exposed as isolated subpath exports with optional peer dependencies and zero dependency bleed. Every adapter passes the shared conformance suite (<code>FlowStore</code>, <code>AgentStore</code>, <code>MemoryStore</code>, <code>InteractionStore</code>).</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/adapters"></div></div>

  <div class="class-block" id="cls-FileStoreAdapter">
    <h3><code>FileStoreAdapter</code> <span class="badge badge-core">@djinn-ai/adapters/file</span></h3>
    <p>Single-process atomic JSON file persistence on disk (zero extra dependencies).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — FileStoreAdapter</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { FileStoreAdapter } from '@djinn-ai/adapters/file';
const adapter = new FileStoreAdapter('./.djinn/sessions');</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-RedisStoreAdapter">
    <h3><code>RedisStoreAdapter</code> <span class="badge badge-core">@djinn-ai/adapters/redis</span></h3>
    <p>Zero-dependency distributed Redis adapter with native RESP2 TCP/TLS client (<code>RespRedisClient</code>), <code>SET NX PX</code> locks, lease renewal, and atomic Lua compare-and-delete release.</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — RedisStoreAdapter</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { RedisStoreAdapter } from '@djinn-ai/adapters/redis';
const adapter = new RedisStoreAdapter({
  host: process.env.REDIS_HOST,
  password: process.env.REDIS_PASSWORD,
  keyPrefix: 'myapp',
});</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-MemoirStoreAdapter">
    <h3><code>MemoirStoreAdapter</code> <span class="badge badge-core">@djinn-ai/adapters/memoir</span></h3>
    <p>Native Memoir MCP backend using <code>freeform: true</code> namespaces, verbatim full-replace <code>memoir_upsert</code>, and TTL lease locks (optional peer <code>@djinn-ai/mcp</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — MemoirStoreAdapter</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { MemoirStoreAdapter } from '@djinn-ai/adapters/memoir';
const adapter = await MemoirStoreAdapter.connect({
  url: 'http://127.0.0.1:3100/mcp',
  apiKey: process.env.MEMOIR_API_KEY!,
  namespace: 'djinn',
});
// await adapter.close();</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-PostgresStoreAdapter">
    <h3><code>PostgresStoreAdapter</code> <span class="badge badge-core">@djinn-ai/adapters/postgres</span></h3>
    <p>PostgreSQL <code>JSONB</code> store using session-level <code>pg_advisory_lock</code> with <code>AsyncLocalStorage</code> checked-out client reuse so nested locks never starve a bounded pool (optional peer <code>pg</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — PostgresStoreAdapter</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { Pool } from 'pg';
import { PostgresStoreAdapter } from '@djinn-ai/adapters/postgres';
const adapter = new PostgresStoreAdapter({ pool: new Pool(), tableName: 'djinn_store' });</code></pre>
    </div>
  </div>

  <div class="class-block" id="cls-MysqlStoreAdapter">
    <h3><code>MysqlStoreAdapter</code> <span class="badge badge-core">@djinn-ai/adapters/mysql</span></h3>
    <p>MySQL 8.0+ <code>JSON</code> store using 64-char SHA-256 <code>GET_LOCK</code>/<code>RELEASE_LOCK</code> with <code>AsyncLocalStorage</code> connection reuse for nested locks (optional peer <code>mysql2</code>).</p>
    <div class="code-wrap">
      <div class="code-header"><span>Stub — MysqlStoreAdapter</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import mysql from 'mysql2/promise';
import { MysqlStoreAdapter } from '@djinn-ai/adapters/mysql';
const adapter = new MysqlStoreAdapter({ pool: mysql.createPool(process.env.MYSQL_URL!), tableName: 'djinn_store' });</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-skills =========================== -->
  <h2 id="pkg-skills">djinn-skills <span class="badge badge-llm">@djinn-ai/skills</span> <span class="badge badge-llm">dev CLI</span></h2>
  <p>Standalone dev-time CLI that compiles any Djinn <a href="#cls-Toolbox"><code>Toolbox</code></a> into a progressive-disclosure <code>SKILL.md</code> + single-file executable Node 20+ CLI (<code>.mjs</code>) and optional Bun binary (<code>--compile</code>) — keeping <code>esbuild</code> completely out of the 6 core runtime packages.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="-D @djinn-ai/skills"></div></div>

  <div class="class-block" id="cls-compileSkill">
    <h3><code>djinn-skills</code> CLI &amp; <code>compileSkill()</code></h3>
    <p>Intended for <strong>trusted local and coding agents</strong> (Claude Code, Cursor, Codex, Antigravity) so teams maintain one <code>Toolbox</code> source of truth across in-process <code>Agent</code>s, HTTP <code>McpServer</code>s, and local agent skills.</p>
    <div class="code-wrap">
      <div class="code-header"><span>CLI &amp; Programmatic Usage</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">// CLI:
// npx @djinn-ai/skills ./src/toolbox.ts --out ./.agents/skills/my-skill [--compile]

import { compileSkill } from '@djinn-ai/skills';
const result = await compileSkill({
  entry: './src/toolbox.ts',
  outDir: './.agents/skills/my-skill',
  name: 'my-skill',
});</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-otel ============================= -->
  <h2 id="pkg-otel">djinn-otel <span class="badge badge-core">@djinn-ai/otel</span> <span class="badge badge-core">optional @opentelemetry/api</span></h2>
  <p>Subscribes to any Djinn runtime's <a href="#cls-EventStream"><code>EventStream</code></a> (<code>DjinnLlm</code>, <code>DjinnDecision</code>, <code>Agent</code>, <code>AgentManager</code>, or <code>LlmModel</code>) and emits nested OpenTelemetry spans with GenAI semantic attributes (<code>gen_ai.request.model</code>, <code>gen_ai.usage.*</code>) without adding OTel dependencies to <code>@djinn-ai/core</code>.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/otel @opentelemetry/api"></div></div>

  <div class="class-block" id="cls-attachOtel">
    <h3><code>attachOtel()</code></h3>
    <div class="code-wrap">
      <div class="code-header"><span>Example — Tracing an Agent or Flow Runtime</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { trace } from '@opentelemetry/api';
import { attachOtel } from '@djinn-ai/otel';

const detach = attachOtel(agent, {
  tracer: trace.getTracer('my-service'),
  spanPrefix: 'djinn',     // default
  recordInputs: false,     // opt-in; never records secrets by default
});
// ... run agent / flow ...
detach();</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-client =========================== -->
  <h2 id="pkg-client">djinn-client <span class="badge badge-decision">@djinn-ai/client</span> <span class="badge badge-decision">0 deps + /react</span></h2>
  <p>Zero-dependency browser/edge SSE client (<code>DjinnClient</code>) and optional React hooks subpath (<code>@djinn-ai/client/react</code>: <code>useDjinn</code>, <code>useDjinnAgent</code>) designed for <code>djinn.middleware()</code>, <code>agent.middleware()</code>, and <code>manager.middleware()</code> (which automatically stream SSE frames when <code>Accept: text/event-stream</code> is sent).</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/client"></div></div>

  <div class="class-block" id="cls-DjinnClient">
    <h3><code>DjinnClient</code> &amp; React Hooks (<code>@djinn-ai/client/react</code>)</h3>
    <div class="code-wrap">
      <div class="code-header"><span>Example — Streaming SSE from Agent Middleware</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { DjinnClient } from '@djinn-ai/client';

const client = new DjinnClient({ url: '/api/agent', stream: true });
const result = await client.send('What is the weather in Tokyo?', {
  onDelta: text =&gt; process.stdout.write(text),
  onEvent: event =&gt; console.log(event.type),
});
// client.sessionId &amp; client.token are captured automatically for the next turn.

// React hooks:
import { useDjinn, useDjinnAgent } from '@djinn-ai/client/react';</code></pre>
    </div>
  </div>

  <!-- ============================ djinn-evals ============================ -->
  <h2 id="pkg-evals">djinn-evals <span class="badge badge-agent">@djinn-ai/evals</span> <span class="badge badge-agent">core + models</span></h2>
  <p>Lightweight evaluation harness for Djinn flows and agents: deterministic assertions (<code>expectedFlow</code>, <code>expectedTools</code>, <code>expectedStatus</code>, <code>assert</code>), LLM-as-a-judge rubrics (<code>judgeModel</code> via <code>model.eval()</code>), baseline regression diffing (<code>compareBaseline</code>), and the <code>djinn-evals</code> CLI.</p>
  <div class="pkg-install"><div class="install-slot" data-pkg="-D @djinn-ai/evals"></div></div>

  <div class="class-block" id="cls-runEval">
    <h3><code>runEval()</code>, <code>compareBaseline()</code> &amp; <code>djinn-evals</code> CLI</h3>
    <div class="code-wrap">
      <div class="code-header"><span>Example — Programmatic &amp; CLI Evaluation</span><button class="copy-btn">Copy</button></div>
      <pre><code class="lang-ts">import { runEval, compareBaseline, formatEvalTable } from '@djinn-ai/evals';

const report = await runEval({
  name: 'support-suite',
  target: agent,
  judgeModel: model,
  cases: [
    { id: 'refund', input: 'Check refund status for #42', expectedTools: ['lookup_order'], rubric: 'Gives a clear, accurate status.' },
  ],
});
console.log(formatEvalTable(report));

// CLI:
// npx djinn-evals ./evals/suite.mjs --out ./latest.json --baseline ./baseline.json --fail-on-regression</code></pre>
    </div>
  </div>
</section>
`;
