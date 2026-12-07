# `@djinn-ai/llm`

LLM-powered transactional flow runtime, Streamable HTTP MCP client, and local stdio tooling built on `@djinn-ai/core`.

## Highlights

- **Concrete provider models:** `OpenAIModel`, `GeminiModel`, and `AnthropicModel` with per-instance `ModelRateLimiter`, `ModelUsage` telemetry (`model.usage` events + `res.usage`), Ajv-validated `respond(instructions, input, schema?)`, `eval(criteria, input)`, `rate(criteria, input, [min, max]?)`, tool-selection `act({ instructions, input, toolbox, requireTool? })`, and automatic SSE token streaming via `.on('text.delta', ...)` (plain JSON HTTP calls when no text listener is attached).
- **Flow runtime (`DjinnLlm`):** unified `{ flows, model, store, state?, logger?, stream? }` constructor with intent extraction + permitted-flow routing, typed `State<Schema>`, optional `onUndo`, `Step.*` / `Flow.*` transition helpers (`Step.wait({ ..., sensitive: true })`, `Flow.fail()`, `Flow.delegate()`), `.on()` streaming, optional `step.instructions` (prepended when present), and required `wait.instructions`.
- **MCP client (`Mcp` + `Tool`):** `await Mcp.provide({ url, apiKey?, headers?, timeoutMs?, prefix? })` discovers tools once via JSON-RPC `tools/list` (with Streamable HTTP `text/event-stream`, `initialize` handshake, `mcp-session-id`, and `await mcp.close()`).
- **In-process (`CodeTool`) & local stdio (`LocalTool`) tools + `Toolbox`:** Define individual `CodeTool` / `LocalTool` instances, register tools and `Mcp` servers into `new Toolbox([...])`, and derive least-privilege views via immutable `toolbox.enable(names)` (allowlist) / `toolbox.disable(names)` (denylist) with Ajv argument validation, timeouts, and `AbortSignal` support.

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
