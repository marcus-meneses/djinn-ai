# Sybil development guide

Treat `instructions` as the foundational product brief and this file (`AGENTS.md`) as the authoritative specification for evolved runtime contracts. Build and maintain the reusable TypeScript npm package in `sybil/` and keep the consuming application in `example/`.

## Workspace and Antigravity operations

- **Repository layout:** There is no root `package.json`. `sybil/` is the standalone publishable library package; `example/` is an npm workspace (`example/backend` and `example/frontend`) that consumes `sybil` via the packed tarball `sybil/sybil-0.1.0.tgz`.
- **Shell execution:** Each command tool call runs in a fresh shell session (working directory changes do not persist across calls). Use `npm --prefix sybil <script>` / `npm --prefix example <script>` or chain `cd sybil && ...` within a single command.
- **Package synchronization:** Whenever `sybil/` public types or runtime behavior change, update and reinstall the tarball (`npm --prefix example run sync:sybil`) before running `example/` checks or builds.
- **Workspace cleanliness:** Do not write temporary `.*.log` files or ad-hoc debug scripts into `./`. Keep scratch files in the Antigravity conversation scratch directory.

## Architecture

### Core runtime and package boundaries

- Keep the public API small and export it explicitly from `src/index.ts`.
- Keep the runtime independent of model providers, Express, and storage backends. Express is an optional peer; never import it at runtime from the core.
- Sybil's Express integration owns JSON parsing and HTTP request validation. Example chat routes attach imported tracing, Sybil middleware, and an error handler. The backend serves only the API; run the frontend separately.
- Use strict TypeScript, compiled JavaScript and declarations, and ESM/CommonJS exports.
- Sybil is the harness: abstract most, ideally all, lower-level complexity so steps deal with instructions, responses, and business decisions. Keep transport, timeouts, rate limiting, response decoding/schema validation, operational error normalization, diagnostics, and execution bookkeeping inside Sybil. Sybil derives response guidance from contracts and emits normalized development message events; consuming applications never parse provider payloads for presentation. Steps supply domain instructions and response contracts, interpret typed responses, and choose their own transitions. Do not require application steps to repeat `try/catch`, `JSON.parse`, transport error-code inspection, or error-metadata copying. Keep unexpected programming errors visible through the parent failure/recovery contract; never hide them as ordinary model unavailability or automatically retry external operations.

### Model configuration, intent extraction, and flow routing

- The first `Sybil` constructor argument is LLM access configuration (provider, endpoint, model ID, credentials, headers and timeout). Sybil owns prompting and flow selection internally. Never require applications to implement `select()` or substitute keyword routing for an LLM in the real example.
- Before each flow selection, extract a short action describing user intent (for example, `hi` → `greet`) with the configured LLM, then select using both original input and intent. Keep intent transient and economical (short phrase, 512-token response budget to accommodate reasoning-enabled models, 160-character safety limit; no exact word-count rejection); prioritize the actual message and use step expectations only to resolve ambiguity. Both calls share pacing, diagnostics, and safe pre-execution failure handling. Optional interaction deadlines bound model work and prevent new application operations after expiry, without abandoning running side effects.
- Flows own transitions; the model selects only registered, currently permitted flows. Keep selection lean: current input, intent, active flow, waiting step instructions, concise flow tool descriptions, the immediate previous reply (capped at 512 characters), and the last 2 flow transitions. Keep full conversational history, application state, step IDs, and execution history out of selection; steps retain their richer context.
- Operational selection failures stay out of semantic conversation memory. Ambiguity uses a normal `clarification_required` outcome, preserves frames, and rotates the token without running steps.
- Limit model requests inside Sybil, sharing budgets across sessions in one process and honoring provider cooldowns. Keep rate limiting out of example routes; never automatically retry model requests.

### Steps, substeps, interruptions, and memory

- Every step must declare nonempty natural-language `instructions` and implement `run` and `undo`. Sybil includes waiting-step instructions during routing and owning-step instructions in model calls; substeps supply their own instructions. Routing selects stable, meaningfully named parameterless permitted-flow tools (such as `select_smalltalk`) plus `continue` or `no_match`, never flow IDs encoded in arguments. Persist execution and compensation progress before and after side effects.
- Steps use `context.model.respond()` with typed response contracts for application LLM calls so configuration, pacing and debug traffic stay in Sybil. The example validates names with the real LLM and uses an explicit suspending smalltalk flow; never consume smalltalk input as a resumed step's answer.
- A `SubStep` is invoked through `context.runSubStep()` inside one parent invocation. Its context and data are local; it has no flow transition, independent record, persistence, or automatic compensation. The parent owns re-querying with an ordinary `wait` transition. Await every substep; atomicity here means one parent execution unit, not a transaction over external systems.
- Conversation memory is bounded, version-1 compatible, and separate from execution history and subcontexts. Application business policy belongs in the example. Routing may wait for first-attempt admission; never resend provider requests automatically.
- Permit interruptions only through explicit flow relationships and only between steps. Preserve suspended frames.
- Store JSON-compatible session data only. Do not persist raw continuation tokens or secrets. Ordinary diagnostics exclude secrets; explicitly enabled `debugModelTraffic` development diagnostics log complete unredacted model HTTP traffic, as requested. Never add continuation tokens to model requests.

## Persistence and safety

- Generate random opaque continuation tokens and persist only hashes. Consume a token durably before executing work; rotate after each accepted interaction.
- Serialize session operations and use atomic file replacement. The JSON adapter supports one Node.js process only; do not claim distributed locking or exactly-once external effects.
- Never automatically retry an uncertain or failed external operation. Make failures and recovery requirements visible. Recovery is a trusted application operation, not a public unauthenticated HTTP endpoint.
- LLM selection failures before application work must preserve the flow boundary and return a durably rotated token with a distinct safe error. No-match outcomes must request clarification. Never restore consumed tokens or automatically repeat steps/compensations.
- Validate persisted schemas and identifiers. Reject unsupported versions explicitly.
- Preserve user changes and do not publish packages or deploy services without instructions.

## Verification and documentation

- Sybil library tests use deterministic model stubs through public compiled exports and make no paid model calls. The example's integration and browser tests must use a configured real LLM; do not add mock providers or injectable fetch options to the example.
- Cover transitions, waiting, restart, replay, concurrent token consumption, interruption, compensation failures, and storage failures.
- Run `npm run check`, `npm test`, and `npm run pack:check` from `sybil/` before considering implementation complete.
- Keep README and the external-package Express example aligned with the implemented HTTP and recovery contracts.
- Add abstractions only for demonstrated needs. Do not turn this into a distributed orchestration platform.
