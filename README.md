# @djinn-ai

Transactional, crash-safe conversational flow, tool-calling, and MCP runtimes for Node.js and TypeScript.

`djinn-ai` separates deterministic business state machines from LLM routing, structured responses, and external tool execution — keeping persistence, token rotation, locking, schema validation, rate limiting, and error normalization inside the harness.

## Packages

| Package | Path | Runtime Dependencies | Highlights |
| --- | --- | --- | --- |
| [`@djinn-ai/core`](djinn-core/README.md) | `djinn-core/` | None | `DjinnEngine` (`deleteSession`), typed `State<Schema>`, `StoreAdapter`, `FileStoreAdapter`, `RamStoreAdapter`, `FlowStore`, `FlowSession`, `MemoryStore`, `ModelUsage`, `Logger`, `EventStream` (`.on()`, `model.usage`), `Step` (optional `onUndo`), `SubStep`, `Step.*` & `Flow.*` transition helpers (`Step.next`, `Step.wait` with `sensitive: true`, `Flow.complete`, `Flow.fail`, `Flow.delegate`, `Flow.restart`), `routable: false`, `context.signal`, `context.emit`, optional Express middleware |
| [`@djinn-ai/llm`](djinn-llm/README.md) | `djinn-llm/` | `@djinn-ai/core`, `ajv` | `DjinnLlm`, `OpenAIModel`, `GeminiModel`, `AnthropicModel`, per-instance rate limiting, `ModelUsage` telemetry, SSE streaming via `.on()`, `model.respond()`, `model.eval()`, `model.rate()`, `model.act()`, `Mcp` client (Streamable HTTP / JSON-RPC), inner `Tool`, `LocalTool` (stdio), `CodeTool` (in-process), `Toolbox` |
| [`@djinn-ai/decision`](djinn-decision/README.md) | `djinn-decision/` | `@djinn-ai/core` | `DjinnDecision`, `TypesafeDecisionModel`, `GeminiDecisionModel` (`respond`, `eval`, `noul`, `choice`, `score`), `.on()` streaming |
| [`@djinn-ai/agent`](djinn-agent/README.md) | `djinn-agent/` | `@djinn-ai/core`, `@djinn-ai/llm` | `Agent` constructor factory (`StatefulAgent` by default, `StatelessAgent` via `stateless: true`), `Agent.defaultTools` (`clarify`, `confirm` with `suspend: true`), serializable `history`, `maxTurns`, `maxToolResultBytes`, `.on()` live token/tool streaming |
| [`@djinn-ai/mcp`](djinn-mcp/README.md) | `djinn-mcp/` | `@djinn-ai/core`, `@djinn-ai/llm` | `McpServer` framework-agnostic Streamable HTTP MCP server exposing any Djinn `Toolbox` via `middleware()` (Express/Connect/Polka), `nodeHandler()` (`node:http`), or `handle()` (Fastify/Koa/Hono) |
| [`@djinn-ai/dispatcher`](djinn-dispatcher/README.md) | `djinn-dispatcher/` | `@djinn-ai/core`, `@djinn-ai/llm` | `Dispatcher`, `DispatcherTool` (`extends CodeTool`), `selectFields`, `redactValue` — secret-blind, template-driven HTTP tools for any `Toolbox` with safe placeholder hydration (`args`, `memory`, `vault`, `resolved`), SSRF/redirect protection, allowlist projection, and automatic response redaction |
| [`@djinn-ai/store-redis`](djinn-store-redis/README.md) | `djinn-store-redis/` | `@djinn-ai/core` | `RedisStoreAdapter` zero-extra-dependency distributed Redis `StoreAdapter` (`SET NX PX` locks + Lua renewal/release, `AUTH`/`SELECT`/TLS, plugs into `FlowStore` & `AgentStore`) |

> Express is an optional peer dependency and is never imported at runtime by any package.

## Core Guarantees

- **Durable execution & crash recovery:** Step execution and compensation (`onUndo`, optional for read-only/prompt steps) are checkpointed before and after side effects. Clean business failures (`Flow.fail()`) automatically compensate previously completed steps while keeping the session healthy. Uncertain or failed external operations are never retried automatically; recovery is an explicit, trusted application operation (`recover()`, `rollback()`).
- **Safe continuations & sensitive input:** Random opaque continuation tokens are hashed before persistence, consumed durably before work runs, and rotated on every accepted interaction. Waiting steps marked `sensitive: true` bypass LLM routing and redact input from persisted snapshots and conversation memory.
- **Exclusive session serialization:** Operations on a session are serialized through `StoreAdapter.exclusive` (with lock-safe `deleteSession()`); `FileStoreAdapter` uses atomic file replacement (single-process Node.js), `RamStoreAdapter` supports ephemeral/test runs, and `RedisStoreAdapter` supports multi-process deployments—all plugging into `FlowStore`, `AgentStore`, and `MemoryStore`.
- **Typed JSON-only state & redacted diagnostics:** `State<Schema>` enforces compile-time schema keys and runtime JSON-compatibility with defensive cloning and closed-scope guards. Structured logs redact credentials and sensitive headers.
- **Cooperative deadlines:** `interactionTimeoutMs` bounds model work and exposes `context.signal` (`AbortSignal`) to steps and substeps without abandoning in-flight side effects.
- **Zero-ceremony streaming:** Register handlers once with `.on(event, handler)` (or pass per-call `onEvent` for HTTP SSE). Plain JSON HTTP calls are used by default; real SSE token streaming is enabled automatically on `respond()` and `act()` only when a `'text.delta'` or `'*'` listener is attached. Throwing listeners are isolated and never affect execution or token rotation.

## Quick Start — Flows (`@djinn-ai/llm`)

```ts
import {
  ConsoleLogger,
  DjinnLlm,
  Flow,
  FlowStore,
  FileStoreAdapter,
  OpenAIModel,
  State,
  Step,
  type StepContext,
} from '@djinn-ai/llm';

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

## MCP Client, Code Tools & Local Tooling (`@djinn-ai/llm`)

`@djinn-ai/llm` includes an HTTP MCP client (supporting both standard JSON-RPC and MCP Streamable HTTP with `text/event-stream` SSE responses, `initialize` handshake, `mcp-session-id`, and `close()`), in-process `CodeTool` handlers, and local stdio `LocalTool` executables:

```ts
import { CodeTool, GeminiModel, LocalTool, Mcp, Toolbox } from '@djinn-ai/llm';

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

Inside a `DjinnLlm` step or substep, use `context.model.act({ instructions, input, toolbox })` and pass `{ signal: context.signal }` into `toolbox.call(name, args, { signal: context.signal })` to propagate `interactionTimeoutMs`.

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

## Decision Runtime (`@djinn-ai/decision`)

For low-latency classification and routing without `ajv` or full LLM tool-calling overhead:

```ts
import { DjinnDecision, FlowStore, FileStoreAdapter, TypesafeDecisionModel } from '@djinn-ai/decision';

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
