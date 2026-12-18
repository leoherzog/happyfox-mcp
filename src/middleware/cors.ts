/**
 * CORS Middleware for MCP 2026-07-28 Streamable HTTP
 * Handles origin validation and CORS headers
 */

// MCP 2026-07-28 standard request headers + OAuth Authorization header.
// Without Mcp-Method / Mcp-Name a browser client cannot send the mandatory headers.
const ALLOWED_HEADERS = [
  'Content-Type',
  'Accept',
  'Authorization',
  'MCP-Protocol-Version',
  'Mcp-Method',
  'Mcp-Name'
];

// An RFC 9110 field name, the only thing a preflight may echo back.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export class CORSMiddleware {
  private allowedOrigins: string[];

  constructor(allowedOriginsString?: string) {
    if (allowedOriginsString) {
      this.allowedOrigins = allowedOriginsString.split(',').map(origin => origin.trim());
    } else {
      // Default allowed origins
      this.allowedOrigins = ['http://localhost:*', 'https://localhost:*'];
    }
  }

  /**
   * Check if an origin is valid (for MCP 2026-07-28 403 enforcement)
   * Returns true if origin is allowed or not present (same-origin/non-browser)
   */
  isOriginValid(origin: string | null): boolean {
    if (!origin) {
      // No origin header = same-origin request or non-browser client
      return true;
    }
    return this.isOriginAllowed(origin);
  }

  /**
   * Return 403 Forbidden response for invalid origins
   * Per MCP 2026-07-28 spec: MUST return 403 for invalid Origin
   */
  handleInvalidOrigin(): Response {
    return new Response('Forbidden: Invalid Origin', {
      status: 403,
      headers: { 'Content-Type': 'text/plain' }
    });
  }

  getCORSHeaders(origin?: string | null): Record<string, string> {
    const headers: Record<string, string> = {
      // MCP 2026-07-28: POST only. No GET (no SSE stream), no DELETE (no sessions).
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': ALLOWED_HEADERS.join(', '),
      // WWW-Authenticate is not CORS-safelisted; without exposing it a browser client
      // cannot read the resource_metadata / insufficient_scope challenge on 401 and 403.
      // (This server sets no MCP-* response headers, so none need exposing.)
      'Access-Control-Expose-Headers': 'WWW-Authenticate',
      'Access-Control-Max-Age': '86400',
    };

    if (origin && this.isOriginAllowed(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Credentials'] = 'true';
    } else if (this.allowedOrigins.includes('*')) {
      headers['Access-Control-Allow-Origin'] = '*';
    }

    return headers;
  }

  /**
   * Answer a preflight. Allow-Headers is the MCP list plus every valid name the browser asked for
   * in Access-Control-Request-Headers, so a client that adds its own headers (tracing, for example)
   * still passes, as it did with the OAuth library's permissive preflight.
   */
  handlePreflight(origin?: string | null, requestedHeaders?: string | null): Response {
    // Check if origin is valid first (per MCP 2026-07-28 spec)
    if (origin && !this.isOriginAllowed(origin) && !this.allowedOrigins.includes('*')) {
      return this.handleInvalidOrigin();
    }

    const headers = this.getCORSHeaders(origin);
    headers['Access-Control-Allow-Headers'] = this.allowHeaders(requestedHeaders);
    return new Response(null, { status: 204, headers });
  }

  private allowHeaders(requestedHeaders?: string | null): string {
    const names = [...ALLOWED_HEADERS];
    const seen = new Set(names.map(name => name.toLowerCase()));
    for (const name of (requestedHeaders ?? '').split(',').map(item => item.trim())) {
      if (HEADER_NAME.test(name) && !seen.has(name.toLowerCase())) {
        seen.add(name.toLowerCase());
        names.push(name);
      }
    }
    return names.join(', ');
  }

  private isOriginAllowed(origin: string): boolean {
    return this.allowedOrigins.some(allowed => {
      if (allowed === '*') return true;
      if (allowed === origin) return true;

      // Handle wildcard port matching (e.g., http://localhost:*)
      if (allowed.includes(':*')) {
        const baseAllowed = allowed.replace(':*', '');
        const baseOrigin = origin.replace(/:\d+$/, '');
        return baseAllowed === baseOrigin;
      }

      return false;
    });
  }
}
