// All document reads go through here, and every method needs the caller's principal.
// The team filter is part of each SQL query (and RLS enforces it again), so restricted rows never even
// become candidates - nothing about the response depends on documents the caller can't read.
import type pg from "pg";
import type { Settings } from "../config.js";
import { scoped, toVector } from "../db.js";
import type { Principal } from "../security/policy.js";
import type { Embedder, Reranker } from "./models.js";

const TOKEN_RE = /[A-Za-z0-9]+/g;
const ID_RE = /^[a-z0-9][a-z0-9.\-]{0,149}$/;
const COLUMNS =
  "chunk_id, doc_id, version, team, title, section_id, section_no, section_title, chapter_title, heading_path, section_kind, ord, body";

export interface Hit {
  chunkId: string;
  docId: string;
  version: string;
  title: string;
  sectionId: string;
  sectionNo: string | null;
  sectionTitle: string;
  headingPath: string;
  sectionKind: string;
  body: string;
  score: number; // cross-encoder logit after the summary penalty
}

export interface Source {
  docId: string;
  title: string;
  version: string;
  date: string;
  team: string;
  sections: { section_id: string; title: string }[];
}

export const citationLabel = (h: Hit) => `${h.title} (v${h.version}) > ${h.sectionTitle}`;

export function toPublic(h: Hit) {
  return {
    chunk_id: h.chunkId, doc_id: h.docId, version: h.version, title: h.title, section_id: h.sectionId,
    section_no: h.sectionNo, section_title: h.sectionTitle, heading_path: h.headingPath, text: h.body,
    score: Math.round(h.score * 1000) / 1000,
  };
}

export function ftsQuery(text: string): string | null {
  const tokens = [...new Set((text.match(TOKEN_RE) ?? []).slice(0, 64).map((t) => t.toLowerCase()))];
  return tokens.length ? tokens.join(" | ") : null;
}

const rowToHit = (r: Record<string, any>): Hit => ({
  chunkId: r.chunk_id, docId: r.doc_id, version: r.version, title: r.title, sectionId: r.section_id,
  sectionNo: r.section_no, sectionTitle: r.section_title, headingPath: r.heading_path, sectionKind: r.section_kind,
  body: r.body, score: 0,
});

export interface Searcher {
  search(p: Principal, query: string, topK?: number, minScore?: number): Promise<Hit[]>;
  listSources(p: Principal): Promise<Source[]>;
}

export class KnowledgeService implements Searcher {
  constructor(
    private pool: pg.Pool,
    private embedder: Embedder,
    private reranker: Reranker,
    private s: Settings,
  ) {}

  async warmUp() {
    await this.embedder.embedQuery("warm up");
    await this.reranker.warmUp();
  }

  /** Hybrid search (dense + full-text, fused with RRF) then cross-encoder rerank. */
  async search(principal: Principal, query: string, topK = 5, minScore?: number): Promise<Hit[]> {
    query = query.trim();
    if (!query) return [];
    topK = Math.max(1, Math.min(Math.trunc(topK), this.s.searchMaxTopK));
    const qvec = toVector(await this.embedder.embedQuery(query));
    const fts = ftsQuery(query);
    const k = this.s.candidateK;
    const teams = [...principal.allowedTeams];
    const mode = this.s.retrievalMode;

    const [dense, sparse] = await scoped(this.pool, principal, async (c) => {
      const d = mode === "sparse" ? [] : (await c.query(
        `SELECT ${COLUMNS} FROM chunks WHERE team = ANY($1) ORDER BY embedding <=> $2::vector LIMIT $3`,
        [teams, qvec, k],
      )).rows;
      const sp = !fts || mode === "dense" ? [] : (await c.query(
        `SELECT ${COLUMNS} FROM chunks, to_tsquery('english', $1) q
         WHERE team = ANY($2) AND tsv @@ q ORDER BY ts_rank_cd(tsv, q) DESC LIMIT $3`,
        [fts, teams, k],
      )).rows;
      return [d, sp];
    });

    const fused = new Map<string, number>();
    const rows = new Map<string, Record<string, any>>();
    for (const ranked of [dense, sparse]) {
      ranked.forEach((row, rank) => {
        fused.set(row.chunk_id, (fused.get(row.chunk_id) ?? 0) + 1 / (this.s.rrfK + rank + 1));
        rows.set(row.chunk_id, row);
      });
    }
    if (!rows.size) return [];
    const hits = [...fused.keys()].sort((a, b) => fused.get(b)! - fused.get(a)!).map((id) => rowToHit(rows.get(id)!));

    if (!this.s.rerankEnabled) { // ablation: fused rank only, no score floor
      for (const h of hits) h.score = fused.get(h.chunkId)!;
      return hits.slice(0, topK);
    }
    const scores = await this.reranker.score(query, hits.map((h) => `${h.headingPath}\n${h.body}`));
    hits.forEach((h, i) => (h.score = scores[i] - (h.sectionKind === "summary" ? this.s.summaryPenalty : 0)));
    hits.sort((a, b) => b.score - a.score);
    const floor = minScore ?? this.s.searchMinScore;
    return hits.filter((h) => h.score >= floor).slice(0, topK);
  }

  // `section` can be an id, a number like "5.3", or a chapter ("5" -> all its subsections).
  // Single query, single not-found path, so a restricted id looks exactly like a made-up one.
  async getSection(principal: Principal, docId: string, section: string): Promise<Hit[]> {
    docId = (docId ?? "").trim().toLowerCase();
    section = (section ?? "").trim().toLowerCase();
    if (!(ID_RE.test(docId) && ID_RE.test(section))) {
      docId = ""; // still run the query so timing matches the not-found path
      section = "";
    }
    return scoped(this.pool, principal, async (c) =>
      (await c.query(
        `SELECT ${COLUMNS} FROM chunks
         WHERE team = ANY($1) AND doc_id = $2
           AND (section_id = $3 OR section_no = $3 OR chapter_id = $3 OR chapter_no = $3)
         ORDER BY ord`,
        [[...principal.allowedTeams], docId, section],
      )).rows.map(rowToHit),
    );
  }

  async listSources(principal: Principal): Promise<Source[]> {
    const rows = await scoped(this.pool, principal, async (c) =>
      (await c.query(
        `SELECT d.doc_id, d.title, d.version, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.team,
                coalesce(json_agg(json_build_object('section_id', c.section_id, 'title', c.section_title)
                                  ORDER BY c.ord) FILTER (WHERE c.chunk_id IS NOT NULL), '[]') AS sections
         FROM documents d
         LEFT JOIN chunks c ON c.doc_id = d.doc_id AND c.version = d.version
         WHERE d.is_latest AND d.team = ANY($1)
         GROUP BY d.doc_id, d.title, d.version, d.doc_date, d.team
         ORDER BY d.title`,
        [[...principal.allowedTeams]],
      )).rows,
    );
    return rows.map((r) => ({ docId: r.doc_id, title: r.title, version: r.version, date: r.doc_date, team: r.team, sections: r.sections }));
  }
}
