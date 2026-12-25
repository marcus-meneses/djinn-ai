# `@djinn-ai/agent`

Bounded multi-turn tool-calling agent runner and multi-agent orchestrator built on `@djinn-ai/core` and `@djinn-ai/models`.

`Agent` runs cleanly either **standalone** (with `OpenAIModel` / `GeminiModel`) or **inside any `DjinnLlm` / `DjinnDecision` `Step` / `SubStep`** (with `context.model`, `context.signal`, and `context.emit`), without duplicating the flow engine or silently retrying failed external tool calls.

- **Bounded execution & diagnostics:** `maxTurns` (default `6`, max `50`), optional run-level `timeoutMs` (distinguishing `AGENT_TIMEOUT` from `AGENT_ABORTED`), optional `maxInputBytes` (pre-flight UTF-8 ceiling → `MODEL_INPUT_TOO_LARGE` 413) & `maxOutputTokens` (provider cap, overridable per run without mutating the shared model), `maxToolResultBytes` (default `24 KiB`), `logger?: LoggerInput`, synchronous per-turn `AgentStore` persistence (fail-closed if `save()` throws), and automatic `RunScope` `signal` / `locals` propagation (`getSignal()`, `getLocals()`).
- **Built-in tool-schema non-disclosure guard:** Prepended by default before your base `instructions` (with the `clarify` rule appended after), so `preModel` only sees and replaces the base instructions segment. Set `exposeToolSchemas: true` to opt out for debug/inspector agents.
- **Stateful & stateless modes via `new Agent(options)`:**
  - `new Agent({ ... })` (default, or `stateless: false`) returns a concurrency-safe **`StatefulAgent`** backed by `AgentStore` (defaults to `new AgentStore(new RamStoreAdapter())`, never silently writing files to disk). Serves concurrent users safely via per-`sessionId` `store.exclusive(sessionId)` locking, auto-generating and returning `sessionId` when omitted.
  - `new Agent({ ..., stateless: true })` returns a truly ephemeral **`StatelessAgent`** (rejects `store` and `sessionId`; runs against a fresh per-run `AgentStore(new RamStoreAdapter())`, returns `history`, and discards it).
- **Opt-in parallel read-only tool calls:** Set `allowParallelTools: true` on `new Agent({ ... })` to let the model emit `tool_batch` turns. `Agent` executes a batch concurrently via `Promise.all` **only** when every tool in the batch declares `annotations.readOnlyHint === true` and is non-suspending; otherwise falls back to sequential execution and guarantees zero unmatched `callId`s if a `suspend: true` tool appears in a batch.
- **Multi-agent handoffs & worker sorties via `AgentManager`:**
  - **Handoffs:** Coordinates live conversational handoffs across multiple `StatefulAgent` instances (each declaring a unique `id` and optional `description`, sharing the same `StoreAdapter`) under a single audited `sessionId`, injecting `handoff({ to, brief })` and preserving a clean user-facing `InteractionStore`.
  - **Worker Sorties:** Any regular `Agent` can declare `workers: [statelessWorkerA, statelessWorkerB]` (each `StatelessAgent` must declare `id`, `description`, and `onComplete`). Declaring `workers` attaches a built-in suspending `sortie` tool; when a managed agent returns a `sortie` call from a turn, `AgentManager` runs awaited workers in parallel or spawns `wait: false` workers detached (`manager.drain()`), feeding results back to the calling agent.
- **Built-in `Agent.defaultTools` & suspending tools (`suspend: true`):**
  - `Agent.defaultTools` is a real `Toolbox` containing the built-in `clarify` and `confirm` tools (`suspend: true`). When the model calls any tool with `suspend: true` (built-in or custom), `run()` pauses immediately with `{ ok: true, status: 'suspended', value: { tool, args, turns, trace, history } }`.
  - Disable built-in tools with standard `Toolbox.disable()`: `new Agent({ ..., defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']) })`.
- **Optional durable session store (`store` + `sessionId`):**
  - Pass `store: new AgentStore(new FileStoreAdapter('./.djinn-agent'))` (from `@djinn-ai/adapters/file`, or `/redis`, `/memoir`, `/postgres`, `/mysql`, or `RamStoreAdapter` from `@djinn-ai/core`) to persist conversation & tool history automatically under per-session exclusive locks, with lock-safe `agent.deleteSession()`, `MemoryStore` + `memoryTools()` for tagged cross-session memory, and aggregated `ModelUsage` telemetry (`result.value.usage` & `agent.on('model.usage', ...)`).
  - `agent.run({ input, sessionId? })` auto-generates a `sessionId` when omitted and returns it on every result so multi-user Express/HTTP servers can resume sessions across requests without manual history plumbing.
- **Live streaming via `.on()`:** Register `agent.on('agent.tool.start', ...)`, `agent.on('agent.tool.end', ...)`, `agent.on('agent.context.compacted', ...)`, and `agent.on('text.delta', ...)` once, then call `await agent.run({ input })` normally. Real SSE token streaming is used only when a `'text.delta'` or `'*'` listener is attached.
- **Explicit context compaction (opt-in, zero magic):** Call `agent.compact(nextHistory)` from inside a custom `CodeTool` handler while inspecting `agent.history` (scoped per request via `AsyncLocalStorage` so concurrent runs stay isolated), or pass `onTurnEnd: ({ history, turn, usage, compact }) => ...` to `run()` (with real turn `usage` for batch compaction). Mid-turn calls are staged and applied at the turn boundary after all `tool_result` entries are appended, validated against empty/orphaned tool results, persisted to `AgentStore`, and announced via `agent.context.compacted`.
- **Lifecycle security hooks (opt-in):** Configure `preModel`, `preToolUse`, `postToolUse`, and `postModel` on `new Agent({ ... })` or override per `agent.run({ ... })`:
  - `preModel` — inspect, deny (`AGENT_BLOCKED_PRE_MODEL`), redact input/instructions, or narrow the turn's `Toolbox` before `model.act()`.
  - `preToolUse` — inspect, deny (`TOOL_BLOCKED` sent back to the model), or override execution `args` without leaking overrides into `trace` / `AgentStore`.
  - `postToolUse` — inspect, redact (e.g. with `redactValue()`), or transform `ToolCallResult` before it enters history or the next model turn.
  - `postModel` — unified output gate with 3 automatic modes: optimistic raw `text.delta` when streaming without `postModel`, full-output check when not streaming, and a sliding-window buffer (`streamWindowChars`, default `120`) when streaming with `postModel`.

## Usage

```ts
import { OpenAIModel, Toolbox } from '@djinn-ai/models';
import { Mcp } from '@djinn-ai/mcp';
import { Agent } from '@djinn-ai/agent';

const deepwiki = await Mcp.provide({ url: 'https://mcp.deepwiki.com/mcp' });
const toolbox = new Toolbox([deepwiki]).enable(['read_wiki_structure', 'ask_question']);

const agent = new Agent({
  model: new OpenAIModel({
    baseURL: process.env.LLM_BASE_URL!,
    model: process.env.LLM_MODEL!,
    apiKey: process.env.LLM_API_KEY!,
  }),
  toolbox,
  instructions: 'Use tools to inspect the repository and answer concisely.',
  maxTurns: 5,
  maxToolResultBytes: 24 * 1024,
});

agent.on('agent.tool.start', e => console.log(`[turn ${e.turn}] calling ${e.tool}`));
agent.on('text.delta', e => process.stdout.write(e.text));

const result = await agent.run({ input: 'How does routing work in expressjs/express?' });
if (result.ok) {
  console.log('\nTrace:', result.value.trace);
}

await deepwiki.close();
```

Inside a `DjinnLlm` step:

```ts
async onExecute(context) {
  const agent = new Agent({ model: context.model, toolbox, instructions: '...' });
  const outcome = await agent.run({
    input: context.input,
    signal: context.signal,
    onEvent: context.emit,
  });
  if (!outcome.ok) {
    return Step.wait({ resume: 'retry', instructions: 'Ask user how to proceed.', output: outcome.problem.message });
  }
  return Flow.complete({ output: outcome.value.content, result: { turns: outcome.value.turns } });
}
```

### Explicit Context Compaction

Compaction is 100% caller-controlled via a standard `CodeTool` + `Toolbox`:

```ts
import { CodeTool, Toolbox } from '@djinn-ai/models';
import { Agent, type StatefulAgent } from '@djinn-ai/agent';

let agent!: StatefulAgent;

const compactTool = new CodeTool({
  name: 'compact_context',
  description: 'Replace prior conversation history with a concise summary.',
  inputSchema: {
    type: 'object',
    properties: { summary: { type: 'string' } },
    required: ['summary'],
    additionalProperties: false,
  },
  handler: ({ summary }) => {
    const currentCount = agent.history.length;
    agent.compact([{ role: 'user', content: `Context summary: ${summary}` }]);
    return { compacted: true, previousEntries: currentCount };
  },
});

const baseToolbox = new Toolbox([myDomainTool, compactTool]);

// Opt in: pass baseToolbox; opt out with zero overhead via toolbox.disable():
const toolbox = enableCompaction ? baseToolbox : baseToolbox.disable(['compact_context']);

agent = new Agent({ model, toolbox, instructions: '...' });
agent.on('agent.context.compacted', ev => {
  console.log(`Turn ${ev.turn}: ${ev.previousEntries} -> ${ev.compactedEntries} entries`);
});
```

For `StatelessAgent`, use the per-request `onTurnEnd` callback in `run({ input, onTurnEnd })`:

```ts
await statelessAgent.run({
  input,
  onTurnEnd: ({ history, compact }) => {
    if (history.length > 20) {
      compact([{ role: 'user', content: 'Compacted summary...' }, history.at(-1)!]);
    }
  },
});
```

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
