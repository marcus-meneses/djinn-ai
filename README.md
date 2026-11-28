# @djinn-ai

Transactional, crash-safe conversational flow and tool-calling runtimes for Node.js and TypeScript.

`djinn-ai` separates deterministic business state machines from LLM routing, structured responses, and external tool execution — keeping persistence, token rotation, locking, schema validation, rate limiting, and error normalization inside the harness.

## Packages

| Package | Path | Runtime Dependencies | Highlights |
| --- | --- | --- | --- |
| [`@djinn-ai/core`](djinn-core/README.md) | `djinn-core/` | None | `DjinnEngine`, `State`, `SessionStore`, `JsonFileStore`, `Logger`, `Step`, `SubStep`, `delegate()`, transition helpers (`next`, `wait`, `complete`, `delegate`, `restart`), `routable: false`, `context.signal`, optional Express middleware |
| [`@djinn-ai/llm`](djinn-llm/README.md) | `djinn-llm/` | `@djinn-ai/core`, `ajv` | `DjinnLlm`, `OpenAIModel`, `GeminiModel`, per-instance rate limiting, `model.respond()`, `model.act()`, `Mcp` (Streamable HTTP / JSON-RPC), inner `Tool`, `LocalTool` (stdio), `Toolbox` |
| [`@djinn-ai/decision`](djinn-decision/README.md) | `djinn-decision/` | `@djinn-ai/core` | `DjinnDecision`, `TypesafeDecisionModel`, `GeminiDecisionModel` (`respond`, `noul`, `choice`, `score`) |
| [`@djinn-ai/agent`](djinn-agent/README.md) | `djinn-agent/` | `@djinn-ai/core`, `@djinn-ai/llm` | `Agent` bounded multi-turn tool-calling runner (works standalone or inside `Step`/`SubStep` with `context.model` + `context.signal`) |

> Express is an optional peer dependency and is never required by the core runtimes.

## Core Guarantees

- **Durable execution & crash recovery:** Step execution and compensation (`onUndo`) progress are checkpointed before and after side effects. Uncertain or failed external operations are never retried automatically; recovery is an explicit, trusted application operation (`recover()`, `rollback()`).
- **Safe continuations:** Random opaque continuation tokens are hashed before persistence, consumed durably before work runs, and rotated on every accepted interaction.
- **Exclusive session serialization:** Operations on a session are serialized; `JsonFileStore` uses atomic file replacement (single-process Node.js).
- **JSON-only state & redacted diagnostics:** `State` enforces JSON-compatible data with defensive cloning and closed-scope guards. Structured logs redact credentials and sensitive headers.
- **Cooperative deadlines:** `interactionTimeoutMs` bounds model work and exposes `context.signal` (`AbortSignal`) to steps and substeps without abandoning in-flight side effects.

## Quick Start — Flows (`@djinn-ai/llm`)

```ts
import {
  ConsoleLogger,
  DjinnLlm,
  JsonFileStore,
  OpenAIModel,
  State,
  complete,
  wait,
  type Flow,
} from '@djinn-ai/llm';

const model = new OpenAIModel({
  baseURL: process.env.LLM_BASE_URL!,
  model: process.env.LLM_MODEL!,
  apiKey: process.env.LLM_API_KEY!,
});

const greetingFlow: Flow = {
  id: 'greet',
  description: 'Greet the user and remember their name.',
  initial: 'ask_name',
  steps: {
    ask_name: {
      onExecute: () => wait({
        resume: 'save_name',
        instructions: 'Expect the user to reply with their personal name.',
        output: 'What is your name?',
      }),
      onUndo() {},
    },
    save_name: {
      async onExecute(context) {
        const reply = await context.model.respond(
          'Greet the user warmly by name.',
          context.input,
        );
        if (!reply.ok) {
          return wait({
            resume: 'save_name',
            instructions: 'Expect the user to reply with their personal name.',
            output: reply.problem.message,
          });
        }
        context.state.set('name', context.input);
        return complete({ output: reply.value });
      },
      onUndo({ state }) {
        state.delete('name');
      },
    },
  },
};

const djinn = new DjinnLlm({
  model,
  flows: [greetingFlow],
  store: new JsonFileStore('./.djinn'),
  state: new State(),
  logger: new ConsoleLogger(),
});

const turn1 = await djinn.interact({ input: 'Hello!' });
const turn2 = await djinn.interact({ input: 'Ada', token: turn1.token });
```

Use `djinn.middleware()` to mount directly on an Express route, or `djinn.execute({ flow, input, sessionId? })` to run a flow programmatically without LLM routing.

## MCP Client & Local Tooling (`@djinn-ai/llm`)

`@djinn-ai/llm` includes an HTTP MCP client (supporting both standard JSON-RPC and MCP Streamable HTTP with `text/event-stream` SSE responses, `initialize` handshake, `mcp-session-id`, and `close()`) alongside local stdio tools:

```ts
import { GeminiModel, LocalTool, Mcp, Toolbox } from '@djinn-ai/llm';

// 1. Discover all tools exposed by an HTTP MCP server once into inner Tool instances.
const deepwiki = await Mcp.provide({
  url: 'https://mcp.deepwiki.com/mcp',
  prefix: 'dw_', // optional namespace prefix; preserves remote tool name
});

// 2. Register local stdio executables.
const localTools = new LocalTool()
  .register({
    name: 'calculate_tip',
    description: 'Calculate tip and total from bill and percentage.',
    command: process.execPath,
    args: ['./calc.mjs'],
    inputSchema: {
      type: 'object',
      properties: { bill: { type: 'number' }, percent: { type: 'number' } },
      required: ['bill', 'percent'],
      additionalProperties: false,
    },
  })
  .register({
    name: 'debug_dump',
    description: 'Internal diagnostic tool.',
    command: 'echo',
  });

// 3. Compose a least-privilege Toolbox using immutable .enable() / .disable() views.
const toolbox = new Toolbox([
  deepwiki.enable(['dw_read_wiki_structure', 'dw_ask_question']),
  localTools.disable(['debug_dump']),
]);

// 4. Propose an action with Ajv-validated arguments and execute through Toolbox.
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

## Decision Runtime (`@djinn-ai/decision`)

For low-latency classification and routing without `ajv` or full LLM tool-calling overhead:

```ts
import { DjinnDecision, JsonFileStore, TypesafeDecisionModel } from '@djinn-ai/decision';

const djinn = new DjinnDecision({
  model: new TypesafeDecisionModel({
    baseURL: process.env.DECISION_BASE_URL!,
    model: process.env.DECISION_MODEL!,
    apiKey: process.env.DECISION_API_KEY!,
  }),
  flows,
  store: new JsonFileStore('./.djinn-decision'),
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
