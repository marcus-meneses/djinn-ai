import { createHash, randomBytes } from 'node:crypto';
import { DjinnError, getSignal } from '@djinn-ai/core';

const DEFAULT_OAUTH_TIMEOUT_MS = 15_000;

export interface McpOAuthDiscoveryOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface McpOAuthMetadata {
  /** Canonical MCP server URL passed to `discoverMcpOAuth`. */
  resource: string;
  /** RFC 9728 Protected Resource Metadata URL, when discovered. */
  resourceMetadataUrl?: string;
  /** Discovered OAuth 2.1 Authorization Server issuer URL. */
  authorizationServer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** RFC 7591 Dynamic Client Registration endpoint, when supported. */
  registrationEndpoint?: string;
  scopesSupported?: string[];
}

export interface McpOAuthRegisterOptions {
  clientName: string;
  redirectUris: readonly string[];
  grantTypes?: readonly string[];
  responseTypes?: readonly string[];
  tokenEndpointAuthMethod?: string;
  scope?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface McpOAuthClientRegistration {
  clientId: string;
  clientSecret?: string;
  redirectUris: string[];
  tokenEndpointAuthMethod?: string;
}

export interface McpOAuthAuthUrlOptions {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  /** Canonical MCP server URL (RFC 8707 resource indicator). */
  resource: string;
  scope?: string;
  /** Optional custom CSRF state; auto-generated if omitted. */
  state?: string;
}

export interface McpOAuthAuthUrlResult {
  url: string;
  state: string;
  codeVerifier: string;
  codeChallenge: string;
}

export interface McpOAuthExchangeOptions {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  /** Canonical MCP server URL (RFC 8707 resource indicator). */
  resource: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface McpOAuthRefreshOptions {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  /** Optional canonical MCP server URL (RFC 8707 resource indicator). */
  resource?: string;
  scope?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export interface McpOAuthTokenResponse {
  accessToken: string;
  tokenType: string;
  expiresIn?: number;
  expiresAt?: number;
  refreshToken?: string;
  scope?: string;
}

function assertHttpUrl(value: unknown, label: string): URL {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DjinnError('INVALID_MCP_OAUTH', `${label} must be a valid http or https URL`, 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new DjinnError('INVALID_MCP_OAUTH', `${label} must be a valid http or https URL`, 400);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new DjinnError('INVALID_MCP_OAUTH', `${label} must be an http or https URL without embedded credentials`, 400);
  }
  return parsed;
}

function oauthSignal(timeoutMs: number): AbortSignal {
  return AbortSignal.any([getSignal(), AbortSignal.timeout(timeoutMs)]);
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64url');
}

function parseTokenPayload(raw: unknown): McpOAuthTokenResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DjinnError('MCP_OAUTH_ERROR', 'OAuth token endpoint returned invalid JSON', 502);
  }
  const data = raw as Record<string, unknown>;
  if (typeof data.access_token !== 'string' || !data.access_token.trim()) {
    throw new DjinnError('MCP_OAUTH_ERROR', 'OAuth token response missing access_token', 502);
  }
  const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) ? data.expires_in : undefined;
  return {
    accessToken: data.access_token,
    tokenType: typeof data.token_type === 'string' && data.token_type.trim() ? data.token_type : 'Bearer',
    ...(expiresIn !== undefined ? { expiresIn, expiresAt: Date.now() + expiresIn * 1000 } : {}),
    ...(typeof data.refresh_token === 'string' && data.refresh_token ? { refreshToken: data.refresh_token } : {}),
    ...(typeof data.scope === 'string' && data.scope ? { scope: data.scope } : {}),
  };
}

/**
 * Discovers OAuth 2.1 metadata for a remote MCP server:
 * 1. Probes the endpoint unauthenticated for `401` + `WWW-Authenticate: Bearer resource_metadata="..."` (RFC 9728).
 * 2. Falls back to `/.well-known/oauth-protected-resource` on the MCP origin.
 * 3. Fetches Authorization Server Metadata (`/.well-known/oauth-authorization-server`, then `/.well-known/openid-configuration`).
 */
export async function discoverMcpOAuth(
  mcpUrl: string,
  options: McpOAuthDiscoveryOptions = {},
): Promise<McpOAuthMetadata> {
  const parsedMcp = assertHttpUrl(mcpUrl, 'mcpUrl');
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;

  let resourceMetadataUrl: string | undefined;
  let scopesSupported: string[] | undefined;

  // 1. Probe MCP endpoint for WWW-Authenticate header.
  try {
    const probe = await fetcher(parsedMcp.href, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'oauth-probe', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'djinn-oauth-discovery', version: '1.0.0' } } }),
      redirect: 'error',
      signal: oauthSignal(timeoutMs),
    });
    const wwwAuth = probe.headers.get('www-authenticate');
    await probe.body?.cancel().catch(() => {});
    if (wwwAuth) {
      const match = /resource_metadata="([^"]+)"/i.exec(wwwAuth);
      if (match?.[1]) {
        resourceMetadataUrl = assertHttpUrl(match[1], 'resource_metadata').href;
      }
    }
  } catch {
    // Continue to well-known fallback if probe fails.
  }

  // 2. Fetch RFC 9728 Protected Resource Metadata.
  let authorizationServer: string | undefined;
  const prmCandidates = resourceMetadataUrl
    ? [resourceMetadataUrl]
    : [`${parsedMcp.origin}/.well-known/oauth-protected-resource${parsedMcp.pathname === '/' ? '' : parsedMcp.pathname}`, `${parsedMcp.origin}/.well-known/oauth-protected-resource`];

  for (const candidate of prmCandidates) {
    try {
      const res = await fetcher(candidate, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: oauthSignal(timeoutMs),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      const prm = (await res.json()) as Record<string, unknown>;
      if (Array.isArray(prm.authorization_servers)) {
        const first = prm.authorization_servers.find((v): v is string => typeof v === 'string' && v.trim().length > 0);
        if (first) {
          authorizationServer = assertHttpUrl(first, 'authorization_servers[0]').href.replace(/\/+$/, '');
          resourceMetadataUrl = candidate;
        }
      }
      if (Array.isArray(prm.scopes_supported)) {
        scopesSupported = prm.scopes_supported.filter((v): v is string => typeof v === 'string');
      }
      if (authorizationServer) break;
    } catch {
      // Try next candidate.
    }
  }

  // 3. Fallback to MCP origin as Authorization Server (MCP 2025-03-26 compat).
  const authBase = authorizationServer ?? parsedMcp.origin;
  const asCandidates = [
    `${authBase}/.well-known/oauth-authorization-server`,
    `${authBase}/.well-known/openid-configuration`,
  ];

  for (const candidate of asCandidates) {
    try {
      const res = await fetcher(candidate, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: oauthSignal(timeoutMs),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      const meta = (await res.json()) as Record<string, unknown>;
      if (typeof meta.authorization_endpoint === 'string' && typeof meta.token_endpoint === 'string') {
        const authorizationEndpoint = assertHttpUrl(meta.authorization_endpoint, 'authorization_endpoint').href;
        const tokenEndpoint = assertHttpUrl(meta.token_endpoint, 'token_endpoint').href;
        const registrationEndpoint =
          typeof meta.registration_endpoint === 'string' && meta.registration_endpoint.trim()
            ? assertHttpUrl(meta.registration_endpoint, 'registration_endpoint').href
            : undefined;
        if (!scopesSupported && Array.isArray(meta.scopes_supported)) {
          scopesSupported = meta.scopes_supported.filter((v): v is string => typeof v === 'string');
        }
        return {
          resource: parsedMcp.href,
          ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
          authorizationServer: authBase,
          authorizationEndpoint,
          tokenEndpoint,
          ...(registrationEndpoint ? { registrationEndpoint } : {}),
          ...(scopesSupported ? { scopesSupported } : {}),
        };
      }
    } catch {
      // Try next candidate.
    }
  }

  throw new DjinnError('MCP_OAUTH_DISCOVERY_FAILED', 'Could not discover OAuth 2.1 metadata for MCP server', 502);
}

/** Performs RFC 7591 Dynamic Client Registration against an OAuth 2.1 `registration_endpoint`. */
export async function registerMcpOAuthClient(
  registrationEndpoint: string,
  options: McpOAuthRegisterOptions,
): Promise<McpOAuthClientRegistration> {
  const endpoint = assertHttpUrl(registrationEndpoint, 'registrationEndpoint');
  if (!options.clientName.trim()) {
    throw new DjinnError('INVALID_MCP_OAUTH', 'clientName must be a nonempty string', 400);
  }
  if (!Array.isArray(options.redirectUris) || options.redirectUris.length === 0) {
    throw new DjinnError('INVALID_MCP_OAUTH', 'redirectUris must contain at least one URL', 400);
  }
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;

  const res = await fetcher(endpoint.href, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: options.clientName,
      redirect_uris: [...options.redirectUris],
      grant_types: options.grantTypes ? [...options.grantTypes] : ['authorization_code', 'refresh_token'],
      response_types: options.responseTypes ? [...options.responseTypes] : ['code'],
      token_endpoint_auth_method: options.tokenEndpointAuthMethod ?? 'none',
      ...(options.scope ? { scope: options.scope } : {}),
    }),
    redirect: 'error',
    signal: oauthSignal(timeoutMs),
  });

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new DjinnError('MCP_OAUTH_ERROR', `Dynamic client registration failed (HTTP ${res.status})`, 502);
  }

  const data = (await res.json()) as Record<string, unknown>;
  if (typeof data.client_id !== 'string' || !data.client_id.trim()) {
    throw new DjinnError('MCP_OAUTH_ERROR', 'Dynamic client registration response missing client_id', 502);
  }
  return {
    clientId: data.client_id,
    ...(typeof data.client_secret === 'string' && data.client_secret ? { clientSecret: data.client_secret } : {}),
    redirectUris: Array.isArray(data.redirect_uris)
      ? data.redirect_uris.filter((v): v is string => typeof v === 'string')
      : [...options.redirectUris],
    ...(typeof data.token_endpoint_auth_method === 'string' ? { tokenEndpointAuthMethod: data.token_endpoint_auth_method } : {}),
  };
}

/** Builds an OAuth 2.1 Authorization Code + PKCE (S256) authorization URL with RFC 8707 `resource` indicator. */
export function createMcpAuthUrl(options: McpOAuthAuthUrlOptions): McpOAuthAuthUrlResult {
  const endpoint = assertHttpUrl(options.authorizationEndpoint, 'authorizationEndpoint');
  if (!options.clientId.trim()) {
    throw new DjinnError('INVALID_MCP_OAUTH', 'clientId must be a nonempty string', 400);
  }
  assertHttpUrl(options.redirectUri, 'redirectUri');
  const resource = assertHttpUrl(options.resource, 'resource');

  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest());
  const state = options.state?.trim() || base64Url(randomBytes(16));

  endpoint.searchParams.set('response_type', 'code');
  endpoint.searchParams.set('client_id', options.clientId);
  endpoint.searchParams.set('redirect_uri', options.redirectUri);
  endpoint.searchParams.set('code_challenge', codeChallenge);
  endpoint.searchParams.set('code_challenge_method', 'S256');
  endpoint.searchParams.set('state', state);
  endpoint.searchParams.set('resource', resource.href);
  if (options.scope?.trim()) {
    endpoint.searchParams.set('scope', options.scope.trim());
  }

  return {
    url: endpoint.href,
    state,
    codeVerifier,
    codeChallenge,
  };
}

/** Exchanges an OAuth 2.1 authorization code + PKCE verifier for an access token (and optional refresh token). */
export async function exchangeMcpOAuthCode(options: McpOAuthExchangeOptions): Promise<McpOAuthTokenResponse> {
  const endpoint = assertHttpUrl(options.tokenEndpoint, 'tokenEndpoint');
  const resource = assertHttpUrl(options.resource, 'resource');
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;

  const form = new URLSearchParams();
  form.set('grant_type', 'authorization_code');
  form.set('client_id', options.clientId);
  if (options.clientSecret) form.set('client_secret', options.clientSecret);
  form.set('code', options.code);
  form.set('redirect_uri', options.redirectUri);
  form.set('code_verifier', options.codeVerifier);
  form.set('resource', resource.href);

  const res = await fetcher(endpoint.href, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
    redirect: 'error',
    signal: oauthSignal(timeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new DjinnError('MCP_OAUTH_ERROR', `OAuth code exchange failed (HTTP ${res.status})`, 502);
  }
  return parseTokenPayload(await res.json());
}

/** Refreshes an expired OAuth 2.1 access token using a `refresh_token`. */
export async function refreshMcpOAuthToken(options: McpOAuthRefreshOptions): Promise<McpOAuthTokenResponse> {
  const endpoint = assertHttpUrl(options.tokenEndpoint, 'tokenEndpoint');
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;

  const form = new URLSearchParams();
  form.set('grant_type', 'refresh_token');
  form.set('client_id', options.clientId);
  if (options.clientSecret) form.set('client_secret', options.clientSecret);
  form.set('refresh_token', options.refreshToken);
  if (options.resource) form.set('resource', assertHttpUrl(options.resource, 'resource').href);
  if (options.scope) form.set('scope', options.scope);

  const res = await fetcher(endpoint.href, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
    redirect: 'error',
    signal: oauthSignal(timeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new DjinnError('MCP_OAUTH_ERROR', `OAuth token refresh failed (HTTP ${res.status})`, 502);
  }
  return parseTokenPayload(await res.json());
}
