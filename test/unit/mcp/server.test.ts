import { describe, it, expect, beforeEach, vi } from "vitest";
import { MCPServer } from "../../../src/mcp/server";
import {
  MCPRequest,
  AuthContext,
  InsufficientScopeError,
  CredentialsRejectedError,
  MCP_PROTOCOL_VERSION,
  META_SERVER_INFO,
  CACHE_TTL_MS_DISCOVER,
  CACHE_TTL_MS_STANDARD,
} from "../../../src/types";
import { HappyFoxAPIError } from "../../../src/happyfox/client";
import packageJson from "../../../package.json";

/**
 * MCP 2026-07-28 protocol layer.
 *
 * The transport (src/index.ts) has already validated headers, `params`, and
 * `params._meta` by the time a request reaches MCPServer, so every request
 * literal here is a fully-formed modern request built by `req()`.
 */
function req(
  method: string,
  params: Record<string, unknown> = {},
  id: string | number = 1
): MCPRequest {
  return {
    jsonrpc: "2.0",
    method,
    id,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
}

const SERVER_INFO = { name: "happyfox-mcp", version: packageJson.version };

describe("MCPServer", () => {
  // Authentication is handled by the OAuth layer; MCPServer receives a ready AuthContext.
  const testAuthContext: AuthContext = {
    credentials: {
      apiKey: "test-api-key",
      authCode: "test-auth-code",
      accountName: "testaccount",
      region: "us"
    },
    staffId: 1,
    scopes: ["happyfox:read", "happyfox:write"]
  };

  let server: MCPServer;

  beforeEach(() => {
    server = new MCPServer(testAuthContext);
  });

  describe("unknown methods", () => {
    it("returns Method not found (defense in depth - the transport 404s first)", async () => {
      const result = await server.handleRequest(req("unknown/method"));

      expect(result.error?.code).toBe(-32601);
      expect(result.error?.message).toContain("Method not found");
    });

    it("has no handler left for the deleted legacy methods", async () => {
      for (const method of [
        "initialize",
        "notifications/initialized",
        "completion/complete",
        "prompts/list",
        "subscriptions/listen"
      ]) {
        const result = await server.handleRequest(req(method));
        expect(result.error?.code).toBe(-32601);
        expect(result.result).toBeUndefined();
      }
    });
  });

  describe("handleDiscover", () => {
    it("marks the result complete", async () => {
      const result = await server.handleRequest(req("server/discover"));
      expect(result.result?.resultType).toBe("complete");
    });

    it("advertises exactly one supported version", async () => {
      const result = await server.handleRequest(req("server/discover"));
      expect(result.result?.supportedVersions).toEqual(["2026-07-28"]);
    });

    it("declares bare tools and resources capabilities", async () => {
      const result = await server.handleRequest(req("server/discover"));
      expect(result.result?.capabilities).toEqual({ tools: {}, resources: {} });
    });

    it("does not advertise listChanged or subscribe (nothing can deliver them)", async () => {
      const result = await server.handleRequest(req("server/discover"));
      const capabilities = result.result?.capabilities as Record<string, Record<string, unknown>>;

      expect(capabilities.tools).not.toHaveProperty("listChanged");
      expect(capabilities.resources).not.toHaveProperty("listChanged");
      expect(capabilities.resources).not.toHaveProperty("subscribe");
    });

    it("does not declare completions, prompts or logging", async () => {
      const result = await server.handleRequest(req("server/discover"));
      const capabilities = result.result?.capabilities as Record<string, unknown>;

      expect(capabilities).not.toHaveProperty("completions");
      expect(capabilities).not.toHaveProperty("prompts");
      expect(capabilities).not.toHaveProperty("logging");
    });

    it("returns non-empty instructions", async () => {
      const result = await server.handleRequest(req("server/discover"));
      expect(typeof result.result?.instructions).toBe("string");
      expect((result.result?.instructions as string).length).toBeGreaterThan(0);
    });

    it("names every resource and every tool family in the instructions", async () => {
      const result = await server.handleRequest(req("server/discover"));
      const instructions = result.result?.instructions as string;
      const resources = (await server.handleRequest(req("resources/list"))).result?.resources as { uri: string }[];

      for (const { uri } of resources) {
        expect(instructions).toContain(uri);
      }
      for (const family of ["tickets", "contacts", "contact groups", "assets", "reports", "knowledge base", "ticket custom field choices"]) {
        expect(instructions).toContain(family);
      }
    });

    it("carries the required caching hints", async () => {
      const result = await server.handleRequest(req("server/discover"));

      expect(result.result?.ttlMs).toBe(CACHE_TTL_MS_DISCOVER);
      expect(result.result?.ttlMs).toBe(3_600_000);
      // Byte-identical for every caller regardless of OAuth scope.
      expect(result.result?.cacheScope).toBe("public");
    });

    it("carries serverInfo in the result _meta", async () => {
      const result = await server.handleRequest(req("server/discover"));
      expect(result.result?._meta?.[META_SERVER_INFO]).toEqual(SERVER_INFO);
    });

    it("does not put serverInfo at the result top level (that was the 2025-11-25 shape)", async () => {
      const result = await server.handleRequest(req("server/discover"));
      expect(result.result).not.toHaveProperty("serverInfo");
      expect(result.result).not.toHaveProperty("protocolVersion");
    });

    it("succeeds with no granted scopes", async () => {
      const unscoped = new MCPServer({ ...testAuthContext, scopes: [] });
      const result = await unscoped.handleRequest(req("server/discover"));

      expect(result.error).toBeUndefined();
      expect(result.result?.supportedVersions).toEqual(["2026-07-28"]);
    });
  });

  describe("handleToolsList", () => {
    it("returns tools array", async () => {
      const result = await server.handleRequest(req("tools/list"));

      expect(result.result?.tools).toBeDefined();
      expect(Array.isArray(result.result?.tools)).toBe(true);
    });

    it("marks the result complete and carries serverInfo", async () => {
      const result = await server.handleRequest(req("tools/list"));

      expect(result.result?.resultType).toBe("complete");
      expect(result.result?._meta?.[META_SERVER_INFO]).toEqual(SERVER_INFO);
    });

    it("carries private caching hints (the list is filtered by the caller's scopes)", async () => {
      const result = await server.handleRequest(req("tools/list"));

      expect(result.result?.ttlMs).toBe(CACHE_TTL_MS_STANDARD);
      expect(result.result?.ttlMs).toBe(900_000);
      expect(result.result?.cacheScope).toBe("private");
    });

    it("pages with the nextCursor it issued", async () => {
      const paged = new MCPServer(testAuthContext);
      const tools = Array.from({ length: 60 }, (_, i) => ({
        name: `tool_${String(i).padStart(2, "0")}`,
        description: "d",
        inputSchema: { type: "object", properties: {} },
      }));
      vi.spyOn((paged as any).toolRegistry, "listTools").mockResolvedValue(tools);

      const first = await paged.handleRequest(req("tools/list"));
      expect(first.result?.tools).toHaveLength(50);
      expect(first.result?.nextCursor).toBe("50");

      const second = await paged.handleRequest(req("tools/list", { cursor: first.result?.nextCursor }));
      expect((second.result?.tools as { name: string }[]).map(t => t.name)).toEqual(
        tools.slice(50).map(t => t.name)
      );
      expect(second.result).not.toHaveProperty("nextCursor");
    });

    it("accepts a cursor equal to the list length as an empty last page", async () => {
      const all = (await server.handleRequest(req("tools/list"))).result?.tools as unknown[];
      const result = await server.handleRequest(req("tools/list", { cursor: String(all.length) }));

      expect(result.error).toBeUndefined();
      expect(result.result?.tools).toEqual([]);
    });

    it("rejects an invalid cursor", async () => {
      const result = await server.handleRequest(req("tools/list", { cursor: "not-a-number" }));

      expect(result.error?.code).toBe(-32602);
      expect(result.error?.message).toContain("Invalid cursor");
    });

    // The server only ever issues String(endIndex), so anything else is a cursor it never issued.
    it.each([
      ["a trailing suffix", "5abc"],
      ["a fraction", "1.5"],
      ["an exponent", "1e2"],
      ["leading whitespace", " 5"],
      ["a leading zero", "05"],
      ["a sign", "-1"],
      ["a hex literal", "0x10"],
      ["an empty string", ""],
      ["an index past the end", "999999"],
      ["an index past the 43 tools", "50"],
      ["a JSON number", 50],
      ["null", null],
      ["an array", ["5"]],
    ])("rejects a cursor with %s (%j) with -32602", async (_label, cursor) => {
      const result = await server.handleRequest(req("tools/list", { cursor }));

      expect(result.error?.code).toBe(-32602);
      expect(result.error?.message).toBe("Invalid cursor");
      expect(result.result).toBeUndefined();
    });

    it("lists each tool with only Tool members, never the internal handler name", async () => {
      const admin = new MCPServer({ ...testAuthContext, scopes: ["happyfox:read", "happyfox:write", "happyfox:admin"] });
      const allowed = ["name", "title", "description", "icons", "inputSchema", "outputSchema", "annotations", "_meta"];

      const tools = (await admin.handleRequest(req("tools/list"))).result?.tools as Record<string, unknown>[];

      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool).not.toHaveProperty("handler");
        for (const key of Object.keys(tool)) {
          expect(allowed, `${tool.name}.${key}`).toContain(key);
        }
      }
    });

    it("includes nextCursor when more items exist", async () => {
      const first = await server.handleRequest(req("tools/list"));
      const allTools = (first.result?.tools as unknown[])?.length ?? 0;

      if (allTools >= 50) {
        expect(first.result?.nextCursor).toBeDefined();
      }
    });

    it("keeps the same cacheScope on a later page", async () => {
      const page = await server.handleRequest(req("tools/list", { cursor: "0" }));
      expect(page.result?.cacheScope).toBe("private");
    });

    it("returns tools in a deterministic order across identical requests", async () => {
      const first = await server.handleRequest(req("tools/list"));
      const second = await server.handleRequest(req("tools/list"));

      expect(JSON.stringify(second.result?.tools)).toBe(JSON.stringify(first.result?.tools));
    });

    it("sorts tools by name", async () => {
      const result = await server.handleRequest(req("tools/list"));
      const names = (result.result?.tools as { name: string }[]).map(t => t.name);

      expect(names).toEqual([...names].sort());
    });

    it("filters by scope without breaking the ordering guarantee", async () => {
      const readOnly = new MCPServer({ ...testAuthContext, scopes: ["happyfox:read"] });
      const first = await readOnly.handleRequest(req("tools/list"));
      const second = await readOnly.handleRequest(req("tools/list"));

      expect(JSON.stringify(second.result?.tools)).toBe(JSON.stringify(first.result?.tools));
      expect(second.result?.cacheScope).toBe("private");
    });
  });

  describe("handleToolCall", () => {
    it("propagates CredentialsRejectedError instead of an isError result", async () => {
      const rejected = new MCPServer(testAuthContext);
      vi.spyOn((rejected as any).toolRegistry, "callToolWithAuth").mockRejectedValue(
        new CredentialsRejectedError("Unauthorized")
      );

      await expect(
        rejected.handleRequest(req("tools/call", { name: "happyfox_list_tickets", arguments: {} }))
      ).rejects.toBeInstanceOf(CredentialsRejectedError);
    });

    it("propagates InsufficientScopeError instead of an isError result", async () => {
      const readOnly = new MCPServer({ ...testAuthContext, scopes: ["happyfox:read"] });

      const promise = readOnly.handleRequest(
        req("tools/call", { name: "happyfox_delete_ticket", arguments: { ticket_id: "1" } })
      );
      await expect(promise).rejects.toBeInstanceOf(InsufficientScopeError);
      await expect(promise).rejects.toMatchObject({ requiredScopes: ["happyfox:admin"] });
    });

    it("requires the name parameter", async () => {
      const result = await server.handleRequest(req("tools/call", { arguments: {} }));

      expect(result.error?.code).toBe(-32602);
      expect(result.error?.message).toContain("Missing required parameter: name");
    });

    // CallToolRequestParams.arguments is an optional object; anything else is a malformed request.
    it.each([
      ["a string", "x"],
      ["an array", [1]],
      ["a number", 5],
      ["zero", 0],
      ["a boolean", true],
      ["false", false],
      ["an empty string", ""],
      ["null", null],
    ])("rejects arguments that are %s with -32602 before any tool runs", async (_label, args) => {
      const guarded = new MCPServer(testAuthContext);
      const call = vi.spyOn((guarded as any).toolRegistry, "callToolWithAuth");

      const result = await guarded.handleRequest(req("tools/call", { name: "happyfox_list_tickets", arguments: args }));

      expect(result.error).toEqual({ code: -32602, message: "Invalid params: params.arguments must be an object." });
      expect(result.result).toBeUndefined();
      expect(call).not.toHaveBeenCalled();
    });

    it("dispatches absent arguments as an empty object", async () => {
      const okServer = new MCPServer(testAuthContext);
      const call = vi.spyOn((okServer as any).toolRegistry, "callToolWithAuth").mockResolvedValue("done");

      const result = await okServer.handleRequest(req("tools/call", { name: "happyfox_list_tickets" }));

      expect(result.error).toBeUndefined();
      expect(call).toHaveBeenCalledWith("happyfox_list_tickets", {}, testAuthContext);
    });

    it("passes the tool call limiter to the tool registry", async () => {
      const limiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
      const limited = new MCPServer(testAuthContext, limiter as unknown as RateLimit);

      const result = await limited.handleRequest(
        req("tools/call", { name: "happyfox_list_tickets", arguments: {} })
      );

      expect(limiter.limit).toHaveBeenCalledWith({ key: "testaccount.happyfox.com" });
      expect(result.result?.isError).toBe(true);
      expect(result.result?._meta).toMatchObject({ statusCode: 429, errorCode: "RATE_LIMIT_EXCEEDED" });
    });

    it("returns a protocol error for an unknown tool", async () => {
      const result = await server.handleRequest(
        req("tools/call", { name: "nonexistent_tool", arguments: {} })
      );

      expect(result.error?.code).toBe(-32602);
      expect(result.error?.message).toContain("Tool not found");
      expect(result.result).toBeUndefined();
    });

    it("returns a complete result carrying serverInfo on success", async () => {
      const okServer = new MCPServer(testAuthContext);
      vi.spyOn((okServer as any).toolRegistry, "callToolWithAuth").mockResolvedValue({ ok: true });

      const result = await okServer.handleRequest(
        req("tools/call", { name: "happyfox_list_tickets", arguments: {} })
      );

      expect(result.result?.resultType).toBe("complete");
      expect(result.result?._meta?.[META_SERVER_INFO]).toEqual(SERVER_INFO);
      expect((result.result?.content as { type: string }[])[0].type).toBe("text");
    });

    it("does not set isError on success", async () => {
      const okServer = new MCPServer(testAuthContext);
      vi.spyOn((okServer as any).toolRegistry, "callToolWithAuth").mockResolvedValue("done");

      const result = await okServer.handleRequest(
        req("tools/call", { name: "happyfox_list_tickets", arguments: {} })
      );

      expect(result.result).not.toHaveProperty("isError");
    });

    it("carries NO caching hints (CallToolResult is not a CacheableResult)", async () => {
      const okServer = new MCPServer(testAuthContext);
      vi.spyOn((okServer as any).toolRegistry, "callToolWithAuth").mockResolvedValue("done");

      const result = await okServer.handleRequest(
        req("tools/call", { name: "happyfox_list_tickets", arguments: {} })
      );

      expect(result.result).not.toHaveProperty("ttlMs");
      expect(result.result).not.toHaveProperty("cacheScope");
    });

    it("reports a ToolExecutionError as a successful result with isError", async () => {
      const { ToolExecutionError } = await import("../../../src/types");
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn((errorServer as any).toolRegistry, "callToolWithAuth").mockRejectedValue(
        new ToolExecutionError("Ticket not found", 404, "not_found")
      );

      const result = await errorServer.handleRequest(
        req("tools/call", { name: "happyfox_get_ticket", arguments: { id: 1 } })
      );

      // A tool execution error is a successful JSON-RPC result: it still has a resultType.
      expect(result.error).toBeUndefined();
      expect(result.result?.resultType).toBe("complete");
      expect(result.result?.isError).toBe(true);
    });

    it("merges statusCode/errorCode with serverInfo in _meta rather than clobbering", async () => {
      const { ToolExecutionError } = await import("../../../src/types");
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn((errorServer as any).toolRegistry, "callToolWithAuth").mockRejectedValue(
        new ToolExecutionError("Ticket not found", 404, "not_found")
      );

      const result = await errorServer.handleRequest(
        req("tools/call", { name: "happyfox_get_ticket", arguments: { id: 1 } })
      );

      expect(result.result?._meta).toEqual({
        statusCode: 404,
        errorCode: "not_found",
        [META_SERVER_INFO]: SERVER_INFO
      });
    });

    it("handles unknown errors during tool execution", async () => {
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn((errorServer as any).toolRegistry, "callToolWithAuth").mockRejectedValue(
        new Error("Unexpected error")
      );

      const result = await errorServer.handleRequest(
        req("tools/call", { name: "happyfox_list_tickets", arguments: {} })
      );

      expect(result.result?.isError).toBe(true);
      expect(result.result?.resultType).toBe("complete");
      expect((result.result?.content as { text: string }[])[0].text).toContain("Unexpected error");
    });

    it("handles non-Error objects thrown during tool execution", async () => {
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn((errorServer as any).toolRegistry, "callToolWithAuth").mockRejectedValue(
        "string error from tool"
      );

      const result = await errorServer.handleRequest(
        req("tools/call", { name: "happyfox_list_tickets", arguments: {} })
      );

      expect(result.result?.isError).toBe(true);
      expect((result.result?.content as { text: string }[])[0].text).toContain(
        "string error from tool"
      );
    });
  });

  describe("handleResourcesList", () => {
    it("returns resources array", async () => {
      const result = await server.handleRequest(req("resources/list"));

      expect(result.result?.resources).toBeDefined();
      expect(Array.isArray(result.result?.resources)).toBe(true);
    });

    it("marks the result complete and carries serverInfo", async () => {
      const result = await server.handleRequest(req("resources/list"));

      expect(result.result?.resultType).toBe("complete");
      expect(result.result?._meta?.[META_SERVER_INFO]).toEqual(SERVER_INFO);
    });

    it("carries private caching hints (resources are per-HappyFox-account)", async () => {
      const result = await server.handleRequest(req("resources/list"));

      expect(result.result?.ttlMs).toBe(CACHE_TTL_MS_STANDARD);
      expect(result.result?.cacheScope).toBe("private");
    });

    it("handles a cursor for pagination", async () => {
      const result = await server.handleRequest(req("resources/list", { cursor: "0" }));
      expect(result.result?.resources).toBeDefined();
    });

    it.each(["50abc", "1.5", "13", 0])("rejects the cursor %j, which it never issues for 12 resources", async (cursor) => {
      const result = await server.handleRequest(req("resources/list", { cursor }));

      expect(result.error?.code).toBe(-32602);
      expect(result.error?.message).toBe("Invalid cursor");
    });

    it("accepts cursor \"0\" on the empty list a caller without happyfox:read sees", async () => {
      const unscoped = new MCPServer({ ...testAuthContext, scopes: [] });
      const result = await unscoped.handleRequest(req("resources/list", { cursor: "0" }));

      expect(result.error).toBeUndefined();
      expect(result.result?.resources).toEqual([]);
    });

    it("returns an empty list - never an error - for a caller without happyfox:read", async () => {
      const unscoped = new MCPServer({ ...testAuthContext, scopes: [] });
      const result = await unscoped.handleRequest(req("resources/list"));

      expect(result.error).toBeUndefined();
      expect(result.result?.resources).toEqual([]);
      expect(result.result?.resultType).toBe("complete");
      expect(result.result?.ttlMs).toBe(CACHE_TTL_MS_STANDARD);
      expect(result.result?.cacheScope).toBe("private");
    });
  });

  describe("handleResourceRead", () => {
    it("requires the uri parameter", async () => {
      const result = await server.handleRequest(req("resources/read"));

      expect(result.error?.code).toBe(-32602);
      expect(result.error?.message).toContain("Missing required parameter: uri");
    });

    it("returns -32602 with data.uri for an unknown resource", async () => {
      const result = await server.handleRequest(
        req("resources/read", { uri: "happyfox://unknown-resource" })
      );

      expect(result.error?.code).toBe(-32602);
      expect(result.error?.message).toContain("Resource not found");
      expect(result.error?.data).toEqual({ uri: "happyfox://unknown-resource" });
    });

    it("never emits the retired -32002 resource-not-found code", async () => {
      const result = await server.handleRequest(
        req("resources/read", { uri: "happyfox://unknown-resource" })
      );

      expect(result.error?.code).not.toBe(-32002);
    });

    it("propagates InsufficientScopeError for a caller without happyfox:read", async () => {
      const unscoped = new MCPServer({ ...testAuthContext, scopes: [] });

      // Not a JSON-RPC outcome: -32602 is for a resource that does not exist.
      // The transport turns this into HTTP 403 + WWW-Authenticate insufficient_scope.
      const promise = unscoped.handleRequest(req("resources/read", { uri: "happyfox://categories" }));
      await expect(promise).rejects.toBeInstanceOf(InsufficientScopeError);
      await expect(promise).rejects.toMatchObject({
        requiredScopes: ["happyfox:read"],
        message: "Insufficient scope: reading a resource requires happyfox:read.",
      });
    });

    it("returns a complete, privately-cacheable result on success", async () => {
      const okServer = new MCPServer(testAuthContext);
      vi.spyOn((okServer as any).resourceRegistry, "readResource").mockResolvedValue({
        content: { uri: "happyfox://categories", mimeType: "application/json", text: "[]" },
        ttlMs: 900_000
      });

      const result = await okServer.handleRequest(
        req("resources/read", { uri: "happyfox://categories" })
      );

      expect(result.result?.resultType).toBe("complete");
      expect(result.result?.contents).toEqual([
        { uri: "happyfox://categories", mimeType: "application/json", text: "[]" }
      ]);
      expect(result.result?.ttlMs).toBe(900_000);
      expect(result.result?.cacheScope).toBe("private");
      expect(result.result?._meta?.[META_SERVER_INFO]).toEqual(SERVER_INFO);
    });

    it("does not paginate (ReadResourceResult has no nextCursor)", async () => {
      const okServer = new MCPServer(testAuthContext);
      vi.spyOn((okServer as any).resourceRegistry, "readResource").mockResolvedValue({
        content: { uri: "happyfox://categories", mimeType: "application/json", text: "[]" },
        ttlMs: 900_000
      });

      const result = await okServer.handleRequest(
        req("resources/read", { uri: "happyfox://categories" })
      );

      expect(result.result).not.toHaveProperty("nextCursor");
    });

    it("advertises what is left of the cached copy, not a fresh 15 minutes", async () => {
      const agedServer = new MCPServer(testAuthContext);
      vi.spyOn((agedServer as any).resourceRegistry, "readResource").mockResolvedValue({
        content: { uri: "happyfox://statuses", mimeType: "application/json", text: "[]" },
        ttlMs: 42_000
      });

      const result = await agedServer.handleRequest(req("resources/read", { uri: "happyfox://statuses" }));

      expect(result.result?.ttlMs).toBe(42_000);
      expect(result.result?.cacheScope).toBe("private");
    });

    it("propagates non-ResourceNotFoundError failures as internal errors", async () => {
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn((errorServer as any).resourceRegistry, "readResource").mockRejectedValue(
        new Error("upstream exploded")
      );

      const result = await errorServer.handleRequest(
        req("resources/read", { uri: "happyfox://categories" })
      );

      expect(result.error?.code).toBe(-32603);
      expect(result.error?.data).toBe("upstream exploded");
    });

    it.each([
      [429, "RATE_LIMIT_EXCEEDED", "HappyFox rate limit exceeded (HTTP 429)."],
      [403, "API_ERROR", "Forbidden"],
      [503, "API_ERROR", "HappyFox API error: 503 Service Unavailable"],
      [200, "INVALID_RESPONSE", "HappyFox answered HTTP 200 with a non-JSON body"],
      [0, "NETWORK_ERROR", "Request failed: fetch failed"],
    ])("turns a HappyFox %i (%s) into a well-formed -32603 error", async (statusCode, code, message) => {
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn((errorServer as any).resourceRegistry, "readResource").mockRejectedValue(
        new HappyFoxAPIError(message, statusCode, code)
      );

      const result = await errorServer.handleRequest(
        req("resources/read", { uri: "happyfox://categories" })
      );
      // What the transport sends: JSON.stringify drops an Error's non-enumerable message.
      const wire = JSON.parse(JSON.stringify(result));

      // One sentence naming the code; HappyFox's own text, however long, is data.detail.
      expect(wire.error).toEqual({
        code: -32603,
        message: `Could not read happyfox://categories from HappyFox (${code}).`,
        data: { uri: "happyfox://categories", statusCode, errorCode: code, detail: message }
      });
      expect(wire.id).toBe(1);
      expect(wire.result).toBeUndefined();
    });

    it("propagates a HappyFox 401 as CredentialsRejectedError for the transport", async () => {
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn((errorServer as any).resourceRegistry, "readResource").mockRejectedValue(
        new HappyFoxAPIError("Unauthorized", 401, "API_ERROR")
      );

      await expect(
        errorServer.handleRequest(req("resources/read", { uri: "happyfox://categories" }))
      ).rejects.toBeInstanceOf(CredentialsRejectedError);
    });
  });

  describe("error handling", () => {
    it("echoes a string id in error responses", async () => {
      const result = await server.handleRequest(req("unknown/method", {}, "test-id-123"));
      expect(result.id).toBe("test-id-123");
    });

    it("echoes a numeric id in error responses", async () => {
      const result = await server.handleRequest(req("unknown/method", {}, 42));
      expect(result.id).toBe(42);
    });

    it("never emits id: null", async () => {
      const result = await server.handleRequest(req("unknown/method", {}, 7));
      expect(result.id).not.toBeNull();
    });

    it("carries no resultType or _meta on error responses", async () => {
      const result = await server.handleRequest(req("unknown/method"));

      expect(result.result).toBeUndefined();
      expect(result).not.toHaveProperty("resultType");
    });

    it("handles internal errors (non-MCPError)", async () => {
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn(errorServer as any, "handleDiscover").mockImplementation(() => {
        throw new Error("Internal server error");
      });

      const result = await errorServer.handleRequest(req("server/discover"));

      expect(result.error?.code).toBe(-32603);
      expect(result.error?.message).toBe("Internal error");
      expect(result.error?.data).toBe("Internal server error");
    });

    it("never passes an Error instance through as the JSON-RPC error, even with code and message", async () => {
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn(errorServer as any, "handleDiscover").mockImplementation(() => {
        throw new HappyFoxAPIError("Unauthorized", 401, "API_ERROR");
      });

      const wire = JSON.parse(JSON.stringify(await errorServer.handleRequest(req("server/discover"))));

      expect(wire.error).toEqual({ code: -32603, message: "Internal error", data: "Unauthorized" });
    });

    it("never passes through an object whose code is not a number", async () => {
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn(errorServer as any, "handleDiscover").mockImplementation(() => {
        throw { code: "API_ERROR", message: "Unauthorized" };
      });

      const result = await errorServer.handleRequest(req("server/discover"));

      expect(result.error?.code).toBe(-32603);
      expect(result.error?.message).toBe("Internal error");
    });

    it("handles non-Error objects thrown as internal errors", async () => {
      const errorServer = new MCPServer(testAuthContext);
      vi.spyOn(errorServer as any, "handleDiscover").mockImplementation(() => {
        throw "string error";
      });

      const result = await errorServer.handleRequest(req("server/discover"));

      expect(result.error?.code).toBe(-32603);
      expect(result.error?.data).toBe("string error");
    });

    it("never emits a code from the reserved -32020..-32099 band at this layer", async () => {
      const results = await Promise.all([
        server.handleRequest(req("unknown/method")),
        server.handleRequest(req("tools/call", { arguments: {} })),
        server.handleRequest(req("resources/read", { uri: "happyfox://nope" })),
        server.handleRequest(req("tools/list", { cursor: "bad" }))
      ]);

      for (const result of results) {
        const code = result.error?.code as number;
        expect(code <= -32020 && code >= -32099).toBe(false);
      }
    });
  });

  describe("response format", () => {
    it("includes the jsonrpc version in success responses", async () => {
      const result = await server.handleRequest(req("server/discover"));
      expect(result.jsonrpc).toBe("2.0");
    });

    it("includes the jsonrpc version in error responses", async () => {
      const result = await server.handleRequest(req("unknown"));
      expect(result.jsonrpc).toBe("2.0");
    });

    it("stamps resultType and serverInfo on every supported method's result", async () => {
      const okServer = new MCPServer(testAuthContext);
      vi.spyOn((okServer as any).toolRegistry, "callToolWithAuth").mockResolvedValue("ok");
      vi.spyOn((okServer as any).resourceRegistry, "readResource").mockResolvedValue({
        content: { uri: "happyfox://categories", mimeType: "application/json", text: "[]" },
        ttlMs: 900_000
      });

      const requests = [
        req("server/discover"),
        req("tools/list"),
        req("tools/call", { name: "happyfox_list_tickets", arguments: {} }),
        req("resources/list"),
        req("resources/read", { uri: "happyfox://categories" })
      ];

      for (const request of requests) {
        const result = await okServer.handleRequest(request);
        expect(result.error).toBeUndefined();
        expect(result.result?.resultType).toBe("complete");
        expect(result.result?._meta?.[META_SERVER_INFO]).toEqual(SERVER_INFO);
      }
    });
  });
});
