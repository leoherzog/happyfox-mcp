import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { env, exports as workerExports } from "cloudflare:workers";
import { getOAuthApi, type ClientInfo } from "@cloudflare/workers-oauth-provider";
import { fetchMock } from "../helpers/fetch-mock";
import { createRequest, createMCPHeaders } from "../helpers/json-rpc";
import { resetFetchMock, mockHappyFoxGet, sentHappyFoxRequests } from "../helpers/fetch-mock-helpers";
import { CredentialStore } from "../../src/oauth/services/credential-store";

/**
 * Worker Integration Tests for OAuth-Protected MCP Server
 *
 * With the OAuth integration, the architecture is:
 * - /mcp -> OAuth-protected MCP API (requires Bearer token)
 * - /authorize -> Consent flow (GET shows form, POST processes credentials)
 * - /.well-known/* -> OAuth metadata endpoints
 * - /oauth/token -> Token exchange endpoint (handled by OAuthProvider)
 *
 * MCP functionality tests require OAuth tokens which are complex to mock.
 * These tests focus on non-OAuth endpoints and basic routing.
 */

describe("Worker Fetch Handler - OAuth MCP Server", () => {
  beforeAll(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
  });

  afterEach(() => {
    fetchMock.assertNoPendingInterceptors();
  });

  describe("Well-Known Endpoints", () => {
    it("returns OAuth authorization server metadata", async () => {
      const response = await workerExports.default.fetch("https://worker.test/.well-known/oauth-authorization-server", {
        method: "GET"
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json");

      const body = await response.json() as Record<string, unknown>;
      expect(body.issuer).toBe("https://worker.test");
      expect(body.authorization_endpoint).toBe("https://worker.test/authorize");
      expect(body.token_endpoint).toBe("https://worker.test/oauth/token");
      expect(body.response_types_supported).toContain("code");
      expect(body.code_challenge_methods_supported).toEqual(["S256"]);
      // RFC 9207: every authorization response, errors included, carries iss.
      expect(body.authorization_response_iss_parameter_supported).toBe(true);
      // Clients identify by metadata-document URL; there is no dynamic registration.
      expect(body.client_id_metadata_document_supported).toBe(true);
      expect(body).not.toHaveProperty("registration_endpoint");
    });

    it("returns OAuth protected resource metadata", async () => {
      const response = await workerExports.default.fetch("https://worker.test/.well-known/oauth-protected-resource/mcp", {
        method: "GET"
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json");

      const body = await response.json() as Record<string, unknown>;
      expect(body.resource).toBe("https://worker.test/mcp");
      expect(body.authorization_servers).toBeDefined();
      expect(body.scopes_supported).toEqual(["happyfox:read", "happyfox:write", "happyfox:admin"]);
    });

    it("binds each origin to its own /mcp resource", async () => {
      const response = await workerExports.default.fetch("http://localhost:8787/.well-known/oauth-protected-resource/mcp");

      expect(response.status).toBe(200);
      expect((await response.json() as Record<string, unknown>).resource).toBe("http://localhost:8787/mcp");
    });

    it("serves protected resource metadata only at the resource's path", async () => {
      const response = await workerExports.default.fetch("https://worker.test/.well-known/oauth-protected-resource");

      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    });
  });

  describe("Authorization Endpoint (Consent Flow)", () => {
    // The library rejects these before handleAuthorize validates anything. Once it has validated
    // the redirect_uri it redirects back to the client; before that, the handler turns its
    // AuthorizationError or CimdFetchError into a 400 page, never the generic 500.
    let clientId: string;

    beforeAll(async () => {
      clientId = await registerClient();
    });

    it("redirects a public client without PKCE back with invalid_request (handled by OAuth library)", async () => {
      const response = await authorize({ client_id: clientId, response_type: "code" });

      expect(errorRedirect(response, "invalid_request").get("code")).toBeNull();
    });

    it("redirects an unsupported response type back with unsupported_response_type (handled by OAuth library)", async () => {
      const response = await authorize({
        client_id: clientId, response_type: "token", code_challenge: CODE_CHALLENGE, code_challenge_method: "S256",
      });

      errorRedirect(response, "unsupported_response_type");
    });

    it("answers 400 when a client's metadata document cannot be loaded", async () => {
      // A CIMD client_id while outbound fetches are refused, so the lookup throws CimdFetchError.
      const response = await authorize({
        client_id: "https://example.com/.well-known/oauth-client-metadata",
        redirect_uri: "https://example.com/callback",
        response_type: "code", code_challenge: CODE_CHALLENGE, code_challenge_method: "S256",
      });

      expect(response.status).toBe(400);
      expect(await response.text()).toContain("The client metadata document could not be loaded.");
    });
  });

  describe("Default Handler Routing", () => {
    it("returns 404 for unknown paths", async () => {
      const response = await workerExports.default.fetch("https://worker.test/unknown-path", {
        method: "GET"
      });

      expect(response.status).toBe(404);
    });

    it("marks unknown paths as non-cacheable", async () => {
      const response = await workerExports.default.fetch("https://worker.test/unknown-path", {
        method: "GET"
      });

      expect(response.headers.get("Cache-Control")).toBe("no-store");
    });
  });

  describe("Home Page", () => {
    it("serves the home page at the root path", async () => {
      const response = await workerExports.default.fetch("https://worker.test/", {
        method: "GET"
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");

      const html = await response.text();
      expect(html).toContain("<title>HappyFox MCP Adapter</title>");
      // Shows the client-facing MCP endpoint for this deployment
      expect(html).toContain("https://worker.test/mcp");
      expect(html).toContain("happyfox:read");
    });

    it("allows the home page to be cached at the edge", async () => {
      const response = await workerExports.default.fetch("https://worker.test/", {
        method: "GET"
      });

      expect(response.headers.get("Cache-Control")).toContain("public");
      expect(response.headers.get("Cache-Control")).toContain("max-age=3600");
    });

    it("rejects non-read methods on the home page", async () => {
      const response = await workerExports.default.fetch("https://worker.test/", {
        method: "POST"
      });

      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET, HEAD");
    });
  });

  describe("MCP Endpoint (OAuth Protected)", () => {
    // Note: These tests verify OAuth protection is active.
    // Full MCP testing requires valid OAuth tokens.

    it("requires authentication for /mcp endpoint", async () => {
      const response = await workerExports.default.fetch("https://worker.test/mcp", {
        method: "POST",
        headers: createMCPHeaders("server/discover"),
        body: JSON.stringify(createRequest("server/discover"))
      });

      // OAuth provider should reject unauthenticated requests
      expect(response.status).toBe(401);
      const challenge = response.headers.get("WWW-Authenticate");
      // Where a client discovers the authorization server (RFC 9728 §5.1).
      expect(challenge).toContain('resource_metadata="https://worker.test/.well-known/oauth-protected-resource/mcp"');
      // The same scope the handler's own invalid_token challenges name.
      expect(challenge).toContain('scope="happyfox:read happyfox:write happyfox:admin"');
      // Never cacheable - responses are per-user
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    });

    it("rejects GET requests to /mcp", async () => {
      const response = await workerExports.default.fetch("https://worker.test/mcp", {
        method: "GET",
        headers: { "Authorization": "Bearer invalid-token" }
      });

      // 401 from the OAuth provider (it runs first) or 405 from the transport.
      expect([401, 405]).toContain(response.status);
    });

    it("rejects DELETE requests to /mcp (there is no session to terminate)", async () => {
      const response = await workerExports.default.fetch("https://worker.test/mcp", {
        method: "DELETE",
        headers: { "Authorization": "Bearer invalid-token" }
      });

      expect([401, 405]).toContain(response.status);
    });
  });

  // The Worker checks Origin on /mcp before the OAuth provider, which would otherwise answer a
  // preflight with a permissive 204 and an unauthenticated request with 401 first.
  describe("Origin Validation on /mcp", () => {
    const EVIL = "https://evil.example";

    const post = (headers: Record<string, string> = {}): RequestInit => ({
      method: "POST",
      headers: { ...createMCPHeaders("server/discover"), ...headers, Origin: EVIL },
      body: JSON.stringify(createRequest("server/discover")),
    });

    it.each<[string, RequestInit]>([
      ["OPTIONS", { method: "OPTIONS", headers: { Origin: EVIL } }],
      ["POST without a token", post()],
      ["POST with an invalid token", post({ Authorization: "Bearer invalid-token" })],
      ["GET", { method: "GET", headers: { Origin: EVIL } }],
    ])("answers %s from a disallowed Origin with 403", async (_label, init) => {
      const response = await workerExports.default.fetch("https://worker.test/mcp", init);

      expect(response.status).toBe(403);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      // Not the provider's response, which would reflect the Origin.
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    });

    it("guards the paths under /mcp the provider also routes to the handler", async () => {
      const response = await workerExports.default.fetch("https://worker.test/mcp/anything", {
        method: "OPTIONS",
        headers: { Origin: EVIL },
      });

      expect(response.status).toBe(403);
    });

    it("answers a preflight from an allowed Origin with this server's CORS policy", async () => {
      const response = await workerExports.default.fetch("https://worker.test/mcp", {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:3000",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization, content-type, mcp-method, x-trace-id",
        },
      });

      expect(response.status).toBe(204);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
      expect(response.headers.get("Access-Control-Allow-Methods")).toBe("POST, OPTIONS");
      const allowHeaders = response.headers.get("Access-Control-Allow-Headers") ?? "";
      for (const name of ["Authorization", "Content-Type", "Accept", "MCP-Protocol-Version", "Mcp-Method", "Mcp-Name", "x-trace-id"]) {
        expect(allowHeaders).toContain(name);
      }
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    });

    it("answers a preflight without an Origin", async () => {
      const response = await workerExports.default.fetch("https://worker.test/mcp", { method: "OPTIONS" });

      expect(response.status).toBe(204);
    });

    it("lets a request from an allowed Origin reach the provider's 401", async () => {
      const response = await workerExports.default.fetch("https://worker.test/mcp", {
        method: "POST",
        headers: { ...createMCPHeaders("server/discover"), Origin: "http://localhost:3000" },
        body: JSON.stringify(createRequest("server/discover")),
      });

      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toContain("Bearer");
      expect(response.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
    });

    it("leaves other paths to the provider, whatever the Origin", async () => {
      const response = await workerExports.default.fetch("https://worker.test/.well-known/oauth-authorization-server", {
        method: "GET",
        headers: { Origin: EVIL },
      });

      expect(response.status).toBe(200);
    });

    it("allows requests without Origin header (same-origin)", async () => {
      const response = await workerExports.default.fetch("https://worker.test/.well-known/oauth-authorization-server", {
        method: "GET"
      });

      expect(response.status).toBe(200);
    });
  });
});

const REDIRECT_URI = "https://client.example/callback";
const STAFF_EMAIL = "george@happyfox-test.com";
/** A valid S256 challenge, for requests that never reach the token exchange. */
const CODE_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

/** GET /authorize with REDIRECT_URI and state-1 unless overridden, without following a redirect. */
function authorize(params: Record<string, string>): Promise<Response> {
  return workerExports.default.fetch(`https://worker.test/authorize?${new URLSearchParams({
    redirect_uri: REDIRECT_URI,
    state: "state-1",
    ...params,
  })}`, { redirect: "manual" });
}

/** Asserts a 302 back to REDIRECT_URI with `error`, state-1 and this issuer (RFC 9207); returns its query. */
function errorRedirect(response: Response, error: string): URLSearchParams {
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("Location")!);
  expect(location.origin + location.pathname).toBe(REDIRECT_URI);
  expect(location.searchParams.get("error")).toBe(error);
  expect(location.searchParams.get("state")).toBe("state-1");
  expect(location.searchParams.get("iss")).toBe("https://worker.test");
  return location.searchParams;
}

/** A GET /staff/ record shaped like the Docs/360 §2 example. */
function staffRecord(overrides: Record<string, unknown> = {}) {
  return {
    name: "George - Admin",
    is_account_admin: false,
    email: STAFF_EMAIL,
    role: { name: "Administrator", id: 1 },
    active: true,
    id: 14,
    categories: [3, 4],
    permissions: ["move_tickets", "manage_assets"],
    ...overrides,
  };
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function registerClient(overrides: Partial<ClientInfo> = {}): Promise<string> {
  const helpers = getOAuthApi({
    apiRoute: "/mcp",
    apiHandler: { fetch: async () => new Response(null) },
    defaultHandler: { fetch: async () => new Response(null) },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    resourceMetadata: { resource: "https://worker.test/mcp" },
  }, env);
  const client = await helpers.createClient({
    redirectUris: [REDIRECT_URI],
    clientName: "Test Client",
    tokenEndpointAuthMethod: "none",
    ...overrides,
  });
  return client.clientId;
}

interface Consent {
  url: string;
  csrf: string;
  verifier: string;
  html: string;
}

/**
 * GET /authorize with an S256 challenge, plus any `extra` parameters; returns the consent URL, its
 * CSRF token and the page.
 */
async function openConsent(clientId: string, scope = "happyfox:read", extra: Record<string, string> = {}): Promise<Consent> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const url = `https://worker.test/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope,
    state: "state-1",
    ...extra,
  })}`;

  const response = await workerExports.default.fetch(url);
  expect(response.status).toBe(200);
  const csrf = /csrf_token=([^;]+)/.exec(response.headers.get("Set-Cookie") ?? "")?.[1];
  expect(csrf).toBeDefined();
  return { url, csrf: csrf!, verifier, html: await response.text() };
}

async function submitConsent(consent: Consent, fields: Record<string, string> = {}): Promise<Response> {
  const form = new URLSearchParams({
    csrf_token: consent.csrf,
    account_name: "testaccount",
    api_key: "test-api-key",
    auth_code: "test-auth-code",
    email: STAFF_EMAIL,
    region: "us",
    ...fields,
  });
  return workerExports.default.fetch(consent.url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `csrf_token=${consent.csrf}` },
    body: form,
    // The entrypoint fetch follows redirects like a service binding; the 302 to the client is the result.
    redirect: "manual",
  });
}

async function tokenRequest(fields: Record<string, string>): Promise<Response> {
  return workerExports.default.fetch("https://worker.test/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

interface Tokens {
  access_token: string;
  refresh_token: string;
}

/** Complete consent (GET /staff/ answered by `staff`) and exchange the code for tokens. */
async function connect(clientId: string, fields: Record<string, string> = {}, origin = "https://testaccount.happyfox.com"): Promise<Tokens> {
  const consent = await openConsent(clientId);
  fetchMock.get(origin)
    .intercept({ path: "/api/1.1/json/staff/", method: "GET" })
    .reply(200, JSON.stringify([staffRecord()]), { headers: { "Content-Type": "application/json" } });

  const approved = await submitConsent(consent, fields);
  expect(approved.status).toBe(302);
  const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;

  const exchanged = await tokenRequest({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: consent.verifier,
  });
  expect(exchanged.status).toBe(200);
  return await exchanged.json() as Tokens;
}

/** The KV credential record id: the grant's userId, the first segment of every token. */
function tokenIdOf(tokens: Tokens): string {
  return tokens.access_token.split(":")[0];
}

async function discover(accessToken: string): Promise<Response> {
  return workerExports.default.fetch("https://worker.test/mcp", {
    method: "POST",
    headers: { ...createMCPHeaders("server/discover"), Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify(createRequest("server/discover")),
  });
}

describe("Consent POST", () => {
  let clientId: string;
  const store = new CredentialStore(env.OAUTH_KV, env.CREDENTIAL_ENCRYPTION_KEY);

  beforeAll(async () => {
    clientId = await registerClient();
  });

  beforeEach(() => {
    resetFetchMock();
  });

  it.each(["us/../eu", "../eu/victim/staff#", "EU", "net"])(
    "rejects the region %j with a consent error and no HappyFox call",
    async (region) => {
      const response = await submitConsent(await openConsent(clientId), { region });

      expect(response.status).toBe(400);
      expect(await response.text()).toContain("Choose the US or EU region.");
      expect(sentHappyFoxRequests()).toHaveLength(0);
    }
  );

  it.each(["https://support.example.com", "support.example.com:8443", "support.example.com/api", "user@support.example.com", "10.0.0.1", "api.localhost"])(
    "rejects the custom domain %j with a consent error and no HappyFox call",
    async (apiHost) => {
      const response = await submitConsent(await openConsent(clientId), { api_host: apiHost });

      expect(response.status).toBe(400);
      expect(await response.text()).toContain("Enter the custom domain as a host name only");
      expect(sentHappyFoxRequests()).toHaveLength(0);
    }
  );

  it("sets the CSRF cookie for the whole origin, so /api/validate-staff receives it", async () => {
    const response = await workerExports.default.fetch((await openConsent(clientId)).url);
    await response.text();

    expect(response.headers.get("Set-Cookie")).toContain("; Path=/;");
  });

  it("keeps the CSRF token in a re-rendered form, so the next submit succeeds", async () => {
    const consent = await openConsent(clientId);

    const failed = await submitConsent(consent, { region: "EU" });
    expect(failed.status).toBe(400);
    expect(await failed.text()).toContain(`<input type="hidden" name="csrf_token" value="${consent.csrf}">`);

    mockHappyFoxGet("/staff/", [staffRecord()]);
    expect((await submitConsent(consent)).status).toBe(302);
  });

  it("redirects to the client with the code, its state and iss", async () => {
    const consent = await openConsent(clientId);
    mockHappyFoxGet("/staff/", [staffRecord()]);

    const response = await submitConsent(consent);

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe(REDIRECT_URI);
    expect(location.searchParams.get("code")).toBeTruthy();
    expect(location.searchParams.get("state")).toBe("state-1");
    expect(location.searchParams.get("iss")).toBe("https://worker.test");
  });

  it("rejects an agent whose staff record is inactive", async () => {
    const consent = await openConsent(clientId);
    mockHappyFoxGet("/staff/", [staffRecord({ active: false })]);

    const response = await submitConsent(consent);

    expect(response.status).toBe(400);
    expect(await response.text()).toContain(`Staff member ${STAFF_EMAIL} is inactive`);
  });

  it("stores the subdomain account without an apiHost", async () => {
    const tokens = await connect(clientId);

    const stored = await store.retrieve(tokenIdOf(tokens));
    expect(stored).toMatchObject({ accountName: "testaccount", region: "us", staffId: 14, staffEmail: STAFF_EMAIL });
    expect(stored).not.toHaveProperty("apiHost");
  });

  it("validates against and stores a custom domain, normalized to lowercase", async () => {
    const tokens = await connect(clientId, { api_host: " Support.Example.com " }, "https://support.example.com");

    expect((await store.retrieve(tokenIdOf(tokens)))?.apiHost).toBe("support.example.com");
    expect(sentHappyFoxRequests()[0].url.toString()).toBe("https://support.example.com/api/1.1/json/staff/");
  });

  it("serves /mcp with a stored credential that has no apiHost", async () => {
    const tokens = await connect(clientId);
    const response = await discover(tokens.access_token);

    expect(response.status).toBe(200);
  });

  it("answers 401 invalid_token when a stored credential carries a crafted region", async () => {
    const tokens = await connect(clientId);
    const tokenId = tokenIdOf(tokens);
    const stored = (await store.retrieve(tokenId))!;
    await store.store(tokenId, { ...stored, region: "../eu/victim/staff#" as any });

    const response = await discover(tokens.access_token);

    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate");
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('scope="happyfox:read happyfox:write happyfox:admin"');
  });
});

describe("Consent page", () => {
  let clientId: string;

  beforeAll(async () => {
    // A logo and a home page of the client's choosing, neither of which the page may show.
    clientId = await registerClient({ logoUri: "https://logo.example/logo.png", clientUri: "https://home.example" });
  });

  beforeEach(() => {
    resetFetchMock();
  });

  it("shows where the code goes, and neither the client's logo nor its client_uri", async () => {
    const { html } = await openConsent(clientId);

    expect(html).toContain("<strong>Test Client</strong>");
    expect(html).toContain("Access will be sent to <strong>client.example</strong>.");
    expect(html).not.toContain("logo.example");
    expect(html).not.toContain("home.example");
    expect(html).not.toContain('class="loopback-warning"');
  });

  it("names the client_id host of a client identified by a metadata document", async () => {
    const cimdClientId = "https://app.example/oauth/client.json";
    fetchMock.get("https://app.example")
      .intercept({ path: "/oauth/client.json", method: "GET" })
      .reply(200, JSON.stringify({
        client_id: cimdClientId,
        client_name: "Example App",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
      }), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" } });

    const response = await authorize({
      client_id: cimdClientId, response_type: "code", code_challenge: CODE_CHALLENGE, code_challenge_method: "S256",
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(/<strong>Example App<\/strong> \(app\.example\)\s+is requesting access/);
  });

  it("keeps showing where the code goes when the form is re-rendered with an error", async () => {
    const response = await submitConsent(await openConsent(clientId), { region: "EU" });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Access will be sent to <strong>client.example</strong>.");
  });

  it("warns when the code goes to an app on this computer", async () => {
    const loopback = "http://127.0.0.1:33418/callback";
    const loopbackClient = await registerClient({ redirectUris: [loopback] });

    const response = await authorize({
      client_id: loopbackClient, redirect_uri: loopback,
      response_type: "code", code_challenge: CODE_CHALLENGE, code_challenge_method: "S256",
    });

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Access will be sent to <strong>127.0.0.1</strong>.");
    expect(html).toContain('class="loopback-warning"');
  });

  /** Asserts an HTML page with `status` that no other site may frame. */
  async function expectUnframeable(response: Response, status: number): Promise<string> {
    expect(response.status).toBe(status);
    expect(response.headers.get("Content-Type")).toBe("text/html");
    expect(response.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    return response.text();
  }

  // OAuth 2.1 §7.10: authorization servers MUST prevent clickjacking.
  it.each<[string, (consent: Consent) => Promise<Response>, number]>([
    ["the consent page", (consent) => workerExports.default.fetch(consent.url), 200],
    ["the form re-rendered with an error", (consent) => submitConsent(consent, { region: "EU" }), 400],
    ["a failed CSRF check", (consent) => submitConsent(consent, { csrf_token: "forged" }), 400],
    ["a request it cannot send back to the client", () => authorize({
      client_id: "no-such-client", response_type: "code", code_challenge: CODE_CHALLENGE, code_challenge_method: "S256",
    }), 400],
    // Outbound fetches are refused, so the metadata lookup throws CimdFetchError.
    ["a client whose metadata document cannot be loaded", () => authorize({
      client_id: "https://example.com/.well-known/oauth-client-metadata", redirect_uri: "https://example.com/callback",
      response_type: "code", code_challenge: CODE_CHALLENGE, code_challenge_method: "S256",
    }), 400],
  ])("forbids framing %s", async (_label, send, status) => {
    await expectUnframeable(await send(await openConsent(clientId)), status);
  });

  it("forbids framing the 500 page", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // A POST that is not a form makes request.formData() throw, which only the generic catch handles.
    const { url } = await openConsent(clientId);
    const response = await workerExports.default.fetch(url, { method: "POST", body: "not a form", redirect: "manual" });
    error.mockRestore();

    expect(await expectUnframeable(response, 500)).toContain("An unexpected error occurred.");
  });

  it("sends Deny back to the client as access_denied, without checking the empty fields", async () => {
    const response = await submitConsent(await openConsent(clientId), {
      account_name: "", api_key: "", auth_code: "", email: "", action: "deny",
    });

    expect(errorRedirect(response, "access_denied").get("code")).toBeNull();
    expect(sentHappyFoxRequests()).toHaveLength(0);
  });

  it("refuses Deny without the CSRF token", async () => {
    const response = await submitConsent(await openConsent(clientId), { csrf_token: "forged", action: "deny" });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("CSRF token validation failed.");
  });

  it("sends a request for only unknown scopes back as invalid_scope", async () => {
    const response = await authorize({
      client_id: clientId, response_type: "code", code_challenge: CODE_CHALLENGE, code_challenge_method: "S256", scope: "foo:bar",
    });

    errorRedirect(response, "invalid_scope");
  });

  it("sends a confidential client without PKCE back as invalid_request", async () => {
    // The library requires PKCE of public clients only; this server requires it of every client.
    const confidential = await registerClient({ tokenEndpointAuthMethod: "client_secret_basic" });

    const response = await authorize({ client_id: confidential, response_type: "code" });

    expect(errorRedirect(response, "invalid_request").get("error_description")).toBe("PKCE with S256 is required.");
  });
});

describe("Tokens are bound to the origin's /mcp resource", () => {
  let clientId: string;

  beforeAll(async () => {
    clientId = await registerClient();
  });

  beforeEach(() => {
    resetFetchMock();
  });

  it("refuses an authorization request for another resource without showing consent", async () => {
    const response = await workerExports.default.fetch(`https://worker.test/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: "https://other.example/mcp",
      state: "state-1",
    })}`, { redirect: "manual" });

    errorRedirect(response, "invalid_target");
  });

  it("answers 400, not 500, when the client_id is unknown", async () => {
    const response = await workerExports.default.fetch(`https://worker.test/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: "no-such-client",
      redirect_uri: REDIRECT_URI,
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    })}`, { redirect: "manual" });

    expect(response.status).toBe(400);
  });

  // RFC 8707: a conformant MCP client names the resource on both requests.
  it("accepts the origin's own /mcp as the resource on /authorize and /oauth/token", async () => {
    const resource = "https://worker.test/mcp";
    const consent = await openConsent(clientId, "happyfox:read", { resource });
    mockHappyFoxGet("/staff/", [staffRecord()]);

    const approved = await submitConsent(consent);
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get("Location")!).searchParams.get("code");
    expect(code).toBeTruthy();

    const exchanged = await tokenRequest({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: consent.verifier,
      resource,
    });
    expect(exchanged.status).toBe(200);
    const tokens = await exchanged.json() as Tokens;
    expect((await discover(tokens.access_token)).status).toBe(200);
  });

  it("rejects a token presented on another origin", async () => {
    const tokens = await connect(clientId);
    expect((await discover(tokens.access_token)).status).toBe(200);

    const elsewhere = await workerExports.default.fetch("http://localhost:8787/mcp", {
      method: "POST",
      headers: { ...createMCPHeaders("server/discover"), Authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify(createRequest("server/discover")),
    });
    expect(elsewhere.status).toBe(401);
  });
});

describe("Token refresh re-checks the consenting agent", () => {
  let clientId: string;
  const store = new CredentialStore(env.OAUTH_KV, env.CREDENTIAL_ENCRYPTION_KEY);

  beforeAll(async () => {
    clientId = await registerClient();
  });

  beforeEach(() => {
    resetFetchMock();
  });

  function refresh(tokens: Tokens): Promise<Response> {
    return tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
  }

  it("issues new tokens while the agent is active", async () => {
    const tokens = await connect(clientId);
    mockHappyFoxGet("/staff/", [staffRecord()]);

    const response = await refresh(tokens);

    expect(response.status).toBe(200);
    const refreshed = await response.json() as Tokens;
    expect((await discover(refreshed.access_token)).status).toBe(200);
  });

  it("refuses the refresh with invalid_grant and cuts off live tokens once the agent is deactivated", async () => {
    const tokens = await connect(clientId);
    mockHappyFoxGet("/staff/", [staffRecord({ active: false })]);

    const response = await refresh(tokens);

    expect(response.status).toBe(400);
    const body = await response.json() as { error: string; error_description: string };
    expect(body.error).toBe("invalid_grant");
    expect(body.error_description).toContain("inactive");
    expect(await store.retrieve(tokenIdOf(tokens))).toBeNull();
    expect((await discover(tokens.access_token)).status).toBe(401);
  });

  it("keeps the connection when HappyFox cannot be reached", async () => {
    const tokens = await connect(clientId);
    mockHappyFoxGet("/staff/", { error: "Service Unavailable" }, 503);

    expect((await refresh(tokens)).status).toBe(200);
  });
});

describe("A HappyFox 401 during a request ends the grant", () => {
  let clientId: string;
  const store = new CredentialStore(env.OAUTH_KV, env.CREDENTIAL_ENCRYPTION_KEY);

  beforeAll(async () => {
    clientId = await registerClient();
  });

  beforeEach(() => {
    resetFetchMock();
  });

  it("answers 401 invalid_token, deletes the credentials and revokes the OAuth grant", async () => {
    const tokens = await connect(clientId);
    const tokenId = tokenIdOf(tokens);
    mockHappyFoxGet("/ticket/7/", { error: "Unauthorized" }, 401);
    const params = { name: "happyfox_get_ticket", arguments: { ticket_id: "7" } };

    const response = await workerExports.default.fetch("https://worker.test/mcp", {
      method: "POST",
      headers: { ...createMCPHeaders("tools/call", params), Authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify(createRequest("tools/call", params)),
    });

    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate");
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('scope="happyfox:read happyfox:write happyfox:admin"');
    expect(await store.retrieve(tokenId)).toBeNull();

    const helpers = getOAuthApi({
      apiRoute: "/mcp",
      apiHandler: { fetch: async () => new Response(null) },
      defaultHandler: { fetch: async () => new Response(null) },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      resourceMetadata: { resource: "https://worker.test/mcp" },
    }, env);
    expect((await helpers.listUserGrants(tokenId)).items).toEqual([]);

    const refreshed = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
    expect(refreshed.status).toBe(400);
    expect((await refreshed.json() as { error: string }).error).toBe("invalid_grant");
    expect(sentHappyFoxRequests().map(r => r.apiPath)).toEqual(["/staff/", "/ticket/7/"]);
  });
});

describe("/api/validate-staff", () => {
  const CSRF_HEADERS = { Cookie: "csrf_token=t0k3n", "X-CSRF-Token": "t0k3n" };

  beforeEach(() => {
    resetFetchMock();
  });

  function validate(body: Record<string, unknown>, headers: Record<string, string> = CSRF_HEADERS): Promise<Response> {
    return workerExports.default.fetch("https://worker.test/api/validate-staff", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        accountName: "testaccount",
        apiKey: "test-api-key",
        authCode: "test-auth-code",
        email: STAFF_EMAIL,
        ...body,
      }),
    });
  }

  it.each([
    ["no token", {}],
    ["no cookie", { "X-CSRF-Token": "t0k3n" }],
    ["no header", { Cookie: "csrf_token=t0k3n" }],
    ["a mismatched token", { Cookie: "csrf_token=t0k3n", "X-CSRF-Token": "other" }],
    ["a cookie of another name", { Cookie: "xcsrf_token=t0k3n", "X-CSRF-Token": "t0k3n" }]
  ])("answers 403 with %s and calls no host", async (_label, headers) => {
    const response = await validate({ apiHost: "support.example.com" }, headers);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ valid: false, error: "Reload the consent page and try again." });
    expect(fetchMock.requests()).toHaveLength(0);
  });

  it.each(["us/../eu", "../eu/victim/staff#", "EU"])("rejects the region %j", async (region) => {
    const response = await validate({ region });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ valid: false, error: "Invalid region" });
    expect(sentHappyFoxRequests()).toHaveLength(0);
  });

  it("rejects an invalid custom domain", async () => {
    const response = await validate({ apiHost: "https://support.example.com/" });

    expect(response.status).toBe(400);
    expect(sentHappyFoxRequests()).toHaveLength(0);
  });

  it("warns when a requested scope exposes tools the agent's role cannot use", async () => {
    mockHappyFoxGet("/staff/", [staffRecord({ permissions: ["move_tickets"] })]);

    const response = await validate({ scopes: ["happyfox:read", "happyfox:admin"] });
    const body = await response.json() as { valid: boolean; warnings: string[] };

    expect(body.valid).toBe(true);
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain("Manage Assets");
  });

  it("does not warn when the role has the permissions", async () => {
    mockHappyFoxGet("/staff/", [staffRecord()]);

    const body = await (await validate({ scopes: ["happyfox:admin"] })).json() as { warnings: string[] };

    expect(body.warnings).toEqual([]);
  });

  it("checks the staff list on the custom domain", async () => {
    fetchMock.get("https://support.example.com")
      .intercept({ path: "/api/1.1/json/staff/", method: "GET" })
      .reply(200, JSON.stringify([staffRecord()]), { headers: { "Content-Type": "application/json" } });

    const body = await (await validate({ apiHost: "support.example.com" })).json() as { valid: boolean };

    expect(body.valid).toBe(true);
    expect(sentHappyFoxRequests()[0].url.origin).toBe("https://support.example.com");
  });

  it("does not echo a custom domain's error body", async () => {
    fetchMock.get("https://target.example.org")
      .intercept({ path: "/api/1.1/json/staff/", method: "GET" })
      .reply(400, "upstream page text", { headers: { "Content-Type": "text/plain" } });

    const response = await validate({ apiHost: "target.example.org" });

    expect(await response.json()).toEqual({
      valid: false,
      error: "The custom domain did not answer like a HappyFox account (HTTP 400).",
      warnings: [],
    });
  });

  it("sends exactly one request when the custom domain fails in transport", async () => {
    fetchMock.get("https://target.example.org")
      .intercept({ path: "/api/1.1/json/staff/", method: "GET" })
      .replyWithError(Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }));

    const response = await validate({ apiHost: "target.example.org" });

    expect((await response.json() as { error: string }).error).toBe("The custom domain could not be reached.");
    expect(fetchMock.requests()).toHaveLength(1);
  });
});
