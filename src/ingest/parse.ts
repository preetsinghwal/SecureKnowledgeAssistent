// Front matter parsing. Anything invalid is rejected rather than guessed (e.g. a missing team is never "all").
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import YAML from "yaml";
import { DOC_TEAMS } from "../security/policy.js";

export const REQUIRED_FIELDS = ["title", "doc_id", "team", "date", "version"] as const;
const DOC_ID_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const VERSION_RE = /^\d+(\.\d+)*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class DocumentError extends Error {}

export interface ParsedDocument {
  path: string;
  docId: string;
  title: string;
  team: string;
  date: string; // ISO yyyy-mm-dd
  version: string;
  status: string;
  body: string; // markdown after the front matter, LF line endings
}

export const isSuperseded = (d: ParsedDocument) => d.status.toLowerCase().startsWith("superseded");

/** Numeric dotted version: [1, 10] for "1.10". Compares as numbers, so 1.10 > 1.9. */
export const versionParts = (v: string): number[] => v.split(".").map(Number);

export function compareVersions(a: string, b: string): number {
  const pa = versionParts(a);
  const pb = versionParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// "failsafe" schema keeps every value a string, so `version: 1.10` doesn't turn into the number 1.1.
export function splitFrontMatter(raw: string): { meta: Record<string, string>; body: string } {
  let text = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (!text.startsWith("---\n")) throw new DocumentError("missing front matter");
  let end = text.indexOf("\n---\n", 4);
  let bodyStart = end + 5;
  if (end === -1) {
    if (text.endsWith("\n---")) {
      end = text.length - 4;
      bodyStart = text.length;
    } else {
      throw new DocumentError("unterminated front matter");
    }
  }
  let data: unknown;
  try {
    data = YAML.parse(text.slice(4, end), { schema: "failsafe" });
  } catch (e) {
    throw new DocumentError(`invalid front matter YAML: ${(e as Error).message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new DocumentError("front matter is not a mapping");
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (typeof v === "string") meta[k.trim().toLowerCase()] = v.trim();
  }
  return { meta, body: text.slice(bodyStart) };
}

export function parseDocument(text: string, path: string): ParsedDocument {
  const { meta, body } = splitFrontMatter(text);
  const missing = REQUIRED_FIELDS.filter((f) => !meta[f]);
  if (missing.length) throw new DocumentError(`missing required field(s): ${missing.join(", ")}`);

  const docId = meta.doc_id.toLowerCase();
  if (!DOC_ID_RE.test(docId)) throw new DocumentError(`invalid doc_id ${JSON.stringify(meta.doc_id)}`);

  const team = meta.team.toLowerCase();
  if (!DOC_TEAMS.has(team)) throw new DocumentError(`unknown team ${JSON.stringify(meta.team)}`); // never default to 'all'

  if (!DATE_RE.test(meta.date) || Number.isNaN(Date.parse(meta.date + "T00:00:00Z"))) {
    throw new DocumentError(`invalid date ${JSON.stringify(meta.date)}`);
  }
  if (!VERSION_RE.test(meta.version)) throw new DocumentError(`invalid version ${JSON.stringify(meta.version)}`);

  return { path, docId, title: meta.title, team, date: meta.date, version: meta.version, status: meta.status || "current", body };
}

export const parseFile = (path: string): ParsedDocument => parseDocument(readFileSync(path, "utf8"), basename(path));
