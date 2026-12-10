import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chunkDocument, slugify, splitNumber } from "../../src/ingest/chunker.js";
import { DocumentError, parseDocument, parseFile } from "../../src/ingest/parse.js";
import { IngestError, planVersions } from "../../src/ingest/versioning.js";

const DOCS = "data/docs";
const BASE = "title: T\ndoc_id: t-doc\nteam: all\ndate: 2026-01-01\nversion: 1.0";
const doc = (meta: string, body = "# T\n\n## A\n\ntext\n", path = "x.md") => parseDocument(`---\n${meta}\n---\n${body}`, path);
const allDocs = () => readdirSync(DOCS).filter((f) => f.endsWith(".md")).map((f) => parseFile(`${DOCS}/${f}`));

describe("front matter", () => {
  it("keeps version as a string (1.10 is not 1.1)", () => {
    expect(doc(BASE.replace("version: 1.0", "version: 1.10")).version).toBe("1.10");
  });

  it("handles CRLF and a BOM", () => {
    const text = "﻿---\r\n" + BASE.replaceAll("\n", "\r\n") + "\r\n---\r\n# T\r\n\r\n## A\r\n\r\nhello\r\n";
    const d = parseDocument(text, "x.md");
    expect(d.docId).toBe("t-doc");
    expect(d.body).not.toContain("\r");
  });

  it("normalises team case", () => {
    expect(doc(BASE.replace("team: all", "team: HR")).team).toBe("hr");
  });

  it.each(["team: everyone", "team: ''", "team: general"])("rejects unknown team (%s) instead of defaulting", (bad) => {
    expect(() => doc(BASE.replace("team: all", bad))).toThrow(DocumentError);
  });

  it("rejects a missing team", () => {
    expect(() => doc(BASE.replace("team: all\n", ""))).toThrow(/team/);
  });

  it("rejects files without front matter (e.g. the answer key)", () => {
    expect(() => parseDocument("# Test questions\n\n## Answers\n\n24 days\n", "answer_key.md")).toThrow(/front matter/);
  });

  it.each([["doc_id", "../etc/passwd"], ["date", "yesterday"], ["version", "v-two"]])("rejects invalid %s", (field, value) => {
    const meta = BASE.split("\n").map((l) => (l.startsWith(field) ? `${field}: ${value}` : l)).join("\n");
    expect(() => doc(meta)).toThrow(DocumentError);
  });
});

describe("chunker", () => {
  const hb = chunkDocument(parseFile(`${DOCS}/employee_handbook.md`));

  it("splits the handbook into its 196 subsections with stable ids", () => {
    expect(hb).toHaveLength(196);
    expect(new Set(hb.map((c) => c.sectionId)).size).toBe(196);
    const c = hb.find((x) => x.sectionNo === "5.3")!;
    expect(c.sectionId).toBe("5-3-working-from-another-location");
    expect(c.headingPath).toBe("Employee Handbook 2026 > 5. Remote and Hybrid Working > 5.3 Working from Another Location");
    expect(c.chapterNo).toBe("5");
  });

  it("tags glossary/FAQ/quick-reference sections as summaries", () => {
    const summary = hb.filter((c) => c.sectionKind === "summary").map((c) => c.sectionNo).sort();
    expect(summary).toEqual(["25.1", "25.2", "26.1", "26.2", "26.3", "26.4", "26.5", "27.4"]);
    expect(hb.find((c) => c.sectionNo === "27.1")!.sectionKind).toBe("body");
  });

  it("never splits a table", () => {
    const notice = hb.find((c) => c.sectionNo === "3.6")!;
    expect(notice.body).toContain("| Confirmed people manager | 90 days | 90 days |");
    expect(notice.body).toContain("pay in lieu of notice");
  });

  it("chunks short documents by ## section", () => {
    const chunks = chunkDocument(parseFile(`${DOCS}/hr_salary_bands.md`));
    expect(chunks.map((c) => c.sectionId)).toEqual(["band-structure", "annual-bonus", "salary-reviews", "confidentiality"]);
    expect(chunks[0].chunkId).toBe("hr-salary-bands#band-structure");
  });

  it("ignores headings inside code fences", () => {
    const d = doc(BASE, "# T\n\n## A\n\n```\n## not a heading\n```\n\n## B\n\nb\n");
    expect(chunkDocument(d).map((c) => c.sectionId)).toEqual(["a", "b"]);
  });

  it("gives duplicate headings unique ids", () => {
    expect(chunkDocument(doc(BASE, "# T\n\n## Notes\n\none\n\n## Notes\n\ntwo\n")).map((c) => c.sectionId)).toEqual(["notes", "notes-2"]);
  });

  it("keeps a preamble and drops empty sections", () => {
    expect(chunkDocument(doc(BASE, "# T\n\nIntro text.\n\n## Empty\n\n## Full\n\nx\n")).map((c) => c.sectionId)).toEqual(["overview", "full"]);
  });

  it("splits oversized sections without breaking tables", () => {
    const table = "| a | b |\n| --- | --- |\n" + Array.from({ length: 30 }, (_, i) => `| r${i} | v${i} |`).join("\n");
    const para = Array(300).fill("word").join(" ");
    const chunks = chunkDocument(doc(BASE, `# T\n\n## Big\n\n${para}\n\n${table}\n\n${para}\n`), 320);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.some((c) => c.body.includes(table))).toBe(true);
  });

  it("helpers", () => {
    expect(splitNumber("5.3 Working from Another Location")).toEqual(["5.3", "Working from Another Location"]);
    expect(splitNumber("5. Remote and Hybrid Working")).toEqual(["5", "Remote and Hybrid Working"]);
    expect(splitNumber("Band Structure")).toEqual([null, "Band Structure"]);
    expect(slugify("27.4 Appendix D: Quick Reference")).toBe("27-4-appendix-d-quick-reference");
  });
});

describe("versions", () => {
  it("picks Leave Policy v2 from the sample corpus", () => {
    const plan = planVersions(allDocs());
    expect(plan.latest.get("hr-leave-policy")!.version).toBe("2.0");
    expect(plan.latest.size).toBe(11);
    const body = chunkDocument(plan.latest.get("hr-leave-policy")!)[0].body;
    expect(body).toContain("24 days");
    expect(body).not.toContain("20 days");
  });

  it("compares versions numerically", () => {
    const a = doc(BASE.replace("version: 1.0", "version: 1.9"));
    const b = doc(BASE.replace("version: 1.0", "version: 1.10"));
    expect(planVersions([a, b]).latest.get("t-doc")!.version).toBe("1.10");
  });

  it("fails loudly when two files claim the same version", () => {
    expect(() => planVersions([doc(BASE, undefined, "a.md"), doc(BASE, undefined, "b.md")])).toThrow(IngestError);
  });

  it("excludes a document whose latest version is marked superseded", () => {
    expect(planVersions([doc(BASE + "\nstatus: superseded by version 2.0")]).latest.has("t-doc")).toBe(false);
  });

  it("decides 'latest' across teams before access rules apply", () => {
    const old = doc(BASE);
    const newer = doc(BASE.replace("team: all", "team: hr").replace("version: 1.0", "version: 2.0"));
    const plan = planVersions([old, newer]);
    expect(plan.latest.get("t-doc")!.team).toBe("hr"); // the old 'all' copy must not stay searchable
    expect(plan.warnings.some((w) => w.includes("team changed"))).toBe(true);
  });
});
