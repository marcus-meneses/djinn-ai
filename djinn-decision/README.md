# djinn-decision

Zero-extra-dependency, deterministic Decision-API flow runtime built on `djinn-core`.

## Exports
- `DjinnDecision` (aliased as `DjinnLite`) — Single-pass Decision-routed flow runtime with ambiguity/confidence guardrails.
- `DecisionModel`, `TypesafeDecisionModel`, `GeminiDecisionModel` — Models for `typesafe` and `gemini` Decisions APIs (`respond`, `noul`, `choice`, `score`).
- Re-exports `djinn-core` primitives (`Step`, `SubStep`, `JsonFileStore`, `DjinnError`).
