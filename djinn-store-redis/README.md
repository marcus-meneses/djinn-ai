# `@djinn-ai/store-redis`

Zero-extra-dependency distributed Redis `StoreAdapter` for `@djinn-ai/core` (`FlowStore`) and `@djinn-ai/agent` (`AgentStore`).

## Highlights

- **Plugs into `FlowStore` and `AgentStore`:** Implements the 4-method `StoreAdapter` port (`exclusive`, `load`, `save`, `delete`) with atomic JSON record storage and distributed locks.
- **Distributed locking:** Acquires per-session locks via `SET <prefix>:lock:<id> <token> NX PX <lockTtlMs>`, renews leases automatically during long-running operations, and releases via atomic Lua compare-and-delete.
- **Zero third-party dependencies:** Includes a built-in Node.js `node:net`/`node:tls` RESP2 client supporting `AUTH` (password & Redis 6+ ACL username/password), `SELECT` db, `redis://` / `rediss://` URLs, and automatic reconnect — or pass an existing `client` implementing `RedisClientLike` (e.g., `ioredis`).

## Usage

```ts
import { FlowStore } from '@djinn-ai/core';
import { RedisStoreAdapter } from '@djinn-ai/store-redis';

const adapter = new RedisStoreAdapter({
  host: '127.0.0.1',
  port: 6379,
  password: process.env.REDIS_PASSWORD,
  keyPrefix: 'djinn:flows',
});

const store = new FlowStore(adapter);
// Pass `store` to DjinnLlm / DjinnDecision (or `new AgentStore(adapter)` to Agent).
// On shutdown:
await adapter.close();
```
