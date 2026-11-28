# @djinn-ai

Transactional, crash-safe flow and agent runtimes for TypeScript/Node.js.

## Packages

- [`@djinn-ai/core`](djinn-core/README.md) (`djinn-core/`): Zero-dependency persistent flow state-machine engine (`DjinnEngine`, `State`, `SessionStore`, `JsonFileStore`, `Logger`, `Step`, `SubStep`, Express middleware).
- [`@djinn-ai/llm`](djinn-llm/README.md) (`djinn-llm/`): LLM-powered runtime (`DjinnLlm`, `OpenAIModel`, `GeminiModel`, `Mcp`, `Tool`, `Toolbox`, `model.respond`, `model.act`).
- [`@djinn-ai/decision`](djinn-decision/README.md) (`djinn-decision/`): Zero-extra-dependency Decision-API runtime (`DjinnDecision`, `TypesafeDecisionModel`, `GeminiDecisionModel`).

## Examples

- [`example/djinn-llm/`](example/djinn-llm/README.md): Express + Vite reservation assistant powered by `@djinn-ai/llm`.
- [`example/djinn-decision/`](example/djinn-decision/README.md): Express + Vite subscription triage assistant powered by `@djinn-ai/decision`.

## Workspace Commands

```sh
npm run build
npm run check
npm run test
npm run pack:check
```
