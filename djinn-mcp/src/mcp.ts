import { randomUUID } from 'node:crypto';
import { assertJson, DjinnError, getSignal, type Json } from '@djinn-ai/core';
import {
  BaseTool,
  ToolProvider,
  responseContract,
  type ToolAnnotations,
  type ToolCallOptions,
  type ToolCallResult,
  type ToolDescription,
  type ToolInputSchema,
} from '@djinn-ai/models';

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const PREFIX_NAME = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_DISCOVERY_PAGES = 50;
const ANNOTATION_KEYS = new Set(['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']);
const MCP_TOKEN = Symbol('djinn.mcp');
const TOOL_TOKEN = Symbol('djinn.mcpTool');

export type McpApiKey = string | (() => string | Promise<string>);

export interface McpOptions {
  url: string;
  /** Static Bearer API key or async/sync provider function called before each request (e.g. for rotating OAuth tokens). */
  apiKey?: McpApiKey;
  headers?: Record<string, string>;
  timeoutMs?: number;
  prefix?: string;
  /** Optional HTTP transport injection, primarily for deterministic tests. */
  fetch?: typeof globalThis.fetch;
}

interface StoredMcpTool {
  name: string;
  remoteName: string;
  description: string;
  inputSchema: ToolInputSchema;
  validateArgs: (data: unknown) => data is Record<string, Json>;
  annotations?: ToolAnnotations;
}

interface ValidatedMcpConfig {
  url: string;
  apiKey?: McpApiKey;
  headers?: Record<string, string>;
  timeoutMs: number;
  prefix: string;
  request: typeof globalThis.fetch;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defaultInputSchema(): ToolInputSchema {
  return { type: 'object', properties: {}, required: [] };
}

function validateUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DjinnError('INVALID_MCP', 'MCP url must be a valid http or https URL', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DjinnError('INVALID_MCP', 'MCP url must be a valid http or https URL', 400);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new DjinnError('INVALID_MCP', 'MCP url must be an http or https URL without embedded credentials', 400);
  }
  return parsed.href;
}

function validateHeaders(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new DjinnError('INVALID_MCP', 'MCP headers must be a plain object of string values', 400);
  }
  const copy: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof val !== 'string') {
      throw new DjinnError('INVALID_MCP', 'MCP headers must contain string values only', 400);
    }
    copy[key] = val;
  }
  try {
    new Headers(copy);
  } catch {
    throw new DjinnError('INVALID_MCP', 'MCP headers contain invalid HTTP header entries', 400);
  }
  return copy;
}

function validateConfig(options: McpOptions): ValidatedMcpConfig {
  if (!isPlainObject(options)) {
    throw new DjinnError('INVALID_MCP', 'MCP options must be an object', 400);
  }
  const url = validateUrl(options.url);
  if (
    options.apiKey !== undefined &&
    typeof options.apiKey !== 'function' &&
    (typeof options.apiKey !== 'string' || !options.apiKey.trim())
  ) {
    throw new DjinnError('INVALID_MCP', 'MCP apiKey must be a nonempty string or a function returning a token', 400);
  }
  const headers = validateHeaders(options.headers);
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_TIMEOUT_MS)) {
    throw new DjinnError('INVALID_MCP', 'MCP timeoutMs must be a positive integer up to 2147483647', 400);
  }
  if (options.prefix !== undefined && (typeof options.prefix !== 'string' || !PREFIX_NAME.test(options.prefix))) {
    throw new DjinnError('INVALID_MCP', 'MCP prefix must be 1-32 characters of letters, digits, "_" or "-"', 400);
  }
  if (options.fetch !== undefined && typeof options.fetch !== 'function') {
    throw new DjinnError('INVALID_MCP', 'MCP fetch must be a function', 400);
  }
  return {
    url,
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    ...(headers ? { headers } : {}),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    prefix: options.prefix ?? '',
    request: options.fetch ?? globalThis.fetch.bind(globalThis),
  };
}

function parseDiscoveredInputSchema(value: unknown, remoteName: string): ToolInputSchema {
  if (value === undefined) return defaultInputSchema();
  if (!isPlainObject(value) || value.type !== 'object') {
    throw new DjinnError('MCP_DISCOVERY_FAILED', `MCP tool "${remoteName}" returned an invalid inputSchema`, 502);
  }
  try {
    assertJson(value);
  } catch {
    throw new DjinnError('MCP_DISCOVERY_FAILED', `MCP tool "${remoteName}" returned a non-JSON inputSchema`, 502);
  }
  return structuredClone(value) as ToolInputSchema;
}

function parseDiscoveredAnnotations(value: unknown): ToolAnnotations | undefined {
  if (!isPlainObject(value)) return undefined;
  const copy: ToolAnnotations = {};
  for (const [key, val] of Object.entries(value)) {
    if (ANNOTATION_KEYS.has(key) && typeof val === 'boolean') {
      copy[key as keyof ToolAnnotations] = val;
    }
  }
  return Object.keys(copy).length > 0 ? copy : undefined;
}

async function buildHeaders(config: ValidatedMcpConfig, sessionId?: string, protocolVersion?: string): Promise<Headers> {
  const headers = new Headers(config.headers);
  headers.set('Content-Type', 'application/json');
  if (!headers.has('Accept')) headers.set('Accept', 'application/json, text/event-stream');
  if (config.apiKey !== undefined && !headers.has('Authorization')) {
    const resolved = typeof config.apiKey === 'function' ? await config.apiKey() : config.apiKey;
    if (typeof resolved !== 'string' || !resolved.trim()) {
      throw new DjinnError('MCP_AUTH_ERROR', 'MCP apiKey provider returned an empty or invalid token', 401);
    }
    headers.set('Authorization', `Bearer ${resolved}`);
  }
  if (sessionId && !headers.has('mcp-session-id')) {
    headers.set('mcp-session-id', sessionId);
  }
  if (protocolVersion && !headers.has('MCP-Protocol-Version')) {
    headers.set('MCP-Protocol-Version', protocolVersion);
  }
  return headers;
}

async function parseRpcResponse(response: Response, requestId: string): Promise<unknown> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('text/event-stream')) {
    return response.json();
  }
  const text = await response.text();
  const blocks = text.split(/\r?\n\r?\n/);
  let fallback: unknown;
  let found = false;
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    const parsed = JSON.parse(payload) as unknown;
    if (isPlainObject(parsed) && parsed.id === requestId) {
      return parsed;
    }
    if (isPlainObject(parsed) && ('result' in parsed || 'error' in parsed)) {
      fallback = parsed;
      found = true;
    }
  }
  if (found) return fallback;
  throw new SyntaxError('No JSON-RPC message found in SSE stream');
}

function problem(code: string, message: string, statusCode: number, retryable: boolean): ToolCallResult {
  return { ok: false, problem: { code, message, statusCode, retryable } };
}

function extractToolErrorDetail(value: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(value.content)) {
    for (const item of value.content) {
      if (isPlainObject(item) && item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
        parts.push(item.text.trim());
      }
    }
  }
  if (parts.length === 0 && typeof value.message === 'string' && value.message.trim()) {
    parts.push(value.message.trim());
  }
  if (parts.length === 0) return undefined;
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  return joined.length > 500 ? `${joined.slice(0, 497)}...` : joined;
}

/** Represents a single tool exposed by a remote Mcp server instance. */
export class Tool extends BaseTool {
  readonly name: string;
  readonly remoteName: string;
  readonly description: string;
  private readonly owner: Mcp;
  private readonly stored: StoredMcpTool;

  constructor(token: symbol, owner: Mcp, stored: StoredMcpTool) {
    super();
    if (token !== TOOL_TOKEN) {
      throw new DjinnError('INVALID_MCP_TOOL', 'MCP Tool instances are created by Mcp.provide()', 400);
    }
    this.owner = owner;
    this.stored = stored;
    this.name = stored.name;
    this.remoteName = stored.remoteName;
    this.description = stored.description;
  }

  get inputSchema(): ToolInputSchema {
    return structuredClone(this.stored.inputSchema);
  }

  get annotations(): ToolAnnotations | undefined {
    return this.stored.annotations ? structuredClone(this.stored.annotations) : undefined;
  }

  describe(): ToolDescription {
    return {
      name: this.stored.name,
      description: this.stored.description,
      inputSchema: structuredClone(this.stored.inputSchema),
      ...(this.stored.annotations ? { annotations: structuredClone(this.stored.annotations) } : {}),
    };
  }

  call(args: Record<string, Json> = {}, options: ToolCallOptions = {}): Promise<ToolCallResult> {
    return this.owner.call(this.name, args, options);
  }
}

/** Connection to a single HTTP MCP server; discovers tools once via Mcp.provide() and persists them for its lifetime. */
export class Mcp extends ToolProvider {
  private readonly config: ValidatedMcpConfig;
  private sessionId: string | undefined;
  private readonly protocolVersion: string | undefined;
  private readonly records = new Map<string, StoredMcpTool>();
  private readonly toolInstances = new Map<string, Tool>();

  constructor(
    token: symbol,
    config: ValidatedMcpConfig,
    discovered: StoredMcpTool[],
    sessionId?: string,
    protocolVersion?: string,
  ) {
    super();
    if (token !== MCP_TOKEN) {
      throw new DjinnError('INVALID_MCP', 'Create an Mcp instance via await Mcp.provide(options)', 400);
    }
    this.config = config;
    this.sessionId = sessionId;
    this.protocolVersion = protocolVersion;
    for (const record of discovered) {
      this.records.set(record.name, record);
      this.toolInstances.set(record.name, new Tool(TOOL_TOKEN, this, record));
    }
  }

  /** Connects to an MCP HTTP server, discovers its exposed tools via JSON-RPC tools/list, and caches them for the instance lifetime. */
  static async provide(options: McpOptions): Promise<Mcp> {
    const config = validateConfig(options);
    const discovered: StoredMcpTool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let sessionId: string | undefined;
    let protocolVersion: string | undefined;
    let initialized = false;

    const sendDiscoveryRpc = async (method: string, params: Record<string, Json>, id?: string): Promise<Response> => {
      const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
      const signal = AbortSignal.any([getSignal(), timeoutSignal]);
      const headers = await buildHeaders(config, sessionId, protocolVersion);
      const body = JSON.stringify({
        jsonrpc: '2.0',
        ...(id === undefined ? {} : { id }),
        method,
        params,
      });
      try {
        const res = await config.request(config.url, { method: 'POST', headers, redirect: 'error', signal, body });
        const nextSession = res.headers.get('mcp-session-id')?.trim();
        if (nextSession) sessionId = nextSession;
        return res;
      } catch {
        if (signal.aborted) {
          throw new DjinnError('MCP_DISCOVERY_FAILED', 'MCP tools/list discovery timed out', 504);
        }
        throw new DjinnError('MCP_DISCOVERY_FAILED', 'Could not reach MCP server for tools/list discovery', 503);
      }
    };

    const performInitialize = async (): Promise<void> => {
      initialized = true;
      const initId = randomUUID();
      const initRes = await sendDiscoveryRpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: '@djinn-ai/mcp', version: '2.0.0' },
      }, initId);
      if (!initRes.ok) {
        await initRes.body?.cancel().catch(() => {});
        const statusCode = initRes.status === 429 ? 429 : initRes.status >= 500 ? 503 : 502;
        throw new DjinnError('MCP_DISCOVERY_FAILED', `MCP server returned HTTP ${initRes.status} during initialize`, statusCode);
      }
      const initParsed = await parseRpcResponse(initRes, initId).catch(() => undefined);
      const initResult = isPlainObject(initParsed) && isPlainObject(initParsed.result) ? initParsed.result : undefined;
      protocolVersion =
        initResult && typeof initResult.protocolVersion === 'string' && initResult.protocolVersion.trim()
          ? initResult.protocolVersion.trim()
          : '2025-06-18';
      const notifyRes = await sendDiscoveryRpc('notifications/initialized', {});
      await notifyRes.body?.cancel().catch(() => {});
    };

    for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
      const requestId = randomUUID();
      let response = await sendDiscoveryRpc('tools/list', cursor === undefined ? {} : { cursor }, requestId);

      // Stateful Streamable HTTP MCP servers may require an initialize handshake before tools/list.
      if (response.status === 400 && !initialized && page === 0) {
        await response.body?.cancel().catch(() => {});
        await performInitialize();
        response = await sendDiscoveryRpc('tools/list', cursor === undefined ? {} : { cursor }, requestId);
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const statusCode = response.status === 429 ? 429 : response.status >= 500 ? 503 : 502;
        throw new DjinnError('MCP_DISCOVERY_FAILED', `MCP server returned HTTP ${response.status} during tools/list`, statusCode);
      }

      let parsed: unknown;
      try {
        parsed = await parseRpcResponse(response, requestId);
      } catch {
        throw new DjinnError('MCP_DISCOVERY_FAILED', 'MCP server returned invalid JSON during tools/list', 502);
      }

      if (isPlainObject(parsed) && 'error' in parsed && parsed.error !== undefined && parsed.error !== null) {
        throw new DjinnError('MCP_DISCOVERY_FAILED', 'MCP server returned a JSON-RPC error during tools/list', 502);
      }

      const result = isPlainObject(parsed) && 'result' in parsed ? parsed.result : parsed;
      if (!isPlainObject(result) || !Array.isArray(result.tools)) {
        throw new DjinnError('MCP_DISCOVERY_FAILED', 'MCP server tools/list response must include a tools array', 502);
      }

      for (const entry of result.tools) {
        if (!isPlainObject(entry) || typeof entry.name !== 'string' || !entry.name.trim()) {
          throw new DjinnError('MCP_DISCOVERY_FAILED', 'Discovered MCP tool must include a nonempty name', 502);
        }
        const remoteName = entry.name.trim();
        const name = `${config.prefix}${remoteName}`;
        if (!TOOL_NAME.test(name)) {
          throw new DjinnError('MCP_DISCOVERY_FAILED', `Discovered MCP tool name "${name}" must be 1-64 characters of letters, digits, "_" or "-"`, 502);
        }
        if (seen.has(name)) {
          throw new DjinnError('MCP_TOOL_EXISTS', `MCP server returned duplicate tool "${name}"`, 409);
        }
        seen.add(name);

        const description = typeof entry.description === 'string' && entry.description.trim()
          ? entry.description.trim()
          : remoteName;
        const inputSchema = parseDiscoveredInputSchema(entry.inputSchema, remoteName);
        let validateArgs: (data: unknown) => data is Record<string, Json>;
        try {
          validateArgs = responseContract<Record<string, Json>>(inputSchema).validate;
        } catch {
          throw new DjinnError('MCP_DISCOVERY_FAILED', `MCP tool "${remoteName}" returned an uncompilable inputSchema`, 502);
        }
        const annotations = parseDiscoveredAnnotations(entry.annotations);

        discovered.push({
          name,
          remoteName,
          description,
          inputSchema,
          validateArgs,
          ...(annotations ? { annotations } : {}),
        });
      }

      if (typeof result.nextCursor === 'string' && result.nextCursor.trim()) {
        cursor = result.nextCursor;
      } else {
        cursor = undefined;
        break;
      }
    }

    if (cursor !== undefined) {
      throw new DjinnError('MCP_DISCOVERY_FAILED', 'MCP tools/list pagination exceeded maximum page limit', 502);
    }

    return new Mcp(MCP_TOKEN, config, discovered, sessionId, protocolVersion);
  }

  has(name: string): boolean {
    return typeof name === 'string' && this.records.has(name);
  }

  get(name: string): Tool {
    if (typeof name !== 'string' || !name) {
      throw new DjinnError('MCP_TOOL_NOT_FOUND', 'MCP tool name must be a nonempty string', 404);
    }
    const tool = this.toolInstances.get(name);
    if (!tool) {
      throw new DjinnError('MCP_TOOL_NOT_FOUND', `Unknown MCP tool "${name}"`, 404);
    }
    return tool;
  }

  tools(): Tool[] {
    return [...this.toolInstances.values()];
  }

  describe(name: string): ToolDescription {
    return this.get(name).describe();
  }

  list(): ToolDescription[] {
    return [...this.toolInstances.values()].map(tool => tool.describe());
  }

  /** Terminates a stateful Streamable HTTP MCP session (HTTP DELETE with mcp-session-id), if active. */
  async close(): Promise<void> {
    const id = this.sessionId;
    if (!id) return;
    this.sessionId = undefined;
    try {
      const headers = await buildHeaders(this.config, id, this.protocolVersion);
      const signal = AbortSignal.timeout(this.config.timeoutMs);
      const res = await this.config.request(this.config.url, { method: 'DELETE', headers, redirect: 'error', signal });
      await res.body?.cancel().catch(() => {});
    } catch {
      // Best-effort session teardown.
    }
  }

  async call(name: string, args: Record<string, Json> = {}, options: ToolCallOptions = {}): Promise<ToolCallResult> {
    if (typeof name !== 'string' || !name) {
      throw new DjinnError('MCP_TOOL_NOT_FOUND', 'MCP tool name must be a nonempty string', 404);
    }
    const tool = this.records.get(name);
    if (!tool) {
      throw new DjinnError('MCP_TOOL_NOT_FOUND', `Unknown MCP tool "${name}"`, 404);
    }
    if (!isPlainObject(args)) {
      throw new DjinnError('INVALID_TOOL_ARGUMENTS', 'Tool arguments must be a plain JSON object', 400);
    }
    assertJson(args);
    if (!tool.validateArgs(args)) {
      throw new DjinnError('INVALID_TOOL_ARGUMENTS', `Arguments did not match inputSchema for MCP tool "${name}"`, 400);
    }

    const scopeSignal = getSignal();
    const callerSignal = options.signal ? AbortSignal.any([scopeSignal, options.signal]) : scopeSignal;
    if (callerSignal.aborted) {
      return problem('TOOL_ABORTED', `MCP tool "${name}" call was aborted.`, 499, false);
    }
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs);
    const signal = AbortSignal.any([timeoutSignal, callerSignal]);

    const requestId = randomUUID();
    const headers = await buildHeaders(this.config, this.sessionId, this.protocolVersion);
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: requestId,
      method: 'tools/call',
      params: {
        name: tool.remoteName,
        arguments: structuredClone(args),
      },
    });

    let response: Response;
    try {
      response = await this.config.request(this.config.url, { method: 'POST', headers, redirect: 'error', signal, body });
    } catch {
      if (callerSignal?.aborted) return problem('TOOL_ABORTED', `MCP tool "${name}" call was aborted.`, 499, false);
      if (timeoutSignal.aborted) return problem('MCP_TIMEOUT', `MCP tool "${name}" timed out.`, 504, true);
      return problem('MCP_NETWORK_ERROR', `Could not reach MCP tool "${name}".`, 503, true);
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const retryable = response.status === 429 || response.status === 408 || response.status >= 500;
      const statusCode = response.status === 429 ? 429 : response.status >= 500 ? 503 : 502;
      return problem('MCP_HTTP_ERROR', `MCP tool "${name}" returned HTTP ${response.status}.`, statusCode, retryable);
    }

    let parsed: unknown;
    try {
      parsed = await parseRpcResponse(response, requestId);
    } catch {
      if (callerSignal?.aborted) return problem('TOOL_ABORTED', `MCP tool "${name}" call was aborted.`, 499, false);
      if (timeoutSignal.aborted) return problem('MCP_TIMEOUT', `MCP tool "${name}" timed out.`, 504, true);
      return problem('MCP_RESPONSE_INVALID', `MCP tool "${name}" returned invalid JSON.`, 502, true);
    }

    if (isPlainObject(parsed) && 'error' in parsed && parsed.error !== undefined && parsed.error !== null) {
      return problem('MCP_RPC_ERROR', `MCP tool "${name}" returned a JSON-RPC error.`, 502, false);
    }

    const value = isPlainObject(parsed) && 'result' in parsed ? parsed.result : parsed;
    if (isPlainObject(value) && value.isError === true) {
      const detail = extractToolErrorDetail(value);
      const message = detail
        ? `MCP tool "${name}" reported an execution error: ${detail}`
        : `MCP tool "${name}" reported an execution error.`;
      return problem('MCP_TOOL_ERROR', message, 502, false);
    }

    try {
      assertJson(value);
    } catch {
      return problem('MCP_RESPONSE_INVALID', `MCP tool "${name}" returned non-JSON data.`, 502, true);
    }

    return { ok: true, value: structuredClone(value) as Json };
  }
}
