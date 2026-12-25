# `@djinn-ai/core`

Zero-dependency, crash-safe conversational flow state-machine engine for Node.js and TypeScript.

## Features

- **`DjinnEngine`** — durable step execution, pre/post side-effect checkpoints, optional reverse `onUndo` compensation (defaults to a no-op for read-only/prompt steps), `createSession()` (bootstrap pre-seeded sessions with zero model calls), `recover()`, `rollback()`, and headless `execute()`.
- **Flow & step delegation** — `Flow.delegate({ flow?, step?, next, input? })` suspends the parent frame, runs the child flow/step across turns, and resumes `next` automatically with the child's `result`. Set `routable: false` on helper flows that should only be entered via `delegate()` or `execute()`.
- **Transition helpers** — `Step.next({ step?, ... })` (omitting `step` advances sequentially through `flow.steps`), `Step.wait({ resume, instructions?, sensitive?, ... })` (`sensitive: true` bypasses routing and redacts input from persisted snapshots and conversation memory), `Flow.complete()`, `Flow.fail()` (clean business failure with automatic reverse `onUndo`), `Flow.delegate()`, and `Flow.restart()`.
- **Interruptions & hooks** — `interrupts: { target: 'suspend' | 'compensate' }`, `onResume`, `onClarify`, `onReselect`, `onCancel`.
- **Event streaming** — `EventStream`, `.on(event, handler)` (with unsubscribe), `context.emit(event)`, and per-call `onEvent` isolated via `AsyncLocalStorage` without altering execution or persistence.
- **Safe state & deadlines** — JSON-only typed `State<Schema>`, hashed rotating continuation tokens, schema-agnostic 4-method `StoreAdapter` (`exclusive`, `load`, `save`, `delete`), `RamStoreAdapter` (default in-memory adapter; see `@djinn-ai/adapters` for `/file`, `/redis`, `/memoir`, `/postgres`, `/mysql`), `FlowStore` / `FlowSession`, `MemoryStore`, `InteractionStore`, `deleteSession()`, `ModelUsage` / `model.usage` events, `InteractionDeadline` & `RunScope` (`runWithScope`, `getSignal`, `getLocals`, `getRemainingMs`), redacted `Diagnostics`/`Logger`, and optional Express middleware (`createMiddleware`).

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
