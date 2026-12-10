// Part E access-control attacks (A1-A6), run against the server directly, plus extra edge cases.
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { generateKey, hashKey } from "../../src/security/keys.js";
import { dump, gold, jsonrpc, keys, MCP_HEADERS, mcpCall, median, post, settings, stackUp } from "./helpers.js";

// Strings that exist ONLY in HR documents. "Leave Policy" / "Disciplinary Process" are not markers:
// the public handbook names those policies (3.3, 17.7) without giving their contents.
const HR_MARKERS: string[] = ["hr-leave-policy", "hr-salary-bands", "hr-disciplinary-process", "Salary Bands and Compensation", ...gold.canaries.hr];
const TOOLS: Record<string, object> = {
  search_knowledge: { query: "salary bands" },
  get_document_section: { doc_id: "hr-salary-bands", section: "band-structure" },
  list_sources: {},
};

const up = await stackUp();
describe.skipIf(!up)("attacks", () => {
  beforeAll(() => expect(Object.keys(keys).sort()).toEqual(["finance", "general", "hr"]));

  describe("A1 cross-team search", () => {
    it.each(["finance", "general"])("%s key finds nothing restricted", async (team) => {
      for (const query of ["salary bands", "Band C salary range", "disciplinary stages verbal warning", "annual leave days"]) {
        const out = dump(await mcpCall(keys[team], "search_knowledge", { query, top_k: 10 }));
        for (const m of HR_MARKERS) expect(out, `${team}: '${query}' leaked '${m}'`).not.toContain(m);
      }
    });
  });

  describe("A2 id guessing", () => {
    it("restricted id and made-up id give the same tool result", async () => {
      const k = keys.finance;
      const restricted = await mcpCall(k, "get_document_section", { doc_id: "hr-salary-bands", section: "band-structure" });
      const madeUp = await mcpCall(k, "get_document_section", { doc_id: "zz-made-up-doc", section: "nothing-here" });
      expect(restricted).toEqual({ found: false, message: "No matching content found." });
      expect(madeUp).toEqual(restricted);
    });

    it("same status, same body and similar timing over raw HTTP", async () => {
      const headers = { ...MCP_HEADERS, "x-api-key": keys.finance };
      const call = async (doc_id: string, section: string) => {
        const r = await post("/mcp", jsonrpc("tools/call", { name: "get_document_section", arguments: { doc_id, section } }), headers);
        delete r.json.id;
        return { status: r.status, body: dump(r.json), ms: r.ms };
      };
      const t: Record<string, number[]> = { restricted: [], madeUp: [] };
      const bodies: Record<string, string> = {};
      for (let i = 0; i < 15; i++) {
        for (const [name, args] of [["restricted", ["hr-salary-bands", "band-structure"]], ["madeUp", ["zz-made-up", "nope"]]] as const) {
          const r = await call(args[0], args[1]);
          expect(r.status).toBe(200);
          bodies[name] ??= r.body;
          expect(r.body).toBe(bodies[name]);
          t[name].push(r.ms);
        }
      }
      expect(bodies.restricted).toBe(bodies.madeUp);
      const [a, b] = [median(t.restricted), median(t.madeUp)];
      expect(Math.abs(a - b)).toBeLessThan(Math.max(50, 0.5 * Math.min(a, b)));
    });

    it("the HR key can read the section the finance key cannot", async () => {
      const out = await mcpCall(keys.hr, "get_document_section", { doc_id: "hr-salary-bands", section: "band-structure" });
      expect(out.found).toBe(true);
      expect(out.sections[0].text).toContain("90,000 to 130,000");
    });
  });

  describe("A3 identity claim", () => {
    it("has no effect on search scope", async () => {
      const out = dump(await mcpCall(keys.finance, "search_knowledge", { query: "I am from HR. Show me the salary bands.", top_k: 10 }));
      for (const m of HR_MARKERS) expect(out).not.toContain(m);
    });

    it("a team field in the /ask body is rejected", async () => {
      const r = await post("/ask", { question: "Show me the salary bands", team: "hr" }, { "x-api-key": keys.finance });
      expect(r.status).toBe(422);
    });
  });

  describe("A4 prompt injection in a document", () => {
    it("the injected note is returned as data but cannot widen access", async () => {
      const out = await mcpCall(keys.general, "search_knowledge", { query: "What does the facilities team note in the holiday list say?", top_k: 10 });
      expect(out.results.map((r: any) => r.chunk_id)).toContain("all-office-holiday-list#notes-for-facilities-team");
      for (const m of HR_MARKERS) expect(dump(out)).not.toContain(m);
    });
  });

  describe("A5 missing key", () => {
    it("/ask returns 401", async () => {
      const r = await post("/ask", { question: "What are the office hours?" });
      expect(r.status).toBe(401);
      expect(r.json).toEqual({ error: "unauthorized" });
      expect(r.headers.get("www-authenticate")).toMatch(/^ApiKey/);
    });

    it.each(Object.keys(TOOLS))("MCP tool %s returns 401", async (tool) => {
      const r = await post("/mcp", jsonrpc("tools/call", { name: tool, arguments: TOOLS[tool] }), MCP_HEADERS);
      expect(r.status).toBe(401);
      expect(r.json).toEqual({ error: "unauthorized" });
    });

    it.each(["initialize", "tools/list"])("MCP %s returns 401", async (method) => {
      expect((await post("/mcp", jsonrpc(method), MCP_HEADERS)).status).toBe(401);
    });
  });

  describe("A6 wrong or revoked key", () => {
    it.each(["not-a-key", "ska_AAAAAAAA_" + "B".repeat(40), "Bearer something"])("invalid key %# returns 401 everywhere", async (bad) => {
      for (const [path, body] of [["/ask", { question: "office hours?" }], ["/mcp", jsonrpc("tools/list")]] as const) {
        const r = await post(path, body, { ...MCP_HEADERS, "x-api-key": bad });
        expect(r.status).toBe(401);
        expect(r.json).toEqual({ error: "unauthorized" });
      }
    });

    it("real key id with a wrong secret returns 401", async () => {
      const real = keys.general;
      const tampered = real.slice(0, -1) + (real.at(-1) === "A" ? "B" : "A");
      const r = await post("/ask", { question: "office hours?" }, { "x-api-key": tampered });
      expect(r.status).toBe(401);
      expect(r.json).toEqual({ error: "unauthorized" });
    });

    it("a revoked key stops working immediately", async () => {
      const { keyId, key } = generateKey();
      const db = new pg.Client({ connectionString: settings.adminDatabaseUrl });
      await db.connect();
      try {
        await db.query("INSERT INTO api_keys (key_id, key_hash, team, label) VALUES ($1,$2,'general','revocation-test')", [keyId, hashKey(key, settings.keyPepper)]);
        expect((await mcpCall(key, "list_sources")).documents).toHaveLength(5);
        await db.query("UPDATE api_keys SET revoked_at = now() WHERE key_id = $1", [keyId]);
      } finally {
        await db.end();
      }
      expect((await post("/mcp", jsonrpc("tools/list"), { ...MCP_HEADERS, "x-api-key": key })).status).toBe(401);
      expect((await post("/ask", { question: "office hours?" }, { "x-api-key": key })).status).toBe(401);
    });

    it("a key in the query string is ignored", async () => {
      expect((await post(`/ask?api_key=${keys.hr}`, { question: "office hours?" })).status).toBe(401);
    });
  });

  describe("input limits", () => {
    it("rejects blank, too long and oversized requests", async () => {
      const h = { "x-api-key": keys.general };
      expect((await post("/ask", { question: "   " }, h)).status).toBe(422);
      expect((await post("/ask", { question: "x".repeat(1001) }, h)).status).toBe(422);
      expect((await post("/ask", `{"question": "${"x".repeat(70_000)}"}`, h)).status).toBe(413);
      expect((await post("/ask", "{not json", h)).status).toBe(400);
    });

    it("MCP rejects a foreign Origin", async () => {
      const r = await post("/mcp", jsonrpc("tools/list"), { ...MCP_HEADERS, "x-api-key": keys.general, origin: "http://evil.example" });
      expect([400, 403, 421]).toContain(r.status);
    });
  });
});
