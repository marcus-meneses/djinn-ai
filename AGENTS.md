# Djinn AI development guide

Treat `instructions` as the foundational product brief and this file (`AGENTS.md`) as the authoritative specification for evolved runtime contracts across the `@djinn-ai/*` monorepo.

## Workspace operations

- **Repository layout:** Root `package.json` manages ten publishable npm workspaces (`2.1.0`, no backwards-compatibility re-exports, all included in root `build`/`check`/`test`/`pack:check`):
  - `djinn-core/` (`@djinn-ai/core`) — zero runtime dependencies (`DjinnEngine`, `Flow`/`Step`/`SubStep`, `State`, `RunScope`, `ContentPart` multimodal helpers, `StoreAdapter`, `RamStoreAdapter`, `FlowStore`, `MemoryStore`, `InteractionStore`, `Diagnostics`, `EventStream`, JSON + SSE Express/Node middleware).
  - `djinn-models/` (`@djinn-ai/models`) — depends on `@djinn-ai/core` + `ajv` (`LlmModel`: `OpenAIModel`, `GeminiModel`, `AnthropicModel` with native `ContentPart[]` multimodal I/O; `DecisionModel`: `TypesafeDecisionModel`, `GeminiDecisionModel`; `BaseTool`, `ToolProvider`, `Toolbox`, `CodeTool`, `LocalTool`, `Dispatcher`, `DispatcherTool`, `selectFields`, `redactValue`, `memoryTools`).
  - `djinn-flows/` (`@djinn-ai/flows`) — depends on `@djinn-ai/core` + `@djinn-ai/models` with subpath exports `@djinn-ai/flows/llm` (`DjinnLlm`) and `@djinn-ai/flows/decision` (`DjinnDecision`).
  - `djinn-agent/` (`@djinn-ai/agent`) — depends on `@djinn-ai/core` + `@djinn-ai/models` (`Agent` factory returning `StatefulAgent` or `StatelessAgent`, `AgentManager` with handoffs & parallel/detached sorties, `AgentStore`, `.middleware()` JSON + SSE handlers, `maxMediaBytes` MCP image preservation).
  - `djinn-mcp/` (`@djinn-ai/mcp`) — depends on `@djinn-ai/core` + `@djinn-ai/models` (`Mcp` client, `Tool`, OAuth 2.1 client helpers, `McpServer` with RFC 9728 OAuth and native MCP image content block pass-through).
  - `djinn-adapters/` (`@djinn-ai/adapters`) — depends on `@djinn-ai/core` + optional peerDeps with isolated subpath exports: `/file` (`FileStoreAdapter`), `/redis` (`RedisStoreAdapter`, `RespRedisClient`), `/memoir` (`MemoirStoreAdapter`), `/postgres` (`PostgresStoreAdapter`), `/mysql` (`MysqlStoreAdapter`), plus `docker-compose.test.yml` & `npm run test:live`.
  - `djinn-skills/` (`@djinn-ai/skills`) — standalone dev-time CLI (`esbuild` bundler isolated from the core runtime packages) compiling any `Toolbox` into a single-file `.mjs` CLI + `SKILL.md` (+ optional `--compile` via Bun).
  - `djinn-otel/` (`@djinn-ai/otel`) — optional OpenTelemetry adapter (`attachOtel()`) mapping `EventStream` events and `model.usage` into GenAI semantic spans (`@opentelemetry/api` optional peer).
  - `djinn-client/` (`@djinn-ai/client`) — zero-dependency browser/edge SSE SDK (`DjinnClient`) + optional React hooks subpath (`@djinn-ai/client/react`: `useDjinn`, `useDjinnAgent`).
  - `djinn-evals/` (`@djinn-ai/evals`) — eval harness (`runEval()`, `compareBaseline()`, `formatEvalTable()`) + `djinn-evals` CLI for deterministic tool/route assertions, LLM-as-a-judge rubrics, and baseline regression diffs.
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
- Before each flow selection in `@djinn-ai/flows/llm`, extract a short transient user intent (512-token response budget, 160-character safety limit; no exact word-count rejection), then select using original input, intent, active flow, waiting instructions, concise parameterless flow tools, immediate previous reply (capped at 512 chars), and last 2 flow transitions.
- Flows own transitions; the model selects only registered, currently permitted flows (flows with `routable: false` are excluded from idle routing but remain delegatable via `delegate()` and runnable via `execute()`).
- Operational selection failures stay out of semantic conversation memory. Ambiguity uses `clarification_required`, preserves frames, and rotates the token without running steps.
- Per-instance rate limiting lives on `LlmModel` and honors provider cooldowns; never automatically retry model requests.
- `LlmModel` surfaces `ModelUsage` (`inputTokens`, `outputTokens`, `totalTokens`, optional `cachedTokens`, `latencyMs`) on `ModelResponse`, `ActResult`, `AgentResult`, and `EventStream` (`model.usage`), supports optional `maxInputBytes` (exact UTF-8 pre-flight check → `MODEL_INPUT_TOO_LARGE` 413 before `fetch()`) and `maxOutputTokens` (native provider cap, overridable non-mutating via `RunScope` with `per-call > Agent/DjinnLlm > Model`), keeps turn-1 string `input` unquoted for cross-turn prompt cache stability, and attaches Anthropic `cache_control: { type: 'ephemeral' }` breakpoints by default (`promptCache?: boolean`).

### Steps, transitions, delegation, substeps, tooling, agents, MCP server, and RAG

- Steps implement `onExecute` and optional `onUndo` (plus optional `onResume`, `onClarify`, `onReselect`, `onCancel`). Step/substep `instructions?: string` is optional (prepended to `model.respond()`/`model.act()` when present). `instructions: string` is required on `wait` transitions, `model.respond()`, and `model.act()`. Sensitive waits (`Step.wait({ sensitive: true, escapeOn? })`) support optional JSON-serializable `escapeOn: { keywords?: string[]; patterns?: string[] }` guards that suspend sensitive shielding for a turn and route matching escape input normally.
- Provide pure transition helpers (`next`, `wait`, `complete`, `fail`, `delegate`, `restart`) and `Step.*` / `Flow.*` helpers from `@djinn-ai/core` (re-exported by `@djinn-ai/flows/llm` and `@djinn-ai/flows/decision`).
- `delegate({ flow?, step?, next, input? })` completes the calling step, suspends the parent frame at `next` (`delegated: true`, max depth 16), runs the target flow/step, and automatically executes `next` with the child's `result` (skipping `onResume`).
- `SubStep` runs inside one parent invocation via `context.runSubStep()`; local data only, no transitions, persistence, or compensation.
- `InteractionDeadline` and the shared module-level `AsyncLocalStorage` `RunScope` (`runWithScope`, `getSignal()`, `getLocals()`, `getRemainingMs()`, `getMaxInputBytes()`, `getMaxOutputTokens()`) bound execution work via `timeoutMs` (instance-level and per-call on `interact()`, `execute()`, `agent.run()`, and `manager.run()`) and automatically propagate `AbortSignal`, optional `maxInputBytes`/`maxOutputTokens` limits, and read-only transient `locals` (untyped `Record<string, unknown>`, frozen `{}` outside a scope; never serialized, logged, or sent to models) across flows, steps, agents, models, and tools. External `signal` abort mid-step in `DjinnEngine` rolls back completed steps via `onUndo` (using `inheritSignal: false` while preserving `locals`), records an explicit `aborted` execution record / `lastInteraction`, and returns the session to `idle` / `waiting` with a rotated token.
- Tooling in `@djinn-ai/models` & `@djinn-ai/mcp`: `BaseTool` and `ToolProvider` live in `@djinn-ai/models`; `CodeTool`, `LocalTool`, `Dispatcher`/`DispatcherTool`, `selectFields`, `redactValue`, `memoryTools()`, and `Toolbox` live in `@djinn-ai/models`; `Mcp` (`extends ToolProvider`), `Tool` (`extends BaseTool`), and the 5 zero-dep OAuth 2.1 client helpers live alongside `McpServer` in `@djinn-ai/mcp`.
- `LlmModel.act()` and `Agent` support opt-in parallel tool calls (`allowParallelTools?: boolean`, default `false`) via `ActResult` `tool_batch` and `ActMessage` / `AgentHistoryEntry` `tool_batch` across OpenAI, Anthropic, and Gemini (JSON + SSE). `Agent.executeLoop()` executes a batch concurrently (`Promise.all`) **only** when every tool in the batch declares `annotations.readOnlyHint === true` and is non-suspending; otherwise runs sequentially, and guarantees zero unmatched `callId`s when a `suspend: true` tool appears in a batch.
- Bounded multi-turn agent loops, handoffs, and sorties live in `@djinn-ai/agent`:
  - `Agent` factory returns **`StatefulAgent`** by default (backed by `AgentStore`, defaulting to `RamStoreAdapter`) or **`StatelessAgent`** when `stateless: true` (ephemeral RAM per run, returns `history`). Any `Agent` may declare `onComplete?: (result: AgentResult) => void | Promise<void>` and `workers?: readonly StatelessAgent[]` (strictly `StatelessAgent` with `id`, `description`, and required `onComplete`; declaring `workers` attaches a built-in suspending `sortie` tool).
  - **`AgentManager`** coordinates both sequential conversational handoffs across `StatefulAgent` instances (`handoff`) and worker sorties when a managed agent returns a `sortie` suspension (parallel awaited or `wait: false` detached in an app-scoped `RunScope` with `inheritSignal: false`, optional `signal`, and `manager.drain()`).
- **Port & Adapter storage:** `StoreAdapter` and `RamStoreAdapter` live in `@djinn-ai/core`; non-RAM adapters live in `@djinn-ai/adapters/*` (`/file`, `/redis`, `/memoir`, `/postgres`, `/mysql`, all verified by `djinn-core/tests/store-contract.mjs`).

## Persistence and safety

- **Port & Adapter storage:** `StoreAdapter` (`@djinn-ai/core`) is the schema-agnostic 4-method persistence port (`exclusive`, `load`, `save`, `delete`). `RamStoreAdapter` lives in `@djinn-ai/core` (in-RAM deep-cloned JSON records — default when `store` is omitted on `DjinnEngine`, `FlowStore`, `AgentStore`, `MemoryStore`, `InteractionStore`, and `StatefulAgent`, never silently writing `.djinn/` files on disk). Durable/distributed adapters live in `@djinn-ai/adapters/*` (`/file`, `/redis`, `/memoir`, `/postgres`, `/mysql`). All adapters are verified by the shared conformance suite (`djinn-core/tests/store-contract.mjs`). Domain stores wrap any `StoreAdapter`: `FlowStore` (`@djinn-ai/core`, validates `FlowSession`), `AgentStore` (`@djinn-ai/agent`, validates `AgentSession`), `MemoryStore` (`@djinn-ai/core`, ID-bound tagged key-value pairs with `get`, `getAll`, `getByTag`, `search`, `snapshot`, `set`, `deleteKey`, `clear`, plus `memoryTools()` in `@djinn-ai/models`), and `InteractionStore` (`@djinn-ai/core`, optional append/read-only per-session transcript store wired via `interactions` on `DjinnLlm`, `DjinnDecision`, `StatefulAgent`, and `AgentManager` with `list`, `count`, `clear`, automatic per-turn recording, `sensitive: true` redaction, and `deleteSession()` cleanup).
- Generate random opaque continuation tokens and persist only SHA-256 hashes. Consume a token durably before executing work; rotate after each accepted interaction.
- Serialize session operations via `StoreAdapter.exclusive()`. Never automatically retry uncertain or failed external operations. Recovery (`recover()`, `rollback()`) is a trusted application operation.
- Store JSON-compatible session data only (`State`). Diagnostics always redact secrets and credentials; never add continuation tokens to model requests.
- Validate persisted schemas and identifiers. Reject unsupported versions explicitly.
- Preserve user changes and do not publish packages or deploy services without explicit instruction.

## Verification

- All workspace library tests use deterministic stubs through compiled exports and make no paid model calls.
- Run `npm run build`, `npm run check`, `npm test`, and `npm run pack:check` from the repo root before considering changes complete.
