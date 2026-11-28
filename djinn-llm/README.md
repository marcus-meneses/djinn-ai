# djinn-llm

LLM-powered transactional flow runtime and HTTP MCP tool registry built on `djinn-core`.

## Exports
- `DjinnLlm` (aliased as `Djinn`) — LLM-routed flow runtime with intent extraction, tool-based flow selection, typed `context.model.respond()` contracts, rate limiting, and diagnostics.
- `Mcp` — HTTP-backed MCP tool registry (`register`, `describe`).
- `ModelClient`, `OpenAIModelClient`, `GeminiModelClient`, `ModelClientFactory`, `ModelError`.
- Re-exports `djinn-core` primitives (`Step`, `SubStep`, `JsonFileStore`, `DjinnError`).
