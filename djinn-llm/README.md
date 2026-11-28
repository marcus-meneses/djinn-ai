# `@djinn-ai/llm`

LLM-powered transactional flow runtime, Streamable HTTP MCP client, and local stdio tooling built on `@djinn-ai/core`.

## Highlights

- **Concrete provider models:** `OpenAIModel` and `GeminiModel` with per-instance `ModelRateLimiter`, Ajv-validated `respond(instructions, input, schema?)`, and tool-selection `act({ instructions, input, toolbox, requireTool? })`.
- **Flow runtime (`DjinnLlm`):** unified `{ flows, model, store, state?, logger? }` constructor with intent extraction + permitted-flow routing, optional `step.instructions` (prepended when present), and required `wait.instructions`.
- **MCP client (`Mcp` + `Tool`):** `await Mcp.provide({ url, apiKey?, headers?, timeoutMs?, prefix? })` discovers tools once via JSON-RPC `tools/list` (with Streamable HTTP `text/event-stream`, `initialize` handshake, `mcp-session-id`, and `await mcp.close()`).
- **Local stdio tools (`LocalTool`) & `Toolbox`:** immutable `.enable(names)` / `.disable(names)` views on `Mcp` and `LocalTool` composed into `new Toolbox([...])` with Ajv argument validation and `AbortSignal` support.

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
