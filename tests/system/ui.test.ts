// The web UI at / : static files, security headers, and the same calls the page makes from a browser.
import { describe, expect, it } from "vitest";
import { BASE, jsonrpc, keys, MCP_HEADERS, post, stackUp } from "./helpers.js";

const up = await stackUp();
describe.skipIf(!up)("web UI", () => {
  it("serves the page without a key, with a strict CSP", async () => {
    const r = await fetch(`${BASE}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/text\/html/);
    const csp = r.headers.get("content-security-policy") ?? "";
    for (const d of ["default-src 'self'", "script-src 'self'", "frame-ancestors 'none'"]) expect(csp).toContain(d);
    expect(csp).not.toContain("unsafe-inline");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await r.text();
    expect(html).toContain('<script src="/app.js" defer></script>');
    expect(html).not.toMatch(/<script>(?!<\/script>)/); // no inline scripts
  });

  it("serves its script and stylesheet", async () => {
    for (const [path, type] of [["/app.js", /javascript/], ["/styles.css", /text\/css/]] as const) {
      const r = await fetch(`${BASE}${path}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toMatch(type);
    }
  });

  it("doesn't expose anything outside the public folder", async () => {
    for (const path of ["/../.env", "/%2e%2e/.env", "/.env", "/package.json", "/src/config.ts"]) {
      const r = await fetch(`${BASE}${path}`);
      expect(r.status, path).not.toBe(200);
    }
  });

  it("the browser-style MCP call (same-origin Origin header) works with a key", async () => {
    const r = await post("/mcp", jsonrpc("tools/call", { name: "list_sources", arguments: {} }),
      { ...MCP_HEADERS, "x-api-key": keys.general, origin: BASE });
    expect(r.status).toBe(200);
    expect(r.json.result.structuredContent.documents).toHaveLength(5);
  });

  it("the page's calls still need a key", async () => {
    const r = await post("/mcp", jsonrpc("tools/call", { name: "list_sources", arguments: {} }), { ...MCP_HEADERS, origin: BASE });
    expect(r.status).toBe(401);
  });
});
