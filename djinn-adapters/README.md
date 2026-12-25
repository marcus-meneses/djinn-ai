# `@djinn-ai/adapters`

Swappable `StoreAdapter` implementations for `@djinn-ai/core` exposed as isolated subpath exports with zero dependency bleed:

- `@djinn-ai/adapters/file` — `FileStoreAdapter` (single-process atomic JSON files, 0 extra deps)
- `@djinn-ai/adapters/redis` — `RedisStoreAdapter`, `RespRedisClient` (distributed Redis RESP2 client + Lua locks, 0 extra deps)
- `@djinn-ai/adapters/memoir` — `MemoirStoreAdapter` (native Memoir MCP backend with freeform namespaces + lease locks; optional peer `@djinn-ai/mcp`)
- `@djinn-ai/adapters/postgres` — `PostgresStoreAdapter` (PostgreSQL `JSONB` + `pg_advisory_lock` with `AsyncLocalStorage` connection reuse; optional peer `pg`)
- `@djinn-ai/adapters/mysql` — `MysqlStoreAdapter` (MySQL 8.0+ `JSON` + 64-char SHA-256 `GET_LOCK`/`RELEASE_LOCK` with `AsyncLocalStorage` connection reuse; optional peer `mysql2`)
