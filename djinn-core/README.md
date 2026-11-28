# Djinn Core (`djinn-core`)

**LLM-powered conversations. Explicit application flows.**

Djinn Core is a provider-independent, persistent TypeScript workflow runtime for conversational applications. You define flows, steps, and interruption policies; Djinn owns intent extraction, flow routing, model transport, rate limiting, typed response validation, session persistence, and rotating continuation tokens.

- **Explicit state machine** — steps control all transitions (`next`, `wait`, `complete`) and compensation (`onUndo`).
- **Rich step lifecycle hooks** — `onExecute`, `onUndo`, `onResume`, `onClarify`, `onReselect`, and `onCancel`.
- **Midway flow restarting & interruptions** — suspend/resume frames, compensate/rollback sagas, or restart an active flow midway with automatic rollback.
- **Built-in LLM harness** — supports OpenAI-compatible and Google Gemini endpoints with shared process-local rate limiting, typed JSON Schema response contracts (`context.model.respond()`), and opt-in unredacted traffic diagnostics.
- **Explicit configuration** — `djinn-core` never reads `.env` files or `process.env`; all model credentials and connection settings are passed explicitly by the consuming application.
- **Ready to integrate** — optional Express middleware, atomic single-process `JsonFileStore`, and typed ESM/CommonJS exports for Node.js 20+.

> **Status:** Early development. The package supports local tarball installation (`npm pack`). `JsonFileStore` supports a single Node.js process; implement `SessionStore` for multi-process deployments.

---

## Installation

```sh
npm install djinn-core
# Express integration is optional:
npm install express
```

From a local checkout, run `npm ci && npm pack` inside `djinn-core/` and install `djinn-core-0.1.0.tgz`. Requires **Node.js 20+**.

---

## Quick Start

```ts
import express, { type ErrorRequestHandler } from 'express';
import {
  Djinn,
  DjinnError,
  JsonFileStore,
  type Flow,
  type Model,
  type Step,
  type StepContext,
  type StepResult,
  type ResumeContext,
  type ResumeResult,
} from 'djinn-core';

const askStep: Step = {
  instructions: 'Ask what name to use, then wait for the answer.',
  onExecute: ({ state }: StepContext): StepResult => {
    state.draft = true;
    return { type: 'wait', resume: 'hello', output: 'Your name?' };
  },
  onUndo: ({ state }: StepContext) => {
    delete state.draft;
  },
};

const helloStep: Step = {
  instructions: 'Expect a personal name and greet the user with it.',
  onResume: (ctx: ResumeContext): ResumeResult => ({
    type: 'wait',
    output: `${ctx.interruptionOutput} Back to your greeting — what name should I use?`,
  }),
  onClarify: () => ({
    type: 'wait',
    output: 'I did not catch your name. What name should I use?',
  }),
  onExecute: ({ input, state }: StepContext): StepResult => {
    delete state.draft;
    return { type: 'complete', output: `Hello, ${input}!` };
  },
  onUndo: () => {},
};

const greetFlow: Flow = {
  id: 'greet',
  description: 'Ask for a name and greet the user',
  initial: 'ask',
  steps: { ask: askStep, hello: helloStep },
};

// All configuration is supplied explicitly by the application.
const model: Model = {
  provider: 'openai-compatible', // or 'openai' | 'gemini' | 'gemini-compatible'
  baseURL: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKey: 'your-api-key',
  timeoutMs: 30_000,
};

const agent = new Djinn(model, [greetFlow], {
  store: new JsonFileStore('.djinn/sessions'),
  tokenTtlMs: 30 * 60_000,
  maxSteps: 100,
  interactionTimeoutMs: 30_000,
  initialState: {},
});

const app = express();
const errors: ErrorRequestHandler = (error, _req, res, _next) => {
  const failure = error instanceof DjinnError ? error : new DjinnError('INTERNAL_ERROR', 'Interaction failed');
  res.status(failure.statusCode).json({
    error: {
      code: failure.code,
      message: failure.message,
      ...(failure.sessionId ? { sessionId: failure.sessionId } : {}),
    },
  });
};

app.post('/agent', agent.middleware(), errors);
app.listen(3000);
```

---

## Step Lifecycle

Every registered `Step` — whether defined as a plain object literal (`const s: Step = { ... }`), `class ... implements Step`, or `class ... extends Step` — must declare nonempty natural-language `instructions` and implement `onExecute` and `onUndo`. Four optional lifecycle hooks provide fine-grained control over interruptions, clarification, restarts, and cancellation:

| Method | Required | When it runs |
| --- | --- | --- |
| `onExecute(context: StepContext)` | Yes | Runs the step and returns `{ type: 'next', step }`, `{ type: 'wait', resume, output }`, or `{ type: 'complete', output?, result? }`. Receives `context.interruptedBy` if the frame was suspended since its last run. |
| `onUndo(context: StepContext, result: Json)` | Yes | Runs in reverse order for completed steps during `rollback()`, `compensate` interruption, or midway flow restart. Developers must invalidate any application `state` mutations here. |
| `onResume?(context: ResumeContext)` | No | Runs immediately when an interrupting flow finishes and pops a suspended frame back to `active` (without passing the interrupting user input to `onExecute`). May return `void`, `{ type: 'wait', resume?, output? }`, `{ type: 'next', step, output? }`, or `{ type: 'complete', output?, result? }`. |
| `onClarify?(context: ClarifyContext)` | No | Runs when a waiting step receives a `clarification_required` or `no_match` routing outcome (`wait` / `next` / `complete` / `void`). |
| `onReselect?(context: ReselectContext)` | No | Runs **before** rollback when the router re-selects the currently active flow midway. Return `{ type: 'wait', output? }` to absorb panic retyping without rolling back, `{ type: 'next' }` / `{ type: 'complete' }` to redirect, or `void` / `{ type: 'restart' }` to perform pre-rollback maintenance and proceed with rollback + restart. |
| `onCancel?(context: CancelContext)` | No | Runs on the active step **after** `onUndo` completes during `rollback`, `compensate` interruption, or midway restart (`reason: 'rollback' | 'interrupted' | 'restarted'`), optionally returning `{ output }`. |

---

## Model Configuration, Intent & Lean Routing

The first `Djinn` constructor argument is a `Model` configuration object (never persisted in session snapshots or logged in ordinary diagnostics):

- `provider`: `'openai-compatible'` | `'openai'` | `'gemini'` | `'gemini-compatible'`
- `baseURL`: API root or full completion endpoint (OpenAI `/v1/chat/completions` and Gemini `/v1beta/models/<id>:generateContent` are resolved automatically)
- `model`: model identifier
- `apiKey?`: sent via `Authorization: Bearer <key>` (OpenAI) or `x-goog-api-key: <key>` (Gemini)
- `headers?`: additional HTTP headers
- `timeoutMs?`: per-request HTTP timeout (default `30_000`)
- `rateLimit?`: process-wide shared budget (`requestsPerMinute`, `maxConcurrent`, `cooldownMs`, `maxWaitMs`) or `false` to disable

### Two-step routing
1. **Intent extraction:** Extracts a short action phrase (e.g., `hi` → `greet`) using only the current input, waiting step instructions, and up to 256 characters of `previousReply`.
2. **Flow selection:** Selects a single parameterless tool (`select_<flow>`, `continue`, `no_match`, or `clarify`) using current input, extracted intent, active flow, waiting step instructions, `previousReply` (capped at 512 chars), the last 2 flow transitions (`recentFlows`), and permitted flow descriptions. Full conversation history, application state, and execution history stay out of routing.
3. **No automatic retries:** Provider errors, timeouts, refusals, and malformed responses return a safe `selection_failed` outcome with a durably rotated continuation token without executing any step. Operational selection failures never enter semantic conversation memory.

---

## Interruptions & Midway Flow Restarting

- **Explicit interruptions:** A flow declares `interrupts: { targetFlowId: 'suspend' | 'compensate' }`.
  - `'suspend'`: pauses the active frame on `session.suspended`, runs the interrupting flow, then pops and resumes the suspended frame (invoking `onResume` if defined).
  - `'compensate'`: rolls back the active frame (`onUndo` in reverse order → `onCancel`), archives it as `terminated`, and starts the interrupting flow.
- **Midway flow restarting:** If the router re-selects the already-active flow, Djinn invokes `onReselect` (if defined). Unless `onReselect` absorbs/redirects it, Djinn rolls back the active frame (`onUndo` → `onCancel` with `reason: 'restarted'`) and starts a fresh frame from `flow.initial`.

---

## Model Calls Inside Steps & SubSteps

- **`context.model.respond(instructions, input, schema?)`**: Scoped LLM calls inside steps and substeps that share the runtime's credentials, rate limiter, deadline, and diagnostics. When a JSON Schema (`ResponseSchema<T>`) is provided, Djinn appends schema guidance, strips markdown fences, validates the response, and returns `{ ok: true, value }` or `{ ok: false, problem }` without requiring `try/catch`.
- **`SubStep` (`context.runSubStep(substep, input)`)**: Extend `SubStep<Input, Result>` with `instructions` and `run(context)`. Substeps are parent-owned local execution units with no flow transitions, persistence, or independent compensation. Always `await` every substep call.

---

## Programmatic Execution, Rollback & Recovery

```ts
// Headless or in-session execution without routing LLM calls
const exec = await agent.execute({ flow: 'greet', input: { source: 'cron' } });

// Programmatic rollback of the active flow (runs onUndo in reverse + onCancel)
await agent.rollback(sessionId);

// Trusted administrative recovery (never expose as an unauthenticated public endpoint)
const recovered = await agent.recover(sessionId, {
  run: { action: 'retry' }, // or { action: 'complete', outcome: { type: 'complete', output: 'ok' } }
  retryCompensation: true,
});
```

---

## HTTP Contract, Persistence & Security

- **Express middleware (`agent.middleware(options?)`)**: Owns JSON parsing, size/length validation (`bodyLimitBytes`, `maxInputLength`), and returns `200` for normal outcomes (`executed`, `clarification_required`, `no_match`) or the problem's HTTP status with `Retry-After` on `selection_failed`.
- **Continuation tokens**: Random opaque tokens (`<sessionId>.<secret>`). Only SHA-256 hashes are persisted. Tokens are consumed durably before work starts and rotated on every accepted turn.
- **Persistence (`SessionStore`)**: `exclusive(id, operation)` serializes concurrent operations per session; `save(session)` writes atomically. `JsonFileStore` provides single-process promise-chain locking and atomic temp-file + `fsync` + `rename` replacement. Implement `SessionStore` with database/Redis locks for multi-process deployments.
- **Cooperative deadlines**: Optional `interactionTimeoutMs` bounds model HTTP work and prevents new steps/compensations after expiry without abandoning running external side effects.
- **Diagnostics**: Structured `Logger` instances receive sanitized events with correlation IDs and automatic secret redaction.

---

## Testing & Verification

```sh
npm run check       # TypeScript strict typecheck
npm test            # Deterministic unit & crash-recovery suite (no paid LLM calls)
npm run pack:check  # Builds and verifies clean ESM/CJS tarball packaging
```
