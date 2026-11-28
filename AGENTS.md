# Djinn AI development guide

Treat `instructions` as the foundational product brief and this file (`AGENTS.md`) as the authoritative specification for evolved runtime contracts across the `@djinn-ai/*` monorepo.

## Workspace operations

- **Repository layout:** Root `package.json` manages four publishable npm workspaces:
  - `djinn-core/` (`@djinn-ai/core`) — zero runtime dependencies.
  - `djinn-llm/` (`@djinn-ai/llm`) — depends on `@djinn-ai/core` + `ajv`.
  - `djinn-decision/` (`@djinn-ai/decision`) — depends only on `@djinn-ai/core`.
  - `djinn-agent/` (`@djinn-ai/agent`) — depends on `@djinn-ai/core` + `@djinn-ai/llm`.
- **Local examples:** `examples/` is gitignored and used for local manual verification against real LLM/MCP endpoints.
- **Shell execution:** Each command tool call runs in a fresh shell session (working directory changes do not persist across calls). Use root workspace scripts (`npm run build`, `npm run check`, `npm test`, `npm run pack:check`) or `-w @djinn-ai/<pkg>`.
- **Workspace cleanliness:** Do not write temporary `.*.log` files or ad-hoc debug scripts into `./`. Keep scratch files in the Antigravity conversation scratch directory.

## Architecture

### Core runtime and package boundaries

- Keep each package's public API small and export it explicitly from `src/index.ts`.
- Keep `@djinn-ai/core` independent of model providers, Express, and storage backends. Express is an optional peer; never import it at runtime from core packages.
- Use strict TypeScript (`strict: true`, `exactOptionalPropertyTypes: true`, explicit `rootDir: "src"`), compiled ESM/CommonJS JavaScript, and `.d.ts`/`.d.cts` declarations.
- Djinn is the harness: keep transport, timeouts, per-instance rate limiting, response decoding/schema validation, operational error normalization, redacted diagnostics, and execution bookkeeping inside the library. Keep unexpected programming errors visible through the parent failure/recovery contract; never hide them as ordinary model unavailability or automatically retry external operations.

### Models, intent extraction, and flow routing

- Both `DjinnLlm` and `DjinnDecision` share the unified `{ flows, model, store, state?, logger?, ... }` constructor with concrete provider model classes (`OpenAIModel`, `GeminiModel`, `TypesafeDecisionModel`, `GeminiDecisionModel`).
- Before each flow selection in `@djinn-ai/llm`, extract a short transient user intent (512-token response budget, 160-character safety limit; no exact word-count rejection), then select using original input, intent, active flow, waiting instructions, concise parameterless flow tools, immediate previous reply (capped at 512 chars), and last 2 flow transitions.
- Flows own transitions; the model selects only registered, currently permitted flows (flows with `routable: false` are excluded from idle routing but remain delegatable via `delegate()` and runnable via `execute()`).
- Operational selection failures stay out of semantic conversation memory. Ambiguity uses `clarification_required`, preserves frames, and rotates the token without running steps.
- Per-instance rate limiting lives on `LlmModel` and honors provider cooldowns; never automatically retry model requests.

### Steps, transitions, delegation, substeps, and tooling

- Steps implement `onExecute` and `onUndo` (and optional `onResume`, `onClarify`, `onReselect`, `onCancel`). Step/substep `instructions?: string` is optional (prepended to `model.respond()`/`model.act()` when present). `instructions: string` is required on `wait` transitions, `model.respond()`, and `model.act()`.
- Provide pure transition helpers (`next`, `wait`, `complete`, `delegate`, `restart`) from `@djinn-ai/core` (re-exported by `@djinn-ai/llm` and `@djinn-ai/decision`).
- `delegate({ flow?, step?, next, input? })` completes the calling step, suspends the parent frame at `next` (`delegated: true`, max depth 16), runs the target flow/step, and automatically executes `next` with the child's `result` (skipping `onResume`).
- `SubStep` runs inside one parent invocation via `context.runSubStep()`; local data only, no transitions, persistence, or compensation.
- `InteractionDeadline` bounds model work and exposes cooperative `context.signal` (`AbortSignal`) to steps and substeps.
- Tooling in `@djinn-ai/llm`: `Mcp.provide()` discovers tools once via Streamable HTTP / JSON-RPC `tools/list` into inner `Tool` instances (supporting SSE, `initialize`, `mcp-session-id`, `isError` detail, and `close()`); `LocalTool` runs stdio tools; `.enable()` / `.disable()` return immutable `Mcp` / `LocalTool` instances; `Toolbox` composes `Mcp | LocalTool` and pairs with `model.act()` / `toolbox.call()`.
- Bounded multi-turn agent loops live in `@djinn-ai/agent` (`Agent`), invoked inside normal steps/substeps or standalone, bounded by `maxTurns` and `signal`, with zero silent retries.

## Persistence and safety

- Generate random opaque continuation tokens and persist only SHA-256 hashes. Consume a token durably before executing work; rotate after each accepted interaction.
- Serialize session operations and use atomic file replacement. `JsonFileStore` supports one Node.js process only.
- Never automatically retry uncertain or failed external operations. Recovery (`recover()`, `rollback()`) is a trusted application operation.
- Store JSON-compatible session data only (`State`). Diagnostics always redact secrets and credentials; never add continuation tokens to model requests.
- Validate persisted schemas and identifiers. Reject unsupported versions explicitly.
- Preserve user changes and do not publish packages or deploy services without explicit instruction.

## Verification

- All workspace library tests use deterministic stubs through compiled exports and make no paid model calls.
- Run `npm run build`, `npm run check`, `npm test`, and `npm run pack:check` from the repo root before considering changes complete.
