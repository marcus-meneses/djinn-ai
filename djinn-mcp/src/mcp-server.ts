import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DjinnError,
  runWithScope,
  validateLocals,
  type Json,
  type LogEntry,
  type LoggerInput,
  type LogLevel,
} from '@djinn-ai/core';
import {
  Toolbox,
  type ToolCallOptions,
  type ToolboxEntry,
} from '@djinn-ai/models';

const DEFAULT_NAME = 'djinn-mcp-server';
const DEFAULT_VERSION = '0.1.0';
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2025-06-18']);
const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB
const DEFAULT_CORS_ALLOW_HEADERS = [
  'content-type',
  'authorization',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
] as const;

const OAUTH_METADATA_PATH = '/.well-known/oauth-protected-resource';

export interface McpCorsOptions {
  origin?: string;
  allowHeaders?: readonly string[];
  maxAgeSeconds?: number;
}

export interface McpServerOAuthOptions {
  /** Public canonical URL of this MCP resource (e.g. 'https://mcp.myapp.com/mcp'). */
  resource: string;
  /** One or more OAuth 2.1 Authorization Server issuer URLs (e.g. ['https://auth.myapp.com']). */
  authorizationServers: readonly string[];
  /** Optional list of supported OAuth scopes. */
  scopesSupported?: readonly string[];
  /** Optional custom metadata URL (defaults to `${new URL(resource).origin}/.well-known/oauth-protected-resource`). */
  resourceMetadataUrl?: string;
}

export type McpAuthorizeResult =
  | boolean
  | { readonly allow: false }
  | {
      readonly allow: true;
      readonly locals?: Record<string, unknown>;
      readonly toolbox?: Toolbox;
    };

export type McpAuthorizeFn = (
  request: McpHttpRequest,
  toolbox: Toolbox,
) => McpAuthorizeResult | Promise<McpAuthorizeResult>;

export interface McpHttpRequest {
  method: string;
  headers: Record<string, string | undefined>;
  /** Optional request path (e.g. `/.well-known/oauth-protected-resource` or `/mcp`). */
  path?: string;
  body?: unknown;
  signal?: AbortSignal;
  /** Optional transient per-request caller locals (overridden by keys returned from `authorize`). */
  locals?: Record<string, unknown>;
}

export interface McpHttpResponse {
  status: number;
  headers: Record<string, string>;
  body?: Json;
}

export type McpMiddlewareRequest = IncomingMessage & {
  body?: unknown;
};

export type McpMiddlewareResponse = ServerResponse;

export type McpMiddlewareNext = (error?: unknown) => void;

export type McpMiddleware = (
  req: McpMiddlewareRequest,
  res: McpMiddlewareResponse,
  next?: McpMiddlewareNext,
) => void;

export type McpNodeHandler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>;

interface McpServerBaseOptions {
  /** Toolbox or array of Djinn tools/providers (CodeTool, LocalTool, Tool, Mcp) to expose over MCP. */
  toolbox: Toolbox | readonly ToolboxEntry[];
  /** Server name advertised in MCP initialize responses. Defaults to "djinn-mcp-server". */
  name?: string;
  /** Server version advertised in MCP initialize responses. Defaults to "0.1.0". */
  version?: string;
  /** MCP protocol version advertised in initialize responses. Defaults to "2025-06-18". */
  protocolVersion?: string;
  /** When true, tools/list, tools/call, and ping require an active mcp-session-id from initialize. Defaults to false. */
  requireSession?: boolean;
  /** Enable CORS headers and OPTIONS preflight handling. Pass true for "*" or an McpCorsOptions object. */
  cors?: boolean | McpCorsOptions;
  /** Maximum request body size in bytes when reading raw Node.js streams. Defaults to 1 MiB. */
  maxBodyBytes?: number;
  /** Optional Djinn logger for operational diagnostics. */
  logger?: LoggerInput;
}

export type McpServerOptions =
  | (McpServerBaseOptions & {
      oauth?: undefined;
      /** Optional authorization hook evaluated before handling POST/DELETE requests. Return false to reject with 401. */
      authorize?: McpAuthorizeFn;
    })
  | (McpServerBaseOptions & {
      /** RFC 9728 OAuth 2.1 Protected Resource Metadata configuration. Requires `authorize`. */
      oauth: McpServerOAuthOptions;
      /** Mandatory authorization hook when `oauth` is configured. */
      authorize: McpAuthorizeFn;
    });

interface NormalizedOAuth {
  resource: string;
  authorizationServers: string[];
  scopesSupported?: string[];
  resourceMetadataUrl: string;
  metadataPath: string;
}

function validateOAuthUrl(value: unknown, label: string): URL {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DjinnError('INVALID_MCP_SERVER', `McpServer ${label} must be a valid http or https URL`, 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DjinnError('INVALID_MCP_SERVER', `McpServer ${label} must be a valid http or https URL`, 400);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new DjinnError('INVALID_MCP_SERVER', `McpServer ${label} must be an http or https URL without embedded credentials`, 400);
  }
  return parsed;
}

function resolveOAuth(oauth: McpServerOAuthOptions | undefined, hasAuthorize: boolean): NormalizedOAuth | undefined {
  if (oauth === undefined) return undefined;
  if (!hasAuthorize) {
    throw new DjinnError('INVALID_MCP_SERVER', 'authorize is required when oauth is configured', 400);
  }
  if (!isPlainObject(oauth)) {
    throw new DjinnError('INVALID_MCP_SERVER', 'McpServer oauth must be an object', 400);
  }
  const resourceUrl = validateOAuthUrl(oauth.resource, 'oauth.resource');
  if (!Array.isArray(oauth.authorizationServers) || oauth.authorizationServers.length === 0) {
    throw new DjinnError('INVALID_MCP_SERVER', 'McpServer oauth.authorizationServers must be a nonempty array of URLs', 400);
  }
  const authorizationServers = oauth.authorizationServers.map((s, i) =>
    validateOAuthUrl(s, `oauth.authorizationServers[${i}]`).href.replace(/\/+$/, ''),
  );
  let scopesSupported: string[] | undefined;
  if (oauth.scopesSupported !== undefined) {
    if (!Array.isArray(oauth.scopesSupported) || !oauth.scopesSupported.every(s => typeof s === 'string' && s.trim())) {
      throw new DjinnError('INVALID_MCP_SERVER', 'McpServer oauth.scopesSupported must be an array of nonempty strings', 400);
    }
    scopesSupported = oauth.scopesSupported.map(s => s.trim());
  }
  const metadataUrl = oauth.resourceMetadataUrl !== undefined
    ? validateOAuthUrl(oauth.resourceMetadataUrl, 'oauth.resourceMetadataUrl')
    : new URL(OAUTH_METADATA_PATH, resourceUrl.origin);
  return {
    resource: resourceUrl.href,
    authorizationServers,
    ...(scopesSupported ? { scopesSupported } : {}),
    resourceMetadataUrl: metadataUrl.href,
    metadataPath: metadataUrl.pathname,
  };
}

interface NormalizedCors {
  origin: string;
  allowHeaders: string;
  maxAgeSeconds?: number;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      out[key.toLowerCase()] = value.join(', ');
    } else if (typeof value === 'string') {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

function resolveToolbox(
  input: Toolbox | readonly ToolboxEntry[],
): Toolbox {
  if (input instanceof Toolbox) return input;
  if (Array.isArray(input)) return new Toolbox(input);
  throw new DjinnError(
    'INVALID_MCP_SERVER',
    'McpServer requires a Toolbox or an array of CodeTool, LocalTool, Tool, or Mcp instances',
    400,
  );
}

function resolveCors(cors: boolean | McpCorsOptions | undefined): NormalizedCors | undefined {
  if (!cors) return undefined;
  if (cors === true) {
    return {
      origin: '*',
      allowHeaders: DEFAULT_CORS_ALLOW_HEADERS.join(', '),
    };
  }
  if (!isPlainObject(cors)) {
    throw new DjinnError('INVALID_MCP_SERVER', 'McpServer cors option must be a boolean or object', 400);
  }
  const rawOrigin = cors.origin;
  const origin = rawOrigin === undefined ? '*' : rawOrigin;
  if (typeof origin !== 'string' || !origin.trim()) {
    throw new DjinnError('INVALID_MCP_SERVER', 'McpServer cors.origin must be a nonempty string', 400);
  }
  const rawAllowHeaders = cors.allowHeaders;
  let allowHeaders: string;
  if (rawAllowHeaders === undefined) {
    allowHeaders = DEFAULT_CORS_ALLOW_HEADERS.join(', ');
  } else {
    if (!Array.isArray(rawAllowHeaders) || !rawAllowHeaders.every((h): h is string => typeof h === 'string' && h.trim().length > 0)) {
      throw new DjinnError('INVALID_MCP_SERVER', 'McpServer cors.allowHeaders must be an array of nonempty strings', 400);
    }
    allowHeaders = rawAllowHeaders.join(', ');
  }
  const rawMaxAge = cors.maxAgeSeconds;
  if (rawMaxAge !== undefined && (typeof rawMaxAge !== 'number' || !Number.isSafeInteger(rawMaxAge) || rawMaxAge < 0)) {
    throw new DjinnError('INVALID_MCP_SERVER', 'McpServer cors.maxAgeSeconds must be a non-negative integer', 400);
  }
  return {
    origin,
    allowHeaders,
    ...(rawMaxAge !== undefined ? { maxAgeSeconds: rawMaxAge } : {}),
  };
}

function rpcResult(id: string | number | null, result: Json): Json {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: string | number | null, code: number, message: string): Json {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds maxBodyBytes');
  }
}

function readRawBody(req: IncomingMessage, maxBodyBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBodyBytes) {
        req.resume();
        fail(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onError = (err: Error) => fail(err);

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/**
 * Framework-agnostic Streamable HTTP MCP server exposing a Djinn Toolbox.
 *
 * Mount on Express, Connect, or Polka via `server.middleware()`, on raw `node:http`
 * via `server.nodeHandler()`, or integrate with Fastify, Koa, Hono, or serverless
 * handlers via `server.handle(request)`.
 */
export class McpServer {
  readonly name: string;
  readonly version: string;
  readonly protocolVersion: string;
  private readonly toolbox: Toolbox;
  private readonly authorize: McpAuthorizeFn | undefined;
  private readonly oauth: NormalizedOAuth | undefined;
  private readonly requireSession: boolean;
  private readonly cors: NormalizedCors | undefined;
  private readonly maxBodyBytes: number;
  private readonly logger: LoggerInput | undefined;
  private readonly sessions = new Set<string>();

  constructor(options: McpServerOptions) {
    if (!isPlainObject(options)) {
      throw new DjinnError('INVALID_MCP_SERVER', 'McpServer options must be an object', 400);
    }
    this.toolbox = resolveToolbox(options.toolbox);
    const name = options.name ?? DEFAULT_NAME;
    const version = options.version ?? DEFAULT_VERSION;
    const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    if (typeof name !== 'string' || !name.trim()) {
      throw new DjinnError('INVALID_MCP_SERVER', 'McpServer name must be a nonempty string', 400);
    }
    if (typeof version !== 'string' || !version.trim()) {
      throw new DjinnError('INVALID_MCP_SERVER', 'McpServer version must be a nonempty string', 400);
    }
    if (typeof protocolVersion !== 'string' || !protocolVersion.trim()) {
      throw new DjinnError('INVALID_MCP_SERVER', 'McpServer protocolVersion must be a nonempty string', 400);
    }
    if (options.authorize !== undefined && typeof options.authorize !== 'function') {
      throw new DjinnError('INVALID_MCP_SERVER', 'McpServer authorize must be a function', 400);
    }
    if (options.maxBodyBytes !== undefined && (!Number.isSafeInteger(options.maxBodyBytes) || options.maxBodyBytes <= 0)) {
      throw new DjinnError('INVALID_MCP_SERVER', 'McpServer maxBodyBytes must be a positive integer', 400);
    }

    this.name = name.trim();
    this.version = version.trim();
    this.protocolVersion = protocolVersion.trim();
    this.authorize = options.authorize;
    this.oauth = resolveOAuth(options.oauth, typeof options.authorize === 'function');
    this.requireSession = options.requireSession === true;
    this.cors = resolveCors(options.cors);
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.logger = options.logger;
  }

  private log(level: LogLevel, event: string, data: Record<string, Json>): void {
    if (!this.logger) return;
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      event,
      data,
    };
    try {
      const result = typeof this.logger === 'function'
        ? this.logger(entry)
        : this.logger.write(entry);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => {});
      }
    } catch {
      // Never let a faulty logger sink break MCP request handling.
    }
  }

  /** Number of currently active stateful MCP sessions created via `initialize`. */
  get sessionCount(): number {
    return this.sessions.size;
  }

  /** Clears all active MCP sessions tracked by this server instance. */
  close(): void {
    this.sessions.clear();
  }

  /** Framework-agnostic Streamable HTTP request handler. */
  async handle(request: McpHttpRequest): Promise<McpHttpResponse> {
    const method = typeof request.method === 'string' ? request.method.toUpperCase() : '';
    const headers = normalizeHeaders(request.headers ?? {});
    const path = typeof request.path === 'string' ? request.path.split('?')[0] : undefined;
    validateLocals(request.locals, 'INVALID_REQUEST');
    const normalizedRequest: McpHttpRequest = {
      method,
      headers,
      ...(path !== undefined ? { path } : {}),
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.locals ? { locals: request.locals } : {}),
    };

    if (
      this.oauth &&
      method === 'GET' &&
      (path === OAUTH_METADATA_PATH || path === this.oauth.metadataPath)
    ) {
      return this.buildOAuthMetadataResponse();
    }

    if (method === 'OPTIONS') {
      if (this.cors) {
        return {
          status: 204,
          headers: this.buildHeaders({ allow: 'POST, DELETE, OPTIONS' }, true),
        };
      }
      return {
        status: 405,
        headers: this.buildHeaders({ allow: 'POST, DELETE' }),
        body: rpcError(null, -32000, 'Method not allowed'),
      };
    }

    let requestToolbox = this.toolbox;
    let mergedLocals: Record<string, unknown> | undefined = request.locals ? { ...request.locals } : undefined;

    if (this.authorize) {
      let authResult: McpAuthorizeResult = false;
      try {
        authResult = await this.authorize(normalizedRequest, this.toolbox);
      } catch (err) {
        this.log('warn', 'mcp.authorize.error', {
          error: err instanceof Error ? err.message : String(err),
        });
        authResult = false;
      }
      const allowed = typeof authResult === 'boolean'
        ? authResult
        : Boolean(authResult && typeof authResult === 'object' && authResult.allow === true);
      if (!allowed) {
        const unauthHeaders: Record<string, string> = {
          'content-type': 'application/json; charset=utf-8',
        };
        if (this.oauth) {
          const scopePart = this.oauth.scopesSupported?.length
            ? `, scope="${this.oauth.scopesSupported.join(' ')}"`
            : '';
          unauthHeaders['www-authenticate'] = `Bearer resource_metadata="${this.oauth.resourceMetadataUrl}"${scopePart}`;
        }
        return {
          status: 401,
          headers: this.buildHeaders(unauthHeaders),
          body: rpcError(null, -32001, 'Unauthorized'),
        };
      }
      if (typeof authResult === 'object' && authResult !== null && authResult.allow === true) {
        if (authResult.toolbox !== undefined) {
          if (!(authResult.toolbox instanceof Toolbox)) {
            throw new DjinnError('INVALID_MCP_SERVER', 'authorize() toolbox must be a Toolbox instance', 500);
          }
          requestToolbox = authResult.toolbox;
        }
        if (authResult.locals !== undefined) {
          validateLocals(authResult.locals, 'INVALID_REQUEST');
          mergedLocals = { ...(mergedLocals ?? {}), ...authResult.locals };
        }
      }
    }

    if (method === 'DELETE') {
      const sessionId = headers['mcp-session-id']?.trim();
      if (sessionId) {
        this.sessions.delete(sessionId);
      }
      return {
        status: 204,
        headers: this.buildHeaders({}),
      };
    }

    if (method !== 'POST') {
      return {
        status: 405,
        headers: this.buildHeaders({
          allow: this.cors ? 'POST, DELETE, OPTIONS' : 'POST, DELETE',
          'content-type': 'application/json; charset=utf-8',
        }),
        body: rpcError(null, -32000, 'Method not allowed'),
      };
    }

    const parsed = this.parseBody(request.body);
    if (!parsed.ok) {
      return {
        status: 400,
        headers: this.buildHeaders({ 'content-type': 'application/json; charset=utf-8' }),
        body: rpcError(null, parsed.code, parsed.message),
      };
    }

    return runWithScope(
      { signal: request.signal, locals: mergedLocals },
      ({ signal }) => this.dispatchRpc(parsed.rpc, headers['mcp-session-id']?.trim(), signal, requestToolbox),
    );
  }

  /**
   * Returns a dedicated Express/Connect middleware serving RFC 9728 OAuth 2.1 Protected Resource Metadata.
   * Mount at `app.get('/.well-known/oauth-protected-resource', server.oauthMetadataMiddleware())` when
   * `server.middleware()` itself is mounted under a subpath such as `/mcp`.
   */
  oauthMetadataMiddleware(): McpMiddleware {
    if (!this.oauth) {
      throw new DjinnError('INVALID_MCP_SERVER', 'oauthMetadataMiddleware() requires oauth to be configured', 400);
    }
    return (_req: McpMiddlewareRequest, res: McpMiddlewareResponse): void => {
      this.writeResponse(res, this.buildOAuthMetadataResponse());
    };
  }

  private buildOAuthMetadataResponse(): McpHttpResponse {
    const oauth = this.oauth!;
    return {
      status: 200,
      headers: this.buildHeaders({ 'content-type': 'application/json; charset=utf-8' }),
      body: {
        resource: oauth.resource,
        authorization_servers: oauth.authorizationServers,
        bearer_methods_supported: ['header'],
        ...(oauth.scopesSupported ? { scopes_supported: oauth.scopesSupported } : {}),
      },
    };
  }

  /** Returns a standard `node:http` request listener compatible with `http.createServer()`. */
  nodeHandler(): McpNodeHandler {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      await this.handleNodeRequest(req, res);
    };
  }

  /**
   * Returns an Express / Connect / Polka compatible `(req, res, next)` middleware.
   * Works whether or not `express.json()` is mounted ahead of it.
   */
  middleware(): McpMiddleware {
    return (req: McpMiddlewareRequest, res: McpMiddlewareResponse, next?: McpMiddlewareNext): void => {
      void this.handleNodeRequest(req, res).catch(err => {
        if (typeof next === 'function') {
          next(err);
          return;
        }
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(JSON.stringify(rpcError(null, -32603, 'Internal server error')));
        }
      });
    };
  }

  private async handleNodeRequest(
    req: McpMiddlewareRequest,
    res: McpMiddlewareResponse,
  ): Promise<void> {
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const headers = normalizeHeaders(req.headers);
      let body: unknown = req.body;

      if (method === 'POST' && body === undefined) {
        try {
          body = await readRawBody(req, this.maxBodyBytes);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            this.writeResponse(res, {
              status: 413,
              headers: this.buildHeaders({ 'content-type': 'application/json; charset=utf-8' }),
              body: rpcError(null, -32000, 'Request body exceeds maximum allowed size'),
            });
            return;
          }
          throw err;
        }
      }

      const response = await this.handle({
        method,
        headers,
        ...(req.url ? { path: req.url } : {}),
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      });

      this.writeResponse(res, response);
    } finally {
      res.off('close', onClose);
    }
  }

  private writeResponse(res: ServerResponse, response: McpHttpResponse): void {
    if (res.writableEnded) return;
    res.statusCode = response.status;
    for (const [key, value] of Object.entries(response.headers)) {
      res.setHeader(key, value);
    }
    if (response.body !== undefined) {
      if (!res.hasHeader('content-type')) {
        res.setHeader('content-type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify(response.body));
      return;
    }
    res.end();
  }

  private buildHeaders(
    base: Record<string, string>,
    isPreflight = false,
  ): Record<string, string> {
    const out: Record<string, string> = { ...base };
    if (this.cors) {
      out['access-control-allow-origin'] = this.cors.origin;
      out['access-control-expose-headers'] = this.oauth
        ? 'mcp-session-id, www-authenticate'
        : 'mcp-session-id';
      if (isPreflight) {
        out['access-control-allow-methods'] = 'POST, DELETE, OPTIONS';
        out['access-control-allow-headers'] = this.cors.allowHeaders;
        if (this.cors.maxAgeSeconds !== undefined) {
          out['access-control-max-age'] = String(this.cors.maxAgeSeconds);
        }
      }
    }
    return out;
  }

  private parseBody(
    raw: unknown,
  ): { ok: true; rpc: JsonRpcRequest } | { ok: false; code: number; message: string } {
    let value: unknown = raw;
    if (typeof value === 'string') {
      if (!value.trim()) {
        return { ok: false, code: -32700, message: 'Parse error: empty request body' };
      }
      try {
        value = JSON.parse(value);
      } catch {
        return { ok: false, code: -32700, message: 'Parse error: invalid JSON' };
      }
    } else if (Buffer.isBuffer(value)) {
      const text = value.toString('utf8');
      if (!text.trim()) {
        return { ok: false, code: -32700, message: 'Parse error: empty request body' };
      }
      try {
        value = JSON.parse(text);
      } catch {
        return { ok: false, code: -32700, message: 'Parse error: invalid JSON' };
      }
    }

    if (!isPlainObject(value) || value.jsonrpc !== '2.0' || typeof value.method !== 'string' || !value.method.trim()) {
      return { ok: false, code: -32600, message: 'Invalid Request: expected JSON-RPC 2.0 object with method' };
    }

    if (
      value.id !== undefined &&
      value.id !== null &&
      typeof value.id !== 'string' &&
      typeof value.id !== 'number'
    ) {
      return { ok: false, code: -32600, message: 'Invalid Request: id must be a string, number, or null' };
    }

    if (value.params !== undefined && !isPlainObject(value.params)) {
      return { ok: false, code: -32602, message: 'Invalid params: expected an object' };
    }

    return {
      ok: true,
      rpc: {
        jsonrpc: '2.0',
        ...(value.id !== undefined ? { id: value.id as string | number | null } : {}),
        method: value.method.trim(),
        ...(value.params !== undefined ? { params: value.params as Record<string, unknown> } : {}),
      },
    };
  }

  private async dispatchRpc(
    rpc: JsonRpcRequest,
    sessionId: string | undefined,
    signal: AbortSignal | undefined,
    toolbox: Toolbox = this.toolbox,
  ): Promise<McpHttpResponse> {
    const id = rpc.id === undefined ? null : rpc.id;
    const isNotification = rpc.id === undefined;
    const jsonHeaders = (extra: Record<string, string> = {}) =>
      this.buildHeaders({ 'content-type': 'application/json; charset=utf-8', ...extra });

    if (rpc.method === 'initialize') {
      const requestedVersion =
        typeof rpc.params?.protocolVersion === 'string' && SUPPORTED_PROTOCOL_VERSIONS.has(rpc.params.protocolVersion.trim())
          ? rpc.params.protocolVersion.trim()
          : this.protocolVersion;
      const extraHeaders: Record<string, string> = {};
      if (this.requireSession) {
        const newSessionId = randomUUID();
        this.sessions.add(newSessionId);
        extraHeaders['mcp-session-id'] = newSessionId;
        this.log('info', 'mcp.session.initialized', { sessionId: newSessionId });
      }
      return {
        status: 200,
        headers: jsonHeaders(extraHeaders),
        body: rpcResult(id, {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: this.name,
            version: this.version,
          },
        }),
      };
    }

    if (rpc.method === 'notifications/initialized') {
      const extra: Record<string, string> = sessionId && this.sessions.has(sessionId)
        ? { 'mcp-session-id': sessionId }
        : {};
      return {
        status: 202,
        headers: this.buildHeaders(extra),
      };
    }

    if (this.requireSession && (!sessionId || !this.sessions.has(sessionId))) {
      return {
        status: 400,
        headers: jsonHeaders(),
        body: rpcError(id, -32000, 'Valid mcp-session-id header is required; call initialize first'),
      };
    }

    const sessionHeader: Record<string, string> = sessionId && this.sessions.has(sessionId)
      ? { 'mcp-session-id': sessionId }
      : {};

    if (rpc.method === 'ping') {
      return {
        status: 200,
        headers: jsonHeaders(sessionHeader),
        body: rpcResult(id, {}),
      };
    }

    if (rpc.method === 'tools/list') {
      const tools = toolbox.list().map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as unknown as Json,
        ...(tool.annotations ? { annotations: tool.annotations as unknown as Json } : {}),
      }));
      return {
        status: 200,
        headers: jsonHeaders(sessionHeader),
        body: rpcResult(id, { tools }),
      };
    }

    if (rpc.method === 'tools/call') {
      const params = rpc.params ?? {};
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName) {
        return {
          status: 200,
          headers: jsonHeaders(sessionHeader),
          body: rpcError(id, -32602, 'Invalid params: tool name must be a nonempty string'),
        };
      }
      const rawArgs = params.arguments ?? {};
      if (!isPlainObject(rawArgs)) {
        return {
          status: 200,
          headers: jsonHeaders(sessionHeader),
          body: rpcError(id, -32602, 'Invalid params: tool arguments must be an object'),
        };
      }
      if (!toolbox.has(toolName)) {
        return {
          status: 200,
          headers: jsonHeaders(sessionHeader),
          body: rpcError(id, -32602, `Unknown tool "${toolName}"`),
        };
      }

      const callOptions: ToolCallOptions = signal ? { signal } : {};
      try {
        const result = await toolbox.call(
          toolName,
          rawArgs as Record<string, Json>,
          callOptions,
        );
        if (result.ok) {
          const val = result.value;
          const isMcpContentArray =
            isPlainObject(val) &&
            Array.isArray(val.content) &&
            val.content.length > 0 &&
            val.content.every(
              block =>
                isPlainObject(block) &&
                ((block.type === 'text' && typeof block.text === 'string') ||
                  (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string')),
            );
          if (isMcpContentArray) {
            const payload: Record<string, Json> = {
              content: (val as Record<string, Json>).content as Json,
              ...('structuredContent' in val && isPlainObject(val.structuredContent)
                ? { structuredContent: val.structuredContent as Json }
                : {}),
            };
            return {
              status: 200,
              headers: jsonHeaders(sessionHeader),
              body: rpcResult(id, payload),
            };
          }
          const text = typeof val === 'string'
            ? val
            : JSON.stringify(val);
          const payload: Record<string, Json> = {
            content: [{ type: 'text', text }],
            ...(isPlainObject(val) ? { structuredContent: val } : {}),
          };
          return {
            status: 200,
            headers: jsonHeaders(sessionHeader),
            body: rpcResult(id, payload),
          };
        }
        return {
          status: 200,
          headers: jsonHeaders(sessionHeader),
          body: rpcResult(id, {
            isError: true,
            content: [{ type: 'text', text: result.problem.message }],
          }),
        };
      } catch (err) {
        if (err instanceof DjinnError && (err.code === 'INVALID_TOOL_ARGUMENTS' || err.code === 'TOOL_NOT_FOUND')) {
          return {
            status: 200,
            headers: jsonHeaders(sessionHeader),
            body: rpcError(id, -32602, err.message),
          };
        }
        const message = err instanceof Error ? err.message : 'Tool execution failed';
        this.log('error', 'mcp.tool.error', { tool: toolName, error: message });
        return {
          status: 200,
          headers: jsonHeaders(sessionHeader),
          body: rpcResult(id, {
            isError: true,
            content: [{ type: 'text', text: message }],
          }),
        };
      }
    }

    if (isNotification) {
      return {
        status: 202,
        headers: this.buildHeaders(sessionHeader),
      };
    }

    return {
      status: 200,
      headers: jsonHeaders(sessionHeader),
      body: rpcError(id, -32601, `Method not found: ${rpc.method}`),
    };
  }
}
