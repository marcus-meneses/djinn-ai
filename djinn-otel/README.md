# `@djinn-ai/otel`

Lightweight OpenTelemetry tracing bridge for any `@djinn-ai/*` runtime (`DjinnLlm`, `DjinnDecision`, `Agent`, `AgentManager`, `LlmModel`, or `EventStream`).

```ts
import { trace } from '@opentelemetry/api';
import { attachOtel } from '@djinn-ai/otel';

const detach = attachOtel(manager, {
  tracer: trace.getTracer('my-service'),
  recordInputs: false, // default: safe by default, never records raw tool args
});
```
