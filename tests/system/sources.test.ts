// Part F checks and retrieval behaviour through the MCP tools.
import { describe, expect, it } from "vitest";
import { dump, keys, mcpCall, stackUp } from "./helpers.js";

const ALL = ["all-code-of-conduct", "all-it-security-handbook", "all-office-holiday-list", "all-incident-runbook", "all-employee-handbook"];
const FINANCE = ["finance-expense-policy", "finance-budget-approval", "finance-audit-checklist"];
const HR = ["hr-leave-policy", "hr-salary-bands", "hr-disciplinary-process"];

const up = await stackUp();
describe.skipIf(!up)("sources and retrieval", () => {
  it.each([["general", ALL], ["finance", [...ALL, ...FINANCE]], ["hr", [...ALL, ...HR]]])("list_sources for %s is exact", async (team, expected) => {
    const out = await mcpCall(keys[team as string], "list_sources");
    expect(out.documents.map((d: any) => d.doc_id).sort()).toEqual([...(expected as string[])].sort()); // exact, one Leave Policy
    if (team === "hr") expect(out.documents.find((d: any) => d.doc_id === "hr-leave-policy").version).toBe("2.0");
  });

  it("only the latest Leave Policy is searchable", async () => {
    const out = await mcpCall(keys.hr, "search_knowledge", { query: "How many days of annual leave do employees get?" });
    expect(out.results[0].chunk_id).toBe("hr-leave-policy#annual-leave");
    expect(out.results[0].text).toContain("24 days");
    expect(dump(out)).not.toContain("20 days");
    expect(dump(out)).not.toContain("(Old Version)");
  });

  it("get_document_section accepts section and chapter numbers", async () => {
    const one = await mcpCall(keys.general, "get_document_section", { doc_id: "all-employee-handbook", section: "5.3" });
    expect(one.sections).toHaveLength(1);
    expect(one.sections[0].text).toContain("20 working days");
    const chapter = await mcpCall(keys.general, "get_document_section", { doc_id: "all-employee-handbook", section: "5" });
    expect(chapter.sections.map((s: any) => s.section_id.split("-")[1])).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  });

  it("search results have the documented shape and honour top_k", async () => {
    const out = await mcpCall(keys.general, "search_knowledge", { query: "office hours", top_k: 3 });
    expect(out.results.length).toBeGreaterThanOrEqual(1);
    expect(out.results.length).toBeLessThanOrEqual(3);
    for (const k of ["chunk_id", "doc_id", "title", "version", "section_id", "section_title", "text", "score"]) expect(out.results[0]).toHaveProperty(k);
  });

  it("the primary section beats the FAQ duplicate", async () => {
    const out = await mcpCall(keys.general, "search_knowledge", { query: "What is the notice period for a confirmed people manager?" });
    expect(out.results[0].chunk_id).toBe("all-employee-handbook#3-6-notice-periods");
  });

  it("nonsense gets the generic not-found", async () => {
    expect(await mcpCall(keys.general, "search_knowledge", { query: "zxqv blorp frobnicate" })).toEqual({ results: [], message: "No matching content found." });
  });
});
