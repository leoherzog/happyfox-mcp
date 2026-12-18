/**
 * HappyFox MCP Adapter - Cloudflare Worker Entry Point
 * MCP 2026-07-28 Streamable HTTP Transport with OAuth 2.0 Authentication
 */

import { AuthorizationError, CimdFetchError, OAuthProvider, authorizationErrorRedirect } from '@cloudflare/workers-oauth-provider';
import type {
  OAuthHelpers,
  AuthRequest,
  CompleteAuthorizationOptions,
  ConsentDescription,
  OAuthResourceAuth,
} from '@cloudflare/workers-oauth-provider';
import {
  Env,
  AuthContext,
  HappyFoxAuth,
  MCPRequest,
  MCPResponse,
  MCP_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  SUPPORTED_METHODS,
  METHODS_REQUIRING_MCP_NAME,
  META_PROTOCOL_VERSION,
  META_CLIENT_CAPABILITIES,
  PARSE_ERROR,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  INVALID_PARAMS,
  INTERNAL_ERROR,
  HEADER_MISMATCH,
  UNSUPPORTED_PROTOCOL_VERSION,
  UNAUTHORIZED,
  INSUFFICIENT_SCOPE,
  InsufficientScopeError,
  CredentialsRejectedError,
  isSupportedMethod,
  type UnsupportedProtocolVersionData,
} from './types';
import { MCPServer } from './mcp/server';
import { CORSMiddleware } from './middleware/cors';
import { decodeMcpHeaderValue, hasValidHeaderCharacters, HeaderValueError } from './mcp/headers';
import { renderConsentPage, renderErrorPage } from './oauth/views/consent';
import { renderHomePage } from './views/home';
import { validateAndResolveStaff, permissionWarnings } from './oauth/services/happyfox-validator';
import { CredentialStore, decodeEncryptionKey, storedAuth } from './oauth/services/credential-store';
import { revalidateOnRefresh } from './oauth/services/grant-revalidation';
import { ACCOUNT_NAME_PATTERN, isRegion, parseApiHost } from './happyfox/host';
import {
  AVAILABLE_SCOPES,
  DEFAULT_SCOPES,
  StoredCredentials,
  CREDENTIAL_TTL_SECONDS,
  HappyFoxScope,
  OAuthProps,
} from './oauth/types';

const INVALID_API_HOST_MESSAGE =
  'Enter the custom domain as a host name only, such as support.example.com, without https://, a port or a path.';

/** The MCP endpoint: the OAuth provider's apiRoute and the path of the protected resource `<origin>/mcp`. */
const MCP_PATH = '/mcp';

/**
 * The resource's required scopes: the provider's `requiredScopes`, which its own 401s name, and
 * the `scope` of every `invalid_token` challenge the handler builds, so both 401s match.
 */
const REQUIRED_SCOPES: string[] = AVAILABLE_SCOPES;

/** The RFC 9728 document for the resource `<origin>/mcp`, whichever path under /mcp was requested. */
function resourceMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

/** True for the paths the OAuth provider routes to the API handler: /mcp and everything under it. */
function isMcpPath(pathname: string): boolean {
  return pathname === MCP_PATH || pathname.startsWith(`${MCP_PATH}/`);
}

const VERSION_NOTE = `this server implements MCP ${MCP_PROTOCOL_VERSION} only`;

/**
 * Name the supported revision in an error answering a legacy `initialize`, which has no
 * fall-forward mechanism and may show only this message to its user. The note goes before the
 * final period, so the message stays one sentence; a message that already carries it is unchanged.
 */
function withVersionNote(message: string, method: unknown): string {
  if (method !== 'initialize' || message.includes(VERSION_NOTE)) return message;
  return `${message.replace(/\.$/, '')} (${VERSION_NOTE}).`;
}

/**
 * Parse a JSON-RPC body, keeping the source text of its top-level numeric `id`. Parsing rounds a
 * number to the nearest double, so `1.00000000000000001` arrives as 1 and `4503599627370496.5` as
 * 4503599627370496; only the source shows that such an id was not an integer. An `id` nested in
 * params, such as a tool argument, has another holder and is ignored.
 */
function parseJsonRpcBody(text: string): { body: unknown; idSource?: string } {
  const idSources = new WeakMap<object, string>();
  const body: unknown = JSON.parse(text, function (this: object, key: string, value: unknown, context?: { source?: string }) {
    if (key === 'id' && typeof value === 'number' && typeof context?.source === 'string') {
      idSources.set(this, context.source);
    }
    return value;
  });
  return { body, idSource: typeof body === 'object' && body !== null ? idSources.get(body) : undefined };
}

/**
 * Extended environment with OAuth provider helpers
 */
interface EnvWithOAuth extends Env {
  OAUTH_PROVIDER: OAuthHelpers;
}

/**
 * Build AuthContext from OAuth props by retrieving stored credentials.
 * @param tokenScopes - the scopes the access token carries, which can be narrower than the grant's
 */
async function buildAuthContext(
  props: OAuthProps,
  env: Env,
  tokenScopes?: string[]
): Promise<AuthContext> {
  const credentialStore = new CredentialStore(env.OAUTH_KV, env.CREDENTIAL_ENCRYPTION_KEY);
  const storedCreds = await credentialStore.retrieve(props.tokenId);

  if (!storedCreds) {
    throw new Error('Credentials not found or expired');
  }

  return {
    // Throws for a region, account or host that consent would reject, so a crafted record
    // can never reach a request URL or a reference-cache key.
    credentials: storedAuth(storedCreds),
    staffId: storedCreds.staffId,
    scopes: tokenScopes ?? props.scopes ?? [],
  };
}

/**
 * MCP API Handler - processes authenticated MCP requests.
 *
 * MCP 2026-07-28 is stateless: `Mcp-Session-Id` and `Last-Event-ID` are never read, minted or
 * echoed - inbound copies are ignored, not rejected. Do not re-introduce them.
 * env/ctx are 'any' to satisfy OAuthProvider's handler type; it adds `props` and `auth` at runtime.
 * Exported so unit tests can drive the pipeline directly; the provider answers 401 to a request
 * without a valid token before it runs.
 */
export class McpApiHandler {
  async fetch(
    request: Request,
    env: any,
    ctx: any
  ): Promise<Response> {
    const typedEnv = env as Env;
    const typedCtx = ctx as ExecutionContext & { props: OAuthProps; auth?: OAuthResourceAuth };

    const corsMiddleware = new CORSMiddleware(typedEnv.ALLOWED_ORIGINS);
    const origin = request.headers.get('Origin');

    // 1. Origin validation - an absent Origin is allowed (non-browser clients). The default
    //    export runs this check before the OAuth provider; this copy is defense in depth.
    if (!corsMiddleware.isOriginValid(origin)) {
      return corsMiddleware.handleInvalidOrigin();
    }

    const corsHeaders = corsMiddleware.getCORSHeaders(origin);

    // 2. Handle OPTIONS preflight (the default export answers it first in production)
    if (request.method === 'OPTIONS') {
      return corsMiddleware.handlePreflight(origin, request.headers.get('Access-Control-Request-Headers'));
    }

    // 3. POST only: no SSE stream (GET) and no session termination (DELETE).
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed. This server implements MCP 2026-07-28 (POST only).', {
        status: 405,
        headers: { ...corsHeaders, 'Allow': 'POST, OPTIONS', 'Content-Type': 'text/plain' }
      });
    }

    // 4. Parse request body, keeping the source text of its numeric id
    let rawBody: unknown;
    let idSource: string | undefined;
    try {
      ({ body: rawBody, idSource } = parseJsonRpcBody(await request.text()));
    } catch {
      return this.jsonRpcError(PARSE_ERROR, 'Parse error: Invalid JSON', undefined, 400, corsHeaders);
    }

    // 5. Reject batch requests - one JSON-RPC message per POST
    if (Array.isArray(rawBody)) {
      return this.jsonRpcError(INVALID_REQUEST, 'Invalid Request: Batch requests are not supported.', undefined, 400, corsHeaders);
    }

    // 6. The body must be a single JSON-RPC object
    if (!rawBody || typeof rawBody !== 'object') {
      return this.jsonRpcError(INVALID_REQUEST, 'Invalid Request: Body must be a single JSON-RPC request object.', undefined, 400, corsHeaders);
    }

    const body = rawBody as Record<string, unknown>;
    const id = this.readId(body, idSource);
    // Every error from here on echoes the id when it is readable, and names the supported
    // revision when the body is a legacy `initialize`.
    const fail = (
      code: number,
      message: string,
      status: number,
      data?: unknown,
      extraHeaders?: Record<string, string>
    ): Response => this.jsonRpcError(code, withVersionNote(message, body.method), id, status, corsHeaders, data, extraHeaders);

    // 7. jsonrpc envelope
    if (body.jsonrpc !== '2.0') {
      return fail(INVALID_REQUEST, 'Invalid Request: Missing or invalid jsonrpc field', 400);
    }

    // 8. method
    if (typeof body.method !== 'string' || body.method.length === 0) {
      return fail(INVALID_REQUEST, 'Invalid Request: Missing or invalid method field', 400);
    }
    const method = body.method;

    // 9. No id means a notification: this revision defines none, so do no work and 202.
    if (!('id' in body)) {
      return new Response(null, { status: 202, headers: corsHeaders });
    }

    // 10. Requests MUST carry a string or integer id - unlike base JSON-RPC, null is invalid.
    //     readId leaves out a number it cannot echo as written, such as a fraction parsing
    //     rounded to an integer; a fraction parsed exactly, such as 1.5, is echoed in the error.
    if (id === undefined || (typeof id === 'number' && !Number.isInteger(id))) {
      return fail(
        INVALID_REQUEST,
        typeof body.id === 'number'
          ? 'Invalid Request: a numeric id must be an integer, written without a fraction or exponent, no larger than 2^53 - 1 in magnitude.'
          : 'Invalid Request: id must be a string or a number.',
        400
      );
    }

    // 11. Accept header
    const acceptHeader = request.headers.get('Accept') || '';
    const hasJson = acceptHeader.includes('application/json') || acceptHeader.includes('*/*');
    const hasSSE = acceptHeader.includes('text/event-stream') || acceptHeader.includes('*/*');
    if (!hasJson || !hasSSE) {
      return fail(INVALID_REQUEST, 'Invalid Request: Accept header must include application/json and text/event-stream.', 400);
    }

    // 12. Content-Type header
    const contentType = request.headers.get('Content-Type');
    if (!contentType || !contentType.includes('application/json')) {
      return fail(INVALID_REQUEST, 'Invalid Request: Content-Type must be application/json', 400);
    }

    // 13. A plain header value may hold only HTAB and 0x20-0x7E; anything else must be
    //     sentinel-encoded, which only Mcp-Name supports. Checked before any comparison.
    const protocolVersionHeader = request.headers.get('MCP-Protocol-Version');
    const mcpMethodHeader = request.headers.get('Mcp-Method');
    for (const [name, value] of [['MCP-Protocol-Version', protocolVersionHeader], ['Mcp-Method', mcpMethodHeader]] as const) {
      if (value && !hasValidHeaderCharacters(value)) {
        return fail(HEADER_MISMATCH, `Header mismatch: ${name} header contains invalid characters.`, 400);
      }
    }

    const params = this.asObject(body.params);
    const meta = params ? this.asObject(params._meta) : undefined;
    const metaProtocolVersion = meta ? meta[META_PROTOCOL_VERSION] : undefined;

    // 14. A revision this server does not implement gets -32022 after the envelope, Accept,
    //     Content-Type and header-character checks above, but before the Mcp-Method, protocol
    //     version presence, params and Mcp-Name rules below, so a client of another revision can
    //     retry from data.supported. A body naming yet another version is still a header mismatch.
    if (protocolVersionHeader && !SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersionHeader)) {
      if (typeof metaProtocolVersion === 'string' && metaProtocolVersion !== protocolVersionHeader) {
        return fail(HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version header value '${protocolVersionHeader}' does not match body value '${metaProtocolVersion}'`, 400);
      }
      return fail(
        UNSUPPORTED_PROTOCOL_VERSION,
        `Unsupported protocol version: ${protocolVersionHeader} (${VERSION_NOTE}).`,
        400,
        {
          supported: [...SUPPORTED_PROTOCOL_VERSIONS],
          requested: protocolVersionHeader,
        } satisfies UnsupportedProtocolVersionData
      );
    }

    // 15/16. Mcp-Method must be present and match the body method exactly (values are case-sensitive).
    if (!mcpMethodHeader) {
      return fail(HEADER_MISMATCH, `Header mismatch: Mcp-Method header is required (${VERSION_NOTE}).`, 400);
    }
    if (mcpMethodHeader !== method) {
      return fail(HEADER_MISMATCH, `Header mismatch: Mcp-Method header value '${mcpMethodHeader}' does not match body value '${method}'`, 400);
    }

    // 17. MCP-Protocol-Version must be present
    if (!protocolVersionHeader) {
      return fail(HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version header is required (${VERSION_NOTE}).`, 400);
    }

    // 18. params and params._meta are structurally required on every request
    if (!params || !meta || typeof metaProtocolVersion !== 'string') {
      return fail(INVALID_PARAMS, `Invalid params: params._meta['${META_PROTOCOL_VERSION}'] is required and must be a string`, 400);
    }

    // 19. The header and the body must agree on the protocol version. Step 14 let only a
    //     supported header through, so agreement also settles the version.
    if (protocolVersionHeader !== metaProtocolVersion) {
      return fail(HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version header value '${protocolVersionHeader}' does not match body value '${metaProtocolVersion}'`, 400);
    }

    // 20. clientCapabilities is required; clientInfo is NOT - its absence is legal
    if (!this.asObject(meta[META_CLIENT_CAPABILITIES])) {
      return fail(INVALID_PARAMS, `Invalid params: params._meta['${META_CLIENT_CAPABILITIES}'] is required and must be an object`, 400);
    }

    // 21-26. Mcp-Name mirrors params.name / params.uri on the methods that carry one
    if (METHODS_REQUIRING_MCP_NAME.includes(method)) {
      const rawMcpName = request.headers.get('Mcp-Name');
      if (!rawMcpName) {
        return fail(HEADER_MISMATCH, `Header mismatch: Mcp-Name header is required for ${method}`, 400);
      }
      // The raw value, before sentinel decoding: a decoded value may hold any character.
      if (!hasValidHeaderCharacters(rawMcpName)) {
        return fail(HEADER_MISMATCH, 'Header mismatch: Mcp-Name header contains invalid characters.', 400);
      }

      let decodedMcpName: string;
      try {
        decodedMcpName = decodeMcpHeaderValue(rawMcpName);
      } catch (error) {
        if (error instanceof HeaderValueError) {
          return fail(HEADER_MISMATCH, error.message, 400);
        }
        throw error;
      }

      // A missing/non-string mirrored body field is a schema failure: -32602.
      // -32020 is reserved for a header that disagrees with a body value that is there.
      const field = method === 'tools/call' ? 'name' : 'uri';
      const bodyValue = params[field];
      if (typeof bodyValue !== 'string' || bodyValue.length === 0) {
        return fail(INVALID_PARAMS, `Invalid params: params.${field} is required and must be a non-empty string (Mcp-Name header was '${decodedMcpName}')`, 400);
      }
      if (decodedMcpName !== bodyValue) {
        return fail(HEADER_MISMATCH, `Header mismatch: Mcp-Name header value '${decodedMcpName}' does not match body value '${bodyValue}'`, 400);
      }

      // CallToolRequest allows only an object here, so null, an array or a scalar is a malformed
      // request, refused before any tool runs. Absent arguments dispatch as {}.
      if (method === 'tools/call' && 'arguments' in params && !this.asObject(params.arguments)) {
        return fail(INVALID_PARAMS, 'Invalid params: params.arguments must be an object.', 400);
      }
    }

    // 27. Unknown RPC methods are 404 at the transport layer
    if (!isSupportedMethod(method)) {
      return fail(
        METHOD_NOT_FOUND,
        `Method not found: ${method} (${VERSION_NOTE}).`,
        404,
        {
          supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
          supportedMethods: [...SUPPORTED_METHODS],
        }
      );
    }

    // 28. The key decrypts the stored credentials, so it is checked just before they are read:
    //     a misconfigured server answers 500, not 401, and every validation error above still
    //     reaches the client as it would on a working deployment.
    if (!decodeEncryptionKey(typedEnv.CREDENTIAL_ENCRYPTION_KEY)) {
      return fail(INTERNAL_ERROR, 'Internal error: server misconfigured.', 500);
    }

    // 29. Build AuthContext. The bearer token was valid but its credentials are gone,
    //     so the token is unusable: RFC 6750 `invalid_token` plus the resource_metadata
    //     pointer the client needs to re-authorize.
    let authContext: AuthContext;
    try {
      authContext = await buildAuthContext(typedCtx.props, typedEnv, typedCtx.auth?.scope);
    } catch {
      return fail(
        UNAUTHORIZED,
        'Unauthorized: stored credentials are missing or expired, so re-authorize.',
        401,
        undefined,
        { 'WWW-Authenticate': this.bearerChallenge(request, 'invalid_token', 'Stored credentials are missing or expired', REQUIRED_SCOPES) }
      );
    }

    // 30. Dispatch. Everything the protocol layer returns is HTTP 200, including
    //     application-level -32602. Only two failures throw: a scope failure is HTTP 403
    //     with an `insufficient_scope` challenge naming the scopes required, and a HappyFox
    //     401 ends the grant and is HTTP 401 with an `invalid_token` challenge.
    const mcpServer = new MCPServer(authContext, typedEnv.TOOL_CALL_LIMITER);
    let response: MCPResponse;
    try {
      response = await mcpServer.handleRequest(body as unknown as MCPRequest);
    } catch (error) {
      if (error instanceof CredentialsRejectedError) {
        await this.endGrant(env, typedCtx.props.tokenId);
        return fail(
          UNAUTHORIZED,
          'Unauthorized: HappyFox rejected the stored API key and auth code, so re-authorize with a working key.',
          401,
          undefined,
          { 'WWW-Authenticate': this.bearerChallenge(request, 'invalid_token', 'HappyFox rejected the stored API key and auth code', REQUIRED_SCOPES) }
        );
      }
      if (error instanceof InsufficientScopeError) {
        return fail(
          INSUFFICIENT_SCOPE,
          error.message,
          403,
          { requiredScopes: error.requiredScopes },
          { 'WWW-Authenticate': this.bearerChallenge(request, 'insufficient_scope', error.message, error.requiredScopes) }
        );
      }
      throw error;
    }

    return new Response(JSON.stringify(response), {
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }

  /**
   * End a grant whose HappyFox credentials were rejected: delete the stored credentials, so its
   * access tokens fail step 29 and its refresh fails revalidation, then revoke the OAuth grant.
   * Consent makes the tokenId the grant's userId, and a tokenId is minted per consent, so this
   * revokes only the grant that made the request. Failures are logged, never thrown.
   */
  private async endGrant(env: Partial<EnvWithOAuth>, tokenId: string): Promise<void> {
    try {
      await new CredentialStore(env.OAUTH_KV!, env.CREDENTIAL_ENCRYPTION_KEY!).delete(tokenId);
    } catch (error) {
      console.error('Failed to delete rejected credentials:', error);
    }

    const provider = env.OAUTH_PROVIDER;
    if (!provider) return;
    try {
      const { items } = await provider.listUserGrants(tokenId);
      await Promise.all(items.map(grant => provider.revokeGrant(grant.id, tokenId)));
    } catch (error) {
      console.error('Failed to revoke grant with rejected credentials:', error);
    }
  }

  /**
   * RFC 6750 §3 Bearer challenge. `resource_metadata` (RFC 9728 §5.1) names the document of the
   * configured resource `<origin>/mcp`, the one the OAuth provider names on its own 401s, even for
   * a request to a path under /mcp, whose own path has no document. Quotes and control chars are
   * stripped from free text.
   */
  private bearerChallenge(request: Request, error: string, description: string, scope?: string[]): string {
    const resourceMetadata = resourceMetadataUrl(new URL(request.url).origin);
    const quote = (value: string) => `"${value.replace(/["\\\x00-\x1f\x7f]/g, '')}"`;
    const parts = [
      'realm="OAuth"',
      `resource_metadata=${quote(resourceMetadata)}`,
      `error="${error}"`,
      `error_description=${quote(description)}`,
    ];
    if (scope && scope.length > 0) {
      parts.push(`scope=${quote(scope.join(' '))}`);
    }
    return `Bearer ${parts.join(', ')}`;
  }

  /**
   * Read a JSON-RPC id that can be echoed exactly. Undefined when absent, not a string/number,
   * or a number parsing may have changed: beyond ±(2^53 - 1), where integers are rounded, not
   * finite, which would serialize as null, or written other than it would be echoed, such as
   * `1.00000000000000001` (parsed as 1), `1.0` or `1e2`. The `id` member is then omitted
   * entirely, never sent as null or as a different number.
   * @param idSource - the id's JSON source text; undefined when the runtime does not expose it
   */
  private readId(body: Record<string, unknown>, idSource?: string): string | number | undefined {
    const raw = body.id;
    if (typeof raw === 'string') return raw;
    if (
      typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw) <= Number.MAX_SAFE_INTEGER &&
      (idSource === undefined || idSource === String(raw))
    ) return raw;
    return undefined;
  }

  /** Narrow a value to a plain (non-null, non-array) JSON object. */
  private asObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  }

  private jsonRpcError(
    code: number,
    message: string,
    id: string | number | undefined,
    status: number,
    corsHeaders: Record<string, string> = {},
    data?: unknown,
    extraHeaders: Record<string, string> = {}
  ): Response {
    const body: MCPResponse = {
      jsonrpc: '2.0',
      error: { code, message, ...(data !== undefined && { data }) },
      ...(id !== undefined && { id }),
    };
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...corsHeaders, ...extraHeaders }
    });
  }
}

/**
 * Default Handler - non-API requests (home page, consent flow).
 * env is 'any' to satisfy OAuthProvider's generic handler type.
 */
const defaultHandler = {
  async fetch(request: Request, env: any): Promise<Response> {
    const typedEnv = env as EnvWithOAuth;
    const url = new URL(request.url);

    // Handle the home page (read-only, safe to cache at the edge)
    if (url.pathname === '/') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method Not Allowed', {
          status: 405,
          headers: { 'Allow': 'GET, HEAD', 'Cache-Control': 'no-store' }
        });
      }
      return new Response(renderHomePage(`${url.protocol}//${url.host}`), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
        }
      });
    }

    // OAuthProvider answers /.well-known/oauth-authorization-server and the RFC 9728 document
    // for its resource, /.well-known/oauth-protected-resource/mcp, before delegating here.

    if (url.pathname === '/authorize') {
      return handleAuthorize(request, typedEnv);
    }

    if (url.pathname === '/api/validate-staff' && request.method === 'POST') {
      return handleValidateStaff(request);
    }

    return new Response('Not Found', { status: 404 });
  }
};

/**
 * Generate a CSRF token
 */
function generateCsrfToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes));
}

/**
 * Constant-time string comparison using SHA-256 hashing + timingSafeEqual.
 * Hashing both values to a fixed size prevents leaking length information.
 */
async function timingSafeCompare(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(hashA, hashB);
}

/** True when `token` is non-empty and equals the request's `csrf_token` cookie. */
async function csrfTokenMatches(request: Request, token: string): Promise<boolean> {
  const cookie = /(?:^|;\s*)csrf_token=([^;]+)/.exec(request.headers.get('Cookie') ?? '')?.[1] ?? '';
  return token !== '' && cookie !== '' && await timingSafeCompare(token, cookie);
}

/**
 * Every HTML response from /authorize. No other site may frame the consent page, where it could
 * trick the user into approving (OAuth 2.1 §7.10: authorization servers MUST prevent clickjacking).
 * X-Frame-Options covers browsers that predate CSP frame-ancestors.
 */
function authorizePage(html: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      ...headers,
    },
  });
}

/**
 * Handle /authorize endpoint
 */
async function handleAuthorize(request: Request, env: EnvWithOAuth): Promise<Response> {
  try {
    const oauthReq: AuthRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);

    // parseAuthRequest has validated the redirect_uri, so from here on a refused request goes back
    // to the client with error, state and iss (RFC 6749 §4.1.2.1, RFC 9207) instead of a local page.

    // The library already refuses every response type but 'code'.
    if (oauthReq.responseType !== 'code') {
      return Response.redirect(authorizationErrorRedirect(oauthReq, 'unsupported_response_type', 'Only the code response type is supported.'), 302);
    }

    // PKCE required. The library already refuses a public client without it.
    if (!oauthReq.codeChallenge || oauthReq.codeChallengeMethod !== 'S256') {
      return Response.redirect(authorizationErrorRedirect(oauthReq, 'invalid_request', 'PKCE with S256 is required.'), 302);
    }

    // Parse scopes - refuse a request that names only scopes this server does not have
    let requestedScopes = oauthReq.scope.filter(s => AVAILABLE_SCOPES.includes(s as HappyFoxScope));
    if (requestedScopes.length === 0 && oauthReq.scope.length > 0) {
      return Response.redirect(authorizationErrorRedirect(oauthReq, 'invalid_scope', 'None of the requested scopes are valid.'), 302);
    }
    if (requestedScopes.length === 0) {
      requestedScopes = [...DEFAULT_SCOPES];
    }

    if (request.method === 'GET') {
      // The client's name and, for a CIMD client, its domain; where the code goes, and whether
      // that is this computer. One metadata lookup, which throws CimdFetchError like lookupClient.
      const consent = await env.OAUTH_PROVIDER.describeConsent(oauthReq);
      const csrfToken = generateCsrfToken();
      const html = renderConsentPage({
        clientName: consent.clientName,
        clientDomain: consent.clientDomain,
        redirectHost: consent.redirectHost,
        redirectIsLoopback: consent.redirectIsLoopback,
        requestedScopes,
        csrfToken,
      });
      return authorizePage(html, 200, {
        // Path=/ so /api/validate-staff receives it too.
        'Set-Cookie': `csrf_token=${csrfToken}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=600`,
      });
    }

    if (request.method === 'POST') {
      const formData = await request.formData();

      const csrfToken = formField(formData, 'csrf_token');
      if (!(await csrfTokenMatches(request, csrfToken))) {
        return authorizePage(renderErrorPage('Invalid Request', 'CSRF token validation failed. Please try again.'), 400);
      }

      // The Deny button: tell the client, which would otherwise wait on its callback until it times out.
      if (formField(formData, 'action') === 'deny') {
        return Response.redirect(authorizationErrorRedirect(oauthReq, 'access_denied'), 302);
      }

      const consent = await env.OAUTH_PROVIDER.describeConsent(oauthReq);
      const accountName = formField(formData, 'account_name').trim();
      const apiKey = formField(formData, 'api_key');
      const authCode = formField(formData, 'auth_code');
      const email = formField(formData, 'email').trim();
      const rawRegion = formField(formData, 'region') || 'us';
      const rawApiHost = formField(formData, 'api_host').trim();
      const echo = { accountName, email, region: isRegion(rawRegion) ? rawRegion : 'us', apiHost: rawApiHost };
      // The re-rendered form keeps the token, so the next submit and the live email check still pass.
      const fail = (message: string) => consentErrorResponse(consent, requestedScopes, message, echo, csrfToken);

      // Docs/360 names exactly two hosted regions; anything else is refused, never defaulted.
      if (!isRegion(rawRegion)) {
        return fail('Choose the US or EU region.');
      }
      if (!ACCOUNT_NAME_PATTERN.test(accountName)) {
        return fail('Invalid account subdomain format.');
      }
      const apiHost = rawApiHost ? parseApiHost(rawApiHost) : undefined;
      if (apiHost === null) {
        return fail(INVALID_API_HOST_MESSAGE);
      }
      if (!apiKey || !authCode || !email) {
        return fail('Account subdomain, API key, auth code and staff email are required.');
      }

      const credentials: HappyFoxAuth = {
        apiKey, authCode, accountName, region: rawRegion,
        ...(apiHost !== undefined && { apiHost }),
      };
      const validationResult = await validateAndResolveStaff(credentials, email);

      if (!validationResult.valid || !validationResult.staffId || !validationResult.staffName) {
        return fail(validationResult.error || 'Validation failed.');
      }

      const tokenId = crypto.randomUUID();
      const now = Math.floor(Date.now() / 1000);
      const storedCredentials: StoredCredentials = {
        ...credentials,
        staffId: validationResult.staffId,
        staffName: validationResult.staffName,
        staffEmail: email,
        expiresAt: now + CREDENTIAL_TTL_SECONDS,
      };

      const credentialStore = new CredentialStore(env.OAUTH_KV, env.CREDENTIAL_ENCRYPTION_KEY);
      await credentialStore.store(tokenId, storedCredentials);

      const props: OAuthProps = { tokenId, scopes: requestedScopes };

      // parseAuthRequest has already matched the request's resource against the provider's
      // `<origin>/mcp`, so the grant is audience-bound to this origin's MCP endpoint.
      const authorization: CompleteAuthorizationOptions = {
        request: oauthReq,
        userId: tokenId,
        metadata: {}, // required by the library; nothing here reads it back
        scope: requestedScopes,
        props,
      };

      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization(authorization);

      return Response.redirect(redirectTo, 302);
    }

    return new Response('Method Not Allowed', { status: 405 });
  } catch (error) {
    // A malformed request or a resource other than this origin's /mcp. The library sets
    // redirectTo only once the client's redirect_uri is validated.
    if (error instanceof AuthorizationError) {
      if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
      return authorizePage(renderErrorPage('Invalid Request', error.description), 400);
    }
    if (error instanceof CimdFetchError) {
      return authorizePage(renderErrorPage('Invalid Client', 'The client metadata document could not be loaded.'), 400);
    }
    console.error('Authorization error:', error);
    return authorizePage(renderErrorPage('Error', 'An unexpected error occurred.'), 500);
  }
}

/** A text field of a submitted form; '' when it is absent or a file. */
function formField(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

function consentErrorResponse(
  consent: ConsentDescription,
  requestedScopes: string[],
  error: string,
  formData: { accountName: string; email: string; region: string; apiHost: string },
  csrfToken: string
): Response {
  return authorizePage(renderConsentPage({
    clientName: consent.clientName,
    clientDomain: consent.clientDomain,
    redirectHost: consent.redirectHost,
    redirectIsLoopback: consent.redirectIsLoopback,
    requestedScopes,
    error,
    formData,
    csrfToken,
  }), 400);
}

/**
 * Handle /api/validate-staff: real-time email validation for the consent form.
 * Takes the form's fields plus the requested `scopes`, and answers `warnings` for tools
 * those scopes expose that the agent's HappyFox role cannot use.
 * Requires the consent page's CSRF token in `X-CSRF-Token`; a cross-origin page can neither read
 * the token nor send the header, which needs a preflight this route never grants.
 */
async function handleValidateStaff(request: Request): Promise<Response> {
  if (!(await csrfTokenMatches(request, request.headers.get('X-CSRF-Token') ?? ''))) {
    return Response.json({ valid: false, error: 'Reload the consent page and try again.' }, { status: 403 });
  }

  try {
    const body = await request.json() as Record<string, unknown>;
    const { accountName, apiKey, authCode, email } = body;

    if (
      typeof accountName !== 'string' || typeof apiKey !== 'string' ||
      typeof authCode !== 'string' || typeof email !== 'string' ||
      !accountName || !apiKey || !authCode || !email
    ) {
      return Response.json({ valid: false, error: 'Missing required fields' }, { status: 400 });
    }

    // Validate account name format (SSRF prevention)
    if (!ACCOUNT_NAME_PATTERN.test(accountName)) {
      return Response.json({ valid: false, error: 'Invalid account format' }, { status: 400 });
    }

    const region = body.region === undefined || body.region === '' ? 'us' : body.region;
    if (!isRegion(region)) {
      return Response.json({ valid: false, error: 'Invalid region' }, { status: 400 });
    }

    const rawApiHost = body.apiHost === undefined || body.apiHost === '' ? undefined : body.apiHost;
    const apiHost = rawApiHost === undefined ? undefined : parseApiHost(rawApiHost);
    if (apiHost === null) {
      return Response.json({ valid: false, error: INVALID_API_HOST_MESSAGE }, { status: 400 });
    }

    const result = await validateAndResolveStaff(
      { apiKey, authCode, accountName, region, ...(apiHost !== undefined && { apiHost }) },
      email
    );
    const scopes = Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === 'string') : [];

    return Response.json({
      valid: result.valid,
      staffName: result.staffName,
      error: result.error,
      warnings: result.valid ? permissionWarnings(scopes, result.permissions) : [],
    });
  } catch {
    return Response.json({ valid: false, error: 'Invalid request' }, { status: 400 });
  }
}

/**
 * One provider per origin, each with resource `<origin>/mcp`. The library binds every token to
 * one canonical resource, and Cloudflare routes only this Worker's own hosts here, so the origin
 * is trusted. Tokens work only on the origin that issued them.
 */
function createProvider(origin: string): OAuthProvider {
  return new OAuthProvider({
    apiRoute: MCP_PATH,
    apiHandler: new McpApiHandler(),
    defaultHandler,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    scopesSupported: AVAILABLE_SCOPES,
    resourceMetadata: { resource: `${origin}${MCP_PATH}` },
    // Advertised in the protected-resource metadata and the 401 challenge, so a client asks for
    // every scope and consent can offer them all.
    requiredScopes: REQUIRED_SCOPES,
    refreshTokenTTL: 90 * 24 * 60 * 60, // 90 days (library default is 30)

    // Every refresh re-reads the consenting agent, so this bounds how long a deactivated agent or
    // a disabled API key keeps working.
    accessTokenTTL: 60 * 60,
    tokenExchangeCallback: (options) => revalidateOnRefresh(options, options.env as Env),

    // Clients identify themselves with a Client ID Metadata Document URL. Opt-in, and requires
    // the 'global_fetch_strictly_public' compatibility flag.
    clientIdMetadataDocumentEnabled: true,
  });
}

// Bounded because a wildcard route could deliver many hosts.
const MAX_PROVIDERS = 16;
const providers = new Map<string, OAuthProvider>();

function providerFor(origin: string): OAuthProvider {
  let provider = providers.get(origin);
  if (!provider) {
    if (providers.size >= MAX_PROVIDERS) providers.clear();
    provider = createProvider(origin);
    providers.set(origin, provider);
  }
  return provider;
}

/**
 * Public discovery documents are identical for every caller and the library sets no
 * Cache-Control of its own, so they are safe to cache at the edge.
 */
function edgeCacheControlFor(pathname: string): string | null {
  if (pathname === '/.well-known/oauth-authorization-server') {
    return 'public, max-age=3600';
  }
  if (pathname === '/.well-known/oauth-protected-resource/mcp') {
    return 'public, max-age=3600';
  }
  return null;
}

/**
 * Workers Cache sits in front of this Worker (see `cache` in wrangler.jsonc), so caching is
 * opt-in: a response is cached only when it sets its own Cache-Control or is a successful
 * read of a public discovery document. Everything else is no-store, so a user-specific
 * response can never be served to someone else from the edge.
 */
function withCacheDefaults(request: Request, response: Response): Response {
  if (response.headers.has('Cache-Control')) {
    return response;
  }

  const isRead = request.method === 'GET' || request.method === 'HEAD';
  const cacheControl =
    (isRead && response.ok ? edgeCacheControlFor(new URL(request.url).pathname) : null) ?? 'no-store';

  const headers = new Headers(response.headers);
  headers.set('Cache-Control', cacheControl);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Origin guard for /mcp, run before the OAuth provider. The provider answers every preflight on
 * its apiRoute with a permissive 204 and an unauthenticated request with 401, both before
 * McpApiHandler runs, so neither would ever see the 403 the transport MUST give a present,
 * disallowed Origin. A preflight from an allowed or absent Origin gets this server's own CORS
 * policy. Every other request continues to the provider.
 */
function guardMcpOrigin(request: Request, env: Env): Response | null {
  if (!isMcpPath(new URL(request.url).pathname)) return null;

  const corsMiddleware = new CORSMiddleware(env.ALLOWED_ORIGINS);
  const origin = request.headers.get('Origin');
  if (!corsMiddleware.isOriginValid(origin)) {
    return corsMiddleware.handleInvalidOrigin();
  }
  if (request.method === 'OPTIONS') {
    return corsMiddleware.handlePreflight(origin, request.headers.get('Access-Control-Request-Headers'));
  }
  return null;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const guarded = guardMcpOrigin(request, env);
    if (guarded) return withCacheDefaults(request, guarded);

    const provider = providerFor(new URL(request.url).origin);
    return withCacheDefaults(request, await provider.fetch(request, env, ctx));
  },
};
