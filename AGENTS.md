# Djinn AI development guide

Treat `instructions` as the foundational product brief and this file (`AGENTS.md`) as the authoritative specification for evolved runtime contracts across the `@djinn-ai/*` monorepo.

## Workspace operations

- **Repository layout:** Root `package.json` manages five publishable npm workspaces (included in root `build`/`check`/`test`/`pack:check`):
  - `djinn-core/` (`@djinn-ai/core`) — zero runtime dependencies (includes `RamStoreAdapter`, `FileStoreAdapter`, and zero-dep `RedisStoreAdapter`).
  - `djinn-llm/` (`@djinn-ai/llm`) — depends on `@djinn-ai/core` + `ajv` (includes `Dispatcher`, `DispatcherTool`, `selectFields`, `redactValue`).
  - `djinn-decision/` (`@djinn-ai/decision`) — depends only on `@djinn-ai/core`.
  - `djinn-agent/` (`@djinn-ai/agent`) — depends on `@djinn-ai/core` + `@djinn-ai/llm`.
  - `djinn-mcp/` (`@djinn-ai/mcp`) — depends on `@djinn-ai/core` + `@djinn-ai/llm`.
  - *Internal / workspace-private (excluded from root production build):* `djinn-rag/` (`@djinn-ai/rag`, `"private": true`).
- **Local examples:** `examples/` is gitignored and used for local manual verification against real LLM/MCP endpoints.
- **Shell execution:** Each command tool call runs in a fresh shell session (working directory changes do not persist across calls). Use root workspace scripts (`npm run build`, `npm run check`, `npm test`, `npm run pack:check`) or `-w @djinn-ai/<pkg>`.
- **Workspace cleanliness:** Do not write temporary `.*.log` files or ad-hoc debug scripts into `./`. Keep scratch files in the Antigravity conversation scratch directory.

## Architecture

### Core runtime and package boundaries

- Keep each package's public API small and export it explicitly from `src/index.ts`.
- Keep `@djinn-ai/core` independent of model providers, Express, and storage backends. Express is an optional peer; never import it at runtime from core packages.
- Use strict TypeScript (`strict: true`, `exactOptionalPropertyTypes: true`, explicit `rootDir: "src"`), compiled ESM/CommonJS JavaScript, and `.d.ts`/`.d.cts` declarations.
- Djinn is the harness: keep transport, timeouts, per-instance rate limiting, response decoding/schema validation, operational error normalization, token usage/latency accounting (`ModelUsage`), redacted diagnostics, and execution bookkeeping inside the library. Keep unexpected programming errors visible through the parent failure/recovery contract; never hide them as ordinary model unavailability or automatically retry external operations.

### Models, intent extraction, and flow routing

- Both `DjinnLlm` and `DjinnDecision` share the unified `{ flows, model, store, state?, logger?, ... }` constructor with concrete provider model classes (`OpenAIModel`, `GeminiModel`, `AnthropicModel`, `TypesafeDecisionModel`, `GeminiDecisionModel`).
- Before each flow selection in `@djinn-ai/llm`, extract a short transient user intent (512-token response budget, 160-character safety limit; no exact word-count rejection), then select using original input, intent, active flow, waiting instructions, concise parameterless flow tools, immediate previous reply (capped at 512 chars), and last 2 flow transitions.
- Flows own transitions; the model selects only registered, currently permitted flows (flows with `routable: false` are excluded from idle routing but remain delegatable via `delegate()` and runnable via `execute()`).
- Operational selection failures stay out of semantic conversation memory. Ambiguity uses `clarification_required`, preserves frames, and rotates the token without running steps.
- Per-instance rate limiting lives on `LlmModel` and honors provider cooldowns; never automatically retry model requests.
- `LlmModel` surfaces `ModelUsage` (`inputTokens`, `outputTokens`, `totalTokens`, optional `cachedTokens`, `latencyMs`) on `ModelResponse`, `ActResult`, `AgentResult`, and `EventStream` (`model.usage`).

### Steps, transitions, delegation, substeps, tooling, agents, MCP server, and RAG

- Steps implement `onExecute` and optional `onUndo` (plus optional `onResume`, `onClarify`, `onReselect`, `onCancel`). Step/substep `instructions?: string` is optional (prepended to `model.respond()`/`model.act()` when present). `instructions: string` is required on `wait` transitions, `model.respond()`, and `model.act()`. Sensitive waits (`Step.wait({ sensitive: true, escapeOn? })`) support optional JSON-serializable `escapeOn: { keywords?: string[]; patterns?: string[] }` guards that suspend sensitive shielding for a turn and route matching escape input normally.
- Provide pure transition helpers (`next`, `wait`, `complete`, `fail`, `delegate`, `restart`) and `Step.*` / `Flow.*` helpers from `@djinn-ai/core` (re-exported by `@djinn-ai/llm` and `@djinn-ai/decision`).
- `delegate({ flow?, step?, next, input? })` completes the calling step, suspends the parent frame at `next` (`delegated: true`, max depth 16), runs the target flow/step, and automatically executes `next` with the child's `result` (skipping `onResume`).
- `SubStep` runs inside one parent invocation via `context.runSubStep()`; local data only, no transitions, persistence, or compensation.
- `InteractionDeadline` bounds model work and exposes cooperative `context.signal` (`AbortSignal`) to steps and substeps.
- Tooling in `@djinn-ai/llm`: `Mcp.provide()` discovers tools once via Streamable HTTP / JSON-RPC `tools/list` into inner `Tool` instances (supporting SSE, `initialize`, `mcp-session-id`, `MCP-Protocol-Version` `2025-06-18` negotiation/header, `isError` detail, and `close()`); `CodeTool` runs in-process JS/TS tools and `LocalTool` runs stdio tools (each defining 1 tool, with optional `suspend: true`); `Toolbox` is the sole scope manager (`enable()` allowlist / `disable()` denylist returning immutable `Toolbox` views) composing `Mcp | Tool | LocalTool | CodeTool` and pairing with `model.act()` / `toolbox.call()`.
- Bounded multi-turn agent loops live in `@djinn-ai/agent` (`Agent` factory returning `StatefulAgent` by default or `StatelessAgent` when `stateless: true`), with built-in `Agent.defaultTools` (`clarify`, `confirm`), suspendable tools, native multi-turn tool history, opt-in lifecycle security hooks (`preModel`, `preToolUse`, `postToolUse`, `postModel` with 3 automatic streaming/non-streaming modes), `AgentStore` persistence, bounded by `maxTurns` and `signal`, with zero silent retries.
- `@djinn-ai/mcp` (`McpServer`) serves any `Toolbox` over Streamable HTTP / JSON-RPC 2.0 (`2025-06-18` default, `2025-03-26` compat, CORS `mcp-protocol-version`) via `middleware()`, `nodeHandler()`, or framework-agnostic `handle()`.
- Secret-blind HTTP tools in `@djinn-ai/llm` (re-exported by `@djinn-ai/agent`): `Dispatcher`, `DispatcherTool` (`extends CodeTool`), `selectFields`, and `redactValue` build template-driven HTTP tools for any `Toolbox`, with fail-fast placeholder validation (`args`, `memory`, `vault`, `resolved`), context-aware safe hydration, SSRF/redirect protection, allowlist projection (`select`), and automatic recursive response redaction (`redactKeys`).
- `@djinn-ai/rag` (`Rag`) provides chunkers (`TextChunker`, `MarkdownChunker`), embeddings (`OpenAIEmbeddingModel`, `GeminiEmbeddingModel`), vector stores (`MemoryVectorStore`, `JsonVectorStore` with hybrid vector+BM25 RRF), rerankers (`HttpReranker`, `LlmReranker`), grounded generation, and `Rag.asTool()`.

## Persistence and safety

- **Port & Adapter storage:** `StoreAdapter` (`@djinn-ai/core`) is the schema-agnostic 4-method persistence port (`exclusive`, `load`, `save`, `delete`). Built-in adapters in `@djinn-ai/core` are `FileStoreAdapter` (single-process atomic JSON files), `RamStoreAdapter` (in-RAM deep-cloned JSON records), and `RedisStoreAdapter` (zero-dep RESP2 TCP/TLS client with distributed `SET NX PX` locks + Lua renewal/release). All adapters are verified by the shared conformance suite (`djinn-core/tests/store-contract.mjs`). Domain stores wrap any `StoreAdapter`: `FlowStore` (`@djinn-ai/core`, validates `FlowSession`), `AgentStore` (`@djinn-ai/agent`, validates `AgentSession`), `MemoryStore` (`@djinn-ai/core`, ID-bound tagged key-value pairs with `get`, `getAll`, `getByTag`, `search`, `snapshot`, `set`, `deleteKey`, `clear`, plus `memoryTools()` in `@djinn-ai/llm`/`@djinn-ai/agent`), and `InteractionStore` (`@djinn-ai/core`, optional append/read-only per-session transcript store wired via `interactions` on `DjinnLlm`, `DjinnDecision`, and `Agent` with `list`, `count`, `clear`, automatic per-turn recording, `sensitive: true` redaction, and `deleteSession()` cleanup).
- Generate random opaque continuation tokens and persist only SHA-256 hashes. Consume a token durably before executing work; rotate after each accepted interaction.
- Serialize session operations via `StoreAdapter.exclusive()`. Never automatically retry uncertain or failed external operations. Recovery (`recover()`, `rollback()`) is a trusted application operation.
- Store JSON-compatible session data only (`State`). Diagnostics always redact secrets and credentials; never add continuation tokens to model requests.
- Validate persisted schemas and identifiers. Reject unsupported versions explicitly.
- Preserve user changes and do not publish packages or deploy services without explicit instruction.

## Verification

- All workspace library tests use deterministic stubs through compiled exports and make no paid model calls.
- Run `npm run build`, `npm run check`, `npm test`, and `npm run pack:check` from the repo root before considering changes complete.
