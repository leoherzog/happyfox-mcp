import {
  MCPRequest,
  MCPResponse,
  MCPError,
  ResultMetaObject,
  AuthContext,
  ToolNotFoundError,
  ToolExecutionError,
  ResourceNotFoundError,
  InsufficientScopeError,
  CredentialsRejectedError,
  METHOD_NOT_FOUND,
  INVALID_PARAMS,
  INTERNAL_ERROR,
  META_SERVER_INFO,
  SERVER_INFO,
  SERVER_INSTRUCTIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
  CACHE_TTL_MS_DISCOVER,
  CACHE_TTL_MS_STANDARD,
  type MCPResult,
  type DiscoverResult,
  type ListToolsResult,
  type ListResourcesResult,
  type ListResourceTemplatesResult,
  type ReadResourceResult,
  type CallToolResult,
} from '../types';
import { HappyFoxAPIError } from '../happyfox/client';
import { ToolRegistry } from './tools/registry';
import { ResourceRegistry } from './resources/registry';

/** Failures the transport answers with HTTP 401/403 and a Bearer challenge, so they must escape this layer. */
function isTransportError(error: unknown): boolean {
  return error instanceof InsufficientScopeError || error instanceof CredentialsRejectedError;
}

/** A JSON-RPC error object from createError. An Error instance never qualifies, whatever its fields. */
function isMCPError(value: unknown): value is MCPError {
  return typeof value === 'object' && value !== null && !(value instanceof Error) &&
    typeof (value as MCPError).code === 'number' && typeof (value as MCPError).message === 'string';
}

/** A cursor this server issues: a start index in canonical decimal, with no sign or leading zero. */
const CURSOR_PATTERN = /^(0|[1-9][0-9]*)$/;

/**
 * MCP 2026-07-28 protocol layer: stateless, no handshake, no sessions.
 *
 * The transport (src/index.ts) validates headers and `params._meta` and 404s
 * unknown methods first, so every request here has a readable string/number id.
 */
export class MCPServer {
  private authContext: AuthContext;
  private toolRegistry: ToolRegistry;
  private resourceRegistry: ResourceRegistry;

  /** @param toolCallLimiter - the TOOL_CALL_LIMITER binding, passed to the tool registry */
  constructor(authContext: AuthContext, toolCallLimiter?: RateLimit) {
    this.authContext = authContext;
    this.toolRegistry = new ToolRegistry(toolCallLimiter);
    this.resourceRegistry = new ResourceRegistry();
  }

  async handleRequest(request: MCPRequest): Promise<MCPResponse> {
    try {
      switch (request.method) {
        case 'server/discover':
          return this.handleDiscover(request);

        case 'tools/list':
          return await this.handleToolsList(request);

        case 'tools/call':
          return await this.handleToolCall(request);

        case 'resources/list':
          return await this.handleResourcesList(request);

        case 'resources/templates/list':
          return this.handleResourceTemplatesList(request);

        case 'resources/read':
          return await this.handleResourceRead(request);

        // Unreachable over HTTP (the transport 404s first); defense in depth
        // for direct callers.
        default:
          throw this.createError(METHOD_NOT_FOUND, `Method not found: ${request.method}`);
      }
    } catch (error) {
      if (isTransportError(error)) {
        throw error;
      }

      // id is always readable here - the transport already rejected malformed envelopes.
      if (isMCPError(error)) {
        return {
          jsonrpc: '2.0',
          error,
          id: request.id
        };
      }
      return {
        jsonrpc: '2.0',
        error: {
          code: INTERNAL_ERROR,
          message: 'Internal error',
          data: error instanceof Error ? error.message : String(error)
        },
        id: request.id
      };
    }
  }

  /**
   * Build a successful response. Caller-supplied meta is merged first so
   * serverInfo can never be clobbered. `T` names the spec result shape so the
   * compiler enforces its required fields (ttlMs/cacheScope, content).
   */
  private success<T extends MCPResult>(
    request: MCPRequest,
    payload: Omit<T, 'resultType' | '_meta'>,
    meta?: ResultMetaObject
  ): MCPResponse {
    return {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        resultType: 'complete',
        ...payload,
        _meta: { ...(meta ?? {}), [META_SERVER_INFO]: SERVER_INFO }
      }
    };
  }

  /**
   * Cursor is a decimal start index; pages are 50 items. Only a cursor this server could have
   * issued for the list is accepted: a string in CURSOR_PATTERN no greater than the list length.
   */
  private paginate<T>(items: T[], cursor: unknown): { page: T[]; nextCursor?: string } {
    let startIndex = 0;
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || !CURSOR_PATTERN.test(cursor) || Number(cursor) > items.length) {
        throw this.createError(INVALID_PARAMS, 'Invalid cursor');
      }
      startIndex = Number(cursor);
    }

    const endIndex = Math.min(startIndex + 50, items.length);
    return {
      page: items.slice(startIndex, endIndex),
      ...(endIndex < items.length && { nextCursor: String(endIndex) })
    };
  }

  /**
   * server/discover requires no OAuth scope: its bytes are identical for every
   * caller, hence cacheScope "public".
   */
  private handleDiscover(request: MCPRequest): MCPResponse {
    return this.success<DiscoverResult>(request, {
      supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      capabilities: {
        // Bare empty objects: no listChanged (nothing delivers notifications),
        // no subscribe, no completions/prompts/logging.
        tools: {},
        resources: {}
      },
      instructions: SERVER_INSTRUCTIONS,
      ttlMs: CACHE_TTL_MS_DISCOVER,
      cacheScope: 'public'
    });
  }

  private async handleToolsList(request: MCPRequest): Promise<MCPResponse> {
    // Byte comparison, not localeCompare: the order must be stable across
    // requests regardless of locale.
    const allTools = (await this.toolRegistry.listTools(this.authContext.scopes))
      .slice()
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const { page, nextCursor } = this.paginate(allTools, request.params.cursor);

    return this.success<ListToolsResult>(request, {
      tools: page,
      ...(nextCursor !== undefined && { nextCursor }),
      // Scope-filtered per caller, so the cache scope is private on every page.
      ttlMs: CACHE_TTL_MS_STANDARD,
      cacheScope: 'private'
    });
  }

  private async handleToolCall(request: MCPRequest): Promise<MCPResponse> {
    const { name, arguments: args } = request.params;

    if (!name) {
      throw this.createError(INVALID_PARAMS, 'Missing required parameter: name');
    }

    // CallToolRequest allows only an object here; null, arrays and scalars are a malformed request,
    // not tool input, so no handler may see them. The transport refuses them first (HTTP 400).
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
      throw this.createError(INVALID_PARAMS, 'Invalid params: params.arguments must be an object.');
    }

    try {
      const result = await this.toolRegistry.callToolWithAuth(
        name as string,
        args ?? {},
        this.authContext
      );

      // tools/call results are NOT cacheable: no ttlMs, no cacheScope.
      // A JSON result is also returned as structuredContent, beside the serialized text block the
      // spec asks servers to keep. No tool declares an outputSchema, so the value is whatever
      // HappyFox sent. A plain string result has no structure to add.
      const structured = typeof result !== 'string';
      return this.success<CallToolResult>(request, {
        content: [
          {
            type: 'text',
            text: structured ? JSON.stringify(result, null, 2) : result
          }
        ],
        ...(structured && { structuredContent: result })
      });
    } catch (error) {
      if (isTransportError(error)) {
        throw error;
      }

      if (error instanceof ToolNotFoundError) {
        throw this.createError(INVALID_PARAMS, error.message);
      }

      // A tool execution error is still a successful JSON-RPC result.
      if (error instanceof ToolExecutionError) {
        return this.success<CallToolResult>(
          request,
          {
            content: [
              {
                type: 'text',
                text: `Error: ${error.message}`
              }
            ],
            isError: true
          },
          // Unprefixed _meta keys are legal in 2026-07-28.
          {
            ...(error.statusCode !== undefined && { statusCode: error.statusCode }),
            ...(error.errorCode !== undefined && { errorCode: error.errorCode })
          }
        );
      }

      return this.success<CallToolResult>(request, {
        content: [
          {
            type: 'text',
            text: `Error: ${error instanceof Error ? error.message : String(error)}`
          }
        ],
        isError: true
      });
    }
  }

  private async handleResourcesList(request: MCPRequest): Promise<MCPResponse> {
    // A caller without happyfox:read sees an empty list, never an error: the
    // set MAY vary by the authorization presented (mirrors handleToolsList).
    const allResources = this.authContext.scopes.includes('happyfox:read')
      ? await this.resourceRegistry.listResources()
      : [];

    const { page, nextCursor } = this.paginate(allResources, request.params.cursor);

    return this.success<ListResourcesResult>(request, {
      resources: page,
      ...(nextCursor !== undefined && { nextCursor }),
      // Per-HappyFox-account data: private on every page.
      ttlMs: CACHE_TTL_MS_STANDARD,
      cacheScope: 'private'
    });
  }

  /**
   * This server has no templated resources: every resource is a fixed URI, already in
   * resources/list. The empty list is the same for every caller, hence cacheScope "public".
   */
  private handleResourceTemplatesList(request: MCPRequest): MCPResponse {
    // An empty list has one page and never a nextCursor, but the cursor is still validated.
    const { page } = this.paginate<never>([], request.params.cursor);

    return this.success<ListResourceTemplatesResult>(request, {
      resourceTemplates: page,
      ttlMs: CACHE_TTL_MS_DISCOVER,
      cacheScope: 'public'
    });
  }

  private async handleResourceRead(request: MCPRequest): Promise<MCPResponse> {
    const { uri } = request.params;

    if (!uri) {
      throw this.createError(INVALID_PARAMS, 'Missing required parameter: uri');
    }

    // A scope denial is not a resources-feature error (-32602 means the
    // resource does not exist); the transport answers 403 + challenge.
    if (!this.authContext.scopes.includes('happyfox:read')) {
      throw new InsufficientScopeError(
        'Insufficient scope: reading a resource requires happyfox:read.',
        ['happyfox:read']
      );
    }

    try {
      const { content, ttlMs } = await this.resourceRegistry.readResource(
        uri as string,
        this.authContext.credentials
      );
      // ttlMs is what is left of the cached copy, so a client never holds data past the server's bound.
      return this.success<ReadResourceResult>(request, {
        contents: [content],
        ttlMs,
        cacheScope: 'private'
      });
    } catch (error) {
      if (error instanceof ResourceNotFoundError) {
        throw this.createError(INVALID_PARAMS, error.message, { uri });
      }
      if (error instanceof HappyFoxAPIError) {
        if (error.statusCode === 401) {
          throw new CredentialsRejectedError(error.message);
        }
        // One sentence; HappyFox's own text, which can run to several, goes in data.detail.
        throw this.createError(INTERNAL_ERROR, `Could not read ${uri} from HappyFox (${error.code}).`, {
          uri,
          statusCode: error.statusCode,
          errorCode: error.code,
          detail: error.message
        });
      }
      throw error;
    }
  }

  private createError(code: number, message: string, data?: unknown): MCPError {
    return {
      code,
      message,
      ...(data !== undefined && { data })
    };
  }
}
