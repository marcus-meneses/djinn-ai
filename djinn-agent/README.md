# `@djinn-ai/agent`

Bounded multi-turn tool-calling agent runner built on `@djinn-ai/core` and `@djinn-ai/llm`.

`Agent` runs cleanly either **standalone** (with `OpenAIModel` / `GeminiModel`) or **inside any `DjinnLlm` / `DjinnDecision` `Step` / `SubStep`** (with `context.model`, `context.signal`, and `context.emit`), without duplicating the flow engine or silently retrying failed external tool calls.

- **Bounded execution:** `maxTurns` (default `6`, max `50`), `maxToolResultBytes` (default `24 KiB`, UTF-8-safe truncation in model `toolHistory` while keeping full payloads on `trace`), and cooperative `AbortSignal`.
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
