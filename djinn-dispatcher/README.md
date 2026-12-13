# `@djinn-ai/dispatcher`

Secret-blind, template-driven HTTP tool dispatcher built on `@djinn-ai/core` and `@djinn-ai/llm`.

`Dispatcher` keeps `baseURL`, auth/vault secrets, `MemoryStore` user identifiers, safe context-aware encoding, and response redaction inside trusted application code — while exposing clean, strictly-typed `CodeTool`s (or a `Toolbox`) to `Agent`, `DjinnLlm`, or `McpServer`.

## Security Guarantees

- **Secret-blind model schemas:** The LLM only sees `name`, `description`, and `inputSchema` — never `baseURL`, headers, `{{vault.*}}`, `{{memory.*}}`, `select`, or `redactKeys`.
- **Fail-fast startup validation:** `dispatcher.tool()` validates all `{{args.*}}` placeholders against `inputSchema.properties`, verifies `{{vault.*}}` keys exist, and checks `memory` / `resolve` bindings at registration time.
- **Context-aware safe hydration:** URL-encodes path segments (blocking `.`, `..`, `/`, `\` traversal and origin escapes), encodes query parameters via `URLSearchParams`, rejects CR/LF header injection, and hydrates JSON bodies at the AST level (preserving native JSON types on exact placeholders like `"{{args.amount}}"`).
- **SSRF & redirect protection:** Pins every request to `baseURL` origin and blocks `3xx` redirects by default (`allowRedirects: false`).
- **Return pipeline (always redacted):** `raw response` → optional `transform(raw)` → optional `select[]` allowlist projection → recursive `redactKeys` scrubbing (always runs as the final safety net).

## Usage

```ts
import { MemoryStore, RamStoreAdapter } from '@djinn-ai/core';
import { CodeTool, Toolbox } from '@djinn-ai/llm';
import { Dispatcher, DispatcherTool } from '@djinn-ai/dispatcher';

const memory = new MemoryStore(new RamStoreAdapter());
await memory.set('user-42', 'accountId', 'acct_987');

const bank = new Dispatcher({
  baseURL: 'https://api.mybank.com/v1',
  headers: { authorization: 'Bearer {{vault.bankToken}}' },
  vault: { bankToken: process.env.BANK_TOKEN! },
  memory: { store: memory, id: 'user-42' },
  redactKeys: ['cpf', 'ssn'],
});

const getInvoice = new DispatcherTool(bank, {
  name: 'get_invoice',
  description: 'Fetch an invoice by ID.',
  inputSchema: {
    type: 'object',
    properties: { invoiceId: { type: 'string' } },
    required: ['invoiceId'],
    additionalProperties: false,
  },
  request: {
    method: 'GET',
    path: '/accounts/{{memory.accountId}}/invoices/{{args.invoiceId}}',
  },
  select: ['id', 'amount', 'status', 'dueDate'],
});

// Mix DispatcherTool freely with any CodeTool, LocalTool, or Mcp server in one Toolbox:
const toolbox = new Toolbox([getInvoice, myOtherCodeTool]);
```

## Commands

```sh
npm run build
npm run check
npm test
npm run pack:check
```
