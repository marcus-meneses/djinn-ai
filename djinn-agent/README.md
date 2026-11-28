# `@djinn-ai/agent`

Bounded multi-turn tool-calling agent runner built on `@djinn-ai/core` and `@djinn-ai/llm`.

`Agent` runs cleanly either **standalone** (with `OpenAIModel` / `GeminiModel`) or **inside any `DjinnLlm` `Step` / `SubStep`** (with `context.model` and `context.signal`), without duplicating the flow engine or silently retrying failed external tool calls.

## Usage

```ts
import { LocalTool, Mcp, OpenAIModel, Toolbox } from '@djinn-ai/llm';
import { Agent } from '@djinn-ai/agent';

const deepwiki = await Mcp.provide({ url: 'https://mcp.deepwiki.com/mcp' });
const toolbox = new Toolbox([deepwiki.enable(['read_wiki_structure', 'ask_question'])]);

const agent = new Agent({
  model: new OpenAIModel({
    baseURL: process.env.LLM_BASE_URL!,
    model: process.env.LLM_MODEL!,
    apiKey: process.env.LLM_API_KEY!,
  }),
  toolbox,
  instructions: 'Use tools to inspect the repository and answer concisely.',
  maxTurns: 5,
});

const result = await agent.run({ input: 'How does routing work in expressjs/express?' });
if (result.ok) {
  console.log(result.value.content, result.value.trace);
}

await deepwiki.close();
```

Inside a `DjinnLlm` step:

```ts
async onExecute(context) {
  const agent = new Agent({ model: context.model, toolbox, instructions: '...' });
  const outcome = await agent.run({ input: context.input, signal: context.signal });
  if (!outcome.ok) {
    return wait({ resume: 'retry', instructions: 'Ask user how to proceed.', output: outcome.problem.message });
  }
  return complete({ output: outcome.value.content, result: { turns: outcome.value.turns } });
}
```

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
