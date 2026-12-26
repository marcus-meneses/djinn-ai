# `@djinn-ai/evals`

Dev-time prompt, flow-routing, and tool-call regression runner & CLI for `@djinn-ai/*` built on `EventStream` (`flow.selected`, `agent.tool.start`, `model.usage`) and `model.eval()` / `model.rate()`.

```bash
npx @djinn-ai/evals ./evals/checkout.mjs --out report.json --baseline prev.json --fail-on-regression
```
