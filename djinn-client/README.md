# `@djinn-ai/client`

Zero-dependency universal browser & Node.js SSE + session client for `@djinn-ai/*` HTTP endpoints, with optional React hooks at `@djinn-ai/client/react`.

```ts
import { DjinnClient } from '@djinn-ai/client';

const client = new DjinnClient({ url: '/api/chat' });
const res = await client.send('Hello!', {
  onDelta: text => process.stdout.write(text),
  onEvent: ev => console.log(ev.type),
});
```

```tsx
import { useDjinnAgent } from '@djinn-ai/client/react';

const { messages, streamingText, status, send, abort, reset } = useDjinnAgent({ url: '/api/agent' });
```
