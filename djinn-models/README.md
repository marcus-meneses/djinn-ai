# `@djinn-ai/models`

Provider-neutral LLM (`OpenAIModel`, `GeminiModel`, `AnthropicModel`) and Decision (`TypesafeDecisionModel`, `GeminiDecisionModel`) models plus the Djinn tool abstractions (`BaseTool`, `ToolProvider`, `Toolbox`, `CodeTool`, `LocalTool`, `Dispatcher`, `DispatcherTool`, `selectFields`, `redactValue`, `memoryTools()`).

## Highlights

- **LLM providers:** `OpenAIModel`, `GeminiModel`, and `AnthropicModel` (with ephemeral prompt caching enabled by default), per-instance rate limiting, `ModelUsage` telemetry, SSE streaming, `maxInputBytes` / `maxOutputTokens`, and `model.respond()`, `model.eval()`, `model.rate()`, and `model.act()`.
- **Opt-in parallel tool calls:** Pass `allowParallelTools: true` to `model.act()` to decode multi-tool batches (`type: 'tool_batch'`) across OpenAI, Anthropic, and Gemini (both JSON and SSE streaming) and serialize `role: 'tool_batch'` history entries cleanly.
- **Decision models:** `TypesafeDecisionModel` and `GeminiDecisionModel` (`eval`, `noul`, `choice`, `score`, `respond`).
- **Tooling:** `BaseTool` & `ToolProvider` base classes, in-process `CodeTool`, stdio `LocalTool`, secret-blind HTTP `Dispatcher` / `DispatcherTool` (`selectFields`, `redactValue`), `memoryTools()`, and immutable scoping via `Toolbox.enable()` / `Toolbox.disable()`.

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
