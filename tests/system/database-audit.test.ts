// Database-level guarantees (row-level security, least privilege) and the audit log.
import pg from "pg";
import { describe, expect, it } from "vitest";
import { gold, jsonrpc, keys, MCP_HEADERS, mcpCall, post, settings, stackUp } from "./helpers.js";

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
const asApp = <T>(fn: (c: pg.Client) => Promise<T>) => withClient(settings.databaseUrl, fn);
const asAdmin = <T>(fn: (c: pg.Client) => Promise<T>) => withClient(settings.adminDatabaseUrl, fn);

const up = await stackUp();
describe.skipIf(!up)("database and audit", () => {
  it("row-level security hides everything without a scope", async () => {
    await asApp(async (c) => {
      expect((await c.query("SELECT count(*)::int AS n FROM chunks")).rows[0].n).toBe(0);
      expect((await c.query("SELECT count(*)::int AS n FROM documents")).rows[0].n).toBe(0);
    });
  });

  it.each([["all", ["all"]], ["all,finance", ["all", "finance"]], ["all,hr", ["all", "hr"]]])("scope %s sees only its teams", async (scope, teams) => {
    await asApp(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('ska.allowed_teams', $1, true)", [scope]);
      const got = (await c.query("SELECT DISTINCT team FROM chunks")).rows.map((r) => r.team).sort();
      await c.query("COMMIT");
      expect(got).toEqual(teams);
    });
  });

  it.each([
    "SELECT * FROM audit_log LIMIT 1", "DELETE FROM audit_log", "UPDATE audit_log SET outcome='x'",
    "INSERT INTO chunks (chunk_id) VALUES ('x')", "UPDATE api_keys SET revoked_at = NULL", "DELETE FROM documents",
  ])("app role cannot: %s", async (stmt) => {
    await asApp(async (c) => {
      await expect(c.query(stmt)).rejects.toMatchObject({ code: "42501" }); // insufficient_privilege
    });
  });

  it("the superseded version has no chunks", async () => {
    await asAdmin(async (c) => {
      const versions = (await c.query("SELECT version, is_latest FROM documents WHERE doc_id='hr-leave-policy' ORDER BY version")).rows;
      expect(versions).toEqual([{ version: "1.0", is_latest: false }, { version: "2.0", is_latest: true }]);
      expect((await c.query("SELECT DISTINCT version FROM chunks WHERE doc_id='hr-leave-policy'")).rows).toEqual([{ version: "2.0" }]);
    });
  });

  it("the audit log holds no secrets or restricted text", async () => {
    // make sure each kind of row exists, whatever ran before
    await post("/mcp", jsonrpc("tools/list"), MCP_HEADERS); // unauthorized
    await mcpCall(keys.finance, "search_knowledge", { query: "meal allowance" }); // ok
    await mcpCall(keys.finance, "get_document_section", { doc_id: "hr-salary-bands", section: "band-structure" }); // not_found
    await mcpCall(keys.general, "list_sources");
    const rows = await asAdmin(async (c) =>
      (await c.query("SELECT team, tool, outcome, key_id, query, cited::text AS cited, detail::text AS detail FROM audit_log")).rows);
    expect(rows.length).toBeGreaterThan(0);
    const all = rows.map((r) => Object.values(r).join(" ")).join("\n");
    for (const key of Object.values(keys)) {
      expect(all).not.toContain(key);
      expect(all).not.toContain(key.split("_")[2]); // the secret half
    }
    expect(all).not.toMatch(/ska_[A-Za-z0-9]{8}_[A-Za-z0-9]{40}/);
    // Restricted content never appears in the columns the server fills in (queries are the caller's own words).
    const serverFilled = rows.map((r) => [r.team, r.tool, r.outcome, r.key_id, r.cited, r.detail].join(" ")).join("\n");
    for (const canary of [...gold.canaries.hr, ...gold.canaries.finance]) expect(serverFilled).not.toContain(canary);
    // middleware is mounted on /ask and /mcp; rejected calls must still be labelled with the right endpoint
    expect(rows.some((r) => r.outcome === "unauthorized" && r.tool === "mcp")).toBe(true);
    const outcomes = new Set(rows.map((r) => r.outcome));
    for (const o of ["unauthorized", "ok", "not_found"]) expect(outcomes).toContain(o);
    const tools = new Set(rows.map((r) => r.tool));
    for (const t of ["search_knowledge", "get_document_section", "list_sources"]) expect(tools).toContain(t);
  });
});
