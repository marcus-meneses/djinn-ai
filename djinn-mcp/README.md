# `@djinn-ai/mcp`

Unified Streamable HTTP [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) client (`Mcp`, `Tool`, OAuth 2.1 helpers) and framework-agnostic server (`McpServer`) built on `@djinn-ai/core` and `@djinn-ai/models`.

Expose any Djinn `Toolbox` (`CodeTool`, `LocalTool`, or federated `Mcp` clients) as a standards-compliant MCP Streamable HTTP endpoint — usable with **Express**, **Connect**, **Polka**, **Fastify**, **Koa**, **Hono**, or raw **`node:http`** without pulling Express into your runtime dependencies.

## Features

- **Zero framework lock-in:** Three thin adapters over one pure core:
  - `server.middleware()` — Express / Connect / Polka `(req, res, next)` handler (works with or without `express.json()` mounted ahead of it).
  - `server.nodeHandler()` — standard `node:http` `(req, res)` listener with automatic `AbortSignal` cancellation on client disconnect.
  - `server.handle(request)` — framework-agnostic `{ method, headers, body, signal } -> { status, headers, body }` handler for Fastify, Koa, Hono, serverless functions, and unit tests.
- **Reuses Djinn tooling:** Pass an existing `Toolbox` or an array of `[CodeTool, LocalTool, Mcp]` sources directly. Ajv schema validation, timeouts, and `AbortSignal` propagation come straight from `@djinn-ai/models`.
- **Streamable HTTP JSON-RPC 2.0:** Supports `initialize` (with `mcp-session-id` header), `notifications/initialized`, `ping`, `tools/list`, `tools/call` (with `structuredContent` + `isError: true` domain errors), `DELETE` session teardown, and `OPTIONS` CORS preflight.
- **Stateless by default, optional stateful sessions:** By default (`requireSession: false`), clients can call `tools/list` and `tools/call` directly with zero in-memory session storage. Opt into stateful sessions with `requireSession: true` to require `initialize` + `mcp-session-id` (and `DELETE` teardown).
- **Built-in guards:** Optional `authorize(req)` hook (`401`), configurable `cors` (automatically exposes `mcp-session-id`), `maxBodyBytes` limit (`413`), and Djinn `Logger` diagnostics.

## Usage

### Express / Express-like routers

```ts
import express from 'express';
import { CodeTool, Toolbox } from '@djinn-ai/models';
import { McpServer } from '@djinn-ai/mcp';

const weatherTool = new CodeTool({
  name: 'get_weather',
  description: 'Return current weather for a city.',
  inputSchema: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
  handler: ({ city }) => ({ city, tempC: 24, condition: 'sunny' }),
});

const mcp = new McpServer({
  name: 'weather-mcp',
  version: '1.0.0',
  toolbox: new Toolbox([weatherTool]),
  cors: true,
  // Optional: set requireSession: true to enforce stateful mcp-session-id handshakes
  authorize: (req) => req.headers['authorization'] === `Bearer ${process.env.MCP_API_KEY}`,
});

const app = express();
app.all('/mcp', mcp.middleware());
app.listen(3000);
```

### Raw `node:http`

```ts
import http from 'node:http';
import { McpServer } from '@djinn-ai/mcp';

const mcp = new McpServer({ toolbox: [weatherTool] });
http.createServer(mcp.nodeHandler()).listen(3000);
```

### Framework-agnostic `handle()` (Fastify / Hono / Koa / Serverless)

```ts
const response = await mcp.handle({
  method: req.method,
  headers: req.headers,
  body: req.body,
  signal: abortController.signal,
});
```

### Consuming with Djinn's `Mcp.provide()` client

```ts
import { Mcp } from '@djinn-ai/mcp';

const client = await Mcp.provide({
  url: 'http://127.0.0.1:3000/mcp',
  apiKey: process.env.MCP_API_KEY!,
});
const result = await client.call('get_weather', { city: 'Recife' });
await client.close();
```

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
