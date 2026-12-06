window.DJINN_DOCS = window.DJINN_DOCS || {};

window.DJINN_DOCS.gettingStarted = `
<section id="gs-flows">
  <h1>Getting Started</h1>
  <p class="lead">
    Build a transactional flow app (with either <code>@djinn-ai/llm</code> or <code>@djinn-ai/decision</code>), compose a streaming tool-calling agent, and see where the upcoming MCP Server Toolkit plugs in.
  </p>

  <h2>1. Simple Flow &amp; Step App</h2>
  <p>
    Both <code>DjinnLlm</code> and <code>DjinnDecision</code> share the exact same <code>Flow</code>, <code>Step</code>, <code>State&lt;Schema&gt;</code>, and <code>Step.*</code> / <code>Flow.*</code> transition contract. Switching routers does not rewrite your steps.
  </p>

  <div class="tabs" data-tab-group="runtime">
    <div class="tab-bar">
      <button class="tab-btn active" data-tab="llm">DjinnLlm (@djinn-ai/llm)</button>
      <button class="tab-btn" data-tab="decision">DjinnDecision (@djinn-ai/decision)</button>
    </div>

    <div class="tab-panel active" data-tab="llm">
      <div class="code-wrap">
        <div class="code-header"><span>src/greeting.app.ts — DjinnLlm + OOP Flow &amp; Steps</span><button class="copy-btn">Copy</button></div>
        <pre><code class="lang-ts">import {
  DjinnLlm,
  Flow,
  FlowStore,
  FileStoreAdapter,
  OpenAIModel,
  State,
  Step,
  type StepContext,
  type StepResult,
} from '@djinn-ai/llm';

interface GreetingState {
  name: string;
}

class AskNameStep extends Step<GreetingState> {
  onExecute(): StepResult {
    return Step.wait({
      resume: 'save_name',
      instructions: 'Expect the user to reply with their name.',
      output: 'What is your name?',
    });
  }
  onUndo(): void {}
}

class SaveNameStep extends Step<GreetingState> {
  async onExecute(context: StepContext<GreetingState>): Promise<StepResult> {
    const name = String(context.input ?? '').trim();
    if (!name) return Flow.fail({ output: 'No name provided.' });

    context.state.set('name', name);
    const reply = await context.model.respond('Greet the user warmly by name.', { name });
    if (!reply.ok) {
      return Step.wait({
        resume: 'save_name',
        instructions: 'Expect the user to reply with their name.',
        output: reply.problem.message,
      });
    }
    return Flow.complete({ output: reply.value });
  }

  onUndo({ state }: StepContext<GreetingState>): void {
    state.delete('name');
  }
}

class GreetingFlow implements Flow<GreetingState> {
  readonly id = 'greet';
  readonly description = 'Greet the user and remember their name.';
  readonly initial = 'ask_name';
  readonly steps = {
    ask_name: new AskNameStep(),
    save_name: new SaveNameStep(),
  };
}

const djinn = new DjinnLlm<GreetingState>({
  model: new OpenAIModel({
    model: 'gpt-4o-mini',
    apiKey: process.env.LLM_API_KEY!,
  }),
  flows: [new GreetingFlow()],
  store: new FlowStore(new FileStoreAdapter('./.djinn')),
  state: new State<GreetingState>(),
});

// Register once — respond() automatically streams SSE tokens:
djinn.on('text.delta', e => process.stdout.write(e.text));

const turn1 = await djinn.interact({ input: 'Hi!' });
const turn2 = await djinn.interact({ input: 'Ada', token: turn1.token });</code></pre>
      </div>
    </div>

    <div class="tab-panel" data-tab="decision">
      <div class="code-wrap">
        <div class="code-header"><span>src/greeting.decision.app.ts — DjinnDecision + OOP Flow &amp; Steps</span><button class="copy-btn">Copy</button></div>
        <pre><code class="lang-ts">import {
  DjinnDecision,
  Flow,
  FlowStore,
  FileStoreAdapter,
  State,
  Step,
  TypesafeDecisionModel,
  type StepContext,
  type StepResult,
} from '@djinn-ai/decision';

interface TicketState {
  priority: string;
}

class ClassifyStep extends Step<TicketState> {
  async onExecute(context: StepContext<TicketState>): Promise<StepResult> {
    const answer = await context.decision.choice(
      ['low', 'high', 'urgent'],
      'Classify the support ticket urgency.',
      { message: context.input },
    );
    context.state.set('priority', answer.value);
    return Step.next(); // advances to the next step in flow.steps
  }

  onUndo({ state }: StepContext<TicketState>): void {
    state.delete('priority');
  }
}

class ConfirmTicketStep extends Step<TicketState> {
  onExecute(context: StepContext<TicketState>): StepResult {
    const priority = context.state.get('priority') ?? 'low';
    return Flow.complete({ output: \`Ticket logged with priority: \${priority}\` });
  }
  onUndo(): void {}
}

class SupportFlow implements Flow<TicketState> {
  readonly id = 'support';
  readonly description = 'Triage and log a customer support request.';
  readonly initial = 'classify';
  readonly steps = {
    classify: new ClassifyStep(),
    confirm: new ConfirmTicketStep(),
  };
}

const djinn = new DjinnDecision<TicketState>({
  model: new TypesafeDecisionModel({
    baseURL: process.env.DECISION_BASE_URL!,
    model: process.env.DECISION_MODEL!,
    apiKey: process.env.DECISION_API_KEY!,
  }),
  flows: [new SupportFlow()],
  store: new FlowStore(new FileStoreAdapter('./.djinn-decision')),
  state: new State<TicketState>(),
});

djinn.on('step.start', e => console.log(\`[\${e.flow}.\${e.step}] started\`));

const res = await djinn.interact({ input: 'Production checkout is down!' });</code></pre>
      </div>
    </div>
  </div>

  <h3 id="gs-flows-def">Flows</h3>
  <p>
    A <code>Flow&lt;StateSchema&gt;</code> defines a cohesive, transactional workflow:
  </p>
  <ul>
    <li><code>id</code> &amp; <code>description</code> — unique identifier and natural-language description used by the router.</li>
    <li><code>initial</code> — key of the starting step inside <code>steps</code>.</li>
    <li><code>steps</code> — ordered map of <code>Record&lt;string, Step&lt;StateSchema&gt;&gt;</code>.</li>
    <li><code>interrupts?: Record&lt;string, 'suspend' | 'compensate'&gt;</code> — declares which active flows this flow is permitted to interrupt (and whether to suspend or compensate them).</li>
    <li><code>routable?: boolean</code> — defaults to <code>true</code>. Set <code>false</code> for helper flows that may only be entered via <code>Flow.delegate()</code> or headless <code>execute()</code>.</li>
  </ul>

  <h3 id="gs-steps">Steps &amp; SubSteps</h3>
  <p>
    Extend <code>Step&lt;StateSchema&gt;</code> and implement <code>onExecute(context)</code> (plus optional <code>onUndo(context, result)</code> when the step performs side effects that need rollback).
    Each step receives <code>context.state</code> (typed <code>State&lt;StateSchema&gt;</code>), <code>context.input</code>, <code>context.signal</code> (bound to <code>interactionTimeoutMs</code>), <code>context.emit</code> (out-of-band stream emitter), and adapter capabilities (<code>context.model</code> in <code>DjinnLlm</code> or <code>context.decision</code> in <code>DjinnDecision</code>).
  </p>
  <p>
    For local helper work that should not create its own execution record or compensation entry, extend <code>SubStep&lt;Input, Result&gt;</code> and invoke it via <code>await context.runSubStep(substep, input)</code>.
  </p>

  <h3 id="gs-returns">Return Modes</h3>
  <p>
    Step-level cursor moves live on <code>Step.*</code>; flow-frame lifecycle transitions live on <code>Flow.*</code>:
  </p>
  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Return Helper</th>
          <th>Scope</th>
          <th>Side Effects</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><code>Step.next({ step?, result?, output? })</code></td>
          <td>Step</td>
          <td>Marks step <code>completed</code> and immediately runs <code>step</code> — or the next key in <code>flow.steps</code> when <code>step</code> is omitted (fails validation on the final step).</td>
        </tr>
        <tr>
          <td><code>Step.wait({ resume, instructions, result?, output? })</code></td>
          <td>Step</td>
          <td>Marks step <code>completed</code>, stores <code>instructions</code> for next-turn routing, pauses at <code>resume</code> (<code>status: 'waiting'</code>), and rotates the continuation token.</td>
        </tr>
        <tr>
          <td><code>Step.wait({ resume, sensitive: true, output? })</code></td>
          <td>Step (Sensitive)</td>
          <td>Bypasses the model router completely on the next turn (<code>instructions</code> optional) and redacts the user input (<code>'[redacted]'</code>) from conversation memory and persisted session snapshots — ideal for passwords, OTPs, and PII.</td>
        </tr>
        <tr>
          <td><code>Flow.complete({ result?, output? })</code></td>
          <td>Flow</td>
          <td>Completes active frame. Resumes any delegated parent's <code>next</code> step with <code>result</code> (skipping <code>onResume</code>), or finishes the interaction and rotates the token.</td>
        </tr>
        <tr>
          <td><code>Flow.fail({ result?, output? })</code></td>
          <td>Flow</td>
          <td>Clean business failure: skips <code>onUndo</code> on the failing step, runs reverse <code>onUndo</code> on all previously completed steps + <code>onCancel('failed')</code>, returns a healthy session with a fresh token (or passes failure to a delegated parent).</td>
        </tr>
        <tr>
          <td><code>Flow.delegate({ flow?, step?, next, input?, result?, output? })</code></td>
          <td>Flow</td>
          <td>Suspends parent at <code>next</code> (<code>delegated: true</code>, max depth 16), pushes an isolated child frame, and resumes <code>next</code> automatically when the child finishes.</td>
        </tr>
        <tr>
          <td><code>Flow.restart()</code></td>
          <td>Flow (<code>onReselect</code>)</td>
          <td>Compensates completed steps via <code>onUndo</code> + <code>onCancel('restarted')</code> and restarts the active flow from <code>initial</code>.</td>
        </tr>
      </tbody>
    </table>
  </div>
  <div class="callout callout-warn">
    <strong>Uncaught <code>throw</code> vs. <code>Flow.fail()</code>:</strong> An uncaught exception represents an <em>uncertain crash</em> — Djinn freezes the session in <code>failed</code> (<code>409 RECOVERY_REQUIRED</code>), does <strong>not</strong> run <code>onUndo</code>, and requires trusted admin <code>recover()</code> or <code>rollback()</code>. Use <code>return Flow.fail()</code> for known domain failures that should roll back cleanly.
  </div>

  <h3 id="gs-hooks">Lifecycle Hooks</h3>
  <p>In addition to required <code>onExecute</code>, any <code>Step</code> may implement five optional hooks (<code>onUndo</code> defaults to a no-op for read-only/prompt steps):</p>
  <ul>
    <li><code>onUndo(context, result)</code> — reverses side effects of a completed step during rollback, interruption (<code>compensate</code>), restart, or <code>Flow.fail()</code>.</li>
    <li><code>onResume(context)</code> — runs when a suspended frame resumes after a non-delegated interrupting flow finishes (skipped for <code>Flow.delegate()</code>).</li>
    <li><code>onClarify(context)</code> — customizes handling when a waiting step receives <code>clarification_required</code> or <code>no_match</code>.</li>
    <li><code>onReselect(context)</code> — runs before rollback when the router re-selects the currently active flow midway; may absorb with <code>Step.wait()</code>/<code>Step.next()</code> or trigger rollback with <code>Flow.restart()</code>.</li>
    <li><code>onCancel(context)</code> — runs after <code>onUndo</code> finishes with <code>reason: 'rollback' | 'interrupted' | 'restarted' | 'failed'</code>.</li>
  </ul>
</section>

<section id="gs-agent">
  <h2>2. Simple Agent App</h2>
  <p>
    <code>Agent</code> (<code>@djinn-ai/agent</code>) runs a bounded multi-turn <code>model.act()</code> &rarr; <code>toolbox.call()</code> loop. It works <strong>standalone</strong> (no flows or session store required) or <strong>inside any <code>Step</code></strong> by passing <code>context.model</code>, <code>context.signal</code>, and <code>onEvent: context.emit</code>.
  </p>

  <div class="code-wrap">
    <div class="code-header"><span>src/agent.app.ts — Standalone Streaming Agent</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { Agent } from '@djinn-ai/agent';
import { CodeTool, LocalTool, Mcp, OpenAIModel, Toolbox } from '@djinn-ai/llm';

class CalculateTipTool extends CodeTool {
  constructor() {
    super({
      name: 'calculate_tip',
      description: 'Calculate tip and total from bill and percentage.',
      inputSchema: {
        type: 'object',
        properties: { bill: { type: 'number' }, percent: { type: 'number' } },
        required: ['bill', 'percent'],
        additionalProperties: false,
      },
      handler: ({ bill, percent }) => {
        const tip = Number(((Number(bill) * Number(percent)) / 100).toFixed(2));
        return { tip, total: Number((Number(bill) + tip).toFixed(2)) };
      },
    });
  }
}

const remoteMcp = await Mcp.provide({ url: 'https://mcp.deepwiki.com/mcp' });
const toolbox = new Toolbox([remoteMcp, new CalculateTipTool()])
  .enable(['read_wiki_structure', 'ask_question', 'calculate_tip']);

const agent = new Agent({
  model: new OpenAIModel({ model: 'gpt-4o-mini', apiKey: process.env.LLM_API_KEY! }),
  toolbox,
  instructions: 'Chain tools as needed and answer concisely.',
  maxTurns: 5,
  maxToolResultBytes: 24 * 1024, // default 24 KiB UTF-8 cap in model toolHistory
});

agent.on('agent.tool.start', e => console.log(\`[turn \${e.turn}] \${e.tool}(\${JSON.stringify(e.args)})\`));
agent.on('agent.tool.end', e => console.log(\`  -> \${e.ok ? 'ok' : 'error'} (\${e.durationMs}ms)\`));
agent.on('text.delta', e => process.stdout.write(e.text));

const outcome = await agent.run({ input: 'Calculate a 15% tip on $86.40.' });
await remoteMcp.close();</code></pre>
  </div>

  <h3 id="gs-tools">Tools</h3>
  <p>Djinn normalizes three tool sources behind identical schema validation, timeout, <code>AbortSignal</code>, and immutable scoping contracts:</p>
  <div class="grid">
    <div class="card">
      <div class="card-title">CodeTool <span class="badge badge-llm">in-process</span></div>
      <p>Register native JS/TS handlers with Ajv input validation, <code>timeoutMs</code>, cooperative <code>AbortSignal</code>, JSON-only return enforcement, and redacted errors.</p>
    </div>
    <div class="card">
      <div class="card-title">LocalTool <span class="badge badge-llm">stdio</span></div>
      <p>Run local CLI binaries or scripts over JSON stdin/stdout with isolated environment variables, timeouts, and cancellation.</p>
    </div>
    <div class="card">
      <div class="card-title">Mcp + Tool <span class="badge badge-llm">HTTP / SSE</span></div>
      <p><code>await Mcp.provide({ url, apiKey?, prefix? })</code> discovers tools once via JSON-RPC <code>tools/list</code> (Streamable HTTP, SSE, <code>initialize</code>, <code>mcp-session-id</code>, <code>close()</code>).</p>
    </div>
  </div>
  <p>
    Register individual tools and provisioned <code>Mcp</code> servers into a <code>Toolbox</code>, then use immutable <code>toolbox.enable(names)</code> (allowlist) and <code>toolbox.disable(names)</code> (denylist) to derive least-privilege views per agent or per step.
  </p>

  <h3 id="gs-toolboxes">Toolboxes</h3>
  <p>
    <code>Toolbox</code> is the sole catalog and scope manager: register individual <code>CodeTool</code> / <code>LocalTool</code> / MCP <code>Tool</code> instances or whole <code>Mcp</code> servers (which unpack every discovered tool into the toolbox), then derive immutable least-privilege views with <code>toolbox.enable(names)</code> (allowlist) and <code>toolbox.disable(names)</code> (denylist).
  </p>
  <div class="code-wrap">
    <div class="code-header"><span>Least-privilege Toolbox composition</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">const appBox = new Toolbox([remoteMcp, calculateTipTool, adminWipeTool, wordCountTool]);

// Allowlist or denylist across all sources in one call:
const readOnlyBox = appBox.disable(['admin_wipe']);

// Single-turn manual dispatch (or pass directly to new Agent({ toolbox: readOnlyBox }))
const action = await model.act({ instructions: 'Pick a tool or answer.', input, toolbox: readOnlyBox });
if (action.ok && action.value.type === 'tool') {
  const res = await readOnlyBox.call(action.value.name, action.value.args, { signal: context.signal });
}</code></pre>
  </div>
</section>

<section id="gs-mcp-server">
  <h2>3. MCP Server Toolkit (<code>@djinn-ai/mcp</code>)</h2>
  <p>
    Instead of rewriting tool schemas and JSON-RPC framing with verbose SDK boilerplate, <code>@djinn-ai/mcp</code> reuses the exact same <code>CodeTool</code>, <code>LocalTool</code>, <code>Mcp</code>, and <code>Toolbox</code> classes you already build for Djinn agents and mounts them onto any HTTP server with zero Express runtime import:
  </p>

  <ul>
    <li><strong>Stateless by default, optional stateful sessions:</strong> Clients can call <code>tools/list</code> and <code>tools/call</code> immediately with zero in-memory session storage. Opt into stateful sessions with <code>requireSession: true</code> to issue and enforce <code>mcp-session-id</code> + <code>DELETE</code> teardown.</li>
    <li><strong>Full Streamable HTTP compliance:</strong> <code>initialize</code>, <code>notifications/initialized</code>, <code>ping</code>, <code>tools/list</code>, <code>tools/call</code> (Ajv-validated, <code>structuredContent</code>, <code>isError</code> domain mapping), and <code>DELETE</code>.</li>
    <li><strong>Three framework-agnostic adapters:</strong> Mount on Express / Connect / Polka via <code>mcpServer.middleware()</code> (works with or without <code>express.json()</code>), on raw <code>node:http</code> via <code>mcpServer.nodeHandler()</code>, or on Fastify / Koa / Hono / serverless via <code>mcpServer.handle(request)</code>.</li>
    <li><strong>Security &amp; browser inspector ready:</strong> Pluggable <code>authorize(req)</code> guard (<code>401</code>), <code>maxBodyBytes</code> limit (<code>413</code>), cooperative <code>AbortSignal</code> on client disconnect, and configurable <code>cors</code> (automatically exposing <code>mcp-session-id</code>).</li>
  </ul>

  <div class="code-wrap">
    <div class="code-header"><span>Express &amp; Raw Node HTTP — @djinn-ai/mcp</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import http from 'node:http';
import express from 'express';
import { McpServer } from '@djinn-ai/mcp';
import { AssistantToolbox } from './toolbox/assistant.toolbox.js';

const mcpServer = new McpServer({
  name: 'acme-tools',
  version: '0.1.0',
  toolbox: new AssistantToolbox(null),
  cors: true,
  // Optional: requireSession: true for stateful mcp-session-id sessions
  authorize: req =&gt; req.headers['authorization'] === \`Bearer \${process.env.MCP_TOKEN}\`,
});

// 1. Mount on Express / Connect / Polka (works with or without express.json()):
const app = express();
app.all('/mcp', mcpServer.middleware());
app.listen(3000);

// 2. Or mount on raw node:http (zero framework dependencies):
http.createServer(mcpServer.nodeHandler()).listen(3001);</code></pre>
  </div>
</section>
`;
