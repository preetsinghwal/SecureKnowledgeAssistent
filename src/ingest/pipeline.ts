// Syncs data/docs into Postgres in one transaction, so readers never see a half-updated index.
// Only new or changed chunks are re-embedded (the hash includes the model name).
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Settings } from "../config.js";
import { adminClient, toVector } from "../db.js";
import type { Embedder } from "../retrieval/models.js";
import { type Chunk, chunkDocument, contentHash, embedText } from "./chunker.js";
import { DocumentError, type ParsedDocument, parseFile } from "./parse.js";
import { planVersions } from "./versioning.js";

export interface IngestReport {
  filesSeen: number;
  rejected: Record<string, string>;
  documents: number;
  chunks: number;
  embedded: number;
  removedChunks: number;
  warnings: string[];
}

function listMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listMarkdown(p));
    else if (name.toLowerCase().endsWith(".md")) out.push(p);
  }
  return out;
}

export function loadCorpus(docsDir: string) {
  const parsed: ParsedDocument[] = [];
  const rejected: Record<string, string> = {};
  const files = listMarkdown(docsDir);
  for (const path of files) {
    try {
      parsed.push(parseFile(path));
    } catch (e) {
      if (!(e instanceof DocumentError)) throw e;
      rejected[path] = e.message;
      console.warn(`[ingest] rejected ${path}: ${e.message}`);
    }
  }
  return { parsed, rejected, filesSeen: files.length };
}

const docKey = (d: { docId: string; version: string }) => `${d.docId}@${d.version}`;

export function buildChunks(s: Settings) {
  const { parsed, rejected, filesSeen } = loadCorpus(s.docsDir);
  const plan = planVersions(parsed);
  const chunks: Chunk[] = [];
  for (const doc of plan.latest.values()) chunks.push(...chunkDocument(doc, s.maxChunkWords));
  const latestKeys = new Set([...plan.latest.values()].map(docKey));
  const report: IngestReport = {
    filesSeen, rejected, documents: plan.latest.size, chunks: chunks.length, embedded: 0, removedChunks: 0,
    warnings: plan.warnings,
  };
  return { chunks, parsed, latestKeys, report };
}

export async function ingest(s: Settings, embedder: Embedder): Promise<IngestReport> {
  const { chunks, parsed, latestKeys, report } = buildChunks(s);
  const c = await adminClient(s);
  try {
    const existing = new Map<string, string>(
      (await c.query("SELECT chunk_id, content_hash FROM chunks")).rows.map((r) => [r.chunk_id, r.content_hash]),
    );
    const hashes = new Map(chunks.map((ch) => [ch.chunkId, contentHash(ch, embedder.modelName)]));
    const toEmbed = chunks.filter((ch) => existing.get(ch.chunkId) !== hashes.get(ch.chunkId));
    const embeddedIds = new Set(toEmbed.map((ch) => ch.chunkId));
    const vectors = toEmbed.length ? await embedder.embedPassages(toEmbed.map(embedText)) : [];
    report.embedded = toEmbed.length;

    await c.query("BEGIN");
    try {
      const del = await c.query("DELETE FROM chunks WHERE NOT (chunk_id = ANY($1))", [chunks.map((ch) => ch.chunkId)]);
      report.removedChunks = del.rowCount ?? 0;
      for (const [i, ch] of toEmbed.entries()) {
        await c.query(
          `INSERT INTO chunks (chunk_id, doc_id, version, team, title, section_id, section_no, section_title,
             chapter_id, chapter_no, chapter_title, heading_path, section_kind, ord, body, content_hash, embedding)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::vector)
           ON CONFLICT (chunk_id) DO UPDATE SET doc_id=EXCLUDED.doc_id, version=EXCLUDED.version, team=EXCLUDED.team,
             title=EXCLUDED.title, section_id=EXCLUDED.section_id, section_no=EXCLUDED.section_no,
             section_title=EXCLUDED.section_title, chapter_id=EXCLUDED.chapter_id, chapter_no=EXCLUDED.chapter_no,
             chapter_title=EXCLUDED.chapter_title, heading_path=EXCLUDED.heading_path,
             section_kind=EXCLUDED.section_kind, ord=EXCLUDED.ord, body=EXCLUDED.body,
             content_hash=EXCLUDED.content_hash, embedding=EXCLUDED.embedding`,
          [ch.chunkId, ch.docId, ch.version, ch.team, ch.title, ch.sectionId, ch.sectionNo, ch.sectionTitle,
            ch.chapterId, ch.chapterNo, ch.chapterTitle, ch.headingPath, ch.sectionKind, ch.ord, ch.body,
            hashes.get(ch.chunkId), toVector(vectors[i])],
        );
      }
      for (const ch of chunks) {
        if (!embeddedIds.has(ch.chunkId)) {
          await c.query("UPDATE chunks SET ord=$1 WHERE chunk_id=$2 AND ord<>$1", [ch.ord, ch.chunkId]);
        }
      }
      await c.query("DELETE FROM documents WHERE NOT ((doc_id || '@' || version) = ANY($1))", [parsed.map(docKey)]);
      for (const d of parsed) {
        await c.query(
          `INSERT INTO documents (doc_id, version, title, team, doc_date, status, source_path, is_latest)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (doc_id, version) DO UPDATE SET title=EXCLUDED.title, team=EXCLUDED.team,
             doc_date=EXCLUDED.doc_date, status=EXCLUDED.status, source_path=EXCLUDED.source_path,
             is_latest=EXCLUDED.is_latest, ingested_at=now()`,
          [d.docId, d.version, d.title, d.team, d.date, d.status, d.path, latestKeys.has(docKey(d))],
        );
      }
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    }
  } finally {
    await c.end();
  }
  console.log(
    `[ingest] ${report.filesSeen} files, ${Object.keys(report.rejected).length} rejected, ${report.documents} documents, ` +
      `${report.chunks} chunks (${report.embedded} embedded, ${report.removedChunks} removed)`,
  );
  return report;
}
