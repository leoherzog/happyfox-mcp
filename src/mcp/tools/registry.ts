import {
  MCPTool,
  HappyFoxAuth,
  AuthContext,
  ToolNotFoundError,
  ToolExecutionError,
  InsufficientScopeError,
  CredentialsRejectedError,
} from '../../types';
import { HappyFoxAPIError } from '../../happyfox/client';
import { apiHostFor } from '../../happyfox/host';
import { TicketTools } from './tickets';
import { ContactTools } from './contacts';
import { AssetTools } from './assets';
import { ReportTools } from './reports';
import { KnowledgeBaseTools } from './knowledge-base';
import { TicketFieldChoiceTools } from './ticket-field-choices';
import {
  filterToolsByScopes,
  injectStaffId,
  getRequiredScopes,
} from '../../oauth/services/scope-enforcer';

// Distinct from HappyFox's own RATE_LIMIT_EXCEEDED text, so the model can tell this server's
// limit from HappyFox's.
const TOOL_CALL_LIMIT_MESSAGE =
  'Too many tool calls for this HappyFox account through this server, so wait a minute before retrying.';

export class ToolRegistry {
  private tools: Map<string, MCPTool>;
  private toolHandlers: Map<string, (args: any, auth: HappyFoxAuth) => Promise<any>>;
  private toolCallLimiter?: RateLimit;

  /** @param toolCallLimiter - the TOOL_CALL_LIMITER binding; without one, tool calls are not limited */
  constructor(toolCallLimiter?: RateLimit) {
    this.tools = new Map();
    this.toolHandlers = new Map();
    this.toolCallLimiter = toolCallLimiter;

    this.registerToolModule(new TicketTools());
    this.registerToolModule(new ContactTools());
    this.registerToolModule(new AssetTools());
    this.registerToolModule(new ReportTools());
    this.registerToolModule(new KnowledgeBaseTools());
    this.registerToolModule(new TicketFieldChoiceTools());
  }

  private registerToolModule(module: any) {
    const tools: Array<MCPTool & { handler: string }> = module.getTools();
    // The handler name is internal: tools/list returns only the Tool definition.
    for (const { handler, ...tool } of tools) {
      this.tools.set(tool.name, tool);
      this.toolHandlers.set(tool.name, module[handler].bind(module));
    }
  }

  /** Only the tools the granted scopes permit; an empty scope list yields none. */
  async listTools(scopes: string[]): Promise<MCPTool[]> {
    return filterToolsByScopes(Array.from(this.tools.values()), scopes);
  }

  /**
   * Call a tool with scope enforcement, rate limiting and staff_id injection.
   * @throws CredentialsRejectedError when HappyFox answers 401; every other failure is a ToolExecutionError
   */
  async callToolWithAuth(name: string, args: any, authContext: AuthContext): Promise<any> {
    const handler = this.toolHandlers.get(name);
    if (!handler) {
      throw new ToolNotFoundError(name);
    }

    // Not a tool execution error: the transport turns this into HTTP 403 +
    // WWW-Authenticate so the client can step up.
    const requiredScopes = getRequiredScopes(name) ?? [];
    if (!requiredScopes.some(scope => authContext.scopes.includes(scope))) {
      const needed = requiredScopes.length > 0 ? `requires ${requiredScopes.join(' or ')}` : 'is granted by no scope';
      throw new InsufficientScopeError(`Insufficient scope: tool '${name}' ${needed}.`, requiredScopes);
    }

    // Before any HappyFox request, so one looping client cannot exhaust the account's or the
    // key's HappyFox limit (Docs/1148), which then answers 429 to every request.
    if (!(await this.withinToolCallLimit(authContext))) {
      throw new ToolExecutionError(TOOL_CALL_LIMIT_MESSAGE, 429, 'RATE_LIMIT_EXCEEDED');
    }

    const enrichedArgs = injectStaffId(name, args, authContext.staffId);

    try {
      return await handler(enrichedArgs, authContext.credentials);
    } catch (error) {
      if (error instanceof HappyFoxAPIError) {
        // 401 means the stored key no longer works, so the client must re-authorize. A 403 can be the
        // agent's role, which re-consent would not fix, so it stays a tool result.
        if (error.statusCode === 401) {
          throw new CredentialsRejectedError(error.message);
        }
        throw new ToolExecutionError(error.message, error.statusCode, error.code);
      }
      throw new ToolExecutionError(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * One tool call against the limit for the caller's HappyFox account, which every grant on that
   * account shares. Fails open: a missing binding or a limiter error lets the call through.
   */
  private async withinToolCallLimit(authContext: AuthContext): Promise<boolean> {
    if (!this.toolCallLimiter) return true;
    try {
      const { success } = await this.toolCallLimiter.limit({ key: apiHostFor(authContext.credentials) });
      return success;
    } catch (error) {
      console.error('Tool call rate limiter failed; allowing the call:', error);
      return true;
    }
  }
}
