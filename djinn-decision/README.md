# `@djinn-ai/decision`

Zero-extra-dependency Decision-API flow runtime built on `@djinn-ai/core`.

## Highlights

- **`DjinnDecision`** — unified `{ flows, model, store, state?, logger?, stream? }` constructor supporting all `@djinn-ai/core` primitives (typed `State<Schema>`, optional `onUndo`, `Step.next`, `Step.wait` with `sensitive: true`, `Flow.complete`, `Flow.fail`, `Flow.delegate`, `Flow.restart`, `onResume`, `onClarify`, `onReselect`, `onCancel`, `context.signal`, `context.emit`, and `.on()` streaming).
- **Concrete decision models** — `TypesafeDecisionModel` and `GeminiDecisionModel` exposing `respond()`, `eval()` (alias for `noul()`), `noul()`, `choice()`, and `score()`.

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
