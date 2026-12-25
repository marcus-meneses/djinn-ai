window.DJINN_DOCS = window.DJINN_DOCS || {};

window.DJINN_DOCS.concepts = `
<section id="concepts">
  <h1>Main Concepts</h1>
  <p class="lead">
    Djinn is built around five core runtime concepts. Each section below explains how the abstraction works, shows a bare-bones snippet, and provides the TypeScript stubs for the classes and structures used to instantiate it.
  </p>

  <!-- ===================================================================== -->
  <h2 id="concept-state-machine">State Machine</h2>
  <p>
    At the heart of Djinn is <a href="#cls-DjinnEngine"><code>DjinnEngine</code></a> in <a href="#pkg-core"><code>@djinn-ai/core</code></a>—a durable, transactional state machine with zero runtime dependencies.
    Every user session is persisted as a <a href="#cls-FlowStore"><code>FlowSession</code></a> containing an active <code>Frame</code> (the running flow, current step position, and execution history), a <code>suspended</code> stack (for interruptions and delegations), an <code>archive</code> of finished frames, a typed <a href="#cls-State"><code>State</code></a>, and a SHA-256 hash of the current continuation token.
  </p>
  <p>
    When <code>interact()</code> runs, the engine acquires an exclusive per-session lock via <a href="#cls-StoreAdapter"><code>StoreAdapter.exclusive()</code></a>, durably consumes the incoming token <em>before</em> any work runs, asks its <code>RuntimeAdapter</code> which flow to enter or continue, checkpoints each step before and after side effects, and rotates the token on completion. Uncaught failures freeze the session in <code>failed</code> so an operator can explicitly call <code>recover()</code> or <code>rollback()</code>—nothing is silently retried.
  </p>

  <div class="code-wrap">
    <div class="code-header"><span>Bare-bones DjinnEngine state machine</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import {
  DjinnEngine,
  FlowStore,
  RamStoreAdapter,
  State,
  Step,
  Flow,
  type RuntimeAdapter,
} from '@djinn-ai/core';

const flow: Flow = {
  id: 'ping',
  description: 'Reply pong',
  initial: 'reply',
  steps: {
    reply: {
      onExecute: () => Flow.complete({ output: 'pong' }),
    },
  },
};

const adapter: RuntimeAdapter = {
  select: async () => ({ type: 'flow', flow: 'ping' }),
  createStepExtras: () => ({}),
  createSubStepExtras: () => ({}),
};

const engine = new DjinnEngine(adapter, {
  flows: [flow],
  store: new FlowStore(new RamStoreAdapter()),
  state: new State({ visits: 0 }),
});

const result = await engine.interact({ input: 'ping' });</code></pre>
  </div>
  <div class="related-links">
    <span>Related classes:</span>
    <a class="cls-link" href="#cls-DjinnEngine">DjinnEngine</a>
    <a class="cls-link" href="#cls-Flow">Flow</a>
    <a class="cls-link" href="#cls-Step">Step</a>
    <a class="cls-link" href="#cls-State">State</a>
    <a class="cls-link" href="#cls-FlowStore">FlowStore</a>
    <a class="cls-link" href="#cls-RamStoreAdapter">RamStoreAdapter</a>
  </div>

  <h3>Structures Used to Instantiate the State Machine</h3>
  <div class="code-wrap">
    <div class="code-header"><span>Stubs — DjinnEngine, RuntimeAdapter, FlowStore &amp; State</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">// 1. Storage port &amp; domain store
abstract class StoreAdapter {
  abstract exclusive&lt;T&gt;(id: string, operation: () => Promise&lt;T&gt;): Promise&lt;T&gt;;
  abstract load(id: string): Promise&lt;Json | null&gt;;
  abstract save(id: string, record: Json): Promise&lt;void&gt;;
  abstract delete(id: string): Promise&lt;void&gt;;
}

class FlowStore {
  constructor(adapter?: StoreAdapter); // defaults to RamStoreAdapter
}

// 2. Typed JSON-only session state template
class State&lt;Schema = Record&lt;string, Json&gt;&gt; {
  constructor(initial?: Partial&lt;Schema&gt; | State&lt;Schema&gt;);
}

// 3. Adapter bridging DjinnEngine to a router (LLM, Decision API, or custom)
interface RuntimeAdapter&lt;StepExtras = {}, SubStepExtras = {}&gt; {
  select(context: RoutingSelectionInput): Promise&lt;RoutingDecision&gt;;
  createStepExtras(scope: AdapterScope): StepExtras;
  createSubStepExtras(scope: AdapterScope): SubStepExtras;
}

// 4. Engine constructor
class DjinnEngine&lt;StepExtras, SubStepExtras, Schema&gt; {
  constructor(
    adapter: RuntimeAdapter | RuntimeAdapterFactory,
    options: {
      flows: Flow[];
      store: FlowStore;
      state?: State&lt;Schema&gt;;
      logger?: Logger | LogHandler;
      stream?: EventStream;
      timeoutMs?: number;
    },
  );
}</code></pre>
  </div>
  <div class="related-links">
    <span>Jump to package docs:</span>
    <a class="cls-link" href="#cls-StoreAdapter">StoreAdapter</a>
    <a class="cls-link" href="#cls-FlowStore">FlowStore</a>
    <a class="cls-link" href="#cls-State">State</a>
    <a class="cls-link" href="#cls-DjinnEngine">DjinnEngine</a>
    <a class="cls-link" href="#cls-EventStream">EventStream</a>
  </div>

  <!-- ===================================================================== -->
  <h2 id="concept-llm-flows">LLM Flows</h2>
  <p>
    An <strong>LLM Flow</strong> (<a href="#cls-DjinnLlm"><code>DjinnLlm</code></a> in <a href="#pkg-flows"><code>@djinn-ai/flows/llm</code></a>) is a state machine whose routing decisions and in-step text/JSON generation are powered by an <a href="#cls-LlmModel"><code>LlmModel</code></a> (<a href="#cls-OpenAIModel"><code>OpenAIModel</code></a>, <a href="#cls-GeminiModel"><code>GeminiModel</code></a>, or <a href="#cls-AnthropicModel"><code>AnthropicModel</code></a> from <a href="#pkg-models"><code>@djinn-ai/models</code></a>).
    Before routing each turn, Djinn extracts a short transient user intent and asks the model to choose only among currently permitted flows—or <code>continue</code>, <code>no_match</code>, or <code>clarify</code>. The flows themselves still own every transition, checkpoint, and compensation.
  </p>

  <div class="code-wrap">
    <div class="code-header"><span>Bare-bones LLM Flow setup</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { OpenAIModel } from '@djinn-ai/models';
import { DjinnLlm, Flow, type StepContext } from '@djinn-ai/flows/llm';

const greetFlow: Flow = {
  id: 'greet',
  description: 'Greet the user warmly.',
  initial: 'say_hi',
  steps: {
    say_hi: {
      async onExecute(ctx: StepContext) {
        const res = await ctx.model.respond('Greet the user in one sentence.', ctx.input);
        return Flow.complete({ output: res.ok ? res.value : res.problem.message });
      },
    },
  },
};

const djinn = new DjinnLlm({
  model: new OpenAIModel({ model: 'gpt-4o-mini', apiKey: process.env.OPENAI_API_KEY! }),
  flows: [greetFlow],
  store: new FlowStore(new FileStoreAdapter('./.djinn')),
});

const turn = await djinn.interact({ input: 'Hello!' });</code></pre>
  </div>
  <div class="related-links">
    <span>Related classes:</span>
    <a class="cls-link" href="#cls-DjinnLlm">DjinnLlm</a>
    <a class="cls-link" href="#cls-OpenAIModel">OpenAIModel</a>
    <a class="cls-link" href="#cls-GeminiModel">GeminiModel</a>
    <a class="cls-link" href="#cls-AnthropicModel">AnthropicModel</a>
    <a class="cls-link" href="#cls-FlowStore">FlowStore</a>
    <a class="cls-link" href="#cls-FileStoreAdapter">FileStoreAdapter</a>
  </div>

  <h3>What are <code>Flow</code>, <code>Step</code>, and <code>SubStep</code>?</h3>
  <p>
    A <a href="#cls-Flow"><code>Flow</code></a> is a named graph of steps with an entry point (<code>initial</code>) and optional interruption policies.
    A <a href="#cls-Step"><code>Step</code></a> is one durable state in that graph: its <code>onExecute</code> runs work and returns a transition (<code>Step.next</code>, <code>Step.wait</code>, <code>Flow.complete</code>, <code>Flow.fail</code>, <code>Flow.delegate</code>, or <code>Flow.restart</code>), while optional <code>onUndo</code> compensates side effects if the flow fails or rolls back.
    A <a href="#cls-SubStep"><code>SubStep</code></a> is a local, non-persistent helper executed inside a single step via <code>ctx.runSubStep()</code>—great for reusable validation or model calls without adding state-machine transitions.
  </p>

  <div class="code-wrap">
    <div class="code-header"><span>Stubs — Flow, Step, SubStep &amp; DjinnLlm instantiation</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">// Flow definition (plain object or class implementing Flow)
interface Flow&lt;Schema = StateData&gt; {
  readonly id: string;
  readonly description: string;
  readonly initial: string;
  readonly steps: Record&lt;string, Step&lt;Schema&gt;&gt;;
  readonly routable?: boolean; // false hides from idle routing (still delegatable)
  readonly interrupts?: Record&lt;string, 'suspend' | 'compensate' | 'forbid'&gt;;
}

// Step class (or plain object)
abstract class Step&lt;Schema = StateData&gt; {
  readonly instructions?: string; // optional; prepended to ctx.model calls
  abstract onExecute(ctx: StepContext&lt;Schema&gt;): StepResult | Promise&lt;StepResult&gt;;
  onUndo?(ctx: StepContext&lt;Schema&gt;): void | Promise&lt;void&gt;;
  onResume?(ctx: ResumeContext&lt;Schema&gt;): ResumeResult | Promise&lt;ResumeResult&gt;;
  onClarify?(ctx: ClarifyContext&lt;Schema&gt;): ClarifyResult | Promise&lt;ClarifyResult&gt;;
  onReselect?(ctx: ReselectContext&lt;Schema&gt;): ReselectResult | Promise&lt;ReselectResult&gt;;
  onCancel?(ctx: CancelContext&lt;Schema&gt;): void | Promise&lt;void&gt;;
}

// SubStep class (local to one step invocation)
abstract class SubStep&lt;Input extends Json = Json, Result extends Json = Json&gt; {
  readonly instructions?: string;
  abstract run(ctx: SubStepContext&lt;Input&gt;): Result | Promise&lt;Result&gt;;
}

// Provider model + DjinnLlm runtime
const model = new GeminiModel({ model: 'models/gemini-2.5-flash', apiKey: '...' });
const djinn = new DjinnLlm&lt;MyState&gt;({
  model,                                        // OpenAIModel | GeminiModel | AnthropicModel
  flows: [myFlow],
  store: new FlowStore(new FileStoreAdapter()), // or RedisStoreAdapter / RamStoreAdapter
  state: new State&lt;MyState&gt;(),
});</code></pre>
  </div>
  <div class="related-links">
    <span>Jump to class docs:</span>
    <a class="cls-link" href="#cls-Flow">Flow</a>
    <a class="cls-link" href="#cls-Step">Step</a>
    <a class="cls-link" href="#cls-SubStep">SubStep</a>
    <a class="cls-link" href="#cls-DjinnLlm">DjinnLlm</a>
    <a class="cls-link" href="#cls-LlmModel">LlmModel</a>
  </div>

  <!-- ===================================================================== -->
  <h2 id="concept-decision-flows">Decision Flows</h2>
  <p>
    A <strong>Decision Flow</strong> (<a href="#cls-DjinnDecision"><code>DjinnDecision</code></a> in <a href="#pkg-flows"><code>@djinn-ai/flows/decision</code></a>) runs the exact same <a href="#cls-Flow"><code>Flow</code></a>, <a href="#cls-Step"><code>Step</code></a>, <a href="#cls-State"><code>State</code></a>, and <a href="#cls-FlowStore"><code>FlowStore</code></a> contract, but routes and evaluates using a dedicated <a href="#cls-DecisionModel"><code>DecisionModel</code></a> (<a href="#cls-TypesafeDecisionModel"><code>TypesafeDecisionModel</code></a> or <a href="#cls-GeminiDecisionModel"><code>GeminiDecisionModel</code></a> from <a href="#pkg-models"><code>@djinn-ai/models</code></a>) instead of generative LLM tool calling.
    Steps receive <code>ctx.decision</code> with deterministic classification primitives: <code>eval()</code>, <code>noul()</code> (boolean probability), <code>choice()</code> (multi-option), <code>score()</code> (rubric), and batch <code>respond()</code>.
  </p>

  <div class="code-wrap">
    <div class="code-header"><span>Bare-bones Decision Flow setup</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { FlowStore, RamStoreAdapter } from '@djinn-ai/core';
import { TypesafeDecisionModel } from '@djinn-ai/models';
import { DjinnDecision, Flow, type StepContext } from '@djinn-ai/flows/decision';

const triageFlow: Flow = {
  id: 'triage',
  description: 'Classify support ticket priority.',
  initial: 'classify',
  steps: {
    classify: {
      async onExecute(ctx: StepContext) {
        const pick = await ctx.decision.choice(
          ['low', 'high', 'urgent'],
          'Classify the ticket severity.',
          ctx.input,
        );
        return Flow.complete({ output: { priority: pick.value, probabilities: pick.probabilities } });
      },
    },
  },
};

const djinn = new DjinnDecision({
  model: new TypesafeDecisionModel({ model: 'decision-latest', apiKey: process.env.DECISION_API_KEY! }),
  flows: [triageFlow],
  store: new FlowStore(new RamStoreAdapter()),
});

const turn = await djinn.interact({ input: 'Production database is down!' });</code></pre>
  </div>
  <div class="related-links">
    <span>Related classes:</span>
    <a class="cls-link" href="#cls-DjinnDecision">DjinnDecision</a>
    <a class="cls-link" href="#cls-TypesafeDecisionModel">TypesafeDecisionModel</a>
    <a class="cls-link" href="#cls-GeminiDecisionModel">GeminiDecisionModel</a>
    <a class="cls-link" href="#cls-DecisionError">DecisionError</a>
  </div>

  <h3>Structures Used to Instantiate Decision Flows</h3>
  <div class="code-wrap">
    <div class="code-header"><span>Stubs — DecisionModel, DecisionAccess &amp; DjinnDecision</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">interface DecisionAccess {
  eval(criteria: string, state?: unknown): Promise&lt;DecisionNoulAnswer&gt;;
  noul(instructions: string, state?: unknown): Promise&lt;DecisionNoulAnswer&gt;;
  choice(options: string[], instructions: string, state?: unknown): Promise&lt;DecisionChoiceAnswer&gt;;
  score(rubric: Record&lt;string, string&gt;, instructions: string, state?: unknown): Promise&lt;DecisionScoreAnswer&gt;;
  respond(payload: { state: unknown; questions: Record&lt;string, DecisionQuestion&gt; }): Promise&lt;{
    answers: Record&lt;string, DecisionAnswer&gt;;
    usage?: ModelUsage;
  }&gt;;
}

const model = new GeminiDecisionModel({
  model: 'gemini-decisions',
  apiKey: process.env.GEMINI_API_KEY,
  rateLimit: { requestsPerMinute: 60 }, // optional
});

const djinn = new DjinnDecision&lt;MyState&gt;({
  model,                                        // TypesafeDecisionModel | GeminiDecisionModel
  flows: [triageFlow],
  store: new FlowStore(new FileStoreAdapter()), // or RedisStoreAdapter / RamStoreAdapter
  state: new State&lt;MyState&gt;(),
});</code></pre>
  </div>
  <div class="related-links">
    <span>Jump to package docs:</span>
    <a class="cls-link" href="#pkg-flows">djinn-flows</a>
    <a class="cls-link" href="#cls-DecisionModel">DecisionModel</a>
    <a class="cls-link" href="#cls-DjinnDecision">DjinnDecision</a>
  </div>

  <!-- ===================================================================== -->
  <h2 id="concept-agent">Agent</h2>
  <p>
    An <a href="#cls-Agent"><code>Agent</code></a> (<a href="#pkg-agent"><code>@djinn-ai/agent</code></a>) is a bounded multi-turn tool-calling loop (<code>model.act()</code> &rarr; <code>toolbox.call()</code>) that can run standalone or inside any flow step.
    It caps execution with <code>maxTurns</code>, truncates oversized tool outputs in model history via <code>maxToolResultBytes</code> while keeping raw outputs in <code>trace</code>, supports <strong>suspendable tools</strong> (including built-in <code>Agent.defaultTools</code>: <code>clarify</code> and <code>confirm</code>), and persists conversation/tool history via <a href="#cls-AgentStore"><code>AgentStore</code></a>.
  </p>

  <div class="code-wrap">
    <div class="code-header"><span>Bare-bones Agent setup</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { Agent, AgentStore } from '@djinn-ai/agent';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { CodeTool, OpenAIModel, Toolbox } from '@djinn-ai/models';

const addTool = new CodeTool({
  name: 'add',
  description: 'Add two numbers.',
  inputSchema: {
    type: 'object',
    properties: { a: { type: 'number' }, b: { type: 'number' } },
    required: ['a', 'b'],
    additionalProperties: false,
  },
  handler: ({ a, b }) =&gt; Number(a) + Number(b),
});

const toolbox = new Toolbox([addTool]);

const agent = new Agent({
  model: new OpenAIModel({ model: 'gpt-4o-mini', apiKey: process.env.OPENAI_API_KEY! }),
  toolbox,
  store: new AgentStore(new FileStoreAdapter('./.djinn-agent')),
  instructions: 'Use tools to solve math questions.',
  maxTurns: 6,
});

const result = await agent.run({ input: 'What is 19 + 23?' });</code></pre>
  </div>
  <div class="related-links">
    <span>Related classes:</span>
    <a class="cls-link" href="#cls-Agent">Agent</a>
    <a class="cls-link" href="#cls-StatefulAgent">StatefulAgent</a>
    <a class="cls-link" href="#cls-StatelessAgent">StatelessAgent</a>
    <a class="cls-link" href="#cls-AgentStore">AgentStore</a>
    <a class="cls-link" href="#cls-Toolbox">Toolbox</a>
    <a class="cls-link" href="#cls-CodeTool">CodeTool</a>
  </div>

  <h3>Structures Used to Instantiate an Agent</h3>
  <div class="code-wrap">
    <div class="code-header"><span>Stubs — Agent factory, Toolbox, AgentStore &amp; AgentResult</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">// Agent constructor factory:
// stateless: false (default) =&gt; StatefulAgent (store-backed, concurrent per sessionId, defaults to RamStoreAdapter)
// stateless: true            =&gt; StatelessAgent (ephemeral RAM per run, rejects store &amp; sessionId, returns history)
const agent = new Agent({
  id?: string,                                        // required &amp; unique in AgentManager
  description?: string,                               // short specialist description
  model: LlmModel,                                    // OpenAIModel | GeminiModel | AnthropicModel
  toolbox: Toolbox,                                   // CodeTool | LocalTool | Mcp | Tool
  instructions: string,
  stateless?: boolean,                                // default false
  store?: AgentStore,                                 // StatefulAgent only (defaults to RamStoreAdapter)
  defaultTools?: Toolbox,                             // defaults to Agent.defaultTools (clarify, confirm)
  maxTurns?: number,                                  // default 6
  maxToolResultBytes?: number,                        // default 24576
  maxInputBytes?: number,                             // optional pre-flight UTF-8 ceiling (413)
  maxOutputTokens?: number,                           // optional provider output token cap
  allowParallelTools?: boolean,                       // opt-in parallel readOnlyHint: true batches (default false)
});

type AgentResult =
  | { ok: true; status: 'completed'; value: { content: string; turns: number; trace: AgentTraceStep[]; history: AgentHistoryEntry[]; sessionId?: string; usage?: ModelUsage } }
  | { ok: true; status: 'suspended'; value: { tool: string; args: Record&lt;string, Json&gt;; turns: number; trace: AgentTraceStep[]; history: AgentHistoryEntry[]; sessionId?: string; usage?: ModelUsage } }
  | { ok: false; problem: InteractionProblem; turns: number; trace: AgentTraceStep[]; history: AgentHistoryEntry[]; sessionId?: string; usage?: ModelUsage };</code></pre>
  </div>
  <div class="related-links">
    <span>Jump to package docs:</span>
    <a class="cls-link" href="#pkg-agent">djinn-agent</a>
    <a class="cls-link" href="#cls-Toolbox">Toolbox</a>
    <a class="cls-link" href="#cls-Mcp">Mcp</a>
    <a class="cls-link" href="#cls-LocalTool">LocalTool</a>
  </div>

  <!-- ===================================================================== -->
  <h2 id="concept-mcp-server">MCP Server</h2>
  <p>
    <a href="#cls-McpServer"><code>McpServer</code></a> (<a href="#pkg-mcp"><code>@djinn-ai/mcp</code></a>) exposes any Djinn <a href="#cls-Toolbox"><code>Toolbox</code></a> as a standard Streamable HTTP / JSON-RPC 2.0 Model Context Protocol server.
    It handles <code>initialize</code>, <code>tools/list</code>, and <code>tools/call</code>, validates arguments via Ajv, forwards <code>AbortSignal</code> into tool handlers, and runs on Express/Connect/Polka (<code>middleware()</code>), raw <code>node:http</code> (<code>nodeHandler()</code>), or Fastify/Koa/Hono (<code>handle()</code>).
  </p>

  <div class="code-wrap">
    <div class="code-header"><span>Bare-bones MCP Server setup</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { createServer } from 'node:http';
import { CodeTool, Toolbox } from '@djinn-ai/models';
import { McpServer } from '@djinn-ai/mcp';

const pingTool = new CodeTool({
  name: 'ping',
  description: 'Return pong.',
  handler: () =&gt; ({ pong: true }),
});

const server = new McpServer({
  toolbox: new Toolbox([pingTool]),
  name: 'my-mcp-server',
  version: '1.0.0',
  cors: true,
});

createServer(server.nodeHandler()).listen(3001);</code></pre>
  </div>
  <div class="related-links">
    <span>Related classes:</span>
    <a class="cls-link" href="#cls-McpServer">McpServer</a>
    <a class="cls-link" href="#cls-Toolbox">Toolbox</a>
    <a class="cls-link" href="#cls-CodeTool">CodeTool</a>
    <a class="cls-link" href="#cls-LocalTool">LocalTool</a>
  </div>

  <h3>Structures Used to Instantiate an MCP Server</h3>
  <div class="code-wrap">
    <div class="code-header"><span>Stub — McpServer &amp; McpServerOptions</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">class McpServer {
  constructor(options: {
    toolbox: Toolbox;
    name?: string;
    version?: string;
    requireSession?: boolean;  // default false (stateless); true enables mcp-session-id
    oauth?: McpServerOAuthOptions; // requires authorize
    authorize?: (req: McpHttpRequest, toolbox: Toolbox) =&gt; boolean | { allow: false } | { allow: true; locals?: Record&lt;string, unknown&gt;; toolbox?: Toolbox } | Promise&lt;...&gt;;
    cors?: boolean | McpCorsOptions;
    maxBodyBytes?: number;
    sessionTimeoutMs?: number;
  });

  middleware(): McpMiddleware;   // Express / Connect / Polka
  nodeHandler(): McpNodeHandler; // node:http createServer()
  handle(req: McpHttpRequest): Promise&lt;McpHttpResponse&gt;;
  close(): void;
  get sessionCount(): number;
}</code></pre>
  </div>
  <div class="related-links">
    <span>Jump to package docs:</span>
    <a class="cls-link" href="#pkg-mcp">djinn-mcp</a>
    <a class="cls-link" href="#cls-McpServer">McpServer</a>
    <a class="cls-link" href="#cls-Mcp">Mcp (client)</a>
  </div>
</section>
`;
