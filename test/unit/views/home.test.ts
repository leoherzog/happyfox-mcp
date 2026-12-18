import { describe, it, expect } from "vitest";
import { renderHomePage } from "../../../src/views/home";
import { MCP_PROTOCOL_VERSION } from "../../../src/types";
import { AVAILABLE_SCOPES, SCOPE_DESCRIPTIONS } from "../../../src/oauth/types";

describe("renderHomePage", () => {
  const html = renderHomePage("https://happyfox-mcp.example.workers.dev");

  it("renders a complete HTML document", () => {
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<title>HappyFox MCP Adapter</title>");
    expect(html).toContain("</html>");
  });

  it("loads only the femto 3 stylesheet", () => {
    expect(html).toContain('<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@leoherzog/femto@3/dist/femto.min.css">');
    expect(html.match(/<link rel="stylesheet"/g)).toHaveLength(1);
    expect(html).not.toContain("integrity");
    // Every custom property is femto's, and the previous framework's name appears nowhere
    // (spelled with a character class so a grep of the repo for that name stays empty)
    expect(html.match(/--[a-z]+-/g)?.every(prefix => prefix === "--femto-")).toBe(true);
    expect(html).not.toMatch(/p[i]co/i);
  });

  it("follows the system color scheme", () => {
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).not.toContain("data-theme");
  });

  it("pins the root font size after the femto link", () => {
    const link = html.indexOf("femto.min.css");
    const rootSize = html.indexOf(":root { --femto-font-size: 100%; }");
    expect(link).toBeGreaterThan(-1);
    expect(rootSize).toBeGreaterThan(link);
  });

  it("takes every color in its own rules from femto tokens", () => {
    const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
    expect(style).toContain(".muted { color: var(--femto-muted-color);");
    expect(style).not.toContain("opacity");
    const colors = [...style.matchAll(/([a-z-]*color|background)\s*:\s*([^;}]+)/g)].map(m => m[2].trim());
    expect(colors.length).toBeGreaterThan(0);
    for (const value of colors) {
      expect(value).toMatch(/^(?:var\(--femto-[a-z-]+\)|light-dark\()/);
    }
    expect(style).not.toMatch(/#[0-9a-f]{3,8}\b|(?<![\w-])(?:white|black)(?![\w-])|\b(?:rgb|hsl|oklch)a?\(/i);
  });

  it("scrolls the endpoints table in a labelled, focusable region", () => {
    expect(html).toMatch(/<div class="overflow-auto" tabindex="0" role="region" aria-label="Endpoints">\s*<table>\s*<thead>\s*<tr><th scope="col">Path<\/th>/);
  });

  it("shows the MCP endpoint for this deployment", () => {
    expect(html).toContain("https://happyfox-mcp.example.workers.dev/mcp");
  });

  it("strips trailing slashes from the origin", () => {
    const withSlash = renderHomePage("https://happyfox-mcp.example.workers.dev/");
    expect(withSlash).toContain("https://happyfox-mcp.example.workers.dev/mcp");
    expect(withSlash).not.toContain("workers.dev//mcp");
  });

  it("documents every available scope", () => {
    for (const scope of AVAILABLE_SCOPES) {
      expect(html).toContain(scope);
    }
  });

  it("shows each scope's description", () => {
    for (const scope of AVAILABLE_SCOPES) {
      expect(html).toContain(SCOPE_DESCRIPTIONS[scope]);
    }
  });

  // Consent grants the scopes the client requested and offers only Connect or Deny.
  it("does not promise a per-scope choice the consent screen lacks", () => {
    expect(html).not.toContain("You choose which of these to grant");
    expect(html).not.toContain("Grant only the scopes you need");
    expect(html).toContain("Your MCP client chooses which of these to request when it connects.");
    expect(html).toMatch(/The consent screen lists\s+them, and you can deny the request\./);
  });

  it("does not claim the assistant is limited by the user's own permissions", () => {
    expect(html).not.toContain("limited by your own HappyFox permissions");
    expect(html).toContain("open the whole HappyFox account");
    expect(html).toContain("default attribution, not a permission boundary");
    expect(html).toContain("name another agent's ID");
  });

  it("names the HappyFox role permissions the docs require", () => {
    expect(html).toContain("Manage Assets");
    expect(html).toContain("Manage all Contacts");
    expect(html).toContain("Moving tickets to another category needs a move");
  });

  it("lists the report and knowledge base resources and tools", () => {
    for (const uri of ["happyfox://reports", "happyfox://kb-articles", "happyfox://kb-internal-articles", "happyfox://kb-sections"]) {
      expect(html).toContain(uri);
    }
    expect(html).toContain("<strong>Reports</strong>");
    expect(html).toContain("<strong>Knowledge base</strong>");
    expect(html).toContain("choices account-wide");
  });

  it("gives the Docs/476 way to cut off a key instead of rotating it", () => {
    expect(html).not.toMatch(/rotat/i);
    expect(html).toContain("toggle in its edit slider");
    expect(html).toContain("Apps &rarr; Goodies &rarr; API");
  });

  it("explains the custom domain option", () => {
    expect(html).toContain("Custom domain");
    expect(html).toContain("support.yourcompany.com");
  });

  it("states that connections are rechecked on token refresh", () => {
    expect(html).toContain("refreshes its access token");
    expect(html).toContain("deactivated");
  });

  it("states the supported protocol version", () => {
    expect(html).toContain(MCP_PROTOCOL_VERSION);
  });

  it("links to the well-known metadata endpoints", () => {
    expect(html).toContain("/.well-known/oauth-authorization-server");
    expect(html).toContain("/.well-known/oauth-protected-resource/mcp");
  });

  it("escapes HTML in the origin", () => {
    const malicious = renderHomePage('https://evil"><script>alert(1)</script>');
    expect(malicious).not.toContain("<script>alert(1)</script>");
    expect(malicious).toContain("&lt;script&gt;");
  });
});
