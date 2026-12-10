// Splits a markdown document into chunks: one per `##` section, or one per `###` where a chapter has them.
// Headings come from markdown-it (so `#` inside code fences is ignored) and tables are never split.
// Glossary/FAQ/quick-reference sections are tagged "summary" so search ranks them below the main sections.
import { createHash } from "node:crypto";
import MarkdownIt from "markdown-it";
import type { ParsedDocument } from "./parse.js";

const NUMBERED_RE = /^(\d+(?:\.\d+)*)\.?\s+(.+)$/;
const SUMMARY_RE = /\b(glossary|frequently asked questions|faq|quick reference)\b/i;
const md = new MarkdownIt("commonmark").enable("table");

export interface Chunk {
  chunkId: string;
  docId: string;
  version: string;
  team: string;
  title: string;
  sectionId: string;
  sectionNo: string | null;
  sectionTitle: string;
  chapterId: string | null;
  chapterNo: string | null;
  chapterTitle: string | null;
  headingPath: string;
  sectionKind: "body" | "summary";
  ord: number;
  body: string;
}

export const embedText = (c: Chunk) => `${c.headingPath}\n\n${c.body}`;

export function contentHash(c: Chunk, modelName: string): string {
  const h = createHash("sha256");
  for (const part of [modelName, c.team, embedText(c)]) h.update(part).update("\u0000");
  return h.digest("hex");
}

export function slugify(text: string): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "section";
}

export function splitNumber(heading: string): [string | null, string] {
  const m = NUMBERED_RE.exec(heading.trim());
  return m ? [m[1], m[2].trim()] : [null, heading.trim()];
}

interface Heading {
  level: number;
  text: string;
  line: number;
}

function headings(body: string): Heading[] {
  const tokens = md.parse(body, {});
  const out: Heading[] = [];
  tokens.forEach((tok, i) => {
    if (tok.type === "heading_open" && tok.map) {
      out.push({ level: Number(tok.tag.slice(1)), text: tokens[i + 1].content.trim(), line: tok.map[0] });
    }
  });
  return out;
}

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

function splitOversized(text: string, maxWords: number): string[] {
  if (wordCount(text) <= maxWords) return [text];
  const blocks = text.split(/\n\s*\n/).filter((b) => b.trim()); // a markdown table has no blank lines: one block
  const parts: string[] = [];
  let current: string[] = [];
  let count = 0;
  for (const block of blocks) {
    const words = wordCount(block);
    if (current.length && count + words > maxWords) {
      parts.push(current.join("\n\n"));
      current = [];
      count = 0;
    }
    current.push(block);
    count += words;
  }
  if (current.length) parts.push(current.join("\n\n"));
  return parts;
}

export function chunkDocument(doc: ParsedDocument, maxWords = 450): Chunk[] {
  const lines = doc.body.split("\n");
  const heads = headings(doc.body);
  const h2s = heads.filter((h) => h.level === 2);
  const firstH2 = h2s.length ? h2s[0].line : lines.length;
  const raw: { heading: string; chapter: string | null; text: string }[] = [];

  const h1Lines = new Set(heads.filter((h) => h.level === 1).map((h) => h.line));
  const pre = lines.slice(0, firstH2).filter((_, idx) => !h1Lines.has(idx)).join("\n").trim();
  if (pre) raw.push({ heading: "Overview", chapter: null, text: pre });

  h2s.forEach((h2, i) => {
    const end = i + 1 < h2s.length ? h2s[i + 1].line : lines.length;
    const h3s = heads.filter((h) => h.level === 3 && h.line > h2.line && h.line < end);
    if (!h3s.length) {
      raw.push({ heading: h2.text, chapter: null, text: lines.slice(h2.line + 1, end).join("\n").trim() });
      return;
    }
    const intro = lines.slice(h2.line + 1, h3s[0].line).join("\n").trim();
    if (intro) raw.push({ heading: h2.text, chapter: null, text: intro });
    h3s.forEach((h3, j) => {
      const h3End = j + 1 < h3s.length ? h3s[j + 1].line : end;
      raw.push({ heading: h3.text, chapter: h2.text, text: lines.slice(h3.line + 1, h3End).join("\n").trim() });
    });
  });

  const chunks: Chunk[] = [];
  const seen = new Map<string, number>();
  let ord = 0;
  for (const item of raw) {
    if (!item.text) continue;
    const [sectionNo, sectionName] = splitNumber(item.heading);
    const [chapterNo] = item.chapter ? splitNumber(item.chapter) : [null];
    const baseId = slugify(item.heading);
    const kind = SUMMARY_RE.test(`${item.chapter ?? ""} ${item.heading}`) ? "summary" : "body";
    const path = [doc.title, item.chapter, item.heading].filter(Boolean).join(" > ");
    const parts = splitOversized(item.text, maxWords);
    parts.forEach((part, p) => {
      let sid = parts.length === 1 ? baseId : `${baseId}-part-${p + 1}`;
      const n = seen.get(sid) ?? 0;
      seen.set(sid, n + 1);
      if (n) sid = `${sid}-${n + 1}`; // duplicate heading inside one document
      chunks.push({
        chunkId: `${doc.docId}#${sid}`,
        docId: doc.docId,
        version: doc.version,
        team: doc.team,
        title: doc.title,
        sectionId: sid,
        sectionNo,
        sectionTitle: sectionNo === null ? item.heading : `${sectionNo} ${sectionName}`,
        chapterId: item.chapter ? slugify(item.chapter) : null,
        chapterNo,
        chapterTitle: item.chapter,
        headingPath: path,
        sectionKind: kind,
        ord: ord++,
        body: part,
      });
    });
  }
  return chunks;
}
