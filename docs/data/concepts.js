window.DJINN_DOCS = window.DJINN_DOCS || {};

window.DJINN_DOCS.concepts = `
<section id="concepts">
  <h1>Main Concepts</h1>
  <p class="lead">
    Every package in Djinn is built around six core invariants that keep AI-connected backends predictable, debuggable, and safe under failure.
  </p>

  <h2>1. Durable State Machines &amp; Frames</h2>
  <p>
    A <code>FlowSession</code> holds an active <code>Frame</code> (the currently running flow, its current step position, and its execution history), a <code>suspended</code> stack (for interruptions and delegations), and an <code>archive</code> of completed or terminated frames.
  </p>
  <ul>
    <li>Every session operation is serialized via <code>StoreAdapter.exclusive(sessionId, fn)</code>.</li>
    <li>Step execution and <code>onUndo</code> compensation are checkpointed to disk/storage <em>before and after</em> side effects run.</li>
    <li><code>FileStoreAdapter</code> (atomic JSON files), <code>MemoryStoreAdapter</code> (in-memory isolated snapshots), and <code>RedisStoreAdapter</code> (<code>@djinn-ai/store-redis</code>, distributed <code>SET NX PX</code> locks with Lua renewal/release) all plug into both <code>FlowStore</code> and <code>AgentStore</code>, with lock-safe <code>deleteSession()</code> cleanup. Custom backends implement the 4-method schema-agnostic <code>StoreAdapter</code> abstract class (<code>exclusive</code>, <code>load</code>, <code>save</code>, <code>delete</code>).</li>
  </ul>

  <h2>2. Typed JSON-Only State (<code>State&lt;Schema&gt;</code>)</h2>
  <p>
    Session state is managed through <code>State&lt;Schema&gt;</code>. At runtime, it rejects non-JSON values (functions, <code>Date</code>, <code>NaN</code>, cycles, prototype-polluting keys), defensively clones reads and writes, and throws if mutated after a step invocation closes.
  </p>
  <p>
    At compile time, you can pass any plain TypeScript interface (e.g. <code>State&lt;OrderState&gt;</code>) for strict key/value autocomplete and checking — or omit the type argument for dynamic <code>Record&lt;string, Json&gt;</code> state.
  </p>

  <h2>3. Opaque Continuation Tokens &amp; Explicit Recovery</h2>
  <ul>
    <li>Each accepted <code>interact()</code> returns a random opaque continuation token (<code>sessionId.secret</code>). Only its <strong>SHA-256 hash</strong> is persisted.</li>
    <li>The token is durably consumed <em>before</em> any model call or step runs, and rotated on completion.</li>
    <li><strong>Zero silent retries:</strong> Uncaught exceptions freeze the session in <code>failed</code> (<code>409 RECOVERY_REQUIRED</code>) so an operator or trusted job can reconcile side effects and call <code>recover()</code> or <code>rollback()</code>.</li>
    <li>Clean business failures use <code>return Flow.fail()</code>, which automatically runs reverse <code>onUndo</code> compensation and returns a healthy session with a fresh token.</li>
    <li><strong>Sensitive input protection:</strong> Use <code>Step.wait({ resume, sensitive: true })</code> to collect passwords, OTPs, or PII — the next turn bypasses the model router completely and stores <code>'[redacted]'</code> in persisted snapshots and conversation memory while delivering the live value in memory to <code>resume</code>.</li>
  </ul>

  <h2>4. Flow &amp; Step Delegation</h2>
  <p>
    <code>Flow.delegate({ flow?, step?, next, input? })</code> suspends the current frame at <code>next</code> (up to depth 16), pushes an isolated child frame, runs it across as many turns as needed, and automatically resumes <code>next</code> with the child's <code>result</code> (skipping <code>onResume</code>). Helper flows set <code>routable: false</code> so top-level routing never enters them directly.
  </p>

  <h2>5. Zero-Ceremony Event Streaming (<code>.on()</code>)</h2>
  <p>
    Register listeners once via <code>.on(event, handler)</code> on <code>DjinnLlm</code>, <code>DjinnDecision</code>, <code>LlmModel</code>, or <code>Agent</code> — then call <code>interact()</code>, <code>execute()</code>, <code>run()</code>, and <code>respond()</code> normally:
  </p>
  <ul>
    <li><strong>Smart SSE gating:</strong> Plain JSON HTTP requests are used by default. <code>LlmModel.respond()</code> and <code>LlmModel.act()</code> automatically upgrade to real SSE token streaming <em>only</em> when a <code>'text.delta'</code> or <code>'*'</code> listener (or per-call <code>onEvent</code>) is attached.</li>
    <li><strong>Isolated per-request HTTP SSE:</strong> Passing <code>onEvent</code> to <code>interact({ input, token, onEvent })</code> scopes events via <code>AsyncLocalStorage</code> so concurrent HTTP requests never mix.</li>
    <li><strong>Token &amp; latency telemetry:</strong> Every provider call (<code>respond</code>, <code>act</code>, <code>select</code>, <code>intent</code>, <code>eval</code>, <code>rate</code>) emits <code>model.usage</code> events on <code>EventStream</code> and surfaces structured <code>ModelUsage</code> on response/agent results.</li>
    <li><strong>Fault isolation:</strong> Throwing listeners are caught and ignored so a disconnected client socket can never corrupt a committed step or token rotation.</li>
  </ul>

  <h2>6. Bounded Agents &amp; Least-Privilege Tooling</h2>
  <p>
    <code>Agent</code> runs a bounded <code>model.act()</code> &rarr; <code>toolbox.call()</code> loop capped by <code>maxTurns</code> (default <code>6</code>), <code>maxToolResultBytes</code> (default <code>24 KiB</code> UTF-8 safe truncation in model <code>toolHistory</code> while keeping full raw results in <code>trace</code>), and cooperative <code>AbortSignal</code>. Individual <code>CodeTool</code> / <code>LocalTool</code> instances and provisioned <code>Mcp</code> servers register into a <code>Toolbox</code>, which provides immutable <code>.enable()</code> (allowlist) and <code>.disable()</code> (denylist) scoping.
  </p>
</section>
`;
