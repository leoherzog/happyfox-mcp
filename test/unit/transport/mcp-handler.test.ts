import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { env } from "cloudflare:workers";
import { McpApiHandler } from "../../../src/index";
import { CredentialStore } from "../../../src/oauth/services/credential-store";
import { CREDENTIAL_TTL_SECONDS } from "../../../src/oauth/types";
import { ToolRegistry } from "../../../src/mcp/tools/registry";
import { InsufficientScopeError } from "../../../src/types";
import packageJson from "../../../package.json";
import { fetchMock } from "../../helpers/fetch-mock";
import { resetFetchMock, mockHappyFoxGet, mockRateLimitResponse } from "../../helpers/fetch-mock-helpers";
import {
  MCP_PROTOCOL_VERSION,
  createRequest,
  createNotification,
  createMCPHeaders,
  base64Sentinel,
  type HeaderOptions,
  type RequestOptions,
} from "../../helpers/json-rpc";

/**
 * MCP 2026-07-28 Streamable HTTP transport validation.
 *
 * `/mcp` sits behind @cloudflare/workers-oauth-provider, which answers 401 to a request
 * without a valid token before McpApiHandler runs, so an integration test reaches this
 * pipeline only after completing consent and the code exchange. The handler is therefore
 * driven directly with a synthetic `ctx.props` and KV-seeded credentials.
 */

const TOKEN_ID = "test-token-id";

const testCtx = {
  props: {
    tokenId: TOKEN_ID,
    scopes: ["happyfox:read", "happyfox:write"],
  },
  waitUntil() {},
  passThroughOnException() {},
};

function post(body: unknown, headers: Record<string, string>): Request {
  return new Request("https://worker.test/mcp", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** Send a fully-valid modern request, with optional header overrides. */
async function send(
  method: string,
  params: Record<string, unknown> = {},
  headerOptions: HeaderOptions = {},
  requestOptions: RequestOptions = {}
): Promise<Response> {
  const body = createRequest(method, params, requestOptions);
  const headers = createMCPHeaders(method, params, headerOptions);
  return new McpApiHandler().fetch(post(body, headers), env, testCtx as any);
}

async function jsonBody(response: Response): Promise<Record<string, any>> {
  return (await response.json()) as Record<string, any>;
}

describe("McpApiHandler - MCP 2026-07-28 transport", () => {
  beforeAll(async () => {
    const store = new CredentialStore(env.OAUTH_KV, env.CREDENTIAL_ENCRYPTION_KEY);
    const now = Math.floor(Date.now() / 1000);
    await store.store(TOKEN_ID, {
      apiKey: "test-api-key",
      authCode: "test-auth-code",
      accountName: "testaccount",
      region: "us",
      staffId: 1,
      staffName: "Test Staff",
      staffEmail: "test@example.com",
      expiresAt: now + CREDENTIAL_TTL_SECONDS,
    });

    // Nothing in this suite should reach the HappyFox API; if it does, fail loudly
    // instead of hitting the network.
    fetchMock.activate();
    fetchMock.disableNetConnect();
  });

  afterAll(() => {
    fetchMock.deactivate();
  });

  describe("HTTP method handling", () => {
    it("returns 405 for GET (there is no SSE stream to open)", async () => {
      const response = await new McpApiHandler().fetch(
        new Request("https://worker.test/mcp", { method: "GET" }),
        env,
        testCtx as any
      );

      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST, OPTIONS");
    });

    it("returns 405 for DELETE (there is no session to terminate)", async () => {
      const response = await new McpApiHandler().fetch(
        new Request("https://worker.test/mcp", { method: "DELETE" }),
        env,
        testCtx as any
      );

      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST, OPTIONS");
    });

    it("returns 405 for PUT", async () => {
      const response = await new McpApiHandler().fetch(
        new Request("https://worker.test/mcp", { method: "PUT" }),
        env,
        testCtx as any
      );

      expect(response.status).toBe(405);
    });

    it("answers OPTIONS preflight", async () => {
      const response = await new McpApiHandler().fetch(
        new Request("https://worker.test/mcp", {
          method: "OPTIONS",
          headers: { Origin: "http://localhost:3000" },
        }),
        env,
        testCtx as any
      );

      expect([200, 204]).toContain(response.status);
      expect(response.headers.get("Access-Control-Allow-Methods")).toBe("POST, OPTIONS");
    });

    it("allows the extra headers a preflight asks for", async () => {
      const response = await new McpApiHandler().fetch(
        new Request("https://worker.test/mcp", {
          method: "OPTIONS",
          headers: { Origin: "http://localhost:3000", "Access-Control-Request-Headers": "mcp-method, x-trace-id" },
        }),
        env,
        testCtx as any
      );

      expect(response.status).toBe(204);
      expect(response.headers.get("Access-Control-Allow-Headers")).toContain("Mcp-Name");
      expect(response.headers.get("Access-Control-Allow-Headers")).toContain("x-trace-id");
    });
  });

  describe("Origin validation", () => {
    it("returns 403 for a disallowed Origin", async () => {
      const body = createRequest("server/discover");
      const response = await new McpApiHandler().fetch(
        post(body, {
          ...createMCPHeaders("server/discover"),
          Origin: "https://evil.example.com",
        }),
        env,
        testCtx as any
      );

      expect(response.status).toBe(403);
    });

    it("does not reject a request with no Origin header", async () => {
      const response = await send("server/discover");
      expect(response.status).not.toBe(403);
      expect(response.status).toBe(200);
    });
  });

  describe("body envelope", () => {
    it("returns 400 -32700 with no id for unparseable JSON", async () => {
      const response = await new McpApiHandler().fetch(
        post("{not json", createMCPHeaders("server/discover")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32700);
      // The id could not be read, so the member must be absent - never null.
      expect("id" in json).toBe(false);
    });

    it("rejects batch requests with 400 -32600 and no id", async () => {
      const response = await new McpApiHandler().fetch(
        post([createRequest("server/discover")], createMCPHeaders("server/discover")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32600);
      expect(json.error.message).toContain("Batch");
      expect("id" in json).toBe(false);
    });

    it("rejects a non-object body", async () => {
      const response = await new McpApiHandler().fetch(
        post("42", createMCPHeaders("server/discover")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32600);
    });

    it("rejects a wrong jsonrpc version", async () => {
      const body = { ...createRequest("server/discover"), jsonrpc: "1.0" };
      const response = await new McpApiHandler().fetch(
        post(body, createMCPHeaders("server/discover")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32600);
    });

    it("rejects a missing method field", async () => {
      const body: Record<string, unknown> = { ...createRequest("server/discover") };
      delete body.method;
      const response = await new McpApiHandler().fetch(
        post(body, createMCPHeaders("server/discover")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32600);
    });

    it("rejects id: null - unlike base JSON-RPC, null is no longer a valid id", async () => {
      const body = { ...createRequest("server/discover"), id: null };
      const response = await new McpApiHandler().fetch(
        post(body, createMCPHeaders("server/discover")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32600);
      expect(json.error.message).toContain("id must be a string or a number");
      expect("id" in json).toBe(false);
    });

    it("rejects a non-scalar id", async () => {
      const body = { ...createRequest("server/discover"), id: { nested: true } };
      const response = await new McpApiHandler().fetch(
        post(body, createMCPHeaders("server/discover")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32600);
    });

    it("echoes a readable string id on a validation error", async () => {
      const response = await send("tools/list", {}, { mcpMethod: "tools/call" }, { id: "abc-123" });

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).id).toBe("abc-123");
    });

    it("echoes a readable numeric id on a validation error", async () => {
      const response = await send("tools/list", {}, { mcpMethod: "tools/call" }, { id: 99 });

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).id).toBe(99);
    });

    /** A server/discover body whose id is the literal JSON text given, not a parsed number. */
    function rawIdBody(idLiteral: string): string {
      return JSON.stringify(createRequest("server/discover", {}, { id: 424242 })).replace('"id":424242', `"id":${idLiteral}`);
    }

    it.each(["9007199254740993", "-9007199254740993", "1e400", "1e20"])(
      "treats the id %s, which parsing may round, as unreadable: 400 -32600 with no id",
      async (idLiteral) => {
        const response = await new McpApiHandler().fetch(
          post(rawIdBody(idLiteral), createMCPHeaders("server/discover")),
          env,
          testCtx as any
        );

        expect(response.status).toBe(400);
        const text = await response.text();
        const json = JSON.parse(text);
        expect(json.error.code).toBe(-32600);
        // Never a rounded number, and never null (1e400 parses to Infinity, which serializes as null).
        expect("id" in json).toBe(false);
        expect(text).not.toContain("null");
      }
    );

    // Parsing rounds each of these to an integer (1, 4503599627370496, 9007199254740990, 1, 100),
    // so only the source text shows the id is not written as one.
    it.each(["1.00000000000000001", "4503599627370496.5", "9007199254740990.5", "1.0", "1E2"])(
      "refuses the id %s, which parses to an integer it does not echo, with 400 -32600 and no id",
      async (idLiteral) => {
        const response = await new McpApiHandler().fetch(
          post(rawIdBody(idLiteral), createMCPHeaders("server/discover")),
          env,
          testCtx as any
        );

        // Never dispatched: server/discover would answer 200 with a result.
        expect(response.status).toBe(400);
        const json = await jsonBody(response);
        expect(json.error.code).toBe(-32600);
        expect(json.error.message).toBe(
          "Invalid Request: a numeric id must be an integer, written without a fraction or exponent, no larger than 2^53 - 1 in magnitude."
        );
        expect(json.result).toBeUndefined();
        expect("id" in json).toBe(false);
      }
    );

    it("reads the source of the top-level id only, not of an id nested in params", async () => {
      const body = JSON.stringify(createRequest("server/discover", { extra: { id: 424243 } }, { id: 7 }))
        .replace("424243", "1.00000000000000001");
      const response = await new McpApiHandler().fetch(
        post(body, createMCPHeaders("server/discover")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(200);
      expect((await jsonBody(response)).id).toBe(7);
    });

    it("rejects a fractional id with 400 -32600 and echoes it, since it was read exactly", async () => {
      const response = await send("server/discover", {}, {}, { id: 1.5 });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32600);
      expect(json.id).toBe(1.5);
    });

    it("accepts and echoes the largest safe integer id", async () => {
      const response = await new McpApiHandler().fetch(
        post(rawIdBody("9007199254740991"), createMCPHeaders("server/discover")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('"id":9007199254740991');
    });
  });

  describe("notifications", () => {
    it("returns 202 with an empty body for an id-less request", async () => {
      const response = await new McpApiHandler().fetch(
        post(createNotification("notifications/initialized"), {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        }),
        env,
        testCtx as any
      );

      expect(response.status).toBe(202);
      expect(await response.text()).toBe("");
    });

    it("runs no header validation on a notification (no Mcp-Method needed)", async () => {
      const response = await new McpApiHandler().fetch(
        post(createNotification("anything/at/all"), { "Content-Type": "application/json" }),
        env,
        testCtx as any
      );

      expect(response.status).toBe(202);
    });
  });

  describe("Accept and Content-Type", () => {
    it("rejects an Accept header missing text/event-stream", async () => {
      const response = await send("server/discover", {}, {
        extra: { Accept: "application/json" },
      });

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32600);
    });

    it("accepts */*", async () => {
      const response = await send("server/discover", {}, { extra: { Accept: "*/*" } });
      expect(response.status).toBe(200);
    });

    it("rejects a non-JSON Content-Type", async () => {
      const response = await send("server/discover", {}, {
        extra: { "Content-Type": "text/plain" },
      });

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32600);
    });
  });

  describe("Mcp-Method header", () => {
    it("returns 400 -32020 when the header is missing", async () => {
      const headers = createMCPHeaders("tools/list");
      delete headers["Mcp-Method"];
      const response = await new McpApiHandler().fetch(
        post(createRequest("tools/list"), headers),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      // Legacy clients have no fall-forward mechanism; name the version we speak.
      expect(json.error.message).toContain("2026-07-28");
    });

    it("compares header values case-sensitively", async () => {
      const response = await send("tools/list", {}, { mcpMethod: "TOOLS/LIST" });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toContain("does not match body value");
    });

    it("returns 400 -32020 when the header names a different method", async () => {
      const response = await send("tools/list", {}, { mcpMethod: "resources/list" });

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32020);
    });

    it("returns 400 -32020 for a header value with characters outside 0x20-0x7E, even one equal to the body", async () => {
      // Headers accepts the Latin-1 character; a raw value may still not carry it.
      const response = await send("tools/list\u00e9", {}, { mcpMethod: "tools/list\u00e9" });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toBe("Header mismatch: Mcp-Method header contains invalid characters.");
      expect(json.id).toBe(1);
    });

    it("names a missing header and the supported version in one sentence", async () => {
      const headers = createMCPHeaders("tools/list");
      delete headers["Mcp-Method"];
      const response = await new McpApiHandler().fetch(post(createRequest("tools/list"), headers), env, testCtx as any);

      expect((await jsonBody(response)).error.message).toBe(
        "Header mismatch: Mcp-Method header is required (this server implements MCP 2026-07-28 only)."
      );
    });
  });

  describe("MCP-Protocol-Version header and params._meta", () => {
    it("returns 400 -32020 when the header is missing", async () => {
      const headers = createMCPHeaders("tools/list");
      delete headers["MCP-Protocol-Version"];
      const response = await new McpApiHandler().fetch(
        post(createRequest("tools/list"), headers),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toContain("2026-07-28");
    });

    it("returns 400 -32602 when params is absent entirely", async () => {
      const body: Record<string, unknown> = { ...createRequest("tools/list") };
      delete body.params;
      const response = await new McpApiHandler().fetch(
        post(body, createMCPHeaders("tools/list")),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32602);
    });

    it("returns 400 -32602 when params._meta is absent", async () => {
      const response = await new McpApiHandler().fetch(
        post(
          { jsonrpc: "2.0", method: "tools/list", id: 1, params: {} },
          createMCPHeaders("tools/list")
        ),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32602);
    });

    it("returns 400 -32602 when _meta omits the protocol version", async () => {
      const response = await new McpApiHandler().fetch(
        post(
          {
            jsonrpc: "2.0",
            method: "tools/list",
            id: 1,
            params: { _meta: { "io.modelcontextprotocol/clientCapabilities": {} } },
          },
          createMCPHeaders("tools/list")
        ),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32602);
    });

    it("returns 400 -32020 when the header and _meta disagree", async () => {
      const response = await send(
        "tools/list",
        {},
        { protocolVersion: MCP_PROTOCOL_VERSION },
        { metaProtocolVersion: "2025-11-25" }
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toContain("does not match body value");
    });

    it("returns 400 -32022 with data.supported when both agree on an old version", async () => {
      const response = await send(
        "tools/list",
        {},
        { protocolVersion: "2025-11-25" },
        { metaProtocolVersion: "2025-11-25" }
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32022);
      expect(json.error.data).toEqual({
        supported: ["2026-07-28"],
        requested: "2025-11-25",
      });
      expect(json.error.message).toBe(
        "Unsupported protocol version: 2025-11-25 (this server implements MCP 2026-07-28 only)."
      );
    });

    // A client of another revision may follow other header or body rules; it still learns
    // what this server supports.
    it("answers an unsupported version with -32022 before checking Mcp-Method", async () => {
      const headers = createMCPHeaders("tools/list", {}, { protocolVersion: "2099-01-01" });
      delete headers["Mcp-Method"];
      const response = await new McpApiHandler().fetch(
        post(createRequest("tools/list", {}, { metaProtocolVersion: "2099-01-01" }), headers),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32022);
      expect(json.error.data).toEqual({ supported: ["2026-07-28"], requested: "2099-01-01" });
      expect(json.id).toBe(1);
    });

    it("answers an unsupported version with -32022 before checking params", async () => {
      const response = await new McpApiHandler().fetch(
        post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, createMCPHeaders("tools/list", {}, { protocolVersion: "2099-01-01" })),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32022);
      expect(json.error.data).toEqual({ supported: ["2026-07-28"], requested: "2099-01-01" });
    });

    it("keeps -32020 when an unsupported header disagrees with the _meta version", async () => {
      const response = await send("tools/list", {}, { protocolVersion: "2099-01-01" });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toContain("does not match body value");
    });

    it("returns 400 -32020 for a protocol version header with invalid characters", async () => {
      const response = await send("tools/list", {}, { protocolVersion: "2026-07-28\u00e9" });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toBe("Header mismatch: MCP-Protocol-Version header contains invalid characters.");
    });

    it("returns 400 -32602 when clientCapabilities is missing", async () => {
      const response = await send("tools/list", {}, {}, { omitClientCapabilities: true });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32602);
      expect(json.error.message).toContain("clientCapabilities");
    });

    it("accepts a request with no clientInfo - its absence is legal", async () => {
      const response = await send("tools/list", {}, {}, { omitClientInfo: true });
      expect(response.status).toBe(200);
    });
  });

  describe("Mcp-Name header", () => {
    it("returns 400 -32020 when tools/call omits it", async () => {
      const params = { name: "happyfox_list_tickets", arguments: {} };
      const headers = createMCPHeaders("tools/call", params);
      delete headers["Mcp-Name"];
      const response = await new McpApiHandler().fetch(
        post(createRequest("tools/call", params), headers),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toContain("Mcp-Name");
    });

    it("returns 400 -32020 when tools/call sends the wrong name", async () => {
      const response = await send(
        "tools/call",
        { name: "happyfox_list_tickets", arguments: {} },
        { mcpName: "wrong_tool" }
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32020);
    });

    it("returns 400 -32020 when resources/read omits it", async () => {
      const params = { uri: "happyfox://categories" };
      const headers = createMCPHeaders("resources/read", params);
      delete headers["Mcp-Name"];
      const response = await new McpApiHandler().fetch(
        post(createRequest("resources/read", params), headers),
        env,
        testCtx as any
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32020);
    });

    it("accepts a plain resource URI", async () => {
      const response = await send("resources/read", { uri: "happyfox://not-a-resource" });

      // Reaches the protocol layer: unknown resource, not a header rejection.
      expect(response.status).toBe(200);
      expect((await jsonBody(response)).error.code).toBe(-32602);
    });

    it("decodes the base64 sentinel before comparing (tools/call)", async () => {
      const response = await send(
        "tools/call",
        { name: "nonexistent_tool", arguments: {} },
        { mcpName: base64Sentinel("nonexistent_tool") }
      );

      // The header matched and the request reached the protocol layer: the only
      // complaint left is the unknown tool, not a -32020 header mismatch.
      expect(response.status).toBe(200);
      expect((await jsonBody(response)).error.code).toBe(-32602);
    });

    it("decodes the base64 sentinel before comparing (resources/read)", async () => {
      const response = await send(
        "resources/read",
        { uri: "happyfox://not-a-resource" },
        { mcpName: base64Sentinel("happyfox://not-a-resource") }
      );

      expect(response.status).toBe(200);
      expect((await jsonBody(response)).error.code).toBe(-32602);
    });

    it("uses the literal sentinel constant from the spec", () => {
      expect(base64Sentinel("happyfox_list_tickets")).toBe(
        "=?base64?aGFwcHlmb3hfbGlzdF90aWNrZXRz?="
      );
      expect(base64Sentinel("happyfox://categories")).toBe(
        "=?base64?aGFwcHlmb3g6Ly9jYXRlZ29yaWVz?="
      );
    });

    it("returns 400 -32020 for a malformed sentinel payload", async () => {
      const response = await send(
        "tools/call",
        { name: "happyfox_list_tickets", arguments: {} },
        { mcpName: "=?base64?not!valid!?=" }
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32020);
    });

    it("returns 400 -32602 when tools/call has a header but no params.name", async () => {
      // A body with no params.name fails the CallToolRequest schema: a malformed
      // request (-32602, HTTP 400), not a header that disagrees with a body value
      // that is actually present (-32020).
      const response = await send("tools/call", { arguments: {} }, { mcpName: "some_tool" });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32602);
      expect(json.error.message).toContain("params.name");
      expect(json.error.message).toContain("some_tool");
    });

    it("returns 400 -32602 when resources/read has a header but no params.uri", async () => {
      const response = await send("resources/read", {}, { mcpName: "happyfox://categories" });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32602);
      expect(json.error.message).toContain("params.uri");
    });

    it("ignores Mcp-Name on methods that do not require it", async () => {
      const response = await send("tools/list", {}, { mcpName: "irrelevant" });
      expect(response.status).toBe(200);
    });

    it("returns 400 -32020 for a raw non-ASCII Mcp-Name that equals params.name", async () => {
      const response = await send("tools/call", { name: "caf\u00e9", arguments: {} }, { mcpName: "caf\u00e9" });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toBe("Header mismatch: Mcp-Name header contains invalid characters.");
    });

    it("accepts the same non-ASCII name sentinel-encoded", async () => {
      const response = await send("tools/call", { name: "caf\u00e9", arguments: {} }, { mcpName: base64Sentinel("caf\u00e9") });

      // Reaches the protocol layer: the tool is unknown, the header is fine.
      expect(response.status).toBe(200);
      expect((await jsonBody(response)).error.code).toBe(-32602);
    });

    it("returns 400 -32020 for a sentinel whose bytes are not UTF-8", async () => {
      const response = await send(
        "tools/call",
        { name: "happyfox_list_tickets", arguments: {} },
        { mcpName: "=?base64?/w==?=" }
      );

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32020);
    });
  });

  describe("tools/call params.arguments", () => {
    beforeEach(() => {
      resetFetchMock();
    });

    it.each([
      ["a string", "x"],
      ["an array", [1]],
      ["an empty array", []],
      ["a number", 5],
      ["a boolean", true],
      ["null", null],
    ])("returns 400 -32602 with the id when arguments is %s, and calls no tool", async (_label, args) => {
      const response = await send(
        "tools/call",
        { name: "happyfox_list_contacts", arguments: args },
        {},
        { id: "call-7" }
      );

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error).toEqual({ code: -32602, message: "Invalid params: params.arguments must be an object." });
      expect(json.id).toBe("call-7");
      expect(fetchMock.requests()).toHaveLength(0);
    });

    it("checks Mcp-Name first, so a header mismatch is still -32020", async () => {
      const response = await send("tools/call", { name: "happyfox_list_contacts", arguments: "x" }, { mcpName: "other" });

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32020);
    });

    it.each([
      ["absent", { name: "happyfox_get_ticket" }],
      ["an empty object", { name: "happyfox_get_ticket", arguments: {} }],
    ])("dispatches arguments that are %s to the tool", async (_label, params) => {
      const response = await send("tools/call", params);

      // The tool ran with {} and refused the missing ticket_id itself, before any HappyFox call.
      expect(response.status).toBe(200);
      const json = await jsonBody(response);
      expect(json.result.isError).toBe(true);
      expect(json.result._meta.errorCode).toBe("INVALID_ID");
      expect(fetchMock.requests()).toHaveLength(0);
    });
  });

  describe("unknown methods", () => {
    const unknown = [
      "initialize",
      "notifications/initialized",
      "completion/complete",
      "prompts/list",
      "prompts/get",
      "resources/subscribe",
      "subscriptions/listen",
      "ping",
      "logging/setLevel",
      "tasks/get",
    ];

    for (const method of unknown) {
      it(`returns 404 -32601 for ${method}`, async () => {
        const response = await send(method, { name: "x", uri: "x" }, { mcpName: "x" });

        expect(response.status).toBe(404);
        const json = await jsonBody(response);
        expect(json.error.code).toBe(-32601);
        expect(json.id).toBe(1);
      });
    }

    it("names the supported version in the 404 message and the supported methods in data", async () => {
      const response = await send("initialize");

      expect(response.status).toBe(404);
      const json = await jsonBody(response);
      expect(json.error.message).toBe("Method not found: initialize (this server implements MCP 2026-07-28 only).");
      expect(json.error.data).toEqual({
        supportedVersions: ["2026-07-28"],
        supportedMethods: ["server/discover", "tools/list", "tools/call", "resources/list", "resources/templates/list", "resources/read"],
      });
    });
  });

  // Legacy clients have no fall-forward mechanism, so every error answering an initialize names
  // the version this server speaks.
  describe("a legacy (2025-11-25) initialize", () => {
    const legacyInitialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "legacy", version: "1.0" } },
    };

    async function sendLegacy(body: unknown, headers: Record<string, string>): Promise<Record<string, any>> {
      const response = await new McpApiHandler().fetch(post(body, headers), env, testCtx as any);
      expect(response.status).toBe(400);
      return jsonBody(response);
    }

    it("names the version on the Accept error", async () => {
      const json = await sendLegacy(legacyInitialize, { "Content-Type": "application/json", Accept: "application/json" });

      expect(json.error.code).toBe(-32600);
      expect(json.error.message).toBe(
        "Invalid Request: Accept header must include application/json and text/event-stream (this server implements MCP 2026-07-28 only)."
      );
      expect(json.id).toBe(1);
    });

    it("names the version on the Content-Type error", async () => {
      const json = await sendLegacy(legacyInitialize, { "Content-Type": "text/plain", Accept: "application/json, text/event-stream" });

      expect(json.error.code).toBe(-32600);
      expect(json.error.message).toContain("(this server implements MCP 2026-07-28 only)");
    });

    it("names the version on an envelope error", async () => {
      const json = await sendLegacy({ ...legacyInitialize, id: null }, { "Content-Type": "application/json", Accept: "application/json, text/event-stream" });

      expect(json.error.code).toBe(-32600);
      expect(json.error.message).toBe("Invalid Request: id must be a string or a number (this server implements MCP 2026-07-28 only).");
    });

    it("names the version on the missing Mcp-Method error a conforming legacy client gets", async () => {
      const json = await sendLegacy(legacyInitialize, { "Content-Type": "application/json", Accept: "application/json, text/event-stream" });

      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toContain("2026-07-28");
    });

    it("names the version on a protocol version mismatch that echoes 2026-07-28", async () => {
      // The header is supported, so step 19 answers, and its message names 2026-07-28 as the header value.
      const response = await send("initialize", {}, {}, { metaProtocolVersion: "2025-11-25" });

      expect(response.status).toBe(400);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32020);
      expect(json.error.message).toBe(
        "Header mismatch: MCP-Protocol-Version header value '2026-07-28' does not match body value '2025-11-25' (this server implements MCP 2026-07-28 only)."
      );
    });

    it("adds the note only once to a message that already carries it", async () => {
      const response = await send("initialize", {}, { protocolVersion: "2025-11-25" }, { metaProtocolVersion: "2025-11-25" });

      expect((await jsonBody(response)).error.message).toBe(
        "Unsupported protocol version: 2025-11-25 (this server implements MCP 2026-07-28 only)."
      );
    });

    it("does not add the note to errors for other methods", async () => {
      const response = await send("server/discover", {}, { extra: { Accept: "application/json" } });

      expect((await jsonBody(response)).error.message).toBe(
        "Invalid Request: Accept header must include application/json and text/event-stream."
      );
    });
  });

  describe("legacy session headers", () => {
    it("ignores an inbound Mcp-Session-Id rather than honoring or rejecting it", async () => {
      const response = await send("server/discover", {}, {
        extra: { "Mcp-Session-Id": "garbage-session", "Last-Event-ID": "42" },
      });

      expect(response.status).toBe(200);
      expect((await jsonBody(response)).result.resultType).toBe("complete");
    });

    it("never mints or echoes a session id", async () => {
      const response = await send("server/discover");

      expect(response.headers.get("MCP-Session-Id")).toBeNull();
      expect(response.headers.get("Mcp-Session-Id")).toBeNull();
    });
  });

  describe("successful dispatch", () => {
    it("returns a complete server/discover result", async () => {
      const response = await send("server/discover");

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json");

      const json = await jsonBody(response);
      expect(json.id).toBe(1);
      expect(json.result.resultType).toBe("complete");
      expect(json.result.supportedVersions).toEqual(["2026-07-28"]);
      expect(json.result.ttlMs).toBe(3_600_000);
      expect(json.result.cacheScope).toBe("public");
      expect(json.result._meta["io.modelcontextprotocol/serverInfo"]).toEqual({
        name: "happyfox-mcp",
        title: "HappyFox MCP Adapter",
        version: packageJson.version,
      });
    });

    it("returns an empty, publicly-cacheable resources/templates/list result", async () => {
      const response = await send("resources/templates/list");

      expect(response.status).toBe(200);
      const json = await jsonBody(response);
      expect(json.id).toBe(1);
      expect(json.result.resultType).toBe("complete");
      expect(json.result.resourceTemplates).toEqual([]);
      expect(json.result.ttlMs).toBe(3_600_000);
      expect(json.result.cacheScope).toBe("public");
      expect(json.result).not.toHaveProperty("nextCursor");
    });

    it("returns HTTP 200 -32602 for a resources/templates/list cursor it never issued", async () => {
      const response = await send("resources/templates/list", { cursor: "50" });

      expect(response.status).toBe(200);
      expect((await jsonBody(response)).error).toEqual({ code: -32602, message: "Invalid cursor" });
    });

    it("lists tools with their title and annotations, and never the handler name", async () => {
      const json = await jsonBody(await send("tools/list"));
      const tools = json.result.tools as Record<string, any>[];

      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool, tool.name).not.toHaveProperty("handler");
        expect(typeof tool.title, tool.name).toBe("string");
        expect(typeof tool.annotations.readOnlyHint, tool.name).toBe("boolean");
      }
    });

    it("lists resources with their title", async () => {
      const json = await jsonBody(await send("resources/list"));

      expect(json.result.resources.find((r: { uri: string }) => r.uri === "happyfox://staff")).toMatchObject({
        name: "Staff Members",
        title: "Staff Members",
        mimeType: "application/json",
      });
    });

    it("returns a privately-cacheable tools/list result", async () => {
      const response = await send("tools/list");

      expect(response.status).toBe(200);
      const json = await jsonBody(response);
      expect(json.result.resultType).toBe("complete");
      expect(Array.isArray(json.result.tools)).toBe(true);
      expect(json.result.ttlMs).toBe(900_000);
      expect(json.result.cacheScope).toBe("private");
      expect(json.result._meta["io.modelcontextprotocol/serverInfo"]).toBeDefined();
    });

    it("returns a privately-cacheable resources/list result", async () => {
      const response = await send("resources/list");

      expect(response.status).toBe(200);
      const json = await jsonBody(response);
      expect(json.result.resultType).toBe("complete");
      expect(json.result.ttlMs).toBe(900_000);
      expect(json.result.cacheScope).toBe("private");
    });
  });

  describe("the -32602 status split", () => {
    it("returns HTTP 200 for an unknown resource (application-level -32602)", async () => {
      const response = await send("resources/read", { uri: "happyfox://nonexistent" });

      expect(response.status).toBe(200);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32602);
      expect(json.error.data).toEqual({ uri: "happyfox://nonexistent" });
    });

    it("returns HTTP 200 for an unknown tool (application-level -32602)", async () => {
      const response = await send("tools/call", { name: "nonexistent_tool", arguments: {} });

      expect(response.status).toBe(200);
      expect((await jsonBody(response)).error.code).toBe(-32602);
    });

    it("returns HTTP 400 for a malformed _meta (transport-level -32602)", async () => {
      const response = await send("tools/list", {}, {}, { omitClientCapabilities: true });

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32602);
    });
  });

  describe("server misconfiguration", () => {
    const badEnv = { ...env, CREDENTIAL_ENCRYPTION_KEY: "too-short" };

    it("returns 500 -32603 with the request id when the encryption key is invalid", async () => {
      const response = await new McpApiHandler().fetch(
        post(createRequest("server/discover"), createMCPHeaders("server/discover")),
        badEnv,
        testCtx as any
      );

      expect(response.status).toBe(500);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32603);
      expect(json.error.message).toBe("Internal error: server misconfigured.");
      // The request was well formed, so its id was read and must be echoed.
      expect(json.id).toBe(1);
    });

    it("keeps CORS headers on the 500 so a browser client can read it", async () => {
      const response = await new McpApiHandler().fetch(
        post(createRequest("server/discover"), { ...createMCPHeaders("server/discover"), Origin: "http://localhost:3000" }),
        badEnv,
        testCtx as any
      );

      expect(response.status).toBe(500);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
    });

    it("still answers a disallowed Origin with 403", async () => {
      const response = await new McpApiHandler().fetch(
        post(createRequest("server/discover"), { ...createMCPHeaders("server/discover"), Origin: "https://evil.example" }),
        badEnv,
        testCtx as any
      );

      expect(response.status).toBe(403);
    });

    it("still answers a notification with 202", async () => {
      const response = await new McpApiHandler().fetch(
        post(createNotification("notifications/initialized"), { "Content-Type": "application/json" }),
        badEnv,
        testCtx as any
      );

      expect(response.status).toBe(202);
    });

    it("still answers a header validation failure with 400 -32020", async () => {
      const headers = createMCPHeaders("tools/list");
      delete headers["Mcp-Method"];
      const response = await new McpApiHandler().fetch(post(createRequest("tools/list"), headers), badEnv, testCtx as any);

      expect(response.status).toBe(400);
      expect((await jsonBody(response)).error.code).toBe(-32020);
    });
  });

  describe("insufficient scope (authorization spec: runtime insufficient scope errors)", () => {
    it("returns 403 with an insufficient_scope challenge for a tool the token cannot call", async () => {
      // testCtx grants read+write; happyfox_delete_ticket needs happyfox:admin.
      const response = await send("tools/call", {
        name: "happyfox_delete_ticket",
        arguments: { ticket_id: "1" },
      });

      expect(response.status).toBe(403);
      const challenge = response.headers.get("WWW-Authenticate") ?? "";
      expect(challenge).toMatch(/^Bearer /);
      expect(challenge).toContain('error="insufficient_scope"');
      expect(challenge).toContain('scope="happyfox:admin"');
      expect(challenge).toContain(
        'resource_metadata="https://worker.test/.well-known/oauth-protected-resource/mcp"'
      );

      const json = await jsonBody(response);
      expect(json.id).toBe(1);
      expect(json.error.code).toBe(403);
      expect(json.error.data).toEqual({ requiredScopes: ["happyfox:admin"] });
      expect(json.result).toBeUndefined();
    });

    it("leaves scope out of the challenge for a tool that no scope grants", async () => {
      const denied = vi.spyOn(ToolRegistry.prototype, "callToolWithAuth").mockRejectedValue(
        new InsufficientScopeError("Insufficient scope: tool 'happyfox_get_ticket' is granted by no scope.", [])
      );

      const response = await send("tools/call", { name: "happyfox_get_ticket", arguments: { ticket_id: "1" } });
      denied.mockRestore();

      expect(response.status).toBe(403);
      const challenge = response.headers.get("WWW-Authenticate") ?? "";
      expect(challenge).toContain('error="insufficient_scope"');
      // No scope would let the client step up, so the challenge names none.
      expect(challenge).not.toContain("scope=");
      const json = await jsonBody(response);
      expect(json.error.message).toBe("Insufficient scope: tool 'happyfox_get_ticket' is granted by no scope.");
      expect(json.error.data).toEqual({ requiredScopes: [] });
    });

    it("returns 403 with an insufficient_scope challenge for resources/read without happyfox:read", async () => {
      const params = { uri: "happyfox://categories" };
      const response = await new McpApiHandler().fetch(
        post(createRequest("resources/read", params), createMCPHeaders("resources/read", params)),
        env,
        { ...testCtx, props: { ...testCtx.props, scopes: [] } } as any
      );

      expect(response.status).toBe(403);
      const challenge = response.headers.get("WWW-Authenticate") ?? "";
      expect(challenge).toContain('error="insufficient_scope"');
      expect(challenge).toContain('scope="happyfox:read"');

      const json = await jsonBody(response);
      expect(json.error.code).toBe(403);
      // Never the resource-not-found shape: the resource exists, the caller may not read it.
      expect(json.error.code).not.toBe(-32602);
    });

    it("applies the access token's scopes when they are narrower than the grant's", async () => {
      const params = { uri: "happyfox://categories" };
      const response = await new McpApiHandler().fetch(
        post(createRequest("resources/read", params), createMCPHeaders("resources/read", params)),
        env,
        { ...testCtx, auth: { token: "t", audience: "https://worker.test/mcp", scope: [] } } as any
      );

      expect(response.status).toBe(403);
      expect(response.headers.get("WWW-Authenticate") ?? "").toContain('scope="happyfox:read"');
    });

    it("keeps CORS headers on the 403 so a browser client can read the challenge", async () => {
      const response = await send(
        "tools/call",
        { name: "happyfox_delete_ticket", arguments: { ticket_id: "1" } },
        { extra: { Origin: "http://localhost:3000" } }
      );

      expect(response.status).toBe(403);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
      expect(response.headers.get("Access-Control-Expose-Headers")).toBe("WWW-Authenticate");
    });

    it.each(["https://worker.test/mcp/", "https://worker.test/mcp/x"])(
      "names the /mcp resource's metadata document for a request to %s",
      async (url) => {
        // The provider routes paths under /mcp here too, but only /mcp has a metadata document.
        const params = { name: "happyfox_delete_ticket", arguments: { ticket_id: "1" } };
        const response = await new McpApiHandler().fetch(
          new Request(url, {
            method: "POST",
            headers: createMCPHeaders("tools/call", params),
            body: JSON.stringify(createRequest("tools/call", params)),
          }),
          env,
          testCtx as any
        );

        expect(response.status).toBe(403);
        expect(response.headers.get("WWW-Authenticate")).toContain(
          'resource_metadata="https://worker.test/.well-known/oauth-protected-resource/mcp"'
        );
      }
    );

    it("states the scope failure in one sentence", async () => {
      const response = await send("tools/call", { name: "happyfox_delete_ticket", arguments: { ticket_id: "1" } });

      expect((await jsonBody(response)).error.message).toBe(
        "Insufficient scope: tool 'happyfox_delete_ticket' requires happyfox:admin."
      );
    });
  });

  describe("credential retrieval failure", () => {
    it("returns 401 with an invalid_token challenge when the stored credentials are gone", async () => {
      const response = await new McpApiHandler().fetch(
        post(createRequest("tools/list"), createMCPHeaders("tools/list")),
        env,
        { ...testCtx, props: { ...testCtx.props, tokenId: "missing-token" } } as any
      );

      expect(response.status).toBe(401);
      const challenge = response.headers.get("WWW-Authenticate") ?? "";
      expect(challenge).toMatch(/^Bearer /);
      expect(challenge).toContain('error="invalid_token"');
      expect(challenge).toContain(
        'resource_metadata="https://worker.test/.well-known/oauth-protected-resource/mcp"'
      );
      // The resource's required scopes, as on the OAuth provider's own 401s.
      expect(challenge).toContain('scope="happyfox:read happyfox:write happyfox:admin"');

      const json = await jsonBody(response);
      // Application-defined code outside the JSON-RPC reserved range, mirroring
      // the HTTP status. Not -32603: nothing went wrong inside the server.
      expect(json.error.code).toBe(401);
      expect(json.error.message).toBe("Unauthorized: stored credentials are missing or expired, so re-authorize.");
      expect(json.id).toBe(1);
    });

    it("never emits the forbidden -32000/-32001/-32002 legacy codes", async () => {
      const response = await new McpApiHandler().fetch(
        post(createRequest("tools/list"), createMCPHeaders("tools/list")),
        env,
        { ...testCtx, props: { ...testCtx.props, tokenId: "missing-token" } } as any
      );

      const code = (await jsonBody(response)).error.code as number;
      expect([-32000, -32001, -32002]).not.toContain(code);
    });
  });

  describe("HappyFox rejects the stored credentials", () => {
    const store = new CredentialStore(env.OAUTH_KV, env.CREDENTIAL_ENCRYPTION_KEY);
    let seeded = 0;

    /** A grant of its own with an API key no other test caches data under. */
    async function seedGrant(): Promise<string> {
      seeded++;
      const tokenId = `rejected-token-${seeded}`;
      await store.store(tokenId, {
        apiKey: `rejected-api-key-${seeded}`,
        authCode: "test-auth-code",
        accountName: "testaccount",
        region: "us",
        staffId: 1,
        staffName: "Test Staff",
        staffEmail: "test@example.com",
        expiresAt: Math.floor(Date.now() / 1000) + CREDENTIAL_TTL_SECONDS,
      });
      return tokenId;
    }

    function fakeOAuthProvider() {
      return {
        listUserGrants: vi.fn().mockResolvedValue({ items: [{ id: "grant-1" }] }),
        revokeGrant: vi.fn().mockResolvedValue(undefined),
      };
    }

    function sendAs(
      tokenId: string,
      method: string,
      params: Record<string, unknown>,
      oauthProvider?: ReturnType<typeof fakeOAuthProvider>,
      extraHeaders: Record<string, string> = {}
    ): Promise<Response> {
      return new McpApiHandler().fetch(
        post(createRequest(method, params), { ...createMCPHeaders(method, params), ...extraHeaders }),
        { ...env, OAUTH_PROVIDER: oauthProvider },
        { ...testCtx, props: { ...testCtx.props, tokenId } } as any
      );
    }

    beforeEach(() => {
      resetFetchMock();
    });

    it.each([
      ["tools/call", { name: "happyfox_get_ticket", arguments: { ticket_id: "7" } }, "/ticket/7/"],
      ["resources/read", { uri: "happyfox://categories" }, "/categories/"],
    ])("answers %s with 401 invalid_token and ends the grant on a HappyFox 401", async (method, params, path) => {
      const tokenId = await seedGrant();
      const oauthProvider = fakeOAuthProvider();
      mockHappyFoxGet(path, { error: "Unauthorized" }, 401);

      const response = await sendAs(tokenId, method, params, oauthProvider);

      expect(response.status).toBe(401);
      const challenge = response.headers.get("WWW-Authenticate") ?? "";
      expect(challenge).toMatch(/^Bearer /);
      expect(challenge).toContain('error="invalid_token"');
      expect(challenge).toContain(
        'resource_metadata="https://worker.test/.well-known/oauth-protected-resource/mcp"'
      );
      expect(challenge).toContain('scope="happyfox:read happyfox:write happyfox:admin"');
      const json = await jsonBody(response);
      expect(json.id).toBe(1);
      expect(json.error.code).toBe(401);
      expect(json.error.message).toBe(
        "Unauthorized: HappyFox rejected the stored API key and auth code, so re-authorize with a working key."
      );
      expect(json.result).toBeUndefined();

      expect(await store.retrieve(tokenId)).toBeNull();
      expect(oauthProvider.listUserGrants).toHaveBeenCalledWith(tokenId);
      expect(oauthProvider.revokeGrant).toHaveBeenCalledWith("grant-1", tokenId);
    });

    it("answers the token's next request at step 29, before any HappyFox call", async () => {
      const tokenId = await seedGrant();
      mockHappyFoxGet("/ticket/7/", { error: "Unauthorized" }, 401);
      await sendAs(tokenId, "tools/call", { name: "happyfox_get_ticket", arguments: { ticket_id: "7" } }, fakeOAuthProvider());

      const response = await sendAs(tokenId, "tools/list", {});

      expect(response.status).toBe(401);
      expect((await jsonBody(response)).error.message).toContain("missing or expired");
      expect(fetchMock.requests()).toHaveLength(1);
    });

    it("still deletes the credentials when no OAuth helpers are bound", async () => {
      const tokenId = await seedGrant();
      mockHappyFoxGet("/ticket/7/", { error: "Unauthorized" }, 401);

      const response = await sendAs(tokenId, "tools/call", { name: "happyfox_get_ticket", arguments: { ticket_id: "7" } });

      expect(response.status).toBe(401);
      expect(await store.retrieve(tokenId)).toBeNull();
    });

    it("still answers 401 when revoking the grant fails", async () => {
      const tokenId = await seedGrant();
      const oauthProvider = fakeOAuthProvider();
      oauthProvider.listUserGrants.mockRejectedValue(new Error("KV unavailable"));
      mockHappyFoxGet("/ticket/7/", { error: "Unauthorized" }, 401);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await sendAs(tokenId, "tools/call", { name: "happyfox_get_ticket", arguments: { ticket_id: "7" } }, oauthProvider);

      expect(response.status).toBe(401);
      expect(await store.retrieve(tokenId)).toBeNull();
      error.mockRestore();
    });

    it("keeps CORS headers on the 401 so a browser client can read the challenge", async () => {
      const tokenId = await seedGrant();
      mockHappyFoxGet("/ticket/7/", { error: "Unauthorized" }, 401);

      const response = await sendAs(
        tokenId,
        "tools/call",
        { name: "happyfox_get_ticket", arguments: { ticket_id: "7" } },
        fakeOAuthProvider(),
        { Origin: "http://localhost:3000" }
      );

      expect(response.status).toBe(401);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
      expect(response.headers.get("Access-Control-Expose-Headers")).toBe("WWW-Authenticate");
    });

    it("keeps a HappyFox 403 an isError tool result and the grant intact", async () => {
      const tokenId = await seedGrant();
      const oauthProvider = fakeOAuthProvider();
      mockHappyFoxGet("/ticket/7/", { error: "Permission denied" }, 403);

      const response = await sendAs(tokenId, "tools/call", { name: "happyfox_get_ticket", arguments: { ticket_id: "7" } }, oauthProvider);

      expect(response.status).toBe(200);
      const json = await jsonBody(response);
      expect(json.result.isError).toBe(true);
      expect(json.result._meta.statusCode).toBe(403);
      expect(await store.retrieve(tokenId)).not.toBeNull();
      expect(oauthProvider.revokeGrant).not.toHaveBeenCalled();
    });

    it("answers a resources/read rate-limit lockout with a well-formed -32603 and keeps the grant", async () => {
      const tokenId = await seedGrant();
      const oauthProvider = fakeOAuthProvider();
      mockRateLimitResponse("/categories/", "GET", "us", { "Retry-After": "600" });

      const response = await sendAs(tokenId, "resources/read", { uri: "happyfox://categories" }, oauthProvider);

      expect(response.status).toBe(200);
      const json = await jsonBody(response);
      expect(json.error.code).toBe(-32603);
      // One sentence; HappyFox's multi-sentence lockout text is in data.detail.
      expect(json.error.message).toBe("Could not read happyfox://categories from HappyFox (RATE_LIMIT_EXCEEDED).");
      expect(json.error.data).toMatchObject({ uri: "happyfox://categories", statusCode: 429, errorCode: "RATE_LIMIT_EXCEEDED" });
      expect(json.error.data.detail).toContain("rate limit");
      expect(await store.retrieve(tokenId)).not.toBeNull();
      expect(oauthProvider.revokeGrant).not.toHaveBeenCalled();
    });
  });

  describe("tool call rate limit", () => {
    beforeEach(() => {
      resetFetchMock();
    });

    function sendWithLimiter(limiter: unknown): Promise<Response> {
      const params = { name: "happyfox_get_ticket", arguments: { ticket_id: "7" } };
      return new McpApiHandler().fetch(
        post(createRequest("tools/call", params), createMCPHeaders("tools/call", params)),
        { ...env, TOOL_CALL_LIMITER: limiter },
        testCtx as any
      );
    }

    it("answers a call over the limit with an isError result and calls no HappyFox endpoint", async () => {
      const limiter = { limit: vi.fn().mockResolvedValue({ success: false }) };

      const response = await sendWithLimiter(limiter);

      expect(response.status).toBe(200);
      const json = await jsonBody(response);
      expect(json.result.isError).toBe(true);
      expect(json.result._meta).toMatchObject({ statusCode: 429, errorCode: "RATE_LIMIT_EXCEEDED" });
      expect(json.result.content[0].text).toMatch(/^Error: Too many tool calls/);
      expect(json.result).not.toHaveProperty("structuredContent");
      expect(limiter.limit).toHaveBeenCalledWith({ key: "testaccount.happyfox.com" });
      expect(fetchMock.requests()).toHaveLength(0);
    });

    it("runs the tool when the limiter allows the call", async () => {
      const limiter = { limit: vi.fn().mockResolvedValue({ success: true }) };
      mockHappyFoxGet("/ticket/7/", { id: 7, subject: "Printer" });

      const response = await sendWithLimiter(limiter);

      const json = await jsonBody(response);
      expect(json.result.isError).toBeUndefined();
      expect(fetchMock.requests()).toHaveLength(1);
      // The HappyFox JSON, both structured and as the serialized text block.
      expect(json.result.structuredContent).toEqual({ id: 7, subject: "Printer" });
      expect(JSON.parse(json.result.content[0].text)).toEqual({ id: 7, subject: "Printer" });
      expect(json.result).not.toHaveProperty("ttlMs");
    });

    it("does not count server/discover or the list methods", async () => {
      const limiter = { limit: vi.fn().mockResolvedValue({ success: false }) };

      for (const method of ["server/discover", "tools/list", "resources/list", "resources/templates/list"]) {
        const response = await new McpApiHandler().fetch(
          post(createRequest(method), createMCPHeaders(method)),
          { ...env, TOOL_CALL_LIMITER: limiter },
          testCtx as any
        );
        expect(response.status).toBe(200);
      }
      expect(limiter.limit).not.toHaveBeenCalled();
    });

    it("is bound from wrangler.jsonc", () => {
      expect(typeof env.TOOL_CALL_LIMITER?.limit).toBe("function");
    });
  });
});
