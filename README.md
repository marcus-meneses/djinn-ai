# @djinn-ai

Transactional, crash-safe conversational flow, tool-calling, and MCP runtimes for Node.js and TypeScript.

`djinn-ai` separates deterministic business state machines from LLM routing, structured responses, and external tool execution — keeping persistence, token rotation, locking, schema validation, rate limiting, and error normalization inside the harness.

## Packages

| Package | Path | Runtime Dependencies | Highlights |
| --- | --- | --- | --- |
| [`@djinn-ai/core`](djinn-core/README.md) | `djinn-core/` | None | `DjinnEngine`, typed `State<Schema>`, `ContentPart` multimodal helpers, `StoreAdapter`, `RamStoreAdapter`, `FlowStore`, `MemoryStore`, `InteractionStore`, `RunScope`, `ModelUsage`, `Logger`, `EventStream`, `Step`/`SubStep`/`Flow` helpers, optional JSON + SSE Express middleware |
| [`@djinn-ai/models`](djinn-models/README.md) | `djinn-models/` | `@djinn-ai/core`, `ajv` | `OpenAIModel`, `GeminiModel`, `AnthropicModel` (native multimodal `ContentPart[]`), `TypesafeDecisionModel`, `GeminiDecisionModel`, opt-in parallel `act()` (`allowParallelTools`), `BaseTool`, `ToolProvider`, `Toolbox`, `CodeTool`, `LocalTool`, `Dispatcher`, `DispatcherTool`, `selectFields`, `redactValue`, `memoryTools()` |
| [`@djinn-ai/flows`](djinn-flows/README.md) | `djinn-flows/` | `@djinn-ai/core`, `@djinn-ai/models` | Subpath exports `@djinn-ai/flows/llm` (`DjinnLlm`) and `@djinn-ai/flows/decision` (`DjinnDecision`) |
| [`@djinn-ai/agent`](djinn-agent/README.md) | `djinn-agent/` | `@djinn-ai/core`, `@djinn-ai/models` | `Agent` factory (`StatefulAgent` / `StatelessAgent`, `workers`, `onComplete`, `maxMediaBytes`, `.middleware()`), `AgentManager` (handoffs + worker sorties + `drain()`), opt-in parallel read-only tool batches, `Agent.defaultTools` (`clarify`, `confirm`), lifecycle hooks, `compact()`, `.on()` streaming |
| [`@djinn-ai/mcp`](djinn-mcp/README.md) | `djinn-mcp/` | `@djinn-ai/core`, `@djinn-ai/models` | `Mcp` Streamable HTTP client, `Tool`, OAuth 2.1 client helpers, `McpServer` (RFC 9728 OAuth, Express/Node/framework-agnostic handlers, native MCP image pass-through) |
| [`@djinn-ai/adapters`](djinn-adapters/README.md) | `djinn-adapters/` | `@djinn-ai/core` (+ optional peers) | Isolated subpath exports: `/file`, `/redis`, `/memoir`, `/postgres`, `/mysql`, plus Docker live CI (`test:live`) |
| [`@djinn-ai/skills`](djinn-skills/README.md) | `djinn-skills/` | `@djinn-ai/models`, `esbuild` | Dev-time CLI compiling any Djinn `Toolbox` into a single-file Node CLI (`.mjs`) + `SKILL.md` (+ optional `--compile` via Bun) |
| `@djinn-ai/otel` | `djinn-otel/` | `@djinn-ai/core` (+ optional `@opentelemetry/api`) | `attachOtel()` mapping `EventStream` + `model.usage` into OpenTelemetry GenAI semantic spans |
| `@djinn-ai/client` | `djinn-client/` | None (+ optional `react`) | Browser/edge SSE SDK (`DjinnClient`) + React hooks subpath (`@djinn-ai/client/react`: `useDjinn`, `useDjinnAgent`) |
| `@djinn-ai/evals` | `djinn-evals/` | `@djinn-ai/core`, `@djinn-ai/models` | `runEval()`, `compareBaseline()`, `formatEvalTable()`, and `djinn-evals` CLI for deterministic + LLM-as-a-judge regression suites |

> Express is an optional peer dependency and is never imported at runtime by any package.

## Core Guarantees

- **Durable execution & crash recovery:** Step execution and compensation (`onUndo`, optional for read-only/prompt steps) are checkpointed before and after side effects. Clean business failures (`Flow.fail()`) automatically compensate previously completed steps while keeping the session healthy. Uncertain or failed external operations are never retried automatically; recovery is an explicit, trusted application operation (`recover()`, `rollback()`).
- **Safe continuations & sensitive input:** Random opaque continuation tokens are hashed before persistence, consumed durably before work runs, and rotated on every accepted interaction. Waiting steps marked `sensitive: true` bypass LLM routing and redact input from persisted snapshots and conversation memory.
- **Exclusive session serialization:** Operations on a session are serialized through `StoreAdapter.exclusive` (with lock-safe `deleteSession()`); `RamStoreAdapter` lives in `@djinn-ai/core` as the default store, while `@djinn-ai/adapters` provides isolated subpath exports for `FileStoreAdapter` (`/file`), `RedisStoreAdapter` (`/redis`), `MemoirStoreAdapter` (`/memoir`), `PostgresStoreAdapter` (`/postgres`), and `MysqlStoreAdapter` (`/mysql`) — all plugging into `FlowStore`, `AgentStore`, `MemoryStore`, and `InteractionStore`.
- **Typed JSON-only state & redacted diagnostics:** `State<Schema>` enforces compile-time schema keys and runtime JSON-compatibility with defensive cloning and closed-scope guards. Structured logs redact credentials and sensitive headers.
- **Cooperative deadlines & `RunScope`:** `timeoutMs` (on `DjinnLlm`, `DjinnDecision`, `Agent`, `LlmModel`, and tools) and a shared `AsyncLocalStorage` `RunScope` (`runWithScope`, `getSignal()`, `getLocals()`, `getRemainingMs()`) automatically propagate `AbortSignal` and transient per-call `locals` across flows, steps, agents, models, and tools without abandoning in-flight side effects.
- **Zero-ceremony streaming:** Register handlers once with `.on(event, handler)` (or pass per-call `onEvent` for HTTP SSE). Plain JSON HTTP calls are used by default; real SSE token streaming is enabled automatically on `respond()` and `act()` only when a `'text.delta'` or `'*'` listener is attached. Throwing listeners are isolated and never affect execution or token rotation.

## Quick Start — Flows (`@djinn-ai/flows/llm`)

```ts
import { ConsoleLogger, FlowStore, State } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { OpenAIModel } from '@djinn-ai/models';
import { DjinnLlm, Flow, Step, type StepContext } from '@djinn-ai/flows/llm';

interface GreetingState {
  name: string;
}

class AskNameStep extends Step<GreetingState> {
  onExecute() {
    return Step.wait({
      resume: 'save_name',
      instructions: 'Expect the user to reply with their personal name.',
      output: 'What is your name?',
    });
  }
}

class SaveNameStep extends Step<GreetingState> {
  async onExecute(context: StepContext<GreetingState>) {
    const reply = await context.model.respond(
      'Greet the user warmly by name.',
      context.input,
    );
    if (!reply.ok) {
      return Step.wait({
        resume: 'save_name',
        instructions: 'Expect the user to reply with their personal name.',
        output: reply.problem.message,
      });
    }
    context.state.set('name', String(context.input));
    return Flow.complete({ output: reply.value });
  }

  onUndo({ state }: StepContext<GreetingState>) {
    state.delete('name');
  }
}

const model = new OpenAIModel({
  baseURL: process.env.LLM_BASE_URL!,
  model: process.env.LLM_MODEL!,
  apiKey: process.env.LLM_API_KEY!,
});

const greetingFlow: Flow<GreetingState> = {
  id: 'greet',
  description: 'Greet the user and remember their name.',
  initial: 'ask_name',
  steps: {
    ask_name: new AskNameStep(),
    save_name: new SaveNameStep(),
  },
};

const djinn = new DjinnLlm({
  model,
  flows: [greetingFlow],
  store: new FlowStore(new FileStoreAdapter('./.djinn')),
  state: new State<GreetingState>(),
  logger: new ConsoleLogger(),
});

const turn1 = await djinn.interact({ input: 'Hello!' });
const turn2 = await djinn.interact({ input: 'Ada', token: turn1.token });
```

Use `djinn.middleware()` to mount directly on an Express route, or `djinn.execute({ flow, input, sessionId? })` to run a flow programmatically without LLM routing.

## MCP Client, Code Tools & Local Tooling (`@djinn-ai/models` & `@djinn-ai/mcp`)

`@djinn-ai/models` provides `CodeTool`, `LocalTool`, `Dispatcher`/`DispatcherTool`, `memoryTools()`, and `Toolbox`, while `@djinn-ai/mcp` provides the HTTP `Mcp` client (Streamable HTTP + SSE, `initialize`, `mcp-session-id`, OAuth 2.1 helpers, `close()`) and `McpServer`:

```ts
import { CodeTool, GeminiModel, LocalTool, Toolbox } from '@djinn-ai/models';
import { Mcp } from '@djinn-ai/mcp';

// 1. Discover all tools exposed by an HTTP MCP server once into inner Tool instances.
const deepwiki = await Mcp.provide({
  url: 'https://mcp.deepwiki.com/mcp',
  prefix: 'dw_', // optional namespace prefix; preserves remote tool name
});

// 2. Define an in-process JS/TS CodeTool with Ajv validation and timeout/AbortSignal support.
const tipTool = new CodeTool({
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

// 3. Define a local stdio executable LocalTool.
const wordCountTool = new LocalTool({
  name: 'word_count',
  description: 'Count words in text.',
  command: process.execPath,
  args: ['./word-count.mjs'],
});

// 4. Register tools & MCP servers into a Toolbox, then scope via immutable .enable() / .disable().
const toolbox = new Toolbox([deepwiki, tipTool, wordCountTool])
  .enable(['dw_read_wiki_structure', 'dw_ask_question', 'calculate_tip', 'word_count']);

// 5. Propose an action with Ajv-validated arguments and execute through Toolbox.
const model = new GeminiModel({
  model: 'gemini-2.5-flash',
  apiKey: process.env.LLM_API_KEY!,
});

const action = await model.act({
  instructions: 'Choose a tool if needed, or answer directly.',
  input: 'How does routing work in expressjs/express?',
  toolbox,
});

if (action.ok && action.value.type === 'tool') {
  const result = await toolbox.call(action.value.name, action.value.args);
  console.log(result);
}

await deepwiki.close();
```

Inside a `DjinnLlm` step or substep, use `context.model.act({ instructions, input, toolbox })` and `toolbox.call(name, args)` — `signal` and `locals` propagate automatically from the enclosing `RunScope` (and you can still override them explicitly per call).

## MCP Server (`@djinn-ai/mcp`)

Expose any Djinn `Toolbox` as a stateless (or opt-in stateful via `requireSession: true`) Streamable HTTP MCP server on Express, Connect, Polka, `node:http`, or any custom router:

```ts
import express from 'express';
import http from 'node:http';
import { McpServer } from '@djinn-ai/mcp';

const mcp = new McpServer({
  name: 'my-tools-mcp',
  toolbox,
  cors: true,
  authorize: (req) => req.headers['authorization'] === `Bearer ${process.env.MCP_API_KEY}`,
});

// Express / Connect / Polka (works with or without express.json()):
const app = express();
app.all('/mcp', mcp.middleware());
app.listen(3000);

// Or raw node:http (zero framework dependencies):
http.createServer(mcp.nodeHandler()).listen(3001);
```

## Streaming (`.on()` & `EventStream`)

Register listeners once on `DjinnLlm`, `DjinnDecision`, `LlmModel`, or `Agent`, then call `.interact()`, `.execute()`, `.run()`, and `.respond()` normally:

```ts
djinn.on('flow.selected', e => console.log('Flow:', e.flow));
djinn.on('step.start', e => console.log('Step:', e.step));
djinn.on('text.delta', e => process.stdout.write(e.text));

const result = await djinn.interact({ input: 'Hello!' });
```

For multi-user HTTP SSE endpoints, pass per-call `onEvent` to `interact({ input, token, onEvent })` — `EventStream` isolates concurrent requests via `AsyncLocalStorage`.

## Decision Runtime (`@djinn-ai/flows/decision`)

For low-latency classification and routing with `TypesafeDecisionModel` or `GeminiDecisionModel`:

```ts
import { FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { TypesafeDecisionModel } from '@djinn-ai/models';
import { DjinnDecision } from '@djinn-ai/flows/decision';

const djinn = new DjinnDecision({
  model: new TypesafeDecisionModel({
    baseURL: process.env.DECISION_BASE_URL!,
    model: process.env.DECISION_MODEL!,
    apiKey: process.env.DECISION_API_KEY!,
  }),
  flows,
  store: new FlowStore(new FileStoreAdapter('./.djinn-decision')),
});
```

## Skill Compiler CLI (`@djinn-ai/skills`)

Compile any Djinn `Toolbox` into a progressive-disclosure `SKILL.md` + single-file Node 20+ CLI (for trusted local and coding agents):

```sh
npx @djinn-ai/skills ./src/toolbox.ts --out ./.agents/skills/my-skill
```

## Observability, Browser SSE Client & Evals (`v2.1.0`)

- **OpenTelemetry (`@djinn-ai/otel`):** `attachOtel(agentOrDjinn, { tracer })` maps `EventStream` lifecycle events and `model.usage` into nested OpenTelemetry spans with `gen_ai.*` attributes.
- **Browser / Edge SSE Client (`@djinn-ai/client` + `/react`):** Mount `djinn.middleware()`, `agent.middleware()`, or `manager.middleware()` on your HTTP server (automatically negotiates SSE when `Accept: text/event-stream` is sent) and consume live token/tool streams via `new DjinnClient({ url })`, `useDjinn()`, or `useDjinnAgent()`.
- **Eval Harness (`@djinn-ai/evals`):** Run deterministic tool/flow assertions and LLM-as-a-judge rubrics with `runEval()`, diff against saved baselines with `compareBaseline()`, or invoke `npx djinn-evals ./evals/suite.mjs --baseline ./baseline.json --fail-on-regression`.

## Development

Requires **Node.js 20+**.

```sh
# Build all workspace packages (ESM, CJS, and .d.ts declarations)
npm run build

# Strict TypeScript typecheck across all packages
npm run check

# Run deterministic test suites across all packages (no paid API calls)
npm test

# Verify packed npm tarballs (exports, dependency boundaries, ESM/CJS)
npm run pack:check
```

## License

MIT
