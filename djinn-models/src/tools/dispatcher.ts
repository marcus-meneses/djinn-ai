import {
  assertJson,
  DjinnError,
  MemoryStore,
  type Json,
} from '@djinn-ai/core';
import { CodeTool, type CodeToolOptions } from './code-tool.js';
import type { ToolAnnotations, ToolInputSchema } from './types.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_REDACTION_VALUE = '[REDACTED]';
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const);
const ALLOWED_NAMESPACES = new Set(['args', 'memory', 'vault', 'resolved'] as const);
const PLACEHOLDER_GLOBAL = /\{\{\s*([A-Za-z0-9_]+)\.([A-Za-z0-9_.-]+)\s*\}\}/g;
const PLACEHOLDER_EXACT = /^\{\{\s*([A-Za-z0-9_]+)\.([A-Za-z0-9_.-]+)\s*\}\}$/;
const ANY_BRACES = /\{\{[^}]*\}\}/g;

const DEFAULT_REDACT_KEYS = [
  'password',
  'passwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'apikey',
  'authorization',
  'cookie',
  'setcookie',
  'privatekey',
  'clientsecret',
  'ssn',
  'cpf',
  'cvv',
  'creditcard',
] as const;

type PlaceholderNamespace = 'args' | 'memory' | 'vault' | 'resolved';

interface PlaceholderRef {
  namespace: PlaceholderNamespace;
  key: string;
}

export type DispatchMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface DispatcherMemoryBinding {
  /** MemoryStore instance used to resolve `{{memory.<key>}}` placeholders. */
  store: MemoryStore;
  /** Fixed memory ID or per-invocation getter (e.g., from AsyncLocalStorage). */
  id: string | (() => string | Promise<string>);
}

export interface DispatcherOptions {
  /** Base origin/URL for all requests dispatched by this instance (http: or https:, no embedded credentials). */
  baseURL: string;
  /** Default headers applied to every request (may contain `{{vault.*}}`, `{{memory.*}}`, `{{resolved.*}}`). */
  headers?: Record<string, string>;
  /** Static secrets for `{{vault.<key>}}` placeholders (never exposed to the model). */
  vault?: Record<string, string>;
  /** Optional MemoryStore binding for `{{memory.<key>}}` placeholders. */
  memory?: DispatcherMemoryBinding;
  /** Default request timeout in milliseconds (default 15_000). */
  timeoutMs?: number;
  /** Whether to follow HTTP redirects (default false — fail-closed against redirect SSRF). */
  allowRedirects?: boolean;
  /** Extra case-insensitive keys to redact recursively from responses (merged with built-in defaults unless `replaceDefaultRedactKeys: true`). */
  redactKeys?: readonly string[];
  /** Replace built-in default redact keys instead of extending them (default false). */
  replaceDefaultRedactKeys?: boolean;
  /** Replacement string for redacted keys (default `'[REDACTED]'`). */
  redactionValue?: string;
  /** Optional custom fetch implementation (primarily for deterministic tests). */
  fetch?: typeof globalThis.fetch;
}

export interface DispatcherRequestTemplate {
  method: DispatchMethod;
  /** Relative path template starting with `/` (e.g. `/users/{{memory.userId}}/invoices/{{args.invoiceId}}`). */
  path: string;
  /** Optional query parameter templates (values are URL-encoded automatically). */
  query?: Record<string, string>;
  /** Optional per-tool header templates merged on top of dispatcher default headers. */
  headers?: Record<string, string>;
  /**
   * Optional JSON body template. A string that is a single exact placeholder (`"{{args.amount}}"`)
   * preserves its native JSON type; embedded placeholders interpolate as strings.
   */
  body?: Json;
}

export interface DispatcherTransformContext {
  status: number;
  headers: Headers;
  signal: AbortSignal;
}

export interface DispatcherToolOptions {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  annotations?: ToolAnnotations;
  request: DispatcherRequestTemplate;
  /** Optional trusted code hook to manually derive `{{resolved.<key>}}` values before hydration. */
  resolve?: (
    args: Record<string, Json>,
    context: { signal: AbortSignal },
  ) => Record<string, Json> | Promise<Record<string, Json>>;
  /** Optional per-tool timeout override in milliseconds. */
  timeoutMs?: number;
  /** Optional trusted transform running on the raw response BEFORE `select` and `redactKeys`. */
  transform?: (raw: Json, context: DispatcherTransformContext) => Json | Promise<Json>;
  /** Optional allowlist of dot-paths to retain in the returned object (or each object in an array). */
  select?: readonly string[];
  /** Optional extra keys to redact for this tool (merged with dispatcher redactKeys). */
  redactKeys?: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, '');
}

function validateBaseUrl(value: unknown): URL {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DjinnError('INVALID_DISPATCHER', 'Dispatcher baseURL must be a valid http or https URL', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DjinnError('INVALID_DISPATCHER', 'Dispatcher baseURL must be a valid http or https URL', 400);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new DjinnError('INVALID_DISPATCHER', 'Dispatcher baseURL must be http/https without embedded credentials', 400);
  }
  return parsed;
}

function validateStringRecord(value: unknown, label: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    throw new DjinnError('INVALID_DISPATCHER', `${label} must be a plain object of string values`, 400);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!k.trim() || typeof v !== 'string') {
      throw new DjinnError('INVALID_DISPATCHER', `${label} entries must have nonempty string keys and string values`, 400);
    }
    out[k] = v;
  }
  return out;
}

function extractPlaceholdersFromString(text: string, refs: PlaceholderRef[]): void {
  const allBraces = text.match(ANY_BRACES);
  if (!allBraces) return;
  for (const token of allBraces) {
    const match = PLACEHOLDER_EXACT.exec(token);
    if (!match) {
      throw new DjinnError(
        'INVALID_DISPATCHER_TOOL',
        `Malformed placeholder "${token}"; expected "{{namespace.key}}"`,
        400,
      );
    }
    const ns = match[1]!;
    const key = match[2]!;
    if (!ALLOWED_NAMESPACES.has(ns as PlaceholderNamespace)) {
      throw new DjinnError(
        'INVALID_DISPATCHER_TOOL',
        `Unsupported placeholder namespace "${ns}" in "${token}"; allowed: args, memory, vault, resolved`,
        400,
      );
    }
    refs.push({ namespace: ns as PlaceholderNamespace, key });
  }
}

function collectPlaceholdersFromJson(value: Json, refs: PlaceholderRef[]): void {
  if (typeof value === 'string') {
    extractPlaceholdersFromString(value, refs);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPlaceholdersFromJson(item, refs);
    return;
  }
  if (isPlainObject(value)) {
    for (const v of Object.values(value)) {
      collectPlaceholdersFromJson(v as Json, refs);
    }
  }
}

function readNestedKey(source: Record<string, Json>, dottedKey: string): Json | undefined {
  if (dottedKey in source) return source[dottedKey];
  const parts = dottedKey.split('.');
  let current: unknown = source;
  for (const part of parts) {
    if (!isPlainObject(current) || !(part in current)) return undefined;
    current = current[part];
  }
  return current as Json | undefined;
}

function stringifyPrimitive(value: Json, contextLabel: string): string {
  if (value === null || value === undefined) {
    throw new DjinnError('DISPATCH_HYDRATION_FAILED', `Missing value for ${contextLabel}`, 400);
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new DjinnError(
    'DISPATCH_HYDRATION_FAILED',
    `Placeholder in ${contextLabel} must resolve to a string, number, or boolean`,
    400,
  );
}

function assertNoCrlf(value: string, headerName: string): void {
  if (/[\r\n]/.test(value)) {
    throw new DjinnError(
      'DISPATCH_HYDRATION_FAILED',
      `Header "${headerName}" contains illegal CR/LF characters`,
      400,
    );
  }
}

function setNestedPath(target: Record<string, Json>, parts: readonly string[], value: Json): void {
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]!;
    const existing = cursor[seg];
    if (!isPlainObject(existing)) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, Json>;
  }
  cursor[parts[parts.length - 1]!] = structuredClone(value);
}

function getNestedPath(source: Record<string, Json>, parts: readonly string[]): { found: boolean; value: Json } {
  let cursor: unknown = source;
  for (const seg of parts) {
    if (!isPlainObject(cursor) || !(seg in cursor)) {
      return { found: false, value: null };
    }
    cursor = cursor[seg];
  }
  return { found: true, value: cursor as Json };
}

/**
 * Projects a JSON object (or array of JSON objects) to only the specified allowlisted dot-paths.
 * Non-object primitives pass through unchanged.
 */
export function selectFields(value: Json, paths: readonly string[]): Json {
  if (Array.isArray(value)) {
    return value.map(item => (isPlainObject(item) ? selectFields(item, paths) : item));
  }
  if (!isPlainObject(value)) return value;
  const projected: Record<string, Json> = {};
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('.');
    const hit = getNestedPath(value as Record<string, Json>, parts);
    if (hit.found) {
      setNestedPath(projected, parts, hit.value);
    }
  }
  return projected;
}

/**
 * Recursively redacts any object keys matching `keys` (case-insensitive, ignoring `-` and `_`).
 */
export function redactValue(
  value: Json,
  keys: ReadonlySet<string> | readonly string[],
  replacement = DEFAULT_REDACTION_VALUE,
): Json {
  const normalizedSet =
    keys instanceof Set
      ? keys
      : new Set(Array.from(keys, k => normalizeKey(k)).filter(Boolean));

  const walk = (node: Json, markChanged?: () => void): Json => {
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'))
      ) {
        try {
          const parsed = JSON.parse(trimmed) as Json;
          if (parsed && typeof parsed === 'object') {
            let embeddedChanged = false;
            const redacted = walk(parsed, () => { embeddedChanged = true; });
            if (embeddedChanged) {
              markChanged?.();
              return JSON.stringify(redacted);
            }
          }
        } catch {
          // Not valid JSON; leave original string untouched.
        }
      }
      return node;
    }
    if (Array.isArray(node)) {
      return node.map(item => walk(item, markChanged));
    }
    if (!isPlainObject(node)) return node;
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(node)) {
      if (normalizedSet.has(normalizeKey(k))) {
        out[k] = replacement;
        markChanged?.();
      } else {
        out[k] = walk(v as Json, markChanged);
      }
    }
    return out;
  };

  return walk(value);
}

const BUILD_TOOL_CONFIG = Symbol('djinn.dispatcher.buildToolConfig');

/**
 * Secret-blind, template-driven HTTP dispatcher configuration.
 *
 * Centralizes `baseURL`, auth/vault secrets, `MemoryStore` bindings, safe context-aware
 * placeholder hydration, SSRF/redirect protection, and default recursive response redaction.
 * Pass to `new DispatcherTool(dispatcher, options)` to create individual `CodeTool`s for any `Toolbox`.
 */
export class Dispatcher {
  readonly baseURL: string;
  private readonly parsedBase: URL;
  private readonly defaultHeaders: Record<string, string>;
  private readonly vault: Record<string, string>;
  private readonly memory: DispatcherMemoryBinding | undefined;
  private readonly timeoutMs: number;
  private readonly allowRedirects: boolean;
  private readonly redactKeys: Set<string>;
  private readonly redactionValue: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: DispatcherOptions) {
    if (!isPlainObject(options)) {
      throw new DjinnError('INVALID_DISPATCHER', 'Dispatcher options must be an object', 400);
    }
    this.parsedBase = validateBaseUrl(options.baseURL);
    this.baseURL = this.parsedBase.href;
    this.defaultHeaders = validateStringRecord(options.headers, 'Dispatcher headers');
    this.vault = validateStringRecord(options.vault, 'Dispatcher vault');

    if (options.memory !== undefined) {
      if (
        !isPlainObject(options.memory) ||
        !(options.memory.store instanceof MemoryStore) ||
        (typeof options.memory.id !== 'string' && typeof options.memory.id !== 'function') ||
        (typeof options.memory.id === 'string' && !options.memory.id.trim())
      ) {
        throw new DjinnError(
          'INVALID_DISPATCHER',
          'Dispatcher memory must provide a MemoryStore instance and a nonempty id string or getter function',
          400,
        );
      }
      this.memory = options.memory;
    }

    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_TIMEOUT_MS)
    ) {
      throw new DjinnError('INVALID_DISPATCHER', 'Dispatcher timeoutMs must be a positive integer', 400);
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.allowRedirects = options.allowRedirects === true;

    if (options.redactKeys !== undefined && (!Array.isArray(options.redactKeys) || !options.redactKeys.every(k => typeof k === 'string'))) {
      throw new DjinnError('INVALID_DISPATCHER', 'Dispatcher redactKeys must be an array of strings', 400);
    }
    const baseKeys = options.replaceDefaultRedactKeys === true ? [] : [...DEFAULT_REDACT_KEYS];
    const extraKeys = options.redactKeys ?? [];
    this.redactKeys = new Set([...baseKeys, ...extraKeys].map(normalizeKey).filter(Boolean));

    if (options.redactionValue !== undefined && typeof options.redactionValue !== 'string') {
      throw new DjinnError('INVALID_DISPATCHER', 'Dispatcher redactionValue must be a string', 400);
    }
    this.redactionValue = options.redactionValue ?? DEFAULT_REDACTION_VALUE;

    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
      throw new DjinnError('INVALID_DISPATCHER', 'Dispatcher fetch must be a function', 400);
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** @internal */
  [BUILD_TOOL_CONFIG](options: DispatcherToolOptions): CodeToolOptions {
    if (!isPlainObject(options)) {
      throw new DjinnError('INVALID_DISPATCHER_TOOL', 'Dispatcher tool options must be an object', 400);
    }
    if (!isPlainObject(options.request)) {
      throw new DjinnError('INVALID_DISPATCHER_TOOL', 'Dispatcher tool must include a request template', 400);
    }
    const { method, path } = options.request;
    if (typeof method !== 'string' || !ALLOWED_METHODS.has(method as DispatchMethod)) {
      throw new DjinnError(
        'INVALID_DISPATCHER_TOOL',
        `Unsupported HTTP method "${String(method)}"; allowed: GET, POST, PUT, PATCH, DELETE`,
        400,
      );
    }
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
      throw new DjinnError(
        'INVALID_DISPATCHER_TOOL',
        'Request path must be a relative path starting with a single "/"',
        400,
      );
    }
    const queryTemplate = validateStringRecord(options.request.query, 'Request query');
    const toolHeaders = validateStringRecord(options.request.headers, 'Request headers');
    const mergedHeaders = { ...this.defaultHeaders, ...toolHeaders };

    if (options.request.body !== undefined) {
      assertJson(options.request.body);
    }
    if (options.resolve !== undefined && typeof options.resolve !== 'function') {
      throw new DjinnError('INVALID_DISPATCHER_TOOL', 'Dispatcher tool resolve must be a function', 400);
    }
    if (options.transform !== undefined && typeof options.transform !== 'function') {
      throw new DjinnError('INVALID_DISPATCHER_TOOL', 'Dispatcher tool transform must be a function', 400);
    }
    if (options.select !== undefined && (!Array.isArray(options.select) || !options.select.every(p => typeof p === 'string' && p.trim().length > 0))) {
      throw new DjinnError('INVALID_DISPATCHER_TOOL', 'Dispatcher tool select must be an array of nonempty field paths', 400);
    }
    if (options.redactKeys !== undefined && (!Array.isArray(options.redactKeys) || !options.redactKeys.every(k => typeof k === 'string'))) {
      throw new DjinnError('INVALID_DISPATCHER_TOOL', 'Dispatcher tool redactKeys must be an array of strings', 400);
    }

    // Collect and validate all placeholders at registration time (fail fast on boot).
    const refs: PlaceholderRef[] = [];
    extractPlaceholdersFromString(path, refs);
    for (const v of Object.values(queryTemplate)) extractPlaceholdersFromString(v, refs);
    for (const v of Object.values(mergedHeaders)) extractPlaceholdersFromString(v, refs);
    if (options.request.body !== undefined) {
      collectPlaceholdersFromJson(options.request.body, refs);
    }

    const schemaProps = isPlainObject(options.inputSchema?.properties)
      ? (options.inputSchema.properties as Record<string, unknown>)
      : {};
    const memoryKeys = new Set<string>();

    for (const ref of refs) {
      if (ref.namespace === 'args') {
        const rootProp = ref.key.split('.')[0]!;
        if (!(rootProp in schemaProps)) {
          throw new DjinnError(
            'INVALID_DISPATCHER_TOOL',
            `Placeholder "{{args.${ref.key}}}" references unknown inputSchema property "${rootProp}"`,
            400,
          );
        }
      } else if (ref.namespace === 'memory') {
        if (!this.memory) {
          throw new DjinnError(
            'INVALID_DISPATCHER_TOOL',
            `Placeholder "{{memory.${ref.key}}}" requires a Dispatcher memory binding`,
            400,
          );
        }
        memoryKeys.add(ref.key);
      } else if (ref.namespace === 'vault') {
        if (!(ref.key in this.vault)) {
          throw new DjinnError(
            'INVALID_DISPATCHER_TOOL',
            `Placeholder "{{vault.${ref.key}}}" is missing from Dispatcher vault`,
            400,
          );
        }
      } else if (ref.namespace === 'resolved') {
        if (!options.resolve) {
          throw new DjinnError(
            'INVALID_DISPATCHER_TOOL',
            `Placeholder "{{resolved.${ref.key}}}" requires a tool resolve() hook`,
            400,
          );
        }
      }
    }

    const effectiveTimeoutMs = options.timeoutMs ?? this.timeoutMs;
    const effectiveRedactKeys = new Set([
      ...this.redactKeys,
      ...(options.redactKeys ?? []).map(normalizeKey).filter(Boolean),
    ]);
    const bodyTemplate = options.request.body !== undefined ? structuredClone(options.request.body) : undefined;
    const selectPaths = options.select ? [...options.select] : undefined;

    return {
      name: options.name,
      description: options.description,
      inputSchema: options.inputSchema,
      ...(options.annotations ? { annotations: options.annotations } : {}),
      timeoutMs: effectiveTimeoutMs,
      handler: async (args, { signal }) => {
        const resolvedMap: Record<string, Json> = options.resolve
          ? await options.resolve(args, { signal })
          : {};
        if (!isPlainObject(resolvedMap)) {
          throw new DjinnError('DISPATCH_HYDRATION_FAILED', 'resolve() must return a plain object', 500);
        }

        const memoryValues: Record<string, Json> = {};
        if (memoryKeys.size > 0 && this.memory) {
          const memoryId =
            typeof this.memory.id === 'function' ? await this.memory.id() : this.memory.id;
          if (typeof memoryId !== 'string' || !memoryId.trim()) {
            throw new DjinnError('DISPATCH_HYDRATION_FAILED', 'Dispatcher memory id resolved to an empty value', 400);
          }
          for (const key of memoryKeys) {
            const entry = await this.memory.store.get(memoryId, key);
            if (!entry) {
              throw new DjinnError(
                'DISPATCH_HYDRATION_FAILED',
                `Missing MemoryStore key "${key}" for id "${memoryId}"`,
                400,
              );
            }
            memoryValues[key] = entry.value;
          }
        }

        const lookup = (ns: PlaceholderNamespace, key: string): Json => {
          let val: Json | undefined;
          if (ns === 'args') val = readNestedKey(args, key);
          else if (ns === 'memory') val = memoryValues[key];
          else if (ns === 'vault') val = this.vault[key];
          else if (ns === 'resolved') val = readNestedKey(resolvedMap, key);
          if (val === undefined) {
            throw new DjinnError('DISPATCH_HYDRATION_FAILED', `Unresolved placeholder "{{${ns}.${key}}}"`, 400);
          }
          return val;
        };

        // 1. Hydrate path safely (URL-encode segments, block traversal & origin escape)
        const hydratedPath = path.replace(PLACEHOLDER_GLOBAL, (_m, ns: string, key: string) => {
          const str = stringifyPrimitive(lookup(ns as PlaceholderNamespace, key), `path "{{${ns}.${key}}}"`);
          if (str === '.' || str === '..' || str.includes('/') || str.includes('\\')) {
            throw new DjinnError(
              'DISPATCH_HYDRATION_FAILED',
              `Illegal path segment value for "{{${ns}.${key}}}"`,
              400,
            );
          }
          return encodeURIComponent(str);
        });

        const basePath = this.parsedBase.pathname.replace(/\/+$/, '');
        const finalUrl = new URL(`${this.parsedBase.origin}${basePath}${hydratedPath}`);
        if (finalUrl.origin !== this.parsedBase.origin) {
          throw new DjinnError('DISPATCH_SSRF_BLOCKED', 'Resolved request URL escaped configured baseURL origin', 403);
        }

        // 2. Hydrate query parameters safely
        for (const [qKey, qTemplate] of Object.entries(queryTemplate)) {
          const hydratedVal = qTemplate.replace(PLACEHOLDER_GLOBAL, (_m, ns: string, key: string) =>
            stringifyPrimitive(lookup(ns as PlaceholderNamespace, key), `query "${qKey}"`),
          );
          finalUrl.searchParams.set(qKey, hydratedVal);
        }

        // 3. Hydrate headers safely (block CR/LF injection)
        const requestHeaders = new Headers();
        for (const [hKey, hTemplate] of Object.entries(mergedHeaders)) {
          assertNoCrlf(hKey, hKey);
          const hydratedVal = hTemplate.replace(PLACEHOLDER_GLOBAL, (_m, ns: string, key: string) =>
            stringifyPrimitive(lookup(ns as PlaceholderNamespace, key), `header "${hKey}"`),
          );
          assertNoCrlf(hydratedVal, hKey);
          requestHeaders.set(hKey, hydratedVal);
        }

        // 4. Hydrate JSON body at AST level (preserves native JSON types on exact placeholders)
        let serializedBody: string | undefined;
        if (bodyTemplate !== undefined) {
          const hydrateJson = (node: Json): Json => {
            if (typeof node === 'string') {
              const exact = PLACEHOLDER_EXACT.exec(node);
              if (exact) {
                return structuredClone(lookup(exact[1] as PlaceholderNamespace, exact[2]!));
              }
              return node.replace(PLACEHOLDER_GLOBAL, (_m, ns: string, key: string) =>
                stringifyPrimitive(lookup(ns as PlaceholderNamespace, key), `body "{{${ns}.${key}}}"`),
              );
            }
            if (Array.isArray(node)) return node.map(hydrateJson);
            if (isPlainObject(node)) {
              const obj: Record<string, Json> = {};
              for (const [k, v] of Object.entries(node)) {
                obj[k] = hydrateJson(v as Json);
              }
              return obj;
            }
            return node;
          };
          const hydratedBody = hydrateJson(bodyTemplate);
          serializedBody = JSON.stringify(hydratedBody);
          if (!requestHeaders.has('content-type')) {
            requestHeaders.set('content-type', 'application/json');
          }
        }

        // 5. Dispatch HTTP request (no silent retries, respect AbortSignal, block redirects by default)
        const response = await this.fetchImpl(finalUrl.href, {
          method,
          headers: requestHeaders,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
          redirect: this.allowRedirects ? 'follow' : 'manual',
          signal,
        });

        if (!this.allowRedirects && response.status >= 300 && response.status < 400) {
          throw new DjinnError(
            'DISPATCH_REDIRECT_BLOCKED',
            `Upstream returned redirect (${response.status}) while allowRedirects is false`,
            502,
          );
        }

        if (!response.ok) {
          throw new DjinnError(
            'DISPATCH_HTTP_ERROR',
            `Upstream request failed with HTTP ${response.status}`,
            response.status >= 500 ? 502 : response.status,
          );
        }

        let rawPayload: Json = null;
        if (response.status !== 204) {
          const text = await response.text();
          if (text.trim()) {
            const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
            if (contentType.includes('json')) {
              rawPayload = JSON.parse(text) as Json;
            } else {
              try {
                rawPayload = JSON.parse(text) as Json;
              } catch {
                rawPayload = text;
              }
            }
          }
        }

        // 6. Return pipeline: raw -> transform? -> select? -> redactKeys (always)
        let processed: Json = options.transform
          ? await options.transform(rawPayload, {
              status: response.status,
              headers: response.headers,
              signal,
            })
          : rawPayload;

        if (selectPaths && selectPaths.length > 0) {
          processed = selectFields(processed, selectPaths);
        }

        return redactValue(processed, effectiveRedactKeys, this.redactionValue);
      },
    };
  }
}

/**
 * First-class `CodeTool` backed by a `Dispatcher` instance.
 * Instantiate directly (`new DispatcherTool(dispatcher, options)`) or subclass (`extends DispatcherTool`)
 * and pass into any `Toolbox` alongside regular `CodeTool`, `LocalTool`, or `Mcp` tools.
 */
export class DispatcherTool extends CodeTool {
  readonly dispatcher: Dispatcher;

  constructor(dispatcher: Dispatcher, options: DispatcherToolOptions) {
    if (!(dispatcher instanceof Dispatcher)) {
      throw new DjinnError('INVALID_DISPATCHER_TOOL', 'DispatcherTool requires a Dispatcher instance', 400);
    }
    super(dispatcher[BUILD_TOOL_CONFIG](options));
    this.dispatcher = dispatcher;
  }
}
