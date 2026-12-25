window.DJINN_DOCS = window.DJINN_DOCS || {};

window.DJINN_DOCS.gettingStarted = `
<section id="guides">
  <h1>Step-by-Step Guides</h1>
  <p class="lead">
    Follow these three hands-on walkthroughs to build an LLM Flow, a Decision Flow, and a persisted Tool-Calling Agent from scratch.
  </p>

  <!-- ===================================================================== -->
  <h2 id="guide-llm-flow">Build an LLM Flow</h2>
  <p>In this guide you will build a two-step coffee ordering flow backed by <a href="#cls-DjinnLlm"><code>DjinnLlm</code></a>, typed <a href="#cls-State"><code>State</code></a>, a reusable <a href="#cls-SubStep"><code>SubStep</code></a>, and <a href="#cls-FlowStore"><code>FlowStore</code></a>.</p>

  <h3><span class="step-badge">Step 1</span> Install <code>@djinn-ai/flows</code>, <code>@djinn-ai/models</code>, and <code>@djinn-ai/adapters</code></h3>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/core @djinn-ai/models @djinn-ai/flows @djinn-ai/adapters"></div></div>

  <h3><span class="step-badge">Step 2</span> Define your typed <code>State</code> schema</h3>
  <p>Describe the JSON-only state shape that persists across turns for each session.</p>
  <div class="code-wrap">
    <div class="code-header"><span>src/state.ts</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">export interface OrderState {
  drink: string | null;
  confirmed: boolean;
}</code></pre>
  </div>
  <div class="related-links">
    <span>Related:</span>
    <a class="cls-link" href="#cls-State">State</a>
  </div>

  <h3><span class="step-badge">Step 3</span> Write <code>Step</code> and <code>SubStep</code> classes</h3>
  <p>Each <a href="#cls-Step"><code>Step</code></a> returns a pure transition (<code>Step.wait</code>, <code>Step.next</code>, <code>Flow.complete</code>, <code>Flow.fail</code>). Use a <a href="#cls-SubStep"><code>SubStep</code></a> for local reusable logic inside a step.</p>
  <div class="code-wrap">
    <div class="code-header"><span>src/steps.ts</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { Flow, Step, SubStep, type StepContext, type StepResult, type SubStepContext } from '@djinn-ai/flows/llm';
import type { OrderState } from './state.js';

class NormalizeDrinkSubStep extends SubStep&lt;string, string&gt; {
  run(ctx: SubStepContext&lt;string&gt;): string {
    return ctx.input.trim().toLowerCase();
  }
}

export class AskDrinkStep extends Step&lt;OrderState&gt; {
  onExecute(): StepResult {
    return Step.wait({
      resume: 'confirm',
      instructions: 'Expect the user to name the drink they want to order.',
      output: 'What drink would you like to order?',
    });
  }
}

export class ConfirmOrderStep extends Step&lt;OrderState&gt; {
  async onExecute(ctx: StepContext&lt;OrderState&gt;): Promise&lt;StepResult&gt; {
    const raw = typeof ctx.input === 'string' ? ctx.input : '';
    const drink = await ctx.runSubStep(new NormalizeDrinkSubStep(), raw);
    if (!drink) return Flow.fail({ output: 'No drink specified.' });

    ctx.state.set('drink', drink);
    ctx.state.set('confirmed', true);

    const reply = await ctx.model.respond('Confirm the drink order warmly in one sentence.', { drink });
    return Flow.complete({ output: reply.ok ? reply.value : \`Order confirmed for \${drink}.\` });
  }

  onUndo(ctx: StepContext&lt;OrderState&gt;): void {
    ctx.state.set('drink', null);
    ctx.state.set('confirmed', false);
  }
}</code></pre>
  </div>
  <div class="related-links">
    <span>Related:</span>
    <a class="cls-link" href="#cls-Step">Step</a>
    <a class="cls-link" href="#cls-SubStep">SubStep</a>
    <a class="cls-link" href="#cls-Flow">Flow</a>
  </div>

  <h3><span class="step-badge">Step 4</span> Assemble the <code>Flow</code></h3>
  <div class="code-wrap">
    <div class="code-header"><span>src/order-flow.ts</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import type { Flow } from '@djinn-ai/flows/llm';
import type { OrderState } from './state.js';
import { AskDrinkStep, ConfirmOrderStep } from './steps.js';

export class OrderFlow implements Flow&lt;OrderState&gt; {
  readonly id = 'order_drink';
  readonly description = 'Take and confirm a drink order.';
  readonly initial = 'ask';
  readonly steps = {
    ask: new AskDrinkStep(),
    confirm: new ConfirmOrderStep(),
  };
}</code></pre>
  </div>

  <h3><span class="step-badge">Step 5</span> Wire the Model, Store, and <code>DjinnLlm</code> &amp; Run</h3>
  <p>Swap <code>OpenAIModel</code> for <a href="#cls-GeminiModel"><code>GeminiModel</code></a> or <a href="#cls-AnthropicModel"><code>AnthropicModel</code></a>, and swap <code>FileStoreAdapter</code> for <a href="#cls-RedisStoreAdapter"><code>RedisStoreAdapter</code></a> whenever you scale out.</p>
  <div class="code-wrap">
    <div class="code-header"><span>src/index.ts</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { FlowStore, State } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { OpenAIModel } from '@djinn-ai/models';
import { DjinnLlm } from '@djinn-ai/flows/llm';
import { OrderFlow } from './order-flow.js';
import type { OrderState } from './state.js';

const djinn = new DjinnLlm&lt;OrderState&gt;({
  model: new OpenAIModel({ model: 'gpt-4o-mini', apiKey: process.env.OPENAI_API_KEY! }),
  flows: [new OrderFlow()],
  store: new FlowStore(new FileStoreAdapter('./.djinn')),
  state: new State&lt;OrderState&gt;({ drink: null, confirmed: false }),
});

// Optional live token streaming + usage telemetry:
djinn.on('text.delta', e =&gt; process.stdout.write(e.text));
djinn.on('model.usage', u =&gt; console.log(\`\\n[\${u.operation}] \${u.totalTokens} tokens (\${u.latencyMs}ms)\`));

const turn1 = await djinn.interact({ input: 'I want to order a coffee' });
const turn2 = await djinn.interact({ input: 'Flat white', token: turn1.token });
await djinn.deleteSession(turn2.sessionId);</code></pre>
  </div>
  <div class="related-links">
    <span>Related:</span>
    <a class="cls-link" href="#cls-DjinnLlm">DjinnLlm</a>
    <a class="cls-link" href="#cls-OpenAIModel">OpenAIModel</a>
    <a class="cls-link" href="#cls-GeminiModel">GeminiModel</a>
    <a class="cls-link" href="#cls-AnthropicModel">AnthropicModel</a>
    <a class="cls-link" href="#cls-FlowStore">FlowStore</a>
    <a class="cls-link" href="#cls-EventStream">EventStream</a>
  </div>

  <!-- ===================================================================== -->
  <h2 id="guide-decision-flow">Build a Decision Flow</h2>
  <p>In this guide you will build a deterministic support-triage flow using <a href="#cls-DjinnDecision"><code>DjinnDecision</code></a> with zero third-party dependencies.</p>

  <h3><span class="step-badge">Step 1</span> Install <code>@djinn-ai/flows</code> and <code>@djinn-ai/models</code></h3>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/core @djinn-ai/models @djinn-ai/flows"></div></div>

  <h3><span class="step-badge">Step 2</span> Write a <code>Step</code> using <code>ctx.decision</code></h3>
  <p>Use <code>choice()</code> for multi-class routing, <code>eval()</code> / <code>noul()</code> for boolean probability checks, and <code>score()</code> for rubric grading.</p>
  <div class="code-wrap">
    <div class="code-header"><span>src/triage-flow.ts</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { Flow, Step, type StepContext, type StepResult } from '@djinn-ai/flows/decision';

export interface TriageState {
  severity: string | null;
  escalated: boolean;
}

class ClassifyTicketStep extends Step&lt;TriageState&gt; {
  async onExecute(ctx: StepContext&lt;TriageState&gt;): Promise&lt;StepResult&gt; {
    const severity = await ctx.decision.choice(
      ['low', 'medium', 'urgent'],
      'Classify the incident severity.',
      ctx.input,
    );
    const needsPage = await ctx.decision.eval('Does this require paging an on-call engineer?', ctx.input);

    ctx.state.set('severity', severity.value);
    ctx.state.set('escalated', needsPage.value);

    return Flow.complete({
      output: { severity: severity.value, escalated: needsPage.value, probability: needsPage.probability },
    });
  }
}

export class TriageFlow implements Flow&lt;TriageState&gt; {
  readonly id = 'triage_ticket';
  readonly description = 'Classify an incoming support ticket and decide escalation.';
  readonly initial = 'classify';
  readonly steps = { classify: new ClassifyTicketStep() };
}</code></pre>
  </div>
  <div class="related-links">
    <span>Related:</span>
    <a class="cls-link" href="#cls-DecisionModel">DecisionModel</a>
    <a class="cls-link" href="#cls-Flow">Flow</a>
    <a class="cls-link" href="#cls-Step">Step</a>
    <a class="cls-link" href="#cls-State">State</a>
  </div>

  <h3><span class="step-badge">Step 3</span> Wire <code>DjinnDecision</code> &amp; Run</h3>
  <div class="code-wrap">
    <div class="code-header"><span>src/index.ts</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { FlowStore, RamStoreAdapter, State } from '@djinn-ai/core';
import { TypesafeDecisionModel } from '@djinn-ai/models';
import { DjinnDecision } from '@djinn-ai/flows/decision';
import { TriageFlow, type TriageState } from './triage-flow.js';

const djinn = new DjinnDecision&lt;TriageState&gt;({
  model: new TypesafeDecisionModel({
    model: 'decision-latest',
    apiKey: process.env.DECISION_API_KEY!,
    rateLimit: { requestsPerMinute: 60 },
  }),
  flows: [new TriageFlow()],
  store: new FlowStore(new RamStoreAdapter()),
  state: new State&lt;TriageState&gt;({ severity: null, escalated: false }),
});

// Interactive routing:
const res = await djinn.interact({ input: 'Checkout API is returning 500 for all users' });
console.log(res.output);

// Or headless direct execution (bypasses router):
const direct = await djinn.execute({ flow: 'triage_ticket', input: 'Typo on FAQ page' });
console.log(direct.output);</code></pre>
  </div>
  <div class="related-links">
    <span>Related:</span>
    <a class="cls-link" href="#cls-DjinnDecision">DjinnDecision</a>
    <a class="cls-link" href="#cls-TypesafeDecisionModel">TypesafeDecisionModel</a>
    <a class="cls-link" href="#cls-GeminiDecisionModel">GeminiDecisionModel</a>
    <a class="cls-link" href="#cls-DecisionError">DecisionError</a>
  </div>

  <!-- ===================================================================== -->
  <h2 id="guide-agent">Build an Agent</h2>
  <p>In this guide you will build a persisted, suspendable tool-calling <a href="#cls-Agent"><code>Agent</code></a> with custom <a href="#cls-CodeTool"><code>CodeTool</code></a>s, a scoped <a href="#cls-Toolbox"><code>Toolbox</code></a>, and <a href="#cls-AgentStore"><code>AgentStore</code></a>.</p>

  <h3><span class="step-badge">Step 1</span> Install <code>@djinn-ai/models</code>, <code>@djinn-ai/agent</code>, and <code>@djinn-ai/adapters</code></h3>
  <div class="pkg-install"><div class="install-slot" data-pkg="@djinn-ai/core @djinn-ai/models @djinn-ai/agent @djinn-ai/adapters"></div></div>

  <h3><span class="step-badge">Step 2</span> Define your tools (one class per tool)</h3>
  <div class="code-wrap">
    <div class="code-header"><span>src/tools/convert-currency.tool.ts</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { CodeTool } from '@djinn-ai/models';

const RATES: Record&lt;string, number&gt; = { USD: 1, EUR: 1.08, BRL: 0.18 };

export class ConvertCurrencyTool extends CodeTool {
  constructor() {
    super({
      name: 'convert_currency',
      description: 'Convert an amount between USD, EUR, and BRL.',
      inputSchema: {
        type: 'object',
        properties: {
          amount: { type: 'number' },
          from: { type: 'string', enum: ['USD', 'EUR', 'BRL'] },
          to: { type: 'string', enum: ['USD', 'EUR', 'BRL'] },
        },
        required: ['amount', 'from', 'to'],
        additionalProperties: false,
      },
      handler: ({ amount, from, to }) =&gt; {
        const usd = Number(amount) * (RATES[String(from)] ?? 1);
        return { converted: Number((usd / (RATES[String(to)] ?? 1)).toFixed(2)), currency: String(to) };
      },
    });
  }
}</code></pre>
  </div>
  <div class="related-links">
    <span>Related:</span>
    <a class="cls-link" href="#cls-CodeTool">CodeTool</a>
    <a class="cls-link" href="#cls-LocalTool">LocalTool</a>
    <a class="cls-link" href="#cls-Mcp">Mcp</a>
  </div>

  <h3><span class="step-badge">Step 3</span> Register &amp; scope tools in a <code>Toolbox</code></h3>
  <p>Register each tool (or provisioned <code>Mcp</code> server) into a <a href="#cls-Toolbox"><code>Toolbox</code></a>, and optionally derive least-privilege views with <code>.enable()</code> / <code>.disable()</code>.</p>
  <div class="code-wrap">
    <div class="code-header"><span>src/index.ts — Assemble Toolbox, AgentStore &amp; Agent</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { Agent, AgentStore } from '@djinn-ai/agent';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { GeminiModel, Toolbox } from '@djinn-ai/models';
import { ConvertCurrencyTool } from './tools/convert-currency.tool.js';

const toolbox = new Toolbox();
toolbox.register(new ConvertCurrencyTool());

const store = new AgentStore(new FileStoreAdapter('./.djinn-agent')); // or new RedisStoreAdapter(...)

const agent = new Agent({
  model: new GeminiModel({ model: 'models/gemini-2.5-flash', apiKey: process.env.GEMINI_API_KEY! }),
  toolbox,
  store,
  instructions: 'Help users convert currencies. Ask for clarification if currency or amount is missing.',
  maxTurns: 6,
});

agent.on('agent.tool.start', e =&gt; console.log(\`[turn \${e.turn}] \${e.tool}(\${JSON.stringify(e.args)})\`));
agent.on('model.usage', u =&gt; console.log(\`[usage] \${u.totalTokens} tokens (\${u.latencyMs}ms)\`));</code></pre>
  </div>

  <h3><span class="step-badge">Step 4</span> Run an interactive loop</h3>
  <p>Just call <code>agent.run({ input })</code> on every user message. History, tool results, and pauses (<code>clarify</code> / <code>confirm</code>) are tracked and persisted automatically in <a href="#cls-AgentStore"><code>AgentStore</code></a> — no manual turn plumbing required. (In an HTTP/Express app, pass <code>{ input, sessionId }</code> on each <code>POST /chat</code> request instead of a <code>while</code> loop.)</p>
  <div class="code-wrap">
    <div class="code-header"><span>src/index.ts — Interactive chat loop</span><button class="copy-btn">Copy</button></div>
    <pre><code class="lang-ts">import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const rl = createInterface({ input: stdin, output: stdout });
agent.on('text.delta', e =&gt; stdout.write(e.text));

let sessionId: string | undefined;
try {
  while (true) {
    const input = (await rl.question('\\nYou&gt; ')).trim();
    if (!input || input === 'exit') break;

    stdout.write('Assistant&gt; ');
    const res = await agent.run({ input, ...(sessionId ? { sessionId } : {}) });
    sessionId = res.ok ? res.value.sessionId : res.sessionId;

    if (!res.ok) {
      console.log(\`Stopped (\${res.problem.code}): \${res.problem.message}\`);
    } else if (res.status === 'suspended') {
      // Built-in clarify / confirm — the next agent.run() with sessionId resumes automatically:
      const prompt = res.value.args.question ?? res.value.args.action;
      console.log(String(prompt));
    } else {
      stdout.write('\\n'); // text.delta already streamed the final answer
    }
  }
} finally {
  rl.close();
  if (sessionId) await agent.deleteSession(sessionId);
}</code></pre>
  </div>
  <div class="related-links">
    <span>Related:</span>
    <a class="cls-link" href="#cls-Agent">Agent</a>
    <a class="cls-link" href="#cls-StatefulAgent">StatefulAgent</a>
    <a class="cls-link" href="#cls-StatelessAgent">StatelessAgent</a>
    <a class="cls-link" href="#cls-AgentStore">AgentStore</a>
    <a class="cls-link" href="#cls-RedisStoreAdapter">RedisStoreAdapter</a>
  </div>
</section>
`;
