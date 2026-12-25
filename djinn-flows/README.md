# `@djinn-ai/flows`

Transactional conversational flow runtimes built on `@djinn-ai/core` and `@djinn-ai/models`, exposed via two isolated subpath exports:

- **`@djinn-ai/flows/llm`** — `DjinnLlm` + LLM-typed `Flow`, `Step`, `SubStep`, `StepContext` (`ctx.model`).
- **`@djinn-ai/flows/decision`** — `DjinnDecision` + Decision-typed `Flow`, `Step`, `SubStep`, `StepContext` (`ctx.decision`).

## Quick Start

```ts
import { FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { OpenAIModel } from '@djinn-ai/models';
import { DjinnLlm, Flow } from '@djinn-ai/flows/llm';

const djinn = new DjinnLlm({
  model: new OpenAIModel({ model: 'gpt-4o-mini', apiKey: process.env.OPENAI_API_KEY! }),
  flows: [/* ... */],
  store: new FlowStore(new FileStoreAdapter('./.djinn')),
});
```

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
