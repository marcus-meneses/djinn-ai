# `@djinn-ai/agent`

Bounded multi-turn tool-calling agent runner built on `@djinn-ai/core` and `@djinn-ai/llm`.

`Agent` runs cleanly either **standalone** (with `OpenAIModel` / `GeminiModel`) or **inside any `DjinnLlm` / `DjinnDecision` `Step` / `SubStep`** (with `context.model`, `context.signal`, and `context.emit`), without duplicating the flow engine or silently retrying failed external tool calls.

- **Bounded execution:** `maxTurns` (default `6`, max `50`), `maxToolResultBytes` (default `24 KiB`, UTF-8-safe truncation in model `toolHistory` while keeping full payloads on `trace`), and cooperative `AbortSignal`.
- **Stateful & stateless modes via `new Agent(options)`:**
  - `new Agent({ ... })` (default, or `stateless: false`) returns a **`StatefulAgent`** that retains conversation & tool `history` across `run()` calls (`agent.history`, `agent.reset()`, hydrate via `options.history`, guards against overlapping concurrent calls with `AGENT_BUSY`).
  - `new Agent({ ..., stateless: true })` returns a concurrency-safe **`StatelessAgent`** (safe to share across concurrent Express requests; pass/receive serializable `history` via `run({ input, history })`).
- **Built-in `Agent.defaultTools` & suspending tools (`suspend: true`):**
  - `Agent.defaultTools` is a real `Toolbox` containing the built-in `clarify` and `confirm` tools (`suspend: true`). When the model calls any tool with `suspend: true` (built-in or custom), `run()` pauses immediately with `{ ok: true, status: 'suspended', value: { tool, args, turns, trace, history } }`.
  - Disable built-in tools with standard `Toolbox.disable()`: `new Agent({ ..., defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']) })`.
- **Optional durable session store (`store` + `sessionId`):**
  - Pass `store: new AgentStore(new FileStoreAdapter('./.djinn-agent'))` (or `RamStoreAdapter` / `RedisStoreAdapter` / any `StoreAdapter`) to persist conversation & tool history automatically under per-session exclusive locks, with lock-safe `agent.deleteSession()`, `MemoryStore` + `memoryTools()` for tagged cross-session memory, and aggregated `ModelUsage` telemetry (`result.value.usage` & `agent.on('model.usage', ...)`).
  - `agent.run({ input, sessionId? })` auto-generates a `sessionId` when omitted and returns it on every result so multi-user Express/HTTP servers can resume sessions across requests without manual history plumbing.
- **Live streaming via `.on()`:** Register `agent.on('agent.tool.start', ...)`, `agent.on('agent.tool.end', ...)`, and `agent.on('text.delta', ...)` once, then call `await agent.run({ input })` normally. Real SSE token streaming is used only when a `'text.delta'` or `'*'` listener is attached.

## Usage

```ts
import { CodeTool, Mcp, OpenAIModel, Toolbox } from '@djinn-ai/llm';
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

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
